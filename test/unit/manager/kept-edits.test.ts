/**
 * What is typed into the detail pane survives its bookmark being taken out of the list elsewhere.
 *
 * A move or a deletion in another window, or a change after which the bookmark no longer matches the
 * search, empties the pane under the person typing (ACCESSIBILITY §2.3). The text is kept for that
 * bookmark and laid over it the next time it is selected — and only then: leaving the bookmark in
 * this window drops it, as it always did, and a lock forgets all of it (ARCHITECTURE §7.4).
 *
 * Driven end to end — the real worker over `test/mocks/chrome.ts`, the real manager in jsdom — the
 * way `repaint.test.ts` is: "elsewhere" is a message this page did not send, and what is under test
 * is how the page tells that from its own. `detail-edits.test.ts` is about the pane itself.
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

async function until(done: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 600; tries++) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Answers on their way back, held by `slowAnswers`. */
let late = 0;

/** Every request the page made has its answer, and the repaint after it has run. */
async function settled(): Promise<void> {
  let calm = 0;
  await until(() => {
    calm = mock.messagesInFlight() + late === 0 ? calm + 1 : 0;
    return calm === 3;
  }, 'the page to settle');
}

/** Another window, the toolbar menu or a sync: a message the mounted page did not send. */
async function elsewhere(message: unknown): Promise<Record<string, unknown>> {
  const response = (await mock.sendMessage(message)) as Record<string, unknown>;
  expect(response['type']).not.toBe('ERROR');
  await settled();
  return response;
}

/**
 * The answer to what the page itself changes comes after it has drawn the change: the worker
 * announces one before it answers, and which the page gets to first is a matter of milliseconds.
 */
function slowAnswers(): void {
  vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((async (message: { type: string }) => {
    const answer = await mock.sendMessage(message);
    if (/^(?:MOVE|TAG|RENAME|DELETE|UPDATE)_/u.test(message.type)) {
      late += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      late -= 1;
    }
    return answer;
  }) as never);
}

async function addBookmark(title: string): Promise<string> {
  const url = `https://example.com/${title.toLowerCase()}`;
  return ((await elsewhere({ type: 'ADD_URL', url, title }))['item'] as { id: string }).id;
}

async function addFolder(title: string): Promise<string> {
  return (await elsewhere({ type: 'CREATE_FOLDER', title }))['id'] as string;
}

async function stored(id: string): Promise<Record<string, unknown>> {
  return (await elsewhere({ type: 'GET_ITEM', id }))['item'] as Record<string, unknown>;
}

async function mount(): Promise<void> {
  document.body.replaceChildren();
  const root = document.createElement('div');
  const status = document.createElement('div');
  status.id = 'vm-status';
  document.body.append(root, status);
  const { mountManager } = await import('../../../src/manager/app.js');
  const { parseResponse } = await import('../../../src/shared/messages.js');
  const state = parseResponse(await mock.sendMessage({ type: 'GET_STATE' }));
  if (state?.type !== 'STATE') throw new Error('no state');
  mountManager(root, state);
  await settled();
}

/* ------------------------------------------------------------------ the page */

/** Where the page is looked for: the document, or what a lock took out of it. */
type Within = Pick<ParentNode, 'querySelector' | 'querySelectorAll'>;

function row(id: string, within: Within = document): HTMLElement | null {
  return within.querySelector<HTMLElement>(`[role="option"][id="${id}"]`);
}

async function select(id: string, within: Within = document): Promise<void> {
  const found = row(id, within);
  if (found === null) throw new Error('the bookmark is not in the list');
  found.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  found.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  await settled();
}

type Field = 'title' | 'url' | 'note' | 'tag';

function field(name: Field, within: Within = document): HTMLInputElement | null {
  return within.querySelector<HTMLInputElement>(
    name === 'tag' ? '.vm-detail .vm-chip-input' : `.vm-detail [name="${name}"]`,
  );
}

/** What the pane's fields hold, or `null` when it shows no item. */
function shown(within: Within = document): Record<string, string> | null {
  const title = field('title', within);
  if (title === null) return null;
  const chips = [...within.querySelectorAll('.vm-detail .vm-chip')].map(
    (chip) => chip.firstChild?.textContent,
  );
  return {
    title: title.value,
    note: field('note', within)?.value ?? '',
    tags: chips.join(),
    tag: field('tag', within)?.value ?? '',
  };
}

function type(name: Field, text: string): void {
  const box = field(name)!;
  box.focus();
  box.value = text;
  box.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Press the button that reads, or is called, `label`. The mock's i18n answers with the key. */
async function press(label: string): Promise<void> {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')]
    .reverse() // a dialog comes after the page, and its button is the one meant
    .find((found) => found.textContent === label || found.getAttribute('aria-label') === label);
  if (button === undefined) throw new Error(`no ${label}`);
  button.click();
  await settled();
}

/** Filter the list by the one tag there is. */
async function openTag(): Promise<void> {
  document.querySelector<HTMLButtonElement>('.vm-tag')!.click();
  await settled();
}

/** Answer the open dialog, with `value` in its first field if one is given. */
async function answer(value?: string): Promise<void> {
  const dialog = document.querySelector('dialog')!;
  const box = dialog.querySelector<HTMLInputElement | HTMLSelectElement>('input, select');
  if (value !== undefined) box!.value = value;
  dialog.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  await settled();
}

/** Drag `from`, a row of the list or of the tree, onto a folder in the tree. */
function drop(from: Element, folder: string): void {
  const dataTransfer = { types: ['application/x-vaultamark-items'], setData: () => undefined };
  const drag = (name: string): Event =>
    Object.assign(new Event(name, { bubbles: true, cancelable: true }), { dataTransfer });
  from.dispatchEvent(drag('dragstart'));
  document.querySelector(`[data-key="${folder}"] .vm-tree-row`)!.dispatchEvent(drag('drop'));
}

async function openFolder(id: string): Promise<void> {
  document.querySelector<HTMLElement>(`[role="treeitem"][data-key="${id}"]`)!.click();
  await settled();
}

/** "All bookmarks" or "Untagged", whose labels end in a count. */
async function nav(label: string): Promise<void> {
  const button = [...document.querySelectorAll<HTMLButtonElement>('.vm-nav-list button')].find(
    (found) => found.textContent.startsWith(label),
  );
  if (button === undefined) throw new Error(`no ${label}`);
  button.click();
  await settled();
}

async function search(query: string): Promise<void> {
  const box = document.querySelector<HTMLInputElement>('.vm-search')!;
  box.value = query;
  box.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 140)); // the debounce
  await settled();
}

async function clearSearch(): Promise<void> {
  document
    .querySelector('.vm-search')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await settled();
}

async function save(): Promise<void> {
  document
    .querySelector('.vm-detail form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await settled();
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
  const proto = window.HTMLDialogElement.prototype as unknown as {
    showModal: () => void;
    close: () => void;
  };
  proto.showModal = function showModal(this: HTMLDialogElement): void {
    this.open = true;
  };
  proto.close = function close(this: HTMLDialogElement): void {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
}, 60_000);

beforeEach(async () => {
  mock = installChromeMock();
  await mock.storage.local.set(structuredClone(seededLocal));
  await mock.storage.session.set(structuredClone(seededSession));
  await startWorker();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await drainWorker();
  document.body.replaceChildren();
  uninstallChromeMock();
});

afterAll(() => {
  uninstallChromeMock();
});

/* ------------------------------------------------------------------ kept */

describe('what was typed is kept when a change elsewhere takes its bookmark out of the list', () => {
  it('moved to another folder: the text is back in the fields that were typed in', async () => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    await mount();
    await select(one);
    type('note', 'half a paragraph');
    type('tag', 'unfinished');

    await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes });
    expect(shown()).toBeNull();
    // Changed again while it is out of sight, in fields nobody here touched.
    await elsewhere({ type: 'UPDATE_ITEM', id: one, patch: { title: 'Renamed', tags: ['news'] } });

    await openFolder(recipes);
    await select(one);
    expect(shown()).toEqual({
      title: 'Renamed',
      note: 'half a paragraph',
      tags: 'news',
      tag: 'unfinished',
    });
    // Nothing was written on the way: it is an unsaved edit still, until it is saved.
    expect(await stored(one)).toMatchObject({ note: '', title: 'Renamed' });
    field('tag')!.focus();
    field('tag')!.blur();
    await save();
    expect(await stored(one)).toMatchObject({
      title: 'Renamed',
      note: 'half a paragraph',
      tags: ['news', 'unfinished'],
    });
  });

  it('deleted, and brought back there', async () => {
    const one = await addBookmark('One');
    await mount();
    await select(one);
    type('title', 'A better title');

    await elsewhere({ type: 'DELETE_ITEMS', ids: [one] });
    expect(row(one)).toBeNull();
    expect(shown()).toBeNull();
    await elsewhere({ type: 'RESTORE_ITEMS', ids: [one] });
    // Back in the list, and not selected for anybody.
    expect(shown()).toBeNull();

    await select(one);
    expect(shown()).toMatchObject({ title: 'A better title', note: '' });
  });

  it('no longer untagged, or no longer in the search', async () => {
    const one = await addBookmark('One');
    const two = await addBookmark('Two');
    await mount();

    await nav('navUntagged');
    await select(one);
    type('note', 'typed for one');
    await elsewhere({ type: 'TAG_ITEMS', ids: [one], add: ['news'], remove: [] });
    expect(shown()).toBeNull();

    await search('two');
    await select(two);
    type('note', 'typed for two');
    await elsewhere({ type: 'UPDATE_ITEM', id: two, patch: { title: 'Other', url: 'https://example.com/x' } });
    expect(shown()).toBeNull();

    // Both are waiting, each for its own bookmark.
    await nav('navAllBookmarks');
    await select(one);
    expect(shown()).toMatchObject({ title: 'One', note: 'typed for one', tags: 'news' });
    await select(two);
    expect(shown()).toMatchObject({ title: 'Other', note: 'typed for two', tags: '' });
  });

  it('a folder’s title', async () => {
    const recipes = await addFolder('Recipes');
    const cakes = await addFolder('Cakes');
    await mount();
    await select(cakes);
    type('title', 'Cakes and pies');

    await elsewhere({ type: 'MOVE_ITEMS', ids: [cakes], parentId: recipes });
    expect(shown()).toBeNull();
    await openFolder(recipes);
    await select(cakes);
    expect(shown()).toMatchObject({ title: 'Cakes and pies' });
  });

  it('and shown over no other bookmark', async () => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    const two = await addBookmark('Two');
    await mount();
    await select(one);
    type('note', 'typed for one');
    await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes });

    await select(two);
    expect(shown()).toEqual({ title: 'Two', note: '', tags: '', tag: '' });
    await openFolder(recipes);
    await select(one);
    expect(shown()).toMatchObject({ title: 'One', note: 'typed for one' });
  });

  it('with other changes landing before the page has drawn the first', async () => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    const two = await addBookmark('Two');
    await mount();
    await select(one);
    type('note', 'typed for one');

    await Promise.all([
      mock.sendMessage({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes }),
      mock.sendMessage({ type: 'ADD_URL', url: 'https://example.com/three', title: 'Three' }),
      mock.sendMessage({ type: 'UPDATE_ITEM', id: two, patch: { note: 'elsewhere' } }),
    ]);
    await settled();
    expect(shown()).toBeNull();

    await openFolder(recipes);
    await select(one);
    expect(shown()).toMatchObject({ note: 'typed for one' });
  });

  it('deleted between the list and the question about it', async () => {
    const one = await addBookmark('One');
    await mount();
    await select(one);
    type('note', 'typed for one');

    // The next `GET_ITEM` the page sends finds the bookmark gone, before the page has heard of it:
    // a change is announced only once it is written.
    let announced = 0;
    let heardBefore: number | undefined;
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((async (message: { type: string }) => {
      if (message.type === 'VAULT_CHANGED') announced += 1;
      let answer = await mock.sendMessage(message);
      if (message.type !== 'GET_ITEM' || heardBefore !== undefined) return answer;
      void mock.sendMessage({ type: 'DELETE_ITEMS', ids: [one] });
      while ((answer as { item: unknown }).item !== null) answer = await mock.sendMessage(message);
      heardBefore = announced;
      return answer;
    }) as never);
    await elsewhere({ type: 'ADD_URL', url: 'https://example.com/two', title: 'Two' });
    await until(() => announced === 2, 'the deletion to be announced');
    expect(heardBefore).toBe(1);
    await settled();
    expect(shown()).toBeNull();

    await elsewhere({ type: 'RESTORE_ITEMS', ids: [one] });
    await select(one);
    expect(shown()).toMatchObject({ note: 'typed for one' });
  });
});

/* ------------------------------------------------------------------ not announced */

/**
 * A sync says the vault changed once its merge is written, before it is sent (ARCHITECTURE §6.3). The
 * list is answered from the merge a little earlier, while it is being written: without a bookmark
 * the page was not told about, and if the writing fails, until something else is announced.
 */
describe.each([
  ['while the merge is being written', false],
  ['after it could not be written whole', true],
])('also when the page finds it gone before a sync has said so, %s', (_when, fails) => {
  /**
   * Another computer moved `id` to `folder` and synced; this one has not heard of it, and has a
   * bookmark of its own to send. For before `mount`: the worker starts again.
   */
  async function movedOnAnotherComputer(id: string, folder: string): Promise<void> {
    await elsewhere({ type: 'SYNC_NOW' });
    const before = structuredClone(mock.storage.local.snapshot());
    await elsewhere({ type: 'MOVE_ITEMS', ids: [id], parentId: folder });
    await elsewhere({ type: 'SYNC_NOW' });
    // The worker that did this leaves no timer behind: it would sync in the middle of the test.
    (await import('../../../src/sync/engine.js')).resetSync();
    await mock.storage.local.clear();
    await mock.storage.local.set(before);
    await startWorker();
    expect((await stored(id))['path']).toEqual([]);
    await addBookmark('Unsent');
  }

  let release: () => void = () => undefined;
  let run: Promise<unknown> = Promise.resolve();

  /** Sync as far as the last of the merge's writes, its conflicts, which is held or refused. */
  async function merge(id: string): Promise<void> {
    let writing = false;
    const held = new Promise<void>((resolve) => (release = resolve));
    const remove = mock.storage.local.remove;
    vi.spyOn(mock.storage.local, 'remove').mockImplementation(async (keys) => {
      if (keys === 'vm.conflicts') {
        writing = true;
        if (fails) throw new Error('refused');
        await held;
      }
      await remove(keys);
    });
    const { syncNow } = await import('../../../src/sync/engine.js');
    run = syncNow({ force: true });
    await until(() => writing, 'the conflicts');
    if (fails) await run;
    await settled();
    // Merged, and the page knows nothing of it.
    expect((await stored(id))['path']).toHaveLength(1);
    expect(row(id)).not.toBeNull();
  }

  afterEach(async () => {
    release();
    await run;
  });

  /** Change the sort order, which asks the same question again. */
  async function sort(): Promise<void> {
    const order = document.querySelector<HTMLSelectElement>('.vm-sort select')!;
    order.value = 'title';
    order.dispatchEvent(new Event('change', { bubbles: true }));
    await settled();
  }

  it.each<[string, () => Promise<void>]>([
    ['another sort order', () => sort()],
    ['Escape in a search box with nothing in it', () => clearSearch()],
    [
      'a folder renamed here',
      async () => {
        await press('folderEditAction');
        await answer('Food');
      },
    ],
  ])('%s', async (_name, reread) => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    await movedOnAnotherComputer(one, recipes);
    await mount();
    await select(one);
    type('note', 'half a paragraph');

    await merge(one);
    await reread();
    expect(row(one)).toBeNull();
    expect(shown()).toBeNull();
    release();
    await run;
    await settled();

    await openFolder(recipes);
    await select(one);
    expect(shown()).toMatchObject({ title: 'One', note: 'half a paragraph' });
  });

  // A merge that was not written whole is not followed by an announcement.
  if (!fails) {
    it('and it says so just as a change made here is about to be sent', async () => {
      const recipes = await addFolder('Recipes');
      const one = await addBookmark('One');
      await movedOnAnotherComputer(one, recipes);
      await mount();
      await select(one);
      type('note', 'half a paragraph');
      await merge(one);

      // The list read ahead of the change is overtaken by the one the announcement asks for, and that
      // one is answered with the change on its way: it was asked before it all the same.
      const order: string[] = [];
      let sent: () => void = () => undefined;
      const sending = new Promise<void>((resolve) => (sent = resolve));
      vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((async (message: { type: string }) => {
        order.push(message.type);
        if (message.type === 'UPDATE_ITEM') sent();
        const lists = order.filter((type) => type === 'LIST_VIEW').length;
        const answer = await mock.sendMessage(message);
        if (message.type !== 'LIST_VIEW' || lists > 2) return answer;
        if (lists === 1) release();
        await (lists === 1 ? run : sending);
        return answer;
      }) as never);
      await press('folderEditAction');
      await answer('Food');
      // A list held above has been answered as far as the mock knows, so the wait in `answer` can end
      // before the rename goes out.
      await until(() => order.includes('UPDATE_ITEM'), 'the rename to be sent');
      expect(order.filter((type) => /^(?:LIST|VAULT|UPDATE)_/u.test(type)).slice(0, 4)).toEqual([
        'LIST_VIEW',
        'VAULT_CHANGED',
        'LIST_VIEW',
        'UPDATE_ITEM',
      ]);

      await openFolder(recipes);
      await select(one);
      expect(shown()).toMatchObject({ title: 'One', note: 'half a paragraph' });
    });
  }

  it.each<[string, string, (folder: string) => Promise<void>]>([
    [
      'was refused',
      'MOVE_ITEMS',
      async (folder) => {
        drop(document.querySelector('[role="treeitem"] .vm-tree-row')!, folder);
        await settled();
      },
    ],
    [
      'changed nothing',
      'TAG_ITEMS',
      async () => {
        await press('actionTag');
        await answer('news');
      },
    ],
  ])('a change made here before it, if that %s', async (name, request, change) => {
    await addFolder('Cakes'); // the one dragged: the first in the tree
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    await elsewhere({ type: 'TAG_ITEMS', ids: [one], add: ['news'], remove: [] });
    await movedOnAnotherComputer(one, recipes);
    await mount();
    await select(one);
    type('note', 'half a paragraph');

    const seen: string[] = [];
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((async (message: { type: string }) => {
      seen.push(message.type);
      if (message.type === request && name === 'was refused') return { type: 'ERROR', code: 'UNKNOWN' };
      return await mock.sendMessage(message);
    }) as never);
    await change(recipes);
    expect(seen).toContain(request);
    expect(seen).not.toContain('VAULT_CHANGED');
    expect(shown()).toMatchObject({ note: 'half a paragraph' });

    await merge(one);
    await sort();
    expect(shown()).toBeNull();
    release();
    await run;
    await settled();
    await openFolder(recipes);
    await select(one);
    expect(shown()).toMatchObject({ note: 'half a paragraph' });
  });
});

/* ------------------------------------------------------------------ not kept */

describe('nothing is kept that was not typed', () => {
  it('so a pane nobody typed in shows what the bookmark holds now', async () => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    await mount();
    await select(one);
    await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes });
    await elsewhere({ type: 'UPDATE_ITEM', id: one, patch: { title: 'Newer', note: 'newer' } });
    await openFolder(recipes);
    await select(one);
    expect(shown()).toEqual({ title: 'Newer', note: 'newer', tags: '', tag: '' });
  });

  it('and text taken back by hand does not come back again', async () => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    await mount();
    await select(one);
    type('title', 'Typed');
    await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes });
    await openFolder(recipes);
    await select(one);
    expect(shown()).toMatchObject({ title: 'Typed' });
    type('title', 'One');

    await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: 'root' });
    await elsewhere({ type: 'UPDATE_ITEM', id: one, patch: { title: 'Newer' } });
    await nav('navAllBookmarks');
    await select(one);
    expect(shown()).toMatchObject({ title: 'Newer' });
  });
});

describe('leaving the bookmark in this window drops what was typed, as it always did', () => {
  it('also after it was kept, once it has been shown again', async () => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    const two = await addBookmark('Two');
    await mount();
    await select(one);
    type('note', 'typed for one');
    await elsewhere({ type: 'MOVE_ITEMS', ids: [one, two], parentId: recipes });
    await openFolder(recipes);
    await select(one);
    expect(shown()).toMatchObject({ note: 'typed for one' });
    await select(two);
    await select(one);
    expect(shown()).toMatchObject({ note: '' });
  });

  it.each<[string, (other: string, folder: string) => Promise<void>]>([
    ['for another row', (other) => select(other)],
    ['for a folder', (_other, folder) => openFolder(folder)],
    ['for Untagged', () => nav('navUntagged')],
    ['for a search', () => search('two')],
    ['for a tag', () => openTag()],
  ])('%s', async (_name, leave) => {
    const folder = await addFolder('Recipes');
    const one = await addBookmark('One');
    const two = await addBookmark('Two');
    await elsewhere({ type: 'TAG_ITEMS', ids: [two], add: ['news'], remove: [] });
    await mount();
    await select(one);
    type('note', 'typed and left');

    // Also while a change that has nothing to do with it is being drawn.
    const unrelated = mock.sendMessage({ type: 'VAULT_CHANGED' });
    await leave(two, folder);
    await unrelated;
    await settled();

    await nav('navAllBookmarks');
    await select(one);
    expect(shown()).toMatchObject({ title: 'One', note: '' });
  });

  it('for the folder under a search that was cleared', async () => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes });
    await mount();
    await search('one');
    await select(one);
    type('note', 'typed and left');

    // Escape in the box keeps the selection, and the top level does not list this bookmark. The
    // change announced in the same moment is about something else: the search is what took it away.
    const unrelated = mock.sendMessage({ type: 'VAULT_CHANGED' });
    await clearSearch();
    await unrelated;
    expect(row(one)).toBeNull();
    expect(shown()).toBeNull();

    await openFolder(recipes);
    await select(one);
    expect(shown()).toMatchObject({ note: '' });
  });
});

describe.each([
  ['answered before the page has drawn it', false],
  ['answered after', true],
])('so does a change made in this window that takes it out of the list, %s', (_when, slow) => {
  it.each<[string, (folder: string) => Promise<void>]>([
    [
      'Move to…',
      async (folder) => {
        await press('actionMove');
        await answer(folder);
      },
    ],
    [
      'a drop on a folder',
      async (folder) => {
        drop(document.querySelector('[role="option"][aria-selected="true"]')!, folder);
        await settled();
      },
    ],
  ])('%s', async (_name, move) => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    await mount();
    await select(one);
    type('note', 'typed and moved');
    // A change elsewhere that has come and gone says nothing about the next one.
    await addBookmark('Two');
    if (slow) slowAnswers();
    await move(recipes);
    expect((await stored(one))['path']).toMatchObject([{ id: recipes }]);
    expect(shown()).toBeNull();

    await openFolder(recipes);
    await select(one);
    expect(shown()).toMatchObject({ note: '' });
  });

  it.each<[string, () => Promise<void>, () => Promise<void>]>([
    [
      'tagged, under Untagged',
      () => nav('navUntagged'),
      async () => {
        await press('actionTag');
        await answer('reading');
      },
    ],
    [
      'its tag renamed, under that tag',
      () => openTag(),
      async () => {
        await press('tagEditAction');
        await answer('papers');
      },
    ],
    [
      'its tag deleted, under that tag',
      () => openTag(),
      async () => {
        await press('tagEditAction');
        await press('tagDeleteAction');
        await answer();
      },
    ],
    [
      'its folder renamed, in a search by folder',
      () => search('folder:recipes'),
      async () => {
        await press('folderEditAction');
        await answer('Food');
      },
    ],
    [
      'its folder deleted from around it',
      () => openFolder(document.querySelector<HTMLElement>('[role="treeitem"]')!.dataset['key']!),
      async () => {
        await press('folderEditAction');
        await press('folderDeleteAction');
        await press('folderDeleteReparent');
      },
    ],
  ])('%s', async (name, go, change) => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes });
    if (!name.startsWith('tagged')) {
      await elsewhere({ type: 'TAG_ITEMS', ids: [one], add: ['news'], remove: [] });
    }
    await mount();
    await go();
    await select(one);
    type('title', 'Typed and not saved');
    if (slow) slowAnswers();
    await change();
    expect(shown()).toBeNull();

    await search('example');
    await select(one);
    expect(shown()).toMatchObject({ title: 'One' });
  });

  it('but not one that leaves it there, and the next change elsewhere is one again', async () => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    await mount();
    await search('one');
    await select(one);
    type('note', 'still typing');
    if (slow) slowAnswers();
    await press('actionMove');
    await answer(recipes);
    expect(shown()).toMatchObject({ note: 'still typing' });

    await elsewhere({ type: 'UPDATE_ITEM', id: one, patch: { title: 'Two', url: 'https://example.com/2' } });
    expect(shown()).toBeNull();
    await openFolder(recipes);
    await select(one);
    expect(shown()).toMatchObject({ title: 'Two', note: 'still typing' });
  });
});

it('a change elsewhere that lands while one made here waits for its answer is still one', async () => {
  const recipes = await addFolder('Recipes');
  const one = await addBookmark('One');
  await mount();
  await select(one);
  type('note', 'typed for one');

  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((async (message: { type: string }) => {
    const answer = await mock.sendMessage(message);
    if (message.type === 'UPDATE_ITEM') await held;
    return answer;
  }) as never);
  await press('folderEditAction');
  await answer('Food');
  expect((await stored(recipes))['title']).toBe('Food');
  await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes });
  release();
  await settled();

  await openFolder(recipes);
  await select(one);
  expect(shown()).toMatchObject({ note: 'typed for one' });
});

describe.each([
  ['answered before the page has drawn it', false],
  ['answered after', true],
])('what is saved or deleted here is done with, %s', (_when, slow) => {
  it('a Save that takes the bookmark out of the list', async () => {
    const one = await addBookmark('One');
    await mount();
    if (slow) slowAnswers();
    await nav('navUntagged');
    await select(one);
    type('title', '  Saved  ');
    type('tag', 'reading');
    field('tag')!.blur();
    await save();
    expect(row(one)).toBeNull();
    expect(await stored(one)).toMatchObject({ title: 'Saved', tags: ['reading'] });
    await elsewhere({ type: 'UPDATE_ITEM', id: one, patch: { title: 'Newer' } });

    await nav('navAllBookmarks');
    await select(one);
    expect(shown()).toEqual({ title: 'Newer', note: '', tags: 'reading', tag: '' });
  });

  it('a Save that comes to what the vault held already', async () => {
    const one = await addBookmark('One');
    await mount();
    if (slow) slowAnswers();
    await select(one);
    type('title', '  One  ');
    await save();
    expect(shown()).toMatchObject({ title: 'One' });
  });

  it('a Save of edits that were kept: the pane shows what the vault made of them', async () => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    await mount();
    if (slow) slowAnswers();
    await select(one);
    type('title', '  Saved  ');
    await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes });
    await openFolder(recipes);
    await select(one);
    expect(shown()).toMatchObject({ title: '  Saved  ' });
    await save();
    expect(shown()).toMatchObject({ title: 'Saved' });

    await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: 'root' });
    await elsewhere({ type: 'UPDATE_ITEM', id: one, patch: { title: 'Newer' } });
    await nav('navAllBookmarks');
    await select(one);
    expect(shown()).toMatchObject({ title: 'Newer' });
  });

  it('but a Save costs no other bookmark what is waiting for it', async () => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    const two = await addBookmark('Two');
    await mount();
    await select(one);
    type('note', 'typed for one');
    await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes });
    await select(two);
    type('note', 'typed for two');
    await save();
    expect(await stored(two)).toMatchObject({ note: 'typed for two' });

    await openFolder(recipes);
    await select(one);
    expect(shown()).toMatchObject({ note: 'typed for one' });
  });

  it('nor what is in the pane by the time it is answered', async () => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    const two = await addBookmark('Two');
    await mount();
    await select(one);
    type('note', 'typed for one');
    await elsewhere({ type: 'MOVE_ITEMS', ids: [one, two], parentId: recipes });
    await openFolder(recipes);
    await select(two);
    type('note', 'typed for two');

    // The Save of the second is on its way while the first is selected, its text laid over it.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((async (message: { type: string }) => {
      if (message.type === 'UPDATE_ITEM') await held;
      return await mock.sendMessage(message);
    }) as never);
    await save();
    await select(one);
    expect(shown()).toMatchObject({ note: 'typed for one' });
    release();
    await until(() => document.querySelector('#vm-status')?.textContent === 'detailSaved', 'the save');
    expect(await stored(two)).toMatchObject({ note: 'typed for two' });
    expect(shown()).toMatchObject({ title: 'One', note: 'typed for one' });
  });

  it('and a refused Save keeps the text', async () => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    await mount();
    await select(one);
    type('note', 'typed for one');
    type('url', 'javascript:alert(1)');
    await save();
    expect(document.querySelector('#vm-status [role="alert"]')).not.toBeNull();
    expect(shown()).toMatchObject({ note: 'typed for one' });

    await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes });
    await openFolder(recipes);
    await select(one);
    expect(shown()).toMatchObject({ note: 'typed for one' });
    expect(field('url')!.value).toBe('javascript:alert(1)');
  });

  it('a delete of it here, undone', async () => {
    const one = await addBookmark('One');
    await mount();
    if (slow) slowAnswers();
    await select(one);
    type('note', 'typed and deleted');
    await press('actionDelete');
    await answer();
    expect(row(one)).toBeNull();
    await press('vaultUndo');
    await select(one);
    expect(shown()).toMatchObject({ note: '' });
  });

  it('a delete of it here while its edits were waiting, undone', async () => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    const two = await addBookmark('Two');
    await mount();
    await select(one);
    type('note', 'typed for one');
    await elsewhere({ type: 'MOVE_ITEMS', ids: [one, two], parentId: recipes });
    await openFolder(recipes);
    if (slow) slowAnswers();
    // Both at once, so its own pane is never drawn.
    await press('actionSelectAll');
    await press('actionDelete');
    await answer();
    await press('vaultUndo');
    await select(one);
    expect(shown()).toMatchObject({ title: 'One', note: '' });
  });

  it('a folder deleted here while its title was waiting, and brought back elsewhere', async () => {
    const recipes = await addFolder('Recipes');
    const cakes = await addFolder('Cakes');
    await elsewhere({ type: 'MOVE_ITEMS', ids: [cakes], parentId: recipes });
    await mount();
    await openFolder(recipes);
    await select(cakes);
    type('title', 'Cakes and pies');
    await elsewhere({ type: 'MOVE_ITEMS', ids: [cakes], parentId: 'root' });
    if (slow) slowAnswers();
    // From the tree, so its own pane is never drawn.
    document.querySelector<HTMLElement>(`[data-key="${cakes}"] .vm-tree-edit`)!.click();
    await settled();
    await press('folderDeleteAction');
    await press('folderDeleteRecursive');
    await elsewhere({ type: 'RESTORE_ITEMS', ids: [cakes] });
    await nav('navAllBookmarks');
    await select(cakes);
    expect(shown()).toMatchObject({ title: 'Cakes' });
  });
});

/* ------------------------------------------------------------------ a lock */

describe('a lock forgets what was typed', () => {
  /** Everything in `page`, typed text included. */
  function text(page: HTMLElement): string {
    const boxes = [...page.querySelectorAll<HTMLInputElement>('input, textarea')];
    return [page.textContent, ...boxes.map((box) => box.value)].join('\n');
  }

  it.each<[string, boolean, boolean]>([
    ['waiting for its bookmark', true, false],
    ['waiting for its bookmark, with a repaint under way', true, true],
    ['in the pane on screen', false, false],
    ['in the pane on screen, with a repaint under way', false, true],
  ])('%s', async (_name, waiting, repainting) => {
    const recipes = await addFolder('Recipes');
    const one = await addBookmark('One');
    await mount();
    await select(one);
    type('note', 'typed, never saved');
    if (waiting) await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes });
    const page = document.querySelector<HTMLElement>('.vm-layout')!;

    // A repaint begun just before the lock is answered after it, and it keeps nothing.
    if (repainting) void mock.sendMessage({ type: 'VAULT_CHANGED' });
    await elsewhere({ type: 'LOCK' });
    expect(page.isConnected).toBe(false);
    expect(document.body.textContent).toContain('managerLocked');
    expect(text(page)).not.toContain('never saved');

    // The page stays locked, but what it was still listens: it takes the bookmark out of its list
    // and back again, and selecting it there shows what the vault has.
    await elsewhere({ type: 'UNLOCK', password: PASSWORD });
    if (!waiting) await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: recipes });
    await elsewhere({ type: 'MOVE_ITEMS', ids: [one], parentId: 'root' });
    await select(one, page);
    expect(shown(page)).toMatchObject({ title: 'One', note: '' });
    expect(text(page)).not.toContain('never saved');
    expect(document.body.textContent).toContain('managerLocked');
  });
});
