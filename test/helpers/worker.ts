import type { ChromeMock } from '../mocks/chrome.js';

/**
 * Land what the service worker started, and stop it.
 *
 * Not what keeps one test's worker out of the next one's browser: `setup/own-browser.ts` does that
 * for every file, by cutting the work off. This is for where the work has to be *done* first:
 *
 * - a vault made once and restored for every test, whose last change may still be on the
 *   repository's 300 ms timer when the storage is read;
 * - the end of a test that changes the vault, so that a write that fails, fails that test.
 *
 * Imported dynamically, so it reaches the worker the test last started after `vi.resetModules()`
 * rather than an instance of its own. One torn down before that is not reached, and should not be.
 */
export async function drainWorker(): Promise<void> {
  const session = await import('../../src/background/session.js');
  await (await session.currentRepository())?.flush();
  const engine = await import('../../src/sync/engine.js');
  // Waits for a run in flight to land. One asked for while it waits finds no dependencies once the
  // reset below has run, and stops at its first step.
  await engine.holdSync(() => Promise.resolve());
  engine.resetSync();
}

/**
 * Make `change` on another computer, and sync it there.
 *
 * The other computer is this one a moment ahead: the same vault, changed and synced, after which
 * what is stored here goes back to how it was before. So this computer's next sync is the first it
 * hears of the change. `startWorker` starts the worker again, over the storage put back.
 */
export async function onAnotherComputer(
  mock: ChromeMock,
  startWorker: () => Promise<void>,
  change: () => Promise<void>,
): Promise<void> {
  await mock.sendMessage({ type: 'SYNC_NOW' });
  const before = structuredClone(mock.storage.local.snapshot());
  await change();
  await mock.sendMessage({ type: 'SYNC_NOW' });
  // The worker that did this leaves no timer behind: it would sync in the middle of the test.
  (await import('../../src/sync/engine.js')).resetSync();
  await mock.storage.local.clear();
  await mock.storage.local.set(before);
  await startWorker();
}
