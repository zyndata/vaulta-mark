/**
 * @vitest-environment jsdom
 *
 * What settings says when a move between Chrome sync and Drive did not happen.
 *
 * The chrome mock answers `getMessage` with the key it was given, so the tests below read as key
 * names — that pins the *choice*. Every key named is also checked against
 * `_locales/en/messages.json`, because a key that does not exist renders as an empty line.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrationFailureText } from '../../../src/manager/settings.js';
import type { MigrationResponse } from '../../../src/shared/messages.js';
import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';

const MESSAGES = JSON.parse(
  readFileSync(resolve('public/_locales/en/messages.json'), 'utf8'),
) as Record<string, { message: string }>;

function failed(over: Partial<MigrationResponse>): MigrationResponse {
  return { type: 'MIGRATION', ok: false, providerId: 'drive', ...over };
}

beforeEach(() => {
  installChromeMock();
});

afterEach(() => {
  uninstallChromeMock();
});

describe('migrationFailureText', () => {
  it('counts a vault too large for Chrome sync as the vault on this screen', () => {
    const key = migrationFailureText(failed({ reason: 'too-large', items: 930, fits: 600 }));
    expect(key).toBe('syncMigrateFailedTooLarge_other');
    expect(MESSAGES[key]?.message).toContain('$ITEMS$');
  });

  /**
   * Moving back to Chrome sync merges in the vault another computer keeps there, and the number
   * that does not fit is the two together. Said as "this vault holds 62 bookmarks" to someone
   * looking at 32, it reads as a miscount.
   */
  it('says so when it is this vault and the one in Chrome sync together that do not fit', () => {
    const key = migrationFailureText(
      failed({ reason: 'too-large', items: 62, fits: 45, joined: true }),
    );
    expect(key).toBe('syncMigrateFailedTooLargeJoined_other');
    expect(MESSAGES[key]?.message).toContain('$ITEMS$');
    expect(MESSAGES['syncMigrateFailedTooLargeJoined_one']).toBeDefined();
  });
});
