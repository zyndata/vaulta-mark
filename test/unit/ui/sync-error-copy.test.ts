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
import { afterEach, describe, expect, it } from 'vitest';

import type { SyncErrorCode } from '../../../src/shared/messages.js';
import { SHIPPED_LOCALES } from '../../../src/ui/plural.js';
import { SYNC_ERROR_KEYS, syncErrorText } from '../../../src/ui/strings.js';
import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';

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

/*
 * Both backends can be full, and the way on differs: deleting bookmarks empties Chrome sync and does
 * nothing for a Google account, which the vault is a small part of. "Connect Google Drive" was said
 * to people whose vault was on Google Drive.
 */
describe('a full backend', () => {
  afterEach(uninstallChromeMock);

  it.each(SHIPPED_LOCALES)('is named, with what frees room on it (%s)', (locale) => {
    const messages = shipped(locale);
    installChromeMock().chrome.i18n.getMessage = (key: string) => text(messages, key);

    expect(syncErrorText('QUOTA_EXCEEDED', 'chrome')).toBe(text(messages, 'syncErrorQuotaExceeded'));
    const full = syncErrorText('QUOTA_EXCEEDED', 'drive');
    expect(full).toContain(text(messages, 'syncProviderDrive'));
    expect(full).not.toMatch(/Chrome/u);
  });

  it('is the one error that reads differently on the two', () => {
    installChromeMock();
    const codes = Object.keys(SYNC_ERROR_KEYS) as SyncErrorCode[];
    const differ = codes.filter((code) => syncErrorText(code, 'drive') !== syncErrorText(code, 'chrome'));
    expect(differ).toEqual(['QUOTA_EXCEEDED']);
  });
});
