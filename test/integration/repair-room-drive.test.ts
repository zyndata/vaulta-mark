/**
 * A repair at unlock short of room, on the Drive tier, end to end (ARCHITECTURE §5.4.2).
 *
 * Real repository, real heavy-tier stores, the real Drive provider against an in-process Drive: the
 * pictures and the icon are captured and pushed the way an add pushes them, so what is on record as
 * on Drive is what the provider noted when Drive answered — nothing here writes the record by hand.
 * The vault is then torn by 1.2.3's three-call flush, `storage.local` filled to its last hundred
 * bytes, and unlocked with the password: the repair has to make its own room, and what it removed
 * has to come back from Drive when it is next looked at.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Bytes } from '../../src/crypto/codec.js';
import { LOCAL_KEYS, iconKey, thumbKey } from '../../src/storage/local.js';
import { VaultRepository } from '../../src/storage/repo.js';
import { DriveApi } from '../../src/sync/drive/api.js';
import { DriveAuth } from '../../src/sync/drive/auth.js';
import { DriveSyncProvider } from '../../src/sync/drive/provider.js';
import { loadIcon, saveIcon } from '../../src/thumbs/favicons.js';
import { loadThumb, saveThumb } from '../../src/thumbs/store.js';
import { withOldFlush } from '../helpers/old-flush.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../mocks/chrome.js';
import { DriveMock } from '../mocks/drive.js';

const PASSWORD = 'a reasonably long master password';
const NOW = 1_800_000_000_000;
const HOST = 'example.org';

let mock: ChromeMock;
let drive: DriveMock;

/** The Drive provider; with `offline`, one whose every request fails before it reaches Drive. */
function provider(offline = false): DriveSyncProvider {
  const fetch: typeof drive.fetch = offline
    ? () => Promise.reject(new TypeError('Failed to fetch'))
    : drive.fetch;
  const auth = new DriveAuth({ clientId: 'test-client', fetch, now: () => NOW });
  return new DriveSyncProvider({
    auth,
    api: new DriveApi({ auth, fetch, sleep: () => Promise.resolve() }),
    now: () => NOW,
  });
}

function worker(): VaultRepository {
  return new VaultRepository({ now: () => NOW, coalesceMs: 60_000 });
}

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

function stored(): Record<string, unknown> {
  return structuredClone(mock.storage.local.snapshot());
}

beforeEach(() => {
  mock = installChromeMock({ grantedPermissions: ['identity'] });
  drive = new DriveMock({ now: () => NOW });
});

afterEach(() => {
  uninstallChromeMock();
});

describe('a repair short of room on the Drive tier', () => {
  it('removes what Drive holds, repairs, and the pictures come back from Drive', async () => {
    // A vault on Drive, with five pictures and an icon pushed, and one picture Drive refused.
    const repo = worker();
    await repo.create(PASSWORD);
    const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'offline'];
    await repo.apply(
      ids.map((id) => ({
        kind: 'add' as const,
        input: { type: 'bookmark' as const, id, url: `https://${HOST}/${id}`, title: id },
      })),
    );
    await repo.flush();
    await mock.storage.local.set({ [LOCAL_KEYS.settings]: { providerId: 'drive' } });
    const thumbs = { cipher: repo.thumbCipher(), provider: provider(), now: () => NOW };
    const pictures = new Map(ids.map((id, n) => [id, picture(n + 1, 30_000)]));
    for (const id of ids.slice(0, 5)) {
      await expect(saveThumb(thumbs, id, pictures.get(id)!)).resolves.toMatchObject({
        pushed: true,
      });
    }
    await expect(
      saveThumb({ ...thumbs, provider: provider(true) }, 'offline', pictures.get('offline')!),
    ).resolves.toMatchObject({ pushed: false });
    const iconBytes = picture(99, 1_200);
    const icons = { cipher: repo.iconCipher(), provider: provider(), now: () => NOW };
    const { name } = await saveIcon(icons, HOST, iconBytes);
    const dek = repo.exportDek();
    await repo.lock({ flush: false });

    // Torn by 1.2.3's flush, after its first call: a bucket rewritten, the header not.
    const tearing = worker();
    await tearing.unlockWithDek(dek);
    await withOldFlush(mock.storage.local, 1, async () => {
      await tearing.apply([{ kind: 'update', id: 'p1', patch: { title: 'Renamed' } }]);
      await tearing.flush();
    });
    await tearing.lock({ flush: false });

    // And full: a hundred bytes short of the quota.
    const used = await mock.storage.local.getBytesInUse(null);
    const filler = 'other.filler';
    await mock.storage.local.set({
      [filler]: 'x'.repeat(mock.storage.local.QUOTA_BYTES - used - filler.length - 2 - 100),
    });

    const opened = worker();
    await expect(opened.unlock(PASSWORD)).resolves.toEqual({ missing: false });
    expect(opened.items().get('p1')?.title).toBe('Renamed');

    // The pushed pictures and the icon made the room; the one Drive refused is still only here.
    const after = stored();
    for (const id of ids.slice(0, 5)) expect(after[thumbKey(id)], id).toBeUndefined();
    expect(after[iconKey(name)]).toBeUndefined();
    expect(after[thumbKey('offline')]).toBeTypeOf('string');
    expect(Object.keys(after[LOCAL_KEYS.thumbsLru] as object)).toEqual(['offline']);
    expect(after[filler]).toBeDefined();

    // Looked at again, each comes back from Drive, byte for byte, and is cached again.
    const downloads = (): number =>
      drive.requests.filter((request) => request.url.includes('alt=media')).length;
    const before = downloads();
    const again = { cipher: opened.thumbCipher(), provider: provider(), now: () => NOW };
    const loaded = await loadThumb(again, 'p2');
    expect(loaded.state).toBe('ready');
    expect([...(loaded.bytes ?? [])]).toEqual([...pictures.get('p2')!]);
    expect(downloads()).toBe(before + 1);
    expect(stored()[thumbKey('p2')]).toBeTypeOf('string');
    expect(Object.keys(stored()[LOCAL_KEYS.thumbsLru] as object).sort()).toEqual(['offline', 'p2']);

    const icon = await loadIcon(
      { cipher: opened.iconCipher(), provider: provider(), now: () => NOW },
      HOST,
    );
    expect([...(icon?.bytes ?? [])]).toEqual([...iconBytes]);
    await opened.lock({ flush: false });
  }, 60_000);
});
