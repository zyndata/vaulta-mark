/**
 * What only a real layout can say about the manager's main screen: that nothing is pushed out of the
 * window, nothing is drawn over anything else, and nothing moves under the pointer.
 *
 * jsdom has no boxes, so all of it is true or false only here. In both shipped languages, because
 * every one of these began as a line that fits in English and does not in Polish, or the other way
 * round. What the same screens *do* is in `test/unit/manager/`.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';

import { extensionArgs } from './harness.js';

const DIST = fileURLToPath(new URL('../../dist', import.meta.url));

const PASSWORD = 'correct horse battery staple';

const LANGUAGES = [
  { name: 'English', lang: 'en-US', locale: 'en-US' },
  { name: 'Polish', lang: 'pl', locale: 'pl-PL' },
] as const;

/** A whole screen, a laptop's, and what is left of one beside another window. */
const WIDTHS = [1440, 1280, 1100, 1024, 960, 853, 768, 640];

const HEIGHT = 800;

/** Nothing wrong, the shortest thing that can be, and the longest. */
const SYNC_ERRORS = [null, 'OFFLINE', 'VAULT_MISMATCH'] as const;

/** One word, at the limit of what a tag may be. */
const LONG_TAG = 'x'.repeat(64);

let context: BrowserContext;
let userDataDir: string;
let extensionId: string;
let ids: { readonly tagged: string; readonly folder: string };

/**
 * The manager, its sync status as given: an error takes a network that is down, or a second vault.
 *
 * `SYNC_CHANGED` is kept from the page as well, or a sync that ends while it is open would put the
 * real status back.
 */
async function openManager(options: { width?: number; error?: string | null } = {}): Promise<Page> {
  const page = await context.newPage();
  await page.setViewportSize({ width: options.width ?? 1280, height: HEIGHT });
  if (options.error !== undefined) {
    await page.addInitScript((error) => {
      const runtime = chrome.runtime as unknown as {
        sendMessage: (message: unknown) => Promise<unknown>;
        onMessage: { addListener: (listener: (message: unknown) => unknown) => void };
      };
      const ask = runtime.sendMessage.bind(runtime);
      runtime.sendMessage = async (message) => {
        const answer = await ask(message);
        return (message as { type: string }).type === 'GET_SYNC_STATUS'
          ? {
              ...(answer as object),
              phase: error === null ? 'idle' : 'error',
              lastSyncedAt: Date.now() - 180_000,
              error,
            }
          : answer;
      };
      const listen = runtime.onMessage.addListener.bind(runtime.onMessage);
      runtime.onMessage.addListener = (listener) => {
        listen((message) =>
          (message as { type: string }).type === 'SYNC_CHANGED' ? undefined : listener(message),
        );
      };
    }, options.error);
  }
  await page.goto(`chrome-extension://${extensionId}/manager.html`);
  await expect(page.locator('.vm-row').first()).toBeVisible();
  return page;
}

async function setSettings(page: Page, settings: object): Promise<void> {
  const answer = await page.evaluate(
    async (patch) =>
      await chrome.runtime.sendMessage<object, { type: string }>({ type: 'SET_SETTINGS', settings: patch }),
    settings,
  );
  expect(answer.type).toBe('SETTINGS');
}

async function boxOf(target: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await target.boundingBox();
  if (box === null) throw new Error('nothing to measure');
  return box;
}

function row(page: Page, id: string): Locator {
  return page.locator(`.vm-row[id="${id}"]`);
}

for (const language of LANGUAGES) {
  test.describe(language.name, () => {
    test.beforeAll(async () => {
      userDataDir = await mkdtemp(join(tmpdir(), 'vaultamark-e2e-layout-manager-'));
      context = await chromium.launchPersistentContext(userDataDir, {
        // See lock.spec.ts: the default headless build does not run extensions at all.
        channel: 'chromium',
        headless: true,
        args: extensionArgs(DIST, language.lang),
        locale: language.locale,
      });
      for (const pattern of ['http://**', 'https://**']) {
        await context.route(pattern, (route) => route.abort());
      }
      const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
      extensionId = new URL(worker.url()).host;

      const page = await context.newPage();
      await page.goto(`chrome-extension://${extensionId}/popup.html`);
      ids = await page.evaluate(
        async ([password, longTag]) => {
          const ask = async (message: object): Promise<Record<string, unknown>> => {
            const answer = await chrome.runtime.sendMessage<object, Record<string, unknown>>(message);
            if (answer['type'] === 'ERROR') throw new Error(JSON.stringify([message, answer]));
            return answer;
          };
          await ask({ type: 'CREATE_VAULT', password });
          const folder = (await ask({ type: 'CREATE_FOLDER', title: 'Outer' }))['id'] as string;
          await ask({ type: 'CREATE_FOLDER', title: 'Inner', parentId: folder });
          for (let at = 1; at <= 20; at++) {
            await ask({ type: 'ADD_URL', url: `https://site${String(at)}.invalid/`, title: `Page ${String(at)}` });
          }
          // Saved twice, for the duplicates screen. An address already here is not added again, but a
          // bookmark can be given one.
          const twice = `https://twice.invalid/${'long-path/'.repeat(20)}`;
          await ask({ type: 'ADD_URL', url: twice, title: 'Twice' });
          const second = await ask({ type: 'ADD_URL', url: 'https://again.invalid/', title: 'Again' });
          const { id } = second['item'] as { id: string };
          await ask({ type: 'UPDATE_ITEM', id, patch: { url: twice } });
          const added = await ask({ type: 'ADD_URL', url: 'https://tagged.invalid/', title: 'Tagged' });
          const tagged = (added['item'] as { id: string }).id;
          const add = ['longread', 'a tag made of several words', 'crypto', 'webdev', longTag];
          await ask({ type: 'TAG_ITEMS', ids: [tagged], add, remove: [] });
          return { tagged, folder };
        },
        [PASSWORD, LONG_TAG] as const,
      );
      await page.close();
    });

    test.afterAll(async () => {
      await context.close();
      await rm(userDataDir, { recursive: true, force: true });
    });

    test('the top bar keeps every control in the window and apart, at every width and whatever sync says', async () => {
      for (const error of SYNC_ERRORS) {
        const page = await openManager({ error });
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: HEIGHT });
          const bar = await page.evaluate(() => {
            const parts = [
              ...document.querySelectorAll(
                '.vm-topbar :is(.vm-wordmark, .vm-search, .vm-search-slot > span, select, button)',
              ),
            ].map((part) => ({ name: part.textContent.slice(0, 20), box: part.getBoundingClientRect() }));
            const overlapping: string[] = [];
            for (const [at, one] of parts.entries()) {
              for (const other of parts.slice(at + 1)) {
                const across =
                  Math.min(one.box.right, other.box.right) - Math.max(one.box.left, other.box.left);
                const down =
                  Math.min(one.box.bottom, other.box.bottom) - Math.max(one.box.top, other.box.top);
                if (across > 1 && down > 1) overlapping.push(`${one.name} / ${other.name}`);
              }
            }
            const [settings, lock] = parts.slice(-2);
            return {
              count: parts.length,
              overlapping,
              right: Math.max(...parts.map((part) => part.box.right)),
              // Lock on a line of its own reads as something left over.
              lockAlone: Math.abs((lock?.box.top ?? 0) - (settings?.box.top ?? 0)) > 1,
            };
          });
          const where = `${String(error)} at ${String(width)} px`;
          // The wordmark, the box and its hint, the order, the sync status and three buttons.
          expect(bar.count, where).toBe(8);
          expect(bar.overlapping, where).toEqual([]);
          expect(bar.right, where).toBeLessThanOrEqual(width);
          expect(bar.lockAlone, where).toBe(false);
        }
        await page.close();
      }
    });

    test('a search does not move the page when it starts or ends', async () => {
      const page = await openManager();
      const before = await boxOf(page.locator('.vm-layout'));
      await page.locator('.vm-search').fill('page');
      await expect(page.locator('.vm-sort p')).toBeVisible();
      expect(await boxOf(page.locator('.vm-layout'))).toEqual(before);
      await page.close();
    });

    test('columns dragged wide leave the list its room in a narrower window', async () => {
      const page = await openManager();
      await setSettings(page, { sidebarWidth: 520, detailWidth: 720 });
      for (const width of [1280, 1024, 961]) {
        await page.setViewportSize({ width, height: HEIGHT });
        expect((await boxOf(page.locator('.vm-main'))).width).toBeGreaterThanOrEqual(256);
        const detail = await boxOf(page.locator('.vm-detail-slot'));
        expect(detail.x + detail.width).toBeLessThanOrEqual(width);
      }
      await setSettings(page, { sidebarWidth: 264, detailWidth: 384 });
      await page.close();
    });

    test('a row says how many tags it left out, in full', async () => {
      for (const width of [1280, 961]) {
        const page = await openManager({ width });
        const more = row(page, ids.tagged).locator('.vm-chip').last();
        await expect(more).toHaveText('+3');
        const shown = await more.evaluate((chip) => {
          const slot = chip.parentElement!.getBoundingClientRect();
          return {
            whole: chip.scrollWidth <= chip.clientWidth,
            inside: chip.getBoundingClientRect().right <= slot.right + 1,
          };
        });
        expect(shown, `at ${String(width)} px`).toEqual({ whole: true, inside: true });
        await page.close();
      }
    });

    test('the detail pane holds a long tag and its remove button, and no button wider than its words', async () => {
      const page = await openManager();
      await row(page, ids.tagged).click();
      const pane = await boxOf(page.locator('.vm-detail'));
      const remove = page.locator('.vm-detail .vm-chip', { hasText: LONG_TAG }).locator('button');
      const button = await boxOf(remove);
      expect(button.x + button.width).toBeLessThanOrEqual(pane.x + pane.width);

      // Offered only where a preview can be kept.
      await setSettings(page, { localThumbnails: true, thumbnailsOffered: true });
      await page.reload();
      await row(page, ids.tagged).click();
      const refresh = await boxOf(page.locator('.vm-detail-preview > .vm-button'));
      expect(refresh.width).toBeLessThan(pane.width * 0.75);
      await page.close();
    });

    test('Save takes the tag still in its box, on the first press', async () => {
      const page = await openManager();
      const last = page.locator('.vm-row', { hasText: 'Page 20' });
      await last.click();
      await page.locator('.vm-detail .vm-chip-input').fill('typed');

      // A press and not a `click()`: what moved the button away was the press itself, which takes
      // the focus out of the box before the button is let go.
      const save = await boxOf(page.locator('.vm-detail button[type="submit"]'));
      await page.mouse.move(save.x + save.width / 2, save.y + 4);
      await page.mouse.down();
      await page.mouse.up();

      await expect(last.locator('.vm-chip')).toHaveText(['typed']);
      await expect(page.locator('#vm-status .vm-notice')).toBeVisible();
      await page.close();
    });

    test('the focus ring and the pointer’s tint are on one folder, not on all that is in it', async () => {
      const page = await openManager();
      const outer = page.locator(`[role="treeitem"][data-key="${ids.folder}"]`);
      await outer.focus();
      await page.keyboard.press('ArrowRight');
      const inner = outer.locator('[role="treeitem"]');
      await expect(inner).toBeVisible();
      await expect(outer).toBeFocused();

      const ring = async (target: Locator): Promise<string> =>
        await target.evaluate((element) => getComputedStyle(element).outlineStyle);
      expect(await ring(outer)).toBe('none');
      expect(await ring(outer.locator('> .vm-tree-row'))).toBe('solid');
      expect(await ring(inner.locator('> .vm-tree-row'))).toBe('none');

      const tint = async (target: Locator): Promise<string> =>
        await target.evaluate((element) => getComputedStyle(element).backgroundColor);
      await inner.locator('> .vm-tree-row').hover();
      expect(await tint(inner.locator('> .vm-tree-row'))).not.toBe('rgba(0, 0, 0, 0)');
      expect(await tint(outer.locator('> .vm-tree-row'))).toBe('rgba(0, 0, 0, 0)');
      await page.close();
    });

    test('the undo offer stands clear of the status line', async () => {
      const page = await openManager();
      await page.locator('.vm-row', { hasText: 'Page 19' }).click();
      await page.locator('.vm-detail [name="note"]').fill('A note.');
      await page.locator('.vm-detail button[type="submit"]').click();
      await expect(page.locator('#vm-status .vm-notice')).toBeVisible();
      await page.locator('.vm-vlist').press('Delete');
      await page.locator('dialog .vm-button--danger').click();

      const toast = await boxOf(page.locator('.vm-toast'));
      const status = await boxOf(page.locator('#vm-status'));
      expect(toast.y + toast.height).toBeLessThan(status.y);
      await page.locator('.vm-toast button').click();
      await expect(page.locator('.vm-row', { hasText: 'Page 19' })).toBeVisible();
      await page.close();
    });

    test('the first Tab shows a way to the list, which works', async () => {
      const page = await openManager();
      const skip = page.locator('.vm-skip');
      expect((await boxOf(skip)).x).toBeLessThan(0);
      await page.keyboard.press('Tab');
      await expect(skip).toBeFocused();
      const box = await boxOf(skip);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);

      await page.keyboard.press('Enter');
      await expect(page.locator('.vm-vlist')).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(page.locator('.vm-row.is-selected')).toHaveCount(1);
      await page.close();
    });

    test('duplicates: the count stays on one line, and the one removal button is as wide as its words', async () => {
      const page = await openManager({ width: 960 });
      await page.locator('.vm-nav-list button').last().click();
      const count = page.locator('.vm-dupes-group-head p').last();
      await expect(count).toBeVisible();
      const lines = await count.evaluate((element) => {
        const text = document.createRange();
        text.selectNodeContents(element);
        return text.getClientRects().length;
      });
      expect(lines).toBe(1);
      const screen = await boxOf(page.locator('.vm-dupes-bar'));
      const remove = await boxOf(page.locator('.vm-dupes-bar button'));
      expect(remove.width).toBeLessThan(screen.width / 2);
      expect(remove.x + remove.width).toBeCloseTo(screen.x + screen.width, 0);
      await page.close();
    });
  });
}
