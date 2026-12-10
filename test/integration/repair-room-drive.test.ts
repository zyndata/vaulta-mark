/**
 * A repair at unlock short of room, on the Drive tier, end to end (ARCHITECTURE §5.4.2).
 *
 * Real repository, real heavy-tier stores, the real Drive provider against an in-process Drive: the
 * pictures and the icon are captured and pushed the way an add pushes them. The vault is then torn
 * by 1.2.3's three-call flush, `storage.local` filled to its last hundred bytes, and unlocked with
 * the password: the repair has to make its own room, take no more than it needs, and what it removed
 * has to come back from Drive when it is next looked at.
 *
 * The first case is the one the room exists for: a vault 1.2.3 tore. 1.2.3 recorded nothing of what
 * Drive accepted, and the vault stays shut until it is repaired, so the records of what Drive holds
 * are empty at that unlock — they are removed here after the pushes, as 1.2.3 leaves them.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Bytes } from '../../src/crypto/codec.js';
import {
  LOCAL_KEYS,
  REPAIR_ROOM_MARGIN,
  clearOnDrive,
  iconKey,
  thumbKey,
} from '../../src/storage/local.js';
import { VaultRepository } from '../../src/storage/repo.js';
import { DriveApi } from '../../src/sync/drive/api.js';
import { DriveAuth } from '../../src/sync/drive/auth.js';
import { DriveSyncProvider } from '../../src/sync/drive/provider.js';
import { loadIcon, saveIcon } from '../../src/thumbs/favicons.js';
import { loadThumb, saveThumb } from '../../src/thumbs/store.js';
import { withOldFlush } from '../helpers/old-flush.js';
import { notedNames, notesOf } from '../helpers/on-drive.js';
import {
  installChromeMock,
  itemBytes,
  uninstallChromeMock,
  type ChromeMock,
} from '../mocks/chrome.js';
import { DriveMock } from '../mocks/drive.js';

const PASSWORD = 'a reasonably long master password';
const NOW = 1_800_000_000_000;
const HOST = 'example.org';
const FILLER = 'other.filler';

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

function downloads(): number {
  return drive.requests.filter((request) => request.url.includes('alt=media')).length;
}

interface Cached {
  readonly repo: VaultRepository;
  readonly pictures: ReadonlyMap<string, Bytes>;
  readonly iconBytes: Bytes;
  readonly iconName: string;
}

/**
 * A vault on Drive with six pictures and an icon, each viewed at its own time in the order `ids`
 * names them. `unpushed` is captured while Drive is out of reach: its push fails, as an add's may.
 */
async function cache(ids: readonly string[], unpushed: string): Promise<Cached> {
  const repo = worker();
  await repo.create(PASSWORD);
  await repo.apply(
    ids.map((id) => ({
      kind: 'add' as const,
      input: { type: 'bookmark' as const, id, url: `https://${HOST}/${id}`, title: id },
    })),
  );
  await repo.flush();
  await mock.storage.local.set({ [LOCAL_KEYS.settings]: { providerId: 'drive' } });
  const pictures = new Map(ids.map((id, n) => [id, picture(n + 1, 30_000)]));
  let viewed = NOW - 1_000_000;
  for (const id of ids) {
    viewed += 1_000;
    const at = viewed;
    const deps = { cipher: repo.thumbCipher(), provider: provider(id === unpushed), now: () => at };
    await expect(saveThumb(deps, id, pictures.get(id)!), id).resolves.toMatchObject({
      pushed: id !== unpushed,
    });
  }
  const iconBytes = picture(99, 1_200);
  const { name } = await saveIcon(
    { cipher: repo.iconCipher(), provider: provider(), now: () => NOW - 2_000_000 },
    HOST,
    iconBytes,
  );
  return { repo, pictures, iconBytes, iconName: name };
}

/** Tear the vault with 1.2.3's flush, after its first call, and leave 100 bytes of room. */
async function tearAndFill(repo: VaultRepository): Promise<void> {
  await tear(repo);
  await fill(100);
}

/** Tear the vault with 1.2.3's flush, after its first call. */
async function tear(repo: VaultRepository): Promise<void> {
  const dek = repo.exportDek();
  await repo.lock({ flush: false });
  const tearing = worker();
  await tearing.unlockWithDek(dek);
  await withOldFlush(mock.storage.local, 1, async () => {
    await tearing.apply([{ kind: 'update', id: 'p1', patch: { title: 'Renamed' } }]);
    await tearing.flush();
  });
  await tearing.lock({ flush: false });
}

/** Leave `room` bytes of `storage.local` free, by whatever count it is keeping. */
async function fill(room: number): Promise<void> {
  const used = await mock.storage.local.getBytesInUse(null);
  await mock.storage.local.set({
    [FILLER]: 'x'.repeat(mock.storage.local.QUOTA_BYTES - used - FILLER.length - 2 - room),
  });
}

/** How many integral numbers of 2^31 or more `value` holds: what Chrome stores as doubles. */
function doubles(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isInteger(value) && Math.abs(value) >= 2 ** 31 ? 1 : 0;
  }
  if (value === null || typeof value !== 'object') return 0;
  return Object.values(value).reduce((sum: number, entry: unknown) => sum + doubles(entry), 0);
}

/**
 * Count `storage.local` the way Chrome does, and refuse past the quota in its words: a key and its
 * value's JSON — with every integral number of 2^31 or more written as a double, `1800000000000.0`,
 * two bytes the extension's own measure of a write does not see.
 */
function countLikeChrome(): void {
  const area = mock.storage.local;
  const { set } = area;
  const bytes = (data: Record<string, unknown>, keys: readonly string[]): number =>
    keys
      .filter((key) => key in data)
      .reduce((sum, key) => sum + itemBytes(key, data[key]) + 2 * doubles(data[key]), 0);
  area.getBytesInUse = (keys) => {
    const data = area.snapshot();
    const asked = keys === undefined || keys === null ? Object.keys(data) : [keys].flat();
    return Promise.resolve(bytes(data, asked));
  };
  area.set = (items) => {
    const projected = { ...area.snapshot(), ...items };
    return bytes(projected, Object.keys(projected)) > area.QUOTA_BYTES
      ? Promise.reject(new Error('Resource::kQuotaBytes quota exceeded'))
      : set(items);
  };
}

/**
 * What a repair of the vault stored now adds to `storage.local` at its fullest, by the count in
 * force: the repair is run once, and everything is put back as it was.
 */
async function repairNeeds(): Promise<number> {
  const before = stored();
  const area = mock.storage.local;
  const { set } = area;
  const start = await area.getBytesInUse(null);
  let fullest = start;
  area.set = async (items) => {
    await set(items);
    fullest = Math.max(fullest, await area.getBytesInUse(null));
  };
  const repo = worker();
  try {
    await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: false });
  } finally {
    area.set = set;
    await repo.lock({ flush: false });
  }
  await area.clear();
  await area.set(before);
  expect(stored()).toEqual(before);
  return fullest - start;
}

beforeEach(() => {
  mock = installChromeMock({ grantedPermissions: ['identity'] });
  drive = new DriveMock({ now: () => NOW });
});

afterEach(() => {
  uninstallChromeMock();
});

describe('a repair short of room on the Drive tier', () => {
  it('repairs a vault 1.2.3 tore at the first unlock, and what it took comes back from Drive', async () => {
    const ids = ['p1', 'p2', 'p3', 'p4', 'offline', 'p5'];
    const { repo, pictures, iconBytes, iconName } = await cache(ids, 'offline');
    // As 1.2.3 leaves them: it recorded nothing of what Drive accepted.
    await clearOnDrive();
    await tearAndFill(repo);
    const before = stored();

    const opened = worker();
    await expect(opened.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });
    expect(opened.items().get('p1')?.title).toBe('Renamed');

    // The picture viewed longest ago made the room, as the 8 MB cap would have taken it — and
    // nothing else did: one picture is far more than this repair needs.
    const after = stored();
    expect(after[thumbKey('p1')]).toBeUndefined();
    for (const id of ids.slice(1)) expect(after[thumbKey(id)], id).toBe(before[thumbKey(id)]);
    expect(after[iconKey(iconName)]).toBe(before[iconKey(iconName)]);
    expect(Object.keys(after[LOCAL_KEYS.thumbsLru] as object).sort()).toEqual(ids.slice(1).sort());
    expect(after[LOCAL_KEYS.iconsLru]).toEqual(before[LOCAL_KEYS.iconsLru]);
    expect(notesOf(after, 'thumb')).toEqual({});
    expect(after[FILLER]).toBe(before[FILLER]);
    // Just enough: what the repair freed and did not write is its margin, not a picture's worth.
    const free = mock.storage.local.QUOTA_BYTES - (await mock.storage.local.getBytesInUse(null));
    expect(free).toBeGreaterThanOrEqual(REPAIR_ROOM_MARGIN);
    expect(free).toBeLessThan((before[thumbKey('p1')] as string).length);

    // Looked at while the storage is still that full, it is shown all the same, and not kept.
    const again = { cipher: opened.thumbCipher(), provider: provider(), now: () => NOW };
    const shown = await loadThumb(again, 'p1');
    expect(shown.state).toBe('ready');
    expect([...(shown.bytes ?? [])]).toEqual([...pictures.get('p1')!]);
    expect(stored()[thumbKey('p1')]).toBeUndefined();

    // Looked at again, it comes back from Drive, byte for byte, and is cached and noted again.
    await mock.storage.local.remove(FILLER);
    const count = downloads();
    const loaded = await loadThumb(again, 'p1');
    expect(loaded.state).toBe('ready');
    expect([...(loaded.bytes ?? [])]).toEqual([...pictures.get('p1')!]);
    expect(downloads()).toBe(count + 1);
    expect(stored()[thumbKey('p1')]).toBeTypeOf('string');
    expect(notedNames(stored(), 'thumb')).toEqual(['p1']);

    const icon = await loadIcon(
      { cipher: opened.iconCipher(), provider: provider(), now: () => NOW },
      HOST,
    );
    expect([...(icon?.bytes ?? [])]).toEqual([...iconBytes]);
    await opened.lock({ flush: false });
  }, 60_000);

  it('takes first what this release saw Drive accept, however recently it was viewed', async () => {
    // The picture Drive never received is the one viewed longest ago: by view time alone it would
    // go first, and it is the one picture here that cannot come back.
    const ids = ['offline', 'p1', 'p2', 'p3', 'p4', 'p5'];
    const { repo, pictures } = await cache(ids, 'offline');
    await tearAndFill(repo);
    const before = stored();

    const opened = worker();
    await expect(opened.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });

    const after = stored();
    expect(after[thumbKey('p1')]).toBeUndefined();
    for (const id of ['offline', 'p2', 'p3', 'p4', 'p5']) {
      expect(after[thumbKey(id)], id).toBe(before[thumbKey(id)]);
    }
    // The records still say what Drive holds: removing this computer's copy changes none of it.
    expect(notesOf(after, 'thumb')).toEqual(notesOf(before, 'thumb'));
    expect(notedNames(after, 'thumb')).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);

    await mock.storage.local.remove(FILLER);
    const loaded = await loadThumb(
      { cipher: opened.thumbCipher(), provider: provider(), now: () => NOW },
      'p1',
    );
    expect([...(loaded.bytes ?? [])]).toEqual([...pictures.get('p1')!]);
    await opened.lock({ flush: false });
  }, 60_000);

  it('takes one picture, not both caches, when Chrome is short by less than its doubles add', async () => {
    // Chrome's count of the repair is a few bytes above the extension's: each timestamp in the two
    // headers it writes is stored as a double. Short by one byte of Chrome's, the repair measures
    // room to spare — the measurement's own error, which is what the margin is for.
    const ids = ['p1', 'p2', 'p3', 'p4', 'offline', 'p5'];
    const { repo, iconName } = await cache(ids, 'offline');
    await clearOnDrive();
    await tear(repo);
    countLikeChrome();
    await fill((await repairNeeds()) - 1);
    const before = stored();

    const opened = worker();
    await expect(opened.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });
    await opened.lock({ flush: false });

    const after = stored();
    expect(after[thumbKey('p1')]).toBeUndefined();
    for (const id of ids.slice(1)) expect(after[thumbKey(id)], id).toBe(before[thumbKey(id)]);
    expect(after[iconKey(iconName)]).toBe(before[iconKey(iconName)]);
  }, 60_000);
});
