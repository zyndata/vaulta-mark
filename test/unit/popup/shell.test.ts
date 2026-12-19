/**
 * @vitest-environment jsdom
 *
 * What the quick menu's shell keeps over its own repaints: the real popup, against the real service
 * worker.
 *
 * The shell draws the whole screen again after every answer and most broadcasts, so a thing that is
 * right when drawn once can be gone a moment later, and a test of one screen would pass. Two things
 * here are about that: where the keyboard is, and the sentence that says why the vault locked.
 *
 * `src/popup/**` is excluded from the coverage gates as page glue, like the rest of these files.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';
import { messagesAnswered } from '../../helpers/settle.js';
import { IDLE_TIMEOUT_CHOICES } from '../../../src/vault/types.js';

const PASSWORD = 'a reasonably long master password';

let mock: ChromeMock;

/** The popup over an open vault, as a fresh popup document shows it. */
async function openPopup(): Promise<void> {
  document.body.innerHTML =
    '<header><div id="vm-header-action"></div></header><main id="vm-root"></main>';
  await import('../../../src/popup/popup.js');
  await vi.waitFor(() => {
    expect(document.querySelector('.vm-vault')).not.toBe(null);
  });
  await messagesAnswered(mock);
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent === label);
  if (found === undefined) throw new Error(`no button "${label}"`);
  return found;
}

beforeEach(async () => {
  uninstallChromeMock();
  mock = installChromeMock();
  document.body.replaceChildren();
  vi.resetModules();
  await import('../../../src/background/index.js');
  await mock.sendMessage({ type: 'CREATE_VAULT', password: PASSWORD });
});

afterAll(() => {
  uninstallChromeMock();
});

describe('a setting changed from the keyboard', () => {
  beforeEach(async () => {
    await openPopup();
    button('settingsHeading').click();
    await messagesAnswered(mock);
  });

  it('leaves the keyboard on the timeout list, which shows what was chosen', async () => {
    const before = document.querySelector('select');
    if (before === null) throw new Error('no timeout list');
    before.focus();
    const chosen = String(IDLE_TIMEOUT_CHOICES.at(-1));
    expect(before.value).not.toBe(chosen);
    before.value = chosen;
    before.dispatchEvent(new Event('change'));
    await messagesAnswered(mock);

    const after = document.querySelector('select');
    expect(after).not.toBe(before);
    expect(after?.value).toBe(chosen);
    expect(document.activeElement).toBe(after);
  });

  it('leaves it on the checkbox that was ticked, and not on another one', async () => {
    // Every checkbox on the screen in turn: they have no text of their own to be told apart by.
    const ids = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map(
      (box) => box.id,
    );
    expect(ids).not.toEqual([]);
    for (const id of ids) {
      const before = document.querySelector<HTMLInputElement>(`#${id}`);
      if (before === null) throw new Error(`no checkbox ${id}`);
      before.focus();
      before.click();
      await messagesAnswered(mock);

      const after = document.querySelector<HTMLInputElement>(`#${id}`);
      expect(after).not.toBe(before);
      expect(after?.checked).toBe(true);
      expect(document.activeElement).toBe(after);
    }
  });
});

describe('why the vault locked', () => {
  /** The sentence over the unlock form, or `null` where there is none. */
  function reason(): string | null {
    return document.querySelector('form .vm-notice[role="status"]')?.textContent ?? null;
  }

  async function locked(): Promise<void> {
    await vi.waitFor(() => {
      expect(document.querySelector('form input[type="password"]')).not.toBe(null);
    });
    await messagesAnswered(mock);
  }

  it('stays until the vault is open again, through the repaints *Lock now* causes', async () => {
    await openPopup();
    button('unlockedLockButton').click();
    await locked();
    expect(reason()).toBe('lockedManual');

    // Any broadcast that has the shell draw the form again leaves it too.
    await mock.sendMessage({ type: 'SET_SETTINGS', settings: { theme: 'dark' } });
    await messagesAnswered(mock);
    expect(reason()).toBe('lockedManual');
  });

  it('is gone after an unlock, from here or from anywhere else', async () => {
    await openPopup();
    const session = await import('../../../src/background/session.js');

    for (const unlock of [
      // In this popup.
      (): void => {
        const password = document.querySelector<HTMLInputElement>('form input[type="password"]');
        if (password === null) throw new Error('no unlock form');
        password.value = PASSWORD;
        password.form?.dispatchEvent(new Event('submit', { cancelable: true }));
      },
      // In another one, which this one only hears about.
      (): void => {
        void mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
      },
    ]) {
      await session.lock({ reason: 'idle' });
      await locked();
      expect(reason()).toBe('lockedIdle');

      unlock();
      await vi.waitFor(() => {
        expect(document.querySelector('.vm-vault')).not.toBe(null);
      });
      await messagesAnswered(mock);

      // The next lock says its own reason, not the one before it.
      await session.lock({ reason: 'blur' });
      await locked();
      expect(reason()).toBe('lockedBlur');
      await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
      await messagesAnswered(mock);
    }
  });

  it('is not said again over a later lock this popup heard no reason for', async () => {
    await openPopup();
    const session = await import('../../../src/background/session.js');
    await session.lock({ reason: 'idle' });
    await locked();
    // Opened elsewhere, and then the session simply gone: the old sentence is about another lock.
    await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
    await messagesAnswered(mock);
    expect(reason()).toBe(null);
    await chrome.storage.session.clear();
    await mock.sendMessage({ type: 'SET_SETTINGS', settings: { theme: 'dark' } });
    await locked();
    expect(reason()).toBe(null);
  });
});
