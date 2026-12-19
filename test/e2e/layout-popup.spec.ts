/**
 * What only a real layout can say about the toolbar menu: that things which are separate look it.
 *
 * jsdom has no boxes, so "the sentence touches the button" is true or false only here. Run in both
 * shipped languages, because a gap that is there in the shorter one can be a wrapped line in the
 * longer, and that is a different rule doing the work.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';

import { extensionArgs } from './harness.js';

const DIST = fileURLToPath(new URL('../../dist', import.meta.url));

const PASSWORD = 'correct horse battery staple';

/** The popup's own size, from `popup.css`: a page has no popup window to take it from. */
const POPUP = { width: 423, height: 600 };

const LANGUAGES = [
  { name: 'English', lang: 'en-US', locale: 'en-US' },
  { name: 'Polish', lang: 'pl', locale: 'pl-PL' },
] as const;

interface Harness {
  readonly context: BrowserContext;
  readonly worker: Worker;
  readonly extensionId: string;
  readonly userDataDir: string;
}

async function launch(language: (typeof LANGUAGES)[number]): Promise<Harness> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'vaultamark-e2e-layout-popup-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    // See lock.spec.ts: the default headless build does not run extensions at all.
    channel: 'chromium',
    headless: true,
    args: extensionArgs(DIST, language.lang),
    locale: language.locale,
    viewport: POPUP,
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  return { context, worker, extensionId: new URL(worker.url()).host, userDataDir };
}

async function shutDown(harness: Harness): Promise<void> {
  await harness.context.close();
  await rm(harness.userDataDir, { recursive: true, force: true });
}

async function openPopup(harness: Harness): Promise<Page> {
  const page = await harness.context.newPage();
  await page.goto(`chrome-extension://${harness.extensionId}/popup.html`);
  return page;
}

/** Ask the worker for something the way a page of ours does. */
async function ask(harness: Harness, message: Record<string, unknown>): Promise<void> {
  const page = await openPopup(harness);
  const answer = await page.evaluate(
    async (sent) => await chrome.runtime.sendMessage<unknown, { type: string }>(sent),
    message,
  );
  expect(answer.type, `${String(message['type'])} was refused`).not.toBe('ERROR');
  await page.close();
}

/** The page behind the toolbar menu. Opening one for real would be a request to somebody's site. */
async function tabInFront(harness: Harness, url: string, title: string): Promise<void> {
  await harness.worker.evaluate(
    ([address, name]) => {
      const tab = { id: 42, url: address, title: name, active: true, windowId: 1 };
      chrome.tabs.query = () => Promise.resolve([tab] as unknown as chrome.tabs.Tab[]);
    },
    [url, title] as const,
  );
}

for (const language of LANGUAGES) {
  test(`a notice keeps its sentence off its button, in ${language.name}`, async () => {
    const harness = await launch(language);
    try {
      await ask(harness, { type: 'CREATE_VAULT', password: PASSWORD });
      await ask(harness, {
        type: 'SET_SETTINGS',
        settings: { localThumbnails: true, thumbnailsOffered: true },
      });
      await ask(harness, { type: 'ADD_URL', url: 'https://example.com/', title: 'Example' });
      await tabInFront(harness, 'https://example.com/', 'Example');

      const popup = await openPopup(harness);
      const notice = popup.locator('.vm-notice:has(button)');
      await notice.waitFor();
      const boxes = await notice.evaluate((element) => {
        const sentence = element.querySelector('span')?.getBoundingClientRect();
        const button = element.querySelector('button')?.getBoundingClientRect();
        if (sentence === undefined || button === undefined) throw new Error('Not the notice.');
        return {
          beside: button.left - sentence.right,
          below: button.top - sentence.bottom,
        };
      });
      // Beside each other or one under the other, but apart either way.
      expect(Math.max(boxes.beside, boxes.below)).toBeGreaterThanOrEqual(6);
    } finally {
      await shutDown(harness);
    }
  });
}
