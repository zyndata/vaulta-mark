/**
 * The heavy tier's two copies (ARCHITECTURE §14.6), and the invariant underneath them.
 *
 * **INV-6 extended.** A thumbnail is vault content: it is a picture of a page the user vaulted, and
 * on a good day it is legible enough to read the headline off. So the assertion here is not "we
 * called seal" — it is that no stored value in `storage.local`, and nothing handed to the provider,
 * contains the magic bytes of any image format. That test fails if somebody ever writes the raw
 * bytes "just for the cache".
 *
 * The cipher is the real one from a real `VaultRepository`, because a stubbed one would prove
 * nothing about the thing being asserted.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import { toBase64Url, type Bytes } from '../../../src/crypto/codec.js';
import { sha256 } from '../../../src/crypto/hash.js';
import { generateDek, subkey } from '../../../src/crypto/keys.js';
import { sealBytes } from '../../../src/storage/codec.js';
import {
  LOCAL_KEYS,
  clearVault,
  listThumbIds,
  readThumb,
  readThumbsLru,
} from '../../../src/storage/local.js';
import {
  THUMB_CACHE_BYTES,
  dropThumbs,
  evictThumbs,
  hasHeavyTier,
  loadThumb,
  pictureStamp,
  saveThumb,
  touchThumb,
  writingPicture,
  type ThumbStoreDeps,
} from '../../../src/thumbs/store.js';
import type { SyncProvider } from '../../../src/sync/provider.js';
import { chromeTier, fakeDrive } from '../../helpers/provider.js';

const PASSWORD = 'a reasonably long master password';

let repo: VaultRepository;
let mock: ChromeMock;

function deps(provider: SyncProvider | null, now?: () => number): ThumbStoreDeps {
  return { cipher: repo.thumbCipher(), provider, ...(now === undefined ? {} : { now }) };
}

/** A plausible WebP: the RIFF header a sniffer looks for, then filler. */
function webp(bytes: number): Bytes {
  const out = new Uint8Array(bytes);
  out.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  for (let i = 12; i < bytes; i++) out[i] = i % 251;
  return out;
}

/** What a `thumb` record carries for these bytes: base64url SHA-256 of the plaintext (§3.2). */
async function digest(plain: Bytes): Promise<string> {
  return toBase64Url(await sha256(plain));
}

const MAGIC: readonly (readonly [string, readonly number[]])[] = [
  ['WebP (RIFF…WEBP)', [0x52, 0x49, 0x46, 0x46]],
  ['JPEG (FF D8 FF)', [0xff, 0xd8, 0xff]],
  ['PNG (89 50 4E 47)', [0x89, 0x50, 0x4e, 0x47]],
  ['GIF (GIF8)', [0x47, 0x49, 0x46, 0x38]],
];

/** Whether a run of bytes appears anywhere in a stored value's text. */
function containsMagic(text: string, magic: readonly number[]): boolean {
  const needle = String.fromCharCode(...magic);
  // The values are base64url, so a byte run cannot be searched for directly — decode first.
  const decoded = atob(text.replace(/-/gu, '+').replace(/_/gu, '/'));
  return decoded.includes(needle);
}

beforeAll(async () => {
  mock = installChromeMock();
  repo = new VaultRepository({ coalesceMs: 0 });
  await repo.create(PASSWORD);
});

/**
 * Only the thumbnails are cleared between tests.
 *
 * The vault — and therefore the repository holding `k_thumbs` — is created once: 600,000 PBKDF2
 * iterations is half a second, and every test here needs the *real* cipher rather than a stub,
 * because "the bytes are encrypted at rest" is the thing being asserted.
 */
beforeEach(async () => {
  const keys = Object.keys(await chrome.storage.local.get(null)).filter((key) =>
    key.startsWith(LOCAL_KEYS.thumbPrefix),
  );
  if (keys.length > 0) await chrome.storage.local.remove(keys);
  await chrome.storage.local.remove(LOCAL_KEYS.thumbsLru);
});

afterAll(() => {
  uninstallChromeMock();
});

describe('what reaches storage', () => {
  it('seals the bytes: no image magic appears in any stored value (INV-6)', async () => {
    const drive = fakeDrive();
    await saveThumb(deps(drive), 'item-a', webp(4_000));

    const stored = await chrome.storage.local.get(null);
    for (const [key, value] of Object.entries(stored)) {
      if (!key.startsWith(LOCAL_KEYS.thumbPrefix)) continue;
      expect(typeof value).toBe('string');
      for (const [label, magic] of MAGIC) {
        expect(containsMagic(value as string, magic), `${key} leaked ${label}`).toBe(false);
      }
    }
  });

  it('sends the provider the same ciphertext, never the picture', async () => {
    const drive = fakeDrive();
    await saveThumb(deps(drive), 'item-a', webp(4_000));

    const pushed = drive.thumbs.get('item-a');
    expect(pushed).toBeDefined();
    const local = await readThumb('item-a');
    expect(local).toEqual(pushed);
    // The envelope's version byte, not RIFF.
    expect(pushed?.[0]).toBe(0x02);
  });

  it('reports the sealed size, which is what ThumbMeta.bytes is for', async () => {
    const plain = webp(4_000);
    const { sealedBytes } = await saveThumb(deps(fakeDrive()), 'item-a', plain);
    expect(sealedBytes).toBeGreaterThan(plain.length);
    expect(sealedBytes).toBe((await readThumb('item-a'))?.length);
  });

  it('round-trips through the real cipher', async () => {
    const plain = webp(1_234);
    await saveThumb(deps(fakeDrive()), 'item-a', plain);
    const loaded = await loadThumb(deps(fakeDrive()), 'item-a');
    expect(loaded.state).toBe('ready');
    expect(loaded.bytes).toEqual(plain);
  });

  it('will not open one item’s thumbnail as another’s — the AAD binds the id', async () => {
    await saveThumb(deps(fakeDrive()), 'item-a', webp(500));
    const sealed = await readThumb('item-a');
    await chrome.storage.local.set({ [`${LOCAL_KEYS.thumbPrefix}item-b`]: 'x' });
    expect(sealed).not.toBeNull();
    await expect(repo.thumbCipher().open('item-b', sealed!)).rejects.toThrow();
  });
});

describe('the Chrome tier', () => {
  it('never asks the provider for anything', async () => {
    const provider = chromeTier();
    expect(hasHeavyTier(provider)).toBe(false);
    // Every thumbnail method on this provider rejects, so a call would surface as a failed test.
    await saveThumb(deps(provider), 'item-a', webp(800));
    await dropThumbs(deps(provider), ['item-a']);
    expect(await readThumb('item-a')).toBeNull();
  });

  it('drops a cached picture the record does not name, and answers `remote`', async () => {
    // Pictures kept on this computer only: the record came from another one, whose picture this
    // computer cannot have. Its own older one is a picture of what the page used to show.
    await saveThumb(deps(chromeTier()), 'item-a', webp(800));

    const loaded = await loadThumb(deps(chromeTier()), 'item-a', await digest(webp(1_000)));

    expect(loaded).toEqual({ state: 'remote', bytes: null });
    expect(await readThumb('item-a')).toBeNull();
  });

  it('reports a missing picture as `remote` rather than pretending it is gone', async () => {
    // Authored on a Drive machine, viewed here: the item has `thumb` metadata, this device has no
    // bytes and no way to get them. The row degrades to favicon and title (§14.5).
    const loaded = await loadThumb(deps(chromeTier()), 'never-cached');
    expect(loaded).toEqual({ state: 'remote', bytes: null });
  });
});

describe('the Drive tier', () => {
  it('fetches on a cache miss and keeps what it fetched', async () => {
    const drive = fakeDrive();
    await saveThumb(deps(drive), 'item-a', webp(900));
    await chrome.storage.local.remove(`${LOCAL_KEYS.thumbPrefix}item-a`);

    const loaded = await loadThumb(deps(drive), 'item-a');
    expect(loaded.state).toBe('ready');
    expect(await readThumb('item-a')).not.toBeNull();
  });

  it('answers `remote` when the backend cannot be reached, without throwing', async () => {
    const drive = fakeDrive();
    await saveThumb(deps(drive), 'item-a', webp(900));
    await chrome.storage.local.remove(`${LOCAL_KEYS.thumbPrefix}item-a`);

    const offline: SyncProvider = {
      ...drive,
      getThumb: () => Promise.reject(new Error('offline')),
    };
    expect(await loadThumb(deps(offline), 'item-a')).toEqual({ state: 'remote', bytes: null });
  });

  it('answers `none` when the backend has nothing and no record names a picture', async () => {
    expect(await loadThumb(deps(fakeDrive()), 'unknown')).toEqual({ state: 'none', bytes: null });
  });

  it('drops a locally cached value it cannot open, and refills it from the provider', async () => {
    const drive = fakeDrive();
    await saveThumb(deps(drive), 'item-a', webp(900));
    // Somebody else's ciphertext, or a damaged value.
    await chrome.storage.local.set({ [`${LOCAL_KEYS.thumbPrefix}item-a`]: 'AgAAAAAAAAAAAAAAAA' });

    const loaded = await loadThumb(deps(drive), 'item-a');
    expect(loaded.state).toBe('ready');
  });

  it('deletes both copies', async () => {
    const drive = fakeDrive();
    await saveThumb(deps(drive), 'item-a', webp(900));
    await dropThumbs(deps(drive), ['item-a']);

    expect(await readThumb('item-a')).toBeNull();
    expect(drive.deletedThumbs).toEqual(['item-a']);
    expect(drive.thumbs.has('item-a')).toBe(false);
  });

  it('still deletes locally when the provider refuses', async () => {
    const drive = fakeDrive();
    await saveThumb(deps(drive), 'item-a', webp(900));
    const stubborn: SyncProvider = {
      ...drive,
      deleteThumb: () => Promise.reject(new Error('offline')),
    };
    await dropThumbs(deps(stubborn), ['item-a']);
    expect(await readThumb('item-a')).toBeNull();
  });

  /*
   * The record and the bytes travel separately, and a refresh or an address edit elsewhere moves the
   * record while this computer's cache still holds the old picture (§14.6). The record's digest is
   * what tells them apart.
   */
  it('replaces a cached picture the record no longer names with the one Drive has', async () => {
    const drive = fakeDrive();
    const older = webp(900);
    const newer = webp(1_100);
    await saveThumb(deps(drive), 'item-a', older);
    const cachedOlder = await readThumb('item-a');
    await saveThumb(deps(drive), 'item-a', newer);
    // This computer's cache still holds what it saw before the refresh on the other one.
    await chrome.storage.local.set({
      [`${LOCAL_KEYS.thumbPrefix}item-a`]: toBase64Url(cachedOlder!),
    });

    const loaded = await loadThumb(deps(drive), 'item-a', await digest(newer));

    expect(loaded).toEqual({ state: 'ready', bytes: newer });
    expect(await readThumb('item-a')).toEqual(drive.thumbs.get('item-a'));
  });

  it('serves a cached picture the record names without asking the provider', async () => {
    const drive = fakeDrive();
    const plain = webp(900);
    await saveThumb(deps(drive), 'item-a', plain);

    expect(await loadThumb(deps(drive), 'item-a', await digest(plain))).toEqual({
      state: 'ready',
      bytes: plain,
    });
    expect(drive.reads).toEqual([]);
  });

  it('answers `remote`, and caches nothing, when Drive has not caught up with the record', async () => {
    // The push comes after the record (§14.1) and a failed one is swallowed, so Drive may still hold
    // the picture before. Caching it would settle on the wrong one; `remote` asks again next view.
    const drive = fakeDrive();
    await saveThumb(deps(drive), 'item-a', webp(900));
    await chrome.storage.local.remove(`${LOCAL_KEYS.thumbPrefix}item-a`);

    const loaded = await loadThumb(deps(drive), 'item-a', await digest(webp(1_100)));

    expect(loaded).toEqual({ state: 'remote', bytes: null });
    expect(await readThumb('item-a')).toBeNull();
  });

  it('answers `remote` for a first picture Drive never received, because the record names it', async () => {
    // A first capture whose push failed leaves Drive no file at all. The record still names a
    // picture, and `none` left the card silent about it: the page's words alone, or "no preview"
    // beside the row's eye on a page with no words (§14.1, §14.5).
    const drive = fakeDrive();
    const unreachable: SyncProvider = {
      ...drive,
      putThumb: () => Promise.reject(new Error('offline')),
    };
    const plain = webp(900);
    expect((await saveThumb(deps(unreachable), 'item-a', plain)).pushed).toBe(false);
    // Another computer: the record arrived, the bytes did not.
    await chrome.storage.local.remove(`${LOCAL_KEYS.thumbPrefix}item-a`);

    const loaded = await loadThumb(deps(drive), 'item-a', await digest(plain));

    expect(loaded).toEqual({ state: 'remote', bytes: null });
    expect(drive.reads).toEqual(['thumb:item-a']);
  });

  it('asks Drive again at the next view, and shows a picture whose push landed since', async () => {
    // A push not run yet looks like a failed one from another computer (§14.1). `remote` must not
    // be remembered as an answer: the view after the push lands fetches, shows and keeps it.
    const drive = fakeDrive();
    const plain = webp(900);
    const deferred: (() => Promise<void>)[] = [];
    await saveThumb(deps(drive), 'item-a', plain, (upload) => deferred.push(upload));
    await chrome.storage.local.remove(`${LOCAL_KEYS.thumbPrefix}item-a`);
    const expected = await digest(plain);

    expect(await loadThumb(deps(drive), 'item-a', expected)).toEqual({
      state: 'remote',
      bytes: null,
    });
    for (const upload of deferred) await upload();
    expect(await loadThumb(deps(drive), 'item-a', expected)).toEqual({
      state: 'ready',
      bytes: plain,
    });
    expect(drive.reads).toEqual(['thumb:item-a', 'thumb:item-a']);
    expect(await readThumb('item-a')).toEqual(drive.thumbs.get('item-a'));
  });

  it.each([
    ['damaged', () => Promise.resolve(new Uint8Array([0x02, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]))],
    [
      'sealed by another vault',
      async () => await sealBytes(await subkey(generateDek(), 'thumbs'), 'thumb', 'item-a', webp(900)),
    ],
  ] as const)('answers `remote` for a Drive file that is %s, because the record names a picture', async (_, file) => {
    // What a missing file answers, for the same reason: `none` said there was no preview, or said
    // nothing of one, beside the eye that said there was (§14.5). What Drive holds is not the picture.
    const drive = fakeDrive();
    drive.thumbs.set('item-a', await file());
    const plain = webp(900);
    const expected = await digest(plain);

    expect(await loadThumb(deps(drive), 'item-a', expected)).toEqual({ state: 'remote', bytes: null });
    expect(await readThumb('item-a')).toBeNull();
    // With no record to name one, there is still none.
    expect(await loadThumb(deps(drive), 'item-a')).toEqual({ state: 'none', bytes: null });

    // Captured again, the file is replaced, and a computer without the bytes shows it.
    await saveThumb(deps(drive), 'item-a', plain);
    await chrome.storage.local.remove(`${LOCAL_KEYS.thumbPrefix}item-a`);
    expect(await loadThumb(deps(drive), 'item-a', expected)).toEqual({ state: 'ready', bytes: plain });
  });

  it('keeps the picture when the push fails, rather than throwing the capture away', async () => {
    const drive = fakeDrive();
    const unreachable: SyncProvider = {
      ...drive,
      putThumb: () => Promise.reject(new Error('offline')),
    };
    const result = await saveThumb(deps(unreachable), 'item-a', webp(900));
    expect(result.pushed).toBe(false);
    expect(await readThumb('item-a')).not.toBeNull();
  });
});

/*
 * A capture writes the picture before its record, and a view reads the record before the cache. A
 * view that a capture's write overlapped cannot tell a stale picture from the one a newer record is
 * about to name, so it leaves the cache as it found it and the next view decides (§14.6).
 */
describe('a view that a capture’s write overlapped', () => {
  it('drops nothing when a write started after the record was read, or was under way then', async () => {
    await saveThumb(deps(chromeTier()), 'item-a', webp(800));
    const other = await digest(webp(1_000));

    const before = pictureStamp();
    const started = writingPicture();
    const during = pictureStamp();
    try {
      expect(await loadThumb(deps(chromeTier()), 'item-a', other, before)).toEqual({
        state: 'remote',
        bytes: null,
      });
      expect(await loadThumb(deps(chromeTier()), 'item-a', other, during)).toEqual({
        state: 'remote',
        bytes: null,
      });
    } finally {
      started();
    }
    // Finished, but after either view read its record: the cache may hold what a newer one names.
    await loadThumb(deps(chromeTier()), 'item-a', other, before);
    await loadThumb(deps(chromeTier()), 'item-a', other, during);
    expect(await readThumb('item-a')).not.toBeNull();

    // A view that read its record with nothing under way, and saw nothing start, drops it.
    await loadThumb(deps(chromeTier()), 'item-a', other);
    expect(await readThumb('item-a')).toBeNull();
  });

  it('answers with a fetched picture its record names, and caches nothing, while a write is under way', async () => {
    const drive = fakeDrive();
    const plain = webp(900);
    await saveThumb(deps(drive), 'item-a', plain);
    await chrome.storage.local.remove(`${LOCAL_KEYS.thumbPrefix}item-a`);

    const started = writingPicture();
    try {
      expect(await loadThumb(deps(drive), 'item-a', await digest(plain))).toEqual({
        state: 'ready',
        bytes: plain,
      });
    } finally {
      started();
    }
    expect(await readThumb('item-a')).toBeNull();
  });
});

/*
 * The bytes Drive serves are the picture; the cache write after them is for the next view (§14.6).
 * A `storage.local` that will not keep them — full, most likely after a repair short of room — must
 * not cost this view its picture.
 */
describe('a picture Drive serves that this computer cannot keep', () => {
  /** Refuse every `set` that touches a key `refuse` picks, with `message`; the rest land. */
  async function refusing<T>(
    refuse: (key: string) => boolean,
    message: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const area = mock.storage.local;
    const { set } = area;
    area.set = (items) =>
      Object.keys(items).some(refuse) ? Promise.reject(new Error(message)) : set(items);
    try {
      return await run();
    } finally {
      area.set = set;
    }
  }

  it.each(['QUOTA_BYTES quota exceeded', 'IO error: database is locked'])(
    'is shown all the same, and not kept: %s',
    async (message) => {
      const drive = fakeDrive();
      const plain = webp(900);
      await saveThumb(deps(drive), 'item-a', plain);
      await chrome.storage.local.remove(`${LOCAL_KEYS.thumbPrefix}item-a`);

      const loaded = await refusing(
        (key) => key.startsWith(LOCAL_KEYS.thumbPrefix),
        message,
        () => loadThumb(deps(drive), 'item-a', undefined),
      );

      expect(loaded).toEqual({ state: 'ready', bytes: plain });
      expect(await readThumb('item-a')).toBeNull();
    },
  );

  it('is shown when the view cannot write down that it was viewed, on a hit and on a miss', async () => {
    const drive = fakeDrive();
    const plain = webp(900);
    await saveThumb(deps(drive), 'item-a', plain);
    const lru = (key: string): boolean => key === LOCAL_KEYS.thumbsLru;

    expect(
      await refusing(lru, 'QUOTA_BYTES quota exceeded', () => loadThumb(deps(drive), 'item-a')),
    ).toEqual({ state: 'ready', bytes: plain });

    await chrome.storage.local.remove(`${LOCAL_KEYS.thumbPrefix}item-a`);
    expect(
      await refusing(lru, 'QUOTA_BYTES quota exceeded', () => loadThumb(deps(drive), 'item-a')),
    ).toEqual({ state: 'ready', bytes: plain });
  });

  it('leaves room for the next view after a refusal for room', async () => {
    // Pictures cached under the old caps, and a vault filling the rest, as a repair that took just
    // enough leaves it: the write that brings a picture back is refused, and the caches are fitted
    // to the room the vault leaves them all the same.
    const drive = fakeDrive();
    const plain = webp(900);
    await saveThumb(deps(drive), 'item-a', plain);
    await chrome.storage.local.remove(`${LOCAL_KEYS.thumbPrefix}item-a`);
    const old = Array.from({ length: 10 }, (_, n) => `old-${n + 1}`);
    await chrome.storage.local.set({
      ...Object.fromEntries(
        old.map((id) => [`${LOCAL_KEYS.thumbPrefix}${id}`, 'x'.repeat(450_000)]),
      ),
      [LOCAL_KEYS.thumbsLru]: Object.fromEntries(old.map((id, n) => [id, n + 1])),
    });
    const filler = 'other.vault';
    const used = await chrome.storage.local.getBytesInUse(null);
    await chrome.storage.local.set({
      [filler]: 'x'.repeat(chrome.storage.local.QUOTA_BYTES - used - filler.length - 2 - 100),
    });
    try {
      expect(await loadThumb(deps(drive), 'item-a')).toEqual({ state: 'ready', bytes: plain });
      expect(await readThumb('item-a')).toBeNull();
      expect(await readThumb('old-1')).toBeNull();
      expect(await readThumb('old-10')).not.toBeNull();

      expect(await loadThumb(deps(drive), 'item-a')).toEqual({ state: 'ready', bytes: plain });
      expect(await readThumb('item-a')).not.toBeNull();
    } finally {
      await chrome.storage.local.remove(filler);
    }
  });
});

describe('the LRU cap', () => {
  it('evicts least-recently-viewed first, and only past the cap', async () => {
    const drive = fakeDrive();
    let clock = 1_000;
    const store = deps(drive, () => clock);

    // Three pictures, viewed in a known order.
    for (const id of ['old', 'middle', 'fresh']) {
      clock += 1_000;
      await saveThumb(store, id, webp(2_000));
    }
    expect((await listThumbIds()).sort()).toEqual(['fresh', 'middle', 'old']);

    // A cap that leaves room for roughly one of them.
    const evicted = await evictThumbs(4_000);
    expect(evicted).toContain('old');
    expect(evicted).not.toContain('fresh');
    expect(await readThumb('fresh')).not.toBeNull();
  });

  it('does nothing while the cache is inside the cap', async () => {
    await saveThumb(deps(fakeDrive()), 'item-a', webp(2_000));
    expect(await evictThumbs(THUMB_CACHE_BYTES)).toEqual([]);
    expect(await readThumb('item-a')).not.toBeNull();
  });

  it('evicts a thumbnail nobody has ever viewed before one that was viewed', async () => {
    const drive = fakeDrive();
    let clock = 5_000;
    await saveThumb(deps(drive, () => clock), 'viewed', webp(2_000));
    clock += 1_000;
    await saveThumb(deps(drive, () => clock), 'orphan', webp(2_000));
    // A write interrupted between the bytes and the LRU entry leaves exactly this shape.
    const lru = await readThumbsLru();
    Reflect.deleteProperty(lru, 'orphan');
    await chrome.storage.local.set({ [LOCAL_KEYS.thumbsLru]: lru });

    expect(await evictThumbs(3_000)).toEqual(['orphan']);
  });

  it('a view moves an item to the back of the queue', async () => {
    const drive = fakeDrive();
    let clock = 10_000;
    const store = deps(drive, () => clock);
    await saveThumb(store, 'a', webp(2_000));
    clock += 1_000;
    await saveThumb(store, 'b', webp(2_000));

    clock += 1_000;
    await touchThumb(store, 'a');

    expect(await evictThumbs(3_000)).toEqual(['b']);
  });

  it('forgets an evicted item’s LRU entry, so the record cannot grow without bound', async () => {
    const drive = fakeDrive();
    let clock = 20_000;
    await saveThumb(deps(drive, () => clock), 'a', webp(2_000));
    clock += 1_000;
    await saveThumb(deps(drive, () => clock), 'b', webp(2_000));

    await evictThumbs(3_000);
    expect(Object.keys(await readThumbsLru())).toEqual(['b']);
  });

  it('leaves the provider’s copy alone — Drive is the system of record', async () => {
    const drive = fakeDrive();
    await saveThumb(deps(drive), 'a', webp(2_000));
    await evictThumbs(100);
    expect(await readThumb('a')).toBeNull();
    expect(drive.thumbs.has('a')).toBe(true);
    expect(drive.deletedThumbs).toEqual([]);
  });
});

/*
 * A picture sealed for a vault that is erased before it is written (ARCHITECTURE §5.1). The cipher
 * is lent with its key, which outlives the lock a destroy makes, so a capture still sealing or a
 * Drive download still arriving while the erase ran wrote the sealed picture and its LRU entry back
 * onto a profile just told it held no vault.
 */
describe('an erase of the vault', () => {
  /** A promise and the function that settles it. */
  function gate(): { readonly passed: Promise<void>; readonly open: () => void } {
    let open: () => void = () => undefined;
    const passed = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { passed, open };
  }

  /** What is left of the vault after `run`, which erases it; the shared one is put back after. */
  async function leftAfter(run: () => Promise<void>): Promise<string[]> {
    const vault = await chrome.storage.local.get(null);
    try {
      await run();
      return Object.keys(await chrome.storage.local.get(null)).filter((key) => key.startsWith('vm.'));
    } finally {
      await chrome.storage.local.set(vault);
    }
  }

  it('does not write a picture sealed before the erase, nor its LRU entry', async () => {
    const lent = repo.thumbCipher();
    const sealing = gate();
    const cipher = {
      ...lent,
      seal: async (itemId: string, bytes: Bytes): Promise<Bytes> => {
        const sealed = await lent.seal(itemId, bytes);
        await sealing.passed;
        return sealed;
      },
    };

    const left = await leftAfter(async () => {
      const saving = saveThumb({ cipher, provider: null }, 'item-a', webp(2_000));
      await clearVault();
      sealing.open();
      await saving;
    });

    expect(left).toEqual([]);
  });

  it('does not keep a picture whose download from Drive arrived after the erase', async () => {
    const drive = fakeDrive();
    await saveThumb(deps(drive), 'item-a', webp(2_000));
    await chrome.storage.local.remove([`${LOCAL_KEYS.thumbPrefix}item-a`, LOCAL_KEYS.thumbsLru]);
    const arriving = gate();
    const slow: SyncProvider = {
      ...drive,
      getThumb: async (itemId) => {
        await arriving.passed;
        return await drive.getThumb(itemId);
      },
    };

    const left = await leftAfter(async () => {
      const loading = loadThumb(deps(slow), 'item-a');
      await clearVault();
      arriving.open();
      await loading;
    });

    expect(left).toEqual([]);
  });
});
