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

import { deleteNative, readNativeTree } from '../../../src/import/native-bookmarks.js';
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
/** Everything the screen announced, as `say` received it. */
let said: { text: string; kind: string | undefined }[];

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
  said = [];

  onRequest(async (request) => {
    switch (request.type) {
      case 'NATIVE_TREE':
        return { type: 'NATIVE_TREE_STATE', granted: true, nodes: await readNativeTree() };
      case 'DELETE_NATIVE':
        sent.push([...request.ids]);
        return { type: 'NATIVE_DELETE', ...(await deleteNative(request.ids)) };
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

function pressDelete(root: HTMLElement): void {
  const found = [...root.querySelectorAll('button')].find(
    (button) => button.textContent === 'ioNativeDeleteButton',
  );
  if (found === undefined) throw new Error('no delete button');
  found.click();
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
