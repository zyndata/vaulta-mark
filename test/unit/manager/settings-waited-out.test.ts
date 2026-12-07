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

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { settingsScreen, type SettingsDeps } from '../../../src/manager/settings.js';
import type { SyncStatusResponse } from '../../../src/shared/messages.js';
import { DEFAULT_SETTINGS } from '../../../src/vault/types.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

/** The sentences as shipped: the mock renders keys, so what a key says is checked here. */
function shipped(locale: 'en' | 'pl'): Record<string, { message: string }> {
  return JSON.parse(
    readFileSync(resolve(`public/_locales/${locale}/messages.json`), 'utf8'),
  ) as Record<string, { message: string }>;
}

let sent: string[];
let requests: { readonly type: string; readonly offer?: unknown }[];
let said: string[];
let reopened: number;
let answer: Partial<SyncStatusResponse>;
let syncNowAnswer: Partial<SyncStatusResponse>;
/** What the worker tells every open page while it answers the replace: its own sync's status. */
let duringReplace: Partial<SyncStatusResponse> | null;
let mock: ChromeMock;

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
    incomplete: false,
    ...over,
  };
}

/** Stand in for the service worker: the status to draw, and the answers to what is pressed. */
function worker(status: SyncStatusResponse): void {
  chrome.runtime.onMessage.addListener(((request: { type: string }, _sender, respond) => {
    // Its own broadcasts, which the mock hands to every listener.
    if (request.type === 'SYNC_CHANGED') return undefined;
    sent.push(request.type);
    requests.push(request);
    if (request.type === 'GET_SYNC_STATUS') respond(status);
    else if (request.type === 'SYNC_NOW') respond(syncStatus(syncNowAnswer));
    else if (request.type === 'REPLACE_REMOTE_VAULT') {
      if (duringReplace !== null) broadcast(duringReplace);
      respond(syncStatus(answer));
    } else respond({ type: 'ERROR', code: 'UNKNOWN' });
    return true;
  }) as Parameters<typeof chrome.runtime.onMessage.addListener>[0]);
}

/** What the worker tells every open page after a sync. */
function broadcast(status: Partial<SyncStatusResponse>): void {
  void mock.sendMessage({ type: 'SYNC_CHANGED', status: syncStatus(status) });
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
  mock = installChromeMock();
  sent = [];
  requests = [];
  said = [];
  reopened = 0;
  answer = { phase: 'idle', error: null };
  syncNowAnswer = { phase: 'idle', error: null };
  duringReplace = null;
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

  /*
   * A copy that cannot be read as it stands cannot be checked against this vault — on Drive an
   * undecodable file says nothing of whose it is, and on Chrome sync neither does a torn copy with
   * nothing whole in it (§6.3). The second press says so, and that the copy goes whoever's it is:
   * it spoke only of an unfinished upload of this vault (maintainer decision, 2026-12-07).
   */
  it.each([
    ['en', /may belong to another vault/u, /whichever vault it belongs to/u],
    ['pl', /może należeć do innego sejfu/u, /bez względu na to, do którego sejfu należy/u],
  ] as const)(
    'confirms in %s that the copy may be another vault’s and goes whoever’s it is',
    (locale, mayBe, whoever) => {
      const confirm = shipped(locale)['syncWaitedOutReplaceConfirm']?.message ?? '';
      expect(confirm).toMatch(mayBe);
      expect(confirm).toMatch(whoever);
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

/*
 * Another vault's copy caught half way can still be known for another vault's (§6.3), and using it
 * here cannot work until it is whole: the adoption pulls it first, the pull is refused for the part
 * that has not arrived, and the failure only pointed back to this screen. Only the overwrite is
 * offered over it, and the screen says why the other answer is not (§6.5.1).
 */
describe('a mismatch read off a copy that is not whole', () => {
  it('offers only the overwrite, and says the other vault’s copy is not complete', async () => {
    const page = await screen(syncStatus({ error: 'VAULT_MISMATCH', incomplete: true }));
    expect(button(page, 'syncMismatchKeepRemote')).toBeUndefined();
    expect(page.textContent).not.toContain('syncMismatchKeepRemoteHint');
    expect(page.textContent).toContain('syncMismatchIncomplete');
    expect(page.textContent).toContain('syncMismatchExplain');
    expect(button(page, 'syncMismatchReplace')).toBeDefined();
  });

  it('offers both answers over a copy that is whole', async () => {
    const page = await screen(syncStatus({ error: 'VAULT_MISMATCH', incomplete: false }));
    expect(button(page, 'syncMismatchKeepRemote')).toBeDefined();
    expect(button(page, 'syncMismatchReplace')).toBeDefined();
    expect(page.textContent).not.toContain('syncMismatchIncomplete');
  });

  it('draws the other answer once a sync reads the copy whole', async () => {
    const page = await screen(syncStatus({ error: 'VAULT_MISMATCH', incomplete: true }));
    broadcast({ error: 'VAULT_MISMATCH', incomplete: false });
    expect(button(page, 'syncMismatchKeepRemote')).toBeDefined();
    expect(page.textContent).not.toContain('syncMismatchIncomplete');
    broadcast({ error: 'VAULT_MISMATCH', incomplete: true });
    expect(button(page, 'syncMismatchKeepRemote')).toBeUndefined();
  });
});

/*
 * What the worker knows of the last verdict is held in memory, and one that has just woken knows
 * nothing until its next sync. A section drawn once, at opening, showed neither the error nor the
 * offer to anyone who opened it after the worker had idled: it has to follow every sync's status.
 */
describe('drawn from every sync', () => {
  it('shows the waiting error and the offer when a sync reaches them while the page is open', async () => {
    const page = await screen(syncStatus({ phase: 'idle', error: null }));
    expect(replaceButton(page)).toBeUndefined();

    broadcast({ error: 'CORRUPT_REMOTE', waitedOut: false });
    expect(page.textContent).toContain('syncErrorCorruptRemote');
    expect(replaceButton(page)).toBeUndefined();

    broadcast({ error: 'CORRUPT_REMOTE', waitedOut: true });
    expect(page.textContent).toContain('syncWaitedOutExplain');
    expect(replaceButton(page)).toBeDefined();

    // Finished somewhere else: nothing wrong, nothing to offer.
    broadcast({ phase: 'idle', error: null, waitedOut: false });
    expect(page.textContent).not.toContain('syncErrorCorruptRemote');
    expect(replaceButton(page)).toBeUndefined();
  });

  it('draws them from the answer to Sync now', async () => {
    syncNowAnswer = { error: 'REMOTE_UNFINISHED', waitedOut: true };
    const page = await screen(syncStatus({ phase: 'idle', error: null }));
    button(page, 'syncNowButton')?.click();
    await settled();
    expect(said).toEqual(['syncErrorRemoteUnfinished']);
    expect(page.textContent).toContain('syncWaitedOutExplain');
    expect(replaceButton(page)).toBeDefined();
  });

  it('draws the mismatch’s choices from a sync, and takes them down once it is settled', async () => {
    const page = await screen(syncStatus({ phase: 'idle', error: null }));
    broadcast({ error: 'VAULT_MISMATCH' });
    expect(button(page, 'syncMismatchReplace')).toBeDefined();
    broadcast({ phase: 'idle', error: null });
    expect(button(page, 'syncMismatchReplace')).toBeUndefined();
  });

  // A sync that ends where the last one did changes nothing on screen, an armed press included.
  it('keeps a first press armed through a sync that found the same', async () => {
    const page = await screen(syncStatus({ error: 'REMOTE_UNFINISHED', waitedOut: true }));
    replaceButton(page)?.click();
    broadcast({ error: 'REMOTE_UNFINISHED', waitedOut: true });
    expect(page.textContent).toContain('syncWaitedOutReplaceConfirm');
    replaceButton(page)?.click();
    await settled();
    expect(sent.filter((type) => type === 'REPLACE_REMOTE_VAULT')).toHaveLength(1);
  });

  /*
   * The request's own sync found the copy changed and took the offer down while the answer was on
   * its way; the line the answer was to be written in went with it. It is said instead.
   */
  it('says an outcome whose line went with the offer', async () => {
    duringReplace = { error: 'REMOTE_UNFINISHED', waitedOut: false };
    answer = { error: 'REMOTE_UNFINISHED', waitedOut: false };
    const page = await screen(syncStatus({ error: 'REMOTE_UNFINISHED', waitedOut: true }));
    const pressed = replaceButton(page);
    pressed?.click();
    pressed?.click();
    await settled();
    expect(replaceButton(page)).toBeUndefined();
    expect(said).toEqual(['syncWaitedOutRefused']);
  });

  it('stops listening once the page is gone', async () => {
    await screen(syncStatus({ phase: 'idle', error: null }));
    const listening = (chrome.runtime.onMessage as unknown as { listeners: Set<unknown> }).listeners;
    const open = listening.size;
    document.body.replaceChildren();
    broadcast({ phase: 'idle', error: null });
    expect(listening.size).toBe(open - 1);
  });
});
