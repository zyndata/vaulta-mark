/**
 * After a lock the manager page holds nothing of the vault (ARCHITECTURE §7.4).
 *
 * Nothing was ever on screen: the page blanks itself on the broadcast. What stayed was in its memory
 * — the list, the folder tree, the open bookmark, the search — for as long as the tab was left
 * open, and only a heap snapshot can say that it no longer does. So this takes two, of the real
 * page in a real Chromium: one before the lock, to show that the snapshot would find each marker,
 * and one after.
 *
 * Every page of an extension shares one renderer process, and so one JavaScript heap, with the
 * others and with what Playwright runs in them. The vault is therefore filled from a page that is
 * closed before the manager opens, the markers are never part of a locator or of an `evaluate` here,
 * and what is typed goes in as keyboard input.
 */

import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';

import { extensionArgs } from './harness.js';

const DIST = fileURLToPath(new URL('../../dist', import.meta.url));
const PASSWORD = 'correct horse battery staple';

/** Words that are nowhere in the product, one for each thing a lock has to take. */
const MARKS = {
  title: 'zqtitle',
  address: 'zqaddress',
  note: 'zqnote',
  tag: 'zqtag',
  folder: 'zqfolder',
  search: 'zqsearch',
  typed: 'zqtyped',
};

let context: BrowserContext;
let userDataDir: string;
let extensionId: string;

test.beforeEach(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), 'vaultamark-e2e-'));
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    args: extensionArgs(DIST),
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  extensionId = new URL(worker.url()).host;
});

test.afterEach(async () => {
  await context.close();
  await rm(userDataDir, { recursive: true, force: true });
});

async function openManager(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/manager.html`);
  return page;
}

/** Three bookmarks in a folder, all found by the search. */
async function fillTheVault(): Promise<void> {
  const page = await openManager();
  await page.evaluate(
    async ([password, marks]) => {
      const ask = async (message: unknown): Promise<Record<string, unknown>> =>
        await chrome.runtime.sendMessage(message);
      await ask({ type: 'CREATE_VAULT', password });
      const folder = await ask({ type: 'CREATE_FOLDER', title: `${marks.folder} one` });
      for (const name of ['one', 'two', 'three']) {
        const added = await ask({
          type: 'ADD_URL',
          url: `https://vaultamark-e2e.invalid/${marks.address}-${name}`,
          title: `${marks.title} ${name}`,
        });
        const { id } = added['item'] as { id: string };
        const note = `${marks.note} and ${marks.search}`;
        await ask({ type: 'UPDATE_ITEM', id, patch: { note, tags: [marks.tag] } });
        await ask({ type: 'MOVE_ITEMS', ids: [id], parentId: folder['id'] });
      }
    },
    [PASSWORD, MARKS] as const,
  );
  await page.close();
}

/** Empty the note of a bookmark from another page, which takes it out of the search. */
async function emptyNoteElsewhere(id: string): Promise<void> {
  const page = await openManager();
  await page.evaluate(async (target) => {
    await chrome.runtime.sendMessage({ type: 'UPDATE_ITEM', id: target, patch: { note: '' } });
  }, id);
  await page.close();
}

/** Which of the {@link MARKS} are in the page's JavaScript heap, after a garbage collection. */
async function held(page: Page): Promise<string[]> {
  const cdp = await context.newCDPSession(page);
  const chunks: string[] = [];
  cdp.on('HeapProfiler.addHeapSnapshotChunk', ({ chunk }) => chunks.push(chunk));
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  await cdp.detach();
  const { strings } = JSON.parse(chunks.join('')) as { strings: string[] };
  return Object.entries(MARKS)
    .filter(([, mark]) => strings.some((text) => text.includes(mark)))
    .map(([name]) => name);
}

/**
 * The manager in the middle of things: a search, a bookmark of it open, the text typed into another
 * one kept for it (ACCESSIBILITY §2.3), and a deleted one's undo on offer.
 */
async function busyManager(): Promise<Page> {
  const manager = await openManager();
  for (const page of context.pages()) if (page !== manager) await page.close();
  const rows = manager.locator('.vm-row');

  await manager.locator('.vm-search').click();
  await manager.keyboard.insertText(MARKS.search);
  await expect(rows).toHaveCount(3);
  await rows.first().click();
  await manager.locator('.vm-detail textarea').click();
  await manager.keyboard.insertText(MARKS.typed);
  await emptyNoteElsewhere((await rows.first().getAttribute('id')) ?? '');
  await expect(rows).toHaveCount(2);

  await rows.first().click();
  await manager.keyboard.press('Delete');
  await manager.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  await expect(manager.locator('.vm-detail textarea')).toBeVisible();
  await expect(manager.locator('.vm-toast')).toBeVisible();
  return manager;
}

async function lock(manager: Page): Promise<void> {
  await manager.getByRole('button', { name: 'Lock', exact: true }).click();
  await expect(manager.getByText('The vault is locked.')).toBeVisible();
}

/** Lock from another page. The manager is not touched, as it is not by the clock or by the popup. */
async function lockElsewhere(manager: Page): Promise<void> {
  const page = await openManager();
  await page.evaluate(() => chrome.runtime.sendMessage({ type: 'LOCK' }));
  await page.close();
  await expect(manager.getByText('The vault is locked.')).toBeVisible();
}

test('a lock leaves nothing of the vault in the memory of the manager page', async () => {
  await fillTheVault();
  const manager = await busyManager();
  expect(await held(manager)).toEqual(Object.keys(MARKS));

  await lock(manager);
  expect(await held(manager)).toEqual([]);
});

test('nor does one that catches a request the worker has not answered', async () => {
  await fillTheVault();
  // A sync with Google's consent window open can take minutes; this one takes for ever.
  await context.addInitScript(() => {
    const { runtime } = chrome;
    const ask: (message: unknown) => Promise<unknown> = runtime.sendMessage.bind(runtime);
    const waiting: unknown[] = [];
    Object.assign(window, { waiting });
    runtime.sendMessage = ((message: { type: string }) =>
      message.type === 'SYNC_NOW'
        ? new Promise((resolve) => waiting.push(resolve))
        : ask(message)) as never;
  });
  const manager = await busyManager();
  await manager.locator('.vm-sync-slot button').first().click();
  expect(await held(manager)).toEqual(Object.keys(MARKS));

  await lock(manager);
  const waiting = await manager.evaluate(() => Reflect.get(window, 'waiting') as unknown[]);
  expect(waiting).toHaveLength(1);
  expect(await held(manager)).toEqual([]);
});

/*
 * What was clicked, right-clicked or dragged last stays in Chrome's own hands until the next time,
 * off the page or not, and everything it was part of with it. Pressing the manager's own Lock button
 * is a next time, so here the lock comes from elsewhere.
 */
const LAST_TOUCHED: [string, (manager: Page) => Promise<void>][] = [
  // `busyManager` has just done it, and a second click this soon would open the bookmark.
  ['a bookmark was clicked', () => Promise.resolve()],
  [
    'a field was right-clicked',
    (manager) => manager.locator('.vm-detail textarea').click({ button: 'right' }),
  ],
  [
    'a folder was dragged',
    (manager) => manager.locator('.vm-tree-row').dragTo(manager.locator('.vm-search')),
  ],
];

for (const [what, touch] of LAST_TOUCHED) {
  test(`nor does one from elsewhere, where ${what} last`, async () => {
    await fillTheVault();
    const manager = await busyManager();
    await touch(manager);
    expect(await held(manager)).toEqual(Object.keys(MARKS));

    await lockElsewhere(manager);
    expect(await held(manager)).toEqual([]);
  });
}
