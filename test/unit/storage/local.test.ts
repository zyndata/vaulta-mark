import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fromBase64Url, toBase64Url } from '../../../src/crypto/codec.js';
import { CorruptVaultError } from '../../../src/crypto/errors.js';
import { sha256 } from '../../../src/crypto/hash.js';
import {
  LOCAL_KEYS,
  CACHE_HEADROOM,
  REPAIR_ROOM_MARGIN,
  bucketKey,
  clearOnDrive,
  clearPushStarted,
  clearVault,
  clearWaitingOn,
  forgetOnDrive,
  listIconNames,
  listOnDrive,
  listThumbIds,
  listVaultKeys,
  localBytesInUse,
  makeRoomForRepair,
  noteOnDrive,
  oldestViewedFirst,
  onDriveEpoch,
  onDriveKey,
  parseHeader,
  parseRepairNotice,
  readBase,
  readBaseMeta,
  readBucket,
  readBuckets,
  readHeader,
  readHistoryRecord,
  readOnboarding,
  readPastSalts,
  readClockSeen,
  readPushStarted,
  readSettings,
  readWaitingOn,
  readWrappingRecords,
  refusedForRoom,
  rememberPastSalt,
  takeRepairNotice,
  writeBase,
  writeBucketsWithHeader,
  writeConflicts,
  writeHeader,
  writeHistoryRecord,
  writeOnboarding,
  writeClockSeen,
  writePasswordNotice,
  writePushStarted,
  writeRepairedHeader,
  writeRollback,
  writeSettings,
  writeWaitingOn,
  type RepairWrites,
} from '../../../src/storage/local.js';
import {
  DEFAULT_SETTINGS,
  DETAIL_WIDTH,
  IDLE_TIMEOUT_NEVER,
  SIDEBAR_WIDTH,
  VAULT_MAGIC,
  type VaultHeader,
} from '../../../src/vault/types.js';
import { notedNames, notesOf } from '../../helpers/on-drive.js';
import {
  installChromeMock,
  itemBytes,
  uninstallChromeMock,
  type ChromeMock,
} from '../../mocks/chrome.js';

let mock: ChromeMock;

const HEADER: VaultHeader = {
  magic: VAULT_MAGIC,
  schemaVersion: 2,
  kdf: { alg: 'PBKDF2-HMAC-SHA256', iterations: 600_000, salt: toBase64Url(new Uint8Array(32)) },
  wrappedDek: { iv: 'AAAAAAAAAAAAAAAA', ct: 'A'.repeat(64) },
  vaultRev: 1,
  bucketCount: 2,
  buckets: [
    { i: 0, rev: 1, parts: 0, tag: 'AAAAAAAAAAA' },
    { i: 1, rev: 1, parts: 0, tag: 'AAAAAAAAAAA' },
  ],
  createdAt: 1,
  updatedAt: 1,
  deviceId: 'device-1',
};

beforeEach(() => {
  mock = installChromeMock();
});

afterEach(() => {
  uninstallChromeMock();
});

describe('header', () => {
  it('round-trips', async () => {
    expect(await readHeader()).toBeNull();
    await writeHeader(HEADER);
    expect(await readHeader()).toEqual(HEADER);
  });

  it('is stored in the clear, by necessity and by design', async () => {
    await writeHeader(HEADER);
    // The KDF parameters cannot sit behind the key they are needed to derive (ARCHITECTURE §3.1).
    const stored = mock.storage.local.snapshot()[LOCAL_KEYS.meta] as VaultHeader;
    expect(stored.kdf.iterations).toBe(600_000);
  });

  it('rejects anything that is not a VaultaMark header', () => {
    expect(() => parseHeader(null)).toThrow(CorruptVaultError);
    expect(() => parseHeader('nope')).toThrow(CorruptVaultError);
    expect(() => parseHeader({ ...HEADER, magic: 'SOMETHINGELSE' })).toThrow(CorruptVaultError);
  });

  it('rejects a header with a field of the wrong type', () => {
    expect(() => parseHeader({ ...HEADER, vaultRev: 'one' })).toThrow(CorruptVaultError);
    expect(() => parseHeader({ ...HEADER, deviceId: 7 })).toThrow(CorruptVaultError);
    expect(() => parseHeader({ ...HEADER, kdf: { alg: 'x' } })).toThrow(CorruptVaultError);
    expect(() => parseHeader({ ...HEADER, kdf: null })).toThrow(CorruptVaultError);
    expect(() => parseHeader({ ...HEADER, wrappedDek: { iv: 'a' } })).toThrow(CorruptVaultError);
    expect(() => parseHeader({ ...HEADER, wrappedDek: null })).toThrow(CorruptVaultError);
    expect(() => parseHeader({ ...HEADER, buckets: 'nope' })).toThrow(CorruptVaultError);
    expect(() => parseHeader({ ...HEADER, buckets: [{ i: 0 }] })).toThrow(CorruptVaultError);
    expect(() => parseHeader({ ...HEADER, buckets: [null] })).toThrow(CorruptVaultError);
  });

  it('does not reject a newer schema version — the repository owns that decision', () => {
    expect(() => parseHeader({ ...HEADER, schemaVersion: 99 })).not.toThrow();
  });
});

describe('buckets', () => {
  it('round-trips sealed bytes as base64url', async () => {
    const bytes = new Uint8Array([1, 2, 3, 250]);
    await writeBucketsWithHeader(new Map([[3, bytes]]), HEADER);
    expect([...(await readBucket(3))!]).toEqual([...bytes]);
    // Stored as a string: `storage.local` JSON-encodes its values, so a Uint8Array would come
    // back as {"0":1,…} at five bytes of quota per byte of ciphertext.
    expect(typeof mock.storage.local.snapshot()[bucketKey(3)]).toBe('string');
  });

  it('returns null for a bucket that was never stored', async () => {
    expect(await readBucket(9)).toBeNull();
    expect((await readBuckets([9, 10])).size).toBe(0);
  });

  it('removes a bucket when it is written as null', async () => {
    await writeBucketsWithHeader(new Map([[3, new Uint8Array([1])]]), HEADER);
    await writeBucketsWithHeader(new Map([[3, null]]), HEADER);
    expect(await readBucket(3)).toBeNull();
  });

  it('writes the buckets and their header in one set call, and removes emptied ones after', async () => {
    // One call is the crash safety, not an optimisation: storage keeps one copy of a bucket, so a
    // header that landed without its buckets — or the other way round — describes nothing stored.
    await writeBucketsWithHeader(new Map([[2, new Uint8Array([9])]]), HEADER);
    const calls: string[][] = [];
    const { set, remove } = mock.storage.local;
    mock.storage.local.set = (items) => {
      calls.push(['set', ...Object.keys(items)]);
      return set(items);
    };
    mock.storage.local.remove = (keys) => {
      calls.push(['remove', ...(typeof keys === 'string' ? [keys] : keys)]);
      return remove(keys);
    };
    await writeBucketsWithHeader(
      new Map([
        [0, new Uint8Array([1])],
        [1, new Uint8Array([2])],
        [2, null],
      ]),
      { ...HEADER, vaultRev: 2 },
    );
    expect(calls).toEqual([
      ['set', bucketKey(0), bucketKey(1), LOCAL_KEYS.meta],
      ['remove', bucketKey(2)],
    ]);
    expect((await readHeader())?.vaultRev).toBe(2);
  });

  it('leaves nothing changed when that one call fails', async () => {
    await writeBucketsWithHeader(new Map([[0, new Uint8Array([1])]]), HEADER);
    const before = structuredClone(mock.storage.local.snapshot());
    mock.storage.local.set = () => Promise.reject(new Error('IO error'));
    await expect(
      writeBucketsWithHeader(new Map([[0, new Uint8Array([2])]]), { ...HEADER, vaultRev: 2 }),
    ).rejects.toThrow('IO error');
    expect(mock.storage.local.snapshot()).toEqual(before);
  });

  it('reports a bucket of the wrong stored type as corruption', async () => {
    await mock.storage.local.set({ [bucketKey(2)]: 42 });
    await expect(readBucket(2)).rejects.toThrow(CorruptVaultError);
    await expect(readBuckets([2])).rejects.toThrow(CorruptVaultError);
  });
});

describe('merge base', () => {
  it('round-trips the sealed base and its plaintext bookkeeping', async () => {
    expect(await readBase()).toBeNull();
    expect(await readBaseMeta()).toBeNull();

    const sealed = new Uint8Array([9, 8, 7]);
    const meta = {
      lastSyncedRev: 4,
      providerId: 'chrome' as const,
      syncedAt: 5,
      remoteHash: 'aGFzaA',
    };
    await writeBase(sealed, meta);
    expect([...(await readBase())!]).toEqual([...sealed]);
    expect(await readBaseMeta()).toEqual(meta);
  });

  it('reports a base of the wrong stored type as corruption', async () => {
    await mock.storage.local.set({ [LOCAL_KEYS.base]: 42 });
    await expect(readBase()).rejects.toThrow(CorruptVaultError);
  });
});

describe('replaced wrappings', () => {
  it('remembers each salt once, the latest last', async () => {
    expect(await readPastSalts()).toEqual([]);
    await rememberPastSalt('one');
    await rememberPastSalt('two');
    await rememberPastSalt('one');
    expect(await readPastSalts()).toEqual(['two', 'one']);
  });

  it('keeps the latest 32, so a record nothing prunes stays bounded', async () => {
    for (let index = 0; index < 40; index++) await rememberPastSalt(`salt-${String(index)}`);
    const kept = await readPastSalts();
    expect(kept).toHaveLength(32);
    expect(kept[0]).toBe('salt-8');
    expect(kept.at(-1)).toBe('salt-39');
  });

  // Never a reason to fail a password change or a merge: the worst a damaged record costs is a
  // later migration's knowledge of a wrapping, and that falls back to the base.
  it('reads anything damaged as an empty record, or as the salts it can still read', async () => {
    await mock.storage.local.set({ [LOCAL_KEYS.pastSalts]: 'one' });
    expect(await readPastSalts()).toEqual([]);
    await mock.storage.local.set({ [LOCAL_KEYS.pastSalts]: ['one', 7, null, 'two'] });
    expect(await readPastSalts()).toEqual(['one', 'two']);
  });

  it('goes with everything else when the vault does', async () => {
    await rememberPastSalt('one');
    await clearVault();
    expect(await readPastSalts()).toEqual([]);
  });
});

/* ARCHITECTURE §6.3: a password change made here, and one that another computer's replaced. */
describe('the wrapping made here, and the notice of one replaced', () => {
  it('notes the wrapping a change made in the same write as the one it replaced', async () => {
    const writes: string[][] = [];
    const set = mock.storage.local.set;
    mock.storage.local.set = (items) => {
      writes.push(Object.keys(items).sort());
      return set(items);
    };
    try {
      await rememberPastSalt('old', 'new');
      await rememberPastSalt('merged');
    } finally {
      mock.storage.local.set = set;
    }
    expect(writes).toEqual([[LOCAL_KEYS.ownWrapping, LOCAL_KEYS.pastSalts], [LOCAL_KEYS.pastSalts]]);
    expect(await readWrappingRecords()).toEqual({ own: 'new', notice: null, past: ['old', 'merged'] });
  });

  it('keeps a notice until it is taken off, and the vault going takes both', async () => {
    await rememberPastSalt('old', 'new');
    await writePasswordNotice('theirs');
    expect((await readWrappingRecords()).notice).toBe('theirs');
    await writePasswordNotice(null);
    expect((await readWrappingRecords()).notice).toBeNull();
    await writePasswordNotice('theirs');
    await clearVault({ keepDevice: true });
    expect(await readWrappingRecords()).toEqual({ own: null, notice: null, past: [] });
  });

  // A damaged record is no record: what that costs is a sentence, never a password.
  it.each([
    ['a notice that is not an object', 'theirs'],
    ['a notice of null', null],
    ['a notice with no salt', {}],
    ['a notice whose salt is not text', { salt: 7 }],
  ])('reads %s as no notice', async (_what, raw) => {
    await mock.storage.local.set({ [LOCAL_KEYS.passwordNotice]: raw, [LOCAL_KEYS.ownWrapping]: 7 });
    expect(await readWrappingRecords()).toEqual({ own: null, notice: null, past: [] });
  });

  // From a push's first byte the change it carries may be in the sync area whatever answer comes
  // back, so it is no longer a change that never left (§6.3). Its record goes before the push's.
  it('forgets the wrapping made here once a push carrying it begins, and no other', async () => {
    const started = { providerId: 'drive', over: null, overVersion: null, rev: 2, touched: [] } as const;
    await rememberPastSalt('old', 'new');
    await writePushStarted(started);
    await writePushStarted(started, 'another');
    expect((await readWrappingRecords()).own).toBe('new');

    const writes: string[] = [];
    const { set, remove } = mock.storage.local;
    mock.storage.local.set = (items) => {
      writes.push(...Object.keys(items));
      return set(items);
    };
    mock.storage.local.remove = (keys) => {
      writes.push(...[keys].flat().map((key) => `-${key}`));
      return remove(keys);
    };
    await writePushStarted(started, 'new');
    expect(writes).toEqual([`-${LOCAL_KEYS.ownWrapping}`, LOCAL_KEYS.pushStarted]);
    expect(await readWrappingRecords()).toEqual({ own: null, notice: null, past: ['old'] });
  });

  // A push that went out with the record still there could be told later that it lost.
  it('refuses the push when the wrapping it carries cannot be forgotten', async () => {
    await rememberPastSalt('old', 'new');
    mock.storage.local.remove = () => Promise.reject(new Error('storage is gone'));
    await expect(
      writePushStarted({ providerId: 'chrome', over: null, overVersion: null, rev: 2, touched: [] }, 'new'),
    ).rejects.toThrow('storage is gone');
    expect(await readPushStarted()).toBeNull();
  });

  it('never throws, even when storage does', async () => {
    mock.storage.local.get = () => Promise.reject(new Error('storage is gone'));
    mock.storage.local.set = () => Promise.reject(new Error('storage is gone'));
    mock.storage.local.remove = () => Promise.reject(new Error('storage is gone'));
    await expect(readWrappingRecords()).resolves.toEqual({ own: null, notice: null, past: [] });
    await expect(writePasswordNotice('theirs')).resolves.toBeUndefined();
    await expect(writePasswordNotice(null)).resolves.toBeUndefined();
  });
});

describe("a repair's notice", () => {
  it('lands with the header, and is taken once', async () => {
    await writeRepairedHeader(HEADER, { missing: true, evicted: true });
    expect(await readHeader()).toEqual(HEADER);
    expect(await takeRepairNotice()).toEqual({ missing: true, evicted: true });
    expect(await takeRepairNotice()).toBeNull();
    expect(mock.storage.local.snapshot()).not.toHaveProperty(LOCAL_KEYS.repairNotice);
  });

  // Only a repair writes one. Anything else in that slot is damage, and the sentence that is wrong
  // the safe way is "some bookmarks may be missing", not silence. "Previews were removed" is said
  // only when a repair wrote it: told wrongly, it sends the person to refresh pages for nothing —
  // and a notice written before the flag existed removed nothing.
  it.each([
    [{ missing: false }, false, false],
    [{ missing: true }, true, false],
    [{ missing: false, evicted: true }, false, true],
    [{ missing: true, evicted: true }, true, true],
    [{ missing: false, evicted: false }, false, false],
    [{ evicted: true }, true, true],
    [{ missing: false, evicted: 'yes' }, false, false],
    [{ missing: false, evicted: 1 }, false, false],
    [{}, true, false],
    [{ missing: 'no' }, true, false],
    [{ missing: 0 }, true, false],
    [null, true, false],
    ['missing', true, false],
    [7, true, false],
    [[], true, false],
  ])('reads %j as missing: %s, evicted: %s', (raw, missing, evicted) => {
    expect(parseRepairNotice(raw)).toEqual({ missing, evicted });
  });

  it('reads an absent notice as none', () => {
    expect(parseRepairNotice(undefined)).toBeNull();
  });

  it('goes with everything else when the vault does', async () => {
    await writeRepairedHeader(HEADER, { missing: false, evicted: true });
    await clearVault({ keepDevice: true });
    expect(await takeRepairNotice()).toBeNull();
  });
});

describe('an unfinished push', () => {
  it('is recorded, read back and cleared', async () => {
    expect(await readPushStarted()).toBeNull();
    await writePushStarted({
      providerId: 'chrome',
      over: 'stamp',
      overVersion: null,
      rev: 7,
      touched: [0, 3],
    });
    expect(await readPushStarted()).toEqual({
      providerId: 'chrome',
      over: 'stamp',
      overVersion: null,
      rev: 7,
      touched: [0, 3],
    });
    await writePushStarted({ providerId: 'drive', over: 'md5', overVersion: '12', rev: 1, touched: [] });
    expect(await readPushStarted()).toEqual({
      providerId: 'drive',
      over: 'md5',
      overVersion: '12',
      rev: 1,
      touched: [],
    });
    await clearPushStarted();
    expect(await readPushStarted()).toBeNull();
  });

  // A record read wrongly would have this install push over a remote it never merged, so anything
  // short of the exact shape is no record: the remote is then waited for, which loses nothing.
  it('reads anything damaged as no record at all', async () => {
    for (const damaged of [
      'chrome',
      null,
      [],
      { providerId: 'dropbox', over: null, rev: 1 },
      { providerId: 'chrome', over: 7, rev: 1 },
      { providerId: 'chrome', over: null, rev: '1' },
      { providerId: 'chrome', over: null },
      { providerId: 'drive', over: 'md5', overVersion: 12, rev: 1 },
      { providerId: 'chrome', over: 'stamp', overVersion: null, rev: 1, touched: 2 },
      { providerId: 'chrome', over: 'stamp', overVersion: null, rev: 1, touched: ['2'] },
      { providerId: 'chrome', over: 'stamp', overVersion: null, rev: 1, touched: [1.5] },
      { providerId: 'chrome', over: 'stamp', overVersion: null, rev: 1, touched: [-1] },
    ]) {
      await mock.storage.local.set({ [LOCAL_KEYS.pushStarted]: damaged });
      expect(await readPushStarted()).toBeNull();
    }
  });

  // One kept before Drive's change count was: no count to be one change past, so it matches no file.
  it('reads a record with no change count as having none', async () => {
    await mock.storage.local.set({
      [LOCAL_KEYS.pushStarted]: { providerId: 'drive', over: 'md5', rev: 3 },
    });
    expect(await readPushStarted()).toEqual({
      providerId: 'drive',
      over: 'md5',
      overVersion: null,
      rev: 3,
      touched: [],
    });
  });

  // One kept before its buckets were: it names none, so on Chrome sync it finishes nothing.
  it('reads a record with no buckets as having touched none', async () => {
    await mock.storage.local.set({
      [LOCAL_KEYS.pushStarted]: { providerId: 'chrome', over: 'stamp', overVersion: null, rev: 3 },
    });
    expect((await readPushStarted())?.touched).toEqual([]);
  });

  it('goes with everything else when the vault does', async () => {
    await writePushStarted({ providerId: 'chrome', over: null, overVersion: null, rev: 1, touched: [] });
    await clearVault();
    expect(await readPushStarted()).toBeNull();
  });
});

describe('a synced copy waited on', () => {
  it('is recorded, read back and cleared', async () => {
    expect(await readWaitingOn()).toBeNull();
    await writeWaitingOn({
      providerId: 'drive',
      stamp: '4:md5:12',
      since: 1_800_000_000_000,
      seen: 1_800_000_060_000,
    });
    expect(await readWaitingOn()).toEqual({
      providerId: 'drive',
      stamp: '4:md5:12',
      since: 1_800_000_000_000,
      seen: 1_800_000_060_000,
    });
    await clearWaitingOn();
    expect(await readWaitingOn()).toBeNull();
  });

  // No reading is earlier than the start, and a record that has none is read as having taken it.
  it('reads the latest reading as no earlier than the start', async () => {
    await mock.storage.local.set({ [LOCAL_KEYS.waitingOn]: { providerId: 'chrome', stamp: 's', since: 5 } });
    expect(await readWaitingOn()).toEqual({ providerId: 'chrome', stamp: 's', since: 5, seen: 5 });
    await mock.storage.local.set({
      [LOCAL_KEYS.waitingOn]: { providerId: 'chrome', stamp: 's', since: 5, seen: 3 },
    });
    expect(await readWaitingOn()).toEqual({ providerId: 'chrome', stamp: 's', since: 5, seen: 5 });
  });

  // Read wrongly, it could offer to replace a copy too early: anything short of the exact shape is
  // no record, and the wait starts again from the next sync that finds the copy so.
  it('reads anything damaged as no record at all', async () => {
    for (const damaged of [
      'drive',
      null,
      [],
      { providerId: 'dropbox', stamp: 's', since: 1 },
      { providerId: 'chrome', stamp: 7, since: 1 },
      { providerId: 'chrome', stamp: '', since: 1 },
      { providerId: 'chrome', stamp: 's', since: '1' },
      { providerId: 'chrome', stamp: 's', since: Number.NaN },
      { providerId: 'chrome', stamp: 's' },
      { providerId: 'chrome', stamp: 's', since: 1, seen: '2' },
      { providerId: 'chrome', stamp: 's', since: 1, seen: Number.POSITIVE_INFINITY },
    ]) {
      await mock.storage.local.set({ [LOCAL_KEYS.waitingOn]: damaged });
      expect(await readWaitingOn()).toBeNull();
    }
  });

  it('goes with everything else when the vault does', async () => {
    await writeWaitingOn({ providerId: 'chrome', stamp: 's', since: 1, seen: 1 });
    await clearVault();
    expect(await readWaitingOn()).toBeNull();
  });
});

describe('the clock a sync noted', () => {
  it('is recorded and read back', async () => {
    expect(await readClockSeen()).toBeNull();
    await writeClockSeen(1_800_000_000_000);
    expect(await readClockSeen()).toBe(1_800_000_000_000);
    expect((await mock.storage.local.get(LOCAL_KEYS.clockSeen))[LOCAL_KEYS.clockSeen]).toBe(
      1_800_000_000_000,
    );
  });

  // A note read wrongly is a floor under the next wait that is not there, or one that is too high.
  it('reads anything that is not a finite number as no note', async () => {
    for (const damaged of ['1800000000000', null, [], {}, Number.NaN, Number.POSITIVE_INFINITY]) {
      await mock.storage.local.set({ [LOCAL_KEYS.clockSeen]: damaged });
      expect(await readClockSeen()).toBeNull();
    }
  });

  it('goes with everything else when the vault does', async () => {
    await writeClockSeen(1);
    await clearVault();
    expect(await readClockSeen()).toBeNull();
  });

  // An adoption over this vault erases the vault, not this computer's clock (§6.3, §6.5.1) — nor its
  // settings or the setup guide's progress, the other two records of this computer and no vault.
  it('stays through the erase an adoption runs, with the settings and the setup progress', async () => {
    await writeBucketsWithHeader(new Map([[0, new Uint8Array([1])]]), HEADER);
    await writeWaitingOn({ providerId: 'chrome', stamp: 's', since: 1, seen: 1 });
    await writeClockSeen(1_800_000_000_000);
    await writeSettings({ ...DEFAULT_SETTINGS, toolbarIcon: 'folder', idleTimeoutMinutes: 1 });
    await writeOnboarding({ completedAt: 1, step: 4, incognitoSkipped: true });
    await mock.storage.local.set({ 'unrelated.key': 'kept' });

    await clearVault({ keepDevice: true });
    expect((await listVaultKeys()).sort()).toEqual(
      [LOCAL_KEYS.clockSeen, LOCAL_KEYS.onboarding, LOCAL_KEYS.settings].sort(),
    );
    expect(await readClockSeen()).toBe(1_800_000_000_000);
    expect(await readSettings()).toMatchObject({ toolbarIcon: 'folder', idleTimeoutMinutes: 1 });
    expect(await readOnboarding()).toEqual({ completedAt: 1, step: 4, incognitoSkipped: true });
    expect(mock.storage.local.snapshot()['unrelated.key']).toBe('kept');

    // A destroy takes them too: afterwards there is nothing left.
    await clearVault();
    expect(await listVaultKeys()).toEqual([]);
  });
});

describe('settings', () => {
  it('returns the defaults when nothing is stored', async () => {
    expect(await readSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('pins the out-of-the-box lock posture', () => {
    // Spelled out rather than left to `DEFAULT_SETTINGS`: this is what a user gets without touching
    // anything, and moving either of them should have to be a deliberate edit here.
    expect(DEFAULT_SETTINGS.idleTimeoutMinutes).toBe(10);
    // Off: it fires on every focus loss, which is a password prompt per alt-tab. Offered, not
    // imposed — the idle timeout already covers walking away from the machine.
    expect(DEFAULT_SETTINGS.lockOnBrowserBlur).toBe(false);
  });

  it('round-trips', async () => {
    const settings = { ...DEFAULT_SETTINGS, theme: 'dark' as const, idleTimeoutMinutes: 30 };
    await writeSettings(settings);
    expect(await readSettings()).toEqual(settings);
  });

  it('keeps a zero idle timeout, which is how "never auto-lock" is stored', async () => {
    await writeSettings({ ...DEFAULT_SETTINGS, idleTimeoutMinutes: IDLE_TIMEOUT_NEVER });
    expect((await readSettings()).idleTimeoutMinutes).toBe(IDLE_TIMEOUT_NEVER);
  });

  it('never throws on a corrupted blob — a bad theme must not lock a user out', async () => {
    await mock.storage.local.set({
      [LOCAL_KEYS.settings]: { theme: 'chartreuse', idleTimeoutMinutes: -5, providerId: 42 },
    });
    expect(await readSettings()).toEqual(DEFAULT_SETTINGS);
    await mock.storage.local.set({
      [LOCAL_KEYS.settings]: { idleTimeoutMinutes: Number.POSITIVE_INFINITY },
    });
    expect((await readSettings()).idleTimeoutMinutes).toBe(DEFAULT_SETTINGS.idleTimeoutMinutes);
    await mock.storage.local.set({ [LOCAL_KEYS.settings]: 'not an object' });
    expect(await readSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('falls back to the shipped icon and re-normalises a stored tooltip', async () => {
    // Both ways, for the same reason a width is clamped both ways: a stored value is only as
    // trustworthy as the last thing that wrote it, and this one ends up on a `setTitle` call.
    await mock.storage.local.set({
      [LOCAL_KEYS.settings]: {
        ...DEFAULT_SETTINGS,
        toolbarIcon: 'aubergine',
        toolbarTitle: '  Reading   list  ',
      },
    });
    const settings = await readSettings();
    expect(settings.toolbarIcon).toBe(DEFAULT_SETTINGS.toolbarIcon);
    expect(settings.toolbarTitle).toBe('Reading list');

    await mock.storage.local.set({
      [LOCAL_KEYS.settings]: { ...DEFAULT_SETTINGS, toolbarTitle: 42 },
    });
    expect((await readSettings()).toolbarTitle).toBe('');
  });

  it('forces a stored pane width back into range', async () => {
    // A width is only as trustworthy as the last thing that wrote it, and a column of −4,000 px is
    // a manager nobody can use again without clearing storage by hand.
    await mock.storage.local.set({
      [LOCAL_KEYS.settings]: { ...DEFAULT_SETTINGS, sidebarWidth: -4_000, detailWidth: 99_999 },
    });
    const settings = await readSettings();
    expect(settings.sidebarWidth).toBe(SIDEBAR_WIDTH.min);
    expect(settings.detailWidth).toBe(DETAIL_WIDTH.max);

    await mock.storage.local.set({
      [LOCAL_KEYS.settings]: { ...DEFAULT_SETTINGS, sidebarWidth: 'wide' },
    });
    expect((await readSettings()).sidebarWidth).toBe(SIDEBAR_WIDTH.initial);
  });

  it("reads the quick menu's tab back, and anything else as the Recent list", async () => {
    await mock.storage.local.set({
      [LOCAL_KEYS.settings]: { ...DEFAULT_SETTINGS, popupView: 'folders' },
    });
    expect((await readSettings()).popupView).toBe('folders');
    // A profile written before the tab existed has no field at all.
    const older = Object.fromEntries(
      Object.entries(DEFAULT_SETTINGS).filter(([key]) => key !== 'popupView'),
    );
    await mock.storage.local.set({ [LOCAL_KEYS.settings]: older });
    expect((await readSettings()).popupView).toBe('recent');
    await mock.storage.local.set({
      [LOCAL_KEYS.settings]: { ...DEFAULT_SETTINGS, popupView: 'tree' },
    });
    expect((await readSettings()).popupView).toBe('recent');
  });

  it('holds no vault content', async () => {
    await writeSettings(DEFAULT_SETTINGS);
    const stored = JSON.stringify(mock.storage.local.snapshot()[LOCAL_KEYS.settings]);
    expect(stored).not.toMatch(/https?:/u);
  });
});

describe('clearVault', () => {
  it('removes every vm. key, including ones this phase does not write', async () => {
    await writeBucketsWithHeader(new Map([[0, new Uint8Array([1])]]), HEADER);
    await writeSettings(DEFAULT_SETTINGS);
    await mock.storage.local.set({ 'vm.thumbs.abc': 'sealed', 'unrelated.key': 'kept' });

    expect((await listVaultKeys()).length).toBeGreaterThan(3);
    await clearVault();
    expect(await listVaultKeys()).toEqual([]);
    expect(mock.storage.local.snapshot()['unrelated.key']).toBe('kept');
  });

  it('is a no-op on a profile with no vault', async () => {
    await expect(clearVault()).resolves.toBeUndefined();
  });

  // The history queue's sealed copy (§9): a destroy, and an adoption over this vault — whose key
  // could not open it anyway — both take it.
  it.each([
    ['a destroy', {}],
    ['an adoption', { keepDevice: true }],
  ])('erases the history queue’s sealed copy on %s', async (_name, options) => {
    await writeHistoryRecord('c2VhbGVk');
    expect(await readHistoryRecord()).toBe('c2VhbGVk');
    await clearVault(options);
    expect(await readHistoryRecord()).toBeNull();
  });
});

describe('the history queue’s record', () => {
  it('reads anything but a string as no record', async () => {
    await mock.storage.local.set({ 'vm.historyQueue': ['in the clear.example'] });
    expect(await readHistoryRecord()).toBeNull();
    await mock.storage.local.set({ 'vm.historyQueue': 42 });
    expect(await readHistoryRecord()).toBeNull();
  });

  it('is removed by writing none', async () => {
    await writeHistoryRecord('c2VhbGVk');
    await writeHistoryRecord(null);
    expect(mock.storage.local.snapshot()).toEqual({});
  });
});

describe('localBytesInUse', () => {
  it('reports what storage.local is charging us', async () => {
    expect(await localBytesInUse()).toBe(0);
    await writeHeader(HEADER);
    expect(await localBytesInUse()).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------ what Drive holds (§5.1) */

/** base64url of the SHA-256 of `bytes`: what a record holds for them. */
async function digest(bytes: Uint8Array): Promise<string> {
  return toBase64Url(await sha256(new Uint8Array(bytes)));
}

describe('what Drive is on record as holding', () => {
  const sealed = new Uint8Array([2, 9, 8, 7, 6, 5]);
  const CONNECTION = { mode: 'identity', folderId: 'f' };

  beforeEach(async () => {
    // Notes are kept only while a connection is on record.
    await mock.storage.local.set({ [LOCAL_KEYS.drive]: CONNECTION });
  });

  it('notes the digest of the bytes Drive answered with, per item and per icon, apart', async () => {
    await noteOnDrive('thumb', 'item-1', sealed, onDriveEpoch());
    await noteOnDrive('icon', 'keyed-name', new Uint8Array([4, 5]), onDriveEpoch());
    expect(notesOf(mock.storage.local.snapshot(), 'thumb')).toEqual({
      'item-1': await digest(sealed),
    });
    expect(notesOf(mock.storage.local.snapshot(), 'icon')).toEqual({
      'keyed-name': await digest(new Uint8Array([4, 5])),
    });

    // Drive holds what it last accepted: a second upload for the item replaces the first's digest.
    await noteOnDrive('thumb', 'item-1', new Uint8Array([1]), onDriveEpoch());
    expect(notesOf(mock.storage.local.snapshot(), 'thumb')).toEqual({
      'item-1': await digest(new Uint8Array([1])),
    });
  });

  it('keeps one key per entry, so a note writes its own entry and no other', async () => {
    // One map rewritten whole at every note came to some 180 MB of writes for the first notes of
    // 2,000 pictures: each note's write grew with every entry before it.
    await noteOnDrive('thumb', 'item-1', sealed, onDriveEpoch());
    const writes: Record<string, unknown>[] = [];
    const area = mock.storage.local;
    const { set } = area;
    area.set = (items) => {
      writes.push(structuredClone(items));
      return set(items);
    };
    try {
      await noteOnDrive('thumb', 'item-2', sealed, onDriveEpoch());
      await noteOnDrive('icon', 'keyed-name', new Uint8Array([4, 5]), onDriveEpoch());
    } finally {
      area.set = set;
    }
    expect(writes).toEqual([
      { 'vm.thumbsOnDrive.item-2': await digest(sealed) },
      { 'vm.iconsOnDrive.keyed-name': await digest(new Uint8Array([4, 5])) },
    ]);
    expect(onDriveKey('thumb', 'item-2')).toBe('vm.thumbsOnDrive.item-2');
    expect(mock.storage.local.snapshot()['vm.thumbsOnDrive.item-1']).toBe(await digest(sealed));
    // Not a cached picture or icon: a note is not what the caps or a repair evict, and no listing of
    // what this computer holds names one.
    expect(await listThumbIds()).toEqual([]);
    expect(await listIconNames()).toEqual([]);
  });

  it('writes nothing when the record already says so', async () => {
    await noteOnDrive('thumb', 'item-1', sealed, onDriveEpoch());
    const writes: string[][] = [];
    const area = mock.storage.local;
    const { set } = area;
    area.set = (items) => {
      writes.push(Object.keys(items));
      return set(items);
    };
    try {
      await noteOnDrive('thumb', 'item-1', new Uint8Array(sealed), onDriveEpoch());
    } finally {
      area.set = set;
    }
    expect(writes).toEqual([]);
  });

  it('never throws: a note that does not land leaves the picture unremovable, nothing else', async () => {
    const area = mock.storage.local;
    const { set } = area;
    area.set = () => Promise.reject(new Error('Resource::kQuotaBytes quota exceeded'));
    try {
      await expect(noteOnDrive('thumb', 'item-1', sealed, onDriveEpoch())).resolves.toBeUndefined();
    } finally {
      area.set = set;
    }
    expect(notesOf(mock.storage.local.snapshot(), 'thumb')).toEqual({});
  });

  it('forgets one entry, or every entry of both records and nothing beside them', async () => {
    await noteOnDrive('thumb', 'item-1', sealed, onDriveEpoch());
    await noteOnDrive('thumb', 'item-2', sealed, onDriveEpoch());
    await noteOnDrive('icon', 'keyed-name', sealed, onDriveEpoch());
    await forgetOnDrive('thumb', 'item-1');
    expect(notedNames(mock.storage.local.snapshot(), 'thumb')).toEqual(['item-2']);
    expect(notedNames(mock.storage.local.snapshot(), 'icon')).toEqual(['keyed-name']);
    const kept = {
      [LOCAL_KEYS.thumbPrefix + 'item-2']: 'cached',
      [LOCAL_KEYS.thumbsLru]: { a: 1 },
    };
    await mock.storage.local.set(kept);
    await clearOnDrive();
    expect(mock.storage.local.snapshot()).toEqual({ [LOCAL_KEYS.drive]: CONNECTION, ...kept });
  });

  it('lists the names it holds, and forgets several of them in one call', async () => {
    for (const name of ['item-1', 'item-2', 'item-3']) {
      await noteOnDrive('thumb', name, sealed, onDriveEpoch());
    }
    expect((await listOnDrive('thumb')).sort()).toEqual(['item-1', 'item-2', 'item-3']);
    expect(await listOnDrive('icon')).toEqual([]);

    const calls: string[][] = [];
    const area = mock.storage.local;
    const { set, remove } = area;
    area.set = (items) => {
      calls.push(Object.keys(items));
      return set(items);
    };
    area.remove = (keys) => {
      calls.push(['remove', ...[keys].flat()]);
      return remove(keys);
    };
    try {
      await forgetOnDrive('thumb', 'item-1', 'item-3', 'never-noted');
    } finally {
      area.set = set;
      area.remove = remove;
    }
    expect(calls).toEqual([
      [
        'remove',
        'vm.thumbsOnDrive.item-1',
        'vm.thumbsOnDrive.item-3',
        'vm.thumbsOnDrive.never-noted',
      ],
    ]);
    expect(await listOnDrive('thumb')).toEqual(['item-2']);
  });

  it('is a vm. key, so a destroy takes it with everything else', async () => {
    await noteOnDrive('thumb', 'item-1', sealed, onDriveEpoch());
    await noteOnDrive('icon', 'keyed-name', sealed, onDriveEpoch());
    await clearVault();
    expect(await listVaultKeys()).toEqual([]);
  });

  it('notes nothing while no connection is on record', async () => {
    await mock.storage.local.remove(LOCAL_KEYS.drive);
    await noteOnDrive('thumb', 'item-1', sealed, onDriveEpoch());
    await noteOnDrive('icon', 'keyed-name', sealed, onDriveEpoch());
    expect(mock.storage.local.snapshot()).toEqual({});
  });

  it.each([
    ['the records were cleared', () => clearOnDrive()],
    ['the connection was forgotten with them', () => clearOnDrive([LOCAL_KEYS.drive])],
    ['the vault was erased', () => clearVault()],
  ])(
    'notes nothing for a request that set out before %s, even with a connection on record again',
    async (_name, forget) => {
      const since = onDriveEpoch();
      await forget();
      await mock.storage.local.set({ [LOCAL_KEYS.drive]: CONNECTION });
      await noteOnDrive('thumb', 'item-1', sealed, since);
      await noteOnDrive('icon', 'keyed-name', sealed, since);
      expect(notesOf(mock.storage.local.snapshot(), 'thumb')).toEqual({});
      expect(notesOf(mock.storage.local.snapshot(), 'icon')).toEqual({});

      // A request that sets out now is on the connection now on record.
      await noteOnDrive('thumb', 'item-1', sealed, onDriveEpoch());
      expect(notesOf(mock.storage.local.snapshot(), 'thumb')).toEqual({
        'item-1': await digest(sealed),
      });
    },
  );

  /**
   * `storage.local` answering a turn of the event loop late, as Chrome's does, so that two reads
   * and writes of one record can interleave. `reading` settles when the next read starts.
   */
  function slowly(): { reading: Promise<void>; restore: () => void } {
    const area = mock.storage.local;
    const { get, set, remove } = area;
    let started: () => void = () => undefined;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const later = <T>(value: Promise<T>): Promise<T> =>
      value.then(
        (answer) =>
          new Promise<T>((resolve) => {
            setTimeout(() => {
              resolve(answer);
            }, 0);
          }),
      );
    area.get = (keys) => {
      started();
      return later(get(keys));
    };
    area.set = (items) => later(set(items));
    area.remove = (keys) => later(remove(keys));
    return {
      reading,
      restore: () => {
        area.get = get;
        area.set = set;
        area.remove = remove;
      },
    };
  }

  it('takes notes and forgets one at a time: none undoes another', async () => {
    await noteOnDrive('thumb', 'gone', sealed, onDriveEpoch());
    const since = onDriveEpoch();
    const slow = slowly();
    try {
      await Promise.all([
        noteOnDrive('thumb', 'item-1', sealed, since),
        noteOnDrive('thumb', 'item-2', sealed, since),
        forgetOnDrive('thumb', 'gone'),
        noteOnDrive('icon', 'keyed-name', sealed, since),
        noteOnDrive('thumb', 'item-3', sealed, since),
      ]);
    } finally {
      slow.restore();
    }
    expect(notedNames(mock.storage.local.snapshot(), 'thumb')).toEqual([
      'item-1',
      'item-2',
      'item-3',
    ]);
    expect(notedNames(mock.storage.local.snapshot(), 'icon')).toEqual(['keyed-name']);
  });

  it('lets no note land behind a disconnect that started while it was being made', async () => {
    const slow = slowly();
    try {
      const note = noteOnDrive('thumb', 'item-1', sealed, onDriveEpoch());
      // The note has read `vm.drive` and found a connection; the disconnect starts now.
      await slow.reading;
      await Promise.all([note, clearOnDrive([LOCAL_KEYS.drive])]);
    } finally {
      slow.restore();
    }
    expect(mock.storage.local.snapshot()).toEqual({});
  });
});

describe('refused for room', () => {
  it('is what Chrome says when storage.local is full, in either spelling', async () => {
    // Measured 2026-12-07 in Playwright's Chromium 159; older Chromes, and the mock, say the other.
    expect(refusedForRoom(new Error('Resource::kQuotaBytes quota exceeded'))).toBe(true);
    expect(refusedForRoom(new Error('QUOTA_BYTES quota exceeded'))).toBe(true);

    const used = await mock.storage.local.getBytesInUse(null);
    const refusal = await mock.storage.local
      .set({ big: 'x'.repeat(mock.storage.local.QUOTA_BYTES - used) })
      .catch((error: unknown) => error);
    expect(refusedForRoom(refusal)).toBe(true);
  });

  it('is nothing else', () => {
    expect(refusedForRoom(new Error('The worker is gone.'))).toBe(false);
    expect(refusedForRoom(new Error('IO error: database is locked'))).toBe(false);
    expect(refusedForRoom('QUOTA_BYTES quota exceeded')).toBe(false);
    expect(refusedForRoom(undefined)).toBe(false);
    expect(refusedForRoom(null)).toBe(false);
  });
});

describe('making room for a repair (§5.4.2)', () => {
  /** A cached value of `length` base64url characters, from bytes that do not repeat. */
  function sealed(seed: number, length: number): string {
    const bytes = new Uint8Array(Math.floor((length * 3) / 4));
    let state = seed;
    for (let at = 0; at < bytes.length; at++) {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      bytes[at] = state >>> 24;
    }
    return toBase64Url(bytes);
  }

  const values = {
    pushed: sealed(1, 10_000),
    recaptured: sealed(2, 10_000),
    pending: sealed(3, 10_000),
    unviewed: sealed(4, 10_000),
    held: sealed(5, 1_000),
    local: sealed(6, 1_000),
  };

  /**
   * In the order a repair takes them: what Drive is on record as holding — a picture, then an icon —
   * then the rest, pictures before icons and each by its cap's order: no LRU entry first, then least
   * recently viewed. The garbled value is a cache entry too; it is simply not one Drive was sent.
   */
  const ORDER = [
    'vm.thumbs.pushed',
    'vm.icons.held',
    'vm.thumbs.unviewed',
    'vm.thumbs.recaptured',
    'vm.thumbs.pending',
    'vm.thumbs.garbled',
    'vm.icons.local',
  ];

  /** A cache with one picture Drive holds, one re-captured since, two never pushed; icons alike. */
  async function seed(providerId: 'drive' | 'chrome'): Promise<void> {
    await writeSettings({ ...DEFAULT_SETTINGS, providerId });
    await writeBucketsWithHeader(new Map([[0, new Uint8Array([9])]]), HEADER);
    await mock.storage.local.set({
      'vm.thumbs.pushed': values.pushed,
      'vm.thumbs.recaptured': values.recaptured,
      'vm.thumbs.pending': values.pending,
      'vm.thumbs.unviewed': values.unviewed,
      'vm.thumbs.garbled': 42,
      'vm.icons.held': values.held,
      'vm.icons.local': values.local,
      [LOCAL_KEYS.thumbsLru]: { pushed: 1, recaptured: 2, pending: 3, garbled: 4 },
      [LOCAL_KEYS.iconsLru]: { held: 5, local: 6 },
      [LOCAL_KEYS.setAside]: { 'vm.meta': 'as it was' },
      [LOCAL_KEYS.repairNotice]: { missing: true },
      [LOCAL_KEYS.pushStarted]: {
        providerId: 'drive',
        over: null,
        overVersion: null,
        rev: 3,
        touched: [],
      },
      [LOCAL_KEYS.clockSeen]: 1_700_000_000_000,
      [LOCAL_KEYS.base]: 'sealed base',
      [LOCAL_KEYS.conflicts]: 'sealed conflicts',
      'vm.drive': { mode: 'identity', folderId: 'f' },
      'other.extension.key': 'not ours',
    });
    await noteOnDrive('thumb', 'pushed', fromBase64Url(values.pushed), onDriveEpoch());
    // Drive last accepted other bytes for this one: what is cached here was captured since.
    await noteOnDrive('thumb', 'recaptured', fromBase64Url(values.pending), onDriveEpoch());
    await noteOnDrive('thumb', 'garbled', fromBase64Url(values.pushed), onDriveEpoch());
    await noteOnDrive('icon', 'held', fromBase64Url(values.held), onDriveEpoch());
    await mock.storage.session.set({ 'vm.session': { open: true } });
  }

  /** Leave `storage.local` `room` bytes short of its quota. */
  async function fill(room: number): Promise<void> {
    const used = await mock.storage.local.getBytesInUse(null);
    const filler = 'other.filler';
    await mock.storage.local.set({
      [filler]: 'x'.repeat(mock.storage.local.QUOTA_BYTES - used - filler.length - 2 - room),
    });
  }

  /**
   * A repair whose copy is `size` characters of one stored value, and whose notice folds in the one
   * {@link seed} leaves untold, as a repair's does.
   */
  function writes(size: number): RepairWrites {
    return {
      aside: { 'vm.meta': 'x'.repeat(size) },
      header: HEADER,
      notice: { missing: true, evicted: false },
    };
  }

  /** What those writes would take, by Chrome's count: the header is the one already stored. */
  function cost(repair: RepairWrites): number {
    return (
      itemBytes(LOCAL_KEYS.setAside, repair.aside) +
      itemBytes(LOCAL_KEYS.repairNotice, repair.notice) -
      itemBytes(LOCAL_KEYS.repairNotice, { missing: true }) -
      itemBytes(LOCAL_KEYS.setAside, { 'vm.meta': 'as it was' })
    );
  }

  function stored(): Record<string, unknown> {
    return structuredClone(mock.storage.local.snapshot());
  }

  function gone(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
    return ORDER.filter((key) => key in before && !(key in after));
  }

  /**
   * Every key but the caches, their LRU maps and the notice, with the value it had — and the notice
   * the repair's own, saying that something was removed for it.
   */
  function expectNothingElse(
    before: Record<string, unknown>,
    after: Record<string, unknown>,
  ): void {
    const lru = new Set<string>([LOCAL_KEYS.thumbsLru, LOCAL_KEYS.iconsLru]);
    const outside = (snapshot: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(
        Object.entries(snapshot).filter(
          ([key]) =>
            !ORDER.includes(key) &&
            !lru.has(key) &&
            !key.startsWith('vm.thumbs.') &&
            key !== LOCAL_KEYS.repairNotice,
        ),
      );
    expect(outside(after)).toEqual(outside(before));
    expect(after[LOCAL_KEYS.repairNotice]).toEqual({ missing: true, evicted: true });
  }

  /** What the removal freed since `used`, by Chrome's count: not the notice written beside it. */
  async function freedSince(used: number, before: Record<string, unknown>): Promise<number> {
    const notice = (snapshot: Record<string, unknown>): number =>
      itemBytes(LOCAL_KEYS.repairNotice, snapshot[LOCAL_KEYS.repairNotice]);
    const now = await mock.storage.local.getBytesInUse(null);
    return used - now + notice(stored()) - notice(before);
  }

  it('takes what Drive holds first, then the rest by the caps’ order, and just enough', async () => {
    await seed('drive');
    await fill(100);
    const before = stored();
    const session = structuredClone(mock.storage.session.snapshot());
    const used = await mock.storage.local.getBytesInUse(null);
    const repair = writes(10_000);

    await expect(makeRoomForRepair(repair)).resolves.toBe(4);

    const after = stored();
    const taken = gone(before, after);
    expect(taken).toEqual(ORDER.slice(0, 4));
    // Enough for the writes and the margin, and one entry fewer would not have been.
    const need = cost(repair) - 100 + REPAIR_ROOM_MARGIN;
    const freed = await freedSince(used, before);
    expect(freed).toBeGreaterThanOrEqual(need);
    expect(freed - itemBytes(taken.at(-1)!, before[taken.at(-1)!])).toBeLessThan(need);

    expectNothingElse(before, after);
    expect(after[LOCAL_KEYS.thumbsLru]).toEqual({ pending: 3, garbled: 4 });
    expect(after[LOCAL_KEYS.iconsLru]).toEqual({ local: 6 });
    // The records still say what Drive holds: removing this computer's copy changes none of it.
    expect(notesOf(after, 'thumb')).toEqual(notesOf(before, 'thumb'));
    expect(notesOf(after, 'icon')).toEqual(notesOf(before, 'icon'));
    expect(notedNames(after, 'thumb')).toEqual(['garbled', 'pushed', 'recaptured']);
    expect(mock.storage.session.snapshot()).toEqual(session);
  });

  it('takes nothing, and writes nothing, on the Chrome tier', async () => {
    await seed('chrome');
    await fill(100);
    const before = stored();
    await expect(makeRoomForRepair(writes(10_000))).resolves.toBe(0);
    expect(stored()).toEqual(before);
  });

  it('takes nothing, and writes nothing, when both caches whole could not make the room', async () => {
    await seed('drive');
    await fill(100);
    const before = stored();
    await expect(makeRoomForRepair(writes(200_000))).resolves.toBe(0);
    expect(stored()).toEqual(before);
  });

  it('takes nothing, and writes nothing, when there is nothing cached', async () => {
    await writeSettings({ ...DEFAULT_SETTINGS, providerId: 'drive' });
    await fill(100);
    const before = stored();
    await expect(makeRoomForRepair(writes(10_000))).resolves.toBe(0);
    expect(stored()).toEqual(before);
  });

  it.each([1, 8, 100, REPAIR_ROOM_MARGIN - 1])(
    'takes just enough when the count finds %i bytes of room where Chrome has just refused',
    async (room) => {
      // Chrome writes a timestamp as a double, `….0`, so its count of the writes can be a few
      // bytes above this one: refused for room, measured with room to spare. The margin is there
      // for exactly that error, so the measurement counts as one byte short, not as unusable.
      await seed('drive');
      const repair = writes(10_000);
      await fill(cost(repair) + room);
      const before = stored();
      const used = await mock.storage.local.getBytesInUse(null);

      await expect(makeRoomForRepair(repair)).resolves.toBe(3);

      const after = stored();
      const taken = gone(before, after);
      expect(taken).toEqual(ORDER.slice(0, 3));
      const freed = await freedSince(used, before);
      expect(freed).toBeGreaterThanOrEqual(1 + REPAIR_ROOM_MARGIN);
      expect(freed - itemBytes(taken.at(-1)!, before[taken.at(-1)!])).toBeLessThan(
        1 + REPAIR_ROOM_MARGIN,
      );
      expectNothingElse(before, after);
    },
  );

  it.each([
    [
      'Chrome answers no count of what is stored',
      async (): Promise<void> => {
        await fill(100);
        mock.storage.local.getBytesInUse = () => Promise.reject(new Error('IO error'));
      },
    ],
    [
      'Chrome names no quota',
      async (): Promise<void> => {
        await fill(100);
        Object.defineProperty(mock.storage.local, 'QUOTA_BYTES', { value: undefined });
      },
    ],
    // Not full at all: Chrome has refused for room, and the count finds plenty — more than the
    // margin allows for, so it is not this measurement's known error.
    [
      'the count finds more room than the margin where Chrome has just refused for want of it',
      () => Promise.resolve(),
    ],
    [
      'the count finds just the margin of room where Chrome has just refused for want of it',
      (): Promise<void> => fill(cost(writes(1_000)) + REPAIR_ROOM_MARGIN),
    ],
  ])('takes both caches whole when the need cannot be measured: %s', async (_name, arrange) => {
    await seed('drive');
    await arrange();
    const before = stored();
    await expect(makeRoomForRepair(writes(1_000))).resolves.toBe(ORDER.length);
    const after = stored();
    expect(gone(before, after)).toEqual(ORDER);
    expectNothingElse(before, after);
    expect(after[LOCAL_KEYS.thumbsLru]).toEqual({});
    expect(after[LOCAL_KEYS.iconsLru]).toEqual({});
  });

  it('takes the LRU entries first: cut before the bytes go, the next call takes the same', async () => {
    await seed('drive');
    await fill(100);
    const before = stored();
    const area = mock.storage.local;
    const { remove } = area;
    area.remove = () => Promise.reject(new Error('The worker is gone.'));
    try {
      await expect(makeRoomForRepair(writes(10_000))).rejects.toThrow('The worker is gone.');
    } finally {
      area.remove = remove;
    }
    // Bytes with no LRU entry: the state the caps' order puts first. The notice went ahead of both.
    expect(gone(before, stored())).toEqual([]);
    expect(stored()[LOCAL_KEYS.thumbsLru]).toEqual({ pending: 3, garbled: 4 });
    expect(stored()[LOCAL_KEYS.repairNotice]).toEqual({ missing: true, evicted: true });

    await expect(makeRoomForRepair(writes(10_000))).resolves.toBe(4);
    expect(gone(before, stored()).sort()).toEqual(ORDER.slice(0, 4).sort());
  });
});

describe('a save refused for room (§5.1)', () => {
  /** A cached value of `length` base64url characters, from bytes that do not repeat. */
  function sealed(seed: number, length: number): string {
    const bytes = new Uint8Array(Math.floor((length * 3) / 4));
    let state = seed;
    for (let at = 0; at < bytes.length; at++) {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      bytes[at] = state >>> 24;
    }
    return toBase64Url(bytes);
  }

  /** Viewed in this order. The icon was shown before any of them, and still goes after them. */
  const PICTURES = ['p1', 'p2', 'p3', 'p4'];
  /** Viewed after them, and the most of what is stored: caches that fill a vault's storage. */
  const BULK = Array.from({ length: 240 }, (_, n) => `b${String(n).padStart(3, '0')}`);
  const SAVED = new Uint8Array(9_000).fill(7);

  async function seed(providerId: 'drive' | 'chrome', bulk: readonly string[] = []): Promise<void> {
    await writeSettings({ ...DEFAULT_SETTINGS, providerId });
    await writeBucketsWithHeader(new Map([[0, new Uint8Array([9])]]), HEADER);
    await mock.storage.local.set({
      ...Object.fromEntries(PICTURES.map((id, n) => [`vm.thumbs.${id}`, sealed(n + 1, 10_000)])),
      ...Object.fromEntries(bulk.map((id) => [`vm.thumbs.${id}`, 'y'.repeat(40_000)])),
      'vm.icons.held': sealed(9, 1_000),
      [LOCAL_KEYS.thumbsLru]: {
        ...{ p1: 10, p2: 20, p3: 30, p4: 40 },
        ...Object.fromEntries(bulk.map((id, n) => [id, 100 + n])),
      },
      [LOCAL_KEYS.iconsLru]: { held: 1 },
      'vm.drive': { mode: 'identity', folderId: 'f' },
    });
  }

  /** The two caches' bytes, and `QUOTA_BYTES − 1.5 × other − 256 KB`, as §5.1 measures them. */
  async function caches(): Promise<{ readonly held: number; readonly room: number }> {
    const area = mock.storage.local;
    const keys = Object.keys(area.snapshot()).filter(
      (key) => key.startsWith('vm.thumbs.') || key.startsWith('vm.icons.'),
    );
    const held = await area.getBytesInUse(keys);
    const other = (await area.getBytesInUse(null)) - held;
    return { held, room: area.QUOTA_BYTES - 1.5 * other - CACHE_HEADROOM };
  }

  /** Leave `storage.local` `room` bytes short of its quota: a vault grown with nothing viewed. */
  async function fill(room: number): Promise<void> {
    const used = await mock.storage.local.getBytesInUse(null);
    const filler = 'other.filler';
    await mock.storage.local.set({
      [filler]: 'x'.repeat(mock.storage.local.QUOTA_BYTES - used - filler.length - 2 - room),
    });
  }

  function stored(): Record<string, unknown> {
    return structuredClone(mock.storage.local.snapshot());
  }

  const META = { lastSyncedRev: 2, providerId: 'drive', syncedAt: 5, remoteHash: 'h' } as const;
  const STARTED = { providerId: 'drive', over: 'h', overVersion: '3', rev: 2, touched: [] } as const;

  const saves: readonly (readonly [string, () => Promise<void>, string, unknown])[] = [
    [
      'the buckets and their header',
      () => writeBucketsWithHeader(new Map([[1, SAVED]]), { ...HEADER, vaultRev: 2 }),
      bucketKey(1),
      toBase64Url(SAVED),
    ],
    ['the merge base', () => writeBase(SAVED, META), LOCAL_KEYS.base, toBase64Url(SAVED)],
    [
      'the pending conflicts',
      () => writeConflicts(SAVED),
      LOCAL_KEYS.conflicts,
      toBase64Url(SAVED),
    ],
    [
      "a replace import's undo",
      () => writeRollback(SAVED, { createdAt: 1, expiresAt: 2 }),
      LOCAL_KEYS.rollback,
      toBase64Url(SAVED),
    ],
    [
      "a push's record that it has started",
      () => writePushStarted(STARTED),
      LOCAL_KEYS.pushStarted,
      STARTED,
    ],
  ];

  it.each(saves)(
    'lands on the Drive tier, and leaves the caches within their room, oldest viewed first: %s',
    async (_name, save, key, value) => {
      await seed('drive', BULK);
      await fill(20);
      const before = stored();

      await expect(save()).resolves.toBeUndefined();

      const after = stored();
      expect(after[key]).toEqual(value);
      // Just the room first, then the room the caches are allowed: far more than the margin is left
      const order = [...PICTURES, ...BULK];
      const gone = order.filter((id) => !(`vm.thumbs.${id}` in after));
      expect(gone).toEqual(order.slice(0, gone.length));
      expect(gone.length).toBeGreaterThan(PICTURES.length);
      expect(gone.length).toBeLessThan(order.length);
      const { held, room } = await caches();
      expect(held).toBeLessThanOrEqual(room);
      expect(Object.keys(after[LOCAL_KEYS.thumbsLru] as object)).toEqual(order.slice(gone.length));
      // Pictures give way first; what is not a cache is not touched.
      expect(after['vm.icons.held']).toBe(before['vm.icons.held']);
      expect(after['other.filler']).toBe(before['other.filler']);
      expect(after['vm.drive']).toEqual(before['vm.drive']);
    },
  );

  it('takes what Drive is on record as holding first, then the room the caches are allowed', async () => {
    await seed('drive', BULK);
    const newest = BULK.at(-1) ?? '';
    const digest = toBase64Url(await sha256(fromBase64Url('y'.repeat(40_000))));
    await mock.storage.local.set({ [onDriveKey('thumb', newest)]: digest });
    await fill(20);

    await writeBase(SAVED, META);

    const after = stored();
    // The newest picture made the save's room, as Drive holds it; the oldest made the caches'.
    expect(`vm.thumbs.${newest}` in after).toBe(false);
    expect(`vm.thumbs.${BULK.at(-2) ?? ''}` in after).toBe(true);
    const order = [...PICTURES, ...BULK.slice(0, -1)];
    const gone = order.filter((id) => !(`vm.thumbs.${id}` in after));
    expect(gone.length).toBeGreaterThan(0);
    expect(gone).toEqual(order.slice(0, gone.length));
    const { held, room } = await caches();
    expect(held).toBeLessThanOrEqual(room);
  });

  it.each(saves)(
    'is refused as before on the Chrome tier, and nothing is removed: %s',
    async (_name, save) => {
      await seed('chrome');
      await fill(20);
      const before = stored();
      await expect(save()).rejects.toThrow('quota exceeded');
      expect(stored()).toEqual(before);
    },
  );

  it('removes nothing when both caches whole could not make the room', async () => {
    await seed('drive');
    await fill(100);
    const before = stored();
    await expect(writeBase(new Uint8Array(60_000), META)).rejects.toThrow('quota exceeded');
    expect(stored()).toEqual(before);
  });

  it('removes nothing for a failure that is not about room', async () => {
    await seed('drive');
    const before = stored();
    const area = mock.storage.local;
    const { set } = area;
    area.set = () => Promise.reject(new Error('IO error: database is locked'));
    try {
      await expect(writeConflicts(SAVED)).rejects.toThrow('IO error');
    } finally {
      area.set = set;
    }
    expect(stored()).toEqual(before);
  });
});

describe("the caches' eviction order", () => {
  it('is least recently viewed first, with no LRU entry before all of those', () => {
    expect(oldestViewedFirst(['c', 'a', 'none', 'b'], { a: 1, b: 2, c: 3 })).toEqual([
      'none',
      'a',
      'b',
      'c',
    ]);
  });

  it('keeps the order it was given for a tie', () => {
    expect(oldestViewedFirst(['y', 'x', 'z'], { y: 5, x: 5 })).toEqual(['z', 'y', 'x']);
  });
});
