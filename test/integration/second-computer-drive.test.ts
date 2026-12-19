/**
 * A second computer connecting a backend the first one already moved to (ARCHITECTURE §6.6).
 *
 * Two profiles on one vault: their own `storage.local` and `storage.session`, one shared
 * `storage.sync`, one shared Drive folder. Real repositories, real providers, the real engine and
 * the real merge; the browser and `fetch` are mocked.
 *
 * The flow is the one the settings screen tells people to follow: one computer connects Drive,
 * which takes the vault out of Chrome sync, and the others are meant to connect it as well. A
 * migration that finds a vault there it can open is the second computer arriving, and the property
 * every case here is about is that **arriving loses nothing** — not what the first computer did on
 * Drive in the meantime, and not what the second did on Chrome sync.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Bytes } from '../../src/crypto/codec.js';
import { readHeader, readSettings, writeHeader } from '../../src/storage/local.js';
import { VaultRepository } from '../../src/storage/repo.js';
import { ChromeSyncProvider } from '../../src/sync/chrome-provider.js';
import { DriveApi } from '../../src/sync/drive/api.js';
import { DriveAuth } from '../../src/sync/drive/auth.js';
import { DriveSyncProvider } from '../../src/sync/drive/provider.js';
import {
  configureSync,
  forgetConflicts,
  listConflicts,
  resetSync,
  syncNow,
} from '../../src/sync/engine.js';
import { migrateProvider, type MigrationResult } from '../../src/sync/migration.js';
import { Offline, type ProviderId, type SyncProvider } from '../../src/sync/provider.js';
import { WriteBudget, type BudgetStore } from '../../src/sync/rate.js';
import { isDeleted, type VaultHeader } from '../../src/vault/types.js';
import { incompressibleText } from '../helpers/bytes.js';
import {
  createChromeMock,
  uninstallChromeMock,
  type ChromeMock,
  type Clock,
} from '../mocks/chrome.js';
import { DriveMock } from '../mocks/drive.js';

const PASSWORD = 'a reasonably long master password';

const roomyBudget: BudgetStore = { read: () => Promise.resolve([]), write: () => Promise.resolve() };

let clock: Clock;
let template: VaultHeader;
let dek: Bytes;
let cloud: ChromeMock;
let drive: DriveMock;

interface Device {
  readonly name: string;
  readonly mock: ChromeMock;
  readonly repo: VaultRepository;
}

function use(device: Device): void {
  (globalThis as { chrome?: typeof chrome }).chrome = device.mock.chrome;
}

async function makeDevice(name: string): Promise<Device> {
  const mock = createChromeMock({ clock, grantedPermissions: ['identity'] });
  (mock.chrome.storage as { sync: unknown }).sync = cloud.chrome.storage.sync;
  const device: Device = { name, mock, repo: new VaultRepository() };
  use(device);
  // The same vault on another machine: same salt, same wrapped DEK. Only `deviceId` differs.
  await writeHeader({ ...template, deviceId: name });
  await device.repo.unlockWithDek(dek);
  return device;
}

/** Built per call: the Drive provider keeps its file ids in the profile's own `storage.local`. */
function providers(): (id: ProviderId) => SyncProvider {
  const now = (): number => clock.now();
  return (id) => {
    if (id === 'drive') {
      const auth = new DriveAuth({ clientId: 'test-client', fetch: drive.fetch, now });
      return new DriveSyncProvider({
        auth,
        api: new DriveApi({ auth, fetch: drive.fetch, sleep: () => Promise.resolve() }),
        now,
      });
    }
    return new ChromeSyncProvider({
      budget: new WriteBudget({ store: roomyBudget, perMinute: 1e9, perHour: 1e9 }),
      now,
    });
  };
}

async function sync(device: Device): Promise<void> {
  use(device);
  resetSync();
  configureSync({
    repository: () => Promise.resolve(device.repo),
    provider: providers(),
    now: () => clock.now(),
  });
  const status = await syncNow();
  expect(status.error, `${device.name} synced`).toBeNull();
}

/** How many times the last {@link connect} told open pages to reload. */
let reloads = 0;

async function connect(
  device: Device,
  target: ProviderId,
  provider: (id: ProviderId) => SyncProvider = providers(),
): Promise<MigrationResult> {
  use(device);
  resetSync();
  reloads = 0;
  // The merge of what it finds is the engine's, and so is telling pages of it.
  configureSync({
    repository: () => Promise.resolve(device.repo),
    onVaultChanged: () => {
      reloads++;
    },
  });
  return await migrateProvider(target, {
    repository: () => Promise.resolve(device.repo),
    provider,
    now: () => clock.now(),
  });
}

/** Providers whose Drive connection drops once something has been uploaded: the read-back fails. */
function droppingAfterUpload(): (id: ProviderId) => SyncProvider {
  const real = providers();
  let uploaded = false;
  return (id) => {
    const provider = real(id);
    if (id !== 'drive') return provider;
    const push = provider.pushLight.bind(provider);
    const peek = provider.peek.bind(provider);
    return Object.assign(provider, {
      pushLight: async (...args: Parameters<SyncProvider['pushLight']>) => {
        const stamp = await push(...args);
        uploaded = true;
        return stamp;
      },
      peek: async () => {
        if (uploaded) throw new Offline('The connection dropped.');
        return await peek();
      },
    });
  };
}

/** Providers whose Drive connection is gone by the time anything is uploaded to it. */
function offlineAtUpload(): (id: ProviderId) => SyncProvider {
  const real = providers();
  return (id) => {
    const provider = real(id);
    if (id !== 'drive') return provider;
    return Object.assign(provider, {
      pushLight: () => Promise.reject(new Offline('The connection dropped.')),
    });
  };
}

/** From here on, this device's `storage.local` refuses anything that touches `key`. */
function refuseWritesOf(device: Device, key: string): void {
  const area = device.mock.storage.local;
  const { set, remove } = area;
  const refused = (): Promise<void> => Promise.reject(new Error('The write was refused.'));
  area.set = (items) => (key in items ? refused() : set(items));
  area.remove = (keys) => ([keys].flat().includes(key) ? refused() : remove(keys));
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function settle(...devices: Device[]): Promise<void> {
  for (let round = 0; round < 2; round++) {
    for (const device of devices) await sync(device);
  }
}

async function add(device: Device, id: string, title: string): Promise<void> {
  use(device);
  await device.repo.apply([
    { kind: 'add', input: { type: 'bookmark', id, url: `https://example.com/${id}`, title } },
  ]);
  await device.repo.flush();
}

async function rename(device: Device, id: string, title: string): Promise<void> {
  use(device);
  await device.repo.apply([{ kind: 'update', id, patch: { title } }]);
  await device.repo.flush();
}

async function remove(device: Device, id: string): Promise<void> {
  use(device);
  await device.repo.apply([{ kind: 'delete', id }]);
  await device.repo.flush();
}

/** `count` bookmarks, each with a note that does not compress — the size a quota is about. */
async function addNoted(device: Device, prefix: string, count: number): Promise<void> {
  use(device);
  await device.repo.apply(
    Array.from({ length: count }, (_, index) => ({
      kind: 'add' as const,
      input: {
        type: 'bookmark' as const,
        id: `${prefix}-${String(index)}`,
        url: `https://example.com/${prefix}/${String(index)}`,
        title: `${prefix} ${String(index)}`,
        note: incompressibleText(`${prefix}-${String(index)}`, 2_000),
      },
    })),
  );
  await device.repo.flush();
}

function titles(device: Device): Record<string, string> {
  use(device);
  return Object.fromEntries(device.repo.getAll().map((item) => [item.id, item.title]));
}

/** The bucket tag table: equal tables are equal contents (§6.4, *Convergent*). */
function fingerprint(device: Device): string[] {
  use(device);
  return device.repo.header().buckets.map((meta) => `${String(meta.i)}:${meta.tag}`);
}

/** What the Drive file holds, read through `device`'s key and file ids. */
async function onDrive(device: Device): Promise<Record<string, string>> {
  use(device);
  const provider = providers()('drive');
  await provider.init();
  const pulled = await provider.pullLight();
  if (pulled === null) return {};
  const items = await device.repo.openEncrypted(pulled);
  return Object.fromEntries(
    [...items.values()].filter((item) => !isDeleted(item)).map((item) => [item.id, item.title]),
  );
}

async function conflictIds(device: Device): Promise<string[]> {
  use(device);
  return (await listConflicts(device.repo)).map((conflict) => conflict.id).sort();
}

/** The salt of the wrapped key this device has stored, and the one on Drive: which password each opens with. */
async function storedSalt(device: Device): Promise<string | undefined> {
  use(device);
  return (await readHeader())?.kdf.salt;
}

async function driveSalt(device: Device): Promise<string | undefined> {
  use(device);
  const provider = providers()('drive');
  await provider.init();
  return (await provider.pullLight())?.header.kdf.salt;
}

async function changePassword(device: Device, to: string): Promise<string> {
  use(device);
  await device.repo.changePassword(PASSWORD, to);
  return device.repo.header().kdf.salt;
}

/** "Keep mine" as `syncing.resolve` spells it: the item already holds it, so drop the record. */
async function keepMine(device: Device, id: string): Promise<void> {
  use(device);
  await forgetConflicts(device.repo, [id]);
  resetSync();
  configureSync({
    repository: () => Promise.resolve(device.repo),
    provider: providers(),
    now: () => clock.now(),
  });
  await syncNow({ force: true });
}

/** "Keep theirs": the other version, as an ordinary edit, then the record goes. */
async function keepTheirs(device: Device, id: string): Promise<void> {
  use(device);
  const conflict = (await listConflicts(device.repo)).find((entry) => entry.id === id);
  if (conflict === undefined) throw new Error(`no conflict on ${id}`);
  await device.repo.apply([{ kind: 'update', id, patch: { title: conflict.theirs.title } }]);
  await device.repo.flush();
  await forgetConflicts(device.repo, [id]);
}

let alice: Device;
let bob: Device;

beforeAll(async () => {
  // One PBKDF2 derivation for the file; every device is the same vault, which `unlockWithDek` models.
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
  cloud = createChromeMock({ clock });
  drive = new DriveMock({ now: () => clock.now() });
  alice = await makeDevice('alice');
  bob = await makeDevice('bob');

  await add(alice, 'a', 'Alpha');
  await add(alice, 'b', 'Beta');
  await settle(alice, bob);
  expect(titles(bob)).toEqual({ a: 'Alpha', b: 'Beta' });
});

describe('a second computer connecting Drive', () => {
  /**
   * The finding this file exists for. Bob used to seal his own items and push them over the vault
   * he had just opened, recording his push as the base; Alice's next sync then read everything
   * missing from it as purged and everything older in it as Bob's edit, and her add and her rename
   * were gone from both computers without a conflict or an error.
   */
  it('keeps what the first computer did on Drive in the meantime', async () => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await add(alice, 'z', 'Zeta');
    await rename(alice, 'b', 'Beta, renamed on Drive');
    await sync(alice);

    // Bob is still on Chrome sync, and finds it empty: Alice's migration took the copy out.
    await sync(bob);

    expect(await connect(bob, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    // Her add is on Bob's computer as of the merge, so his open pages have to hear about it.
    expect(reloads).toBe(1);
    use(bob);
    expect((await readSettings()).providerId).toBe('drive');
    await settle(alice, bob);

    // Nothing Alice did is lost, on her side or on Drive.
    expect(titles(alice)).toEqual({ a: 'Alpha', b: 'Beta, renamed on Drive', z: 'Zeta' });
    expect(await onDrive(alice)).toEqual({ a: 'Alpha', b: 'Beta, renamed on Drive', z: 'Zeta' });
    // Bob has her add. Her rename is a question for him rather than a decision: his copy of `b`
    // last agreed with Alice's over a backend Drive knows nothing of, so nothing on this computer
    // can say which of the two titles is the newer one.
    expect(titles(bob)['z']).toBe('Zeta');
    expect(await conflictIds(bob)).toEqual(['b']);
    expect(await conflictIds(alice)).toEqual([]);

    await keepTheirs(bob, 'b');
    await settle(bob, alice);
    expect(titles(alice)['b']).toBe('Beta, renamed on Drive');
    expect(fingerprint(bob)).toEqual(fingerprint(alice));
  }, 60_000);

  /**
   * The other half, and the reason the base this merge uses is not the one Bob keeps for Chrome
   * sync. That base holds everything Bob pushed after Alice had left, none of which Drive has ever
   * seen — measured against it, Bob's own add reads as purged on Drive and his own rename as Drive
   * putting the old title back.
   */
  it('keeps what the second computer did on Chrome sync after the first had left', async () => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await sync(bob);
    await add(bob, 'y', 'Ypsilon');
    await rename(bob, 'a', 'Alpha, renamed on Chrome');
    await sync(bob);

    expect(await connect(bob, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await settle(alice, bob);

    expect(titles(bob)).toEqual({ a: 'Alpha, renamed on Chrome', b: 'Beta', y: 'Ypsilon' });
    expect(titles(alice)['y']).toBe('Ypsilon');
    expect(await conflictIds(bob)).toEqual(['a']);

    await keepMine(bob, 'a');
    await settle(bob, alice);
    expect(titles(alice)).toEqual({ a: 'Alpha, renamed on Chrome', b: 'Beta', y: 'Ypsilon' });
    expect(fingerprint(bob)).toEqual(fingerprint(alice));
  }, 60_000);

  it('asks about a delete on one computer of what the other still has, rather than taking it', async () => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await remove(alice, 'b');
    await sync(alice);
    await sync(bob);

    expect(await connect(bob, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await settle(alice, bob);

    expect(titles(alice)).toEqual({ a: 'Alpha' });
    expect(await onDrive(alice)).toEqual({ a: 'Alpha' });
    expect(await conflictIds(bob)).toEqual(['b']);
  }, 60_000);

  /**
   * The merge is written here before the upload, and stays when the upload fails. The result used
   * to say nothing of it, so settings reported "nothing was changed" over a list that had just
   * grown — and open pages were not told either, because that came after the upload.
   */
  it('says the vault took in what it found when the upload then fails', async () => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await add(alice, 'z', 'Zeta');
    await sync(alice);
    await sync(bob);
    await add(bob, 'y', 'Ypsilon');
    await sync(bob);

    expect(await connect(bob, 'drive', offlineAtUpload())).toEqual({
      ok: false,
      providerId: 'chrome',
      reason: 'offline',
      merged: true,
    });
    expect(titles(bob)['z']).toBe('Zeta');
    expect(reloads).toBe(1);
  }, 60_000);

  /** The vault holds the merge from before the first of its writes, whichever of them is refused. */
  it.each([
    ['the vault', 'vm.meta'],
    ['the conflicts', 'vm.conflicts'],
  ])('says so too when this computer then refuses to store %s', async (_what, key) => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await add(alice, 'z', 'Zeta');
    await sync(alice);
    await sync(bob);

    refuseWritesOf(bob, key);
    expect(await connect(bob, 'drive')).toEqual({
      ok: false,
      providerId: 'chrome',
      reason: 'unknown',
      merged: true,
    });
    expect(titles(bob)['z']).toBe('Zeta');
    expect(reloads).toBe(1);
  }, 60_000);

  it('but not over a question it then could not store, which is on no screen', async () => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await sync(bob);
    await rename(bob, 'b', 'Beta, renamed on Chrome');
    await sync(bob);

    refuseWritesOf(bob, 'vm.conflicts');
    expect(await connect(bob, 'drive')).toEqual({
      ok: false,
      providerId: 'chrome',
      reason: 'unknown',
    });
    expect(await conflictIds(bob)).toEqual([]);
    expect(reloads).toBe(0);
  }, 60_000);

  it('says nothing of a merge when there was nothing there to merge', async () => {
    expect(await connect(alice, 'drive', offlineAtUpload())).toEqual({
      ok: false,
      providerId: 'chrome',
      reason: 'offline',
    });
    expect(reloads).toBe(0);
  }, 60_000);

  it('writes nothing to Drive when the two computers already agree', async () => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    const before = drive.vaultFile()?.version;

    expect(await connect(bob, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    expect(drive.vaultFile()?.version).toBe(before);
    expect(await conflictIds(bob)).toEqual([]);
    expect(reloads).toBe(0);

    // And the base Bob recorded is the one Drive holds: his first sync there has nothing to do.
    await sync(bob);
    expect(drive.vaultFile()?.version).toBe(before);
  }, 60_000);

  /**
   * Coming back to a Drive file this computer wrote last is a first sync like any other. Being the
   * last writer does not make that file an ancestor of this vault (see the cases below), so what
   * changed here while away is asked about, a delete included, and reaches Drive once answered.
   */
  it('asks a computer coming back to its own Drive copy about what it changed while away', async () => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    expect((await connect(alice, 'chrome')).ok).toBe(true);
    await rename(alice, 'a', 'Alpha, renamed on Chrome');
    await remove(alice, 'b');
    await sync(alice);

    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    expect(await conflictIds(alice)).toEqual(['a', 'b']);
    expect(titles(alice)).toEqual({ a: 'Alpha, renamed on Chrome' });
    expect(await onDrive(alice)).toEqual({ a: 'Alpha', b: 'Beta' });

    await keepMine(alice, 'a');
    await keepMine(alice, 'b');
    expect(await conflictIds(alice)).toEqual([]);
    expect(await onDrive(alice)).toEqual({ a: 'Alpha, renamed on Chrome' });
  }, 60_000);

  /**
   * A password changed on the second computer and not yet synced, then Drive connected there.
   *
   * The copy found on Drive holds the wrapping this computer last synced, and three bookmarks more
   * than it: its revision is the higher, and its items are everything the merge would push. Either
   * used to hand it the header, and the old password opened the vault on both computers again.
   */
  it('keeps a password the second computer changed before connecting', async () => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    for (const id of ['x', 'y', 'z']) await add(alice, id, id.toUpperCase());
    await sync(alice);

    const salt = await changePassword(bob, 'a new and equally long master password');
    expect(await connect(bob, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await settle(alice, bob);

    expect(await storedSalt(bob)).toBe(salt);
    expect(await driveSalt(bob)).toBe(salt);
    expect(await storedSalt(alice)).toBe(salt);
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  it('takes a password the first computer changed on Drive, against more edits here', async () => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    const salt = await changePassword(alice, 'a new and equally long master password');
    await sync(alice);

    for (const id of ['x', 'y', 'z']) await add(bob, id, id.toUpperCase());
    expect(await connect(bob, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await settle(alice, bob);

    expect(await storedSalt(bob)).toBe(salt);
    expect(await driveSalt(alice)).toBe(salt);
    expect(await storedSalt(alice)).toBe(salt);
    expect(titles(alice)).toMatchObject({ x: 'X', y: 'Y', z: 'Z' });
  }, 60_000);

  /**
   * The same change, synced on Chrome sync before Drive is connected — which is how it goes, since a
   * password change is pushed right away. The base Bob moves with then holds his new wrapping, and
   * the copy on Drive differing from it read as a password changed there: Alice's old one was taken
   * over his, on both computers and on Drive.
   */
  it('keeps a password the second computer changed, and synced, before connecting', async () => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await add(alice, 'x', 'X');
    await sync(alice);
    // Bob finds Chrome sync empty, Alice's move having taken the copy out, and publishes his.
    await sync(bob);

    const salt = await changePassword(bob, 'a new and equally long master password');
    await sync(bob);
    expect(await connect(bob, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await settle(alice, bob);

    expect(await storedSalt(bob)).toBe(salt);
    expect(await driveSalt(bob)).toBe(salt);
    expect(await storedSalt(alice)).toBe(salt);
    expect(titles(bob)['x']).toBe('X');
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);
});

/**
 * A computer that left Drive for Chrome sync and comes back, with a password changed on one side of
 * the gap. The copy it finds on Drive was last written by the other computer, so nothing on its
 * header says this computer has seen that wrapping before — and the base it moves with describes
 * Chrome sync, not Drive.
 */
describe('a password and a computer coming back to Drive', () => {
  async function bothOnDriveThenAliceLeaves(): Promise<void> {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    expect(await connect(bob, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    expect(await connect(alice, 'chrome')).toEqual({ ok: true, providerId: 'chrome' });
  }

  it('keeps a password it changed while away, over the old one the other computer wrote', async () => {
    await bothOnDriveThenAliceLeaves();
    // Bob is the last to write to Drive, under the wrapping both computers had.
    await add(bob, 'q', 'Q');
    await sync(bob);
    const salt = await changePassword(alice, 'a new and equally long master password');
    await sync(alice);

    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await settle(alice, bob);

    expect(await storedSalt(alice)).toBe(salt);
    expect(await driveSalt(alice)).toBe(salt);
    expect(await storedSalt(bob)).toBe(salt);
    expect(titles(alice)['q']).toBe('Q');
    expect(fingerprint(alice)).toEqual(fingerprint(bob));
  }, 60_000);

  /** The other way round, and the reason a copy that differs is not simply refused. */
  it('takes a password the other computer changed on Drive while it was away', async () => {
    await bothOnDriveThenAliceLeaves();
    const salt = await changePassword(bob, 'a new and equally long master password');
    await sync(bob);
    await add(alice, 'y', 'Y');
    await sync(alice);

    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await settle(alice, bob);

    expect(await storedSalt(alice)).toBe(salt);
    expect(await driveSalt(alice)).toBe(salt);
    expect(await storedSalt(bob)).toBe(salt);
    expect(titles(bob)['y']).toBe('Y');
  }, 60_000);
});

/**
 * A Drive file whose header carries this computer's own `deviceId` is not an ancestor of its vault.
 * What a computer pushes is the outbound view: every conflict it is holding back goes out with the
 * other computer's side in place of its own. That copy is an ancestor only together with the
 * record, and the record can be gone by the time the computer comes back — dropped as settled
 * against another backend whose copy agreed with it. Measured against that copy, the computer's
 * own side read as an edit made since, and it replaced the other computer's edit on every computer
 * without anyone being asked. Carol never leaves Chrome sync, so there is always a copy there.
 */
describe('a computer coming back to Drive after another backend', () => {
  let carol: Device;

  beforeEach(async () => {
    carol = await makeDevice('carol');
    await settle(alice, bob, carol);
  });

  async function aliceRenamesOnDrive(): Promise<void> {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    // Carol publishes her copy to the Chrome sync Alice emptied, and Bob agrees with it.
    await sync(carol);
    await sync(bob);
    await rename(alice, 'b', 'Beta, renamed on Drive');
    await sync(alice);
  }

  it('is asked again about a conflict it left Drive holding back', async () => {
    await aliceRenamesOnDrive();
    expect(await connect(bob, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    expect(await conflictIds(bob)).toEqual(['b']);
    // Bob's move emptied Chrome sync too, and Carol publishes there again.
    await sync(carol);
    // Bob is now the last to write to Drive, and what he wrote carries Alice's `b`, not his.
    await add(bob, 'q', 'Q');
    await sync(bob);
    await sync(alice);

    // Carol's `b` agrees with his, so on Chrome sync the record is settled.
    expect(await connect(bob, 'chrome')).toEqual({ ok: true, providerId: 'chrome' });
    expect(await conflictIds(bob)).toEqual([]);

    expect(await connect(bob, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await settle(alice, bob);

    expect(titles(alice)['b']).toBe('Beta, renamed on Drive');
    expect((await onDrive(alice))['b']).toBe('Beta, renamed on Drive');
    expect(await conflictIds(bob)).toEqual(['b']);
  }, 60_000);

  it('is asked again after a first attempt that stopped once it had uploaded', async () => {
    await aliceRenamesOnDrive();
    await add(bob, 'y', 'Ypsilon');
    await sync(bob);

    expect(await connect(bob, 'drive', droppingAfterUpload())).toEqual({
      ok: false,
      providerId: 'chrome',
      reason: 'offline',
      merged: true,
    });
    expect(await conflictIds(bob)).toEqual(['b']);

    // Still on Chrome sync, where Carol's next write makes Bob merge, and her `b` agrees with his.
    await add(carol, 'w', 'W');
    await sync(carol);
    await sync(bob);
    await sync(alice);

    expect(await connect(bob, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await settle(alice, bob);

    expect(titles(alice)).toEqual({
      a: 'Alpha',
      b: 'Beta, renamed on Drive',
      w: 'W',
      y: 'Ypsilon',
    });
    expect(await conflictIds(bob)).toEqual(['b']);
  }, 60_000);

  /**
   * Another computer writing to Chrome sync starts a sync here (`storage.onChanged`), and nothing
   * kept one from starting while a migration was adopting a vault. That run read Bob's conflicts
   * before the adoption recorded Alice's rename among them and wrote what it had read back over
   * them; the migration then flipped with nothing holding her side back, and Bob's next sync on
   * Drive pushed his old title over hers.
   */
  it('keeps what it found when a Chrome sync starts in the middle of the move', async () => {
    await aliceRenamesOnDrive();
    await add(bob, 'y', 'Ypsilon');
    await sync(bob);
    await add(carol, 'w', 'W');
    await sync(carol);

    use(bob);
    resetSync();
    const real = providers();
    let engineAtPull = false;
    let releasePull: (() => void) | undefined;
    const pullReleased = new Promise<void>((resolve) => {
      releasePull = resolve;
    });
    configureSync({
      repository: () => Promise.resolve(bob.repo),
      provider: (id) => {
        const provider = real(id);
        if (id !== 'chrome') return provider;
        const pull = provider.pullLight.bind(provider);
        return Object.assign(provider, {
          pullLight: async () => {
            engineAtPull = true;
            await pullReleased;
            return await pull();
          },
        });
      },
      now: () => clock.now(),
    });

    const engine: { run: Promise<unknown> | null } = { run: null };
    const result = await migrateProvider('drive', {
      repository: () => Promise.resolve(bob.repo),
      provider: (id) => {
        const provider = real(id);
        if (id !== 'drive') return provider;
        const pull = provider.pullLight.bind(provider);
        const push = provider.pushLight.bind(provider);
        return Object.assign(provider, {
          pullLight: async () => {
            if (engine.run === null) {
              // Carol's write reaches Bob as the migration reads Drive.
              engine.run = syncNow();
              for (let turn = 0; turn < 50 && !engineAtPull; turn++) await nextTurn();
            }
            return await pull();
          },
          pushLight: async (...args: Parameters<SyncProvider['pushLight']>) => {
            // A sync that got going finishes now: after the adoption, before the flip.
            releasePull?.();
            if (engineAtPull) await engine.run;
            return await push(...args);
          },
        });
      },
      now: () => clock.now(),
    });
    await engine.run;

    expect(result).toEqual({ ok: true, providerId: 'drive' });
    expect(await conflictIds(bob)).toEqual(['b']);
    await settle(alice, bob);
    expect(titles(alice)['b']).toBe('Beta, renamed on Drive');
    expect((await onDrive(alice))['b']).toBe('Beta, renamed on Drive');
    expect(await conflictIds(bob)).toEqual(['b']);
  }, 60_000);
});

describe('a computer moving back to Chrome sync', () => {
  /** The same `placeVault`, the other way round: Bob never left Chrome sync and kept using it. */
  it('keeps what another computer still on Chrome sync added there', async () => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await sync(bob);
    await add(bob, 'y', 'Ypsilon');
    await sync(bob);

    expect(await connect(alice, 'chrome')).toEqual({ ok: true, providerId: 'chrome' });
    expect(reloads).toBe(1);
    await settle(alice, bob);

    expect(titles(alice)).toEqual({ a: 'Alpha', b: 'Beta', y: 'Ypsilon' });
    expect(fingerprint(bob)).toEqual(fingerprint(alice));
  }, 60_000);

  /**
   * Measured before the merge, Alice's vault fitted and the two together did not. Chrome's quota
   * refused the push after the merge had been written here, and the answer was "that did not work"
   * rather than how much would fit.
   */
  it('refuses, saying how much would fit, when the two vaults together would not', async () => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    await sync(bob);
    await addNoted(alice, 'from-alice', 30);
    await sync(alice);
    await addNoted(bob, 'from-bob', 30);
    await sync(bob);
    const before = titles(alice);

    const result = await connect(alice, 'chrome');
    expect(result).toMatchObject({
      ok: false,
      providerId: 'drive',
      reason: 'too-large',
      items: 62,
      joined: true,
    });
    expect(result.fits).toBeGreaterThan(30);
    expect(result.fits).toBeLessThan(62);
    // Refused before anything was written: neither vault has taken anything from the other.
    expect(titles(alice)).toEqual(before);
    expect(await conflictIds(alice)).toEqual([]);
    expect(reloads).toBe(0);
    use(alice);
    expect((await readSettings()).providerId).toBe('drive');
  }, 60_000);
});
