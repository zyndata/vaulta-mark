import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { toBase64Url } from '../../../src/crypto/codec.js';
import { CorruptVaultError } from '../../../src/crypto/errors.js';
import {
  LOCAL_KEYS,
  bucketKey,
  clearPushStarted,
  clearVault,
  clearWaitingOn,
  listVaultKeys,
  localBytesInUse,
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
