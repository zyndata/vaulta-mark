/**
 * The sidebar's folder tree takes a dragged folder *into* a folder, and offers no position.
 *
 * The tree is drawn A–Z at every level (`buildTree`), so a line between two of its folders is a
 * place it can never show. It used to offer one anyway — a band at the top and bottom of every row,
 * and Alt+↑/↓ on the focused folder — and both moved the folder's order key while the tree stayed
 * exactly as it was (ARCHITECTURE §5.1). These pin what replaced them: the whole row means "into",
 * and Alt+arrow is no command here.
 *
 * `src/manager/**` is excluded from the coverage gates; this file is here for the reason
 * `dnd.test.ts` is — the decision is in the DOM wiring, and a pointer test would have to hit it by
 * pixel.
 */

// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';
import { DRAG_TYPE } from '../../../src/manager/dnd.js';
import { sidebar, type SidebarDeps } from '../../../src/manager/sidebar.js';
import type { FolderNode } from '../../../src/shared/messages.js';
import { ROOT_ID } from '../../../src/vault/types.js';

const ROW_TOP = 100;
const ROW_HEIGHT = 30;

function folder(id: string, title: string): FolderNode {
  return { id, parentId: ROOT_ID, title, direct: 0, descendants: 0 };
}

function mount(overrides: Partial<SidebarDeps> = {}): HTMLElement {
  const deps: SidebarDeps = {
    tree: {
      type: 'TREE',
      // Map order is not A–Z on purpose: the tree's own order is the one asserted on.
      folders: [folder('w', 'Work'), folder('b', 'Banking'), folder('r', 'Recipes')],
      tags: [],
      total: 0,
      untagged: 0,
      duplicates: 0,
    },
    scope: { kind: 'folder', folderId: ROOT_ID },
    query: '',
    goTo: () => undefined,
    repaint: () => undefined,
    searchFor: () => undefined,
    newFolder: () => undefined,
    editTag: () => undefined,
    openDuplicates: () => undefined,
    editFolder: () => undefined,
    acceptsDrop: () => true,
    onDropInFolder: () => undefined,
    onDragFolder: () => [],
    deleteFolder: () => undefined,
    ...overrides,
  };
  const nav = sidebar(deps);
  document.body.append(nav);
  return nav;
}

/** The folder whose own row carries `title`. */
function rowOf(nav: HTMLElement, title: string): HTMLElement {
  const row = [...nav.querySelectorAll<HTMLElement>('.vm-tree-row')].find(
    (candidate) => candidate.querySelector('.vm-tree-title')?.textContent === title,
  );
  if (row === undefined) throw new Error(`no row for ${title}`);
  return row;
}

/** A drag event from one of our own drags, at `fraction` of the way down a row. */
function dragEvent(type: string, fraction: number): DragEvent {
  const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
  Object.defineProperty(event, 'clientY', { value: ROW_TOP + fraction * ROW_HEIGHT });
  Object.defineProperty(event, 'dataTransfer', {
    value: { types: [DRAG_TYPE], dropEffect: 'none' },
  });
  return event;
}

beforeEach(() => {
  installChromeMock();
  // jsdom lays nothing out. Every element is given the same row-sized box, which is what the bands
  // the tree used to read were computed from.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    top: ROW_TOP,
    height: ROW_HEIGHT,
    bottom: ROW_TOP + ROW_HEIGHT,
    left: 0,
    right: 200,
    width: 200,
    x: 0,
    y: ROW_TOP,
    toJSON: () => ({}),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
  uninstallChromeMock();
});

it('draws every level A–Z, whatever order the folders arrive in', () => {
  const nav = mount();
  const titles = [...nav.querySelectorAll('.vm-tree-title')].map((title) => title.textContent);
  expect(titles).toEqual(['Banking', 'Recipes', 'Work']);
});

it('has each folder’s whole name for the pointer, the column cuts long ones', () => {
  const titles = [...mount().querySelectorAll<HTMLElement>('.vm-tree-title')];
  expect(titles.map((title) => title.title)).toEqual(['Banking', 'Recipes', 'Work']);
});

it('takes a drop on the top or bottom edge of a folder row into that folder', () => {
  const into: string[] = [];
  const nav = mount({ onDropInFolder: (id) => into.push(id) });

  for (const fraction of [0.05, 0.5, 0.95]) {
    const row = rowOf(nav, 'Banking');
    row.dispatchEvent(dragEvent('dragover', fraction));
    // The container outline, never an insertion line: there is no "between" in this tree.
    expect(nav.querySelector('.is-drop-before, .is-drop-after')).toBeNull();
    row.dispatchEvent(dragEvent('drop', fraction));
  }
  expect(into).toEqual(['b', 'b', 'b']);
});

it('refuses a drop on a folder that cannot take it, rather than handing it to the one around it', () => {
  // A folder dragged over itself or its own subtree. Nested rows sit inside their parent's item,
  // so a refusal that bubbled would reach the parent and move the folder into where it already is.
  const into: string[] = [];
  const deps: Partial<SidebarDeps> = {
    tree: {
      type: 'TREE',
      folders: [folder('p', 'Parent'), { ...folder('c', 'Child'), parentId: 'p' }],
      tags: [],
      total: 0,
      untagged: 0,
      duplicates: 0,
    },
    acceptsDrop: (id) => id !== 'c',
    onDropInFolder: (id) => into.push(id),
  };
  // The twisty opens the parent and asks the page to repaint; the repaint is a new mount.
  const closed = mount(deps);
  closed.querySelector<HTMLElement>('.vm-twisty')?.click();
  closed.remove();
  const child = rowOf(mount(deps), 'Child');
  const over = dragEvent('dragover', 0.5);
  child.dispatchEvent(over);
  expect(over.defaultPrevented).toBe(false);
  child.dispatchEvent(dragEvent('drop', 0.5));
  expect(into).toEqual([]);
});

it('treats Alt+↑ as no command: nothing is moved, and the focus steps up as with ↑ alone', () => {
  const nav = mount();
  const items = [...nav.querySelectorAll<HTMLElement>('[role="treeitem"]')];
  const recipes = items[1];
  recipes?.focus();
  recipes?.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }),
  );
  expect(document.activeElement).toBe(items[0]);
});
