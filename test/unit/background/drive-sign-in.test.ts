/**
 * Signing in to Google again while the vault stays on Drive (ARCHITECTURE §13.2).
 *
 * Once Drive was connected nothing asked for a token interactively again, so every way of losing
 * the grant — access withdrawn on the account page, a refresh token Google refused, a vault adopted
 * on the PKCE route — left sync on `AUTH_REQUIRED` for good: the only interactive request was the
 * connect, and the connected section offers only a disconnect.
 *
 * Driven over the real message router, with a build that has an OAuth client and a mocked Drive
 * behind `fetch`. The profile is not signed into Chrome unless a case says otherwise: the PKCE
 * route is the one that holds a refresh token, and so the one with most ways to lose it.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DRIVE_SCOPE } from '../../../src/sync/drive/auth.js';
import {
  DRIVE_TOKEN_KEY,
  patchDriveRecord,
  readDriveRecord,
} from '../../../src/sync/drive/record.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';
import { DriveMock } from '../../mocks/drive.js';

const PASSWORD = 'a reasonably long master password';

let mock: ChromeMock;
let drive: DriveMock;

async function startWorker(): Promise<void> {
  mock.terminateWorker();
  vi.resetModules();
  await import('../../../src/background/index.js');
}

async function send(message: unknown): Promise<Record<string, unknown>> {
  return (await mock.sendMessage(message)) as Record<string, unknown>;
}

async function syncError(): Promise<unknown> {
  return (await send({ type: 'SYNC_NOW' }))['error'];
}

/** An hour later, or a browser restart: the access token in `storage.session` is gone. */
async function tokenExpires(): Promise<void> {
  await chrome.storage.session.remove(DRIVE_TOKEN_KEY);
}

/** Connect Drive the way the settings screen does, and forget the consent screen it took. */
async function connect(): Promise<void> {
  expect(await send({ type: 'CONNECT_DRIVE' })).toMatchObject({ ok: true, providerId: 'drive' });
  mock.identity.authFlowUrls.length = 0;
  mock.identity.calls.length = 0;
}

beforeAll(() => {
  vi.setConfig({ testTimeout: 30_000 });
});

beforeEach(async () => {
  mock = installChromeMock({ grantedPermissions: ['identity'] });
  // A build with a Google project behind it: the manifest carries the client.
  const manifest = mock.chrome.runtime.getManifest;
  mock.chrome.runtime.getManifest = () => ({
    ...manifest(),
    oauth2: { client_id: '1234-test.apps.googleusercontent.com', scopes: [DRIVE_SCOPE] },
  });
  drive = new DriveMock();
  vi.stubGlobal('fetch', drive.fetch);
  mock.identity.token = null;
  await startWorker();
  await send({ type: 'CREATE_VAULT', password: PASSWORD });
});

afterEach(async () => {
  const { resetSync, syncNow } = await import('../../../src/sync/engine.js');
  await syncNow();
  resetSync();
  mock.terminateWorker();
  vi.unstubAllGlobals();
  uninstallChromeMock();
});

describe('signing in to Google again', () => {
  it('seals a new refresh token after an adoption, with an access token still cached', async () => {
    await connect();
    // What adopting another vault leaves on this route: the refresh token was sealed under the
    // departed vault's key and is gone, and the access token it last got is good for the hour.
    await patchDriveRecord({ refreshToken: null });

    const answer = await send({ type: 'REAUTHORIZE_DRIVE' });
    expect(answer).toEqual({ type: 'DRIVE_SIGN_IN', ok: true });
    // The consent ran: a cached token handed back would have sealed nothing.
    expect(mock.identity.authFlowUrls).toHaveLength(1);
    expect((await readDriveRecord()).refreshToken).not.toBeNull();

    // And the hour after, a sync refreshes on its own instead of asking for a sign-in.
    await tokenExpires();
    expect(await syncError()).toBeNull();
    expect(mock.identity.authFlowUrls).toHaveLength(1);
    expect((await send({ type: 'GET_SYNC_STATUS' }))['providerId']).toBe('drive');
  });

  it('brings sync back after Google refused the refresh token', async () => {
    await connect();
    await send({ type: 'ADD_URL', url: 'https://example.com/one', title: 'One' });
    drive.rejectedRefreshTokens.add('web-refresh-token');
    await tokenExpires();
    expect(await syncError()).toBe('AUTH_REQUIRED');
    // Nothing else on the Drive path asks for a consent screen: this is the dead end.
    expect(await syncError()).toBe('AUTH_REQUIRED');
    expect(mock.identity.authFlowUrls).toHaveLength(0);

    // The person grants access again, and Google issues a grant it accepts.
    drive.rejectedRefreshTokens.clear();
    expect(await send({ type: 'REAUTHORIZE_DRIVE' })).toEqual({ type: 'DRIVE_SIGN_IN', ok: true });
    expect(mock.identity.authFlowUrls).toHaveLength(1);
    expect((await send({ type: 'GET_SYNC_STATUS' }))['error']).toBeNull();
  });

  it('tells open pages what the sync after it found', async () => {
    await connect();
    await patchDriveRecord({ refreshToken: null });
    await tokenExpires();
    expect(await syncError()).toBe('AUTH_REQUIRED');

    const observed = mock.observeMessages();
    await send({ type: 'REAUTHORIZE_DRIVE' });
    const changed = observed.filter(
      (message) => (message as { type?: unknown }).type === 'SYNC_CHANGED',
    ) as { status: { error: unknown } }[];
    expect(changed.at(-1)?.status.error).toBeNull();
  });

  it('asks Chrome itself on a profile signed into Chrome', async () => {
    mock.identity.token = 'chrome-identity-token';
    await connect();
    // Access withdrawn: Chrome will not hand a token over without the person any more.
    mock.identity.needsInteraction = true;
    await tokenExpires();
    expect(await syncError()).toBe('AUTH_REQUIRED');

    expect(await send({ type: 'REAUTHORIZE_DRIVE' })).toEqual({ type: 'DRIVE_SIGN_IN', ok: true });
    expect(mock.identity.calls.at(-1)).toEqual({ interactive: true, scopes: [DRIVE_SCOPE] });
    expect((await send({ type: 'GET_SYNC_STATUS' }))['error']).toBeNull();
  });

  it('says Google did not grant access when the window is closed, and moves nothing', async () => {
    await connect();
    await patchDriveRecord({ refreshToken: null });
    await tokenExpires();
    mock.identity.webAuthFlow = () => null;

    expect(await send({ type: 'REAUTHORIZE_DRIVE' })).toEqual({
      type: 'DRIVE_SIGN_IN',
      ok: false,
      reason: 'auth',
    });
    expect((await send({ type: 'GET_SYNC_STATUS' }))['providerId']).toBe('drive');
  });

  it('says there is no connection when Google cannot be reached, and keeps the token', async () => {
    await connect();
    await tokenExpires();
    const kept = (await readDriveRecord()).refreshToken;
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));

    expect(await send({ type: 'REAUTHORIZE_DRIVE' })).toEqual({
      type: 'DRIVE_SIGN_IN',
      ok: false,
      reason: 'offline',
    });
    expect((await readDriveRecord()).refreshToken).toBe(kept);
    vi.stubGlobal('fetch', drive.fetch);
  });

  it('asks nothing of Google without the optional permission', async () => {
    await connect();
    mock.grantedPermissions.delete('identity');

    expect(await send({ type: 'REAUTHORIZE_DRIVE' })).toEqual({
      type: 'DRIVE_SIGN_IN',
      ok: false,
      reason: 'auth',
    });
    expect(mock.identity.authFlowUrls).toHaveLength(0);
  });

  it('signs nothing in once Drive is no longer the provider', async () => {
    // A page drawn while Drive was connected, pressed after another page disconnected it: a grant
    // the person has just handed back must not be taken again behind them.
    await connect();
    expect(await send({ type: 'DISCONNECT_DRIVE' })).toMatchObject({ ok: true });

    expect(await send({ type: 'REAUTHORIZE_DRIVE' })).toEqual({
      type: 'DRIVE_SIGN_IN',
      ok: false,
      reason: 'auth',
    });
    expect(mock.identity.authFlowUrls).toHaveLength(0);
    expect(mock.identity.calls).toHaveLength(0);
    expect((await readDriveRecord()).refreshToken).toBeNull();
  });

  it('is refused while the vault is locked', async () => {
    await connect();
    await send({ type: 'LOCK' });
    expect(await send({ type: 'REAUTHORIZE_DRIVE' })).toEqual({
      type: 'ERROR',
      code: 'VAULT_LOCKED',
    });
    expect(mock.identity.authFlowUrls).toHaveLength(0);
  });
});

/**
 * Google's window can stay open for minutes: an account picker, a password, a second factor. An idle
 * timeout of a minute runs out in that time, and nothing touches the session from inside Google's
 * window, so the vault can lock before the answer comes back.
 */
describe('a lock while Google’s window is open', () => {
  /** The next consent window locks the vault before it answers — or locks and unlocks it. */
  function lockWhileConsenting(unlockAgain = false): void {
    mock.identity.whileConsenting = async () => {
      mock.identity.whileConsenting = () => undefined;
      await send({ type: 'LOCK' });
      if (unlockAgain) await send({ type: 'UNLOCK', password: PASSWORD });
    };
  }

  async function signedOut(): Promise<void> {
    await connect();
    await patchDriveRecord({ refreshToken: null });
    await tokenExpires();
    expect(await syncError()).toBe('AUTH_REQUIRED');
  }

  it('says the vault locked rather than signed in, and keeps nothing in the session area', async () => {
    await signedOut();
    lockWhileConsenting();

    expect(await send({ type: 'REAUTHORIZE_DRIVE' })).toEqual({
      type: 'ERROR',
      code: 'VAULT_LOCKED',
    });
    // INV-7: the lock emptied it, and the access token Google sent is not put back into it.
    expect(mock.storage.session.snapshot()).toEqual({});
    // There was no key to seal the refresh token with, so it was dropped (§13.2).
    expect((await readDriveRecord()).refreshToken).toBeNull();

    // Unlocked, sync still needs the sign-in, so the button is still there — and works this time.
    expect(await send({ type: 'UNLOCK', password: PASSWORD })).toMatchObject({ type: 'OK' });
    expect(await syncError()).toBe('AUTH_REQUIRED');
    expect(await send({ type: 'REAUTHORIZE_DRIVE' })).toEqual({ type: 'DRIVE_SIGN_IN', ok: true });
    expect((await readDriveRecord()).refreshToken).not.toBeNull();
    await tokenExpires();
    expect(await syncError()).toBeNull();
  });

  it('says the same on a profile signed into Chrome, where Chrome keeps the grant', async () => {
    mock.identity.token = 'chrome-identity-token';
    await connect();
    mock.identity.needsInteraction = true;
    await tokenExpires();
    expect(await syncError()).toBe('AUTH_REQUIRED');
    lockWhileConsenting();

    expect(await send({ type: 'REAUTHORIZE_DRIVE' })).toEqual({
      type: 'ERROR',
      code: 'VAULT_LOCKED',
    });
    expect(mock.storage.session.snapshot()).toEqual({});

    // The consent was Chrome's to keep: unlocked, a sync gets its token without asking again.
    mock.identity.needsInteraction = false;
    await send({ type: 'UNLOCK', password: PASSWORD });
    expect(await syncError()).toBeNull();
  });

  it('signs in all the same when the vault was unlocked again before Google answered', async () => {
    await signedOut();
    lockWhileConsenting(true);

    expect(await send({ type: 'REAUTHORIZE_DRIVE' })).toEqual({ type: 'DRIVE_SIGN_IN', ok: true });
    // Sealed under the key of the vault that is open now, which is the one it came back for.
    expect((await readDriveRecord()).refreshToken).not.toBeNull();
    await tokenExpires();
    expect(await syncError()).toBeNull();
  });

  it('does not say it signed in when no refresh token was sealed', async () => {
    // What a lock that lands between the exchange and the check leaves, and what a code exchange
    // answering with no refresh token leaves: a sign-in that ends with the hour.
    await signedOut();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await drive.fetch(input, init);
      const body = typeof init?.body === 'string' ? init.body : '';
      if (!body.includes('grant_type=authorization_code')) return response;
      const answer = (await response.json()) as Record<string, unknown>;
      delete answer['refresh_token'];
      return new Response(JSON.stringify(answer), { status: 200 });
    });

    expect(await send({ type: 'REAUTHORIZE_DRIVE' })).toEqual({
      type: 'DRIVE_SIGN_IN',
      ok: false,
      reason: 'auth',
    });
    vi.stubGlobal('fetch', drive.fetch);
  });
});
