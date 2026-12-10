/**
 * The vault operations a UI asks for: add, list, open, delete, undo.
 *
 * The layer between the message router and the pure pipelines. `add.ts` and `incognito.ts` take
 * their inputs as arguments and can be tested without a session; this file is where those meet the
 * unlocked repository, the settings, and the "the user did something" clock.
 *
 * Two rules it exists to keep in one place:
 *
 * - **Every operation goes through `session.currentRepository()`**, which enforces `unlockedUntil`
 *   before it hands anything back. There is no path here that can read an item on an expired
 *   session, because there is no other way in.
 * - **Every operation is a user action.** Each one touches the idle window, so browsing the vault
 *   keeps it open and walking away from it does not.
 */

import {
  broadcast,
  type IconResponse,
  type IncognitoAccessResponse,
  type ItemSummary,
  type OpenStatus,
  type ThumbResponse,
} from '../shared/messages.js';
import { scheduleSync } from '../sync/engine.js';
import { ItemNotFoundError, VaultLockedError } from '../vault/errors.js';
import { pathOf, type Mutation } from '../vault/model.js';
import { parseQuery } from '../vault/search.js';
import { sortItems } from '../vault/sort.js';
import { ROOT_ID, isBookmark, isDeleted, type Bookmark, type ItemMap } from '../vault/types.js';
import type { VaultRepository } from '../storage/repo.js';
import { runUploads, type Upload } from '../thumbs/store.js';
import {
  activeTab,
  addUrl as addUrlTo,
  allowedUrl,
  findDuplicate,
  summarize,
  type AddResult,
} from './add.js';
import {
  extensionSettingsUrl,
  isAllowedIncognitoAccess,
  openVaulted,
  queueHistoryCleanup,
} from './incognito.js';
import * as icons from './favicons.js';
import * as session from './session.js';
import * as thumbs from './thumbs.js';

/**
 * There is deliberately **no** default row cap.
 *
 * The one that used to be here existed because a thousand rows means a thousand favicon requests,
 * not because a thousand rows are expensive to build. `ui/favicon.ts` loads icons lazily now, so
 * only the visible ones cost anything and the cap was buying nothing but a "showing 20 of 143" line
 * in front of the user's own bookmarks.
 *
 * `limit` stays in the protocol: Phase 6's virtualized list will ask for windows of the vault, and
 * a caller that wants a bounded answer should be able to say so.
 */

export interface ListOptions {
  readonly query?: string;
  readonly limit?: number;
}

export interface ListResult {
  readonly items: readonly ItemSummary[];
  readonly total: number;
  readonly terms: readonly string[];
}

export interface OpenOptions {
  readonly force?: boolean;
  readonly clearHistoryAfter?: boolean;
}

/* ------------------------------------------------------------------ adding */

/**
 * Vault the active tab, and try to bring its preview picture with it.
 *
 * The capture runs **after** the add rather than before it, and its failure changes nothing: the
 * bookmark is already in the vault and flushed by the time anything is injected. That ordering is
 * what makes "no thumbnail" the ordinary outcome it should be rather than a way to lose an add.
 *
 * It also runs only for a genuine add. Re-vaulting a page that is already there is a `duplicate`,
 * and quietly re-capturing on it would make the toolbar button a hidden refresh button —
 * `REFRESH_THUMB` is the explicit one (§14.5).
 *
 * **Everything the vault needs happens before anything goes to Drive.** The icon and the preview
 * are stored locally and recorded in the vault, open pages are told, and only then are the pushes
 * run — they are network round trips with backoff behind them, and while they sat in the middle of
 * this function the page injection waited on them, long enough for the user to have moved to
 * another tab (`thumbs.ts`, `CaptureOptions.from`).
 *
 * The *reply* still waits for them: the popup's "Added" and the shortcut's badge arrive after the
 * pushes. That is deliberate for now — a push left running after the answer is a push an MV3
 * teardown can cut off, and nothing pushes an icon again later — and it is the next thing to move
 * if a slow Drive makes the button feel stuck.
 *
 * `parentId` comes from the quick menu's folder view and from nowhere else (ARCHITECTURE §19): the
 * shortcut and the context menu have no folder in front of them, so they save at the top level. A
 * folder that has gone since the popup drew it fails the add rather than redirecting it — a bookmark
 * saved somewhere other than where the user pointed is one they will not find.
 */
export async function addActiveTab(parentId?: string): Promise<AddResult> {
  const repo = await requireVault();
  const tab = await activeTab();
  const result = await addUrlTo(repo, tab, {
    ...(await addOptions()),
    ...(parentId === undefined ? {} : { parentId }),
  });
  if (result.status !== 'added') {
    await announce(result);
    return result;
  }
  const uploads: Upload[] = [];
  const defer = (upload: Upload): void => {
    uploads.push(upload);
  };
  /*
   * The icon first, from `_favicon/`, which is free and reaches all four add gestures. What it
   * came to then decides whether the injection below is also asked for the icon the *page*
   * declares (§10.1, D37) — so "an upgrade never overwrites" is honoured by not asking, and the
   * store is not read a second time to find out something we have just been told.
   */
  try {
    const outcome = await icons.captureOnAdd(repo, result.item.url, defer);
    await thumbs.capture(repo, result.item.id, {
      wantIcon: icons.wantsPageIcon(outcome),
      from: tab,
      defer,
    });
    await announce(result);
  } finally {
    // Whatever was sealed and queued goes out even if something after the queueing failed: nothing
    // re-pushes an icon later — the next add finds the local copy and calls it held — so a push
    // dropped here is one the user's other devices never get.
    await runUploads(uploads);
  }
  return result;
}

/**
 * Whether this add is the moment to offer "keep thumbnails on this device only" (§14.4).
 *
 * Asked by the router for the two entry points that have a window to ask in. The keyboard shortcut
 * and the context menu never ask: their only channel is the toolbar badge, and a badge cannot carry
 * a question.
 */
export async function thumbnailOffer(): Promise<boolean> {
  return thumbs.offersThumbnails(await session.settings(), await thumbs.activeProvider());
}

/**
 * The vault item for the page the popup is looking at, or `null`.
 *
 * A read, and only a read: it exists so the popup can offer *Refresh preview* on a page that is
 * already saved without first asking the user to press *Add this page* — the popup is the one place
 * that can re-capture (§14.5), and burying that behind an add is what made the feature read as
 * broken.
 *
 * Every reason there is no answer collapses to `null`. A `chrome://` tab, a scheme the vault
 * refuses, no `activeTab` grant, no tab at all: none of them is a failure of anything the user
 * asked for, and this runs on every popup open, where an error would be noise.
 */
export async function lookupActiveTab(): Promise<ItemSummary | null> {
  const repo = await requireVault();
  await session.touch();
  let url: string;
  try {
    url = allowedUrl((await activeTab()).url, await addOptions());
  } catch {
    return null;
  }
  const existing = findDuplicate(repo.getAll(), url);
  return existing === undefined ? null : summarize(existing);
}

/**
 * Add a URL nobody has opened — the context menu on a link, and the manager's own add form.
 *
 * It captures an **icon** but not a preview, and the asymmetry is the permission model rather than
 * a preference: a thumbnail needs a script in the page and therefore an `activeTab` grant on *that*
 * tab, which a link nobody clicked does not have. `_favicon/` is our own origin and needs neither
 * (§10.1), so this one entry point can still come back with something to show.
 */
export async function addUrl(url: string, title?: string): Promise<AddResult> {
  const repo = await requireVault();
  const result = await addUrlTo(
    repo,
    { url, ...(title === undefined ? {} : { title }) },
    await addOptions(),
  );
  const uploads: Upload[] = [];
  try {
    if (result.status === 'added') {
      await icons.captureOnAdd(repo, result.item.url, (upload) => {
        uploads.push(upload);
      });
    }
    await announce(result);
  } finally {
    await runUploads(uploads); // see `addActiveTab`
  }
  return result;
}

async function addOptions(): Promise<{ stripTrackingParams: boolean }> {
  const settings = await session.settings();
  return { stripTrackingParams: settings.stripTrackingParams };
}

/** Tell open UIs to re-read, but only when something actually changed. */
async function announce(result: AddResult): Promise<void> {
  await session.touch();
  if (result.status !== 'added') return;
  await broadcast({ type: 'VAULT_CHANGED' });
  scheduleSync();
}

/* ------------------------------------------------------------------ listing */

/**
 * Recent bookmarks, or the ones matching `query`.
 *
 * Newest first when there is no query, by relevance when there is — a search whose best match is
 * third because it happens to be older is a search that failed. Folders are excluded either way:
 * this is the quick menu's *Recent* list and its search, and a folder is browsed in the Folders tab
 * (`BROWSE_FOLDER`), not found by name here.
 *
 * Each row carries the titles of the folders it is in, because a search covers the whole vault and
 * a result with no "where" is one the user has to open the manager to place (ARCHITECTURE §19).
 */
export async function list(options: ListOptions = {}): Promise<ListResult> {
  const repo = await requireVault();
  await session.touch();
  const query = options.query?.trim() ?? '';

  // `getAll` drops tombstones and `search` drops both tombstones and folders, so the only filter
  // left is "bookmarks" — and it is a type narrowing rather than a second exclusion.
  // `sortItems` rather than a bare `createdAt` comparison: two bookmarks vaulted in the same
  // millisecond — a bulk add, or a fast pair of clicks — tie on the timestamp, and a comparator
  // that returns 0 for them leaves their order to `Array.prototype.sort`. The shared comparators
  // fall back to title and then id, so the same vault always lists the same way round.
  const parsed = query === '' ? null : parseQuery(query);
  const matches: Bookmark[] =
    parsed === null
      ? sortItems(repo.getAll().filter(isBookmark), 'added').filter(isBookmark)
      : repo
          .search(parsed)
          .map((hit) => hit.item)
          .filter(isBookmark);

  const limited = options.limit === undefined ? matches : matches.slice(0, options.limit);
  const folderOf = folderTitles(repo.items());
  return {
    items: limited.map((item) => {
      const folder = folderOf(item.parentId);
      return folder === null ? summarize(item) : { ...summarize(item), folder };
    }),
    total: matches.length,
    terms: parsed?.terms ?? [],
  };
}

/**
 * The titles of the folders above a bookmark, worked out once per folder.
 *
 * The list is unbounded and most of a vault sits in a handful of folders, so a walk per *row* would
 * repeat the same few walks thousands of times; a walk per *folder* is as many as there are folders
 * the rows are in. Null at the top level, and for a parent that is not in the map — a row the merge
 * has not re-homed yet is a row with nothing to say about where it is, not a reason to fail the list.
 */
function folderTitles(items: ItemMap): (parentId: string) => readonly string[] | null {
  const cache = new Map<string, readonly string[] | null>();
  return (parentId) => {
    if (parentId === ROOT_ID) return null;
    let titles = cache.get(parentId);
    if (titles === undefined) {
      titles = items.has(parentId) ? pathOf(items, parentId).map((folder) => folder.title) : null;
      cache.set(parentId, titles);
    }
    return titles;
  };
}

/* ------------------------------------------------------------------ opening */

/**
 * Open a vaulted bookmark, and record that it was opened.
 *
 * The open counter is bumped only when something actually opened: a missing incognito permission
 * leaves the item exactly as it was, so the guided prompt is not a click that silently edits the
 * vault.
 */
export async function open(id: string, options: OpenOptions = {}): Promise<OpenStatus> {
  // Before the first `await`: the window opens before the host is queued, and the queue must not
  // land in a session area a lock emptied meanwhile (§5.5).
  const unlocked = session.sessionWriteGuard();
  const repo = await requireVault();
  const item = repo.getItem(id);
  if (item === undefined || isDeleted(item) || !isBookmark(item)) throw new ItemNotFoundError(id);

  const settings = await session.settings();
  const status = await openVaulted(item.url, {
    reuseWindow: settings.reuseIncognitoWindow,
    ...(options.force === undefined ? {} : { force: options.force }),
  });
  if (status === 'needs-incognito-access') return status;

  if (status === 'normal' && options.clearHistoryAfter === true) {
    await queueHistoryCleanup(item.url, repo.cipher(), unlocked);
  }

  await repo.apply([
    {
      kind: 'update',
      id,
      patch: { openedAt: Date.now(), openCount: (item.openCount ?? 0) + 1 },
    },
  ]);
  // Written through rather than left to the 300 ms coalescer. Opening a bookmark hands focus to a
  // new window, which is exactly the moment MV3 is free to tear this worker down — and from Phase 6
  // these two fields are sort keys ("recently opened", "most opened"), so losing the bump is a
  // visibly wrong list rather than a rounding error.
  await repo.flush();
  await session.touch();
  // `openedAt` and `openCount` are sort keys on every device, not just this one, so an open is a
  // change worth replicating — debounced like any other, so a run of clicks is one push.
  scheduleSync();
  return status;
}

/* ------------------------------------------------------------------ previews */

/** The decrypted preview for one item, or the reason there is none (§14.5). */
export async function thumb(id: string): Promise<ThumbResponse> {
  const repo = await requireVault();
  await session.touch();
  return await thumbs.get(repo, id);
}

/**
 * Re-capture the preview **and the icon** from the page in the active tab (§14.5, §10.1).
 *
 * Broadcasts on the way out when the refresh wrote anything, because that changed something an
 * open manager is showing — the row that gains or loses an eye is usually in a manager window, not
 * in the popup that asked — and schedules a sync, as any other edit does. A picture cleared, or only
 * the card's words, count as much as a new picture; until they did, the eye outlived the card and
 * other devices heard of it at the next unrelated sync. A picture *kept*, because the page's could
 * not be fetched, wrote nothing and is neither.
 *
 * A stored icon is broadcast too: it is keyed by host, so one refresh can change every row on that
 * site, and the list has no cheaper way to hear about it. It is not vault content and costs no
 * revision, so it schedules no sync — the bytes went to Drive under their own key (§10.1).
 */
export async function refreshThumb(id: string): Promise<ThumbResponse> {
  const repo = await requireVault();
  const { wrote, ...answer } = await thumbs.refresh(repo, id);
  await session.touch();
  if (wrote || answer.icon === 'stored') await broadcast({ type: 'VAULT_CHANGED' });
  if (wrote) scheduleSync();
  return answer;
}

/* ------------------------------------------------------------------ icons */

/**
 * The stored icon for one host, and the opportunistic upgrade that rides along with the question
 * (§10.1).
 *
 * Deliberately **not** `session.touch()`: this is a list rendering itself, not a person doing
 * something. Treating it as activity would mean an open manager kept the vault unlocked forever,
 * which is the opposite of what the idle window is for.
 */
export async function icon(url: string): Promise<IconResponse> {
  // Before the vault is asked for (§10.1): the one handed over may be the vault an adoption is
  // replacing, and a check taken after its proof would note that vault's miss under the next.
  const open = session.sessionWriteGuard();
  const repo = await requireVault();
  return await icons.iconFor(repo, url, open);
}

/** Work out what one host's icon is now — the page, then Chrome — and write that down. */
export async function refreshIcon(url: string): Promise<IconResponse> {
  const open = session.sessionWriteGuard(); // as in `icon`
  const repo = await requireVault();
  await session.touch();
  return await icons.refreshIcon(repo, url, open);
}

export async function incognitoAccess(recheck = false): Promise<IncognitoAccessResponse> {
  return {
    type: 'INCOGNITO_ACCESS_STATE',
    allowed: await isAllowedIncognitoAccess(recheck),
    settingsUrl: extensionSettingsUrl(),
  };
}

/* ------------------------------------------------------------------ deleting and undoing */

/**
 * Delete items. Written through immediately, because the undo has to be able to find them.
 *
 * A delete is a tombstone (D20), so the undo is `restore` on the same ids rather than a second add
 * — which is what stops "delete, undo" from arriving on another device as two bookmarks.
 *
 * The whole selection is one batch, so a bulk delete is one revision and one undo. An id that is
 * not in the vault rejects the batch rather than deleting the rest: a caller working from a stale
 * list should be told, not half-obeyed.
 */
export async function remove(ids: readonly string[]): Promise<void> {
  await mutate(ids, (id) => ({ kind: 'delete', id }));
}

export async function restore(ids: readonly string[]): Promise<void> {
  await mutate(ids, (id) => ({ kind: 'restore', id }));
}

async function mutate(ids: readonly string[], build: (id: string) => Mutation): Promise<void> {
  const repo = await requireVault();
  for (const id of ids) {
    if (repo.getItem(id) === undefined) throw new ItemNotFoundError(id);
  }
  await repo.apply(ids.map(build));
  await repo.flush();
  await session.touch();
  await broadcast({ type: 'VAULT_CHANGED' });
  scheduleSync();
}

/* ------------------------------------------------------------------ internals */

/** The unlocked repository, or `VaultLockedError`. Shared with `organize.ts`. */
export async function requireVault(): Promise<VaultRepository> {
  const repo = await session.currentRepository();
  if (repo === null) throw new VaultLockedError('working with vault items');
  return repo;
}
