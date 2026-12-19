/**
 * Repair at unlock (ARCHITECTURE §5.4.2): a vault the three-call flush of 1.2.3 and earlier left
 * torn opens again with the right password, and with nothing else.
 *
 * Every torn state here is made by really running that flush — today's code seals the buckets and
 * the header, `withOldFlush` writes them in the old three calls and stops after each one — never by
 * editing a header by hand. The hostile-input table at the bottom does edit the records, because
 * that is what it is about: bytes nobody wrote on purpose.
 *
 * PBKDF2 at 600,000 iterations is half a second by design. The states go through the real password
 * unlock, because the password is the whole of the permission to repair; the hostile table calls
 * the open directly with keys derived once, because what it tests is what the open does with what
 * it reads.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { toBase64Url, type Bytes } from '../../../src/crypto/codec.js';
import { CorruptVaultError, WrongPasswordError } from '../../../src/crypto/errors.js';
import { generateDek, subkey } from '../../../src/crypto/keys.js';
import { applyImport } from '../../../src/io/import-encrypted.js';
import { restoreRollback } from '../../../src/io/rollback.js';
import { bucketOf } from '../../../src/storage/buckets.js';
import { sealBucket } from '../../../src/storage/codec.js';
import {
  LOCAL_KEYS,
  REPAIR_ROOM_MARGIN,
  bucketKey,
  clearOnDrive,
  iconKey,
  noteOnDrive,
  onDriveEpoch,
  parseHeader,
  thumbKey,
} from '../../../src/storage/local.js';
import { openStored, takeNotice, type BucketKeys } from '../../../src/storage/repair.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import { VaultDamagedError, VaultStateError } from '../../../src/vault/errors.js';
import { toItemMap } from '../../../src/vault/model.js';
import type { BucketPayload, VaultHeader, VaultItem } from '../../../src/vault/types.js';
import {
  installChromeMock,
  itemBytes,
  uninstallChromeMock,
  type ChromeMock,
  type StorageSnapshot,
} from '../../mocks/chrome.js';
import { withOldFlush } from '../../helpers/old-flush.js';

const PASSWORD = 'correct horse battery staple';
const NOW = 1_750_000_000_000;
const SET_ASIDE = 'vm.setAside';
const NOTICE = 'vm.repairNotice';

let mock: ChromeMock;
/** A vault holding one live bookmark and one tombstone, in two different buckets. */
let seeded: StorageSnapshot;
let dek: Bytes;
let keys: BucketKeys;

/** Ids chosen for their buckets: X and Y stored in two buckets, Z in a third that is empty. */
const id = { x: '', y: '', z: '' };
const bucket = { x: -1, y: -1, z: -1 };

function worker(): VaultRepository {
  return new VaultRepository({ now: () => NOW, coalesceMs: 60_000 });
}

async function restoreSeed(): Promise<void> {
  await mock.storage.local.clear();
  await mock.storage.local.set(structuredClone(seeded));
}

function snapshot(): StorageSnapshot {
  return structuredClone(mock.storage.local.snapshot());
}

function storedHeader(): VaultHeader {
  return mock.storage.local.snapshot()[LOCAL_KEYS.meta] as VaultHeader;
}

/** Make an edit in a worker that holds the key, and let `survive` of the old flush's calls land. */
async function tear(
  edit: (repo: VaultRepository) => Promise<unknown>,
  survive: number,
): Promise<number> {
  const repo = worker();
  await repo.unlockWithDek(dek);
  try {
    return await withOldFlush(mock.storage.local, survive, async () => {
      await edit(repo);
      await repo.flush();
    });
  } finally {
    await repo.lock({ flush: false });
  }
}

/** What a vault holds, by title: live items, and tombstones. */
function contents(repo: VaultRepository): { live: string[]; tombstones: string[] } {
  const all = repo.getAll({ includeDeleted: true });
  return {
    live: all
      .filter((item) => item.deleted !== true)
      .map((item) => item.title)
      .sort(),
    tombstones: all
      .filter((item) => item.deleted === true)
      .map((item) => item.title)
      .sort(),
  };
}

const rename = (repo: VaultRepository) =>
  repo.apply([{ kind: 'update', id: id.x, patch: { title: 'Renamed' } }]);
const addToEmpty = (repo: VaultRepository) =>
  repo.apply([
    {
      kind: 'add',
      input: { type: 'bookmark', id: id.z, url: 'https://example.org/z', title: 'Added' },
    },
  ]);
// Past any TTL at all, so the tombstone goes and its bucket is left with nothing in it.
const purge = (repo: VaultRepository) => repo.purge(-1);

beforeAll(async () => {
  const bootstrap = installChromeMock();
  const repo = new VaultRepository({ now: () => NOW, coalesceMs: 60_000 });
  await repo.create(PASSWORD);

  const taken = new Set<number>();
  for (const name of ['x', 'y', 'z'] as const) {
    for (let n = 0; ; n++) {
      const candidate = `${name}-${String(n)}`;
      const index = await bucketOf(candidate, 16);
      if (taken.has(index)) continue;
      taken.add(index);
      id[name] = candidate;
      bucket[name] = index;
      break;
    }
  }
  await repo.apply([
    {
      kind: 'add',
      input: { type: 'bookmark', id: id.x, url: 'https://example.org/x', title: 'Kept' },
    },
    {
      kind: 'add',
      input: { type: 'bookmark', id: id.y, url: 'https://example.org/y', title: 'Gone' },
    },
  ]);
  await repo.apply([{ kind: 'delete', id: id.y }]);
  await repo.flush();
  dek = repo.exportDek();
  keys = { items: await subkey(dek, 'items'), hmac: await subkey(dek, 'hmac') };
  seeded = structuredClone(bootstrap.storage.local.snapshot());
  await repo.lock({ flush: false });
  uninstallChromeMock();
}, 30_000);

beforeEach(async () => {
  mock = installChromeMock();
  await restoreSeed();
});

afterEach(() => {
  uninstallChromeMock();
});

describe('a vault the old flush left torn', () => {
  interface Expected {
    readonly live: readonly string[];
    readonly tombstones: readonly string[];
    readonly missing: boolean;
  }
  const states: readonly (readonly [
    string,
    (repo: VaultRepository) => Promise<unknown>,
    Readonly<Record<number, Expected>>,
  ])[] = [
    [
      'rewrote a stored bucket in place (A)',
      rename,
      { 1: { live: ['Renamed'], tombstones: ['Gone'], missing: false } },
    ],
    [
      'stored a bucket for the first time (C)',
      addToEmpty,
      { 1: { live: ['Added', 'Kept'], tombstones: ['Gone'], missing: false } },
    ],
    [
      'emptied a bucket and removed it (B)',
      purge,
      { 1: { live: ['Kept'], tombstones: [], missing: true } },
    ],
    [
      'rewrote one bucket and emptied another (A + D, then A + B)',
      async (repo) => {
        await rename(repo);
        await purge(repo);
      },
      {
        1: { live: ['Renamed'], tombstones: ['Gone'], missing: false },
        2: { live: ['Renamed'], tombstones: [], missing: true },
      },
    ],
    [
      'stored one bucket for the first time and emptied another (C + D, then C + B)',
      async (repo) => {
        await addToEmpty(repo);
        await purge(repo);
      },
      {
        1: { live: ['Added', 'Kept'], tombstones: ['Gone'], missing: false },
        2: { live: ['Added', 'Kept'], tombstones: [], missing: true },
      },
    ],
  ];

  it.each(states)(
    'opens again at a password unlock after a flush that %s, wherever it stopped',
    async (_name, edit, expected) => {
      const total = await tear(edit, Number.POSITIVE_INFINITY);
      expect(total).toBeGreaterThan(1);

      // Every point the flush can stop at, between its first call and its last, is a state here.
      expect(Object.keys(expected).map(Number)).toEqual(
        Array.from({ length: total - 1 }, (_unused, index) => index + 1),
      );
      for (let survive = 1; survive < total; survive++) {
        const where = `stopped after ${String(survive)} of ${String(total)} calls`;
        await restoreSeed();
        await tear(edit, survive);
        const want = expected[survive];
        if (want === undefined) throw new Error(`no expectation for ${where}`);

        const torn = snapshot();
        // Torn for real: the key alone does not open it, or opens it short of what was written.
        const probe = worker();
        const before = await probe.unlockWithDek(dek).then(
          () => contents(probe),
          (error: unknown) => error,
        );
        await probe.lock({ flush: false });
        if (before instanceof Error) expect(before, where).toBeInstanceOf(CorruptVaultError);
        else expect(before, where).not.toEqual({ live: want.live, tombstones: want.tombstones });
        expect(snapshot(), where).toEqual(torn);

        const repo = worker();
        const repaired = await repo.unlock(PASSWORD);
        expect(repaired, where).toEqual({ missing: want.missing, evicted: false });
        expect(contents(repo), where).toEqual({ live: want.live, tombstones: want.tombstones });
        // What the person is told waits on disk beside the header, for the unlock that says it.
        expect(snapshot()[NOTICE], where).toEqual({ missing: want.missing, evicted: false });

        // The damaged records, byte for byte, before anything replaced them.
        const header = storedHeader();
        const tornHeader = torn[LOCAL_KEYS.meta] as VaultHeader;
        const rebuilt = header.buckets
          .filter((meta) => meta.parts > 0)
          .filter((meta) => {
            const old = tornHeader.buckets.find((entry) => entry.i === meta.i);
            return old?.tag !== meta.tag || old.parts !== meta.parts;
          })
          .map((meta) => bucketKey(meta.i));
        expect(rebuilt.length + (want.missing ? 1 : 0), where).toBeGreaterThan(0);
        expect(snapshot()[SET_ASIDE], where).toEqual({
          [LOCAL_KEYS.meta]: torn[LOCAL_KEYS.meta],
          ...Object.fromEntries(rebuilt.map((key) => [key, torn[key]])),
        });
        // No bucket is rewritten: the header is made to describe them.
        for (const [key, value] of Object.entries(torn)) {
          if (key.startsWith(LOCAL_KEYS.bucketPrefix)) expect(snapshot()[key], where).toBe(value);
        }
        // A revision past anything the torn write could have reached: a local edit to sync.
        expect(header.vaultRev, where).toBeGreaterThan(tornHeader.vaultRev);
        for (const item of repo.getAll({ includeDeleted: true })) {
          expect(item.rev, where).toBeLessThan(header.vaultRev);
        }
        expect(header.updatedAt, where).toBe(NOW);
        expect(repo.header(), where).toEqual(header);
        await repo.lock({ flush: false });

        // Whole now: the key alone opens it, to the same contents.
        const again = worker();
        await again.unlockWithDek(dek);
        expect(contents(again), where).toEqual({ live: want.live, tombstones: want.tombstones });
        await again.lock({ flush: false });
      }
    },
    60_000,
  );

  it('reports nothing and writes nothing when the flush was stopped before its first call', async () => {
    await tear(rename, 0);
    const untouched = snapshot();
    const repo = worker();
    await expect(repo.unlock(PASSWORD)).resolves.toBeNull();
    expect(contents(repo)).toEqual({ live: ['Kept'], tombstones: ['Gone'] });
    expect(snapshot()).toEqual(untouched);
    await repo.lock({ flush: false });
  }, 30_000);

  it('takes writes after the repair, and opens with them', async () => {
    await tear(rename, 1);
    const repo = worker();
    await repo.unlock(PASSWORD);
    await repo.apply([{ kind: 'update', id: id.x, patch: { title: 'After the repair' } }]);
    await addToEmpty(repo);
    await repo.flush();
    await repo.lock();

    const reopened = worker();
    await reopened.unlockWithDek(dek);
    expect(contents(reopened)).toEqual({
      live: ['Added', 'After the repair'],
      tombstones: ['Gone'],
    });
    await reopened.lock({ flush: false });
  }, 30_000);
});

describe('what a repair leaves to be said', () => {
  it('writes the notice in the same call as the repaired header, never before it', async () => {
    await tear(purge, 1);
    const writes: string[][] = [];
    const area = mock.storage.local;
    const { set } = area;
    area.set = (items) => {
      writes.push(Object.keys(items));
      return set(items);
    };
    try {
      await expect(worker().unlock(PASSWORD)).resolves.toEqual({ missing: true, evicted: false });
    } finally {
      area.set = set;
    }
    expect(writes).toEqual([[SET_ASIDE], [LOCAL_KEYS.meta, NOTICE]]);
    expect(snapshot()[NOTICE]).toEqual({ missing: true, evicted: false });
  }, 30_000);

  it('writes no notice when the repaired header could not be written', async () => {
    await tear(purge, 1);
    const area = mock.storage.local;
    const { set } = area;
    area.set = (items) =>
      LOCAL_KEYS.meta in items ? Promise.reject(new Error('The worker is gone.')) : set(items);
    try {
      await expect(worker().unlock(PASSWORD)).rejects.toThrow(VaultDamagedError);
    } finally {
      area.set = set;
    }
    expect(snapshot()[NOTICE]).toBeUndefined();
  }, 30_000);

  it('keeps "may be missing" from an earlier repair nobody was told about', async () => {
    // An earlier repair rebuilt a bucket as empty and its unlock never said so; this one finds
    // nothing missing, and must not leave the person told only that.
    await tear(rename, 1);
    await mock.storage.local.set({ [NOTICE]: { missing: true } });
    const repo = worker();
    await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: true, evicted: false });
    await repo.lock({ flush: false });
    expect(snapshot()[NOTICE]).toEqual({ missing: true, evicted: false });
  }, 30_000);

  it('keeps "previews were removed" from an earlier repair nobody was told about', async () => {
    // An earlier repair made its room from the caches and its unlock never said so; this one makes
    // none, and the pictures that went are no less gone.
    await tear(rename, 1);
    await mock.storage.local.set({ [NOTICE]: { missing: false, evicted: true } });
    const repo = worker();
    await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });
    await repo.lock({ flush: false });
    expect(snapshot()[NOTICE]).toEqual({ missing: false, evicted: true });
  }, 30_000);

  it('leaves an untold notice alone when there is nothing to repair', async () => {
    await mock.storage.local.set({ [NOTICE]: { missing: false } });
    const repo = worker();
    await expect(repo.unlock(PASSWORD)).resolves.toBeNull();
    await repo.lock({ flush: false });
    expect(snapshot()[NOTICE]).toEqual({ missing: false });
  }, 30_000);

  it('gives the notice to one taker when several take it at once', async () => {
    // A read and a removal each: without the queue, all three read it before any removed it.
    await mock.storage.local.set({ [NOTICE]: { missing: true } });
    const taken = await Promise.all([takeNotice(), takeNotice(), takeNotice()]);
    expect(taken.filter((notice) => notice !== null)).toEqual([{ missing: true, evicted: false }]);
    expect(snapshot()[NOTICE]).toBeUndefined();
  });
});

describe('what a repair does not do', () => {
  it('never repairs on a wrong password', async () => {
    await tear(rename, 1);
    const torn = snapshot();
    await expect(worker().unlock('not the password at all')).rejects.toThrow(WrongPasswordError);
    expect(snapshot()).toEqual(torn);
  }, 30_000);

  it('never repairs from the key alone: a worker rebuilding from the session opens as before', async () => {
    for (const edit of [rename, purge]) {
      await restoreSeed();
      await tear(edit, 1);
      const torn = snapshot();
      const failure = await worker()
        .unlockWithDek(dek)
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CorruptVaultError);
      expect(failure).not.toBeInstanceOf(VaultDamagedError);
      expect(snapshot()).toEqual(torn);
    }

    await restoreSeed();
    await tear(addToEmpty, 1);
    const silent = snapshot();
    const repo = worker();
    await repo.unlockWithDek(dek);
    expect(contents(repo).live).toEqual(['Kept']);
    await repo.lock({ flush: false });
    expect(snapshot()).toEqual(silent);
  });

  it('does not take back what the current flush emptied and had not yet removed', async () => {
    // Today's flush: one `set` with the header, then the removal. Stopped between the two, the
    // header says the bucket is empty over the bytes it held before — a tombstone just purged.
    const repo = worker();
    await repo.unlockWithDek(dek);
    const area = mock.storage.local;
    const { remove } = area;
    area.remove = () => Promise.reject(new Error('The worker is gone.'));
    try {
      await purge(repo).catch(() => undefined);
    } finally {
      area.remove = remove;
      await repo.lock({ flush: false });
    }
    expect(storedHeader().buckets[bucket.y]?.parts).toBe(0);
    expect(snapshot()[bucketKey(bucket.y)]).toBeDefined();
    const leftover = snapshot();

    const opened = worker();
    await expect(opened.unlock(PASSWORD)).resolves.toBeNull();
    expect(contents(opened)).toEqual({ live: ['Kept'], tombstones: [] });
    expect(snapshot()).toEqual(leftover);
    await opened.lock({ flush: false });
  }, 30_000);

  it('stops at a bucket that does not open, writes nothing, and says it cannot repair', async () => {
    await tear(rename, 1);
    const stored = snapshot()[bucketKey(bucket.y)] as string;
    await mock.storage.local.set({ [bucketKey(bucket.y)]: flipLastByte(stored) });
    const damaged = snapshot();

    const failure = await worker()
      .unlock(PASSWORD)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(VaultDamagedError);
    expect((failure as VaultDamagedError).repairable).toBe(false);
    expect(snapshot()).toEqual(damaged);
  }, 30_000);

  it('does not repair when the damaged records cannot be set aside first, and says so', async () => {
    await tear(rename, 1);
    // Fill `storage.local` to within a hundred bytes of its quota: the copy — a header and a
    // bucket, well over that — cannot land.
    const used = await mock.storage.local.getBytesInUse(null);
    const filler = 'other.filler';
    const room = mock.storage.local.QUOTA_BYTES - used - filler.length - 2 - 100;
    await mock.storage.local.set({ [filler]: 'x'.repeat(room) });
    const full = snapshot();

    const failure = await worker()
      .unlock(PASSWORD)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(VaultDamagedError);
    expect((failure as VaultDamagedError).repairable).toBe(true);
    expect(snapshot()).toEqual(full);

    await mock.storage.local.remove(filler);
    const repo = worker();
    await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: false });
    expect(contents(repo).live).toEqual(['Renamed']);
    await repo.lock({ flush: false });
  }, 30_000);
});

describe('what a repair finds stored in a slot listed as empty, and does not take', () => {
  /*
   * The newer-item test (C) cannot see a first write whose items kept older revisions — an undo of
   * a replace-import puts the person's own bookmarks back as they were. Once a repair is running,
   * the header it writes is the last word on that slot, and the next write there overwrites the
   * only copy: so it goes aside with the rest, and the answer says items may be missing.
   */
  it('keeps aside the bookmarks an undo of a replace-import had put back, and says some may be missing', async () => {
    const repo = worker();
    await repo.unlockWithDek(dek);
    await addToEmpty(repo);
    await repo.flush();
    const imported: VaultItem = {
      type: 'bookmark',
      id: id.x,
      parentId: 'root',
      title: 'Imported',
      url: 'https://example.org/imported',
      createdAt: NOW,
      updatedAt: NOW,
      order: 'a0',
      rev: 1,
    };
    await applyImport(repo, toItemMap([imported]), 'replace', { now: () => NOW });
    // The undo, by 1.2.3's three calls, stopped after its buckets.
    await withOldFlush(mock.storage.local, 1, () => restoreRollback(repo, NOW));
    await repo.lock({ flush: false });

    const torn = snapshot();
    const tornHeader = torn[LOCAL_KEYS.meta] as VaultHeader;
    const strays = [bucket.y, bucket.z].map(bucketKey);
    for (const index of [bucket.y, bucket.z]) {
      expect(tornHeader.buckets[index]?.parts).toBe(0);
      expect(torn[bucketKey(index)]).toBeTypeOf('string');
    }

    const opened = worker();
    await expect(opened.unlock(PASSWORD)).resolves.toEqual({ missing: true, evicted: false });
    expect(contents(opened)).toEqual({ live: ['Kept'], tombstones: [] });
    const aside = snapshot()[SET_ASIDE] as Record<string, unknown>;
    expect(aside).toEqual({
      [LOCAL_KEYS.meta]: torn[LOCAL_KEYS.meta],
      [bucketKey(bucket.x)]: torn[bucketKey(bucket.x)],
      ...Object.fromEntries(strays.map((key) => [key, torn[key]])),
    });

    // The next write to the slot replaces what is stored there; the copy is what is left of it.
    await addToEmpty(opened);
    await opened.flush();
    await opened.lock({ flush: false });
    expect(snapshot()[bucketKey(bucket.z)]).not.toBe(torn[bucketKey(bucket.z)]);
    expect((snapshot()[SET_ASIDE] as Record<string, unknown>)[bucketKey(bucket.z)]).toBe(
      torn[bucketKey(bucket.z)],
    );
  }, 60_000);

  it('keeps aside what does not open there, without calling anything missing', async () => {
    await tear(rename, 1);
    await mock.storage.local.set({ [bucketKey(bucket.z)]: 'junk' });
    const torn = snapshot();

    const opened = worker();
    await expect(opened.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: false });
    expect(contents(opened)).toEqual({ live: ['Renamed'], tombstones: ['Gone'] });
    await opened.lock({ flush: false });
    expect((snapshot()[SET_ASIDE] as Record<string, unknown>)[bucketKey(bucket.z)]).toBe('junk');
    expect(snapshot()[bucketKey(bucket.z)]).toBe(torn[bucketKey(bucket.z)]);
  }, 30_000);

  it('writes nothing for such a slot when nothing else needs repairing', async () => {
    // The current flush leaves this shape on its own — an emptied bucket not yet removed — and an
    // unlock that repairs nothing stays a read.
    await mock.storage.local.set({ [bucketKey(bucket.z)]: 'junk' });
    const whole = snapshot();
    const opened = worker();
    await expect(opened.unlock(PASSWORD)).resolves.toBeNull();
    await opened.lock({ flush: false });
    expect(snapshot()).toEqual(whole);
  }, 30_000);
});

describe('a repair cut short, or run twice at once', () => {
  /** The torn A state, and the storage an uninterrupted repair leaves it in. */
  async function repairedOnce(): Promise<{ torn: StorageSnapshot; repaired: StorageSnapshot }> {
    await tear(rename, 1);
    const torn = snapshot();
    const repo = worker();
    await repo.unlock(PASSWORD);
    await repo.lock({ flush: false });
    return { torn, repaired: snapshot() };
  }

  it('ends where an uninterrupted repair ends when the worker stops after the copy', async () => {
    const { torn, repaired } = await repairedOnce();
    await mock.storage.local.clear();
    await mock.storage.local.set(structuredClone(torn));

    // The copy lands; the header write is the one a dead worker never makes.
    const area = mock.storage.local;
    const { set } = area;
    area.set = (items) =>
      LOCAL_KEYS.meta in items ? Promise.reject(new Error('The worker is gone.')) : set(items);
    try {
      await expect(worker().unlock(PASSWORD)).rejects.toThrow(VaultDamagedError);
    } finally {
      area.set = set;
    }
    expect(snapshot()[SET_ASIDE]).toEqual(repaired[SET_ASIDE]);
    expect(snapshot()[LOCAL_KEYS.meta]).toEqual(torn[LOCAL_KEYS.meta]);

    const retried = worker();
    await expect(retried.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: false });
    await retried.lock({ flush: false });
    expect(snapshot()).toEqual(repaired);
  }, 60_000);

  it('opens without repairing again once the repaired header has landed', async () => {
    const { repaired } = await repairedOnce();
    const repo = worker();
    await expect(repo.unlock(PASSWORD)).resolves.toBeNull();
    expect(contents(repo).live).toEqual(['Renamed']);
    await repo.lock({ flush: false });
    expect(snapshot()).toEqual(repaired);
  }, 60_000);

  it('repairs once when two password opens start in the same tick, and the second opens what it wrote', async () => {
    // Two unlocks race through PBKDF2 separately, so whether their repairs overlap is up to the
    // scheduler. Started together past the key derivation, both reach the read in one tick: without
    // the queue, both read the torn vault before either writes, every time.
    await tear(rename, 1);
    const header = parseHeader(mock.storage.local.snapshot()[LOCAL_KEYS.meta]);
    const writes: string[][] = [];
    const area = mock.storage.local;
    const { set } = area;
    area.set = (items) => {
      writes.push(Object.keys(items));
      return set(items);
    };
    let outcomes;
    try {
      outcomes = await Promise.all([
        openStored(header, keys, { proven: true, now: NOW }),
        openStored(header, keys, { proven: true, now: NOW }),
      ]);
    } finally {
      area.set = set;
    }
    expect(outcomes.map((outcome) => outcome.repaired)).toEqual([{ missing: false, evicted: false }, null]);
    expect(writes).toEqual([[SET_ASIDE], [LOCAL_KEYS.meta, NOTICE]]);
    expect(outcomes[1].header).toEqual(outcomes[0].header);
    expect(outcomes[1].items).toEqual(outcomes[0].items);
  });

  it('repairs once when two unlocks arrive together, and both open what it wrote', async () => {
    // The two real unlocks, end to end; the overlap itself is forced by the test above.
    await tear(rename, 1);
    const writes: string[][] = [];
    const area = mock.storage.local;
    const { set } = area;
    area.set = (items) => {
      writes.push(Object.keys(items));
      return set(items);
    };
    let outcomes;
    const first = worker();
    const second = worker();
    try {
      outcomes = await Promise.all([first.unlock(PASSWORD), second.unlock(PASSWORD)]);
    } finally {
      area.set = set;
    }
    expect(outcomes.filter((outcome) => outcome !== null)).toEqual([{ missing: false, evicted: false }]);
    expect(writes).toEqual([[SET_ASIDE], [LOCAL_KEYS.meta, NOTICE]]);
    expect(contents(first)).toEqual(contents(second));
    expect(first.header()).toEqual(second.header());
    await first.lock({ flush: false });
    await second.lock({ flush: false });
  }, 60_000);
});

/* ------------------------------------------------------------------ no room */

describe('a repair short of room (§5.4.2)', () => {
  const THUMBS_LRU = LOCAL_KEYS.thumbsLru;
  const ICONS_LRU = LOCAL_KEYS.iconsLru;
  const GONE = 'The worker is gone.';
  const FILLER = 'other.filler';
  /** Chrome 159's own words when `storage.local` is full (measured, §5.4.2). */
  const NO_ROOM = 'Resource::kQuotaBytes quota exceeded';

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

  /**
   * The cache {@link cache} stores, in the order a repair short of room takes it: three pictures and
   * an icon Drive is on record as holding, then a picture captured again since Drive last took it —
   * with no LRU entry, as a write cut between the two leaves one — a picture never pushed, and an
   * icon kept here only. By view time alone, the two pictures not on record would go first.
   */
  const ORDER = [
    thumbKey('held-1'),
    thumbKey('held-2'),
    thumbKey('held-3'),
    iconKey('held'),
    thumbKey('since'),
    thumbKey('pending'),
    iconKey('local'),
  ];

  /** The cache above, on `provider`'s tier (`null`: no provider on record), pictures of `size`. */
  async function cache(provider: 'drive' | 'chrome' | null, size = 20_000): Promise<void> {
    const entries = [
      { kind: 'thumb', name: 'held-1', bytes: picture(1, size), held: true },
      { kind: 'thumb', name: 'held-2', bytes: picture(2, size), held: true },
      { kind: 'thumb', name: 'held-3', bytes: picture(3, size), held: true },
      { kind: 'icon', name: 'held', bytes: picture(4, 1_500), held: true },
      { kind: 'thumb', name: 'since', bytes: picture(5, size), held: false },
      { kind: 'thumb', name: 'pending', bytes: picture(6, size), held: false },
      { kind: 'icon', name: 'local', bytes: picture(7, 1_500), held: false },
    ] as const;
    const keyOf = (entry: (typeof entries)[number]): string =>
      entry.kind === 'thumb' ? thumbKey(entry.name) : iconKey(entry.name);
    await mock.storage.local.set({
      ...(provider === null ? {} : { [LOCAL_KEYS.settings]: { providerId: provider } }),
      ...Object.fromEntries(entries.map((entry) => [keyOf(entry), toBase64Url(entry.bytes)])),
      [THUMBS_LRU]: { pending: 1, 'held-1': 2, 'held-2': 3, 'held-3': 4 },
      [ICONS_LRU]: { local: 5, held: 6 },
      [LOCAL_KEYS.pushStarted]: {
        providerId: 'drive',
        over: null,
        overVersion: null,
        rev: 2,
        touched: [],
      },
      [LOCAL_KEYS.clockSeen]: NOW,
      [LOCAL_KEYS.drive]: { mode: 'identity', folderId: 'folder' },
    });
    for (const entry of entries) {
      if (entry.held) await noteOnDrive(entry.kind, entry.name, entry.bytes, onDriveEpoch());
    }
    // Drive's copy of this one is an earlier capture.
    await noteOnDrive('thumb', 'since', picture(50, size), onDriveEpoch());
    await mock.storage.session.set({ 'vm.session': { probe: true } });
  }

  /** Leave `storage.local` `room` bytes short of its quota, with a key that is not ours. */
  async function fill(room = 100): Promise<void> {
    const used = await mock.storage.local.getBytesInUse(null);
    await mock.storage.local.set({
      [FILLER]: 'x'.repeat(mock.storage.local.QUOTA_BYTES - used - FILLER.length - 2 - room),
    });
  }

  async function free(): Promise<number> {
    return mock.storage.local.QUOTA_BYTES - (await mock.storage.local.getBytesInUse(null));
  }

  /** Every `set` and `remove` from here on, by the keys it names, refused ones included. */
  function record(): { calls: string[][]; restore: () => void } {
    const calls: string[][] = [];
    const area = mock.storage.local;
    const { set, remove } = area;
    area.set = (items) => {
      calls.push(Object.keys(items));
      return set(items);
    };
    area.remove = (keys) => {
      calls.push(['remove', ...(Array.isArray(keys) ? keys : [keys])]);
      return remove(keys);
    };
    return {
      calls,
      restore: () => {
        area.set = set;
        area.remove = remove;
      },
    };
  }

  /** What a repair writes besides what it made room from. */
  const REPAIR_WRITES = new Set<string>([LOCAL_KEYS.meta, SET_ASIDE, NOTICE]);

  function cached(key: string): boolean {
    return key.startsWith(LOCAL_KEYS.thumbPrefix) || key.startsWith(LOCAL_KEYS.iconPrefix);
  }

  /** The cache entries `before` held and `after` does not, in the order a repair takes them. */
  function taken(before: StorageSnapshot, after: StorageSnapshot): string[] {
    return Object.keys(before)
      .filter((key) => cached(key) && !(key in after))
      .sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  }

  /**
   * Nothing but the two caches and their LRU maps changed, besides the repair's own writes: every
   * other key — the records of what Drive holds among them — is there with the value it had.
   */
  function expectOnlyCachesTaken(before: StorageSnapshot, after: StorageSnapshot): void {
    const outside = (stored: StorageSnapshot): string[] =>
      Object.keys(stored)
        .filter((key) => !cached(key) && key !== THUMBS_LRU && key !== ICONS_LRU)
        .filter((key) => !REPAIR_WRITES.has(key) || key === LOCAL_KEYS.meta)
        .sort();
    expect(outside(after)).toEqual(outside(before));
    for (const key of outside(before)) {
      if (key !== LOCAL_KEYS.meta) expect(after[key], key).toEqual(before[key]);
    }
    for (const key of Object.keys(after).filter(cached)) {
      expect(after[key], key).toBe(before[key]);
    }
  }

  /**
   * Just enough: the room left after the repair is at least the margin, and taking one entry fewer
   * would have left less than it.
   */
  async function expectJustEnough(before: StorageSnapshot, gone: readonly string[]): Promise<void> {
    const last = gone.at(-1)!;
    const room = await free();
    expect(room).toBeGreaterThanOrEqual(REPAIR_ROOM_MARGIN);
    expect(room - itemBytes(last, before[last])).toBeLessThan(REPAIR_ROOM_MARGIN);
  }

  it('takes what Drive is on record as holding first, just enough, tries again, and repairs', async () => {
    await tear(rename, 1);
    await cache('drive');
    await fill();
    const torn = snapshot();
    const session = structuredClone(mock.storage.session.snapshot());

    const writes = record();
    const repo = worker();
    try {
      await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });
    } finally {
      writes.restore();
    }
    expect(contents(repo)).toEqual({ live: ['Renamed'], tombstones: ['Gone'] });
    await repo.lock({ flush: false });
    // What the person is told waits beside the header: the repair, and the pictures it took.
    expect(snapshot()[NOTICE]).toEqual({ missing: false, evicted: true });

    // Refused; the picture Drive holds that was viewed longest ago made the room — said first, then
    // its LRU entry, then its bytes — and the whole repair again, copy first. One picture is all
    // this one needs.
    expect(writes.calls).toEqual([
      [SET_ASIDE],
      [NOTICE],
      [THUMBS_LRU],
      ['remove', thumbKey('held-1')],
      [SET_ASIDE],
      [LOCAL_KEYS.meta, NOTICE],
    ]);
    const after = snapshot();
    expect(taken(torn, after)).toEqual([thumbKey('held-1')]);
    expectOnlyCachesTaken(torn, after);
    await expectJustEnough(torn, [thumbKey('held-1')]);
    expect(after[THUMBS_LRU]).toEqual({ pending: 1, 'held-2': 3, 'held-3': 4 });
    expect(after[ICONS_LRU]).toEqual(torn[ICONS_LRU]);
    expect(after[SET_ASIDE]).toEqual({
      [LOCAL_KEYS.meta]: torn[LOCAL_KEYS.meta],
      [bucketKey(bucket.x)]: torn[bucketKey(bucket.x)],
    });
    expect(mock.storage.session.snapshot()).toEqual(session);

    // Whole now: the key alone opens it.
    const again = worker();
    await again.unlockWithDek(dek);
    expect(contents(again)).toEqual({ live: ['Renamed'], tombstones: ['Gone'] });
    await again.lock({ flush: false });
  }, 30_000);

  it('takes the rest by the caps’ order only once what Drive holds is not enough', async () => {
    // Small pictures: everything on record together frees some 16 KB, less than this repair needs
    // with its margin, and one picture more is enough.
    await tear(rename, 1);
    await cache('drive', 3_400);
    await fill();
    const torn = snapshot();

    const repo = worker();
    await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });
    await repo.lock({ flush: false });

    // All four entries on record, then the picture with no LRU entry, and nothing after it.
    const gone = taken(torn, snapshot());
    expect(gone).toEqual(ORDER.slice(0, 5));
    expectOnlyCachesTaken(torn, snapshot());
    await expectJustEnough(torn, gone);
    expect(snapshot()[THUMBS_LRU]).toEqual({ pending: 1 });
    expect(snapshot()[ICONS_LRU]).toEqual({ local: 5 });
  }, 30_000);

  it('repairs a cache 1.2.3 left at the first unlock, taking the least recently viewed', async () => {
    // 1.2.3 recorded nothing of what Drive accepted, and the vault it tore stays shut until it is
    // repaired: at that unlock both records are empty.
    await tear(rename, 1);
    await cache('drive');
    await clearOnDrive();
    await fill();
    const torn = snapshot();

    const repo = worker();
    await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });
    expect(contents(repo)).toEqual({ live: ['Renamed'], tombstones: ['Gone'] });
    await repo.lock({ flush: false });

    // The 8 MB cap's own order: the picture with no LRU entry first, and that is enough.
    expect(taken(torn, snapshot())).toEqual([thumbKey('since')]);
    expectOnlyCachesTaken(torn, snapshot());
    await expectJustEnough(torn, [thumbKey('since')]);
    expect(snapshot()[THUMBS_LRU]).toEqual(torn[THUMBS_LRU]);
  }, 30_000);

  it.each([
    ['Chrome sync is the provider, whatever was once pushed to Drive', 'chrome' as const],
    ['no provider is on record, which is Chrome sync', null],
  ])(
    'takes nothing and answers as before when %s',
    async (_name, provider) => {
      await tear(rename, 1);
      await cache(provider);
      await fill();
      const full = snapshot();

      const writes = record();
      const failure = await worker()
        .unlock(PASSWORD)
        .catch((error: unknown) => error);
      writes.restore();
      expect(failure).toBeInstanceOf(VaultDamagedError);
      expect((failure as VaultDamagedError).repairable).toBe(true);
      expect(writes.calls).toEqual([[SET_ASIDE]]);
      expect(snapshot()).toEqual(full);
    },
    30_000,
  );

  it('takes nothing when the two caches together could not make the room', async () => {
    await tear(rename, 1);
    await mock.storage.local.set({
      [LOCAL_KEYS.settings]: { providerId: 'drive' },
      [LOCAL_KEYS.drive]: { mode: 'identity', folderId: 'folder' },
    });
    // Two small pictures Drive holds: removing them would make far less room than the copy needs.
    for (const name of ['a', 'b']) {
      const bytes = picture(name.charCodeAt(0), 16);
      await mock.storage.local.set({ [thumbKey(name)]: toBase64Url(bytes) });
      await noteOnDrive('thumb', name, bytes, onDriveEpoch());
    }
    await fill();
    const full = snapshot();

    const writes = record();
    const failure = await worker()
      .unlock(PASSWORD)
      .catch((error: unknown) => error);
    writes.restore();
    expect(failure).toBeInstanceOf(VaultDamagedError);
    expect((failure as VaultDamagedError).repairable).toBe(true);
    expect(writes.calls).toEqual([[SET_ASIDE]]);
    expect(snapshot()).toEqual(full);
  }, 30_000);

  it.each([
    [
      'Chrome names no quota',
      async (): Promise<void> => {
        await fill();
        Object.defineProperty(mock.storage.local, 'QUOTA_BYTES', { value: undefined });
      },
    ],
    [
      'the count finds more room than the margin where Chrome has just refused for want of it',
      (): Promise<void> => {
        const area = mock.storage.local;
        const { set } = area;
        let refused = false;
        area.set = (items) => {
          if (SET_ASIDE in items && !refused) {
            refused = true;
            return Promise.reject(new Error(NO_ROOM));
          }
          return set(items);
        };
        return Promise.resolve();
      },
    ],
  ])(
    'takes both caches whole when the need cannot be measured: %s',
    async (_name, arrange) => {
      await tear(rename, 1);
      await cache('drive');
      await arrange();
      const torn = snapshot();

      const repo = worker();
      await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });
      await repo.lock({ flush: false });

      expect(taken(torn, snapshot())).toEqual(ORDER);
      expectOnlyCachesTaken(torn, snapshot());
      expect(snapshot()[THUMBS_LRU]).toEqual({});
      expect(snapshot()[ICONS_LRU]).toEqual({});
    },
    30_000,
  );

  it('does the same when it is the repaired header that is refused for room', async () => {
    await tear(rename, 1);
    await cache('drive');
    const torn = snapshot();
    // The copy lands, and leaves too little room for the notice the header is written with.
    const area = mock.storage.local;
    const { set } = area;
    let copied = false;
    area.set = async (items) => {
      await set(items);
      if (SET_ASIDE in items && !copied) {
        copied = true;
        const used = await area.getBytesInUse(null);
        await set({ [FILLER]: 'x'.repeat(area.QUOTA_BYTES - used - FILLER.length - 2 - 10) });
      }
    };
    const writes = record();
    try {
      await expect(worker().unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });
    } finally {
      writes.restore();
      area.set = set;
    }
    // Ten bytes of room: not enough to say it before the picture goes, so it is said after.
    expect(writes.calls).toEqual([
      [SET_ASIDE],
      [LOCAL_KEYS.meta, NOTICE],
      [NOTICE],
      [THUMBS_LRU],
      ['remove', thumbKey('held-1')],
      [NOTICE],
      [SET_ASIDE],
      [LOCAL_KEYS.meta, NOTICE],
    ]);
    expect(taken(torn, snapshot())).toEqual([thumbKey('held-1')]);
    await expectJustEnough(torn, [thumbKey('held-1')]);
    expect(snapshot()[NOTICE]).toEqual({ missing: false, evicted: true });
  }, 30_000);

  it('tries once more and no more: refused again, it answers as before', async () => {
    await tear(rename, 1);
    await cache('drive');
    await fill();
    const torn = snapshot();
    // The second attempt's copy is refused too, as a storage filling from elsewhere would.
    const area = mock.storage.local;
    const { set } = area;
    let copies = 0;
    area.set = (items) => {
      if (SET_ASIDE in items && ++copies === 2) return Promise.reject(new Error(NO_ROOM));
      return set(items);
    };

    const writes = record();
    const failure = await worker()
      .unlock(PASSWORD)
      .catch((error: unknown) => error);
    writes.restore();
    area.set = set;
    expect(failure).toBeInstanceOf(VaultDamagedError);
    expect((failure as VaultDamagedError).repairable).toBe(true);
    expect(writes.calls).toEqual([
      [SET_ASIDE],
      [NOTICE],
      [THUMBS_LRU],
      ['remove', thumbKey('held-1')],
      [SET_ASIDE],
    ]);
    expect(snapshot()[LOCAL_KEYS.meta]).toEqual(torn[LOCAL_KEYS.meta]);
    expect(snapshot()[SET_ASIDE]).toBeUndefined();
    // Left for the unlock that does repair.
    expect(snapshot()[NOTICE]).toEqual({ missing: false, evicted: true });
  }, 30_000);

  it('writes nothing at an unlock that repairs nothing, however full the storage', async () => {
    await cache('drive');
    await fill(0);
    const full = snapshot();
    const repo = worker();
    await expect(repo.unlock(PASSWORD)).resolves.toBeNull();
    await repo.lock({ flush: false });
    expect(snapshot()).toEqual(full);
  }, 30_000);

  it('removes nothing when a repair write fails for anything but room', async () => {
    await tear(rename, 1);
    await cache('drive');
    const torn = snapshot();
    const area = mock.storage.local;
    const { set } = area;
    area.set = (items) => (LOCAL_KEYS.meta in items ? Promise.reject(new Error(GONE)) : set(items));
    try {
      await expect(worker().unlock(PASSWORD)).rejects.toThrow(VaultDamagedError);
    } finally {
      area.set = set;
    }
    const after = snapshot();
    for (const [key, value] of Object.entries(torn)) expect(after[key], key).toEqual(value);
  }, 30_000);

  /**
   * From the removal of the cached bytes on, every `set` fails with `error` — a worker that ended
   * once the room was made, or a storage failing for anything but room — `times` times.
   */
  function failAfterRoomMade(error: string, times = Infinity): () => void {
    const area = mock.storage.local;
    const { set, remove } = area;
    let roomMade = false;
    let left = times;
    area.set = (items) => {
      if (roomMade && left-- > 0) return Promise.reject(new Error(error));
      return set(items);
    };
    area.remove = async (keys) => {
      await remove(keys);
      roomMade = true;
    };
    return () => {
      area.set = set;
      area.remove = remove;
    };
  }

  it('says what it removed at the unlock that repairs, when the worker ends after making the room', async () => {
    await tear(rename, 1);
    await cache('drive');
    await fill();
    const torn = snapshot();

    // Room made; the second attempt is the write a dead worker never makes.
    const restore = failAfterRoomMade(GONE);
    try {
      await expect(worker().unlock(PASSWORD)).rejects.toThrow(VaultDamagedError);
    } finally {
      restore();
    }
    const cut = snapshot();
    expect(taken(torn, cut)).toEqual([thumbKey('held-1')]);
    expect(cut[THUMBS_LRU]).toEqual({ pending: 1, 'held-2': 3, 'held-3': 4 });
    expect(cut[LOCAL_KEYS.meta]).toEqual(torn[LOCAL_KEYS.meta]);
    expect(cut[SET_ASIDE]).toBeUndefined();
    // Said before the bytes went: the one record of the removal (§5.4.2, *Restartable*).
    expect(cut[NOTICE]).toEqual({ missing: false, evicted: true });

    // This unlock removes nothing, and says what the one before it removed.
    const writes = record();
    const repo = worker();
    try {
      await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });
    } finally {
      writes.restore();
    }
    expect(contents(repo)).toEqual({ live: ['Renamed'], tombstones: ['Gone'] });
    await repo.lock({ flush: false });
    expect(writes.calls).toEqual([[SET_ASIDE], [LOCAL_KEYS.meta, NOTICE]]);
    expect(taken(torn, snapshot())).toEqual([thumbKey('held-1')]);
    expect(snapshot()[SET_ASIDE]).toEqual({
      [LOCAL_KEYS.meta]: torn[LOCAL_KEYS.meta],
      [bucketKey(bucket.x)]: torn[bucketKey(bucket.x)],
    });
  }, 30_000);

  it('says what it removed at the next unlock, when the attempt after making the room fails for anything but room', async () => {
    await tear(rename, 1);
    await cache('drive');
    await fill();
    const torn = snapshot();

    // One storage failure, the second attempt's copy: the unlock says the repair failed.
    const restore = failAfterRoomMade('IO error: database is locked', 1);
    try {
      const failure = await worker()
        .unlock(PASSWORD)
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(VaultDamagedError);
      expect((failure as VaultDamagedError).repairable).toBe(true);
    } finally {
      restore();
    }
    expect(taken(torn, snapshot())).toEqual([thumbKey('held-1')]);
    expect(snapshot()[LOCAL_KEYS.meta]).toEqual(torn[LOCAL_KEYS.meta]);

    const repo = worker();
    await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });
    await repo.lock({ flush: false });
    expect(taken(torn, snapshot())).toEqual([thumbKey('held-1')]);
  }, 30_000);

  it('says it after the removal when there was no room to say it before', async () => {
    await tear(rename, 1);
    await cache('drive');
    // Less room than the notice takes, even with the LRU entry the room is made from gone.
    await fill(10);
    const torn = snapshot();

    const writes = record();
    const repo = worker();
    try {
      await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });
    } finally {
      writes.restore();
    }
    await repo.lock({ flush: false });
    expect(writes.calls).toEqual([
      [SET_ASIDE],
      [NOTICE],
      [THUMBS_LRU],
      ['remove', thumbKey('held-1')],
      [NOTICE],
      [SET_ASIDE],
      [LOCAL_KEYS.meta, NOTICE],
    ]);
    expect(taken(torn, snapshot())).toEqual([thumbKey('held-1')]);
    expect(snapshot()[NOTICE]).toEqual({ missing: false, evicted: true });
  }, 30_000);

  it('cannot say it when there was no room to say it before and the worker ends right after the removal', async () => {
    // The one cut left untold (§5.4.2, *Restartable*): what was removed is recorded nowhere.
    await tear(rename, 1);
    await cache('drive');
    await fill(10);
    const torn = snapshot();

    const restore = failAfterRoomMade(GONE);
    try {
      await expect(worker().unlock(PASSWORD)).rejects.toThrow(VaultDamagedError);
    } finally {
      restore();
    }
    expect(taken(torn, snapshot())).toEqual([thumbKey('held-1')]);
    expect(snapshot()[NOTICE]).toBeUndefined();

    const repo = worker();
    await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: false });
    await repo.lock({ flush: false });
  }, 30_000);

  it('makes the room again at the next unlock when the worker ended halfway through making it', async () => {
    await tear(rename, 1);
    await cache('drive');
    await fill();
    const torn = snapshot();

    // The LRU map loses the entry; the bytes are the removal a dead worker never makes.
    const area = mock.storage.local;
    const { remove } = area;
    area.remove = () => Promise.reject(new Error(GONE));
    try {
      await expect(worker().unlock(PASSWORD)).rejects.toThrow(VaultDamagedError);
    } finally {
      area.remove = remove;
    }
    const cut = snapshot();
    expect(taken(torn, cut)).toEqual([]);
    expect(cut[THUMBS_LRU]).toEqual({ pending: 1, 'held-2': 3, 'held-3': 4 });
    expect(cut[SET_ASIDE]).toBeUndefined();
    expect(cut[NOTICE]).toEqual({ missing: false, evicted: true });

    // Bytes with no LRU entry go first: the same picture, and no other.
    const writes = record();
    const repo = worker();
    try {
      await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });
    } finally {
      writes.restore();
    }
    await repo.lock({ flush: false });
    expect(writes.calls).toEqual([
      [SET_ASIDE],
      [NOTICE],
      ['remove', thumbKey('held-1')],
      [SET_ASIDE],
      [LOCAL_KEYS.meta, NOTICE],
    ]);
    expect(taken(torn, snapshot())).toEqual([thumbKey('held-1')]);
  }, 30_000);

  it('takes what it said it would at the next unlock, when the worker ended after saying it', async () => {
    await tear(rename, 1);
    await cache('drive');
    await fill();
    const torn = snapshot();

    // The notice lands; the LRU map is the write a dead worker never makes.
    const area = mock.storage.local;
    const { set } = area;
    area.set = (items) => (THUMBS_LRU in items ? Promise.reject(new Error(GONE)) : set(items));
    try {
      await expect(worker().unlock(PASSWORD)).rejects.toThrow(VaultDamagedError);
    } finally {
      area.set = set;
    }
    const cut = snapshot();
    expect(taken(torn, cut)).toEqual([]);
    expect(cut[THUMBS_LRU]).toEqual(torn[THUMBS_LRU]);
    expect(cut[NOTICE]).toEqual({ missing: false, evicted: true });

    // Shorter of room than before, by the notice: the same picture goes, and the sentence is true.
    const repo = worker();
    await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: false, evicted: true });
    await repo.lock({ flush: false });
    expect(taken(torn, snapshot())).toEqual([thumbKey('held-1')]);
  }, 30_000);
});

/* ------------------------------------------------------------------ hostile input */

describe('damaged records nobody wrote on purpose', () => {
  /** A bucket sealed under this vault's keys, for slot `index`, with whatever payload is given. */
  async function sealed(
    index: number,
    payload: unknown,
    under: BucketKeys = keys,
  ): Promise<string> {
    const { sealed: bytes } = await sealBucket(
      under.items,
      under.hmac,
      index,
      payload as BucketPayload,
    );
    return toBase64Url(bytes);
  }

  function item(overrides: Partial<VaultItem> & Record<string, unknown>): Record<string, unknown> {
    return {
      type: 'bookmark',
      id: id.z,
      parentId: 'root',
      title: 'Planted',
      url: 'https://example.org/planted',
      createdAt: NOW,
      updatedAt: NOW,
      order: 'a0',
      rev: 1_000,
      ...overrides,
    };
  }

  async function open(): Promise<unknown> {
    const header = parseHeader(mock.storage.local.snapshot()[LOCAL_KEYS.meta]);
    return await openStored(header, keys, { proven: true, now: NOW }).then(
      (opened) => opened,
      (error: unknown) => error,
    );
  }

  type Verdict = 'repaired' | 'repaired, may be missing' | 'whole' | 'refused';

  /** Each case starts from the torn A state (bucket X rewritten, header not) unless it says whole. */
  const cases: readonly (readonly [string, 'torn' | 'whole', () => Promise<void>, Verdict])[] = [
    [
      'the torn bucket cut in half',
      'torn',
      async () => {
        const value = mock.storage.local.snapshot()[bucketKey(bucket.x)] as string;
        await mock.storage.local.set({ [bucketKey(bucket.x)]: value.slice(0, value.length >> 1) });
      },
      'refused',
    ],
    [
      'the torn bucket cut to one byte short',
      'torn',
      async () => {
        const value = mock.storage.local.snapshot()[bucketKey(bucket.x)] as string;
        await mock.storage.local.set({ [bucketKey(bucket.x)]: value.slice(0, -2) });
      },
      'refused',
    ],
    [
      "another slot's bucket in the torn one's place",
      'torn',
      async () => {
        const other = mock.storage.local.snapshot()[bucketKey(bucket.y)] as string;
        await mock.storage.local.set({ [bucketKey(bucket.x)]: other });
      },
      'refused',
    ],
    [
      "another vault's bucket in the torn one's place",
      'torn',
      async () => {
        const otherDek = generateDek();
        const other = {
          items: await subkey(otherDek, 'items'),
          hmac: await subkey(otherDek, 'hmac'),
        };
        const value = await sealed(bucket.x, { items: [item({ id: id.x })] }, other);
        await mock.storage.local.set({ [bucketKey(bucket.x)]: value });
      },
      'refused',
    ],
    ...(
      [
        ['a number', 42],
        ['an object', { 0: 1 }],
        ['null', null],
        ['an array', ['AAAA']],
        ['an empty string', ''],
        ['not base64url', '%%% not base64 %%%'],
      ] as const
    ).map(
      ([what, value]) =>
        [
          `the torn bucket stored as ${what}`,
          'torn',
          async () => {
            await mock.storage.local.set({ [bucketKey(bucket.x)]: value });
          },
          'refused',
        ] as const,
    ),
    [
      'a listed bucket that opens to no items array',
      'torn',
      async () => {
        await mock.storage.local.set({
          [bucketKey(bucket.x)]: await sealed(bucket.x, { things: [] }),
        });
      },
      'refused',
    ],
    [
      'a listed bucket whose item the schema refuses',
      'torn',
      async () => {
        await mock.storage.local.set({
          [bucketKey(bucket.x)]: await sealed(bucket.x, { items: [item({ id: id.x, url: 42 })] }),
        });
      },
      'refused',
    ],
    [
      'a bucket table with an entry twice',
      'torn',
      async () => {
        const header = storedHeader();
        const buckets = header.buckets.map((meta) => (meta.i === 15 ? { ...meta, i: 14 } : meta));
        await mock.storage.local.set({ [LOCAL_KEYS.meta]: { ...header, buckets } });
      },
      'refused',
    ],
    [
      'a bucket table missing an entry',
      'torn',
      async () => {
        const header = storedHeader();
        const buckets = header.buckets.filter((meta) => meta.i !== bucket.z);
        await mock.storage.local.set({ [LOCAL_KEYS.meta]: { ...header, buckets } });
      },
      'refused',
    ],
    [
      'a bucket table with an index past the count',
      'torn',
      async () => {
        const header = storedHeader();
        const buckets = header.buckets.map((meta) =>
          meta.i === bucket.z ? { ...meta, i: 99 } : meta,
        );
        await mock.storage.local.set({ [LOCAL_KEYS.meta]: { ...header, buckets } });
      },
      'refused',
    ],
    [
      'a bucket table longer than the count',
      'torn',
      async () => {
        const header = storedHeader();
        await mock.storage.local.set({ [LOCAL_KEYS.meta]: { ...header, bucketCount: 8 } });
      },
      'refused',
    ],
    [
      'an entry with a negative part count',
      'torn',
      async () => {
        const header = storedHeader();
        const buckets = header.buckets.map((meta) =>
          meta.i === bucket.z ? { ...meta, parts: -1 } : meta,
        );
        await mock.storage.local.set({ [LOCAL_KEYS.meta]: { ...header, buckets } });
      },
      'refused',
    ],
    [
      'extra keys beside the buckets',
      'torn',
      async () => {
        await mock.storage.local.set({
          'vm.buckets.99': await sealed(99, { items: [item({})] }),
          'vm.buckets.x': 'junk',
          'vm.bucketsish': 42,
        });
      },
      'repaired',
    ],
    [
      "another vault's bucket in a slot listed as empty",
      'whole',
      async () => {
        const otherDek = generateDek();
        const other = {
          items: await subkey(otherDek, 'items'),
          hmac: await subkey(otherDek, 'hmac'),
        };
        await mock.storage.local.set({
          [bucketKey(bucket.z)]: await sealed(bucket.z, { items: [item({})] }, other),
        });
      },
      'whole',
    ],
    [
      'junk in a slot listed as empty',
      'whole',
      async () => {
        await mock.storage.local.set({ [bucketKey(bucket.z)]: 'junk' });
      },
      'whole',
    ],
    [
      'a slot listed as empty holding items no newer than its entry',
      'whole',
      async () => {
        const entry = storedHeader().buckets[bucket.z]!;
        await mock.storage.local.set({
          [bucketKey(bucket.z)]: await sealed(bucket.z, { items: [item({ rev: entry.rev })] }),
        });
      },
      'whole',
    ],
    [
      'a slot listed as empty whose item gives its revision as a string',
      'whole',
      async () => {
        await mock.storage.local.set({
          [bucketKey(bucket.z)]: await sealed(bucket.z, {
            items: [item({ rev: '1000' as never })],
          }),
        });
      },
      'whole',
    ],
    [
      'a slot listed as empty that opens to no items array',
      'whole',
      async () => {
        await mock.storage.local.set({
          [bucketKey(bucket.z)]: await sealed(bucket.z, { rev: 1_000 }),
        });
      },
      'whole',
    ],
    [
      "another vault's bucket in a slot listed as empty, beside a torn one",
      'torn',
      async () => {
        const otherDek = generateDek();
        const other = {
          items: await subkey(otherDek, 'items'),
          hmac: await subkey(otherDek, 'hmac'),
        };
        await mock.storage.local.set({
          [bucketKey(bucket.z)]: await sealed(bucket.z, { items: [item({})] }, other),
        });
      },
      'repaired',
    ],
    [
      'a slot listed as empty holding items no newer than its entry, beside a torn one',
      'torn',
      async () => {
        const entry = storedHeader().buckets[bucket.z]!;
        await mock.storage.local.set({
          [bucketKey(bucket.z)]: await sealed(bucket.z, { items: [item({ rev: entry.rev })] }),
        });
      },
      'repaired, may be missing',
    ],
    [
      'a slot listed as empty opening to no items, beside a torn one',
      'torn',
      async () => {
        await mock.storage.local.set({
          [bucketKey(bucket.z)]: await sealed(bucket.z, { items: [] }),
        });
      },
      'repaired',
    ],
    [
      'a slot listed as empty holding an item newer than its entry',
      'whole',
      async () => {
        await mock.storage.local.set({
          [bucketKey(bucket.z)]: await sealed(bucket.z, { items: [item({})] }),
        });
      },
      'repaired',
    ],
  ];

  it.each(cases)('%s', async (_name, start, damage, verdict) => {
    if (start === 'torn') await tear(rename, 1);
    await damage();
    const before = snapshot();

    const outcome = await open();
    if (verdict === 'refused') {
      expect(outcome).toBeInstanceOf(VaultDamagedError);
      expect((outcome as VaultDamagedError).repairable).toBe(false);
      expect(snapshot()).toEqual(before);
      return;
    }
    expect(outcome).not.toBeInstanceOf(Error);
    const { repaired } = outcome as { repaired: unknown };
    if (verdict === 'whole') {
      expect(repaired).toBeNull();
      expect(snapshot()).toEqual(before);
    } else {
      expect(repaired).toEqual({
        missing: verdict === 'repaired, may be missing',
        evicted: false,
      });
      // Whatever the repaired header still lists as empty and was stored, kept byte for byte.
      const aside = snapshot()[SET_ASIDE] as Record<string, unknown>;
      expect(aside[LOCAL_KEYS.meta]).toEqual(before[LOCAL_KEYS.meta]);
      for (const meta of storedHeader().buckets) {
        const key = bucketKey(meta.i);
        if (meta.parts === 0 && before[key] !== undefined) expect(aside[key]).toEqual(before[key]);
      }
    }
  });

  it('refuses a header whose fields are the wrong types before any key is derived', async () => {
    await tear(rename, 1);
    const header = storedHeader();
    for (const broken of [
      { ...header, buckets: header.buckets.map((meta) => ({ ...meta, tag: 7 })) },
      { ...header, buckets: 'all of them' },
      { ...header, vaultRev: '12' },
      { ...header, wrappedDek: null },
    ]) {
      await mock.storage.local.set({ [LOCAL_KEYS.meta]: broken });
      const before = snapshot();
      // Thrown by the header parse, ahead of PBKDF2: cheap, and never a repair.
      const failure = await worker()
        .unlock(PASSWORD)
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CorruptVaultError);
      expect(failure).not.toBeInstanceOf(VaultDamagedError);
      expect(snapshot()).toEqual(before);
    }
  });

  it('refuses to go on when the wrapping on disk is not the one the password opened', async () => {
    await tear(rename, 1);
    const header = storedHeader();
    const proven = { ...header, wrappedDek: { ...header.wrappedDek, iv: 'AAAAAAAAAAAAAAAA' } };
    const before = snapshot();
    await expect(openStored(proven, keys, { proven: true, now: NOW })).rejects.toThrow(
      VaultStateError,
    );
    expect(snapshot()).toEqual(before);
  });
});

function flipLastByte(value: string): string {
  const last = value.at(-1) === 'A' ? 'B' : 'A';
  return value.slice(0, -1) + last;
}
