/**
 * The line said after a copy from Chrome's bookmarks, and the deletion offered right after it,
 * agree about what the vault holds (ARCHITECTURE §11.1).
 *
 * A bookmark that matches a saved one apart from its anchor is a duplicate by the key, and the
 * import does not copy it; but the vault holds no copy of its address either, so the deletion keeps
 * it in Chrome. The line after the import counted it among the bookmarks "already in the vault",
 * and the confirmation one step later said the import had skipped it — a page in no vault before or
 * after the import, in §11.1's own mail example.
 *
 * Driven end to end — the real worker over `test/mocks/chrome.ts`, the real screen in jsdom —
 * because the defect was in what the screen made of the worker's answer, and
 * `native-delete.test.ts` answers `IMPORT_NATIVE` with a stub that never holds a duplicate back.
 */

// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  installChromeMock,
  uninstallChromeMock,
  type ChromeMock,
  type MockBookmarkNode,
} from '../../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';

let mock: ChromeMock;
let seededLocal: Record<string, unknown>;
let seededSession: Record<string, unknown>;
/** Everything the screen announced, as `say` received it. */
let said: string[];

/** Chrome's bar holding these bookmarks, and one more that no test ticks. */
function chromeBar(bookmarks: MockBookmarkNode[]): MockBookmarkNode[] {
  return [
    {
      id: '0',
      title: '',
      children: [
        {
          id: '1',
          title: 'Bookmarks bar',
          // Left unticked, so the bar is never ticked whole. A ticked bookmark still brings it
          // along (`expandSelection`), and the first copy files it as a folder.
          children: [
            ...bookmarks,
            { id: '19', title: 'Unticked', url: 'https://unticked.example/' },
          ],
        },
      ],
    },
  ];
}

async function startWorker(): Promise<void> {
  mock.terminateWorker();
  vi.resetModules();
  await import('../../../src/background/index.js');
}

async function send(message: unknown): Promise<Record<string, unknown>> {
  return (await mock.sendMessage(message)) as Record<string, unknown>;
}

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

/** The screen, once the picker has painted. */
async function screen(): Promise<HTMLElement> {
  const { ioScreen } = await import('../../../src/manager/io.js');
  const root = ioScreen({
    say: (text) => said.push(text),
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

function tick(root: HTMLElement, ...ids: string[]): void {
  for (const id of ids) {
    const box = root.querySelector<HTMLInputElement>(`#vm-native-${id}`);
    if (box === null) throw new Error(`no checkbox for ${id}`);
    box.click();
  }
}

function press(root: HTMLElement, label: string): void {
  const found = [...root.querySelectorAll('button')].find((button) => button.textContent === label);
  if (found === undefined) throw new Error(`no ${label} button`);
  found.click();
}

/** Copy what is ticked into the vault and hand back what the screen said about it. */
async function importTicked(root: HTMLElement): Promise<string[]> {
  const before = root.querySelector('.vm-native-tree');
  press(root, 'ioNativeImportButton');
  await vi.waitFor(() => {
    const after = root.querySelector('.vm-native-tree');
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });
  const lines = [...said];
  said.length = 0;
  return lines;
}

/** Press Delete and hand back the confirmation's body, one string per line. */
async function deleteConfirmation(root: HTMLElement): Promise<string[]> {
  press(root, 'ioNativeDeleteButton');
  await vi.waitFor(() => {
    expect(document.querySelector('dialog')?.open).toBe(true);
  });
  return [...(document.querySelector('dialog')?.querySelectorAll('p') ?? [])].map(
    (line) => line.textContent,
  );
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
  mock = installChromeMock({ grantedPermissions: ['bookmarks'] });
  await mock.storage.local.set(structuredClone(seededLocal));
  await mock.storage.session.set(structuredClone(seededSession));
  // The mock answers with the bare key. The numbers are the point here, so they are kept.
  vi.spyOn(chrome.i18n, 'getMessage').mockImplementation(
    (key: string, substitutions?: string | (string | number)[]) =>
      substitutions === undefined ? key : `${key}(${[substitutions].flat().join(',')})`,
  );
  shimDialog();
  document.body.replaceChildren();
  said = [];
  await startWorker();
});

afterEach(async () => {
  // Drain before tearing down, as `repaint.test.ts` does: a coalesced write left in flight lands in
  // the next test's storage.
  const session = await import('../../../src/background/session.js');
  await (await session.currentRepository())?.flush();
  (await import('../../../src/sync/engine.js')).resetSync();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  uninstallChromeMock();
});

afterAll(() => {
  uninstallChromeMock();
});

/* ------------------------------------------------------------------ the line */

describe('the line said after a copy from Chrome', () => {
  it('does not say a bookmark the vault holds another anchor of was already in it', async () => {
    await send({ type: 'ADD_URL', url: 'https://docs.example/guide', title: 'Guide' });
    await send({ type: 'ADD_URL', url: 'https://plain.example/', title: 'Plain' });
    mock.bookmarkRoots.splice(
      0,
      mock.bookmarkRoots.length,
      ...chromeBar([
        // The same page by the key, but not an address the vault holds: held back.
        { id: '10', title: 'Install', url: 'https://docs.example/guide#install' },
        // An address the vault holds: in the vault already.
        { id: '11', title: 'Plain', url: 'https://plain.example/' },
        // An address the vault cannot save.
        { id: '12', title: 'Script', url: 'javascript:alert(1)' },
      ]),
    );
    const root = await screen();
    tick(root, '10', '11', '12');

    expect(await importTicked(root)).toEqual([
      'ioNativeImportedBookmarks_other(0) ioNativeImportedFolders_one(1) ' +
        'ioNativeImportedDuplicates_one(1) ioNativeImportedHeldBack_one(1) ' +
        'ioNativeImportedRefused_one(1)',
    ]);

    // The deletion keeps both bookmarks the vault has no copy of in Chrome: the held-back one and
    // the refused one, the two numbers above added up.
    tick(root, '10', '11', '12');
    expect(await deleteConfirmation(root)).toContain('ioNativeDeleteKept_other(2)');
  }, 15_000);

  it('says nothing is already in the vault when two anchors of one page arrive together', async () => {
    // §11.1's example: two mail labels, into an empty vault. The first is copied; the second is a
    // duplicate by the key, and a page that is in no vault before the import or after it.
    mock.bookmarkRoots.splice(
      0,
      mock.bookmarkRoots.length,
      ...chromeBar([
        { id: '10', title: 'Inbox', url: 'https://mail.example/#inbox' },
        { id: '11', title: 'Receipts', url: 'https://mail.example/#label/Receipts' },
      ]),
    );
    const root = await screen();
    tick(root, '10', '11');

    expect(await importTicked(root)).toEqual([
      'ioNativeImportedBookmarks_one(1) ioNativeImportedFolders_one(1) ' +
        'ioNativeImportedHeldBack_one(1)',
    ]);
    expect(await send({ type: 'GET_TREE' })).toMatchObject({ total: 1 });
  }, 15_000);

  it('still says an address the vault holds was already in it', async () => {
    await send({ type: 'ADD_URL', url: 'https://docs.example/guide#install', title: 'Install' });
    mock.bookmarkRoots.splice(
      0,
      mock.bookmarkRoots.length,
      ...chromeBar([
        { id: '10', title: 'Install', url: 'https://docs.example/guide#install' },
        // Only a campaign parameter apart, which the strip takes off: the same address.
        {
          id: '11',
          title: 'Install',
          url: 'https://docs.example/guide?utm_source=newsletter#install',
        },
      ]),
    );
    const root = await screen();
    tick(root, '10', '11');

    expect(await importTicked(root)).toEqual([
      'ioNativeImportedBookmarks_other(0) ioNativeImportedFolders_one(1) ' +
        'ioNativeImportedDuplicates_other(2)',
    ]);
  }, 15_000);
});
