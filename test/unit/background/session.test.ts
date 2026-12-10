/**
 * Key custody, and INV-7 in particular.
 *
 * PBKDF2 at 600,000 iterations is half a second by design, so the suite creates one vault in
 * `beforeAll` and restores its ciphertext into a fresh mock per test. Only the cases that genuinely
 * need a password pay for a derivation; the rest go through `storage.session`, which is the whole
 * point of the module under test.
 */

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AUTOLOCK_ALARM,
  FOCUS_WATCH_ALARM,
  NEVER_EXPIRES,
} from '../../../src/background/autolock.js';
import { LOCAL_KEYS, readSettings } from '../../../src/storage/local.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import {
  ROOT_ID,
  isDeleted,
  TOMBSTONE_TTL_MS,
  type VaultHeader,
} from '../../../src/vault/types.js';
import {
  installChromeMock,
  uninstallChromeMock,
  type ChromeMock,
  type StorageSnapshot,
} from '../../mocks/chrome.js';
import { withOldFlush } from '../../helpers/old-flush.js';

const PASSWORD = 'correct horse battery staple';
const TITLE = 'A vaulted bookmark';
const URL = 'https://example.invalid/vaulted';

type SessionModule = typeof import('../../../src/background/session.js');
type VaultErrors = typeof import('../../../src/vault/errors.js');
type CryptoErrors = typeof import('../../../src/crypto/errors.js');

let mock: ChromeMock;
let session: SessionModule;
/**
 * The error classes from the *same* module registry as `session`.
 *
 * `vi.resetModules()` gives the re-imported worker a fresh registry, so a class imported statically
 * at the top of this file is a different constructor object than the one the worker throws and
 * `toThrow(SomeError)` would fail for a reason that has nothing to do with the code under test.
 */
let vaultErrors: VaultErrors;
let cryptoErrors: CryptoErrors;
/** `storage.local` for a vault holding one bookmark. */
let seeded: StorageSnapshot;

/** Re-import the module graph, which is what MV3 does when it restarts a dead worker. */
async function restartWorker(): Promise<SessionModule> {
  vi.resetModules();
  session = await import('../../../src/background/session.js');
  vaultErrors = await import('../../../src/vault/errors.js');
  cryptoErrors = await import('../../../src/crypto/errors.js');
  return session;
}

beforeAll(async () => {
  mock = installChromeMock();
  const repo = new VaultRepository({ coalesceMs: 0 });
  await repo.create(PASSWORD);
  await repo.apply([
    { kind: 'add', input: { type: 'bookmark', parentId: ROOT_ID, title: TITLE, url: URL } },
  ]);
  await repo.flush();
  seeded = structuredClone(mock.storage.local.snapshot());
  uninstallChromeMock();
}, 60_000);

beforeEach(async () => {
  mock = installChromeMock();
  await mock.storage.local.set(structuredClone(seeded));
  await restartWorker();
});

afterEach(() => {
  vi.restoreAllMocks();
  uninstallChromeMock();
});

/**
 * A full collection, for the INV-7 test that asks whether anything still holds a decrypted item.
 * `--expose-gc` set at run time only exposes `gc` to contexts created after it, hence the new one.
 */
setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc') as () => void;

/**
 * Panic-lock in the middle of the `nth` `storage.local` call of `method` whose keys `match`: the
 * call waits for the whole lock, then goes through. Undone by `vi.restoreAllMocks()`.
 */
function lockDuringFirst(
  method: 'get' | 'set',
  match: (keys: readonly string[]) => boolean,
  nth = 1,
): void {
  const area = chrome.storage.local as unknown as Record<
    'get' | 'set',
    (arg?: unknown) => Promise<unknown>
  >;
  const original = area[method].bind(area);
  let seen = 0;
  vi.spyOn(area, method).mockImplementation(async (arg?: unknown) => {
    const keys =
      typeof arg === 'string'
        ? [arg]
        : Array.isArray(arg)
          ? (arg as string[])
          : arg !== null && typeof arg === 'object'
            ? Object.keys(arg)
            : [];
    if (match(keys) && ++seen === nth) await session.lock({ reason: 'panic', flush: false });
    return await original(arg);
  });
}

/**
 * Run `meanwhile` to the end in the middle of the first `storage.local` read of the settings: in an
 * unlock, or a create, that is once the vault is open and cached and before the session record is
 * written. Undone by `vi.restoreAllMocks()`.
 */
function duringFirstSettingsRead(meanwhile: () => Promise<unknown>): void {
  const area = chrome.storage.local as unknown as { get: (keys?: unknown) => Promise<unknown> };
  const get = area.get.bind(area);
  let started = false;
  vi.spyOn(area, 'get').mockImplementation(async (keys?: unknown) => {
    const asked = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : [];
    if (!started && asked.includes(LOCAL_KEYS.settings)) {
      // Set first: what runs meanwhile may read the settings too.
      started = true;
      await meanwhile();
    }
    return await get(keys);
  });
}

/** The base64url DEK currently in `storage.session`, or `undefined`. */
function storedDek(): string | undefined {
  const record = mock.storage.session.snapshot()['vm.session'] as { dek?: string } | undefined;
  return record?.dek;
}

/** Every value VaultaMark has stored, as one string, for a "does this leak" scan. */
function everythingStored(): string {
  return JSON.stringify([
    mock.storage.local.snapshot(),
    mock.storage.sync.snapshot(),
    mock.storage.session.snapshot(),
  ]);
}

describe('unlock', () => {
  it('puts the DEK in storage.session with a deadline and arms the alarm', async () => {
    const { unlockedUntil } = await session.unlock(PASSWORD);

    expect(storedDek()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(unlockedUntil).toBeGreaterThan(Date.now());
    expect(mock.storage.session.snapshot()['vm.session']).toMatchObject({
      unlockedUntil,
      providerId: 'chrome',
    });
    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(true);
  }, 30_000);

  it('leaves the session empty after a wrong password', async () => {
    await expect(session.unlock('not the password')).rejects.toThrow(
      cryptoErrors.WrongPasswordError,
    );
    expect(mock.storage.session.snapshot()).toEqual({});
    await expect(session.currentRepository()).resolves.toBeNull();
  }, 30_000);

  it('broadcasts SESSION_UNLOCKED', async () => {
    const seen = mock.observeMessages();
    const { unlockedUntil } = await session.unlock(PASSWORD);
    expect(seen).toContainEqual({ type: 'SESSION_UNLOCKED', unlockedUntil });
  }, 30_000);

  it('opens no session when a lock lands while the password is being tried', async () => {
    // Locked while the unlock read the header: by the time the key was derived, the lock had
    // cleared the session area and every page had been told the vault was locked.
    lockDuringFirst('get', (keys) => keys.includes(LOCAL_KEYS.meta));
    const seen = mock.observeMessages();

    await expect(session.unlock(PASSWORD)).rejects.toThrow(vaultErrors.VaultLockedError);
    expect(mock.storage.session.snapshot()).toEqual({});
    await expect(session.currentRepository()).resolves.toBeNull();
    expect(seen).toContainEqual({ type: 'SESSION_LOCKED', reason: 'panic' });
    expect(seen).not.toContainEqual(expect.objectContaining({ type: 'SESSION_UNLOCKED' }));
  }, 30_000);

  it('opens no session when a lock lands while the session is being set up', async () => {
    // Past the password and the repository, reading the settings the session is opened with.
    lockDuringFirst('get', (keys) => keys.includes(LOCAL_KEYS.settings));

    await expect(session.unlock(PASSWORD)).rejects.toThrow(vaultErrors.VaultLockedError);
    expect(mock.storage.session.snapshot()).toEqual({});
    await expect(session.currentRepository()).resolves.toBeNull();
  }, 30_000);

  it('leaves the vault it opened to a lock that took it, for that lock to clean history with', async () => {
    // Not the panic shortcut: the lock button, the idle timeout or the blur lock, which run the
    // history cleanup on the vault they take before closing it. This one lands once the unlock has
    // cached its vault, and takes it; the unlock, losing, must not close it under the cleanup.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const inHook = new Promise<void>((resolve) => (entered = resolve));
    let taken: VaultRepository | undefined;
    let read: unknown;
    session.configureLockHooks({
      beforeLock: async (repo) => {
        taken = repo;
        entered();
        await gate;
        try {
          read = repo.getAll().map((item) => item.title);
        } catch (error) {
          read = error;
        }
      },
    });

    // The settings the session opens with: the lock starts there, and that read goes on once the
    // lock is in its hook — the history cleanup's own reads take that long in the field.
    let locked: Promise<void> | undefined;
    let started = false;
    const area = chrome.storage.local as unknown as { get: (keys?: unknown) => Promise<unknown> };
    const get = area.get.bind(area);
    vi.spyOn(area, 'get').mockImplementation(async (keys?: unknown) => {
      const asked = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : [];
      if (!started && asked.includes(LOCAL_KEYS.settings)) {
        // Set first: the lock reads the settings too, from inside this call.
        started = true;
        locked = session.lock();
        await inHook;
      }
      return await get(keys);
    });

    await expect(session.unlock(PASSWORD)).rejects.toThrow(vaultErrors.VaultLockedError);
    release();
    await locked;

    expect(read).toEqual([TITLE]);
    expect(taken?.locked).toBe(true);
    expect(mock.storage.session.snapshot()).toEqual({});
    await expect(session.currentRepository()).resolves.toBeNull();
  }, 30_000);

  it('is not closed by work that needs the vault while it is still being opened', async () => {
    // The housekeeping alarm, a sync, a page's request — or the auto-lock alarm a session the
    // browser ended left armed — arriving once the unlock has opened its vault and before it has
    // written the session record. No record reads as no session; it used to read as a lock this
    // worker had missed, and close the unlock's vault under it: no lock, and `VAULT_LOCKED`.
    let seen: unknown = 'not asked';
    duringFirstSettingsRead(async () => {
      seen = await session.currentRepository();
      await session.enforceDeadline();
      await session.housekeep();
    });
    const messages = mock.observeMessages();

    const { unlockedUntil } = await session.unlock(PASSWORD);

    // Not open yet, which is true until the record is written — and nothing closed for it.
    expect(seen).toBeNull();
    expect(storedDek()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(true);
    expect(messages).toContainEqual({ type: 'SESSION_UNLOCKED', unlockedUntil });
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'SESSION_LOCKED' }));
    const repo = await session.currentRepository();
    expect(repo?.locked).toBe(false);
    expect(repo?.getAll().map((item) => item.title)).toEqual([TITLE]);
  }, 30_000);

  it('still gives way to a real lock that lands while it is being opened (INV-7)', async () => {
    // The same window, and then the lock button: the lock takes the vault the unlock opened, cleans
    // history with it and closes it, and the unlock answers that the vault is locked.
    let taken: VaultRepository | undefined;
    let read: unknown;
    session.configureLockHooks({
      beforeLock: (repo) => {
        taken = repo;
        read = repo.getAll().map((item) => item.title);
        return Promise.resolve();
      },
    });
    duringFirstSettingsRead(async () => {
      await session.currentRepository();
      await session.lock();
    });
    const messages = mock.observeMessages();

    await expect(session.unlock(PASSWORD)).rejects.toThrow(vaultErrors.VaultLockedError);

    expect(read).toEqual([TITLE]);
    expect(taken?.locked).toBe(true);
    expect(mock.storage.session.snapshot()).toEqual({});
    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(false);
    await expect(session.currentRepository()).resolves.toBeNull();
    expect(messages).toContainEqual({ type: 'SESSION_LOCKED', reason: 'manual' });
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'SESSION_UNLOCKED' }));
  }, 30_000);

  it('closes a vault it opened and could not open a session on, at the next request', async () => {
    // Not the window above any more: the unlock failed, and what it cached is no longer opening.
    const area = chrome.storage.session as unknown as { set: (items: unknown) => Promise<void> };
    vi.spyOn(area, 'set').mockRejectedValueOnce(new Error('The worker is gone.'));
    let taken: VaultRepository | undefined;
    session.configureLockHooks({
      beforeLock: (repo) => {
        taken = repo;
        return Promise.resolve();
      },
    });
    await expect(session.unlock(PASSWORD)).rejects.toThrow('The worker is gone.');
    vi.restoreAllMocks();

    await expect(session.currentRepository()).resolves.toBeNull();
    // Closed by that request: a lock now finds nothing cached to take.
    await session.lock();
    expect(taken).toBeUndefined();
  }, 30_000);
});

describe('unlocking a vault the old flush left torn (ARCHITECTURE §5.4.2)', () => {
  /** Rename the one bookmark, and stop the 1.2.3 flush after its bucket and before its header. */
  async function tearSeed(): Promise<void> {
    const repo = new VaultRepository({ coalesceMs: 60_000 });
    await repo.unlock(PASSWORD);
    const [item] = repo.getAll();
    await withOldFlush(mock.storage.local, 1, async () => {
      await repo.apply([{ kind: 'update', id: item!.id, patch: { title: 'Renamed' } }]);
      await repo.flush();
    });
    await repo.lock({ flush: false });
  }

  it('repairs it, says so, and opens a session on what it repaired', async () => {
    await tearSeed();
    const { unlockedUntil, repaired } = await session.unlock(PASSWORD);
    expect(repaired).toEqual({ missing: false, evicted: false });
    expect(unlockedUntil).toBeGreaterThan(Date.now());
    expect(storedDek()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const repo = await session.currentRepository();
    expect(repo?.getAll().map((item) => item.title)).toEqual(['Renamed']);
  }, 60_000);

  it('says nothing was repaired on an ordinary unlock', async () => {
    await expect(session.unlock(PASSWORD)).resolves.toMatchObject({ repaired: null });
  }, 30_000);

  it('opens no session when a lock lands while the repair is being written', async () => {
    await tearSeed();
    // The panic shortcut, pressed while the unlock was setting the damaged records aside: the
    // lock clears the session area and tells every page before the unlock is done.
    lockDuringFirst('set', (keys) => keys.includes('vm.setAside'));

    await expect(session.unlock(PASSWORD)).rejects.toThrow(vaultErrors.VaultLockedError);
    expect(mock.storage.session.snapshot()).toEqual({});
    await expect(session.currentRepository()).resolves.toBeNull();

    // The repair itself landed, and what it did is said at the next unlock instead — once.
    vi.restoreAllMocks();
    await expect(session.unlock(PASSWORD)).resolves.toMatchObject({
      repaired: { missing: false, evicted: false },
    });
    const repo = await session.currentRepository();
    expect(repo?.getAll().map((item) => item.title)).toEqual(['Renamed']);
    await session.lock();
    await expect(session.unlock(PASSWORD)).resolves.toMatchObject({ repaired: null });
  }, 60_000);

  it('still says bookmarks may be missing when a lock overtook the repair that lost them', async () => {
    // B: the header lists the one bucket, which is not stored. The repair rebuilds it as empty,
    // and that sentence is the only sign anywhere that bookmarks may be gone.
    const header = mock.storage.local.snapshot()[LOCAL_KEYS.meta] as VaultHeader;
    const listed = header.buckets.find((meta) => meta.parts > 0)!;
    await mock.storage.local.remove(`${LOCAL_KEYS.bucketPrefix}${String(listed.i)}`);
    lockDuringFirst('set', (keys) => keys.includes('vm.setAside'));

    await expect(session.unlock(PASSWORD)).rejects.toThrow(vaultErrors.VaultLockedError);
    expect(mock.storage.session.snapshot()).toEqual({});

    vi.restoreAllMocks();
    await expect(session.unlock(PASSWORD)).resolves.toMatchObject({
      repaired: { missing: true, evicted: false },
    });
    await session.lock();
    await expect(session.unlock(PASSWORD)).resolves.toMatchObject({ repaired: null });
  }, 60_000);

  it('says what the repair did at the next unlock when the worker ended before it could', async () => {
    // The repaired header landed and the worker was gone before the answer was: nothing on screen.
    const header = mock.storage.local.snapshot()[LOCAL_KEYS.meta] as VaultHeader;
    const listed = header.buckets.find((meta) => meta.parts > 0)!;
    await mock.storage.local.remove(`${LOCAL_KEYS.bucketPrefix}${String(listed.i)}`);
    const repo = new VaultRepository({ coalesceMs: 0 });
    await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: true, evicted: false });
    await repo.lock({ flush: false });

    await restartWorker();
    await expect(session.unlock(PASSWORD)).resolves.toMatchObject({
      repaired: { missing: true, evicted: false },
    });
  }, 60_000);

  /**
   * Hold the first `count` writes of the session record until `release` is called: the unlocks
   * that make them have opened their vault and are about to start a session. Undone by
   * `vi.restoreAllMocks()`.
   */
  function holdRecordWrites(count: number): {
    readonly reached: Promise<void>;
    readonly release: () => void;
  } {
    const area = chrome.storage.session as unknown as { set: (items: unknown) => Promise<void> };
    const set = area.set.bind(area);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reach: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    let held = 0;
    vi.spyOn(area, 'set').mockImplementation(async (items: unknown) => {
      if (held < count && items !== null && typeof items === 'object' && 'vm.session' in items) {
        held += 1;
        if (held === count) reach();
        await gate;
      }
      await set(items);
    });
    return { reached, release };
  }

  /** How many of `outcomes` answered that a repair was made. */
  function said(outcomes: readonly { readonly repaired: unknown }[]): number {
    return outcomes.filter((outcome) => outcome.repaired !== null).length;
  }

  it('says it once when two unlocks open at once, though the one that repaired gets there last', async () => {
    // Two popups. The first unlock repairs; the second, queued behind it, finds a whole vault. Its
    // session starts first here, and it is the one that says what the repair did.
    await tearSeed();
    const hold = holdRecordWrites(1);
    const first = session.unlock(PASSWORD);
    const second = session.unlock(PASSWORD);
    await Promise.race([first, second]);
    hold.release();
    const outcomes = await Promise.all([first, second]);

    expect(said(outcomes)).toBe(1);
    expect(outcomes.find((outcome) => outcome.repaired !== null)?.repaired).toEqual({
      missing: false,
      evicted: false,
    });
    expect(mock.storage.local.snapshot()).not.toHaveProperty(LOCAL_KEYS.repairNotice);
    await session.lock();
    await expect(session.unlock(PASSWORD)).resolves.toMatchObject({ repaired: null });
  }, 60_000);

  it('says it once when two unlocks reach the notice in the same tick', async () => {
    // Both sessions start together, so both go for the notice at once: a read and a removal
    // apiece, which must not both find it.
    await tearSeed();
    const hold = holdRecordWrites(2);
    const first = session.unlock(PASSWORD);
    const second = session.unlock(PASSWORD);
    await hold.reached;
    hold.release();
    const outcomes = await Promise.all([first, second]);

    expect(said(outcomes)).toBe(1);
    expect(mock.storage.local.snapshot()).not.toHaveProperty(LOCAL_KEYS.repairNotice);
  }, 60_000);

  it('opens no session when the vault cannot be repaired', async () => {
    await tearSeed();
    const header = mock.storage.local.snapshot()[LOCAL_KEYS.meta] as VaultHeader;
    const torn = header.buckets.find((meta) => meta.parts > 0)!;
    const key = `${LOCAL_KEYS.bucketPrefix}${String(torn.i)}`;
    const value = mock.storage.local.snapshot()[key] as string;
    await mock.storage.local.set({ [key]: value.slice(0, -8) });

    await expect(session.unlock(PASSWORD)).rejects.toThrow(vaultErrors.VaultDamagedError);
    expect(mock.storage.session.snapshot()).toEqual({});
    await expect(session.currentRepository()).resolves.toBeNull();
  }, 60_000);
});

describe('createVault', () => {
  it('refuses a password below the hard floor before writing anything', async () => {
    await mock.storage.local.clear();
    await restartWorker();
    await expect(session.createVault('short')).rejects.toThrow(vaultErrors.WeakPasswordError);
    expect(mock.storage.local.snapshot()).toEqual({});
    expect(mock.storage.session.snapshot()).toEqual({});
  });

  it('leaves a vault it created locked when a lock lands while it is being written', async () => {
    await mock.storage.local.clear();
    await restartWorker();
    lockDuringFirst('set', (keys) => keys.includes(LOCAL_KEYS.meta));

    await expect(session.createVault(PASSWORD)).rejects.toThrow(vaultErrors.VaultLockedError);
    expect(mock.storage.session.snapshot()).toEqual({});
    await expect(session.currentRepository()).resolves.toBeNull();
    await expect(session.state()).resolves.toMatchObject({ exists: true, locked: true });
  }, 60_000);

  it('is not closed by work that needs the vault while it is still being opened', async () => {
    await mock.storage.local.clear();
    await restartWorker();
    let seen: unknown = 'not asked';
    duringFirstSettingsRead(async () => {
      seen = await session.currentRepository();
      await session.enforceDeadline();
    });

    await session.createVault(PASSWORD);

    expect(seen).toBeNull();
    expect(storedDek()).toBeDefined();
    const repo = await session.currentRepository();
    expect(repo?.locked).toBe(false);
    expect(repo?.getAll()).toEqual([]);
  }, 60_000);

  it('creates and opens a vault in one step', async () => {
    await mock.storage.local.clear();
    await restartWorker();
    await session.createVault(PASSWORD);
    expect(storedDek()).toBeDefined();
    const repo = await session.currentRepository();
    expect(repo?.getAll()).toEqual([]);
  }, 60_000);
});

describe('lock — INV-7', () => {
  it('leaves storage.session empty and no reachable key or item behind', async () => {
    await session.unlock(PASSWORD);
    const dek = storedDek();
    expect(dek).toBeDefined();
    const repo = await session.currentRepository();
    expect(repo).not.toBeNull();

    await session.lock();

    expect(mock.storage.session.snapshot()).toEqual({});
    // The key bytes are nowhere in any storage area, under any key.
    expect(everythingStored()).not.toContain(dek);
    // Nothing that held the vault will hand it back.
    await expect(session.currentRepository()).resolves.toBeNull();
    expect(() => repo?.getAll()).toThrow(vaultErrors.VaultLockedError);
    expect(repo?.locked).toBe(true);
    // And the ciphertext never contained the plaintext in the first place (INV-6).
    expect(everythingStored()).not.toContain(TITLE);
    expect(everythingStored()).not.toContain(URL);
  }, 30_000);

  it('leaves no decrypted item reachable from anywhere in the worker once locked', async () => {
    // "No variable holds a decrypted item" covers every module the unlock went through, not only
    // the repository this file can ask — so ask the collector. A WeakRef that still derefs after
    // the lock and a full collection is an item something in module scope kept.
    await session.unlock(PASSWORD);
    const item = await (async () => {
      const repo = await session.currentRepository();
      const [first] = repo?.getAll() ?? [];
      if (first === undefined) throw new Error('the seeded vault holds no bookmark');
      return new WeakRef(first);
    })();

    await session.lock();

    for (let n = 0; n < 5; n++) {
      collectGarbage();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(item.deref() !== undefined, 'a decrypted item is still reachable').toBe(false);
  }, 30_000);

  // A host is part of a URL (§10.1). The worker only forgot the hosts it had found no stored icon
  // for when it died, and with a page open it lives on past the lock.
  it('forgets the hosts the icon lookup found nothing for', async () => {
    const icons = await import('../../../src/background/icon-cache.js');
    await session.unlock(PASSWORD);
    icons.markIconMissing('example.com');

    await session.lock();

    expect(icons.iconKnownMissing('example.com')).toBe(false);
  }, 30_000);

  it('clears the auto-lock alarm and broadcasts the reason', async () => {
    await session.unlock(PASSWORD);
    const seen = mock.observeMessages();
    await session.lock({ reason: 'expired' });
    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(false);
    expect(seen).toContainEqual({ type: 'SESSION_LOCKED', reason: 'expired' });
  }, 30_000);

  it('is safe on an already-locked vault', async () => {
    await expect(session.lock()).resolves.toBeUndefined();
    expect(mock.storage.session.snapshot()).toEqual({});
  });

  // A reading of the clock for the day's wait (§6.3), in `storage.local` and nowhere else.
  it('notes the clock, and puts nothing in storage.session', async () => {
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.clockSeen]).toBeUndefined();
    await session.lock();
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.clockSeen]).toBeTypeOf('number');
    expect(mock.storage.session.snapshot()).toEqual({});
  });

  it('flushes pending writes, because a lock timer must not eat the last edit', async () => {
    await session.unlock(PASSWORD);
    const repo = await session.currentRepository();
    const before = mock.storage.local.snapshot()[LOCAL_KEYS.meta];
    await repo?.apply([{ kind: 'update', id: repo.getAll()[0]!.id, patch: { title: 'Renamed' } }]);

    await session.lock();

    expect(mock.storage.local.snapshot()[LOCAL_KEYS.meta]).not.toEqual(before);
  }, 30_000);

  it('panic-locks without flushing — immediacy is the whole point', async () => {
    await session.unlock(PASSWORD);
    const repo = await session.currentRepository();
    const before = mock.storage.local.snapshot()[LOCAL_KEYS.meta];
    await repo?.apply([{ kind: 'update', id: repo.getAll()[0]!.id, patch: { title: 'Renamed' } }]);

    const seen = mock.observeMessages();
    await session.lock({ reason: 'panic', flush: false });

    // By the time `lock()` resolves — no timer, no second tick — the key is gone and the UIs know.
    expect(mock.storage.session.snapshot()).toEqual({});
    expect(seen).toContainEqual({ type: 'SESSION_LOCKED', reason: 'panic' });
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.meta]).toEqual(before);
  }, 30_000);

  describe('while a lock is still running', () => {
    /*
     * A lock bumps the generation, then runs the history hook and the flush, and only then clears
     * `storage.session` — so for that whole stretch the record is still there. Anything that started
     * in it read the *bumped* generation and saw nothing wrong: `currentRepository()` rebuilt an
     * unlocked vault into module scope that outlived the lock, and a touch or a settings change
     * wrote the record — DEK included — back, possibly after the clear.
     */
    let release!: () => void;
    let locking!: Promise<void>;

    beforeEach(async () => {
      await session.unlock(PASSWORD);
      const gate = new Promise<void>((resolve) => (release = resolve));
      let entered!: () => void;
      const inHook = new Promise<void>((resolve) => (entered = resolve));
      session.configureLockHooks({
        beforeLock: async () => {
          entered();
          await gate;
        },
      });
      locking = session.lock();
      await inHook;
    }, 30_000);

    afterEach(async () => {
      release();
      await locking;
    });

    it('hands out no vault, and caches none', async () => {
      await expect(session.currentRepository()).resolves.toBeNull();
      release();
      await locking;
      expect(mock.storage.session.snapshot()).toEqual({});
      await expect(session.currentRepository()).resolves.toBeNull();
    }, 30_000);

    it('does not extend the session from a touch', async () => {
      await expect(session.touch()).resolves.toBeNull();
    }, 30_000);

    it('does not rewrite the session record from a settings change', async () => {
      const before = structuredClone(mock.storage.session.snapshot());
      await session.updateSettings({ idleTimeoutMinutes: 1 });
      expect(mock.storage.session.snapshot()).toEqual(before);
      release();
      await locking;
      expect(mock.storage.session.snapshot()).toEqual({});
    }, 30_000);

    it("does not remember the quick menu's folder", async () => {
      await session.rememberPopupFolder('a-folder', session.currentLockGeneration());
      expect(mock.storage.session.snapshot()).not.toHaveProperty(session.POPUP_FOLDER_KEY);
    }, 30_000);

    /*
     * Work that already held the vault goes on through the lock — an add sealing its preview while
     * the lock's history cleanup reads the same repository — and builds its Drive provider then.
     * Its uploads ask for a token after the lock's `clear()`, so a check taken now has to stay shut
     * once the lock is over, as one taken before the lock does.
     */
    it('hands out a session-area write check that stays shut after this lock', async () => {
      const open = session.sessionWriteGuard();
      expect(open()).toBe(false);
      release();
      await locking;
      expect(open()).toBe(false);
      // Work that begins after the lock is not this lock's to stop (the no-vault adoption, §5.5).
      expect(session.sessionWriteGuard()()).toBe(true);
    }, 30_000);

    /*
     * The session record's own writers read the record, then check for a lock in the tick of the
     * write. A read issued now is answered with the record as it stands — still there, the lock's
     * `clear()` has not run — and if that answer is late enough to arrive after the lock is over,
     * "has a lock begun since?" must not read as "no" for a value taken while one was running.
     */
    function holdRecordRead(): { readonly issued: Promise<void>; readonly answer: () => void } {
      const area = chrome.storage.session as unknown as {
        get: (keys: unknown) => Promise<Record<string, unknown>>;
      };
      const get = area.get.bind(area);
      let answer!: () => void;
      const gate = new Promise<void>((resolve) => (answer = resolve));
      let issue!: () => void;
      const issued = new Promise<void>((resolve) => (issue = resolve));
      const spy = vi.spyOn(area, 'get').mockImplementation(async (keys) => {
        if (keys !== session.SESSION_KEY) return await get(keys);
        spy.mockRestore();
        const stood = await get(keys);
        issue();
        await gate;
        return stood;
      });
      return { issued, answer };
    }

    async function afterTheLock(read: { readonly answer: () => void }): Promise<void> {
      release();
      await locking;
      expect(mock.storage.session.snapshot()).toEqual({});
      read.answer();
    }

    it('does not extend the session from a touch whose read is answered after it', async () => {
      const read = holdRecordRead();
      const touched = session.touch();
      await read.issued;
      await afterTheLock(read);

      await expect(touched).resolves.toBeNull();
      expect(mock.storage.session.snapshot()).toEqual({});
    }, 30_000);

    it('does not rewrite the record from a settings change whose read is answered after it', async () => {
      const read = holdRecordRead();
      const changed = session.updateSettings({ idleTimeoutMinutes: 1 });
      await read.issued;
      await afterTheLock(read);

      await changed;
      expect(mock.storage.session.snapshot()).toEqual({});
      expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(false);
    }, 30_000);

    it('does not shorten the session for synced settings whose read is answered after it', async () => {
      await chrome.storage.local.set({
        [LOCAL_KEYS.settings]: { ...(await readSettings()), idleTimeoutMinutes: 1 },
      });
      const read = holdRecordRead();
      const arrived = session.settingsArrived();
      await read.issued;
      await afterTheLock(read);

      await arrived;
      expect(mock.storage.session.snapshot()).toEqual({});
      expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(false);
    }, 30_000);

    it('does not bind the session to a window when the read is answered after it', async () => {
      const read = holdRecordRead();
      const remembered = session.rememberFocusHolder(7);
      await read.issued;
      await afterTheLock(read);

      await remembered;
      expect(mock.storage.session.snapshot()).toEqual({});
    }, 30_000);

    it("does not remember the quick menu's folder under a generation read during it", async () => {
      const generation = session.currentLockGeneration();
      release();
      await locking;

      await session.rememberPopupFolder('a-folder', generation);
      expect(mock.storage.session.snapshot()).toEqual({});
    }, 30_000);
  });

  it("does not remember the quick menu's folder for a vault that locked after it was read", async () => {
    await session.unlock(PASSWORD);
    const generation = session.currentLockGeneration();
    await session.rememberPopupFolder('before', generation);
    expect(await session.popupFolder()).toBe('before');

    // The lock's `clear()` takes the folder with everything else; a write that was already on its
    // way, under the generation it read before the lock, must not put it back.
    await session.lock();
    expect(mock.storage.session.snapshot()).toEqual({});
    await session.rememberPopupFolder('after', generation);
    expect(mock.storage.session.snapshot()).toEqual({});
  }, 30_000);

  it('is not undone by a touch that was already in flight', async () => {
    await session.unlock(PASSWORD);

    // Hold `touch()` between reading the record and writing it back, then panic-lock in the gap.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const local = chrome.storage.local as unknown as {
      get: (keys: string) => Promise<Record<string, unknown>>;
    };
    const get = local.get.bind(local);
    const spy = vi.spyOn(local, 'get').mockImplementationOnce(async (keys) => {
      await gate;
      return await get(keys);
    });

    const touched = session.touch();
    await vi.waitFor(() => {
      expect(spy).toHaveBeenCalled();
    });
    await session.lock({ reason: 'panic', flush: false });
    release();

    await expect(touched).resolves.toBeNull();
    expect(mock.storage.session.snapshot()).toEqual({});
  }, 30_000);
});

describe('surviving a service-worker restart', () => {
  it('rehydrates the vault from storage.session and still reads it', async () => {
    await session.unlock(PASSWORD);
    const dek = storedDek();

    // MV3 kills the worker: module state is gone, `storage.session` is not.
    await restartWorker();

    expect(storedDek()).toBe(dek);
    const repo = await session.currentRepository();
    expect(repo?.getAll().map((item) => item.title)).toEqual([TITLE]);
    // No password was needed, and no KDF ran.
  }, 30_000);

  describe('when several callers wake it at once', () => {
    /*
     * Messages are not queued: a cold worker that receives two at once runs both handlers, and both
     * used to find no cached vault and rebuild one each. The last rebuild to finish was cached; the
     * other handler wrote through an instance nothing else would see again. Each instance writes
     * the header from its own bucket table, so the cached one's next write put back a tag for a
     * bucket the first had already rewritten — and the vault refused to open on the next restart.
     */
    beforeEach(async () => {
      await session.unlock(PASSWORD);
      await restartWorker();
    }, 30_000);

    it('hands every one of them the same vault, and caches that one', async () => {
      const [first, second] = await Promise.all([
        session.currentRepository(),
        session.currentRepository(),
      ]);
      expect(first).not.toBeNull();
      expect(second).toBe(first);
      await expect(session.currentRepository()).resolves.toBe(first);
    }, 30_000);

    it('leaves a vault the next worker opens with what each of them wrote', async () => {
      const [first, second] = await Promise.all([
        session.currentRepository(),
        session.currentRepository(),
      ]);
      // The stored bookmark renamed through one, a new one added through the other. Two instances
      // made the second write either reseal the first's bucket from its own copy — the rename lost
      // — or keep the old tag for it in the header, and then the vault did not open at all.
      const stored = first!.getAll()[0]!;
      await first!.apply([{ kind: 'update', id: stored.id, patch: { title: 'Renamed' } }]);
      await first!.flush();
      await second!.apply([
        { kind: 'add', input: { type: 'bookmark', parentId: ROOT_ID, title: 'Added', url: URL } },
      ]);
      await second!.flush();

      await restartWorker();
      const titles = (await session.currentRepository())?.getAll().map((item) => item.title);
      expect(titles?.sort()).toEqual(['Added', 'Renamed']);
    }, 30_000);

    it('does not displace a vault an unlock opened while it was still rebuilding', async () => {
      // Hold the rebuild at its first `storage.local` read, and let an unlock finish in the gap.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const local = chrome.storage.local as unknown as {
        get: (keys: string) => Promise<Record<string, unknown>>;
      };
      const get = local.get.bind(local);
      const spy = vi.spyOn(local, 'get').mockImplementationOnce(async (keys) => {
        await gate;
        return await get(keys);
      });

      const rebuilding = session.currentRepository();
      await vi.waitFor(() => {
        expect(spy).toHaveBeenCalled();
      });
      await session.unlock(PASSWORD);
      const live = await session.currentRepository();
      release();

      await expect(rebuilding).resolves.toBe(live);
      await expect(session.currentRepository()).resolves.toBe(live);
    }, 30_000);
  });

  it('locks instead of rehydrating once the deadline has passed', async () => {
    const { unlockedUntil } = await session.unlock(PASSWORD);
    await restartWorker();

    vi.spyOn(Date, 'now').mockReturnValue(unlockedUntil + 1);

    await expect(session.currentRepository()).resolves.toBeNull();
    expect(mock.storage.session.snapshot()).toEqual({});
  }, 30_000);

  it('enforces the deadline on rehydrate even when the alarm never fired', async () => {
    await session.unlock(PASSWORD);
    // Suppress the alarm entirely, the way a killed worker or a suspended laptop does.
    await chrome.alarms.clearAll();
    const expired = { dek: storedDek(), unlockedUntil: Date.now() - 1, providerId: 'chrome' };
    await chrome.storage.session.set({ 'vm.session': expired });
    await restartWorker();

    await expect(session.state()).resolves.toMatchObject({ locked: true, unlockedUntil: null });
    expect(mock.storage.session.snapshot()).toEqual({});
  }, 30_000);

  it('treats an unusable session record as locked', async () => {
    for (const record of [null, 'nope', {}, { dek: 42, unlockedUntil: Date.now() + 1000 }]) {
      await chrome.storage.session.set({ 'vm.session': record });
      await expect(session.currentRepository()).resolves.toBeNull();
    }
  });

  it('drops a cached vault when the session record is cleared underneath it', async () => {
    await session.unlock(PASSWORD);
    const repo = await session.currentRepository();
    expect(repo).not.toBeNull();

    await chrome.storage.session.clear();

    await expect(session.currentRepository()).resolves.toBeNull();
    expect(repo?.locked).toBe(true);
  }, 30_000);
});

describe('touch', () => {
  it('pushes the deadline out and re-arms the alarm', async () => {
    const { unlockedUntil: first } = await session.unlock(PASSWORD);
    const firstAlarm = mock.alarms.get(AUTOLOCK_ALARM)?.scheduledTime;

    vi.spyOn(Date, 'now').mockReturnValue(first - 60_000);
    mock.clock.advance(120_000);
    const second = await session.touch();

    expect(second).toBeGreaterThan(first - 60_000);
    expect(mock.alarms.get(AUTOLOCK_ALARM)?.scheduledTime).toBeGreaterThan(firstAlarm!);
  }, 30_000);

  it('survives a worker restart: the alarm and the deadline both outlive the module', async () => {
    await session.unlock(PASSWORD);
    await restartWorker();

    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(true);
    await expect(session.touch()).resolves.toBeGreaterThan(Date.now());
    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(true);
  }, 30_000);

  it('returns null on a locked vault and never unlocks anything', async () => {
    await expect(session.touch()).resolves.toBeNull();
    expect(mock.storage.session.snapshot()).toEqual({});
  });

  it('locks a session that expired between actions', async () => {
    const { unlockedUntil } = await session.unlock(PASSWORD);
    vi.spyOn(Date, 'now').mockReturnValue(unlockedUntil + 1);
    await expect(session.touch()).resolves.toBeNull();
    expect(mock.storage.session.snapshot()).toEqual({});
  }, 30_000);

  it('does not rewrite the record for a session that never expires', async () => {
    await session.unlock(PASSWORD);
    await session.updateSettings({ idleTimeoutMinutes: 0 });
    const record = mock.storage.session.snapshot()['vm.session'];

    await expect(session.touch()).resolves.toBe(NEVER_EXPIRES);
    expect(mock.storage.session.snapshot()['vm.session']).toEqual(record);
    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(false);
  }, 30_000);
});

describe('enforceDeadline', () => {
  it('re-arms rather than locking when the alarm fired early', async () => {
    const { unlockedUntil } = await session.unlock(PASSWORD);
    await chrome.alarms.clearAll();

    await session.enforceDeadline();

    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(true);
    await expect(session.state()).resolves.toMatchObject({ locked: false, unlockedUntil });
  }, 30_000);

  it('locks once the deadline really has passed', async () => {
    const { unlockedUntil } = await session.unlock(PASSWORD);
    vi.spyOn(Date, 'now').mockReturnValue(unlockedUntil + 1);

    await session.enforceDeadline();

    expect(mock.storage.session.snapshot()).toEqual({});
    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(false);
  }, 30_000);

  it('clears a stale alarm when there is no session at all', async () => {
    await chrome.alarms.create(AUTOLOCK_ALARM, { delayInMinutes: 1 });
    await session.enforceDeadline();
    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(false);
  });
});

describe('state', () => {
  it('reports a vault that exists but is locked', async () => {
    await expect(session.state()).resolves.toEqual({
      exists: true,
      adoptable: false,
      locked: true,
      unlockedUntil: null,
    });
  });

  it('reports a profile with no vault', async () => {
    await mock.storage.local.clear();
    await expect(session.state()).resolves.toEqual({
      exists: false,
      adoptable: false,
      locked: true,
      unlockedUntil: null,
    });
  });

  it('does not go looking in sync for a profile that already has a vault', async () => {
    // One `storage.sync` read per popup open, for an answer the create/unlock choice does not need
    // once a local vault exists.
    const reads: unknown[] = [];
    const original = mock.storage.sync.get;
    mock.storage.sync.get = (keys) => {
      reads.push(keys);
      return original(keys);
    };
    await session.state();
    expect(reads).toEqual([]);
    mock.storage.sync.get = original;
  });

  it('reports an open vault', async () => {
    const { unlockedUntil } = await session.unlock(PASSWORD);
    await expect(session.state()).resolves.toEqual({
      exists: true,
      adoptable: false,
      locked: false,
      unlockedUntil,
    });
  }, 30_000);
});

describe('settings', () => {
  it('merges a patch and leaves the rest alone', async () => {
    const next = await session.updateSettings({ theme: 'dark' });
    expect(next.theme).toBe('dark');
    expect(next.idleTimeoutMinutes).toBe(10);
    expect(await readSettings()).toEqual(next);
    await expect(session.settings()).resolves.toEqual(next);
  });

  it('broadcasts the change', async () => {
    const seen = mock.observeMessages();
    const next = await session.updateSettings({ lockOnBrowserBlur: true });
    expect(seen).toContainEqual({ type: 'SETTINGS_CHANGED', settings: next });
  });

  it('shortens a live idle window immediately, not at the next user action', async () => {
    const { unlockedUntil: before } = await session.unlock(PASSWORD);
    await session.updateSettings({ idleTimeoutMinutes: 1 });
    const after = mock.storage.session.snapshot()['vm.session'] as { unlockedUntil: number };
    expect(after.unlockedUntil).toBeLessThan(before);
  }, 30_000);

  it('clears the alarm when the idle window is set to never', async () => {
    await session.unlock(PASSWORD);
    await session.updateSettings({ idleTimeoutMinutes: 0 });
    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(false);
    const record = mock.storage.session.snapshot()['vm.session'] as { unlockedUntil: number };
    expect(record.unlockedUntil).toBe(NEVER_EXPIRES);
  }, 30_000);

  it('does not touch the session record while the vault is locked', async () => {
    await session.updateSettings({ idleTimeoutMinutes: 1 });
    expect(mock.storage.session.snapshot()).toEqual({});
  });
});

/*
 * A merge brought settings across from another computer (§6.7). That is not activity here, so the
 * deadline may come earlier and never later. The record needs no real key for this: the session
 * re-arms the window it finds, and nothing here opens the vault.
 */
describe('settings arriving from another computer', () => {
  const MINUTE = 60_000;

  async function sessionUntil(unlockedUntil: number, idleTimeoutMinutes: number): Promise<void> {
    await mock.storage.session.set({
      'vm.session': { dek: 'AAAA', unlockedUntil, providerId: 'chrome', focusWindowId: null },
    });
    await mock.storage.local.set({
      [LOCAL_KEYS.settings]: { ...(await readSettings()), idleTimeoutMinutes },
    });
  }

  function deadline(): number {
    return (mock.storage.session.snapshot()['vm.session'] as { unlockedUntil: number })
      .unlockedUntil;
  }

  it('leave a deadline a minute away where it is, though the window is ten', async () => {
    const soon = Date.now() + MINUTE;
    await sessionUntil(soon, 10);
    const writes = vi.spyOn(chrome.storage.session, 'set');

    await session.settingsArrived();
    expect(deadline()).toBe(soon);
    // Nothing moved, so nothing is written.
    expect(writes).not.toHaveBeenCalled();
  });

  it('bring the deadline forward when the window they carry is shorter', async () => {
    await sessionUntil(Date.now() + 30 * MINUTE, 1);
    const before = Date.now();
    await session.settingsArrived();
    expect(deadline()).toBeGreaterThanOrEqual(before + MINUTE);
    expect(deadline()).toBeLessThanOrEqual(Date.now() + MINUTE);
    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(true);
  });

  it('switch a never-locking session to the window they carry, and back to never', async () => {
    await sessionUntil(NEVER_EXPIRES, 10);
    await session.settingsArrived();
    expect(deadline()).toBeLessThanOrEqual(Date.now() + 10 * MINUTE);

    await mock.storage.local.set({
      [LOCAL_KEYS.settings]: { ...(await readSettings()), idleTimeoutMinutes: 0 },
    });
    await session.settingsArrived();
    expect(deadline()).toBe(NEVER_EXPIRES);
    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(false);
  });

  it('binds the blur lock to a window when it is switched on, and keeps it through other changes', async () => {
    mock.openWindows.push(
      { id: 1, incognito: false, type: 'normal' },
      { id: 2, incognito: false, type: 'normal' },
    );
    await session.unlock(PASSWORD);
    const holder = (): unknown =>
      (mock.storage.session.snapshot()['vm.session'] as { focusWindowId: number | null })
        .focusWindowId;

    mock.triggerFocusChanged(1);
    await session.updateSettings({ lockOnBrowserBlur: true });
    expect(holder()).toBe(1);

    // The quick menu's tab — or any other setting — changed while Chrome reports another window
    // in front. The session stays with the window it was bound to.
    mock.triggerFocusChanged(2);
    await session.updateSettings({ popupView: 'folders' });
    await session.updateSettings({ theme: 'dark' });
    expect(holder()).toBe(1);

    await session.updateSettings({ lockOnBrowserBlur: false });
    expect(holder()).toBeNull();
  }, 30_000);
});

describe('changePassword', () => {
  const NEW_PASSWORD = 'an entirely different long passphrase';

  /**
   * A password change is a revision like any other, and other devices only hear of one through a
   * push. Left for the next edit to carry, the synced copy goes on opening with the old password —
   * which may be the very reason it was changed.
   */
  it('schedules a sync, so the synced copy takes the new wrapping without waiting for an edit', async () => {
    await session.unlock(PASSWORD);
    const engine = await import('../../../src/sync/engine.js');
    // Unlocking schedules a sync of its own (§13.4). This test is about the one the change asks for.
    engine.resetSync();
    engine.configureSync({ repository: () => session.currentRepository() });
    const synced = (): string | undefined =>
      (mock.storage.sync.snapshot()['vm.s.meta'] as VaultHeader | undefined)?.kdf.salt;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await session.changePassword(PASSWORD, NEW_PASSWORD);
      const salt = (mock.storage.local.snapshot()[LOCAL_KEYS.meta] as VaultHeader).kdf.salt;
      expect(synced()).toBeUndefined();

      await vi.advanceTimersByTimeAsync(engine.LOCAL_CHANGE_DEBOUNCE_MS);
      await vi.waitFor(() => {
        expect(synced()).toBe(salt);
      });
    } finally {
      vi.useRealTimers();
      engine.resetSync();
    }
  }, 30_000);
});

/**
 * ARCHITECTURE §6.3: the merge that took another computer's wrapping over a password change made
 * here leaves `vm.passwordNotice`, and the worker that ran it is long gone by the next unlock.
 */
describe('a password change made here that another computer’s replaced', () => {
  async function refusal(password: string): Promise<unknown> {
    try {
      await session.unlock(password);
    } catch (error) {
      return error;
    }
    throw new Error('expected the unlock to be refused');
  }

  it('is said at the next unlock after a worker restart, until the right password opens it', async () => {
    const salt = (seeded[LOCAL_KEYS.meta] as VaultHeader).kdf.salt;
    await mock.storage.local.set({ [LOCAL_KEYS.passwordNotice]: { salt } });
    await restartWorker();

    expect(await refusal('not the password')).toBeInstanceOf(
      vaultErrors.PasswordChangedElsewhereError,
    );
    expect(storedDek()).toBeUndefined();
    await restartWorker();
    expect(await refusal('not the password')).toBeInstanceOf(
      vaultErrors.PasswordChangedElsewhereError,
    );

    await session.unlock(PASSWORD);
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.passwordNotice]).toBeUndefined();
    await session.lock({ reason: 'manual' });
    await restartWorker();
    const error = await refusal('not the password');
    expect(error).toBeInstanceOf(cryptoErrors.WrongPasswordError);
    expect(error).not.toBeInstanceOf(vaultErrors.PasswordChangedElsewhereError);
  }, 60_000);
});

describe('housekeep', () => {
  /*
   * The alarm fires every twelve hours whether the vault is open or not, and that makes it the one
   * reading of the clock a vault locked for days still gets (§6.3): noted for the day's wait, and
   * nothing else touched — nothing purged, nothing in `storage.session`.
   */
  it('purges nothing while locked, and notes only the clock', async () => {
    const before = mock.storage.local.snapshot();
    await session.housekeep();
    const { [LOCAL_KEYS.clockSeen]: noted, ...rest } = mock.storage.local.snapshot();
    expect(rest).toEqual(before);
    expect(noted).toBeTypeOf('number');
    expect(mock.storage.session.snapshot()).toEqual({});
  });

  it('purges tombstones past the TTL', async () => {
    await session.unlock(PASSWORD);
    // "Never auto-lock", so pushing the clock forward 90 days does not simply expire the session:
    // the thing under test is the purge, not the deadline.
    await session.updateSettings({ idleTimeoutMinutes: 0 });
    const repo = await session.currentRepository();
    const id = repo!.getAll()[0]!.id;
    await repo!.apply([{ kind: 'delete', id }]);
    await repo!.flush();
    expect(repo!.getAll({ includeDeleted: true }).filter(isDeleted)).toHaveLength(1);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + TOMBSTONE_TTL_MS + 1);
    await session.housekeep();

    expect(repo!.getAll({ includeDeleted: true })).toEqual([]);
  }, 30_000);
});

describe('destroyVault', () => {
  // A destroy ends the session as a lock does (§7.3): with the blur lock on, the focus watch was left
  // armed, and woke the worker every thirty seconds on a profile that no longer held a vault.
  it('clears the focus watch with the auto-lock alarm', async () => {
    mock.openWindows.push({ id: 1, incognito: false, type: 'normal' });
    await session.unlock(PASSWORD);
    mock.triggerFocusChanged(1);
    await session.updateSettings({ lockOnBrowserBlur: true });
    expect(mock.alarms.has(FOCUS_WATCH_ALARM)).toBe(true);

    await session.destroyVault(() => Promise.resolve(null));

    expect(mock.alarms.has(FOCUS_WATCH_ALARM)).toBe(false);
    expect(mock.alarms.has(AUTOLOCK_ALARM)).toBe(false);
  }, 30_000);

  // The next vault made here would have found its stored icons hidden behind this one's misses.
  it('forgets the hosts the icon lookup found nothing for', async () => {
    const icons = await import('../../../src/background/icon-cache.js');
    await session.unlock(PASSWORD);
    icons.markIconMissing('example.com');

    await session.destroyVault(() => Promise.resolve(null));

    expect(icons.iconKnownMissing('example.com')).toBe(false);
  }, 30_000);
});

describe('hardenSessionStorage', () => {
  it('pins the session area to trusted contexts', async () => {
    await session.hardenSessionStorage();
    expect(mock.storage.session.accessLevel).toBe('TRUSTED_CONTEXTS');
  });
});
