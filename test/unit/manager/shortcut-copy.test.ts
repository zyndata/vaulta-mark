/**
 * @vitest-environment jsdom
 *
 * No sentence but Settings → Keyboard shortcuts names a key (ARCHITECTURE §2, §12.3).
 *
 * The keys in the manifest are suggestions: Chrome binds `Command+Shift+X` on macOS, leaves a key
 * unbound when something else already holds it, and lets anyone change it. The shortcut list reads
 * the real binding back; a label that spelled out the suggested one contradicted it on the same
 * screen — "Quick-close (Ctrl+Shift+X)" above a list saying ⇧⌘X.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { settingsScreen } from '../../../src/manager/settings.js';
import { SHIPPED_LOCALES } from '../../../src/ui/plural.js';
import { DEFAULT_SETTINGS } from '../../../src/vault/types.js';
import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';

type Catalogue = Record<string, { message: string } | undefined>;

function shipped(locale: string): Catalogue {
  return JSON.parse(
    readFileSync(resolve(`public/_locales/${locale}/messages.json`), 'utf8'),
  ) as Catalogue;
}

/** A modifier and a plus, in any spelling Chrome or a translator uses: "Ctrl+", "⌘+", "Alt +". */
const KEY_COMBINATION = /(?:\b(?:Ctrl|Control|Alt|Option|Shift|Cmd|Command)|[⌘⌥⇧])\s*\+/u;

afterEach(() => {
  document.body.replaceChildren();
  uninstallChromeMock();
});

describe('the catalogues', () => {
  it.each(SHIPPED_LOCALES)('name no key combination in any sentence (%s)', (locale) => {
    const naming = Object.entries(shipped(locale))
      .filter(([, entry]) => KEY_COMBINATION.test(entry?.message ?? ''))
      .map(([key]) => key);
    expect(naming).toStrictEqual([]);
  });
});

describe('the quick-close switch', () => {
  it.each(SHIPPED_LOCALES)(
    'does not contradict the binding Chrome reports on a Mac (%s)',
    async (locale) => {
      const messages = shipped(locale);
      const mock = installChromeMock({ uiLanguage: locale });
      mock.chrome.i18n.getMessage = (key: string) => messages[key]?.message ?? '';
      mock.chrome.commands.getAll = () =>
        Promise.resolve([
          {
            name: 'quick-close',
            description: messages['cmdQuickClose']?.message ?? 'cmdQuickClose',
            shortcut: '⇧⌘X',
          },
        ]);

      const page = await settingsScreen({
        settings: DEFAULT_SETTINGS,
        patch: () => Promise.resolve(true),
        say: () => undefined,
        onBack: () => undefined,
        reopen: () => undefined,
        onDestroyed: () => undefined,
      });
      document.body.replaceChildren(page);

      const label = page.querySelector('label[for="vm-set-quick-close"]')?.textContent;
      expect(label).toBe(messages['settingsQuickClose']?.message);
      expect(label).not.toMatch(KEY_COMBINATION);
      // The real binding is on the screen, once, in the list that reads it back.
      expect(page.querySelector('.vm-shortcut-list kbd')?.textContent).toBe('⇧⌘X');
    },
  );
});
