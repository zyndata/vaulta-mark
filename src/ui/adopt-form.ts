/**
 * The form that joins a vault already in this profile's sync area (ARCHITECTURE §6.5.1).
 *
 * What a second computer gets, wherever its person starts: the popup, or step 2 of onboarding — the
 * tab Chrome opens on install, and so the one most of them see first. One form for the same reason
 * there is one that creates a vault (`create-form.ts`): the two places must not disagree about
 * whether there is a vault here to use.
 *
 * Everything needed to open the vault is already in the header the first device pushed — the KDF salt
 * and the wrapped data key — so the master password is the whole of the setup: nothing to export,
 * copy, scan or type in beyond what the user already knows.
 */

import type { ErrorCode } from '../shared/messages.js';
import { h, msg } from './dom.js';
import { errorText } from './strings.js';

export interface AdoptFormOptions {
  /** Open the synced vault. Resolves to an error code, or `null` when it worked. */
  readonly unlock: (password: string) => Promise<ErrorCode | null>;
  /** Called once the vault is open here. The caller decides what the screen becomes next. */
  readonly onAdopted: () => void;
  /** The user wants a vault of their own here instead. The caller shows the form that creates one. */
  readonly onSeparate: () => void;
}

export function adoptVaultForm(options: AdoptFormOptions): HTMLFormElement {
  const password = h('input', { type: 'password', autocomplete: 'current-password' });
  const error = h('p', { class: 'vm-notice vm-notice--danger', role: 'alert', hidden: true });
  const submit = h('button', { class: 'vm-button', type: 'submit' }, msg('adoptButton'));

  async function submitAdopt(): Promise<void> {
    submit.disabled = true;
    error.hidden = true;
    // Joining derives the key and decrypts the whole vault, which is a moment of PBKDF2 and a few
    // hundred bookmarks — long enough that a button which just goes quiet looks broken.
    submit.textContent = msg('adoptWorking');
    const failure = await options.unlock(password.value);
    submit.disabled = false;
    submit.textContent = msg('adoptButton');
    if (failure !== null) {
      error.textContent = errorText(failure);
      error.hidden = false;
      password.select();
      return;
    }
    password.value = '';
    options.onAdopted();
  }

  // The one field there is, once the caller has put the form in the page.
  queueMicrotask(() => {
    password.focus();
  });

  return h(
    'form',
    {
      onsubmit: (event: Event) => {
        event.preventDefault();
        void submitAdopt();
      },
    },
    h(
      'div',
      { class: 'vm-notice' },
      h('p', null, h('strong', null, msg('adoptHeading'))),
      h('p', null, msg('adoptBody')),
    ),
    h('label', { class: 'vm-field' }, h('span', null, msg('adoptFieldPassword')), password),
    error,
    submit,
    h(
      'button',
      {
        type: 'button',
        class: 'vm-button vm-button--quiet vm-button--inline',
        onclick: options.onSeparate,
      },
      msg('adoptCreateInstead'),
    ),
  );
}
