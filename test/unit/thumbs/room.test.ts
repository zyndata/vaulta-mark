/**
 * The room the vault leaves the picture and icon caches (ARCHITECTURE §5.1, *The caches give way to
 * the vault*).
 *
 * The 8 MB and 1 MB caps are ceilings. Together the two caches keep no more than `QUOTA_BYTES` less
 * half again of everything else stored and 256 KB, so a vault that grows between two cache writes
 * still has room to be saved. A filler key stands in for a large vault here: what matters to the room
 * is how many bytes are not cache, not what they are. The writes are the real save paths, sealed with
 * a real repository's keys, and the eviction is the real one.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Bytes } from '../../../src/crypto/codec.js';
import { CACHE_HEADROOM, LOCAL_KEYS } from '../../../src/storage/local.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import { ICON_CACHE_BYTES, saveIcon } from '../../../src/thumbs/favicons.js';
import { THUMB_CACHE_BYTES, saveThumb, type ThumbStoreDeps } from '../../../src/thumbs/store.js';
import { fakeDrive } from '../../helpers/provider.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';
const VAULT = 'other.vault';

let mock: ChromeMock;
let repo: VaultRepository;
let clock = 1_000;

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

function deps(): ThumbStoreDeps {
  clock += 1_000;
  const at = clock;
  return { cipher: repo.thumbCipher(), provider: fakeDrive(), now: () => at };
}

async function savePicture(id: string, size = 30_000): Promise<void> {
  await saveThumb(deps(), id, picture(id.length * 7 + id.charCodeAt(id.length - 1), size));
}

async function saveHostIcon(host: string, size = 2_000): Promise<string> {
  clock += 1_000;
  const at = clock;
  const { name } = await saveIcon(
    { cipher: repo.iconCipher(), provider: fakeDrive(), now: () => at },
    host,
    picture(host.length * 13 + host.charCodeAt(0), size),
  );
  return name;
}

/** Every key a cache holds, by its prefix. */
function cached(prefix: string): string[] {
  return Object.keys(mock.storage.local.snapshot())
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
}

async function bytesOf(prefixes: readonly string[]): Promise<number> {
  const keys = Object.keys(mock.storage.local.snapshot()).filter((key) =>
    prefixes.some((prefix) => key.startsWith(prefix)),
  );
  return keys.length === 0 ? 0 : await mock.storage.local.getBytesInUse(keys);
}

/** `QUOTA_BYTES − 1.5 × other − 256 KB`, measured as §5.1 measures it. */
async function room(): Promise<number> {
  const caches = await bytesOf([LOCAL_KEYS.thumbPrefix, LOCAL_KEYS.iconPrefix]);
  const other = (await mock.storage.local.getBytesInUse(null)) - caches;
  return mock.storage.local.QUOTA_BYTES - 1.5 * other - CACHE_HEADROOM;
}

beforeAll(async () => {
  mock = installChromeMock();
  repo = new VaultRepository({ coalesceMs: 0 });
  await repo.create(PASSWORD);
});

beforeEach(async () => {
  const keys = Object.keys(mock.storage.local.snapshot()).filter(
    (key) =>
      key.startsWith(LOCAL_KEYS.thumbPrefix) ||
      key.startsWith(LOCAL_KEYS.iconPrefix) ||
      key === LOCAL_KEYS.thumbsLru ||
      key === LOCAL_KEYS.iconsLru ||
      key === VAULT,
  );
  if (keys.length > 0) await mock.storage.local.remove(keys);
});

afterAll(() => {
  uninstallChromeMock();
});

describe('the room the vault leaves the caches (§5.1)', () => {
  it('changes nothing while the vault is small: the caps are the smaller numbers', async () => {
    expect(await room()).toBeGreaterThan(THUMB_CACHE_BYTES + ICON_CACHE_BYTES);
    for (const id of ['a', 'b', 'c']) await savePicture(id);
    await saveHostIcon('one.example');
    expect(cached(LOCAL_KEYS.thumbPrefix).sort()).toEqual(['a', 'b', 'c']);
    expect(cached(LOCAL_KEYS.iconPrefix)).toHaveLength(1);
  });

  it('keeps the pictures within the room a large vault leaves, oldest viewed first', async () => {
    await mock.storage.local.set({ [VAULT]: 'x'.repeat(6_000_000) });
    const ids = Array.from({ length: 40 }, (_, n) => `p${String(n).padStart(2, '0')}`);
    for (const id of ids) await savePicture(id);

    const kept = cached(LOCAL_KEYS.thumbPrefix).sort();
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(ids.length);
    // The newest, in an unbroken run: each write evicted the ones viewed longest ago.
    expect(kept).toEqual(ids.slice(ids.length - kept.length));
    expect(await bytesOf([LOCAL_KEYS.thumbPrefix])).toBeLessThanOrEqual(await room());
    // What is left free is the vault's: half again of it and 256 KB, less what one write overshoots.
    const free = mock.storage.local.QUOTA_BYTES - (await mock.storage.local.getBytesInUse(null));
    const other =
      (await mock.storage.local.getBytesInUse(null)) - (await bytesOf([LOCAL_KEYS.thumbPrefix]));
    expect(free).toBeGreaterThanOrEqual(0.5 * other + CACHE_HEADROOM);
  });

  it('lets icons push pictures out, and never pictures icons', async () => {
    await mock.storage.local.set({ [VAULT]: 'x'.repeat(6_000_000) });
    for (let n = 0; n < 40; n++) await savePicture(`p${String(n).padStart(2, '0')}`);
    const pictures = cached(LOCAL_KEYS.thumbPrefix).length;

    const icons: string[] = [];
    for (let n = 0; n < 30; n++) icons.push(await saveHostIcon(`host-${n}.example`, 3_000));
    // Every icon kept, and the pictures made the room for them.
    expect(cached(LOCAL_KEYS.iconPrefix).sort()).toEqual([...icons].sort());
    expect(cached(LOCAL_KEYS.thumbPrefix).length).toBeLessThan(pictures);
    expect(await bytesOf([LOCAL_KEYS.thumbPrefix, LOCAL_KEYS.iconPrefix])).toBeLessThanOrEqual(
      await room(),
    );

    // A picture written after them evicts pictures, not the icons shown before it.
    await savePicture('later');
    expect(cached(LOCAL_KEYS.iconPrefix).sort()).toEqual([...icons].sort());
    expect(cached(LOCAL_KEYS.thumbPrefix)).toContain('later');
  });

  it('holds the icons to the room as well, when it is smaller than they are', async () => {
    const icons: string[] = [];
    for (let n = 0; n < 20; n++) icons.push(await saveHostIcon(`host-${n}.example`, 3_000));
    // The vault has grown since, by more than the room the icons were measured against.
    const used = await mock.storage.local.getBytesInUse(null);
    const iconBytes = await bytesOf([LOCAL_KEYS.iconPrefix]);
    const vault = Math.floor(
      (mock.storage.local.QUOTA_BYTES - CACHE_HEADROOM - iconBytes / 2) / 1.5 - (used - iconBytes),
    );
    await mock.storage.local.set({ [VAULT]: 'x'.repeat(vault) });

    await saveHostIcon('newest.example', 3_000);

    const kept = cached(LOCAL_KEYS.iconPrefix);
    expect(kept.length).toBeGreaterThan(0);
    expect(icons.slice(0, 5).some((name) => kept.includes(name))).toBe(false);
    expect(await bytesOf([LOCAL_KEYS.iconPrefix])).toBeLessThanOrEqual(await room());
  });

  it('keeps the caps alone when Chrome names no quota', async () => {
    await mock.storage.local.set({ [VAULT]: 'x'.repeat(6_000_000) });
    Object.defineProperty(mock.storage.local, 'QUOTA_BYTES', {
      value: undefined,
      configurable: true,
    });
    try {
      for (let n = 0; n < 30; n++) await savePicture(`p${n}`);
    } finally {
      Reflect.deleteProperty(mock.storage.local, 'QUOTA_BYTES');
    }
    expect(mock.storage.local.QUOTA_BYTES).toBe(10_485_760);
    expect(cached(LOCAL_KEYS.thumbPrefix)).toHaveLength(30);
  });
});

describe('a capture refused for room (§5.1, §14.6)', () => {
  /**
   * Pictures far over the room a three-megabyte vault leaves them, filling `storage.local` to its
   * last `free` bytes: the vault grew with nothing captured or viewed since, so nothing measured the
   * room. Answers their ids, viewed in that order.
   */
  async function overfull(free: number): Promise<string[]> {
    const area = mock.storage.local;
    await area.set({ [VAULT]: 'x'.repeat(3_000_000) });
    const old: string[] = [];
    while (area.QUOTA_BYTES - (await area.getBytesInUse(null)) > 60_000) {
      const id = `old${String(old.length).padStart(3, '0')}`;
      old.push(id);
      await area.set({ [`${LOCAL_KEYS.thumbPrefix}${id}`]: 'y'.repeat(40_000) });
    }
    await area.set({ [LOCAL_KEYS.thumbsLru]: Object.fromEntries(old.map((id, n) => [id, n])) });
    const left = area.QUOTA_BYTES - (await area.getBytesInUse(null));
    await area.set({ [VAULT]: 'x'.repeat(3_000_000 + left - free) });
    return old;
  }

  it('keeps the picture once the caches are within their room, and pushes it', async () => {
    const old = await overfull(10_000);
    const drive = fakeDrive();

    const saved = await saveThumb(
      { cipher: repo.thumbCipher(), provider: drive, now: () => clock },
      'added',
      picture(77, 28_000),
    );

    expect(saved.pushed).toBe(true);
    expect(drive.thumbs.has('added')).toBe(true);
    const kept = cached(LOCAL_KEYS.thumbPrefix);
    expect(kept).toContain('added');
    // The ones viewed longest ago made the room, in an unbroken run.
    const gone = old.filter((id) => !kept.includes(id));
    expect(gone.length).toBeGreaterThan(0);
    expect(gone).toEqual(old.slice(0, gone.length));
    expect(await bytesOf([LOCAL_KEYS.thumbPrefix, LOCAL_KEYS.iconPrefix])).toBeLessThanOrEqual(
      await room(),
    );
  });

  it("keeps a site's icon the same way", async () => {
    await overfull(500);
    const drive = fakeDrive();

    const saved = await saveIcon(
      { cipher: repo.iconCipher(), provider: drive, now: () => clock },
      'added.example',
      picture(78, 2_000),
    );

    expect(saved.pushed).toBe(true);
    expect(drive.icons.has(saved.name)).toBe(true);
    expect(cached(LOCAL_KEYS.iconPrefix)).toEqual([saved.name]);
  });

  it('keeps a picture on the Chrome tier too, where the pass runs as well', async () => {
    await overfull(10_000);
    await saveThumb({ cipher: repo.thumbCipher(), provider: null }, 'local', picture(79, 28_000));
    expect(cached(LOCAL_KEYS.thumbPrefix)).toContain('local');
  });

  it('fails as before when the caches hold nothing to give', async () => {
    const area = mock.storage.local;
    const used = await area.getBytesInUse(null);
    await area.set({ [VAULT]: 'x'.repeat(area.QUOTA_BYTES - used - VAULT.length - 2 - 10_000) });
    await expect(
      saveThumb(
        { cipher: repo.thumbCipher(), provider: fakeDrive() },
        'added',
        picture(80, 28_000),
      ),
    ).rejects.toThrow('quota exceeded');
    expect(cached(LOCAL_KEYS.thumbPrefix)).toEqual([]);
  });

  it('removes nothing for a failure that is not about room', async () => {
    const old = await overfull(10_000);
    const area = mock.storage.local;
    const { set } = area;
    area.set = () => Promise.reject(new Error('IO error: database is locked'));
    try {
      await expect(
        saveThumb({ cipher: repo.thumbCipher(), provider: fakeDrive() }, 'added', picture(81, 9)),
      ).rejects.toThrow('IO error');
    } finally {
      area.set = set;
    }
    expect(cached(LOCAL_KEYS.thumbPrefix).sort()).toEqual(old);
  });
});
