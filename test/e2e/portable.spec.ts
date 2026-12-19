/**
 * Import and export in a real Chromium, against the real built extension.
 *
 * The journey this covers is the one nothing else can: a file actually leaving the browser and
 * coming back. Everything up to `FILE` is asserted in the unit suites; what needs a browser is the
 * object-URL download, the file input, the typed gate in front of a replace-mode import, and the
 * fact that the whole of it works with **no `downloads` permission** in the manifest.
 *
 * Two harness limits shape it, both familiar from the other specs:
 *
 * - Playwright cannot grant `activeTab`, so bookmarks are vaulted through `ADD_URL`.
 * - A download triggered by a synthetic `<a download>` click inside an extension page is awkward to
 *   intercept, so the file's *contents* are captured by stubbing `URL.createObjectURL` — which is
 *   also the one line of the delivery path worth pinning, since it is what the `downloads`
 *   permission would otherwise have been needed for.
 *
 * The native-bookmark half is deliberately not driven here: `chrome.permissions.request` needs a
 * real user gesture on a browser-level prompt that Playwright cannot answer. It is covered against
 * a mocked `chrome.bookmarks` in `test/unit/import/native-bookmarks.test.ts`, and PLAN §9 asks for
 * the real-profile check to be done by hand and written up in the commit.
 */

import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';

import { extensionArgs } from './harness.js';

const DIST = fileURLToPath(new URL('../../dist', import.meta.url));

const PASSWORD = 'correct horse battery staple';
const CONFIRM_PHRASE = 'I understand';
const REPLACE_PHRASE = 'REPLACE MY VAULT';

const PAGES: readonly (readonly [string, string])[] = [
  ['https://vaultamark-io.invalid/risotto', 'Mushroom risotto, properly'],
  ['https://vaultamark-io.invalid/bread', 'Overnight bread'],
];

let context: BrowserContext;
let userDataDir: string;
let extensionId: string;
let scratch: string;

async function openPage(path: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/${path}`);
  return page;
}

async function vault(page: Page, url: string, title: string): Promise<void> {
  await page.evaluate(
    ([u, t]) => chrome.runtime.sendMessage({ type: 'ADD_URL', url: u, title: t }),
    [url, title],
  );
}

/**
 * Capture what the page hands to `URL.createObjectURL`, instead of downloading it.
 *
 * This is the delivery path itself (`manager/io.ts`): a Blob, an object URL, a synthetic click, and
 * a revoke in the same turn. Stubbing the first step reads the bytes and proves the last one — the
 * page never reaches for `chrome.downloads`, which it does not have.
 */
async function captureDownload(page: Page): Promise<void> {
  await page.evaluate(() => {
    const captured: { text: string; revoked: boolean } = { text: '', revoked: false };
    (window as unknown as { __captured: typeof captured }).__captured = captured;
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob: Blob): string => {
      void blob.text().then((text) => (captured.text = text));
      return create(blob);
    };
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url: string): void => {
      captured.revoked = true;
      revoke(url);
    };
  });
}

async function capturedFile(page: Page): Promise<{ text: string; revoked: boolean }> {
  await expect
    .poll(async () =>
      page.evaluate(() => (window as unknown as { __captured: { text: string } }).__captured.text.length),
    )
    .toBeGreaterThan(0);
  return await page.evaluate(
    () => (window as unknown as { __captured: { text: string; revoked: boolean } }).__captured,
  );
}

test.beforeAll(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), 'vaultamark-e2e-io-'));
  scratch = await mkdtemp(join(tmpdir(), 'vaultamark-e2e-files-'));
  context = await chromium.launchPersistentContext(userDataDir, {
    // The default headless build does not run extensions at all — see lock.spec.ts.
    channel: 'chromium',
    headless: true,
    args: extensionArgs(DIST),
  });

  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  extensionId = new URL(worker.url()).host;

  const popup = await openPage('popup.html');
  await popup.getByLabel('Master password').fill(PASSWORD);
  await popup.getByLabel('Repeat the password').fill(PASSWORD);
  await popup.getByLabel('Type the phrase to confirm').fill(CONFIRM_PHRASE);
  await popup.getByRole('button', { name: 'Create vault' }).click();
  await expect(popup.getByRole('button', { name: 'Add this page' })).toBeVisible();

  for (const [url, title] of PAGES) await vault(popup, url, title);
  await popup.close();
});

test.afterAll(async () => {
  await context.close();
  await rm(userDataDir, { recursive: true, force: true });
  await rm(scratch, { recursive: true, force: true });
});

test('backs the vault up and restores it from the file', async () => {
  const page = await openPage('manager.html');
  await expect(page.locator('.vm-row').filter({ hasText: 'Mushroom risotto' })).toBeVisible();

  // ---------------------------------------------------------------- export
  await captureDownload(page);
  await page.getByRole('button', { name: 'Import & export' }).click();
  await page.getByRole('button', { name: 'Save a backup…' }).click();

  // Scoped to the dialog throughout: the section behind it carries the same heading and the same
  // button label, which is right for a reader and ambiguous for a locator.
  const backup = page.getByRole('dialog');
  await expect(backup.getByRole('heading', { name: 'Back up the vault' })).toBeVisible();
  await backup.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await backup.getByRole('button', { name: 'Save a backup…' }).click();

  const saved = await capturedFile(page);
  expect(saved.revoked).toBe(true);
  const parsed = JSON.parse(saved.text) as { magic: string; payload: string };
  expect(parsed.magic).toBe('VAULTAMARK-EXPORT');
  // The whole point: nothing legible in the file.
  expect(saved.text).not.toContain('risotto');
  expect(saved.text).not.toContain('vaultamark-io.invalid');

  // ---------------------------------------------------------------- delete a bookmark
  await page.getByRole('button', { name: 'Back to bookmarks' }).click();
  const doomed = page.locator('.vm-row').filter({ hasText: 'Overnight bread' });
  await doomed.click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).last().click();
  await expect(doomed).toHaveCount(0);

  // ---------------------------------------------------------------- import it back
  const file = join(scratch, 'backup.vmv');
  await writeFile(file, saved.text, 'utf8');

  await page.getByRole('button', { name: 'Import & export' }).click();
  await page.getByLabel('Backup file').setInputFiles(file);

  const open = page.getByRole('dialog');
  await expect(open.getByRole('heading', { name: 'Open the backup' })).toBeVisible();

  // A wrong password is answered *in the dialog*. It has to be: the file input is cleared on change,
  // so a dialog that closed to report the failure would cost the user the file they picked as well
  // as the password they mistyped.
  await open.getByLabel('Backup password').fill('not the password');
  await open.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(open.getByRole('alert')).toBeVisible();
  await expect(open.getByRole('heading', { name: 'Open the backup' })).toBeVisible();

  await open.getByLabel('Backup password').fill(PASSWORD);
  await open.getByRole('button', { name: 'Open', exact: true }).click();

  const preview = page.getByRole('dialog');
  await expect(preview.getByRole('heading', { name: 'What is in this backup' })).toBeVisible();
  // The counts agree with themselves: two bookmarks, and a sentence saying there are no folders
  // rather than a clause reading "in 0 folders". Two sentences since Phase 18, one count each —
  // the six-way enumeration this replaced could not have been written in a three-form language.
  await expect(preview.getByText('The file holds 2 bookmarks.')).toBeVisible();
  await expect(preview.getByText('There are no folders in it.')).toBeVisible();

  // **Replace**, not merge, because this is a restore.
  //
  // Merging the backup back in would not bring the deleted bookmark back and should not: the file
  // says it is alive, this vault says it was deleted, and the merge engine calls that a conflict for
  // the user to settle rather than silently undoing a deletion (§6.4). Replace is the mode that
  // means "this file is the vault now" — and it is the one behind the two gates.
  await preview.getByLabel('Replace this vault entirely').check();
  await preview.getByRole('button', { name: 'Continue' }).click();

  const first = page.getByRole('dialog');
  await expect(first.getByRole('heading', { name: 'Replace the whole vault?' })).toBeVisible();
  await first.getByLabel('Type the phrase to continue').fill(REPLACE_PHRASE);
  await first.getByRole('button', { name: 'Continue' }).click();

  const second = page.getByRole('dialog');
  await expect(second.getByRole('heading', { name: 'Last chance' })).toBeVisible();
  await second.getByRole('button', { name: 'Replace the vault' }).click();

  // The 24-hour undo is offered as soon as the replace lands.
  await expect(page.getByRole('button', { name: 'Undo the import' })).toBeVisible();
  // Every bookmark in the file was one this vault already had, one of them deleted: a restore, said
  // as one, rather than "Imported 0 bookmarks".
  const restored = 'Restored 2 bookmarks. The vault now holds 2 items.';
  await expect(page.getByRole('status').filter({ hasText: restored })).toBeVisible();

  await page.getByRole('button', { name: 'Back to bookmarks' }).click();
  // The backup is the vault again — including the bookmark deleted after it was taken.
  await expect(page.locator('.vm-row').filter({ hasText: 'Overnight bread' })).toBeVisible();
  await expect(page.locator('.vm-row').filter({ hasText: 'Mushroom risotto' })).toBeVisible();
});

/**
 * A file that cannot be restored is said to be a damaged file (§11.1). The dialog used to say "The
 * vault data on this device is damaged. Restore a backup to recover it." — about a vault with nothing
 * wrong with it, to someone restoring a backup.
 */
test('says a file it cannot restore is damaged, and nothing about the vault', async () => {
  const page = await openPage('manager.html');
  const backup = await readFile(join(scratch, 'backup.vmv'), 'utf8');
  const refused: readonly (readonly [string, string])[] = [
    ['cut-short.vmv', backup.slice(0, backup.length / 2)],
    ['empty.vmv', ''],
    ['foreign.json', '{"roots":{},"version":1}'],
  ];

  await page.getByRole('button', { name: 'Import & export' }).click();
  for (const [name, text] of refused) {
    const file = join(scratch, name);
    await writeFile(file, text, 'utf8');
    await page.getByLabel('Backup file').setInputFiles(file);

    const open = page.getByRole('dialog');
    await open.getByLabel('Backup password').fill(PASSWORD);
    await open.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(open.getByRole('alert'), name).toHaveText(
      'This file is damaged or was not made by VaultaMark.',
    );
    await open.getByRole('button', { name: 'Cancel' }).click();
    await expect(open).toHaveCount(0);
  }
});

/**
 * A merge that disagrees with the vault takes you to where the disagreement is settled.
 *
 * It runs after the first test and uses the file that one wrote, deliberately: the disagreement
 * needs a backup and a vault that have diverged, and deleting a bookmark the backup still holds is
 * the cheapest way to produce exactly one (§6.4 calls that an edit-delete conflict). What is being
 * asserted is the navigation — a count announced on a page that cannot act on it leaves the reader
 * to find the conflict screen for themselves, having been told something is wrong.
 */
test('a merge that produces conflicts opens the screen that settles them', async () => {
  const page = await openPage('manager.html');
  const file = join(scratch, 'backup.vmv');

  const doomed = page.locator('.vm-row').filter({ hasText: 'Overnight bread' });
  await doomed.click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).last().click();
  await expect(doomed).toHaveCount(0);

  await page.getByRole('button', { name: 'Import & export' }).click();
  // The replace in the first test is still undoable — until this merge (§11.1).
  await expect(page.getByRole('button', { name: 'Undo the import' })).toBeVisible();
  await page.getByLabel('Backup file').setInputFiles(file);

  const open = page.getByRole('dialog');
  await open.getByLabel('Backup password').fill(PASSWORD);
  await open.getByRole('button', { name: 'Open', exact: true }).click();

  const preview = page.getByRole('dialog');
  await expect(preview.getByRole('heading', { name: 'What is in this backup' })).toBeVisible();
  await preview.getByLabel('Merge into this vault').check();
  await preview.getByRole('button', { name: 'Continue' }).click();

  // No stop on the import screen: the conflict screen is where this ends.
  await expect(page.getByRole('heading', { name: 'Changed in two places' })).toBeVisible();
  await expect(page.locator('.vm-conflict')).toHaveCount(1);

  // And exactly one screen is on the page — the import screen it came from is gone, not underneath.
  await expect(page.locator('.vm-io')).toHaveCount(0);
  await expect(page.locator('.vm-layout')).toBeHidden();

  await page.getByRole('button', { name: 'Keep this device’s', exact: true }).click();
  await expect(page.locator('.vm-row').filter({ hasText: 'Mushroom risotto' })).toBeVisible();

  // The merge gave up the replace's undo: it offers the vault from before "the last import", and
  // restoring the replace's snapshot now would take the merge away with it.
  await expect
    .poll(async () =>
      page.evaluate(() =>
        chrome.runtime
          .sendMessage<{ type: string }, { available: boolean }>({ type: 'GET_ROLLBACK' })
          .then((offer) => offer.available),
      ),
    )
    .toBe(false);
  await page.getByRole('button', { name: 'Import & export' }).click();
  await expect(page.getByRole('button', { name: 'Allow reading bookmarks' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Undo the import' })).toHaveCount(0);
});
