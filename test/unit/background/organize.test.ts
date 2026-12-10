/**
 * The manager's vault operations (PLAN §9 Phase 6), driven the way the manager drives them:
 * everything over `chrome.runtime.sendMessage`, through the real router.
 *
 * The theme running through this file is **atomicity**. Every bulk operation is one `repo.apply()`
 * call, and `apply` only commits if the whole batch validated — so the assertion that matters for
 * each of them is not "it moved forty bookmarks" but "when one of the forty was impossible, none of
 * them moved". A half-applied batch leaves an inconsistent tree behind a perfectly valid GCM tag,
 * which nothing downstream detects.
 *
 * PBKDF2 at 600,000 iterations is half a second, so the vault is created once in `beforeAll` and
 * both storage areas are restored per test. Restoring `storage.session` as well as `storage.local`
 * is what keeps the vault *unlocked* without a second derivation — the worker rehydrates from the
 * DEK exactly as it does after MV3 kills it (D14).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseResponse } from '../../../src/shared/messages.js';
import {
  installChromeMock,
  uninstallChromeMock,
  type ChromeMock,
  type StorageSnapshot,
} from '../../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';

let mock: ChromeMock;
let seededLocal: StorageSnapshot;
let seededSession: StorageSnapshot;

async function startWorker(): Promise<void> {
  mock.terminateWorker();
  vi.resetModules();
  await import('../../../src/background/index.js');
}

/**
 * Send a request through the real router, and check the answer would survive the wire.
 *
 * `parseResponse` is the second half of the transport and it guards a **runtime set** of response
 * type names (`RESPONSE_TYPES`). A worker that answers correctly with a type missing from
 * that set is turned into `ERROR/UNKNOWN` in every UI, and nothing in this file would notice —
 * these tests read the worker's answer directly, which is how Phase 16 shipped a new response type
 * with green unit tests and a screen that said "Something went wrong."
 */
async function send(message: unknown): Promise<Record<string, unknown>> {
  const raw = await mock.sendMessage(message);
  expect(parseResponse(raw), `unparseable answer to ${JSON.stringify(message)}`).not.toBeNull();
  return raw as Record<string, unknown>;
}

/**
 * Assert that the wire refused a request outright.
 *
 * A message `parseRequest` does not recognise gets **no answer at all** — the router returns
 * `false` and leaves the channel to whoever else might be listening, because another extension's
 * message is not ours to reply to. `send()` in `shared/messages.ts` is what turns that silence into
 * `ERROR/UNKNOWN` for the UI; at this level it is `undefined`, and the thing worth asserting
 * alongside it is that nothing happened.
 */
async function expectRejected(message: unknown): Promise<void> {
  expect(await mock.sendMessage(message), JSON.stringify(message)).toBeUndefined();
}

/* ---------------------------------------------------------------- shorthands */

interface Row {
  id: string;
  type: 'bookmark' | 'folder';
  parentId: string;
  title: string;
  url?: string;
  tags: string[];
  hasNote: boolean;
  descendants?: number;
}

async function addBookmark(url: string, title: string): Promise<string> {
  const response = await send({ type: 'ADD_URL', url, title });
  return (response['item'] as { id: string }).id;
}

async function addFolder(title: string, parentId?: string): Promise<string> {
  const response = await send({
    type: 'CREATE_FOLDER',
    title,
    ...(parentId === undefined ? {} : { parentId }),
  });
  expect(response['type'], JSON.stringify(response)).toBe('CREATED');
  return response['id'] as string;
}

async function view(options: Record<string, unknown> = {}): Promise<Row[]> {
  const response = await send({ type: 'LIST_VIEW', ...options });
  expect(response['type'], JSON.stringify(response)).toBe('VIEW');
  return response['items'] as Row[];
}

async function titles(options: Record<string, unknown> = {}): Promise<string[]> {
  return (await view(options)).map((row) => row.title);
}

async function detail(id: string): Promise<Record<string, unknown> | null> {
  const response = await send({ type: 'GET_ITEM', id });
  return response['item'] as Record<string, unknown> | null;
}

async function tree(): Promise<Record<string, unknown>> {
  return await send({ type: 'GET_TREE' });
}

interface DupeGroup {
  key: string;
  items: { id: string; title: string; url?: string; path: { title: string }[]; hasNote: boolean }[];
}

async function duplicates(): Promise<DupeGroup[]> {
  const response = await send({ type: 'LIST_DUPLICATES' });
  expect(response['type'], JSON.stringify(response)).toBe('DUPLICATES');
  return response['groups'] as DupeGroup[];
}

/**
 * The copies in a group, by id, **sorted** — and the sort is the point.
 *
 * Everything this file adds is stamped by the worker's own clock, so four bookmarks added in a loop
 * routinely share a millisecond. `duplicateGroups` orders copies oldest first and tie-breaks on the
 * id, which is a random uuid — so insertion order is not what comes back, and a positional
 * assertion here would pass or fail on which uuid was minted. The ordering itself is pinned where
 * the clock can be held still: `test/unit/vault/duplicates.test.ts`.
 */
function idsIn(group: DupeGroup | undefined): string[] {
  return (group?.items ?? []).map((item) => item.id).sort();
}

/** The same sort, for the expected side. */
function sorted(ids: readonly string[]): string[] {
  return [...ids].sort();
}

/**
 * The vault's current revision, read off the plaintext header the way the sync engine does.
 *
 * Flushed first: the repository coalesces writes for 300 ms, so the number in storage lags the one
 * in memory by up to that long, and a test asserting "exactly one revision" against a lagging
 * header would be asserting nothing at all.
 */
async function rev(): Promise<number> {
  const worker = await import('../../../src/background/session.js');
  await (await worker.currentRepository())?.flush();
  const meta = mock.storage.local.snapshot()['vm.meta'] as { vaultRev: number };
  return meta.vaultRev;
}

/**
 * Save the same page twice.
 *
 * The add path refuses a second copy outright, so this is the route a real vault takes to one: the
 * tracking strip switched off, a page saved from two different mailings, and the campaign parameter
 * left in the address of each. Turning the strip back on is what a user does when they finally
 * notice — and it changes nothing about what is already saved, which is the whole reason the
 * duplicates screen exists.
 */
async function addDuplicatePair(path: string): Promise<[string, string]> {
  await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: false } });
  const first = await addBookmark(`https://example.com/${path}?utm_source=one`, `${path} from one`);
  const second = await addBookmark(`https://example.com/${path}?utm_source=two`, `${path} from two`);
  await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: true } });
  return [first, second];
}

/* ---------------------------------------------------------------- harness */

/**
 * Drain the worker before tearing the browser down.
 *
 * The repository coalesces writes for 300 ms, the sync engine debounces for 3 s, and the worker
 * probes 3 s after it starts — and `terminateWorker()` clears listeners but not timers. So a worker
 * left running fires into whichever test's storage mock exists when its timer comes due. That is
 * the mechanism behind every "a bookmark from another test appeared in this list" failure this file
 * has ever produced.
 */
async function drainWorker(): Promise<void> {
  const session = await import('../../../src/background/session.js');
  await (await session.currentRepository())?.flush();
  (await import('../../../src/sync/engine.js')).resetSync();
}

beforeAll(async () => {
  mock = installChromeMock();
  await startWorker();
  await send({ type: 'CREATE_VAULT', password: PASSWORD });
  // The worker that made the seed goes the same way. Its probe came due about 3 s into the file —
  // near its end, where the duplicates are — synced the seed vault into that test's Chrome sync
  // area, and turned that test's next sync into a merge: a revision of its own, between the two
  // that "exactly one revision" counts.
  await drainWorker();
  seededLocal = structuredClone(mock.storage.local.snapshot());
  seededSession = structuredClone(mock.storage.session.snapshot());
  mock.terminateWorker();
  uninstallChromeMock();
}, 60_000);

beforeEach(async () => {
  mock = installChromeMock();
  await mock.storage.local.set(structuredClone(seededLocal));
  await mock.storage.session.set(structuredClone(seededSession));
  await startWorker();
});

afterEach(async () => {
  await drainWorker();
  uninstallChromeMock();
});

afterAll(() => {
  uninstallChromeMock();
});

/* ------------------------------------------------------------------ folders */

describe('folders', () => {
  it('creates one, nests another inside it, and lists both in place', async () => {
    const work = await addFolder('Work');
    await addFolder('Roadmaps', work);
    await addBookmark('https://example.com/top', 'Top level');

    expect(await titles()).toEqual(['Work', 'Top level']);
    expect(await titles({ folderId: work })).toEqual(['Roadmaps']);
  });

  it('puts folders above bookmarks whatever the sort order says', async () => {
    // The folder is created first and so is the *oldest* item; "newest first" would bury it.
    const work = await addFolder('Work');
    await addBookmark('https://example.com/a', 'A bookmark');
    const rows = await view({ sort: 'added' });
    expect(rows.map((row) => row.type)).toEqual(['folder', 'bookmark']);
    expect(rows[0]!.id).toBe(work);
  });

  it('counts the bookmarks in a subtree, not only the direct children', async () => {
    const work = await addFolder('Work');
    const inner = await addFolder('Roadmaps', work);
    await send({ type: 'ADD_URL', url: 'https://example.com/1', title: 'One' });
    await send({ type: 'MOVE_ITEMS', ids: [(await view())[1]!.id], parentId: inner });

    const rows = await view();
    expect(rows[0]).toMatchObject({ title: 'Work', descendants: 1 });

    const folders = (await tree())['folders'] as { id: string; descendants: number }[];
    expect(folders.find((folder) => folder.id === work)?.descendants).toBe(1);
    expect(folders.find((folder) => folder.id === inner)?.descendants).toBe(1);
  });

  it('gives a nested folder breadcrumbs, and the top level none', async () => {
    const work = await addFolder('Work');
    const inner = await addFolder('Roadmaps', work);

    const response = await send({ type: 'LIST_VIEW', folderId: inner });
    expect(response['path']).toEqual([
      { id: work, title: 'Work' },
      { id: inner, title: 'Roadmaps' },
    ]);
    expect((await send({ type: 'LIST_VIEW' }))['path']).toEqual([]);
  });

  it('renames a folder', async () => {
    const work = await addFolder('Work');
    expect(await send({ type: 'UPDATE_ITEM', id: work, patch: { title: 'Projects' } })).toEqual({
      type: 'OK',
    });
    expect(await titles()).toEqual(['Projects']);
  });

  it('refuses to move a folder inside itself', async () => {
    const work = await addFolder('Work');
    const inner = await addFolder('Roadmaps', work);
    expect(await send({ type: 'MOVE_ITEMS', ids: [work], parentId: inner })).toEqual({
      type: 'ERROR',
      code: 'INVALID_MUTATION',
    });
    // …and nothing moved.
    expect((await detail(work))!['parentId']).toBe('root');
  });

  it('refuses to move an item into a bookmark', async () => {
    const target = await addBookmark('https://example.com/a', 'A');
    const moving = await addBookmark('https://example.com/b', 'B');
    expect(await send({ type: 'MOVE_ITEMS', ids: [moving], parentId: target })).toMatchObject({
      code: 'INVALID_MUTATION',
    });
  });

  describe('deleting one', () => {
    async function seedFolderWithChild(): Promise<{ folder: string; child: string }> {
      const folder = await addFolder('Work');
      const child = await addBookmark('https://example.com/inside', 'Inside');
      await send({ type: 'MOVE_ITEMS', ids: [child], parentId: folder });
      return { folder, child };
    }

    it('takes the subtree with it when asked to', async () => {
      const { folder, child } = await seedFolderWithChild();
      expect(await send({ type: 'DELETE_FOLDER', id: folder, mode: 'recursive' })).toEqual({
        type: 'OK',
      });
      expect(await detail(folder)).toBeNull();
      expect(await detail(child)).toBeNull();
    });

    it('lifts the children to the parent when asked to', async () => {
      const { folder, child } = await seedFolderWithChild();
      await send({ type: 'DELETE_FOLDER', id: folder, mode: 'reparent' });
      expect(await detail(folder)).toBeNull();
      expect((await detail(child))!['parentId']).toBe('root');
      expect(await titles()).toEqual(['Inside']);
    });

    it('has no default mode — the wire refuses a request without one', async () => {
      // One answer loses a subtree and the other rearranges the tree. Picking either silently is
      // a way to lose someone's bookmarks, so the absence of a mode is a malformed request.
      const { folder, child } = await seedFolderWithChild();
      await expectRejected({ type: 'DELETE_FOLDER', id: folder });
      await expectRejected({ type: 'DELETE_FOLDER', id: folder, mode: 'whatever' });
      expect(await detail(folder)).not.toBeNull();
      expect(await detail(child)).not.toBeNull();
    });

    it('refuses to treat a bookmark as a folder', async () => {
      const bookmark = await addBookmark('https://example.com/a', 'A');
      expect(await send({ type: 'DELETE_FOLDER', id: bookmark, mode: 'recursive' })).toMatchObject({
        code: 'INVALID_MUTATION',
      });
    });
  });
});

/* ------------------------------------------------------------------ editing */

describe('editing an item', () => {
  it('changes the title, the URL and the note', async () => {
    const id = await addBookmark('https://example.com/before', 'Before');
    await send({
      type: 'UPDATE_ITEM',
      id,
      patch: { title: 'After', url: 'https://example.com/after', note: 'Read this first' },
    });
    expect(await detail(id)).toMatchObject({
      title: 'After',
      url: 'https://example.com/after',
      note: 'Read this first',
      hasNote: true,
    });
  });

  it('clears a note with null, which is the only way to express it', async () => {
    const id = await addBookmark('https://example.com/a', 'A');
    await send({ type: 'UPDATE_ITEM', id, patch: { note: 'temporary' } });
    await send({ type: 'UPDATE_ITEM', id, patch: { note: null } });
    expect(await detail(id)).toMatchObject({ note: '', hasNote: false });
  });

  it('truncates a note at the 4 KB cap rather than refusing it', async () => {
    // Nobody should lose what they typed to a limit they could not see coming.
    const id = await addBookmark('https://example.com/a', 'A');
    await send({ type: 'UPDATE_ITEM', id, patch: { note: 'x'.repeat(5_000) } });
    expect((await detail(id))!['note']).toHaveLength(4_096);
  });

  it('refuses a URL the add pipeline would have refused', async () => {
    // The edit box is a second door into the vault. A `javascript:` bookmark must not be reachable
    // through it just because the add path was not used.
    const id = await addBookmark('https://example.com/a', 'A');
    for (const [url, code] of [
      ['javascript:alert(1)', 'URL_UNSUPPORTED_SCHEME'],
      ['file:///etc/passwd', 'URL_LOCAL_FILE'],
      ['chrome://settings', 'URL_INTERNAL_PAGE'],
      ['not a url', 'URL_UNSUPPORTED_SCHEME'],
    ] as const) {
      expect(await send({ type: 'UPDATE_ITEM', id, patch: { url } }), url).toEqual({
        type: 'ERROR',
        code,
      });
    }
    expect((await detail(id))!['url']).toBe('https://example.com/a');
  });

  it('refuses to make an address longer than the limit, and says that is why', async () => {
    const id = await addBookmark('https://example.com/a', 'A');
    const url = `https://example.com/${'a'.repeat(2_100)}`;
    expect(await send({ type: 'UPDATE_ITEM', id, patch: { url } })).toEqual({
      type: 'ERROR',
      code: 'URL_TOO_LONG',
    });
    expect((await detail(id))!['url']).toBe('https://example.com/a');
  });

  it('keeps an address saved before the limit through every save of the detail pane', async () => {
    // No door lets such an address in any more, so it is written the way 1.2.3 stored it — and the
    // way a restored backup or another computer's sync still brings it.
    const stored = `https://grafana.example.com/d/abc?${'var-host=a&'.repeat(300)}from=now-1h`;
    const session = await import('../../../src/background/session.js');
    const repo = await session.currentRepository();
    const [item] = await repo!.apply([
      { kind: 'add', input: { type: 'bookmark', url: stored, title: 'Dashboard' } },
    ]);
    await repo!.flush();
    const id = item!.id;
    expect(stored.length).toBeGreaterThan(3_000);

    // The pane sends the address back with every save, changed or not.
    expect(
      await send({ type: 'UPDATE_ITEM', id, patch: { title: 'Hosts', url: stored, note: 'kept' } }),
    ).toMatchObject({ type: 'OK' });
    expect(await detail(id)).toMatchObject({ title: 'Hosts', url: stored, note: 'kept' });

    // Shorter, though still over the limit, is an improvement and is taken.
    const shorter = stored.replace('var-host=a&', '');
    expect(await send({ type: 'UPDATE_ITEM', id, patch: { url: shorter } })).toMatchObject({ type: 'OK' });
    // Longer than what it had is not.
    expect(await send({ type: 'UPDATE_ITEM', id, patch: { url: `${shorter}&more=1` } })).toEqual({
      type: 'ERROR',
      code: 'URL_TOO_LONG',
    });
    expect((await detail(id))!['url']).toBe(shorter);
  });

  /**
   * The tracking strip removes its parameters and nothing else (§3.5). It used to re-serialize the
   * whole query on the way, form-encoding every `:` and `/` in it, so an address it had nothing to
   * remove from came out *longer* — and an edit that passed the stored address back was measured on
   * that, not on what was stored.
   */
  describe('an address the strip used to re-encode', () => {
    /** A dashboard whose query is full of characters form-encoding escapes. */
    function dashboard(repeat: number): string {
      return `https://grafana.example.com/d/abc?${'var-host=h:9100&'.repeat(repeat)}from=now-1h`;
    }

    async function seed(url: string): Promise<string> {
      const session = await import('../../../src/background/session.js');
      const repo = await session.currentRepository();
      const [item] = await repo!.apply([{ kind: 'add', input: { type: 'bookmark', url, title: 'Dash' } }]);
      await repo!.flush();
      return item!.id;
    }

    it('keeps one saved with the strip off through a save of its title once it is on', async () => {
      await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: false } });
      const stored = dashboard(120);
      const id = await addBookmark(stored, 'Dash');
      expect((await detail(id))!['url']).toBe(stored);
      expect(stored.length).toBeLessThan(2_048);
      await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: true } });

      expect(await send({ type: 'UPDATE_ITEM', id, patch: { title: 'Hosts', url: stored } })).toMatchObject({
        type: 'OK',
      });
      expect(await detail(id)).toMatchObject({ title: 'Hosts', url: stored });
    });

    it('keeps one saved before the limit through a save of its title and note', async () => {
      const stored = dashboard(200);
      expect(stored.length).toBeGreaterThan(3_000);
      const id = await seed(stored);

      expect(
        await send({ type: 'UPDATE_ITEM', id, patch: { title: 'Hosts', url: stored, note: 'kept' } }),
      ).toMatchObject({ type: 'OK' });
      expect(await detail(id)).toMatchObject({ title: 'Hosts', url: stored, note: 'kept' });
    });

    it('takes a page under the limit whose other parameters encoding would have pushed over it', async () => {
      const page = `${dashboard(120)}&utm_source=mail`;
      const response = await send({ type: 'ADD_URL', url: page, title: 'Dash' });
      expect(response).toMatchObject({ type: 'ADDED', status: 'added', item: { url: dashboard(120) } });
    });

    it('cleans one saved before the limit, leaving the rest of its address as it was', async () => {
      const stored = dashboard(200);
      const id = await seed(`${stored}&utm_source=mail`);

      expect(await send({ type: 'COUNT_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 1 });
      expect(await send({ type: 'STRIP_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 1 });
      expect((await detail(id))!['url']).toBe(stored);
    });

    it('does not count, or rewrite, a bookmark that carries no tracking parameter', async () => {
      // A forum that separates its parameters with `;`: re-encoded, `u=7` became `u%3D7` and the
      // link no longer named the profile.
      await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: false } });
      const forum = 'https://forum.example.org/index.php?action=profile;u=7';
      const id = await addBookmark(forum, 'Profile');
      await addBookmark('https://example.com/w?edit', 'Edit');
      await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: true } });

      expect(await send({ type: 'COUNT_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 0 });
      expect(await send({ type: 'STRIP_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 0 });
      expect((await detail(id))!['url']).toBe(forum);
    });
  });

  /**
   * A restore and a sync carry what a vault holds without asking the add-time questions (§3.5), so
   * a bookmark can hold an address no door would take today. The pane sends it back with every save,
   * and a retitle is not the moment to refuse it: it is not a new address coming in.
   */
  it('saves the title of a bookmark whose stored address the add-time rules would refuse', async () => {
    const stored = 'chrome://settings/passwords';
    const session = await import('../../../src/background/session.js');
    const repo = await session.currentRepository();
    const [item] = await repo!.apply([
      { kind: 'add', input: { type: 'bookmark', url: stored, title: 'Passwords' } },
    ]);
    await repo!.flush();
    const id = item!.id;

    expect(
      await send({ type: 'UPDATE_ITEM', id, patch: { title: 'Saved passwords', url: stored, note: null } }),
    ).toEqual({ type: 'OK' });
    expect(await detail(id)).toMatchObject({ title: 'Saved passwords', url: stored });

    // Changing it is an address edit, and is held to them.
    expect(
      await send({ type: 'UPDATE_ITEM', id, patch: { url: 'chrome://settings/' } }),
    ).toMatchObject({ type: 'ERROR' });
    expect((await detail(id))!['url']).toBe(stored);
  });

  it('reports an unknown id instead of silently doing nothing', async () => {
    expect(await send({ type: 'UPDATE_ITEM', id: 'nope', patch: { title: 'x' } })).toEqual({
      type: 'ERROR',
      code: 'ITEM_NOT_FOUND',
    });
  });

  it('refuses to give a folder a URL', async () => {
    const folder = await addFolder('Work');
    expect(
      await send({ type: 'UPDATE_ITEM', id: folder, patch: { url: 'https://example.com/' } }),
    ).toMatchObject({ code: 'INVALID_MUTATION' });
  });
});

/* ------------------------------------------------------------------ tags */

describe('tags', () => {
  it('adds and removes across a selection, normalizing as it goes', async () => {
    const a = await addBookmark('https://example.com/a', 'A');
    const b = await addBookmark('https://example.com/b', 'B');

    expect(await send({ type: 'TAG_ITEMS', ids: [a, b], add: ['  Reading LIST '] })).toEqual({
      type: 'COUNT',
      count: 2,
    });
    expect((await detail(a))!['tags']).toEqual(['reading list']);

    expect(await send({ type: 'TAG_ITEMS', ids: [a], remove: ['READING list'] })).toEqual({
      type: 'COUNT',
      count: 1,
    });
    expect((await detail(a))!['tags']).toEqual([]);
    expect((await detail(b))!['tags']).toEqual(['reading list']);
  });

  it('counts only the items it actually changed', async () => {
    const a = await addBookmark('https://example.com/a', 'A');
    const b = await addBookmark('https://example.com/b', 'B');
    await send({ type: 'TAG_ITEMS', ids: [a], add: ['dev'] });
    // `a` already has it; only `b` changes.
    expect(await send({ type: 'TAG_ITEMS', ids: [a, b], add: ['dev'] })).toEqual({
      type: 'COUNT',
      count: 1,
    });
  });

  it('renames a tag everywhere it appears', async () => {
    const a = await addBookmark('https://example.com/a', 'A');
    const b = await addBookmark('https://example.com/b', 'B');
    const c = await addBookmark('https://example.com/c', 'C');
    await send({ type: 'TAG_ITEMS', ids: [a, b], add: ['dev'] });

    expect(await send({ type: 'RENAME_TAG', from: 'dev', to: 'Engineering' })).toEqual({
      type: 'COUNT',
      count: 2,
    });
    expect((await detail(a))!['tags']).toEqual(['engineering']);
    expect((await detail(b))!['tags']).toEqual(['engineering']);
    expect((await detail(c))!['tags']).toEqual([]);
  });

  it('deletes a tag off everything, leaving the bookmarks and their other tags', async () => {
    const a = await addBookmark('https://example.com/a', 'A');
    const b = await addBookmark('https://example.com/b', 'B');
    const c = await addBookmark('https://example.com/c', 'C');
    await send({ type: 'TAG_ITEMS', ids: [a, b], add: ['dev'] });
    await send({ type: 'TAG_ITEMS', ids: [a], add: ['papers'] });

    expect(await send({ type: 'DELETE_TAG', tag: 'DEV' })).toEqual({ type: 'COUNT', count: 2 });
    expect((await detail(a))!['tags']).toEqual(['papers']);
    expect((await detail(b))!['tags']).toEqual([]);
    // Three bookmarks in, three bookmarks out: this deletes a tag, not what wears it.
    expect([...(await titles({}))].sort()).toEqual(['A', 'B', 'C']);
    expect((await detail(c))!['tags']).toEqual([]);
    // And the tag is gone from the cloud, which is the whole of a tag ceasing to exist.
    expect((await tree())['tags']).toEqual([{ tag: 'papers', count: 1 }]);
  });

  it('reports the tag cloud with use counts, most used first', async () => {
    const a = await addBookmark('https://example.com/a', 'A');
    const b = await addBookmark('https://example.com/b', 'B');
    await send({ type: 'TAG_ITEMS', ids: [a, b], add: ['dev'] });
    await send({ type: 'TAG_ITEMS', ids: [a], add: ['papers'] });

    expect((await tree())['tags']).toEqual([
      { tag: 'dev', count: 2 },
      { tag: 'papers', count: 1 },
    ]);
  });

  it('counts the untagged bookmarks and can list exactly them', async () => {
    const a = await addBookmark('https://example.com/a', 'A');
    await addBookmark('https://example.com/b', 'B');
    await addFolder('Work');
    await send({ type: 'TAG_ITEMS', ids: [a], add: ['dev'] });

    expect(await tree()).toMatchObject({ total: 2, untagged: 1 });
    // Folders are not untagged bookmarks; they are not bookmarks.
    expect(await titles({ untagged: true })).toEqual(['B']);
  });
});

/* ------------------------------------------------------------------ bulk operations */

describe('bulk operations', () => {
  async function seedThree(): Promise<string[]> {
    return [
      await addBookmark('https://example.com/1', 'One'),
      await addBookmark('https://example.com/2', 'Two'),
      await addBookmark('https://example.com/3', 'Three'),
    ];
  }

  it('moves a whole selection in one go', async () => {
    const ids = await seedThree();
    const work = await addFolder('Work');
    expect(await send({ type: 'MOVE_ITEMS', ids, parentId: work })).toEqual({
      type: 'COUNT',
      count: 3,
    });
    expect((await titles({ folderId: work })).toSorted()).toEqual(['One', 'Three', 'Two']);
    expect(await titles()).toEqual(['Work']);
  });

  /*
   * Positioned moves (Phase 12). `moveItem` has taken an `afterId` since Phase 3; until the manager
   * grew a manual sort order there was no view in which the answer was visible, so the wire never
   * carried it and nothing exercised it end to end.
   */
  describe('to a position', () => {
    it('tells "append", "put it first" and "after that one" apart', async () => {
      const ids = await seedThree();
      const order = async (): Promise<string[]> => await titles({ sort: 'manual' });
      expect(await order()).toEqual(['One', 'Two', 'Three']);

      // `null` is the top. Absent would have appended, which is what a drop *onto* a folder does,
      // and collapsing the two is the bug the wire parser is written to prevent.
      await send({ type: 'MOVE_ITEMS', ids: [ids[2]!], parentId: 'root', afterId: null });
      expect(await order()).toEqual(['Three', 'One', 'Two']);

      await send({ type: 'MOVE_ITEMS', ids: [ids[2]!], parentId: 'root', afterId: ids[0]! });
      expect(await order()).toEqual(['One', 'Three', 'Two']);

      await send({ type: 'MOVE_ITEMS', ids: [ids[2]!], parentId: 'root' });
      expect(await order()).toEqual(['One', 'Two', 'Three']);
    });

    it('keeps a multiple selection the way round it was picked up', async () => {
      /*
       * The chained-anchor rule. `moveItem` inserts *immediately* after its anchor, so giving all
       * three the same `afterId` lands each one on top of the last and the block arrives reversed.
       * This is the assertion that would fail against the obvious implementation.
       */
      const ids = await seedThree();
      const fourth = await addBookmark('https://example.com/4', 'Four');
      await send({ type: 'MOVE_ITEMS', ids, parentId: 'root', afterId: fourth });
      expect(await titles({ sort: 'manual' })).toEqual(['Four', 'One', 'Two', 'Three']);
    });

    it('leaves every other order alone, because a position is not a date', async () => {
      const ids = await seedThree();
      const before = { added: await titles({ sort: 'added' }), title: await titles({ sort: 'title' }) };

      await send({ type: 'MOVE_ITEMS', ids: [ids[2]!], parentId: 'root', afterId: null });

      // Compared with what those orders were rather than with a literal: the point is that a
      // positioned move touches `order` and nothing a derived comparator reads.
      expect(await titles({ sort: 'added' })).toEqual(before.added);
      expect(await titles({ sort: 'title' })).toEqual(before.title);
      expect(await titles({ sort: 'manual' })).toEqual(['Three', 'One', 'Two']);
    });

    it('refuses a malformed position rather than silently appending', async () => {
      const ids = await seedThree();
      await expectRejected({ type: 'MOVE_ITEMS', ids, parentId: 'root', afterId: '' });
      await expectRejected({ type: 'MOVE_ITEMS', ids, parentId: 'root', afterId: 7 });
    });

    it('refuses an anchor that is not a sibling, which would be a position that does not exist', async () => {
      const ids = await seedThree();
      const work = await addFolder('Work');
      expect(
        await send({ type: 'MOVE_ITEMS', ids: [ids[0]!], parentId: work, afterId: ids[1]! }),
      ).toMatchObject({ code: 'INVALID_MUTATION' });
    });

    /*
     * `beforeId`: the position the manager could not name until it existed.
     *
     * A folder listing is drawn subfolders first whatever the order keys say, and a folder made after
     * the bookmarks has the last key of all. So the row drawn above the first bookmark is that
     * folder, and "after it" is the *end* of the key order: the bookmark nudged to the top of the
     * bookmarks went to the bottom instead, or stayed where it was. "Before the first bookmark" is
     * the position the person could see.
     */
    it('puts a bookmark in the first bookmark slot under a folder made after the bookmarks', async () => {
      const ids = await seedThree();
      await addFolder('Archive');
      const order = async (): Promise<string[]> => await titles({ sort: 'manual' });
      expect(await order()).toEqual(['Archive', 'One', 'Two', 'Three']);

      expect(
        await send({ type: 'MOVE_ITEMS', ids: [ids[2]!], parentId: 'root', beforeId: ids[0]! }),
      ).toEqual({ type: 'COUNT', count: 1 });
      expect(await order()).toEqual(['Archive', 'Three', 'One', 'Two']);

      // A block keeps the way round it was picked up, exactly as it does after an `afterId`.
      await send({ type: 'MOVE_ITEMS', ids: [ids[1]!, ids[0]!], parentId: 'root', beforeId: ids[2]! });
      expect(await order()).toEqual(['Archive', 'Two', 'One', 'Three']);
    });

    it('counts "before" without the items that are moving, which are about to stop being there', async () => {
      // One's predecessor is nothing and Three's is Two; with both of them moving, the place in
      // front of Two is the very top, and it is the only reading that keeps the block in one piece.
      const ids = await seedThree();
      await send({ type: 'MOVE_ITEMS', ids: [ids[0]!, ids[2]!], parentId: 'root', beforeId: ids[1]! });
      expect(await titles({ sort: 'manual' })).toEqual(['One', 'Three', 'Two']);
    });

    /*
     * A move that leaves every listing drawn as it was is not made, and counts 0.
     *
     * Each request below is one the manager sends for a drop where the items already are. They used
     * to come back 1 whenever the key the move minted differed from the key the item had, while the
     * list stayed exactly as it was and the status line said "Moved.". Two ordinary vaults do that:
     * one where a bookmark was deleted, which leaves a gap the new key fills, and one where a
     * subfolder was made between two bookmarks, whose key sits among theirs where no listing ever
     * shows it.
     */
    it('moves nothing and counts nothing when a drop leaves the listing as it was', async () => {
      const order = async (): Promise<string[]> => await titles({ sort: 'manual' });
      /** What the worker counted — absent from an error, which therefore fails every assertion. */
      const move = async (ids: string[], at: Record<string, string> = {}): Promise<unknown> =>
        (await send({ type: 'MOVE_ITEMS', ids, parentId: 'root', ...at }))['count'];
      const ids = await seedThree();
      await send({ type: 'DELETE_ITEMS', ids: [ids[1]!] });
      const [one, , three] = ids as [string, string, string];
      expect(await order()).toEqual(['One', 'Three']);
      const unmoved = await rev();

      // Each back onto its own place, named the way the manager names it, and the last one dropped
      // into the folder it already ends.
      expect(await move([one], { beforeId: three })).toBe(0);
      expect(await move([three], { afterId: one })).toBe(0);
      expect(await move([three])).toBe(0);
      expect(await move([one, three])).toBe(0);
      expect(await order()).toEqual(['One', 'Three']);
      expect(await rev()).toBe(unmoved);

      // A subfolder made between them: drawn first, keyed in the middle.
      const archive = await addFolder('Archive');
      const five = await addBookmark('https://example.com/5', 'Five');
      expect(await order()).toEqual(['Archive', 'One', 'Three', 'Five']);
      const arranged = await rev();
      expect(await move([five], { afterId: three })).toBe(0);
      expect(await move([three], { beforeId: five })).toBe(0);
      expect(await move([three, five])).toBe(0);
      expect(await move([archive])).toBe(0);
      expect(await order()).toEqual(['Archive', 'One', 'Three', 'Five']);
      expect(await rev()).toBe(arranged);

      // And a drop that does change what is drawn is made and counted, gaps and all.
      expect(await move([five], { beforeId: three })).toBe(1);
      expect(await order()).toEqual(['Archive', 'One', 'Five', 'Three']);
      expect(await move([one])).toBe(1);
      expect(await order()).toEqual(['Archive', 'Five', 'Three', 'One']);
    });

    it('refuses a malformed "before", one sent with an "after", and one that is not a sibling', async () => {
      const ids = await seedThree();
      const work = await addFolder('Work');
      await expectRejected({ type: 'MOVE_ITEMS', ids, parentId: 'root', beforeId: '' });
      await expectRejected({ type: 'MOVE_ITEMS', ids, parentId: 'root', beforeId: null });
      await expectRejected({ type: 'MOVE_ITEMS', ids, parentId: 'root', beforeId: 7 });
      // Two positions in one request is one too many, and neither is obviously the one meant.
      await expectRejected({
        type: 'MOVE_ITEMS',
        ids: [ids[2]!],
        parentId: 'root',
        afterId: null,
        beforeId: ids[0]!,
      });
      expect(
        await send({ type: 'MOVE_ITEMS', ids: [ids[0]!], parentId: work, beforeId: ids[1]! }),
      ).toMatchObject({ code: 'INVALID_MUTATION' });
      // An item cannot be put in front of itself: the place it names leaves with it.
      expect(
        await send({ type: 'MOVE_ITEMS', ids: [ids[0]!], parentId: 'root', beforeId: ids[0]! }),
      ).toMatchObject({ code: 'INVALID_MUTATION' });
      expect(await titles({ sort: 'manual' })).toEqual(['Work', 'One', 'Two', 'Three']);
    });
  });

  it('moves nothing at all when one item in the batch is impossible', async () => {
    const ids = await seedThree();
    const work = await addFolder('Work');
    expect(
      await send({ type: 'MOVE_ITEMS', ids: [...ids, 'not-an-item'], parentId: work }),
    ).toMatchObject({ code: 'ITEM_NOT_FOUND' });
    // All three are still where they were. This is the assertion the batching exists for.
    expect((await titles()).toSorted()).toEqual(['One', 'Three', 'Two', 'Work']);
    expect(await titles({ folderId: work })).toEqual([]);
  });

  it('deletes a selection as one revision, and one undo brings all of it back', async () => {
    const ids = await seedThree();
    expect(await send({ type: 'DELETE_ITEMS', ids })).toEqual({ type: 'OK' });
    expect(await titles()).toEqual([]);

    expect(await send({ type: 'RESTORE_ITEMS', ids })).toEqual({ type: 'OK' });
    expect((await titles()).toSorted()).toEqual(['One', 'Three', 'Two']);
  });

  it('deletes nothing when one id in the batch is unknown', async () => {
    const ids = await seedThree();
    expect(await send({ type: 'DELETE_ITEMS', ids: [...ids, 'ghost'] })).toMatchObject({
      code: 'ITEM_NOT_FOUND',
    });
    expect(await titles()).toHaveLength(3);
  });

  it('tags nothing when the batch names something that is not there', async () => {
    const ids = await seedThree();
    // `tagMutations` skips ids it does not recognise rather than failing, because a selection is
    // allowed to contain a folder — so this is the one bulk operation that is best-effort, and
    // the count says exactly what happened.
    expect(await send({ type: 'TAG_ITEMS', ids: [...ids, 'ghost'], add: ['x'] })).toEqual({
      type: 'COUNT',
      count: 3,
    });
  });

  it('refuses an empty or malformed selection rather than answering OK to nothing', async () => {
    const ids = await seedThree();
    for (const type of ['DELETE_ITEMS', 'RESTORE_ITEMS', 'TAG_ITEMS'] as const) {
      await expectRejected({ type, ids: [], add: ['x'] });
      await expectRejected({ type, ids: ['', ...ids], add: ['x'] });
      await expectRejected({ type, ids: 'not-an-array', add: ['x'] });
    }
    await expectRejected({ type: 'MOVE_ITEMS', ids: [], parentId: 'root' });
    await expectRejected({ type: 'MOVE_ITEMS', ids, parentId: '' });
    expect(await titles()).toHaveLength(3);
  });

  it('tells the open UIs once per batch, not once per item', async () => {
    const observed = mock.observeMessages();
    const ids = await seedThree();
    const before = observed.length;
    await send({ type: 'DELETE_ITEMS', ids });
    const broadcasts = observed
      .slice(before)
      .filter((message) => (message as { type?: string }).type === 'VAULT_CHANGED');
    expect(broadcasts).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ views */

describe('the view', () => {
  async function seedForSearch(): Promise<void> {
    const work = await addFolder('Work');
    const planning = await addBookmark('https://intranet.test/planning', 'Quarterly planning');
    await send({ type: 'MOVE_ITEMS', ids: [planning], parentId: work });
    await send({ type: 'TAG_ITEMS', ids: [planning], add: ['ops'] });
    const recipe = await addBookmark('https://cooking.test/risotto', 'Mushroom risotto');
    await send({ type: 'UPDATE_ITEM', id: recipe, patch: { note: 'Toast the rice' } });
  }

  it('searches the whole vault, not only the folder on screen', async () => {
    await seedForSearch();
    expect(await titles({ query: 'planning' })).toEqual(['Quarterly planning']);
  });

  it('scopes a search to a folder when one is open', async () => {
    await seedForSearch();
    const work = (await view()).find((row) => row.type === 'folder')!.id;
    expect(await titles({ query: 'risotto', folderId: work })).toEqual([]);
    expect(await titles({ query: 'planning', folderId: work })).toEqual(['Quarterly planning']);
  });

  it('supports every filter the manager offers', async () => {
    await seedForSearch();
    expect(await titles({ query: 'tag:ops' })).toEqual(['Quarterly planning']);
    expect(await titles({ query: 'folder:work' })).toEqual(['Quarterly planning']);
    expect(await titles({ query: 'host:cooking.test' })).toEqual(['Mushroom risotto']);
    expect(await titles({ query: 'in:note rice' })).toEqual(['Mushroom risotto']);
  });

  it('hands back the folded terms so the list can highlight them', async () => {
    await seedForSearch();
    const response = await send({ type: 'LIST_VIEW', query: 'Planning tag:ops' });
    expect(response['terms']).toEqual(['planning']);
    expect(response['ranked']).toBe(true);
  });

  it('is ranked only when there is something to rank', async () => {
    await seedForSearch();
    // A filter-only query has no relevance to lose, so the sort key still applies.
    expect((await send({ type: 'LIST_VIEW', query: 'tag:ops' }))['ranked']).toBe(false);
    expect((await send({ type: 'LIST_VIEW' }))['ranked']).toBe(false);
    expect((await send({ type: 'LIST_VIEW', query: '   ' }))['ranked']).toBe(false);
  });

  it('sorts alphabetically when asked', async () => {
    await addBookmark('https://example.com/z', 'Zebra');
    await addBookmark('https://example.com/a', 'Apple');
    expect(await titles({ sort: 'title' })).toEqual(['Apple', 'Zebra']);
    expect(await titles({ sort: 'added' })).toEqual(['Apple', 'Zebra']);
  });

  it('remembers the sort order as a setting, so the next window opens the same way', async () => {
    // One order for the whole manager rather than one per folder: a per-folder preference has to be
    // keyed by folder id, and `vm.settings` is plaintext, so it would leak the shape of the tree.
    expect(await send({ type: 'GET_SETTINGS' })).toMatchObject({ settings: { sortBy: 'added' } });

    const saved = await send({ type: 'SET_SETTINGS', settings: { sortBy: 'title' } });
    expect(saved).toMatchObject({ settings: { sortBy: 'title' } });

    await startWorker();
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ settings: { sortBy: 'title' } });
  });

  it('refuses a stored sort key it does not recognise', async () => {
    await expectRejected({ type: 'SET_SETTINGS', settings: { sortBy: 'sideways' } });
    expect(await send({ type: 'GET_SETTINGS' })).toMatchObject({ settings: { sortBy: 'added' } });
  });

  it('rejects a sort key it does not know rather than falling back quietly', async () => {
    await expectRejected({ type: 'LIST_VIEW', sort: 'sideways' });
    await expectRejected({ type: 'LIST_VIEW', folderId: '' });
    await expectRejected({ type: 'LIST_VIEW', untagged: 'yes' });
  });

  it('never carries a note on a list row, however long the note is', async () => {
    // 4 KB per note times five thousand rows is twenty megabytes on the wire to render a boolean.
    const id = await addBookmark('https://example.com/a', 'A');
    await send({ type: 'UPDATE_ITEM', id, patch: { note: 'a secret worth keeping' } });
    const rows = await view();
    expect(rows[0]).toMatchObject({ hasNote: true });
    expect(JSON.stringify(rows)).not.toContain('secret');
  });

  it('answers an unknown id with null rather than an error', async () => {
    expect(await detail('nope')).toBeNull();
  });

  it('never shows a deleted item in any view', async () => {
    const id = await addBookmark('https://example.com/a', 'A');
    await send({ type: 'TAG_ITEMS', ids: [id], add: ['dev'] });
    await send({ type: 'DELETE_ITEMS', ids: [id] });

    expect(await titles()).toEqual([]);
    expect(await titles({ query: 'a' })).toEqual([]);
    expect(await titles({ untagged: true })).toEqual([]);
    expect(await detail(id)).toBeNull();
    expect(await tree()).toMatchObject({ total: 0, tags: [] });
  });
});

/* ------------------------------------------------------------------ the master password */

describe('changing the master password', () => {
  const NEW_PASSWORD = 'an entirely different long passphrase';

  it('keeps the session open, because the data key did not change', async () => {
    // The KEK is re-derived and 32 bytes are re-wrapped; the DEK is the same key it was (D10).
    // Being thrown back to a lock screen for that would be a bug, not a precaution.
    const id = await addBookmark('https://example.com/a', 'A');
    expect(
      await send({ type: 'CHANGE_PASSWORD', currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
    ).toEqual({ type: 'OK' });

    expect(await send({ type: 'GET_STATE' })).toMatchObject({ exists: true, locked: false });
    expect((await detail(id))!['title']).toBe('A');
  }, 30_000);

  it('opens under the new password and refuses the old one', async () => {
    await addBookmark('https://example.com/a', 'A');
    await send({ type: 'CHANGE_PASSWORD', currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    await send({ type: 'LOCK' });

    expect(await send({ type: 'UNLOCK', password: PASSWORD })).toEqual({
      type: 'ERROR',
      code: 'WRONG_PASSWORD',
    });
    expect(await send({ type: 'UNLOCK', password: NEW_PASSWORD })).toEqual({ type: 'OK' });
    expect(await titles()).toEqual(['A']);
  }, 60_000);

  it('refuses a wrong current password, even though the vault is already open', async () => {
    // An unlocked session must not be a way to change the password without knowing it.
    expect(
      await send({ type: 'CHANGE_PASSWORD', currentPassword: 'not it at all', newPassword: NEW_PASSWORD }),
    ).toEqual({ type: 'ERROR', code: 'WRONG_PASSWORD' });

    await send({ type: 'LOCK' });
    expect(await send({ type: 'UNLOCK', password: PASSWORD })).toEqual({ type: 'OK' });
  }, 60_000);

  it('refuses a new password below the hard floor', async () => {
    expect(
      await send({ type: 'CHANGE_PASSWORD', currentPassword: PASSWORD, newPassword: 'short' }),
    ).toEqual({ type: 'ERROR', code: 'PASSWORD_TOO_SHORT' });
  }, 30_000);

  it('refuses a request whose passwords are not strings', async () => {
    await expectRejected({ type: 'CHANGE_PASSWORD', currentPassword: PASSWORD });
    await expectRejected({ type: 'CHANGE_PASSWORD', currentPassword: 1, newPassword: 2 });
  });
});

describe('destroying the vault', () => {
  /** Every key the Chrome sync provider owns. `vm.s.` is its whole namespace. */
  function syncedKeys(): string[] {
    return Object.keys(mock.storage.sync.snapshot()).filter((key) => key.startsWith('vm.s.'));
  }

  it('leaves no vm. key behind, and no key in the session', async () => {
    await addBookmark('https://example.com/a', 'A secret bookmark');
    expect(await send({ type: 'DESTROY_VAULT' })).toEqual({
      type: 'DESTROYED',
      remoteRemoved: true,
    });

    expect(Object.keys(mock.storage.local.snapshot()).filter((key) => key.startsWith('vm.'))).toEqual(
      [],
    );
    expect(mock.storage.session.snapshot()).toEqual({});
    // Not "locked" — gone. The difference is what decides between the unlock and create screens.
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ exists: false, locked: true });
  });

  /*
   * The bug this pair of tests exists for (maintainer-reported after Phase 11).
   *
   * Destroy used to clear `storage.local` and nothing else, so the encrypted copy stayed in
   * `storage.sync`. The profile then came back offering to *adopt* the vault it had just been told
   * to destroy — and a replacement vault created with the same password could never open those
   * bytes, because a new vault is a new random DEK. The two deadlocked on `VAULT_MISMATCH` with
   * nothing on screen able to break the tie.
   */
  it('takes the synced copy with it, so the profile is not offered the vault it just destroyed', async () => {
    await addBookmark('https://example.com/a', 'A secret bookmark');
    await send({ type: 'SYNC_NOW' });
    expect(syncedKeys().length).toBeGreaterThan(0);

    await send({ type: 'DESTROY_VAULT' });

    expect(syncedKeys()).toEqual([]);
    // `adoptable` is what puts the "there is already a vault on your other computer" screen up.
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ exists: false, adoptable: false });
  }, 30_000);

  it('leaves the synced copy alone when explicitly told to', async () => {
    await addBookmark('https://example.com/a', 'A secret bookmark');
    await send({ type: 'SYNC_NOW' });
    const before = syncedKeys();

    expect(await send({ type: 'DESTROY_VAULT', deleteRemote: false })).toEqual({
      type: 'DESTROYED',
      remoteRemoved: null,
    });

    expect(syncedKeys()).toEqual(before);
  }, 30_000);

  it('tells the open UIs, so a second window does not keep showing the vault', async () => {
    const observed = mock.observeMessages();
    await send({ type: 'DESTROY_VAULT' });
    expect(observed).toContainEqual({ type: 'SESSION_LOCKED', reason: 'manual' });
  });

  it('leaves the profile ready to create a new vault', async () => {
    await send({ type: 'DESTROY_VAULT' });
    expect(await send({ type: 'CREATE_VAULT', password: PASSWORD })).toEqual({ type: 'OK' });
    expect(await titles()).toEqual([]);
  }, 30_000);

  /** The whole point: destroy, recreate with the same password, and sync works. */
  it('lets a new vault with the same password sync, rather than deadlocking on a mismatch', async () => {
    await addBookmark('https://example.com/a', 'A secret bookmark');
    await send({ type: 'SYNC_NOW' });

    await send({ type: 'DESTROY_VAULT' });
    await send({ type: 'CREATE_VAULT', password: PASSWORD });
    await addBookmark('https://example.com/b', 'A fresh start');

    expect(await send({ type: 'SYNC_NOW' })).toMatchObject({ error: null });
  }, 60_000);

  /*
   * A destroy and a lock, in either order.
   *
   * The synced copy goes first, and the vault only had to be open for the local erase that came
   * after it. So a destroy that arrived on a locked vault was refused having already removed the
   * synced copy, and a lock landing while that copy was being removed — Drive's round trip, an idle
   * timeout, the panic shortcut — left the same half: the synced copy gone, the vault here kept, and
   * an answer of VAULT_LOCKED that the manager could only report as "the vault is locked".
   */

  function localVaultKeys(): string[] {
    return Object.keys(mock.storage.local.snapshot()).filter((key) => key.startsWith('vm.'));
  }

  interface Held {
    readonly reached: Promise<void>;
    readonly release: () => void;
  }

  /** Stop the next call to `area[name]` that `matches` until `release`; `reached` says it got there. */
  function holdNext(area: object, name: 'get' | 'set', matches: (arg: unknown) => boolean): Held {
    const calls = area as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = calls[name]!;
    let arrive: () => void = () => undefined;
    let release: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    calls[name] = async (...args: unknown[]): Promise<unknown> => {
      if (matches(args[0])) {
        calls[name] = original;
        arrive();
        await held;
      }
      return await original(...args);
    };
    return { reached, release };
  }

  /** The Chrome provider's removal starts by listing the sync area: `get(null)`. */
  function holdRemoteRemoval(): Held {
    return holdNext(mock.storage.sync, 'get', (keys) => keys === null);
  }

  it('refuses a locked vault before the synced copy is touched', async () => {
    await addBookmark('https://example.com/a', 'A secret bookmark');
    await send({ type: 'SYNC_NOW' });
    const synced = syncedKeys();
    expect(synced.length).toBeGreaterThan(0);
    await send({ type: 'LOCK' });

    expect(await send({ type: 'DESTROY_VAULT' })).toEqual({ type: 'ERROR', code: 'VAULT_LOCKED' });

    expect(syncedKeys()).toEqual(synced);
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ exists: true, locked: true });
  }, 30_000);

  it.each([
    ['the lock button', { type: 'LOCK' }],
    ['the panic shortcut', { type: 'LOCK', panic: true }],
  ])(
    'finishes once begun, when %s locks the vault while the synced copy is being removed',
    async (_, lock) => {
      await addBookmark('https://example.com/a', 'A secret bookmark');
      await send({ type: 'SYNC_NOW' });
      expect(syncedKeys().length).toBeGreaterThan(0);

      const remote = holdRemoteRemoval();
      const destroyed = send({ type: 'DESTROY_VAULT' });
      await remote.reached;
      expect(await send(lock)).toEqual({ type: 'OK' });
      remote.release();

      expect(await destroyed).toEqual({ type: 'DESTROYED', remoteRemoved: true });
      expect(syncedKeys()).toEqual([]);
      expect(localVaultKeys()).toEqual([]);
      expect(mock.storage.session.snapshot()).toEqual({});
      expect(await send({ type: 'GET_STATE' })).toMatchObject({ exists: false, adoptable: false });
    },
    30_000,
  );

  it('lets a lock that is still saving finish before erasing, so nothing it saves survives', async () => {
    await addBookmark('https://example.com/a', 'A secret bookmark');
    await send({ type: 'SYNC_NOW' });

    const remote = holdRemoteRemoval();
    const destroyed = send({ type: 'DESTROY_VAULT' });
    await remote.reached;

    // An add whose save is held, and a lock that waits for that save — the lock's own flush — so
    // the lock is still under way when the synced copy is done with. The save is let go only after
    // the destroy has had every chance to erase underneath it, which would leave its bucket and
    // header standing on an erased profile.
    const save = holdNext(mock.storage.local, 'set', (items) =>
      Object.keys(items as Record<string, unknown>).some((key) => key.startsWith('vm.buckets.')),
    );
    const adding = send({ type: 'ADD_URL', url: 'https://example.com/b', title: 'Added just then' });
    await save.reached;
    const locked = send({ type: 'LOCK' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    remote.release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    save.release();

    await adding;
    expect(await locked).toEqual({ type: 'OK' });
    expect(await destroyed).toEqual({ type: 'DESTROYED', remoteRemoved: true });
    expect(localVaultKeys()).toEqual([]);
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ exists: false });
  }, 30_000);

  /*
   * Writes already under way when the destroy begins, with no lock involved (§5.1). Each is sealed
   * first and written after, and one let go once the erase had run used to come back after it: an
   * add's bucket and header — a profile that then neither unlocked, nor took a new vault, nor
   * destroyed again — or a sync's push and the records it keeps after one.
   */
  it('lets a save already under way land before erasing, so nothing it saves survives', async () => {
    await addBookmark('https://example.com/a', 'A secret bookmark');

    const save = holdNext(mock.storage.local, 'set', (items) =>
      Object.keys(items as Record<string, unknown>).some((key) => key.startsWith('vm.buckets.')),
    );
    const adding = send({ type: 'ADD_URL', url: 'https://example.com/b', title: 'Added just then' });
    await save.reached;
    const destroyed = send({ type: 'DESTROY_VAULT', deleteRemote: false });
    await new Promise((resolve) => setTimeout(resolve, 50));
    save.release();

    await adding;
    expect(await destroyed).toEqual({ type: 'DESTROYED', remoteRemoved: null });
    expect(localVaultKeys()).toEqual([]);
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ exists: false });
    expect(await send({ type: 'CREATE_VAULT', password: PASSWORD })).toEqual({ type: 'OK' });
  }, 30_000);

  /*
   * The panic shortcut does not wait for a save already under way: it drops the key and leaves the
   * save to land. Landing in the middle of a destroy, it took the repository the erase would have
   * waited on, so the erase found no vault open and ran at once — and the save came back after it,
   * leaving the stuck profile above, or, at an unlock, a repair of part of the vault destroyed.
   */
  it('lets a save under way land before erasing when the panic shortcut locks in the middle', async () => {
    await addBookmark('https://example.com/a', 'A secret bookmark');
    await send({ type: 'SYNC_NOW' });

    const save = holdNext(mock.storage.local, 'set', (items) =>
      Object.keys(items as Record<string, unknown>).some((key) => key.startsWith('vm.buckets.')),
    );
    const adding = send({ type: 'ADD_URL', url: 'https://example.com/b', title: 'Added just then' });
    await save.reached;
    const remote = holdRemoteRemoval();
    const destroyed = send({ type: 'DESTROY_VAULT' });
    await remote.reached;
    expect(await send({ type: 'LOCK', panic: true })).toEqual({ type: 'OK' });
    remote.release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    save.release();

    await adding;
    expect(await destroyed).toEqual({ type: 'DESTROYED', remoteRemoved: true });
    expect(localVaultKeys()).toEqual([]);
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ exists: false });
    expect(await send({ type: 'CREATE_VAULT', password: PASSWORD })).toEqual({ type: 'OK' });
  }, 30_000);

  it('lets a sync already under way finish first, so neither its push nor its records survive', async () => {
    await addBookmark('https://example.com/a', 'A secret bookmark');

    const push = holdNext(mock.storage.sync, 'set', (items) =>
      Object.keys(items as Record<string, unknown>).some((key) => key.startsWith('vm.s.')),
    );
    const syncing = send({ type: 'SYNC_NOW' });
    await push.reached;
    const destroyed = send({ type: 'DESTROY_VAULT' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    push.release();

    await syncing;
    expect(await destroyed).toEqual({ type: 'DESTROYED', remoteRemoved: true });
    expect(syncedKeys()).toEqual([]);
    expect(localVaultKeys()).toEqual([]);
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ exists: false, adoptable: false });
  }, 30_000);
});

/* ------------------------------------------------------------------ tracking parameters */

/**
 * The clean-up offered when the strip-tracking setting is switched on.
 *
 * Seeded with the setting *off*, because with it on the add pipeline has already cleaned the URL
 * and there would be nothing left for this to find — which is exactly the situation the feature
 * exists for: a vault built before the setting was turned on.
 */
describe('cleaning tracking parameters out of a vault that already has them', () => {
  async function seedDirty(): Promise<{ tracked: string; clean: string }> {
    await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: false } });
    const tracked = await addBookmark(
      'https://example.com/article?utm_source=news&utm_medium=email&id=7',
      'Article',
    );
    const clean = await addBookmark('https://example.com/plain?id=7', 'Plain');
    await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: true } });
    return { tracked, clean };
  }

  it('counts only the bookmarks whose address would actually change', async () => {
    await seedDirty();
    expect(await send({ type: 'COUNT_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 1 });
  });

  it('counts nothing on a vault that has none, so nothing is offered', async () => {
    await addBookmark('https://example.com/plain?id=7', 'Plain');
    expect(await send({ type: 'COUNT_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 0 });
  });

  it('strips the campaign tags and leaves every other parameter alone', async () => {
    const { tracked, clean } = await seedDirty();

    expect(await send({ type: 'STRIP_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 1 });
    expect((await detail(tracked))?.['url']).toBe('https://example.com/article?id=7');
    // Untouched, and it must be: a clean bookmark rewritten is a `updatedAt` bump and a sync push
    // for nothing.
    expect((await detail(clean))?.['url']).toBe('https://example.com/plain?id=7');
  });

  it('is idempotent — a second run finds nothing to do', async () => {
    await seedDirty();
    await send({ type: 'STRIP_TRACKING_PARAMS' });

    expect(await send({ type: 'COUNT_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 0 });
    expect(await send({ type: 'STRIP_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 0 });
  });

  it('ignores tombstones, so a deleted bookmark is neither counted nor resurrected', async () => {
    const { tracked } = await seedDirty();
    await send({ type: 'DELETE_ITEMS', ids: [tracked] });

    expect(await send({ type: 'COUNT_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 0 });
    expect(await send({ type: 'STRIP_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 0 });
    expect(await detail(tracked)).toBeNull();
  });

  it('leaves two bookmarks that collapse to the same address as two bookmarks', async () => {
    // Deliberate: this operation was asked for as a clean-up of addresses, and deleting a bookmark
    // someone saved twice is a different decision that nobody made.
    await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: false } });
    await addBookmark('https://example.com/a?utm_source=one', 'From one');
    await addBookmark('https://example.com/a?utm_source=two', 'From two');
    await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: true } });

    expect(await send({ type: 'STRIP_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 2 });
    // Sorted newest-first by default; what this asserts is that both are still there.
    expect([...(await titles())].sort()).toEqual(['From one', 'From two']);
  });

  it('cleans an address saved before the length limit like any other, since it only shortens', async () => {
    // Written the way 1.2.3 stored it: no door lets an address this long in any more.
    const head = `https://grafana.example.com/d/abc?${'var-host=a&'.repeat(300)}`;
    const session = await import('../../../src/background/session.js');
    const repo = await session.currentRepository();
    const [item] = await repo!.apply([
      { kind: 'add', input: { type: 'bookmark', url: `${head}utm_source=mail`, title: 'Dashboard' } },
    ]);
    await repo!.flush();

    expect(await send({ type: 'COUNT_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 1 });
    expect(await send({ type: 'STRIP_TRACKING_PARAMS' })).toEqual({ type: 'COUNT', count: 1 });
    expect((await detail(item!.id))?.['url']).toBe(head.slice(0, -1));
  });
});

/* ------------------------------------------------------------------ the locked vault */

describe('a locked vault', () => {
  it('answers every manager request with VAULT_LOCKED and changes nothing', async () => {
    const id = await addBookmark('https://example.com/a', 'A');
    await send({ type: 'LOCK' });

    for (const request of [
      { type: 'GET_TREE' },
      { type: 'LIST_VIEW' },
      { type: 'BROWSE_FOLDER' },
      { type: 'LIST_DUPLICATES' },
      { type: 'GET_ITEM', id },
      { type: 'CREATE_FOLDER', title: 'Work' },
      { type: 'UPDATE_ITEM', id, patch: { title: 'x' } },
      { type: 'MOVE_ITEMS', ids: [id], parentId: 'root' },
      { type: 'DELETE_FOLDER', id, mode: 'recursive' },
      { type: 'TAG_ITEMS', ids: [id], add: ['x'] },
      { type: 'RENAME_TAG', from: 'a', to: 'b' },
      { type: 'COUNT_TRACKING_PARAMS' },
      { type: 'STRIP_TRACKING_PARAMS' },
      { type: 'DELETE_ITEMS', ids: [id] },
      { type: 'RESTORE_ITEMS', ids: [id] },
      { type: 'CHANGE_PASSWORD', currentPassword: PASSWORD, newPassword: 'another long one' },
      { type: 'DESTROY_VAULT' },
    ]) {
      expect(await send(request), JSON.stringify(request)).toEqual({
        type: 'ERROR',
        code: 'VAULT_LOCKED',
      });
    }
  });
});

/* ------------------------------------------------------------------ the quick menu's folders */

/**
 * The popup's Folders tab and what came with it (ARCHITECTURE §19): one folder at a time, the
 * folder remembered until the vault locks, "Add this page" saving into it, and every row of the
 * Recent list and of a search saying which folder it is in.
 */
describe("the quick menu's folders", () => {
  interface Browsed {
    items: Row[];
    path: { id: string; title: string }[];
  }

  async function browse(folderId?: string): Promise<Browsed> {
    const response = await send({
      type: 'BROWSE_FOLDER',
      ...(folderId === undefined ? {} : { folderId }),
    });
    expect(response['type'], JSON.stringify(response)).toBe('VIEW');
    return response as unknown as Browsed;
  }

  function onTab(url: string, title: string): void {
    mock.openTabs.splice(0, mock.openTabs.length, { id: 7, url, title, active: true });
    // No page to read a preview from; the add must not depend on there being one.
    mock.injectionFails = true;
  }

  it("starts at the top level, folders first, in the manager's own order", async () => {
    await send({ type: 'SET_SETTINGS', settings: { sortBy: 'title' } });
    await addBookmark('https://example.com/a', 'Alpha page');
    await addFolder('Zulu');
    await addFolder('Bravo');

    const top = await browse();
    expect(top.path).toEqual([]);
    expect(top.items.map((row) => row.title)).toEqual(['Bravo', 'Zulu', 'Alpha page']);
  });

  it('remembers the folder across a worker restart, and forgets it at a lock', async () => {
    const work = await addFolder('Work');
    const projects = await addFolder('Projects', work);
    expect((await browse(projects)).path.map((crumb) => crumb.title)).toEqual(['Work', 'Projects']);

    // MV3 tore the worker down. `storage.session` outlives that, which is the point of keeping the
    // folder there rather than in module scope.
    await startWorker();
    expect((await browse()).path.map((crumb) => crumb.id)).toEqual([work, projects]);

    await send({ type: 'LOCK' });
    expect(mock.storage.session.snapshot()).not.toHaveProperty('vm.popupFolder');
    await send({ type: 'UNLOCK', password: PASSWORD });
    expect((await browse()).path).toEqual([]);
  }, 30_000);

  it('does not remember a folder for a vault that locked while the folder was being listed', async () => {
    const work = await addFolder('Work');

    // Hold the listing at its last await — the idle alarm being re-armed by the touch — and lock in
    // the gap. What stops the write today is the repository refusing to be read once locked, ahead
    // of the generation check in `rememberPopupFolder`; this pins the outcome both of them protect,
    // so a refactor that writes the folder earlier, or straight to `storage.session`, fails here.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const held = new Promise<void>((resolve) => (entered = resolve));
    const alarms = chrome.alarms as unknown as {
      create: (name: string, info: unknown) => Promise<void>;
    };
    const create = alarms.create.bind(alarms);
    let armed = true;
    alarms.create = async (name, info) => {
      if (armed) {
        armed = false;
        entered();
        await gate;
      }
      await create(name, info);
    };

    const browsing = mock.sendMessage({ type: 'BROWSE_FOLDER', folderId: work });
    await held;
    await send({ type: 'LOCK', panic: true });
    release();
    expect(await browsing).toEqual({ type: 'ERROR', code: 'VAULT_LOCKED' });
    expect(mock.storage.session.snapshot()).not.toHaveProperty('vm.popupFolder');
  });

  it('answers with the top level when there is no such folder any more', async () => {
    const work = await addFolder('Work');
    await browse(work);
    await send({ type: 'DELETE_FOLDER', id: work, mode: 'recursive' });

    expect((await browse()).path, 'the remembered folder').toEqual([]);
    expect((await browse(work)).path, 'asked for by id').toEqual([]);
    const page = await addBookmark('https://example.com/p', 'A page');
    expect((await browse(page)).path, 'a bookmark is not a place').toEqual([]);
    expect((await browse('no-such-id')).path, 'an id nothing has').toEqual([]);
  });

  it('saves "Add this page" into the folder on screen', async () => {
    const recipes = await addFolder('Recipes');
    onTab('https://cooking.test/soup', 'Soup');

    const added = await send({ type: 'ADD_ACTIVE_TAB', parentId: recipes });
    expect(added['status']).toBe('added');
    expect(await titles({ folderId: recipes })).toEqual(['Soup']);
  });

  it('fails the add rather than saving elsewhere when that folder has gone', async () => {
    const gone = await addFolder('Gone');
    await send({ type: 'DELETE_FOLDER', id: gone, mode: 'recursive' });
    onTab('https://cooking.test/soup', 'Soup');

    expect(await send({ type: 'ADD_ACTIVE_TAB', parentId: gone })).toEqual({
      type: 'ERROR',
      code: 'INVALID_MUTATION',
    });
    expect(await titles()).not.toContain('Soup');
  });

  it('says which folder each listed bookmark is in, and what a search searched for', async () => {
    const work = await addFolder('Work');
    const projects = await addFolder('Projects', work);
    const deep = await addBookmark('https://intranet.test/plan', 'Quarterly planning');
    await send({ type: 'MOVE_ITEMS', ids: [deep], parentId: projects });
    await addBookmark('https://example.com/top', 'Top-level plan');

    interface Listed {
      title: string;
      folder?: string[];
    }
    const all = await send({ type: 'LIST_ITEMS' });
    const byTitle = new Map((all['items'] as Listed[]).map((row) => [row.title, row]));
    expect(byTitle.get('Quarterly planning')?.folder).toEqual(['Work', 'Projects']);
    expect(byTitle.get('Top-level plan')).not.toHaveProperty('folder');
    expect(all['terms']).toEqual([]);

    const found = await send({ type: 'LIST_ITEMS', query: 'Plan' });
    expect(found['terms']).toEqual(['plan']);
    expect((found['items'] as Listed[]).map((row) => row.title).sort()).toEqual([
      'Quarterly planning',
      'Top-level plan',
    ]);
  });
});

/* ------------------------------------------------------------------ duplicates (Phase 16) */

/**
 * The cleanup half of Phase 16, driven over the wire.
 *
 * The theme is the same as everywhere else in this file — **one batch, one revision** — with one
 * addition that only this screen has: what it groups is a *proposal*, so the assertions about what
 * is *not* grouped (tombstones, singletons) matter as much as the ones about what is. A screen
 * whose only verb is delete must not propose deleting something twice.
 */
describe('duplicates', () => {
  it('finds an address saved twice, each copy with its own folder path', async () => {
    const work = await addFolder('Work');
    const [first, second] = await addDuplicatePair('a');
    await send({ type: 'MOVE_ITEMS', ids: [second], parentId: work });
    await addBookmark('https://example.com/only-once', 'Once');

    const groups = await duplicates();
    expect(groups).toHaveLength(1);
    expect(idsIn(groups[0])).toEqual(sorted([first, second]));

    // Each copy carries its own path, which is one of the few things that tells two copies apart —
    // and the reason it is on the row rather than fetched per item the way the detail pane does it.
    const byId = new Map((groups[0]?.items ?? []).map((item) => [item.id, item]));
    expect(byId.get(first)?.path).toEqual([]);
    expect(byId.get(second)?.path.map((crumb) => crumb.title)).toEqual(['Work']);
  });

  it('says nothing about a vault in which every address is saved once', async () => {
    await addBookmark('https://example.com/a', 'A');
    await addBookmark('https://example.com/b', 'B');
    expect(await duplicates()).toEqual([]);
    expect((await tree())['duplicates']).toBe(0);
  });

  it('counts addresses rather than copies on the tree', async () => {
    await addDuplicatePair('a');
    await addDuplicatePair('b');
    await addBookmark('https://example.com/c', 'C');

    // Four bookmarks are involved, and the sidebar says 2: two addresses to look at.
    expect((await tree())['duplicates']).toBe(2);
    expect(await duplicates()).toHaveLength(2);
  });

  it('never groups a tombstone', async () => {
    const [first, second] = await addDuplicatePair('a');
    await send({ type: 'DELETE_ITEMS', ids: [second] });

    // One live copy left, so there is nothing to compare it with — and offering to remove the
    // tombstone would be offering to delete what is already deleted.
    expect(await duplicates()).toEqual([]);
    expect((await tree())['duplicates']).toBe(0);

    await send({ type: 'RESTORE_ITEMS', ids: [second] });
    expect(idsIn((await duplicates())[0])).toEqual(sorted([first, second]));
  });

  /**
   * The assertion the phase was written around.
   *
   * Removal reuses `DELETE_ITEMS`, so a group of *n* costs exactly one revision however many copies
   * are ticked — one write, one thing for the merge engine to carry, one undo. A per-copy delete
   * would pass every other test in this file and fail this one.
   */
  it('removes a whole group in exactly one revision, and the undo puts it back', async () => {
    await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: false } });
    const ids: string[] = [];
    for (const source of ['one', 'two', 'three', 'four']) {
      ids.push(await addBookmark(`https://example.com/a?utm_source=${source}`, `From ${source}`));
    }
    await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: true } });

    const group = (await duplicates())[0];
    expect(group?.items).toHaveLength(4);

    // Three of the four, which is the shape "Tick all but the oldest" leaves behind.
    const doomed = ids.slice(1);
    const before = await rev();
    expect(await send({ type: 'DELETE_ITEMS', ids: doomed })).toEqual({ type: 'OK' });
    expect(await rev()).toBe(before + 1);

    expect(await duplicates()).toEqual([]);
    expect(await titles()).toEqual(['From one']);

    // And the undo is one revision too, restoring under the same ids rather than adding new ones.
    const afterDelete = await rev();
    expect(await send({ type: 'RESTORE_ITEMS', ids: doomed })).toEqual({ type: 'OK' });
    expect(await rev()).toBe(afterDelete + 1);
    expect(idsIn((await duplicates())[0])).toEqual(sorted(ids));
  });

  it('rejects the whole removal when one of the ids is gone', async () => {
    const [first, second] = await addDuplicatePair('a');
    const before = await rev();

    expect(await send({ type: 'DELETE_ITEMS', ids: [second, 'no-such-item'] })).toEqual({
      type: 'ERROR',
      code: 'ITEM_NOT_FOUND',
    });
    // Nothing moved, not even the id that was real. A screen working from a stale list is told,
    // not half-obeyed.
    expect(await rev()).toBe(before);
    expect(idsIn((await duplicates())[0])).toEqual(sorted([first, second]));
  });

  it('groups two bookmarks edited into the same address', async () => {
    // The other way a vault grows a duplicate: the add path refuses one, but nothing stops the
    // detail pane from pointing an existing bookmark at an address another one already holds.
    const first = await addBookmark('https://example.com/a', 'A');
    const second = await addBookmark('https://example.com/b', 'B');
    await send({ type: 'UPDATE_ITEM', id: second, patch: { url: 'https://example.com/a' } });

    const groups = await duplicates();
    expect(groups).toHaveLength(1);
    expect(idsIn(groups[0])).toEqual(sorted([first, second]));
  });

  it('reports which copy carries a note, because that is often why it is the one to keep', async () => {
    const [, second] = await addDuplicatePair('a');
    await send({ type: 'UPDATE_ITEM', id: second, patch: { note: 'the good one' } });

    const items = (await duplicates())[0]?.items ?? [];
    expect(items.find((item) => item.id === second)?.hasNote).toBe(true);
    expect(items.filter((item) => item.hasNote)).toHaveLength(1);
  });
});
