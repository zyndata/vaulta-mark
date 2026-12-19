/**
 * The harness itself: nothing a finished test started reaches the next test's browser
 * (`test/setup/own-browser.ts`).
 *
 * Pairs of tests, and the order matters: each first one walks away from work it left running, as a
 * test that starts a service worker does, and the second looks at what arrived in its own browser.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

let mock: ChromeMock;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(() => {
  mock = installChromeMock();
});

afterEach(() => {
  uninstallChromeMock();
});

describe('work left running', () => {
  let turns = 0;
  let fired = false;

  it('is left by this test', async () => {
    setTimeout(() => {
      fired = true;
      void chrome.storage.local.set({ 'left.timer': true });
    }, 300);
    void (async () => {
      for (;;) {
        // Not a timer: a timer would be cancelled, and what is wanted here is a promise that goes on.
        await new Promise((resolve) => setImmediate(resolve));
        turns += 1;
        await chrome.storage.local.set({ 'left.running': turns });
      }
    })();
    await wait(5);
    expect(turns).toBeGreaterThan(0);
    expect(mock.storage.local.snapshot()).toHaveProperty('left.running');
  });

  it('never reaches this one', async () => {
    const before = turns;
    await wait(400);
    expect(mock.storage.local.snapshot()).toEqual({});
    // Stopped rather than only shut out: its timers are cancelled, and a promise chain goes no
    // further than the first thing it asks the browser for.
    expect(fired).toBe(false);
    expect(turns - before).toBeLessThanOrEqual(1);
  });
});

describe('a service worker left running', () => {
  async function startWorker(): Promise<void> {
    mock.terminateWorker();
    vi.resetModules();
    await import('../../../src/background/index.js');
  }

  async function send(message: unknown): Promise<Record<string, unknown>> {
    return (await mock.sendMessage(message)) as Record<string, unknown>;
  }

  it('is left by this test, with a change not written yet and one torn down before it', async () => {
    await startWorker();
    await send({ type: 'CREATE_VAULT', password: 'a reasonably long master password' });
    await send({ type: 'CREATE_FOLDER', title: 'One' });
    // Abrupt, as Chrome does it: the first worker's write and its sync are still on their timers, and
    // nothing in the test reaches that worker any more.
    await startWorker();
    await send({ type: 'CREATE_FOLDER', title: 'Two' });
    const engine = await import('../../../src/sync/engine.js');
    void engine.syncNow();
  }, 30_000);

  it('never reaches this one', async () => {
    // Past the coalesced write (300 ms) and the toolbar's deferred icon (250 ms).
    await wait(400);
    expect(mock.storage.local.snapshot()).toEqual({});
    expect(mock.storage.sync.snapshot()).toEqual({});
    expect(mock.actionIcon()).toBeNull();
  });
});

describe('a browser', () => {
  it('is the one this test installed last', () => {
    expect(chrome).toBe(mock.chrome);
    const other = installChromeMock();
    expect(chrome).toBe(other.chrome);
  });

  it('is gone once it is uninstalled', () => {
    uninstallChromeMock();
    expect(typeof chrome).toBe('undefined');
  });
});
