/**
 * Every test has a browser of its own, and what a test started ends with it.
 *
 * MV3 takes a service worker's timers and its running work down with it. Nothing in Node does: the
 * toolbar's deferred icon (250 ms), the repository's coalesced write (300 ms), the sync debounce and
 * the probe (3 s each) and a sync already running all outlived the test that started them, and each
 * reaches `chrome` through the global — which by then was the *next* test's mock. A sync from a
 * finished test pushed that test's vault into the next one's Chrome sync area, whose own next sync
 * merged it: a revision nobody made, and records from a vault that test never had.
 *
 * So `chrome` depends on who is asking. `AsyncLocalStorage` follows a test into everything it starts
 * — a promise, a timer, a worker imported again after `vi.resetModules()`, the one torn down before
 * it — and once the test and its hooks are over, its timers are cancelled and its browser is
 * {@link gone}. Nothing here knows what a worker is, so a test file has nothing to call, and nothing
 * to forget.
 *
 * Two things it does not do:
 *
 * - **Wait.** Work is cut off where it stands, as a worker's death cuts it off, and a write still on
 *   its timer is never made. A test that needs it made asks: `drainWorker()` in `helpers/worker.ts`.
 *   And a file whose tests share one instance of a module resets what it keeps between them
 *   (`resetSync()`), because a promise cut off there never settles.
 * - **Touch a restart inside a test.** `mock.terminateWorker()` is as abrupt as it was: the torn-down
 *   worker's writes are not landed for it, and what it left running goes on until the test ends.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { aroundEach } from 'vitest';

interface Scope {
  /** Absent until a test installs a browser or removes one; until then it uses the file's. */
  browser?: { readonly chrome: unknown };
  readonly timers: Set<ReturnType<typeof setTimeout>>;
  /** The test has ended, its hooks included. The file's own scope never has. */
  over: boolean;
}

const scopes = new AsyncLocalStorage<Scope>();

/** Work that belongs to no test: `beforeAll`, and whatever it left running. */
const file: Scope = { timers: new Set(), over: false };

/**
 * The browser of a test that is over. Every property of it and every answer it gives is itself, its
 * `then` included, which calls nobody back — so an `await` on it never returns, as a torn-down
 * worker's last call does not.
 *
 * Not an error: what it stops has handlers, and they would run in the next test's time.
 */
const gone: unknown = new Proxy(() => undefined, {
  get: (_target, key) => (key === Symbol.toPrimitive ? () => '' : gone),
  apply: () => gone,
});

// Configurable, so that `vi.stubGlobal('chrome', …)` can replace it and put it back. Taking the
// browser away is assigning `undefined`: a `delete` would take this property with it.
Object.defineProperty(globalThis, 'chrome', {
  configurable: true,
  enumerable: true,
  get: () => {
    const scope = scopes.getStore() ?? file;
    return scope.over ? gone : (scope.browser ?? file.browser)?.chrome;
  },
  set: (chrome: unknown) => {
    (scopes.getStore() ?? file).browser = { chrome };
  },
});

// `vi.useFakeTimers()` replaces this and puts it back. Both real ones are kept for a test that ends
// with the fakes still in.
const startTimer = globalThis.setTimeout;
const stopTimer = globalThis.clearTimeout;
globalThis.setTimeout = ((...args: Parameters<typeof startTimer>) => {
  const timer = startTimer(...args);
  scopes.getStore()?.timers.add(timer);
  return timer;
}) as typeof startTimer;

aroundEach(async (runTest) => {
  const scope: Scope = { timers: new Set(), over: false };
  try {
    await scopes.run(scope, runTest);
  } finally {
    scope.over = true;
    for (const timer of scope.timers) stopTimer(timer);
  }
});
