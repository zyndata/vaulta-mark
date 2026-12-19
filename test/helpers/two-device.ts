/**
 * Two devices, one sync backend (ARCHITECTURE §6).
 *
 * Two `VaultRepository` instances, each with its own `storage.local` and `storage.session`, sharing
 * one remote — which is exactly the shape of a Chrome profile signed in on a laptop and a desktop.
 * Everything below runs through the real engine, the real provider and the real merge: the only
 * thing faked is the browser, and — on the Drive tier — `fetch`.
 *
 * **This is a suite, not a test file.** It is parameterised by a {@link Backend} and run twice, once
 * per provider (`test/integration/two-device-*.test.ts`). That is the payoff the `SyncProvider`
 * interface was built for: if the abstraction holds, the same forty assertions pass over
 * `chrome.storage.sync` and over a Drive file without one of them knowing which it is on.
 *
 * **What "converged" means here.** Ciphertext cannot be compared: every seal draws a fresh IV, so
 * two devices holding identical bookmarks hold completely different bytes. The header's bucket tags
 * can be — they are HMACs over each bucket's canonical *plaintext*, so equal tags mean equal
 * contents, keyed so that nobody without the vault key could have computed them. Equal tag tables
 * is the assertion, and it is a stronger one than comparing item lists: it is the thing the sync
 * layer itself uses to decide whether a bucket needs writing.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Bytes } from '../../src/crypto/codec.js';
import { WrongPasswordError } from '../../src/crypto/errors.js';
import { applyImport } from '../../src/io/import-encrypted.js';
import { restoreRollback } from '../../src/io/rollback.js';
import { openVaultFile, parseVaultFile } from '../../src/io/vault-file.js';
import {
  clearPushStarted,
  readBaseMeta,
  readHeader,
  readPastSalts,
  readSettings,
  readWaitingOn,
  writeHeader,
  writePushStarted,
  writeSettings,
} from '../../src/storage/local.js';
import { bucketOf } from '../../src/storage/buckets.js';
import { VaultRepository } from '../../src/storage/repo.js';
import { encodeVault } from '../../src/sync/drive/container.js';
import {
  configureSync,
  fetchRemote,
  forgetConflicts,
  listConflicts,
  markAdopted,
  probe,
  replaceRemote,
  resetSync,
  settleConflicts,
  syncNow,
  type SyncStatus,
} from '../../src/sync/engine.js';
import type { Conflict } from '../../src/sync/merge.js';
import { migrateProvider, type MigrationResult } from '../../src/sync/migration.js';
import {
  AuthRequired,
  CorruptRemote,
  Offline,
  PreconditionFailed,
  QuotaExceeded,
  RateLimited,
  type ProviderId,
  type RemoteStamp,
  type SyncProvider,
} from '../../src/sync/provider.js';
import { PasswordChangedElsewhereError } from '../../src/vault/errors.js';
import { allTags, type Mutation } from '../../src/vault/model.js';
import { stampSettings } from '../../src/vault/settings-sync.js';
import {
  DEFAULT_SETTINGS,
  ROOT_ID,
  type VaultHeader,
  type VaultItem,
  type VaultSettings,
} from '../../src/vault/types.js';
import {
  createChromeMock,
  uninstallChromeMock,
  type ChromeMock,
  type Clock,
} from '../mocks/chrome.js';
import { seededRandom } from './items.js';
import { withOldFlush } from './old-flush.js';

const PASSWORD = 'a reasonably long master password';

/**
 * One backend, as the suite needs to see it.
 *
 * Three of the five members exist because two of the scenarios are genuinely about the transport
 * rather than about the merge: "nothing was written" has to look at the remote, and "a torn push"
 * has to *produce* one, and the two backends tear in completely different ways — `storage.sync` can
 * be left holding parts under a stale header, while a Drive file is replaced in one request and can
 * only be torn by something outside our code truncating it.
 */
export interface Backend {
  readonly name: string;
  /**
   * Called before every case: throw away the remote and start again.
   *
   * The clock is the one every device shares. A backend that keeps state charged against time —
   * `storage.sync` simulates Chrome's write-rate ceilings — has to be on it, or the fuzz's own
   * fast-forward leaves the remote thinking a hundred writes arrived in the same second.
   */
  reset(clock: Clock): void;
  /** Called for each device, so a backend that lives in `chrome.storage` can share an area. */
  attach(mock: ChromeMock): void;
  provider(): SyncProvider;
  /** Something that changes when, and only when, the remote is written. */
  remoteFingerprint(): string;
  /** Leave the remote in the state a push interrupted half way would leave it in. */
  tear(push: () => Promise<void>): Promise<void>;
  /**
   * Run `meanwhile` once, at the moment the next push has written its buckets and not its header.
   *
   * Only a backend that *has* such a moment implements it: `storage.sync` takes a push as three
   * calls and replicates them key by key, so another computer can see one half-delivered for as
   * long as the rest takes to arrive. A Drive file is replaced in one request and has no middle.
   */
  readonly midway?: (meanwhile: () => Promise<void>) => void;
  /**
   * Fail the next push before any of it reaches the remote, the way a connection that is down fails
   * it. One-shot. The push has recorded itself by then (§6.3), so the record is left behind exactly
   * as a push cut short would leave it.
   */
  dropNextPush(): void;
  /**
   * What a computer whose own record does not account for it reports about a remote it cannot read
   * (§6.3). On Chrome sync that is a push on its way or cut short, and waited for; a Drive file has
   * no middle to be caught in, so one nobody can read is damaged, and is said to be unreadable.
   */
  readonly cannotRead: 'REMOTE_UNFINISHED' | 'CORRUPT_REMOTE';
}

/** The clock every device and every backend shares. Advanced by the fuzz, never by the wall. */
let clock: Clock;
let backend: Backend;
let template: VaultHeader;
let dek: Bytes;

export interface Device {
  readonly name: string;
  readonly mock: ChromeMock;
  readonly repo: VaultRepository;
}

function useDevice(device: Device): void {
  (globalThis as { chrome?: typeof chrome }).chrome = device.mock.chrome;
}

async function makeDevice(name: string): Promise<Device> {
  const mock = createChromeMock({ clock, grantedPermissions: ['identity'] });
  backend.attach(mock);

  const device: Device = { name, mock, repo: new VaultRepository() };
  useDevice(device);
  // The vault is the same vault: same salt, same wrapped DEK, same schema. Only `deviceId` differs,
  // which is the one header field that describes the install rather than the vault.
  await writeHeader({ ...template, deviceId: name });
  await device.repo.unlockWithDek(dek);
  return device;
}

async function sync(device: Device, options: { force?: boolean } = {}): Promise<SyncStatus> {
  useDevice(device);
  const provider = backend.provider();
  configure(device, provider);
  return await syncNow(options);
}

function configure(device: Device, provider: SyncProvider): void {
  configureSync({
    repository: () => Promise.resolve(device.repo),
    provider: () => provider,
    now: () => clock.now(),
    onVaultChanged: () => {
      onVaultChanged(device);
    },
  });
}

/** Told when a sync of `device` tells its open pages that the vault changed. */
let onVaultChanged: (device: Device) => void = () => undefined;

/**
 * Sync `device`, with `meanwhile` happening after its pull has been read and before anything the
 * pull leads to.
 *
 * That is the window a second computer really does land in. The pull is one read; what follows it
 * — decrypting, merging, rewriting every bucket locally, saving conflicts — is long enough for
 * another device's whole sync to fit. The engine is single-flight per worker and the devices here
 * share one module, so the run in flight is set aside for the other device's and put back after it:
 * the one liberty this takes with what two real workers would do.
 */
async function syncAround(device: Device, meanwhile: () => Promise<void>): Promise<SyncStatus> {
  useDevice(device);
  const inner = backend.provider();
  let pending = true;
  const provider: SyncProvider = new Proxy(inner, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (key === 'pullLight') {
        return async () => {
          const pulled = await target.pullLight();
          if (pending) {
            pending = false;
            resetSync();
            await meanwhile();
            useDevice(device);
            configure(device, provider);
          }
          return pulled;
        };
      }
      // Bound to the real provider, whose private fields a proxy receiver cannot reach.
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  configure(device, provider);
  return await syncNow();
}

/**
 * Sync `device`, with `meanwhile` happening while its push has written the buckets and not the
 * header — on a backend that has such a moment ({@link Backend.midway}).
 *
 * The same liberty as {@link syncAround}: the run in flight is set aside for the other device's.
 */
async function syncMidway(device: Device, meanwhile: () => Promise<void>): Promise<SyncStatus> {
  const midway = backend.midway;
  if (midway === undefined) throw new Error(`${backend.name} has no middle to a push.`);
  useDevice(device);
  const provider = backend.provider();
  midway(async () => {
    resetSync();
    await meanwhile();
    useDevice(device);
    configure(device, provider);
  });
  configure(device, provider);
  return await syncNow();
}

/** A sync of one device, stopped part way. */
interface HeldSync {
  readonly run: Promise<SyncStatus>;
  /** Settles once the run has reached the call it stops at. */
  readonly reached: Promise<void>;
  readonly release: () => void;
}

/**
 * Start a sync of `device` that stops at its first call to `at`, before the call goes out, until
 * released.
 *
 * Unlike {@link syncAround} the run in flight is not set aside: what this device does meanwhile
 * meets it, as a second request to the same worker would.
 */
function syncHeld(device: Device, at: 'pullLight' | 'pushLight'): HeldSync {
  useDevice(device);
  const inner = backend.provider();
  let reach = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let pending = true;
  const provider: SyncProvider = new Proxy(inner, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      // Bound to the real provider, whose private fields a proxy receiver cannot reach.
      const bound = (value as (...args: unknown[]) => unknown).bind(target);
      if (key !== at) return bound;
      return async (...args: unknown[]) => {
        if (pending) {
          pending = false;
          reach();
          await gate;
        }
        return await bound(...args);
      };
    },
  });
  configure(device, provider);
  return { run: syncNow(), reached, release };
}

/**
 * Refuse this device's next `storage.local` write that touches `key`, as Chrome does with a full
 * disk: a `set` that carries it, or a `remove` of it.
 */
function refuseNextLocalWrite(device: Device, key: string): void {
  const area = device.mock.storage.local;
  const { set, remove } = area;
  const next =
    <T>(original: (arg: T) => Promise<void>, touches: (arg: T) => boolean) =>
    (arg: T): Promise<void> => {
      if (!touches(arg)) return original(arg);
      Object.assign(area, { set, remove });
      return Promise.reject(new Error('The write was refused.'));
    };
  Object.assign(area, {
    set: next(set, (items) => key in items),
    remove: next(remove, (keys) => [keys].flat().includes(key)),
  });
}

/** A note nothing compresses much, so that a few of them grow a bucket past one sync part. */
function noise(seed: number, length: number): string {
  const random = seededRandom(seed);
  let out = '';
  while (out.length < length) out += Math.floor(random() * 36).toString(36);
  return out;
}

/** Sync each device twice, round-robin, which is what it takes for two peers to agree (§6.3). */
async function settle(devices: readonly Device[]): Promise<void> {
  for (let round = 0; round < 2; round++) {
    for (const device of devices) await sync(device);
  }
}

/* ---------------------------------------------------------------- shorthands */

async function add(device: Device, id: string, title: string, url = `https://example.com/${id}`): Promise<void> {
  useDevice(device);
  await device.repo.apply([{ kind: 'add', input: { type: 'bookmark', id, url, title } }]);
  await device.repo.flush();
}

async function edit(
  device: Device,
  id: string,
  patch: { title?: string; note?: string; tags?: string[] },
): Promise<void> {
  useDevice(device);
  await device.repo.apply([{ kind: 'update', id, patch }]);
  await device.repo.flush();
}

async function remove(device: Device, id: string): Promise<void> {
  useDevice(device);
  await device.repo.apply([{ kind: 'delete', id }]);
  await device.repo.flush();
}

async function restore(device: Device, id: string): Promise<void> {
  useDevice(device);
  await device.repo.apply([{ kind: 'restore', id }]);
  await device.repo.flush();
}

function titles(device: Device): Record<string, string> {
  useDevice(device);
  return Object.fromEntries(device.repo.getAll().map((item) => [item.id, item.title]));
}

function notes(device: Device): Record<string, string> {
  useDevice(device);
  return Object.fromEntries(
    device.repo.getAll().map((item) => [item.id, item.type === 'bookmark' ? (item.note ?? '') : '']),
  );
}

function liveIds(device: Device): string[] {
  useDevice(device);
  return device.repo.getAll().map((item) => item.id).sort();
}

/** The bucket tag table — the comparable, keyed fingerprint of a vault's whole contents. */
function fingerprint(device: Device): string[] {
  useDevice(device);
  return device.repo.header().buckets.map((meta) => `${String(meta.i)}:${meta.tag}`);
}

/**
 * Change a preference the way `session.updateSettings` does: write the local file, then stamp the
 * synced half into the vault.
 *
 * Reproduced here rather than reached through the service worker because this suite has no worker
 * — two devices are two repositories — and what is under test is the *merge*, not the messaging.
 */
async function setSetting(device: Device, patch: Partial<VaultSettings>, at: number): Promise<void> {
  useDevice(device);
  const previous = await readSettings();
  const next = { ...previous, ...patch };
  await writeSettings(next);
  await device.repo.setSyncedSettings(
    stampSettings(device.repo.syncedSettings(), previous, next, at),
  );
  await device.repo.flush();
}

async function settingsOf(device: Device): Promise<VaultSettings> {
  useDevice(device);
  return await readSettings();
}

async function conflictCount(device: Device): Promise<number> {
  useDevice(device);
  return (await listConflicts(device.repo)).length;
}

/** Change the master password on one device, and say which salt the new wrapping has. */
async function changePassword(device: Device, from: string, to: string): Promise<string> {
  useDevice(device);
  await device.repo.changePassword(from, to);
  return device.repo.header().kdf.salt;
}

/**
 * The salt of the wrapped key a device has stored, and the one the remote holds.
 *
 * Every wrapping draws a fresh salt, so the salt says which password a header opens with without
 * spending a key derivation to find out.
 */
async function storedSalt(device: Device): Promise<string | undefined> {
  useDevice(device);
  return (await readHeader())?.kdf.salt;
}

async function remoteSalt(device: Device): Promise<string | undefined> {
  useDevice(device);
  const provider = backend.provider();
  await provider.init();
  return (await provider.pullLight())?.header.kdf.salt;
}

/**
 * What a device's own records say about its wrapping of the key, read before it syncs: the salt its
 * merge base was written against, the one it holds, the one in the remote, and the ones it has held
 * and replaced (§6.2, §6.3). Everything a merge can know locally about whose password change is
 * whose — which is what decides whether a computer can tell that its own change lost.
 */
async function wrappingRecords(device: Device): Promise<{
  readonly base: string | null;
  readonly local: string;
  readonly remote: string | undefined;
  readonly past: readonly string[];
}> {
  useDevice(device);
  return {
    base: (await readBaseMeta())?.kdfSalt ?? null,
    local: device.repo.header().kdf.salt,
    remote: await remoteSalt(device),
    past: await readPastSalts(),
  };
}

/** Unlock a locked device from what it has stored, with `password`, as a fresh worker does. */
async function unlockWith(device: Device, password: string): Promise<Device> {
  useDevice(device);
  const fresh = new VaultRepository();
  await fresh.unlock(password);
  return { ...device, repo: fresh };
}

/** Whether a password opens what this device has stored — the unlock the next lock screen does. */
async function opensWith(device: Device, password: string): Promise<boolean> {
  useDevice(device);
  const fresh = new VaultRepository();
  try {
    await fresh.unlock(password);
    await fresh.lock({ flush: false });
    return true;
  } catch (error) {
    if (error instanceof WrongPasswordError) return false;
    throw error;
  }
}

/**
 * What the next lock screen on this device answers a password with: it opens the vault, it is
 * wrong, or it is wrong and the password was changed on another computer (§6.3). A password that
 * opens takes that notice off, as it does at a real unlock.
 */
async function answers(device: Device, password: string): Promise<'opens' | 'wrong' | 'elsewhere'> {
  useDevice(device);
  const fresh = new VaultRepository();
  try {
    await fresh.unlock(password);
    await fresh.lock({ flush: false });
    return 'opens';
  } catch (error) {
    if (error instanceof PasswordChangedElsewhereError) return 'elsewhere';
    if (error instanceof WrongPasswordError) return 'wrong';
    throw error;
  }
}

/* ---------------------------------------------------------------- setup */

let alice: Device;
let bob: Device;

/**
 * The whole suite, run against one backend.
 *
 * Called from a `.test.ts` per provider rather than looping here, so a failure names the transport
 * in its file path and so the two can be given different timeouts.
 */
export function describeTwoDeviceSync(chosen: Backend): void {
  beforeAll(async () => {
    // One PBKDF2 derivation for the whole file: 600,000 iterations is half a second, and every
    // device in here is the *same vault* on another machine, which `unlockWithDek` models exactly.
    backend = chosen;
    const origin = createChromeMock();
    clock = origin.clock;
    (globalThis as { chrome?: typeof chrome }).chrome = origin.chrome;
    const repo = new VaultRepository();
    await repo.create(PASSWORD);
    await repo.flush();
    template = repo.header();
    dek = repo.exportDek();
  }, 30_000);

  afterAll(() => {
    resetSync();
    uninstallChromeMock();
  });

  beforeEach(async () => {
    resetSync();
    onVaultChanged = () => undefined;
    backend.reset(clock);
    alice = await makeDevice('alice');
    bob = await makeDevice('bob');
  });

  scenarios(chosen);
}

/* ---------------------------------------------------------------- the scripted runs */

function scenarios(chosen: Backend): void {
describe('two devices, one vault', () => {
  it('carries an add from one device to the other', async () => {
    await add(alice, 'a', 'Alpha');
    await add(alice, 'b', 'Beta');
    await sync(alice);

    await sync(bob);
    expect(liveIds(bob)).toEqual(['a', 'b']);
    expect(titles(bob)['a']).toBe('Alpha');
    expect(fingerprint(bob)).toEqual(fingerprint(alice));
  }, 30_000);

  it('carries an edit back the other way', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await edit(bob, 'a', { title: 'Edited on Bob' });
    await settle([bob, alice]);

    expect(titles(alice)['a']).toBe('Edited on Bob');
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);

  it('merges disjoint edits made while both were offline', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    // Neither device syncs until both have edited: this is the case a 3-way merge exists for.
    await edit(alice, 'a', { title: 'Renamed by Alice' });
    await edit(bob, 'a', { note: 'Annotated by Bob' });

    await settle([alice, bob]);

    for (const device of [alice, bob]) {
      useDevice(device);
      const item = device.repo.getItem('a');
      expect(item?.title, device.name).toBe('Renamed by Alice');
      expect(item?.type === 'bookmark' && item.note, device.name).toBe('Annotated by Bob');
    }
    expect(await conflictCount(alice)).toBe(0);
    expect(await conflictCount(bob)).toBe(0);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);

  it('unions tags added on both sides without a prompt', async () => {
    await add(alice, 'a', 'Alpha');
    await edit(alice, 'a', { tags: ['shared'] });
    await settle([alice, bob]);

    await edit(alice, 'a', { tags: ['shared', 'alice'] });
    await edit(bob, 'a', { tags: ['shared', 'bob'] });
    await settle([alice, bob]);

    useDevice(alice);
    const item = alice.repo.getItem('a');
    expect(item?.type === 'bookmark' && [...(item.tags ?? [])].sort()).toEqual([
      'alice',
      'bob',
      'shared',
    ]);
    expect(await conflictCount(alice)).toBe(0);
  }, 30_000);

  it('propagates a delete rather than resurrecting it from the other device', async () => {
    await add(alice, 'a', 'Alpha');
    await add(alice, 'b', 'Beta');
    await settle([alice, bob]);

    await remove(bob, 'a');
    await settle([bob, alice]);

    expect(liveIds(alice)).toEqual(['b']);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);

  it('raises a conflict when both changed the same field, and loses neither version', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await edit(alice, 'a', { title: 'Alice’s title' });
    await edit(bob, 'a', { title: 'Bob’s title' });

    await sync(alice);
    await sync(bob);

    // Bob is the device that discovered the divergence, so Bob is the one holding the record: the
    // remote still carries Alice's answer untouched, which is what §6.5 means by "nothing is pushed
    // for the conflicted item".
    expect(await conflictCount(bob)).toBe(1);
    useDevice(bob);
    const [conflict] = await listConflicts(bob.repo);
    expect(conflict?.fields).toEqual(['title']);
    expect(conflict?.mine.title).toBe('Bob’s title');
    expect(conflict?.theirs.title).toBe('Alice’s title');
    // Bob keeps working with Bob's version meanwhile.
    expect(titles(bob)['a']).toBe('Bob’s title');

    await sync(alice);
    expect(titles(alice)['a']).toBe('Alice’s title');
  }, 30_000);

  it('keeps the rest of the vault syncing while a conflict is unresolved', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await edit(alice, 'a', { title: 'Alice’s title' });
    await edit(bob, 'a', { title: 'Bob’s title' });
    await sync(alice);
    await sync(bob);
    expect(await conflictCount(bob)).toBe(1);

    // A bookmark nobody is arguing about crosses the wire exactly as it would have anyway.
    await add(bob, 'c', 'Unrelated');
    await sync(bob);
    await sync(alice);

    expect(liveIds(alice)).toContain('c');
    // And Alice's answer to the contested one is still the one on the remote.
    expect(titles(alice)['a']).toBe('Alice’s title');
  }, 30_000);

  it('converges once the conflict is settled', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await edit(alice, 'a', { title: 'Alice’s title' });
    await edit(bob, 'a', { title: 'Bob’s title' });
    await sync(alice);
    await sync(bob);

    // Bob keeps Bob's, which is the answer that has to travel *back* over Alice's.
    useDevice(bob);
    const pending = await listConflicts(bob.repo);
    await forgetConflicts(
      bob.repo,
      pending.map((entry) => entry.id),
    );
    await sync(bob, { force: true });
    await settle([alice, bob]);

    expect(titles(alice)['a']).toBe('Bob’s title');
    expect(titles(bob)['a']).toBe('Bob’s title');
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
    expect(await conflictCount(bob)).toBe(0);
  }, 30_000);

  it('keeps a later edit the other device made to a conflicted item, rather than pushing over it', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await edit(alice, 'a', { title: 'Alice’s title' });
    await edit(bob, 'a', { title: 'Bob’s title' });
    await sync(bob);
    await sync(alice);
    expect(await conflictCount(alice)).toBe(1);

    // Bob, who was never asked anything, goes on editing the bookmark: a field nobody disagrees
    // about. The record Alice holds was taken before that, and it is what her pushes put back —
    // so it has to follow the remote, or her next push restores the version from before the note.
    await edit(bob, 'a', { note: 'Annotated by Bob' });
    await sync(bob);
    await settle([alice, bob]);

    expect(notes(bob)['a']).toBe('Annotated by Bob');
    expect(titles(bob)['a']).toBe('Bob’s title');
    // Alice still shows her own title provisionally, and has Bob's note under it.
    expect(titles(alice)['a']).toBe('Alice’s title');
    expect(notes(alice)['a']).toBe('Annotated by Bob');
    // What she is offered as Bob's version is Bob's version now — "keep theirs" must not undo
    // the note on her side either.
    useDevice(alice);
    const [conflict] = await listConflicts(alice.repo);
    expect(conflict?.theirs.type === 'bookmark' && conflict.theirs.note).toBe('Annotated by Bob');
    expect(conflict?.mine.type === 'bookmark' && conflict.mine.note).toBe('Annotated by Bob');

    // And the two have settled: nothing left to trade.
    const before = backend.remoteFingerprint();
    await sync(alice);
    await sync(bob);
    expect(backend.remoteFingerprint()).toBe(before);

    // Keeping hers then carries her title with his note, to both.
    useDevice(alice);
    await forgetConflicts(alice.repo, ['a']);
    await sync(alice, { force: true });
    await settle([alice, bob]);
    expect(titles(bob)['a']).toBe('Alice’s title');
    expect(notes(bob)['a']).toBe('Annotated by Bob');
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);

  it('does not trade revisions over a conflicted item the other device only opened', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await edit(alice, 'a', { title: 'Alice’s title' });
    await edit(bob, 'a', { title: 'Bob’s title' });
    await sync(bob);
    await sync(alice);

    // An open is not an edit, but it is a write — and it moves the remote copy away from the one
    // Alice's record holds.
    useDevice(bob);
    await bob.repo.apply([{ kind: 'update', id: 'a', patch: { openedAt: clock.now(), openCount: 1 } }]);
    await bob.repo.flush();
    await sync(bob);
    await settle([alice, bob]);

    const before = backend.remoteFingerprint();
    for (let round = 0; round < 3; round++) await settle([alice, bob]);
    expect(backend.remoteFingerprint()).toBe(before);
    expect(await conflictCount(alice)).toBe(1);
  }, 30_000);

  it('drops a conflict the other device settled by coming round to the same answer', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await edit(alice, 'a', { title: 'Agreed in the end' });
    await edit(bob, 'a', { title: 'Bob’s title' });
    await sync(bob);
    await sync(alice);
    expect(await conflictCount(alice)).toBe(1);

    // Nothing is left to choose between, so nothing is left to ask about.
    await edit(bob, 'a', { title: 'Agreed in the end' });
    await settle([bob, alice]);

    expect(await conflictCount(alice)).toBe(0);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);

  it('keeps the first disagreement on a bookmark standing when a second one settles', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await edit(alice, 'a', { title: 'Alice’s title' });
    await edit(bob, 'a', { title: 'Bob’s title' });
    await sync(bob);
    await sync(alice);
    expect(await conflictCount(alice)).toBe(1);

    // A second disagreement about the same bookmark, before anyone has chosen. Alice's base holds
    // Bob's title by now, so this merge reads her own as a change only she made — the record it
    // raises about the notes has to go on holding the titles back too.
    await edit(alice, 'a', { note: 'Alice’s note' });
    await edit(bob, 'a', { note: 'Bob’s note' });
    await sync(bob);
    await sync(alice);
    expect(await conflictCount(alice)).toBe(1);

    // Bob comes round on the note. The titles still disagree, and nobody has chosen between them.
    await edit(bob, 'a', { note: 'Alice’s note' });
    await sync(bob);
    await settle([alice, bob]);

    expect(titles(bob)['a']).toBe('Bob’s title');
    expect(await conflictCount(alice)).toBe(1);
    useDevice(alice);
    const [conflict] = await listConflicts(alice.repo);
    expect(conflict?.fields).toContain('title');
    expect(conflict?.theirs.title).toBe('Bob’s title');
    expect(titles(alice)['a']).toBe('Alice’s title');
  }, 30_000);

  it('keeps a sync conflict standing through a merge import of the same bookmark', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    useDevice(alice);
    const backup = new Map(alice.repo.items());

    await edit(alice, 'a', { title: 'Alice’s title' });
    await edit(bob, 'a', { title: 'Bob’s title' });
    await sync(bob);
    await sync(alice);
    expect(await conflictCount(alice)).toBe(1);

    // An older backup still says "Alpha", which is a disagreement with the file too. Its record
    // must not take the sync record's place: that is the one keeping Bob's title off her pushes.
    useDevice(alice);
    await applyImport(alice.repo, backup, 'merge', { now: () => clock.now() });
    await settle([alice, bob]);

    expect(titles(bob)['a']).toBe('Bob’s title');
    useDevice(alice);
    const [conflict] = await listConflicts(alice.repo);
    expect(conflict?.origin).toBeUndefined();
    expect(conflict?.theirs.title).toBe('Bob’s title');
    expect(titles(alice)['a']).toBe('Alice’s title');
  }, 30_000);

  it('holds an edit-versus-delete when the deleting device undoes it, so the edit is not overwritten', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await remove(alice, 'a');
    await edit(bob, 'a', { title: 'Still wanted' });
    await sync(bob);
    await sync(alice);
    expect(await conflictCount(alice)).toBe(1);

    // Alice's copy comes back as it was before Bob's edit. Both sides are live again, but hers
    // holds the old title, and against Bob's version that reads as a change — so the record stays,
    // and the edit stays on the remote, until somebody chooses.
    await restore(alice, 'a');
    await add(bob, 'b', 'Beta');
    await sync(bob);
    await settle([alice, bob]);

    expect(titles(bob)['a']).toBe('Still wanted');
    expect(await conflictCount(alice)).toBe(1);
    useDevice(alice);
    const [conflict] = await listConflicts(alice.repo);
    expect(conflict?.theirs.title).toBe('Still wanted');
    expect(conflict?.mine.deleted).toBeUndefined();
  }, 30_000);

  it('keeps holding an undone edit-versus-delete when the restored copy disagrees again', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await remove(alice, 'a');
    await edit(bob, 'a', { title: 'Still wanted', note: 'Bob’s note' });
    await sync(bob);
    await sync(alice);
    expect(await conflictCount(alice)).toBe(1);

    // Alice's restored copy never took Bob's note. Bob renames it again, which the next merge reads
    // as a disagreement about the title alone — and the empty note beside it as hers to send.
    await restore(alice, 'a');
    await edit(bob, 'a', { title: 'Still wanted, again' });
    await sync(bob);
    await sync(alice);
    expect(await conflictCount(alice)).toBe(1);

    // Agreeing on the title settles nothing: the copy is still the one from before Bob's edits.
    await edit(alice, 'a', { title: 'Still wanted, again' });
    await sync(alice);
    await add(bob, 'b', 'Beta');
    await sync(bob);
    await settle([alice, bob]);

    expect(notes(bob)['a']).toBe('Bob’s note');
    expect(titles(bob)['a']).toBe('Still wanted, again');
    expect(await conflictCount(alice)).toBe(1);
    useDevice(alice);
    const [conflict] = await listConflicts(alice.repo);
    expect(conflict?.kind).toBe('edit-delete');
    expect(conflict?.theirs.type === 'bookmark' && conflict.theirs.note).toBe('Bob’s note');
  }, 30_000);

  it('raises an edit-versus-delete rather than discarding either', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await edit(alice, 'a', { title: 'Still wanted' });
    await remove(bob, 'a');

    await sync(alice);
    await sync(bob);

    useDevice(bob);
    const [conflict] = await listConflicts(bob.repo);
    expect(conflict?.kind).toBe('edit-delete');
    expect(conflict?.theirs.title).toBe('Still wanted');
    expect(conflict?.mine.deleted).toBe(true);
  }, 30_000);

  it('carries an undo that came after the delete had reached both, without a prompt', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await remove(alice, 'a');
    await settle([alice, bob]);

    // The undo toast outlives the debounce: the delete is already Bob's base and Bob's vault when
    // Alice takes it back. Bob deleted nothing — there is no edit-versus-delete to ask him about.
    await restore(alice, 'a');
    await settle([alice, bob]);

    expect(liveIds(bob)).toEqual(['a']);
    expect(await conflictCount(alice)).toBe(0);
    expect(await conflictCount(bob)).toBe(0);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);

  it('carries an undo that has to be merged on the device that made it', async () => {
    await add(alice, 'a', 'Alpha');
    await add(alice, 'b', 'Beta');
    await settle([alice, bob]);
    await remove(alice, 'a');
    await settle([alice, bob]);

    // Bob pushes something unrelated before Alice's undo goes out, so it is Alice who merges — and
    // her outbound view must carry the restore rather than the tombstone it replaced.
    await restore(alice, 'a');
    await edit(bob, 'b', { title: 'Edited on Bob' });
    await sync(bob);
    await settle([alice, bob]);

    expect(liveIds(alice)).toEqual(['a', 'b']);
    expect(liveIds(bob)).toEqual(['a', 'b']);
    expect(await conflictCount(alice)).toBe(0);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);

  it('settles "keep mine" on an edit-versus-delete without asking the deleting device again', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await remove(alice, 'a');
    await edit(bob, 'a', { title: 'Still wanted' });
    await sync(alice);
    await sync(bob);
    expect(await conflictCount(bob)).toBe(1);

    // Bob keeps the edit. Alice's base is her own tombstone and her vault still holds it, so the
    // edit arriving is a restore she has nothing to say about (§6.5: only the device that found the
    // divergence is prompted).
    useDevice(bob);
    await forgetConflicts(bob.repo, ['a']);
    await sync(bob, { force: true });
    await settle([alice, bob]);

    expect(await conflictCount(alice)).toBe(0);
    expect(titles(alice)['a']).toBe('Still wanted');
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);

  it('recovers from a remote left half-written by an interrupted push', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await add(alice, 'b', 'Beta');
    // The remote is left holding a header that promises bucket contents which are not there. A
    // device pulling now must *notice* — that is what the tags are for — rather than merge a
    // half-vault and push the result back as the truth.
    await backend.tear(async () => {
      await sync(alice);
    });

    await sync(bob);
    await settle([alice, bob]);

    expect(liveIds(alice)).toEqual(['a', 'b']);
    expect(liveIds(bob)).toEqual(['a', 'b']);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  it('does nothing, and writes nothing, when neither side has moved', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    const before = backend.remoteFingerprint();
    await sync(alice);
    await sync(bob);
    expect(backend.remoteFingerprint()).toBe(before);
  }, 30_000);

  it('keeps syncing, and keeps both tag lists, over a bookmark of the wrong shape an older import let in', async () => {
    // What an earlier version's import of a crafted file left behind (ARCHITECTURE §3.3): a bookmark
    // whose tags are a number, in Alice's vault and pushed exactly as it was. Before reads tidied
    // it, every computer holding it lost its tag list and search, and the one that had to merge it
    // failed every sync from then on — a delete did not help, as the tombstone kept the tags.
    await add(alice, 'own', 'Own');
    useDevice(alice);
    const crafted = { ...alice.repo.getItem('own'), id: 'evil', title: 'Crafted', tags: 5 };
    await applyImport(alice.repo, new Map([['evil', crafted as unknown as VaultItem]]), 'merge', {
      now: () => clock.now(),
    });
    await alice.repo.flush();
    const phases: string[] = [(await sync(alice)).phase];

    // Alice runs this build from here on: her next unlock reads what she stored.
    alice = await unlockWith(alice, PASSWORD);
    phases.push((await sync(bob)).phase);
    for (const device of [alice, bob]) {
      useDevice(device);
      expect(allTags(device.repo.items()), device.name).toEqual([]);
      expect(device.repo.search('crafted').map((hit) => hit.item.id), device.name).toEqual(['evil']);
    }

    await edit(bob, 'own', { title: 'Edited on Bob', tags: ['kept'] });
    for (const device of [bob, alice, bob, alice]) phases.push((await sync(device)).phase);
    expect(titles(alice)['own']).toBe('Edited on Bob');

    await remove(alice, 'evil');
    for (const device of [alice, bob, alice, bob]) phases.push((await sync(device)).phase);
    expect(liveIds(bob)).toEqual(['own']);
    useDevice(bob);
    expect(allTags(bob.repo.items())).toEqual([{ tag: 'kept', count: 1 }]);
    expect(phases.every((phase) => phase === 'idle'), phases.join(' ')).toBe(true);
  }, 60_000);

  it('keeps syncing, and writes files it restores, over items under an id no build gives', async () => {
    // What an earlier version's import of a crafted file left behind (ARCHITECTURE §3.3): a folder
    // named after the top level itself and a bookmark with an empty id, pushed as they were. Every
    // computer that read them kept them, and wrote them into a sync file its own restore refused.
    await add(alice, 'own', 'Own');
    useDevice(alice);
    const own = alice.repo.getItem('own');
    const crafted = [
      { ...own, id: ROOT_ID, type: 'folder', url: undefined, title: 'Crafted' },
      { ...own, id: '', title: 'Crafted' },
    ] as unknown as VaultItem[];
    await applyImport(alice.repo, new Map(crafted.map((item) => [item.id, item])), 'merge', {
      now: () => clock.now(),
    });
    await alice.repo.flush();
    const phases: string[] = [(await sync(alice)).phase];

    // Alice runs this build from here on: her next unlock reads what she stored.
    alice = await unlockWith(alice, PASSWORD);
    phases.push((await sync(bob)).phase);
    await edit(bob, 'own', { title: 'Edited on Bob' });
    for (const device of [bob, alice, bob, alice]) phases.push((await sync(device)).phase);
    expect(titles(alice)['own']).toBe('Edited on Bob');
    expect(phases.every((phase) => phase === 'idle'), phases.join(' ')).toBe(true);

    for (const device of [alice, bob]) {
      expect(liveIds(device), device.name).toEqual(['own']);
      const file = new TextDecoder().decode(
        encodeVault(await device.repo.sealSnapshot(device.repo.items())),
      );
      const restored = await openVaultFile(parseVaultFile(file), PASSWORD);
      expect([...restored.keys()], device.name).toEqual(['own']);
    }
  }, 60_000);

  it('settles, trades no pushes and loses nothing else, over a script an older import saved', async () => {
    // What an earlier version's import of a crafted file left behind (ARCHITECTURE §3.3): bookmarks
    // whose addresses are a script and a page of their own, one of them tagged and one deleted again.
    // Alice holds them in memory until she unlocks on this build, and sends them, as a computer on
    // that version does; Bob reads what she sends, and leaves them out.
    await add(alice, 'own', 'Own');
    await add(alice, 'other', 'Other');
    await settle([alice, bob]);
    useDevice(alice);
    const own = alice.repo.getItem('own');
    const crafted = [
      { ...own, id: 'script', url: 'Java\nScript:alert(1)', tags: ['crafted'] },
      { ...own, id: 'page', url: ' data:text/html,x', deleted: true, deletedAt: clock.now() },
    ] as unknown as VaultItem[];
    await applyImport(alice.repo, new Map(crafted.map((item) => [item.id, item])), 'merge', {
      now: () => clock.now(),
    });
    await alice.repo.flush();

    const phases: string[] = [(await sync(alice)).phase];
    /** Sync both twice over, with the remote left exactly as it was. */
    const nothingMoves = async (why: string): Promise<void> => {
      const before = backend.remoteFingerprint();
      for (const device of [bob, alice, bob, alice]) phases.push((await sync(device)).phase);
      expect(backend.remoteFingerprint(), why).toBe(before);
    };
    await nothingMoves('after the crafted file');
    expect(liveIds(bob)).toEqual(['other', 'own']);
    useDevice(bob);
    expect(allTags(bob.repo.items())).toEqual([]);

    // Her edit reaches him, and he has nothing to send back for it.
    await edit(alice, 'own', { title: 'Edited on Alice' });
    phases.push((await sync(alice)).phase);
    await nothingMoves('after an edit on Alice');
    expect(titles(bob)).toEqual({ other: 'Other', own: 'Edited on Alice' });

    // His goes out without them. She still holds them and says so once, and that is the end of it.
    await edit(bob, 'other', { title: 'Edited on Bob' });
    for (const device of [bob, alice]) phases.push((await sync(device)).phase);
    await nothingMoves('after an edit on Bob');
    expect(titles(alice)).toMatchObject({ other: 'Edited on Bob', own: 'Edited on Alice' });

    // Alice runs this build from here on: her next unlock reads what she stored, and neither the
    // reading nor the sync after it is a change.
    alice = await unlockWith(alice, PASSWORD);
    expect(liveIds(alice)).toEqual(['other', 'own']);
    await nothingMoves('after Alice unlocks');

    await edit(alice, 'own', { title: 'Edited again' });
    for (const device of [alice, bob, alice, bob]) phases.push((await sync(device)).phase);
    for (const device of [alice, bob]) {
      expect(await conflictCount(device), device.name).toBe(0);
      expect(titles(device), device.name).toEqual({ other: 'Edited on Bob', own: 'Edited again' });
      useDevice(device);
      const file = new TextDecoder().decode(
        encodeVault(await device.repo.sealSnapshot(device.repo.items())),
      );
      const restored = await openVaultFile(parseVaultFile(file), PASSWORD);
      expect([...restored.keys()].sort(), device.name).toEqual(['other', 'own']);
    }
    expect(phases.every((phase) => phase === 'idle'), phases.join(' ')).toBe(true);
  }, 60_000);

  it('follows the other device’s copy while a conflict waits on a bookmark this vault has left out', async () => {
    // Both held 'a' when a crafted file an earlier version imported made Alice's copy a script, and
    // Bob edited his: she was asked. Her next unlock leaves her copy out (§3.3), and the record is
    // all that keeps his on the remote.
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    useDevice(alice);
    const header = alice.repo.header();
    const script = { ...alice.repo.getItem('a'), url: 'javascript:alert(1)' } as VaultItem;
    await alice.repo.replaceAll(new Map([['a', script]]), {
      ...header,
      vaultRev: header.vaultRev + 1,
    });
    useDevice(bob);
    await bob.repo.apply([
      { kind: 'update', id: 'a', patch: { title: 'Bob’s title', url: 'https://example.com/bob' } },
    ]);
    await bob.repo.flush();
    await sync(bob);
    await sync(alice);
    expect(await conflictCount(alice)).toBe(1);
    alice = await unlockWith(alice, PASSWORD);
    expect(liveIds(alice)).toEqual([]);

    // He only opens it. That is not an edit, and nothing she has to say about it.
    useDevice(bob);
    await bob.repo.apply([
      { kind: 'update', id: 'a', patch: { openedAt: clock.now(), openCount: 7 } },
    ]);
    await bob.repo.flush();
    await sync(bob);
    const before = backend.remoteFingerprint();
    for (const device of [alice, bob, alice, bob]) await sync(device);
    expect(backend.remoteFingerprint()).toBe(before);

    expect(await conflictCount(alice)).toBe(1);
    useDevice(alice);
    expect((await listConflicts(alice.repo))[0]?.theirs).toMatchObject({
      title: 'Bob’s title',
      openCount: 7,
    });
  }, 60_000);
});

/* ---------------------------------------------------------------- an answer during a sync */

describe('a conflict answered while a sync is running (§6.5)', () => {
  /** Alice and Bob gave 'a' different titles, and Bob found it: he holds the record. */
  async function disagree(): Promise<void> {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await edit(alice, 'a', { title: 'Alice’s title' });
    await edit(bob, 'a', { title: 'Bob’s title' });
    await sync(alice);
    await sync(bob);
    expect(await conflictCount(bob)).toBe(1);
  }

  /**
   * Bob answers while `held` is stopped, as `syncing.resolve` does: the answer, then a forced sync.
   *
   * The run goes on only after the answer has had every chance to land beside it — an answer that
   * does not wait for the run is written well within those turns.
   */
  async function answerDuring(
    held: HeldSync,
    answer: (conflict: Conflict) => Mutation[],
  ): Promise<void> {
    await held.reached;
    useDevice(bob);
    const answering = (async () => {
      await settleConflicts(bob.repo, ['a'], answer);
      await syncNow({ force: true });
    })();
    for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
    held.release();
    await Promise.all([held.run, answering]);
  }

  const keepMine = (): Mutation[] => [];

  it('is not undone by the merge that was running, when Bob keeps his', async () => {
    await disagree();
    // Something for Bob's run to merge.
    await add(alice, 'c', 'Unrelated');
    await sync(alice);

    await answerDuring(syncHeld(bob, 'pullLight'), keepMine);
    expect(await conflictCount(bob)).toBe(0);

    await settle([alice, bob]);
    expect(await conflictCount(bob)).toBe(0);
    expect(titles(alice)['a']).toBe('Bob’s title');
    expect(liveIds(alice)).toEqual(['a', 'c']);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);

  it('goes out without another change on Bob, when it lands while his push is under way', async () => {
    await disagree();
    // Something for Bob's run to push, with the remote where he left it.
    await add(bob, 'c', 'Unrelated');

    await answerDuring(syncHeld(bob, 'pushLight'), keepMine);
    expect(await conflictCount(bob)).toBe(0);

    await sync(alice);
    expect(titles(alice)['a']).toBe('Bob’s title');
    expect(liveIds(alice)).toEqual(['a', 'c']);
  }, 30_000);

  it('adds one copy for "keep both", and is not asked again', async () => {
    await disagree();
    await add(alice, 'c', 'Unrelated');
    await sync(alice);

    await answerDuring(syncHeld(bob, 'pullLight'), (conflict) => [
      {
        kind: 'add',
        input: {
          type: 'bookmark',
          url: conflict.theirs.type === 'bookmark' ? conflict.theirs.url : 'https://example.com/',
          title: `${conflict.theirs.title} (conflicted copy)`,
        },
      },
    ]);
    expect(await conflictCount(bob)).toBe(0);

    await settle([alice, bob]);
    expect(await conflictCount(bob)).toBe(0);
    expect(Object.values(titles(bob)).sort()).toEqual([
      'Alice’s title (conflicted copy)',
      'Bob’s title',
      'Unrelated',
    ]);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);
});

/* ---------------------------------------------------------------- a push not finished */

describe('a push another computer has not finished (§6.3)', () => {
  it('is waited for by the device that pulls it, and finished by the device that made it', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    // Bob has not heard of `b` when the next push goes wrong, so his base is a revision behind and
    // his next sync has to *read* the remote rather than only push to it. That is where a torn
    // remote used to be taken for another vault — or, on Drive, written over with Bob's copy, which
    // Alice's next merge read as `b` having been deleted.
    await add(alice, 'b', 'Beta');
    await sync(alice);
    await edit(alice, 'a', { title: 'Alpha, edited' });
    await backend.tear(async () => {
      await sync(alice);
    });
    const torn = backend.remoteFingerprint();

    const waiting = await sync(bob);
    expect(waiting.error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);
    expect(titles(bob)).toEqual({ a: 'Alpha' });

    expect((await sync(alice)).error).toBeNull();
    await settle([alice, bob]);
    expect(titles(bob)).toEqual({ a: 'Alpha, edited', b: 'Beta' });
    expect(titles(alice)).toEqual({ a: 'Alpha, edited', b: 'Beta' });
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  it('is never published over: a push that would vouch for its bucket waits instead', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await edit(alice, 'a', { title: 'Alpha, edited' });
    await backend.tear(async () => {
      await sync(alice);
    });
    const torn = backend.remoteFingerprint();

    // Bob changes something else entirely. On Chrome sync his push leaves `a`'s bucket in place and
    // writes a header that vouches for it — over bytes that are Alice's. That used to go through,
    // and the split was for good: Alice found a remote she could not open and that was not hers to
    // finish, and Bob's next pull found the same.
    await add(bob, 'z', 'Zeta');
    const waiting = await sync(bob);
    expect(waiting.error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);

    expect((await sync(alice)).error).toBeNull();
    await settle([alice, bob]);
    expect(titles(alice)).toEqual({ a: 'Alpha, edited', z: 'Zeta' });
    expect(titles(bob)).toEqual({ a: 'Alpha, edited', z: 'Zeta' });
    expect(fingerprint(alice)).toEqual(fingerprint(bob));

    // And it goes on syncing: nothing is left torn underneath.
    await edit(bob, 'a', { title: 'Alpha, edited back' });
    await settle([alice, bob]);
    expect(titles(alice)['a']).toBe('Alpha, edited back');
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  it('is finished by the device that made it when that push followed a merge', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    // Alice's push goes out over a remote she has just merged, not over her base — so on her next
    // sync the remote still looks moved, and she reads it back torn by her own push. Only the
    // record of that push tells her it is hers to finish; without it every computer would wait.
    await add(bob, 'z', 'Zeta');
    await sync(bob);
    await edit(alice, 'a', { title: 'Alpha, edited' });
    await backend.tear(async () => {
      await sync(alice);
    });

    expect((await sync(alice)).error).toBeNull();
    await settle([alice, bob]);
    expect(titles(bob)).toEqual({ a: 'Alpha, edited', z: 'Zeta' });
    expect(titles(alice)).toEqual({ a: 'Alpha, edited', z: 'Zeta' });
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  /*
   * Between the push that was cut short and the sync that finishes it, Alice tries to move to the
   * other backend, and the move does not happen: the connection drops half way through its upload,
   * or what it uploaded does not read back. Its push into the target goes through the same record
   * of an unfinished push, and the move used to leave its own there, or none — and Alice, the one
   * computer that could finish hers, found nothing pointing at it and waited like everyone else.
   * Her push follows a merge, as above, so that it is the record and nothing else that tells her.
   */
  it.each(['offline', 'verify'] as const)(
    'is finished by the device that made it after a move away that failed (%s)',
    async (how) => {
      await add(alice, 'a', 'Alpha');
      await settle([alice, bob]);
      await add(bob, 'z', 'Zeta');
      await sync(bob);
      await edit(alice, 'a', { title: 'Alpha, edited' });
      await backend.tear(async () => {
        await sync(alice);
      });

      const here = backend.provider().id;
      const there = here === 'chrome' ? 'drive' : 'chrome';
      useDevice(alice);
      await writeSettings({ ...(await readSettings()), providerId: here });
      resetSync();
      const moved = await migrateProvider(there, {
        repository: () => Promise.resolve(alice.repo),
        provider: (id) => (id === there ? uploadNotSeenThrough(there, how) : backend.provider()),
        now: () => clock.now(),
      });
      expect(moved).toMatchObject({ ok: false, providerId: here, reason: how });

      // Something to send, so that on Chrome sync Bob reads the torn copy at all — later than the
      // copy of `z` Alice merged, as an edit made after it is on any real clock.
      clock.advance(1_000);
      await edit(bob, 'z', { title: 'Zeta, Bob' });
      expect((await sync(bob)).error).toBe(chosen.cannotRead);
      expect((await sync(alice)).error).toBeNull();
      await settle([alice, bob]);
      expect(titles(bob)).toEqual({ a: 'Alpha, edited', z: 'Zeta, Bob' });
      expect(fingerprint(alice)).toEqual(fingerprint(bob));
    },
    60_000,
  );

  it('is not taken for another vault when the bucket it was writing opens under no key at all', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await add(alice, 'b', 'Beta');
    await sync(alice);

    // Long notes in `a`'s bucket (`x13` and `x20` hash into it too) take it past one sync part, so
    // the push that stops half way leaves the old header listing one part over the first of two new
    // ones — a ciphertext cut short, which opens under nothing. What tells it from another vault is
    // everything else.
    await edit(alice, 'a', { note: noise(1, 4_096) });
    await add(alice, 'x13', 'Beside Alpha');
    await edit(alice, 'x13', { note: noise(2, 4_096) });
    await add(alice, 'x20', 'Also beside Alpha');
    await edit(alice, 'x20', { note: noise(3, 4_096) });
    await backend.tear(async () => {
      await sync(alice);
    });

    expect((await sync(bob)).error).toBe(chosen.cannotRead);
    expect((await sync(alice)).error).toBeNull();
    await settle([alice, bob]);
    expect(liveIds(bob)).toEqual(['a', 'b', 'x13', 'x20']);
    expect(notes(bob)['a']).toBe(noise(1, 4_096));
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  it.runIf(chosen.midway !== undefined)(
    'is waited for while it is still arriving, not taken for another vault',
    async () => {
      await add(alice, 'a', 'Alpha');
      await settle([alice, bob]);
      await add(alice, 'b', 'Beta');
      await sync(alice);
      await edit(alice, 'a', { title: 'Alpha, edited' });

      // Chrome replicates a push key by key, so Bob can hold its new parts for the seconds — or,
      // with the pushing computer gone, the days — before its header reaches him.
      let during: SyncStatus | null = null;
      let unchanged = false;
      // Alice's own status is not asserted: the two devices share one engine module, so the run set
      // aside reports whatever error Bob's left behind. Her push is what `settle` shows landed.
      await syncMidway(alice, async () => {
        const before = backend.remoteFingerprint();
        during = await sync(bob);
        unchanged = backend.remoteFingerprint() === before;
      });

      expect((during as SyncStatus | null)?.error).toBe('REMOTE_UNFINISHED');
      expect(unchanged).toBe(true);
      expect(titles(bob)).toEqual({ a: 'Alpha' });

      expect((await sync(alice)).error).toBeNull();
      await settle([alice, bob]);
      expect(titles(bob)).toEqual({ a: 'Alpha, edited', b: 'Beta' });
      expect(fingerprint(alice)).toEqual(fingerprint(bob));
    },
    60_000,
  );

  /*
   * A replace import and its undo install items as they were, with no new stamp — so the undo puts
   * a bucket back exactly as the header still lists it, over the bytes the import's own push left
   * when it stopped short of that header. By its tag, the push that finishes it has nothing to
   * write for that bucket, and it finds its own bytes there.
   */
  it('is finished by the device that made it after an undone import put that bucket back', async () => {
    await add(alice, 'a', 'Alpha');
    await add(alice, 'b', 'Beta');
    await settle([alice, bob]);

    useDevice(alice);
    const imported = new Map(alice.repo.items());
    imported.set('a', { ...imported.get('a')!, title: 'Alpha, imported' });
    await applyImport(alice.repo, imported, 'replace', { now: () => clock.now() });
    await backend.tear(async () => {
      await sync(alice);
    });
    useDevice(alice);
    await restoreRollback(alice.repo, clock.now());

    expect((await sync(alice)).error).toBeNull();
    await add(bob, 'z', 'Zeta');
    expect((await sync(bob)).error).toBeNull();
    await settle([alice, bob]);
    expect(titles(alice)).toEqual({ a: 'Alpha', b: 'Beta', z: 'Zeta' });
    expect(titles(bob)).toEqual(titles(alice));
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  // The same, where the import had emptied the bucket: its push removed the part, and the undo
  // brought back a bucket the header lists and the area does not have.
  it('is finished by the device that made it when the undone import had emptied that bucket', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    useDevice(alice);
    const imported = new Map(alice.repo.items());
    imported.delete('a');
    await applyImport(alice.repo, imported, 'replace', { now: () => clock.now() });
    await backend.tear(async () => {
      await sync(alice);
    });
    useDevice(alice);
    await restoreRollback(alice.repo, clock.now());

    expect((await sync(alice)).error).toBeNull();
    await add(bob, 'z', 'Zeta');
    expect((await sync(bob)).error).toBeNull();
    await settle([alice, bob]);
    expect(titles(alice)).toEqual({ a: 'Alpha', z: 'Zeta' });
    expect(titles(bob)).toEqual(titles(alice));
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  /*
   * A push that failed outright leaves its record behind as surely as one cut short, and the
   * revision in it is a small number every computer counts up one edit at a time. Bob's push cut
   * short at that same revision is not Alice's to finish: she never merged what Bob pushed before
   * it, and her copy pushed over it would read on Bob as those pushes undone.
   */
  it('is not taken for its own by a device whose push at the same revision never left', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    for (const title of ['A1', 'A2', 'A3']) await edit(alice, 'a', { title });
    backend.dropNextPush();
    expect((await sync(alice)).error).not.toBeNull();
    useDevice(alice);
    const failedAt = alice.repo.header().vaultRev;

    await add(bob, 'x', 'Xray');
    expect((await sync(bob)).error).toBeNull();
    for (let n = 0; bob.repo.header().vaultRev + 1 < failedAt; n++) {
      await edit(bob, 'x', { note: `Note ${String(n)}` });
      expect((await sync(bob)).error).toBeNull();
    }
    await edit(bob, 'x', { title: 'Xray, edited' });
    await backend.tear(async () => {
      await sync(bob);
    });
    expect(bob.repo.header().vaultRev).toBe(failedAt);
    const torn = backend.remoteFingerprint();

    expect((await sync(alice)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);

    expect((await sync(bob)).error).toBeNull();
    await settle([alice, bob]);
    expect(titles(alice)).toEqual({ a: 'A3', x: 'Xray, edited' });
    expect(titles(bob)).toEqual(titles(alice));
    expect(await conflictCount(bob)).toBe(0);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  /*
   * A record says what this computer pushed over, not whose bytes are there. On Drive, Alice's
   * upload that never left matches Bob's cut short at the same revision over the same file, and
   * she pushes over it — losing nothing, because the file under it is one both had merged and Bob
   * still holds what his upload carried. On Chrome sync the record has to name the torn bucket as
   * well, and hers never wrote it: she waits, and Bob finishes.
   */
  it('loses nothing when a device whose own push over that remote never left meets it', async () => {
    await add(alice, 'a', 'Alpha');
    await add(alice, 'b', 'Beta');
    await settle([alice, bob]);
    await edit(alice, 'a', { title: 'Alpha, Alice' });
    backend.dropNextPush();
    expect((await sync(alice)).error).not.toBeNull();
    await edit(bob, 'b', { title: 'Beta, Bob' });
    await backend.tear(async () => {
      await sync(bob);
    });
    const torn = backend.remoteFingerprint();

    const met = await sync(alice);
    if (chosen.midway === undefined) {
      expect(met.error).toBeNull();
      expect(backend.remoteFingerprint()).not.toBe(torn);
    } else {
      expect(met.error).toBe('REMOTE_UNFINISHED');
      expect(backend.remoteFingerprint()).toBe(torn);
    }

    await settle([alice, bob]);
    expect(titles(alice)).toEqual({ a: 'Alpha, Alice', b: 'Beta, Bob' });
    expect(titles(bob)).toEqual(titles(alice));
    expect(await conflictCount(bob)).toBe(0);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  /*
   * And while Bob's push is still arriving, on Chrome sync. Alice's record names the header his push
   * is going over, but not the bucket it is writing: her push never wrote a byte, and that bucket
   * was never hers. Written back over while his parts are still arriving, his header
   * lands afterwards and lists bytes that are gone — and the two are split for good.
   */
  it.runIf(chosen.midway !== undefined)(
    'is not finished by a device whose own push over that header never left',
    async () => {
      await add(alice, 'a', 'Alpha');
      await add(alice, 'b', 'Beta');
      await settle([alice, bob]);
      await edit(alice, 'a', { title: 'Alpha, Alice' });
      backend.dropNextPush();
      expect((await sync(alice)).error).not.toBeNull();

      await edit(bob, 'b', { title: 'Beta, Bob' });
      let during: SyncStatus | null = null;
      let unchanged = false;
      await syncMidway(bob, async () => {
        const before = backend.remoteFingerprint();
        during = await sync(alice);
        unchanged = backend.remoteFingerprint() === before;
      });
      expect((during as SyncStatus | null)?.error).toBe('REMOTE_UNFINISHED');
      expect(unchanged).toBe(true);

      await settle([alice, bob]);
      expect(titles(alice)).toEqual({ a: 'Alpha, Alice', b: 'Beta, Bob' });
      expect(titles(bob)).toEqual(titles(alice));
      expect(fingerprint(alice)).toEqual(fingerprint(bob));
    },
    60_000,
  );

  /*
   * A move into the backend makes the same judgement the engine does, and has to make it the same
   * way. Called another vault, it was offered with the two answers to that beside it — one of which
   * deletes the synced copy — and it was this vault, with another computer's push in it.
   */
  describe.runIf(chosen.midway !== undefined)('met by a move into that backend', () => {
    async function movesBob(options: { replaceExisting?: boolean } = {}): Promise<{
      result: MigrationResult;
      untouched: boolean;
    }> {
      useDevice(bob);
      resetSync();
      const before = backend.remoteFingerprint();
      const result = await migrateProvider('chrome', {
        repository: () => Promise.resolve(bob.repo),
        provider: () => backend.provider(),
        now: () => clock.now(),
        ...options,
      });
      return { result, untouched: backend.remoteFingerprint() === before };
    }

    beforeEach(async () => {
      await add(alice, 'a', 'Alpha');
      await add(alice, 'b', 'Beta');
      await settle([alice, bob]);
      useDevice(bob);
      await writeSettings({ ...(await readSettings()), providerId: 'drive' });
      await edit(alice, 'a', { title: 'Alpha, Alice' });
    });

    it('is not taken for another vault when it was cut short, and is not replaced', async () => {
      await backend.tear(async () => {
        await sync(alice);
      });

      for (const replaceExisting of [false, true]) {
        const { result, untouched } = await movesBob({ replaceExisting });
        expect(result).toEqual({ ok: false, providerId: 'drive', reason: 'unfinished' });
        expect(untouched).toBe(true);
      }
      useDevice(bob);
      expect((await readSettings()).providerId).toBe('drive');
    }, 60_000);

    it('is not taken for another vault while it is still arriving', async () => {
      let moved: Awaited<ReturnType<typeof movesBob>> | null = null;
      await syncMidway(alice, async () => {
        moved = await movesBob();
      });

      expect(moved).toEqual({
        result: { ok: false, providerId: 'drive', reason: 'unfinished' },
        untouched: true,
      });
      useDevice(bob);
      expect((await readSettings()).providerId).toBe('drive');
    }, 60_000);
  });

  /*
   * A copy the pull cannot read at all, met by a move into that backend: on Chrome sync a part the
   * header lists and the area does not have — a push cut short after it shrank a bucket — and on
   * Drive a file cut short in upload. The move judges it as the engine does, in the engine's terms,
   * and writes nothing; it used to say only "that did not work".
   */
  it('cannot be read on its pull, and a move into that backend says so in the engine’s terms', async () => {
    await add(alice, 'a', 'Alpha');
    await add(alice, 'x13', 'Beside Alpha');
    await add(alice, 'x20', 'Also beside Alpha');
    for (const [id, seed] of [['a', 1], ['x13', 2], ['x20', 3]] as const) {
      await edit(alice, id, { note: noise(seed, 4_096) });
    }
    await settle([alice, bob]);
    for (const id of ['a', 'x13', 'x20']) await edit(alice, id, { note: '' });
    await backend.tear(async () => {
      await sync(alice);
    });

    const target = backend.provider().id;
    const from = target === 'chrome' ? 'drive' : 'chrome';
    useDevice(bob);
    await writeSettings({ ...(await readSettings()), providerId: from });
    resetSync();
    const before = backend.remoteFingerprint();
    for (const replaceExisting of [false, true]) {
      const result = await migrateProvider(target, {
        repository: () => Promise.resolve(bob.repo),
        provider: () => backend.provider(),
        now: () => clock.now(),
        replaceExisting,
      });
      expect(result).toEqual({
        ok: false,
        providerId: from,
        reason: chosen.cannotRead === 'REMOTE_UNFINISHED' ? 'unfinished' : 'unreadable',
      });
    }
    expect(backend.remoteFingerprint()).toBe(before);
    useDevice(bob);
    expect((await readSettings()).providerId).toBe(from);
  }, 60_000);

  /*
   * The same copy, another vault's: what of it can be read is nothing of this vault's, and a move
   * into the backend says so as the engine does — a different vault, with the answers to one, of
   * which taking the area is the one that clears it. Said to be this vault's unfinished push, it
   * offered nothing to do but wait for a computer this vault does not have.
   */
  it.runIf(chosen.midway !== undefined)(
    'is another vault to a move into that backend when nothing that can be read of it is this vault’s',
    async () => {
      await add(alice, 'a', 'Alpha');
      await settle([alice, bob]);
      await tornByAnotherVault();
      useDevice(bob);
      await writeSettings({ ...(await readSettings()), providerId: 'drive' });
      resetSync();
      const torn = backend.remoteFingerprint();
      const deps = {
        repository: () => Promise.resolve(bob.repo),
        provider: () => backend.provider(),
        now: () => clock.now(),
      };

      expect(await migrateProvider('chrome', deps)).toEqual({
        ok: false,
        providerId: 'drive',
        reason: 'mismatch',
      });
      expect(backend.remoteFingerprint()).toBe(torn);

      expect((await migrateProvider('chrome', { ...deps, replaceExisting: true })).ok).toBe(true);
      expect(backend.remoteFingerprint()).not.toBe(torn);
      expect((await sync(alice)).error).toBeNull();
      expect(titles(alice)).toEqual({ a: 'Alpha' });
    },
    60_000,
  );
});

/* ---------------------------------------------------------------- nothing whole to judge by */

/*
 * A vault with something in every bucket, and a push that changes the part count of every one of
 * them and stops before its header: a replace import or its undo, the purge after everything was
 * deleted. On Chrome sync that leaves the old header over no whole bucket and no empty one, and
 * nothing that can be read of it says whose it is (§6.3). It is this vault's own push — the likeliest
 * such copy there is — and it is waited for, and finished by the computer that made it. Judged on
 * nothing in it being recognisable, it was reported as another vault: that computer could no longer
 * finish it, and the answers to a mismatch put an older copy of the vault over it everywhere.
 */
describe('a torn copy with nothing whole in it to judge by (§6.3)', () => {
  /** Enough bookmarks that every bucket holds one, added in one go. */
  async function fill(device: Device): Promise<void> {
    useDevice(device);
    await device.repo.apply(
      Array.from({ length: 120 }, (_, n) => ({
        kind: 'add' as const,
        input: {
          type: 'bookmark' as const,
          id: `f${String(n)}`,
          url: `https://example.com/f${String(n)}`,
          title: `F${String(n)}`,
        },
      })),
    );
    await device.repo.flush();
    expect(device.repo.header().buckets.every((meta) => meta.parts > 0)).toBe(true);
  }

  /**
   * Alice's last change reaches the synced copy and not Bob; then a replace import empties her vault,
   * and its push is cut short — on Chrome sync after it removed every part, before the header.
   */
  async function emptiedByImport(device: Device): Promise<void> {
    await edit(device, 'f0', { title: 'F0, edited' });
    expect((await sync(device)).error).toBeNull();
    useDevice(device);
    await applyImport(device.repo, new Map(), 'replace', { now: () => clock.now() });
    await backend.tear(async () => {
      await sync(device);
    });
  }

  /** Everything deleted and synced, then the tombstones purged and that push cut short. */
  async function purgedAll(): Promise<void> {
    useDevice(alice);
    await alice.repo.apply(alice.repo.getAll().map((item) => ({ kind: 'delete' as const, id: item.id })));
    await alice.repo.flush();
    expect((await sync(alice)).error).toBeNull();
    useDevice(alice);
    // Every tombstone, however new: the housekeeping purge, a day of tombstone age early.
    await alice.repo.purge(-1);
    await alice.repo.flush();
    await backend.tear(async () => {
      await sync(alice);
    });
  }

  /** The overwrite answer to a mismatch, as Settings sends it, answered by the worker on `device`. */
  async function overwrite(device: Device): Promise<SyncStatus> {
    useDevice(device);
    configure(device, backend.provider());
    return await replaceRemote('mismatch');
  }

  beforeEach(async () => {
    await fill(alice);
    await settle([alice, bob]);
  });

  it('is waited for when a replace import emptied it', async () => {
    await emptiedByImport(alice);
    const torn = backend.remoteFingerprint();
    expect((await sync(bob)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);
  }, 60_000);

  it('is not overwritten on request, and is finished by its computer after the import is undone', async () => {
    await emptiedByImport(alice);
    useDevice(alice);
    await restoreRollback(alice.repo, clock.now());
    const torn = backend.remoteFingerprint();

    expect((await sync(bob)).error).toBe(chosen.cannotRead);
    expect((await overwrite(bob)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);

    await settle([alice, bob]);
    expect(titles(alice)['f0']).toBe('F0, edited');
    expect(titles(bob)['f0']).toBe('F0, edited');
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  // Her push follows a merge of Bob's password change, so it is her record, and nothing else, that
  // tells her to finish it.
  it('is finished by the computer that made it when that push followed a merge', async () => {
    await changePassword(bob, PASSWORD, 'another reasonably long master password');
    expect((await sync(bob)).error).toBeNull();
    useDevice(alice);
    await applyImport(alice.repo, new Map(), 'replace', { now: () => clock.now() });
    await backend.tear(async () => {
      await sync(alice);
    });

    expect((await sync(alice)).error).toBeNull();
    await settle([alice, bob]);
    expect(liveIds(alice)).toEqual([]);
    expect(liveIds(bob)).toEqual([]);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  it('is waited for when the purge after everything was deleted was cut short', async () => {
    await purgedAll();
    const torn = backend.remoteFingerprint();
    expect((await sync(bob)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);
  }, 60_000);

  it('keeps everything deleted when the overwrite answer is asked for over it', async () => {
    await purgedAll();
    expect((await sync(bob)).error).toBe(chosen.cannotRead);
    expect((await overwrite(bob)).error).toBe(chosen.cannotRead);

    await settle([alice, bob]);
    expect(liveIds(alice)).toEqual([]);
    expect(liveIds(bob)).toEqual([]);
  }, 60_000);

  it('is not taken for another vault by a move into that backend, and is not replaced', async () => {
    await emptiedByImport(alice);
    const target = backend.provider().id;
    const from = target === 'chrome' ? 'drive' : 'chrome';
    useDevice(bob);
    await writeSettings({ ...(await readSettings()), providerId: from });
    resetSync();
    const torn = backend.remoteFingerprint();

    for (const replaceExisting of [false, true]) {
      const result = await migrateProvider(target, {
        repository: () => Promise.resolve(bob.repo),
        provider: () => backend.provider(),
        now: () => clock.now(),
        replaceExisting,
      });
      expect(result).toEqual({
        ok: false,
        providerId: from,
        reason: chosen.cannotRead === 'REMOTE_UNFINISHED' ? 'unfinished' : 'unreadable',
      });
    }
    expect(backend.remoteFingerprint()).toBe(torn);
    expect((await sync(alice)).error).toBeNull();
  }, 60_000);

  /*
   * Chrome replicates a push key by key, and a push into an area that was emptied first — a replace
   * of the synced copy, a move with `replaceExisting` — writes every part anew: Bob can hold its
   * header and none of its parts.
   */
  it.runIf(chosen.midway !== undefined)(
    'is waited for while a push into an emptied area is still arriving',
    async () => {
      await edit(alice, 'f0', { title: 'F0, edited' });
      expect((await sync(alice)).error).toBeNull();
      useDevice(bob);
      const parts = Object.fromEntries(
        Object.entries(await chrome.storage.sync.get(null)).filter(([key]) =>
          key.startsWith('vm.s.b'),
        ),
      );
      await chrome.storage.sync.remove(Object.keys(parts));
      const arriving = backend.remoteFingerprint();

      expect((await sync(bob)).error).toBe('REMOTE_UNFINISHED');
      expect(backend.remoteFingerprint()).toBe(arriving);

      useDevice(bob);
      await chrome.storage.sync.set(parts);
      expect((await sync(bob)).error).toBeNull();
      expect(titles(bob)['f0']).toBe('F0, edited');
    },
    60_000,
  );

  /*
   * What remains: another vault's copy torn the same way says no more about whose it is than this
   * vault's does. It is waited on like this vault's and written over by nothing here; its own computer
   * finishes it, and whole it is a different vault again.
   */
  it('is waited on when it is another vault’s, which nothing in it can show', async () => {
    const carol = await anotherVault('carol');
    await fill(carol);
    useDevice(carol);
    const area = backend.provider();
    if (area.deleteRemote === undefined) await area.disconnect();
    else await area.deleteRemote();
    expect((await sync(carol)).error).toBeNull();
    useDevice(carol);
    await applyImport(carol.repo, new Map(), 'replace', { now: () => clock.now() });
    await backend.tear(async () => {
      await sync(carol);
    });
    const torn = backend.remoteFingerprint();

    expect((await sync(bob)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);
    expect((await sync(carol)).error).toBeNull();
    expect((await sync(bob)).error).toBe('VAULT_MISMATCH');
    expect(liveIds(bob)).toHaveLength(120);
  }, 60_000);
});

/* ---------------------------------------------------------------- a torn remote with no record */

describe('a torn remote no record accounts for (§6.3)', () => {
  /**
   * Alice's push follows a merge of Bob's and is cut short — and she keeps no record of it, which
   * is what 1.2.3 leaves, being a version that never kept one. Nobody can tell her bytes from a push
   * still on its way, so nobody writes anything.
   */
  async function tornByAnOlderVersion(): Promise<string> {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await add(bob, 'z', 'Zeta');
    await sync(bob);
    await edit(alice, 'a', { title: 'Alpha, Alice' });
    await backend.tear(async () => {
      await sync(alice);
    });
    useDevice(alice);
    await chrome.storage.local.remove('vm.pushStarted');
    return backend.remoteFingerprint();
  }

  it('is written over by no computer, the one that made it included', async () => {
    const torn = await tornByAnOlderVersion();

    expect((await sync(alice)).error).toBe(chosen.cannotRead);
    expect((await sync(alice, { force: true })).error).toBe(chosen.cannotRead);
    expect((await sync(bob, { force: true })).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);
    expect(titles(alice)).toEqual({ a: 'Alpha, Alice', z: 'Zeta' });
    expect(titles(bob)).toEqual({ a: 'Alpha', z: 'Zeta' });
  }, 60_000);

  // On Chrome sync the header is still Bob's, so he is the one computer that can push: writing the
  // torn bucket again, with an edit to a bookmark in it, mends it. Alice's edit then meets his.
  it.runIf(chosen.midway !== undefined)(
    'is mended by an edit to that bookmark on the computer whose header it is',
    async () => {
      await tornByAnOlderVersion();

      await edit(bob, 'a', { title: 'Alpha, Bob' });
      expect((await sync(bob)).error).toBeNull();
      expect((await sync(alice)).error).toBeNull();
      await settle([alice, bob]);
      expect(await conflictCount(alice)).toBe(1);
      expect(titles(alice)).toEqual({ a: 'Alpha, Alice', z: 'Zeta' });
      expect(titles(bob)).toEqual({ a: 'Alpha, Bob', z: 'Zeta' });
    },
    60_000,
  );

  /*
   * Two pushes at once, the race no compare-and-swap closes (§6.1): Alice's header lands over Bob's
   * and lists a bucket whose bytes are Bob's, and each read its own push back. Only the computer
   * whose header won can mend that, and only by writing that bucket: the other never gets as far as
   * a push, whatever it edits.
   */
  it.runIf(chosen.midway !== undefined)(
    'left by two pushes at once is mended by the computer whose header won, writing that bucket',
    async () => {
      await add(alice, 'a', 'Alpha');
      await add(alice, 'b', 'Beta');
      await settle([alice, bob]);
      await edit(alice, 'a', { title: 'Alpha, Alice' });
      await syncMidway(alice, async () => {
        await edit(bob, 'a', { title: 'Alpha, Bob' });
        await sync(bob);
      });

      // Her header is her base: nothing to pull, and nothing to say.
      expect((await sync(alice)).error).toBeNull();
      expect((await sync(bob)).error).toBe('REMOTE_UNFINISHED');
      await edit(bob, 'a', { title: 'Alpha, Bob again' });
      expect((await sync(bob)).error).toBe('REMOTE_UNFINISHED');
      // `b` is in another bucket: her push would leave the torn one in place, and her check refuses.
      await edit(alice, 'b', { title: 'Beta, Alice' });
      expect((await sync(alice)).error).toBe('REMOTE_UNFINISHED');

      await edit(alice, 'a', { title: 'Alpha, Alice again' });
      expect((await sync(alice)).error).toBeNull();
      expect((await sync(bob)).error).toBeNull();
      await settle([alice, bob]);
      expect(titles(alice)).toEqual({ a: 'Alpha, Alice again', b: 'Beta, Alice' });
      // Bob's first edit went with the race; his second meets Alice's as a conflict.
      expect(titles(bob)).toEqual({ a: 'Alpha, Bob again', b: 'Beta, Alice' });
      expect(await conflictCount(bob)).toBe(1);
    },
    60_000,
  );
});

/* ---------------------------------------------------------------- a copy waited on for a day */

describe('a copy nobody finishes, waited on for a day (§6.3)', () => {
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;

  /**
   * Torn by Alice, whose record of it is gone: a computer reset, or one running 1.2.3. Bob then
   * edits a bookmark in another bucket, so that each of his syncs has something to send and meets
   * the torn copy — on Chrome sync a computer with nothing to send never reads it.
   */
  async function tornForGood(): Promise<string> {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await add(bob, 'z', 'Zeta');
    await sync(bob);
    await edit(alice, 'a', { title: 'Alpha, Alice' });
    await backend.tear(async () => {
      await sync(alice);
    });
    useDevice(alice);
    await chrome.storage.local.remove('vm.pushStarted');
    // Later than the copy of `z` Alice merged, as an edit made after it is on any real clock.
    clock.advance(1_000);
    await edit(bob, 'z', { title: 'Zeta, Bob' });
    return backend.remoteFingerprint();
  }

  /** Torn by Alice, who still has her record and finishes it on her next sync. */
  async function tornByAlice(title: string): Promise<string> {
    await edit(alice, 'a', { title });
    await backend.tear(async () => {
      await sync(alice);
    });
    return backend.remoteFingerprint();
  }

  /**
   * The worker on `device` wakes with its vault locked — the housekeeping alarm, a start of the
   * worker, a wake from idle — and runs the probe that every one of those runs.
   */
  async function wakeLocked(device: Device): Promise<void> {
    useDevice(device);
    configureSync({
      repository: () => Promise.resolve(null),
      provider: () => backend.provider(),
      now: () => clock.now(),
    });
    await probe();
  }

  /** The request Settings sends, answered by the worker on `device`. */
  async function replace(device: Device): Promise<SyncStatus> {
    useDevice(device);
    configure(device, backend.provider());
    return await replaceRemote('waited-out');
  }

  it('is offered after a day over the same copy, and replaced on request', async () => {
    const torn = await tornForGood();

    const found = await sync(bob);
    expect(found.error).toBe(chosen.cannotRead);
    expect(found.waitedOut).toBe(false);

    clock.advance(DAY - 1);
    expect((await sync(bob)).waitedOut).toBe(false);
    // The worker's own check, not only the page's: asked early, it replaces nothing.
    expect((await replace(bob)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);

    clock.advance(1);
    expect((await sync(bob)).waitedOut).toBe(true);
    const replaced = await replace(bob);
    expect(replaced.error).toBeNull();
    expect(replaced.waitedOut).toBe(false);
    expect(backend.remoteFingerprint()).not.toBe(torn);
    useDevice(bob);
    expect(await readWaitingOn()).toBeNull();

    // Bob's copy is the synced one now. Alice merges it against her base, and her edit, which
    // never reached anyone, is still hers and goes out. `z` she had merged in the push that was cut
    // short, so her base never had it: Bob's edit of it meets her copy as two adds of one bookmark,
    // and she is asked rather than either being taken.
    await settle([alice, bob]);
    expect(titles(bob)).toEqual({ a: 'Alpha, Alice', z: 'Zeta, Bob' });
    expect(titles(alice)).toEqual({ a: 'Alpha, Alice', z: 'Zeta' });
    expect(await conflictCount(alice)).toBe(1);
    expect(await conflictCount(bob)).toBe(0);
  }, 60_000);

  it('is not brought forward by a clock set back', async () => {
    const torn = await tornForGood();
    expect((await sync(bob)).error).toBe(chosen.cannotRead);

    // Two days back, then one forward: a day after a sighting this clock read just now, and a day
    // before the first one. Only a first sighting that moved back with the clock would be offered.
    clock.advance(-2 * DAY);
    expect((await sync(bob)).waitedOut).toBe(false);
    clock.advance(DAY);
    expect((await sync(bob)).waitedOut).toBe(false);
    expect((await replace(bob)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);

    // Back where it started, and then a day past the first sighting.
    clock.advance(DAY);
    expect((await sync(bob)).waitedOut).toBe(false);
    clock.advance(DAY);
    expect((await sync(bob)).waitedOut).toBe(true);
  }, 60_000);

  /*
   * The copy changes while the clock is behind, so the wait on the new one starts from a reading
   * earlier than ones this clock has already taken — and the correction that follows looks exactly
   * like time going by. It has to start from the latest reading instead.
   */
  it('is not brought forward by a clock set back while the copy changes', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await tornByAlice('Alpha, Alice');
    await add(bob, 'z', 'Zeta');
    expect((await sync(bob)).error).toBe(chosen.cannotRead);
    // Bob looks again later that day, and finds it as it was.
    clock.advance(20 * HOUR);
    expect((await sync(bob)).waitedOut).toBe(false);

    // Two days back: Alice finishes, and tears another push.
    clock.advance(-2 * DAY);
    expect((await sync(alice)).error).toBeNull();
    const torn = await tornByAlice('Alpha, Alice again');
    expect((await sync(bob)).error).toBe(chosen.cannotRead);

    // Put right a minute later. The copy has been there a minute, not two days.
    clock.advance(2 * DAY + 60_000);
    expect((await sync(bob)).waitedOut).toBe(false);
    expect((await replace(bob)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);

    // Offered a day after the last reading Bob took before the clock went back.
    clock.advance(DAY - 60_000 - 1);
    expect((await sync(bob)).waitedOut).toBe(false);
    clock.advance(1);
    expect((await sync(bob)).waitedOut).toBe(true);
  }, 60_000);

  // The same, with a sync that succeeded in between: the wait it ended leaves no record behind, and
  // the time that sync was made is the latest reading there is.
  it('is not brought forward by a clock set back after the copy was finished', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await tornByAlice('Alpha, Alice');
    await add(bob, 'z', 'Zeta');
    expect((await sync(bob)).error).toBe(chosen.cannotRead);
    clock.advance(HOUR);
    expect((await sync(alice)).error).toBeNull();
    expect((await sync(bob)).error).toBeNull();
    useDevice(bob);
    expect(await readWaitingOn()).toBeNull();

    clock.advance(-2 * DAY);
    const torn = await tornByAlice('Alpha, Alice again');
    // Something to send, so that on Chrome sync Bob meets the torn copy at all.
    await edit(bob, 'z', { title: 'Zeta, Bob' });
    expect((await sync(bob)).error).toBe(chosen.cannotRead);

    clock.advance(2 * DAY + 60_000);
    expect((await sync(bob)).waitedOut).toBe(false);
    expect((await replace(bob)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);
  }, 60_000);

  /*
   * The clock went back before Bob first met the copy, and nothing he did while it was behind left a
   * time anywhere: his last push was days before, and the sync since had nothing to do. The latest
   * reading this clock took is that idle sync's, and the wait starts there — not at what the clock
   * read at the first sighting, which the correction turned into two days gone by in a minute. Alice,
   * who still holds the record of her push, is the one who finishes it.
   */
  it('is not brought forward by a clock set back before the copy is first seen', async () => {
    await add(alice, 'a', 'Alpha');
    await add(bob, 'z', 'Zeta');
    await settle([alice, bob]);
    clock.advance(3 * DAY);
    expect((await sync(bob)).error).toBeNull();

    clock.advance(-2 * DAY);
    const torn = await tornByAlice('Alpha, Alice');
    // Something to send, so that on Chrome sync Bob meets the torn copy at all.
    await edit(bob, 'z', { title: 'Zeta, Bob' });
    expect((await sync(bob)).error).toBe(chosen.cannotRead);

    clock.advance(2 * DAY + 60_000);
    expect((await sync(bob)).waitedOut).toBe(false);
    expect((await replace(bob)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);

    expect((await sync(alice)).error).toBeNull();
    await settle([alice, bob]);
    expect(titles(bob)).toEqual({ a: 'Alpha, Alice', z: 'Zeta, Bob' });
    expect(titles(alice)).toEqual(titles(bob));
  }, 60_000);

  /*
   * Bob's vault stays locked for three days while his browser runs, his worker woken every twelve
   * hours by the housekeeping alarm. Then his clock goes back three and a half days — to before any
   * sync he made — and Alice's push is cut short. Noted by syncs of an unlocked vault alone, the
   * latest reading was three days old, and the correction offered the copy a minute after Bob first
   * met it, over a push Alice still held the record to finish.
   */
  it('is not brought forward by a clock set back after days locked', async () => {
    await add(alice, 'a', 'Alpha');
    await add(bob, 'z', 'Zeta');
    await settle([alice, bob]);
    for (let wake = 0; wake < 6; wake++) {
      clock.advance(12 * HOUR);
      await wakeLocked(bob);
    }

    clock.advance(-3.5 * DAY);
    const torn = await tornByAlice('Alpha, Alice');
    // Something to send, so that on Chrome sync Bob meets the torn copy at all.
    await edit(bob, 'z', { title: 'Zeta, Bob' });
    expect((await sync(bob)).error).toBe(chosen.cannotRead);

    clock.advance(3.5 * DAY + 60_000);
    expect((await sync(bob)).waitedOut).toBe(false);
    expect((await replace(bob)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);
    useDevice(alice);
    expect(Object.keys(await chrome.storage.local.get('vm.pushStarted'))).toEqual(['vm.pushStarted']);

    expect((await sync(alice)).error).toBeNull();
    await settle([alice, bob]);
    expect(titles(bob)).toEqual({ a: 'Alpha, Alice', z: 'Zeta, Bob' });
    expect(titles(alice)).toEqual(titles(bob));
  }, 60_000);

  // The same, with a sync that succeeds while the clock is behind: the time it records as the last
  // sync's is the backdated one, and is no longer the latest reading this clock has taken.
  it('is not brought forward by a clock set back over a sync that succeeds', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await add(bob, 'z', 'Zeta');
    expect((await sync(bob)).error).toBeNull();

    clock.advance(-2 * DAY);
    await add(bob, 'y', 'Yankee');
    expect((await sync(bob)).error).toBeNull();
    const torn = await tornByAlice('Alpha, Alice');
    await edit(bob, 'z', { title: 'Zeta, Bob' });
    expect((await sync(bob)).error).toBe(chosen.cannotRead);

    clock.advance(2 * DAY + 60_000);
    expect((await sync(bob)).waitedOut).toBe(false);
    expect((await replace(bob)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);

    expect((await sync(alice)).error).toBeNull();
    await settle([alice, bob]);
    expect(titles(bob)).toEqual({ a: 'Alpha, Alice', y: 'Yankee', z: 'Zeta, Bob' });
    expect(titles(alice)).toEqual(titles(bob));
  }, 60_000);

  /*
   * Dave holds another vault and meets Alice's, which notes his clock. It goes back three days, and
   * while it is behind he takes the synced vault over his own — Settings → *Use the synced vault on
   * this computer* — and then meets a push of Alice's cut short. The erase that adoption runs used
   * to take the note with the vault it removed, so the next one was the backdated reading, and the
   * correction offered the copy a minute after Dave first met it.
   */
  it('is not brought forward by a clock set back over an adoption of the synced vault', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    const dave = await anotherVault('dave');
    expect((await sync(dave)).error).toBe('VAULT_MISMATCH');

    clock.advance(-3 * DAY);
    useDevice(dave);
    const provider = backend.provider();
    configure(dave, provider);
    const remote = await fetchRemote();
    if (remote === null) throw new Error('The synced vault is not there to adopt.');
    await dave.repo.adoptOver(remote.vault, PASSWORD);
    await writeSettings({ ...(await readSettings()), providerId: provider.id });
    await markAdopted(dave.repo, dave.repo.items(), remote.stamp, remote.vault.header);
    expect((await sync(dave)).error).toBeNull();

    const torn = await tornByAlice('Alpha, Alice');
    // Something to send, so that on Chrome sync Dave meets the torn copy at all.
    await add(dave, 'z', 'Zeta');
    expect((await sync(dave)).error).toBe(chosen.cannotRead);

    clock.advance(3 * DAY + 60_000);
    expect((await sync(dave)).waitedOut).toBe(false);
    expect((await replace(dave)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);
    useDevice(alice);
    expect(Object.keys(await chrome.storage.local.get('vm.pushStarted'))).toEqual(['vm.pushStarted']);

    expect((await sync(alice)).error).toBeNull();
    await settle([alice, dave]);
    expect(titles(dave)).toEqual({ a: 'Alpha, Alice', z: 'Zeta' });
    expect(titles(alice)).toEqual(titles(dave));
  }, 60_000);

  /*
   * Alice tries again an hour short of the day, and is cut short again. On Chrome sync the header
   * of a push that never finishes stays where it was, so the copy's stamp does not move — but the
   * copy did, and Alice, who still holds her record, can finish it. It is not one nobody touched.
   */
  it('starts again when the computer whose push it is writes to it again', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await tornByAlice('Alpha, Alice');
    await add(bob, 'z', 'Zeta');
    expect((await sync(bob)).error).toBe(chosen.cannotRead);

    clock.advance(DAY - HOUR);
    const torn = await tornByAlice('Alpha, Alice, an hour ago');
    clock.advance(HOUR);
    const later = await sync(bob);
    expect(later.error).toBe(chosen.cannotRead);
    expect(later.waitedOut).toBe(false);
    expect((await replace(bob)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);

    expect((await sync(alice)).error).toBeNull();
    await settle([alice, bob]);
    expect(titles(bob)).toEqual({ a: 'Alpha, Alice, an hour ago', z: 'Zeta' });
  }, 60_000);

  // The parts of a push that are arriving change the copy as well, a header that is not there yet.
  it.runIf(chosen.midway !== undefined)(
    'starts again while a push is arriving over it',
    async () => {
      await add(alice, 'a', 'Alpha');
      await add(alice, 'b', 'Beta');
      await settle([alice, bob]);
      await tornByAlice('Alpha, Alice');
      await add(bob, 'z', 'Zeta');
      expect((await sync(bob)).error).toBe(chosen.cannotRead);

      clock.advance(DAY);
      await edit(alice, 'b', { title: 'Beta, Alice' });
      let during: SyncStatus | null = null;
      await syncMidway(alice, async () => {
        during = await sync(bob);
      });
      expect((during as SyncStatus | null)?.waitedOut).toBe(false);
    },
    60_000,
  );

  it('starts again when the copy changes, and is offered a day after the change', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await tornByAlice('Alpha, Alice');
    await add(bob, 'z', 'Zeta');
    expect((await sync(bob)).error).toBe(chosen.cannotRead);

    // Alice finishes, and tears another push, all while Bob is not looking.
    clock.advance(DAY - 60_000);
    expect((await sync(alice)).error).toBeNull();
    const torn = await tornByAlice('Alpha, Alice again');

    clock.advance(60_000);
    const again = await sync(bob);
    expect(again.error).toBe(chosen.cannotRead);
    expect(again.waitedOut).toBe(false);
    expect((await replace(bob)).error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);

    clock.advance(DAY - 1);
    expect((await sync(bob)).waitedOut).toBe(false);
    clock.advance(1);
    expect((await sync(bob)).waitedOut).toBe(true);
  }, 60_000);

  it('is not replaced once the computer whose upload it was has finished it', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await tornByAlice('Alpha, Alice');
    await add(bob, 'z', 'Zeta');
    expect((await sync(bob)).error).toBe(chosen.cannotRead);
    clock.advance(DAY);
    expect((await sync(bob)).waitedOut).toBe(true);

    // The page still shows the offer; Alice finishes before the second press.
    expect((await sync(alice)).error).toBeNull();
    const answered = await replace(bob);
    expect(answered.error).toBeNull();
    expect(answered.waitedOut).toBe(false);
    expect(titles(bob)).toEqual({ a: 'Alpha, Alice', z: 'Zeta' });
    useDevice(bob);
    expect(await readWaitingOn()).toBeNull();
  }, 60_000);

  it('replaces nothing on request when nothing is wrong with the synced copy', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    const before = backend.remoteFingerprint();
    const answered = await replace(bob);
    expect(answered.error).toBeNull();
    expect(backend.remoteFingerprint()).toBe(before);
  }, 60_000);

  /*
   * Another vault's push, cut short after it shrank a bucket: the header lists a part the area no
   * longer has, and the pull cannot be read whole. What can be read — the empty buckets' tags, made
   * under another key — says it is another vault, as it was a moment before. Waited on as this
   * vault's unfinished push instead, it was offered a day later for replacing under a sentence about
   * an upload of this vault, and the press deleted the other vault's only synced copy while its
   * computer still held the record to finish it. A Drive file that does not decode has nothing to
   * read it by (§6.3).
   *
   * Using it here cannot work while it is not whole — the adoption pulls it first, and the pull is
   * refused — so the status says so, and Settings offers only the overwrite (§6.5.1). Whole again,
   * it is an ordinary mismatch with both answers.
   */
  it.runIf(chosen.midway !== undefined)(
    'is not waited on, or offered, when what can be read of it says it is another vault’s',
    async () => {
      await add(alice, 'a', 'Alpha');
      await settle([alice, bob]);
      const carol = await tornByAnotherVault(async () => {
        const whole = await sync(bob);
        expect(whole.error).toBe('VAULT_MISMATCH');
        expect(whole.incomplete).toBe(false);
      });
      const torn = backend.remoteFingerprint();

      const found = await sync(bob);
      expect(found.error).toBe('VAULT_MISMATCH');
      expect(found.incomplete).toBe(true);
      useDevice(bob);
      configure(bob, backend.provider());
      await expect(fetchRemote()).rejects.toBeInstanceOf(CorruptRemote);
      clock.advance(DAY);
      const later = await sync(bob);
      expect(later.error).toBe('VAULT_MISMATCH');
      expect(later.waitedOut).toBe(false);
      expect((await replace(bob)).error).toBe('VAULT_MISMATCH');
      expect(backend.remoteFingerprint()).toBe(torn);
      useDevice(bob);
      expect(await readWaitingOn()).toBeNull();

      // Carol, whose push it is, finishes it; to Bob it is the other vault it always was.
      expect((await sync(carol)).error).toBeNull();
      expect(notes(carol)).toEqual({ a: '', x13: '', x20: '' });
      const whole = await sync(bob);
      expect(whole.error).toBe('VAULT_MISMATCH');
      expect(whole.incomplete).toBe(false);
      expect(titles(bob)).toEqual({ a: 'Alpha' });
    },
    60_000,
  );

  // The one answer offered over it works on it as it is.
  it.runIf(chosen.midway !== undefined)(
    'is overwritten on request while another vault’s copy is not whole',
    async () => {
      await add(alice, 'a', 'Alpha');
      await settle([alice, bob]);
      await tornByAnotherVault();
      expect((await sync(bob)).incomplete).toBe(true);

      useDevice(bob);
      configure(bob, backend.provider());
      const overwritten = await replaceRemote('mismatch');
      expect(overwritten.error).toBeNull();
      expect(overwritten.incomplete).toBe(false);
      expect((await sync(alice)).error).toBeNull();
      expect(titles(alice)).toEqual({ a: 'Alpha' });
    },
    60_000,
  );

  /*
   * The page drew the day's offer over this vault's copy, and by the second press another vault is
   * in the area — Alice destroyed hers, made a new one and synced it. The confirmation said an
   * unfinished upload would be lost, not another vault's only synced copy (on Drive, its folder),
   * and the worker acts on the offer that was confirmed.
   */
  it('does not delete another vault that took the area after the offer was drawn', async () => {
    await tornForGood();
    expect((await sync(bob)).error).toBe(chosen.cannotRead);
    clock.advance(DAY);
    expect((await sync(bob)).waitedOut).toBe(true);

    const carol = await anotherVault('carol');
    await add(carol, 'c', 'Carol’s');
    useDevice(carol);
    const area = backend.provider();
    if (area.deleteRemote === undefined) await area.disconnect();
    else await area.deleteRemote();
    expect((await sync(carol)).error).toBeNull();
    const hers = backend.remoteFingerprint();

    const answered = await replace(bob);
    expect(answered.error).toBe('VAULT_MISMATCH');
    expect(backend.remoteFingerprint()).toBe(hers);
    expect((await sync(carol)).error).toBeNull();
    expect(titles(carol)).toEqual({ c: 'Carol’s' });
  }, 60_000);

  // And the other way: a page still showing the mismatch's offer, over a copy that is this vault's.
  it('is not replaced by a press that confirmed another vault’s', async () => {
    const torn = await tornForGood();
    expect((await sync(bob)).error).toBe(chosen.cannotRead);
    clock.advance(DAY);
    expect((await sync(bob)).waitedOut).toBe(true);

    useDevice(bob);
    configure(bob, backend.provider());
    const answered = await replaceRemote('mismatch');
    expect(answered.error).toBe(chosen.cannotRead);
    expect(backend.remoteFingerprint()).toBe(torn);
  }, 60_000);
});

/**
 * A device holding a vault of its own, under a key no other device here has: what a computer that
 * destroyed its vault and made a new one, with the same password or not, is to the others.
 */
async function anotherVault(name: string): Promise<Device> {
  const mock = createChromeMock({ clock, grantedPermissions: ['identity'] });
  backend.attach(mock);
  const device: Device = { name, mock, repo: new VaultRepository() };
  useDevice(device);
  await writeHeader({ ...template, deviceId: name });
  await device.repo.unlockWithDek(crypto.getRandomValues(new Uint8Array(32)));
  return device;
}

/**
 * Another vault takes the area, and its next push is cut short after it shrank a bucket — on Chrome
 * sync a header listing a part the area no longer has, on Drive a file cut short in upload. Its
 * computer keeps the record to finish it. `before` runs while its copy is still whole.
 */
async function tornByAnotherVault(before?: () => Promise<void>): Promise<Device> {
  const carol = await anotherVault('carol');
  for (const [id, seed] of [['a', 1], ['x13', 2], ['x20', 3]] as const) {
    await add(carol, id, `Carol ${id}`);
    await edit(carol, id, { note: noise(seed, 4_096) });
  }
  useDevice(carol);
  const area = backend.provider();
  if (area.deleteRemote === undefined) await area.disconnect();
  else await area.deleteRemote();
  expect((await sync(carol)).error).toBeNull();
  await before?.();
  for (const id of ['a', 'x13', 'x20']) await edit(carol, id, { note: '' });
  await backend.tear(async () => {
    await sync(carol);
  });
  return carol;
}

/**
 * The other backend, empty, as a move into it that does not happen meets it. Its push records
 * itself before its first byte, as every provider's does (§6.3), and then the connection drops
 * (`'offline'`), or it lands — clearing its record, as a push that landed does — and does not read
 * back as what was sent (`'verify'`).
 */
function uploadNotSeenThrough(id: ProviderId, how: 'offline' | 'verify'): SyncProvider {
  let landed = false;
  return {
    id,
    capabilities: { heavyTier: id === 'drive', maxLightBytes: 102_400 },
    init: () => Promise.resolve(),
    peek: () =>
      Promise.resolve(landed ? { vaultRev: -1, contentHash: 'not what was sent', modifiedAt: 0 } : null),
    pullLight: () => Promise.resolve(null),
    async pushLight(vault) {
      const rev = vault.header.vaultRev;
      await writePushStarted({ providerId: id, over: null, overVersion: null, rev, touched: [] });
      if (how === 'offline') throw new Offline('The connection dropped during the upload.');
      await clearPushStarted();
      landed = true;
      return { vaultRev: rev, contentHash: 'what was sent', modifiedAt: 0 };
    },
    getThumb: () => Promise.resolve(null),
    putThumb: () => Promise.resolve(),
    deleteThumb: () => Promise.resolve(),
    getIcon: () => Promise.resolve(null),
    putIcon: () => Promise.resolve(),
    deleteIcon: () => Promise.resolve(),
    usage: () => Promise.resolve({ usedBytes: 0, quotaBytes: 0 }),
    disconnect: () => Promise.resolve(),
  };
}

/* ---------------------------------------------------------------- a push inside a sync */

describe('a push that lands while the other device is merging', () => {
  it('is merged rather than overwritten by the push that follows the merge', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await edit(bob, 'a', { title: 'Edited on Bob' });
    await sync(bob);
    await add(alice, 'c', 'Gamma');

    // Alice pulls Bob's edit, and Bob adds and pushes again before her merge goes out. Her push
    // has to be refused — the remote moved past what she merged — rather than replace a vault she
    // never saw, which Bob's next merge would read as `x` having been purged.
    const refused = await syncAround(alice, async () => {
      await add(bob, 'x', 'Added on Bob meanwhile');
      await sync(bob);
    });
    expect(refused.error).toBe('PRECONDITION_FAILED');
    await settle([alice, bob]);

    expect(liveIds(alice)).toEqual(['a', 'c', 'x']);
    expect(liveIds(bob)).toEqual(['a', 'c', 'x']);
    expect(titles(alice)['a']).toBe('Edited on Bob');
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);

  it('records the base against what was pulled, so the later push is still fetched', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await edit(bob, 'a', { title: 'Edited on Bob' });
    await sync(bob);

    // Nothing to send from Alice, so her merge ends in adopting what she pulled — and Bob pushes
    // again in the middle of it. A base that claimed his second push would leave her idle over a
    // remote she never read, and her next edit would go out over it.
    await syncAround(alice, async () => {
      await add(bob, 'x', 'Added on Bob meanwhile');
      await sync(bob);
    });
    await settle([alice, bob]);
    expect(liveIds(alice)).toEqual(['a', 'x']);

    await edit(alice, 'a', { note: 'Annotated by Alice' });
    await settle([alice, bob]);

    expect(liveIds(bob)).toEqual(['a', 'x']);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);
});

/* ---------------------------------------------------------------- telling open pages */

/**
 * A merge is written here before it is sent, and stays here if the send fails. Announced only once
 * a send had succeeded, what the other device changed was in the vault and on no open page: the run
 * that failed said nothing, and the next one found nothing left to change.
 */
describe('what a merge changed is announced before it is sent (§6.3)', () => {
  interface Told {
    readonly by: string;
    readonly titles: Record<string, string>;
    /** The remote at that moment: what it was before the merge went out. */
    readonly remote: string;
  }
  let told: Told[] = [];

  beforeEach(() => {
    told = [];
    onVaultChanged = (device) => {
      const held = device.repo.getAll().map((item) => [item.id, item.title]);
      told.push({
        by: device.name,
        titles: Object.fromEntries(held) as Record<string, string>,
        remote: backend.remoteFingerprint(),
      });
    };
  });

  /** Sync `device` with each of its pushes handed to `send`, which may let it go out, or not. */
  async function syncSending(
    device: Device,
    send: (push: () => Promise<RemoteStamp>) => Promise<RemoteStamp>,
  ): Promise<SyncStatus> {
    useDevice(device);
    const inner = backend.provider();
    const provider: SyncProvider = new Proxy(inner, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        // Bound to the real provider, whose private fields a proxy receiver cannot reach.
        const bound = (value as (...args: unknown[]) => unknown).bind(target);
        if (key !== 'pushLight') return bound;
        return (...args: unknown[]) => send(() => bound(...args) as Promise<RemoteStamp>);
      },
    });
    configure(device, provider);
    return await syncNow();
  }

  it.each<[string, Error]>([
    ['QUOTA_EXCEEDED', new QuotaExceeded(1, 1)],
    ['RATE_LIMITED', new RateLimited(60_000)],
    ['OFFLINE', new Offline('The connection dropped.')],
    ['AUTH_REQUIRED', new AuthRequired('Signed out.')],
    ['PRECONDITION_FAILED', new PreconditionFailed(null)],
  ])('also when the send fails with %s, and not again once it succeeds', async (code, error) => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await edit(alice, 'a', { title: 'Renamed by Alice' });
    await sync(alice);
    await add(bob, 'b', 'Beta');
    told = [];

    const remote = backend.remoteFingerprint();
    const failed = await syncSending(bob, () => Promise.reject(error));
    expect(failed).toMatchObject({ phase: 'error', error: code });
    expect(told).toMatchObject([{ by: 'bob', titles: { a: 'Renamed by Alice', b: 'Beta' } }]);
    expect(told[0]!.remote === remote).toBe(true);

    expect((await sync(bob)).error).toBeNull();
    expect(backend.remoteFingerprint() === remote).toBe(false);
    expect(told).toHaveLength(1);
    await sync(alice);
    expect(titles(alice)).toEqual(titles(bob));
    expect(told.map((entry) => entry.by)).toEqual(['bob', 'alice']);
  }, 30_000);

  /**
   * The vault answers from memory, and holds the merge from before its first write here: a page that
   * asks is shown it whichever of them fails, and the next run finds nothing left to change.
   */
  it.each([
    ['the vault', 'vm.meta'],
    ['a preference that came with it', 'vm.settings'],
    ['the conflicts', 'vm.conflicts'],
  ])('also when this computer refuses to store %s, and not again after', async (_what, key) => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await edit(alice, 'a', { title: 'Renamed by Alice' });
    await setSetting(alice, { theme: 'dark' }, clock.now());
    await sync(alice);
    told = [];

    refuseNextLocalWrite(bob, key);
    expect(await sync(bob)).toMatchObject({ phase: 'error', error: 'UNKNOWN' });
    expect(told).toMatchObject([{ by: 'bob', titles: { a: 'Renamed by Alice' } }]);

    expect((await sync(bob)).error).toBeNull();
    expect(told).toHaveLength(1);
    expect(titles(bob)).toEqual({ a: 'Renamed by Alice' });
  }, 30_000);

  it('but not when the merge never got into the vault', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await edit(alice, 'a', { title: 'Renamed by Alice' });
    await sync(alice);
    told = [];

    // An edit of Bob's, saved on its own a moment later, is refused while his run is pulling: the
    // vault says so at the next thing asked of it, which is the merge, and takes nothing of that.
    const { run, reached, release } = syncHeld(bob, 'pullLight');
    await reached;
    const refused = new Promise<void>((resolve) => {
      refuseNextLocalWrite(bob, 'vm.meta');
      const set = bob.mock.storage.local.set;
      bob.mock.storage.local.set = async (items) => {
        if ('vm.meta' in items) setTimeout(resolve, 0);
        await set(items);
      };
    });
    await bob.repo.apply([
      { kind: 'add', input: { type: 'bookmark', id: 'b', url: 'https://example.com/b', title: 'Beta' } },
    ]);
    await refused;
    release();
    expect((await run).error).toBe('UNKNOWN');
    expect(titles(bob)).toEqual({ a: 'Alpha', b: 'Beta' });
    expect(told).toEqual([]);

    expect((await sync(bob)).error).toBeNull();
    expect(told).toMatchObject([{ by: 'bob', titles: { a: 'Renamed by Alice', b: 'Beta' } }]);
  }, 30_000);

  it('once for each merge that brought something, however often a send is overtaken', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    await add(bob, 'b', 'Beta');
    told = [];

    // Alice sends a bookmark each time Bob is about to send. The first refusal takes his run to the
    // merge, and the second ends it. (His run is set aside for hers, as in `syncAround`.)
    let sends = 0;
    const overtaken = await syncSending(bob, async (push) => {
      sends += 1;
      resetSync();
      await add(alice, `alice-${String(sends)}`, 'Added by Alice');
      await sync(alice);
      useDevice(bob);
      configure(bob, backend.provider());
      return await push();
    });
    expect(sends).toBe(2);
    expect(overtaken.error).toBe('PRECONDITION_FAILED');
    const held = (): string[][] => told.map((entry) => Object.keys(entry.titles).sort());
    expect(held()).toEqual([['a', 'alice-1', 'b']]);

    expect((await sync(bob)).error).toBeNull();
    await sync(bob);
    expect(held()).toEqual([
      ['a', 'alice-1', 'b'],
      ['a', 'alice-1', 'alice-2', 'b'],
    ]);
    expect(told.map((entry) => entry.by)).toEqual(['bob', 'bob']);
  }, 30_000);

  it('and not at all by a run that only sends, or a merge that brought nothing', async () => {
    await add(alice, 'a', 'Alpha');
    await sync(alice);
    await edit(alice, 'a', { title: 'Renamed by Alice' });
    await sync(alice);
    expect(told).toEqual([]);

    // Nothing of Bob's to send: the merge takes what is there, and is announced all the same.
    await sync(bob);
    expect(told.map((entry) => entry.by)).toEqual(['bob']);
    await sync(bob);

    // A preference moves the remote and no bookmark. It has an announcement of its own.
    await setSetting(alice, { theme: 'dark' }, clock.now());
    await sync(alice);
    await sync(bob);
    expect((await settingsOf(bob)).theme).toBe('dark');
    expect(told).toHaveLength(1);
  }, 30_000);
});

/* ---------------------------------------------------------------- the master password */

describe('a master password changed on one device', () => {
  const NEW_PASSWORD = 'a new and equally long master password';
  const OTHER_PASSWORD = 'a third, different master password';

  /** The new wrapping everywhere, and the old password nowhere: on Bob, who never typed either. */
  async function expectEverywhere(salt: string, password: string, gone: readonly string[]): Promise<void> {
    expect(await storedSalt(alice), 'alice').toBe(salt);
    expect(await storedSalt(bob), 'bob').toBe(salt);
    expect(await remoteSalt(bob), 'remote').toBe(salt);
    expect(await opensWith(bob, password)).toBe(true);
    for (const old of gone) expect(await opensWith(bob, old), old).toBe(false);
  }

  it('is kept when the other device pushes an edit before it is synced', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    // Bob's push carries his header, old wrapping and all, and Alice's merge finds her items and
    // his agreeing: the remote "already has" everything she would send, except the password.
    const salt = await changePassword(alice, PASSWORD, NEW_PASSWORD);
    await add(bob, 'b', 'Beta');
    await sync(bob);
    await settle([alice, bob]);

    expect(liveIds(alice)).toEqual(['a', 'b']);
    await expectEverywhere(salt, NEW_PASSWORD, [PASSWORD]);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);

  // One edit ties the revision a password change makes; three outnumber it. Neither says which
  // wrapping is newer, which is what the revision used to be asked.
  it.each([1, 3])('is kept against a device that made %i edits meanwhile', async (edits) => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    const salt = await changePassword(alice, PASSWORD, NEW_PASSWORD);
    await sync(alice);
    for (let i = 0; i < edits; i++) await add(bob, `b${String(i)}`, `Offline ${String(i)}`);
    await settle([bob, alice]);

    expect(liveIds(alice)).toHaveLength(1 + edits);
    await expectEverywhere(salt, NEW_PASSWORD, [PASSWORD]);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);

  it('settles two changed at once on the one that reached the sync area first', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    // Two new passwords nobody has reconciled. Neither device can know which was typed last, and
    // the one already synced is the one every later merge will also agree on.
    const salt = await changePassword(alice, PASSWORD, NEW_PASSWORD);
    await sync(alice);
    await changePassword(bob, PASSWORD, OTHER_PASSWORD);
    await add(bob, 'b', 'Beta');
    await settle([bob, alice]);

    await expectEverywhere(salt, NEW_PASSWORD, [PASSWORD, OTHER_PASSWORD]);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 30_000);
});

/* ---------------------------------------------------------------- whose password change lost */

/**
 * When a computer's own password change loses to another's, and what its own records show at the
 * merge that replaces it (§6.3). Two changes made out of touch with each other: the one that
 * reached the sync area first stands, and the other computer takes it. These pin down what that
 * computer can know locally, before anything is built on it.
 */
describe('a password change replaced by another computer’s, seen from the records (§6.3)', () => {
  const ALICE_PASSWORD = 'a new and equally long master password';
  const BOB_PASSWORD = 'a third, different master password';

  // Bob's records before his merge: his wrapping is not the base's, the remote's is neither, and
  // he never held the remote's. Alice's say the opposite: the remote still held the base's.
  it.each([false, true])('both changed out of touch (Bob with an edit too: %s)', async (edited) => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    const aliceSalt = await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    const bobSalt = await changePassword(bob, PASSWORD, BOB_PASSWORD);
    if (edited) await add(bob, 'b', 'Beta');

    const winner = await wrappingRecords(alice);
    expect(winner.remote).toBe(winner.base);
    expect((await sync(alice)).error).toBeNull();

    const loser = await wrappingRecords(bob);
    expect(loser).toMatchObject({ local: bobSalt, remote: aliceSalt });
    expect(loser.base).not.toBeNull();
    expect(loser.local).not.toBe(loser.base);
    expect(loser.remote).not.toBe(loser.base);
    expect(loser.past).not.toContain(aliceSalt);
    expect((await sync(bob)).error).toBeNull();

    expect(await storedSalt(bob)).toBe(aliceSalt);
    expect(await opensWith(bob, ALICE_PASSWORD)).toBe(true);
    expect(await opensWith(bob, BOB_PASSWORD)).toBe(false);
    expect(await opensWith(bob, PASSWORD)).toBe(false);
  }, 30_000);

  // The change was saved and the vault locked before the push: nothing syncs while it is locked,
  // and the next unlock — with Bob's own new password, which his stored wrapping still opens with —
  // is when his merge finds Alice's.
  it('a change, then a lock before it was pushed', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    const bobSalt = await changePassword(bob, PASSWORD, BOB_PASSWORD);
    useDevice(bob);
    await bob.repo.lock();
    const aliceSalt = await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    expect((await sync(alice)).error).toBeNull();

    bob = await unlockWith(bob, BOB_PASSWORD);
    const loser = await wrappingRecords(bob);
    expect(loser).toMatchObject({ local: bobSalt, remote: aliceSalt });
    expect(loser.local).not.toBe(loser.base);
    expect(loser.remote).not.toBe(loser.base);
    expect((await sync(bob)).error).toBeNull();
    expect(await storedSalt(bob)).toBe(aliceSalt);
  }, 30_000);

  // Bob changed nothing: his wrapping is the base's, and taking Alice's is how a change travels.
  it('one changed while the other was locked', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    useDevice(bob);
    await bob.repo.lock();
    const aliceSalt = await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    expect((await sync(alice)).error).toBeNull();

    bob = await unlockWith(bob, PASSWORD);
    const taker = await wrappingRecords(bob);
    expect(taker.local).toBe(taker.base);
    expect(taker.remote).toBe(aliceSalt);
    expect((await sync(bob)).error).toBeNull();
    expect(await storedSalt(bob)).toBe(aliceSalt);
  }, 30_000);

  // Why "not the base's" is not evidence of a change made here. Bob's merge takes Alice's wrapping
  // and its push fails, so his base still names the old one; Alice then changes hers again. Bob's
  // records now read exactly as a loser's do, and Bob never changed the password.
  it('a merge whose push failed leaves a wrapping off the base with no change made here', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    const first = await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    expect((await sync(alice)).error).toBeNull();
    await add(bob, 'b', 'Beta');
    backend.dropNextPush();
    expect((await sync(bob)).error).not.toBeNull();
    expect(await storedSalt(bob)).toBe(first);

    const second = await changePassword(alice, ALICE_PASSWORD, BOB_PASSWORD);
    expect((await sync(alice)).error).toBeNull();

    const taker = await wrappingRecords(bob);
    expect(taker).toMatchObject({ local: first, remote: second });
    expect(taker.base).not.toBeNull();
    expect(taker.local).not.toBe(taker.base);
    expect(taker.remote).not.toBe(taker.base);
    expect(taker.past).not.toContain(second);
    expect((await sync(bob)).error).toBeNull();
    expect(await storedSalt(bob)).toBe(second);
  }, 30_000);
});

/**
 * The computer whose own password change another computer's replaced is told so, at the next wrong
 * password typed there, and no other computer ever is (§6.3).
 */
describe('the computer whose password change lost is told, and no other (§6.3)', () => {
  const ALICE_PASSWORD = 'a new and equally long master password';
  const BOB_PASSWORD = 'a third, different master password';

  /** Refuse the next write of the merge base on this device, as a worker ending before it would. */
  function failNextBaseWrite(device: Device): void {
    const area = device.mock.storage.local;
    const set = area.set;
    area.set = (items) => {
      if (!('vm.baseMeta' in items)) return set(items);
      area.set = set;
      return Promise.reject(new Error('The worker ended before the base was written.'));
    };
  }

  /**
   * Sync `device`, wrapping its first push in `around`: the answer lost after the real push, or
   * another computer's sync landing before it. The same liberty as {@link syncAround}.
   */
  async function syncAroundPush(
    device: Device,
    around: (push: () => Promise<RemoteStamp>) => Promise<RemoteStamp>,
  ): Promise<SyncStatus> {
    useDevice(device);
    const inner = backend.provider();
    let pending = true;
    const provider: SyncProvider = new Proxy(inner, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (key === 'pushLight' && pending) {
          return async (...args: Parameters<SyncProvider['pushLight']>) => {
            pending = false;
            try {
              return await around(() => target.pushLight(...args));
            } finally {
              useDevice(device);
              configure(device, provider);
            }
          };
        }
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    configure(device, provider);
    return await syncNow();
  }

  /** Sync `device` with its next push landing and the answer to it lost on the way back. */
  async function syncAnswerLost(device: Device): Promise<SyncStatus> {
    return await syncAroundPush(device, async (push) => {
      await push();
      throw new Offline('The connection dropped before the answer arrived.');
    });
  }

  /** Move `device` into this suite's backend from the other one, as Settings does (§6.6). */
  async function moveInto(device: Device): Promise<MigrationResult> {
    const target = backend.provider().id;
    useDevice(device);
    await writeSettings({ ...(await readSettings()), providerId: target === 'chrome' ? 'drive' : 'chrome' });
    resetSync();
    return await migrateProvider(target, {
      repository: () => Promise.resolve(device.repo),
      provider: () => backend.provider(),
      now: () => clock.now(),
    });
  }

  it.each([false, true])('says so on the loser until a password opens it (Bob edited: %s)', async (edited) => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    await changePassword(bob, PASSWORD, BOB_PASSWORD);
    if (edited) await add(bob, 'b', 'Beta');
    await settle([alice, bob]);

    // His own new password and the old one alike, and as often as either is typed.
    for (const typed of [BOB_PASSWORD, PASSWORD, BOB_PASSWORD]) {
      expect(await answers(bob, typed), typed).toBe('elsewhere');
    }
    // Alice's change was the one kept: a wrong password there is only wrong.
    for (const typed of [BOB_PASSWORD, PASSWORD]) {
      expect(await answers(alice, typed), typed).toBe('wrong');
    }
    expect(await answers(alice, ALICE_PASSWORD)).toBe('opens');

    // The password set on Alice opens Bob's vault, and once it has, he knows.
    expect(await answers(bob, ALICE_PASSWORD)).toBe('opens');
    expect(await answers(bob, BOB_PASSWORD)).toBe('wrong');
    await settle([alice, bob]);
    expect(await answers(bob, BOB_PASSWORD)).toBe('wrong');
    expect(await answers(alice, BOB_PASSWORD)).toBe('wrong');
  }, 60_000);

  // The next merge finds the two wrappings the same, and has nothing to tell him from.
  it.each([
    ['the vault', 'vm.meta'],
    ['the conflicts', 'vm.conflicts'],
  ])('says so when the merge that took hers could not store %s', async (_what, key) => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    await changePassword(bob, PASSWORD, BOB_PASSWORD);
    expect((await sync(alice)).error).toBeNull();
    refuseNextLocalWrite(bob, key);
    expect((await sync(bob)).error).toBe('UNKNOWN');
    expect((await sync(bob)).error).toBeNull();

    expect(await answers(bob, BOB_PASSWORD)).toBe('elsewhere');
    expect(await answers(alice, BOB_PASSWORD)).toBe('wrong');
    expect(await answers(bob, ALICE_PASSWORD)).toBe('opens');
  }, 60_000);

  it('says so after a change that was locked before it was pushed', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await changePassword(bob, PASSWORD, BOB_PASSWORD);
    useDevice(bob);
    await bob.repo.lock();
    await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    expect((await sync(alice)).error).toBeNull();

    // His own password still opens what he stored, and the sync after the unlock takes Alice's.
    bob = await unlockWith(bob, BOB_PASSWORD);
    expect((await sync(bob)).error).toBeNull();
    expect(await answers(bob, BOB_PASSWORD)).toBe('elsewhere');
    expect(await answers(alice, BOB_PASSWORD)).toBe('wrong');
  }, 60_000);

  it('says so when he had changed it twice', async () => {
    const BETWEEN = 'an intermediate password of Bob’s own';
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    expect((await sync(alice)).error).toBeNull();
    await changePassword(bob, PASSWORD, BETWEEN);
    await changePassword(bob, BETWEEN, BOB_PASSWORD);
    expect((await sync(bob)).error).toBeNull();

    for (const typed of [BOB_PASSWORD, BETWEEN, PASSWORD]) {
      expect(await answers(bob, typed), typed).toBe('elsewhere');
    }
    expect(await answers(bob, ALICE_PASSWORD)).toBe('opens');
  }, 60_000);

  it('says nothing on a computer that changed nothing while it was locked', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    useDevice(bob);
    await bob.repo.lock();
    await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    expect((await sync(alice)).error).toBeNull();
    bob = await unlockWith(bob, PASSWORD);
    expect((await sync(bob)).error).toBeNull();

    expect(await answers(bob, PASSWORD)).toBe('wrong');
    expect(await answers(bob, ALICE_PASSWORD)).toBe('opens');
  }, 60_000);

  // The counterexample above: Bob's wrapping is off his base and the remote's too, and he never
  // changed the password. Only a wrapping he made himself is a change of his own.
  it('says nothing after a merge whose push failed, whatever came after it', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    expect((await sync(alice)).error).toBeNull();
    await add(bob, 'b', 'Beta');
    backend.dropNextPush();
    expect((await sync(bob)).error).not.toBeNull();
    await changePassword(alice, ALICE_PASSWORD, BOB_PASSWORD);
    expect((await sync(alice)).error).toBeNull();
    expect((await sync(bob)).error).toBeNull();

    for (const typed of [PASSWORD, ALICE_PASSWORD]) {
      expect(await answers(bob, typed), typed).toBe('wrong');
    }
    expect(await answers(bob, BOB_PASSWORD)).toBe('opens');
  }, 60_000);

  // Bob's push lands and his worker ends before the base is written; then he changes the password
  // again. His merge takes the wrapping it finds (§6.3), which is off his base, not the one he
  // holds — and his own, from before. Nothing was changed on another computer.
  it('says nothing when the wrapping that replaced his is one he made before', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    const first = await changePassword(bob, PASSWORD, ALICE_PASSWORD);
    failNextBaseWrite(bob);
    expect((await sync(bob)).error).not.toBeNull();
    expect(await remoteSalt(bob)).toBe(first);
    await changePassword(bob, ALICE_PASSWORD, BOB_PASSWORD);
    expect((await sync(bob)).error).toBeNull();

    expect(await storedSalt(bob)).toBe(first);
    for (const typed of [BOB_PASSWORD, PASSWORD]) {
      expect(await answers(bob, typed), typed).toBe('wrong');
    }
  }, 60_000);

  // Bob's push lands and he never learns it did: the answer is lost on the way back, or his worker
  // ends before the base is written. His base still holds the wrapping from before his change. Alice
  // takes his change, then changes the password from it before Bob syncs again — his change was the
  // one kept, and the wrapping his next merge takes is a later change made from it.
  it.each([
    ['the answer to his push never arrived', 'answer'],
    ['his base was never written', 'base'],
  ] as const)('says nothing on a computer whose change was kept when %s', async (_, lost) => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    const his = await changePassword(bob, PASSWORD, BOB_PASSWORD);
    if (lost === 'base') failNextBaseWrite(bob);
    expect((await (lost === 'answer' ? syncAnswerLost(bob) : sync(bob))).error).not.toBeNull();
    expect(await remoteSalt(bob)).toBe(his);
    expect((await sync(alice)).error).toBeNull();
    expect(await storedSalt(alice)).toBe(his);
    await changePassword(alice, BOB_PASSWORD, ALICE_PASSWORD);
    expect((await sync(alice)).error).toBeNull();
    expect((await sync(bob)).error).toBeNull();

    for (const typed of [BOB_PASSWORD, PASSWORD]) {
      expect(await answers(bob, typed), typed).toBe('wrong');
      expect(await answers(alice, typed), typed).toBe('wrong');
    }
    expect(await answers(bob, ALICE_PASSWORD)).toBe('opens');
  }, 60_000);

  // The record of his change goes only when a push carrying it begins to write. One refused before
  // that — Alice's push landed after his peek, and the stamp he was to push over moved — leaves it,
  // and his merge sees his change lose.
  it('says so when the push of his change was refused before it wrote anything', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await changePassword(bob, PASSWORD, BOB_PASSWORD);
    const aliceSalt = await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    const status = await syncAroundPush(bob, async (push) => {
      resetSync();
      expect((await sync(alice)).error).toBeNull();
      useDevice(bob);
      return await push();
    });
    expect(status.error).toBeNull();

    expect(await storedSalt(bob)).toBe(aliceSalt);
    expect(await answers(bob, BOB_PASSWORD)).toBe('elsewhere');
    expect(await answers(alice, BOB_PASSWORD)).toBe('wrong');
  }, 60_000);

  // From its first byte, a push may have landed whatever answer comes back: one cut short on its
  // way out cannot be told from one whose answer was lost, and says nothing, though his change lost.
  it('says nothing when the push of his change was cut short, though it lost', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await changePassword(bob, PASSWORD, BOB_PASSWORD);
    backend.dropNextPush();
    expect((await sync(bob)).error).not.toBeNull();
    const aliceSalt = await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    expect((await sync(alice)).error).toBeNull();
    expect((await sync(bob)).error).toBeNull();

    expect(await storedSalt(bob)).toBe(aliceSalt);
    expect(await answers(bob, BOB_PASSWORD)).toBe('wrong');
  }, 60_000);

  // A third computer changes the password Alice set, after Bob's change lost to it. Bob has not
  // typed a password since: what he knows is still his own, and the one that opens his vault is
  // still another computer's — now Carol's. Alice changed nothing since hers was synced.
  it('moves to a later computer’s change, and says nothing on the computers that made either', async () => {
    const CAROL_PASSWORD = 'the password a third computer set';
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    const carol = await makeDevice('carol');
    expect((await sync(carol)).error).toBeNull();

    await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    await changePassword(bob, PASSWORD, BOB_PASSWORD);
    await settle([alice, bob, carol]);
    await changePassword(carol, ALICE_PASSWORD, CAROL_PASSWORD);
    await settle([carol, alice, bob]);

    for (const typed of [BOB_PASSWORD, ALICE_PASSWORD]) {
      expect(await answers(bob, typed), typed).toBe('elsewhere');
    }
    expect(await answers(alice, ALICE_PASSWORD)).toBe('wrong');
    expect(await answers(carol, ALICE_PASSWORD)).toBe('wrong');
    for (const device of [alice, bob, carol]) {
      expect(await answers(device, CAROL_PASSWORD), device.name).toBe('opens');
    }
    expect(await answers(bob, BOB_PASSWORD)).toBe('wrong');
  }, 60_000);

  // A move's adoption cannot prove the copy's wrapping is another computer's (§6.3): it may be one
  // this computer held before the record of its wrappings was kept. It says nothing.
  it('says nothing when the change is replaced by a move into the backend', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    const aliceSalt = await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    expect((await sync(alice)).error).toBeNull();
    await changePassword(bob, PASSWORD, BOB_PASSWORD);

    expect(await moveInto(bob)).toEqual({ ok: true, providerId: backend.provider().id });
    expect(await storedSalt(bob)).toBe(aliceSalt);
    expect(await answers(bob, BOB_PASSWORD)).toBe('wrong');
  }, 60_000);

  // Bob was told his change lost and has typed no password since. A move then adopts a copy holding
  // another wrapping — here a third computer's later change, but as well a copy left behind before
  // his record of wrappings was kept, and nothing here can tell which (§6.3). The notice stays where
  // it was, and says nothing while his vault holds another wrapping.
  it('leaves a notice where it was when a move into the backend adopts another wrapping', async () => {
    const CAROL_PASSWORD = 'the password a third computer set';
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);
    const carol = await makeDevice('carol');
    expect((await sync(carol)).error).toBeNull();

    const aliceSalt = await changePassword(alice, PASSWORD, ALICE_PASSWORD);
    await changePassword(bob, PASSWORD, BOB_PASSWORD);
    await settle([alice, bob, carol]);
    expect(await answers(bob, BOB_PASSWORD)).toBe('elsewhere');
    const carolSalt = await changePassword(carol, ALICE_PASSWORD, CAROL_PASSWORD);
    expect((await sync(carol)).error).toBeNull();

    expect(await moveInto(bob)).toEqual({ ok: true, providerId: backend.provider().id });
    expect(await storedSalt(bob)).toBe(carolSalt);
    for (const typed of [BOB_PASSWORD, ALICE_PASSWORD]) {
      expect(await answers(bob, typed), typed).toBe('wrong');
    }
    expect(await answers(bob, CAROL_PASSWORD)).toBe('opens');
    expect(bob.mock.storage.local.snapshot()['vm.passwordNotice']).toEqual({ salt: aliceSalt });
  }, 60_000);
});

/* ---------------------------------------------------------------- a vault the old flush tore */

describe('a vault the old three-call flush left torn, repaired at unlock (§5.4.2)', () => {
  /** Ids in distinct buckets, so one write can rewrite one bucket, fill another and empty a third. */
  async function idsInDistinctBuckets(names: readonly string[]): Promise<string[]> {
    const taken = new Set<number>();
    const ids: string[] = [];
    for (const name of names) {
      for (let n = 0; ; n++) {
        const id = `${name}${String(n)}`;
        const index = await bucketOf(id, template.bucketCount);
        if (taken.has(index)) continue;
        taken.add(index);
        ids.push(id);
        break;
      }
    }
    return ids;
  }

  /**
   * Make `edit` on Alice under 1.2.3's flush, cut after `survive` of its calls. Her worker is then
   * gone, and the next unlock is the password one — the only one that repairs. Nothing syncs
   * between the tear and the repair, and the repair itself must not reach the sync area.
   */
  async function tearAndRepair(edit: () => Promise<unknown>, survive: number): Promise<unknown> {
    useDevice(alice);
    await withOldFlush(alice.mock.storage.local, survive, async () => {
      await edit();
      await alice.repo.flush();
    });
    await alice.repo.lock({ flush: false });

    const remote = backend.remoteFingerprint();
    const fresh = new VaultRepository();
    const repaired = await fresh.unlock(PASSWORD);
    expect(backend.remoteFingerprint()).toBe(remote);
    alice = { ...alice, repo: fresh };
    return repaired;
  }

  it('loses nothing either computer had, and the two converge', async () => {
    const [a, b, c, d] = (await idsInDistinctBuckets(['a', 'b', 'c', 'd'])) as [
      string,
      string,
      string,
      string,
    ];
    await add(alice, a, 'Alpha');
    await add(alice, b, 'Beta');
    await settle([alice, bob]);
    // Bob's own, which Alice has not seen when her vault tears.
    await add(bob, c, 'Gamma');
    await sync(bob);

    // One write that renames a bookmark in a stored bucket (A) and adds one to a bucket Alice has
    // never stored (C), stopped after the buckets and before the header.
    const repaired = await tearAndRepair(async () => {
      await alice.repo.apply([{ kind: 'update', id: a, patch: { title: 'Renamed by Alice' } }]);
      await alice.repo.apply([
        { kind: 'add', input: { type: 'bookmark', id: d, url: 'https://example.com/d', title: 'Delta' } },
      ]);
    }, 1);
    expect(repaired).toEqual({ missing: false, evicted: false });
    expect(titles(alice)).toEqual({ [a]: 'Renamed by Alice', [b]: 'Beta', [d]: 'Delta' });

    await settle([alice, bob]);
    for (const device of [alice, bob]) {
      expect(titles(device), device.name).toEqual({
        [a]: 'Renamed by Alice',
        [b]: 'Beta',
        [c]: 'Gamma',
        [d]: 'Delta',
      });
    }
    expect(await conflictCount(alice)).toBe(0);
    expect(await conflictCount(bob)).toBe(0);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  it('rebuilds a removed bucket as empty, says items may be missing, and the two converge', async () => {
    const [a, b] = (await idsInDistinctBuckets(['a', 'b'])) as [string, string];
    await add(alice, a, 'Alpha');
    await add(alice, b, 'Beta');
    await remove(alice, b);
    await settle([alice, bob]);

    // A purge of the tombstone empties its bucket; the old flush removes it and stops before the
    // header, which still lists it (B).
    const repaired = await tearAndRepair(() => alice.repo.purge(-1), 1);
    expect(repaired).toEqual({ missing: true, evicted: false });

    await settle([alice, bob]);
    expect(liveIds(alice)).toEqual([a]);
    expect(liveIds(bob)).toEqual([a]);
    expect(await conflictCount(alice)).toBe(0);
    expect(await conflictCount(bob)).toBe(0);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);
});

/* ---------------------------------------------------------------- preferences */

describe('preferences travel with the vault', () => {
  it('carries a theme from one device to the other', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await setSetting(alice, { theme: 'dark' }, clock.now());
    await settle([alice, bob]);

    expect((await settingsOf(bob)).theme).toBe('dark');
    // Inside the ciphertext, like everything else about this vault: the remote must not be able to
    // say what theme anyone uses.
    expect(backend.remoteFingerprint()).not.toContain('dark');
  }, 30_000);

  it('keeps both sides when each changed a different preference', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await setSetting(alice, { theme: 'dark' }, clock.now());
    await setSetting(bob, { idleTimeoutMinutes: 30 }, clock.now());
    await settle([alice, bob]);

    for (const device of [alice, bob]) {
      const settings = await settingsOf(device);
      expect(settings.theme, device.name).toBe('dark');
      expect(settings.idleTimeoutMinutes, device.name).toBe(30);
    }
  }, 30_000);

  it('takes the newer answer when both changed the same one, and never asks', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    await setSetting(alice, { theme: 'dark' }, clock.now());
    clock.advance(1_000);
    await setSetting(bob, { theme: 'light' }, clock.now());
    await settle([alice, bob]);

    expect((await settingsOf(alice)).theme).toBe('light');
    expect((await settingsOf(bob)).theme).toBe('light');
    // A theme is not something to interrupt anybody over.
    expect(await conflictCount(alice)).toBe(0);
    expect(await conflictCount(bob)).toBe(0);
  }, 30_000);

  it('leaves the two per-device settings exactly where they were', async () => {
    await add(alice, 'a', 'Alpha');
    await settle([alice, bob]);

    useDevice(bob);
    await writeSettings({ ...DEFAULT_SETTINGS, sidebarWidth: 420, detailWidth: 300 });
    await setSetting(alice, { theme: 'dark', sidebarWidth: 180 }, clock.now());
    await settle([alice, bob]);

    const settings = await settingsOf(bob);
    expect(settings.theme).toBe('dark');
    // A laptop must not inherit a desktop's columns.
    expect(settings.sidebarWidth).toBe(420);
    expect(settings.detailWidth).toBe(300);
  }, 30_000);

  it('settles rather than trading revisions over a preference', async () => {
    await add(alice, 'a', 'Alpha');
    await setSetting(alice, { theme: 'dark' }, clock.now());
    await settle([alice, bob]);

    const before = backend.remoteFingerprint();
    await sync(alice);
    await sync(bob);
    expect(backend.remoteFingerprint()).toBe(before);
  }, 30_000);
});

/* ---------------------------------------------------------------- the fuzz */

describe('randomized interleavings', () => {
  it('converges and loses nothing over 200 scripted interleavings', async () => {
    const random = seededRandom(7_310_726);
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    let counter = 0;

    for (let iteration = 0; iteration < 200; iteration++) {
      const device = random() < 0.5 ? alice : bob;
      useDevice(device);
      const id = ids[Math.floor(random() * ids.length)]!;
      const present = device.repo.getItem(id);
      const roll = random();

      if (present === undefined) {
        if (roll < 0.7) await add(device, id, `Title ${String(counter++)}`);
      } else if (present.deleted === true) {
        // A tombstone is still an item, so this is the "undo a delete" path rather than a
        // second add — which is exactly the distinction that keeps a delete-then-undo from
        // arriving on the other device as a duplicate bookmark.
        if (roll < 0.4) await restore(device, id);
      } else if (roll < 0.2) {
        await remove(device, id);
      } else if (roll < 0.6) {
        await edit(device, id, { title: `Title ${String(counter++)}` });
      } else if (roll < 0.8) {
        await edit(device, id, { note: `Note ${String(counter++)}` });
      } else {
        await edit(device, id, { tags: [`tag${String(Math.floor(random() * 4))}`] });
      }

      // Sync sometimes, so the two drift apart for stretches rather than staying in lockstep.
      if (random() < 0.6) await sync(device);
      // Simulated time, so the mock's own write-rate ceilings are not what this test measures.
      clock.advance(60_000);
    }

    /*
     * Wind down the way a person would: sync, settle whatever is disputed, sync again.
     *
     * It is a *loop* rather than a single pass, and that is worth saying out loud because it looks
     * like a workaround and is not. "Keep mine" on one device pushes a version the other device has
     * also edited, which is a new disagreement — a real one, about a bookmark that genuinely says
     * two different things — and it is raised rather than silently overwritten. Each round strictly
     * reduces the disagreement, so this terminates; the assertion is that it terminates *quickly*.
     */
    let rounds = 0;
    for (; rounds < 6; rounds++) {
      await settle([alice, bob]);
      if ((await conflictCount(alice)) + (await conflictCount(bob)) === 0) break;
      for (const device of [alice, bob]) {
        useDevice(device);
        const pending = await listConflicts(device.repo);
        if (pending.length === 0) continue;
        await forgetConflicts(
          device.repo,
          pending.map((entry) => entry.id),
        );
        await sync(device, { force: true });
      }
    }
    expect(rounds).toBeLessThan(6);
    await settle([alice, bob]);

    expect(liveIds(alice).length).toBeGreaterThan(0);
    expect(liveIds(bob)).toEqual(liveIds(alice));
    expect(fingerprint(bob)).toEqual(fingerprint(alice));
    expect(await conflictCount(alice)).toBe(0);
    expect(await conflictCount(bob)).toBe(0);

    // And the tree is a tree on both of them: nothing ended up under a folder that is not there.
    for (const device of [alice, bob]) {
      useDevice(device);
      for (const item of device.repo.getAll()) {
        expect(item.parentId, `${device.name} ${item.id}`).toBe(ROOT_ID);
      }
    }
  }, 300_000);
});
}
