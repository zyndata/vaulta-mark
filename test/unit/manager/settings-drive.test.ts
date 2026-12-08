/**
 * @vitest-environment jsdom
 *
 * Settings → Sync → Google Drive (ARCHITECTURE §13.2, §6.6).
 *
 * The worker is stood in for by a listener answering what the screen sends, so the status and the
 * Drive state it draws from can say exactly what each case needs. What the worker does with the
 * requests is proved over the real router in `test/unit/background/drive-sign-in.test.ts`.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { settingsScreen, type SettingsDeps } from '../../../src/manager/settings.js';
import type {
  DriveStateResponse,
  Response,
  SyncStatusResponse,
} from '../../../src/shared/messages.js';
import { DEFAULT_SETTINGS } from '../../../src/vault/types.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

let mock: ChromeMock;
let sent: string[];
let said: { text: string; kind: string | undefined }[];
let reopened: number;
/** The answer to `REAUTHORIZE_DRIVE`, and the status the worker broadcasts while it is answered. */
let signIn: Response;
let duringSignIn: Partial<SyncStatusResponse> | null;
let permissionGranted: boolean;
let permissionAsks: number;
/** The answer to `CONNECT_DRIVE` and `DISCONNECT_DRIVE`. */
let migration: Response;

const DRIVE: DriveStateResponse = {
  type: 'DRIVE_STATE',
  configured: true,
  granted: true,
  connected: true,
  email: 'someone@example.com',
  fileLink: null,
};

function syncStatus(over: Partial<SyncStatusResponse>): SyncStatusResponse {
  return {
    type: 'SYNC_STATUS',
    phase: 'error',
    providerId: 'drive',
    lastSyncedAt: null,
    conflicts: 0,
    error: 'AUTH_REQUIRED',
    retryAfterMs: null,
    usedBytes: 0,
    quotaBytes: 0,
    waitedOut: false,
    incomplete: false,
    ...over,
  };
}

/** What the worker tells every open page after a sync. */
function broadcast(status: Partial<SyncStatusResponse>): void {
  void mock.sendMessage({ type: 'SYNC_CHANGED', status: syncStatus(status) });
}

function worker(status: SyncStatusResponse, drive: DriveStateResponse): void {
  chrome.runtime.onMessage.addListener(((request: { type: string }, _sender, respond) => {
    if (request.type === 'SYNC_CHANGED') return undefined;
    sent.push(request.type);
    if (request.type === 'GET_SYNC_STATUS') respond(status);
    else if (request.type === 'GET_DRIVE_STATE') respond(drive);
    else if (request.type === 'REAUTHORIZE_DRIVE') {
      if (duringSignIn !== null) broadcast(duringSignIn);
      respond(signIn);
    } else if (request.type === 'CONNECT_DRIVE' || request.type === 'DISCONNECT_DRIVE') {
      respond(migration);
    } else respond({ type: 'ERROR', code: 'UNKNOWN' });
    return true;
  }) as Parameters<typeof chrome.runtime.onMessage.addListener>[0]);
}

async function screen(status: SyncStatusResponse, drive = DRIVE): Promise<HTMLElement> {
  worker(status, drive);
  const deps: SettingsDeps = {
    settings: DEFAULT_SETTINGS,
    patch: () => Promise.resolve(true),
    say: (text, kind) => said.push({ text, kind }),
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

function signInButton(page: HTMLElement): HTMLButtonElement | undefined {
  return button(page, 'syncDriveSignIn');
}

/** jsdom's `<dialog>` is inert. Enough of one to open, close and fire `close` (as in dialog.test). */
function shimDialog(): void {
  const proto = window.HTMLDialogElement.prototype as unknown as {
    showModal: () => void;
    close: () => void;
  };
  proto.showModal = function showModal(this: HTMLDialogElement): void {
    this.open = true;
  };
  proto.close = function close(this: HTMLDialogElement): void {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
}

/** Confirm the open dialog, the way Enter does. */
function confirmDialog(): void {
  document
    .querySelector('dialog form')
    ?.dispatchEvent(new Event('submit', { cancelable: true }));
}

async function settled(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  mock = installChromeMock({ grantedPermissions: ['identity'] });
  sent = [];
  said = [];
  reopened = 0;
  signIn = { type: 'DRIVE_SIGN_IN', ok: true };
  duringSignIn = { phase: 'idle', error: null };
  permissionGranted = true;
  permissionAsks = 0;
  migration = { type: 'MIGRATION', ok: false, providerId: 'drive', reason: 'mismatch' };
  shimDialog();
  // Whether the person grants it is theirs to say, not the mock's: it grants everything.
  (mock.chrome.permissions as { request: unknown }).request = () => {
    permissionAsks += 1;
    return Promise.resolve(permissionGranted);
  };
});

afterEach(() => {
  document.body.replaceChildren();
  uninstallChromeMock();
});

describe('signing in to Google again', () => {
  it('is offered in the Drive section while sync needs a sign-in', async () => {
    const page = await screen(syncStatus({}));
    const offered = signInButton(page);
    expect(offered).toBeDefined();
    // In the Drive section, under its heading — not among the sync section's own controls.
    const heading = [...page.querySelectorAll('h4')].find(
      (candidate) => candidate.textContent === 'syncDriveHeading',
    );
    expect(heading?.compareDocumentPosition(offered as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it.each([
    ['sync is working', syncStatus({ phase: 'idle', error: null })],
    ['the error is another one', syncStatus({ error: 'OFFLINE' })],
  ])('is not offered when %s', async (_name, status) => {
    const page = await screen(status);
    expect(signInButton(page)).toBeUndefined();
  });

  it('is not offered when Drive is not connected', async () => {
    const page = await screen(syncStatus({ providerId: 'chrome' }), {
      ...DRIVE,
      connected: false,
    });
    expect(signInButton(page)).toBeUndefined();
  });

  it('appears when a sync finds it needs a sign-in, and goes once one works', async () => {
    const page = await screen(syncStatus({ phase: 'idle', error: null }));
    broadcast({ error: 'AUTH_REQUIRED' });
    expect(signInButton(page)).toBeDefined();
    broadcast({ phase: 'idle', error: null });
    expect(signInButton(page)).toBeUndefined();
  });

  it('asks for the permission in the click, then signs in, and says so', async () => {
    const page = await screen(syncStatus({}));
    signInButton(page)?.click();
    // Before anything is awaited: Chrome grants an optional permission only during a gesture.
    expect(permissionAsks).toBe(1);
    await settled();

    expect(sent.filter((type) => type === 'REAUTHORIZE_DRIVE')).toHaveLength(1);
    expect(said).toEqual([{ text: 'syncDriveSignedIn', kind: undefined }]);
    // The worker's own sync told the page sync works again: the button has gone with the error.
    expect(signInButton(page)).toBeUndefined();
    expect(page.textContent).not.toContain('syncErrorAuthRequired');
    expect(reopened).toBe(0);
  });

  it('sends nothing when the permission is refused, and says Google was not given access', async () => {
    permissionGranted = false;
    const page = await screen(syncStatus({}));
    const pressed = signInButton(page);
    pressed?.click();
    await settled();
    expect(sent).not.toContain('REAUTHORIZE_DRIVE');
    expect(pressed?.parentElement?.textContent).toContain('syncDriveSignInFailed');
  });

  it.each([
    ['auth', 'syncDriveSignInFailed'],
    ['offline', 'syncErrorOffline'],
  ] as const)('says why when the worker answers %s, and keeps the button', async (reason, text) => {
    signIn = { type: 'DRIVE_SIGN_IN', ok: false, reason };
    duringSignIn = null;
    const page = await screen(syncStatus({}));
    const pressed = signInButton(page);
    pressed?.click();
    await settled();

    expect(signInButton(page)).toBe(pressed);
    expect(pressed?.disabled).toBe(false);
    const line = [...(pressed?.parentElement?.querySelectorAll('[role="status"]') ?? [])];
    expect(line.map((element) => element.textContent)).toContain(text);
    expect(said).toEqual([]);
  });

  it('says what went wrong when the request itself failed', async () => {
    signIn = { type: 'ERROR', code: 'VAULT_LOCKED' };
    duringSignIn = null;
    const page = await screen(syncStatus({}));
    signInButton(page)?.click();
    await settled();
    expect(signInButton(page)?.parentElement?.textContent).toContain('errorVaultLocked');
  });
});

/*
 * Both moves can be refused because the other backend holds another vault, and the Drive section
 * reports both. Only the way *to* Drive has answers wired for it — they act on the Drive folder —
 * so on the way back the sentence names Chrome sync, where the other vault is, and nothing on the
 * Drive folder is offered as an answer to it (§6.6).
 */
describe('a move refused because the other backend holds another vault', () => {
  /** The sentence for a refused connect, which says the other vault is in the Drive folder. */
  const DRIVE_FOLDER_SENTENCE = /syncMigrateFailedMismatch(?!Chrome)/u;

  it('names Chrome sync on the way back to it, and offers no answer wired to Drive', async () => {
    const page = await screen(syncStatus({ phase: 'idle', error: null }));
    button(page, 'syncDriveDisconnect')?.click();
    await settled();
    confirmDialog();
    await settled();

    expect(sent).toContain('DISCONNECT_DRIVE');
    expect(page.textContent).toContain('syncMigrateFailedMismatchChrome');
    expect(DRIVE_FOLDER_SENTENCE.test(page.textContent)).toBe(false);
    expect(button(page, 'syncMismatchKeepRemote')).toBeUndefined();
    expect(button(page, 'syncMismatchReplace')).toBeUndefined();
    expect(sent).not.toContain('CONNECT_DRIVE');
  });

  it('names the Drive folder on the way to it, and offers both answers there', async () => {
    migration = { type: 'MIGRATION', ok: false, providerId: 'chrome', reason: 'mismatch' };
    const page = await screen(syncStatus({ providerId: 'chrome', phase: 'idle', error: null }), {
      ...DRIVE,
      connected: false,
      email: null,
    });
    button(page, 'syncDriveConnect')?.click();
    await settled();

    expect(sent).toContain('CONNECT_DRIVE');
    expect(DRIVE_FOLDER_SENTENCE.test(page.textContent)).toBe(true);
    expect(page.textContent).not.toContain('syncMigrateFailedMismatchChrome');
    expect(button(page, 'syncMismatchKeepRemote')).toBeDefined();
    expect(button(page, 'syncMismatchReplace')).toBeDefined();
  });

  it.each([
    ['en', /Chrome sync/u, /Google Drive/u, /Drive folder/u],
    ['pl', /synchronizacji Chrome/u, /Dysk Google/u, /folderze na Dysku/u],
  ] as const)(
    'says in %s that the other vault is in Chrome sync and this one stays on Drive',
    (locale, chromeSync, drive, driveFolder) => {
      const shipped = JSON.parse(
        readFileSync(resolve(`public/_locales/${locale}/messages.json`), 'utf8'),
      ) as Record<string, { message: string } | undefined>;
      const sentence = shipped['syncMigrateFailedMismatchChrome']?.message ?? '';
      expect(sentence).toMatch(chromeSync);
      expect(sentence).toMatch(drive);
      expect(sentence).not.toMatch(driveFolder);
    },
  );
});
