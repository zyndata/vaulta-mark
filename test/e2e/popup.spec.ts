/**
 * The Phase-5 definition of done, in a real Chromium with the real built extension: a bookmark in
 * the vault is listed, filtered, opened, deleted and undone from the popup — and **zero** network
 * requests happen while any of it does (INV-4).
 *
 * That last one is why this file exists rather than another unit test. INV-4 is a statement about
 * what the browser does, and no mock can make it: a favicon service, a font, an analytics beacon or
 * a stray `fetch` would pass every unit test in the suite and fail here.
 *
 * Two things this harness cannot do, and how each is covered instead:
 *
 * - **`activeTab` cannot be granted.** It comes from a click on the toolbar button, and Playwright
 *   drives pages, not browser chrome. So "Add this page" is exercised for its *failure* path here —
 *   which must be an explanation, not silence — and the succeeding path is covered end to end in
 *   `test/integration/add-and-open.test.ts` against the tab API.
 * - **There is no incognito profile** in a persistent context. Opening is asserted through a spy on
 *   `chrome.windows.create` installed in the service worker, exactly as PLAN Phase 5 prescribes.
 */

import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type Page,
  type Worker,
} from '@playwright/test';

import { expectNoA11yViolations } from './a11y.js';
import { extensionArgs } from './harness.js';

const DIST = fileURLToPath(new URL('../../dist', import.meta.url));

const PASSWORD = 'correct horse battery staple';
const CONFIRM_PHRASE = 'I understand';

/** `.invalid` is reserved and unresolvable, so a request for it could only ever be ours. */
const PAGE_URL = 'https://vaultamark-e2e.invalid/an-article';
const PAGE_TITLE = 'An article worth keeping';

let context: BrowserContext;
let userDataDir: string;
let extensionId: string;
/** Every http(s) request anything in this context tried to make. Must stay empty. */
const requests: string[] = [];

async function serviceWorker(): Promise<Worker> {
  const existing = context.serviceWorkers()[0];
  return existing ?? (await context.waitForEvent('serviceworker'));
}

async function openPopup(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  return page;
}

/**
 * Replace `chrome.windows.create` in the service worker with a recorder.
 *
 * A persistent context has no incognito profile to open a window into, and asserting on the call is
 * what the plan asks for. The spy also stops a real window from stealing focus mid-run.
 */
async function spyOnWindowCreate(worker: Worker): Promise<void> {
  await worker.evaluate(() => {
    const target = globalThis as unknown as { __vmWindows?: unknown[]; chrome: typeof chrome };
    target.__vmWindows = [];
    target.chrome.windows.create = (options?: unknown) => {
      target.__vmWindows?.push(options);
      return Promise.resolve({ id: 99, incognito: true } as chrome.windows.Window);
    };
  });
}

/**
 * The row for a bookmark.
 *
 * By class rather than by role: a row is an open button plus a delete button, and both carry the
 * title in their accessible name — deliberately, so a screen reader hears which one it is about.
 */
function rowFor(page: Page, title: string) {
  return page.locator('.vm-row-open').filter({ hasText: title });
}

async function createdWindows(worker: Worker): Promise<unknown[]> {
  const windows = await worker.evaluate(
    () =>
      (globalThis as unknown as { __vmWindows?: chrome.windows.CreateData[] }).__vmWindows ?? [],
  );
  // The shape copied from the source window (ARCHITECTURE §9) depends on the runner's screen, so it
  // is left out. `incognito` stays in: a fallback window that turned incognito is the bug.
  return windows.map(({ url, focused, incognito }) => ({ url, focused, incognito }));
}

/**
 * Vault a URL through the context-menu entry point.
 *
 * Sent from an extension page rather than from the worker: Chrome does not deliver a service
 * worker's own `sendMessage` back to its own listener.
 */
async function vault(page: Page, url: string, title: string): Promise<unknown> {
  return await page.evaluate(
    ([u, t]) => chrome.runtime.sendMessage({ type: 'ADD_URL', url: u, title: t }),
    [url, title],
  );
}

test.beforeAll(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), 'vaultamark-e2e-popup-'));
  context = await chromium.launchPersistentContext(userDataDir, {
    // See lock.spec.ts: the default headless build does not run extensions at all.
    channel: 'chromium',
    headless: true,
    args: extensionArgs(DIST),
  });

  // INV-4, enforced rather than observed: anything that tries to reach the network is recorded and
  // aborted, so a regression fails an assertion instead of quietly succeeding over the wire.
  for (const pattern of ['http://**', 'https://**']) {
    await context.route(pattern, (route) => {
      requests.push(route.request().url());
      return route.abort();
    });
  }

  const worker = await serviceWorker();
  extensionId = new URL(worker.url()).host;
});

test.afterAll(async () => {
  await context.close();
  await rm(userDataDir, { recursive: true, force: true });
});

test('lists, filters, opens, deletes and undoes a bookmark without touching the network', async () => {
  const worker = await serviceWorker();
  await spyOnWindowCreate(worker);

  // ---------------------------------------------------------------- create the vault
  const popup = await openPopup();
  // The create screen is a document that exists exactly once per profile, so the axe pass over it
  // has to happen here or not at all. It is also the one screen a first-time user cannot skip.
  await expectNoA11yViolations(popup, 'the popup, create screen');
  await popup.getByLabel('Master password').fill(PASSWORD);
  await popup.getByLabel('Repeat the password').fill(PASSWORD);
  await popup.getByLabel('Type the phrase to confirm').fill(CONFIRM_PHRASE);
  await popup.getByRole('button', { name: 'Create vault' }).click();

  await expect(popup.getByRole('button', { name: 'Add this page' })).toBeVisible();
  await expect(popup.getByText(/Nothing in the vault yet/)).toBeVisible();

  // ---------------------------------------------------------------- nothing fails silently
  // The tab in front is this popup page, opened as a tab, and the worker has to refuse it out loud —
  // a dead button is how someone concludes the extension is broken. *Which* refusal depends on the
  // browser: through Chromium 153 the page's URL was unreadable without an `activeTab` grant
  // ("no page to add"); from Chromium 159 an extension can read its own pages' URLs, so the answer is
  // the internal-page one. Both are the product saying no, which is what this step is about.
  await popup.getByRole('button', { name: 'Add this page' }).click();
  await expect(
    popup.getByText(/There is no page to add here\.|one of the browser's own pages/u),
  ).toBeVisible();

  // ---------------------------------------------------------------- vault a page
  await vault(popup, PAGE_URL, PAGE_TITLE);
  await vault(popup, 'https://vaultamark-e2e.invalid/recipes', 'Recipes');

  const listed = await openPopup();
  const row = rowFor(listed, PAGE_TITLE);
  await expect(row).toBeVisible();
  await expect(listed.getByText('vaultamark-e2e.invalid').first()).toBeVisible();

  // The filter searches the vault, not only the rows already on screen.
  await listed.getByLabel('Filter your vault').fill('nothing matches this');
  await expect(listed.getByText(/Nothing matches/)).toBeVisible();
  await listed.getByLabel('Filter your vault').fill('article');
  await expect(row).toBeVisible();
  await expect(rowFor(listed, 'Recipes')).toHaveCount(0);
  await listed.getByLabel('Filter your vault').fill('');

  // ---------------------------------------------------------------- opening it
  // "Allow in Incognito" is off in a fresh profile, so the popup sends the user to the guided
  // prompt and opens nothing at all — the behaviour the whole product rests on.
  const guidePromise = context.waitForEvent('page');
  await rowFor(listed, PAGE_TITLE).click();
  const guide = await guidePromise;
  await guide.waitForLoadState();

  await expect(guide.getByText(/needs permission to open incognito windows/)).toBeVisible();
  // Step 1 is a button that opens the page — an `<a href="chrome://…">` would be refused, a
  // `tabs.create` is not. Opened and closed here rather than only asserted on, so the tab does not
  // outlive the check.
  const settingsTab = context.waitForEvent('page');
  await guide.getByRole('button', { name: 'Open that page' }).click();
  const settings = await settingsTab;
  expect(settings.url()).toBe(`chrome://extensions/?id=${extensionId}`);
  await settings.close();
  await guide.getByRole('button', { name: 'Re-check' }).click();
  await expect(guide.getByText(/Still off/)).toBeVisible();
  expect(await createdWindows(worker)).toEqual([]);

  // The labelled fallback is the only thing that opens a normal window, and only when pressed.
  await guide.getByRole('button', { name: 'Open in a normal window' }).click();
  await expect.poll(async () => await createdWindows(worker)).toEqual([
    { url: PAGE_URL, focused: true },
  ]);
  await guide.close();

  // ---------------------------------------------------------------- delete, then undo
  const final = await openPopup();
  // The "×" beside a row is a target the pointer finds on its way to the row, so it asks — the
  // same dialog, in the same words, that the manager asks. Dismissing it changes nothing.
  await final.getByRole('button', { name: new RegExp(`Delete .${PAGE_TITLE}`) }).click();
  await final.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(rowFor(final, PAGE_TITLE)).toBeVisible();

  await final.getByRole('button', { name: new RegExp(`Delete .${PAGE_TITLE}`) }).click();
  await final.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(final.getByText(new RegExp(`Deleted .${PAGE_TITLE}`))).toBeVisible();
  await expect(rowFor(final, PAGE_TITLE)).toHaveCount(0);

  // **The offer has to last as long as it says it does.** A delete schedules a sync, the sync
  // settles three seconds later, and the popup used to rebuild its whole shell on the status
  // broadcast — so the undo, and the bar drawing its deadline, vanished at three seconds of eight.
  // Four seconds is past that fuse and still inside the window.
  await final.waitForTimeout(4_000);
  await expect(final.locator('.vm-toast--timed')).toBeVisible();

  await final.getByRole('button', { name: 'Undo' }).click();
  await expect(rowFor(final, PAGE_TITLE)).toBeVisible();

  // ---------------------------------------------------------------- INV-4
  // Browsing the vault rendered two favicons, a guided prompt and three popups. None of it may have
  // produced a single request — not for an icon, not for a font, not for anything.
  expect(requests).toEqual([]);
});

/**
 * The Folders tab (ARCHITECTURE §19), in the real built popup: down and back up by mouse and by
 * keyboard, the folder remembered by the next popup, a search across the whole vault that names
 * each result's folder and marks what matched — and a tab switch that keeps what was typed, which
 * is the screen *not* being rebuilt for the setting the switch writes.
 */
test('browses folders, remembers the one it was in, and says where a search result lives', async () => {
  const setup = await openPopup();
  interface Answer {
    id?: string;
    item?: { id: string };
  }
  const send = async (message: unknown): Promise<Answer> =>
    await setup.evaluate<Answer, unknown>((m) => chrome.runtime.sendMessage(m), message);
  const work = (await send({ type: 'CREATE_FOLDER', title: 'Work' })).id;
  const projects = (await send({ type: 'CREATE_FOLDER', title: 'Projects', parentId: work })).id;
  const roadmap = (
    await send({
      type: 'ADD_URL',
      url: 'https://vaultamark-e2e.invalid/roadmap',
      title: 'Quarterly roadmap',
    })
  ).item?.id;
  await send({ type: 'MOVE_ITEMS', ids: [roadmap], parentId: projects });
  // Enough bookmarks in a folder that the list scrolls, each with a path on its row.
  const archive = (await send({ type: 'CREATE_FOLDER', title: 'Archive' })).id;
  const archived: string[] = [];
  for (let index = 0; index < 24; index++) {
    const added = await send({
      type: 'ADD_URL',
      url: `https://vaultamark-e2e.invalid/old/${String(index)}`,
      title: `Old note ${String(index)}`,
    });
    if (added.item !== undefined) archived.push(added.item.id);
  }
  await send({ type: 'MOVE_ITEMS', ids: archived, parentId: archive });
  await setup.close();

  const popup = await openPopup();
  const projectsRow = popup.getByRole('button', { name: /^Projects, 1 bookmark$/ });
  // Recent is where a profile starts, and a row that is in a folder says which.
  await expect(popup.getByRole('tab', { name: 'Recent' })).toHaveAttribute('aria-selected', 'true');
  await expect(rowFor(popup, 'Quarterly roadmap')).toContainText('Work › Projects');
  // The screen reader's "in folder" is absolutely placed. Placed against anything but its row, it
  // lands at the row's unscrolled position — far below the popup — and the popup itself scrolls.
  expect(
    await popup.evaluate(() => {
      const root = document.querySelector('#vm-root');
      return root === null ? null : root.scrollHeight - root.clientHeight;
    }),
    'the popup itself scrolls',
  ).toBeLessThanOrEqual(0);

  await popup.getByRole('tab', { name: 'Folders' }).click();
  // The folder rows, at the top level where there are some: named by their count (WCAG 2.5.3).
  await expect(popup.getByRole('button', { name: /^Archive, 24 bookmarks$/ })).toBeVisible();
  await expectNoA11yViolations(popup, 'the popup, the folder rows');
  await popup.getByRole('button', { name: /^Work, 1 bookmark$/ }).click();
  await expect(popup.getByRole('navigation', { name: 'Folder path' })).toContainText('Work');
  await projectsRow.click();
  // Inside its own folder a row has nothing to say about where it is.
  await expect(rowFor(popup, 'Quarterly roadmap')).toBeVisible();
  await expect(rowFor(popup, 'Quarterly roadmap')).not.toContainText('›');
  await expectNoA11yViolations(popup, 'the popup, inside a folder');

  // Backspace in the empty filter goes up a folder, and leaves the keyboard in the filter.
  await popup.getByLabel('Filter your vault').focus();
  await popup.keyboard.press('Backspace');
  await expect(projectsRow).toBeVisible();
  await expect(popup.getByLabel('Filter your vault')).toBeFocused();
  await popup.close();

  // The next popup opens where this one was left: the Folders tab, inside Work.
  const reopened = await openPopup();
  const filter = reopened.getByLabel('Filter your vault');
  await expect(reopened.getByRole('tab', { name: 'Folders' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  const projectsAgain = reopened.getByRole('button', { name: /^Projects, 1 bookmark$/ });
  await expect(projectsAgain).toBeVisible();

  // A search covers the whole vault, names the folder, and marks what it matched.
  await filter.fill('roadm');
  await expect(rowFor(reopened, 'Quarterly roadmap')).toContainText('Work › Projects');
  await expect(rowFor(reopened, 'Quarterly roadmap').locator('mark')).toHaveText('roadm');
  await expect(rowFor(reopened, 'Recipes')).toHaveCount(0);
  // And it is not this folder's search: a top-level bookmark is found from inside Work, with no
  // folder to name.
  await filter.fill('recipes');
  await expect(rowFor(reopened, 'Recipes')).toBeVisible();
  await expect(rowFor(reopened, 'Recipes')).not.toContainText('📁');
  await filter.fill('roadm');

  // The tab is a setting, and its `SETTINGS_CHANGED` comes back to this popup like any other. A
  // repaint for it would empty the filter; the wait is long enough for the broadcast to land.
  await reopened.getByRole('tab', { name: 'Recent' }).click();
  await reopened.waitForTimeout(1_000);
  await expect(filter).toHaveValue('roadm');
  await expect(rowFor(reopened, 'Quarterly roadmap')).toBeVisible();

  // The arrows move between the tabs and switch as they go.
  await reopened.getByRole('tab', { name: 'Recent' }).press('ArrowRight');
  await expect(reopened.getByRole('tab', { name: 'Folders' })).toBeFocused();
  await expect(reopened.getByRole('tab', { name: 'Folders' })).toHaveAttribute(
    'aria-selected',
    'true',
  );

  // Enter goes into a folder with the keyboard on its first row; Alt+← comes back out onto the
  // folder that was left.
  await filter.fill('');
  await projectsAgain.press('Enter');
  await expect(rowFor(reopened, 'Quarterly roadmap')).toBeFocused();
  await reopened.keyboard.press('Alt+ArrowLeft');
  await expect(projectsAgain).toBeFocused();

  // Back to the default, for the accessibility pass below.
  await reopened.getByRole('tab', { name: 'Recent' }).click();
  expect(requests).toEqual([]);
  await reopened.close();
});

/**
 * Where "Add this page" puts a page — decided in the popup, so tested in the popup.
 *
 * The add itself cannot succeed here: `activeTab` comes from a click on the toolbar button, and the
 * tab in front is this popup page (see the top of the file). What can be watched is the request the
 * popup sends, so `chrome.runtime.sendMessage` is wrapped before the popup's own script runs: every
 * `ADD_ACTIVE_TAB` is recorded, and answered with a canned reply when the step needs one — the reply
 * the worker gives for a saved page, and for a folder that has gone.
 */
test('"Add this page" saves into the folder on screen, and only on the Folders tab', async () => {
  const page = await context.newPage();
  await page.addInitScript(() => {
    const runtime = chrome.runtime as unknown as { sendMessage: (m: unknown) => Promise<unknown> };
    const original = runtime.sendMessage.bind(runtime);
    const spy = globalThis as unknown as { __vmAdds: unknown[]; __vmAddAnswer: unknown };
    spy.__vmAdds = [];
    spy.__vmAddAnswer = null;
    runtime.sendMessage = (message: unknown) => {
      if ((message as { type?: unknown }).type === 'ADD_ACTIVE_TAB') {
        spy.__vmAdds.push(message);
        if (spy.__vmAddAnswer !== null) return Promise.resolve(spy.__vmAddAnswer);
      }
      return original(message);
    };
  });
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const lastAdd = async (): Promise<unknown> =>
    await page.evaluate(() => (globalThis as unknown as { __vmAdds: unknown[] }).__vmAdds.at(-1));
  const answerAdd = async (answer: unknown): Promise<void> => {
    await page.evaluate((a) => {
      (globalThis as unknown as { __vmAddAnswer: unknown }).__vmAddAnswer = a;
    }, answer);
  };
  interface Created {
    id: string;
  }
  const created = async (title: string, parentId?: string): Promise<string> =>
    (
      await page.evaluate<Created, readonly [string, string | undefined]>(
        async ([t, p]) =>
          await chrome.runtime.sendMessage({
            type: 'CREATE_FOLDER',
            title: t,
            ...(p === undefined ? {} : { parentId: p }),
          }),
        [title, parentId] as const,
      )
    ).id;
  const inbox = await created('Inbox');
  let deepest: string | undefined;
  for (const level of [1, 2, 3, 4, 5]) deepest = await created(`Level ${String(level)}`, deepest);
  const addButton = page.getByRole('button', { name: 'Add this page' });
  const crumbs = page.getByRole('navigation', { name: 'Folder path' });

  // Recent: the top level, as before — no folder in the request at all.
  await expect(page.getByRole('tab', { name: 'Recent' })).toHaveAttribute('aria-selected', 'true');
  await addButton.click();
  await expect.poll(lastAdd).toEqual({ type: 'ADD_ACTIVE_TAB' });

  // Folders, inside an empty folder: it says so, and the add goes into it.
  await page.getByRole('tab', { name: 'Folders' }).click();
  await crumbs.getByRole('button', { name: 'All bookmarks' }).click();
  await page.getByRole('button', { name: /^Inbox, 0 bookmarks$/ }).click();
  await expect(page.getByText(/This folder is empty\./u)).toBeVisible();
  await expect(addButton).toHaveAttribute('title', 'Saves the tab you are on to “Inbox”.');
  await addButton.click();
  await expect.poll(lastAdd).toEqual({ type: 'ADD_ACTIVE_TAB', parentId: inbox });

  await answerAdd({
    type: 'ADDED',
    status: 'added',
    item: {
      id: 'canned',
      title: 'A page in front',
      url: 'https://vaultamark-e2e.invalid/front',
      createdAt: 0,
      hasPreview: false,
    },
  });
  await addButton.click();
  await expect(page.getByText('Saved “A page in front” to “Inbox”.')).toBeVisible();

  // The folder goes away while the popup shows it, with a search in the filter. The add fails out
  // loud, and the breadcrumbs — which a search does not redraw — come back to the top level.
  await page.evaluate(
    (id) => chrome.runtime.sendMessage({ type: 'DELETE_FOLDER', id, mode: 'recursive' }),
    inbox,
  );
  await answerAdd({ type: 'ERROR', code: 'INVALID_MUTATION' });
  await page.getByLabel('Filter your vault').fill('recipes');
  await addButton.click();
  await expect(
    page.getByText('“Inbox” is no longer in the vault, so nothing was saved.'),
  ).toBeVisible();
  await expect(crumbs).not.toContainText('Inbox');
  await expect(page.getByRole('button', { name: 'Up one folder' })).toHaveCount(0);
  await expect(addButton).toHaveAttribute('title', '');

  // Five folders deep the path folds its middle and keeps its ends, on one line.
  await answerAdd(null);
  await page.getByLabel('Filter your vault').fill('');
  for (const level of [1, 2, 3, 4, 5]) {
    await page
      .getByRole('button', { name: new RegExp(`^Level ${String(level)}, 0 bookmarks$`) })
      .click();
  }
  await expect(crumbs.locator('.vm-crumb--here')).toHaveText('Level 5');
  await expect(crumbs.locator('.vm-crumb-gap')).toHaveAttribute(
    'title',
    'Level 1 › Level 2 › Level 3',
  );
  expect(
    await crumbs.evaluate((nav) => nav.scrollWidth - nav.clientWidth),
    'the path runs off the side',
  ).toBeLessThanOrEqual(0);

  await page.getByRole('tab', { name: 'Recent' }).click();
  expect(requests).toEqual([]);
  await page.close();
});

/**
 * The popup's remaining documents (PLAN §9 Phase 12).
 *
 * Four screens live in one 26.4rem × 37.5rem window and the axe run only ever sees one of them at
 * a time: unlocked, settings, and — after the vault is shut — unlock. Run after the journey above,
 * which leaves a vault with something in it, because an empty list is not the document anybody has.
 */
test('every popup screen is free of critical and serious accessibility violations', async () => {
  const popup = await openPopup();
  await expect(popup.getByRole('button', { name: 'Add this page' })).toBeVisible();
  await expectNoA11yViolations(popup, 'the popup, unlocked with bookmarks');

  // Settings is a screen rather than a dialog here (post-phase-7 UI pass), which makes it a
  // document of its own: nothing but controls, which is where labelling goes wrong.
  await popup.getByRole('button', { name: 'Settings' }).click();
  await expect(popup.getByRole('button', { name: 'Back' })).toBeVisible();
  await expectNoA11yViolations(popup, 'the popup, settings screen');
  await popup.getByRole('button', { name: 'Back' }).click();

  await popup.getByRole('button', { name: 'Lock' }).click();
  await expect(popup.getByLabel('Master password')).toBeVisible();
  await expectNoA11yViolations(popup, 'the popup, unlock screen');

  // Still nothing over the wire, from any of it — axe injects its own script by evaluation, and a
  // page that reached for a font or an icon while being audited would be caught here.
  expect(requests).toEqual([]);
  await popup.close();
});
