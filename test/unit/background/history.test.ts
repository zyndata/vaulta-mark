/**
 * History hygiene where it meets the vault (PLAN §9 Phase 9), driven through the real router.
 *
 * The two Definition-of-done claims are asserted here rather than reasoned about:
 *
 * - **"History cleanup shows an accurate dry-run and deletes only vaulted domains."** The dry run's
 *   count is compared against the number of `deleteUrl` calls the run makes, and the profile is
 *   seeded with sites that are *not* in the vault — including ones whose names contain a vaulted
 *   domain, because `history.search` is a substring match and would return them.
 * - **Optional-permission denial is handled gracefully.** With no grant the preview answers
 *   `granted: false` rather than throwing, and the run refuses with a code rather than deleting
 *   something it should not have been able to see.
 *
 * The vault is created once in `beforeAll` — PBKDF2 at 600,000 iterations is half a second — and
 * both storage areas are restored per test, which is what keeps it unlocked without a second
 * derivation (the worker rehydrates from the DEK exactly as it does after MV3 kills it).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { stubPublicSuffixAsset } from '../../helpers/psl.js';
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

async function send(message: unknown): Promise<Record<string, unknown>> {
  return (await mock.sendMessage(message)) as Record<string, unknown>;
}

/**
 * Drain the worker before its browser goes, for the reason `organize.test.ts` gives: the
 * repository's coalesced write, the sync debounce and the probe 3 s after a start outlive
 * `terminateWorker()`, and fire into whichever test's storage mock exists when they come due.
 */
async function drainWorker(): Promise<void> {
  const session = await import('../../../src/background/session.js');
  await (await session.currentRepository())?.flush();
  (await import('../../../src/sync/engine.js')).resetSync();
}

/** The vault holds three sites. Everything else the profile has visited is somebody else's. */
const VAULTED: readonly (readonly [string, string])[] = [
  ['https://news.bbc.co.uk/weather', 'Weather'],
  ['https://alice.github.io/notes', 'Notes'],
  ['https://example.com/recipes', 'Recipes'],
];

beforeAll(async () => {
  mock = installChromeMock();
  await startWorker();
  await send({ type: 'CREATE_VAULT', password: PASSWORD });
  for (const [url, title] of VAULTED) await send({ type: 'ADD_URL', url, title });
  await vi.waitFor(async () => {
    const items = (await send({ type: 'LIST_ITEMS' }))['items'] as unknown[];
    expect(items).toHaveLength(VAULTED.length);
  });
  // The worker that made the seed was left running: its probe and its debounce came due in the
  // last tests of this file, and synced the seed vault into theirs.
  await drainWorker();
  seededLocal = mock.storage.local.snapshot();
  seededSession = mock.storage.session.snapshot();
  mock.terminateWorker();
  uninstallChromeMock();
});

afterAll(() => {
  uninstallChromeMock();
});

beforeEach(async () => {
  uninstallChromeMock();
  mock = installChromeMock({ grantedPermissions: ['history'] });
  // Every path in this file reduces URLs to registrable domains, and the list those come from is a
  // packaged asset the worker reads at first use (src/history/public-suffix.ts).
  await stubPublicSuffixAsset();
  await mock.storage.local.set(structuredClone(seededLocal));
  await mock.storage.session.set(structuredClone(seededSession));
  await startWorker();
});

afterEach(async () => {
  await drainWorker();
  uninstallChromeMock();
  vi.unstubAllGlobals();
});

/** A profile's browsing history: three vaulted sites, and four that are nothing to do with us. */
function seedHistory(): void {
  mock.historyEntries.push(
    { url: 'https://news.bbc.co.uk/weather' },
    { url: 'https://www.bbc.co.uk/sport' },
    { url: 'https://alice.github.io/notes' },
    { url: 'https://example.com/recipes' },
    { url: 'https://example.com/other-page' },
    // Not vaulted, and every one of these is something `search` returns for a vaulted domain.
    { url: 'https://bob.github.io/blog' },
    { url: 'https://notexample.community/hello' },
    { url: 'https://elsewhere.test/?ref=example.com' },
    { url: 'https://unrelated.test/', title: 'Cooking with example.com' },
  );
}

/** What the cleanup should touch, and nothing else. */
const IN_SCOPE = [
  'https://news.bbc.co.uk/weather',
  'https://www.bbc.co.uk/sport',
  'https://alice.github.io/notes',
  'https://example.com/recipes',
  'https://example.com/other-page',
];

function byDomain(a: { domain: string }, b: { domain: string }): number {
  return a.domain.localeCompare(b.domain);
}

describe('the dry run', () => {
  it('counts only vaulted domains, and searches for exactly those', async () => {
    seedHistory();
    const preview = await send({ type: 'PREVIEW_HISTORY_CLEANUP' });

    expect(preview['type']).toBe('HISTORY_PREVIEW');
    expect(preview['granted']).toBe(true);
    expect(preview['entries']).toBe(IN_SCOPE.length);
    expect(preview['searched']).toBe(3);
    // Sorted here rather than in the code: the order is whatever the vault yields, which is bucket
    // order, and pinning a test to that would be pinning it to the id hash.
    expect([...(preview['domains'] as { domain: string }[])].sort(byDomain)).toEqual([
      { domain: 'alice.github.io', entries: 1 },
      { domain: 'bbc.co.uk', entries: 2 },
      { domain: 'example.com', entries: 2 },
    ]);

    // The exact search list. A domain the vault does not hold must never be asked about, let alone
    // deleted — asking is already a question about somebody else's browsing.
    expect([...mock.historySearches].sort()).toEqual([
      'alice.github.io',
      'bbc.co.uk',
      'example.com',
    ]);
  });

  it('deletes nothing', async () => {
    seedHistory();
    await send({ type: 'PREVIEW_HISTORY_CLEANUP' });
    expect(mock.deletedHistory).toEqual([]);
    expect(mock.historyEntries).toHaveLength(9);
  });

  it('answers granted: false rather than throwing when the permission is absent', async () => {
    mock.grantedPermissions.delete('history');
    const preview = await send({ type: 'PREVIEW_HISTORY_CLEANUP' });

    expect(preview['type']).toBe('HISTORY_PREVIEW');
    expect(preview['granted']).toBe(false);
    expect(preview['entries']).toBe(0);
    expect(preview['domains']).toEqual([]);
  });

  it('needs an unlocked vault', async () => {
    await send({ type: 'LOCK' });
    expect(await send({ type: 'PREVIEW_HISTORY_CLEANUP' })).toEqual({
      type: 'ERROR',
      code: 'VAULT_LOCKED',
    });
  });
});

describe('running the cleanup', () => {
  it('removes exactly what the dry run promised, and nothing else', async () => {
    seedHistory();
    const preview = await send({ type: 'PREVIEW_HISTORY_CLEANUP' });
    const cleared = await send({ type: 'CLEAR_VAULTED_HISTORY' });

    expect(cleared).toEqual({ type: 'COUNT', count: preview['entries'] });
    expect([...mock.deletedHistory].sort()).toEqual([...IN_SCOPE].sort());
    expect(mock.historyEntries.map((entry) => entry.url).sort()).toEqual([
      'https://bob.github.io/blog',
      'https://elsewhere.test/?ref=example.com',
      'https://notexample.community/hello',
      'https://unrelated.test/',
    ]);
  });

  it('refuses without the permission, and deletes nothing', async () => {
    seedHistory();
    mock.grantedPermissions.delete('history');

    expect(await send({ type: 'CLEAR_VAULTED_HISTORY' })).toEqual({
      type: 'ERROR',
      code: 'HISTORY_PERMISSION',
    });
    expect(mock.historyEntries).toHaveLength(9);
  });

  it('does nothing when the vault holds nothing that has been visited', async () => {
    // No history seeded at all.
    expect(await send({ type: 'CLEAR_VAULTED_HISTORY' })).toEqual({ type: 'COUNT', count: 0 });
    expect(mock.deletedHistory).toEqual([]);
  });

  it('removes one named site and leaves the other vaulted ones alone', async () => {
    seedHistory();

    expect(await send({ type: 'CLEAR_VAULTED_HISTORY', domains: ['example.com'] })).toEqual({
      type: 'COUNT',
      count: 2,
    });
    expect([...mock.deletedHistory].sort()).toEqual([
      'https://example.com/other-page',
      'https://example.com/recipes',
    ]);
    // And the other two vaulted sites were not even searched for: the scope is a filter over the
    // vault's domains, so a one-site run asks one question.
    expect([...mock.historySearches]).toEqual(['example.com']);
  });

  it('deletes nothing for a domain the vault does not hold', async () => {
    // The scope narrows and can never widen. A page asking for somebody else's site is not a way
    // to make the worker delete it, even though the worker is the one holding the permission.
    seedHistory();

    expect(await send({ type: 'CLEAR_VAULTED_HISTORY', domains: ['notexample.community'] })).toEqual(
      { type: 'COUNT', count: 0 },
    );
    expect(mock.deletedHistory).toEqual([]);
    expect(mock.historySearches).toEqual([]);
    expect(mock.historyEntries).toHaveLength(9);
  });
});

describe('which bookmarks are still in history', () => {
  /** The ids of the seeded bookmarks, by URL — the answer is a list of ids and nothing else. */
  async function idsByUrl(): Promise<Map<string, string>> {
    const items = (await send({ type: 'LIST_ITEMS' }))['items'] as {
      id: string;
      url?: string;
    }[];
    return new Map(items.filter((item) => item.url !== undefined).map((item) => [item.url ?? '', item.id]));
  }

  async function presence(): Promise<Record<string, unknown>> {
    return await send({ type: 'HISTORY_PRESENCE' });
  }

  it('names the visited ones and no others', async () => {
    seedHistory();
    const ids = await idsByUrl();
    const answer = await presence();

    expect(answer['type']).toBe('HISTORY_PRESENCE');
    expect(answer['granted']).toBe(true);
    // All three seeded bookmarks have an entry for their own page.
    expect([...(answer['ids'] as string[])].sort()).toEqual([...ids.values()].sort());
  });

  it('is about the page, not the site', async () => {
    // One page of `example.com` is in history; the bookmark for another page of it is not.
    mock.historyEntries.push({ url: 'https://example.com/other-page' });
    const ids = await idsByUrl();
    const answer = await presence();

    expect(answer['ids']).toEqual([]);
    expect(ids.has('https://example.com/recipes')).toBe(true);
  });

  it('counts a visit whose address carries tracking parameters the vault stripped', async () => {
    // The default is to strip them, so the stored address and the visited one differ by exactly
    // this. A rule that compared the two strings would say this page had never been opened.
    mock.historyEntries.push({ url: 'https://example.com/recipes?utm_source=newsletter' });
    const ids = await idsByUrl();

    expect((await presence())['ids']).toEqual([ids.get('https://example.com/recipes')]);
  });

  it('does not confuse two pages that differ only in their query', async () => {
    await send({ type: 'ADD_URL', url: 'https://www.youtube.com/watch?v=first', title: 'First' });
    mock.historyEntries.push({ url: 'https://www.youtube.com/watch?v=second' });

    expect((await presence())['ids']).toEqual([]);
  });

  it('counts a visit to a page named by its query, when the visit carried tracking parameters too', async () => {
    // Saved with the default settings, so the vault holds `?id=5` and history holds the address as
    // it was opened. Comparing the queries as they stand calls this page unvisited for ever.
    const visited = 'https://shop.example.com/product.php?id=5&utm_source=newsletter';
    await send({ type: 'ADD_URL', url: visited, title: 'Product' });
    mock.historyEntries.push({ url: visited });
    const ids = await idsByUrl();

    expect(ids.has('https://shop.example.com/product.php?id=5')).toBe(true);
    expect((await presence())['ids']).toEqual([ids.get('https://shop.example.com/product.php?id=5')]);
  });

  it('does not call a page visited because other pages behind the same address are', async () => {
    // The bookmark is the forum's front page, never opened in this profile. Its topics are.
    await send({ type: 'ADD_URL', url: 'https://forum.example.org/index.php', title: 'Forum' });
    mock.historyEntries.push(
      { url: 'https://forum.example.org/index.php?topic=101' },
      { url: 'https://forum.example.org/index.php?topic=202&action=post' },
    );

    expect((await presence())['ids']).toEqual([]);
  });

  it('does not call one route of a web app visited because another route of it is', async () => {
    await send({ type: 'ADD_URL', url: 'https://mail.example.com/#/inbox', title: 'Inbox' });
    mock.historyEntries.push({ url: 'https://mail.example.com/#/settings' });

    expect((await presence())['ids']).toEqual([]);
  });

  it('answers granted: false rather than throwing when the permission is absent', async () => {
    seedHistory();
    mock.grantedPermissions.delete('history');

    expect(await presence()).toEqual({ type: 'HISTORY_PRESENCE', granted: false, ids: [] });
    expect(mock.historySearches).toEqual([]);
  });

  it('needs an unlocked vault', async () => {
    await send({ type: 'LOCK' });
    expect(await presence()).toEqual({ type: 'ERROR', code: 'VAULT_LOCKED' });
  });
});

describe('forgetting one bookmark', () => {
  async function idOf(url: string): Promise<string> {
    const items = (await send({ type: 'LIST_ITEMS' }))['items'] as { id: string; url?: string }[];
    const found = items.find((item) => item.url === url);
    expect(found).toBeDefined();
    return found?.id ?? '';
  }

  it('deletes that page and leaves the rest of the site alone', async () => {
    seedHistory();
    const id = await idOf('https://example.com/recipes');

    expect(await send({ type: 'FORGET_ITEM_HISTORY', id })).toEqual({ type: 'COUNT', count: 1 });
    expect(mock.deletedHistory).toEqual(['https://example.com/recipes']);
    // The whole point of it being narrower than the cleanup: the other page of the same site, and
    // every other site, are exactly where they were.
    expect(mock.historyEntries.map((entry) => entry.url)).toContain('https://example.com/other-page');
    expect(mock.historyEntries).toHaveLength(8);
  });

  it('takes the other spellings of the same page with it', async () => {
    mock.historyEntries.push(
      { url: 'https://example.com/recipes' },
      { url: 'https://example.com/recipes?utm_campaign=spring' },
      { url: 'https://example.com/recipes/' },
      { url: 'https://example.com/recipes#method' },
      { url: 'https://example.com/recipes-archive' },
    );
    const id = await idOf('https://example.com/recipes');

    const answer = await send({ type: 'FORGET_ITEM_HISTORY', id });
    expect(answer).toEqual({ type: 'COUNT', count: 4 });
    // `recipes-archive` is a different page whose address happens to start with this one's.
    expect(mock.historyEntries.map((entry) => entry.url)).toEqual([
      'https://example.com/recipes-archive',
    ]);
  });

  it('takes a visit whose query carried tracking parameters beside the one that names the page', async () => {
    const visited = 'https://shop.example.com/product.php?id=5&utm_source=newsletter';
    await send({ type: 'ADD_URL', url: visited, title: 'Product' });
    mock.historyEntries.push({ url: visited }, { url: 'https://shop.example.com/product.php?id=6' });

    const answer = await send({
      type: 'FORGET_ITEM_HISTORY',
      id: await idOf('https://shop.example.com/product.php?id=5'),
    });
    expect(answer).toEqual({ type: 'COUNT', count: 1 });
    expect(mock.deletedHistory).toEqual([visited]);
  });

  it('leaves the other pages behind a bookmark with no query alone', async () => {
    // The confirmation says "other pages on the same site are not touched". A forum's topics, a
    // site's searches and a profile page are other pages, whatever script serves them.
    await send({ type: 'ADD_URL', url: 'https://forum.example.org/index.php', title: 'Forum' });
    mock.historyEntries.push(
      { url: 'https://forum.example.org/index.php?topic=101' },
      { url: 'https://forum.example.org/index.php?topic=202&action=post' },
      { url: 'https://forum.example.org/index.php?action=profile;u=7' },
      { url: 'https://forum.example.org/other.php' },
    );

    const answer = await send({
      type: 'FORGET_ITEM_HISTORY',
      id: await idOf('https://forum.example.org/index.php'),
    });
    expect(answer).toEqual({ type: 'COUNT', count: 0 });
    expect(mock.deletedHistory).toEqual([]);
    expect(mock.historyEntries).toHaveLength(4);
  });

  it('leaves the visits to another route of the same web app alone', async () => {
    // Two screens of one single-page app are two bookmarks (§3.5.1). Forgetting one under its
    // title deleted the other's visits, and the app's own front page, as the same page.
    await send({ type: 'ADD_URL', url: 'https://mail.example.com/#/inbox', title: 'Inbox' });
    await send({ type: 'ADD_URL', url: 'https://mail.example.com/#/settings', title: 'Settings' });
    mock.historyEntries.push(
      { url: 'https://mail.example.com/#/inbox' },
      { url: 'https://mail.example.com/?utm_source=mail#/inbox' },
      { url: 'https://mail.example.com/#/settings' },
      { url: 'https://mail.example.com/' },
    );

    const answer = await send({
      type: 'FORGET_ITEM_HISTORY',
      id: await idOf('https://mail.example.com/#/inbox'),
    });
    expect(answer).toEqual({ type: 'COUNT', count: 2 });
    expect(mock.historyEntries.map((entry) => entry.url)).toEqual([
      'https://mail.example.com/#/settings',
      'https://mail.example.com/',
    ]);
  });

  it('tells apart two searches a site encoded in a legacy single-byte encoding', async () => {
    // `%B1` is `ą` and `%EA` is `ę` in ISO-8859-2; decoded as UTF-8 both are U+FFFD.
    const mine = 'https://sklep.example.pl/szukaj.php?q=%B1';
    const other = 'https://sklep.example.pl/szukaj.php?q=%EA';
    await send({ type: 'ADD_URL', url: `${mine}&utm_source=mail`, title: 'Szukaj' });
    mock.historyEntries.push({ url: `${mine}&utm_source=mail` }, { url: other });

    const answer = await send({ type: 'FORGET_ITEM_HISTORY', id: await idOf(mine) });
    expect(answer).toEqual({ type: 'COUNT', count: 1 });
    expect(mock.deletedHistory).toEqual([`${mine}&utm_source=mail`]);
  });

  it('searches only the domain of the bookmark it was asked about', async () => {
    seedHistory();
    await send({ type: 'FORGET_ITEM_HISTORY', id: await idOf('https://example.com/recipes') });
    expect(mock.historySearches).toEqual(['example.com']);
  });

  it('answers zero for a page that has never been visited', async () => {
    seedHistory();
    await send({ type: 'ADD_URL', url: 'https://example.com/unvisited', title: 'Unvisited' });

    expect(await send({ type: 'FORGET_ITEM_HISTORY', id: await idOf('https://example.com/unvisited') })).toEqual({
      type: 'COUNT',
      count: 0,
    });
    expect(mock.deletedHistory).toEqual([]);
  });

  it('refuses without the permission, and deletes nothing', async () => {
    seedHistory();
    const id = await idOf('https://example.com/recipes');
    mock.grantedPermissions.delete('history');

    expect(await send({ type: 'FORGET_ITEM_HISTORY', id })).toEqual({
      type: 'ERROR',
      code: 'HISTORY_PERMISSION',
    });
    expect(mock.deletedHistory).toEqual([]);
  });

  it('does nothing for an id the vault does not hold', async () => {
    seedHistory();
    expect(await send({ type: 'FORGET_ITEM_HISTORY', id: 'not-an-item' })).toEqual({
      type: 'COUNT',
      count: 0,
    });
    expect(mock.deletedHistory).toEqual([]);
  });
});

describe('on lock', () => {
  it('leaves history alone by default', async () => {
    seedHistory();
    await send({ type: 'LOCK' });
    expect(mock.deletedHistory).toEqual([]);
  });

  it('clears every vaulted domain when the setting is on', async () => {
    seedHistory();
    await send({ type: 'SET_SETTINGS', settings: { clearHistoryOnLock: true } });
    await send({ type: 'LOCK' });

    expect([...mock.deletedHistory].sort()).toEqual([...IN_SCOPE].sort());
  });

  it('clears every vaulted domain when the lock lands while an unlock is opening the session', async () => {
    // The lock button pressed as the vault opened. The unlock gives way (§5.5); the vault it had
    // opened is the one this lock took, and its cleanup reads it after the unlock has answered.
    await send({ type: 'SET_SETTINGS', settings: { clearHistoryOnLock: true } });
    await send({ type: 'LOCK', panic: true });
    seedHistory();

    let locked: Promise<Record<string, unknown>> | undefined;
    let entered!: () => void;
    const inCleanup = new Promise<void>((resolve) => (entered = resolve));
    const local = chrome.storage.local as unknown as { get: (keys?: unknown) => Promise<unknown> };
    const get = local.get.bind(local);
    vi.spyOn(local, 'get').mockImplementation(async (keys?: unknown) => {
      if (locked === undefined && new Error().stack?.includes('startSession') === true) {
        locked = send({ type: 'LOCK' });
        await inCleanup;
      }
      return await get(keys);
    });
    const permissions = chrome.permissions as unknown as {
      contains: (request: { permissions?: string[] }) => Promise<boolean>;
    };
    const contains = permissions.contains.bind(permissions);
    vi.spyOn(permissions, 'contains').mockImplementation(async (request) => {
      if (locked !== undefined && request.permissions?.includes('history') === true) {
        entered();
        // The cleanup's own round trips, which in Chrome outlast what is left of the unlock.
        await unlocked;
      }
      return await contains(request);
    });

    const unlocked = send({ type: 'UNLOCK', password: PASSWORD });
    expect(await unlocked).toMatchObject({ type: 'ERROR', code: 'VAULT_LOCKED' });
    expect(await locked).toEqual({ type: 'OK' });

    expect([...mock.deletedHistory].sort()).toEqual([...IN_SCOPE].sort());
    expect(mock.storage.session.snapshot()).toEqual({});
  });

  it('does not run on a panic-lock — the key goes first', async () => {
    seedHistory();
    await send({ type: 'SET_SETTINGS', settings: { clearHistoryOnLock: true } });
    await send({ type: 'LOCK', panic: true });

    expect(mock.deletedHistory).toEqual([]);
  });

  it('drains the queue the incognito fallback left, whatever the setting says', async () => {
    seedHistory();
    // What `queueHistoryCleanup` writes when the user ticks "clear this domain's history
    // afterwards" in the guided prompt. That tick is a promise about specific pages, so it is kept
    // even though `clearHistoryOnLock` is off.
    await mock.storage.session.set({ 'vm.historyQueue': ['www.bbc.co.uk'] });
    await send({ type: 'LOCK' });

    expect([...mock.deletedHistory].sort()).toEqual([
      'https://news.bbc.co.uk/weather',
      'https://www.bbc.co.uk/sport',
    ]);
  });

  it('does not fail the lock when history deletion is impossible', async () => {
    seedHistory();
    mock.grantedPermissions.delete('history');
    await send({ type: 'SET_SETTINGS', settings: { clearHistoryOnLock: true } });
    await mock.storage.session.set({ 'vm.historyQueue': ['www.bbc.co.uk'] });

    expect(await send({ type: 'LOCK' })).toEqual({ type: 'OK' });
    expect((await send({ type: 'GET_STATE' }))['locked']).toBe(true);
  });
});

/*
 * "Clear this site from my history afterwards" says the site goes the next time the vault locks.
 * A session can end with no lock at all — Chrome closed, the extension updated — and the session
 * area goes with it; a panic lock skips the drain on purpose. The queue's sealed copy in
 * `storage.local` is what keeps the promise across all three, drained after the next unlock (§9).
 */
describe('the history queue, when the session ends before a lock drains it', () => {
  const RECIPES = ['https://example.com/other-page', 'https://example.com/recipes'];

  /** Open the vaulted recipes page in a normal window, with the history box ticked. */
  async function openTicked(): Promise<void> {
    const items = (await send({ type: 'LIST_ITEMS' }))['items'] as { id: string; url: string }[];
    const recipes = items.find((item) => item.url === 'https://example.com/recipes');
    expect(
      await send({ type: 'OPEN_ITEM', id: recipes?.id, force: true, clearHistoryAfter: true }),
    ).toEqual({ type: 'OPENED', status: 'normal' });
  }

  /** What Chrome closing does to the extension: the session area goes, and the worker with it. */
  async function chromeRestarts(): Promise<void> {
    await mock.storage.session.clear();
    await startWorker();
  }

  it('keeps the queued site on disk only sealed', async () => {
    await openTicked();
    const local = mock.storage.local.snapshot();
    expect(local['vm.historyQueue']).toEqual(expect.any(String));
    expect(JSON.stringify(local)).not.toContain('example.com');
  });

  it('clears the site after the next unlock when Chrome closed first', async () => {
    seedHistory();
    await openTicked();
    await chromeRestarts();
    expect(mock.deletedHistory).toEqual([]);

    expect(await send({ type: 'UNLOCK', password: PASSWORD })).toEqual({ type: 'OK' });
    await vi.waitFor(() => {
      expect([...mock.deletedHistory].sort()).toEqual(RECIPES);
    });
    await vi.waitFor(() => {
      expect(mock.storage.local.snapshot()['vm.historyQueue']).toBeUndefined();
    });
  });

  it('clears the site after the next unlock when a panic lock skipped the drain', async () => {
    seedHistory();
    await openTicked();
    await send({ type: 'LOCK', panic: true });
    expect(mock.deletedHistory).toEqual([]);

    await send({ type: 'UNLOCK', password: PASSWORD });
    await vi.waitFor(() => {
      expect([...mock.deletedHistory].sort()).toEqual(RECIPES);
    });
  });

  /*
   * The hint under the checkbox is the promise these tests hold the worker to. A session can end
   * without the lock's drain — Chrome closing, an update, the panic lock — and the site then waits
   * for the next unlock, so the hint has to say that, in every language VaultaMark ships in. It
   * named the panic lock until the maintainer shortened it to what holds for all three.
   */
  it.each([
    ['en', 'at the latest after the next unlock'],
    ['pl', 'najpóźniej po następnym odblokowaniu'],
  ])('is described by the hint under the checkbox (%s)', (locale, promise) => {
    const messages = JSON.parse(
      readFileSync(resolve(`public/_locales/${locale}/messages.json`), 'utf8'),
    ) as Record<string, { message: string } | undefined>;
    expect(messages['incognitoFallbackClearHistoryHint']?.message).toContain(promise);
  });

  it('drains both copies at an ordinary lock, and leaves neither behind', async () => {
    seedHistory();
    await openTicked();
    await send({ type: 'LOCK' });

    expect([...mock.deletedHistory].sort()).toEqual(RECIPES);
    expect(mock.storage.local.snapshot()['vm.historyQueue']).toBeUndefined();
    expect(mock.storage.session.snapshot()).toEqual({});
  });

  it('leaves the site for the next lock when the unlock has no history access', async () => {
    seedHistory();
    await openTicked();
    await chromeRestarts();
    mock.grantedPermissions.delete('history');

    await send({ type: 'UNLOCK', password: PASSWORD });
    mock.grantedPermissions.add('history');
    await send({ type: 'LOCK' });
    expect([...mock.deletedHistory].sort()).toEqual(RECIPES);
  });

  it('is erased with the vault', async () => {
    await openTicked();
    await send({ type: 'DESTROY_VAULT', deleteRemote: false });
    expect(mock.storage.local.snapshot()['vm.historyQueue']).toBeUndefined();
  });
});

describe('quick-close', () => {
  function openTab(url: string): void {
    mock.openTabs.push({ id: 7, url, active: true });
  }

  it('does nothing at all while the setting is off', async () => {
    seedHistory();
    openTab('https://example.com/recipes');
    mock.triggerCommand('quick-close');
    await vi.waitFor(() => {
      expect(mock.deletedHistory).toEqual([]);
    });
    expect(mock.removedTabs).toEqual([]);
  });

  it('closes the tab and clears that site once enabled', async () => {
    seedHistory();
    await send({ type: 'SET_SETTINGS', settings: { quickClose: true } });
    openTab('https://example.com/recipes');

    mock.triggerCommand('quick-close');
    await vi.waitFor(() => {
      expect(mock.removedTabs).toEqual([7]);
    });

    expect([...mock.deletedHistory].sort()).toEqual([
      'https://example.com/other-page',
      'https://example.com/recipes',
    ]);
    // Deliberately domain-wide and deliberately not limited to the vault — see §12.3. Nothing
    // outside the domain is touched.
    expect(mock.historyEntries.map((entry) => entry.url)).toContain('https://bob.github.io/blog');
  });

  it('works on a site that is not in the vault at all', async () => {
    seedHistory();
    await send({ type: 'SET_SETTINGS', settings: { quickClose: true } });
    openTab('https://bob.github.io/blog');

    mock.triggerCommand('quick-close');
    await vi.waitFor(() => {
      expect(mock.removedTabs).toEqual([7]);
    });
    expect(mock.deletedHistory).toEqual(['https://bob.github.io/blog']);
  });

  it('leaves the tab open when the permission is missing', async () => {
    seedHistory();
    await send({ type: 'SET_SETTINGS', settings: { quickClose: true } });
    mock.grantedPermissions.delete('history');
    openTab('https://example.com/recipes');

    mock.triggerCommand('quick-close');
    await vi.waitFor(() => {
      expect(mock.badgeText()).not.toBe('');
    });
    expect(mock.removedTabs).toEqual([]);
    expect(mock.deletedHistory).toEqual([]);
  });

  it('works while the vault is locked — it is about the browser, not the vault', async () => {
    seedHistory();
    await send({ type: 'SET_SETTINGS', settings: { quickClose: true } });
    await send({ type: 'LOCK' });
    openTab('https://example.com/recipes');

    mock.triggerCommand('quick-close');
    await vi.waitFor(() => {
      expect(mock.removedTabs).toEqual([7]);
    });
  });
});
