/**
 * @vitest-environment jsdom
 *
 * Settings → Master password and → Destroy, from the press to the answer.
 *
 * Both take seconds, and the sentence of the press before stayed for all of them: "That password is
 * wrong." over the attempt that was going to succeed, and "Press again to erase" over a vault that
 * was being erased.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { settingsScreen } from '../../../src/manager/settings.js';
import type { Response } from '../../../src/shared/messages.js';
import { DEFAULT_SETTINGS } from '../../../src/vault/types.js';
import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';

/** Gives the answer to the request outstanding. */
let answer: ((response: Response) => void) | null;

async function settled(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
}

/** A card of the Settings screen, by the `_locales` key of its heading. */
async function card(heading: string): Promise<HTMLElement> {
  const page = await settingsScreen({
    settings: DEFAULT_SETTINGS,
    patch: () => Promise.resolve(true),
    say: () => undefined,
    onBack: () => undefined,
    reopen: () => undefined,
    onDestroyed: () => undefined,
  });
  document.body.replaceChildren(page);
  const found = [...page.querySelectorAll<HTMLElement>('.vm-settings-section')].find(
    (section) => section.querySelector('h3')?.textContent === heading,
  );
  if (found === undefined) throw new Error(`no ${heading}`);
  return found;
}

function type(box: HTMLInputElement | null | undefined, text: string): void {
  if (box == null) throw new Error('no such field');
  box.value = text;
  box.dispatchEvent(new Event('input'));
}

async function press(section: HTMLElement): Promise<void> {
  section.querySelector('button')?.click();
  await settled();
}

async function reply(response: Response): Promise<void> {
  answer?.(response);
  await settled();
}

const says = (section: HTMLElement): string =>
  section.querySelector('[role="status"]')?.textContent ?? 'no status line';

beforeEach(() => {
  installChromeMock();
  answer = null;
  chrome.runtime.onMessage.addListener(((request: { type: string }, _sender, respond) => {
    if (request.type === 'CHANGE_PASSWORD' || request.type === 'DESTROY_VAULT') answer = respond;
    else respond({ type: 'ERROR', code: 'UNKNOWN' });
    return true;
  }) as Parameters<typeof chrome.runtime.onMessage.addListener>[0]);
});

afterEach(() => {
  document.body.replaceChildren();
  uninstallChromeMock();
});

describe('changing the password', () => {
  function fill(section: HTMLElement, password: string): void {
    for (const box of section.querySelectorAll('input')) type(box, password);
  }

  it('drops what was said about the last attempt while the next one runs', async () => {
    const section = await card('settingsSectionPassword');
    fill(section, 'a long enough password');
    await press(section);
    await reply({ type: 'ERROR', code: 'WRONG_PASSWORD' });
    expect(says(section)).toBe('errorWrongPassword');

    await press(section);
    expect(section.querySelector('button')?.disabled).toBe(true);
    expect(says(section)).toBe('');
    await reply({ type: 'OK' });
    expect(says(section)).toBe('settingsPasswordChanged');
  });

  it('has no score to show for a password nobody has typed', async () => {
    const section = await card('settingsSectionPassword');
    const meter = section.querySelector('.vm-meter');
    const next = section.querySelectorAll('input')[1];
    // "0" is a score, the worst one, and draws the first bar red.
    expect(meter?.getAttribute('data-score')).toBe('');

    type(next, 'password');
    await expect.poll(() => meter?.getAttribute('data-score')).toBe('0');
    type(next, '');
    expect(meter?.getAttribute('data-score')).toBe('');

    fill(section, 'a long enough password');
    await expect.poll(() => meter?.getAttribute('data-score')).toMatch(/[1-4]/);
    await press(section);
    await reply({ type: 'OK' });
    expect(meter?.getAttribute('data-score')).toBe('');
  });
});

describe('destroying the vault', () => {
  it('no longer asks to be pressed again once it has been', async () => {
    const section = await card('settingsSectionDanger');
    type(section.querySelector<HTMLInputElement>('input[type="text"]'), 'settingsDestroyPhrase');
    await press(section);
    expect(says(section)).toBe('settingsDestroyConfirm');

    await press(section);
    expect(section.querySelector('button')?.disabled).toBe(true);
    expect(says(section)).toBe('');
    await reply({ type: 'ERROR', code: 'UNKNOWN' });
    expect(says(section)).toBe('errorUnknown');
  });
});
