/**
 * @vitest-environment jsdom
 *
 * Settings → Sync → Google Drive, while Drive is the provider (ARCHITECTURE §13.2, §6.6).
 *
 * The worker is stood in for by a listener answering what the screen sends, so the status and the
 * Drive state it draws from can say exactly what each case needs. What the worker does with the
 * requests is proved over the real router in `test/unit/background/drive-sign-in.test.ts`.
 */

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
