/**
 * A repaint of the manager leaves the keyboard, and what is being typed, where they were.
 *
 * The sidebar, the toolbar and the detail pane are rebuilt wholesale (`app.ts`), on the user's own
 * navigation and on every `VAULT_CHANGED` — an add from the toolbar menu, a sync, an edit in another
 * window. A rebuilt element is a new element, and the focus of a removed one goes to `<body>`: after
 * → in the folder tree the next ↓ went nowhere. And the detail pane was refilled from the vault
 * over a note half-typed into it, which Save then wrote back as it had been.
 *
 * Driven end to end — the real worker over `test/mocks/chrome.ts`, the real manager in jsdom —
 * because the defects were in the wiring between them: what is repainted, when, and from what.
 * `src/manager/**` is excluded from the coverage gates; this is here for the reason `dnd.test.ts` is.
 */

// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { drainWorker, onAnotherComputer } from '../../helpers/worker.js';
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

async function stored(id: string): Promise<Record<string, unknown>> {
  return (await send({ type: 'GET_ITEM', id }))['item'] as Record<string, unknown>;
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
  await drainWorker();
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

/* ------------------------------------------------------------------ the detail pane */

describe('the detail pane keeps what is typed into it', () => {
  async function select(id: string): Promise<void> {
    await until(() => document.querySelector(`[role="option"][id="${id}"]`) !== null, 'the row');
    const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
    list.focus();
    key(list, 'ArrowDown');
    await until(() => field('title') !== null, 'the detail pane');
  }

  /** The pane's title, address or note box — by place, as a person would find it. */
  function field(name: 'title' | 'url' | 'note'): HTMLInputElement | HTMLTextAreaElement | null {
    if (name === 'note') return document.querySelector('.vm-detail-form textarea');
    const boxes = document.querySelectorAll<HTMLInputElement>('.vm-detail-form input[type="text"]');
    return boxes[name === 'title' ? 0 : 1] ?? null;
  }

  function type(target: HTMLInputElement | HTMLTextAreaElement, text: string, caret: number): void {
    target.focus();
    target.value = text;
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.setSelectionRange(caret, caret);
  }

  async function save(): Promise<void> {
    const form = document.querySelector<HTMLFormElement>('.vm-detail form')!;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    // The pane reports the save through the live region once the reload is done.
    await until(() => document.querySelector('#vm-status')?.textContent === 'detailSaved', 'the save');
  }

  it('through a bookmark added from the toolbar menu meanwhile', async () => {
    const id = await addBookmark('https://example.com/one', 'One');
    await mount();
    await select(id);

    const note = field('note')!;
    type(note, 'a long half-written paragraph', 6);

    await addBookmark('https://example.org/two', 'Two');
    await until(() => document.querySelectorAll('[role="option"]').length === 2, 'the add');
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Nothing this pane shows changed, so it was not drawn again at all.
    expect(field('note')).toBe(note);
    expect(note.value).toBe('a long half-written paragraph');
    expect(active()).toBe(note);
    expect(note.selectionStart).toBe(6);

    await save();
    expect((await stored(id))['note']).toBe('a long half-written paragraph');
  });

  it('through an edit of another of its fields made elsewhere, which it shows', async () => {
    const id = await addBookmark('https://example.com/one', 'One');
    await mount();
    await select(id);

    type(field('note')!, 'typed here', 5);
    // A tag made a chip, and another still being typed when the change arrives.
    const tags = document.querySelector<HTMLInputElement>('.vm-detail-form .vm-chip-input')!;
    type(tags, 'reading', 7);
    key(tags, 'Enter');
    type(tags, 'half', 2);
    const before = field('note')!;

    // Another manager window renames the same bookmark.
    await send({ type: 'UPDATE_ITEM', id, patch: { title: 'Renamed elsewhere' } });
    await until(() => !before.isConnected, 'the repaint');

    expect(field('title')!.value).toBe('Renamed elsewhere');
    expect(field('note')!.value).toBe('typed here');
    const chips = [...document.querySelectorAll('.vm-detail-form .vm-chip')].map(
      (chip) => chip.firstChild?.textContent,
    );
    expect(chips).toEqual(['reading']);
    const box = document.querySelector<HTMLInputElement>('.vm-detail-form .vm-chip-input')!;
    expect(box.value).toBe('half');
    expect(active()).toBe(box);
    expect(box.selectionStart).toBe(2);

    // Reaching for Save takes the focus out of the box, which makes the typed tag a chip.
    box.blur();
    await save();
    expect(await stored(id)).toMatchObject({
      title: 'Renamed elsewhere',
      note: 'typed here',
      tags: ['reading', 'half'],
    });
  });

  it('and does not hand the keys typed for it to the list when its bookmark leaves the view', async () => {
    mock.incognitoAccess = true;
    const elsewhere = await addFolder('Elsewhere');
    const one = await addBookmark('https://example.com/one', 'One');
    await addBookmark('https://example.com/two', 'Two');
    await mount();
    await until(() => document.querySelector(`[role="option"][id="${one}"]`) !== null, 'the row');
    // Clicked rather than reached with ↓, so it is this row and not the folder listed first.
    const row = document.querySelector<HTMLElement>(`[role="option"][id="${one}"]`)!;
    row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    row.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    await until(() => field('note') !== null, 'the detail pane');
    const note = field('note')!;
    type(note, 'half a', 6);

    // Another window, or a sync, moves it into a folder while its note is being typed.
    await send({ type: 'MOVE_ITEMS', ids: [one], parentId: elsewhere });
    await until(() => !note.isConnected, 'the repaint');

    // The keyboard is not on the list, where the next keys would run its commands on another row.
    expect(active().getAttribute('role')).not.toBe('listbox');
    // Passed through: a stray GET_ITEM or OPEN_ITEM would still reach the worker, and be seen here.
    const sent = vi.spyOn(chrome.runtime, 'sendMessage');
    for (const name of [' ', 'j', 'e', 'Enter']) key(active(), name);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).not.toHaveBeenCalled();
    expect(mock.createdWindows).toEqual([]);
    expect(field('title')).toBeNull();
    // It is left on the pane, which says what it now shows: nothing (ACCESSIBILITY §2.3). The typed
    // note is kept for the bookmark, not gone: `kept-edits.test.ts`.
    expect(active()).toBe(document.querySelector('.vm-detail'));
    expect(active().textContent).toBe('detailNothing');
  });

  it('until it is saved, and then shows what the vault made of it', async () => {
    const id = await addBookmark('https://example.com/one', 'One');
    await mount();
    await select(id);

    type(field('title')!, '  Spaced out  ', 3);
    type(field('url')!, 'https://example.com/one?utm_source=mail', 4);
    await save();

    // Trimmed, and the campaign tag stripped on the way in (the strip is on by default).
    expect(await stored(id)).toMatchObject({ title: 'Spaced out', url: 'https://example.com/one' });
    expect(field('title')!.value).toBe('Spaced out');
    expect(field('url')!.value).toBe('https://example.com/one');
  });
});

/* ------------------------------------------------------------------ what a sync merged */

/**
 * A sync writes what another computer changed into the vault, and then sends its own. The page was
 * told of the first only once the second had succeeded, so after a send that failed it went on
 * showing the bookmark where it had been (ARCHITECTURE §6.3).
 */
describe('what a sync brought in is shown although it did not finish', () => {
  function rows(): string[] {
    return [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((row) => row.id);
  }

  it.each<[string, () => void]>([
    ['send', () => void vi.spyOn(mock.storage.sync, 'set').mockRejectedValue(new Error('refused'))],
    [
      'store all of it here',
      () => {
        const remove = mock.storage.local.remove;
        vi.spyOn(mock.storage.local, 'remove').mockImplementation(async (keys) => {
          if (keys === 'vm.conflicts') throw new Error('refused');
          await remove(keys);
        });
      },
    ],
  ])('a bookmark moved on another computer, in its new place, when it could not %s', async (_what, refuse) => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('https://example.com/one', 'One');
    await onAnotherComputer(mock, startWorker, async () => {
      await send({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes });
    });
    const unsent = await addBookmark('https://example.com/unsent', 'Unsent');
    await mount();
    await until(() => rows().includes(unsent), 'the rows');
    expect(rows()).toContain(one);

    refuse();
    expect(await send({ type: 'SYNC_NOW' })).toMatchObject({ phase: 'error', error: 'UNKNOWN' });
    await until(() => !rows().includes(one), 'the bookmark to leave where it was');
    expect(rows()).toContain(unsent);

    document.querySelector<HTMLElement>(`[role="treeitem"][data-key="${recipes}"]`)!.click();
    await until(() => rows().includes(one), 'the bookmark in its folder');
    expect(rows()).toEqual([one]);
  });
});
