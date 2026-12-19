/**
 * What only a real layout can say about Settings and Import & export: that a card is spaced evenly,
 * and that what stands in one stays in it.
 *
 * Every card is measured rather than the ones that were wrong. Their rows are paragraphs, headings,
 * fields and slots from six different places, each of which brings margins of its own, and a card is
 * even only while every one of them leaves its margins at the door. Both shipped languages, and a
 * narrow window beside the wide one, because a line that wraps is a different layout.
 *
 * The worker's answers about sync, history and Chrome's bookmarks are written here. A full Drive is
 * not something a test can have, and a permission prompt is not something it can accept.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';

import { extensionArgs } from './harness.js';

const DIST = fileURLToPath(new URL('../../dist', import.meta.url));

const PASSWORD = 'correct horse battery staple';

const LANGUAGES = [
  { name: 'English', lang: 'en-US', locale: 'en-US' },
  { name: 'Polish', lang: 'pl', locale: 'pl-PL' },
] as const;

/** Two columns of cards, and one. */
const WIDTHS = [1280, 480] as const;

/** `.vm-settings-section`: its gap of 0.85rem, and its padding of 1.25rem with the border. */
const GAP = 14;
const FOOT = 21;

interface Harness {
  readonly context: BrowserContext;
  readonly extensionId: string;
  readonly userDataDir: string;
}

/** What the worker answers, by the request's type. Anything not named here is really asked. */
type Answers = Record<string, Record<string, unknown>>;

async function launch(language: (typeof LANGUAGES)[number]): Promise<Harness> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'vaultamark-e2e-layout-settings-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    // See lock.spec.ts: the default headless build does not run extensions at all.
    channel: 'chromium',
    headless: true,
    args: extensionArgs(DIST, language.lang),
    locale: language.locale,
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const harness = { context, extensionId: new URL(worker.url()).host, userDataDir };

  const page = await context.newPage();
  await page.goto(`chrome-extension://${harness.extensionId}/popup.html`);
  const made = await page.evaluate(
    async (password) =>
      await chrome.runtime.sendMessage<unknown, { type: string }>({ type: 'CREATE_VAULT', password }),
    PASSWORD,
  );
  expect(made.type).not.toBe('ERROR');
  await page.close();
  return harness;
}

async function shutDown(harness: Harness): Promise<void> {
  await harness.context.close();
  await rm(harness.userDataDir, { recursive: true, force: true });
}

async function openManager(
  harness: Harness,
  address: string,
  width: number,
  answers: Answers,
): Promise<Page> {
  const page = await harness.context.newPage();
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript((canned) => {
    const really: (sent: unknown) => Promise<unknown> = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = ((sent: { type: string }) =>
      sent.type in canned ? Promise.resolve(canned[sent.type]) : really(sent)) as never;
    // The worker tells an open page about its own syncs, which are not the one written here.
    const listen = chrome.runtime.onMessage.addListener.bind(chrome.runtime.onMessage);
    chrome.runtime.onMessage.addListener = (hear) => {
      listen((message: { type: string }, sender, respond) => {
        if (message.type !== 'SYNC_CHANGED') hear(message, sender, respond);
      });
    };
    // Refused: the prompt itself is the browser's, and cannot be answered from here.
    chrome.permissions.request = () => Promise.resolve(false);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.resolve() } });
  }, answers);
  await page.goto(`chrome-extension://${harness.extensionId}/manager.html${address}`);
  return page;
}

async function text(page: Page, key: string): Promise<string> {
  const found = await page.evaluate((name) => chrome.i18n.getMessage(name), key);
  expect(found, key).not.toBe('');
  return found;
}

async function press(page: Page, key: string): Promise<void> {
  await page.getByRole('button', { name: await text(page, key), exact: true }).click();
}

const GB = 1024 ** 3;

function sync(status: Record<string, unknown>, connected = false): Answers {
  return {
    GET_SYNC_STATUS: {
      type: 'SYNC_STATUS',
      phase: 'idle',
      providerId: connected ? 'drive' : 'chrome',
      lastSyncedAt: Date.now() - 180_000,
      conflicts: 0,
      error: null,
      retryAfterMs: null,
      usedBytes: 14_000,
      quotaBytes: 102_400,
      waitedOut: false,
      incomplete: false,
      ...status,
    },
    GET_DRIVE_STATE: {
      type: 'DRIVE_STATE',
      configured: true,
      granted: connected,
      connected,
      email: connected ? 'somebody@example.com' : null,
      fileLink: null,
    },
  };
}

/**
 * What is uneven about the cards: each distance between two things in one that is not the section's
 * gap, and each foot that is not its padding.
 *
 * What is measured is what is seen. A slot that only passes its contents on is looked into, and so
 * is a block without an edge of its own, whose box would hide a margin inside it.
 */
async function uneven(page: Page): Promise<string[]> {
  return await page.evaluate(
    ([gap, foot]) => {
      interface Extent {
        readonly top: number;
        readonly bottom: number;
        readonly what: string;
      }
      const seen = (element: Element): Extent | null => {
        const style = getComputedStyle(element);
        if (style.display === 'none' || style.position === 'absolute') return null;
        const inside = [...element.children].map(seen).filter((found) => found !== null);
        if (element.tagName === 'DIV' && style.borderLeftWidth === '0px' && inside.length > 0) {
          return {
            top: Math.min(...inside.map((found) => found.top)),
            bottom: Math.max(...inside.map((found) => found.bottom)),
            what: inside.map((found) => found.what).join('+'),
          };
        }
        const box = element.getBoundingClientRect();
        if (box.height === 0) return null;
        return { top: box.top, bottom: box.bottom, what: `${element.tagName}.${element.className}` };
      };
      const rows = (parent: Element): Extent[] =>
        [...parent.children].flatMap((child) => {
          if (getComputedStyle(child).display === 'contents') return rows(child);
          const found = seen(child);
          return found === null ? [] : [found];
        });

      const wrong: string[] = [];
      for (const card of document.querySelectorAll('.vm-settings-section')) {
        const name = card.querySelector('h3')?.textContent ?? '?';
        const inside = rows(card);
        inside.forEach((row, index) => {
          const next = inside[index + 1];
          const distance = (next?.top ?? card.getBoundingClientRect().bottom) - row.bottom;
          if (Math.abs(distance - (next === undefined ? foot : gap)) <= 2) return;
          wrong.push(`${name}: ${row.what} -> ${next?.what ?? 'foot'} is ${distance.toFixed(1)}px`);
        });
      }
      return wrong;
    },
    [GAP, FOOT] as const,
  );
}

async function openSettings(harness: Harness, width: number, answers: Answers): Promise<Page> {
  const page = await openManager(harness, '#settings', width, answers);
  await page.locator('.vm-settings-page').waitFor();
  return page;
}

for (const language of LANGUAGES) {
  test(`every card of Settings is spaced evenly, in ${language.name}`, async () => {
    test.slow();
    const harness = await launch(language);
    try {
      /** A state of the Sync card, the one that has the most of them, and what only it draws. */
      const states: [string, string, Answers][] = [
        ['as it opens', '.vm-quota-track--ok', sync({})],
        [
          'another vault in the synced copy',
          '.vm-sync-problem .vm-button--danger',
          sync({ phase: 'error', error: 'VAULT_MISMATCH' }),
        ],
        [
          'a synced copy that never finished',
          '.vm-sync-problem .vm-button--danger',
          sync({ phase: 'error', error: 'REMOTE_UNFINISHED', waitedOut: true }),
        ],
        ['Chrome sync nearly full', '.vm-quota .vm-notice--danger', sync({ usedBytes: 99_000 })],
        [
          'Drive full',
          '.vm-sync-problem .vm-notice',
          sync({ phase: 'error', error: 'QUOTA_EXCEEDED', usedBytes: 15 * GB, quotaBytes: 15 * GB }, true),
        ],
      ];
      for (const width of WIDTHS) {
        for (const [state, shown, answers] of states) {
          const page = await openSettings(harness, width, answers);
          await expect(page.locator(shown)).toBeVisible();
          expect(await uneven(page), `${state}, at ${String(width)}px`).toEqual([]);
          await page.close();
        }
      }
    } finally {
      await shutDown(harness);
    }
  });

  test(`and still is when its cards have something to say, in ${language.name}`, async () => {
    test.slow();
    const harness = await launch(language);
    try {
      for (const width of WIDTHS) {
        const page = await openSettings(harness, width, sync({}));
        const history = page.locator('.vm-cleanup');
        await press(page, 'historyGrantButton');
        await expect(history.getByRole('alert')).toBeVisible();

        await press(page, 'settingsChangePassword');
        await expect(page.locator('.vm-password-form [role="status"]')).not.toBeEmpty();

        await page
          .locator('.vm-danger-zone input[type="text"]')
          .fill(await text(page, 'settingsDestroyPhrase'));
        await press(page, 'settingsDestroyButton');
        await expect(page.locator('.vm-danger-zone [role="status"]')).not.toBeEmpty();

        await press(page, 'diagnosticsButton');
        await press(page, 'diagnosticsCopy');
        await expect(page.locator('.vm-diagnostics [role="status"]')).not.toBeEmpty();

        expect(await uneven(page), `at ${String(width)}px`).toEqual([]);
        // The report is inside one row of its card, where the card's gap does not reach.
        const apart = await page.locator('.vm-diagnostics-panel').evaluate((panel) => {
          const button = panel.querySelector(':scope > button')?.getBoundingClientRect();
          const report = panel.querySelector('textarea')?.getBoundingClientRect();
          if (button === undefined || report === undefined) throw new Error('No report.');
          return report.top - button.bottom;
        });
        expect(apart).toBeGreaterThanOrEqual(6);
        await page.close();
      }
    } finally {
      await shutDown(harness);
    }
  });

  test(`the list of Chrome's bookmarks stays in its column, in ${language.name}`, async () => {
    const harness = await launch(language);
    try {
      const nodes = [
        {
          id: '1',
          title: 'Bookmarks bar',
          children: [
            { id: '10', title: 'Example', url: `https://example.com/${'a-long-address/'.repeat(20)}` },
          ],
        },
      ];
      for (const width of WIDTHS) {
        const page = await openManager(harness, '', width, {
          NATIVE_TREE: { type: 'NATIVE_TREE_STATE', granted: true, nodes },
        });
        await press(page, 'ioHeading');
        const tree = page.locator('.vm-native-tree');
        await tree.waitFor();
        const over = await tree.evaluate(
          (element) =>
            element.getBoundingClientRect().right -
            (element.parentElement?.getBoundingClientRect().right ?? 0),
        );
        expect(over, `at ${String(width)}px`).toBeLessThanOrEqual(0.5);
        await page.close();
      }
    } finally {
      await shutDown(harness);
    }
  });
}

test('a line that has nothing to say yet is still there for a screen reader', async () => {
  // Written into later, and read out only if it was in the tree before: `display: none` would close
  // the same gap in a card, and silence every one of them.
  const harness = await launch(LANGUAGES[0]);
  try {
    const page = await openSettings(harness, WIDTHS[0], sync({}));
    const silent = await page.locator('.vm-settings-page p[role="status"]:empty').count();
    expect(silent).toBeGreaterThanOrEqual(3);

    const session = await harness.context.newCDPSession(page);
    const exposed = await page.locator('.vm-settings-page').evaluate((screen) => {
      screen.id = 'vm-under-test';
      return screen.id;
    });
    const { root } = await session.send('DOM.getDocument');
    const { nodeId } = await session.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: `#${exposed}`,
    });
    const { nodes } = await session.send('Accessibility.queryAXTree', { nodeId, role: 'status' });
    expect(nodes.filter((node) => !node.ignored && (node.name?.value ?? '') === '')).toHaveLength(silent);
  } finally {
    await shutDown(harness);
  }
});
