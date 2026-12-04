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
import { readSettings, writeHeader } from '../../src/storage/local.js';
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
import type { ProviderId, SyncProvider } from '../../src/sync/provider.js';
import { WriteBudget, type BudgetStore } from '../../src/sync/rate.js';
import { isDeleted, type VaultHeader } from '../../src/vault/types.js';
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

async function connect(device: Device, target: ProviderId): Promise<MigrationResult> {
  use(device);
  resetSync();
  reloads = 0;
  return await migrateProvider(target, {
    repository: () => Promise.resolve(device.repo),
    provider: providers(),
    onVaultChanged: () => {
      reloads++;
    },
    now: () => clock.now(),
  });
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
   * Coming back to a Drive file this computer wrote last. Nobody has touched it since, so it is an
   * ancestor of everything here and the merge can measure against it — which makes this computer's
   * changes changes, a delete included, rather than questions about its own old copy.
   */
  it('takes over, quietly, a Drive copy this computer was the last to write', async () => {
    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    expect((await connect(alice, 'chrome')).ok).toBe(true);
    await rename(alice, 'a', 'Alpha, renamed on Chrome');
    await remove(alice, 'b');
    await sync(alice);

    expect(await connect(alice, 'drive')).toEqual({ ok: true, providerId: 'drive' });
    expect(await conflictIds(alice)).toEqual([]);
    expect(titles(alice)).toEqual({ a: 'Alpha, renamed on Chrome' });
    expect(await onDrive(alice)).toEqual({ a: 'Alpha, renamed on Chrome' });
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
});
