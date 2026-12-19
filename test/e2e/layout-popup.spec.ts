/**
 * What only a real layout can say about the toolbar menu, setup and the parts the two share: that
 * things which are separate look it, that nothing runs out of its box, and that what is needed next
 * is on screen.
 *
 * jsdom has no boxes, so "the sentence touches the button" is true or false only here. Run in both
 * shipped languages, because a gap that is there in the shorter one can be a wrapped line in the
 * longer, and that is a different rule doing the work.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type Worker,
} from '@playwright/test';

import { extensionArgs } from './harness.js';

const DIST = fileURLToPath(new URL('../../dist', import.meta.url));

const PASSWORD = 'correct horse battery staple';

/** The popup's own size, from `popup.css`: a page has no popup window to take it from. */
const POPUP = { width: 423, height: 600 };

/** Closer than this, two things read as one. */
const APART = 6;

/** A title with nowhere to break: a page opened from a file is often called this. */
const ONE_WORD = `${'a_file_name_without_any_spaces_'.repeat(4)}final_v2.pdf`;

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

async function launch(
  language: (typeof LANGUAGES)[number],
  colorScheme: 'light' | 'dark' = 'light',
): Promise<Harness> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'vaultamark-e2e-layout-popup-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    // See lock.spec.ts: the default headless build does not run extensions at all.
    channel: 'chromium',
    headless: true,
    args: extensionArgs(DIST, language.lang),
    locale: language.locale,
    viewport: POPUP,
    colorScheme,
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  return { context, worker, extensionId: new URL(worker.url()).host, userDataDir };
}

async function shutDown(harness: Harness): Promise<void> {
  await harness.context.close();
  await rm(harness.userDataDir, { recursive: true, force: true });
}

async function openPage(harness: Harness, path: string): Promise<Page> {
  const page = await harness.context.newPage();
  await page.goto(`chrome-extension://${harness.extensionId}/${path}`);
  return page;
}

async function openPopup(harness: Harness): Promise<Page> {
  return await openPage(harness, 'popup.html');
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

/** One of our own sentences, in the language the page is in. */
async function text(page: Page, key: string): Promise<string> {
  return await page.evaluate((name) => chrome.i18n.getMessage(name), key);
}

/**
 * A computer the vault has been synced to and nothing more: what is in the sync area stays, and what
 * this profile kept of its own goes.
 */
async function asSecondComputer(harness: Harness): Promise<void> {
  await ask(harness, { type: 'SYNC_NOW' });
  await harness.worker.evaluate(async () => {
    await chrome.storage.session.clear();
    await chrome.storage.local.clear();
  });
}

/** How far one thing ends above the next one, in pixels. */
async function gapBelow(upper: Locator, lower: Locator): Promise<number> {
  const [above, below] = [await upper.boundingBox(), await lower.boundingBox()];
  if (above === null || below === null) throw new Error('One of the two is not on screen.');
  return below.y - (above.y + above.height);
}

/** By how much the contents of a box are wider than it. */
async function sideways(box: Locator): Promise<number> {
  return await box.evaluate((element) => element.scrollWidth - element.clientWidth);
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
      expect(Math.max(boxes.beside, boxes.below)).toBeGreaterThanOrEqual(APART);
    } finally {
      await shutDown(harness);
    }
  });

  test(`a title without a space in it stays inside the menu, in ${language.name}`, async () => {
    const harness = await launch(language);
    try {
      await ask(harness, { type: 'CREATE_VAULT', password: PASSWORD });
      await ask(harness, { type: 'SET_SETTINGS', settings: { thumbnailsOffered: true } });
      await tabInFront(harness, 'https://example.com/', ONE_WORD);

      const popup = await openPopup(harness);
      const menu = popup.locator('#vm-root');
      await popup.locator('.vm-add-button').click();
      await expect(popup.locator('.vm-notice').filter({ hasText: ONE_WORD })).toBeVisible();
      expect(await sideways(menu), 'the notice after saving').toBe(0);

      await popup.locator('input[type="search"]').fill('y'.repeat(80));
      await expect(popup.locator('.vm-empty')).toContainText('yyy');
      expect(await sideways(menu), 'a search that finds nothing').toBe(0);
      await popup.locator('input[type="search"]').fill('');

      await popup.locator('.vm-row-delete').click();
      const dialog = popup.locator('dialog[open]');
      await expect(dialog.locator('h2')).toContainText(ONE_WORD);
      expect(await sideways(dialog), 'the question before a delete').toBe(0);

      // And the offer to undo it stands clear of the line above the buttons, not on it.
      await dialog.locator('button[type="submit"]').click();
      const toast = popup.locator('.vm-toast');
      await toast.waitFor();
      expect(await gapBelow(toast, popup.locator('.vm-footer'))).toBeGreaterThanOrEqual(APART);
    } finally {
      await shutDown(harness);
    }
  });

  test(`the line under the way to all the settings is centred, in ${language.name}`, async () => {
    const harness = await launch(language);
    try {
      await ask(harness, { type: 'CREATE_VAULT', password: PASSWORD });
      const popup = await openPopup(harness);
      await popup.locator('.vm-footer .vm-button').last().click();
      const more = popup.locator('.vm-settings-more');
      await more.waitFor();
      const off = await more.evaluate((element) => {
        const line = document.createRange();
        line.selectNodeContents(element.querySelector('.vm-hint') ?? element);
        // The lines themselves, not the box they are in: a lopsided padding moves them in it.
        const middle = (box: DOMRect): number => (box.left + box.right) / 2;
        return middle(line.getBoundingClientRect()) - middle(element.getBoundingClientRect());
      });
      expect(Math.abs(off)).toBeLessThan(2);
    } finally {
      await shutDown(harness);
    }
  });

  test(`after a weak password the button to press again is in view, in ${language.name}`, async () => {
    const harness = await launch(language);
    try {
      const popup = await openPopup(harness);
      const fields = popup.locator('form input');
      await fields.nth(0).fill('password123');
      await fields.nth(1).fill('password123');
      await fields.nth(2).fill(await text(popup, 'createConfirmPhrase'));
      const submit = popup.locator('button[type="submit"]');
      await expect(submit).toBeEnabled();
      await submit.click();
      await expect(submit).toHaveText(await text(popup, 'createButtonAnyway'));
      const [button, menu] = [
        await submit.boundingBox(),
        await popup.locator('#vm-root').boundingBox(),
      ];
      if (button === null || menu === null) throw new Error('The form is gone.');
      // A scroll stops at a whole pixel, so a fraction of one is not out of view.
      expect(button.y + button.height - menu.y - menu.height).toBeLessThan(1);
    } finally {
      await shutDown(harness);
    }
  });

  test(`a second computer’s two buttons stand apart, in ${language.name}`, async () => {
    const harness = await launch(language);
    try {
      await ask(harness, { type: 'CREATE_VAULT', password: PASSWORD });
      await asSecondComputer(harness);
      await ask(harness, { type: 'SET_ONBOARDING', patch: { step: 1 } });
      for (const path of ['popup.html', 'manager.html?onboarding=1']) {
        const page = await openPage(harness, path);
        const join = page.getByRole('button', { name: await text(page, 'adoptButton') });
        const separate = page.getByRole('button', { name: await text(page, 'adoptCreateInstead') });
        await join.waitFor();
        expect(await gapBelow(join, separate), path).toBeGreaterThanOrEqual(APART);
        await page.close();
      }
    } finally {
      await shutDown(harness);
    }
  });

  test(`setup draws the create form the way the menu does, in ${language.name}`, async () => {
    const harness = await launch(language);
    try {
      await ask(harness, { type: 'SET_ONBOARDING', patch: { step: 1 } });
      const looks: unknown[] = [];
      for (const path of ['popup.html', 'manager.html?onboarding=1']) {
        const page = await openPage(harness, path);
        await page.locator('form input').first().fill('password');
        await expect(page.locator('.vm-warnings li').first()).toBeVisible();
        looks.push(
          await page.evaluate(() =>
            ['.vm-meter', '.vm-meter + p', '.vm-warnings', '.vm-blocked'].map((selector) => {
              const element = document.querySelector(selector);
              if (element === null) throw new Error(`No ${selector}.`);
              const { margin, paddingLeft, textAlign } = getComputedStyle(element);
              return { selector, margin, paddingLeft, textAlign };
            }),
          ),
        );
        await page.close();
      }
      expect(looks[1]).toEqual(looks[0]);
    } finally {
      await shutDown(harness);
    }
  });

  test(`the incognito prompt can be read to its end, in ${language.name}`, async () => {
    const harness = await launch(language);
    try {
      // Reached with an item, so the way to open it in a normal window is there as well.
      const page = await openPage(
        harness,
        'manager.html#incognito=00000000-0000-4000-8000-000000000000',
      );
      await page.setViewportSize({ width: 1024, height: 500 });
      const last = page.locator('.vm-guide button').last();
      const hint = page.locator('.vm-guide .vm-hint');
      await last.waitFor();
      expect(await gapBelow(hint, last), 'the fallback button').toBeGreaterThanOrEqual(APART);

      // The button in step 1 is in a line of text: on its own line, it must not stand on the next.
      const steps = page.locator('.vm-steps');
      const open = steps.locator('button');
      expect(await gapBelow(open, steps.locator('li').nth(1))).toBeGreaterThanOrEqual(APART);
      const wrapped = await steps
        .locator('li')
        .first()
        .evaluate((element) => {
          const line = document.createRange();
          line.selectNode(element.firstChild ?? element);
          const button = element.querySelector('button')?.getBoundingClientRect();
          const sentence = line.getBoundingClientRect();
          return button === undefined
            ? 0
            : Math.max(button.left - sentence.right, button.top - sentence.bottom);
        });
      expect(wrapped).toBeGreaterThanOrEqual(0);

      await page.locator('.vm-guide h2').hover();
      await page.mouse.wheel(0, 3000);
      await expect(last).toBeInViewport({ ratio: 1 });
      // The line between the two halves is ours, not the browser's inset one.
      await expect(page.locator('.vm-rule')).toHaveCSS('border-top-style', 'solid');
    } finally {
      await shutDown(harness);
    }
  });

  test(`a hint in a dialog stands clear of its field, in ${language.name}`, async () => {
    const harness = await launch(language);
    try {
      await ask(harness, { type: 'CREATE_VAULT', password: PASSWORD });
      await ask(harness, { type: 'ADD_URL', url: 'https://example.com/', title: 'Example' });
      const page = await openPage(harness, 'manager.html');
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.locator('[role="option"]').first().click();
      await page
        .getByRole('button', { name: await text(page, 'actionTag'), exact: true })
        .first()
        .click();
      const field = page.locator('dialog[open] .vm-field:has(.vm-hint)');
      await field.first().waitFor();
      const gap = await field.first().evaluate((element) => {
        const hint = element.querySelector('.vm-hint');
        const above = hint?.previousElementSibling;
        if (hint == null || above == null) throw new Error('No hint under a field.');
        return hint.getBoundingClientRect().top - above.getBoundingClientRect().bottom;
      });
      expect(gap).toBeGreaterThanOrEqual(4);
    } finally {
      await shutDown(harness);
    }
  });
}

/* Neither of these has words of ours in it, so once is enough. */

test('example text in a field can be read in the dark theme', async () => {
  const harness = await launch(LANGUAGES[0], 'dark');
  try {
    await ask(harness, { type: 'CREATE_VAULT', password: PASSWORD });
    const popup = await openPopup(harness);
    const filter = popup.locator('input[type="search"]');
    await filter.waitFor();
    const ratio = await filter.evaluate((input) => {
      const channels = (colour: string): number[] => (colour.match(/[\d.]+/gu) ?? []).map(Number);
      const luminance = ([r = 0, g = 0, b = 0]: number[]): number => {
        const [red, green, blue] = [r, g, b]
          .map((value) => value / 255)
          .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
        return 0.2126 * (red ?? 0) + 0.7152 * (green ?? 0) + 0.0722 * (blue ?? 0);
      };
      const hint = getComputedStyle(input, '::placeholder');
      const [text, box] = [hint.color, getComputedStyle(input).backgroundColor].map((colour) =>
        luminance(channels(colour)),
      );
      if (text === undefined || box === undefined || hint.opacity !== '1') return 0;
      return (Math.max(text, box) + 0.05) / (Math.min(text, box) + 0.05);
    });
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  } finally {
    await shutDown(harness);
  }
});

test('a preview never covers its row, and a picture that fits is not made smaller', async () => {
  const harness = await launch(LANGUAGES[0]);
  try {
    await ask(harness, { type: 'CREATE_VAULT', password: PASSWORD });
    for (let at = 0; at < 12; at += 1) {
      await ask(harness, {
        type: 'ADD_URL',
        url: `https://example.com/${String(at)}`,
        title: `Page ${String(at)}`,
      });
    }
    const popup = await harness.context.newPage();
    // Rows with a preview, and a picture of any shape, without a page to capture either from.
    await popup.addInitScript(() => {
      const real = chrome.runtime.sendMessage.bind(chrome.runtime);
      const ours = async (message: { type: string }): Promise<unknown> => {
        if (message.type === 'GET_THUMB') return (window as unknown as { card: unknown }).card;
        const answer = await real<unknown, { type: string; items?: object[] }>(message);
        if (answer.type !== 'ITEMS') return answer;
        return { ...answer, items: answer.items?.map((item) => ({ ...item, hasPreview: true })) };
      };
      (chrome.runtime as { sendMessage: unknown }).sendMessage = ours;
    });
    await popup.goto(`chrome-extension://${harness.extensionId}/popup.html`);
    const eyes = popup.locator('.vm-row-eye');
    await expect(eyes).toHaveCount(12);

    const ROWS = 8;
    for (const [shape, width, height] of [
      ['wide', 320, 168],
      ['square', 320, 320],
      ['tall', 180, 320],
    ] as const) {
      for (const words of [false, true]) {
        await popup.evaluate(
          async ([w, h, withWords]) => {
            const canvas = new OffscreenCanvas(w, h);
            canvas.getContext('2d')?.fillRect(0, 0, w, h);
            const blob = await canvas.convertToBlob({ type: 'image/webp' });
            const bytes = String.fromCharCode(...new Uint8Array(await blob.arrayBuffer()));
            (window as unknown as { card: unknown }).card = {
              type: 'THUMB',
              id: 'x',
              state: 'ready',
              image: btoa(bytes).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, ''),
              width: w,
              height: h,
              ogTitle: withWords ? 'A title from the page' : null,
              ogDescription: withWords ? 'What the page says about itself. '.repeat(8) : null,
            };
          },
          [width, height, words] as const,
        );
        for (let at = 0; at < ROWS; at += 1) {
          const what = `${shape}${words ? ' with words' : ''}, row ${String(at)}`;
          // Scrolled to first, and the scroll reported: one that arrives late takes the card down.
          await eyes.nth(at).scrollIntoViewIfNeeded();
          await popup.evaluate(
            () =>
              new Promise((settled) => {
                requestAnimationFrame(() => requestAnimationFrame(settled));
              }),
          );
          await eyes.nth(at).click();
          const card = popup.locator('.vm-thumb-card');
          await card.waitFor();
          const seen = await card.evaluate(async (element, index) => {
            const picture = element.querySelector('img');
            const row = document.querySelectorAll('.vm-row').item(index).getBoundingClientRect();
            const host = document.querySelector('.vm-vault')?.getBoundingClientRect();
            if (picture === null || host === undefined) throw new Error('No picture.');
            const before = element.getBoundingClientRect();
            await picture.decode();
            const box = element.getBoundingClientRect();
            return {
              covered: Math.min(box.bottom, row.bottom) - Math.max(box.top, row.top),
              outside: Math.max(host.top - box.top, box.bottom - host.bottom),
              // Drawn at its place before the picture is there, and it must not move once it is.
              moved: Math.abs(before.height - box.height) + Math.abs(before.top - box.top),
              picture: picture.getBoundingClientRect().height,
              rest: box.height - picture.getBoundingClientRect().height,
              room: Math.max(row.top - host.top - 14, host.bottom - row.bottom - 6),
              full:
                (picture.getBoundingClientRect().width * picture.naturalHeight) /
                picture.naturalWidth,
            };
          }, at);
          expect(seen.covered, `${what}: the row is covered`).toBeLessThanOrEqual(0);
          expect(seen.outside, `${what}: the card leaves the menu`).toBeLessThanOrEqual(0);
          expect(seen.moved, `${what}: the card moves when its picture arrives`).toBeLessThan(0.5);
          if (seen.full + seen.rest <= seen.room) {
            expect(seen.picture, `${what}: there was room for all of it`).toBeCloseTo(seen.full, 0);
          } else {
            // As large as the row leaves room for, not merely small enough.
            expect(seen.room - seen.rest - seen.picture, `${what}: room left unused`).toBeLessThan(
              2,
            );
          }
          await eyes.nth(at).click();
          await expect(card).toHaveCount(0);
        }
      }
    }
  } finally {
    await shutDown(harness);
  }
});
