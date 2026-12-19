/**
 * The sidebar: where you are in the vault, and the two ways of getting somewhere else.
 *
 * It is navigation, plus **one** editing affordance per row: a pencil that opens the panel where
 * that folder or tag is renamed or thrown away. Through Phase 12 the tree had none, on the grounds
 * that a folder's properties live in the detail pane and one place is easier to learn than two —
 * but the tag list has carried a pencil since Phase 6, and a folder tree that could only be renamed
 * by first finding the folder *as a row in the list* is a trip that only makes sense to whoever
 * built it. So both rows now carry the same glyph and open the same shape of panel.
 *
 * That costs one thing, and it is paid for below: a `treeitem` takes its accessible name from all of
 * its descendant text, so a button inside the row would otherwise append its label to the folder's
 * name. Every treeitem therefore carries an explicit `aria-label` (`navFolderLabel`), which is also
 * why the count keeps being announced.
 *
 * The folder tree is a real ARIA tree — `aria-expanded`, `aria-level`, `aria-selected`, and a
 * roving tabindex so it is one tab stop rather than one per folder. The tag list is a plain list of
 * buttons, because a tag is a saved search rather than a place.
 *
 * **There are no user-defined saved filters.** PLAN §9 lists them, and the honest reason they are
 * not here is INV-6: a saved filter is a query string, a query string is a phrase the user chose
 * out of their own bookmarks, and the only place to persist one is `vm.settings`, which is
 * plaintext by design. The two built-in filters below need nothing persisted.
 */

import { h, msg, on, render } from '../ui/dom.js';
import { plural } from '../ui/plural.js';
import type { FolderNode, TagCount, TreeResponse } from '../shared/messages.js';
import { ROOT_ID } from '../vault/types.js';
import { dropZone, startItemDrag } from './dnd.js';
import type { Scope } from './state.js';

export interface SidebarDeps {
  readonly tree: TreeResponse | null;
  readonly scope: Scope;
  readonly query: string;
  readonly goTo: (scope: Scope) => void;
  /**
   * Draw the sidebar again: a folder was opened or closed, and nothing else changed.
   *
   * Not {@link goTo} with the folder already open, which is what it was: that is a navigation, and
   * navigating drops the selection, the search and what is typed in the detail pane.
   */
  readonly repaint: () => void;
  readonly searchFor: (query: string) => void;
  readonly newFolder: () => void;
  /** The pencil beside a tag: rename it everywhere, or take it off everything. */
  readonly editTag: (tag: string) => void;
  /**
   * Open the duplicates screen (Phase 16).
   *
   * Not a {@link Scope}, though it sits with the two that are: the answer is groups of copies to
   * compare, and the list column has one row per bookmark and nowhere to put a group. The entry
   * lives here anyway because "is anything saved twice?" is a question about the whole vault, and
   * this is where the other two of those are asked.
   */
  readonly openDuplicates: () => void;
  /** The pencil beside a folder: rename it, or delete it and answer for its contents. */
  readonly editFolder: (folder: FolderNode) => void;
  /** Whether the drag in flight may land in this folder. `ROOT_ID` is the top level. */
  readonly acceptsDrop: (folderId: string) => boolean;
  /**
   * Put the drag in flight into `folderId`.
   *
   * The tree's only drop. It is drawn A–Z at every level whatever the list is sorted by
   * (`buildTree`), so a place *beside* a folder is one it could never show — a drop between two rows
   * and Alt+Up/Down here once moved the folder's order key while the tree stayed exactly as it was.
   * A folder's place among its siblings is set in the list, under "My own order" (ARCHITECTURE §5.1).
   */
  readonly onDropInFolder: (folderId: string) => void;
  /** A folder has started being dragged. Returns the ids the drag carries, or none to refuse it. */
  readonly onDragFolder: (folderId: string) => readonly string[];
  /** Delete the folder, having asked what happens to what is inside it. */
  readonly deleteFolder: (folder: FolderNode) => void;
}

interface TreeNode extends FolderNode {
  readonly children: TreeNode[];
}

/** Folders that are open. Module scope so a re-render does not collapse the tree under the user. */
const expanded = new Set<string>();

export function sidebar(deps: SidebarDeps): HTMLElement {
  const nav = h('nav', { class: 'vm-sidebar', 'aria-label': msg('navSidebarLabel') });
  const tree = deps.tree;

  const scopeIsAll = deps.scope.kind === 'folder' && deps.scope.folderId === ROOT_ID;

  // The top level is a drop target too: without it, a bookmark that went into a folder by drag
  // could only come back out through the *Move to…* dialog.
  const allBookmarks = navButton(
    msg('navAllBookmarks'),
    tree?.total,
    scopeIsAll && deps.query === '',
    () => {
      deps.goTo({ kind: 'folder', folderId: ROOT_ID });
    },
  );
  dropZone(allBookmarks, {
    accepts: () => deps.acceptsDrop(ROOT_ID),
    onDrop: () => {
      deps.onDropInFolder(ROOT_ID);
    },
  });

  render(
    nav,
    h(
      'ul',
      { class: 'vm-nav-list' },
      h('li', null, allBookmarks),
      h(
        'li',
        null,
        navButton(msg('navUntagged'), tree?.untagged, deps.scope.kind === 'untagged', () => {
          deps.goTo({ kind: 'untagged' });
        }),
      ),
      // Shown with its count even when the count is zero, like the two above it. A row that
      // appeared only when there was something to clean would be one nobody could go and check,
      // and "no address is saved twice" is an answer worth being able to ask for.
      h(
        'li',
        null,
        navButton(msg('navDuplicates'), tree?.duplicates, false, deps.openDuplicates),
      ),
    ),

    h(
      'div',
      { class: 'vm-nav-section' },
      h('h2', { class: 'vm-nav-heading' }, msg('navFolders')),
      h(
        'button',
        {
          type: 'button',
          class: 'vm-button vm-button--quiet vm-button--inline',
          onclick: deps.newFolder,
        },
        msg('navNewFolder'),
      ),
    ),
    folderTree(deps, tree?.folders ?? []),

    h(
      'div',
      { class: 'vm-nav-section' },
      h('h2', { class: 'vm-nav-heading' }, msg('navTags')),
    ),
    tagList(deps, tree?.tags ?? []),
  );

  return nav;
}

/* ------------------------------------------------------------------ folders */

function folderTree(deps: SidebarDeps, folders: readonly FolderNode[]): HTMLElement {
  if (folders.length === 0) {
    return h('p', { class: 'vm-nav-empty vm-small vm-muted' }, msg('navNoFolders'));
  }

  const roots = buildTree(folders);
  const selectedId = deps.scope.kind === 'folder' ? deps.scope.folderId : null;

  // The tree's keyboard handler is delegated to the root — a listener per folder would be one per
  // row of a tree that is rebuilt on every navigation — so the row it fires on is a DOM element, and
  // Delete needs the folder behind it. This is that lookup.
  const byId = new Map(folders.map((folder) => [folder.id, folder]));

  const build = (nodes: readonly TreeNode[], level: number): HTMLElement =>
    h(
      'ul',
      level === 1 ? { class: 'vm-tree', role: 'tree' } : { role: 'group' },
      ...nodes.map((node) => treeItem(deps, node, level, selectedId, build)),
    );

  const root = build(roots, 1);

  // Roving tabindex: the tree is one tab stop, not one per folder. The open folder owns the stop —
  // but it may be inside a collapsed ancestor and so not rendered at all, in which case the first
  // folder on screen takes it. Decided from the DOM because that is what "on screen" means here.
  const rendered = [...root.querySelectorAll<HTMLElement>('[role="treeitem"]')];
  if (!rendered.some((item) => item.tabIndex === 0)) rendered[0]?.setAttribute('tabindex', '0');

  // Then the stop follows the focus, however it got there: an arrow key, a click, or a repaint
  // putting it back on a folder that is not the open one (`renderKeepingFocus`).
  on(root, 'focusin', (event: FocusEvent) => {
    const focused = (event.target as HTMLElement).closest<HTMLElement>('[role="treeitem"]');
    if (focused === null) return;
    for (const item of root.querySelectorAll<HTMLElement>('[role="treeitem"]')) item.tabIndex = -1;
    focused.tabIndex = 0;
  });
  on(root, 'keydown', (event: KeyboardEvent) => {
    onTreeKeydown(event, deps, byId);
  });
  return root;
}

function treeItem(
  deps: SidebarDeps,
  node: TreeNode,
  level: number,
  selectedId: string | null,
  build: (nodes: readonly TreeNode[], level: number) => HTMLElement,
): HTMLElement {
  const hasChildren = node.children.length > 0;
  const open = expanded.has(node.id);
  const selected = node.id === selectedId;

  /*
   * The twisty is a mouse affordance and nothing else, and both attributes here say so.
   *
   * `aria-hidden` because a treeitem's accessible name is all of its descendant text, so the glyph
   * was being read out — "▸ Recipes 12" — while `aria-expanded` on the row already carries the same
   * fact properly. `title` because with the glyph hidden there is otherwise nothing at all to tell
   * a mouse user what the arrow beside a folder does; the keyboard has the arrow keys, which the
   * tree has answered since Phase 6.
   */
  const twisty = hasChildren
    ? h(
        'span',
        {
          class: 'vm-twisty',
          role: 'presentation',
          'aria-hidden': 'true',
          title: msg(open ? 'navCollapse' : 'navExpand', [node.title]),
          onclick: (event: Event) => {
            // The row navigates; the twisty only opens. Without this the two fight over one click.
            event.stopPropagation();
            toggle(node.id);
            deps.repaint();
          },
        },
        open ? '▾' : '▸',
      )
    : h('span', { class: 'vm-twisty vm-twisty--leaf', role: 'presentation', 'aria-hidden': 'true' });

  // The row is the draggable thing, not the `li`: an `li` that has been opened contains the `ul` of
  // its children, so a draggable `li` would let a grab anywhere in an expanded subtree start a drag
  // of the ancestor — including on a child row, which has its own drag to start.
  /*
   * The pencil, matching the one the tag rows have carried since Phase 6.
   *
   * `draggable="false"` because the row around it is draggable and a press that begins on a button
   * would otherwise start dragging the folder instead of pressing it. `stopPropagation` because the
   * `li` navigates on click, and opening a rename panel is not also a request to go there.
   *
   * **`tabindex="-1"` is load-bearing.** The tree is one tab stop, not one per folder — that is what
   * the roving tabindex above is for — and a button with the default `0` would put every folder's
   * pencil in the tab ring, so crossing the sidebar of a vault with thirty folders would take thirty
   * presses. The keyboard reaches this through **F2** on the focused folder instead, which is the
   * key the tree pattern uses for renaming and is handled in `onTreeKeydown`.
   */
  const edit = h(
    'button',
    {
      type: 'button',
      class: 'vm-icon-button vm-tree-edit',
      draggable: 'false',
      tabindex: -1,
      'aria-label': msg('folderEditAction', [node.title]),
      title: msg('folderEditAction', [node.title]),
      onclick: (event: Event) => {
        event.stopPropagation();
        deps.editFolder(node);
      },
    },
    '✎',
  );

  const row = h(
    'span',
    // The string, not `true`: `h` renders a boolean attribute as `draggable=""`, which is not one of
    // the enumerated attribute's two valid values and leaves a `span` at its default of not
    // draggable at all. The list's rows spell it the same way, for the same reason.
    { class: 'vm-tree-row', draggable: 'true' },
    twisty,
    // The whole name for the pointer, where the column cuts it: the tag rows have a tooltip too.
    h('span', { class: 'vm-tree-title', title: node.title }, node.title),
    // A space for the text, not the layout: whitespace between flex items is not rendered, but
    // without it the row's text reads "Kitchen2", which no accessible name can contain.
    ' ',
    h('span', { class: 'vm-count vm-small vm-muted' }, String(node.descendants)),
    edit,
  );

  on(row, 'dragstart', (event: DragEvent) => {
    // `preventDefault` on a refusal, because the default action of `dragstart` is to *start* the
    // drag: returning without it would begin a drag carrying no payload, which every drop target
    // would then decline for the wrong reason.
    if (!startItemDrag(event, deps.onDragFolder(node.id))) event.preventDefault();
  });

  const item = h(
    'li',
    {
      class: `vm-tree-item${selected ? ' is-current' : ''}`,
      role: 'treeitem',
      // Explicit, so the pencil's own label does not become part of the folder's name. See the note
      // at the top of this file; the count is in the label because it used to be in the name.
      // Name, comma, numeral — the visible text word for word (see `countedLabel`).
      'aria-label': countedLabel(node.title, node.descendants),
      'aria-level': level,
      'aria-selected': selected ? 'true' : 'false',
      tabindex: selected ? 0 : -1,
      ...(hasChildren ? { 'aria-expanded': open ? 'true' : 'false' } : {}),
      // The folder's id: what the keyboard handler acts on, and what a repaint finds the focused
      // row by — its label carries the count, which the change being drawn may have moved.
      'data-key': node.id,
      onclick: (event: Event) => {
        event.stopPropagation();
        deps.goTo({ kind: 'folder', folderId: node.id });
      },
    },
    row,
  );

  /*
   * The zone is on the row, not the `li`, for the reason the drag handle is: an open folder's `li`
   * contains its children's rows. A child that refuses the drag — the folder being dragged, or one
   * inside it — would otherwise pass the refusal up to its parent's `li`, which accepts, and the
   * drop would move the folder into the place it already is.
   */
  dropZone(row, {
    accepts: () => deps.acceptsDrop(node.id),
    onDrop: () => {
      deps.onDropInFolder(node.id);
    },
  });

  if (hasChildren && open) item.append(build(node.children, level + 1));
  return item;
}

function toggle(id: string): void {
  if (expanded.has(id)) expanded.delete(id);
  else expanded.add(id);
}

/**
 * Arrow-key navigation, as the tree pattern prescribes — plus Delete.
 *
 * Right opens a closed folder and steps into an open one; Left closes an open folder and steps out
 * of a closed one. Neither goes to the folder, so the list and the detail pane stay as they are. Up
 * and Down walk the items that are actually visible, which is what `querySelectorAll` over the
 * rendered tree gives us for free — a collapsed subtree is not in the DOM, so it cannot be stepped
 * onto.
 *
 * **Delete acts on the focused folder, not on the current one.** They are usually the same, because
 * arrowing onto a folder does not navigate into it and clicking one does both — but "the folder the
 * keyboard is on" is the only reading that is true in every case, and a Delete key that acted on
 * something other than the row under the focus ring would be the worst possible kind of wrong. It
 * goes through the same question as the detail pane's button (`app.ts`), so what happens to the
 * contents is still asked rather than assumed.
 */
function onTreeKeydown(
  event: KeyboardEvent,
  deps: SidebarDeps,
  byId: ReadonlyMap<string, FolderNode>,
): void {
  const current = (event.target as HTMLElement | null)?.closest<HTMLElement>('[role="treeitem"]');
  const root = event.currentTarget as HTMLElement;
  if (current === null || current === undefined) return;

  const visible = [...root.querySelectorAll<HTMLElement>('[role="treeitem"]')];
  const index = visible.indexOf(current);
  const isOpen = current.getAttribute('aria-expanded') === 'true';
  const hasChildren = current.hasAttribute('aria-expanded');
  const id = current.dataset['key'];

  // The roving stop moves with the focus (`focusin`, above).
  const focusAt = (next: number): void => {
    visible[Math.max(0, Math.min(visible.length - 1, next))]?.focus();
  };

  switch (event.key) {
    case 'ArrowDown':
      focusAt(index + 1);
      break;
    case 'ArrowUp':
      focusAt(index - 1);
      break;
    case 'Home':
      focusAt(0);
      break;
    case 'End':
      focusAt(visible.length - 1);
      break;
    case 'ArrowRight':
      if (hasChildren && !isOpen && id !== undefined) {
        toggle(id);
        deps.repaint();
      } else if (isOpen) focusAt(index + 1);
      break;
    case 'ArrowLeft':
      if (isOpen && id !== undefined) {
        toggle(id);
        deps.repaint();
      } else {
        const level = Number(current.getAttribute('aria-level'));
        for (let back = index - 1; back >= 0; back--) {
          if (Number(visible[back]?.getAttribute('aria-level')) < level) {
            focusAt(back);
            break;
          }
        }
      }
      break;
    case 'Enter':
    case ' ':
      current.click();
      break;
    case 'F2': {
      // The pencil's keyboard equivalent, and F2 because that is the key the tree pattern already
      // spends on renaming. The panel behind it holds the delete too, so a mouse and a keyboard
      // reach the same two answers.
      const folder = id === undefined ? undefined : byId.get(id);
      if (folder === undefined) return;
      deps.editFolder(folder);
      break;
    }
    case 'Delete':
    case 'Backspace': {
      const folder = id === undefined ? undefined : byId.get(id);
      if (folder === undefined) return;
      deps.deleteFolder(folder);
      break;
    }
    default:
      return;
  }
  event.preventDefault();
}

/** Flat list → nesting. A folder whose parent is missing is shown at the top rather than lost. */
function buildTree(folders: readonly FolderNode[]): TreeNode[] {
  const nodes = new Map<string, TreeNode>();
  for (const folder of folders) nodes.set(folder.id, { ...folder, children: [] });

  const roots: TreeNode[] = [];
  for (const node of nodes.values()) {
    const parent = nodes.get(node.parentId);
    if (parent === undefined || parent === node) roots.push(node);
    else parent.children.push(node);
  }

  const byTitle = (a: TreeNode, b: TreeNode): number =>
    a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true }) ||
    (a.id < b.id ? -1 : 1);
  const sortDeep = (list: TreeNode[]): void => {
    list.sort(byTitle);
    for (const node of list) sortDeep(node.children);
  };
  sortDeep(roots);
  return roots;
}

/**
 * The accessible name of a row that shows a name and a count: "Kitchen, 2 bookmarks".
 *
 * It has to **contain what is on screen** — the name, then the numeral — or speech control cannot
 * reach the row by what it says (WCAG 2.5.3, axe's `label-content-name-mismatch`). That is why the
 * count stays a numeral in every plural form and only a comma sits between the two: "Kitchen (2)"
 * failed once axe 4.14 began reading a parenthesis as an aside, and "Show bookmarks tagged dinner"
 * never said "1" at all. The words after the number are what "(2)" left ambiguous: a folder called
 * "Kitchen 2" holding five bookmarks read "Kitchen 2 (5)".
 */
function countedLabel(name: string, count: number): string {
  return plural('navCountedLabel', count, [name, String(count)]);
}

/* ------------------------------------------------------------------ tags */

function tagList(deps: SidebarDeps, tags: readonly TagCount[]): HTMLElement {
  if (tags.length === 0) {
    return h('p', { class: 'vm-nav-empty vm-small vm-muted' }, msg('navNoTags'));
  }
  return h(
    'ul',
    { class: 'vm-tag-list' },
    ...tags.map((entry) =>
      h(
        'li',
        { class: 'vm-tag-row' },
        h(
          'button',
          {
            type: 'button',
            class: `vm-tag${deps.query === tagQuery(entry.tag) ? ' is-current' : ''}`,
            // The name is what the button shows; what pressing it does rides as the description,
            // which a screen reader reads after the name and a pointer gets as a tooltip.
            'aria-label': countedLabel(entry.tag, entry.count),
            title: msg('tagFilterBy', [entry.tag]),
            onclick: () => {
              deps.searchFor(tagQuery(entry.tag));
            },
          },
          h('span', { class: 'vm-tag-name' }, entry.tag),
          ' ', // see the folder row: "dinner 1", not "dinner1"
          h('span', { class: 'vm-count vm-small vm-muted' }, String(entry.count)),
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'vm-icon-button',
            'aria-label': msg('tagEditAction', [entry.tag]),
            title: msg('tagEditAction', [entry.tag]),
            onclick: () => {
              deps.editTag(entry.tag);
            },
          },
          '✎',
        ),
      ),
    ),
  );
}

/**
 * A tag filter, quoted the way the query grammar needs it.
 *
 * `parseQuery` splits on whitespace, so a tag with a space in it cannot be expressed as a `tag:`
 * filter at all. Rather than produce a query that silently means something else, a multi-word tag
 * is searched for as free text — which finds it, because tags are an indexed field.
 */
export function tagQuery(tag: string): string {
  return tag.includes(' ') ? tag : `tag:${tag}`;
}

function navButton(
  label: string,
  count: number | undefined,
  current: boolean,
  onClick: () => void,
): HTMLElement {
  return h(
    'button',
    {
      type: 'button',
      class: `vm-nav-button${current ? ' is-current' : ''}`,
      'aria-current': current ? 'true' : false,
      // The label without the count, which is how a repaint finds this button again.
      'data-key': label,
      onclick: onClick,
    },
    h('span', null, label),
    count === undefined
      ? null
      : h('span', { class: 'vm-count vm-small vm-muted' }, String(count)),
  );
}
