/**
 * The Phase-4 definition of done, in a real Chromium with the real built extension: create a vault,
 * unlock it, watch it auto-lock, and panic-lock it.
 *
 * The unit suite covers the same paths against a `chrome.*` mock. This one exists because the parts
 * a mock cannot check are exactly the parts that break in the field: whether MV3 actually registers
 * the listeners, whether `chrome.storage.session` behaves the way ARCHITECTURE §5.5 assumes,
 * whether the CSP lets the popup's module load at all.
 *
 * `test/e2e/popup.spec.ts` (Phase 5) covers adding and opening bookmarks.
 */

import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';

import { extensionArgs } from './harness.js';

const DIST = fileURLToPath(new URL('../../dist', import.meta.url));

const PASSWORD = 'correct horse battery staple';
const CONFIRM_PHRASE = 'I understand';

let context: BrowserContext;
let userDataDir: string;
let extensionId: string;

/** The extension's service worker. Its URL is also the only place the extension id is legible. */
async function serviceWorker(): Promise<Worker> {
  const existing = context.serviceWorkers()[0];
  return existing ?? (await context.waitForEvent('serviceworker'));
}

async function openPopup(): Promise<Page> {
  return await openPage('popup.html');
}

async function openPage(path: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/${path}`);
  return page;
}

/** Sent from a page: Chrome does not deliver a worker's own `sendMessage` to its own listener. */
async function unlockFrom(page: Page): Promise<void> {
  const answer = await page.evaluate(
    (password) => chrome.runtime.sendMessage({ type: 'UNLOCK', password }),
    PASSWORD,
  );
  expect(answer).toEqual({ type: 'OK' });
}

test.beforeAll(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), 'vaultamark-e2e-'));
  context = await chromium.launchPersistentContext(userDataDir, {
    // `channel: 'chromium'` on purpose: Playwright's default headless build is
    // `chromium-headless-shell`, which does not run extensions at all — the service worker simply
    // never starts and the failure looks like a timeout rather than a missing feature.
    channel: 'chromium',
    headless: true,
    args: extensionArgs(DIST),
  });
  const worker = await serviceWorker();
  extensionId = new URL(worker.url()).host;
});

test.afterAll(async () => {
  await context.close();
  await rm(userDataDir, { recursive: true, force: true });
});

test('creates, unlocks, auto-locks and panic-locks a vault', async () => {
  const page = await openPopup();

  // ---------------------------------------------------------------- create
  const create = page.getByRole('button', { name: 'Create vault' });
  await expect(create).toBeDisabled();

  // A password below the ten-character floor keeps the button disabled — and says so, because a
  // dead button that will not explain itself is how someone concludes the extension is broken.
  await page.getByLabel('Master password').fill('short');
  await expect(page.getByText(/Still needed: a password of at least 10/)).toBeVisible();
  await expect(create).toBeDisabled();

  // The no-recovery warning is a typed confirmation, not a checkbox: matching passwords alone
  // must not be enough to create a vault.
  await page.getByLabel('Master password').fill(PASSWORD);
  await page.getByLabel('Repeat the password').fill(PASSWORD);
  await expect(create).toBeDisabled();

  // Typed case-insensitively, with sloppy whitespace: the gate is "did you read it", not "can you
  // reproduce a string exactly".
  await page.getByLabel('Type the phrase to confirm').fill(`  ${CONFIRM_PHRASE.toLowerCase()} `);
  await expect(create).toBeEnabled();

  await create.click();
  await expect(page.getByRole('button', { name: 'Add this page' })).toBeVisible();

  // ---------------------------------------------------------------- manual lock
  // The lock button moved into the footer of the vault screen in Phase 5, and "Add this page" is
  // now what "the vault is open" looks like — there is no separate status line to assert on.
  await page.getByRole('button', { name: 'Lock now' }).click();
  const unlock = page.getByRole('button', { name: 'Unlock' });
  await expect(unlock).toBeVisible();

  await page.getByLabel('Master password').fill('not the password');
  await unlock.click();
  await expect(page.getByText('That password is not right.')).toBeVisible();

  await page.getByLabel('Master password').fill(PASSWORD);
  await unlock.click();
  await expect(page.getByRole('button', { name: 'Add this page' })).toBeVisible();

  // ---------------------------------------------------------------- auto-lock
  // The alarm is a convenience; the authority is the `unlockedUntil` check on every rehydrate
  // (ARCHITECTURE §7.3). Backdating the deadline is how a suspended laptop looks from here, and
  // it does not require waiting out a ten-minute idle window.
  const worker = await serviceWorker();
  await worker.evaluate(async () => {
    const stored = await chrome.storage.session.get('vm.session');
    const record = stored['vm.session'] as { unlockedUntil: number };
    await chrome.storage.session.set({
      'vm.session': { ...record, unlockedUntil: Date.now() - 1 },
    });
  });

  const reopened = await openPopup();
  await expect(reopened.getByRole('button', { name: 'Unlock' })).toBeVisible();
  // Reading the expired session is what locked it, so the key is gone by now.
  expect(await worker.evaluate(() => chrome.storage.session.get(null))).toEqual({});

  // ---------------------------------------------------------------- panic-lock
  await reopened.getByLabel('Master password').fill(PASSWORD);
  await reopened.getByRole('button', { name: 'Unlock' }).click();
  await expect(reopened.getByRole('button', { name: 'Add this page' })).toBeVisible();

  // The shortcut itself is an OS-level keystroke Chrome routes to `commands.onCommand`, which
  // headless Chromium gives no way to send; that dispatch is unit-tested. What is asserted here is
  // the effect. It is sent from the manager page for two reasons: Chrome does not deliver a service
  // worker's own `sendMessage` back to its own listener, and every *popup* closes itself on the
  // panic broadcast — which is the second half of what panic-lock promises, and is asserted below.
  const driver = await context.newPage();
  await driver.goto(`chrome-extension://${extensionId}/manager.html`);

  const popupsClosed = Promise.all([page.waitForEvent('close'), reopened.waitForEvent('close')]);
  await driver.evaluate(() => chrome.runtime.sendMessage({ type: 'LOCK', panic: true }));
  await popupsClosed;

  expect(await worker.evaluate(() => chrome.storage.session.get(null))).toEqual({});
  const afterPanic = await openPopup();
  await expect(afterPanic.getByRole('button', { name: 'Unlock' })).toBeVisible();
});

/**
 * A lock takes down the dialog that was open, in every window.
 *
 * The pages blank what they drew on `SESSION_LOCKED`, but a modal is not part of that: it sits beside
 * the page's content in the top layer. It used to stay up over "The vault is locked" — the QR code of
 * a vaulted address, scannable by anyone who walked up, or a delete confirmation naming its bookmark
 * — until somebody pressed Close. Asserted here and not only in jsdom because the gap was between
 * the module that opens dialogs and the pages that hear the lock, and only the real pages have both.
 */
test('a lock takes down an open dialog, in the manager and in the popup', async () => {
  const url = 'https://vaultamark-e2e.invalid/kept-quiet';
  const title = 'A page nobody should see over my shoulder';

  // The previous test ends panic-locked.
  const driver = await openPage('manager.html');
  await unlockFrom(driver);
  await driver.evaluate(
    ([u, t]) => chrome.runtime.sendMessage({ type: 'ADD_URL', url: u, title: t }),
    [url, title],
  );

  const manager = await openPage('manager.html');
  await manager.locator('.vm-row').filter({ hasText: title }).click();
  await manager.getByRole('button', { name: 'Show QR code' }).click();
  await expect(manager.getByRole('dialog')).toContainText(title);
  await expect(manager.locator('canvas')).toHaveCount(1);

  const popup = await openPopup();
  await popup.getByRole('button', { name: new RegExp(`Delete .${title}`) }).click();
  await expect(popup.getByRole('dialog')).toContainText(title);

  // The ordinary lock: the lock button's path, and the idle timer's.
  await driver.evaluate(() => chrome.runtime.sendMessage({ type: 'LOCK' }));

  await expect(manager.getByText('The vault is locked.')).toBeVisible();
  await expect(manager.getByRole('dialog')).toHaveCount(0);
  await expect(manager.locator('canvas')).toHaveCount(0);
  await expect(popup.getByRole('button', { name: 'Unlock' })).toBeVisible();
  await expect(popup.getByRole('dialog')).toHaveCount(0);
  await expect(popup.getByText(title)).toHaveCount(0);
  await popup.close();

  // And the panic shortcut's. The popup closes itself on that one; the manager is a tab and does not,
  // so it is the window where a dialog left behind would still be readable.
  await unlockFrom(driver);
  await manager.reload();
  await manager.locator('.vm-row').filter({ hasText: title }).click();
  await manager.getByRole('button', { name: 'Show QR code' }).click();
  await expect(manager.getByRole('dialog')).toContainText(title);

  await driver.evaluate(() => chrome.runtime.sendMessage({ type: 'LOCK', panic: true }));

  await expect(manager.getByText('The vault is locked.')).toBeVisible();
  await expect(manager.getByRole('dialog')).toHaveCount(0);
  await expect(manager.locator('canvas')).toHaveCount(0);
  await manager.close();
  await driver.close();
});

/**
 * A lock is not an answer to the one-time preview-picture offer (ARCHITECTURE §14.4).
 *
 * The offer is recorded as made whichever way it is answered, Cancel and Escape included. Taking the
 * dialog down on a lock used to look like the same Cancel to the popup, which then wrote the offer
 * down as made and declined — on a panic lock too, in the moment before the popup closed itself — so
 * a question nobody had answered was never asked again.
 *
 * The add cannot succeed here (`activeTab` comes from the toolbar button, see `popup.spec.ts`), so
 * the popup's request is answered with the worker's reply for a first save on Chrome sync.
 */
test('a lock under the preview-picture offer leaves it still to be made', async () => {
  const driver = await openPage('manager.html');
  await unlockFrom(driver);
  const offered = async (): Promise<unknown> =>
    await driver.evaluate(async () => {
      const state = await chrome.runtime.sendMessage<
        unknown,
        { settings: { thumbnailsOffered: boolean; localThumbnails: boolean } }
      >({ type: 'GET_STATE' });
      return {
        offered: state.settings.thumbnailsOffered,
        local: state.settings.localThumbnails,
      };
    });
  expect(await offered()).toEqual({ offered: false, local: false });

  async function offerInPopup(): Promise<Page> {
    const popup = await context.newPage();
    await popup.addInitScript(() => {
      const runtime = chrome.runtime as unknown as { sendMessage: (m: unknown) => Promise<unknown> };
      const original = runtime.sendMessage.bind(runtime);
      runtime.sendMessage = (message: unknown) =>
        (message as { type?: unknown }).type === 'ADD_ACTIVE_TAB'
          ? Promise.resolve({
              type: 'ADDED',
              status: 'added',
              item: {
                id: 'canned',
                title: 'A page in front',
                url: 'https://vaultamark-e2e.invalid/front',
                createdAt: 0,
                hasPreview: false,
              },
              offerThumbnails: true,
            })
          : original(message);
    });
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await popup.getByRole('button', { name: 'Add this page' }).click();
    await expect(popup.getByRole('dialog')).toContainText('Keep preview pictures?');
    return popup;
  }

  // The ordinary lock: the dialog goes, and the question is still to be asked.
  const popup = await offerInPopup();
  await driver.evaluate(() => chrome.runtime.sendMessage({ type: 'LOCK' }));
  await expect(popup.getByRole('button', { name: 'Unlock' })).toBeVisible();
  await expect(popup.getByRole('dialog')).toHaveCount(0);
  expect(await offered()).toEqual({ offered: false, local: false });
  await popup.close();

  // The panic shortcut's. The popup closes itself, and nothing may go out on its way.
  await unlockFrom(driver);
  const panicked = await offerInPopup();
  const closed = panicked.waitForEvent('close');
  await driver.evaluate(() => chrome.runtime.sendMessage({ type: 'LOCK', panic: true }));
  await closed;
  expect(await offered()).toEqual({ offered: false, local: false });

  // And a Cancel is still an answer: the offer is made, declined, and does not come back.
  await unlockFrom(driver);
  const dismissed = await offerInPopup();
  await dismissed.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(dismissed.getByRole('dialog')).toHaveCount(0);
  await expect.poll(offered).toEqual({ offered: true, local: false });
  await dismissed.close();
  await driver.evaluate(() => chrome.runtime.sendMessage({ type: 'LOCK' }));
  await driver.close();
});

/**
 * A destroy and a lock, in either order (ARCHITECTURE §5.1).
 *
 * The synced copy goes first, and the vault only had to be open for the local erase after it. So a
 * lock landing in between — the panic shortcut here, or an idle timeout during Drive's round trip —
 * left the synced copy gone and the vault here kept, and the manager, repainted by that lock, said
 * only "the vault is locked". Now a locked vault is refused before anything is touched, and saying
 * so; and a destroy that has started finishes.
 */
test('a destroy is refused before it starts on a locked vault, and finished once it has', async () => {
  const driver = await openPage('manager.html');
  await unlockFrom(driver);
  await driver.evaluate(() =>
    chrome.runtime.sendMessage({
      type: 'ADD_URL',
      url: 'https://vaultamark-e2e.invalid/synced',
      title: 'Synced away',
    }),
  );
  await driver.evaluate(() => chrome.runtime.sendMessage({ type: 'SYNC_NOW' }));
  const worker = await serviceWorker();
  const syncedKeys = async (): Promise<string[]> =>
    await worker.evaluate(async () =>
      Object.keys(await chrome.storage.sync.get(null)).filter((key) => key.startsWith('vm.s.')),
    );
  const synced = await syncedKeys();
  expect(synced.length).toBeGreaterThan(0);

  async function armDestroy(): Promise<{ manager: Page; press: () => Promise<void> }> {
    const manager = await openPage('manager.html#settings');
    const zone = manager.locator('.vm-danger-zone');
    await zone.getByLabel('Type the phrase to confirm').fill('destroy my vault');
    const button = zone.getByRole('button', { name: 'Destroy this vault' });
    await button.click();
    await expect(zone.getByText('Last chance.')).toBeVisible();
    return {
      manager,
      press: async () => {
        await button.click();
      },
    };
  }

  // Locked before the press reaches the worker. Clearing the session is a lock this page has not
  // heard about, so the settings screen is still up to be pressed on.
  const refused = await armDestroy();
  await worker.evaluate(() => chrome.storage.session.clear());
  await refused.press();
  await expect(refused.manager.getByRole('alert')).toContainText(
    'The vault was locked before it could be destroyed. Nothing has been erased',
  );
  expect(await syncedKeys()).toEqual(synced);
  expect(
    await driver.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_STATE' })),
  ).toMatchObject({ exists: true, locked: true });
  await refused.manager.close();

  // Locked while the synced copy is being removed: held at its first read of the sync area until
  // the panic shortcut has landed.
  await unlockFrom(driver);
  const started = await armDestroy();
  await worker.evaluate(() => {
    const sync = chrome.storage.sync as unknown as { get: (keys: unknown) => Promise<unknown> };
    const read = sync.get.bind(sync);
    const hold = globalThis as unknown as { __vmHeld?: boolean; __vmRelease?: boolean };
    sync.get = async (keys: unknown) => {
      if (keys === null) {
        sync.get = read;
        hold.__vmHeld = true;
        while (hold.__vmRelease !== true) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return await read(keys);
    };
  });
  await started.press();
  await expect
    .poll(() => worker.evaluate(() => (globalThis as { __vmHeld?: boolean }).__vmHeld === true))
    .toBe(true);
  await driver.evaluate(() => chrome.runtime.sendMessage({ type: 'LOCK', panic: true }));
  await worker.evaluate(() => {
    (globalThis as { __vmRelease?: boolean }).__vmRelease = true;
  });

  await expect(started.manager.getByText('There is no vault on this device yet.')).toBeVisible();
  await expect(
    started.manager.getByText('The vault has been erased, here and from sync.'),
  ).toBeVisible();
  expect(await syncedKeys()).toEqual([]);
  expect(
    await driver.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_STATE' })),
  ).toMatchObject({ exists: false, adoptable: false });
  await started.manager.close();

  // A vault for the test after this one, locked the way it expects to find it.
  expect(
    await driver.evaluate(
      (password) => chrome.runtime.sendMessage({ type: 'CREATE_VAULT', password }),
      PASSWORD,
    ),
  ).toEqual({ type: 'OK' });
  await driver.evaluate(() => chrome.runtime.sendMessage({ type: 'LOCK' }));
  await driver.close();
});

/**
 * Destroying the vault says what became of the synced copy (ARCHITECTURE §5.1): three sentences,
 * because there are three outcomes.
 *
 * None of them used to reach the screen. The destroy ends with a lock broadcast, which repainted the
 * manager before the answer arrived, and the sentence was then written into a settings screen that
 * was no longer on the page. "The synced copy could not be reached and is still there" is the one
 * that matters, and nobody ever read it.
 *
 * Last in this file, because afterwards there is no vault to test anything else against.
 */
test('destroying the vault says what became of the synced copy', async () => {
  async function destroy(beforeErase?: () => Promise<void>): Promise<Page> {
    const manager = await openPage('manager.html#settings');
    const zone = manager.locator('.vm-danger-zone');
    await zone.getByLabel('Type the phrase to confirm').fill('destroy my vault');
    await zone.getByRole('button', { name: 'Destroy this vault' }).click();
    await expect(zone.getByText('Last chance.')).toBeVisible();
    await beforeErase?.();
    await zone.getByRole('button', { name: 'Destroy this vault' }).click();
    await expect(manager.getByText('There is no vault on this device yet.')).toBeVisible();
    return manager;
  }

  const driver = await openPage('manager.html');
  await unlockFrom(driver);

  const erased = await destroy();
  await expect(erased.getByText('The vault has been erased, here and from sync.')).toBeVisible();
  // And the sentence is true: nothing here, and nothing in the sync area for this profile to adopt.
  expect(
    await erased.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_STATE' })),
  ).toMatchObject({ exists: false, adoptable: false });
  await erased.close();

  // The sentence that asks for something to be done. Drive being offline is how it happens in the
  // field; a sync area that cannot be read is the same answer from the worker's side. Broken only
  // for the press itself, so the settings screen is built from a sync area that works.
  expect(
    await driver.evaluate(
      (password) => chrome.runtime.sendMessage({ type: 'CREATE_VAULT', password }),
      PASSWORD,
    ),
  ).toEqual({ type: 'OK' });
  const worker = await serviceWorker();
  const stranded = await destroy(async () => {
    await worker.evaluate(() => {
      const sync = chrome.storage.sync as unknown as { get: () => Promise<never> };
      sync.get = () => Promise.reject(new Error('offline'));
    });
  });
  await expect(stranded.getByRole('alert')).toContainText(
    'the synced copy could not be reached and is still there',
  );
  await driver.close();
});
