/**
 * A repaint of the manager leaves the keyboard where it was.
 *
 * The sidebar and the toolbar are rebuilt wholesale (`app.ts`), on the user's own navigation and on
 * every `VAULT_CHANGED` — an add from the toolbar menu, a sync, an edit in another window. A rebuilt
 * element is a new element, and the focus of a removed one goes to `<body>`: after → in the folder
 * tree the next ↓ went nowhere.
 *
 * Driven end to end — the real worker over `test/mocks/chrome.ts`, the real manager in jsdom —
 * because the defect was in the wiring between them: what is repainted, when, and from what.
 * `src/manager/**` is excluded from the coverage gates; this is here for the reason `dnd.test.ts` is.
 */

// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';

let mock: ChromeMock;
let seededLocal: Record<string, unknown>;
let seededSession: Record<string, unknown>;

async function startWorker(): Promise<void> {
  mock.terminateWorker();
  vi.resetModules();
  await import('../../../src/background/index.js');
}

async function send(message: unknown): Promise<Record<string, unknown>> {
  return (await mock.sendMessage(message)) as Record<string, unknown>;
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
  return response['id'] as string;
}

/** Wait for the manager to catch up: its repaints are a few worker round trips away. */
async function until(done: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 400; tries++) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Mount the real manager, the way `manager.ts` does once the vault is open. */
async function mount(): Promise<void> {
  document.body.replaceChildren();
  const root = document.createElement('div');
  const status = document.createElement('div');
  status.id = 'vm-status';
  document.body.append(root, status);
  const { mountManager } = await import('../../../src/manager/app.js');
  const { parseResponse } = await import('../../../src/shared/messages.js');
  const state = parseResponse(await send({ type: 'GET_STATE' }));
  if (state?.type !== 'STATE') throw new Error('no state');
  mountManager(root, state);
}

function key(target: Element, name: string, init: KeyboardEventInit = {}): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }));
}

function active(): HTMLElement {
  return document.activeElement as HTMLElement;
}

/* ------------------------------------------------------------------ harness */

beforeAll(async () => {
  mock = installChromeMock();
  await startWorker();
  await send({ type: 'CREATE_VAULT', password: PASSWORD });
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
  // Drain before tearing down, as `organize.test.ts` does: a coalesced write left in flight lands in
  // the next test's storage.
  const session = await import('../../../src/background/session.js');
  await (await session.currentRepository())?.flush();
  (await import('../../../src/sync/engine.js')).resetSync();
  document.body.replaceChildren();
  uninstallChromeMock();
});

afterAll(() => {
  uninstallChromeMock();
});

/* ------------------------------------------------------------------ the folder tree */

describe('the folder tree keeps the keyboard', () => {
  /** The treeitem whose own row is titled `title`. */
  function treeItem(title: string): HTMLElement | null {
    return (
      [...document.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(
        (item) => item.querySelector(':scope > .vm-tree-row .vm-tree-title')?.textContent === title,
      ) ?? null
    );
  }

  it('on → ← and Enter, each of which navigates and so rebuilds the tree', async () => {
    const recipes = await addFolder('Recipes');
    await addFolder('Cakes', recipes);
    await addFolder('Work');
    await mount();
    await until(() => treeItem('Recipes') !== null, 'the tree');

    // → on a closed folder opens it — and goes there, which repaints the whole sidebar.
    const before = treeItem('Recipes')!;
    before.focus();
    key(before, 'ArrowRight');
    await until(() => treeItem('Cakes') !== null, 'the folder to open');
    expect(before.isConnected).toBe(false);
    expect(active()).toBe(treeItem('Recipes'));

    // So the next key still lands in the tree.
    key(active(), 'ArrowDown');
    expect(active()).toBe(treeItem('Cakes'));
    key(active(), 'ArrowLeft');
    expect(active()).toBe(treeItem('Recipes'));

    // ← on an open folder closes it, and is a repaint too.
    key(active(), 'ArrowLeft');
    await until(() => treeItem('Cakes') === null, 'the folder to close');
    expect(active()).toBe(treeItem('Recipes'));

    key(active(), 'ArrowDown');
    expect(active()).toBe(treeItem('Work'));
    key(active(), 'Enter');
    await until(() => treeItem('Work')?.getAttribute('aria-selected') === 'true', 'the navigation');
    expect(active()).toBe(treeItem('Work'));
    // The folder the keyboard is on is the tree's one tab stop.
    expect(treeItem('Work')!.tabIndex).toBe(0);
    expect(treeItem('Recipes')!.tabIndex).toBe(-1);
  });

  it('through a change made somewhere else, on a folder that is not the open one', async () => {
    await addFolder('Recipes');
    await addFolder('Work');
    await mount();
    await until(() => treeItem('Recipes') !== null, 'the tree');
    treeItem('Recipes')!.focus();
    key(active(), 'ArrowDown');
    expect(active()).toBe(treeItem('Work'));

    // A bookmark saved from the toolbar menu: the counts change, so the sidebar is drawn again.
    const old = treeItem('Work')!;
    await addBookmark('https://example.com/standup', 'Stand-up');
    await until(() => !old.isConnected, 'the repaint');
    expect(active()).toBe(treeItem('Work'));
    expect(treeItem('Work')!.tabIndex).toBe(0);
  });
});

/* ------------------------------------------------------------------ the toolbar */

describe('the toolbar keeps the keyboard', () => {
  function action(label: string): HTMLButtonElement {
    const button = [...document.querySelectorAll<HTMLButtonElement>('.vm-actions button')].find(
      (candidate) => candidate.textContent === label,
    );
    if (button === undefined) throw new Error(`no ${label}`);
    return button;
  }

  it('on the button that was pressed, or on the list once that button has nothing left to do', async () => {
    await addBookmark('https://example.com/one', 'One');
    await addBookmark('https://example.com/two', 'Two');
    await mount();
    await until(() => document.querySelectorAll('[role="option"]').length === 2, 'the rows');

    const selectAll = action('actionSelectAll');
    selectAll.focus();
    selectAll.click();
    expect(selectAll.isConnected).toBe(false);
    expect(active()).toBe(action('actionSelectAll'));

    const clear = action('actionClearSelection');
    clear.focus();
    clear.click();
    // Nothing is selected, so "Clear selection" is disabled: the keyboard goes back to the list.
    expect(active().getAttribute('role')).toBe('listbox');
  });
});
