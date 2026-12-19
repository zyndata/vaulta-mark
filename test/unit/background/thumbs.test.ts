/**
 * Capture where it meets the vault (PLAN §9 Phase 11), driven through the real router.
 *
 * The claim this file exists to hold down is the tier gate: **with `ChromeSyncProvider` and the
 * opt-in off, nothing is injected at all.** Asserting only that no thumbnail was stored would pass
 * against a build that injected into every page the user vaults and then threw the answer away —
 * which is a different product, and a worse one. So the assertion is on
 * `chrome.scripting.executeScript` itself.
 *
 * `createImageBitmap` and `OffscreenCanvas` do not exist in Node, so a minimal stand-in for both is
 * installed here. That keeps `thumbs/process.ts` real — the ladder, the never-upscale rule and the
 * byte cap all run — while the two platform calls answer with fixed sizes. The genuine article, on
 * genuine photographs, is `test/e2e/thumbs.spec.ts`.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { drainWorker } from '../../helpers/worker.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';
import { toBase64Url } from '../../../src/crypto/codec.js';
import { exportVault, serializeVmv } from '../../../src/io/export-encrypted.js';
import { parseResponse } from '../../../src/shared/messages.js';
import { LOCAL_KEYS } from '../../../src/storage/local.js';
import { CAPTURE_FILE, capturesThumbs } from '../../../src/background/thumbs.js';
import { ChromeSyncProvider } from '../../../src/sync/chrome-provider.js';
import { DriveSyncProvider } from '../../../src/sync/drive/provider.js';
import { LOCAL_CHANGE_DEBOUNCE_MS } from '../../../src/sync/engine.js';
import { DEFAULT_SETTINGS, capturesPreviews } from '../../../src/vault/types.js';

const PASSWORD = 'a reasonably long master password';
const PAGE = 'https://example.com/articles/one';

let mock: ChromeMock;

async function startWorker(): Promise<void> {
  mock.terminateWorker();
  vi.resetModules();
  await import('../../../src/background/index.js');
}

/**
 * Send through the real router, and check the answer would survive the page's half of the wire.
 *
 * Reading the worker's reply straight off the mock is how `LOOKUP_ACTIVE_TAB` passed here for
 * several releases while the popup it exists for turned every answer into ERROR/UNKNOWN.
 */
async function send(message: unknown): Promise<Record<string, unknown>> {
  const raw = await mock.sendMessage(message);
  expect(parseResponse(raw), `unparseable answer to ${JSON.stringify(message)}`).not.toBeNull();
  return raw as Record<string, unknown>;
}

/** The active tab, as `activeTab` makes it readable. */
function openPage(url = PAGE): void {
  mock.openTabs.length = 0;
  mock.openTabs.push({ id: 7, url, title: 'One', active: true });
}

/** A `CaptureResult`, as the page hands one back through `executeScript`. */
function captured(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ogTitle: 'An article',
    ogDescription: 'About something',
    imageUrl: 'https://cdn.example.com/card.png',
    src: 'og',
    contentType: 'image/png',
    image: toBase64Url(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])),
    ...overrides,
  };
}

/** Every row in the manager's view, by id. */
async function rows(): Promise<Record<string, Record<string, unknown>>> {
  const view = await send({ type: 'LIST_VIEW' });
  const out: Record<string, Record<string, unknown>> = {};
  for (const row of view['items'] as Record<string, unknown>[]) out[row['id'] as string] = row;
  return out;
}

/** The one bookmark in the vault. */
async function onlyRow(): Promise<Record<string, unknown>> {
  const all = Object.values(await rows());
  expect(all).toHaveLength(1);
  return all[0]!;
}

/**
 * Whether a *picture* was stored for the only item, asked of the worker rather than of the row.
 *
 * The row's `hasPreview` stopped answering this question when the card grew text: a page whose
 * image was refused still publishes `og:title`, so the row correctly offers a card and the picture
 * is still absent. These are two different facts and the refusal tests are about the second.
 */
async function storedPicture(): Promise<boolean> {
  const id = (await onlyRow())['id'] as string;
  const thumb = await send({ type: 'GET_THUMB', id });
  return thumb['state'] === 'ready' && thumb['image'] !== null;
}

/* ------------------------------------------------------------------ the platform stand-in */

interface StubbedGlobals {
  createImageBitmap?: unknown;
  OffscreenCanvas?: unknown;
}

/** What the fake decoder reports, so a test can drive the never-upscale and bomb paths. */
let bitmapSize = { width: 1200, height: 630 };
/** How many bytes the fake encoder produces, so a test can drive the byte cap. */
let encodedBytes = 3_000;

beforeAll(() => {
  const globals = globalThis as StubbedGlobals;
  globals.createImageBitmap = () =>
    Promise.resolve({ ...bitmapSize, close: () => undefined });
  globals.OffscreenCanvas = class {
    constructor(
      readonly width: number,
      readonly height: number,
    ) {}
    getContext(): { drawImage: () => void } {
      return { drawImage: () => undefined };
    }
    convertToBlob(options: { type: string }): Promise<Blob> {
      return Promise.resolve(new Blob([new Uint8Array(encodedBytes)], { type: options.type }));
    }
  };
});

afterAll(() => {
  const globals = globalThis as StubbedGlobals;
  delete globals.createImageBitmap;
  delete globals.OffscreenCanvas;
  uninstallChromeMock();
});

beforeEach(async () => {
  bitmapSize = { width: 1200, height: 630 };
  encodedBytes = 3_000;
  uninstallChromeMock();
  mock = installChromeMock();
  await startWorker();
  await send({ type: 'CREATE_VAULT', password: PASSWORD });
  openPage();
});

afterEach(async () => {
  // Drained before the browser goes (`helpers/worker.ts`). Every add here leaves a sync due in 3 s,
  // and every start a probe, and both came due tests later, through the global `chrome` — which by
  // then was a later test's. They pushed their own vault into its Chrome sync and wrote their sync
  // record over its own, which is what failed "what a refresh tells the rest of the extension".
  await drainWorker();
  uninstallChromeMock();
});

/* ------------------------------------------------------------------ the tier gate */

describe('tier gating (ARCHITECTURE §14.4)', () => {
  it('injects nothing on the Chrome tier with the opt-in off', async () => {
    mock.captureResult = captured();
    const response = await send({ type: 'ADD_ACTIVE_TAB' });

    expect(response['status']).toBe('added');
    expect(mock.injections).toEqual([]);
    expect((await onlyRow())['hasPreview']).toBe(false);
  });

  it('offers the opt-in on the first add, and only then', async () => {
    const first = await send({ type: 'ADD_ACTIVE_TAB' });
    expect(first['offerThumbnails']).toBe(true);

    await send({ type: 'SET_SETTINGS', settings: { thumbnailsOffered: true } });
    openPage('https://example.com/articles/two');
    const second = await send({ type: 'ADD_ACTIVE_TAB' });
    expect(second['offerThumbnails']).toBeUndefined();
  });

  it('does not offer when the answer was already yes', async () => {
    await send({
      type: 'SET_SETTINGS',
      settings: { thumbnailsOffered: true, localThumbnails: true },
    });
    const response = await send({ type: 'ADD_ACTIVE_TAB' });
    expect(response['offerThumbnails']).toBeUndefined();
  });

  it('never offers on an add that had no window to ask in', async () => {
    // The context menu and the keyboard shortcut report on the badge, which cannot carry a question.
    const response = await send({ type: 'ADD_URL', url: 'https://example.com/three' });
    expect(response['offerThumbnails']).toBeUndefined();
    expect(mock.injections).toEqual([]);
  });

  it('captures once the opt-in is on', async () => {
    await send({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });

    expect(mock.injections).toEqual([
      { tabId: 7, files: [CAPTURE_FILE], hasFunc: false },
      { tabId: 7, hasFunc: true },
    ]);
    expect((await onlyRow())['hasPreview']).toBe(true);
  });

  /*
   * The pages cannot ask a provider, so they decide from settings whether to offer a refresh at
   * all, and a page that offers one the worker will turn away is the button that did nothing and
   * then blamed the page. The two rules are held together here, against the real backends.
   */
  it.each([
    { providerId: 'chrome', localThumbnails: false },
    { providerId: 'chrome', localThumbnails: true },
    { providerId: 'drive', localThumbnails: false },
    { providerId: 'drive', localThumbnails: true },
  ] as const)(
    'the pages and the worker agree on whether $providerId captures (opt-in $localThumbnails)',
    ({ providerId, localThumbnails }) => {
      const settings = { ...DEFAULT_SETTINGS, providerId, localThumbnails };
      const provider = providerId === 'drive' ? new DriveSyncProvider() : new ChromeSyncProvider();
      expect(capturesPreviews(settings)).toBe(capturesThumbs(settings, provider));
    },
  );
});

/* ------------------------------------------------------------------ the pipeline */

describe('capturing', () => {
  beforeEach(async () => {
    await send({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
  });

  it('stores the picture encrypted, under the item id', async () => {
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    const stored = await chrome.storage.local.get(`${LOCAL_KEYS.thumbPrefix}${id}`);
    const value = stored[`${LOCAL_KEYS.thumbPrefix}${id}`];
    expect(typeof value).toBe('string');
    // The envelope's version byte in base64url; a stored PNG would begin `iVBOR`.
    expect(value as string).not.toMatch(/^iVBOR/u);
  });

  // A destroy landing while the picture is being stored (ARCHITECTURE §5.1). The capture's cipher
  // outlives the lock the destroy makes, and what it went on to write came back after the erase.
  it('leaves nothing of a picture being stored when the vault is destroyed', async () => {
    mock.captureResult = captured();
    const area = mock.storage.local as unknown as Record<string, (keys: unknown) => Promise<unknown>>;
    const get = area['get']!;
    let arrive: () => void = () => undefined;
    let release: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The picture's LRU entry is read after the sealed bytes are written, and written after that.
    area['get'] = async (keys: unknown): Promise<unknown> => {
      if (keys === LOCAL_KEYS.thumbsLru) {
        area['get'] = get;
        arrive();
        await held;
      }
      return await get(keys);
    };

    const adding = send({ type: 'ADD_ACTIVE_TAB' });
    await reached;
    expect(await send({ type: 'DESTROY_VAULT', deleteRemote: false })).toEqual({
      type: 'DESTROYED',
      remoteRemoved: null,
    });
    release();
    await adding;

    const left = Object.keys(mock.storage.local.snapshot()).filter((key) => key.startsWith('vm.'));
    expect(left).toEqual([]);
    expect(await send({ type: 'GET_STATE' })).toMatchObject({ exists: false });
  });

  it('records the dimensions the processor produced, not the ones the page had', async () => {
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    const thumb = await send({ type: 'GET_THUMB', id });
    expect(thumb).toMatchObject({ type: 'THUMB', state: 'ready' });
    // 1200 × 630 fitted into a 320 px box.
    expect(thumb['width']).toBe(320);
    expect(thumb['height']).toBe(168);
    expect(typeof thumb['image']).toBe('string');
  });

  it('keeps the card’s text even when there is no picture, and offers it', async () => {
    /*
     * The case the text was captured for, and the one this test used to assert the *opposite* of:
     * `og` was stored and nothing read it, so the row reported no preview and the words were
     * unreachable. Most of the web has no `og:image`; a great deal of it has a title and a summary.
     */
    mock.captureResult = captured({ image: undefined, imageUrl: undefined, reason: 'no-image' });
    await send({ type: 'ADD_ACTIVE_TAB' });

    const row = await onlyRow();
    expect(row['hasPreview']).toBe(true);
    expect(await storedPicture()).toBe(false);

    const thumb = await send({ type: 'GET_THUMB', id: row['id'] as string });
    expect(thumb).toMatchObject({
      state: 'none',
      image: null,
      ogTitle: 'An article',
      ogDescription: 'About something',
    });
  });

  it('refuses a picture on a private address, and stores nothing', async () => {
    mock.captureResult = captured({ imageUrl: 'https://169.254.169.254/latest/meta-data' });
    await send({ type: 'ADD_ACTIVE_TAB' });
    expect(await storedPicture()).toBe(false);
  });

  it('refuses an SVG', async () => {
    mock.captureResult = captured({ contentType: 'image/svg+xml' });
    await send({ type: 'ADD_ACTIVE_TAB' });
    expect(await storedPicture()).toBe(false);
  });

  it('refuses a decompression bomb', async () => {
    bitmapSize = { width: 20_000, height: 20_000 };
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    expect(await storedPicture()).toBe(false);
  });

  it('gives up rather than storing something past the byte cap', async () => {
    encodedBytes = 500_000;
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    expect(await storedPicture()).toBe(false);
  });

  it('survives a page that will not let us inject at all', async () => {
    mock.injectionFails = true;
    const response = await send({ type: 'ADD_ACTIVE_TAB' });
    expect(response['status']).toBe('added');
    // Nothing was read from the page at all, so there is no picture *and* no words — the one case
    // where the row genuinely has no card to offer.
    expect((await onlyRow())['hasPreview']).toBe(false);
  });

  it('survives a page whose hook answered with nonsense', async () => {
    mock.captureResult = 42;
    const response = await send({ type: 'ADD_ACTIVE_TAB' });
    expect(response['status']).toBe('added');
    expect((await onlyRow())['hasPreview']).toBe(false);
  });

  /**
   * Let the add read the tab, then change what is in front before the capture runs — which is what
   * a keyboard-shortcut add followed by Ctrl+Tab, or a popup closed by a click elsewhere, does.
   */
  function afterTheAddReadsTheTab(then: () => void): void {
    // Swapped by hand rather than through `vi.spyOn`: `tabs.query` also has a callback overload,
    // and that is the one the spy's types pick.
    type Query = (info: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>;
    const tabs = chrome.tabs as unknown as { query: Query };
    const original = tabs.query;
    tabs.query = async (info) => {
      tabs.query = original;
      const answer = await original(info);
      then();
      return answer;
    };
  }

  it('captures from the tab that was added, not from whichever tab is in front by then', async () => {
    mock.captureResult = captured();
    afterTheAddReadsTheTab(() => {
      mock.openTabs.splice(
        0,
        mock.openTabs.length,
        { id: 7, url: PAGE, title: 'One', active: false },
        { id: 8, url: 'https://elsewhere.example/', title: 'Elsewhere', active: true },
      );
    });
    await send({ type: 'ADD_ACTIVE_TAB' });

    expect(mock.injections.map((injection) => injection.tabId)).toEqual([7, 7]);
    expect(await storedPicture()).toBe(true);
  });

  it('captures nothing once the added tab has moved on to another page', async () => {
    mock.captureResult = captured();
    afterTheAddReadsTheTab(() => {
      mock.openTabs.splice(0, mock.openTabs.length, {
        id: 7,
        url: 'https://example.com/articles/two',
        title: 'Two',
        active: true,
      });
    });
    const response = await send({ type: 'ADD_ACTIVE_TAB' });

    expect(response['status']).toBe('added');
    // The page in that tab now is not the bookmark's, and its picture must not become this one's.
    expect(mock.injections).toEqual([]);
    expect((await onlyRow())['hasPreview']).toBe(false);
  });

  it('does not re-capture when the same page is added again', async () => {
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    mock.injections.length = 0;

    const again = await send({ type: 'ADD_ACTIVE_TAB' });
    expect(again['status']).toBe('duplicate');
    expect(mock.injections).toEqual([]);
  });
});

/* ------------------------------------------------------------------ reading and refreshing */

describe('reading a preview', () => {
  it('answers `none` for an item that never had one', async () => {
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;
    expect(await send({ type: 'GET_THUMB', id })).toMatchObject({
      type: 'THUMB',
      state: 'none',
      image: null,
    });
  });

  it('answers `remote` when the item claims one and the bytes are gone', async () => {
    await send({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    // Evicted, or authored on a machine this one cannot reach.
    await chrome.storage.local.remove(`${LOCAL_KEYS.thumbPrefix}${id}`);
    const thumb = await send({ type: 'GET_THUMB', id });
    expect(thumb).toMatchObject({ state: 'remote', image: null });
    // The shape survives, so the row reserves the right box and does not jump.
    expect(thumb['width']).toBe(320);
  });

  it('refuses to read a preview while the vault is locked', async () => {
    await send({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    await send({ type: 'LOCK' });
    expect(await send({ type: 'GET_THUMB', id })).toEqual({
      type: 'ERROR',
      code: 'VAULT_LOCKED',
    });
  });
});

describe('refreshing a preview', () => {
  beforeEach(async () => {
    await send({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
  });

  it('re-captures when the active tab is the item’s own page', async () => {
    mock.captureResult = captured({ image: undefined, imageUrl: undefined, reason: 'no-image' });
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;
    // No picture to begin with — the row already offers a card, because the words arrived.
    expect(await storedPicture()).toBe(false);
    expect((await onlyRow())['hasPreview']).toBe(true);

    mock.captureResult = captured();
    const refreshed = await send({ type: 'REFRESH_THUMB', id });
    expect(refreshed).toMatchObject({ type: 'THUMB', state: 'ready', capture: 'stored' });
    expect(await storedPicture()).toBe(true);
  });

  it('refuses to capture from whatever page happens to be in front', async () => {
    mock.captureResult = captured({ image: undefined, imageUrl: undefined, reason: 'no-image' });
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    openPage('https://somewhere-else.example/');
    mock.injections.length = 0;
    mock.captureResult = captured();

    const refreshed = await send({ type: 'REFRESH_THUMB', id });
    // Not the page, so not read — and the answer says that, rather than blaming the page.
    expect(refreshed).toMatchObject({ state: 'none', capture: 'unread' });
    expect(mock.injections).toEqual([]);
  });

  it('ignores a fragment when it compares the two addresses', async () => {
    mock.captureResult = captured({ image: undefined, imageUrl: undefined, reason: 'no-image' });
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    openPage(`${PAGE}#section-3`);
    mock.captureResult = captured();
    expect(await send({ type: 'REFRESH_THUMB', id })).toMatchObject({ state: 'ready' });
  });

  it('does not take another route of a web app for the saved one', async () => {
    // `#/…` names a page of a single-page app (§3.5.1): the tab has moved to another page.
    openPage('https://app.example/#/inbox');
    mock.captureResult = captured({ image: undefined, imageUrl: undefined, reason: 'no-image' });
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    openPage('https://app.example/#/settings');
    mock.injections.length = 0;
    mock.captureResult = captured();
    expect(await send({ type: 'REFRESH_THUMB', id })).toMatchObject({ state: 'none', capture: 'unread' });
    expect(mock.injections).toEqual([]);
  });

  it('recognises the page it saved without its tracking parameters', async () => {
    // Saved from `?utm_source=…&q=a%20b`, stored as `?q=a%20b` — tracking parameters stripped (on
    // by default). The popup offers the refresh because `lookupActiveTab` matches by the duplicate
    // key; the refresh itself compared raw `href`s and quietly did nothing.
    const tracked = `${PAGE}?utm_source=newsletter&q=a%20b`;
    openPage(tracked);
    mock.captureResult = captured({ image: undefined, imageUrl: undefined, reason: 'no-image' });
    await send({ type: 'ADD_ACTIVE_TAB' });
    const row = await onlyRow();
    expect(row['url']).toBe(`${PAGE}?q=a%20b`);

    mock.captureResult = captured();
    expect(await send({ type: 'REFRESH_THUMB', id: row['id'] as string })).toMatchObject({
      state: 'ready',
    });
  });

  it('recognises a page whose query the strip of 1.2.3 re-serialised', async () => {
    // Up to 1.2.3 the strip form-encoded the rest of the query as well, so a bookmark saved then
    // from `?utm_source=…&q=a%20b` is stored as `?q=a+b`, and stays that way.
    const session = await import('../../../src/background/session.js');
    const repo = await session.currentRepository();
    const [item] = await repo!.apply([
      { kind: 'add', input: { type: 'bookmark', url: `${PAGE}?q=a+b`, title: 'One' } },
    ]);
    await repo!.flush();
    openPage(`${PAGE}?utm_source=newsletter&q=a%20b`);

    mock.captureResult = captured();
    expect(await send({ type: 'REFRESH_THUMB', id: item!.id })).toMatchObject({ state: 'ready' });
  });

  /*
   * A refresh replaces. Reported as "Refresh preview does nothing": the page behind the bookmark
   * had changed, the new one published no card, and the old card stayed on screen underneath a
   * notice saying the page offered no picture — which reads as the button being broken.
   */
  it('clears a picture the page no longer offers', async () => {
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;
    expect(await storedPicture()).toBe(true);

    mock.captureResult = captured({ image: undefined, imageUrl: undefined, reason: 'no-image' });
    expect(await send({ type: 'REFRESH_THUMB', id })).toMatchObject({
      state: 'none',
      image: null,
      capture: 'none',
    });
    // The bytes go with the record, or the cache keeps a picture nothing can still ask for.
    expect(await chrome.storage.local.get(`${LOCAL_KEYS.thumbPrefix}${id}`)).toEqual({});
  });

  it('clears the words when the page has stopped publishing them', async () => {
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    mock.captureResult = captured({
      ogTitle: undefined,
      ogDescription: undefined,
      image: undefined,
      imageUrl: undefined,
      reason: 'no-image',
    });
    expect(await send({ type: 'REFRESH_THUMB', id })).toMatchObject({
      state: 'none',
      ogTitle: null,
      ogDescription: null,
    });
    // Nothing is left to expand, so the row stops offering an eye.
    expect((await onlyRow())['hasPreview']).toBe(false);
  });

  it('keeps the preview when the injection never ran', async () => {
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    // A restricted page, or an `activeTab` grant that was not there. Nothing was read, so nothing
    // is known — and a refresh that could not look must not throw away what it could not check.
    mock.injectionFails = true;
    expect(await send({ type: 'REFRESH_THUMB', id })).toMatchObject({
      state: 'ready',
      capture: 'unread',
    });
    expect(await storedPicture()).toBe(true);
  });

  /*
   * What the capture came to travels with the answer, because the popup's one sentence for every
   * outcome that was not a new picture — "This page offered no preview picture." — was false for
   * most of them: a page whose picture could not be fetched *had* offered one (§14.5).
   *
   * Everything in this table came out of somebody's page, so it is a hostile-input table as much as
   * a vocabulary one: a hook that lies about its own fields must still get an honest answer.
   */
  it.each([
    ['a fetch the page could not make', { image: undefined, contentType: undefined, reason: 'blocked' }, 'blocked'],
    ['a picture past 5 MB, abandoned in the page', { image: undefined, contentType: undefined, reason: 'too-large' }, 'refused'],
    ['an SVG', { contentType: 'image/svg+xml' }, 'refused'],
    ['a picture on a private address', { imageUrl: 'https://169.254.169.254/latest/meta-data' }, 'refused'],
    ['a picture over plain http', { imageUrl: 'http://cdn.example.com/card.png' }, 'refused'],
    ['an HTML page served as the picture', { contentType: 'text/html' }, 'refused'],
    ['no bytes and no reason at all', { image: undefined, contentType: undefined }, 'refused'],
    ['a reason this build has never heard of', { image: undefined, reason: 'gremlins' }, 'refused'],
    ['bytes with no address they came from', { imageUrl: undefined }, 'none'],
  ] as const)('answers what became of %s', async (_label, overrides, capture) => {
    mock.captureResult = captured({ image: undefined, imageUrl: undefined, reason: 'no-image' });
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    mock.captureResult = captured(overrides);
    expect(await send({ type: 'REFRESH_THUMB', id })).toMatchObject({ capture });
  });

  /*
   * A page that still declares its picture, where this refresh could not get it or keep it, has not
   * said the picture is gone. It took the record, the bytes and the Drive copy with it, and then
   * told the user the page offered no picture (§14.5).
   */
  it.each([
    ['the fetch failed in the page', { image: undefined, contentType: undefined, reason: 'blocked' }],
    ['it grew past 5 MB', { image: undefined, contentType: undefined, reason: 'too-large' }],
    ['it is an SVG now', { contentType: 'image/svg+xml' }],
    ['it moved to a private address', { imageUrl: 'https://10.0.0.7/card.png' }],
    ['it is no longer an image', { contentType: 'text/html' }],
  ] as const)('keeps the stored picture when %s', async (_label, overrides) => {
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;
    const key = `${LOCAL_KEYS.thumbPrefix}${id}`;
    const before = await chrome.storage.local.get(key);

    mock.captureResult = captured(overrides);
    const answer = await send({ type: 'REFRESH_THUMB', id });

    expect(answer).toMatchObject({ state: 'ready', width: 320, height: 168 });
    expect(answer['capture']).not.toBe('none');
    expect(await chrome.storage.local.get(key)).toEqual(before);
    expect((await onlyRow())['hasPreview']).toBe(true);
  });

  it('keeps the stored picture when it will not fit the byte cap, too', async () => {
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    encodedBytes = 500_000;
    expect(await send({ type: 'REFRESH_THUMB', id })).toMatchObject({
      state: 'ready',
      capture: 'refused',
    });
    expect(await storedPicture()).toBe(true);
  });

  it('writes down the page’s new words while it keeps a picture it could not replace', async () => {
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    mock.captureResult = captured({
      ogTitle: 'A retitled article',
      image: undefined,
      contentType: undefined,
      reason: 'blocked',
    });
    expect(await send({ type: 'REFRESH_THUMB', id })).toMatchObject({
      state: 'ready',
      ogTitle: 'A retitled article',
      capture: 'blocked',
    });
  });

  it('answers `refused` for a picture that will not fit the byte cap', async () => {
    mock.captureResult = captured({ image: undefined, imageUrl: undefined, reason: 'no-image' });
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    encodedBytes = 500_000;
    mock.captureResult = captured();
    expect(await send({ type: 'REFRESH_THUMB', id })).toMatchObject({ capture: 'refused' });
  });

  it('says the tier keeps no pictures when the opt-in was turned off after the popup drew', async () => {
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;
    await send({ type: 'SET_SETTINGS', settings: { localThumbnails: false } });
    mock.injections.length = 0;

    expect(await send({ type: 'REFRESH_THUMB', id })).toMatchObject({ capture: 'off' });
    expect(mock.injections).toEqual([]);
  });

  /*
   * A popup whose notice outlived the delete of the row under it sent exactly this, and was
   * answered as if the bookmark were there: the page was read, the picture sealed into the cache
   * under the deleted id — the vault itself refuses to edit a tombstone, so the record that would
   * have pointed at it was never written — and the reply said the page offered no picture. Refused
   * the way `OPEN_ITEM` refuses a deleted bookmark, for the same reason: what the button was about
   * is gone.
   */
  it('refuses to refresh a bookmark that has been deleted, before reading the page', async () => {
    mock.captureResult = captured({
      ogTitle: undefined,
      ogDescription: undefined,
      image: undefined,
      imageUrl: undefined,
      reason: 'no-image',
    });
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;
    await send({ type: 'DELETE_ITEMS', ids: [id] });

    mock.injections.length = 0;
    mock.captureResult = captured({ ogTitle: undefined, ogDescription: undefined });
    const answer = await send({ type: 'REFRESH_THUMB', id });
    expect(mock.injections).toEqual([]);
    expect(await chrome.storage.local.get(`${LOCAL_KEYS.thumbPrefix}${id}`)).toEqual({});
    expect(answer).toEqual({ type: 'ERROR', code: 'ITEM_NOT_FOUND' });

    // Undone, it is the bookmark it was when it was deleted.
    await send({ type: 'RESTORE_ITEMS', ids: [id] });
    expect(await storedPicture()).toBe(false);
  });

  it('refuses to refresh a bookmark the vault has never held', async () => {
    mock.injections.length = 0;
    mock.captureResult = captured();
    expect(await send({ type: 'REFRESH_THUMB', id: 'not-an-item' })).toEqual({
      type: 'ERROR',
      code: 'ITEM_NOT_FOUND',
    });
    expect(mock.injections).toEqual([]);
  });
});

/*
 * A refresh that wrote something is an edit like any other: open pages are told, and a sync is
 * scheduled. Only a new picture used to count, so a refresh that cleared the picture or changed
 * only the words left an open manager showing an eye for a card that was gone, and reached the
 * other devices only with the next unrelated sync (§14.5).
 */
describe('what a refresh tells the rest of the extension', () => {
  beforeEach(async () => {
    await send({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
  });

  /** The vault's revision, and the one the last sync pushed. Equal once a sync has caught up. */
  async function revisions(): Promise<{ vault: number; synced: number | null }> {
    const stored = await chrome.storage.local.get([LOCAL_KEYS.meta, LOCAL_KEYS.baseMeta]);
    const meta = stored[LOCAL_KEYS.meta] as { vaultRev: number };
    const base = stored[LOCAL_KEYS.baseMeta] as { lastSyncedRev: number } | undefined;
    return { vault: meta.vaultRev, synced: base?.lastSyncedRev ?? null };
  }

  async function caughtUp(): Promise<number> {
    let rev = -1;
    await vi.waitFor(async () => {
      const now = await revisions();
      expect(now.synced).toBe(now.vault);
      rev = now.vault;
    });
    return rev;
  }

  function words(ogTitle: string): Record<string, unknown> {
    return captured({ ogTitle, image: undefined, imageUrl: undefined, reason: 'no-image' });
  }

  /** Add the page and let the sync the add asked for finish, on a clock the test holds. */
  async function addAndSettle(first: Record<string, unknown>): Promise<string> {
    mock.captureResult = first;
    await send({ type: 'ADD_ACTIVE_TAB' });
    await vi.advanceTimersByTimeAsync(LOCAL_CHANGE_DEBOUNCE_MS);
    await caughtUp();
    return (await onlyRow())['id'] as string;
  }

  function vaultChanges(observed: readonly unknown[]): number {
    return observed.filter((m) => (m as { type?: string }).type === 'VAULT_CHANGED').length;
  }

  it.each([
    ['clears the picture', captured(), words('An article')],
    ['changes only the words', words('Before'), words('After')],
  ])('tells open pages, and syncs, when it %s', async (_label, first, second) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const id = await addAndSettle(first);
      const observed = mock.observeMessages();

      mock.captureResult = second;
      const answer = await send({ type: 'REFRESH_THUMB', id });

      // The worker's own bookkeeping stays in the worker.
      expect(answer).not.toHaveProperty('wrote');
      expect(vaultChanges(observed)).toBe(1);
      const written = (await revisions()).vault;
      await vi.advanceTimersByTimeAsync(LOCAL_CHANGE_DEBOUNCE_MS);
      expect(await caughtUp()).toBe(written);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells nobody, and costs no revision, when the page says what it said before', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const id = await addAndSettle(words('The same'));
      const before = await revisions();
      const observed = mock.observeMessages();

      mock.captureResult = words('The same');
      await send({ type: 'REFRESH_THUMB', id });

      expect(vaultChanges(observed)).toBe(0);
      expect(await revisions()).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });
});

/* ------------------------------------------------------------------ what the popup is looking at */

/*
 * The popup offers *Refresh preview* on open rather than only after an add reports a duplicate.
 * Reported twice as "refresh preview does nothing": the manager opens the page and can do no more
 * (§14.5), and the instruction it left behind began with "press Add this page" — which is not what
 * anyone reads when they are trying to refresh something.
 */
describe('recognising the page in front of the popup', () => {
  it('answers with the item when this page is already vaulted', async () => {
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    const looked = await send({ type: 'LOOKUP_ACTIVE_TAB' });
    expect(looked).toMatchObject({ type: 'ACTIVE_TAB' });
    expect((looked['item'] as Record<string, unknown>)['id']).toBe(id);
    // A lookup is a read: nothing is vaulted and nothing is injected by opening a popup.
    expect(Object.keys(await rows())).toHaveLength(1);
    expect(mock.injections).toEqual([]);
  });

  it('answers `null` for a page that is not vaulted, and for one that cannot be', async () => {
    await send({ type: 'ADD_ACTIVE_TAB' });
    mock.injections.length = 0;

    openPage('https://example.com/somewhere-else');
    expect(await send({ type: 'LOOKUP_ACTIVE_TAB' })).toMatchObject({ item: null });

    // A refusal is not an error here: opening the popup on the settings page asked nothing.
    openPage('chrome://settings/');
    expect(await send({ type: 'LOOKUP_ACTIVE_TAB' })).toMatchObject({ type: 'ACTIVE_TAB', item: null });

    mock.openTabs.length = 0;
    expect(await send({ type: 'LOOKUP_ACTIVE_TAB' })).toMatchObject({ type: 'ACTIVE_TAB', item: null });
    expect(mock.injections).toEqual([]);
  });

  /*
   * A route — `#/…`, `#!…` — names a page of a single-page app, and a plain anchor a place on one
   * page (§3.5.1). Asked by the popup on open, by the toolbar and the shortcut (`ADD_ACTIVE_TAB`) and
   * by the context menu (`ADD_URL`): one key behind all of them.
   */
  it('tells two routes of one web app apart, and an anchor from neither', async () => {
    openPage('https://app.example/#/inbox');
    expect(await send({ type: 'ADD_ACTIVE_TAB' })).toMatchObject({ status: 'added' });

    openPage('https://app.example/#/settings');
    expect(await send({ type: 'LOOKUP_ACTIVE_TAB' })).toMatchObject({ type: 'ACTIVE_TAB', item: null });
    expect(await send({ type: 'ADD_ACTIVE_TAB' })).toMatchObject({ status: 'added' });
    expect(await send({ type: 'ADD_URL', url: 'https://app.example/#!/reports' })).toMatchObject({
      status: 'added',
    });
    expect(Object.keys(await rows())).toHaveLength(3);

    openPage('https://app.example/#/inbox');
    const inbox = await send({ type: 'LOOKUP_ACTIVE_TAB' });
    expect((inbox['item'] as Record<string, unknown>)['url']).toBe('https://app.example/#/inbox');

    // The app's own root, and its empty route, are neither of them.
    openPage('https://app.example/#/');
    expect(await send({ type: 'LOOKUP_ACTIVE_TAB' })).toMatchObject({ item: null });

    // A plain anchor is a place on a saved page.
    openPage(PAGE);
    await send({ type: 'ADD_ACTIVE_TAB' });
    openPage(`${PAGE}#comments`);
    const anchored = await send({ type: 'LOOKUP_ACTIVE_TAB' });
    expect((anchored['item'] as Record<string, unknown>)['url']).toBe(PAGE);
    expect(await send({ type: 'ADD_ACTIVE_TAB' })).toMatchObject({ status: 'duplicate' });
    expect(await send({ type: 'ADD_URL', url: `${PAGE}#install` })).toMatchObject({ status: 'duplicate' });
    expect(Object.keys(await rows())).toHaveLength(4);
  });

  /*
   * A bookmark whose address is longer than the add limit — saved before there was one, restored,
   * or synced — is still a saved page. The limit is on what goes *in* (§3.5); asking whether a page
   * is there already stores nothing, and the popup is the only place its preview can be refreshed.
   */
  describe('a page saved with an address longer than the add limit', () => {
    const LONG = `https://grafana.example.com/d/abc?${'var-host=a&'.repeat(300)}from=now-1h`;

    async function seedLong(): Promise<string> {
      const session = await import('../../../src/background/session.js');
      const repo = await session.currentRepository();
      const [item] = await repo!.apply([
        { kind: 'add', input: { type: 'bookmark', url: LONG, title: 'Dashboard' } },
      ]);
      await repo!.flush();
      openPage(LONG);
      return item!.id;
    }

    it('is recognised in front of the popup', async () => {
      const id = await seedLong();
      expect(LONG.length).toBeGreaterThan(2_048);
      expect(await send({ type: 'LOOKUP_ACTIVE_TAB' })).toMatchObject({ type: 'ACTIVE_TAB', item: { id } });
    });

    it('is answered as already saved by every add, rather than as too long', async () => {
      const id = await seedLong();
      expect(await send({ type: 'ADD_ACTIVE_TAB' })).toMatchObject({
        type: 'ADDED',
        status: 'duplicate',
        item: { id },
      });
      expect(await send({ type: 'ADD_URL', url: `${LONG}#top` })).toMatchObject({
        type: 'ADDED',
        status: 'duplicate',
        item: { id },
      });
      expect(Object.keys(await rows())).toHaveLength(1);
    });

    it('still refuses a long address that is not saved', async () => {
      await seedLong();
      openPage(`${LONG}&to=now`);
      expect(await send({ type: 'LOOKUP_ACTIVE_TAB' })).toMatchObject({ type: 'ACTIVE_TAB', item: null });
      expect(await send({ type: 'ADD_ACTIVE_TAB' })).toEqual({ type: 'ERROR', code: 'URL_TOO_LONG' });
      expect(Object.keys(await rows())).toHaveLength(1);
    });
  });

  it('refuses the lookup while the vault is locked', async () => {
    await send({ type: 'ADD_ACTIVE_TAB' });
    await send({ type: 'LOCK' });
    expect(await send({ type: 'LOOKUP_ACTIVE_TAB' })).toMatchObject({
      type: 'ERROR',
      code: 'VAULT_LOCKED',
    });
  });
});

/* ------------------------------------------------------------------ a bookmark that moves */

describe('editing the address', () => {
  beforeEach(async () => {
    await send({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
  });

  it('drops the preview that described the page that used to be there', async () => {
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;
    expect(await storedPicture()).toBe(true);

    await send({
      type: 'UPDATE_ITEM',
      id,
      patch: { title: 'One', url: 'https://example.com/articles/two' },
    });

    expect(await send({ type: 'GET_THUMB', id })).toMatchObject({
      state: 'none',
      image: null,
      ogTitle: null,
      ogDescription: null,
    });
    expect(await chrome.storage.local.get(`${LOCAL_KEYS.thumbPrefix}${id}`)).toEqual({});
    expect((await onlyRow())['hasPreview']).toBe(false);
  });

  it('keeps the preview when the address did not actually change', async () => {
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;

    // A retitle, saved through the same form, which sends the URL back unchanged.
    await send({ type: 'UPDATE_ITEM', id, patch: { title: 'Another title', url: PAGE } });
    expect(await storedPicture()).toBe(true);
  });

  /**
   * The same, for an address the strip would change. Saved with the strip off, then the strip
   * switched on and its offer to clean what is saved declined (§3.5): the pane still sends the
   * stored address back with a note, and that is not an address edit. It used to be stripped on
   * the way in — a rewrite nobody had agreed to — and, the address now differing, the preview went
   * with it.
   */
  it('keeps the address and the preview through a note saved once the strip is on', async () => {
    await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: false } });
    const tracked = `${PAGE}?utm_source=mail`;
    openPage(tracked);
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;
    expect((await onlyRow())['url']).toBe(tracked);
    await send({ type: 'SET_SETTINGS', settings: { stripTrackingParams: true } });

    expect(
      await send({ type: 'UPDATE_ITEM', id, patch: { title: 'One', url: tracked, note: 'a note', tags: null } }),
    ).toEqual({ type: 'OK' });

    expect(await onlyRow()).toMatchObject({ url: tracked, hasNote: true, hasPreview: true });
    expect(await storedPicture()).toBe(true);
    expect(await send({ type: 'GET_THUMB', id })).toMatchObject({ ogTitle: 'An article' });
  });
});

/* ------------------------------------------------------------------ housekeeping */

describe('housekeeping', () => {
  it('drops the thumbnails of items the vault no longer holds', async () => {
    // The 12-hour alarm is armed by `onInstalled`/`onStartup`, not by the first message.
    mock.triggerInstalled();
    await send({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;
    expect(await chrome.storage.local.get(`${LOCAL_KEYS.thumbPrefix}${id}`)).not.toEqual({});

    // A picture whose item was never in this vault at all — what a merge or a rollback leaves.
    await chrome.storage.local.set({ [`${LOCAL_KEYS.thumbPrefix}orphan`]: 'AgAAAA' });

    mock.triggerAlarm('vm.housekeeping');
    await vi.waitFor(async () => {
      expect(await chrome.storage.local.get(`${LOCAL_KEYS.thumbPrefix}orphan`)).toEqual({});
    });
    // The live item keeps its picture.
    expect(await chrome.storage.local.get(`${LOCAL_KEYS.thumbPrefix}${id}`)).not.toEqual({});
  });

  /*
   * The sweeps wait: on Drive, and on a sync in flight before they look at a picture no record
   * names (§14.6). A lock in that wait took the key the icon sweep after it needs, and the run threw
   * out of an alarm listener that nothing awaits — an uncaught rejection in the worker.
   */
  it('ends quietly when the vault locks while a sweep waits for a sync', async () => {
    await send({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;
    const session = await import('../../../src/background/session.js');
    const engine = await import('../../../src/sync/engine.js');
    // The record cleared as a sync brings it from another computer: the bytes here stay, unnamed.
    const repo = await session.currentRepository();
    await repo!.apply([{ kind: 'update', id, patch: { thumb: null } }]);
    let open: () => void = () => undefined;
    const syncing = engine.holdSync(
      () =>
        new Promise<void>((resolve) => {
          open = resolve;
        }),
    );

    let ended = false;
    const housekeeping = session.housekeep().finally(() => {
      ended = true;
    });
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ended).toBe(false);
    await send({ type: 'LOCK' });
    open();
    await syncing;

    await expect(housekeeping).resolves.toBeUndefined();
    expect(await chrome.storage.local.get(`${LOCAL_KEYS.thumbPrefix}${id}`)).not.toEqual({});
  });

  // The undo of a replace import puts back the items and not their pictures, which are stored beside
  // the vault: a run while it was on offer left it bookmarks whose previews were gone (§14.6).
  it('keeps the pictures an import took out of the vault until its undo is over', async () => {
    await send({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
    mock.captureResult = captured();
    await send({ type: 'ADD_ACTIVE_TAB' });
    const id = (await onlyRow())['id'] as string;
    const key = `${LOCAL_KEYS.thumbPrefix}${id}`;
    const session = await import('../../../src/background/session.js');
    const file = serializeVmv(await exportVault([], PASSWORD));
    const replace = { type: 'IMPORT_VAULT', file, password: PASSWORD, mode: 'replace' };

    expect(await send(replace)).toMatchObject({ type: 'IMPORT_RESULT', rollback: true });
    await session.housekeep();
    expect(await send({ type: 'ROLLBACK_IMPORT' })).toMatchObject({ type: 'COUNT' });
    expect(await send({ type: 'GET_THUMB', id })).toMatchObject({ state: 'ready' });

    // The run that finds the offer over deletes the snapshot and, in the same firing, the picture.
    await send(replace);
    const over = { createdAt: 1, expiresAt: 2 };
    await chrome.storage.local.set({ [LOCAL_KEYS.rollbackMeta]: over });
    await session.housekeep();
    expect(await chrome.storage.local.get([LOCAL_KEYS.rollback, key])).toEqual({});
  }, 60_000);

  it('still fails when a sweep fails with the vault open', async () => {
    const session = await import('../../../src/background/session.js');
    const area = mock.storage.local as unknown as Record<string, (keys: unknown) => Promise<unknown>>;
    const get = area['get']!;
    // Every sweep starts by listing what is stored; nothing else in the run reads the whole area.
    area['get'] = (keys: unknown): Promise<unknown> =>
      keys === null ? Promise.reject(new Error('storage.local refused')) : get(keys);

    await expect(session.housekeep()).rejects.toThrow('storage.local refused');
  });
});
