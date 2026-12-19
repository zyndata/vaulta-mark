/**
 * @vitest-environment jsdom
 *
 * What Settings → Sync's quota bar says, read in English.
 *
 * At 95 % of Chrome sync the bar turns red, and that is a warning, not a block (ARCHITECTURE §5.3):
 * adds, edits and deletes go on, and a push is refused only once it no longer fits, which the sync
 * status reports in its own words. The notice used to say storage was full and new bookmarks stayed
 * on this device — both untrue until the quota itself is reached.
 *
 * On Google Drive the bar is the whole account's, so it fills up over a vault of any size. What it
 * said then was about Chrome sync, with the advice to connect the Drive that was connected.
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

function bar(ratio: number, over: Partial<SyncStatusResponse> = {}): HTMLElement {
  return syncQuotaBar({
    type: 'SYNC_STATUS',
    phase: 'idle',
    providerId: 'chrome',
    lastSyncedAt: null,
    conflicts: 0,
    error: null,
    retryAfterMs: null,
    usedBytes: Math.round(QUOTA * ratio),
    quotaBytes: QUOTA,
    waitedOut: false,
    incomplete: false,
    ...over,
  });
}

/** The bar's notice at this share of the quota, or null when it has none. */
function notice(ratio: number, over: Partial<SyncStatusResponse> = {}): HTMLElement | null {
  return bar(ratio, over).querySelector<HTMLElement>('.vm-notice');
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

  it.each([0.8, 0.95, 1])('leaves it to the sync error to say that sync is full, at %f', (ratio) => {
    // "Full" and "almost full" stood one above the other.
    expect(notice(ratio, { error: 'QUOTA_EXCEEDED', phase: 'error' })).toBeNull();
    expect(notice(ratio, { error: 'OFFLINE', phase: 'error' })).not.toBeNull();
  });
});

describe('the quota bar on Google Drive', () => {
  it('has nothing to say at 80 %, in words or in colour', () => {
    expect(notice(0.8, { providerId: 'drive' })).toBeNull();
    expect(bar(0.8, { providerId: 'drive' }).querySelector('.vm-quota-track--ok')).not.toBeNull();
  });

  it.each([0.95, 1])('warns about Drive, and not about Chrome sync, at %f', (ratio) => {
    const said = notice(ratio, { providerId: 'drive' });
    expect(said?.classList.contains('vm-notice--danger')).toBe(true);
    expect(said?.textContent).toBe(MESSAGES.syncQuotaDriveAlmostFull?.message);
    expect(said?.textContent).toMatch(/Google Drive/);
    expect(said?.textContent).not.toMatch(/Chrome|connect/i);
    expect(notice(ratio, { providerId: 'drive', error: 'QUOTA_EXCEEDED' })).toBeNull();
  });
});
