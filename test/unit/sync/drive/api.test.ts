/**
 * The Drive v3 client: what it sends, and what it does when Drive says no (§13.4, §13.6).
 *
 * `sleep` is injected and records rather than waits — a backoff test that actually waited would
 * spend a minute proving that it waits a minute, and the number it would be proving is the one this
 * asserts directly.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { utf8, utf8Decode, type Bytes } from '../../../../src/crypto/codec.js';
import {
  BACKOFF_CAP_MS,
  DriveApi,
  FOLDER_MIME,
  MAX_ATTEMPTS,
  NotFound,
  STAMP_FIELDS,
} from '../../../../src/sync/drive/api.js';
import { DriveAuth } from '../../../../src/sync/drive/auth.js';
import {
  AuthRequired,
  CorruptRemote,
  Offline,
  PreconditionFailed,
  QuotaExceeded,
  RateLimited,
  UnexpectedResponse,
} from '../../../../src/sync/provider.js';
import { cutOff, fakeDeadlines, silentFetch, type Deadlines } from '../../../helpers/deadlines.js';
import { DriveMock } from '../../../mocks/drive.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../../mocks/chrome.js';

let chromeMock: ChromeMock;
let drive: DriveMock;
let waits: number[];

function api(options: { random?: () => number } = {}): DriveApi {
  return new DriveApi({
    auth: new DriveAuth({ clientId: 'test-client', fetch: drive.fetch }),
    fetch: drive.fetch,
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
    random: options.random ?? (() => 0.5),
  });
}

beforeEach(() => {
  drive = new DriveMock();
  waits = [];
  chromeMock = installChromeMock({ grantedPermissions: ['identity'] });
});

afterEach(() => {
  uninstallChromeMock();
});

describe('requests', () => {
  it('carries a bearer token on every call', async () => {
    await api().account();
    expect(drive.requests[0]?.authorization).toBe('Bearer chrome-identity-token');
  });

  it('reads the account from about.get, which drive.file is enough for', async () => {
    expect(await api().account()).toBe('someone@example.com');
    expect(drive.requests[0]?.url).toContain('fields=user(emailAddress)');
  });

  it('reads Drive’s own storage numbers', async () => {
    expect(await api().storage()).toEqual({ usedBytes: 4_000_000, quotaBytes: 15_000_000_000 });
  });

  it('creates a file with its metadata and its bytes in one request', async () => {
    const file = await api().upload(null, {
      name: 'vaultamark-vault.vmv',
      appProperties: { vmRev: '7' },
      media: utf8('hello'),
    });
    expect(file.appProperties?.['vmRev']).toBe('7');
    expect(utf8Decode(drive.files.get(file.id)?.content as Bytes)).toBe('hello');
    // One request, not two: §13.5 requires the revision and the bytes to land together, or a crash
    // between them leaves a file whose declared revision lies about its contents.
    expect(drive.requests.filter((request) => request.method !== 'GET')).toHaveLength(1);
  });

  it('round-trips binary media without mangling it', async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 255, 13, 10, 45, 45]);
    const file = await api().upload(null, { name: 't_x.vmt', media: bytes });
    expect([...(drive.files.get(file.id)?.content ?? [])]).toEqual([...bytes]);
  });

  it('names the fields it wants, so a metadata read stays a metadata read', async () => {
    const created = await api().upload(null, { name: 'x', media: utf8('body') });
    drive.requests.length = 0;
    const meta = await api().metadata(created.id);
    expect(drive.requests[0]?.url).toContain(encodeURIComponent(STAMP_FIELDS));
    expect(meta?.md5Checksum).toBeDefined();
    expect((meta as unknown as { size?: string }).size).toBeUndefined();
  });

  it('answers null for a file that is not there', async () => {
    expect(await api().metadata('missing')).toBeNull();
    expect(await api().download('missing')).toBeNull();
  });

  it('swallows a delete of something already gone', async () => {
    await expect(api().remove('missing')).resolves.toBeUndefined();
  });

  it('escapes nothing it does not have to, and finds by name', async () => {
    const created = await api().upload(null, { name: 'vaultamark-vault.vmv', media: utf8('x') });
    const found = await api().list("name = 'vaultamark-vault.vmv' and trashed = false");
    expect(found.map((file) => file.id)).toEqual([created.id]);
  });
});

describe('failures', () => {
  it('refreshes once on a 401 and retries, rather than failing', async () => {
    drive.fail({ status: 401 });
    expect(await api().account()).toBe('someone@example.com');
    expect(chromeMock.identity.removedTokens).toEqual(['chrome-identity-token']);
  });

  it('gives up on a second 401 rather than looping', async () => {
    drive.fail({ status: 401, times: 2 });
    await expect(api().account()).rejects.toBeInstanceOf(AuthRequired);
  });

  it('backs off on a rate limit and succeeds on the retry', async () => {
    drive.fail({ status: 403, reason: 'userRateLimitExceeded' });
    expect(await api().account()).toBe('someone@example.com');
    expect(waits).toHaveLength(1);
  });

  it('honours Retry-After over its own schedule', async () => {
    drive.fail({ status: 503, retryAfter: '17' });
    await api().account();
    expect(waits).toEqual([17_000]);
  });

  it('grows the wait exponentially, with full jitter', async () => {
    drive.fail({ status: 500, times: 3 });
    await api({ random: () => 1 }).account();
    expect(waits).toEqual([1_000, 2_000, 4_000]);
  });

  it('caps the wait at a minute', async () => {
    drive.fail({ status: 500, retryAfter: '9999' });
    await api().account();
    expect(waits).toEqual([BACKOFF_CAP_MS]);
  });

  it('stops after six attempts', async () => {
    drive.fail({ status: 500, times: MAX_ATTEMPTS });
    await expect(api().account()).rejects.toBeInstanceOf(RateLimited);
    expect(waits).toHaveLength(MAX_ATTEMPTS - 1);
  });

  it('does not retry a 403 that is a refusal rather than congestion', async () => {
    drive.fail({ status: 403, reason: 'insufficientFilePermissions' });
    await expect(api().account()).rejects.toBeInstanceOf(AuthRequired);
    expect(waits).toEqual([]);
  });

  it('reports a full Drive as a quota failure', async () => {
    drive.fail({ status: 403, reason: 'storageQuotaExceeded' });
    await expect(api().account()).rejects.toBeInstanceOf(QuotaExceeded);
  });

  /*
   * A refusal's reason is read out of whatever came back whole. A body that is not Drive's error
   * object names no reason, and the refusal goes by its status; it arrived, so it is no sign of a
   * connection that dropped.
   */
  it.each([
    ['null', 'null'],
    ['a string', '"rateLimitExceeded"'],
    ['a number', '403'],
    ['an array', '[{"reason":"rateLimitExceeded"}]'],
    ['an error that is null', '{"error":null}'],
    ['a list of reasons that is a string', '{"error":{"errors":"rateLimitExceeded"}}'],
    ['a list of reasons holding null', '{"error":{"errors":[null]}}'],
    ['a reason that is not a string', '{"error":{"errors":[{"reason":{}}]}}'],
    ['a message that is not a string', '{"error":{"message":{"x":1}}}'],
    ['empty', ''],
    ['a proxy’s page', '<html>Sign in to this network</html>'],
  ])('reads a 403 whose body is %s by its status alone', async (_what, text) => {
    const client = new DriveApi({
      auth: new DriveAuth({ clientId: 'test-client', fetch: drive.fetch }),
      fetch: () =>
        Promise.resolve(
          new Response(text, { status: 403, headers: { 'Content-Type': 'application/json' } }),
        ),
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    await expect(client.account()).rejects.toBeInstanceOf(AuthRequired);
    expect(waits).toEqual([]);
  });

  /*
   * `CorruptRemote` is what the engine reads as a synced copy nobody can read, and waits on for the
   * computer whose upload it was (§6.3). A refusal this client has no other name for, and an answer
   * that is not Drive's at all, say something about the request — nothing about that copy.
   */
  it('reports a refusal it has no other name for as an unexpected answer, not as a damaged copy', async () => {
    drive.fail({ status: 400 });
    const error: unknown = await api()
      .account()
      .catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(CorruptRemote);
    expect(error).toBeInstanceOf(UnexpectedResponse);
  });

  it('reports an answer that is not JSON the same way: a proxy’s page is not the synced copy', async () => {
    const portal: typeof fetch = () =>
      Promise.resolve(new Response('<html>Sign in to this network</html>', { status: 200 }));
    const client = new DriveApi({
      auth: new DriveAuth({ clientId: 'test-client', fetch: drive.fetch }),
      fetch: portal,
      sleep: () => Promise.resolve(),
    });
    const error: unknown = await client.account().catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(CorruptRemote);
    expect(error).toBeInstanceOf(UnexpectedResponse);
  });

  /*
   * A download is not JSON, so a page in Drive's place has to be told apart by what it says it is:
   * Drive serves a file's bytes under the type the file was created with, and every file this
   * extension creates is `application/octet-stream`.
   */
  it('reports a download that says it is something other than the file the same way', async () => {
    const file = await api().upload(null, { name: 'x', mimeType: 'application/octet-stream', media: utf8('one') });
    for (const contentType of ['text/html; charset=utf-8', 'application/json', 'text/plain']) {
      const proxy: typeof fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!url.includes('alt=media')) return drive.fetch(input, init);
        return Promise.resolve(
          new Response('<html>Blocked</html>', { status: 200, headers: { 'Content-Type': contentType } }),
        );
      };
      const client = new DriveApi({
        auth: new DriveAuth({ clientId: 'test-client', fetch: drive.fetch }),
        fetch: proxy,
        sleep: () => Promise.resolve(),
      });
      const error: unknown = await client.download(file.id).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(UnexpectedResponse);
    }
  });

  it('takes a download served as the file, or as nothing in particular, for the file', async () => {
    const bytes = new Uint8Array([0, 1, 2, 250]);
    const file = await api().upload(null, { name: 'x', mimeType: 'application/octet-stream', media: bytes });
    expect([...((await api().download(file.id)) ?? [])]).toEqual([...bytes]);

    // A body of bytes with no type given is sent with none, which is what a gateway that strips it does.
    for (const headers of [{ 'Content-Type': 'Application/Octet-Stream; charset=binary' }, {}]) {
      const served: typeof fetch = () => Promise.resolve(new Response(bytes.slice(), { status: 200, headers }));
      const client = new DriveApi({
        auth: new DriveAuth({ clientId: 'test-client', fetch: drive.fetch }),
        fetch: served,
        sleep: () => Promise.resolve(),
      });
      expect([...((await client.download(file.id)) ?? [])]).toEqual([...bytes]);
    }
  });

  it('reports a 412 as a precondition failure, which is what re-enters the merge', async () => {
    const created = await api().upload(null, { name: 'x', media: utf8('one') });
    await expect(
      api().upload(created.id, { media: utf8('two'), etag: '"not-the-current-one"' }),
    ).rejects.toBeInstanceOf(PreconditionFailed);
  });

  it('accepts an If-Match that still matches', async () => {
    const created = await api().upload(null, { name: 'x', media: utf8('one') });
    const meta = await api().metadata(created.id);
    await api().upload(created.id, {
      media: utf8('two'),
      ...(meta?.etag === undefined ? {} : { etag: meta.etag }),
    });
    expect(utf8Decode(drive.files.get(created.id)?.content as Bytes)).toBe('two');
  });

  it('reports a dead network as Offline', async () => {
    const offline = new DriveApi({
      auth: new DriveAuth({ clientId: 'test-client', fetch: drive.fetch }),
      fetch: () => Promise.reject(new TypeError('Failed to fetch')),
    });
    await expect(offline.account()).rejects.toBeInstanceOf(Offline);
  });

  it('reports a 404 as its own thing, so callers can treat it as "not yet"', async () => {
    await expect(api().upload('missing', { media: utf8('x') })).rejects.toBeInstanceOf(NotFound);
  });
});

/*
 * §13.6: a request Drive never answers used to hold its sync for good, and with it whatever waits
 * for the sync in flight — a migration, a conflict answer, a destroy, an adoption.
 */
describe('deadlines', () => {
  let deadlines: Deadlines;

  beforeEach(() => {
    deadlines = fakeDeadlines();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function client(fetch: typeof globalThis.fetch): DriveApi {
    return new DriveApi({
      auth: new DriveAuth({ clientId: 'test-client', fetch: drive.fetch }),
      fetch,
      sleep: () => Promise.resolve(),
    });
  }

  it('gives up a request that is never answered at a minute, as a dropped connection', async () => {
    const sent: AbortSignal[] = [];
    const pending = client(silentFetch(sent))
      .account()
      .catch((caught: unknown) => caught);
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    const [signal] = sent;
    if (signal === undefined) throw new Error('nothing sent');
    expect(deadlines.of(signal)).toBe(60_000);

    deadlines.expire(signal);
    expect(await pending).toBeInstanceOf(Offline);
  });

  it('gives a request that carries a file a second more for every 64 KB of it', async () => {
    const asked: number[] = [];
    const recording = client((input, init) => {
      asked.push(deadlines.of(init?.signal) ?? -1);
      return drive.fetch(input, init);
    });

    const file = await recording.upload(null, { name: 'x', media: new Uint8Array(200 * 1024) });
    await recording.upload(null, { name: 'folder', mimeType: FOLDER_MIME });
    await recording.metadata(file.id);
    await recording.download(file.id);
    // The vault file's size is not known before it arrives: its download is given the most the
    // light tier may take on Drive.
    await recording.download(file.id, 50 * 1024 * 1024);
    expect(asked).toEqual([64_000, 60_000, 60_000, 60_000, 860_000]);
  });

  it('gives every attempt a deadline of its own', async () => {
    const sent: AbortSignal[] = [];
    drive.fail({ status: 503 });
    await client((input, init) => {
      if (init?.signal != null) sent.push(init.signal);
      return drive.fetch(input, init);
    }).account();
    expect(sent).toHaveLength(2);
    expect(sent[0]).not.toBe(sent[1]);
    expect(sent.map((signal) => deadlines.of(signal))).toEqual([60_000, 60_000]);
  });

  /*
   * A body that stops arriving is not a page in Drive's place: nothing arrived to be read as one.
   * Only an answer that came whole and is not JSON says something other than "no connection".
   */
  it.each([
    ['the deadline passed', new DOMException('The operation timed out.', 'TimeoutError')],
    ['the connection dropped', new TypeError('network error')],
  ])('takes an answer cut off because %s for a dropped connection', async (_why, reason) => {
    const listed: unknown = await client(() =>
      Promise.resolve(cutOff(reason, { 'Content-Type': 'application/json' })),
    )
      .list("name = 'x'")
      .catch((caught: unknown) => caught);
    expect(listed).toBeInstanceOf(Offline);

    const downloaded: unknown = await client(() =>
      Promise.resolve(cutOff(reason, { 'Content-Type': 'application/octet-stream' })),
    )
      .download('file-1')
      .catch((caught: unknown) => caught);
    expect(downloaded).toBeInstanceOf(Offline);
  });

  /*
   * A refusal says what it is in its body, and one that stopped arriving said nothing. Read by its
   * status alone, a cut-off 403 asked the user to sign in again, a cut-off 404 was a vault file that
   * is not there, and a cut-off 500 was tried five more times as congestion.
   */
  const cutOffRefusals = [400, 401, 403, 404, 409, 500].flatMap((status) =>
    [
      ['the deadline passed', new DOMException('The operation timed out.', 'TimeoutError')],
      ['the connection dropped', new TypeError('network error')],
    ].map(([why, reason]) => [status, why, reason] as [number, string, Error]),
  );
  it.each(cutOffRefusals)(
    'takes a %i cut off because %s for a dropped connection, not for what its status says',
    async (status, _why, reason) => {
      const refusing = client(() =>
        Promise.resolve(cutOff(reason, { 'Content-Type': 'application/json' }, status)),
      );
      const outcome = (request: Promise<unknown>): Promise<unknown> =>
        request.catch((caught: unknown) => caught);
      expect(await outcome(refusing.account())).toBeInstanceOf(Offline);
      expect(await outcome(refusing.metadata('file-1'))).toBeInstanceOf(Offline);
      expect(await outcome(refusing.download('file-1'))).toBeInstanceOf(Offline);
    },
  );
});
