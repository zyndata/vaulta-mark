/**
 * A Drive vault on a `storage.local` filled to its last bytes (ARCHITECTURE §5.1, *The caches give
 * way to the vault*).
 *
 * Real repository, real Drive provider over the in-process Drive, the real engine, and the real
 * picture store. Twenty pictures are cached through the path an add fills the cache by; then a filler
 * leaves `storage.local` a few bytes short of its quota — the vault having grown, say, with nothing
 * cached since and no save refused, so nothing has made room. What follows a save has to find its
 * room in the caches as the save does.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Bytes } from '../../src/crypto/codec.js';
import { LOCAL_KEYS, readBaseMeta } from '../../src/storage/local.js';
import { VaultRepository } from '../../src/storage/repo.js';
import { DriveApi } from '../../src/sync/drive/api.js';
import { DriveAuth } from '../../src/sync/drive/auth.js';
import { DriveSyncProvider } from '../../src/sync/drive/provider.js';
import { configureSync, resetSync, syncNow } from '../../src/sync/engine.js';
import { saveThumb } from '../../src/thumbs/store.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../mocks/chrome.js';
import { DriveMock } from '../mocks/drive.js';

const PASSWORD = 'a reasonably long master password';
const NOW = 1_800_000_000_000;
const FILLER = 'other.filler';

let mock: ChromeMock;
let drive: DriveMock;

/** Bytes that do not repeat, so a picture weighs what its length says. */
function picture(seed: number, size: number): Bytes {
  const out = new Uint8Array(size);
  let state = seed;
  for (let at = 0; at < size; at++) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    out[at] = state >>> 24;
  }
  return out;
}

function provider(): DriveSyncProvider {
  const auth = new DriveAuth({ clientId: 'test-client', fetch: drive.fetch, now: () => NOW });
  return new DriveSyncProvider({
    auth,
    api: new DriveApi({ auth, fetch: drive.fetch, sleep: () => Promise.resolve() }),
    now: () => NOW,
  });
}

/** Leave `room` bytes of `storage.local` free. */
async function fill(room: number): Promise<void> {
  const used = await mock.storage.local.getBytesInUse(null);
  await mock.storage.local.set({
    [FILLER]: 'x'.repeat(mock.storage.local.QUOTA_BYTES - used - FILLER.length - 2 - room),
  });
}

/** The keys of every `set` Chrome refuses from here on. */
function refusals(): string[][] {
  const refused: string[][] = [];
  const area = mock.storage.local;
  const set = area.set.bind(area);
  area.set = (items) =>
    set(items).catch((error: unknown) => {
      refused.push(Object.keys(items));
      throw error;
    });
  return refused;
}

/** A Drive vault of 50 bookmarks, synced, with twenty pictures cached. */
async function synced(): Promise<VaultRepository> {
  const repo = new VaultRepository({ now: () => NOW, coalesceMs: 60_000 });
  await repo.create(PASSWORD);
  await repo.apply(
    Array.from({ length: 50 }, (_, n) => ({
      kind: 'add' as const,
      input: {
        type: 'bookmark' as const,
        id: `b${n}`,
        url: `https://site-${n}.example/page`,
        title: `Bookmark ${n}`,
      },
    })),
  );
  await repo.flush();
  await mock.storage.local.set({ [LOCAL_KEYS.settings]: { providerId: 'drive' } });
  for (let n = 0; n < 20; n++) {
    const deps = { cipher: repo.thumbCipher(), provider: null, now: () => NOW - 50_000 + n };
    await saveThumb(deps, `p${n}`, picture(n + 1, 30_000));
  }
  configureSync({
    repository: () => Promise.resolve(repo),
    provider: () => provider(),
    now: () => NOW,
  });
  expect((await syncNow()).error).toBeNull();
  return repo;
}

beforeEach(() => {
  mock = installChromeMock({ grantedPermissions: ['identity'] });
  drive = new DriveMock({ now: () => NOW });
});

afterEach(() => {
  resetSync();
  uninstallChromeMock();
});

describe('a sync on a storage.local left within its last bytes', () => {
  it.each([90, 40, 5])(
    'pushes an edit saved with %i bytes left over',
    async (left) => {
      const repo = await synced();
      await repo.apply([{ kind: 'update', id: 'b7', patch: { title: 'Changed here' } }]);
      await repo.flush();
      await fill(left);
      const refused = refusals();

      expect((await syncNow()).error).toBeNull();

      // The push's record was what found no room — a new key at every push — and it made its own.
      expect(refused).toEqual([[LOCAL_KEYS.pushStarted]]);
      expect((await readBaseMeta())?.lastSyncedRev).toBe(repo.header().vaultRev);
      expect(drive.vaultFile()?.appProperties['vmRev']).toBe(String(repo.header().vaultRev));
      await repo.lock({ flush: false });
    },
    30_000,
  );
});
