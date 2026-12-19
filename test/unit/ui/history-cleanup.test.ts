/**
 * @vitest-environment jsdom
 *
 * The history-cleanup panel (`src/ui/history-cleanup.ts`), the widget that appears in both
 * onboarding step 5 and Settings → Privacy.
 *
 * It deletes browsing history, so what is worth testing is the order it insists on: explain, ask for
 * the permission, show the dry run, take a confirmation, and only then delete. Every one of those
 * steps is something a later change could quietly drop, and a panel that went straight from the
 * button to the deletion would still look right in a screenshot.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  historyCleanupPanel,
  type CleanupPreview,
  type HistoryCleanupDeps,
} from '../../../src/ui/history-cleanup.js';
import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';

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

/** Click the first button whose text is this `_locales` key — the mock returns keys verbatim. */
function press(root: ParentNode, key: string): void {
  const found = [...root.querySelectorAll('button')].find((b) => b.textContent === key);
  if (found === undefined) throw new Error(`no button "${key}" — got ${(root as Element).innerHTML}`);
  found.click();
}

/**
 * Click a button inside the modal.
 *
 * Scoped to the `<dialog>` on purpose: the confirmation's own button carries the same label as the
 * one on the panel behind it (they are the same action, so they are the same words), and an
 * unscoped search finds the panel's — which re-opens the dialog instead of confirming it.
 */
function pressInDialog(key: string): void {
  const dialog = document.querySelector('dialog');
  if (dialog === null) throw new Error('no dialog is open');
  press(dialog, key);
}

function has(root: ParentNode, key: string): boolean {
  return (root as Element).textContent.includes(key);
}

const PREVIEW: CleanupPreview = {
  granted: true,
  searched: 3,
  entries: 5,
  domains: [
    { domain: 'bbc.co.uk', entries: 2 },
    { domain: 'example.com', entries: 3 },
  ],
};

function deps(over: Partial<HistoryCleanupDeps> = {}): HistoryCleanupDeps {
  return {
    granted: true,
    request: vi.fn(() => Promise.resolve(true)),
    preview: vi.fn(() => Promise.resolve(PREVIEW)),
    clear: vi.fn(() => Promise.resolve(5)),
    ...over,
  };
}

/** Let the click handlers' promise chains settle. */
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  installChromeMock();
  shimDialog();
  document.body.replaceChildren();
});

afterEach(() => {
  uninstallChromeMock();
});

describe('before the permission is granted', () => {
  it('explains first and offers to ask, rather than asking on mount', async () => {
    const d = deps({ granted: false });
    const panel = historyCleanupPanel(d);

    expect(has(panel, 'historyPermissionExplained')).toBe(true);
    expect(d.request).not.toHaveBeenCalled();

    press(panel, 'historyGrantButton');
    await settle();
    expect(d.request).toHaveBeenCalledTimes(1);
    expect(has(panel, 'historyCheckButton')).toBe(true);
  });

  it('says so when the request is refused, and goes on offering to ask', async () => {
    // The sentence used to take the place of the button, and the only way back to it was to leave
    // the screen — in onboarding, to a screen that may never be seen again.
    const answers = [false, false, true];
    const d = deps({ granted: false, request: vi.fn(() => Promise.resolve(answers.shift() === true)) });
    const panel = historyCleanupPanel(d);

    for (let refusals = 0; refusals < 2; refusals++) {
      press(panel, 'historyGrantButton');
      await settle();
      expect(panel.querySelectorAll('[role="alert"]')).toHaveLength(1);
      expect(has(panel, 'historyRefused')).toBe(true);
      expect(has(panel, 'historyPermissionExplained')).toBe(true);
    }
    expect(d.preview).not.toHaveBeenCalled();

    press(panel, 'historyGrantButton');
    await settle();
    expect(has(panel, 'historyRefused')).toBe(false);
    expect(has(panel, 'historyGrantButton')).toBe(false);
    expect(has(panel, 'historyCheckButton')).toBe(true);
  });

  it('leaves the keyboard on the button there is, whichever way it is answered', async () => {
    const answers = [false, true];
    const panel = historyCleanupPanel(
      deps({ granted: false, request: () => Promise.resolve(answers.shift() === true) }),
    );
    document.body.append(panel);
    panel.querySelector('button')?.focus();

    press(panel, 'historyGrantButton');
    await settle();
    expect(document.activeElement?.textContent).toBe('historyGrantButton');
    press(panel, 'historyGrantButton');
    await settle();
    expect(document.activeElement?.textContent).toBe('historyCheckButton');
  });
});

describe('the dry run', () => {
  it('shows a count and a reviewable list, and deletes nothing', async () => {
    const d = deps();
    const panel = historyCleanupPanel(d);

    press(panel, 'historyCheckButton');
    await settle();

    expect(has(panel, 'historyDryRunEntries_other')).toBe(true);
    expect(has(panel, 'historyDryRunSites_other')).toBe(true);
    expect(panel.querySelectorAll('details li')).toHaveLength(2);
    expect(panel.textContent).toContain('bbc.co.uk');
    expect(d.clear).not.toHaveBeenCalled();
  });

  it('picks the "one" form of the sites family when only one site matched', async () => {
    const single: CleanupPreview = { ...PREVIEW, domains: [{ domain: 'a.test', entries: 5 }] };
    const panel = historyCleanupPanel(deps({ preview: vi.fn(() => Promise.resolve(single)) }));

    press(panel, 'historyCheckButton');
    await settle();
    expect(has(panel, 'historyDryRunSites_one')).toBe(true);
  });

  it('offers no delete button when there is nothing to delete', async () => {
    const empty: CleanupPreview = { granted: true, searched: 3, entries: 0, domains: [] };
    const d = deps({ preview: vi.fn(() => Promise.resolve(empty)) });
    const panel = historyCleanupPanel(d);

    press(panel, 'historyCheckButton');
    await settle();

    expect(has(panel, 'historyDryRunNothing_other')).toBe(true);
    expect(has(panel, 'historyClearButton')).toBe(false);
  });

  /*
   * "Nothing to remove" counts the sites it looked at, so it is a counted sentence like the rest
   * (ARCHITECTURE §18.2). Read from the real catalogues, because the mock answers with keys and the
   * defect was in the words: "None of the 1 sites", "Żadna z 1 witryn". A vault with no site to
   * look for — onboarding offers this panel before anything is saved — gets a sentence with no
   * count at all.
   */
  it.each([
    ['en', 0, 'Nothing to remove. Your vault has no sites to check.'],
    ['en', 1, "Nothing to remove. The one site in your vault has nothing in Chrome's history."],
    ['en', 3, "Nothing to remove. None of the 3 sites in your vault has anything in Chrome's history."],
    ['pl', 0, 'Nie ma czego usuwać. W Twoim sejfie nie ma witryn do sprawdzenia.'],
    ['pl', 1, 'Nie ma czego usuwać. Jedyna witryna w Twoim sejfie nie ma nic w historii Chrome.'],
    ['pl', 2, 'Nie ma czego usuwać. Żadna z 2 witryn w Twoim sejfie nie ma nic w historii Chrome.'],
    ['pl', 5, 'Nie ma czego usuwać. Żadna z 5 witryn w Twoim sejfie nie ma nic w historii Chrome.'],
    ['pl', 22, 'Nie ma czego usuwać. Żadna z 22 witryn w Twoim sejfie nie ma nic w historii Chrome.'],
  ])('says nothing was found in a sentence that agrees with the count (%s, %i)', async (
    locale,
    searched,
    sentence,
  ) => {
    uninstallChromeMock();
    const mock = installChromeMock({ uiLanguage: locale });
    const messages = JSON.parse(
      readFileSync(resolve(`public/_locales/${locale}/messages.json`), 'utf8'),
    ) as Record<string, { message: string } | undefined>;
    mock.chrome.i18n.getMessage = (key: string, substitutions?: string | (string | number)[]) => {
      const values = typeof substitutions === 'string' ? [substitutions] : (substitutions ?? []);
      return (messages[key]?.message ?? '').replace(/\$DOMAINS\$/gu, String(values[0] ?? ''));
    };
    const empty: CleanupPreview = { granted: true, searched, entries: 0, domains: [] };
    const panel = historyCleanupPanel(deps({ preview: vi.fn(() => Promise.resolve(empty)) }));

    press(panel, messages['historyCheckButton']?.message ?? '');
    await settle();

    expect(panel.querySelector('[role="status"]')?.textContent).toBe(sentence);
  });

  it('goes back to asking for the permission if it was revoked since mount', async () => {
    // A permission can be taken back from chrome://extensions while this dialog is open, and the
    // worker's answer is the authority — not what the panel was told when it was built.
    const revoked: CleanupPreview = { granted: false, searched: 0, entries: 0, domains: [] };
    const panel = historyCleanupPanel(deps({ preview: vi.fn(() => Promise.resolve(revoked)) }));

    press(panel, 'historyCheckButton');
    await settle();
    expect(has(panel, 'historyPermissionExplained')).toBe(true);
  });

  it('reports a failure without claiming anything was deleted', async () => {
    const d = deps({ preview: vi.fn(() => Promise.resolve(null)) });
    const panel = historyCleanupPanel(d);

    press(panel, 'historyCheckButton');
    await settle();

    expect(has(panel, 'historyCheckFailed')).toBe(true);
    expect(d.clear).not.toHaveBeenCalled();
  });

  it('can be asked for again after a failure, which then goes', async () => {
    const answers = [null, PREVIEW];
    const panel = historyCleanupPanel(
      deps({ preview: vi.fn(() => Promise.resolve(answers.shift() ?? null)) }),
    );

    press(panel, 'historyCheckButton');
    await settle();
    expect(panel.querySelector('[role="alert"]')?.textContent).toBe('historyCheckFailed');

    press(panel, 'historyCheckButton');
    await settle();
    expect(has(panel, 'historyCheckFailed')).toBe(false);
    expect(has(panel, 'historyClearButton')).toBe(true);
  });
});

describe('deleting', () => {
  async function toPreview(d: HistoryCleanupDeps): Promise<HTMLElement> {
    const panel = historyCleanupPanel(d);
    document.body.append(panel);
    press(panel, 'historyCheckButton');
    await settle();
    return panel;
  }

  it('asks once more before it deletes anything', async () => {
    const d = deps();
    const panel = await toPreview(d);

    press(panel, 'historyClearButton');
    await settle();

    expect(document.querySelector('dialog')).not.toBeNull();
    expect(d.clear).not.toHaveBeenCalled();
  });

  it('deletes on confirmation and reports what really went', async () => {
    // Three, not the five the preview promised: the panel reports the number that came back.
    const d = deps({ clear: vi.fn(() => Promise.resolve(3)) });
    const panel = await toPreview(d);

    press(panel, 'historyClearButton');
    await settle();
    pressInDialog('historyClearButton');
    await settle();

    expect(d.clear).toHaveBeenCalledTimes(1);
    expect(has(panel, 'historyCleared_other')).toBe(true);
  });

  it('picks the "one" form for a single entry', async () => {
    const d = deps({ clear: vi.fn(() => Promise.resolve(1)) });
    const panel = await toPreview(d);

    press(panel, 'historyClearButton');
    await settle();
    pressInDialog('historyClearButton');
    await settle();

    expect(has(panel, 'historyCleared_one')).toBe(true);
  });

  it('deletes nothing when the confirmation is dismissed', async () => {
    const d = deps();
    const panel = await toPreview(d);

    press(panel, 'historyClearButton');
    await settle();
    pressInDialog('dialogCancel');
    await settle();

    expect(d.clear).not.toHaveBeenCalled();
  });

  it('leaves the dry run alone when "leave it alone" is pressed', async () => {
    const d = deps();
    const panel = await toPreview(d);

    press(panel, 'historyCancelButton');
    await settle();

    expect(d.clear).not.toHaveBeenCalled();
    expect(has(panel, 'historyCheckButton')).toBe(true);
  });

  it('removes one site on its own, and keeps the rest of the review on screen', async () => {
    const d = deps({ clear: vi.fn(() => Promise.resolve(3)) });
    const panel = await toPreview(d);

    press(panel, 'historyReviewRemove');
    await settle();
    pressInDialog('historyReviewRemove');
    await settle();

    // The first row's site, and only it.
    expect(d.clear).toHaveBeenCalledWith(['bbc.co.uk']);
    expect(has(panel, 'historyCleared_other')).toBe(true);
    expect(panel.querySelectorAll('details li')).toHaveLength(1);
    expect(panel.textContent).toContain('example.com');
    expect(panel.textContent).not.toContain('bbc.co.uk');
    // Still a dry run to act on, rather than back at the check button.
    expect(has(panel, 'historyClearButton')).toBe(true);
  });

  it('goes back to the check button once the last site has been removed', async () => {
    const single: CleanupPreview = { ...PREVIEW, entries: 2, domains: [{ domain: 'a.test', entries: 2 }] };
    const d = deps({ preview: vi.fn(() => Promise.resolve(single)), clear: vi.fn(() => Promise.resolve(2)) });
    const panel = await toPreview(d);

    press(panel, 'historyReviewRemove');
    await settle();
    pressInDialog('historyReviewRemove');
    await settle();

    expect(has(panel, 'historyCleared_other')).toBe(true);
    expect(has(panel, 'historyCheckButton')).toBe(true);
  });

  it('deletes nothing when the per-site confirmation is dismissed', async () => {
    const d = deps();
    const panel = await toPreview(d);

    press(panel, 'historyReviewRemove');
    await settle();
    pressInDialog('dialogCancel');
    await settle();

    expect(d.clear).not.toHaveBeenCalled();
    expect(panel.querySelectorAll('details li')).toHaveLength(2);
  });

  it('asks for every site when "remove all" is pressed', async () => {
    // No argument, which is the wire's "every vaulted domain" — not the list the page happens to
    // be showing, which may be minutes old.
    const d = deps();
    const panel = await toPreview(d);

    press(panel, 'historyClearButton');
    await settle();
    pressInDialog('historyClearButton');
    await settle();

    expect(d.clear).toHaveBeenCalledWith(undefined);
  });

  it('says so when the deletion itself fails', async () => {
    const d = deps({ clear: vi.fn(() => Promise.resolve(null)) });
    const panel = await toPreview(d);

    press(panel, 'historyClearButton');
    await settle();
    pressInDialog('historyClearButton');
    await settle();

    expect(has(panel, 'historyCheckFailed')).toBe(true);
    expect(has(panel, 'historyCheckButton')).toBe(true);
  });
});
