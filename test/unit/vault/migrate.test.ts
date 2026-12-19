import { describe, expect, it } from 'vitest';

import { CorruptVaultError, UnsupportedSchemaError } from '../../../src/crypto/errors.js';
import { merge } from '../../../src/sync/merge.js';
import { MIGRATIONS, migrate, needsMigration } from '../../../src/vault/migrate.js';
import {
  addItem,
  allTags,
  listChildren,
  normalizeUrl,
  toItemMap,
} from '../../../src/vault/model.js';
import { FIRST_ORDER, compareOrder, isOrderKey } from '../../../src/vault/order.js';
import { buildSearchIndex, search } from '../../../src/vault/search.js';
import {
  ROOT_ID,
  SCHEMA_VERSION,
  isDeleted,
  noteOf,
  tagsOf,
  type Bookmark,
} from '../../../src/vault/types.js';
import vaultV1 from '../../fixtures/vault-v1.json' with { type: 'json' };

const READING_FOLDER = '0f2b6a54-4f1d-4a0c-9d4a-0a1b2c3d4e01';
const PADDING_PAPER = '0f2b6a54-4f1d-4a0c-9d4a-0a1b2c3d4e04';
const KEY_SEPARATION = '0f2b6a54-4f1d-4a0c-9d4a-0a1b2c3d4e05';
const DELETED_ITEM = '0f2b6a54-4f1d-4a0c-9d4a-0a1b2c3d4e06';

describe('migrate', () => {
  it('loads the committed v1 fixture and produces a v2 payload', () => {
    const payload = migrate(vaultV1, vaultV1.schemaVersion);
    expect(payload.items).toHaveLength(vaultV1.items.length);
    expect(SCHEMA_VERSION).toBe(2);
  });

  it('converts integer ordering to fractional index keys', () => {
    const items = toItemMap(migrate(vaultV1, 1).items);
    for (const item of items.values()) {
      expect(isOrderKey(item.order), item.id).toBe(true);
    }
    // v1 ordered the Reading folder 10 then 20; the fractional keys must preserve that.
    const reading = listChildren(items, READING_FOLDER);
    expect(reading.map((item) => item.id)).toEqual([KEY_SEPARATION, PADDING_PAPER]);
    expect(compareOrder(reading[0]!.order, reading[1]!.order)).toBe(-1);
  });

  it('re-numbers each parent independently', () => {
    const items = toItemMap(migrate(vaultV1, 1).items);
    const top = listChildren(items, ROOT_ID);
    // v1 orders at the top level were 0, 1, 2 — the bookmark first, then the two folders.
    expect(top.map((item) => item.title)).toEqual(['Example Domain', 'Reading', 'Work']);
  });

  it('defaults tags and notes without writing empty values into the ciphertext', () => {
    const items = toItemMap(migrate(vaultV1, 1).items);
    const bookmark = items.get(PADDING_PAPER) as Bookmark;
    expect(tagsOf(bookmark)).toEqual([]);
    expect(noteOf(bookmark)).toBe('');
    // Absent, not `[]`/`""`: every item paying for an empty array costs real sync quota.
    expect('tags' in bookmark).toBe(false);
    expect('note' in bookmark).toBe(false);
    expect('thumb' in bookmark).toBe(false);
    expect('og' in bookmark).toBe(false);
  });

  it('carries tombstones through unchanged', () => {
    const items = toItemMap(migrate(vaultV1, 1).items);
    expect(isDeleted(items.get(DELETED_ITEM)!)).toBe(true);
  });

  it('is a no-op at the current version', () => {
    const already = { items: migrate(vaultV1, 1).items };
    const again = migrate(already, SCHEMA_VERSION);
    expect(again.items).toEqual(already.items);
  });

  it('refuses a vault from a newer build rather than downgrade-writing it', () => {
    expect(() => migrate({ items: [] }, SCHEMA_VERSION + 1)).toThrow(UnsupportedSchemaError);
    try {
      migrate({ items: [] }, 9);
    } catch (error) {
      expect(error).toBeInstanceOf(UnsupportedSchemaError);
      expect((error as UnsupportedSchemaError).schemaVersion).toBe(9);
      expect((error as UnsupportedSchemaError).supportedVersion).toBe(SCHEMA_VERSION);
    }
  });

  it('rejects a schema version that was never one', () => {
    expect(() => migrate({ items: [] }, 0)).toThrow(CorruptVaultError);
    expect(() => migrate({ items: [] }, 1.5)).toThrow(CorruptVaultError);
  });

  it('rejects a payload that is not a payload', () => {
    expect(() => migrate(null, 2)).toThrow(CorruptVaultError);
    expect(() => migrate('nope', 2)).toThrow(CorruptVaultError);
    expect(() => migrate({}, 2)).toThrow(CorruptVaultError);
    expect(() => migrate({ items: [1] }, 2)).toThrow(CorruptVaultError);
    expect(() => migrate({ items: [null] }, 2)).toThrow(CorruptVaultError);
  });

  it('rejects an item whose required fields are missing or of the wrong type', () => {
    const good = {
      id: 'x',
      type: 'bookmark',
      parentId: ROOT_ID,
      title: 't',
      url: 'https://x.test/',
      order: 'a0',
      createdAt: 1,
      updatedAt: 1,
      rev: 1,
    };
    expect(() => migrate({ items: [good] }, 2)).not.toThrow();
    expect(() => migrate({ items: [{ ...good, type: 'link' }] }, 2)).toThrow(CorruptVaultError);
    expect(() => migrate({ items: [{ ...good, id: 7 }] }, 2)).toThrow(CorruptVaultError);
    expect(() => migrate({ items: [{ ...good, rev: 'one' }] }, 2)).toThrow(CorruptVaultError);
    expect(() => migrate({ items: [{ ...good, url: undefined }] }, 2)).toThrow(CorruptVaultError);
  });

  it('reports when a stored vault needs migrating', () => {
    expect(needsMigration(1)).toBe(true);
    expect(needsMigration(SCHEMA_VERSION)).toBe(false);
  });

  it('registers one step per version gap, in order', () => {
    expect(MIGRATIONS.map((step) => [step.from, step.to])).toEqual([[1, 2]]);
  });
});

/**
 * Addresses that are a script or a page of their own, spelled every way `URL` — so the browser — still
 * reads as one: spaces and control characters in front, tabs and line breaks anywhere, any case.
 */
const PAYLOAD_URLS = [
  'javascript:alert(1)',
  'JavaScript:alert(1)',
  ' javascript:alert(1)',
  '\u0001javascript:alert(1)',
  '\t\u0000 \n\u001fjavascript:alert(1)',
  'java\nscript:alert(1)',
  'java\tscript:alert(1)',
  'j\r\na\tvascript\n:alert(1)',
  // Nothing `URL` can parse, until `normalizeUrl` trims it.
  '\u00a0javascript:alert(1)',
  '\ufeff\u2003\u0001data:text/html,x',
  'javascript:',
  'javascript://example.com/%0aalert(1)',
  'data:text/html,<script>alert(1)</script>',
  'DATA:text/html;base64,PHNjcmlwdD4=',
  '\u0000dA\tTa:,x',
  'data:',
];

/** Addresses that are neither, near misses first. `URL` cannot parse some, so they have no scheme. */
const CARRIED_URLS = [
  'https://example.com/?u=javascript:alert(1)',
  'https://example.com/#data:text/html,x',
  'http://data/',
  'http://javascript/',
  'javascript',
  'data',
  'java script:alert(1)',
  'javascript\u0000:alert(1)',
  '/javascript:alert(1)',
  '\u0001\u00a0javascript:alert(1)',
  '\u200bjavascript:alert(1)',
  'x-javascript:alert(1)',
  'javascripts:alert(1)',
  'dat:1234',
  'database://example.com/',
  'view-source:javascript:alert(1)',
  'file:///D:/data:/page.html',
  'chrome://settings/',
  'about:blank',
  'mailto:d@example.com',
  '',
  `https://example.com/${'d'.repeat(5_000)}`,
];

/**
 * Items of the wrong shape, as a crafted `.vmv` can carry them past an older build's import and into
 * a vault and its synced copy (ARCHITECTURE §3.3).
 *
 * Authentication proves only that whoever sealed the bytes knew the password, so this is a
 * hostile-input table. Every row is read the way every computer reads it — unlock, a pull, the
 * merge base, the repair at unlock — and the answer has to be the same item on all of them.
 */
describe('migrate, given an item of the wrong shape', () => {
  const GOOD = {
    id: 'evil',
    type: 'bookmark',
    parentId: ROOT_ID,
    title: 'A bookmark',
    url: 'https://example.com/',
    order: 'a0',
    createdAt: 1,
    updatedAt: 1,
    rev: 1,
  };

  const THUMB = { sha256: 'abc', w: 10, h: 10, bytes: 100, src: 'og', at: 1 };

  it.each([
    ['tags that are a number', 'tags', 5],
    ['tags that are a string', 'tags', 'news'],
    ['tags that are an object', 'tags', { 0: 'news', length: 1 }],
    ['tags holding a number', 'tags', ['news', 5]],
    ['tags holding null', 'tags', [null]],
    ['tags that are null', 'tags', null],
    ['a note that is a number', 'note', 42],
    ['a note that is an array', 'note', ['a']],
    ['a note that is null', 'note', null],
    ['deleted that is false', 'deleted', false],
    ['deleted that is a string', 'deleted', 'yes'],
    ['deleted that is 1', 'deleted', 1],
    ['deletedAt that is a string', 'deletedAt', '2026-01-01'],
    ['openedAt that is a string', 'openedAt', 'yesterday'],
    ['openCount that is a string', 'openCount', '5'],
    ['openCount that is null', 'openCount', null],
    ['og that is a string', 'og', 'title'],
    ['og that is null', 'og', null],
    ['og that is an array', 'og', ['t']],
    ['og with a numeric title', 'og', { title: 5 }],
    ['og with a description that is an object', 'og', { description: {} }],
    ['thumb that is null', 'thumb', null],
    ['thumb that is a number', 'thumb', 1],
    ['thumb with no digest', 'thumb', { ...THUMB, sha256: undefined }],
    ['thumb with a numeric digest', 'thumb', { ...THUMB, sha256: 7 }],
    ['thumb with a width that is a string', 'thumb', { ...THUMB, w: '10' }],
    ['thumb with no capture time', 'thumb', { ...THUMB, at: undefined }],
    ['thumb from an unknown source', 'thumb', { ...THUMB, src: 'screenshot' }],
    ['thumb with a Drive id that is a number', 'thumb', { ...THUMB, driveId: 9 }],
  ])('drops %s, and keeps the rest of the item', (_label, field, value) => {
    const [item] = migrate({ items: [{ ...GOOD, note: 'kept', [field]: value }] }, 2).items;
    expect(item).toBeDefined();
    expect(field in item!).toBe(false);
    expect(item).toMatchObject({ id: 'evil', title: 'A bookmark', url: 'https://example.com/' });
    if (field !== 'note') expect(noteOf(item!)).toBe('kept');
  });

  it.each([
    ['a head that is no integer-part marker', '~'],
    ['an empty key', ''],
    ['a trailing zero', 'a00'],
    ['a character outside base 62', 'a0-'],
    ['an integer part longer than the key', 'b0'],
    ['the reserved smallest integer', `A${'0'.repeat(26)}`],
  ])('replaces an order key with %s by the first key', (_label, order) => {
    const [item] = migrate({ items: [{ ...GOOD, order }] }, 2).items;
    expect(item?.order).toBe(FIRST_ORDER);
  });

  it('hands a well-formed item back as the very object it was given', () => {
    // Reading must never change a byte of a vault some build wrote: an item that is already right
    // is not rebuilt, so its bucket's tag is untouched and nothing is pushed for it.
    const full = {
      ...GOOD,
      note: 'n',
      tags: ['a', 'b'],
      openedAt: 2,
      openCount: 3,
      og: { title: 't', description: 'd' },
      thumb: { ...THUMB, driveId: 'x' },
    };
    const bare = { ...GOOD, id: 'bare' };
    const tombstone = { ...GOOD, id: 'gone', deleted: true, deletedAt: 5 };
    const ogEmpty = { ...GOOD, id: 'og', og: {} };
    const unknown = { ...GOOD, id: 'later', fieldFromANewerBuild: { anything: 1 } };
    const folderItem = { ...GOOD, id: 'f', type: 'folder', url: undefined };
    const raw = [full, bare, tombstone, ogEmpty, unknown, folderItem];
    const items = migrate({ items: raw }, 2).items;
    raw.forEach((item, index) => {
      expect(items[index]).toBe(item);
    });
  });

  it('gives every computer the same item from the same bytes', () => {
    const raw = { ...GOOD, tags: 5, note: 3, order: '~' };
    const one = migrate({ items: [structuredClone(raw)] }, 2).items[0];
    const two = migrate({ items: [structuredClone(raw)] }, 2).items[0];
    expect(one).toEqual(two);
  });

  it('leaves the tag list, search and a merge working over a vault holding one', () => {
    const items = toItemMap(
      migrate({ items: [{ ...GOOD, tags: 5 }, { ...GOOD, id: 'own', tags: ['news'] }] }, 2).items,
    );
    expect(allTags(items)).toEqual([{ tag: 'news', count: 1 }]);
    expect(search(buildSearchIndex(items.values()), 'bookmark')).toHaveLength(2);

    // The same item on the other computer, deleted there: a tombstone keeps every field, so the
    // merge compares tags on both sides.
    const remote = toItemMap(
      migrate({ items: [{ ...GOOD, tags: 5, deleted: true, deletedAt: 9, updatedAt: 9 }] }, 2)
        .items,
    );
    expect(() => merge(items, items, remote, { now: 10 })).not.toThrow();
  });

  it('leaves an add at the top level working beside an item whose order key is unusable', () => {
    const items = toItemMap(migrate({ items: [{ ...GOOD, order: '~' }] }, 2).items);
    const result = addItem(
      items,
      { type: 'bookmark', title: 'New', url: 'https://example.com/new' },
      { now: 2, rev: 2, newId: () => 'new' },
    );
    expect(listChildren(result.items, ROOT_ID).map((item) => item.id)).toEqual(['evil', 'new']);
  });

  it.each([
    ['an empty id', ''],
    ["the root's id", ROOT_ID],
  ])('leaves out an item with %s, in every shape, and keeps the rest', (_label, id) => {
    // No build mints either, and neither can be tidied: the id is the item. One under the root's id
    // is everything at the top level's parent, so deleting it took the whole top level with it.
    const raw = [
      { ...GOOD, id: 'first' },
      { ...GOOD, id },
      { ...GOOD, id, type: 'folder', url: undefined },
      { ...GOOD, id, deleted: true, deletedAt: 2 },
      { ...GOOD, id: 'last' },
    ];
    const items = migrate({ items: raw }, 2).items;
    expect(items.map((item) => item.id)).toEqual(['first', 'last']);
    expect(items[0]).toBe(raw[0]);
    expect(items[1]).toBe(raw[4]);
  });

  it.each(PAYLOAD_URLS)('leaves out a bookmark whose address is %j, and keeps the rest', (url) => {
    // A script or a page of its own, which no version ever saved (§3.5). The deletion of one is left
    // out with it: a strict read refuses both, and this has to leave nothing one would refuse.
    const raw = [
      { ...GOOD, id: 'first' },
      { ...GOOD, url },
      { ...GOOD, id: 'gone', url, deleted: true, deletedAt: 2 },
      { ...GOOD, id: 'last' },
    ];
    const items = migrate({ items: raw }, 2).items;
    expect(items.map((item) => item.id)).toEqual(['first', 'last']);
    expect(items[0]).toBe(raw[0]);
    expect(items[1]).toBe(raw[3]);
  });

  it.each(CARRIED_URLS)('keeps a bookmark whose address is %j, as the very object it was given', (url) => {
    // Not an allowlist: what VaultaMark would not save today is still what somebody saved (§3.5).
    const raw = { ...GOOD, url };
    expect(migrate({ items: [raw] }, 2).items[0]).toBe(raw);
    // And it stays one however often it is written: an edit stores what `normalizeUrl` makes of it.
    const rewritten = { ...GOOD, url: normalizeUrl(url) };
    expect(migrate({ items: [rewritten] }, 2).items[0]).toBe(rewritten);
  });

  it('keeps an item that is its own parent, as the very object it was given', () => {
    // Nothing a listing can reach, but nothing lost: a merge or an import brings it back to the top
    // level (§6.4), so reading leaves it for them.
    const loop = { ...GOOD, id: 'loop', parentId: 'loop' };
    expect(migrate({ items: [loop] }, 2).items[0]).toBe(loop);
  });
});

/**
 * The same table, read strictly, as an import reads a file (ARCHITECTURE §11.1): nothing has been
 * written yet and the user still has the file, so what unlock would tidy or leave out refuses the
 * file instead.
 */
describe('migrate, strictly, as an import reads a file', () => {
  const GOOD = {
    id: 'evil',
    type: 'bookmark',
    parentId: ROOT_ID,
    title: 'A secret title',
    url: 'https://secret.example/',
    order: 'a0',
    createdAt: 1,
    updatedAt: 1,
    rev: 1,
  };
  const strictly = (item: Record<string, unknown>) => () =>
    migrate({ items: [{ ...GOOD, id: 'first' }, item] }, 2, SCHEMA_VERSION, true);

  it.each([
    ['tags that are a number', { tags: 5 }],
    ['tags holding a number', { tags: ['news', 5] }],
    ['a note that is a number', { note: 42 }],
    ['deleted that is false', { deleted: false }],
    ['deletedAt that is a string', { deletedAt: 'then' }],
    ['openedAt that is a string', { openedAt: 'then' }],
    ['openCount that is a string', { openCount: '5' }],
    ['og that is null', { og: null }],
    ['og with a numeric description', { og: { description: 5 } }],
    ['thumb that is null', { thumb: null }],
    ['thumb from an unknown source', { thumb: { sha256: 'a', w: 1, h: 1, bytes: 1, at: 1, src: 'x' } }],
    ['an unusable order key', { order: '~' }],
    ['an empty id', { id: '' }],
    ["the root's id", { id: ROOT_ID }],
    ["the root's id, as a folder", { id: ROOT_ID, type: 'folder', url: undefined }],
    ...PAYLOAD_URLS.map((url): [string, Record<string, unknown>] => [
      `the address ${JSON.stringify(url)}`,
      { url: `${url}/secret` },
    ]),
    ['a deletion of a script address', { url: 'javascript:secret()', deleted: true, deletedAt: 2 }],
    ['an unknown type', { type: 'https://secret.example/' }],
    ['a title that is not a string', { title: 5 }],
  ])('refuses an item with %s, naming its position and nothing it holds', (_label, change) => {
    let error: unknown;
    try {
      strictly({ ...GOOD, ...change })();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CorruptVaultError);
    const message = (error as Error).message;
    expect(message).toContain('item 1 ');
    expect(message).not.toContain('secret');
  });

  it('accepts what a vault writes, unchanged', () => {
    const items = [
      { ...GOOD, tags: ['a'], note: 'n', openCount: 1, openedAt: 1, og: { title: 't' } },
      { ...GOOD, id: 'f', type: 'folder', url: undefined },
      { ...GOOD, id: 'child', parentId: 'f', deleted: true, deletedAt: 2 },
    ];
    const out = migrate({ items }, 2, SCHEMA_VERSION, true).items;
    items.forEach((item, index) => {
      expect(out[index]).toBe(item);
    });
  });

  it.each(CARRIED_URLS)('accepts the address %j, which a vault may hold', (url) => {
    const item = { ...GOOD, url };
    expect(migrate({ items: [item] }, 2, SCHEMA_VERSION, true).items[0]).toBe(item);
  });

  it('accepts an item that is its own parent, which either import mode brings to the top level', () => {
    // Reading keeps one, so a vault holding one writes it into every backup and sync file; refusing
    // it here refused this build's own files, when the import already puts it somewhere it is seen.
    const items = [
      { ...GOOD, id: 'loop', parentId: 'loop' },
      { ...GOOD, id: 'f', type: 'folder', url: undefined, parentId: 'f' },
    ];
    const out = migrate({ items }, 2, SCHEMA_VERSION, true).items;
    items.forEach((item, index) => {
      expect(out[index]).toBe(item);
    });
  });
});
