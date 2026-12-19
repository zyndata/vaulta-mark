/**
 * Deleting the originals, driven through the screen: tick, press, read the confirmation, confirm,
 * and look at what `chrome.bookmarks.removeTree` was actually asked for.
 *
 * The case this file exists for is Chrome's own folders. They are the top level of the picker, and
 * the picker's bookkeeping ticks one whenever everything inside it is ticked — so "delete my whole
 * Bookmarks bar" is the most natural selection there is. Pruned to its topmost ids, that selection
 * was the bar alone, which Chrome refuses to remove: the confirmation promised every bookmark in it,
 * the result said one thing had failed, and every one of them stayed in the omnibox. The last
 * bookmark in a built-in folder could not be deleted from here at all, because ticking it ticks the
 * folder.
 *
 * The worker's half is two pass-throughs (`background/io.ts`, `nativeTree` and `deleteFromNative`),
 * so the router below answers with the real `readNativeTree` and `deleteNative` over the mocked
 * `chrome.bookmarks` rather than standing up an unlocked vault for them to check. Not an E2E for the
 * reason `native-tree.test.ts` gives: the picker needs a permission prompt no automation can accept.
 */

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  deleteNative,
  expandSelection,
  flattenTree,
  readNativeTree,
} from '../../../src/import/native-bookmarks.js';
import { onRequest } from '../../../src/shared/messages.js';
import {
  installChromeMock,
  uninstallChromeMock,
  type ChromeMock,
  type MockBookmarkNode,
} from '../../mocks/chrome.js';

/** Chrome's shape: the unnamed root, the bar with a nested folder, and "Other bookmarks". */
const TREE: MockBookmarkNode[] = [
  {
    id: '0',
    title: '',
    children: [
      {
        id: '1',
        title: 'Bookmarks bar',
        children: [
          { id: '10', title: 'Example', url: 'https://example.com/' },
          {
            id: '11',
            title: 'Work',
            children: [
              { id: '110', title: 'Spec', url: 'https://example.com/spec' },
              { id: '111', title: 'Notes', url: 'https://example.com/notes' },
            ],
          },
        ],
      },
      {
        id: '2',
        title: 'Other bookmarks',
        children: [{ id: '20', title: 'Elsewhere', url: 'https://elsewhere.test/' }],
      },
    ],
  },
];

let mock: ChromeMock;
/** The `ids` of every `DELETE_NATIVE` the screen sent, in order. */
let sent: string[][];
/** The `ids` of every `IMPORT_NATIVE` the screen sent, in order. */
let imported: string[][];
/** Everything the screen announced, as `say` received it. */
let said: { text: string; kind: string | undefined }[];
/** How many bookmarks the next `IMPORT_NATIVE` answers were already in the vault. */
let duplicatesNext: number;

/** jsdom's `<dialog>` is inert. Enough of one to open it and close it — see `dialog.test.ts`. */
function shimDialog(): void {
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
}

beforeEach(() => {
  mock = installChromeMock({ grantedPermissions: ['bookmarks'] });
  mock.bookmarkRoots.splice(0, mock.bookmarkRoots.length, ...structuredClone(TREE));
  // The mock answers with the bare key. The numbers are the point here, so they are kept.
  vi.spyOn(chrome.i18n, 'getMessage').mockImplementation(
    (key: string, substitutions?: string | (string | number)[]) =>
      substitutions === undefined ? key : `${key}(${[substitutions].flat().join(',')})`,
  );
  shimDialog();
  document.body.replaceChildren();
  sent = [];
  imported = [];
  said = [];
  duplicatesNext = 0;
  // The page remembers what an import skipped for as long as it is open; each test is a new page.
  vi.resetModules();

  onRequest(async (request) => {
    switch (request.type) {
      case 'NATIVE_TREE':
        return { type: 'NATIVE_TREE_STATE', granted: true, nodes: await readNativeTree() };
      case 'DELETE_NATIVE':
        sent.push([...request.ids]);
        return { type: 'NATIVE_DELETE', ...(await deleteNative(request.ids)) };
      case 'IMPORT_NATIVE': {
        // The worker's answer, as far as this screen reads it: what the selection closed over, and
        // which of it the add gate refuses — here, the bookmarklets (`native-bookmarks.test.ts`
        // covers the gate itself).
        imported.push([...request.ids]);
        const tree = await readNativeTree();
        const wanted = expandSelection(tree, request.ids);
        const skippedIds = flattenTree(tree)
          .filter((node) => wanted.has(node.id) && node.url?.startsWith('javascript:') === true)
          .map((node) => node.id);
        return {
          type: 'NATIVE_IMPORT',
          bookmarks: 0,
          folders: 0,
          duplicates: duplicatesNext,
          skipped: skippedIds.length,
          skippedIds,
        };
      }
      default:
        // Backup and restore paint their own corners of the screen; nothing here needs them.
        return { type: 'ERROR', code: 'UNKNOWN' };
    }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  uninstallChromeMock();
});

/** The screen, once the picker has painted. */
async function screen(): Promise<HTMLElement> {
  const { ioScreen } = await import('../../../src/manager/io.js');
  const root = ioScreen({
    say: (text, kind) => said.push({ text, kind }),
    onBack: () => undefined,
    onVaultChanged: () => undefined,
    onConflicts: () => undefined,
  });
  document.body.append(root);
  await vi.waitFor(() => {
    expect(root.querySelector('.vm-native-tree')).not.toBeNull();
  });
  return root;
}

function tick(root: HTMLElement, id: string): void {
  const box = root.querySelector<HTMLInputElement>(`#vm-native-${id}`);
  if (box === null) throw new Error(`no checkbox for ${id}`);
  box.click();
}

function press(root: HTMLElement, label: string): void {
  const found = [...root.querySelectorAll('button')].find((button) => button.textContent === label);
  if (found === undefined) throw new Error(`no ${label} button`);
  found.click();
}

function pressDelete(root: HTMLElement): void {
  press(root, 'ioNativeDeleteButton');
}

/**
 * Copy what is ticked into the vault, wait for the tree the screen paints afterwards, and hand back
 * what it said about the import.
 */
async function importTicked(root: HTMLElement): Promise<string[]> {
  const before = root.querySelector('.vm-native-tree');
  press(root, 'ioNativeImportButton');
  await vi.waitFor(() => {
    const after = root.querySelector('.vm-native-tree');
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });
  const lines = said.map(({ text }) => text);
  said.length = 0;
  return lines;
}

function box(root: HTMLElement, id: string): HTMLInputElement {
  const found = root.querySelector<HTMLInputElement>(`#vm-native-${id}`);
  if (found === null) throw new Error(`no checkbox for ${id}`);
  return found;
}

/** The open confirmation's body, one string per line. */
function confirmationBody(): string[] {
  return [...(document.querySelector('dialog')?.querySelectorAll('p') ?? [])].map(
    (line) => line.textContent,
  );
}

/** The open confirmation's heading, once it is up. */
async function confirmation(): Promise<string> {
  let heading = '';
  await vi.waitFor(() => {
    const dialog = document.querySelector('dialog');
    expect(dialog?.open).toBe(true);
    heading = dialog?.querySelector('h2')?.textContent ?? '';
  });
  return heading;
}

async function confirm(): Promise<void> {
  document
    .querySelector('dialog form')
    ?.dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => {
    expect(said).not.toHaveLength(0);
  });
}

describe('deleting a whole built-in folder', () => {
  it('deletes what is inside it, and promises exactly that', async () => {
    const root = await screen();
    tick(root, '1');
    pressDelete(root);

    // Four things go — the bookmark, the folder, and the two inside the folder. The bar itself is
    // not one of them: Chrome will not remove it, so the count must not include it.
    expect(await confirmation()).toBe('ioNativeDeleteHeading_other(4)');
    await confirm();

    expect(sent).toEqual([['10', '11']]);
    expect(mock.removedBookmarks).toEqual(['10', '11']);
    // Nothing Chrome would refuse was asked for, so there is no refusal to report.
    expect(said).toHaveLength(1);
    expect(said[0]?.text).not.toContain('ioNativeDeleteFailed');
    expect(said[0]?.kind).toBeUndefined();
  });

  it('does the same when everything in it was ticked one by one', async () => {
    // Ticking the last child fills the bar's own box in, which puts the bar in the selection.
    const root = await screen();
    tick(root, '10');
    tick(root, '11');
    pressDelete(root);
    await confirmation();
    await confirm();

    expect(sent).toEqual([['10', '11']]);
    expect(mock.removedBookmarks).toEqual(['10', '11']);
  });

  it('can delete the last bookmark in a built-in folder', async () => {
    // A bar holding one bookmark: ticking it ticks the bar, every time. Before, that made the one
    // bookmark impossible to delete from here.
    const [realRoot] = mock.bookmarkRoots;
    const bar = realRoot?.children?.[0];
    if (bar === undefined) throw new Error('fixture has no bar');
    bar.children = [{ id: '10', title: 'Example', url: 'https://example.com/' }];

    const root = await screen();
    tick(root, '10');
    pressDelete(root);
    expect(await confirmation()).toBe('ioNativeDeleteHeading_one(1)');
    await confirm();

    expect(mock.removedBookmarks).toEqual(['10']);
  });

  it('says there is nothing to delete when the folder ticked is empty', async () => {
    const [realRoot] = mock.bookmarkRoots;
    const other = realRoot?.children?.[1];
    if (other === undefined) throw new Error('fixture has no "Other bookmarks"');
    other.children = [];

    const root = await screen();
    tick(root, '2');
    pressDelete(root);

    expect(document.querySelector('dialog')).toBeNull();
    expect(said).toEqual([{ text: 'ioNativeDeleteOnlyBuiltIn', kind: 'danger' }]);
    expect(sent).toEqual([]);
  });
});

describe('deleting inside a built-in folder', () => {
  it('still names a ticked folder once, and nothing under it', async () => {
    const root = await screen();
    tick(root, '11');
    pressDelete(root);
    expect(await confirmation()).toBe('ioNativeDeleteHeading_other(3)');
    await confirm();

    expect(sent).toEqual([['11']]);
    expect(mock.removedBookmarks).toEqual(['11']);
  });
});

describe('after an import that skipped something', () => {
  /*
   * The screen offers the deletion right after the import, and a bookmark the import skipped — a
   * bookmarklet here; a Chrome page, a local file or an address over the limit alike — went with
   * whatever was ticked. Deleted from Chrome and never copied, it was then nowhere. The deletion
   * now unticks it, and the folders holding it, and says how many stay in Chrome.
   */
  beforeEach(() => {
    const work = mock.bookmarkRoots[0]?.children?.[0]?.children?.[1];
    if (work?.children === undefined) throw new Error('fixture has no "Work" folder');
    work.children.push({ id: '112', title: 'Script', url: 'javascript:alert(1)' });
  });

  it('leaves it in Chrome, with the folders that hold it, and says so', async () => {
    const root = await screen();
    tick(root, '1');
    await importTicked(root);
    expect(imported).toHaveLength(1);

    tick(root, '1');
    pressDelete(root);
    // The bar, Work and the bookmarklet stay: three of the six rows ticked are not counted.
    expect(await confirmation()).toBe('ioNativeDeleteHeading_other(3)');
    expect(confirmationBody()).toContain('ioNativeDeleteKept_one(1)');
    expect(box(root, '112').checked).toBe(false);
    expect(box(root, '11').checked).toBe(false);
    expect(box(root, '11').indeterminate).toBe(true);
    expect(box(root, '1').checked).toBe(false);
    await confirm();

    // Work is not named — `removeTree` would take the bookmarklet with it — its two others are.
    expect(sent).toEqual([['10', '110', '111']]);
    expect(mock.removedBookmarks).toEqual(['10', '110', '111']);
  });

  it('asks nothing when it is all that was ticked', async () => {
    const root = await screen();
    tick(root, '112');
    await importTicked(root);

    tick(root, '112');
    pressDelete(root);

    expect(document.querySelector('dialog')).toBeNull();
    expect(said).toEqual([{ text: 'ioNativeDeleteKept_one(1)', kind: 'danger' }]);
    expect(box(root, '112').checked).toBe(false);
    expect(sent).toEqual([]);
  });

  it('still knows when the screen is opened again', async () => {
    // Back to the list to check the bookmarks came across, as the confirmation asks, and back.
    const first = await screen();
    tick(first, '11');
    await importTicked(first);
    first.remove();

    const root = await screen();
    tick(root, '11');
    pressDelete(root);
    expect(await confirmation()).toBe('ioNativeDeleteHeading_other(2)');
    await confirm();

    expect(sent).toEqual([['110', '111']]);
  });

  it('lets go of one a later import took', async () => {
    // Its address fixed in Chrome, the bookmark is ticked and copied in again — the vault holds it
    // now, so it is no longer something the import skipped, and it may go.
    const root = await screen();
    tick(root, '112');
    await importTicked(root);
    const script = mock.bookmarkRoots[0]?.children?.[0]?.children?.[1]?.children?.[2];
    if (script?.id !== '112') throw new Error('fixture has no bookmarklet');
    script.url = 'https://example.com/now-fine';
    tick(root, '112');
    await importTicked(root);

    tick(root, '112');
    pressDelete(root);
    expect(await confirmation()).toBe('ioNativeDeleteHeading_one(1)');
    expect(confirmationBody().some((line) => line.startsWith('ioNativeDeleteKept'))).toBe(false);
    await confirm();

    expect(sent).toEqual([['112']]);
  });

  it('keeps one a later import did not cover', async () => {
    const root = await screen();
    tick(root, '112');
    await importTicked(root);
    tick(root, '10');
    await importTicked(root);

    tick(root, '11');
    pressDelete(root);
    expect(await confirmation()).toBe('ioNativeDeleteHeading_other(2)');
    expect(confirmationBody()).toContain('ioNativeDeleteKept_one(1)');
    await confirm();

    expect(sent).toEqual([['110', '111']]);
  });

  it('keeps one a later import skipped again', async () => {
    const root = await screen();
    tick(root, '112');
    await importTicked(root);
    tick(root, '11');
    await importTicked(root);

    tick(root, '11');
    pressDelete(root);
    expect(await confirmation()).toBe('ioNativeDeleteHeading_other(2)');
    await confirm();

    expect(sent).toEqual([['110', '111']]);
  });

  it('deletes what was ticked as before when nothing was skipped', async () => {
    const root = await screen();
    tick(root, '10');
    await importTicked(root);

    tick(root, '10');
    pressDelete(root);
    expect(await confirmation()).toBe('ioNativeDeleteHeading_one(1)');
    expect(confirmationBody().some((line) => line.startsWith('ioNativeDeleteKept'))).toBe(false);
    await confirm();

    expect(sent).toEqual([['10']]);
  });
});

describe('the line said after an import', () => {
  /*
   * One sentence used to count the duplicates and the addresses the vault cannot save together, as
   * "skipped", while the deletion that follows keeps back only what the vault has no copy of — so
   * after one import the two numbers could differ. Each is its own sentence now, and a count of
   * zero is not said at all. The stub's duplicates all have their address in the vault; one held
   * back for its anchor is `native-import-summary.test.ts`'s, over the real worker.
   */
  beforeEach(() => {
    const work = mock.bookmarkRoots[0]?.children?.[0]?.children?.[1];
    if (work?.children === undefined) throw new Error('fixture has no "Work" folder');
    work.children.push({ id: '112', title: 'Script', url: 'javascript:alert(1)' });
  });

  it('counts what was already in the vault apart from what cannot be saved', async () => {
    duplicatesNext = 2;
    const root = await screen();
    tick(root, '1');

    expect(await importTicked(root)).toEqual([
      'ioNativeImportedBookmarks_other(0) ioNativeImportedFolders_other(0) ' +
        'ioNativeImportedDuplicates_other(2) ioNativeImportedRefused_one(1)',
    ]);

    // The deletion keeps back the one the summary said cannot be saved, and none of the duplicates.
    tick(root, '1');
    pressDelete(root);
    await confirmation();
    expect(confirmationBody()).toContain('ioNativeDeleteKept_one(1)');
  });

  it('says nothing of duplicates when there were none', async () => {
    const root = await screen();
    tick(root, '112');

    expect(await importTicked(root)).toEqual([
      'ioNativeImportedBookmarks_other(0) ioNativeImportedFolders_other(0) ' +
        'ioNativeImportedRefused_one(1)',
    ]);
  });

  it('says nothing of refused addresses when there were none', async () => {
    duplicatesNext = 3;
    const root = await screen();
    tick(root, '10');

    expect(await importTicked(root)).toEqual([
      'ioNativeImportedBookmarks_other(0) ioNativeImportedFolders_other(0) ' +
        'ioNativeImportedDuplicates_other(3)',
    ]);
  });
});
