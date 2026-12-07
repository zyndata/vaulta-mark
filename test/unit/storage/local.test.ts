import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { toBase64Url } from '../../../src/crypto/codec.js';
import { CorruptVaultError } from '../../../src/crypto/errors.js';
import { sha256 } from '../../../src/crypto/hash.js';
import {
  LOCAL_KEYS,
  bucketKey,
  clearOnDrive,
  clearPushStarted,
  clearVault,
  clearWaitingOn,
  evictRestorable,
  forgetOnDrive,
  listVaultKeys,
  localBytesInUse,
  noteOnDrive,
  onDriveEpoch,
  parseHeader,
  parseRepairNotice,
  readBase,
  readBaseMeta,
  readBucket,
  readBuckets,
  readHeader,
  readPastSalts,
  readClockSeen,
  readPushStarted,
  readSettings,
  readWaitingOn,
  refusedForRoom,
  rememberPastSalt,
  takeRepairNotice,
  writeBase,
  writeBucketsWithHeader,
  writeHeader,
  writeClockSeen,
  writePushStarted,
  writeRepairedHeader,
  writeSettings,
  writeWaitingOn,
} from '../../../src/storage/local.js';
import {
  DEFAULT_SETTINGS,
  DETAIL_WIDTH,
  IDLE_TIMEOUT_NEVER,
  SIDEBAR_WIDTH,
  VAULT_MAGIC,
  type VaultHeader,
} from '../../../src/vault/types.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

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

describe("a repair's notice", () => {
  it('lands with the header, and is taken once', async () => {
    await writeRepairedHeader(HEADER, { missing: true });
    expect(await readHeader()).toEqual(HEADER);
    expect(await takeRepairNotice()).toEqual({ missing: true });
    expect(await takeRepairNotice()).toBeNull();
    expect(mock.storage.local.snapshot()).not.toHaveProperty(LOCAL_KEYS.repairNotice);
  });

  // Only a repair writes one. Anything else in that slot is damage, and the sentence that is wrong
  // the safe way is "some bookmarks may be missing", not silence.
  it.each([
    [{ missing: false }, false],
    [{ missing: true }, true],
    [{}, true],
    [{ missing: 'no' }, true],
    [{ missing: 0 }, true],
    [null, true],
    ['missing', true],
    [7, true],
    [[], true],
  ])('reads %j as missing: %s', (raw, missing) => {
    expect(parseRepairNotice(raw)).toEqual({ missing });
  });

  it('reads an absent notice as none', () => {
    expect(parseRepairNotice(undefined)).toBeNull();
  });

  it('goes with everything else when the vault does', async () => {
    await writeRepairedHeader(HEADER, { missing: false });
    await clearVault({ keepClock: true });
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

  // An adoption over this vault erases the vault, not this computer's clock (§6.3, §6.5.1).
  it('alone stays through the erase an adoption runs', async () => {
    await writeBucketsWithHeader(new Map([[0, new Uint8Array([1])]]), HEADER);
    await writeWaitingOn({ providerId: 'chrome', stamp: 's', since: 1, seen: 1 });
    await writeClockSeen(1_800_000_000_000);
    await mock.storage.local.set({ 'unrelated.key': 'kept' });

    await clearVault({ keepClock: true });
    expect(await listVaultKeys()).toEqual([LOCAL_KEYS.clockSeen]);
    expect(await readClockSeen()).toBe(1_800_000_000_000);
    expect(mock.storage.local.snapshot()['unrelated.key']).toBe('kept');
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
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.thumbsOnDrive]).toEqual({
      'item-1': await digest(sealed),
    });
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.iconsOnDrive]).toEqual({
      'keyed-name': await digest(new Uint8Array([4, 5])),
    });

    // Drive holds what it last accepted: a second upload for the item replaces the first's digest.
    await noteOnDrive('thumb', 'item-1', new Uint8Array([1]), onDriveEpoch());
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.thumbsOnDrive]).toEqual({
      'item-1': await digest(new Uint8Array([1])),
    });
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
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.thumbsOnDrive]).toBeUndefined();
  });

  it('forgets one entry, or the whole of both records', async () => {
    await noteOnDrive('thumb', 'item-1', sealed, onDriveEpoch());
    await noteOnDrive('thumb', 'item-2', sealed, onDriveEpoch());
    await noteOnDrive('icon', 'keyed-name', sealed, onDriveEpoch());
    await forgetOnDrive('thumb', 'item-1');
    expect(Object.keys(mock.storage.local.snapshot()[LOCAL_KEYS.thumbsOnDrive] as object)).toEqual([
      'item-2',
    ]);
    await clearOnDrive();
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.thumbsOnDrive]).toBeUndefined();
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.iconsOnDrive]).toBeUndefined();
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
      expect(mock.storage.local.snapshot()[LOCAL_KEYS.thumbsOnDrive]).toBeUndefined();
      expect(mock.storage.local.snapshot()[LOCAL_KEYS.iconsOnDrive]).toBeUndefined();

      // A request that sets out now is on the connection now on record.
      await noteOnDrive('thumb', 'item-1', sealed, onDriveEpoch());
      expect(mock.storage.local.snapshot()[LOCAL_KEYS.thumbsOnDrive]).toEqual({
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
    const { get, set } = area;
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
    return {
      reading,
      restore: () => {
        area.get = get;
        area.set = set;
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
    expect(
      Object.keys(mock.storage.local.snapshot()[LOCAL_KEYS.thumbsOnDrive] as object).sort(),
    ).toEqual(['item-1', 'item-2', 'item-3']);
    expect(Object.keys(mock.storage.local.snapshot()[LOCAL_KEYS.iconsOnDrive] as object)).toEqual([
      'keyed-name',
    ]);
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
  const pushed = new Uint8Array([1, 1, 1, 1]);
  const recaptured = new Uint8Array([2, 2, 2, 2]);
  const pending = new Uint8Array([3, 3, 3, 3]);
  const icon = new Uint8Array([4, 4, 4]);

  /** A cache with one picture Drive holds, one re-captured since, one never pushed; icons alike. */
  async function seed(providerId: 'drive' | 'chrome'): Promise<void> {
    await writeSettings({ ...DEFAULT_SETTINGS, providerId });
    await writeBucketsWithHeader(new Map([[0, new Uint8Array([9])]]), HEADER);
    await mock.storage.local.set({
      'vm.thumbs.pushed': toBase64Url(pushed),
      'vm.thumbs.recaptured': toBase64Url(recaptured),
      'vm.thumbs.pending': toBase64Url(pending),
      'vm.thumbs.garbled': 42,
      'vm.icons.held': toBase64Url(icon),
      'vm.icons.local': toBase64Url(new Uint8Array([5])),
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
    await noteOnDrive('thumb', 'pushed', pushed, onDriveEpoch());
    // Drive last accepted other bytes for this one: what is cached here was captured since.
    await noteOnDrive('thumb', 'recaptured', pending, onDriveEpoch());
    await noteOnDrive('thumb', 'garbled', pushed, onDriveEpoch());
    await noteOnDrive('icon', 'held', icon, onDriveEpoch());
    await mock.storage.session.set({ 'vm.session': { open: true } });
  }

  function stored(): Record<string, unknown> {
    return structuredClone(mock.storage.local.snapshot());
  }

  it('removes exactly what Drive holds byte for byte, and keeps the LRU maps to what is left', async () => {
    await seed('drive');
    const before = stored();
    const session = structuredClone(mock.storage.session.snapshot());

    await expect(evictRestorable()).resolves.toBe(2);

    const after = stored();
    expect(Object.keys(after).sort()).toEqual(
      Object.keys(before)
        .filter((key) => key !== 'vm.thumbs.pushed' && key !== 'vm.icons.held')
        .sort(),
    );
    for (const [key, value] of Object.entries(after)) {
      if (key === LOCAL_KEYS.thumbsLru || key === LOCAL_KEYS.iconsLru) continue;
      expect(value, key).toEqual(before[key]);
    }
    expect(after[LOCAL_KEYS.thumbsLru]).toEqual({ recaptured: 2, pending: 3, garbled: 4 });
    expect(after[LOCAL_KEYS.iconsLru]).toEqual({ local: 6 });
    expect(mock.storage.session.snapshot()).toEqual(session);
  });

  it('removes nothing, and writes nothing, on the Chrome tier', async () => {
    await seed('chrome');
    const before = stored();
    await expect(evictRestorable()).resolves.toBe(0);
    expect(stored()).toEqual(before);
  });

  it('removes nothing, and writes nothing, when Drive is on record as holding none of it', async () => {
    await seed('drive');
    await clearOnDrive();
    const before = stored();
    await expect(evictRestorable()).resolves.toBe(0);
    expect(stored()).toEqual(before);
  });

  it('takes the LRU entries first: cut before the bytes go, the next call removes them', async () => {
    await seed('drive');
    const area = mock.storage.local;
    const { remove } = area;
    area.remove = () => Promise.reject(new Error('The worker is gone.'));
    try {
      await expect(evictRestorable()).rejects.toThrow('The worker is gone.');
    } finally {
      area.remove = remove;
    }
    // Bytes with no LRU entry: the state §14.6 sorts first, under records that still match.
    expect(stored()['vm.thumbs.pushed']).toBe(toBase64Url(pushed));
    expect(stored()[LOCAL_KEYS.thumbsLru]).toEqual({ recaptured: 2, pending: 3, garbled: 4 });

    await expect(evictRestorable()).resolves.toBe(2);
    expect(stored()['vm.thumbs.pushed']).toBeUndefined();
    expect(stored()['vm.icons.held']).toBeUndefined();
  });
});
