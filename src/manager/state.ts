/**
 * What the manager is currently looking at, and how it asks the service worker for it.
 *
 * The page holds no key and no vault: it holds *a screenful*, plus the folder tree and tag list
 * that make up the sidebar, and it throws all of it away when the tab closes. Every read is a
 * message; there is no client-side cache to go stale, because a second window editing the same
 * vault would be exactly the thing to make it go stale.
 *
 * Two rules the rest of `src/manager/` relies on:
 *
 * - **`refresh()` is the only way the data changes.** Anything that mutates the vault sends its
 *   message and then calls `refresh()`, so what is on screen is always what the worker just said —
 *   not what the UI predicted it would say.
 * - **A stale answer never lands.** Every fetch carries a token; a response whose token is no
 *   longer the latest is dropped. A slow search for `g` must not overwrite the results for `git`.
 */

import type {
  ErrorCode,
  ItemDetail,
  ListRow,
  TreeResponse,
  ViewResponse,
} from '../shared/messages.js';
import { DEFAULT_SORT, type SortKey } from '../vault/sort.js';
import { ROOT_ID } from '../vault/types.js';
import type { Edits } from './detail.js';
import { send } from './life.js';

/** Which of the sidebar's entries is active. */
export type Scope =
  /** A folder, or the whole vault when `folderId` is `ROOT_ID`. */
  | { readonly kind: 'folder'; readonly folderId: string }
  /** Bookmarks carrying no tags, anywhere in the vault. */
  | { readonly kind: 'untagged' };

/**
 * Everything the manager knows of the vault. One object, because a lock puts it back whole to
 * {@link initialState} (ARCHITECTURE §7.4): whatever else has to be remembered goes in here, and
 * not into a variable beside it.
 */
export interface ManagerState {
  scope: Scope;
  query: string;
  sort: SortKey;
  /** Selected row ids. Insertion-ordered, which is what makes "the last one clicked" meaningful. */
  selection: Set<string>;
  /** The keyboard cursor's row index, or `-1` when the list has no cursor yet. */
  cursor: number;
  /** The row a Shift+arrow range is measured from, by its id. Means nothing while not selected. */
  anchor: string | null;
  tree: TreeResponse | null;
  view: ViewResponse | null;
  detail: ItemDetail | null;
  /**
   * Bookmarks Chrome's history still holds a visit to (§12.6).
   *
   * Empty while the optional `history` permission is ungranted, which is indistinguishable from
   * "nothing is in history" on purpose: without the permission there is nothing we could truthfully
   * say, and a warning drawn on a guess is worse than no warning.
   */
  inHistory: ReadonlySet<string>;
  /** The scope and search `view` answers, or the ones put in their place by {@link relist}. */
  asked: string;
  /**
   * Selected rows that a change, whoever made it, took out of the list, until the detail pane shows
   * them again: what was typed for one of them is kept (`paintDetail`). Not the ones the user left.
   */
  readonly taken: Set<string>;
  /** What the detail pane on screen was drawn from. */
  drawn: string;
  /**
   * What was typed for a bookmark and not saved when a change took it out of the list, by its id,
   * until its pane is drawn again. In this page's memory only (ACCESSIBILITY §2.3).
   */
  readonly kept: Map<string, Edits>;
  /**
   * The ids the drag in flight is carrying.
   *
   * Held here rather than read back off the `DataTransfer`, because a drop target has to decide
   * whether it can accept during `dragover`, and `dataTransfer.getData` is deliberately unreadable
   * until the drop (`dnd.ts`). One drag at a time, so one field.
   */
  dragging: readonly string[];
  /** The last thing that went wrong, for the status line. */
  error: ErrorCode | null;
}

export function initialState(): ManagerState {
  return {
    scope: { kind: 'folder', folderId: ROOT_ID },
    query: '',
    sort: DEFAULT_SORT,
    selection: new Set(),
    cursor: -1,
    anchor: null,
    tree: null,
    view: null,
    detail: null,
    inHistory: new Set(),
    asked: '',
    taken: new Set(),
    drawn: '',
    kept: new Map(),
    dragging: [],
    error: null,
  };
}

export const EMPTY_VIEW: ViewResponse = {
  type: 'VIEW',
  items: [],
  path: [],
  terms: [],
  ranked: false,
};

export function rowsOf(state: ManagerState): readonly ListRow[] {
  return state.view?.items ?? [];
}

/** The row at the keyboard cursor, if there is one. */
export function cursorRow(state: ManagerState): ListRow | undefined {
  return state.cursor < 0 ? undefined : rowsOf(state)[state.cursor];
}

/**
 * Whether a *position* is a thing this view can show, and therefore whether it can be reordered
 * (Phase 12).
 *
 * Three conditions, and each one is a view in which a drop between two rows would rearrange
 * nothing anybody could see. Under a derived order the list re-sorts itself on the next reload; a
 * search or a tag filter draws from every folder at once, and `order` keys are unique only within
 * a parent; and "Untagged" is the same. The gesture is withdrawn rather than made a no-op, because
 * a drag that lands and changes nothing is indistinguishable from one that failed.
 */
export function canReorder(state: ManagerState): boolean {
  return state.sort === 'manual' && state.query.trim() === '' && state.scope.kind === 'folder';
}

/** The folder a reorder happens inside — the scope, which `canReorder` has already vouched for. */
export function reorderParent(state: ManagerState): string | null {
  return canReorder(state) && state.scope.kind === 'folder' ? state.scope.folderId : null;
}

/**
 * Where a block of `type` rows lands when it is put at `gap`, between rows `gap - 1` and `gap` —
 * said the way `MOVE_ITEMS` takes it, or `null` when nothing of its kind is left but the block.
 *
 * A folder listing draws its subfolders first whatever their order keys say, and the two kinds
 * share one key order, so the row drawn above the first bookmark is a folder whose key can be
 * anywhere among the bookmarks'. Naming a position by the row above made the first bookmark slot
 * "after the last folder" — a place nobody could see. So a position is named by a row of the
 * block's **own kind**: before the next one, or, at the end of its kind, after the last one
 * (ARCHITECTURE §5.1). Rows that are moving are skipped: a position named by a row that is about
 * to move is no position.
 */
export function placeAt(
  rows: readonly ListRow[],
  gap: number,
  type: ListRow['type'],
  moving: ReadonlySet<string>,
): { readonly beforeId: string } | { readonly afterId: string } | null {
  const fits = (row: ListRow): boolean => row.type === type && !moving.has(row.id);
  const next = rows.slice(gap).find(fits);
  if (next !== undefined) return { beforeId: next.id };
  const previous = rows.slice(0, gap).findLast(fits);
  return previous === undefined ? null : { afterId: previous.id };
}

/** The one selected row, or `undefined` when zero or many are selected. */
export function soleSelection(state: ManagerState): ListRow | undefined {
  if (state.selection.size !== 1) return undefined;
  const [id] = state.selection;
  return rowsOf(state).find((row) => row.id === id);
}

/**
 * Re-read everything the current screen shows.
 *
 * The tree and the view are two requests rather than one because they change at different rates:
 * typing in the search box refetches the view on every settled keystroke, and the sidebar has no
 * reason to move while that happens. `refreshView` is the hot path; this is the cold one.
 */
export async function refreshAll(state: ManagerState): Promise<void> {
  await Promise.all([refreshTree(state), refreshView(state)]);
}

export async function refreshTree(state: ManagerState): Promise<void> {
  const response = await send({ type: 'GET_TREE' });
  if (response.type === 'ERROR') {
    state.error = response.code;
    state.tree = null;
    return;
  }
  state.tree = response;
}

/** What the list is of. */
function question(state: ManagerState): string {
  return JSON.stringify([state.scope, state.query.trim()]);
}

/**
 * List something else, because a change has left nothing to list here: the folder or the tag is
 * gone. A selected row that is not in that list was taken by the change; the user did not leave it.
 */
export function relist(
  state: ManagerState,
  to: Partial<Pick<ManagerState, 'scope' | 'query'>>,
): void {
  Object.assign(state, to);
  state.asked = question(state);
}

/**
 * The token guarding against an out-of-order answer.
 *
 * Module scope rather than state, because it guards the *transport* and there is exactly one
 * manager page per tab. Two fetches in flight is normal — the user is typing — and only the last
 * one started may write to the state.
 */
let latestView = 0;

export async function refreshView(state: ManagerState): Promise<void> {
  const token = ++latestView;
  const query = state.query.trim();
  const asked = question(state);
  const response = await send({
    type: 'LIST_VIEW',
    sort: state.sort,
    ...(query === '' ? {} : { query }),
    ...(state.scope.kind === 'untagged'
      ? { untagged: true }
      : state.scope.folderId === ROOT_ID
        ? {}
        : { folderId: state.scope.folderId }),
  });
  if (token !== latestView) return;

  if (response.type === 'ERROR') {
    state.error = response.code;
    state.view = EMPTY_VIEW;
    return;
  }
  state.error = null;
  state.view = response;

  // A row missing from the answer to another question was left behind by the user's own search; from
  // the answer to the same one, a change took it, announced or not: the vault answers with what a
  // sync merged a little before the sync says so.
  const taking = asked === state.asked;
  state.asked = asked;

  // A selection survives a re-render only as far as the rows do. Keeping ids that are no longer on
  // screen would let a bulk delete reach bookmarks the user can no longer see.
  const present = new Set(response.items.map((row) => row.id));
  for (const id of state.selection) {
    if (present.has(id)) continue;
    state.selection.delete(id);
    if (taking) state.taken.add(id);
  }
  if (state.cursor >= response.items.length) state.cursor = response.items.length - 1;
}

/**
 * Ask which bookmarks are still in Chrome's history.
 *
 * Deliberately **not** part of `refreshAll`. It costs a search per vaulted domain, so it is asked
 * when the manager opens and after the things that can change the answer — never on the path of a
 * keystroke, a scroll or a selection. A failure leaves the previous answer alone rather than
 * clearing it: a temporary refusal is not evidence that nothing is in history.
 */
export async function refreshHistoryPresence(state: ManagerState): Promise<void> {
  const response = await send({ type: 'HISTORY_PRESENCE' });
  if (response.type === 'ERROR') return;
  state.inHistory = new Set(response.ids);
}

/** Load the detail pane for the single selected row, or clear it. */
export async function refreshDetail(state: ManagerState): Promise<void> {
  const sole = soleSelection(state);
  if (sole === undefined) {
    state.detail = null;
    return;
  }
  const response = await send({ type: 'GET_ITEM', id: sole.id });
  // Only write it back if the selection has not moved on while the round trip was in flight.
  if (response.type === 'ERROR' || soleSelection(state)?.id !== sole.id) return;
  state.detail = response.item;
  // Deleted since the list was answered: the announcement is on its way, and the pane empties now.
  if (response.item === null) state.taken.add(sole.id);
}
