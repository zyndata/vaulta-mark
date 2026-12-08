/**
 * A Drive vault that outgrows the room the picture and icon caches left it (ARCHITECTURE §5.1, *The
 * caches give way to the vault*).
 *
 * Real repository, real heavy-tier stores and their real eviction. The caches are filled through the
 * paths a view fills them by, and then `storage.local` is filled to its last hundred bytes: that is
 * the vault having grown while nothing was looked at — an import, say — so no cache write has
 * measured the room since. Every save after that has to find its room in the caches, and the
 * bookmarks added have to be there after a lock and an unlock. On Chrome sync nothing cached has a
 * second copy: the save is refused as it always was, and nothing is removed.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { toBase64Url, type Bytes } from '../../src/crypto/codec.js';
import { LOCAL_KEYS, iconKey, thumbKey } from '../../src/storage/local.js';
import { VaultRepository } from '../../src/storage/repo.js';
import { saveBase } from '../../src/sync/base.js';
import type { Mutation } from '../../src/vault/model.js';
import { saveIcon } from '../../src/thumbs/favicons.js';
import { saveThumb } from '../../src/thumbs/store.js';
import { seededRandom } from '../helpers/items.js';
import { fakeDrive } from '../helpers/provider.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';
const NOW = 1_800_000_000_000;
const FILLER = 'other.filler';
const PICTURES = Array.from({ length: 12 }, (_, n) => `p${n}`);

let mock: ChromeMock;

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

/** `count` bookmarks from `from` on, with addresses and titles that do not compress to nothing. */
async function add(repo: VaultRepository, from: number, count: number): Promise<void> {
  await repo.apply(
    Array.from({ length: count }, (_, n) => {
      const at = from + n;
      const word = (at * 2_654_435_761) >>> 0;
      return {
        kind: 'add' as const,
        input: {
          type: 'bookmark' as const,
          id: `b${at}`,
          url: `https://site-${at % 89}.example/${word.toString(36)}/${at}`,
          title: `Bookmark ${at} ${word.toString(16)}`,
        },
      };
    }),
  );
}

function stored(): Record<string, unknown> {
  return structuredClone(mock.storage.local.snapshot());
}

/** Leave `room` bytes of `storage.local` free. */
async function fill(room: number): Promise<void> {
  const used = await mock.storage.local.getBytesInUse(null);
  await mock.storage.local.set({
    [FILLER]: 'x'.repeat(mock.storage.local.QUOTA_BYTES - used - FILLER.length - 2 - room),
  });
}

/** A vault of 50 bookmarks with twelve pictures, viewed in order, and one icon shown before them. */
async function cached(providerId: 'drive' | 'chrome'): Promise<VaultRepository> {
  const repo = worker();
  await repo.create(PASSWORD);
  await add(repo, 0, 50);
  await repo.flush();
  await mock.storage.local.set({ [LOCAL_KEYS.settings]: { providerId } });
  const drive = fakeDrive();
  await saveIcon(
    { cipher: repo.iconCipher(), provider: drive, now: () => NOW - 100_000 },
    'site-1.example',
    picture(99, 1_200),
  );
  for (const [n, id] of PICTURES.entries()) {
    const deps = { cipher: repo.thumbCipher(), provider: drive, now: () => NOW - 50_000 + n };
    await saveThumb(deps, id, picture(n + 1, 30_000));
  }
  return repo;
}

beforeEach(() => {
  mock = installChromeMock();
});

afterEach(() => {
  uninstallChromeMock();
});

/**
 * Bookmarks that compress about as real ones do: 900 hosts and a vocabulary of 4,000 made-up words,
 * titles of three to seven of them, three paths in ten ending in an opaque id, up to two tags, no
 * notes, and the repository's own random ids — about 240 bytes a bookmark, buckets and merge base
 * together.
 */
function varied(count: number, random: () => number): Mutation[] {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const words = Array.from({ length: 4_000 }, () =>
    Array.from({ length: 4 + Math.floor(random() * 7) }, () =>
      letters.charAt(Math.floor(random() * 26)),
    ).join(''),
  );
  const word = (): string => words[Math.floor(random() * words.length)] ?? '';
  return Array.from({ length: count }, () => {
    const host = `${words[Math.floor(random() * 900)] ?? ''}.example`;
    const tail =
      random() < 0.3
        ? toBase64Url(Uint8Array.from({ length: 9 }, () => Math.floor(random() * 256)))
        : `${word()}-${word()}`;
    return {
      kind: 'add' as const,
      input: {
        type: 'bookmark' as const,
        url: `https://${host}/${word()}/${tail}`,
        title: Array.from({ length: 3 + Math.floor(random() * 5) }, word).join(' '),
        tags: Array.from({ length: Math.floor(random() * 3) }, word),
      },
    };
  });
}

describe('a Drive vault growing beside full caches', () => {
  it('saves every change up to 6,000 bookmarks, where 4,500 used to be refused', async () => {
    const repo = worker();
    await repo.create(PASSWORD);
    await mock.storage.local.set({ [LOCAL_KEYS.settings]: { providerId: 'drive' } });
    const drive = fakeDrive();
    let clock = NOW - 10_000_000;
    const deps = (): {
      cipher: ReturnType<VaultRepository['thumbCipher']>;
      provider: typeof drive;
      now: () => number;
    } => {
      clock += 1_000;
      const at = clock;
      return { cipher: repo.thumbCipher(), provider: drive, now: () => at };
    };
    // Both caches to their caps, through the paths a view and an add fill them by.
    for (let n = 0; n < 700; n++) {
      await saveIcon(
        { ...deps(), cipher: repo.iconCipher() },
        `host${n}.example`,
        picture(n, 1_200),
      );
    }
    for (let n = 0; n < 220; n++) await saveThumb(deps(), `seed-${n}`, picture(5_000 + n, 30_000));
    expect(await mock.storage.local.getBytesInUse(null)).toBeGreaterThan(8.9 * 1024 * 1024);

    const random = seededRandom(21);
    for (let from = 0; from < 6_000; from += 500) {
      await repo.apply(varied(500, random));
      await repo.flush();
      await saveBase(repo.cipher(), repo.items(), {
        lastSyncedRev: repo.header().vaultRev,
        providerId: 'drive',
        syncedAt: NOW,
        remoteHash: 'remote',
      });
      // A bookmark added with a picture, as an add on Drive captures one.
      await saveThumb(deps(), `added-${from}`, picture(from, 30_000));
    }
    await repo.lock();

    const opened = worker();
    await opened.unlock(PASSWORD);
    expect(opened.getAll()).toHaveLength(6_000);
    await opened.lock({ flush: false });
  }, 120_000);
});

/**
 * Pictures viewed after the twelve, standing in for a cache that fills the rest of a storage: the
 * room the caches are allowed is then most of it, as it is beside a real vault, rather than none.
 */
const BULK = Array.from({ length: 220 }, (_, n) => `bulk${n}`);

async function bulk(): Promise<void> {
  const lru = stored()[LOCAL_KEYS.thumbsLru] as Record<string, number>;
  await mock.storage.local.set({
    ...Object.fromEntries(BULK.map((id) => [thumbKey(id), 'y'.repeat(40_000)])),
    [LOCAL_KEYS.thumbsLru]: { ...lru, ...Object.fromEntries(BULK.map((id, n) => [id, NOW + n])) },
  });
}

describe('a save with no room left by the caches', () => {
  it('lands on the Drive tier, and what was added survives a lock', async () => {
    const repo = await cached('drive');
    await bulk();
    await fill(100);
    const before = stored();

    await add(repo, 50, 300);
    await expect(repo.flush()).resolves.toBeUndefined();
    await expect(
      saveBase(repo.cipher(), repo.items(), {
        lastSyncedRev: repo.header().vaultRev,
        providerId: 'drive',
        syncedAt: NOW,
        remoteHash: 'remote',
      }),
    ).resolves.toBeUndefined();

    // One more, saved by the lock itself: the edit that used to be dropped with the vault's memory.
    await add(repo, 350, 1);
    await repo.lock();

    const opened = worker();
    await expect(opened.unlock(PASSWORD)).resolves.toBeNull();
    expect(opened.getAll()).toHaveLength(351);
    expect(opened.getItem('b350')?.title).toMatch(/^Bookmark 350 /u);
    await opened.lock({ flush: false });

    // The pictures viewed longest ago made the room, and then the room the caches are allowed: the
    // newest, the icon and the filler stayed.
    const after = stored();
    const order = [...PICTURES, ...BULK];
    const gone = order.filter((id) => !(thumbKey(id) in after));
    expect(gone.length).toBeGreaterThan(PICTURES.length);
    expect(gone).toEqual(order.slice(0, gone.length));
    expect(after[thumbKey(BULK.at(-1)!)]).toBe(before[thumbKey(BULK.at(-1)!)]);
    const icon = Object.keys(before).find((key) => key.startsWith(LOCAL_KEYS.iconPrefix))!;
    expect(icon).toBe(iconKey(icon.slice(LOCAL_KEYS.iconPrefix.length)));
    expect(after[icon]).toBe(before[icon]);
    expect(after[FILLER]).toBe(before[FILLER]);
  }, 60_000);

  it('is refused as before on the Chrome tier, and nothing cached is removed', async () => {
    const repo = await cached('chrome');
    await fill(100);
    const cache = (): string[] =>
      Object.keys(stored()).filter(
        (key) => key.startsWith(LOCAL_KEYS.thumbPrefix) || key.startsWith(LOCAL_KEYS.iconPrefix),
      );
    const before = cache();

    await add(repo, 50, 300);
    await expect(repo.flush()).rejects.toThrow('quota exceeded');
    expect(cache()).toEqual(before);
    await repo.lock({ flush: false });
  }, 60_000);
});
