/**
 * The offer to undo a replace keeps up with the undo it offers (ARCHITECTURE §11.1).
 *
 * The Import/Export screen asked whether there is an undo when it opened and after an import run from
 * it, and at no other time. Any later import ends the undo, so an import in another manager tab left
 * this one offering "the vault from before the last import" until it was pressed — and so did the
 * end of the undo's day on a screen left open. The screen now asks again on every `VAULT_CHANGED`,
 * and once more when the offer's time is up.
 *
 * Driven end to end — the real worker over `test/mocks/chrome.ts`, the real manager in jsdom —
 * because the defect is in the wiring between them, the way `repaint.test.ts` is. `io-undo.test.ts`
 * covers what the screen says when a gone offer is pressed anyway.
 */

// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  installChromeMock,
  uninstallChromeMock,
  type ChromeMock,
  type MockBookmarkNode,
} from '../../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';
const HOUR = 60 * 60 * 1000;

/** One bookmark on Chrome's bar, for the import another tab runs. */
const TREE: MockBookmarkNode[] = [
  {
    id: '0',
    title: '',
    children: [
      {
        id: '1',
        title: 'Bookmarks bar',
        children: [{ id: '10', title: 'Example', url: 'https://example.com/' }],
      },
    ],
  },
];

let mock: ChromeMock;
let seededLocal: Record<string, unknown>;
let seededSession: Record<string, unknown>;

async function startWorker(): Promise<void> {
  mock.terminateWorker();
  vi.resetModules();
  await import('../../../src/background/index.js');
}

async function send(message: unknown): Promise<Record<string, unknown>> {
  return (await mock.sendMessage(message)) as Record<string, unknown>;
}

/** Wait for the manager to catch up: its repaints are a few worker round trips away. */
async function until(done: () => boolean, what: string, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!done()) throw new Error(`timed out waiting for ${what}`);
}

/** Mount the real manager, the way `manager.ts` does once the vault is open. */
async function mount(): Promise<void> {
  document.body.replaceChildren();
  const root = document.createElement('div');
  const status = document.createElement('div');
  status.id = 'vm-status';
  document.body.append(root, status);
  const { mountManager } = await import('../../../src/manager/app.js');
  const { parseResponse } = await import('../../../src/shared/messages.js');
  const state = parseResponse(await send({ type: 'GET_STATE' }));
  if (state?.type !== 'STATE') throw new Error('no state');
  mountManager(root, state);
}

function button(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((found) => found.textContent === label);
}

/** A replace's undo, on offer until `expiresAt`. Only the note is read until it is pressed. */
async function offerUndo(expiresAt: number): Promise<void> {
  await chrome.storage.local.set({
    'vm.rollback': 'sealed-copy-not-read-here',
    'vm.rollbackMeta': { createdAt: expiresAt - 24 * HOUR, expiresAt },
  });
}

/** Mount the manager and open Import/Export, with its undo offer painted. */
async function openIo(): Promise<void> {
  await mount();
  await until(() => button('managerIoButton') !== undefined, 'the toolbar');
  button('managerIoButton')?.click();
  await until(() => button('ioUndoButton') !== undefined, 'the undo offer');
}

/* ------------------------------------------------------------------ harness */

beforeAll(async () => {
  mock = installChromeMock();
  await startWorker();
  await send({ type: 'CREATE_VAULT', password: PASSWORD });
  seededLocal = structuredClone(mock.storage.local.snapshot());
  seededSession = structuredClone(mock.storage.session.snapshot());
  mock.terminateWorker();
  uninstallChromeMock();
}, 60_000);

beforeEach(async () => {
  mock = installChromeMock({ grantedPermissions: ['bookmarks'] });
  mock.bookmarkRoots.splice(0, mock.bookmarkRoots.length, ...structuredClone(TREE));
  await mock.storage.local.set(structuredClone(seededLocal));
  await mock.storage.session.set(structuredClone(seededSession));
  await startWorker();
});

afterEach(async () => {
  // Drain before tearing down, as `repaint.test.ts` does: a coalesced write left in flight lands in
  // the next test's storage.
  const session = await import('../../../src/background/session.js');
  await (await session.currentRepository())?.flush();
  (await import('../../../src/sync/engine.js')).resetSync();
  document.body.replaceChildren();
  uninstallChromeMock();
});

afterAll(() => {
  uninstallChromeMock();
});

/* ------------------------------------------------------------------ the offer */

describe('the undo offer on an open Import/Export screen', () => {
  it('comes down when an import in another tab ends the undo', async () => {
    await offerUndo(Date.now() + 23 * HOUR);
    await openIo();

    // Another manager tab copies a bookmark in from Chrome: the undo is given up (§11.1).
    await expect(send({ type: 'IMPORT_NATIVE', ids: ['10'] })).resolves.toMatchObject({
      bookmarks: 1,
    });

    await until(() => button('ioUndoButton') === undefined, 'the offer to come down');
  }, 15_000);

  it('comes down when a copy from Chrome in another tab finds everything already there', async () => {
    // Nothing changes in the vault, and the undo is given up all the same: it offers the vault from
    // before the last import. The offer stayed until it was pressed, and the press refused.
    await send({ type: 'IMPORT_NATIVE', ids: ['10'] });
    await offerUndo(Date.now() + 23 * HOUR);
    await openIo();

    await expect(send({ type: 'IMPORT_NATIVE', ids: ['10'] })).resolves.toMatchObject({
      bookmarks: 0,
      folders: 0,
    });

    await until(() => button('ioUndoButton') === undefined, 'the offer to come down');
  }, 15_000);

  it('comes down when its time is up with the screen open', async () => {
    await offerUndo(Date.now() + 400);
    await openIo();

    // Nothing in the vault changes: only the clock tells the screen.
    await until(() => button('ioUndoButton') === undefined, 'the offer to come down', 4000);
  }, 15_000);

  it('stays, with the keyboard on it, through a change that leaves the undo alone', async () => {
    await offerUndo(Date.now() + 23 * HOUR);
    await openIo();
    const offer = button('ioUndoButton');
    offer?.focus();
    expect(document.activeElement).toBe(offer);

    // A bookmark saved from the toolbar menu: a `VAULT_CHANGED`, and the same answer about the undo.
    // Counted on the page's side; the mock is installed afresh for every test.
    let asked = 0;
    const runtime = chrome.runtime as unknown as { sendMessage: (m: unknown) => Promise<unknown> };
    const original = runtime.sendMessage.bind(runtime);
    runtime.sendMessage = async (message: unknown) => {
      if ((message as { type?: unknown }).type === 'GET_ROLLBACK') asked += 1;
      return await original(message);
    };
    await send({ type: 'ADD_URL', url: 'https://example.com/standup', title: 'Stand-up' });
    await until(() => asked > 0, 'the offer to be asked about again');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(button('ioUndoButton')).toBe(offer);
    expect(document.activeElement).toBe(offer);
  }, 15_000);
});
