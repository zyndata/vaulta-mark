/**
 * The manager's main screen, end to end: what a press does, and what it leaves alone.
 *
 * The real worker over `test/mocks/chrome.ts` and the real manager in jsdom, the way
 * `kept-edits.test.ts` is, because each of these was a fault in the wiring between two parts that
 * were right on their own: the tree and the list, the search box and the screens, the selection and
 * the question about it. Where things are on the page is `test/e2e/layout-manager.spec.ts`.
 */

// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { drainWorker } from '../../helpers/worker.js';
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

/** Every request the page made has its answer, and the repaint after it has run. */
async function settled(): Promise<void> {
  for (let calm = 0, tries = 0; calm < 3; tries++) {
    if (tries > 600) throw new Error('timed out waiting for the page to settle');
    await new Promise((resolve) => setTimeout(resolve, 5));
    calm = mock.messagesInFlight() === 0 ? calm + 1 : 0;
  }
}

/** A message this page did not send: another window's, or the toolbar menu's. */
async function elsewhere(message: unknown): Promise<Record<string, unknown>> {
  const response = (await mock.sendMessage(message)) as Record<string, unknown>;
  expect(response['type']).not.toBe('ERROR');
  await settled();
  return response;
}

async function addBookmark(title: string, parentId?: string): Promise<string> {
  const url = `https://example.com/${title.toLowerCase().replaceAll(' ', '-')}`;
  const id = ((await elsewhere({ type: 'ADD_URL', url, title }))['item'] as { id: string }).id;
  if (parentId !== undefined) await elsewhere({ type: 'MOVE_ITEMS', ids: [id], parentId });
  return id;
}

async function addFolder(title: string, parentId?: string): Promise<string> {
  const inside = parentId === undefined ? {} : { parentId };
  return (await elsewhere({ type: 'CREATE_FOLDER', title, ...inside }))['id'] as string;
}

async function mount(): Promise<void> {
  document.body.innerHTML =
    '<a class="vm-skip" href="#vm-root" hidden></a><div id="vm-root"></div><div id="vm-status"></div>';
  const { mountManager } = await import('../../../src/manager/app.js');
  const { parseResponse } = await import('../../../src/shared/messages.js');
  const state = parseResponse(await mock.sendMessage({ type: 'GET_STATE' }));
  if (state?.type !== 'STATE') throw new Error('no state');
  mountManager(find('#vm-root'), state);
  await settled();
}

/* ------------------------------------------------------------------ the page */

function find(selector: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`no ${selector}`);
  return found;
}

function key(target: Element, name: string, init: KeyboardEventInit = {}): void {
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }),
  );
}

/** The titles in the list, and of the selected ones. */
function titles(selector = '.vm-row'): (string | null)[] {
  return [...document.querySelectorAll(`${selector} .vm-row-title`)].map((row) => row.textContent);
}

function selected(): (string | null)[] {
  return titles('.vm-row.is-selected');
}

async function select(id: string, init: MouseEventInit = {}): Promise<void> {
  const row = find(`[role="option"][id="${id}"]`);
  row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, ...init }));
  row.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, ...init }));
  await settled();
}

function folder(id: string): HTMLElement {
  return find(`[role="treeitem"][data-key="${id}"]`);
}

/** The button that reads `label`, a count after it or not. The mock's i18n answers with the key. */
function button(label: string): HTMLButtonElement {
  // A dialog comes after the page, and its button is the one meant.
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')].reverse();
  const found =
    buttons.find((candidate) => candidate.textContent === label) ??
    buttons.find((candidate) => candidate.textContent.startsWith(label));
  if (found === undefined) throw new Error(`no ${label}`);
  return found;
}

async function press(label: string): Promise<void> {
  button(label).click();
  await settled();
}

function searchBox(): HTMLInputElement {
  return find('.vm-search') as HTMLInputElement;
}

async function search(query: string): Promise<void> {
  searchBox().value = query;
  searchBox().dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 140)); // the debounce
  await settled();
}

function note(): HTMLTextAreaElement {
  return find('.vm-detail [name="note"]') as HTMLTextAreaElement;
}

function typeNote(text: string): void {
  note().focus();
  note().value = text;
  note().dispatchEvent(new Event('input', { bubbles: true }));
}

/* ------------------------------------------------------------------ harness */

beforeAll(async () => {
  mock = installChromeMock();
  await startWorker();
  await mock.sendMessage({ type: 'CREATE_VAULT', password: PASSWORD });
  seededLocal = structuredClone(mock.storage.local.snapshot());
  seededSession = structuredClone(mock.storage.session.snapshot());
  mock.terminateWorker();
  uninstallChromeMock();

  // jsdom's `<dialog>` is inert: enough of one to open and answer.
  Object.assign(window.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      if (!this.open) return;
      this.open = false;
      this.dispatchEvent(new Event('close'));
    },
  });
}, 60_000);

beforeEach(async () => {
  mock = installChromeMock();
  await mock.storage.local.set(structuredClone(seededLocal));
  await mock.storage.session.set(structuredClone(seededSession));
  await startWorker();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await drainWorker();
  document.body.replaceChildren();
  uninstallChromeMock();
});

afterAll(() => {
  uninstallChromeMock();
});

/* ------------------------------------------------------------------ the folder tree */

describe('opening and closing a folder in the tree is not going to it', () => {
  it.each<[string, (id: string) => void]>([
    [
      'the arrow beside it',
      (id) => {
        folder(id).querySelector<HTMLElement>('.vm-twisty')!.click();
      },
    ],
    [
      '→ and ←',
      (id) => {
        key(folder(id), folder(id).getAttribute('aria-expanded') === 'true' ? 'ArrowLeft' : 'ArrowRight');
      },
    ],
  ])('with %s: the search, the selection and what is typed stay', async (_what, toggle) => {
    const outer = await addFolder('Outer');
    const inner = await addFolder('Inner', outer);
    const one = await addBookmark('Page one');
    const two = await addBookmark('Page two');
    await mount();
    await search('page');
    await select(one);
    typeNote('half a paragraph');

    folder(outer).focus();
    toggle(outer);
    await settled();
    expect(folder(outer).getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(folder(outer));
    expect(folder(inner)).not.toBeNull();
    expect(selected()).toEqual(['Page one']);
    expect(note().value).toBe('half a paragraph');

    // Several at once, and closed again.
    await select(two, { ctrlKey: true });
    folder(outer).focus();
    toggle(outer);
    await settled();
    expect(folder(outer).getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(folder(outer));
    expect(selected()).toHaveLength(2);
    expect(searchBox().value).toBe('page');
    expect(titles()).toHaveLength(2);
  });

  it('nor in a folder deleted elsewhere, where what was typed is waiting for its bookmark', async () => {
    const outer = await addFolder('Outer');
    await addFolder('Inner', outer);
    const doomed = await addFolder('Doomed');
    const one = await addBookmark('One', doomed);
    await mount();
    folder(doomed).click();
    await settled();
    await select(one);
    typeNote('half a paragraph');

    await elsewhere({ type: 'DELETE_FOLDER', id: doomed, mode: 'reparent' });
    expect(titles()).toEqual([]);
    folder(outer).focus();
    key(folder(outer), 'ArrowRight');
    await settled();
    expect(folder(outer).getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(folder(outer));
    expect(find('#vm-status').textContent).toBe('');

    await press('navAllBookmarks');
    await select(one);
    expect(note().value).toBe('half a paragraph');
  });
});

/* ------------------------------------------------------------------ the detail pane */

describe('a tag still in its box when Save is pressed', () => {
  async function typeAndSave(tag: string): Promise<void> {
    const box = find('.vm-detail .vm-chip-input') as HTMLInputElement;
    box.focus();
    box.value = tag;
    button('detailSave').focus();
    await press('detailSave');
  }

  it('is saved with the rest', async () => {
    const one = await addBookmark('One');
    await mount();
    await select(one);
    await typeAndSave('typed');
    expect(find('#vm-status').textContent).toBe('detailSaved');
    expect((await elsewhere({ type: 'GET_ITEM', id: one }))['item']).toMatchObject({ tags: ['typed'] });
  });

  it('is shown as it was kept when it was over the limit', async () => {
    const one = await addBookmark('One');
    await mount();
    await select(one);
    await typeAndSave('x'.repeat(70));
    const kept = 'x'.repeat(64);
    expect((await elsewhere({ type: 'GET_ITEM', id: one }))['item']).toMatchObject({ tags: [kept] });
    expect(find('.vm-detail .vm-chip').firstChild?.textContent).toBe(kept);
  });
});

/* ------------------------------------------------------------------ deleting a folder */

/** The sentences of the open dialog. */
function question(): (string | null)[] {
  const lines = [...find('dialog').querySelectorAll<HTMLElement>('h2, p:not([hidden] *)')];
  return lines.filter((line) => !line.hidden).map((line) => line.textContent);
}

describe('deleting a folder says what goes with it', () => {
  it.each<[string, (folderId: string) => Promise<unknown>]>([
    ['a bookmark', (id) => addBookmark('Inside', id)],
    ['only another folder', (id) => addFolder('Inside', id)],
  ])('from the list, one holding %s, and the undo brings all of it back', async (_what, fill) => {
    const folderId = await addFolder('Outer');
    await fill(folderId);
    await addBookmark('Beside');
    await mount();
    await select(folderId);
    const before = find('.vm-sidebar').textContent;

    await press('actionDelete');
    expect(question()).toContain('deleteConfirmFolders');
    expect(question()).toContain('deleteConfirmBody');
    await press('deleteConfirmButton');
    expect(titles()).toEqual(['Beside']);

    await press('vaultUndo');
    expect(titles()).toEqual(['Outer', 'Beside']);
    expect(find('.vm-sidebar').textContent).toBe(before);
    folder(folderId).click();
    await settled();
    expect(titles()).toEqual(['Inside']);
  });

  it('but not of an empty one, or of a bookmark beside a full one', async () => {
    const empty = await addFolder('Empty');
    const full = await addFolder('Full');
    await addBookmark('Inside', full);
    const one = await addBookmark('One');
    await mount();
    await select(one);
    await select(empty, { ctrlKey: true });
    await press('actionDelete');
    expect(question()).not.toContain('deleteConfirmFolders');
  });
});

describe('the question about a folder’s contents', () => {
  it('is asked of one that holds only another folder', async () => {
    const outer = await addFolder('Outer');
    await addFolder('Inner', outer);
    await mount();
    key(folder(outer), 'Delete');
    expect(question()).toContain('folderDeleteQuestion_other');
    await press('folderDeleteReparent');
    expect(titles()).toEqual(['Inner']);
  });

  it('is not asked of an empty one, whose contents by then are not deleted unasked', async () => {
    const empty = await addFolder('Empty');
    const one = await addBookmark('One');
    await mount();
    key(folder(empty), 'Delete');
    expect(question()).toEqual(['folderDeleteHeading', 'listEmptyFolder']);

    // Filled from another window while the dialog was up.
    await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: empty });
    await press('folderDelete');
    expect(document.querySelector('[role="treeitem"]')).toBeNull();
    expect(titles()).toEqual(['One']);
  });
});

/* ------------------------------------------------------------------ the search box */

describe('the search box', () => {
  function marked(): (string | undefined)[] {
    return [...document.querySelectorAll<HTMLElement>('.vm-sidebar .is-current')].map(
      (entry) => entry.dataset['key'] ?? entry.querySelector('.vm-tag-name')?.textContent,
    );
  }

  it.each(['managerSettingsButton', 'managerIoButton', 'navDuplicates'])(
    'brings the list back from the screen behind %s',
    async (screen) => {
      await addBookmark('One');
      await addBookmark('Two');
      await mount();
      await press(screen);
      expect(find('.vm-layout').hidden).toBe(true);

      searchBox().focus();
      // Spaces look for nothing, and there is nothing to show for them.
      await search('  ');
      expect(find('.vm-layout').hidden).toBe(true);
      await search('two');
      expect(find('.vm-layout').hidden).toBe(false);
      expect(titles()).toEqual(['Two']);
      expect(document.activeElement).toBe(searchBox());
    },
  );

  it('keeps the sidebar’s mark on what the list shows', async () => {
    const one = await addBookmark('One');
    await elsewhere({ type: 'TAG_ITEMS', ids: [one], add: ['news'], remove: [] });
    await mount();
    expect(marked()).toEqual(['navAllBookmarks']);

    find('.vm-tag').click();
    await settled();
    expect(marked()).toEqual(['news']);
    key(searchBox(), 'Escape');
    await settled();
    expect(marked()).toEqual(['navAllBookmarks']);

    await search('tag:news');
    expect(marked()).toEqual(['news']);
    await search('one');
    expect(marked()).toEqual([]);
    await search('');
    expect(marked()).toEqual(['navAllBookmarks']);
  });
});

/* ------------------------------------------------------------------ the sync line */

it('says how long ago the last sync was, without moving the focus or telling anybody', async () => {
  // The clock runs as it does, and can be put forward.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
  vi.spyOn(chrome.i18n, 'getMessage').mockImplementation(
    (name, substitutions) => `${name} ${String(substitutions ?? '')}`,
  );
  const synced = Date.now() - 50_000;
  vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((async (message: { type: string }) => {
    const answer = (await mock.sendMessage(message)) as object;
    return message.type === 'GET_SYNC_STATUS'
      ? { ...answer, phase: 'idle', error: null, lastSyncedAt: synced }
      : answer;
  }) as never);
  await mount();
  const line = find('.vm-sync');
  expect(line.textContent).toMatch(/ 5\d /u);
  line.focus();
  const announced: string[] = [];
  const watch = new MutationObserver((records) => {
    for (const { target } of records) {
      const element = target instanceof Element ? target : target.parentElement;
      if (element?.closest('[role="status"], [role="alert"], [aria-live]')) announced.push(element.outerHTML);
    }
  });
  watch.observe(document.body, { subtree: true, childList: true, characterData: true });

  // In the words of whichever language this computer is in.
  const ago = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  for (const minutes of [2, 3]) {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(find('.vm-sync')).toBe(line);
    expect(line.textContent).toContain(ago.format(-minutes, 'minute'));
    expect(document.activeElement).toBe(line);
  }
  await settled();
  watch.disconnect();
  expect(announced).toEqual([]);
});

/* ------------------------------------------------------------------ the selection, by keyboard */

describe('Shift+↑ and Shift+↓', () => {
  /** Folders are listed first, and the newest bookmark first after them. */
  const ALL = ['Folder', 'Five', 'Four', 'Three', 'Two', 'One'];

  async function open(): Promise<void> {
    await addFolder('Folder');
    for (const title of ALL.slice(1).reverse()) await addBookmark(title);
    await mount();
    expect(titles()).toEqual(ALL);
  }

  async function keys(...names: string[]): Promise<void> {
    for (const name of names) {
      key(find('[role="listbox"]'), name.replace('Shift+', ''), { shiftKey: name.startsWith('Shift+') });
      await settled();
    }
  }

  function cursor(): string | null | undefined {
    return find('.vm-row.is-cursor').querySelector('.vm-row-title')?.textContent;
  }

  it('extend the selection, and take back what they extended it by', async () => {
    await open();
    await keys('ArrowDown', 'ArrowDown', 'ArrowDown', 'Shift+ArrowDown', 'Shift+ArrowDown');
    expect(selected()).toEqual(['Four', 'Three', 'Two']);
    await keys('Shift+ArrowUp');
    expect(selected()).toEqual(['Four', 'Three']);
    // Back through where it began, and out on the other side of it.
    await keys('Shift+ArrowUp', 'Shift+ArrowUp', 'Shift+ArrowUp');
    expect(selected()).toEqual(['Folder', 'Five', 'Four']);
    expect(cursor()).toBe('Folder');
    await keys('Shift+ArrowDown');
    expect(selected()).toEqual(['Five', 'Four']);
  });

  it('stop at either end of the list', async () => {
    await open();
    await keys('End', 'Shift+ArrowUp', 'Shift+ArrowDown', 'Shift+ArrowDown');
    expect(selected()).toEqual(['One']);
    expect(cursor()).toBe('One');
    await keys('Home', 'Shift+ArrowUp', 'Shift+ArrowDown');
    expect(selected()).toEqual(['Folder', 'Five']);
  });

  it('start from the first row when there is no row to start from, and afresh after Escape', async () => {
    await open();
    await keys('Shift+ArrowDown');
    expect(selected()).toEqual(['Folder']);
    await keys('Shift+ArrowDown', 'Shift+ArrowDown', 'Escape', 'Shift+ArrowUp');
    expect(selected()).toEqual(['Five', 'Four']);
  });

  it('leave what was picked with Ctrl alone', async () => {
    await open();
    const [, five, , , two] = [...document.querySelectorAll('.vm-row')].map((row) => row.id);
    await select(five!);
    await select(two!, { ctrlKey: true });
    await keys('Shift+ArrowUp');
    expect(selected()).toEqual(['Five', 'Three', 'Two']);
    await keys('Shift+ArrowDown');
    expect(selected()).toEqual(['Five', 'Two']);
  });

  it('alone, the arrows still move to one row and select only that', async () => {
    await open();
    await keys('ArrowDown', 'Shift+ArrowDown', 'Shift+ArrowDown', 'ArrowDown');
    expect(selected()).toEqual(['Three']);
    await keys('k');
    expect(selected()).toEqual(['Four']);
    await keys('Shift+ArrowDown', 'ArrowUp');
    expect(selected()).toEqual(['Four']);
  });
});

/* ------------------------------------------------------------------ the rest of the list */

describe('the link past the toolbar and the sidebar', () => {
  it('goes to the list, from another screen too, and to the sentence where there is no list', async () => {
    const empty = await addFolder('Empty');
    await mount();
    const skip = find('.vm-skip');
    expect(skip.hidden).toBe(false);

    skip.click();
    expect(document.activeElement).toBe(find('[role="listbox"]'));
    key(document.activeElement!, 'ArrowDown');
    await settled();
    expect(selected()).toEqual(['Empty']);

    await press('managerSettingsButton');
    skip.click();
    expect(find('.vm-layout').hidden).toBe(false);
    expect(document.activeElement).toBe(find('[role="listbox"]'));

    folder(empty).click();
    await settled();
    skip.click();
    expect(document.activeElement?.textContent).toBe('listEmptyFolder');
  });

  it('goes with the list when the vault locks', async () => {
    await mount();
    expect(find('.vm-skip').hidden).toBe(false);
    await mock.sendMessage({ type: 'LOCK' });
    await settled();
    expect(find('#vm-root').textContent).toBe('managerLocked');
    expect(find('.vm-skip').hidden).toBe(true);
  });
});

it('offers Tag… only for what can have one', async () => {
  const folderId = await addFolder('Folder');
  const one = await addBookmark('One');
  await mount();
  expect(button('actionTag').disabled).toBe(true);
  await select(folderId);
  expect(button('actionTag').disabled).toBe(true);
  await select(one, { ctrlKey: true });
  expect(button('actionTag').disabled).toBe(false);
  await select(one);
  expect(button('actionTag').disabled).toBe(false);
});

it('puts an open preview away when the list scrolls from under it', async () => {
  const one = await addBookmark('One');
  vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((async (message: { type: string }) => {
    const answer = (await mock.sendMessage(message)) as { items: { hasPreview: boolean }[] };
    if (message.type === 'LIST_VIEW') for (const row of answer.items) row.hasPreview = true;
    return answer;
  }) as never);
  await mount();
  await select(one);
  key(find('[role="listbox"]'), 'p');
  await settled();
  expect(document.querySelector('.vm-thumb-card')).not.toBeNull();
  find('[role="listbox"]').dispatchEvent(new Event('scroll'));
  expect(document.querySelector('.vm-thumb-card')).toBeNull();
});
