/**
 * `DriveSyncProvider` against a Drive that runs in-process.
 *
 * The vaults here are real: one `VaultRepository`, created once, sealing genuine ciphertext. The
 * provider must never be able to tell the difference between these bytes and a real vault's,
 * because it is written not to look.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { toBase64Url, utf8Decode, type Bytes } from '../../../../src/crypto/codec.js';
import { sha256 } from '../../../../src/crypto/hash.js';
import { VaultRepository } from '../../../../src/storage/repo.js';
import { DriveApi, FILE_MIME, FOLDER_MIME, NotFound } from '../../../../src/sync/drive/api.js';
import { DriveAuth } from '../../../../src/sync/drive/auth.js';
import { encodeVault } from '../../../../src/sync/drive/container.js';
import {
  DRIVE_FOLDER_NAME,
  DRIVE_MAX_LIGHT_BYTES,
  DriveSyncProvider,
  ICONS_FOLDER_NAME,
  THUMBS_FOLDER_NAME,
  VAULT_FILE_NAME,
  iconFileName,
  thumbFileName,
} from '../../../../src/sync/drive/provider.js';
import {
  LOCAL_KEYS,
  clearOnDrive,
  makeRoomForRepair,
  noteOnDrive,
  onDriveEpoch,
  onDriveKey,
  readPushStarted,
  readThumb,
  vaultEpoch,
  writeThumb,
} from '../../../../src/storage/local.js';
import {
  EMPTY_DRIVE_RECORD,
  clearDriveRecord,
  readDriveRecord,
  writeDriveRecord,
} from '../../../../src/sync/drive/record.js';
import { configureSync, resetSync, syncNow } from '../../../../src/sync/engine.js';
import { CorruptRemote, PreconditionFailed } from '../../../../src/sync/provider.js';
import type { EncryptedVault, VaultHeader } from '../../../../src/vault/types.js';
import { fakeDeadlines } from '../../../helpers/deadlines.js';
import { notesOf } from '../../../helpers/on-drive.js';
import { DriveMock, type MockDriveFile } from '../../../mocks/drive.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';

let drive: DriveMock;
let mock: ChromeMock;
let repo: VaultRepository;
let clock = 1_800_000_000_000;

function provider(fetch: typeof drive.fetch = drive.fetch): DriveSyncProvider {
  const auth = new DriveAuth({ clientId: 'test-client', fetch, now: () => clock });
  return new DriveSyncProvider({
    auth,
    api: new DriveApi({ auth, fetch, sleep: () => Promise.resolve() }),
    now: () => clock,
  });
}

/** A snapshot of the repository's items at a revision, sealed the way the engine would seal it. */
async function snapshot(rev: number): Promise<EncryptedVault> {
  return await repo.sealSnapshot(repo.items(), rev);
}

beforeAll(async () => {
  mock = installChromeMock({ grantedPermissions: ['identity'] });
  repo = new VaultRepository();
  await repo.create(PASSWORD);
  await repo.apply([
    { kind: 'add', input: { type: 'bookmark', id: 'a', url: 'https://example.com/a', title: 'Alpha' } },
  ]);
  await repo.flush();
}, 30_000);

afterAll(() => {
  uninstallChromeMock();
});

beforeEach(async () => {
  drive = new DriveMock({ now: () => clock });
  // A fresh connection every time: `vm.drive` caches the file ids and `vm.driveToken` the access
  // token, and a test that inherited them would be exercising the cache rather than the lookup.
  await forget();
});

async function forget(): Promise<void> {
  await chrome.storage.local.remove('vm.drive');
  await chrome.storage.session.clear();
}

afterEach(() => {
  clock += 1_000;
});

describe('capabilities', () => {
  it('has a heavy tier and 50 MB of light tier', () => {
    expect(provider().capabilities).toEqual({ heavyTier: true, maxLightBytes: 50 * 1024 * 1024 });
  });
});

describe('the first push', () => {
  it('creates the folder and the file, with the revision in appProperties', async () => {
    const subject = provider();
    expect(await subject.peek()).toBeNull();

    const stamp = await subject.pushLight(await snapshot(4), null);
    expect(stamp.vaultRev).toBe(4);

    const folder = drive.byName(DRIVE_FOLDER_NAME);
    const file = drive.byName(VAULT_FILE_NAME);
    expect(folder?.mimeType).toBe('application/vnd.google-apps.folder');
    expect(file?.parents).toEqual([folder?.id]);
    expect(file?.appProperties).toEqual({ vmRev: '4', vmSchema: '2' });
  });

  it('remembers the ids, so the next peek is one request', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(4), null);
    expect((await readDriveRecord()).fileId).toBe(drive.byName(VAULT_FILE_NAME)?.id);

    drive.requests.length = 0;
    await subject.peek();
    expect(drive.requests).toHaveLength(1);
  });

  it('reuses a folder it already created rather than making a second one', async () => {
    await provider().pushLight(await snapshot(4), null);
    await forget();
    await provider().pushLight(await snapshot(5), await provider().peek());

    const folders = [...drive.files.values()].filter((file) => file.name === DRIVE_FOLDER_NAME);
    expect(folders).toHaveLength(1);
  });
});

describe('peek', () => {
  it('costs one request and downloads no payload', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(9), null);

    drive.requests.length = 0;
    const stamp = await subject.peek();
    expect(stamp?.vaultRev).toBe(9);
    expect(drive.requests).toHaveLength(1);
    expect(drive.requests[0]?.url).not.toContain('alt=media');
    expect(drive.requests[0]?.url).toContain('fields=');
  });

  it('finds a file the profile has never seen, by name', async () => {
    await provider().pushLight(await snapshot(3), null);
    await forget();
    expect((await provider().peek())?.vaultRev).toBe(3);
  });

  it('answers null when the user deleted the file from their Drive', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(3), null);
    drive.files.clear();
    expect(await subject.peek()).toBeNull();
    // And forgets the id, so the next push creates rather than 404s forever.
    expect((await readDriveRecord()).fileId).toBeNull();
  });

  it('refuses to reason about a file that carries no VaultaMark revision', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(3), null);
    const file = drive.byName(VAULT_FILE_NAME);
    if (file !== undefined) file.appProperties = {};
    await expect(subject.peek()).rejects.toBeInstanceOf(CorruptRemote);
  });

  // No revision is no stamp, and the day's wait is kept against one (§6.3): what is there is named
  // by Drive's own change count and checksum instead, which move with any change to the file.
  it('names such a file by its change count and checksum', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(3), null);
    const file = drive.byName(VAULT_FILE_NAME);
    if (file === undefined) throw new Error('no vault file');
    file.appProperties = {};
    const fingerprintOf = async (): Promise<string | null> => {
      const error: unknown = await subject.peek().then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(CorruptRemote);
      return (error as CorruptRemote).fingerprint;
    };
    const first = await fingerprintOf();
    expect(first).toContain(String(file.version));
    expect(await fingerprintOf()).toBe(first);
    file.version += 1;
    expect(await fingerprintOf()).not.toBe(first);
  });
});

describe('pull and push', () => {
  it('round-trips the ciphertext', async () => {
    const subject = provider();
    const pushed = await snapshot(6);
    await subject.pushLight(pushed, null);

    const pulled = await subject.pullLight();
    expect(pulled?.header).toEqual(pushed.header);
    expect(await repo.openEncrypted(pulled!)).toEqual(repo.items());
  });

  it('answers null from a pull when there is nothing there', async () => {
    expect(await provider().pullLight()).toBeNull();
  });

  it('refuses a push when the remote moved past the stamp the caller had', async () => {
    const subject = provider();
    const first = await subject.pushLight(await snapshot(1), null);
    await subject.pushLight(await snapshot(2), first);

    await expect(subject.pushLight(await snapshot(3), first)).rejects.toBeInstanceOf(
      PreconditionFailed,
    );
  });

  it('carries the current stamp on the refusal, so the engine need not peek again', async () => {
    const subject = provider();
    const first = await subject.pushLight(await snapshot(1), null);
    await subject.pushLight(await snapshot(2), first);

    await subject.pushLight(await snapshot(3), first).catch((error: unknown) => {
      expect((error as PreconditionFailed).current?.vaultRev).toBe(2);
    });
  });

  it('refuses a first push against a remote that already exists', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    await expect(subject.pushLight(await snapshot(2), null)).rejects.toBeInstanceOf(
      PreconditionFailed,
    );
  });

  // The engine, not the provider, decides what an unreadable file is; the provider only says so.
  it('reports a file somebody edited by hand as unreadable', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    const file = drive.byName(VAULT_FILE_NAME);
    if (file !== undefined) file.content = new TextEncoder().encode('{"v":1,"oops":true}');
    await expect(subject.pullLight()).rejects.toBeInstanceOf(CorruptRemote);
  });

  // An upload can leave the new revision over half a body; that revision, on a file one `version`
  // past the one the upload replaced, is how this install knows the file is its own (§6.3).
  it('records an upload before sending it, and clears the record once it has landed', async () => {
    const subject = provider();
    const first = await subject.pushLight(await snapshot(1), null);
    expect(await readPushStarted()).toBeNull();
    expect(first.version).toBe(drive.vaultFile()?.version.toString());

    drive.truncateNextUpload = true;
    await expect(subject.pushLight(await snapshot(2), first)).rejects.toThrow();
    expect(await readPushStarted()).toEqual({
      providerId: 'drive',
      over: first.contentHash,
      overVersion: first.version,
      rev: 2,
      touched: [],
    });
    expect((await subject.peek())?.version).toBe(String(Number(first.version) + 1));

    const torn = await subject.peek();
    await subject.pushLight(await snapshot(2), torn);
    expect(await readPushStarted()).toBeNull();
  });

  /*
   * The whole path, through the engine: a download Drive refuses, or a page something on the
   * network answers with in its place, is a sync that failed — not a copy another computer has not
   * finished uploading, for there may be no other computer at all — and no reason to write anything.
   */
  const answers: readonly (readonly [string, () => Response])[] = [
    [
      'a download Drive refuses',
      () => new Response(JSON.stringify({ error: { message: 'Bad Request' } }), { status: 400 }),
    ],
    [
      'a page a proxy serves in place of the download',
      () =>
        new Response('<html>Blocked by your organisation</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }),
    ],
  ];
  for (const [what, answer] of answers) {
    it(`takes ${what} for a failed sync, not for another device’s unfinished upload`, async () => {
      let answerDownload = false;
      const answering: typeof fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (answerDownload && url.includes('alt=media')) {
          answerDownload = false;
          return Promise.resolve(answer());
        }
        return drive.fetch(input, init);
      };
      const auth = new DriveAuth({ clientId: 'test-client', fetch: drive.fetch, now: () => clock });
      const subject = new DriveSyncProvider({
        auth,
        api: new DriveApi({ auth, fetch: answering, sleep: () => Promise.resolve() }),
        now: () => clock,
      });
      configureSync({
        repository: () => Promise.resolve(repo),
        provider: () => subject,
        now: () => clock,
      });
      try {
        expect((await syncNow()).error).toBeNull();
        // Another computer's push, so the next sync has to download.
        await subject.pushLight(await snapshot(repo.header().vaultRev + 5), await subject.peek());
        const before = drive.vaultFile()?.version;

        answerDownload = true;
        const failed = await syncNow();
        expect(failed.error).not.toBe('REMOTE_UNFINISHED');
        expect(failed.error).toBe('UNKNOWN');
        expect(drive.vaultFile()?.version).toBe(before);
      } finally {
        resetSync();
      }
    });
  }

  /*
   * A file that decodes, with a bucket in it that does not open while the rest is this vault's. On
   * Chrome sync that is a push still arriving; a Drive file has no middle to be caught in, so it is
   * a damaged copy, and saying another computer has not finished sends someone to wait for nothing.
   */
  it('reports a file one bucket of which does not open as unreadable, not as an unfinished upload', async () => {
    const subject = provider();
    configureSync({
      repository: () => Promise.resolve(repo),
      provider: () => subject,
      now: () => clock,
    });
    try {
      expect((await syncNow()).error).toBeNull();
      await subject.pushLight(await snapshot(repo.header().vaultRev + 5), await subject.peek());
      const file = drive.vaultFile();
      if (file === undefined) throw new Error('no vault file');
      const parsed = JSON.parse(new TextDecoder().decode(file.content)) as { buckets: Record<string, string> };
      const [index, sealed] = Object.entries(parsed.buckets)[0] ?? [];
      if (index === undefined || sealed === undefined) throw new Error('no stored bucket');
      parsed.buckets[index] = `${sealed.slice(0, 40)}${sealed[40] === 'A' ? 'B' : 'A'}${sealed.slice(41)}`;
      file.content = new TextEncoder().encode(JSON.stringify(parsed));
      const before = drive.vaultFile()?.version;

      const failed = await syncNow();
      expect(failed.error).toBe('CORRUPT_REMOTE');
      expect(drive.vaultFile()?.version).toBe(before);
    } finally {
      resetSync();
    }
  });

  it('records nothing for an upload refused before it was sent', async () => {
    const subject = provider();
    const first = await subject.pushLight(await snapshot(1), null);
    await subject.pushLight(await snapshot(2), first);
    await expect(subject.pushLight(await snapshot(3), first)).rejects.toBeInstanceOf(
      PreconditionFailed,
    );
    expect(await readPushStarted()).toBeNull();
  });
});

describe('the heavy tier', () => {
  const thumb = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);

  it('stores a thumbnail in its own folder, named after the item', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    await subject.putThumb('item-1', thumb);

    const file = drive.byName(thumbFileName('item-1'));
    expect(file?.appProperties).toEqual({ vmItem: 'item-1' });
    expect(file?.parents).toEqual([drive.byName(THUMBS_FOLDER_NAME)?.id]);
    expect([...(file?.content ?? [])]).toEqual([...thumb]);
  });

  it('reads it back byte for byte', async () => {
    const subject = provider();
    await subject.putThumb('item-1', thumb);
    expect([...((await subject.getThumb('item-1')) ?? [])]).toEqual([...thumb]);
  });

  it('replaces rather than duplicating', async () => {
    const subject = provider();
    await subject.putThumb('item-1', thumb);
    await subject.putThumb('item-1', new Uint8Array([9, 9]));
    expect([...drive.files.values()].filter((file) => file.name === thumbFileName('item-1'))).toHaveLength(1);
    expect([...((await subject.getThumb('item-1')) ?? [])]).toEqual([9, 9]);
  });

  it('answers null for an item with no thumbnail', async () => {
    expect(await provider().getThumb('nothing')).toBeNull();
  });

  it('deletes one, and shrugs at deleting one that is not there', async () => {
    const subject = provider();
    await subject.putThumb('item-1', thumb);
    await subject.deleteThumb('item-1');
    expect(await subject.getThumb('item-1')).toBeNull();
    await expect(subject.deleteThumb('item-1')).resolves.toBeUndefined();
  });
});

/*
 * What Drive is on record as holding (§5.1, §13.3): the only thing that lets a repair short of room
 * know which cached copies Drive can give back (§5.4.2). Written when Drive answered, and only then.
 */
describe('what Drive is on record as holding', () => {
  const thumb = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const icon = new Uint8Array([4, 5, 6]);

  async function digest(bytes: Uint8Array): Promise<string> {
    return toBase64Url(await sha256(new Uint8Array(bytes)));
  }

  async function held(kind: 'thumb' | 'icon'): Promise<Record<string, unknown>> {
    return notesOf(await chrome.storage.local.get(null), kind);
  }

  beforeEach(async () => {
    await clearOnDrive();
  });

  it('notes the bytes of every upload Drive accepted, for pictures and icons apart', async () => {
    const subject = provider();
    await subject.putThumb('item-1', thumb);
    await subject.putIcon('keyed-host', icon);
    expect(await held('thumb')).toEqual({ 'item-1': await digest(thumb) });
    expect(await held('icon')).toEqual({ 'keyed-host': await digest(icon) });

    // Replaced on Drive, replaced on record.
    await subject.putThumb('item-1', new Uint8Array([9, 9]));
    expect(await held('thumb')).toEqual({
      'item-1': await digest(new Uint8Array([9, 9])),
    });
  });

  it('notes what Drive served, which is how a second computer learns it', async () => {
    await provider().putThumb('item-1', thumb);
    await provider().putIcon('keyed-host', icon);
    await clearOnDrive();

    const subject = provider();
    await subject.getThumb('item-1');
    await subject.getIcon('keyed-host');
    expect(await held('thumb')).toEqual({ 'item-1': await digest(thumb) });
    expect(await held('icon')).toEqual({ 'keyed-host': await digest(icon) });

    // Asked for one Drive does not have: nothing to note.
    expect(await subject.getThumb('nothing')).toBeNull();
    expect(Object.keys(await held('thumb'))).toEqual(['item-1']);
  });

  it('notes nothing for an upload Drive did not accept', async () => {
    drive.fail({ status: 403, reason: 'storageQuotaExceeded', times: 20 });
    await expect(provider().putThumb('item-1', thumb)).rejects.toThrow();
    await expect(provider().putIcon('keyed-host', icon)).rejects.toThrow();
    expect(await held('thumb')).toEqual({});
    expect(await held('icon')).toEqual({});
  });

  it('forgets a file before deleting it', async () => {
    const subject = provider();
    await subject.putThumb('item-1', thumb);
    await subject.putThumb('item-2', thumb);
    await subject.putIcon('keyed-host', icon);
    await subject.deleteThumb('item-1');
    await subject.deleteIcon('keyed-host');
    expect(Object.keys(await held('thumb'))).toEqual(['item-2']);
    expect(await held('icon')).toEqual({});

    // Forgotten even when the delete itself does not reach Drive: what Drive holds is then unknown.
    drive.fail({ status: 403, reason: 'storageQuotaExceeded', times: 20 });
    await expect(subject.deleteThumb('item-2')).rejects.toThrow();
    expect(await held('thumb')).toEqual({});
  });

  it('forgets everything when the Drive copy is deleted, or the connection forgotten', async () => {
    const subject = provider();
    await subject.putThumb('item-1', thumb);
    await subject.putIcon('keyed-host', icon);
    await subject.deleteRemote();
    expect(await held('thumb')).toEqual({});
    expect(await held('icon')).toEqual({});

    await subject.putThumb('item-1', thumb);
    await subject.putIcon('keyed-host', icon);
    await clearDriveRecord();
    expect(await held('thumb')).toEqual({});
    expect(await held('icon')).toEqual({});
  });

  it('notes nothing that lands after the connection was forgotten', async () => {
    await provider().putThumb('item-1', thumb);
    await clearDriveRecord();
    // A download still finishing on a connection this profile has let go of.
    expect([...((await provider().getThumb('item-1')) ?? [])]).toEqual([...thumb]);
    expect(await held('thumb')).toEqual({});
  });

  /** A provider whose Drive runs `after` once, as soon as a request to `path` has answered. */
  function interrupted(path: string, after: () => Promise<void>): DriveSyncProvider {
    let pending: (() => Promise<void>) | null = after;
    return provider(async (input, init) => {
      const response = await drive.fetch(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (pending !== null && url.includes(path)) {
        const run = pending;
        pending = null;
        await run();
      }
      return response;
    });
  }

  it('leaves no record when the connection is forgotten while a note is being made', async () => {
    // Armed once Drive has accepted the upload: the next look at `vm.drive` is the note's own, and
    // the disconnect starts the moment that look has answered that a connection is on record.
    let armed = false;
    const race: { disconnecting: Promise<void> | null } = { disconnecting: null };
    const area = mock.storage.local;
    const { get } = area;
    area.get = (keys) => {
      const answer = get(keys);
      const drive = keys === 'vm.drive' || (Array.isArray(keys) && keys.includes('vm.drive'));
      if (!armed || race.disconnecting !== null || !drive) return answer;
      return answer.then((found) => {
        race.disconnecting = clearDriveRecord();
        return found;
      });
    };
    try {
      const subject = interrupted('/upload/', () => {
        armed = true;
        return Promise.resolve();
      });
      await subject.putThumb('item-1', thumb);
      expect(race.disconnecting).not.toBeNull();
      await race.disconnecting;
    } finally {
      area.get = get;
    }
    expect(mock.storage.local.snapshot()).not.toHaveProperty('vm.drive');
    expect(await held('thumb')).toEqual({});

    // What a stale entry would have cost: Drive the provider again on a new connection, one that
    // need not have the file, and a repair short of room, which takes what the records say Drive
    // holds before anything else. With no entry, the picture here waits behind one Drive does hold.
    const settings = await chrome.storage.local.get(LOCAL_KEYS.settings);
    const filler = 'other.filler';
    try {
      await chrome.storage.local.set({ [LOCAL_KEYS.settings]: { providerId: 'drive' } });
      await writeDriveRecord(EMPTY_DRIVE_RECORD);
      await writeThumb('item-1', thumb, vaultEpoch());
      const onDrive = new Uint8Array(20_000).fill(7);
      await writeThumb('item-2', onDrive, vaultEpoch());
      await noteOnDrive('thumb', 'item-2', onDrive, onDriveEpoch());
      const used = await mock.storage.local.getBytesInUse(null);
      await mock.storage.local.set({
        [filler]: 'x'.repeat(mock.storage.local.QUOTA_BYTES - used - filler.length - 2 - 10),
      });
      // Only its size is measured here.
      const header = {} as VaultHeader;
      await expect(
        makeRoomForRepair({ aside: {}, header, notice: { missing: false, evicted: false } }),
      ).resolves.toBe(1);
      expect(await readThumb('item-1')).toEqual(thumb);
      expect(await readThumb('item-2')).toBeNull();
    } finally {
      await chrome.storage.local.remove([
        LOCAL_KEYS.settings,
        LOCAL_KEYS.repairNotice,
        onDriveKey('thumb', 'item-2'),
        'vm.thumbs.item-1',
        filler,
      ]);
      await chrome.storage.local.set(settings);
    }
  });

  it.each([
    ['an upload', '/upload/', (subject: DriveSyncProvider) => subject.putThumb('item-1', thumb)],
    [
      'a download',
      'alt=media',
      (subject: DriveSyncProvider) => subject.getThumb('item-1').then(() => undefined),
    ],
    ['an icon', '/upload/', (subject: DriveSyncProvider) => subject.putIcon('keyed-host', icon)],
  ])(
    'notes nothing for %s that set out before a disconnect, even once Drive is connected again',
    async (_name, path, request) => {
      await provider().putThumb('item-1', thumb);
      await clearOnDrive();
      const subject = interrupted(path, async () => {
        await clearDriveRecord();
        // Connected again — to another account, or after the Drive copy was deleted.
        await writeDriveRecord(EMPTY_DRIVE_RECORD);
      });
      await request(subject);
      expect(await held('thumb')).toEqual({});
      expect(await held('icon')).toEqual({});
    },
  );
});

describe('connecting and disconnecting', () => {
  it('learns the account address once and keeps it', async () => {
    const subject = provider();
    await subject.init();
    expect((await readDriveRecord()).email).toBe('someone@example.com');

    drive.requests.length = 0;
    await subject.init();
    expect(drive.requests).toHaveLength(0);
  });

  it('reports Drive’s own usage', async () => {
    expect(await provider().usage()).toEqual({ usedBytes: 4_000_000, quotaBytes: 15_000_000_000 });
  });

  it('leaves the user’s files exactly where they are on disconnect', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    await subject.disconnect();

    expect(drive.byName(VAULT_FILE_NAME)).toBeDefined();
    expect(drive.revoked).toEqual(['chrome-identity-token']);
    expect((await readDriveRecord()).fileId).toBeNull();
  });

  it('deletes them only when asked, as a second explicit step', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    await subject.deleteRemote();
    expect(drive.byName(DRIVE_FOLDER_NAME)).toBeUndefined();
  });

  // A copy waited on for a day is replaced by deleting the vault file and nothing else (§6.3): the
  // pictures and icons beside it are this vault's, and every computer reads them.
  it('can delete the vault file alone, keeping the pictures and icons beside it', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    await subject.putThumb('item-1', new Uint8Array([1, 2, 3]));
    await subject.putIcon('keyed-host', new Uint8Array([4, 5]));

    await subject.deleteLight();
    expect(drive.byName(VAULT_FILE_NAME)).toBeUndefined();
    expect(drive.byName(DRIVE_FOLDER_NAME)).toBeDefined();
    expect([...((await subject.getThumb('item-1')) ?? [])]).toEqual([1, 2, 3]);
    expect([...((await subject.getIcon('keyed-host')) ?? [])]).toEqual([4, 5]);
    expect((await readDriveRecord()).fileId).toBeNull();
    expect(await subject.peek()).toBeNull();

    // And the next push creates the file again, in the same folder.
    await subject.pushLight(await snapshot(2), null);
    expect(drive.byName(VAULT_FILE_NAME)?.parents).toEqual([drive.byName(DRIVE_FOLDER_NAME)?.id]);
  });
});

/*
 * §13.6: a vault file or folder that is not there — deleted, or in the bin, by the user or by
 * another computer's delete or destroy — is no remote at all, and is created again. The folder id
 * is cached, so it is checked whenever the vault file is not where it was.
 */
describe('a folder that is gone', () => {
  const thumb = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const icon = new Uint8Array([4, 5, 6]);

  function folder(): MockDriveFile {
    const found = drive.byName(DRIVE_FOLDER_NAME);
    if (found === undefined) throw new Error('no folder');
    return found;
  }

  async function held(kind: 'thumb' | 'icon'): Promise<Record<string, unknown>> {
    return notesOf(await chrome.storage.local.get(null), kind);
  }

  /** A file put in Drive behind this computer's back — by another computer, or by the user. */
  function plant(
    id: string,
    name: string,
    parents: string[],
    mimeType: string,
    content = new Uint8Array(),
    appProperties: Record<string, string> = {},
  ): void {
    const modifiedTime = new Date(clock).toISOString();
    drive.files.set(id, {
      id,
      name,
      mimeType,
      parents,
      appProperties,
      content,
      modifiedTime,
      version: 1,
      trashed: false,
    });
  }

  /** A provider whose Drive runs `after` once, as soon as a request to `path` has answered. */
  function interrupted(path: string, after: () => void): DriveSyncProvider {
    let pending: (() => void) | null = after;
    return provider(async (input, init) => {
      const response = await drive.fetch(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (pending !== null && url.includes(path)) {
        const run = pending;
        pending = null;
        run();
      }
      return response;
    });
  }

  it('is created again when it was deleted, rather than failing every push', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    const gone = folder().id;
    drive.remove(gone);

    expect(await subject.peek()).toBeNull();
    expect(await readDriveRecord()).toMatchObject({
      fileId: null,
      folderId: null,
      thumbsFolderId: null,
      iconsFolderId: null,
    });

    expect((await subject.pushLight(await snapshot(2), null)).vaultRev).toBe(2);
    expect(folder().id).not.toBe(gone);
    expect(drive.byName(VAULT_FILE_NAME)?.parents).toEqual([folder().id]);
  });

  it('is left alone in the bin, and a new one made beside it', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    const binned = folder();
    binned.trashed = true;

    // Drive still serves the binned file by id. Syncing on into it would fork the vault from any
    // computer that had started a new folder.
    expect(await subject.peek()).toBeNull();
    await subject.pushLight(await snapshot(2), null);
    expect(folder().id).not.toBe(binned.id);
    expect(drive.byName(VAULT_FILE_NAME)?.parents).toEqual([folder().id]);
    expect(drive.byName(VAULT_FILE_NAME)?.appProperties['vmRev']).toBe('2');
  });

  it('finds the copy another computer made in a new folder', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    const mine = await readDriveRecord();
    drive.remove(folder().id);
    // Another computer, with its own `vm.drive`: it finds nothing, and makes a new folder.
    await forget();
    await provider().pushLight(await snapshot(7), null);
    await writeDriveRecord(mine);

    expect((await subject.peek())?.vaultRev).toBe(7);
    expect((await readDriveRecord()).fileId).toBe(drive.byName(VAULT_FILE_NAME)?.id);
    // And pictures go into that folder, not a third one.
    await subject.putThumb('item-1', thumb);
    const folders = [...drive.files.values()].filter((file) => file.name === DRIVE_FOLDER_NAME);
    expect(folders).toHaveLength(1);
    expect(drive.byName(THUMBS_FOLDER_NAME)?.parents).toEqual([folder().id]);
  });

  it('is kept when only the vault file is in the bin, and the file made again in it', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    const kept = folder().id;
    const binned = drive.byName(VAULT_FILE_NAME);
    if (binned === undefined) throw new Error('no vault file');
    binned.trashed = true;

    expect(await subject.peek()).toBeNull();
    await subject.pushLight(await snapshot(2), null);
    expect(folder().id).toBe(kept);
    expect(drive.byName(VAULT_FILE_NAME)?.id).not.toBe(binned.id);
    expect(drive.byName(VAULT_FILE_NAME)?.parents).toEqual([kept]);
  });

  it('takes with it what this computer noted Drive held there', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    await subject.putThumb('item-1', thumb);
    await subject.putIcon('keyed-host', icon);
    drive.remove(folder().id);

    await subject.peek();
    expect(await held('thumb')).toEqual({});
    expect(await held('icon')).toEqual({});
  });

  it('is made afresh when it goes between the check and the upload', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    await subject.deleteLight();
    const gone = folder().id;
    // The check of the folder finds it there; it is deleted the moment that answer is in.
    const racing = interrupted(`files/${gone}?`, () => {
      drive.remove(gone);
    });

    expect((await racing.pushLight(await snapshot(2), null)).vaultRev).toBe(2);
    expect(folder().id).not.toBe(gone);
    expect(drive.byName(VAULT_FILE_NAME)?.parents).toEqual([folder().id]);
  });

  it('is not given a second vault file when another computer made a new one in that gap', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    await subject.deleteLight();
    const gone = folder().id;
    const theirs = encodeVault(await snapshot(7));
    // The check of the folder finds it there. As that answer comes in, another computer deletes the
    // folder and makes a new one, with its own vault file in it.
    const racing = interrupted(`files/${gone}?`, () => {
      drive.remove(gone);
      plant('their-folder', DRIVE_FOLDER_NAME, [], FOLDER_MIME);
      plant('their-file', VAULT_FILE_NAME, ['their-folder'], FILE_MIME, theirs, { vmRev: '7' });
    });

    const refused = await racing.pushLight(await snapshot(2), null).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(PreconditionFailed);
    expect((refused as PreconditionFailed).current?.vaultRev).toBe(7);
    // One copy, which the next sync merges: two would each be synced into by the computer that
    // made it, apart for good.
    const files = [...drive.files.values()].filter((file) => file.name === VAULT_FILE_NAME);
    expect(files.map((file) => file.id)).toEqual(['their-file']);
    expect((await subject.peek())?.vaultRev).toBe(7);
  });

  it.each([
    [
      'a picture',
      THUMBS_FOLDER_NAME,
      thumbFileName('item-2'),
      (subject: DriveSyncProvider) => subject.putThumb('item-2', thumb),
    ],
    [
      'an icon',
      ICONS_FOLDER_NAME,
      iconFileName('other-host'),
      (subject: DriveSyncProvider) => subject.putIcon('other-host', icon),
    ],
  ])('stores %s when its own folder was deleted', async (_what, sub, name, put) => {
    const subject = provider();
    await subject.putThumb('item-1', thumb);
    await subject.putIcon('keyed-host', icon);
    const gone = drive.byName(sub)?.id ?? '';
    drive.remove(gone);

    await put(subject);
    const stored = drive.byName(name);
    expect(stored?.parents).toEqual([drive.byName(sub)?.id]);
    expect(drive.byName(sub)?.id).not.toBe(gone);
    expect(drive.byName(sub)?.parents).toEqual([folder().id]);
    // The notes went with the folder, and the upload that found it gone set out before they did.
    expect(await held('thumb')).toEqual({});
    expect(await held('icon')).toEqual({});
  });

  /*
   * Drive takes a create into a folder in the bin, so a subfolder binned on its own was never
   * noticed: every new preview or icon went into the bin, where no other computer finds it.
   */
  it.each([
    [
      'a picture',
      THUMBS_FOLDER_NAME,
      thumbFileName('item-2'),
      (subject: DriveSyncProvider) => subject.putThumb('item-2', thumb),
    ],
    [
      'an icon',
      ICONS_FOLDER_NAME,
      iconFileName('other-host'),
      (subject: DriveSyncProvider) => subject.putIcon('other-host', icon),
    ],
  ])('stores %s outside the bin when its own folder was put there', async (_what, sub, name, put) => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    await subject.putThumb('item-1', thumb);
    await subject.putIcon('keyed-host', icon);
    const binned = drive.byName(sub);
    if (binned === undefined) throw new Error('no subfolder');
    binned.trashed = true;

    await put(subject);
    const stored = drive.byName(name);
    expect(stored).toBeDefined();
    expect(stored?.parents).toEqual([drive.byName(sub)?.id]);
    expect(drive.byName(sub)?.id).not.toBe(binned.id);
    expect(drive.byName(sub)?.parents).toEqual([folder().id]);
    // Left where the person put it: the bin is theirs to empty.
    expect(drive.files.get(binned.id)?.trashed).toBe(true);
    // What was noted of the binned folder's files describes files no longer there.
    expect(await held('thumb')).toEqual({});
    expect(await held('icon')).toEqual({});
    // The vault file's folder was never in question.
    expect((await subject.peek())?.vaultRev).toBe(1);
  });

  it('reads a picture another computer stored after the pictures folder went to the bin', async () => {
    const subject = provider();
    await subject.putThumb('item-1', thumb);
    const mine = await readDriveRecord();
    const binned = drive.byName(THUMBS_FOLDER_NAME);
    if (binned === undefined) throw new Error('no subfolder');
    binned.trashed = true;
    // Another computer, with its own `vm.drive`, finds no picture outside the bin and stores it
    // again — into a pictures folder it makes afresh.
    await forget();
    await provider().putThumb('item-1', thumb);
    await writeDriveRecord(mine);

    expect([...((await subject.getThumb('item-1')) ?? [])]).toEqual([...thumb]);
    expect((await readDriveRecord()).thumbsFolderId).toBeNull();
    await subject.putThumb('item-2', thumb);
    const folders = [...drive.files.values()].filter(
      (file) => file.name === THUMBS_FOLDER_NAME && !drive.isTrashed(file),
    );
    expect(folders).toHaveLength(1);
    expect(drive.byName(thumbFileName('item-2'))?.parents).toEqual([folders[0]?.id]);
  });

  it('is asked about only when a picture is not found in it', async () => {
    const subject = provider();
    await subject.putThumb('item-1', thumb);
    const pictures = drive.byName(THUMBS_FOLDER_NAME)?.id ?? '';
    drive.requests.length = 0;

    await subject.getThumb('item-1');
    expect(drive.requests.some((request) => request.url.includes(`files/${pictures}?`))).toBe(false);
    expect(await subject.getThumb('item-9')).toBeNull();
    expect(drive.requests.filter((request) => request.url.includes(`files/${pictures}?`))).toHaveLength(1);
    // Still there and not in the bin: kept.
    expect((await readDriveRecord()).thumbsFolderId).toBe(pictures);
  });

  it('stores a picture when the whole folder went before its pictures folder was made', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    const gone = folder().id;
    drive.remove(gone);

    await subject.putThumb('item-1', thumb);
    expect(folder().id).not.toBe(gone);
    expect(drive.byName(THUMBS_FOLDER_NAME)?.parents).toEqual([folder().id]);
    expect(drive.byName(thumbFileName('item-1'))?.parents).toEqual([
      drive.byName(THUMBS_FOLDER_NAME)?.id,
    ]);
  });

  it('reports a create Drive refuses a second time', async () => {
    let creates = 0;
    const subject = provider(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/upload/') && init?.method === 'POST') {
        creates++;
        const body = { error: { message: 'File not found.', errors: [{ reason: 'notFound' }] } };
        return new Response(JSON.stringify(body), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return await drive.fetch(input, init);
    });
    await expect(subject.putThumb('item-1', thumb)).rejects.toBeInstanceOf(NotFound);
    expect(creates).toBe(2);
  });
});

describe('deadlines', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('gives the vault file’s download the most the light tier may take, and a picture’s or an icon’s the minute', async () => {
    const subject = provider();
    await subject.pushLight(await snapshot(1), null);
    await subject.putThumb('item-1', new Uint8Array([1, 2, 3]));
    await subject.putIcon('keyed-host', new Uint8Array([4, 5, 6]));

    const deadlines = fakeDeadlines();
    const asked: (number | undefined)[] = [];
    const reading = provider((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('alt=media')) asked.push(deadlines.of(init?.signal));
      return drive.fetch(input, init);
    });
    await reading.pullLight();
    await reading.getThumb('item-1');
    await reading.getIcon('keyed-host');
    // 50 MB at 64 KB a second, on top of the minute: about fourteen minutes.
    expect(DRIVE_MAX_LIGHT_BYTES).toBe(50 * 1024 * 1024);
    expect(asked).toEqual([860_000, 60_000, 60_000]);
  });
});

describe('what the file looks like in Drive', () => {
  it('is an ordinary, user-visible file whose contents are ciphertext', async () => {
    await provider().pushLight(await snapshot(1), null);
    const text = utf8Decode(drive.byName(VAULT_FILE_NAME)?.content as Bytes);

    expect(text).toContain('VAULTAMARK');
    // INV-6: the header is plaintext by design and everything else is not. Nothing a bookmark says
    // may appear anywhere in this file.
    expect(text).not.toContain('example.com');
    expect(text).not.toContain('Alpha');
  });
});
