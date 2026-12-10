/**
 * Stop what a service worker started, before the test that started it hands the browser on.
 *
 * MV3 takes a worker's timers and its running work down with it. `terminateWorker()` in the chrome
 * mock can only drop its listeners: the repository's coalesced write (300 ms), the sync debounce
 * (3 s), the probe 3 s after a start, and a sync already running all outlive it, and each reaches
 * `chrome` through the global — which by then is the *next* test's mock. A sync from a finished test
 * pushed that test's vault into the next one's Chrome sync area, whose own next sync then merged it:
 * a revision nobody made, and records from a vault the test never had.
 *
 * Imported dynamically, so it reaches the worker the test last started after `vi.resetModules()`
 * rather than an instance of its own.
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
