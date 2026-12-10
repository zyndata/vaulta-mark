/**
 * Where a sync error sends someone (ARCHITECTURE §6.3, §13.2).
 *
 * A sync error is shown on the manager's toolbar as well as in Settings → Sync, and two of them can
 * only be answered by a button that is in Settings → Sync alone: the two choices of a vault mismatch,
 * and *Sign in to Google again*. Read on the toolbar, a sentence that does not say where that button
 * is leaves the person to hunt for it — so each names the screen, in the words the screen's own
 * headings use in that language, and the sign-in names the service it is for. `AUTH_REQUIRED` only
 * ever comes from Google Drive: the Chrome tier has no sign-in of its own to need.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { SHIPPED_LOCALES } from '../../../src/ui/plural.js';
import { SYNC_ERROR_KEYS } from '../../../src/ui/strings.js';

type Catalogue = Record<string, { message: string } | undefined>;

function shipped(locale: string): Catalogue {
  return JSON.parse(
    readFileSync(resolve(`public/_locales/${locale}/messages.json`), 'utf8'),
  ) as Catalogue;
}

function text(messages: Catalogue, key: string): string {
  const message = messages[key]?.message;
  if (message === undefined || message === '') throw new Error(`no ${key}`);
  return message;
}

describe('a sync error answered only in Settings → Sync', () => {
  it.each(SHIPPED_LOCALES)('says to open it, by the names its headings use (%s)', (locale) => {
    const messages = shipped(locale);
    const where = `${text(messages, 'settingsHeading')} → ${text(messages, 'syncSectionHeading')}`;
    for (const code of ['AUTH_REQUIRED', 'VAULT_MISMATCH'] as const) {
      expect(text(messages, SYNC_ERROR_KEYS[code]), code).toContain(where);
    }
  });

  it.each(SHIPPED_LOCALES)('names Google Drive as what needs the sign-in (%s)', (locale) => {
    const messages = shipped(locale);
    expect(text(messages, SYNC_ERROR_KEYS.AUTH_REQUIRED)).toContain(
      text(messages, 'syncProviderDrive'),
    );
  });
});
