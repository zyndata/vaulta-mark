/**
 * Reading a `.vmv` — and, mostly, refusing to.
 *
 * Everything an importer touches came off a filesystem, so this file is the hostile-input table the
 * project's testing rules ask for: every field of the container is damaged in turn, and the test
 * asserts not only that it was rejected but **which** failure was reported. That distinction is the
 * whole reason the container carries a wrapped key: `WrongPasswordError` sends someone back to their
 * password manager, `CorruptVaultError` sends them to their other backup, and getting the two the
 * wrong way round wastes the one and loses the other.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CorruptVaultError, UnsupportedSchemaError, WrongPasswordError } from '../../../src/crypto/errors.js';
import { MAX_KDF_ITERATIONS, MIN_KDF_ITERATIONS } from '../../../src/crypto/kdf.js';
import { VMV_MAGIC, exportVault, serializeVmv, type VmvFile } from '../../../src/io/export-encrypted.js';
import { applyImport, openVmv, parseVmv, previewOf } from '../../../src/io/import-encrypted.js';
import { restoreRollback, saveRollback } from '../../../src/io/rollback.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import { ROOT_ID, SCHEMA_VERSION, type VaultItem } from '../../../src/vault/types.js';
import { T0, bookmark, deleted, folder, itemMap } from '../../helpers/items.js';
import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';

const PASSWORD = 'a backup password worth typing';

const ITEMS = [
  folder('f1', { title: 'Work' }),
  bookmark('b1', { parentId: 'f1', createdAt: T0 - 5_000 }),
  bookmark('b2', { createdAt: T0 + 5_000 }),
  deleted(bookmark('b3')),
];

/** One export, shared: the tests below damage copies of it rather than making new ones. */
let cached: VmvFile | null = null;

async function sample(): Promise<VmvFile> {
  cached ??= await exportVault(ITEMS, PASSWORD, { version: '1.0.0', now: () => T0 });
  return cached;
}

async function damaged(change: (file: Record<string, unknown>) => void): Promise<string> {
  const file = JSON.parse(serializeVmv(await sample())) as Record<string, unknown>;
  change(file);
  return JSON.stringify(file);
}

describe('parseVmv', () => {
  it('accepts what the writer produced', async () => {
    expect(parseVmv(serializeVmv(await sample())).magic).toBe(VMV_MAGIC);
  }, 30_000);

  it.each([
    ['empty', ''],
    ['not JSON at all', 'this is not a backup'],
    ['truncated mid-object', '{"magic":"VAULTAMARK-EXPORT","formatVer'],
    ['a JSON array', '[]'],
    ['JSON null', 'null'],
    ['a bare number', '42'],
  ])('rejects %s as corrupt', (_label, text) => {
    expect(() => parseVmv(text)).toThrow(CorruptVaultError);
  });

  it('rejects a file that is not ours', () => {
    expect(() => parseVmv(JSON.stringify({ magic: 'SOMETHING-ELSE' }))).toThrow(CorruptVaultError);
  });

  it.each([
    ['no format version', (file: Record<string, unknown>) => delete file['formatVersion']],
    ['a fractional format version', (file: Record<string, unknown>) => (file['formatVersion'] = 1.5)],
    ['no schema version', (file: Record<string, unknown>) => delete file['schemaVersion']],
    ['no KDF block', (file: Record<string, unknown>) => delete file['kdf']],
    ['a KDF array', (file: Record<string, unknown>) => (file['kdf'] = [])],
    [
      'an unknown KDF algorithm',
      (file: Record<string, unknown>) => ((file['kdf'] as Record<string, unknown>)['alg'] = 'scrypt'),
    ],
    [
      'too few iterations',
      (file: Record<string, unknown>) =>
        ((file['kdf'] as Record<string, unknown>)['iterations'] = MIN_KDF_ITERATIONS - 1),
    ],
    [
      'too many iterations',
      (file: Record<string, unknown>) =>
        ((file['kdf'] as Record<string, unknown>)['iterations'] = MAX_KDF_ITERATIONS + 1),
    ],
    [
      '2^31 - 1 iterations',
      (file: Record<string, unknown>) =>
        ((file['kdf'] as Record<string, unknown>)['iterations'] = 2 ** 31 - 1),
    ],
    [
      '2^32 - 1 iterations',
      (file: Record<string, unknown>) =>
        ((file['kdf'] as Record<string, unknown>)['iterations'] = 2 ** 32 - 1),
    ],
    [
      'a salt that is not base64url',
      (file: Record<string, unknown>) => ((file['kdf'] as Record<string, unknown>)['salt'] = 'not base64!'),
    ],
    ['no wrapped key', (file: Record<string, unknown>) => delete file['wrappedKey']],
    [
      'a wrapped key with no ciphertext',
      (file: Record<string, unknown>) => delete (file['wrappedKey'] as Record<string, unknown>)['ct'],
    ],
    ['no payload', (file: Record<string, unknown>) => delete file['payload']],
    ['an empty payload', (file: Record<string, unknown>) => (file['payload'] = '')],
    ['a payload that is not base64url', (file: Record<string, unknown>) => (file['payload'] = '@@@')],
  ])('rejects %s as corrupt', async (_label, change) => {
    const text = await damaged(change);
    expect(() => parseVmv(text)).toThrow(CorruptVaultError);
  }, 30_000);

  it('reports a newer container as unsupported rather than corrupt', async () => {
    // The file is fine and this build is old. Telling someone their backup is damaged is how a good
    // backup gets deleted.
    const text = await damaged((file) => (file['formatVersion'] = 99));
    expect(() => parseVmv(text)).toThrow(UnsupportedSchemaError);
  }, 30_000);

  it('reports a newer vault schema as unsupported', async () => {
    const text = await damaged((file) => (file['schemaVersion'] = SCHEMA_VERSION + 1));
    expect(() => parseVmv(text)).toThrow(UnsupportedSchemaError);
  }, 30_000);

  it('tolerates a missing createdAt and createdBy', async () => {
    const text = await damaged((file) => {
      delete file['createdAt'];
      file['createdBy'] = 42;
    });
    const parsed = parseVmv(text);
    expect(parsed.createdAt).toBe(0);
    expect(parsed.createdBy).toBe('');
  }, 30_000);
});

describe('openVmv', () => {
  it('decrypts and validates every item', async () => {
    const items = await openVmv(await sample(), PASSWORD);
    expect([...items.keys()].sort()).toEqual(['b1', 'b2', 'b3', 'f1']);
    expect(items.get('b1')?.parentId).toBe('f1');
  }, 30_000);

  it.each([
    ['tags that are a number', { tags: 5 }],
    ['an unusable order key', { order: '~' }],
    ["the root's id", { id: 'root' }],
    ['a script for an address', { url: 'java\nscript:alert(document.domain)' }],
    ['a page of its own for an address', { url: ' DATA:text/html,<script>alert(1)</script>' }],
  ])(
    'refuses a file holding an item with %s, before anything is written, naming only its position',
    async (_label, change) => {
      // Sealed under a password the file's author chose: the payload opens, and is still not ours.
      // The whole file goes (ARCHITECTURE §11.1) — the other items are no reason to keep this one.
      const crafted = { ...bookmark('evil', { title: 'Private title' }), ...change };
      const file = await exportVault(
        [folder('f1'), crafted as unknown as VaultItem],
        PASSWORD,
        { version: '1.0.0', now: () => T0 },
      );
      const opened = openVmv(parseVmv(serializeVmv(file)), PASSWORD);
      await expect(opened).rejects.toThrow(CorruptVaultError);
      await expect(opened).rejects.toThrow(/item 1 /);
      await expect(opened).rejects.not.toThrow(/Private title|example\.com/);
    },
    30_000,
  );

  it('reports a wrong password as a wrong password', async () => {
    await expect(openVmv(await sample(), 'not the password')).rejects.toThrow(WrongPasswordError);
  }, 30_000);

  it('reports a tampered payload as corruption, not as a wrong password', async () => {
    // This is the case the wrapped key exists for. The password is right, so the wrap opens; the
    // payload does not, and that can only mean the bytes changed.
    const file = await sample();
    const at = file.payload.length - 5;
    const original = file.payload.charAt(at);
    const payload =
      file.payload.slice(0, at) + (original === 'A' ? 'B' : 'A') + file.payload.slice(at + 1);
    const damagedFile: VmvFile = { ...file, payload };
    await expect(openVmv(damagedFile, PASSWORD)).rejects.toThrow(CorruptVaultError);
  }, 30_000);

  it('reports a truncated payload as corruption', async () => {
    const file = await sample();
    await expect(openVmv({ ...file, payload: file.payload.slice(0, 20) }, PASSWORD)).rejects.toThrow(
      CorruptVaultError,
    );
  }, 30_000);

  it('refuses a payload sealed for a different format version', async () => {
    // The AAD binds the container's own version, so a file relabelled to v2 will not open as v2.
    // That is the property that lets a v1 file keep opening after the vault schema moves on.
    const file = await sample();
    await expect(openVmv({ ...file, formatVersion: 2 }, PASSWORD)).rejects.toThrow(CorruptVaultError);
  }, 30_000);
});

describe('previewOf', () => {
  it('counts what is in the file and what the vault already knows', async () => {
    const file = await sample();
    const items = await openVmv(file, PASSWORD);
    const vault = itemMap(bookmark('b1'), bookmark('other'));

    const preview = previewOf(file, items, vault);
    expect(preview).toEqual({
      bookmarks: 2,
      folders: 1,
      deleted: 1,
      oldest: T0 - 5_000,
      newest: T0 + 5_000,
      createdAt: T0,
      createdBy: 'VaultaMark 1.0.0',
      schemaVersion: SCHEMA_VERSION,
      includesThumbs: false,
      known: 1,
    });
  }, 30_000);

  it('never reports more already here than there is in the file', async () => {
    // The file holds three live items (two bookmarks and a folder) and one tombstone. A vault that
    // recognises every id in it — the tombstone included — must still not be told that four of three
    // are already here. An earlier version counted every recognised id and produced exactly that:
    // "38 of them are already in this vault" under a line reading "28 bookmarks in 1 folders".
    const file = await sample();
    const items = await openVmv(file, PASSWORD);
    const vault = itemMap(folder('f1'), bookmark('b1'), bookmark('b2'), deleted(bookmark('b3')));

    const preview = previewOf(file, items, vault);
    expect(preview.known).toBe(3);
    expect(preview.known).toBeLessThanOrEqual(preview.bookmarks + preview.folders);
  }, 30_000);

  it('does not count a bookmark this vault has deleted as one it already has', async () => {
    // The file says alive, the vault says deleted. That is a question a merge asks (§6.4), not
    // something this vault already holds.
    const file = await sample();
    const items = await openVmv(file, PASSWORD);
    const vault = itemMap(deleted(bookmark('b1')), bookmark('b2'));

    expect(previewOf(file, items, vault).known).toBe(1);
  }, 30_000);

  it('answers with null dates for a file holding no live bookmarks', async () => {
    const file = await sample();
    const preview = previewOf(file, itemMap(folder('f9')), new Map());
    expect(preview).toMatchObject({ bookmarks: 0, folders: 1, oldest: null, newest: null });
  }, 30_000);
});

describe('applyImport, with the vault in use', () => {
  /*
   * An import reads the vault, then awaits — the pending conflicts in a merge, the undo snapshot
   * in a replace — then installs a set computed from what it read. A keyboard-shortcut add or an
   * open landing in that await was not in the set, and disappeared with its add reported as done.
   */
  let repo: VaultRepository;

  beforeEach(async () => {
    installChromeMock();
    repo = new VaultRepository({ coalesceMs: 0 });
    await repo.create(PASSWORD);
  }, 30_000);

  afterEach(async () => {
    await repo.lock({ flush: false });
    uninstallChromeMock();
  });

  const addMeanwhile = () =>
    repo.apply([
      {
        kind: 'add',
        input: { type: 'bookmark', title: 'Added meanwhile', url: 'https://meanwhile.test/' },
      },
    ]);

  it('keeps a bookmark added while a merge is being applied', async () => {
    await Promise.all([
      applyImport(repo, itemMap(bookmark('from-the-file')), 'merge'),
      addMeanwhile(),
    ]);

    const titles = repo.getAll().map((item) => item.title);
    expect(titles).toContain('Added meanwhile');
    expect(titles).toContain('Bookmark from-the-file');
  }, 30_000);

  it('brings an item no folder can reach back to the top level in a replace, as a merge does', async () => {
    // A file can name a folder it does not hold, a bookmark as a folder, or two folders inside each
    // other. Installed as it is, each of those is an item nobody can find in any listing.
    await applyImport(
      repo,
      itemMap(
        bookmark('lost', { parentId: 'not-in-the-file' }),
        bookmark('host'),
        bookmark('under-a-bookmark', { parentId: 'host' }),
        folder('a', { parentId: 'b' }),
        folder('b', { parentId: 'a' }),
        folder('kept'),
        bookmark('filed', { parentId: 'kept' }),
      ),
      'replace',
      { now: () => T0 },
    );
    const reached = (id: string) => {
      let item = repo.getItem(id);
      for (let depth = 0; item !== undefined && depth < 10; depth++) {
        if (item.parentId === ROOT_ID) return true;
        item = repo.getItem(item.parentId);
      }
      return false;
    };
    for (const id of ['lost', 'under-a-bookmark', 'a', 'b', 'filed']) expect(reached(id), id).toBe(true);
    expect(repo.getItem('filed')?.parentId).toBe('kept');
    expect(repo.getItem('lost')?.parentId).toBe(ROOT_ID);
  }, 30_000);

  it.each(['merge', 'replace'] as const)(
    'opens a backup holding items that are their own parent, and a %s puts them at the top level',
    async (mode) => {
      // What a vault an earlier version's import left one in writes into every backup it makes.
      const file = await exportVault(
        [bookmark('loop', { parentId: 'loop' }), folder('self', { parentId: 'self' })],
        PASSWORD,
        { version: '1.0.0', now: () => T0 },
      );
      const items = await openVmv(parseVmv(serializeVmv(file)), PASSWORD);
      await applyImport(repo, items, mode, { now: () => T0 });
      expect(repo.getItem('loop')?.parentId).toBe(ROOT_ID);
      expect(repo.getItem('self')?.parentId).toBe(ROOT_ID);
    },
    30_000,
  );

  it('puts a bookmark added while a replace is being applied into its undo', async () => {
    await Promise.all([
      applyImport(repo, itemMap(bookmark('from-the-file')), 'replace', { now: () => T0 }),
      addMeanwhile(),
    ]);
    expect(repo.getAll().map((item) => item.title)).toEqual(['Bookmark from-the-file']);

    await restoreRollback(repo, T0);
    expect(repo.getAll().map((item) => item.title)).toEqual(['Added meanwhile']);
  }, 30_000);

  it('undoes a replace without bringing back a script saved as a bookmark', async () => {
    // The snapshot an earlier version took of a vault that held one (§3.3). What the undo puts back
    // is what a backup is made of, and a restore refuses a file holding one.
    const vault = itemMap(bookmark('good'), bookmark('evil', { url: 'javascript:alert(1)' }));
    await saveRollback(repo, vault, T0);
    expect(await restoreRollback(repo, T0)).toBe(1);
    expect(repo.getAll({ includeDeleted: true }).map((item) => item.id)).toEqual(['good']);
  }, 30_000);
});

describe('what an import reports', () => {
  /*
   * The manager says "Imported N bookmarks" after a merge and "Restored N bookmarks" after a
   * replace, beside "The vault now holds M items". Both numbers are bookmarks: an earlier version
   * counted every id the vault did not have, so a backup's folders and deletions were announced
   * as bookmarks — 5 "imported" from a file the preview had said held 2 — and a restore of the
   * vault's own backup reported 0, every id in it being one the vault already had.
   */
  let repo: VaultRepository;

  beforeEach(async () => {
    installChromeMock();
    repo = new VaultRepository({ coalesceMs: 0 });
    await repo.create(PASSWORD);
  }, 30_000);

  afterEach(async () => {
    await repo.lock({ flush: false });
    uninstallChromeMock();
  });

  const FILE = itemMap(
    folder('f1'),
    bookmark('b1', { parentId: 'f1' }),
    bookmark('b2'),
    deleted(bookmark('b3')),
    deleted(folder('f2')),
  );

  it('counts only the live bookmarks a merge brought in', async () => {
    const result = await applyImport(repo, FILE, 'merge', { now: () => T0 });
    expect(result).toMatchObject({ mode: 'merge', added: 2, bookmarks: 2, total: 3 });
  }, 30_000);

  it('does not count a bookmark the vault already has, or one it deleted', async () => {
    await applyImport(repo, itemMap(bookmark('b1'), deleted(bookmark('b2'))), 'merge', {
      now: () => T0,
    });
    // b1 is already here; b2 is deleted here and alive in the file, which a merge asks about
    // rather than brings back (§6.4) — so neither came in.
    const result = await applyImport(repo, itemMap(bookmark('b1'), bookmark('b2')), 'merge', {
      now: () => T0 + 1_000,
    });
    expect(result).toMatchObject({ added: 0, bookmarks: 1 });
  }, 30_000);

  it('reports every bookmark a replace restored, ones the vault already had too', async () => {
    await applyImport(repo, FILE, 'merge', { now: () => T0 });
    const backup = repo.items();
    // Restoring the vault's own backup, unchanged: every id in it is one the vault already has.
    const unchanged = await applyImport(repo, new Map(backup), 'replace', { now: () => T0 });
    expect(unchanged).toMatchObject({ mode: 'replace', bookmarks: 2, total: 3 });

    // And after everything in it was deleted: back from tombstones, so new to the live vault.
    await repo.apply([
      { kind: 'delete', id: 'b1' },
      { kind: 'delete', id: 'b2' },
    ]);
    const restored = await applyImport(repo, new Map(backup), 'replace', { now: () => T0 });
    expect(restored).toMatchObject({ mode: 'replace', added: 2, bookmarks: 2, total: 3 });
  }, 30_000);
});

describe('a backup brings its addresses back as they were', () => {
  /*
   * The other half of the one rule on an address's length (ARCHITECTURE §3.5): what a vault already
   * held is carried as it is. A bookmark saved before the limit existed, or synced from a computer
   * without it, is in a backup at whatever length it had, and a restore that dropped it would lose
   * it with nowhere to say so. An import from Chrome's bookmarks is the half that is held to it.
   */
  const LONG = `https://grafana.example.com/d/abc?${'var-host=h:9100&'.repeat(200)}from=now-1h`;
  let repo: VaultRepository;

  beforeEach(async () => {
    installChromeMock();
    repo = new VaultRepository({ coalesceMs: 0 });
    await repo.create(PASSWORD);
  }, 30_000);

  afterEach(async () => {
    await repo.lock({ flush: false });
    uninstallChromeMock();
  });

  it.each(['merge', 'replace'] as const)('in a %s import, past the limit', async (mode) => {
    expect(LONG.length).toBeGreaterThan(2_048);
    const file = await exportVault([bookmark('long', { url: LONG })], PASSWORD, {
      version: '1.0.0',
      now: () => T0,
    });
    const items = await openVmv(parseVmv(serializeVmv(file)), PASSWORD);
    await applyImport(repo, items, mode, { now: () => T0 });

    const urls = repo.getAll().map((item) => (item.type === 'bookmark' ? item.url : null));
    expect(urls).toContain(LONG);
  }, 30_000);
});
