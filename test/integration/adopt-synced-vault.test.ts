/**
 * A second computer joining a vault that is already in sync.
 *
 * Phase 7 made two devices that *both already hold the vault* converge. This is the step before
 * that one, and the step a real second profile actually hits first: a fresh install, an empty
 * `storage.local`, and a vault sitting in `chrome.storage.sync` that Chrome replicated there.
 *
 * Everything needed to open it is in the header the first device pushed — the KDF salt and the
 * wrapped data key — so the master password is the whole of the setup. Nothing is exported, copied
 * or scanned.
 *
 * The shape of the harness is the same as `two-device-sync.test.ts`: two profiles, each with its
 * own `storage.local` and `storage.session`, sharing one sync area.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';

import { UnsupportedSchemaError, WrongPasswordError } from '../../src/crypto/errors.js';
import {
  LOCAL_KEYS,
  readOnboarding,
  readSettings,
  writeOnboarding,
  writeSettings,
} from '../../src/storage/local.js';
import { VaultRepository } from '../../src/storage/repo.js';
import { ChromeSyncProvider } from '../../src/sync/chrome-provider.js';
import { configureSync, resetSync, syncNow } from '../../src/sync/engine.js';
import { WriteBudget, type BudgetStore } from '../../src/sync/rate.js';
import { saveIcon } from '../../src/thumbs/favicons.js';
import { VaultLockedError, VaultStateError } from '../../src/vault/errors.js';
import { stampSettings } from '../../src/vault/settings-sync.js';
import { DEFAULT_SETTINGS, type VaultSettings } from '../../src/vault/types.js';
import { fakeDrive } from '../helpers/provider.js';
import { createChromeMock, uninstallChromeMock, type ChromeMock } from '../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';
const OTHER_PASSWORD = 'a completely different master password';

let cloud: ChromeMock;

const roomyBudget: BudgetStore = { read: () => Promise.resolve([]), write: () => Promise.resolve() };

function providerFor(): ChromeSyncProvider {
  return new ChromeSyncProvider({
    budget: new WriteBudget({ store: roomyBudget, perMinute: 1e9, perHour: 1e9 }),
    now: () => cloud.clock.now(),
  });
}

/** A profile: its own local and session storage, the shared sync area, and its own module state. */
function profile(): ChromeMock {
  const mock = createChromeMock({ clock: cloud.clock });
  (mock.chrome.storage as { sync: unknown }).sync = cloud.chrome.storage.sync;
  return mock;
}

function use(mock: ChromeMock): void {
  (globalThis as { chrome?: typeof chrome }).chrome = mock.chrome;
}

type Session = typeof import('../../src/background/session.js');

/** `session.ts` reads the ambient `chrome`, so it is imported fresh per profile. */
async function sessionFor(mock: ChromeMock): Promise<Session> {
  use(mock);
  return await import('../../src/background/session.js');
}

/**
 * Unlock, and cancel the freshness probe an unlock schedules (§13.4).
 *
 * Every sync in this file is run by hand, on the profile the test has just switched to. The
 * unlock's probe fires a moment later into whichever profile is current by then, and a test's own
 * sync that starts while it runs joins it — and returns before its own change has gone out.
 */
async function unlock(session: Session): Promise<void> {
  await session.unlock(PASSWORD);
  resetSync();
}

function configure(repo: VaultRepository | null): void {
  const provider = providerFor();
  configureSync({
    repository: () => Promise.resolve(repo),
    provider: () => provider,
    now: () => cloud.clock.now(),
  });
}

let first: ChromeMock;
let second: ChromeMock;

beforeAll(() => {
  cloud = createChromeMock();
});

afterAll(() => {
  resetSync();
  uninstallChromeMock();
});

/**
 * A first profile with a vault and three bookmarks in it, pushed to sync.
 *
 * Rebuilt per test rather than shared, because adoption is a one-way door: once the second profile
 * has joined there is no "not joined yet" to go back to.
 */
async function seedFirstProfile(password = PASSWORD): Promise<VaultRepository> {
  first = profile();
  use(first);
  const repo = new VaultRepository();
  await repo.create(password);
  await repo.apply([
    { kind: 'add', input: { type: 'folder', id: 'f', title: 'Reading' } },
    {
      kind: 'add',
      input: { type: 'bookmark', id: 'a', url: 'https://example.com/a', title: 'Alpha', parentId: 'f' },
    },
    {
      kind: 'add',
      input: {
        type: 'bookmark',
        id: 'b',
        url: 'https://example.com/b',
        title: 'Beta',
        tags: ['later'],
        note: 'worth a second look',
      },
    },
  ]);
  await repo.flush();

  configure(repo);
  await syncNow();
  return repo;
}

/**
 * Change a preference on the first profile, the way `session.updateSettings` does.
 *
 * The local file *and* the synced record: the first is what this device reads, the second is what
 * travels. Written here rather than driven through the worker because this suite has no worker.
 */
async function preferOnFirst(patch: Partial<VaultSettings>, repo: VaultRepository): Promise<void> {
  use(first);
  const previous = await readSettings();
  const next = { ...previous, ...patch };
  await writeSettings(next);
  await repo.setSyncedSettings(
    stampSettings(repo.syncedSettings(), previous, next, cloud.clock.now()),
  );
  await repo.flush();
  configure(repo);
  await syncNow();
}

beforeEach(() => {
  resetSync();
  cloud = createChromeMock({ clock: cloud.clock });
});

/* ------------------------------------------------------------------ the flow */

describe('a second profile with a synced vault waiting', () => {
  it('is offered the password rather than the create form', async () => {
    await seedFirstProfile();

    second = profile();
    const session = await sessionFor(second);
    configure(null);

    const state = await session.state();
    expect(state.exists).toBe(false);
    expect(state.adoptable).toBe(true);
  }, 60_000);

  it('offers the create form when the sync area is genuinely empty', async () => {
    second = profile();
    const session = await sessionFor(second);
    configure(null);

    const state = await session.state();
    expect(state.exists).toBe(false);
    expect(state.adoptable).toBe(false);
  }, 30_000);

  it('joins the vault with the master password, and gets every bookmark', async () => {
    await seedFirstProfile();

    second = profile();
    const session = await sessionFor(second);
    const joined = new VaultRepository();
    configure(joined);

    await unlock(session);

    const repo = await session.currentRepository();
    expect(repo).not.toBeNull();
    const titles = repo!.getAll().map((item) => item.title).sort();
    expect(titles).toEqual(['Alpha', 'Beta', 'Reading']);

    // Structure, tags and notes survive — this is a whole vault, not a list of links.
    const beta = repo!.getItem('b');
    expect(beta?.type === 'bookmark' && beta.tags).toEqual(['later']);
    expect(beta?.type === 'bookmark' && beta.note).toBe('worth a second look');
    expect(repo!.getItem('a')?.parentId).toBe('f');
  }, 60_000);

  it('takes a device identity of its own rather than the one it joined', async () => {
    const origin = await seedFirstProfile();
    const originDevice = origin.header().deviceId;

    second = profile();
    const session = await sessionFor(second);
    await unlock(session);
    const repo = await session.currentRepository();

    // `deviceId` labels the sides of a conflict. Two devices claiming to be the same one would
    // mislabel every disagreement they ever had.
    expect(repo!.header().deviceId).not.toBe(originDevice);
  }, 60_000);

  it('writes nothing at all when the password is wrong', async () => {
    await seedFirstProfile();

    second = profile();
    const session = await sessionFor(second);
    configure(null);

    await expect(session.unlock(OTHER_PASSWORD)).rejects.toBeInstanceOf(WrongPasswordError);

    // Not a half-adopted vault, not a header without buckets — as empty as before the attempt.
    expect(Object.keys(second.storage.local.snapshot())).toEqual([]);
    expect(Object.keys(second.storage.session.snapshot())).toEqual([]);
    expect((await session.state()).exists).toBe(false);
  }, 60_000);

  it('says there is nothing to unlock when there is neither a local nor a synced vault', async () => {
    second = profile();
    const session = await sessionFor(second);
    configure(null);
    await expect(session.unlock(PASSWORD)).rejects.toBeInstanceOf(VaultStateError);
  }, 30_000);

  it('records the merge base, so joining does not push the vault straight back', async () => {
    await seedFirstProfile();

    second = profile();
    const session = await sessionFor(second);
    await unlock(session);
    const repo = await session.currentRepository();
    configure(repo);

    expect(Object.keys(second.storage.local.snapshot())).toContain(LOCAL_KEYS.base);

    // The first sync after joining has nothing to do: same items, same revision, same remote.
    const before = JSON.stringify(cloud.storage.sync.snapshot());
    const status = await syncNow();
    expect(status.error).toBeNull();
    expect(JSON.stringify(cloud.storage.sync.snapshot())).toBe(before);
  }, 60_000);

  it('syncs both ways from then on, like any other pair of devices', async () => {
    const origin = await seedFirstProfile();

    second = profile();
    const session = await sessionFor(second);
    await unlock(session);
    const joined = (await session.currentRepository())!;

    // The joined profile adds something and pushes it.
    use(second);
    await joined.apply([
      { kind: 'add', input: { type: 'bookmark', id: 'c', url: 'https://example.com/c', title: 'Gamma' } },
    ]);
    await joined.flush();
    configure(joined);
    await syncNow();

    // The original picks it up.
    use(first);
    configure(origin);
    await syncNow();
    expect(origin.getAll().map((item) => item.id).sort()).toEqual(['a', 'b', 'c', 'f']);
  }, 60_000);
});

/* ------------------------------------------------------------------ guards */

describe('adopting is refused when it would be wrong', () => {
  it('will not adopt onto a profile that already holds a vault', async () => {
    await seedFirstProfile();
    const pulled = await providerFor().pullLight();

    second = profile();
    use(second);
    const repo = new VaultRepository();
    await repo.create(OTHER_PASSWORD);
    await repo.flush();

    // Adoption is for an empty profile. Overwriting a vault that is already here is what
    // `destroy()` is for, and it is not something a password prompt should do by accident.
    await expect(repo.adopt(pulled!, PASSWORD)).rejects.toBeInstanceOf(VaultStateError);
  }, 60_000);

  it('will not adopt a vault written by a newer VaultaMark', async () => {
    await seedFirstProfile();
    const pulled = await providerFor().pullLight();

    second = profile();
    use(second);
    const repo = new VaultRepository();
    const fromTheFuture = {
      ...pulled!,
      header: { ...pulled!.header, schemaVersion: pulled!.header.schemaVersion + 1 },
    };
    // Told to update rather than told the password is wrong — and, crucially, before any key is
    // derived, so the message is not a guess.
    await expect(repo.adopt(fromTheFuture, PASSWORD)).rejects.toBeInstanceOf(UnsupportedSchemaError);
    expect(Object.keys(second.storage.local.snapshot())).toEqual([]);
  }, 60_000);
});

/* ------------------------------------------------------------------ the collision */

describe('a second vault created beside a synced one', () => {
  it('reports a mismatch instead of retrying forever, and damages neither side', async () => {
    const origin = await seedFirstProfile();
    const originalRemote = JSON.stringify(cloud.storage.sync.snapshot());

    // The escape hatch: someone declines to join and creates their own vault instead.
    second = profile();
    use(second);
    const separate = new VaultRepository();
    await separate.create(OTHER_PASSWORD);
    await separate.apply([
      { kind: 'add', input: { type: 'bookmark', id: 'z', url: 'https://example.com/z', title: 'Zeta' } },
    ]);
    await separate.flush();

    configure(separate);
    const status = await syncNow();

    // Named, so the status line can say something true rather than "it will be retried".
    expect(status.error).toBe('VAULT_MISMATCH');
    // And nothing was pushed: the first profile's synced copy is exactly as it was.
    expect(JSON.stringify(cloud.storage.sync.snapshot())).toBe(originalRemote);

    use(first);
    configure(origin);
    await syncNow();
    expect(origin.getAll().map((item) => item.id).sort()).toEqual(['a', 'b', 'f']);
  }, 60_000);

  /**
   * The same collision, met from the other side and before the new vault holds anything.
   *
   * The second profile takes the sync area over first — "Overwrite the synced copy with this vault",
   * or a destroy that removed the synced copy and a create after it — and pushes a vault with no
   * bookmark yet: a header whose every bucket is empty and stored nowhere. Nothing in it opens, so
   * nothing in it used to be checked, and the first profile read it as its own vault emptied. Its
   * merge took every bookmark it had not edited as deleted, and with no synced settings to tell the
   * two apart it adopted the other vault's wrapped key as well, so its own password stopped working.
   */
  it('reports a mismatch for another vault with nothing in it yet, and deletes nothing here', async () => {
    const origin = await seedFirstProfile();
    const salt = origin.header().kdf.salt;

    second = profile();
    use(second);
    const separate = new VaultRepository();
    await separate.create(OTHER_PASSWORD);
    await separate.flush();
    await providerFor().disconnect();
    configure(separate);
    expect((await syncNow()).error).toBeNull();
    const theirs = JSON.stringify(cloud.storage.sync.snapshot());

    use(first);
    configure(origin);
    const status = await syncNow();

    expect(status.error).toBe('VAULT_MISMATCH');
    expect(origin.getAll().map((item) => item.id).sort()).toEqual(['a', 'b', 'f']);
    expect(origin.header().kdf.salt).toBe(salt);
    expect(Object.keys(first.storage.local.snapshot())).toContain(LOCAL_KEYS.base);
    // Decided before anything was pushed, as with any other vault that will not open (§6.5.1).
    expect(JSON.stringify(cloud.storage.sync.snapshot())).toBe(theirs);
  }, 60_000);
});

/* ------------------------------------------------------------------ the way out of it */

/**
 * Settling the collision by keeping the *synced* vault.
 *
 * The other answer — overwrite the synced copy — has existed since the first mismatch fix. This one
 * is for the case that answer is wrong for, and it is the common one: a profile that lost its
 * `storage.local` and made a new vault with the same password. Same password, new random DEK, so the
 * bytes in the sync area stay unreadable however many times the merge is retried; and they are the
 * ones with the bookmarks in them.
 */
describe('joining the synced vault instead of the one that is here', () => {
  /** A second profile with its own vault, an open session on it, and a mismatch against sync. */
  async function collide(): Promise<typeof import('../../src/background/session.js')> {
    second = profile();
    const session = await sessionFor(second);
    await session.createVault(OTHER_PASSWORD);
    const separate = (await session.currentRepository())!;
    await separate.apply([
      { kind: 'add', input: { type: 'bookmark', id: 'z', url: 'https://example.com/z', title: 'Zeta' } },
    ]);
    await separate.flush();

    configure(separate);
    expect((await syncNow()).error).toBe('VAULT_MISMATCH');
    return session;
  }

  it('erases the vault that was here and opens the synced one in its place', async () => {
    await seedFirstProfile();
    const session = await collide();

    use(second);
    const pulled = await providerFor().pullLight();
    await session.adoptRemoteVault(pulled!, PASSWORD, 'chrome');

    const repo = (await session.currentRepository())!;
    expect(repo.getAll().map((item) => item.id).sort()).toEqual(['a', 'b', 'f']);
    // Not merged beside it: the vault that was here is gone, tombstones and all.
    expect(repo.getItem('z')).toBeUndefined();
  }, 60_000);

  it('takes a device identity of its own, exactly as joining from empty does', async () => {
    const origin = await seedFirstProfile();
    const session = await collide();

    use(second);
    const pulled = await providerFor().pullLight();
    await session.adoptRemoteVault(pulled!, PASSWORD, 'chrome');

    expect((await session.currentRepository())!.header().deviceId).not.toBe(
      origin.header().deviceId,
    );
  }, 60_000);

  // Erased with the vault, a clock set back when the synced one was taken started the next day's
  // wait at the backdated time (§6.3). The note is this computer's, not the vault's.
  it('keeps this computer’s note of its clock, which belongs to no vault', async () => {
    await seedFirstProfile();
    const session = await collide();

    use(second);
    const noted = second.storage.local.snapshot()[LOCAL_KEYS.clockSeen];
    expect(noted).toBeTypeOf('number');
    const pulled = await providerFor().pullLight();
    await session.adoptRemoteVault(pulled!, PASSWORD, 'chrome');

    expect(second.storage.local.snapshot()[LOCAL_KEYS.clockSeen]).toBe(noted);
  }, 60_000);

  // The erase took them with the vault (§6.5.1): the toolbar went back to its default look at the
  // next wake, and every preference the synced vault had no opinion on went back to its default.
  it('keeps this computer’s own settings and setup progress, with the synced vault’s laid over them', async () => {
    const origin = await seedFirstProfile();
    await preferOnFirst({ theme: 'dark' }, origin);
    const session = await collide();

    use(second);
    const own: VaultSettings = {
      ...(await readSettings()),
      theme: 'light',
      idleTimeoutMinutes: 1,
      sortBy: 'title',
      localThumbnails: true,
      thumbnailsOffered: true,
      toolbarIcon: 'folder',
      toolbarTitle: 'Notes',
      sidebarWidth: 420,
      detailWidth: 300,
      popupView: 'folders',
    };
    await writeSettings(own);
    const progress = { completedAt: 1_750_000_000_000, step: 4, incognitoSkipped: true };
    await writeOnboarding(progress);

    const pulled = await providerFor().pullLight();
    await session.adoptRemoteVault(pulled!, PASSWORD, 'chrome');

    // The one preference the synced vault was given; everything else as this computer had it.
    expect(await readSettings()).toEqual({ ...own, theme: 'dark' });
    expect(await readOnboarding()).toEqual(progress);
    // Laid over, not stamped: the vault's record still says only what its own computer chose.
    const repo = (await session.currentRepository())!;
    expect(Object.keys(repo.syncedSettings())).toEqual(['theme']);
  }, 60_000);

  it('leaves the vault that is here open and intact when the password is wrong', async () => {
    await seedFirstProfile();
    const session = await collide();

    use(second);
    const pulled = await providerFor().pullLight();
    await expect(
      session.adoptRemoteVault(pulled!, 'not this vault’s password', 'chrome'),
    ).rejects.toBeInstanceOf(WrongPasswordError);

    // Nothing was erased, and the session survives: the old DEK never left `storage.session`, so the
    // next read rebuilds the vault that is still on disk. A typo costs a second and a half.
    const repo = await session.currentRepository();
    expect(repo).not.toBeNull();
    expect(repo!.getAll().map((item) => item.id)).toEqual(['z']);
  }, 60_000);

  /*
   * The session on the vault here, while the adoption runs (§5.5). It used to stay open on the old
   * key in `storage.session` until the adopted vault's record replaced it: a request in the second
   * the key derivation takes rebuilt the old vault and cached it, a write through that could land
   * after the adopted vault's, the adopted vault was handed out under the old record, and a touch
   * already reading the old record wrote it back over the new one.
   */
  describe('the session on the vault being replaced', () => {
    interface Held {
      readonly reached: Promise<void>;
      readonly release: () => void;
    }

    // A test that fails while a call is held would leave the adoption hanging inside the Drive-record
    // queue it shares with every later test, so each one is let go and waited out here.
    const held: Held[] = [];
    const running: Promise<unknown>[] = [];

    afterEach(async () => {
      for (const hold of held.splice(0)) hold.release();
      await Promise.allSettled(running.splice(0));
    });

    /** Stop the next call to `method` on `area` that `matches` until `release`. */
    function holdNext(
      method: 'get' | 'set' | 'remove',
      matches: (arg: unknown) => boolean,
      where: 'local' | 'session' = 'local',
    ): Held {
      const area = second.storage[where] as unknown as Record<
        string,
        (arg: unknown) => Promise<unknown>
      >;
      const original = area[method]!;
      let arrive: () => void = () => undefined;
      let release: () => void = () => undefined;
      const reached = new Promise<void>((resolve) => (arrive = resolve));
      const letGo = new Promise<void>((resolve) => (release = resolve));
      area[method] = async (arg: unknown): Promise<unknown> => {
        if (matches(arg)) {
          area[method] = original;
          arrive();
          await letGo;
        }
        return await original(arg);
      };
      const hold = { reached, release };
      held.push(hold);
      return hold;
    }

    function dekInSession(): string | undefined {
      const record = second.storage.session.snapshot()['vm.session'] as { dek?: string } | undefined;
      return record?.dek;
    }

    const asksForSettings = (keys: unknown): boolean =>
      keys === LOCAL_KEYS.settings || (Array.isArray(keys) && keys.includes(LOCAL_KEYS.settings));

    it('hands out neither vault once the password is proven, and closes the one rebuilt before', async () => {
      await seedFirstProfile();
      const session = await collide();
      use(second);
      const pulled = await providerFor().pullLight();
      const erase = holdNext('remove', (keys) => Array.isArray(keys) && keys.includes(LOCAL_KEYS.meta));

      const adopting = session.adoptRemoteVault(pulled!, PASSWORD, 'chrome');
      running.push(adopting);
      // While the key is derived, a page or the upkeep needs the vault, and rebuilds it.
      const rebuilt = await session.currentRepository();
      expect(rebuilt?.getItem('z')).toBeDefined();

      await erase.reached;
      await expect(session.currentRepository()).resolves.toBeNull();
      expect(rebuilt?.locked).toBe(true);
      expect(dekInSession()).toBeUndefined();
      erase.release();
      await adopting;

      const adopted = (await session.currentRepository())!;
      expect(adopted.getAll().map((item) => item.id).sort()).toEqual(['a', 'b', 'f']);
    }, 60_000);

    // Past the proof the vault here is being erased, so a failure cannot hand it back: the profile
    // is locked, as a lock leaves it (INV-7), and every page is told.
    it('leaves the profile locked when the adopted vault cannot be written', async () => {
      await seedFirstProfile();
      const session = await collide();
      use(second);
      const pulled = await providerFor().pullLight();
      const theirs = pulled!.header.kdf.salt;
      await second.storage.session.set({ [session.POPUP_FOLDER_KEY]: 'f' });
      const area = second.storage.local as unknown as Record<string, (arg: unknown) => Promise<unknown>>;
      const set = area['set']!;
      area['set'] = (items) => {
        const meta = (items as Record<string, { kdf?: { salt?: string } } | undefined>)[LOCAL_KEYS.meta];
        if (meta?.kdf?.salt !== theirs) return set(items);
        area['set'] = set;
        return Promise.reject(new Error('the disk is full'));
      };
      const seen = second.observeMessages();

      await expect(session.adoptRemoteVault(pulled!, PASSWORD, 'chrome')).rejects.toThrow();

      expect(second.storage.session.snapshot()).toEqual({});
      await expect(session.currentRepository()).resolves.toBeNull();
      expect(seen).toContainEqual({ type: 'SESSION_LOCKED', reason: 'manual' });
    }, 60_000);

    // The same, one step later: the adopted vault is written and cached, and starting its session
    // fails. That step was outside the failure handling, so the adopted vault stayed cached and open,
    // the pages kept the replaced vault's list, and the alarms and the session area were left as they
    // were.
    it('leaves the profile locked when the adopted vault’s session cannot be started', async () => {
      await seedFirstProfile();
      const session = await collide();
      use(second);
      const pulled = await providerFor().pullLight();
      const theirs = pulled!.header.kdf.salt;
      await second.storage.session.set({ [session.POPUP_FOLDER_KEY]: 'f' });
      expect([...second.alarms.keys()]).toContain('vm.autolock');
      const area = second.storage.local as unknown as Record<string, (arg: unknown) => Promise<unknown>>;
      const set = area['set']!;
      let written = false;
      area['set'] = (items) => {
        const record = items as Record<string, { kdf?: { salt?: string } } | undefined>;
        if (record[LOCAL_KEYS.meta]?.kdf?.salt === theirs) written = true;
        if (!written || !(LOCAL_KEYS.settings in record)) return set(items);
        area['set'] = set;
        return Promise.reject(new Error('the disk is full'));
      };
      const seen = second.observeMessages();

      await expect(session.adoptRemoteVault(pulled!, PASSWORD, 'chrome')).rejects.toThrow(
        'the disk is full',
      );

      expect(second.storage.session.snapshot()).toEqual({});
      await expect(session.currentRepository()).resolves.toBeNull();
      expect([...second.alarms.keys()]).not.toContain('vm.autolock');
      expect(seen).toContainEqual({ type: 'SESSION_LOCKED', reason: 'manual' });
    }, 60_000);

    it('lets a save the replaced vault began land before the erase, never after the adopted vault', async () => {
      await seedFirstProfile();
      const session = await collide();
      use(second);
      const pulled = await providerFor().pullLight();
      const theirs = pulled!.header.kdf.salt;

      const adopting = session.adoptRemoteVault(pulled!, PASSWORD, 'chrome');
      running.push(adopting);
      const rebuilt = (await session.currentRepository())!;
      const ours = rebuilt.header().kdf.salt;
      await rebuilt.apply([
        { kind: 'add', input: { type: 'bookmark', id: 'late', url: 'https://example.com/late', title: 'Late' } },
      ]);
      const save = holdNext('set', (items) => {
        const meta = (items as Record<string, { kdf?: { salt?: string } } | undefined>)[LOCAL_KEYS.meta];
        return meta?.kdf?.salt === ours;
      });
      const saving = rebuilt.flush();
      running.push(saving);
      await save.reached;
      // Let it go once the session it belonged to is over.
      const before = dekInSession();
      await vi.waitFor(() => {
        expect(dekInSession()).not.toBe(before);
      }, { timeout: 30_000 });
      save.release();
      await Promise.all([adopting, saving]);

      expect(second.storage.local.snapshot()[LOCAL_KEYS.meta]).toMatchObject({ kdf: { salt: theirs } });
      const reopened = new VaultRepository();
      await reopened.unlock(PASSWORD);
      expect(reopened.getAll().map((item) => item.id).sort()).toEqual(['a', 'b', 'f']);
    }, 60_000);

    // The panic shortcut drops the key without waiting for a save under way, and nulls the cache the
    // erase looked in: the save landed after the adopted vault, which then refused its password while
    // the replaced vault's opened, repaired, on this computer.
    it('lets a save the replaced vault began land before the erase when the panic shortcut closed it', async () => {
      await seedFirstProfile();
      const session = await collide();
      use(second);
      const pulled = await providerFor().pullLight();
      const theirs = pulled!.header.kdf.salt;

      const adopting = session.adoptRemoteVault(pulled!, PASSWORD, 'chrome');
      const outcome = adopting.then(
        () => null,
        (error: unknown) => error,
      );
      running.push(outcome);
      const rebuilt = (await session.currentRepository())!;
      const ours = rebuilt.header().kdf.salt;
      await rebuilt.apply([
        { kind: 'add', input: { type: 'bookmark', id: 'late', url: 'https://example.com/late', title: 'Late' } },
      ]);
      const save = holdNext('set', (items) => {
        const meta = (items as Record<string, { kdf?: { salt?: string } } | undefined>)[LOCAL_KEYS.meta];
        return meta?.kdf?.salt === ours;
      });
      const saving = rebuilt.flush();
      running.push(saving);
      await save.reached;
      await session.lock({ reason: 'panic' });

      // Let go only once the adoption has proven the password and had every chance to erase.
      const session$ = second.storage.session as unknown as Record<string, (arg: unknown) => Promise<void>>;
      const remove = session$['remove']!;
      const proven = new Promise<void>((resolve) => {
        session$['remove'] = (keys) => {
          session$['remove'] = remove;
          resolve();
          return remove(keys);
        };
      });
      await proven;
      await new Promise((resolve) => setTimeout(resolve, 100));
      save.release();
      // The lock came before the proof, so it wins, as over an unlock: no session on the adopted vault.
      expect(await outcome).toBeInstanceOf(VaultLockedError);
      await saving;

      expect(second.storage.local.snapshot()[LOCAL_KEYS.meta]).toMatchObject({ kdf: { salt: theirs } });
      const reopened = new VaultRepository();
      await expect(reopened.unlock(PASSWORD)).resolves.toBeNull();
      expect(reopened.getAll().map((item) => item.id).sort()).toEqual(['a', 'b', 'f']);
    }, 60_000);

    it('hands out the adopted vault only under its own record', async () => {
      await seedFirstProfile();
      const session = await collide();
      use(second);
      const pulled = await providerFor().pullLight();
      // The adopted vault is cached, and the settings it opens with are being read.
      const opening = holdNext('get', asksForSettings);

      const adopting = session.adoptRemoteVault(pulled!, PASSWORD, 'chrome');
      running.push(adopting);
      await opening.reached;
      await expect(session.currentRepository()).resolves.toBeNull();
      expect(dekInSession()).toBeUndefined();
      opening.release();
      await adopting;

      expect(dekInSession()).toBeDefined();
      expect((await session.currentRepository())!.getItem('a')).toBeDefined();
    }, 60_000);

    // A note that a host has no stored icon is the replaced vault's, and hid the adopted vault's
    // icon for that host until the worker died (§10.1).
    it('takes no note of a missing icon across to the adopted vault', async () => {
      const icons = await import('../../src/background/icon-cache.js');
      await seedFirstProfile();
      const session = await collide();
      use(second);
      const pulled = await providerFor().pullLight();
      icons.markIconMissing('example.com');

      await session.adoptRemoteVault(pulled!, PASSWORD, 'chrome');

      expect(icons.iconKnownMissing('example.com')).toBe(false);
    }, 60_000);

    /**
     * The vault here open, a synced one to adopt over it, and a Drive whose answer to the next icon
     * lookup waits until `lookup.release` — so a lookup can be held past the adoption's end.
     */
    async function adoptionWithIconLookupHeld() {
      const icons = await import('../../src/background/icon-cache.js');
      const items = await import('../../src/background/items.js');
      // The worker's notes outlive a test here, and one left noted would answer before Drive is asked.
      icons.resetIconMisses();
      await seedFirstProfile();
      const session = await collide();
      use(second);
      const pulled = (await providerFor().pullLight())!;
      const drive = fakeDrive();
      const getIcon = drive.getIcon.bind(drive);
      let asked: () => void = () => undefined;
      let answer: () => void = () => undefined;
      const answered = new Promise<void>((resolve) => (answer = resolve));
      const lookup: Held = {
        reached: new Promise<void>((resolve) => (asked = resolve)),
        release: () => {
          answer();
        },
      };
      held.push(lookup);
      vi.spyOn(drive, 'getIcon').mockImplementationOnce(async (name) => {
        asked();
        await answered;
        return await getIcon(name);
      });
      configureSync({ repository: () => session.currentRepository(), provider: () => drive });
      // The old record's removal comes right after the proof, so holding it holds the hook there.
      const removal = holdNext('remove', (keys) => keys === session.SESSION_KEY, 'session');
      return { icons, items, session, pulled, drive, lookup, removal };
    }

    /** No miss noted, and the adopted vault's own icon for the host is the one a row is shown. */
    async function expectNoMissNoted(
      setup: Awaited<ReturnType<typeof adoptionWithIconLookupHeld>>,
    ): Promise<void> {
      const { icons, items, session, drive } = setup;
      expect(icons.iconKnownMissing('example.com')).toBe(false);
      const adopted = (await session.currentRepository())!;
      const png = new Uint8Array(64);
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      await saveIcon({ cipher: adopted.iconCipher(), provider: drive }, 'example.com', png);
      expect((await items.icon('https://example.com/a')).image).not.toBeNull();
    }

    // A refresh asked for while the key is derived is handed the vault rebuilt from the old record,
    // and took its lock check only after its touch: past the proof, so the check stayed open, and a
    // miss Drive answered after the adoption had forgotten every note was noted under the adopted
    // vault — hiding that vault's own icon for the host until the worker died (§10.1).
    it('takes no note of a missing icon from a refresh begun on the vault being replaced', async () => {
      const setup = await adoptionWithIconLookupHeld();
      const { items, session, pulled, lookup, removal } = setup;
      // The refresh's touch is reading the settings when the password is proven.
      const touching = holdNext('get', asksForSettings);

      const adopting = session.adoptRemoteVault(pulled, PASSWORD, 'chrome');
      running.push(adopting);
      const refreshing = items.refreshIcon('https://example.com/z');
      running.push(refreshing);
      await touching.reached;
      await removal.reached;
      touching.release();
      await lookup.reached;
      removal.release();
      await adopting;
      lookup.release();
      await refreshing;

      await expectNoMissNoted(setup);
    }, 60_000);

    // A row's question takes the same check, and has the same window, only narrower: nothing is
    // awaited between the vault being handed over and the lookup beginning. The proof is landed
    // in it by hand, in the read that finds the vault rebuilt from the old record still open.
    it('takes no note of a missing icon from a row asked about as the password is proven', async () => {
      const setup = await adoptionWithIconLookupHeld();
      const { items, session, pulled, lookup, removal } = setup;
      let reachProof: () => void = () => undefined;
      let prove: () => void = () => undefined;
      const proof = new Promise<void>((resolve) => (prove = resolve));
      const proofReached = new Promise<void>((resolve) => (reachProof = resolve));
      held.push({
        reached: proofReached,
        release: () => {
          prove();
        },
      });
      // The adoption's proof waits for `prove`. Once used, the spy calls through to the original.
      const adopt = vi
        .spyOn(VaultRepository.prototype, 'adoptOver')
        .mockImplementationOnce(function (this: VaultRepository, vault, password, beforeErase) {
          return this.adoptOver(vault, password, async () => {
            reachProof();
            await proof;
            await beforeErase?.();
          });
        });
      onTestFinished(() => {
        adopt.mockRestore();
      });

      const adopting = session.adoptRemoteVault(pulled, PASSWORD, 'chrome');
      running.push(adopting);
      await proofReached;
      // A page rebuilt the vault here while the key was derived. A row's question is handed it, and
      // the password is proven as it is: in the read that finds that vault still open.
      expect((await session.currentRepository())?.getItem('z')).toBeDefined();
      const opened = vi
        .spyOn(VaultRepository.prototype, 'locked', 'get')
        .mockImplementationOnce(() => {
          prove();
          return false;
        });
      onTestFinished(() => {
        opened.mockRestore();
      });
      const asking = items.icon('https://example.com/z');
      running.push(asking);
      await removal.reached;
      await lookup.reached;
      removal.release();
      await adopting;
      lookup.release();
      await asking;

      expect(opened).toHaveBeenCalled();
      await expectNoMissNoted(setup);
    }, 60_000);

    it('is not put back over the adopted vault’s by a touch that read it before', async () => {
      await seedFirstProfile();
      const session = await collide();
      use(second);
      const pulled = await providerFor().pullLight();
      // A touch has read the session record and is reading the settings when the adoption runs.
      const reading = holdNext('get', asksForSettings);
      const touched = session.touch();
      running.push(touched);
      await reading.reached;

      await session.adoptRemoteVault(pulled!, PASSWORD, 'chrome');
      const adopted = dekInSession();
      reading.release();
      await touched;

      expect(dekInSession()).toBe(adopted);
      expect((await session.currentRepository())!.getItem('a')).toBeDefined();
    }, 60_000);
  });

  it('refuses to adopt a vault written by a newer VaultaMark, and erases nothing', async () => {
    await seedFirstProfile();
    const session = await collide();

    use(second);
    const pulled = await providerFor().pullLight();
    const fromTheFuture = {
      ...pulled!,
      header: { ...pulled!.header, schemaVersion: pulled!.header.schemaVersion + 1 },
    };
    await expect(
      session.adoptRemoteVault(fromTheFuture, PASSWORD, 'chrome'),
    ).rejects.toBeInstanceOf(UnsupportedSchemaError);
    expect((await session.currentRepository())!.getAll().map((item) => item.id)).toEqual(['z']);
  }, 60_000);
});

/* ------------------------------------------------------------------ settings (Phase 10) */

describe('the preferences that come with the vault', () => {
  it('arrives with the first profile’s settings, and keeps its own screen and its own backend', async () => {
    const repo = await seedFirstProfile();
    await preferOnFirst({ theme: 'dark', idleTimeoutMinutes: 30, quickClose: true }, repo);

    second = profile();
    use(second);
    // This profile has already been used: someone has dragged its columns and it is on Drive.
    await writeSettings({
      ...DEFAULT_SETTINGS,
      sidebarWidth: 420,
      detailWidth: 300,
      providerId: 'drive',
    });

    const session = await sessionFor(second);
    configure(null);
    await unlock(session);

    const settings = await readSettings();
    // What travelled.
    expect(settings.theme).toBe('dark');
    expect(settings.idleTimeoutMinutes).toBe(30);
    expect(settings.quickClose).toBe(true);
    // What did not, and must not: a laptop is not a desktop, and this profile's Drive connection is
    // its own — syncing it would tell a profile with no token to use Drive.
    expect(settings.sidebarWidth).toBe(420);
    expect(settings.detailWidth).toBe(300);
    expect(settings.providerId).toBe('drive');
  }, 60_000);

  it('leaves an untouched preference alone rather than imposing a default', async () => {
    const repo = await seedFirstProfile();
    await preferOnFirst({ theme: 'dark' }, repo);

    second = profile();
    use(second);
    // Nobody has ever changed `sortBy` on the first profile, so the record has nothing to say about
    // it — and this profile's own choice survives.
    await writeSettings({ ...DEFAULT_SETTINGS, sortBy: 'title' });

    const session = await sessionFor(second);
    configure(null);
    await unlock(session);

    const settings = await readSettings();
    expect(settings.theme).toBe('dark');
    expect(settings.sortBy).toBe('title');
  }, 60_000);
});
