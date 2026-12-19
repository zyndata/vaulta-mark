/**
 * A Drive request that is never answered (ARCHITECTURE §13.6).
 *
 * The real repository, engine, provider and client, over a connection that went quiet. A destroy, an
 * adoption, a migration and a conflict answer each wait for the sync in flight to end before they
 * begin (`holdSync`), and a sync whose request Drive was never going to answer never ended: whatever
 * waited behind it waited for good. The request's deadline is what ends it now, as a dropped
 * connection — and what was waiting goes ahead.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { readSettings, writeSettings } from '../../src/storage/local.js';
import { VaultRepository } from '../../src/storage/repo.js';
import { DriveApi } from '../../src/sync/drive/api.js';
import { DriveAuth } from '../../src/sync/drive/auth.js';
import { DriveSyncProvider } from '../../src/sync/drive/provider.js';
import { configureSync, holdSync, resetSync, syncNow } from '../../src/sync/engine.js';
import { fakeDeadlines, silentFetch, type Deadlines } from '../helpers/deadlines.js';
import { installChromeMock, uninstallChromeMock } from '../mocks/chrome.js';

let repo: VaultRepository;
let deadlines: Deadlines;

beforeAll(async () => {
  installChromeMock({ grantedPermissions: ['identity'] });
  repo = new VaultRepository();
  await repo.create('a reasonably long master password');
  await repo.flush();
  await writeSettings({ ...(await readSettings()), providerId: 'drive' });
}, 30_000);

afterAll(() => {
  uninstallChromeMock();
});

beforeEach(() => {
  deadlines = fakeDeadlines();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetSync();
});

describe('a sync whose request Drive never answers', () => {
  it('ends at the deadline as offline, and what waited for it goes ahead', async () => {
    const sent: AbortSignal[] = [];
    const quiet = silentFetch(sent);
    configureSync({
      repository: () => Promise.resolve(repo),
      provider: () => {
        // Chrome's own token, so the only request is Drive's.
        const auth = new DriveAuth({ clientId: 'test-client', fetch: quiet });
        return new DriveSyncProvider({
          auth,
          api: new DriveApi({ auth, fetch: quiet, sleep: () => Promise.resolve() }),
        });
      },
    });

    let ended = false as boolean;
    const running = syncNow().finally(() => {
      ended = true;
    });
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    let erased = false;
    const waiting = holdSync(() => {
      erased = true;
      return Promise.resolve();
    });

    // Each request waits for its own deadline — the status's read of Drive's usage after the
    // failure as well — and nothing behind the sync begins until the last of them has passed.
    let expired = 0;
    while (!ended) {
      expect(erased).toBe(false);
      await vi.waitFor(() => {
        expect(ended || sent.length > expired).toBe(true);
      });
      for (; expired < sent.length; expired++) {
        const signal = sent[expired];
        if (signal !== undefined) deadlines.expire(signal);
      }
    }
    expect((await running).error).toBe('OFFLINE');
    await waiting;
    expect(erased).toBe(true);
    expect(expired).toBe(2);
  });
});
