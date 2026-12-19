/**
 * @vitest-environment jsdom
 *
 * The form that joins a synced vault (`src/ui/adopt-form.ts`, ARCHITECTURE §6.5.1).
 *
 * The popup and the first-run flow both show it, so what is tested here is what neither of them may
 * have to think about: who clears the password and when, and where the keyboard is.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ErrorCode } from '../../../src/shared/messages.js';
import { adoptVaultForm } from '../../../src/ui/adopt-form.js';
import { installChromeMock } from '../../mocks/chrome.js';

const PASSWORD = 'correct horse battery staple';

function build(unlock: (password: string) => Promise<ErrorCode | null>): {
  password: HTMLInputElement;
  submit: HTMLButtonElement;
  separate: HTMLButtonElement;
  error: HTMLElement;
  send: () => void;
  onAdopted: ReturnType<typeof vi.fn>;
  onSeparate: ReturnType<typeof vi.fn>;
} {
  const onAdopted = vi.fn();
  const onSeparate = vi.fn();
  const form = adoptVaultForm({ unlock, onAdopted, onSeparate });
  document.body.replaceChildren(form);
  return {
    password: form.querySelector('input')!,
    submit: form.querySelector<HTMLButtonElement>('button[type="submit"]')!,
    separate: form.querySelector<HTMLButtonElement>('button[type="button"]')!,
    error: form.querySelector<HTMLElement>('[role="alert"]')!,
    send: () => form.dispatchEvent(new Event('submit', { cancelable: true })),
    onAdopted,
    onSeparate,
  };
}

beforeEach(() => {
  installChromeMock();
});

describe('joining a synced vault', () => {
  it('puts the keyboard in the one field there is', async () => {
    const { password } = build(() => Promise.resolve(null));
    await Promise.resolve();
    expect(document.activeElement).toBe(password);
    expect(password.autocomplete).toBe('current-password');
  });

  it('says it is working, then hands over with the password gone from the page', async () => {
    let finish: (failure: ErrorCode | null) => void = () => undefined;
    const unlock = vi.fn(
      () =>
        new Promise<ErrorCode | null>((resolve) => {
          finish = resolve;
        }),
    );
    const { password, submit, send, onAdopted } = build(unlock);
    onAdopted.mockImplementation(() => {
      expect(password.value).toBe('');
    });

    password.value = PASSWORD;
    send();
    expect(unlock).toHaveBeenCalledWith(PASSWORD);
    expect(submit.disabled).toBe(true);
    expect(submit.textContent).toBe('adoptWorking');
    expect(onAdopted).not.toHaveBeenCalled();

    finish(null);
    await vi.waitFor(() => {
      expect(onAdopted).toHaveBeenCalledTimes(1);
    });
  });

  it('refuses a wrong password in place, ready to be typed over', async () => {
    const { password, submit, error, send, onAdopted } = build(() =>
      Promise.resolve('WRONG_PASSWORD'),
    );
    password.value = 'not it';
    send();
    await vi.waitFor(() => {
      expect(error.hidden).toBe(false);
    });
    expect(error.textContent).toBe('errorWrongPassword');
    expect(submit.disabled).toBe(false);
    expect(submit.textContent).toBe('adoptButton');
    expect([password.selectionStart, password.selectionEnd]).toEqual([0, 'not it'.length]);
    expect(onAdopted).not.toHaveBeenCalled();

    // The sentence is about the last try, not the one being made.
    send();
    expect(error.hidden).toBe(true);
  });

  it('leaves what a separate vault looks like to the caller', () => {
    const unlock = vi.fn(() => Promise.resolve(null));
    const { separate, onSeparate } = build(unlock);
    separate.click();
    expect(onSeparate).toHaveBeenCalledTimes(1);
    expect(unlock).not.toHaveBeenCalled();
  });
});
