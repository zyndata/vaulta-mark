/**
 * The icon a page declares about itself (PLAN §9 Phase 19, ARCHITECTURE §10.1, D37).
 *
 * The feature exists for one case and it is worth naming before the first assertion: a bookmark
 * whose site the user reaches **only** through VaultaMark is opened in an incognito window, an
 * incognito profile writes no favicon entry, and so `_favicon/` answers with the generic globe for
 * that host **for ever**. No amount of waiting fixes it. The page's own declared icon is the only
 * source left, and the only legal way to reach it is the one thumbnails already use — fetch it in
 * the page's own context, inside the add-time `activeTab` injection.
 *
 * Three claims here are about what is *not* done, and each is asserted against the injection seam
 * rather than against stored state, because a build that asked and then discarded the answer would
 * pass every "nothing was stored" test and would be a different product:
 *
 * - an icon is asked for **only** when `captureOnAdd` stored nothing (§10.1, *an upgrade never
 *   overwrites*);
 * - nothing is injected at all on the Chrome tier with the opt-in off (§14.4, unchanged by this
 *   phase and re-asserted here from the icon side);
 * - the icon-only path asks for no OG picture, because it would discard one.
 *
 * **The ask and the hint are two different things**, and half of these assertions are about the
 * difference. The worker asks the page for an icon (`icon: true`) and passes `tab.favIconUrl` as a
 * *hint* when Chrome resolved a usable one. A missing or unusable hint is no longer a reason not to
 * ask: the page reads its own `<link rel="icon">` set, and the page Chrome has no icon for is
 * precisely the page this feature exists for.
 *
 * The platform half — `createImageBitmap`, `OffscreenCanvas` — does not exist in Node, so a
 * stand-in answers with fixed sizes while `thumbs/process.ts` runs for real. The genuine decode of a
 * genuine `.ico`, in Chromium, is `test/e2e/icons.spec.ts`.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';
import { chromeTier, fakeDrive, type FakeProvider } from '../../helpers/provider.js';
import { toBase64Url, type Bytes } from '../../../src/crypto/codec.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import { LOCAL_KEYS, listIconNames } from '../../../src/storage/local.js';
import { configureSync, resetSync, syncNow } from '../../../src/sync/engine.js';
import { merge } from '../../../src/sync/merge.js';
import { loadIcon, type IconStoreDeps } from '../../../src/thumbs/favicons.js';
import { runUploads, type Upload } from '../../../src/thumbs/store.js';
import {
  captureOnAdd,
  refreshIcon,
  resetIconState,
  wantsPageIcon,
  type IconOutcome,
} from '../../../src/background/favicons.js';
import { capture, get, refresh, sweepOrphans } from '../../../src/background/thumbs.js';
import { parseResponse } from '../../../src/shared/messages.js';
import { VaultLockedError } from '../../../src/vault/errors.js';
import type { Bookmark, ItemMap, ThumbMeta } from '../../../src/vault/types.js';

const PASSWORD = 'a reasonably long master password';
const PAGE = 'https://vault-only.example/private/page';
const FAVICON = 'https://vault-only.example/favicon.ico';

let mock: ChromeMock;
let repo: VaultRepository;
let provider: FakeProvider;

/** What `_favicon/` answers, by `pageUrl`. Anything absent gets Chrome's globe — the common case. */
let cache: Map<string, Bytes>;
/** Every URL `fetch` saw. `_favicon/` reads are our own origin; nothing else may appear. */
let fetched: string[] = [];

/** Chrome's generic globe: byte-identical for every host it knows nothing about (measured). */
const PLACEHOLDER = bytes(646, 1);
/** A real answer from Chrome's cache, for a site the user *has* browsed normally. */
const CHROME_ICON = bytes(646, 9);
/** What the page itself serves at `/favicon.ico`. */
const PAGE_ICON = bytes(2_734, 17);

/**
 * A PNG signature and an IHDR saying 32 × 32 — the header the worker reads before any decode
 * (§14.2) — then noise that only the stand-in decoder sees. Noise in the IHDR itself would declare
 * a size in the hundreds of millions of pixels, and be refused as one.
 */
function bytes(length: number, seed: number): Bytes {
  const out = new Uint8Array(length);
  for (let i = 24; i < length; i++) out[i] = (i * seed) % 251;
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 32, 0, 0, 0, 32]);
  return out;
}

function deps(): IconStoreDeps {
  return { cipher: repo.iconCipher(), provider };
}

/** The tab the user is on, as `activeTab` makes it readable — `favIconUrl` included (§10.1). */
function openPage(options: { url?: string; favIconUrl?: string | undefined } = {}): void {
  mock.openTabs.length = 0;
  mock.openTabs.push({
    id: 7,
    url: options.url ?? PAGE,
    title: 'A private page',
    active: true,
    ...(options.favIconUrl === undefined ? {} : { favIconUrl: options.favIconUrl }),
  });
}

/**
 * A page that answers with an icon **only when it was asked for one**.
 *
 * That is the whole shape of D37 on the page side, and modelling it as a function rather than a
 * fixed value is what lets "the worker did not ask" be distinguishable from "the page had nothing".
 */
function pageAnswers(options: { icon?: Bytes; contentType?: string; image?: boolean } = {}): void {
  mock.captureResult = (request: unknown) => {
    const asked = (request ?? {}) as { icon?: boolean; iconUrl?: string; image?: boolean };
    const wantsImage = asked.image !== false;
    return {
      ogTitle: 'A private page',
      ...(wantsImage
        ? {
            imageUrl: 'https://cdn.vault-only.example/card.png',
            src: 'og',
            contentType: 'image/png',
            image: toBase64Url(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])),
          }
        : {}),
      // Keyed on the *ask*, not on the hint: the real page resolves a candidate itself, and echoes
      // back whichever URL it actually fetched.
      ...(asked.icon !== true
        ? {}
        : {
            iconUrl: asked.iconUrl ?? FAVICON,
            iconContentType: options.contentType ?? 'image/vnd.microsoft.icon',
            icon: toBase64Url(options.icon ?? PAGE_ICON),
          }),
    };
  };
}

/** A page that was asked for an icon and had nothing usable — no `<link>`, or a CSP that said no. */
function pageOffersNoIcon(): void {
  mock.captureResult = (request: unknown) => {
    const asked = (request ?? {}) as { icon?: boolean };
    return {
      ogTitle: 'A private page',
      ...(asked.icon !== true ? {} : { iconReason: 'no-icon' }),
    };
  };
}

async function addBookmark(url = PAGE): Promise<string> {
  const [item] = await repo.apply([
    { kind: 'add', input: { type: 'bookmark', title: 'A private page', url } },
  ]);
  await repo.flush();
  return item!.id;
}

/**
 * What `items.addActiveTab` does, in the order it does it.
 *
 * `_favicon/` first — free, and it reaches all four add gestures — and what it came to is what
 * decides whether the injection is also asked for the page's icon. Reproduced here rather than
 * driven through the router because the router has no way to put this profile on the Drive tier.
 */
async function addLikeTheProductDoes(url = PAGE): Promise<{ id: string; outcome: IconOutcome }> {
  const id = await addBookmark(url);
  const outcome = await captureOnAdd(repo, url);
  await capture(repo, id, { wantIcon: wantsPageIcon(outcome) });
  return { id, outcome };
}

/** What the worker handed the page, or `undefined` if it made no reader injection. */
function captureRequest(): { icon?: boolean; iconUrl?: string; image?: boolean } | undefined {
  const reader = mock.injections.find((injection) => injection.hasFunc);
  return reader?.args?.[0] as { icon?: boolean; iconUrl?: string; image?: boolean } | undefined;
}

/** Whether the page was asked for an icon at all. */
function iconAsked(): boolean {
  return captureRequest()?.icon === true;
}

/** The hint the worker passed, or `undefined` — which now means "Chrome has no opinion". */
function iconHint(): string | undefined {
  return captureRequest()?.iconUrl;
}

/* ------------------------------------------------------------------ the platform stand-in */

interface StubbedGlobals {
  createImageBitmap?: unknown;
  OffscreenCanvas?: unknown;
}

let bitmapSize = { width: 48, height: 48 };
/** What the fake encoder fills its output with, so two captures of one page can differ. */
let encodedFill = 0;

beforeAll(() => {
  const globals = globalThis as StubbedGlobals;
  globals.createImageBitmap = () => Promise.resolve({ ...bitmapSize, close: () => undefined });
  globals.OffscreenCanvas = class {
    constructor(
      readonly width: number,
      readonly height: number,
    ) {}
    getContext(): { drawImage: () => void } {
      return { drawImage: () => undefined };
    }
    convertToBlob(options: { type: string }): Promise<Blob> {
      return Promise.resolve(new Blob([new Uint8Array(900).fill(encodedFill)], { type: options.type }));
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
  bitmapSize = { width: 48, height: 48 };
  encodedFill = 0;
  uninstallChromeMock();
  mock = installChromeMock();
  cache = new Map();
  fetched = [];
  resetIconState();
  resetSync();

  vi.stubGlobal('fetch', (input: string) => {
    fetched.push(input);
    const pageUrl = new URL(input).searchParams.get('pageUrl') ?? '';
    return Promise.resolve(new Response(new Uint8Array(cache.get(pageUrl) ?? PLACEHOLDER)));
  });

  repo = new VaultRepository({ coalesceMs: 0 });
  await repo.create(PASSWORD);
  provider = fakeDrive();
  configureSync({ repository: () => Promise.resolve(repo), provider: () => provider });

  openPage({ favIconUrl: FAVICON });
  pageAnswers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetSync();
  uninstallChromeMock();
});

/* ------------------------------------------------------------------ the four combinations */

describe('an icon is asked for only where one is missing (§10.1)', () => {
  it('Chrome has one, the page declares one → Chrome wins and the page is never asked', async () => {
    cache.set(PAGE, CHROME_ICON);

    const { outcome } = await addLikeTheProductDoes();

    expect(outcome).toBe('stored');
    expect(iconAsked()).toBe(false);
    expect((await loadIcon(deps(), 'vault-only.example'))?.source).toBe('chrome');
  });

  it('Chrome has nothing, the page declares one → the page fills the gap', async () => {
    // The case the whole phase exists for: a site reached only through the vault.
    const { outcome } = await addLikeTheProductDoes();

    expect(outcome).toBe('placeholder');
    expect(iconAsked()).toBe(true);
    expect(iconHint()).toBe(FAVICON);
    expect(await loadIcon(deps(), 'vault-only.example')).toMatchObject({ source: 'page' });
  });

  it('Chrome has one, the page declares none → Chrome wins, still unasked', async () => {
    cache.set(PAGE, CHROME_ICON);
    pageOffersNoIcon();

    await addLikeTheProductDoes();

    expect(iconAsked()).toBe(false);
    expect((await loadIcon(deps(), 'vault-only.example'))?.source).toBe('chrome');
  });

  it('neither has one → nothing is stored, and that is not an error', async () => {
    pageOffersNoIcon();

    await addLikeTheProductDoes();

    expect(iconAsked()).toBe(true);
    expect(await listIconNames()).toEqual([]);
  });
});

describe('Drive is the last thing an add waits for', () => {
  it('records the preview in the vault before the picture is pushed', async () => {
    const id = await addBookmark();
    let recordedFirst: boolean | null = null;
    const put = provider.putThumb.bind(provider);
    vi.spyOn(provider, 'putThumb').mockImplementation(async (itemId, blob) => {
      const item = repo.getItem(itemId) as { readonly thumb?: unknown } | undefined;
      recordedFirst = item?.thumb !== undefined;
      await put(itemId, blob);
    });

    await capture(repo, id);

    expect(recordedFirst).toBe(true);
    expect(provider.thumbs.has(id)).toBe(true);
  });

  it('keeps the preview when the push fails — the record does not depend on Drive', async () => {
    const id = await addBookmark();
    vi.spyOn(provider, 'putThumb').mockRejectedValue(new Error('offline'));

    expect((await capture(repo, id)).thumb).toBe('stored');
    expect(repo.getItem(id)).toHaveProperty('thumb');
  });

  it('with `defer`, pushes nothing until the caller runs the uploads', async () => {
    // The add path: the icon and the preview stored and recorded, the page asked — and only then
    // the network. A tab switch during a Drive round trip used to cost the preview.
    const uploads: Upload[] = [];
    const defer = (upload: Upload): void => {
      uploads.push(upload);
    };
    cache.set(PAGE, CHROME_ICON);
    const id = await addBookmark();

    expect(await captureOnAdd(repo, PAGE, defer)).toBe('stored');
    const report = await capture(repo, id, { defer });

    expect(report.thumb).toBe('stored');
    expect(mock.injections).not.toHaveLength(0);
    expect(provider.icons.size).toBe(0);
    expect(provider.thumbs.size).toBe(0);
    expect(uploads).toHaveLength(2);

    await runUploads(uploads);
    expect(provider.icons.size).toBe(1);
    expect(provider.thumbs.has(id)).toBe(true);
  });
});

describe('a vault that locks while the page is being read', () => {
  /*
   * The injection is the slow part of an add — up to eight seconds — and an idle alarm or a blur
   * can lock the vault inside it. Recording the page's title then throws `VaultLockedError`, and it
   * used to escape `capture` (documented "never throws"): the add that *had* succeeded reported a
   * lock, and the icon push queued before the injection was never run. Nothing pushes an icon
   * again later, so that host's icon never reached the other devices.
   */
  it('does not throw, and the icon queued before it still goes out', async () => {
    const uploads: Upload[] = [];
    const defer = (upload: Upload): void => {
      uploads.push(upload);
    };
    cache.set(PAGE, CHROME_ICON);
    const id = await addBookmark();
    expect(await captureOnAdd(repo, PAGE, defer)).toBe('stored');

    pageAnswers();
    const answer = mock.captureResult as (request: unknown) => unknown;
    mock.captureResult = (request: unknown) => {
      void repo.lock({ flush: false });
      return answer(request);
    };

    // Read, but not kept: "could not be used" is the sentence that stays true (§14.5).
    await expect(capture(repo, id, { defer })).resolves.toMatchObject({ thumb: 'refused' });
    await runUploads(uploads);
    expect(provider.icons.size).toBe(1);
  });
});

describe('which outcomes are worth asking the page about', () => {
  it.each([
    ['placeholder', true],
    ['unreadable', true],
    ['stored', false],
    ['held', false],
    ['off', false],
    ['unusable', false],
  ] as const)('%s → %s', (outcome, expected) => {
    expect(wantsPageIcon(outcome)).toBe(expected);
  });
});

/* ------------------------------------------------------------------ what is never asked */

describe('the tier gate, from the icon side (§14.4)', () => {
  it('injects nothing at all on the Chrome tier with the opt-in off', async () => {
    provider = chromeTier();
    configureSync({ repository: () => Promise.resolve(repo), provider: () => provider });

    const { outcome } = await addLikeTheProductDoes();

    expect(outcome).toBe('off');
    expect(mock.injections).toEqual([]);
    expect(await listIconNames()).toEqual([]);
  });
});

describe('what the worker hands the page', () => {
  it('still asks when the tab declares no icon — that is the case this exists for', async () => {
    // The page whose host the regular profile has never visited has no `favIconUrl`, and it is
    // exactly the page whose own `<link rel="icon">` is the only source left. Asking without a hint
    // is what makes "Chrome has no icon for this site" answerable instead of merely reportable.
    openPage({ favIconUrl: undefined });
    await addLikeTheProductDoes();

    expect(iconAsked()).toBe(true);
    expect(iconHint()).toBeUndefined();
    expect(await loadIcon(deps(), 'vault-only.example')).toMatchObject({ source: 'page' });
  });

  it.each([
    ['a data: URL', 'data:image/png;base64,AAAA'],
    ['a chrome:// address', 'chrome://favicon/https://vault-only.example'],
    ['plain http', 'http://vault-only.example/favicon.ico'],
    ['nothing at all', ''],
  ])('passes no hint for %s, and still asks', async (_label, favIconUrl) => {
    // A hint is a URL the page is going to fetch, so an unusable one is worse than none: it would
    // be routine wasted work inside somebody else's page. The ask survives it; the hint does not.
    openPage({ favIconUrl });
    await addLikeTheProductDoes();

    expect(iconAsked()).toBe(true);
    expect(iconHint()).toBeUndefined();
  });

  it('asks for no OG picture when only the icon is wanted', async () => {
    await addBookmark();
    await refreshIcon(repo, PAGE);

    expect(captureRequest()).toMatchObject({ icon: true, iconUrl: FAVICON, image: false });
  });
});

/* ------------------------------------------------------------------ hostile bytes */

describe('what comes back from the page is hostile (§14.2)', () => {
  it.each([
    ['an SVG, which no worker will decode', 'image/svg+xml'],
    ['an HTML error page served as the icon', 'text/html'],
    ['a TIFF nobody asked for', 'image/tiff'],
    ['no content type at all', ''],
  ])('stores nothing for %s', async (_label, contentType) => {
    pageAnswers({ contentType });
    await addLikeTheProductDoes();
    expect(await listIconNames()).toEqual([]);
  });

  it('stores nothing when the icon will not decode', async () => {
    const globals = globalThis as StubbedGlobals;
    const real = globals.createImageBitmap;
    globals.createImageBitmap = () => Promise.reject(new Error('not an image'));
    try {
      await addLikeTheProductDoes();
      expect(await listIconNames()).toEqual([]);
    } finally {
      globals.createImageBitmap = real;
    }
  });

  it('stores nothing for a decompression bomb', async () => {
    bitmapSize = { width: 20_000, height: 20_000 };
    await addLikeTheProductDoes();
    expect(await listIconNames()).toEqual([]);
  });

  it('leaves the bookmark alone when the icon is refused', async () => {
    pageAnswers({ contentType: 'image/svg+xml' });
    const { id } = await addLikeTheProductDoes();
    expect(repo.getItem(id)).toBeDefined();
  });

  it('makes no request from this origin — the page fetched, we did not (INV-4)', async () => {
    await addLikeTheProductDoes();
    // Everything `fetch` saw here is `_favicon/`, which is our own origin and a local cache read.
    expect(fetched.every((url) => url.includes('/_favicon/'))).toBe(true);
    expect(fetched.some((url) => url.includes('vault-only.example/favicon.ico'))).toBe(false);
  });
});

/* ------------------------------------------------------------------ refresh */

describe('a refresh may not destroy a page-sourced icon (§10.1)', () => {
  it('keeps it when Chrome has never seen the host', async () => {
    // The regression this phase was written around. `_favicon/` answers with the globe for a
    // vault-only site for ever, so the old rule — "write down what Chrome holds, including that it
    // holds nothing" — would delete a perfectly good icon every single time it ran.
    await addLikeTheProductDoes();
    expect((await loadIcon(deps(), 'vault-only.example'))?.source).toBe('page');

    // Somewhere else entirely, so the page cannot be consulted and only Chrome can answer.
    openPage({ url: 'https://elsewhere.example/', favIconUrl: undefined });

    const response = await refreshIcon(repo, PAGE);

    expect(response.image).not.toBeNull();
    expect(await loadIcon(deps(), 'vault-only.example')).toMatchObject({ source: 'page' });
  });

  it('keeps a chrome-sourced icon Chrome has forgotten, too', async () => {
    // The rule this replaced cleared it. On any computer but the one that captured it, Chrome has
    // never seen the host, so the globe is all it can say — and the clear reached Drive (§10.1).
    cache.set(PAGE, CHROME_ICON);
    await addLikeTheProductDoes();
    expect((await loadIcon(deps(), 'vault-only.example'))?.source).toBe('chrome');

    cache.delete(PAGE);
    openPage({ url: 'https://elsewhere.example/', favIconUrl: undefined });

    const response = await refreshIcon(repo, PAGE);

    expect(response.image).toBe(toBase64Url(CHROME_ICON));
    expect(await listIconNames()).toHaveLength(1);
    expect(provider.deletedIcons).toEqual([]);
  });

  it('prefers the page when the user is looking at it', async () => {
    // The page is the authority on its own icon; `_favicon/` is a cache of what some earlier visit
    // happened to see.
    cache.set(PAGE, CHROME_ICON);
    await addLikeTheProductDoes();

    openPage({ favIconUrl: FAVICON });
    await refreshIcon(repo, PAGE);

    expect(await loadIcon(deps(), 'vault-only.example')).toMatchObject({ source: 'page' });
  });

  it('does not consult a page that is not this bookmark', async () => {
    // A refresh from the manager runs with the manager in front. Capturing there would put one
    // site's icon on another site's rows — and an icon is keyed by host, so on all of them.
    openPage({ url: 'https://elsewhere.example/', favIconUrl: 'https://elsewhere.example/f.ico' });
    await addBookmark();

    await refreshIcon(repo, PAGE);

    expect(mock.injections).toEqual([]);
  });
});

/* ------------------------------------------------------------ one visit, both halves */

/**
 * The popup's *Refresh preview and icon*, which is one button because it is one injection.
 *
 * There were two buttons and two messages here until the day this was written, and the second one's
 * whole answer — on the site it existed for — was a paragraph telling the user to press the first
 * one. Both halves now ride the same script into the same page on the same visit, and the answer
 * says what became of each.
 */
describe('the explicit refresh takes the preview and the icon together', () => {
  it('stores what the page declares, even over an icon Chrome supplied', async () => {
    cache.set(PAGE, CHROME_ICON);
    const { id } = await addLikeTheProductDoes();
    expect((await loadIcon(deps(), 'vault-only.example'))?.source).toBe('chrome');

    const response = await refresh(repo, id);

    expect(response.icon).toBe('stored');
    expect(await loadIcon(deps(), 'vault-only.example')).toMatchObject({ source: 'page' });
  });

  it('reaches the page once, for both halves', async () => {
    const { id } = await addLikeTheProductDoes();
    mock.injections.length = 0;

    await refresh(repo, id);

    // One file injection and one reader, carrying both halves — not one pair per half.
    expect(mock.injections).toHaveLength(2);
    expect(captureRequest()).toMatchObject({ icon: true });
    expect(captureRequest()?.image).toBeUndefined();
  });

  it('touches nothing stored when the page offers nothing usable', async () => {
    cache.set(PAGE, CHROME_ICON);
    const { id } = await addLikeTheProductDoes();
    pageOffersNoIcon();

    const response = await refresh(repo, id);

    expect(response.icon).toBe('none');
    expect((await loadIcon(deps(), 'vault-only.example'))?.source).toBe('chrome');
  });

  it('refuses to run against a tab that is not this bookmark', async () => {
    const id = await addBookmark();
    openPage({ url: 'https://elsewhere.example/', favIconUrl: 'https://elsewhere.example/f.ico' });

    const response = await refresh(repo, id);

    expect(response.icon).toBeUndefined();
    expect(mock.injections).toEqual([]);
  });

  it('answers something the UI can actually read', async () => {
    /*
     * The silent-failure mode this repository has been bitten by: a response type missing from
     * `RESPONSE_TYPES` turns into ERROR/UNKNOWN in `parseResponse`, and every screen says
     * "Something went wrong." while the worker answers perfectly. This answers with a `THUMB`,
     * which is already in the set, and now carries an extra field — this is what keeps that true.
     */
    const id = await addBookmark();
    expect(parseResponse(await refresh(repo, id))).not.toBeNull();
  });

  it('keeps the preview on Drive when the page’s picture could not be fetched', async () => {
    /*
     * A 503, a 429, a timeout: the page still declares its picture, so nothing says it is gone. The
     * refresh used to clear the record, delete the bytes here and delete the file on Drive — for
     * every computer, at once (§14.5).
     */
    const { id } = await addLikeTheProductDoes();
    expect(provider.thumbs.has(id)).toBe(true);
    const record = (repo.getItem(id) as { readonly thumb?: unknown }).thumb;

    mock.captureResult = () => ({
      ogTitle: 'A private page',
      imageUrl: 'https://cdn.vault-only.example/card.png',
      src: 'og',
      reason: 'blocked',
    });
    const response = await refresh(repo, id);

    expect(response).toMatchObject({ state: 'ready', capture: 'blocked' });
    expect((repo.getItem(id) as { readonly thumb?: unknown }).thumb).toEqual(record);
    expect(provider.thumbs.has(id)).toBe(true);
    expect(provider.deletedThumbs).toEqual([]);
  });

  it('says Drive could not be reached, and asks the page nothing, when it could not', async () => {
    // The popup used to answer this with "This page offered no preview picture." — about a page
    // nobody had asked, because without Drive there is nowhere to keep what it would say (§14.5).
    await chrome.storage.local.set({ [LOCAL_KEYS.settings]: { providerId: 'drive' } });
    const id = await addBookmark();
    vi.spyOn(provider, 'init').mockRejectedValue(new Error('offline'));
    mock.injections.length = 0;

    expect(await refresh(repo, id)).toMatchObject({ capture: 'offline' });
    expect(mock.injections).toEqual([]);
  });

  it('says the icon is unavailable on the Chrome tier, and injects nothing', async () => {
    provider = chromeTier();
    configureSync({ repository: () => Promise.resolve(repo), provider: () => provider });
    const id = await addBookmark();

    expect(await refresh(repo, id)).toMatchObject({ icon: 'unavailable' });
    expect(mock.injections).toEqual([]);
  });
});

/* ------------------------------------------------------------ another computer's cache */

/**
 * The record and the picture travel separately (§14.6): the record inside the vault, the bytes
 * through Drive into each computer's cache. A refresh or an address edit on one computer moves the
 * record, and the others' caches still hold the picture they last looked at.
 *
 * One repository plays both computers — they share the vault and its key, which is all a cache
 * hit needs — and the other computer's cache is put in place by hand, as it was before.
 */
describe('a cached picture the record no longer names (§14.6)', () => {
  function key(id: string): string {
    return `${LOCAL_KEYS.thumbPrefix}${id}`;
  }

  async function cached(id: string): Promise<string> {
    return (await chrome.storage.local.get(key(id)))[key(id)] as string;
  }

  function thumbOf(items: ItemMap, id: string): ThumbMeta {
    return (items.get(id) as Bookmark).thumb!;
  }

  it('shows the refreshed picture on the other computer, not the one it cached before', async () => {
    const { id } = await addLikeTheProductDoes();
    const theirs = await cached(id);

    encodedFill = 7;
    await refresh(repo, id);
    const refreshed = (await get(repo, id)).image;

    await chrome.storage.local.set({ [key(id)]: theirs });
    expect(await get(repo, id)).toMatchObject({ state: 'ready', image: refreshed });
    expect(await cached(id)).not.toBe(theirs);
  });

  it('shows the new page’s picture after an address edit and a capture there', async () => {
    const { id } = await addLikeTheProductDoes();
    const oldPage = await cached(id);

    // Edited here: the record goes and the bytes with it, in the same batch (§14.6).
    const moved = 'https://vault-only.example/moved';
    await repo.apply([{ kind: 'update', id, patch: { url: moved, thumb: null, og: null } }]);
    expect(await get(repo, id)).toMatchObject({ state: 'none' });

    openPage({ url: moved, favIconUrl: FAVICON });
    encodedFill = 9;
    await refresh(repo, id);
    const newPage = (await get(repo, id)).image;

    // The other computer still has the old page's picture cached under the same id.
    await chrome.storage.local.set({ [key(id)]: oldPage });
    expect(await get(repo, id)).toMatchObject({ state: 'ready', image: newPage });
  });

  it('does not settle on Drive’s older picture when the new one never reached it', async () => {
    const { id } = await addLikeTheProductDoes();
    vi.spyOn(provider, 'putThumb').mockRejectedValue(new Error('offline'));
    encodedFill = 7;
    await refresh(repo, id);

    // The other computer, with nothing cached: Drive answers with the picture before.
    await chrome.storage.local.remove(key(id));
    expect(await get(repo, id)).toMatchObject({ state: 'remote', image: null });
    expect(await chrome.storage.local.get(key(id))).toEqual({});
  });

  it('two computers refreshing at once: the one whose picture lost answers `remote`', async () => {
    const { id } = await addLikeTheProductDoes();
    const base = repo.items();

    const sides: { sealed: string; uploaded: Uint8Array; items: ItemMap }[] = [];
    for (const fill of [3, 5]) {
      encodedFill = fill;
      await refresh(repo, id);
      sides.push({ sealed: await cached(id), uploaded: provider.thumbs.get(id)!, items: repo.items() });
    }

    // What both computers hold once they have synced: the merge keeps the newer capture (§6.4).
    const { merged } = merge(base, sides[0]!.items, sides[1]!.items, { now: Date.now() });
    const kept = thumbOf(merged, id);
    await repo.apply([{ kind: 'update', id, patch: { thumb: kept } }]);
    const won = sides.find((side) => thumbOf(side.items, id).sha256 === kept.sha256)!;
    const lost = sides.find((side) => side !== won)!;

    // Drive keeps whichever upload landed last, and here that is the one the merge did not keep.
    provider.thumbs.set(id, lost.uploaded);

    await chrome.storage.local.set({ [key(id)]: lost.sealed });
    expect(await get(repo, id)).toMatchObject({ state: 'remote', image: null });
    expect(await chrome.storage.local.get(key(id))).toEqual({});

    await chrome.storage.local.set({ [key(id)]: won.sealed });
    expect(await get(repo, id)).toMatchObject({ state: 'ready' });
    expect(await cached(id)).toBe(won.sealed);
  });
});

/* ------------------------------------------------------------ a view that overlaps a capture */

/**
 * A view and a capture of the same item run in the same worker and interleave at every `await`. A
 * view reads the record, then the cache; a capture writes the cache, then the record. A view that
 * compared the bytes a capture had just written with the record from before it, and dropped them as
 * a picture the record does not name, deleted the only copy the record was about to name (§14.6).
 */
describe('a view that overlaps a capture on this computer (§14.6)', () => {
  function key(id: string): string {
    return `${LOCAL_KEYS.thumbPrefix}${id}`;
  }

  async function cached(id: string): Promise<unknown> {
    return (await chrome.storage.local.get(key(id)))[key(id)];
  }

  interface Gate {
    /** Whether anything has started waiting on it. */
    reached: boolean;
    readonly wait: () => Promise<void>;
    readonly open: () => void;
  }

  function gate(): Gate {
    let release = (): void => undefined;
    const opened = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state: Gate = {
      reached: false,
      wait: () => {
        state.reached = true;
        return opened;
      },
      open: () => {
        release();
      },
    };
    return state;
  }

  /** Pictures kept on this computer only: the cache is the one copy there is. */
  async function onTheChromeTier(): Promise<void> {
    provider = chromeTier();
    configureSync({ repository: () => Promise.resolve(repo), provider: () => provider });
    await chrome.storage.local.set({ [LOCAL_KEYS.settings]: { localThumbnails: true } });
  }

  it('keeps the refreshed picture when a view read the record before the refresh', async () => {
    await onTheChromeTier();
    const { id } = await addLikeTheProductDoes();
    const held = gate();
    const init = provider.init.bind(provider);
    vi.spyOn(provider, 'init').mockImplementationOnce(async () => {
      await held.wait();
      await init();
    });

    // A hover: it has read the record and waits on the backend before it reads the cache.
    const viewing = get(repo, id);
    await vi.waitFor(() => {
      expect(held.reached).toBe(true);
    });
    encodedFill = 7;
    expect(await refresh(repo, id)).toMatchObject({ state: 'ready', capture: 'stored' });
    const refreshed = await cached(id);
    held.open();
    await viewing;

    expect(await cached(id)).toBe(refreshed);
    expect(await get(repo, id)).toMatchObject({ state: 'ready' });
  });

  it('keeps the refreshed picture when a view ran between its bytes and its record', async () => {
    await onTheChromeTier();
    const { id } = await addLikeTheProductDoes();
    const held = gate();
    const apply = repo.apply.bind(repo);
    vi.spyOn(repo, 'apply').mockImplementation(async (ops) => {
      if (ops.some((op) => op.kind === 'update' && op.patch.thumb !== undefined)) await held.wait();
      return apply(ops);
    });

    encodedFill = 7;
    const refreshing = refresh(repo, id);
    await vi.waitFor(() => {
      expect(held.reached).toBe(true);
    });
    // The new bytes are in the cache, and the record still names the old ones.
    const refreshed = await cached(id);
    await get(repo, id);
    held.open();
    expect(await refreshing).toMatchObject({ state: 'ready', capture: 'stored' });

    expect(await cached(id)).toBe(refreshed);
    expect(await get(repo, id)).toMatchObject({ state: 'ready' });
  });

  it('does not put Drive’s older picture over one a refresh wrote while it was fetching', async () => {
    const { id } = await addLikeTheProductDoes();
    await chrome.storage.local.remove(key(id));
    const held = gate();
    const getThumb = provider.getThumb.bind(provider);
    vi.spyOn(provider, 'getThumb').mockImplementationOnce(async (itemId) => {
      await held.wait();
      return getThumb(itemId);
    });
    // The refresh's push fails, so Drive keeps the picture before and the cache holds the only
    // copy of the new one.
    vi.spyOn(provider, 'putThumb').mockRejectedValue(new Error('offline'));

    const viewing = get(repo, id);
    await vi.waitFor(() => {
      expect(held.reached).toBe(true);
    });
    encodedFill = 7;
    expect(await refresh(repo, id)).toMatchObject({ state: 'ready', capture: 'stored' });
    const refreshed = await cached(id);
    held.open();
    await viewing;

    expect(await cached(id)).toBe(refreshed);
    expect(await get(repo, id)).toMatchObject({ state: 'ready' });
  });
});

/* ------------------------------------------------------- a capture whose record is not written */

/**
 * The picture reaches the cache before its record does. A record refused after it — the vault
 * locked during the capture — left the cache holding a picture no record names, and the push then
 * sent it to Drive over the one the record does name: a refresh that failed took the old preview
 * with it on every computer (§14.1).
 */
describe('a capture whose record is not written (§14.1)', () => {
  function key(id: string): string {
    return `${LOCAL_KEYS.thumbPrefix}${id}`;
  }

  async function cached(id: string): Promise<unknown> {
    return (await chrome.storage.local.get(key(id)))[key(id)];
  }

  async function lru(): Promise<Record<string, number>> {
    const stored = await chrome.storage.local.get(LOCAL_KEYS.thumbsLru);
    return (stored[LOCAL_KEYS.thumbsLru] ?? {}) as Record<string, number>;
  }

  /** The vault refuses the picture's record, as a lock that lands during the capture makes it. */
  function refuseThePictureRecord(): void {
    const apply = repo.apply.bind(repo);
    vi.spyOn(repo, 'apply').mockImplementation(async (ops) => {
      if (ops.some((op) => op.kind === 'update' && op.patch.thumb !== undefined)) {
        throw new VaultLockedError('recording the preview');
      }
      return apply(ops);
    });
  }

  it('keeps the preview it had, here and on Drive, when a refresh cannot record the new one', async () => {
    const { id } = await addLikeTheProductDoes();
    const before = await cached(id);
    const onDrive = provider.thumbs.get(id);
    expect(before).toBeTypeOf('string');
    expect(onDrive).toBeDefined();
    const putThumb = vi.spyOn(provider, 'putThumb');

    refuseThePictureRecord();
    encodedFill = 7;
    expect(await refresh(repo, id)).toMatchObject({ state: 'ready', capture: 'refused' });

    expect(await cached(id)).toBe(before);
    expect(putThumb).not.toHaveBeenCalled();
    expect(provider.thumbs.get(id)).toEqual(onDrive);
    // Drive's copy was spared too: a computer with nothing cached is shown the preview from there.
    await chrome.storage.local.remove(key(id));
    expect(await get(repo, id)).toMatchObject({ state: 'ready' });
  });

  it('keeps the preview it had on the Chrome tier, where the cache is the one copy', async () => {
    provider = chromeTier();
    configureSync({ repository: () => Promise.resolve(repo), provider: () => provider });
    await chrome.storage.local.set({ [LOCAL_KEYS.settings]: { localThumbnails: true } });
    const { id } = await addLikeTheProductDoes();
    const before = await cached(id);
    expect(before).toBeTypeOf('string');

    refuseThePictureRecord();
    encodedFill = 7;
    expect(await refresh(repo, id)).toMatchObject({ state: 'ready', capture: 'refused' });
    expect(await cached(id)).toBe(before);
  });

  it('leaves nothing cached and pushes nothing when there was no preview before', async () => {
    const id = await addBookmark();
    refuseThePictureRecord();
    const uploads: Upload[] = [];
    const report = await capture(repo, id, {
      defer: (upload) => {
        uploads.push(upload);
      },
    });

    expect(report.thumb).toBe('refused');
    expect(uploads).toEqual([]);
    expect(await cached(id)).toBeUndefined();
    expect(await lru()).not.toHaveProperty(id);
    expect(provider.thumbs.has(id)).toBe(false);
  });

  it('on an add, still sends the icon to Drive last, and never the picture', async () => {
    // The add path queues every push and runs them after everything else (`items.addActiveTab`),
    // the icon's before the picture's. A picture whose record was refused is dropped from that
    // queue; an icon names no record (§10.1), and goes.
    const uploads: Upload[] = [];
    const defer = (upload: Upload): void => {
      uploads.push(upload);
    };
    cache.set(PAGE, CHROME_ICON);
    const id = await addBookmark();
    expect(await captureOnAdd(repo, PAGE, defer)).toBe('stored');
    refuseThePictureRecord();

    expect((await capture(repo, id, { defer })).thumb).toBe('refused');
    await runUploads(uploads);

    expect(provider.icons.size).toBe(1);
    expect(provider.thumbs.has(id)).toBe(false);
    expect(await cached(id)).toBeUndefined();
  });
});

/* ------------------------------------------------------------ the sweep and an unnamed picture */

/**
 * The computer that clears a picture's record removes its own copy and Drive's file. The sync
 * carries the cleared record to every other computer, and nothing reaches their caches: the bytes
 * there were never shown again and stayed until the cap evicted them or the bookmark left the vault
 * for good. The housekeeping sweep removes them, here only (§14.6).
 */
describe('the housekeeping sweep and a picture no record names (§14.6)', () => {
  function key(id: string): string {
    return `${LOCAL_KEYS.thumbPrefix}${id}`;
  }

  async function cached(id: string): Promise<unknown> {
    return (await chrome.storage.local.get(key(id)))[key(id)];
  }

  async function lru(): Promise<Record<string, number>> {
    const stored = await chrome.storage.local.get(LOCAL_KEYS.thumbsLru);
    return (stored[LOCAL_KEYS.thumbsLru] ?? {}) as Record<string, number>;
  }

  /** The record cleared as a sync brings it here: the record goes, the bytes stay. */
  async function clearedElsewhere(id: string): Promise<ThumbMeta> {
    const record = (repo.getItem(id) as Bookmark).thumb!;
    await repo.apply([{ kind: 'update', id, patch: { thumb: null } }]);
    return record;
  }

  /** A sync that is under way until `open` is called. */
  function syncUnderWay(): { readonly open: () => void; readonly done: Promise<unknown> } {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    vi.spyOn(provider, 'peek').mockImplementation(async () => {
      await gate;
      return null;
    });
    return { open, done: syncNow() };
  }

  /** Long enough for a sweep that does not wait to have finished. */
  async function aMoment(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('removes this computer’s copy of a picture whose record was cleared elsewhere', async () => {
    const { id } = await addLikeTheProductDoes();
    expect(provider.thumbs.has(id)).toBe(true);
    await clearedElsewhere(id);

    expect(await sweepOrphans(repo)).toEqual([id]);
    expect(await cached(id)).toBeUndefined();
    expect(await lru()).not.toHaveProperty(id);
    // Drive's file is the business of the computer that cleared the record.
    expect(provider.deletedThumbs).toEqual([]);
    expect(provider.thumbs.has(id)).toBe(true);
  });

  it('on the Chrome tier too, asking nothing of the provider', async () => {
    provider = chromeTier();
    configureSync({ repository: () => Promise.resolve(repo), provider: () => provider });
    await chrome.storage.local.set({ [LOCAL_KEYS.settings]: { localThumbnails: true } });
    const { id } = await addLikeTheProductDoes();
    const deleteThumb = vi.spyOn(provider, 'deleteThumb');
    await clearedElsewhere(id);

    expect(await sweepOrphans(repo)).toEqual([id]);
    expect(await cached(id)).toBeUndefined();
    expect(deleteThumb).not.toHaveBeenCalled();
  });

  it('keeps a picture its record names, and a deleted bookmark’s for its undo', async () => {
    const { id: named } = await addLikeTheProductDoes();
    const { id: deleted } = await addLikeTheProductDoes('https://vault-only.example/other');
    await repo.apply([{ kind: 'delete', id: deleted }]);

    expect(await sweepOrphans(repo)).toEqual([]);
    expect(await cached(named)).toBeTypeOf('string');
    expect(await cached(deleted)).toBeTypeOf('string');
  });

  it('waits for a sync under way, which may be bringing the record back', async () => {
    const { id } = await addLikeTheProductDoes();
    const record = await clearedElsewhere(id);
    const sync = syncUnderWay();

    const sweeping = sweepOrphans(repo);
    await aMoment();
    expect(await cached(id)).toBeTypeOf('string');

    // The other computer captured the same picture again, and this sync is writing its record.
    await repo.apply([{ kind: 'update', id, patch: { thumb: record } }]);
    sync.open();
    await sync.done;
    expect(await sweeping).toEqual([]);
    expect(await cached(id)).toBeTypeOf('string');
    expect(await get(repo, id)).toMatchObject({ state: 'ready' });
  });

  it('removes nothing a capture on this computer is still writing', async () => {
    const id = await addBookmark();
    // Between the picture reaching the cache and its record: where an alarm can land.
    let swept: readonly string[] | undefined;
    const apply = repo.apply.bind(repo);
    vi.spyOn(repo, 'apply').mockImplementation(async (ops) => {
      if (swept === undefined && ops.some((op) => op.kind === 'update' && op.patch.thumb)) {
        swept = await sweepOrphans(repo);
      }
      return apply(ops);
    });

    expect((await capture(repo, id)).thumb).toBe('stored');
    expect(swept).toEqual([]);
    expect(await cached(id)).toBeTypeOf('string');
    expect(await get(repo, id)).toMatchObject({ state: 'ready' });
  });

  it('ends quietly when the vault locks while it waits for a sync', async () => {
    const { id } = await addLikeTheProductDoes();
    await clearedElsewhere(id);
    const sync = syncUnderWay();

    const sweeping = sweepOrphans(repo);
    await aMoment();
    await repo.lock({ flush: false });
    sync.open();
    await sync.done;
    await expect(sweeping).resolves.toEqual([]);
    expect(await cached(id)).toBeTypeOf('string');
  });
});
