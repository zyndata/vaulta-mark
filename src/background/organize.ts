/**
 * The vault operations the manager page asks for: folders, editing, tags, bulk moves and deletes.
 *
 * `items.ts` is the popup's vocabulary — add, list, open, delete, undo. This is the manager's, and
 * it exists as a separate file for one reason: everything here composes a **batch** and hands it to
 * `repo.apply()` in a single call, because that is what makes a bulk operation atomic. `apply()`
 * folds the batch over an immutable item map and only assigns the result if every mutation in it
 * succeeded, so "move forty bookmarks, one of which no longer exists" changes nothing at all rather
 * than moving thirty-nine and reporting an error. It is also one `vaultRev`, which is one thing for
 * the merge engine to reason about in Phase 7 instead of forty.
 *
 * Two rules carried over from `items.ts`, for the same reasons:
 *
 * - **Every operation goes through `session.currentRepository()`**, which enforces `unlockedUntil`
 *   before it hands anything back.
 * - **Every operation is a user action**, so each one touches the idle window.
 *
 * Nothing here logs. A title, a URL, a tag and a note are all vault content, and the failure paths
 * are exactly where they would end up in a console.
 */

import {
  broadcast,
  type Crumb,
  type FolderNode,
  type ItemDetail,
  type ItemEdit,
  type ListRow,
  type DuplicateGroupView,
  type DuplicatesResponse,
  type TagCount,
  type TreeResponse,
  type ViewResponse,
} from '../shared/messages.js';
import {
  allTags,
  applyMutations,
  countsByFolder,
  deleteFolderMutations,
  listChildren,
  normalizeUrl,
  pathOf,
  deleteTagMutations,
  renameTagMutations,
  tagMutations,
  type FolderDeleteMode,
  type ItemPatch,
  type Mutation,
} from '../vault/model.js';
import { duplicateCount, duplicateGroups } from '../vault/duplicates.js';
import { InvalidMutationError } from '../vault/errors.js';
import { isEmptyQuery, parseQuery } from '../vault/search.js';
import { DEFAULT_SORT, sortItems, type SortKey } from '../vault/sort.js';
import {
  ROOT_ID,
  hasPreview,
  isBookmark,
  isDeleted,
  isFolder,
  noteOf,
  tagsOf,
  type ItemMap,
  type VaultItem,
} from '../vault/types.js';
import { scheduleSync } from '../sync/engine.js';
import type { VaultRepository } from '../storage/repo.js';
import { vaultableUrl } from './add.js';
import { requireVault } from './items.js';
import * as session from './session.js';
import { forgetThumb } from './thumbs.js';

export interface ViewOptions {
  /** The folder to list. `ROOT_ID` (the default) is the top level. */
  readonly folderId?: string;
  readonly query?: string;
  readonly sort?: SortKey;
  /** Bookmarks carrying no tags, anywhere in the vault. Ignores `folderId`. */
  readonly untagged?: boolean;
}

/* ------------------------------------------------------------------ reading */

/** The sidebar: every folder with its counts, and every tag with its use count. */
export async function tree(): Promise<TreeResponse> {
  const repo = await requireVault();
  await session.touch();
  const items = repo.items();
  const counts = countsByFolder(items);

  const folders: FolderNode[] = [];
  let total = 0;
  let untagged = 0;
  for (const item of items.values()) {
    if (isDeleted(item)) continue;
    if (isFolder(item)) {
      const count = counts.get(item.id);
      folders.push({
        id: item.id,
        parentId: item.parentId,
        title: item.title,
        direct: count?.direct ?? 0,
        descendants: count?.descendants ?? 0,
      });
      continue;
    }
    total += 1;
    if (tagsOf(item).length === 0) untagged += 1;
  }

  const tags: TagCount[] = allTags(items);
  // One extra pass over the live bookmarks, parsing each URL once. It rides here rather than in a
  // request of its own so the sidebar can say there is something to clean without the user having
  // gone looking — which is the only reason the feature gets found at all.
  return { type: 'TREE', folders, tags, total, untagged, duplicates: duplicateCount(items) };
}

/**
 * One folder of the quick menu's folder view, and remember it until the vault locks (ARCHITECTURE
 * §19).
 *
 * `folderId` absent means the folder this session last showed. Whichever was asked for, a folder
 * that is not a live folder any more — deleted in the manager, or by a sync, since the popup drew
 * it — is answered with the top level: the popup asked for somewhere to look, and an error would
 * leave it nowhere. The breadcrumbs say which folder the answer is about, so the popup never has to
 * guess.
 *
 * Sorted the way the manager is, folders first, by the setting rather than by anything the popup
 * says: the quick menu has no sort control, and two lists of the same folder in two orders would
 * read as two different folders.
 */
export async function browse(folderId?: string): Promise<ViewResponse> {
  const generation = session.currentLockGeneration();
  const repo = await requireVault();
  const wanted = folderId ?? (await session.popupFolder()) ?? ROOT_ID;
  const item = wanted === ROOT_ID ? undefined : repo.getItem(wanted);
  const shown = item !== undefined && isFolder(item) && !isDeleted(item) ? item.id : ROOT_ID;

  const { sortBy } = await session.settings();
  const view = await listView({ folderId: shown, sort: sortBy });
  await session.rememberPopupFolder(shown, generation);
  return view;
}

/**
 * The main list: a folder's contents, a search, or the untagged filter.
 *
 * A search with free-text terms comes back ranked; anything else comes back in the requested sort
 * order. A filter-only query (`tag:dev` on its own) has no ranking to lose, so it is sorted like a
 * folder listing rather than left in whatever order the index happened to produce.
 */
export async function listView(options: ViewOptions = {}): Promise<ViewResponse> {
  const repo = await requireVault();
  await session.touch();
  const items = repo.items();
  const sort = options.sort ?? DEFAULT_SORT;
  const folderId = options.folderId ?? ROOT_ID;

  const query = options.query?.trim() ?? '';
  const parsed = parseQuery(query);
  const searching = query !== '' && !isEmptyQuery(parsed);
  const ranked = searching && parsed.terms.length > 0;

  let rows: VaultItem[];
  if (searching) {
    rows = repo
      .search(parsed, folderId === ROOT_ID ? {} : { folderId })
      .map((hit) => hit.item);
    if (!ranked) rows = sortItems(rows, sort);
  } else if (options.untagged === true) {
    rows = sortItems(
      [...items.values()].filter(
        (item) => !isDeleted(item) && isBookmark(item) && tagsOf(item).length === 0,
      ),
      sort,
    );
  } else {
    rows = sortItems(listChildren(items, folderId), sort, { foldersFirst: true });
  }

  const scoped = !searching && options.untagged !== true && folderId !== ROOT_ID;
  const toRow = rowBuilder(items);
  return {
    type: 'VIEW',
    items: rows.map(toRow),
    path: scoped ? crumbs(items, folderId) : [],
    terms: parsed.terms,
    ranked,
  };
}

/**
 * Every address saved more than once, with its copies (Phase 16).
 *
 * Read-only. Nothing here decides which copy to keep, marks one, or removes anything — the screen
 * proposes and the user disposes, and removal leaves through `DELETE_ITEMS` like every other bulk
 * delete, so it inherits the single `repo.apply`, the tombstones and the undo rather than growing
 * its own.
 *
 * Each row carries its folder path, which `listView` only ever computes once for the whole view.
 * Here it is per row and deliberately so: the folder is one of the few things that distinguishes
 * two copies of the same address, and a comparison screen that made the user click each copy to
 * find out where it lives would not be a comparison screen. `pathOf` walks to the root per row, so
 * the walk is memoised across the whole answer — a hundred copies in one deep folder is one walk.
 */
export async function duplicates(): Promise<DuplicatesResponse> {
  const repo = await requireVault();
  await session.touch();
  const items = repo.items();
  const toRow = rowBuilder(items);
  const path = crumbCache(items);

  const groups: DuplicateGroupView[] = duplicateGroups(items).map((group) => ({
    key: group.key,
    items: group.items.map((item) => ({ ...toRow(item), path: path(item.parentId) })),
  }));
  return { type: 'DUPLICATES', groups };
}

/** One item in full, for the detail pane. `null` for an unknown or deleted id. */
export async function getItem(id: string): Promise<ItemDetail | null> {
  const repo = await requireVault();
  await session.touch();
  const items = repo.items();
  const item = items.get(id);
  if (item === undefined || isDeleted(item)) return null;
  return {
    ...rowBuilder(items)(item),
    note: noteOf(item),
    path: crumbs(items, item.parentId),
  };
}

/* ------------------------------------------------------------------ writing */

export async function createFolder(title: string, parentId?: string): Promise<string> {
  const repo = await requireVault();
  const changed = await commit(repo, [
    {
      kind: 'add',
      input: { type: 'folder', title, ...(parentId === undefined ? {} : { parentId }) },
    },
  ]);
  const folder = changed[0];
  if (folder === undefined) {
    // `apply` returns the items it changed, and an `add` always changes exactly one. Failing here
    // beats answering with an id that names nothing.
    throw new Error('Adding a folder produced no folder.');
  }
  return folder.id;
}

/**
 * Edit one item's user-owned fields.
 *
 * A URL typed into the detail pane goes through the same allowlist as a URL arriving from a tab.
 * The edit box is a second way into the vault, and a `javascript:` bookmark that the add pipeline
 * refuses must not be reachable by saving it here instead.
 *
 * **Pointing a bookmark at a different address drops its preview.** The picture and the words came
 * from the page that used to be there; keeping them would leave a card describing something this
 * bookmark no longer opens, and no amount of re-capturing can dislodge them from the manager, which
 * cannot inject (§14.5). Cleared in the same batch as the edit, so it is one revision and one thing
 * for the merge to see; the bytes go afterwards, because losing them is a decoration and losing the
 * edit is not.
 */
export async function editItem(id: string, patch: ItemEdit): Promise<void> {
  const repo = await requireVault();
  const settings = await session.settings();
  const before = repo.getItem(id);
  const stored = before !== undefined && isBookmark(before) ? before.url : undefined;
  // The detail pane sends the address back with every save. The one stored is no address edit:
  // stripped or measured again, a note's save rewrote it and dropped its preview (§3.5, §14).
  const url =
    patch.url === undefined || normalizeUrl(patch.url) === stored
      ? undefined
      : vaultableUrl(patch.url, {
          stripTrackingParams: settings.stripTrackingParams,
          // An address already longer than the limit may stay, or get shorter (§3.5).
          ...(stored === undefined ? {} : { replacing: stored }),
        });

  const staleThumb =
    url !== undefined &&
    before !== undefined &&
    isBookmark(before) &&
    normalizeUrl(url) !== before.url &&
    (before.thumb !== undefined || before.og !== undefined);

  const next: ItemPatch = {
    ...(patch.title === undefined ? {} : { title: patch.title }),
    ...(url === undefined ? {} : { url }),
    ...(patch.note === undefined ? {} : { note: patch.note }),
    ...(patch.tags === undefined ? {} : { tags: patch.tags }),
    ...(staleThumb ? { thumb: null, og: null } : {}),
  };
  await commit(repo, [{ kind: 'update', id, patch: next }]);
  if (staleThumb) await forgetThumb(repo, id);
}

/**
 * Move a selection into a folder, optionally to a position. Rejected whole if any one of them
 * cannot go there.
 *
 * The chain is the subtle part. Each item lands after the one before it rather than all of them
 * after `afterId`, because `moveItem` inserts *immediately* after its anchor — so a shared anchor
 * would reverse the selection, and a five-bookmark drag would arrive upside down. Chaining keeps
 * the order they were displayed in, which is the order the person could see when they picked them up.
 *
 * `beforeId` becomes the `afterId` it means — whatever precedes it in key order, `null` when nothing
 * does — counted without the items being moved, which are about to stop being there.
 *
 * A move among items already in `parentId` that leaves it drawn as it was is not made, and counts 0
 * (ARCHITECTURE §5.1). `moveItem`'s own check compares keys, and the key minted for the same place
 * often differs from the one there: a deleted neighbour leaves a gap, and a subfolder's key can sit
 * among the bookmarks' where the folders-first listing never shows it. Those moves wrote a revision
 * and synced it, and the manager said "Moved." over a list that had not changed.
 */
export async function moveItems(
  ids: readonly string[],
  parentId: string,
  at: { readonly afterId?: string | null; readonly beforeId?: string } = {},
): Promise<number> {
  const repo = await requireVault();
  const items = repo.items();
  let anchor = at.afterId;
  if (at.beforeId !== undefined) {
    const moving = new Set(ids);
    const siblings = listChildren(items, parentId).filter((item) => !moving.has(item.id));
    const index = siblings.findIndex((item) => item.id === at.beforeId);
    if (index < 0) {
      throw new InvalidMutationError(`Item ${at.beforeId} is not a live child of ${parentId}.`);
    }
    anchor = siblings[index - 1]?.id ?? null;
  }
  const mutations: Mutation[] = ids.map((id) => {
    const mutation: Mutation =
      anchor === undefined ? { kind: 'move', id, parentId } : { kind: 'move', id, parentId, afterId: anchor };
    anchor = id;
    return mutation;
  });
  const drawn = (map: ItemMap): string =>
    sortItems(listChildren(map, parentId), 'manual', { foldersFirst: true })
      .map((item) => item.id)
      .join();
  const still =
    ids.every((id) => items.get(id)?.parentId === parentId) &&
    drawn(applyMutations(items, mutations, { now: 0, rev: 0 }).items) === drawn(items);
  return (await commit(repo, still ? [] : mutations)).length;
}

/** Delete a folder, either with everything in it or after lifting its children to its parent. */
export async function deleteFolder(id: string, mode: FolderDeleteMode): Promise<void> {
  const repo = await requireVault();
  await commit(repo, deleteFolderMutations(repo.items(), id, mode));
}

export async function tagItems(
  ids: readonly string[],
  changes: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
): Promise<number> {
  const repo = await requireVault();
  return (await commit(repo, tagMutations(repo.items(), ids, changes))).length;
}

/** Rename a tag on every bookmark that carries it. Returns how many changed. */
export async function renameTag(from: string, to: string): Promise<number> {
  const repo = await requireVault();
  return (await commit(repo, renameTagMutations(repo.items(), from, to))).length;
}

/** Take a tag off every bookmark that carries it. Returns how many changed. */
export async function deleteTag(tag: string): Promise<number> {
  const repo = await requireVault();
  return (await commit(repo, deleteTagMutations(repo.items(), tag))).length;
}

/* ------------------------------------------------------------------ tracking parameters */

/**
 * Bookmarks already in the vault whose URL would change if the tracking strip were applied to it.
 *
 * Turning the setting on only changes what happens to the *next* thing saved, and a vault built
 * before it was on keeps every `utm_source` it collected. The manager and the popup therefore offer
 * to clean what is already there — but only when there is something to clean, which is what this
 * counts.
 *
 * A URL the add pipeline would refuse today (an import from somewhere else, a scheme since removed
 * from the allowlist) is skipped rather than rewritten: this is a tidy-up, and it has no business
 * being the thing that discovers a bookmark is unopenable. Its length is the exception — the strip
 * only ever shortens, so an address saved before the limit is cleaned like any other (§3.5).
 */
function trackedCandidates(items: ItemMap): { readonly id: string; readonly url: string }[] {
  const candidates: { id: string; url: string }[] = [];
  for (const item of items.values()) {
    if (isDeleted(item) || !isBookmark(item)) continue;
    let cleaned: string;
    try {
      cleaned = vaultableUrl(item.url, { stripTrackingParams: true, replacing: item.url });
    } catch {
      continue;
    }
    if (cleaned !== item.url) candidates.push({ id: item.id, url: cleaned });
  }
  return candidates;
}

/** How many saved bookmarks carry a tracking parameter. Read-only; changes nothing. */
export async function countTracked(): Promise<number> {
  const repo = await requireVault();
  await session.touch();
  return trackedCandidates(repo.items()).length;
}

/**
 * Strip tracking parameters from every bookmark already saved. Returns how many changed.
 *
 * One batch, so it is one revision and one thing for the merge engine to carry — and so a vault of
 * five thousand bookmarks is not five thousand writes.
 *
 * Two bookmarks that differ only in their campaign parameters become two bookmarks with the same
 * URL. Nothing here deletes one of them: this operation was asked for as a clean-up of addresses,
 * and quietly removing a bookmark someone saved twice is a different, unasked-for decision.
 */
export async function stripTracked(): Promise<number> {
  const repo = await requireVault();
  const mutations: Mutation[] = trackedCandidates(repo.items()).map(({ id, url }) => ({
    kind: 'update',
    id,
    patch: { url },
  }));
  return (await commit(repo, mutations)).length;
}

/* ------------------------------------------------------------------ internals */

/**
 * Apply a batch, write it through, and tell the open UIs.
 *
 * Written through rather than left to the 300 ms coalescer: an MV3 service worker can be torn down
 * before the timer fires, and a change the user watched happen must not evaporate. The coalescer
 * still earns its keep for the repository's own internal bursts.
 */
async function commit(
  repo: VaultRepository,
  mutations: readonly Mutation[],
): Promise<readonly VaultItem[]> {
  if (mutations.length === 0) {
    await session.touch();
    return [];
  }
  const changed = await repo.apply(mutations);
  await repo.flush();
  await session.touch();
  if (changed.length > 0) {
    await broadcast({ type: 'VAULT_CHANGED' });
    scheduleSync();
  }
  return changed;
}

/**
 * A projection function for one item set. The note is deliberately not on it — see {@link ListRow}.
 *
 * A builder rather than a plain function because a folder row carries its descendant count, and
 * `countsByFolder` walks the whole vault: calling it per row would make rendering a folder listing
 * quadratic in the size of the vault. It is computed at most once per view, and not at all for a
 * view with no folders in it.
 */
function rowBuilder(items: ItemMap): (item: VaultItem) => ListRow {
  let counts: ReturnType<typeof countsByFolder> | null = null;
  return (item) => {
    const base = {
      id: item.id,
      type: item.type,
      parentId: item.parentId,
      title: item.title,
      tags: tagsOf(item),
      hasNote: noteOf(item) !== '',
      hasPreview: hasPreview(item),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
    if (!isBookmark(item)) {
      counts ??= countsByFolder(items);
      return { ...base, descendants: counts.get(item.id)?.descendants ?? 0 };
    }
    return {
      ...base,
      url: item.url,
      ...(item.openedAt === undefined ? {} : { openedAt: item.openedAt }),
      ...(item.openCount === undefined ? {} : { openCount: item.openCount }),
    };
  };
}

/** Ancestors from the top level down to and including `folderId`. Empty at the root. */
function crumbs(items: ItemMap, folderId: string): Crumb[] {
  if (folderId === ROOT_ID || !items.has(folderId)) return [];
  return pathOf(items, folderId).map((item) => ({ id: item.id, title: item.title }));
}

/** `crumbs`, memoised per folder — for the one caller that needs a path on every row. */
function crumbCache(items: ItemMap): (folderId: string) => Crumb[] {
  const cache = new Map<string, Crumb[]>();
  return (folderId) => {
    let path = cache.get(folderId);
    if (path === undefined) {
      path = crumbs(items, folderId);
      cache.set(folderId, path);
    }
    return path;
  };
}
