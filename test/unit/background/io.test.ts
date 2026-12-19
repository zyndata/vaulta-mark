/**
 * Import and export as the service worker exposes them.
 *
 * The formats themselves are tested in `test/unit/io/**` and the round trip in
 * `test/integration/portable-vault.test.ts`. What is asserted here is everything the worker adds:
 * the lock check on every path, the password verification in front of a "use my vault password"
 * export, the progress broadcasts, and the fact that reading Chrome's bookmarks and deleting them
 * are two different messages (INV-5).
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { VaultRepository } from '../../../src/storage/repo.js';
import { ROOT_ID, type VaultItem } from '../../../src/vault/types.js';
import { parseVmv } from '../../../src/io/import-encrypted.js';
import { exportVault, serializeVmv } from '../../../src/io/export-encrypted.js';
import { LOCAL_CHANGE_DEBOUNCE_MS } from '../../../src/sync/engine.js';
import {
  installChromeMock,
  uninstallChromeMock,
  type ChromeMock,
  type MockBookmarkNode,
  type StorageSnapshot,
} from '../../mocks/chrome.js';

const PASSWORD = 'correct horse battery staple';

type WorkerModule = typeof import('../../../src/background/index.js');

let mock: ChromeMock;
let seeded: StorageSnapshot;
/**
 * The unlocked session, captured once.
 *
 * Restoring it is what `session.ts` does after every worker restart: the DEK is in
 * `chrome.storage.session`, so the worker rehydrates from it without a KDF. Unlocking properly in
 * each of these tests would run PBKDF2 at 600,000 iterations seventeen times, which is CPU the
 * whole suite is sharing — and the cold-start budget in `message-router.test.ts` is measured in
 * milliseconds of wall clock on the same machine.
 */
let unlocked: StorageSnapshot;

const TREE: MockBookmarkNode[] = [
  {
    id: '0',
    title: '',
    children: [
      {
        id: '1',
        title: 'Bookmarks bar',
        children: [{ id: '10', title: 'Imported', url: 'https://imported.test/' }],
      },
    ],
  },
];

async function startWorker(): Promise<WorkerModule> {
  vi.resetModules();
  return await import('../../../src/background/index.js');
}

/** Open the vault by restoring the captured session, not by deriving the key again. */
async function unlock(): Promise<void> {
  await mock.storage.session.set(structuredClone(unlocked));
}

beforeAll(async () => {
  mock = installChromeMock();
  const repo = new VaultRepository({ coalesceMs: 0 });
  await repo.create(PASSWORD);
  await repo.apply([
    {
      kind: 'add',
      input: { type: 'bookmark', parentId: ROOT_ID, title: 'Seed', url: 'https://a.invalid/' },
    },
  ]);
  await repo.flush();
  seeded = structuredClone(mock.storage.local.snapshot());

  // One real unlock, through the worker, so the session record is exactly what production writes.
  await startWorker();
  await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
  unlocked = structuredClone(mock.storage.session.snapshot());
  uninstallChromeMock();
}, 60_000);

beforeEach(async () => {
  mock = installChromeMock({ manifestVersion: '1.2.3', grantedPermissions: ['bookmarks'] });
  mock.bookmarkRoots.splice(0, mock.bookmarkRoots.length, ...structuredClone(TREE));
  await mock.storage.local.set(structuredClone(seeded));
  await startWorker();
});

afterEach(() => {
  vi.restoreAllMocks();
  uninstallChromeMock();
});

describe('exporting', () => {
  it('refuses every path while the vault is locked', async () => {
    for (const message of [
      { type: 'EXPORT_VAULT', password: PASSWORD, mode: 'vault' },
      { type: 'PREVIEW_IMPORT', file: '{}', password: PASSWORD },
      { type: 'IMPORT_VAULT', file: '{}', password: PASSWORD, mode: 'merge' },
      { type: 'GET_ROLLBACK' },
      { type: 'ROLLBACK_IMPORT' },
      { type: 'NATIVE_TREE' },
      { type: 'IMPORT_NATIVE', ids: ['1'] },
      { type: 'DELETE_NATIVE', ids: ['10'] },
    ]) {
      await expect(mock.sendMessage(message)).resolves.toEqual({
        type: 'ERROR',
        code: 'VAULT_LOCKED',
      });
    }
  });

  it('produces a named, parseable .vmv', async () => {
    await unlock();
    const response = (await mock.sendMessage({
      type: 'EXPORT_VAULT',
      password: PASSWORD,
      mode: 'vault',
    })) as { type: string; filename: string; mime: string; text: string };

    expect(response.type).toBe('FILE');
    expect(response.filename).toMatch(/^vaultamark-\d{4}-\d{2}-\d{2}\.vmv$/u);
    expect(response.mime).toBe('application/octet-stream');
    expect(parseVmv(response.text).createdBy).toBe('VaultaMark 1.2.3');
  }, 60_000);

  it('refuses to seal a backup under a password that is not the vault (mode: vault)', async () => {
    // The worker holds the data key, not the password, so nothing else could catch this — and a
    // backup sealed under a typo is discovered on the day it is needed.
    await unlock();
    await expect(
      mock.sendMessage({ type: 'EXPORT_VAULT', password: 'not it', mode: 'vault' }),
    ).resolves.toEqual({ type: 'ERROR', code: 'WRONG_PASSWORD' });
  }, 60_000);

  it('accepts any password when the file gets one of its own (mode: custom)', async () => {
    await unlock();
    const response = (await mock.sendMessage({
      type: 'EXPORT_VAULT',
      password: 'a password of the files own',
      mode: 'custom',
    })) as { type: string };
    expect(response.type).toBe('FILE');
  }, 60_000);

  it('broadcasts progress while it works', async () => {
    await unlock();
    const seen = mock.observeMessages();
    await mock.sendMessage({ type: 'EXPORT_VAULT', password: PASSWORD, mode: 'vault' });
    expect(seen).toContainEqual(
      expect.objectContaining({ type: 'IO_PROGRESS', job: 'export' }),
    );
  }, 60_000);
});

describe('importing', () => {
  /**
   * Backup files, built once each.
   *
   * Every `exportVault` is a 600,000-iteration derivation, and most of these tests want *a* file
   * rather than a particular one. The empty backup is the one four of them share.
   */
  const files = new Map<string, Promise<string>>();

  function backup(key: string, items: Parameters<typeof exportVault>[0]): Promise<string> {
    const existing = files.get(key);
    if (existing !== undefined) return existing;
    const built = exportVault(items, PASSWORD, { version: '1.0.0' }).then(serializeVmv);
    files.set(key, built);
    return built;
  }

  it('previews without writing anything', async () => {
    await unlock();
    const before = (await mock.sendMessage({ type: 'GET_TREE' })) as { total: number };
    const file = await backup('empty', []);

    const preview = (await mock.sendMessage({
      type: 'PREVIEW_IMPORT',
      file,
      password: PASSWORD,
    })) as { type: string; bookmarks: number };
    expect(preview.type).toBe('IMPORT_PREVIEW');
    expect(preview.bookmarks).toBe(0);

    const after = (await mock.sendMessage({ type: 'GET_TREE' })) as { total: number };
    expect(after.total).toBe(before.total);
  }, 60_000);

  it('reports a wrong password rather than a corrupt file', async () => {
    await unlock();
    const file = await backup('empty', []);
    await expect(
      mock.sendMessage({ type: 'PREVIEW_IMPORT', file, password: 'wrong' }),
    ).resolves.toEqual({ type: 'ERROR', code: 'WRONG_PASSWORD' });
  }, 60_000);

  /*
   * A file the import refuses is the file's fault and nobody else's (§11.1). It used to be answered
   * with CORRUPT_VAULT, which a page puts as "The vault data on this device is damaged. Restore a
   * backup to recover it." — to someone restoring a backup into a vault with nothing wrong with it.
   */
  const ITEM = {
    id: 'crafted',
    type: 'bookmark',
    parentId: ROOT_ID,
    title: 'Crafted',
    url: 'https://file.test/',
    createdAt: 1,
    updatedAt: 1,
    order: 'a1',
    rev: 1,
  } as const;
  const altered = async (change: (file: Record<string, unknown>) => void): Promise<string> => {
    const file = JSON.parse(await backup('empty', [])) as Record<string, unknown>;
    change(file);
    return JSON.stringify(file);
  };

  it.each<[string, () => Promise<string>]>([
    ['something that is not JSON', () => Promise.resolve('not a backup')],
    ['an empty file', () => Promise.resolve('')],
    ['another program’s JSON', () => Promise.resolve('{"roots":{},"version":1}')],
    ['a download cut short', async () => (await backup('empty', [])).slice(0, -40)],
    ['a file claiming our magic and nothing else', () => Promise.resolve('{"magic":"VAULTAMARK-EXPORT"}')],
    ['a sync file with no bucket table', () => Promise.resolve('{"v":1,"header":{},"buckets":{}}')],
    ['a payload altered after it was sealed', () => altered((file) => (file['payload'] = 'AAAA'))],
    [
      'a wrapped key of the wrong length',
      () => altered((file) => (file['wrappedKey'] = { iv: 'AAAA', ct: 'AAAA' })),
    ],
    [
      'an item VaultaMark would not write',
      () => backup('wrong-shape', [{ ...ITEM, tags: 5 } as unknown as VaultItem]),
    ],
    [
      'a bookmark that is a script',
      () => backup('script', [{ ...ITEM, url: 'java\tscript:alert(1)' }]),
    ],
  ])('says of %s that the file is damaged, not the vault', async (_label, file) => {
    await unlock();
    const request = { file: await file(), password: PASSWORD };
    const refused = { type: 'ERROR', code: 'FILE_DAMAGED' };
    await expect(mock.sendMessage({ type: 'PREVIEW_IMPORT', ...request })).resolves.toEqual(refused);
    for (const mode of ['merge', 'replace']) {
      await expect(
        mock.sendMessage({ type: 'IMPORT_VAULT', ...request, mode }),
      ).resolves.toEqual(refused);
    }
    // Refused before anything was written: no undo of a replace that never happened.
    await expect(mock.sendMessage({ type: 'GET_ROLLBACK' })).resolves.toMatchObject({
      available: false,
    });
  }, 60_000);

  it('still says a file from a newer VaultaMark is newer', async () => {
    await unlock();
    const file = await altered((raw) => (raw['schemaVersion'] = 99));
    await expect(
      mock.sendMessage({ type: 'PREVIEW_IMPORT', file, password: PASSWORD }),
    ).resolves.toEqual({ type: 'ERROR', code: 'UNSUPPORTED_SCHEMA' });
  }, 60_000);

  it('still says the vault is damaged when that is what the import ran into', async () => {
    // The file is fine; the conflicts waiting on this computer, which a merge adds to, do not open.
    await unlock();
    const file = await backup('empty', []);
    await chrome.storage.local.set({ 'vm.conflicts': 'AAAA' });
    await expect(
      mock.sendMessage({ type: 'IMPORT_VAULT', file, password: PASSWORD, mode: 'merge' }),
    ).resolves.toEqual({ type: 'ERROR', code: 'CORRUPT_VAULT' });
  }, 60_000);

  it('applies a merge and tells open pages the vault changed', async () => {
    await unlock();
    const file = await backup('one-item', [
      {
        id: 'from-the-file',
        type: 'bookmark',
        parentId: ROOT_ID,
        title: 'From the file',
        url: 'https://file.test/',
        createdAt: 1,
        updatedAt: 1,
        order: 'a1',
        rev: 1,
      },
    ]);

    const seen = mock.observeMessages();
    const result = (await mock.sendMessage({
      type: 'IMPORT_VAULT',
      file,
      password: PASSWORD,
      mode: 'merge',
    })) as { type: string; added: number; mode: string };

    expect(result).toMatchObject({ type: 'IMPORT_RESULT', mode: 'merge', added: 1 });
    expect(seen).toContainEqual({ type: 'VAULT_CHANGED' });
  }, 60_000);

  it('restores an address longer than the add limit exactly as it was saved', async () => {
    // A backup is a vault, not a page: what it holds was saved, perhaps before the limit existed, and
    // a restore that dropped or refused it would not be one (ARCHITECTURE §11.1).
    await unlock();
    const url = `https://grafana.example.com/d/abc?${'var-host=a&'.repeat(300)}from=now-1h`;
    const file = await backup('long-address', [
      {
        id: 'long-address',
        type: 'bookmark',
        parentId: ROOT_ID,
        title: 'Dashboard',
        url,
        createdAt: 1,
        updatedAt: 1,
        order: 'a1',
        rev: 1,
      },
    ]);

    const result = await mock.sendMessage({ type: 'IMPORT_VAULT', file, password: PASSWORD, mode: 'merge' });
    expect(result).toMatchObject({ type: 'IMPORT_RESULT', added: 1 });
    await expect(mock.sendMessage({ type: 'GET_ITEM', id: 'long-address' })).resolves.toMatchObject({
      item: { url },
    });
  }, 60_000);

  it('offers an undo after a replace, and spends it', async () => {
    await unlock();
    const file = await backup('empty', []);

    await expect(mock.sendMessage({ type: 'GET_ROLLBACK' })).resolves.toEqual({
      type: 'ROLLBACK',
      available: false,
      createdAt: null,
      expiresAt: null,
    });

    await mock.sendMessage({ type: 'IMPORT_VAULT', file, password: PASSWORD, mode: 'replace' });
    const offer = (await mock.sendMessage({ type: 'GET_ROLLBACK' })) as { available: boolean };
    expect(offer.available).toBe(true);

    const undone = (await mock.sendMessage({ type: 'ROLLBACK_IMPORT' })) as {
      type: string;
      count: number;
    };
    expect(undone.type).toBe('COUNT');
    expect(undone.count).toBeGreaterThan(0);
    await expect(mock.sendMessage({ type: 'GET_ROLLBACK' })).resolves.toMatchObject({
      available: false,
    });
  }, 60_000);
});

describe('the undo of a replace', () => {
  /*
   * How long the snapshot behind it lives (§11.1). Only a look at the offer used to delete an
   * expired one, and only the Import/Export screen looks: an undo nobody went back for — the
   * likeliest kind — stayed on disk for good, a sealed copy of the vault the replace removed, past
   * its 24 hours and past the tombstone purge. And a later import left it on offer as the undo of
   * "the last import", which restoring it would have taken away too.
   */
  const DAY = 24 * 60 * 60 * 1000;
  let emptyFile: Promise<string> | null = null;

  async function replaceThenAge(expiresIn: number): Promise<void> {
    // The alarm is armed by `onInstalled`/`onStartup`, not by the first message.
    mock.triggerInstalled('update');
    await unlock();
    emptyFile ??= exportVault([], PASSWORD, { version: '1.0.0' }).then(serializeVmv);
    const file = await emptyFile;
    await mock.sendMessage({ type: 'IMPORT_VAULT', file, password: PASSWORD, mode: 'replace' });
    expect(await chrome.storage.local.get('vm.rollback')).not.toEqual({});
    const now = Date.now();
    await chrome.storage.local.set({
      'vm.rollbackMeta': { createdAt: now + expiresIn - DAY, expiresAt: now + expiresIn },
    });
  }

  const stored = async () =>
    Object.keys(await chrome.storage.local.get(['vm.rollback', 'vm.rollbackMeta'])).sort();

  it.each([
    ['unlocked', false],
    ['locked', true],
  ])('is deleted by the housekeeping alarm once expired, with the vault %s', async (_, lock) => {
    await replaceThenAge(-60_000);
    if (lock) await mock.sendMessage({ type: 'LOCK' });
    mock.triggerAlarm('vm.housekeeping');
    await vi.waitFor(
      async () => {
        expect(await stored()).toEqual([]);
      },
      { timeout: 10_000 },
    );
  }, 60_000);

  it('is given up by a copy from Chrome that comes after it', async () => {
    // The undo offers the vault from before *the last* import; restoring the replace's snapshot now
    // would take the copy away too.
    await replaceThenAge(60 * 60_000);
    await expect(mock.sendMessage({ type: 'IMPORT_NATIVE', ids: ['10'] })).resolves.toMatchObject({
      bookmarks: 1,
    });
    await expect(mock.sendMessage({ type: 'GET_ROLLBACK' })).resolves.toMatchObject({
      available: false,
    });
    expect(await stored()).toEqual([]);
  }, 60_000);

  it('is given up by a copy from Chrome that finds everything already there', async () => {
    // Still an import, and "the vault from before the last import" is still not the replace's.
    mock.triggerInstalled('update');
    await unlock();
    await mock.sendMessage({ type: 'IMPORT_NATIVE', ids: ['10'] });
    const backup = (await mock.sendMessage({
      type: 'EXPORT_VAULT',
      password: PASSWORD,
      mode: 'custom',
    })) as { text: string };
    await mock.sendMessage({
      type: 'IMPORT_VAULT',
      file: backup.text,
      password: PASSWORD,
      mode: 'replace',
    });
    expect(await stored()).toEqual(['vm.rollback', 'vm.rollbackMeta']);

    /** Copy the same bookmark in again, and say what that set going. */
    const copyAgain = async (): Promise<{ told: number; syncs: number }> => {
      const seen = mock.observeMessages();
      const timers = vi.spyOn(globalThis, 'setTimeout');
      await expect(mock.sendMessage({ type: 'IMPORT_NATIVE', ids: ['10'] })).resolves.toMatchObject({
        bookmarks: 0,
        folders: 0,
        duplicates: 1,
      });
      const syncs = timers.mock.calls.filter(([, wait]) => wait === LOCAL_CHANGE_DEBOUNCE_MS).length;
      timers.mockRestore();
      const told = seen.filter((message) => (message as { type: string }).type === 'VAULT_CHANGED');
      return { told: told.length, syncs };
    };

    // Another tab may be offering the undo, and VAULT_CHANGED is what it asks again on. The vault
    // itself is as it was, so there is nothing to send — and nobody to tell, once there is no undo.
    await expect(copyAgain()).resolves.toEqual({ told: 1, syncs: 0 });
    expect(await stored()).toEqual([]);
    await expect(copyAgain()).resolves.toEqual({ told: 0, syncs: 0 });
  }, 60_000);

  it('is kept by the housekeeping alarm while its day lasts', async () => {
    await replaceThenAge(60 * 60_000);
    await mock.sendMessage({ type: 'LOCK' });
    // The same module instance the alarm reaches, so the run can be awaited to its end.
    const session = await import('../../../src/background/session.js');
    await session.housekeep();
    expect(await stored()).toEqual(['vm.rollback', 'vm.rollbackMeta']);
  }, 60_000);

  /*
   * An undo pressed after its snapshot is gone. The offer stays on a screen that does not know —
   * another tab ran the import that gave it up, or the screen was left open past the day — and the
   * press used to answer CORRUPT_VAULT, which a page puts as "The vault data on this device is
   * damaged. Restore a backup to recover it.": false, and its advice is the very replace the undo
   * exists to guard against. The vault is fine; there is no undo left, and the answer says that.
   */
  it.each([
    [
      'a merge',
      async () => {
        await replaceThenAge(60 * 60_000);
        const file = await (emptyFile ??= exportVault([], PASSWORD, { version: '1.0.0' }).then(
          serializeVmv,
        ));
        await mock.sendMessage({ type: 'IMPORT_VAULT', file, password: PASSWORD, mode: 'merge' });
      },
    ],
    [
      'a copy from Chrome',
      async () => {
        await replaceThenAge(60 * 60_000);
        await mock.sendMessage({ type: 'IMPORT_NATIVE', ids: ['10'] });
      },
    ],
    [
      'the end of its day',
      async () => {
        await replaceThenAge(-60_000);
      },
    ],
    [
      // Its note left without the copy it describes. Both are written in one `set` and removed in
      // one `remove`, so only storage lost outside the extension gets here — and the vault is as
      // fine as in the cases above: what is gone is the undo.
      'the loss of its saved copy',
      async () => {
        await replaceThenAge(60 * 60_000);
        await chrome.storage.local.remove('vm.rollback');
      },
    ],
  ])('pressed after %s, says there is nothing to undo and changes nothing', async (_, gone) => {
    await gone();
    const before = await mock.sendMessage({ type: 'GET_TREE' });

    await expect(mock.sendMessage({ type: 'ROLLBACK_IMPORT' })).resolves.toEqual({
      type: 'ERROR',
      code: 'VAULT_STATE',
    });
    await expect(mock.sendMessage({ type: 'GET_TREE' })).resolves.toEqual(before);
    expect(await stored()).toEqual([]);
  }, 60_000);
});

describe('native bookmarks', () => {
  it('answers with the tree when the permission is granted', async () => {
    await unlock();
    const response = (await mock.sendMessage({ type: 'NATIVE_TREE' })) as {
      type: string;
      granted: boolean;
      nodes: { title: string; children?: unknown[] }[];
    };
    expect(response.type).toBe('NATIVE_TREE_STATE');
    expect(response.granted).toBe(true);
    expect(response.nodes[0]?.title).toBe('Bookmarks bar');
  }, 30_000);

  it('says so, rather than failing, when the permission is not granted', async () => {
    await unlock();
    mock.grantedPermissions.delete('bookmarks');
    await expect(mock.sendMessage({ type: 'NATIVE_TREE' })).resolves.toEqual({
      type: 'NATIVE_TREE_STATE',
      granted: false,
      nodes: [],
    });
  }, 30_000);

  it('imports a selection and leaves Chrome alone (INV-5)', async () => {
    await unlock();
    const result = (await mock.sendMessage({ type: 'IMPORT_NATIVE', ids: ['10'] })) as {
      type: string;
      bookmarks: number;
      folders: number;
    };
    expect(result).toMatchObject({ type: 'NATIVE_IMPORT', bookmarks: 1, folders: 1 });
    // The import is a read. Deleting is a different message, sent by a different button, behind a
    // different confirmation.
    expect(mock.removedBookmarks).toEqual([]);
  }, 60_000);

  it('tells open pages once about an import that brought something in, and sends it', async () => {
    await unlock();
    const seen = mock.observeMessages();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await expect(mock.sendMessage({ type: 'IMPORT_NATIVE', ids: ['10'] })).resolves.toMatchObject({
      bookmarks: 1,
    });
    expect(timers.mock.calls.map(([, wait]) => wait)).toContain(LOCAL_CHANGE_DEBOUNCE_MS);
    expect(seen.filter((message) => (message as { type: string }).type === 'VAULT_CHANGED')).toHaveLength(1);
  }, 60_000);

  it('names the Chrome bookmarks it skipped, so deleting the originals can leave them', async () => {
    await unlock();
    mock.bookmarkRoots[0]?.children?.[0]?.children?.push(
      { id: '11', title: 'Bookmarklet', url: 'javascript:void(0)' },
      { id: '12', title: 'Too long', url: `https://long.test/${'a'.repeat(2_048)}` },
    );
    const result = await mock.sendMessage({ type: 'IMPORT_NATIVE', ids: ['1'] });
    expect(result).toMatchObject({
      type: 'NATIVE_IMPORT',
      bookmarks: 1,
      skipped: 2,
      skippedIds: ['11', '12'],
    });
  }, 60_000);

  it('deletes only when told to, and only what it was told', async () => {
    await unlock();
    const response = (await mock.sendMessage({ type: 'DELETE_NATIVE', ids: ['10'] })) as {
      type: string;
      removed: number;
      failed: number;
    };
    expect(response).toEqual({ type: 'NATIVE_DELETE', removed: 1, failed: 0 });
    expect(mock.removedBookmarks).toEqual(['10']);
  }, 30_000);

  it('reports a missing permission as its own error code', async () => {
    await unlock();
    mock.grantedPermissions.delete('bookmarks');
    await expect(mock.sendMessage({ type: 'DELETE_NATIVE', ids: ['10'] })).resolves.toEqual({
      type: 'ERROR',
      code: 'BOOKMARKS_PERMISSION',
    });
  }, 30_000);
});
