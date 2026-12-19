/**
 * Moving a vault between backends, both ways (ARCHITECTURE §6.6).
 *
 * Real repository, real providers, real ciphertext; the browser and `fetch` are mocked. The property
 * every case here is about is the one §6.6 ends on: **if verification fails, the original provider
 * stays active and nothing is flipped.** A migration is allowed to fail; it is not allowed to leave
 * a device pointed at a backend that does not have its bookmarks.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WrongPasswordError } from '../../src/crypto/errors.js';
import {
  readHeader,
  readPushStarted,
  readSettings,
  readWaitingOn,
  writePushStarted,
  writeSettings,
  writeWaitingOn,
  type PushStarted,
} from '../../src/storage/local.js';
import { VaultRepository } from '../../src/storage/repo.js';
import { ChromeSyncProvider } from '../../src/sync/chrome-provider.js';
import { DriveApi } from '../../src/sync/drive/api.js';
import { DriveAuth } from '../../src/sync/drive/auth.js';
import { DriveSyncProvider, VAULT_FILE_NAME } from '../../src/sync/drive/provider.js';
import { configureSync, resetSync, status, syncNow } from '../../src/sync/engine.js';
import { migrateProvider, type MigrationDeps } from '../../src/sync/migration.js';
import { WriteBudget, type BudgetStore } from '../../src/sync/rate.js';
import {
  CorruptRemote,
  RemoteUnfinished,
  type ProviderId,
  type SyncProvider,
} from '../../src/sync/provider.js';
import { DEFAULT_SETTINGS } from '../../src/vault/types.js';
import { incompressibleText } from '../helpers/bytes.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../mocks/chrome.js';
import { DriveMock } from '../mocks/drive.js';

const PASSWORD = 'a reasonably long master password';

const roomyBudget: BudgetStore = { read: () => Promise.resolve([]), write: () => Promise.resolve() };

let mock: ChromeMock;
let drive: DriveMock;
let repo: VaultRepository;
let drives: DriveSyncProvider;

function providers(): (id: ProviderId) => SyncProvider {
  return (id) =>
    id === 'drive'
      ? drives
      : new ChromeSyncProvider({
          budget: new WriteBudget({ store: roomyBudget, perMinute: 1e9, perHour: 1e9 }),
        });
}

function migrate(
  to: ProviderId,
  over: { clearSource?: boolean; replaceExisting?: boolean } = {},
) {
  return migrateProvider(to, {
    repository: () => Promise.resolve(repo),
    provider: providers(),
    ...over,
  });
}

/** Sync through whichever provider the settings now name — the thing a migration hands over to. */
async function sync(): Promise<void> {
  configureSync({ repository: () => Promise.resolve(repo), provider: providers() });
  await syncNow();
}

async function add(id: string, title: string, note = ''): Promise<void> {
  await repo.apply([
    {
      kind: 'add',
      input: {
        type: 'bookmark',
        id,
        url: `https://example.com/${id}`,
        title,
        ...(note === '' ? {} : { note }),
      },
    },
  ]);
  await repo.flush();
}

function titles(): Record<string, string> {
  return Object.fromEntries(repo.getAll().map((item) => [item.id, item.title]));
}

beforeEach(async () => {
  resetSync();
  mock = installChromeMock({ grantedPermissions: ['identity'] });
  drive = new DriveMock();
  const auth = new DriveAuth({ clientId: 'test-client', fetch: drive.fetch });
  drives = new DriveSyncProvider({
    auth,
    api: new DriveApi({ auth, fetch: drive.fetch, sleep: () => Promise.resolve() }),
  });
  repo = new VaultRepository();
  await repo.create(PASSWORD);
  await repo.flush();
}, 30_000);

afterEach(() => {
  resetSync();
  uninstallChromeMock();
});

describe('chrome → drive', () => {
  // The day a copy is waited on before it may be replaced is kept against the backend in force; a
  // move leaves it, and a record carried across could offer, on the way back, a wait never made.
  it('forgets how long a copy in the backend it left has been waited on', async () => {
    await add('a', 'Alpha');
    await writeWaitingOn({ providerId: 'chrome', stamp: 'stamp', since: 1, seen: 1 });
    expect(await migrate('drive')).toEqual({ ok: true, providerId: 'drive' });
    expect(await readWaitingOn()).toBeNull();
  }, 30_000);

  it('keeps it when the move does not happen', async () => {
    await writeWaitingOn({ providerId: 'chrome', stamp: 'stamp', since: 1, seen: 1 });
    const locked = { repository: () => Promise.resolve(null), provider: providers() };
    expect((await migrateProvider('drive', locked)).ok).toBe(false);
    expect(await readWaitingOn()).toEqual({
      providerId: 'chrome',
      stamp: 'stamp',
      since: 1,
      seen: 1,
    });
  });

  // The status outlives the run it is from, and its error is about the backend that run was on. A
  // vault too big for Chrome sync is told to connect Drive, and once it had, Settings said under
  // Google Drive that the storage was full.
  describe('the error of the last sync', () => {
    /** More than Chrome sync holds, in notes that do not compress. */
    async function tooBig(): Promise<void> {
      for (const id of Array.from({ length: 40 }, (_, n) => `n${String(n)}`)) {
        await add(id, 'Note', incompressibleText(id, 4_000));
      }
      await sync();
      expect(await status()).toMatchObject({ providerId: 'chrome', error: 'QUOTA_EXCEEDED' });
    }

    it('stays behind with the backend it was about', async () => {
      await tooBig();
      expect(await migrate('drive')).toEqual({ ok: true, providerId: 'drive' });
      expect(await status()).toMatchObject({ providerId: 'drive', phase: 'idle', error: null });
    }, 60_000);

    it('stands when the move does not happen', async () => {
      await tooBig();
      const locked = { repository: () => Promise.resolve(null), provider: providers() };
      expect((await migrateProvider('drive', locked)).ok).toBe(false);
      expect(await status()).toMatchObject({ phase: 'error', error: 'QUOTA_EXCEEDED' });
    }, 60_000);
  });

  /*
   * The record of a push this computer has not seen land is one record, and the move's own upload
   * into Drive writes it before its first byte (§6.3). A move that does not happen leaves Chrome
   * sync in force, whose push the record has to go on naming: this computer is the one that
   * finishes it. One that does happen has no use for it.
   */
  describe('the record of an unfinished push', () => {
    const unfinished: PushStarted = {
      providerId: 'chrome',
      over: 'the header it went over',
      overVersion: null,
      rev: 7,
      touched: [3],
    };

    /** The upload dies on the way, the way a dropped connection kills it. */
    function cutShort(): (id: ProviderId) => SyncProvider {
      const unreachable: typeof fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/upload/')) return Promise.reject(new TypeError('Failed to fetch'));
        return drive.fetch(input, init);
      };
      const auth = new DriveAuth({ clientId: 'test-client', fetch: drive.fetch });
      const dying = new DriveSyncProvider({
        auth,
        api: new DriveApi({ auth, fetch: unreachable, sleep: () => Promise.resolve() }),
      });
      const others = providers();
      return (id) => (id === 'drive' ? dying : others(id));
    }

    it.each([unfinished, null])('is put back when the upload is cut short (%o)', async (found) => {
      await add('a', 'Alpha');
      if (found !== null) await writePushStarted(found);
      const result = await migrateProvider('drive', {
        repository: () => Promise.resolve(repo),
        provider: cutShort(),
      });
      expect(result).toEqual({ ok: false, providerId: 'chrome', reason: 'offline' });
      expect(await readPushStarted()).toEqual(found);
    }, 30_000);

    it('is put back when the upload lands and does not read back', async () => {
      await add('a', 'Alpha');
      await writePushStarted(unfinished);
      const others = providers();
      const result = await migrateProvider('drive', {
        repository: () => Promise.resolve(repo),
        provider: (id) =>
          id === 'drive'
            ? new Proxy(drives, {
                get(target, key) {
                  if (key === 'pullLight') return () => Promise.resolve(null);
                  const value: unknown = Reflect.get(target, key, target);
                  return typeof value === 'function'
                    ? (value as (...args: unknown[]) => unknown).bind(target)
                    : value;
                },
              })
            : others(id),
      });
      expect(result).toEqual({ ok: false, providerId: 'chrome', reason: 'verify' });
      expect(await readPushStarted()).toEqual(unfinished);
    }, 30_000);

    it('is gone once the move has happened', async () => {
      await add('a', 'Alpha');
      await writePushStarted(unfinished);
      expect(await migrate('drive')).toEqual({ ok: true, providerId: 'drive' });
      expect(await readPushStarted()).toBeNull();
    }, 30_000);
  });

  it('carries every item, verifies it, and flips only then', async () => {
    await add('a', 'Alpha');
    await add('b', 'Beta');
    await sync();
    expect(Object.keys(mock.storage.sync.snapshot())).toContain('vm.s.meta');

    const result = await migrate('drive');
    expect(result).toEqual({ ok: true, providerId: 'drive' });
    expect((await readSettings()).providerId).toBe('drive');

    const pulled = await drives.pullLight();
    expect(pulled).not.toBeNull();
    expect([...(await repo.openEncrypted(pulled!)).keys()].sort()).toEqual(['a', 'b']);
  }, 30_000);

  it('reports where it got to, so a slow upload is not a frozen screen', async () => {
    await add('a', 'Alpha');
    const phases: string[] = [];
    await migrateProvider('drive', {
      repository: () => Promise.resolve(repo),
      provider: providers(),
      onPhase: (phase) => phases.push(phase),
    });
    expect(phases).toEqual(['authorizing', 'uploading', 'verifying', 'switching', 'cleaning', 'done']);
  }, 30_000);

  /**
   * §6.6 step 4, and the reason the two disconnects differ.
   *
   * `storage.sync` is a shared area. A copy left there is a second system of record that every other
   * device on the profile keeps pulling, and a vault two systems both claim to own is how a merge
   * loses an edit.
   */
  it('takes the vault out of chrome.storage.sync', async () => {
    await add('a', 'Alpha');
    await sync();
    expect(Object.keys(mock.storage.sync.snapshot())).toContain('vm.s.meta');

    await migrate('drive');
    expect(Object.keys(mock.storage.sync.snapshot())).not.toContain('vm.s.meta');
  }, 30_000);

  it('leaves the base describing Drive, so the next sync has nothing to say', async () => {
    await add('a', 'Alpha');
    await migrate('drive');

    const before = drive.vaultFile()?.version;
    await sync();
    expect(drive.vaultFile()?.version).toBe(before);
  }, 30_000);

  /**
   * Someone else's vault, under a different key, already sitting in the folder we are about to use.
   *
   * Built against a second browser profile because a repository refuses to create a vault on a
   * profile that already holds one — which is exactly the situation being modelled.
   */
  async function strandAForeignVault(options: { empty?: boolean } = {}): Promise<void> {
    const stranger = new VaultRepository();
    installChromeMock({ grantedPermissions: ['identity'] });
    await stranger.create('an entirely different master password');
    if (options.empty !== true) {
      await stranger.apply([
        { kind: 'add', input: { type: 'bookmark', id: 'z', url: 'https://elsewhere.test/', title: 'Theirs' } },
      ]);
    }
    await stranger.flush();
    const theirs = await stranger.sealSnapshot(stranger.items(), 9);
    (globalThis as { chrome?: typeof chrome }).chrome = mock.chrome;

    await drives.pushLight(theirs, null);
  }

  it('refuses, and changes nothing, when Drive already holds a different vault', async () => {
    await add('a', 'Alpha');
    await strandAForeignVault();

    const result = await migrate('drive');
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('mismatch');
    expect((await readSettings()).providerId).toBe('chrome');
  }, 60_000);

  /**
   * The same, with nothing in the other vault yet: a header whose every bucket is empty, so there is
   * no ciphertext for this key to fail on. It used to be adopted as this vault, and the merge took
   * its wrapped key along with it — the other vault's revision was the higher — so the migration
   * "succeeded" and this vault's own password stopped opening it.
   */
  it('refuses a different vault that holds nothing yet, and keeps this vault’s key', async () => {
    await add('a', 'Alpha');
    const salt = repo.header().kdf.salt;
    await strandAForeignVault({ empty: true });

    const result = await migrate('drive');
    expect(result.reason).toBe('mismatch');
    expect((await readSettings()).providerId).toBe('chrome');
    expect(repo.header().kdf.salt).toBe(salt);
    expect(Object.keys(titles())).toEqual(['a']);
  }, 60_000);

  it('takes the folder over when that refusal has been answered', async () => {
    await add('a', 'Alpha');
    await strandAForeignVault();

    // The one thing that turns the refusal into an action, and it can only arrive from a person who
    // was shown it: this discards the other vault's only synced copy.
    const result = await migrate('drive', { replaceExisting: true });
    expect(result).toEqual({ ok: true, providerId: 'drive' });
    expect((await readSettings()).providerId).toBe('drive');

    // What is in Drive now is this vault, readable by this key — and the stranger's bookmark is not
    // in it. The push had to start from an empty backend for this to work at all: a compare-and-swap
    // against the stamp of a file that had just been deleted would have failed its own precondition.
    const pulled = await drives.pullLight();
    expect([...(await repo.openEncrypted(pulled!)).keys()]).toEqual(['a']);
  }, 60_000);

  it('changes nothing when the copy does not read back as what was sent', async () => {
    await add('a', 'Alpha');
    const result = await migrateProvider('drive', {
      repository: () => Promise.resolve(repo),
      provider: (id) =>
        id === 'drive'
          ? ({
              id: 'drive' as const,
              capabilities: drives.capabilities,
              init: () => Promise.resolve(),
              peek: () => drives.peek(),
              // A backend that took the bytes and gives back something else. Nobody would notice
              // until the other device stopped seeing changes, which is why this step exists.
              pullLight: () => Promise.resolve(null),
              pushLight: (vault, expect_) => drives.pushLight(vault, expect_),
              getThumb: () => Promise.resolve(null),
              putThumb: () => Promise.resolve(),
              deleteThumb: () => Promise.resolve(),
              getIcon: () => Promise.resolve(null),
              putIcon: () => Promise.resolve(),
              deleteIcon: () => Promise.resolve(),
              usage: () => drives.usage(),
              disconnect: () => Promise.resolve(),
            } satisfies SyncProvider)
          : new ChromeSyncProvider(),
    });
    expect(result).toEqual({ ok: false, providerId: 'chrome', reason: 'verify' });
    expect((await readSettings()).providerId).toBe('chrome');
  }, 30_000);

  // Chrome sync's own check on the buckets a push leaves in place refuses a push into a copy another
  // computer has not finished (§6.3). That is what the move says, not "that did not work".
  it('says another computer has not finished when the push is refused for that', async () => {
    await add('a', 'Alpha');
    const refusing = new Proxy(drives, {
      get(target, key) {
        if (key === 'pushLight') {
          return () => Promise.reject(new RemoteUnfinished('another push is arriving'));
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const result = await migrateProvider('drive', {
      repository: () => Promise.resolve(repo),
      provider: (id) => (id === 'drive' ? refusing : new ChromeSyncProvider()),
    });
    expect(result).toEqual({ ok: false, providerId: 'chrome', reason: 'unfinished' });
    expect((await readSettings()).providerId).toBe('chrome');
  }, 30_000);

  it('refuses when the vault is locked', async () => {
    const result = await migrateProvider('drive', {
      repository: () => Promise.resolve(null),
      provider: providers(),
    });
    expect(result).toEqual({ ok: false, providerId: 'chrome', reason: 'locked' });
  });

  /*
   * A Drive file that cannot be read, met by a move: what the engine says of it is that the copy
   * cannot be read (§6.3), and the move says the same — not "that did not work", which reads as a
   * fault in the move. Neither a merge nor a replace applies, `replaceExisting` included.
   */
  describe('a Drive file that cannot be read', () => {
    function unreadableAt(step: 'peek' | 'pullLight'): SyncProvider {
      return new Proxy(drives, {
        get(target, key) {
          if (key === step) return () => Promise.reject(new CorruptRemote('cannot be read'));
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === 'function'
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        },
      });
    }

    it.each(['peek', 'pullLight'] as const)(
      'says the copy there cannot be read when its %s fails, and writes nothing',
      async (step) => {
        await add('a', 'Alpha');
        await drives.pushLight(await repo.sealSnapshot(repo.items(), 1), null);
        const before = drive.vaultFile()?.version;
        for (const replaceExisting of [false, true]) {
          const result = await migrateProvider('drive', {
            repository: () => Promise.resolve(repo),
            provider: (id) => (id === 'drive' ? unreadableAt(step) : new ChromeSyncProvider()),
            replaceExisting,
          });
          expect(result).toEqual({ ok: false, providerId: 'chrome', reason: 'unreadable' });
        }
        expect(drive.vaultFile()?.version).toBe(before);
        expect((await readSettings()).providerId).toBe('chrome');
      },
      30_000,
    );

    // A file that decodes, with this vault's bucket in it damaged: no upload is half way in a file
    // that decodes, so this is the same damaged copy, not another computer's unfinished push.
    it('says the copy there cannot be read when a bucket in it does not open', async () => {
      await add('a', 'Alpha');
      await drives.pushLight(await repo.sealSnapshot(repo.items(), 1), null);
      const file = drive.vaultFile();
      if (file === undefined) throw new Error('no vault file');
      const parsed = JSON.parse(new TextDecoder().decode(file.content)) as {
        buckets: Record<string, string>;
      };
      const [index, sealed] = Object.entries(parsed.buckets)[0] ?? [];
      if (index === undefined || sealed === undefined) throw new Error('no stored bucket');
      parsed.buckets[index] = `${sealed.slice(0, 40)}${sealed[40] === 'A' ? 'B' : 'A'}${sealed.slice(41)}`;
      file.content = new TextEncoder().encode(JSON.stringify(parsed));
      const before = drive.vaultFile()?.version;

      for (const replaceExisting of [false, true]) {
        expect(await migrate('drive', { replaceExisting })).toEqual({
          ok: false,
          providerId: 'chrome',
          reason: 'unreadable',
        });
      }
      expect(drive.vaultFile()?.version).toBe(before);
      expect((await readSettings()).providerId).toBe('chrome');
    }, 30_000);
  });
});

describe('drive → chrome', () => {
  it('brings every item back, and leaves the Drive file alone', async () => {
    await add('a', 'Alpha');
    await add('b', 'Beta');
    await migrate('drive');

    const result = await migrate('chrome');
    expect(result.ok).toBe(true);
    expect((await readSettings()).providerId).toBe('chrome');
    expect(Object.keys(mock.storage.sync.snapshot())).toContain('vm.s.meta');
    // §6.6 step 4: the user's own file, untouched, unless they ask for it to go.
    expect(drive.byName(VAULT_FILE_NAME)).toBeDefined();
  }, 30_000);

  it('round-trips: chrome → drive → chrome preserves every item', async () => {
    await add('a', 'Alpha');
    await add('b', 'Beta');
    await add('c', 'Gamma');
    const before = titles();

    await migrate('drive');
    await sync();
    await migrate('chrome');
    await sync();

    // Read it back through a *different* repository, so this proves what reached storage rather
    // than what is still in memory.
    const reopened = new VaultRepository();
    await reopened.unlock(PASSWORD);
    expect(Object.fromEntries(reopened.getAll().map((item) => [item.id, item.title]))).toEqual(before);
  }, 60_000);

  /**
   * The refusal that matters.
   *
   * A vault that grew on Drive may simply not fit in 100 KB, and the only useful answer is a number.
   * Migrating the part of it that fits is not a thing anyone wants.
   */
  it('refuses when the vault no longer fits, and says how much would', async () => {
    for (let index = 0; index < 60; index++) {
      const id = `big-${String(index)}`;
      await add(id, `Bookmark ${String(index)}`, incompressibleText(id, 4_000));
    }
    await writeSettings({ ...DEFAULT_SETTINGS, providerId: 'drive' });

    const result = await migrate('chrome');
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('too-large');
    expect(result.items).toBe(60);
    expect(result.fits).toBeGreaterThan(0);
    expect(result.fits).toBeLessThan(60);
    // Nothing flipped: the vault is still on Drive, where it fits.
    expect((await readSettings()).providerId).toBe('drive');
  }, 60_000);

  /**
   * The other half of measuring what a push would cost rather than guessing it: notes that repeat
   * themselves seal to a fraction of their length, and an estimate that assumed a third refused
   * this vault although it fitted with room to spare.
   */
  it('takes a vault whose notes are long but compress', async () => {
    const note = 'x'.repeat(4_000);
    for (let index = 0; index < 60; index++) {
      await add(`long-${String(index)}`, `Bookmark ${String(index)}`, note);
    }
    await writeSettings({ ...DEFAULT_SETTINGS, providerId: 'drive' });

    expect(await migrate('chrome')).toEqual({ ok: true, providerId: 'chrome' });
  }, 60_000);

  /*
   * Chrome sync whose pull cannot be read because a part the header lists is not in the area: a
   * push on its way, or one cut short after it shrank a bucket. The engine waits for it (§6.3), and
   * the move says so — while a header that cannot be read at all is a copy that cannot be read, on
   * this backend as on Drive.
   */
  it.each([
    ['a part missing from the pull', 'pullLight', 'unfinished'],
    ['a header that cannot be read', 'peek', 'unreadable'],
  ] as const)('says what is there when it meets %s', async (_what, step, reason) => {
    await add('a', 'Alpha');
    await writeSettings({ ...DEFAULT_SETTINGS, providerId: 'drive' });
    const chrome = new ChromeSyncProvider({
      budget: new WriteBudget({ store: roomyBudget, perMinute: 1e9, perHour: 1e9 }),
    });
    await chrome.pushLight(await repo.sealSnapshot(repo.items(), 1), null);
    const before = JSON.stringify(mock.storage.sync.snapshot());
    const torn = new Proxy(chrome, {
      get(target, key) {
        if (key === step) return () => Promise.reject(new CorruptRemote('cannot be read'));
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    for (const replaceExisting of [false, true]) {
      const result = await migrateProvider('chrome', {
        repository: () => Promise.resolve(repo),
        provider: (id) => (id === 'chrome' ? torn : drives),
        replaceExisting,
      });
      expect(result).toEqual({ ok: false, providerId: 'drive', reason });
    }
    expect(JSON.stringify(mock.storage.sync.snapshot())).toBe(before);
    expect((await readSettings()).providerId).toBe('drive');
  }, 60_000);
});

describe('a password changed between two moves', () => {
  const NEW_PASSWORD = 'a new and equally long master password';

  /** Whether a password opens what this profile has stored: the unlock the next lock screen does. */
  async function opensWith(password: string): Promise<boolean> {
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
   * One computer, and the Drive file it left behind when it moved to Chrome sync — left by default,
   * because it is a file in the user's own Drive. The password was changed on Chrome sync and synced
   * there, so the base the move back has holds the new wrapping and the file the old one. Measured
   * against that base, the file looked like a password changed on Drive since: its old wrapping was
   * taken and pushed, the new password was refused here and on Drive, and the old one opened both.
   */
  it.each([
    { edit: true, why: 'with an edit beside it' },
    { edit: false, why: 'with nothing else changed' },
  ])('is kept moving back to the Drive file left behind, $why', async ({ edit }) => {
    await add('a', 'Alpha');
    expect(await migrate('drive')).toEqual({ ok: true, providerId: 'drive' });
    await sync();
    expect(await migrate('chrome')).toEqual({ ok: true, providerId: 'chrome' });
    await sync();
    expect(drive.byName(VAULT_FILE_NAME)).toBeDefined();

    await repo.changePassword(PASSWORD, NEW_PASSWORD);
    const salt = repo.header().kdf.salt;
    if (edit) await add('b', 'Beta');
    await sync();

    expect(await migrate('drive')).toEqual({ ok: true, providerId: 'drive' });
    expect((await readHeader())?.kdf.salt).toBe(salt);
    expect((await drives.pullLight())?.header.kdf.salt).toBe(salt);
    expect(await opensWith(NEW_PASSWORD)).toBe(true);
    expect(await opensWith(PASSWORD)).toBe(false);

    // And the flip recorded the new wrapping as the base, so the next sync has nothing to undo.
    await sync();
    expect((await drives.pullLight())?.header.kdf.salt).toBe(salt);
    expect(Object.keys(titles()).sort()).toEqual(edit ? ['a', 'b'] : ['a']);
  }, 60_000);
});

/*
 * §5.5: the providers a migration uses carry the session's lock check as its work began, and only
 * the caller can take it — `src/sync/**` cannot see the session. A migration that built providers of
 * its own built them with none, and a lock landing in it found a Drive token, or the count of Chrome
 * sync writes, put back into the area the lock emptied. Nothing in the product reached that path;
 * it is closed so that nothing can.
 */
describe('the providers a migration uses', () => {
  it('are the caller’s: a migration has none of its own to fall back on', async () => {
    // @ts-expect-error — `provider` is required.
    const unguarded: MigrationDeps = { repository: () => Promise.resolve(repo) };
    await add('a', 'Alpha');
    await expect(migrateProvider('chrome', unguarded)).rejects.toThrow(TypeError);
    expect(await chrome.storage.sync.get(null)).toEqual({});
  });
});
