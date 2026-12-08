/**
 * @vitest-environment jsdom
 *
 * What Settings → Sync's quota bar says, read in English.
 *
 * At 95 % of Chrome sync the bar turns red, and that is a warning, not a block (ARCHITECTURE §5.3):
 * adds, edits and deletes go on, and a push is refused only once it no longer fits, which the sync
 * status reports in its own words. The notice used to say storage was full and new bookmarks stayed
 * on this device — both untrue until the quota itself is reached.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SyncStatusResponse } from '../../../src/shared/messages.js';
import { syncQuotaBar } from '../../../src/manager/sync.js';
import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';

const MESSAGES = JSON.parse(
  readFileSync(resolve('public/_locales/en/messages.json'), 'utf8'),
) as Record<string, { message: string }>;

const QUOTA = 102_400;

beforeEach(() => {
  installChromeMock();
  vi.spyOn(chrome.i18n, 'getMessage').mockImplementation((key: string) => MESSAGES[key]?.message ?? '');
});

afterEach(() => {
  vi.restoreAllMocks();
  uninstallChromeMock();
});

/** The bar's notice at this share of the quota, or null when it has none. */
function notice(ratio: number): HTMLElement | null {
  const status = { usedBytes: Math.round(QUOTA * ratio), quotaBytes: QUOTA } as SyncStatusResponse;
  return syncQuotaBar(status).querySelector<HTMLElement>('.vm-notice');
}

describe('the quota bar', () => {
  it('says nothing below 70 %', () => {
    expect(notice(0.5)).toBeNull();
  });

  it('suggests Drive from 70 %', () => {
    expect(notice(0.8)?.textContent).toBe(MESSAGES.syncQuotaWarn?.message);
  });

  it.each([0.95, 0.97, 0.999])('warns in red at %f, without saying sync is full', (ratio) => {
    const said = notice(ratio);
    expect(said?.classList.contains('vm-notice--danger')).toBe(true);
    const text = said?.textContent ?? '';
    expect(text).not.toBe('');
    // Not full yet: a push still fits, and a new bookmark still syncs.
    expect(text).not.toMatch(/\bis full\b/);
    expect(text).not.toMatch(/stay on this device/);
  });
});
