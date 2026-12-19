/**
 * The records of what Drive holds (ARCHITECTURE §5.1, §13.3) are as long as the vault, not as long
 * as the connection.
 *
 * Real repository, real heavy-tier stores, the real Drive provider against an in-process Drive, and
 * the housekeeping sweeps the worker runs after a purge. A picture or an icon the caps evicted from
 * this computer has no bytes here for a sweep to find, so when its item or host then leaves the
 * vault, nothing used to forget the note of it: the record kept one entry per such picture or icon
 * until Drive was disconnected.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { sweepOrphans as sweepIconsOf } from '../../src/background/favicons.js';
import { sweepOrphans as sweepThumbsOf } from '../../src/background/thumbs.js';
import { toBase64Url, type Bytes } from '../../src/crypto/codec.js';
import { sha256 } from '../../src/crypto/hash.js';
import { iconBytesInUse, iconKey, thumbBytesInUse, thumbKey } from '../../src/storage/local.js';
import { VaultRepository } from '../../src/storage/repo.js';
import { DriveApi } from '../../src/sync/drive/api.js';
import { DriveAuth } from '../../src/sync/drive/auth.js';
import { DriveSyncProvider } from '../../src/sync/drive/provider.js';
import { evictIcons, saveIcon } from '../../src/thumbs/favicons.js';
import { evictThumbs, saveThumb } from '../../src/thumbs/store.js';
import { notedNames } from '../helpers/on-drive.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../mocks/chrome.js';
import { DriveMock } from '../mocks/drive.js';

const PASSWORD = 'a reasonably long master password';
const NOW = 1_800_000_000_000;

let mock: ChromeMock;
let drive: DriveMock;
let clock = NOW;

function provider(): DriveSyncProvider {
  const auth = new DriveAuth({ clientId: 'test-client', fetch: drive.fetch, now: () => clock });
  return new DriveSyncProvider({
    auth,
    api: new DriveApi({ auth, fetch: drive.fetch, sleep: () => Promise.resolve() }),
    now: () => clock,
  });
}

/** Bytes that do not repeat. */
function picture(seed: number, size: number): Bytes {
  const out = new Uint8Array(size);
  let state = seed;
  for (let at = 0; at < size; at++) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    out[at] = state >>> 24;
  }
  return out;
}

function noted(kind: 'thumb' | 'icon'): string[] {
  return notedNames(mock.storage.local.snapshot(), kind);
}

beforeEach(() => {
  clock = NOW;
  mock = installChromeMock({ grantedPermissions: ['identity'] });
  drive = new DriveMock({ now: () => clock });
});

afterEach(() => {
  uninstallChromeMock();
});

describe('what Drive is on record as holding, when an item or a host leaves the vault', () => {
  it('is forgotten at the sweep, whether or not this computer still holds the bytes', async () => {
    const repo = new VaultRepository({ now: () => clock, coalesceMs: 0 });
    await repo.create(PASSWORD);
    const pages = {
      evicted: 'https://evicted.example/a',
      cached: 'https://cached.example/b',
      kept: 'https://kept.example/c',
    } as const;
    await repo.apply(
      Object.entries(pages).map(([id, url]) => ({
        kind: 'add' as const,
        input: { type: 'bookmark' as const, id, url, title: id },
      })),
    );
    await repo.flush();

    // Viewed in the order named, so the caps take the first one first.
    const names: Record<string, string> = {};
    for (const [n, [id, url]] of Object.entries(pages).entries()) {
      clock += 1_000;
      const thumbs = { cipher: repo.thumbCipher(), provider: provider(), now: () => clock };
      const bytes = picture(n + 1, 2_000);
      const stored = await saveThumb(thumbs, id, bytes);
      expect(stored.pushed).toBe(true);
      // Recorded as a capture records it: the sweep also removes a picture no record names (§14.6).
      const digest = toBase64Url(await sha256(bytes));
      const thumb = { sha256: digest, w: 1, h: 1, bytes: stored.sealedBytes, at: clock };
      await repo.apply([{ kind: 'update', id, patch: { thumb: { ...thumb, src: 'og' } } }]);
      const icons = { cipher: repo.iconCipher(), provider: provider(), now: () => clock };
      const host = new URL(url).hostname;
      const saved = await saveIcon(icons, host, picture(n + 11, 600));
      expect(saved.pushed).toBe(true);
      names[id] = saved.name;
    }
    expect(noted('thumb')).toEqual(['cached', 'evicted', 'kept']);
    expect(noted('icon')).toEqual(Object.values(names).sort());

    // The caps take the first one's picture and icon off this computer, as they may at any write,
    // and leave Drive and its notes alone.
    const others = ['cached', 'kept'];
    expect(await evictThumbs(await thumbBytesInUse(others))).toEqual(['evicted']);
    const otherIcons = others.map((id) => names[id]!);
    expect(await evictIcons(await iconBytesInUse(otherIcons))).toEqual([names['evicted']]);
    expect(noted('thumb')).toEqual(['cached', 'evicted', 'kept']);

    // Two bookmarks leave the vault for good: one whose bytes are gone from here, one whose are not.
    // The settings here name no provider, so the sweep asks no Drive to delete anything — as when
    // Drive is out of reach at the sweep: the bytes here go, the Drive file stays, and no later
    // sweep would find anything here to come back for the note of it.
    await repo.apply([
      { kind: 'delete', id: 'evicted' },
      { kind: 'delete', id: 'cached' },
    ]);
    clock += 1;
    await repo.purge(0);
    await sweepThumbsOf(repo);
    await sweepIconsOf(repo);

    expect(noted('thumb')).toEqual(['kept']);
    expect(noted('icon')).toEqual([names['kept']]);
    expect(mock.storage.local.snapshot()[thumbKey('kept')]).toBeTypeOf('string');
    expect(mock.storage.local.snapshot()[iconKey(names['kept']!)]).toBeTypeOf('string');
    await repo.lock({ flush: false });
  }, 60_000);
});
