/**
 * An add a lock overtook, on the Drive tier: nothing it does after that lock puts a Google Drive
 * access token back into `storage.session` (INV-7, ARCHITECTURE §5.5).
 *
 * The add holds the vault from its first step, and a lock with *Clear history on lock* on runs its
 * history cleanup (§12.2) on that same repository before closing it. So the add goes on sealing the
 * icon and the preview while the lock is under way, and the providers it builds for their uploads
 * take the session's lock check then — in the middle of the lock, not before it. The uploads reach
 * Drive after the lock has finished, and every request there asks for a token: one that the lock's
 * `clear()` took has to be asked for again, and must not be kept.
 *
 * Driven through the real router and the real lock hook, the way the popup and the keyboard
 * shortcut drive them.
 */

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { toBase64Url } from '../../src/crypto/codec.js';
import { PSL_ASSET } from '../../src/history/public-suffix.js';
import { readSettings, writeSettings } from '../../src/storage/local.js';
import { patchDriveRecord } from '../../src/sync/drive/record.js';
import { publicSuffixText } from '../helpers/psl.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../mocks/chrome.js';
import { DriveMock } from '../mocks/drive.js';

const PASSWORD = 'a reasonably long master password';
const PAGE = { id: 7, url: 'https://example.com/articles/one', title: 'One', active: true };

let mock: ChromeMock;
let drive: DriveMock;

async function send(message: unknown): Promise<Record<string, unknown>> {
  return (await mock.sendMessage(message)) as Record<string, unknown>;
}

interface StubbedGlobals {
  createImageBitmap?: unknown;
  OffscreenCanvas?: unknown;
}

beforeAll(() => {
  // A preview that decodes and re-encodes, so the add has something to seal and push.
  const globals = globalThis as StubbedGlobals;
  globals.createImageBitmap = () =>
    Promise.resolve({ width: 1200, height: 630, close: () => undefined });
  globals.OffscreenCanvas = class {
    constructor(
      readonly width: number,
      readonly height: number,
    ) {}
    getContext(): { drawImage: () => void } {
      return { drawImage: () => undefined };
    }
    convertToBlob(options: { type: string }): Promise<Blob> {
      return Promise.resolve(new Blob([new Uint8Array(3000)], { type: options.type }));
    }
  };
});

afterAll(() => {
  const globals = globalThis as StubbedGlobals;
  delete globals.createImageBitmap;
  delete globals.OffscreenCanvas;
});

beforeEach(async () => {
  mock = installChromeMock({ grantedPermissions: ['identity', 'history'] });
  drive = new DriveMock();
  // A build with an OAuth client: the Drive path refuses to ask for a token without one.
  const manifest = chrome.runtime.getManifest();
  vi.spyOn(chrome.runtime, 'getManifest').mockReturnValue({
    ...manifest,
    oauth2: { client_id: 'test-client', scopes: [] },
  });
  mock.terminateWorker();
  vi.resetModules();
  await import('../../src/background/index.js');
  expect(await send({ type: 'CREATE_VAULT', password: PASSWORD })).toEqual({ type: 'OK' });
  // Added before Drive is on, so the lock's cleanup has a domain to look for.
  await send({ type: 'ADD_URL', url: 'https://www.bbc.co.uk/news', title: 'News' });
  await writeSettings({ ...(await readSettings()), providerId: 'drive' });
  await patchDriveRecord({ email: 'someone@example.com' });
  await send({ type: 'SET_SETTINGS', settings: { clearHistoryOnLock: true } });
}, 30_000);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  uninstallChromeMock();
});

it('caches no Drive token for the uploads of an add a lock overtook', async () => {
  mock.openTabs.push(PAGE);
  mock.captureResult = {
    ogTitle: 'An article',
    imageUrl: 'https://cdn.example.com/card.png',
    src: 'og',
    contentType: 'image/png',
    image: toBase64Url(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])),
  };
  const psl = await publicSuffixText();

  // The lock begins once the add holds the vault: at the add's first look at the active tab.
  let lockSent = false;
  let lockAnswer!: (answer: Promise<unknown>) => void;
  const locked = new Promise<unknown>((resolve) => (lockAnswer = resolve));
  const tabs = chrome.tabs as unknown as { query: (query: unknown) => Promise<unknown> };
  const query = tabs.query.bind(tabs);
  vi.spyOn(tabs, 'query').mockImplementation(async (asked: unknown) => {
    if (!lockSent) {
      lockSent = true;
      lockAnswer(send({ type: 'LOCK' }));
      // Long enough for the lock to reach its history cleanup.
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return await query(asked);
  });

  // The lock's cleanup is held at its read of the suffix list until the add's first Drive request,
  // which then waits for the lock to finish — so the rest of the add's uploads come after it.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let cleaning = false;
  let reachedDrive = false;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/_favicon/')) return new Response(null, { status: 404 });
    if (url.endsWith(PSL_ASSET)) {
      cleaning = true;
      await gate;
      return new Response(psl, { status: 200 });
    }
    if (!reachedDrive) {
      reachedDrive = true;
      release();
      await locked;
    }
    return await drive.fetch(input, init);
  });

  const added = await send({ type: 'ADD_ACTIVE_TAB' });
  await locked;

  // The race happened as described: the lock was cleaning history when the add reached Drive.
  expect(cleaning).toBe(true);
  expect(reachedDrive).toBe(true);
  expect(added['type']).toBe('ADDED');
  expect(await send({ type: 'GET_STATE' })).toMatchObject({ locked: true });
  expect(mock.storage.session.snapshot()).toEqual({});
}, 30_000);
