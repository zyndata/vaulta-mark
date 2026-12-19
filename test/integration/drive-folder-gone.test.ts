/**
 * A Drive folder that another computer deleted, or that went to the bin (ARCHITECTURE §13.6).
 *
 * Real repositories, the real engine, the real Drive provider and client, against one in-process
 * Drive that refuses a create into a folder that is not there and serves a binned file by id, as
 * Drive does. Each computer has its own `storage.local`, so its own cached folder and file ids.
 *
 * The computer that created the folder is the one that caches its id, and it used to be the one
 * left behind: every sync created into the deleted folder, was refused, and said "Syncing failed"
 * for good — and with the folder in the bin it went on syncing into the bin, apart from a computer
 * that had started a new folder.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Bytes } from '../../src/crypto/codec.js';
import { readSettings, writeHeader, writeSettings } from '../../src/storage/local.js';
import { VaultRepository } from '../../src/storage/repo.js';
import { DriveApi } from '../../src/sync/drive/api.js';
import { DriveAuth } from '../../src/sync/drive/auth.js';
import {
  DRIVE_FOLDER_NAME,
  DriveSyncProvider,
  VAULT_FILE_NAME,
} from '../../src/sync/drive/provider.js';
import { configureSync, resetSync, syncNow, type SyncStatus } from '../../src/sync/engine.js';
import type { VaultHeader } from '../../src/vault/types.js';
import {
  createChromeMock,
  createClock,
  uninstallChromeMock,
  type ChromeMock,
  type Clock,
} from '../mocks/chrome.js';
import { DriveMock } from '../mocks/drive.js';

interface Vault {
  readonly header: VaultHeader;
  readonly dek: Bytes;
}

interface Device {
  readonly name: string;
  readonly mock: ChromeMock;
  readonly repo: VaultRepository;
}

let clock: Clock;
let ours: Vault;
let another: Vault;
let drive: DriveMock;

function use(device: Device): void {
  (globalThis as { chrome?: typeof chrome }).chrome = device.mock.chrome;
}

/** One PBKDF2 derivation per vault; every computer holding it is `unlockWithDek` from here on. */
async function vault(password: string): Promise<Vault> {
  (globalThis as { chrome?: typeof chrome }).chrome = createChromeMock({ clock }).chrome;
  const repo = new VaultRepository();
  await repo.create(password);
  await repo.flush();
  return { header: repo.header(), dek: repo.exportDek() };
}

/** A computer on Drive, holding `of` — the same vault as the others unless it says otherwise. */
async function makeDevice(name: string, of: Vault = ours): Promise<Device> {
  const mock = createChromeMock({ clock, grantedPermissions: ['identity'] });
  const device: Device = { name, mock, repo: new VaultRepository() };
  use(device);
  await writeHeader({ ...of.header, deviceId: name });
  await device.repo.unlockWithDek(of.dek);
  await writeSettings({ ...(await readSettings()), providerId: 'drive' });
  return device;
}

function provider(fetch: typeof drive.fetch = drive.fetch): DriveSyncProvider {
  const now = (): number => clock.now();
  const auth = new DriveAuth({ clientId: 'test-client', fetch, now });
  return new DriveSyncProvider({
    auth,
    api: new DriveApi({ auth, fetch, sleep: () => Promise.resolve() }),
    now,
  });
}

async function sync(device: Device, fetch?: typeof drive.fetch): Promise<SyncStatus> {
  use(device);
  resetSync();
  configureSync({
    repository: () => Promise.resolve(device.repo),
    provider: () => provider(fetch),
    now: () => clock.now(),
  });
  return await syncNow();
}

async function settle(...devices: Device[]): Promise<void> {
  for (let round = 0; round < 2; round++) {
    for (const device of devices) expect((await sync(device)).error, device.name).toBeNull();
  }
}

async function add(device: Device, id: string): Promise<void> {
  use(device);
  await device.repo.apply([
    { kind: 'add', input: { type: 'bookmark', id, url: `https://example.com/${id}`, title: id } },
  ]);
  await device.repo.flush();
}

function ids(device: Device): string[] {
  use(device);
  return device.repo
    .getAll()
    .map((item) => item.id)
    .sort();
}

/** The folders and vault files a person would see in their Drive, the bin left out. */
function live(name: string): number {
  return [...drive.files.values()].filter((file) => file.name === name && !drive.isTrashed(file))
    .length;
}

let alice: Device;
let bob: Device;

beforeAll(async () => {
  clock = createClock();
  ours = await vault('a reasonably long master password');
  another = await vault('another reasonably long password');
}, 60_000);

afterAll(() => {
  resetSync();
  uninstallChromeMock();
});

beforeEach(async () => {
  resetSync();
  drive = new DriveMock({ now: () => clock.now() });
  // Alice creates the folder, and so caches its id; Bob finds the file by name and caches only it.
  alice = await makeDevice('alice');
  bob = await makeDevice('bob');
  await add(alice, 'a');
  await settle(alice, bob);
  expect(ids(bob)).toEqual(['a']);
});

describe('a Drive folder another computer deleted', () => {
  it('is created again, and the computer that made it takes in what is there', async () => {
    // Bob deletes the copy in Drive — what disconnecting with "Also delete the copy in my Drive",
    // destroying or replacing the synced copy all do — and goes on syncing.
    use(bob);
    await provider().deleteRemote();
    await add(bob, 'x');
    await settle(bob);

    const status = await sync(alice);
    expect(status.error).toBeNull();
    expect(ids(alice)).toEqual(['a', 'x']);
    expect(live(DRIVE_FOLDER_NAME)).toBe(1);
    expect(live(VAULT_FILE_NAME)).toBe(1);
  });

  it('is created again when nobody else made a new one', async () => {
    use(bob);
    await provider().deleteRemote();
    await add(alice, 'y');

    expect((await sync(alice)).error).toBeNull();
    await settle(alice, bob);
    expect(ids(bob)).toEqual(['a', 'y']);
    expect(live(DRIVE_FOLDER_NAME)).toBe(1);
  });

  it('lets another vault put in its place be seen as another vault', async () => {
    use(bob);
    await provider().deleteRemote();
    const stranger = await makeDevice('stranger', another);
    await add(stranger, 's');
    await settle(stranger);

    expect((await sync(alice)).error).toBe('VAULT_MISMATCH');
    expect(ids(alice)).toEqual(['a']);
  });
});

describe('a Drive folder deleted while this computer is creating the vault file', () => {
  /**
   * Alice's Drive, in which only the vault file has gone — by the user, say — so her cached folder
   * id still names a folder. She checks it at the peek and again before her upload; as the second
   * answer comes in, `by` deletes the copy in Drive and uploads its own vault, into a new folder.
   * Her create then finds her folder gone, and the folder found afresh is `by`'s.
   */
  function racing(by: Device): typeof drive.fetch {
    const file = drive.byName(VAULT_FILE_NAME);
    if (file === undefined) throw new Error('no vault file');
    drive.remove(file.id);
    const folder = drive.byName(DRIVE_FOLDER_NAME)?.id ?? '';
    let checks = 0;
    return async (input, init) => {
      const response = await drive.fetch(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(`files/${folder}?`) && ++checks === 2) {
        use(by);
        const theirs = provider();
        await theirs.deleteRemote();
        const sealed = await by.repo.sealSnapshot(by.repo.items(), by.repo.header().vaultRev);
        await theirs.pushLight(sealed, null);
        use(alice);
      }
      return response;
    };
  }

  it('is not given a second vault file, and what is there is merged', async () => {
    const status = await sync(alice, racing(bob));
    expect(live(VAULT_FILE_NAME)).toBe(1);
    expect(status.error).toBe('PRECONDITION_FAILED');

    await add(alice, 'fromAlice');
    await add(bob, 'fromBob');
    await settle(alice, bob);
    const all = ['a', 'fromAlice', 'fromBob'];
    expect(ids(alice)).toEqual(all);
    expect(ids(bob)).toEqual(all);
    expect(live(VAULT_FILE_NAME)).toBe(1);
  });

  it('sees another vault put in its place as another vault', async () => {
    const stranger = await makeDevice('stranger', another);
    await add(stranger, 's');

    expect((await sync(alice, racing(stranger))).error).toBe('PRECONDITION_FAILED');
    expect(live(VAULT_FILE_NAME)).toBe(1);
    expect((await sync(alice)).error).toBe('VAULT_MISMATCH');
    expect(ids(alice)).toEqual(['a']);
  });
});

describe('a Drive folder in the bin', () => {
  it('is not synced into, so two computers do not part ways', async () => {
    const carol = await makeDevice('carol');
    await settle(alice, bob, carol);
    const binned = drive.byName(DRIVE_FOLDER_NAME);
    if (binned === undefined) throw new Error('no folder');
    binned.trashed = true;

    // Carol connects Drive again, so she has no ids cached: she cannot see the binned folder, and
    // makes a new one. Alice and Bob still have the binned file's id, and Drive still serves it.
    use(carol);
    await chrome.storage.local.remove('vm.drive');
    await settle(carol);
    expect(live(DRIVE_FOLDER_NAME)).toBe(1);
    await add(alice, 'fromAlice');
    await add(carol, 'fromCarol');
    await settle(alice, bob, carol);

    const all = ['a', 'fromAlice', 'fromCarol'];
    expect(ids(alice)).toEqual(all);
    expect(ids(bob)).toEqual(all);
    expect(ids(carol)).toEqual(all);
    expect(live(DRIVE_FOLDER_NAME)).toBe(1);
    expect(live(VAULT_FILE_NAME)).toBe(1);
  });
});
