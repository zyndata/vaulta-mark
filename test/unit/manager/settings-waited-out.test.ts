/**
 * @vitest-environment jsdom
 *
 * Settings → Sync, over a synced copy that stays unfinished or unreadable (ARCHITECTURE §6.3).
 *
 * The worker decides whether a copy may be replaced and checks again when asked; what is left for
 * the page is the part a person sees: nothing is offered before the day is up, the offer is behind
 * a second press that says what goes, and an answer that the copy changed in the meantime is said as
 * that — not as success, and not as a sync error that reads like a fault in the replace.
 *
 * The worker is stood in for by a listener answering the three requests the screen sends here, so
 * the status it draws from can say exactly what each case needs.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { settingsScreen, type SettingsDeps } from '../../../src/manager/settings.js';
import type { SyncStatusResponse } from '../../../src/shared/messages.js';
import { DEFAULT_SETTINGS } from '../../../src/vault/types.js';
import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';

let sent: string[];
let requests: { readonly type: string; readonly offer?: unknown }[];
let said: string[];
let reopened: number;
let answer: Partial<SyncStatusResponse>;

function syncStatus(over: Partial<SyncStatusResponse>): SyncStatusResponse {
  return {
    type: 'SYNC_STATUS',
    phase: 'error',
    providerId: 'chrome',
    lastSyncedAt: null,
    conflicts: 0,
    error: 'REMOTE_UNFINISHED',
    retryAfterMs: null,
    usedBytes: 0,
    quotaBytes: 0,
    waitedOut: false,
    ...over,
  };
}

/** Stand in for the service worker: the status to draw, and the answer to the replace. */
function worker(status: SyncStatusResponse): void {
  chrome.runtime.onMessage.addListener(((request: { type: string }, _sender, respond) => {
    sent.push(request.type);
    requests.push(request);
    if (request.type === 'GET_SYNC_STATUS') respond(status);
    else if (request.type === 'REPLACE_REMOTE_VAULT') respond(syncStatus(answer));
    else respond({ type: 'ERROR', code: 'UNKNOWN' });
    return true;
  }) as Parameters<typeof chrome.runtime.onMessage.addListener>[0]);
}

async function screen(status: SyncStatusResponse): Promise<HTMLElement> {
  worker(status);
  const deps: SettingsDeps = {
    settings: DEFAULT_SETTINGS,
    patch: () => Promise.resolve(true),
    say: (text) => said.push(text),
    onBack: () => undefined,
    reopen: () => {
      reopened += 1;
    },
    onDestroyed: () => undefined,
  };
  const page = await settingsScreen(deps);
  document.body.replaceChildren(page);
  return page;
}

function button(page: HTMLElement, label: string): HTMLButtonElement | undefined {
  return [...page.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
}

function replaceButton(page: HTMLElement): HTMLButtonElement | undefined {
  return button(page, 'syncWaitedOutReplace');
}

/** Let the click's async handler run to its end. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  installChromeMock();
  sent = [];
  requests = [];
  said = [];
  reopened = 0;
  answer = { phase: 'idle', error: null };
});

afterEach(() => {
  document.body.replaceChildren();
  uninstallChromeMock();
});

describe('a synced copy waited on', () => {
  it.each(['REMOTE_UNFINISHED', 'CORRUPT_REMOTE'] as const)(
    'offers nothing for %s before the day is up',
    async (error) => {
      const page = await screen(syncStatus({ error, waitedOut: false }));
      expect(page.textContent).toContain(
        error === 'REMOTE_UNFINISHED' ? 'syncErrorRemoteUnfinished' : 'syncErrorCorruptRemote',
      );
      expect(replaceButton(page)).toBeUndefined();
      expect(page.textContent).not.toContain('syncWaitedOutExplain');
    },
  );

  it.each(['REMOTE_UNFINISHED', 'CORRUPT_REMOTE'] as const)(
    'offers the replace for %s once it is, behind a second press that says what goes',
    async (error) => {
      const page = await screen(syncStatus({ error, waitedOut: true }));
      expect(page.textContent).toContain('syncWaitedOutExplain');
      const button = replaceButton(page);
      expect(button?.classList.contains('vm-button--danger')).toBe(true);

      button?.click();
      await settled();
      expect(sent).not.toContain('REPLACE_REMOTE_VAULT');
      expect(button?.nextElementSibling?.textContent).toBe('syncWaitedOutReplaceConfirm');

      button?.click();
      await settled();
      expect(sent.filter((type) => type === 'REPLACE_REMOTE_VAULT')).toHaveLength(1);
      expect(said).toEqual(['syncWaitedOutReplaced']);
      expect(reopened).toBe(1);
    },
  );

  // The worker found the copy changed since the page drew the offer, and replaced nothing.
  it.each(['REMOTE_UNFINISHED', 'CORRUPT_REMOTE'] as const)(
    'says so when the worker answers %s, and replaced nothing',
    async (error) => {
      answer = { error, waitedOut: false };
      const page = await screen(syncStatus({ error, waitedOut: true }));
      const button = replaceButton(page);
      button?.click();
      button?.click();
      await settled();

      const status = button?.nextElementSibling;
      expect(status?.textContent).toBe('syncWaitedOutRefused');
      expect(status?.classList.contains('vm-danger')).toBe(true);
      expect(said).toEqual([]);
      expect(reopened).toBe(0);
      expect(button?.disabled).toBe(false);
    },
  );

  it('says what went wrong when the replace itself failed', async () => {
    answer = { error: 'OFFLINE' };
    const page = await screen(syncStatus({ error: 'CORRUPT_REMOTE', waitedOut: true }));
    const button = replaceButton(page);
    button?.click();
    button?.click();
    await settled();
    expect(button?.nextElementSibling?.textContent).toBe('syncErrorOffline');
    expect(reopened).toBe(0);
  });

  // A different vault has its own two answers; the day's wait is not one of them.
  it('is not offered over a mismatch', async () => {
    const page = await screen(syncStatus({ error: 'VAULT_MISMATCH', waitedOut: false }));
    expect(replaceButton(page)).toBeUndefined();
    expect(page.textContent).toContain('syncMismatchReplace');
  });

  // The worker acts on the offer that was confirmed, and on no other: each says what it discards.
  it.each([
    ['syncWaitedOutReplace', syncStatus({ error: 'REMOTE_UNFINISHED', waitedOut: true }), 'waited-out'],
    ['syncMismatchReplace', syncStatus({ error: 'VAULT_MISMATCH', waitedOut: false }), 'mismatch'],
  ] as const)('sends %s as the offer it is', async (label, status, offer) => {
    const page = await screen(status);
    button(page, label)?.click();
    button(page, label)?.click();
    await settled();
    expect(requests.filter((request) => request.type === 'REPLACE_REMOTE_VAULT')).toEqual([
      { type: 'REPLACE_REMOTE_VAULT', offer },
    ]);
  });
});
