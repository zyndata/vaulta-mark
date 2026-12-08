/**
 * What the sync side writes to `storage.session` when a lock lands while it works (ARCHITECTURE §5.5).
 *
 * INV-7 is "empty after `lock()`". A sync that began unlocked goes on charging `storage.sync` writes
 * to the budget and asking Drive for a token on every request until it ends, and both are kept in
 * the session area — so a lock landing between two of those steps used to be followed by a write
 * that put something back. The engine builds its providers per piece of work, with the session's
 * lock check as it stood when the work began; these drive the real providers through it.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearBase, writeSettings } from '../../../src/storage/local.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import { configureSync, hasRemoteVault, resetSync, syncNow } from '../../../src/sync/engine.js';
import { DEFAULT_SETTINGS } from '../../../src/vault/types.js';
import { DriveMock } from '../../mocks/drive.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';

let mock: ChromeMock;
let repo: VaultRepository;
let drive: DriveMock;

/** The session's lock check, modelled: a generation read when the work begins. */
let generation = 0;
function sessionWrites(): () => boolean {
  const taken = generation;
  return () => taken === generation;
}

/** A lock, as far as `storage.session` can tell: the generation moves and the area empties. */
async function lock(): Promise<void> {
  generation += 1;
  await chrome.storage.session.clear();
}

/** Lock once, in the middle of the first call to `method`. Undone by `restoreAllMocks`. */
function lockDuringFirst<T extends object>(target: T, method: keyof T & string): void {
  const original = (target[method] as (...args: unknown[]) => Promise<unknown>).bind(target);
  let done = false;
  vi.spyOn(target, method as never).mockImplementation((async (...args: unknown[]) => {
    if (!done) {
      done = true;
      await lock();
    }
    return await original(...args);
  }) as never);
}

beforeAll(async () => {
  mock = installChromeMock({ grantedPermissions: ['identity'] });
  repo = new VaultRepository();
  await repo.create(PASSWORD);
  await repo.flush();
}, 30_000);

afterAll(() => {
  resetSync();
  uninstallChromeMock();
});

beforeEach(async () => {
  resetSync();
  generation = 0;
  await chrome.storage.session.clear();
  await chrome.storage.sync.clear();
  await clearBase();
  drive = new DriveMock();
  // Through a closure, so a test can spy on the mock's own `fetch` after this.
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => drive.fetch(input, init));
  // A build with an OAuth client: the Drive path refuses to ask for a token without one.
  const manifest = chrome.runtime.getManifest();
  vi.spyOn(chrome.runtime, 'getManifest').mockReturnValue({
    ...manifest,
    oauth2: { client_id: 'test-client', scopes: [] },
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await writeSettings(DEFAULT_SETTINGS);
});

describe('on Chrome sync', () => {
  it('records the writes a run charged, when no lock came', async () => {
    configureSync({ repository: () => Promise.resolve(repo), sessionWrites });
    expect((await syncNow()).error).toBeNull();
    expect(mock.storage.session.snapshot()['vm.syncWrites']).toEqual(expect.any(Array));
  });

  it('records nothing once a lock has landed during the run, and still pushes', async () => {
    configureSync({ repository: () => Promise.resolve(repo), sessionWrites });
    // The run's first look at the synced copy, before it has charged anything.
    lockDuringFirst(chrome.storage.sync, 'get');

    expect((await syncNow()).error).toBeNull();
    expect(Object.keys(mock.storage.sync.snapshot())).toContain('vm.s.meta');
    expect(mock.storage.session.snapshot()).toEqual({});
  });
});

describe('on Google Drive', () => {
  beforeEach(async () => {
    await writeSettings({ ...DEFAULT_SETTINGS, providerId: 'drive' });
  });

  // A profile with no vault looking for one to adopt (§6.5.1): nothing is unlocked and nothing
  // locked, and the token it was given is kept for the adoption that follows.
  it('caches the token a profile with no vault was given', async () => {
    configureSync({ repository: () => Promise.resolve(null), sessionWrites });
    expect(await hasRemoteVault()).toBe(false);
    expect(mock.storage.session.snapshot()['vm.driveToken']).toBeDefined();
  });

  it('caches no token for a request made after a lock landed in the run', async () => {
    configureSync({ repository: () => Promise.resolve(repo), sessionWrites });
    // The first request of the run, after which the lock empties the cache: every request after it
    // has to ask for a token again, and must not put one back.
    lockDuringFirst(drive, 'fetch');

    await syncNow();
    expect(drive.requests.length).toBeGreaterThan(1);
    expect(mock.storage.session.snapshot()).toEqual({});
  });
});
