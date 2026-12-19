/**
 * @vitest-environment jsdom
 *
 * The first-run flow on screen (ARCHITECTURE §12.5): the real steps, against the real service worker.
 *
 * `onboarding-steps.test.ts` has the gates, which are pure. What is here is which screen a step turns
 * out to be, and that is decided by things outside the flow: a vault in the sync area, one made or
 * destroyed in another window while this tab was open, the toggle on `chrome://extensions`. The flow
 * is the first thing a second computer shows, so a form that offers it a new vault instead of the one
 * it came for ends with two vaults that can never sync (§6.5.1).
 *
 * `src/manager/**` is excluded from the coverage gates as page glue, like the rest of these files.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';
import type { StorageSnapshot } from '../../mocks/chrome.js';
import { messagesAnswered } from '../../helpers/settle.js';

const PASSWORD = 'a reasonably long master password';
const SITE = 'https://example.org/kept';

/** Indexes into the five steps. */
const [INTRO, VAULT, SYNC, INCOGNITO] = [0, 1, 2, 4] as const;

let mock: ChromeMock;
/** What the first computer left in the sync area. */
let synced: StorageSnapshot;
let onFinish: ReturnType<typeof vi.fn<() => void>>;

beforeAll(async () => {
  mock = installChromeMock();
  await startWorker();
  await mock.sendMessage({ type: 'CREATE_VAULT', password: PASSWORD });
  await mock.sendMessage({ type: 'ADD_URL', url: SITE, title: 'Kept' });
  await mock.sendMessage({ type: 'SYNC_NOW' });
  synced = structuredClone(mock.storage.sync.snapshot());
  (await import('../../../src/sync/engine.js')).resetSync();
  uninstallChromeMock();
});

beforeEach(() => {
  mock = installChromeMock();
  // jsdom lays nothing out, so it has nothing to scroll.
  Element.prototype.scrollIntoView = () => undefined;
  document.body.innerHTML = '<main id="vm-root"></main>';
  onFinish = vi.fn<() => void>();
});

async function startWorker(): Promise<void> {
  vi.resetModules();
  await import('../../../src/background/index.js');
}

/** The flow, on `step`, in a profile with whatever the test has put into it. */
async function openSetup(step: number): Promise<HTMLElement> {
  await startWorker();
  const root = document.querySelector<HTMLElement>('#vm-root');
  if (root === null) throw new Error('no root');
  const { mountOnboarding } = await import('../../../src/manager/onboarding/screen.js');
  mountOnboarding(root, { step, vaultExists: false, incognitoSkipped: false, onFinish });
  await messagesAnswered(mock);
  return root;
}

function button(root: HTMLElement, label: string): HTMLButtonElement {
  const found = [...root.querySelectorAll('button')].find((b) => b.textContent === label);
  if (found === undefined) throw new Error(`no button "${label}" — got ${root.innerHTML}`);
  return found;
}

const has = (root: HTMLElement, label: string): boolean =>
  [...root.querySelectorAll('button')].some((b) => b.textContent === label);

async function press(root: HTMLElement, label: string): Promise<void> {
  button(root, label).click();
  await messagesAnswered(mock);
}

function shown(root: HTMLElement): number {
  return [...root.querySelectorAll('.vm-onboarding-dots li')].findIndex((dot) =>
    dot.classList.contains('is-current'),
  );
}

/** The line at the top of the flow, or `null` while it says nothing. */
function said(root: HTMLElement): string | null {
  const status = root.querySelector<HTMLElement>('.vm-onboarding > .vm-notice');
  return status === null || status.hidden ? null : status.textContent;
}

/** Type the synced vault's password into the form that joins it, and send it. */
async function join(root: HTMLElement, password = PASSWORD): Promise<void> {
  const field = root.querySelector<HTMLInputElement>('input[autocomplete="current-password"]');
  if (field === null) throw new Error(`nothing to join — got ${root.innerHTML}`);
  field.value = password;
  field.form?.dispatchEvent(new Event('submit', { cancelable: true }));
  await messagesAnswered(mock);
}

/** Fill the create form in and send it. */
async function create(root: HTMLElement): Promise<void> {
  const [password, confirm, phrase] = root.querySelectorAll<HTMLInputElement>('form input');
  if (password === undefined || confirm === undefined || phrase === undefined) {
    throw new Error(`no create form — got ${root.innerHTML}`);
  }
  for (const [input, value] of [
    [password, PASSWORD],
    [confirm, PASSWORD],
    [phrase, 'createConfirmPhrase'],
  ] as const) {
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }
  const submit = root.querySelector<HTMLButtonElement>('form button[type="submit"]');
  // The strength of the password is measured with a hash, so "acceptable" arrives a moment later.
  await vi.waitFor(() => {
    expect(root.querySelector('.vm-meter')?.getAttribute('data-score')).not.toBe('');
  });
  submit?.click();
  await messagesAnswered(mock);
}

const titles = async (): Promise<string[]> =>
  ((await mock.sendMessage({ type: 'LIST_ITEMS' })) as { items: { title: string }[] }).items.map(
    (item) => item.title,
  );

describe('step 2 on a second computer', () => {
  beforeEach(async () => {
    await mock.storage.sync.set(structuredClone(synced));
  });

  it('asks for the password of the synced vault, and goes on with what is in it', async () => {
    const root = await openSetup(VAULT);
    expect(root.querySelector('h2')?.textContent).toBe('adoptFieldPassword');
    expect(root.textContent).toContain('adoptHeading');
    expect(has(root, 'createButton')).toBe(false);

    await join(root);
    expect(shown(root)).toBe(SYNC);
    expect(await titles()).toEqual(['Kept']);

    // And back: there is a vault now, and nothing left to ask.
    await press(root, 'onboardingBack');
    expect(root.textContent).toContain('onboardingPasswordDone');
  });

  it('refuses a wrong password where it was typed', async () => {
    const root = await openSetup(VAULT);
    await join(root, 'not the password');
    expect(shown(root)).toBe(VAULT);
    expect(root.querySelector('[role="alert"]')?.textContent).toBe('errorWrongPassword');
    expect(await mock.sendMessage({ type: 'GET_STATE' })).toMatchObject({ exists: false });

    await join(root);
    expect(shown(root)).toBe(SYNC);
  });

  it('says what Next is waiting for, which is not a new password', async () => {
    const root = await openSetup(VAULT);
    await press(root, 'onboardingNext');
    expect(shown(root)).toBe(VAULT);
    expect(said(root)).toBe('onboardingNeedsAdopt');

    await press(root, 'adoptCreateInstead');
    expect(said(root)).toBe(null);
    await press(root, 'onboardingNext');
    expect(said(root)).toBe('onboardingNeedsVault');
  });

  it('makes a separate vault only when that is asked for, and can be talked out of it', async () => {
    const root = await openSetup(VAULT);
    await press(root, 'adoptCreateInstead');
    expect(root.textContent).toContain('adoptSeparateHeading');

    await press(root, 'adoptSeparateBack');
    expect(root.textContent).toContain('adoptHeading');
    expect(has(root, 'createButton')).toBe(false);

    await press(root, 'adoptCreateInstead');
    await create(root);
    expect(shown(root)).toBe(SYNC);
    expect(await titles()).toEqual([]);
  });

  it('comes back to the same question after a look at the step before', async () => {
    const root = await openSetup(VAULT);
    await press(root, 'onboardingBack');
    expect(shown(root)).toBe(INTRO);
    await press(root, 'onboardingNext');
    expect(root.textContent).toContain('adoptHeading');
  });

  it('asks for a new password once the synced copy has gone', async () => {
    const root = await openSetup(VAULT);
    await mock.storage.sync.clear();
    await join(root);
    expect(shown(root)).toBe(VAULT);
    expect(said(root)).toBe('errorVaultState');
    expect(root.textContent).not.toContain('adoptHeading');

    await create(root);
    expect(shown(root)).toBe(SYNC);
  });
});

describe('step 2 while the world changes under it', () => {
  it('offers the vault that was synced here after the form was drawn, and makes no other', async () => {
    const root = await openSetup(VAULT);
    expect(root.textContent).not.toContain('adoptHeading');

    await mock.storage.sync.set(structuredClone(synced));
    await create(root);
    expect(shown(root)).toBe(VAULT);
    expect(root.textContent).toContain('adoptHeading');
    expect(await mock.sendMessage({ type: 'GET_STATE' })).toMatchObject({ exists: false });

    await join(root);
    expect(await titles()).toEqual(['Kept']);
  });

  it('is done when a vault is made in another window, and starts over when it is destroyed', async () => {
    const root = await openSetup(VAULT);
    await mock.sendMessage({ type: 'CREATE_VAULT', password: PASSWORD });
    await messagesAnswered(mock);
    expect(root.textContent).toContain('onboardingPasswordDone');
    expect(shown(root)).toBe(VAULT);

    await mock.sendMessage({ type: 'DESTROY_VAULT', removeRemote: true });
    await messagesAnswered(mock);
    expect(root.textContent).not.toContain('onboardingPasswordDone');
    expect(has(root, 'createButton')).toBe(true);
  });

  it('goes one step on, not two, when Next is pressed before the form has its answer', async () => {
    // The page hears of the new vault by broadcast, and that is ahead of the answer.
    let answer: () => void = () => undefined;
    const late = new Promise<void>((resolve) => {
      answer = resolve;
    });
    Object.assign(chrome.runtime, {
      sendMessage: async (message: { type: string }) => {
        const response = await mock.sendMessage(message);
        if (message.type === 'CREATE_VAULT') await late;
        return response;
      },
    });

    const root = await openSetup(VAULT);
    await create(root);
    expect(shown(root)).toBe(VAULT);
    expect(root.textContent).toContain('onboardingPasswordDone');
    await press(root, 'onboardingNext');
    expect(shown(root)).toBe(SYNC);

    answer();
    await messagesAnswered(mock);
    expect(shown(root)).toBe(SYNC);
  });
});

describe('the sync step', () => {
  const badges = (root: HTMLElement): (string | null)[] =>
    [...root.querySelectorAll('thead th')].map(
      (head) => head.querySelector('.vm-badge')?.textContent ?? null,
    );

  it('marks Chrome sync as the one in use', async () => {
    const root = await openSetup(SYNC);
    expect(badges(root)).toEqual(['onboardingSyncDefault', 'onboardingSyncLater']);
    expect(root.textContent).toContain('onboardingSyncActive');
  });

  it('marks Drive, when setup is replayed by someone who uses it', async () => {
    await mock.storage.local.set({ 'vm.settings': { providerId: 'drive' } });
    const root = await openSetup(SYNC);
    expect(badges(root)).toEqual([null, 'onboardingSyncDriveActive']);
    // "Chrome sync is on and needs nothing from you" would be about the other one.
    expect(root.querySelector('.vm-onboarding-step .vm-notice')).toBe(null);
  });
});

describe('the incognito step', () => {
  const result = (root: HTMLElement): string | null => {
    const notice = root.querySelector<HTMLElement>('.vm-onboarding-step .vm-notice');
    return notice === null || notice.hidden ? null : notice.textContent;
  };

  it('says the setting is still off only once that has been checked', async () => {
    const root = await openSetup(INCOGNITO);
    expect(result(root)).toBe(null);

    const recheck = button(root, 'incognitoRecheck');
    recheck.focus();
    recheck.click();
    await messagesAnswered(mock);
    expect(result(root)).toBe('incognitoStillOff');
    // The button was drawn again with the answer, and is the one to press again.
    expect(document.activeElement).toBe(button(root, 'incognitoRecheck'));
  });

  it('puts the keyboard on Finish when the check finds it on, and takes the instructions away', async () => {
    const root = await openSetup(INCOGNITO);
    mock.incognitoAccess = true;
    button(root, 'incognitoRecheck').focus();
    await press(root, 'incognitoRecheck');

    expect(result(root)).toBe('incognitoNowOn');
    expect(root.querySelector('.vm-steps')).toBe(null);
    expect(has(root, 'incognitoRecheck')).toBe(false);
    expect(document.activeElement).toBe(button(root, 'onboardingFinish'));

    await press(root, 'onboardingFinish');
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it('has nothing to ask for when the setting is on already', async () => {
    mock.incognitoAccess = true;
    const root = await openSetup(INCOGNITO);
    expect(result(root)).toBe('incognitoNowOn');
    expect(root.querySelector('.vm-steps')).toBe(null);
    for (const label of ['incognitoRecheck', 'onboardingIncognitoSkip']) {
      expect(has(root, label), label).toBe(false);
    }
  });
});
