/**
 * Getting a Drive token, by both routes (ARCHITECTURE §13.2).
 *
 * The cipher here is a stand-in: it round-trips a value through JSON rather than sealing it. What
 * `auth.ts` needs from a cipher is "a way to make the refresh token unreadable without the vault",
 * and the sealing itself is proved in `test/unit/storage/codec.test.ts`. Substituting it keeps
 * these tests off a 600,000-iteration KDF they are not about.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { utf8, utf8Decode, type Bytes } from '../../../../src/crypto/codec.js';
import type { VaultCipher } from '../../../../src/storage/repo.js';
import {
  AuthRequired,
  Offline,
  RateLimited,
  UnexpectedResponse,
} from '../../../../src/sync/provider.js';
import { DriveAuth, DRIVE_SCOPE } from '../../../../src/sync/drive/auth.js';
import {
  patchDriveRecord,
  readAccessToken,
  readDriveRecord,
  writeAccessToken,
} from '../../../../src/sync/drive/record.js';
import { fakeDeadlines, silentFetch, type Deadlines } from '../../../helpers/deadlines.js';
import { DriveMock } from '../../../mocks/drive.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../../mocks/chrome.js';

const CLIENT_ID = '1234-test.apps.googleusercontent.com';

const cipher: VaultCipher = {
  seal: (_purpose, _id, value) => Promise.resolve(utf8(JSON.stringify(value))),
  open: (_purpose, _id, sealed) => Promise.resolve(JSON.parse(utf8Decode(sealed)) as unknown),
};

let chromeMock: ChromeMock;
let drive: DriveMock;
let now = 1_800_000_000_000;

function auth(
  options: { cipher?: () => Promise<VaultCipher | null>; sessionWrites?: () => boolean } = {},
): DriveAuth {
  return new DriveAuth({
    clientId: CLIENT_ID,
    fetch: drive.fetch,
    now: () => now,
    cipher: options.cipher ?? (() => Promise.resolve(cipher)),
    randomBytes: (count) => new Uint8Array(count).fill(7),
    ...(options.sessionWrites === undefined ? {} : { sessionWrites: options.sessionWrites }),
  });
}

beforeEach(() => {
  now = 1_800_000_000_000;
  drive = new DriveMock({ now: () => now });
  chromeMock = installChromeMock({ grantedPermissions: ['identity'] });
});

afterEach(() => {
  uninstallChromeMock();
});

describe('the Chrome identity route', () => {
  it('asks for exactly one scope, and only drive.file', async () => {
    await auth().token({ interactive: true });
    expect(chromeMock.identity.calls).toEqual([
      { interactive: true, scopes: ['https://www.googleapis.com/auth/drive.file'] },
    ]);
    expect(DRIVE_SCOPE).toBe('https://www.googleapis.com/auth/drive.file');
  });

  it('caches the token in storage.session and reuses it', async () => {
    const subject = auth();
    expect(await subject.token()).toBe('chrome-identity-token');
    expect(await subject.token()).toBe('chrome-identity-token');
    expect(chromeMock.identity.calls).toHaveLength(1);
    // `storage.session`, never `storage.local`: an access token is a credential and the session
    // area is the one that empties when the browser does.
    expect(chromeMock.storage.session.snapshot()['vm.driveToken']).toBeDefined();
    expect(chromeMock.storage.local.snapshot()['vm.driveToken']).toBeUndefined();
  });

  it('stops trusting a cached token a minute before it expires', async () => {
    await writeAccessToken({ token: 'stale', expiresAt: now + 30_000 });
    expect(await auth().token()).toBe('chrome-identity-token');
  });

  it('tells Chrome to drop a token that was rejected', async () => {
    const subject = auth();
    const token = await subject.token();
    await subject.invalidate(token);
    expect(chromeMock.identity.removedTokens).toEqual(['chrome-identity-token']);
    expect(await readAccessToken()).toBeNull();
  });

  it('refuses without a consent screen when Chrome demands one', async () => {
    chromeMock.identity.needsInteraction = true;
    await expect(auth().token()).rejects.toBeInstanceOf(AuthRequired);
  });

  it('says so plainly when the build has no OAuth client', async () => {
    const unconfigured = new DriveAuth({ clientId: '', fetch: drive.fetch });
    expect(unconfigured.configured).toBe(false);
    await expect(unconfigured.token({ interactive: true })).rejects.toBeInstanceOf(AuthRequired);
  });

  it('needs the optional identity permission to exist at all', async () => {
    chromeMock.grantedPermissions.delete('identity');
    await expect(auth().token({ interactive: true })).rejects.toBeInstanceOf(AuthRequired);
  });
});

describe('the PKCE fallback', () => {
  beforeEach(() => {
    // A profile that is not signed into Chrome: `getAuthToken` rejects, which is the only signal
    // Chrome gives and the entire reason this route exists.
    chromeMock.identity.token = null;
  });

  it('falls back to the web flow on an interactive call, and remembers that it had to', async () => {
    const token = await auth().token({ interactive: true });
    expect(token).toBe('web-access-token');
    expect((await readDriveRecord()).mode).toBe('web');
  });

  it('sends a S256 challenge and never a client secret', async () => {
    await auth().token({ interactive: true });
    const url = new URL(chromeMock.identity.authFlowUrls[0] ?? '');
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).not.toBe('');
    expect(url.searchParams.get('scope')).toBe(DRIVE_SCOPE);
    expect(url.searchParams.get('access_type')).toBe('offline');
    const exchange = drive.requests.find((request) => request.url.includes('oauth2.googleapis.com'));
    expect(String(exchange?.url)).not.toContain('client_secret');
  });

  it('seals the refresh token rather than storing it in the clear', async () => {
    await auth().token({ interactive: true });
    const stored = (await readDriveRecord()).refreshToken;
    expect(stored).not.toBeNull();
    expect(JSON.stringify(chromeMock.storage.local.snapshot())).not.toContain('web-refresh-token');
    expect(await cipher.open('oauth', '', decode(stored ?? ''))).toEqual({
      refreshToken: 'web-refresh-token',
    });
  });

  it('drops a refresh token that arrives while the vault is locked', async () => {
    await auth({ cipher: () => Promise.resolve(null) }).token({ interactive: true });
    // Nothing to seal it with, and writing a standing Drive grant to disk in the clear is the one
    // outcome §13.2 rules out. The connection still works for this session.
    expect((await readDriveRecord()).refreshToken).toBeNull();
  });

  it('refreshes silently once it has a refresh token', async () => {
    const subject = auth();
    await subject.token({ interactive: true });
    chromeMock.identity.authFlowUrls.length = 0;
    await chrome.storage.session.clear();

    expect(await subject.token()).toBe('web-access-token');
    expect(chromeMock.identity.authFlowUrls).toHaveLength(0);
  });

  it('forgets a refresh token Google no longer accepts, and asks for consent again', async () => {
    const subject = auth();
    await subject.token({ interactive: true });
    await chrome.storage.session.clear();
    drive.rejectedRefreshTokens.add('web-refresh-token');

    await expect(subject.token()).rejects.toBeInstanceOf(AuthRequired);
    expect((await readDriveRecord()).refreshToken).toBeNull();
  });

  it('reports no network as Offline rather than as something the user must fix', async () => {
    await patchDriveRecord({ mode: 'web' });
    const offline = new DriveAuth({
      clientId: CLIENT_ID,
      cipher: () => Promise.resolve(cipher),
      fetch: () => Promise.reject(new TypeError('Failed to fetch')),
      now: () => now,
    });
    await patchDriveRecord({ refreshToken: await sealed('web-refresh-token') });
    await expect(offline.token({ interactive: true })).rejects.toBeInstanceOf(Offline);
  });

  /*
   * Every answer the token endpoint can give a refresh, and what becomes of the sealed token.
   *
   * Only Google saying the grant is gone throws it away (§13.2). Anything else is a sync that
   * failed and will be tried again with the same token: dropped, it could only come back through a
   * consent screen, and a 503 for a minute at Google's end would cost every profile on this route
   * its connection.
   */
  describe('a refresh the token endpoint does not answer with a token', () => {
    interface Answer {
      readonly status: number;
      readonly body: string;
      readonly headers?: Record<string, string>;
    }
    const jsonBody = (value: unknown): string => JSON.stringify(value);
    const html = '<!doctype html><title>Sign in to the Wi-Fi</title>';

    /** The token endpoint answers the next refresh with `answer`; everything else is the mock. */
    function refreshAnswering(answer: Answer): DriveAuth {
      let served = false;
      const fetch: typeof globalThis.fetch = (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!served && url.startsWith('https://oauth2.googleapis.com/')) {
          served = true;
          return Promise.resolve(
            new Response(answer.body, { status: answer.status, headers: answer.headers ?? {} }),
          );
        }
        return drive.fetch(input, init);
      };
      return new DriveAuth({
        clientId: CLIENT_ID,
        fetch,
        now: () => now,
        cipher: () => Promise.resolve(cipher),
        randomBytes: (count) => new Uint8Array(count).fill(7),
      });
    }

    async function connected(): Promise<void> {
      await auth().token({ interactive: true });
      await chrome.storage.session.clear();
      chromeMock.identity.authFlowUrls.length = 0;
    }

    const named = (error: unknown): string => jsonBody({ error });

    it.each([
      ['a 500', 500, named('internal_failure'), RateLimited],
      ['a 502 with a proxy page', 502, html, Offline],
      ['a 503', 503, named('temporarily_unavailable'), RateLimited],
      ['a 429', 429, named('rate_limit_exceeded'), RateLimited],
      ['a 408', 408, named('timeout'), RateLimited],
      ['a 200 that is a captive portal page', 200, html, Offline],
      ['a 200 with an empty body', 200, '', Offline],
      ['a 400 with another error', 400, named('invalid_request'), UnexpectedResponse],
      ['a 403', 403, named('access_denied'), UnexpectedResponse],
      ['a 400 whose error is an object', 400, named({ code: 'invalid_grant' }), UnexpectedResponse],
      ['a 400 that is JSON but not an object', 400, jsonBody('invalid_grant'), UnexpectedResponse],
      ['a 400 that is JSON null', 400, 'null', UnexpectedResponse],
      ['a 404 with invalid_grant', 404, named('invalid_grant'), UnexpectedResponse],
    ] as const)(
      'keeps the refresh token over %s, and refreshes with it next time',
      async (_name, status, body, kind) => {
        await connected();
        const kept = (await readDriveRecord()).refreshToken;
        expect(kept).not.toBeNull();

        const subject = refreshAnswering({ status, body });
        await expect(subject.token()).rejects.toBeInstanceOf(kind);
        expect((await readDriveRecord()).refreshToken).toBe(kept);

        // The endpoint is well again, and the same token is all it takes: no consent screen.
        expect(await subject.token()).toBe('web-access-token');
        expect(chromeMock.identity.authFlowUrls).toHaveLength(0);
      },
    );

    it('waits as long as Retry-After says, when it says', async () => {
      await connected();
      const subject = refreshAnswering({
        status: 503,
        body: jsonBody({ error: 'temporarily_unavailable' }),
        headers: { 'Retry-After': '7' },
      });
      const error: unknown = await subject.token().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RateLimited);
      expect((error as RateLimited).retryAfterMs).toBe(7_000);
    });

    it.each([
      ['a 400 with invalid_grant', 400, 'invalid_grant'],
      ['a 401 with invalid_client', 401, 'invalid_client'],
      ['a 400 with unauthorized_client', 400, 'unauthorized_client'],
      ['a 401 with invalid_grant', 401, 'invalid_grant'],
    ] as const)('drops it over %s: Google says the grant is gone', async (_name, status, error) => {
      await connected();
      const subject = refreshAnswering({
        status,
        body: jsonBody({ error, error_description: 'Token has been expired or revoked.' }),
      });
      await expect(subject.token()).rejects.toBeInstanceOf(AuthRequired);
      expect((await readDriveRecord()).refreshToken).toBeNull();
    });

    it('drops it over a 200 that carries no access token', async () => {
      await connected();
      const subject = refreshAnswering({ status: 200, body: jsonBody({ expires_in: 3600 }) });
      await expect(subject.token()).rejects.toBeInstanceOf(AuthRequired);
      expect((await readDriveRecord()).refreshToken).toBeNull();
    });
  });

  it('reports a closed authorization window as AuthRequired', async () => {
    chromeMock.identity.webAuthFlow = () => null;
    await expect(auth().token({ interactive: true })).rejects.toBeInstanceOf(AuthRequired);
  });

  it('reports a redirect that carries an error instead of a code', async () => {
    chromeMock.identity.webAuthFlow = () => 'https://x.chromiumapp.org/?error=access_denied';
    await expect(auth().token({ interactive: true })).rejects.toBeInstanceOf(AuthRequired);
  });
});

/*
 * A lock that began after the work asking for a token did (§5.5). The lock emptied
 * `storage.session`; the token is still good for the request that asked for it, and is not cached.
 */
describe('after a lock overtook the work', () => {
  it('hands Chrome’s token over without caching it', async () => {
    expect(await auth({ sessionWrites: () => false }).token()).toBe('chrome-identity-token');
    expect(chromeMock.storage.session.snapshot()).toEqual({});
  });

  it('hands a refreshed token over without caching it, and still keeps the refresh token', async () => {
    chromeMock.identity.token = null;
    await auth().token({ interactive: true });
    await chrome.storage.session.clear();

    expect(await auth({ sessionWrites: () => false }).token()).toBe('web-access-token');
    expect(chromeMock.storage.session.snapshot()).toEqual({});
    // `storage.local`, sealed, and not the session area: the grant outlives the lock either way.
    expect((await readDriveRecord()).refreshToken).not.toBeNull();
  });
});

/**
 * A consent window can stay open past a lock, and the lock empties `storage.session` (§5.5). The
 * caller's check says so; asked when the token arrives, not when it was asked for.
 */
describe('an access token a lock overtook', () => {
  /** The check a caller takes before asking, which the consent window closes behind it. */
  function lockedWhileConsenting(): () => boolean {
    let open = true;
    chromeMock.identity.whileConsenting = () => {
      open = false;
    };
    return () => open;
  }

  it('is used and not kept, from Chrome', async () => {
    const subject = auth({ sessionWrites: lockedWhileConsenting() });
    expect(await subject.token({ interactive: true })).toBe('chrome-identity-token');
    expect(chromeMock.storage.session.snapshot()).toEqual({});
  });

  it('is used and not kept, from the PKCE flow', async () => {
    chromeMock.identity.token = null;
    const subject = auth({ sessionWrites: lockedWhileConsenting() });
    expect(await subject.token({ interactive: true })).toBe('web-access-token');
    expect(chromeMock.storage.session.snapshot()).toEqual({});
  });
});

describe('revoking', () => {
  it('hands the grant back and forgets the token', async () => {
    const subject = auth();
    await subject.token({ interactive: true });
    await subject.revoke();

    expect(drive.revoked).toEqual(['chrome-identity-token']);
    expect(await readAccessToken()).toBeNull();
  });

  it('completes even when the revoke request fails', async () => {
    await writeAccessToken({ token: 'chrome-identity-token', expiresAt: now + 3_600_000 });
    const offline = new DriveAuth({
      clientId: CLIENT_ID,
      fetch: () => Promise.reject(new TypeError('Failed to fetch')),
      now: () => now,
    });
    await offline.revoke();
    expect(await readAccessToken()).toBeNull();
  });
});

/* §13.6: the token endpoint's and the revocation's requests get the minute every request gets. */
describe('deadlines', () => {
  let deadlines: Deadlines;

  beforeEach(() => {
    deadlines = fakeDeadlines();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function first(sent: AbortSignal[]): Promise<AbortSignal> {
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    const [signal] = sent;
    if (signal === undefined) throw new Error('nothing sent');
    return signal;
  }

  it('gives a refresh a minute, and keeps the refresh token when it is never answered', async () => {
    await patchDriveRecord({ mode: 'web', refreshToken: await sealed('web-refresh-token') });
    const sent: AbortSignal[] = [];
    const pending = new DriveAuth({
      clientId: CLIENT_ID,
      cipher: () => Promise.resolve(cipher),
      fetch: silentFetch(sent),
      now: () => now,
    })
      .token()
      .catch((caught: unknown) => caught);

    const signal = await first(sent);
    expect(deadlines.of(signal)).toBe(60_000);
    deadlines.expire(signal);
    expect(await pending).toBeInstanceOf(Offline);
    expect((await readDriveRecord()).refreshToken).not.toBeNull();
  });

  it('gives a revoke a minute, and forgets the token all the same when it is never answered', async () => {
    await writeAccessToken({ token: 'chrome-identity-token', expiresAt: now + 3_600_000 });
    const sent: AbortSignal[] = [];
    const pending = new DriveAuth({
      clientId: CLIENT_ID,
      fetch: silentFetch(sent),
      now: () => now,
    }).revoke();

    const signal = await first(sent);
    expect(deadlines.of(signal)).toBe(60_000);
    deadlines.expire(signal);
    await pending;
    expect(await readAccessToken()).toBeNull();
  });
});

function decode(value: string): Bytes {
  return Uint8Array.from(atob(value.replace(/-/gu, '+').replace(/_/gu, '/')), (char) =>
    char.charCodeAt(0),
  );
}

async function sealed(token: string): Promise<string> {
  const bytes = await cipher.seal('oauth', '', { refreshToken: token });
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/gu, '-')
    .replace(/\//gu, '_')
    .replace(/=+$/u, '');
}
