/**
 * @vitest-environment jsdom
 *
 * Settings → Sync, for as long as it is open: what it says follows the last status there was.
 *
 * The card used to be drawn once, but for the line that says what is wrong. So the bar went on
 * warning "almost full" under "full", a vault moved to Google Drive from another window was still
 * called Chrome sync's, and "3 minutes ago" stood for an hour.
 *
 * The worker is stood in for by a listener that answers what the screen sends.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { begin, end } from '../../../src/manager/life.js';
import { settingsScreen } from '../../../src/manager/settings.js';
import { relativeTime } from '../../../src/manager/sync.js';
import type { ErrorResponse, SyncStatusResponse } from '../../../src/shared/messages.js';
import { DEFAULT_SETTINGS } from '../../../src/vault/types.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

const MINUTE = 60_000;

let mock: ChromeMock;
let said: { text: string; kind: string | undefined }[];
/** Gives the answer to `SYNC_NOW`, once the test says what it is. */
let answerSync: (answer: SyncStatusResponse | ErrorResponse) => void;

function syncStatus(over: Partial<SyncStatusResponse> = {}): SyncStatusResponse {
  return {
    type: 'SYNC_STATUS',
    phase: over.error == null ? 'idle' : 'error',
    providerId: 'chrome',
    lastSyncedAt: null,
    conflicts: 0,
    error: null,
    retryAfterMs: null,
    usedBytes: 10,
    quotaBytes: 100,
    waitedOut: false,
    incomplete: false,
    ...over,
  };
}

/** What the worker tells every open page after a sync. */
function broadcast(over: Partial<SyncStatusResponse>): void {
  void mock.sendMessage({ type: 'SYNC_CHANGED', status: syncStatus(over) });
}

/** The Sync card of a Settings screen opened over this status. */
async function card(over: Partial<SyncStatusResponse> = {}): Promise<HTMLElement> {
  chrome.runtime.onMessage.addListener(((request: { type: string }, _sender, respond) => {
    if (request.type === 'SYNC_CHANGED') return undefined;
    if (request.type === 'GET_SYNC_STATUS') respond(syncStatus(over));
    else if (request.type === 'SYNC_NOW') answerSync = respond;
    else respond({ type: 'ERROR', code: 'UNKNOWN' });
    return true;
  }) as Parameters<typeof chrome.runtime.onMessage.addListener>[0]);
  const page = await settingsScreen({
    settings: DEFAULT_SETTINGS,
    patch: () => Promise.resolve(true),
    say: (text, kind) => said.push({ text, kind }),
    onBack: () => undefined,
    reopen: () => undefined,
    onDestroyed: () => undefined,
  });
  document.body.replaceChildren(page);
  const section = [...page.querySelectorAll<HTMLElement>('.vm-settings-section')].find(
    (found) => found.querySelector('h3')?.textContent === 'syncSectionHeading',
  );
  if (section === undefined) throw new Error('no Sync card');
  return section;
}

async function settled(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
}

beforeEach(() => {
  mock = installChromeMock();
  said = [];
  begin();
});

afterEach(() => {
  end();
  vi.useRealTimers();
  document.body.replaceChildren();
  uninstallChromeMock();
});

describe('how full the storage is', () => {
  it('is said once, as full, when the sync that finds it so comes while the screen is open', async () => {
    const sync = await card({ usedBytes: 96 });
    expect(sync.textContent).toContain('syncQuotaAlmostFull');

    broadcast({ usedBytes: 100, error: 'QUOTA_EXCEEDED' });
    expect(sync.textContent).toContain('syncErrorQuotaExceeded');
    expect(sync.textContent).not.toContain('syncQuotaAlmostFull');
    expect(sync.querySelector('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('100');

    broadcast({ usedBytes: 50 });
    expect(sync.textContent).not.toContain('syncErrorQuotaExceeded');
    expect(sync.querySelectorAll('.vm-notice')).toHaveLength(0);
  });

  it('is said of Google Drive once the vault has moved there, and of Chrome sync once it is back', async () => {
    const sync = await card({ usedBytes: 80 });
    expect(sync.textContent).toContain('syncProviderChrome');
    expect(sync.textContent).toContain('syncQuotaWarn');

    broadcast({ providerId: 'drive', usedBytes: 97 });
    expect(sync.textContent).toContain('syncProviderDrive');
    expect(sync.textContent).not.toContain('syncProviderChrome');
    expect(sync.textContent).toContain('syncQuotaDriveAlmostFull');
    expect(sync.textContent).not.toContain('syncQuotaWarn');

    broadcast({ providerId: 'drive', usedBytes: 100, error: 'QUOTA_EXCEEDED' });
    expect(sync.textContent).toContain('syncErrorDriveFull');
    expect(sync.textContent).not.toContain('syncErrorQuotaExceeded');

    broadcast({ usedBytes: 80 });
    expect(sync.textContent).toContain('syncProviderChrome');
    expect(sync.textContent).toContain('syncQuotaWarn');
    expect(sync.textContent).not.toMatch(/syncQuotaDrive|syncErrorDrive/);
  });

  it('has no bar where the backend names no limit', async () => {
    const sync = await card({ providerId: 'drive', usedBytes: 0, quotaBytes: 0 });
    expect(sync.querySelector('[role="meter"]')).toBeNull();
    broadcast({ providerId: 'drive', usedBytes: 10 });
    expect(sync.querySelector('[role="meter"]')).not.toBeNull();
  });
});

describe('when it last synced', () => {
  /** What the line says, whatever language this machine writes a time in. */
  function when(sync: HTMLElement): string {
    return [...sync.querySelectorAll('p')].map((line) => line.textContent)[1] ?? '';
  }

  function ago(minutes: number): string {
    return `syncLastSynced ${relativeTime(Date.now() - minutes * MINUTE)}`;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    chrome.i18n.getMessage = (key, substitutions) =>
      [key, ...(Array.isArray(substitutions) ? substitutions : [])].join(' ');
  });

  it('ages while the screen is open, and leaves the rest of it alone', async () => {
    const sync = await card({ lastSyncedAt: Date.now() - 3 * MINUTE });
    expect(when(sync)).toBe(ago(3));
    const now = [...sync.querySelectorAll('button')].find(
      (button) => button.textContent === 'syncNowButton',
    );
    now?.focus();
    const rest = [...sync.querySelectorAll('*')];

    vi.advanceTimersByTime(MINUTE);
    expect(when(sync)).toBe(ago(4));
    vi.advanceTimersByTime(58 * MINUTE);
    expect(when(sync)).toBe(ago(62));

    expect([...sync.querySelectorAll('*')]).toEqual(rest);
    expect(document.activeElement).toBe(now);
    // Nothing a screen reader would read out every minute.
    expect(sync.querySelector('p:nth-of-type(2)')?.closest('[role], [aria-live]')).toBeNull();
    expect(said).toEqual([]);

    broadcast({ lastSyncedAt: Date.now() });
    vi.advanceTimersByTime(2 * MINUTE);
    expect(when(sync)).toBe(ago(2));
  });

  it('stops with the screen, and with the manager', async () => {
    await card({ lastSyncedAt: Date.now() });
    const first = vi.getTimerCount();
    expect(first).toBeGreaterThan(0);
    document.body.replaceChildren();
    vi.advanceTimersByTime(MINUTE);
    expect(vi.getTimerCount()).toBe(first - 1);

    await card({ lastSyncedAt: Date.now() });
    end();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Sync now', () => {
  async function press(sync: HTMLElement): Promise<void> {
    const button = [...sync.querySelectorAll('button')].find(
      (found) => found.textContent === 'syncNowButton',
    );
    button?.click();
    await settled();
  }

  it('says that it finished as news, and that it failed as an error', async () => {
    const sync = await card();
    await press(sync);
    answerSync(syncStatus());
    await settled();
    await press(sync);
    answerSync(syncStatus({ providerId: 'drive', error: 'QUOTA_EXCEEDED' }));
    await settled();
    await press(sync);
    answerSync({ type: 'ERROR', code: 'UNREACHABLE' });
    await settled();
    expect(said).toEqual([
      { text: 'syncNowDone', kind: undefined },
      { text: 'syncErrorDriveFull', kind: 'danger' },
      { text: 'errorUnreachable', kind: 'danger' },
    ]);
  });

  // An error stays up until something else is said. A destroy holds the sync pressed during it until
  // it is over, so the failure would come after what became of the destroy, and stay in its place.
  it.each<[string, SyncStatusResponse | ErrorResponse]>([
    ['a failed sync', syncStatus({ error: 'OFFLINE' })],
    ['a refused one', { type: 'ERROR', code: 'VAULT_LOCKED' }],
  ])('keeps %s to itself once the vault is locked', async (_name, answer) => {
    const sync = await card();
    await press(sync);
    end();
    answerSync(answer);
    await settled();
    expect(said).toEqual([]);
  });
});
