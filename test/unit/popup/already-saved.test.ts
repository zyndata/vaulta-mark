/**
 * @vitest-environment jsdom
 *
 * The popup's "already in your vault" notice (ARCHITECTURE §14.5), drawn by the real vault screen
 * against the real service worker.
 *
 * A worker test cannot see what this file holds down, because both are decisions the page makes
 * about answers the worker gives correctly:
 *
 * - **The refresh is offered only where it can do something.** On Chrome sync with the opt-in off —
 *   the default — nothing is captured (§14.4), the worker turns the refresh away before the page is
 *   touched, and its answer reads like a page with no card: the button did nothing and then said
 *   "This page offered no preview picture." The notice still says the page is saved, without it.
 * - **The notice is about a bookmark, and goes when the bookmark does.** The popup ignores
 *   `VAULT_CHANGED`, so after deleting the row the notice sits on, nothing else would take it down:
 *   it went on saying the page was saved, above a toast saying it had just been deleted, and its
 *   button asked to refresh the tombstone. An undo puts it back. "Saved …", after *Add this page*,
 *   is the same kind of notice.
 *
 * With it, two things about the rows under it that only the page decides as well: what a name too
 * long for its place says when pointed at, and what becomes of an open preview when they scroll.
 *
 * `src/popup/**` is excluded from the coverage gates as page glue; this is here for the reason
 * `manager/dnd.test.ts` is — the decision under test is wrong in ways a screenshot would not show,
 * and the E2E suite opens the popup as a tab, where the page in front of it is the popup itself.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';
import { messagesAnswered } from '../../helpers/settle.js';
import { drainWorker } from '../../helpers/worker.js';
import { toBase64Url } from '../../../src/crypto/codec.js';
import type { StateResponse, ThumbResponse } from '../../../src/shared/messages.js';
import { h } from '../../../src/ui/dom.js';

const PASSWORD = 'a reasonably long master password';
const PAGE = 'https://example.com/articles/one';

let mock: ChromeMock;

async function startWorker(): Promise<void> {
  mock.terminateWorker();
  vi.resetModules();
  await import('../../../src/background/index.js');
}

/** Put `url` in front, as the tab the popup was opened over. */
function openPage(url: string): void {
  mock.openTabs.length = 0;
  mock.openTabs.push({ id: 7, url, title: 'A page', active: true });
}

/** A page that publishes a card, as `executeScript` hands one back. */
function captured(): Record<string, unknown> {
  return {
    ogTitle: 'An article',
    ogDescription: 'About something',
    imageUrl: 'https://cdn.example.com/card.png',
    src: 'og',
    contentType: 'image/png',
    image: toBase64Url(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])),
  };
}

/** jsdom's `<dialog>` is inert. Enough of one for the delete confirmation to open and close. */
function shimDialog(): void {
  const proto = window.HTMLDialogElement.prototype as unknown as {
    showModal: () => void;
    close: () => void;
  };
  proto.showModal = function showModal(this: HTMLDialogElement): void {
    this.open = true;
  };
  proto.close = function close(this: HTMLDialogElement): void {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
}

/** `createImageBitmap` and `OffscreenCanvas` do not exist here; the sizes are all a capture needs. */
function stubImagePlatform(): void {
  const globals = globalThis as { createImageBitmap?: unknown; OffscreenCanvas?: unknown };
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
      return Promise.resolve(new Blob([new Uint8Array(3_000)], { type: options.type }));
    }
  };
}

/** Open the popup over the page in front, the way the shell draws the unlocked screen. */
async function openPopup(): Promise<HTMLElement> {
  const state = (await mock.sendMessage({ type: 'GET_STATE' })) as StateResponse;
  const { vaultScreen } = await import('../../../src/popup/vault.js');
  // The header is the shell's, and *Add this page* is drawn into it.
  const header = h('div', null);
  const screen = vaultScreen({
    state,
    refresh: () => Promise.resolve(),
    errorText: (code) => `error:${code}`,
    patchSettings: () => Promise.resolve(),
    headerSlot: header,
    openSettings: () => undefined,
  });
  document.body.replaceChildren(header, screen);
  // Settled once the rows are drawn and the lookup has had its answer.
  await vi.waitFor(() => {
    expect(screen.querySelector('.vm-row')).not.toBe(null);
  });
  await messagesAnswered(mock);
  return screen;
}

function notice(screen: HTMLElement): HTMLElement {
  const found = screen.querySelector<HTMLElement>('.vm-notice');
  if (found === null) throw new Error('the popup draws no notice');
  return found;
}

/** The notice's refresh button, or `null` where it offers none. */
function refreshButton(screen: HTMLElement): HTMLButtonElement | null {
  return (
    [...notice(screen).querySelectorAll('button')].find((b) => b.textContent === 'thumbRefresh') ??
    null
  );
}

/** Delete the top row of the list, answering the confirmation the way a person does. */
async function deleteTopRow(screen: HTMLElement): Promise<void> {
  const remove = screen.querySelector<HTMLButtonElement>('.vm-row-delete');
  if (remove === null) throw new Error('no row to delete');
  remove.click();
  await vi.waitFor(() => {
    expect(document.querySelector('dialog')).not.toBe(null);
  });
  document.querySelector('dialog form')?.dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => {
    expect(screen.querySelector('.vm-toast')).not.toBe(null);
  });
  await messagesAnswered(mock);
}

beforeEach(async () => {
  uninstallChromeMock();
  mock = installChromeMock();
  shimDialog();
  stubImagePlatform();
  document.body.replaceChildren();
  await startWorker();
  await mock.sendMessage({ type: 'CREATE_VAULT', password: PASSWORD });
  openPage(PAGE);
});

afterEach(drainWorker);

afterAll(() => {
  const globals = globalThis as { createImageBitmap?: unknown; OffscreenCanvas?: unknown };
  delete globals.createImageBitmap;
  delete globals.OffscreenCanvas;
  uninstallChromeMock();
});

describe('the refresh, by tier', () => {
  it('is not offered where nothing is captured, and the notice still says the page is saved', async () => {
    // The default: Chrome sync, and "keep thumbnails on this device only" never accepted.
    mock.captureResult = captured();
    await mock.sendMessage({ type: 'ADD_ACTIVE_TAB' });
    mock.injections.length = 0;

    const screen = await openPopup();
    expect(notice(screen).hidden).toBe(false);
    expect(notice(screen).textContent).toBe('vaultAlreadySaved');
    expect(refreshButton(screen)).toBe(null);
    expect(mock.injections).toEqual([]);
  });

  it('is not offered there after *Add this page* finds a duplicate either', async () => {
    await mock.sendMessage({ type: 'ADD_ACTIVE_TAB' });
    const screen = await openPopup();

    document.querySelector<HTMLButtonElement>('.vm-add-button')?.click();
    await messagesAnswered(mock);
    expect(notice(screen).textContent).toBe('vaultAlreadySaved');
    expect(refreshButton(screen)).toBe(null);
  });

  it('is offered where pictures are kept, and reads the page when pressed', async () => {
    await mock.sendMessage({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
    mock.captureResult = captured();
    await mock.sendMessage({ type: 'ADD_ACTIVE_TAB' });
    mock.injections.length = 0;

    const screen = await openPopup();
    const button = refreshButton(screen);
    expect(button).not.toBe(null);

    button?.click();
    await vi.waitFor(() => {
      expect(notice(screen).textContent).toContain('thumbRefreshed');
    });
    expect(mock.injections).not.toEqual([]);
  });
});

/*
 * One sentence per half, and each has to be true for what actually happened (§14.5). The picture's
 * used to be "This page offered no preview picture." for everything short of a new picture — after
 * a failed download, with Drive out of reach, on a page that never let the script in. And the
 * icon's sentence is only said about a page that was read: "This page offered no icon" about a page
 * nobody asked is the same false sentence about the other half.
 */
describe('what the refresh says', () => {
  function answer(fields: Partial<ThumbResponse>): ThumbResponse {
    return {
      type: 'THUMB',
      id: 'x',
      state: 'none',
      image: null,
      width: 0,
      height: 0,
      ogTitle: null,
      ogDescription: null,
      ...fields,
    };
  }

  it.each([
    ['stored', 'stored', 'thumbRefreshed iconRefreshed'],
    ['stored', 'unavailable', 'thumbRefreshed'],
    ['none', 'none', 'thumbRefreshFailed iconRefreshFailed'],
    ['blocked', 'stored', 'thumbRefreshBlocked iconRefreshed'],
    ['blocked', 'none', 'thumbRefreshBlocked iconRefreshFailed'],
    ['refused', 'none', 'thumbRefreshRefused iconRefreshFailed'],
    ['unread', 'none', 'thumbRefreshUnread'],
    ['unread', undefined, 'thumbRefreshUnread'],
    ['offline', 'unavailable', 'thumbRefreshOffline'],
    ['off', 'unavailable', 'thumbRefreshOff'],
  ] as const)('capture %s, icon %s → %s', async (capture, icon, said) => {
    const { refreshNotice } = await import('../../../src/popup/vault.js');
    expect(refreshNotice(answer({ capture, ...(icon === undefined ? {} : { icon }) }))).toBe(said);
  });

  it('says the picture could not be downloaded when the page’s fetch failed', async () => {
    await mock.sendMessage({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
    mock.captureResult = captured();
    await mock.sendMessage({ type: 'ADD_ACTIVE_TAB' });

    const screen = await openPopup();
    mock.captureResult = { ...captured(), image: undefined, reason: 'blocked' };
    refreshButton(screen)?.click();
    await vi.waitFor(() => {
      expect(notice(screen).textContent).toBe('thumbRefreshBlocked');
    });
  });

  it('says the page could not be read when the script was refused', async () => {
    await mock.sendMessage({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
    mock.captureResult = captured();
    await mock.sendMessage({ type: 'ADD_ACTIVE_TAB' });

    const screen = await openPopup();
    mock.injectionFails = true;
    refreshButton(screen)?.click();
    await vi.waitFor(() => {
      expect(notice(screen).textContent).toBe('thumbRefreshUnread');
    });
  });
});

describe('deleting the page the notice is about', () => {
  beforeEach(async () => {
    await mock.sendMessage({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
    mock.captureResult = captured();
    await mock.sendMessage({ type: 'ADD_ACTIVE_TAB' });
  });

  it('takes the notice down, so nothing is left to refresh a deleted bookmark', async () => {
    const screen = await openPopup();
    expect(refreshButton(screen)).not.toBe(null);

    await deleteTopRow(screen);
    expect(notice(screen).hidden).toBe(true);
    expect(refreshButton(screen)).toBe(null);
  });

  it('puts the notice back when the delete is undone', async () => {
    const screen = await openPopup();
    await deleteTopRow(screen);

    const undo = [...screen.querySelectorAll<HTMLButtonElement>('.vm-toast button')].find(
      (b) => b.textContent === 'vaultUndo',
    );
    undo?.click();
    await vi.waitFor(() => {
      expect(notice(screen).hidden).toBe(false);
    });
    expect(notice(screen).textContent).toContain('vaultAlreadySaved');
    expect(refreshButton(screen)).not.toBe(null);
  });

  it('takes down the notice that the page has just been saved as well', async () => {
    openPage('https://example.org/new');
    const screen = await openPopup();
    document.querySelector<HTMLButtonElement>('.vm-add-button')?.click();
    await messagesAnswered(mock);
    expect(notice(screen).textContent).toBe('vaultAdded');

    await deleteTopRow(screen);
    expect(notice(screen).hidden).toBe(true);
  });

  it('leaves the notice alone when the row deleted is another page', async () => {
    openPage('https://example.org/other');
    await mock.sendMessage({ type: 'ADD_ACTIVE_TAB' });
    openPage(PAGE);

    const screen = await openPopup();
    expect(refreshButton(screen)).not.toBe(null);

    // Newest first: the row on top is the other page.
    expect(screen.querySelector('.vm-row-open')?.getAttribute('title')).toBe(
      'https://example.org/other',
    );
    await deleteTopRow(screen);
    expect(notice(screen).hidden).toBe(false);
    expect(refreshButton(screen)).not.toBe(null);
  });
});

describe('the rows', () => {
  it('say in full, when pointed at, the folder name there was no room for', async () => {
    const folder = await mock.sendMessage({ type: 'CREATE_FOLDER', title: 'A long folder name' });
    await mock.sendMessage({ type: 'ADD_ACTIVE_TAB', parentId: (folder as { id: string }).id });

    const screen = await openPopup();
    expect(screen.querySelector('.vm-row-path')?.getAttribute('title')).toBe('A long folder name');

    document.querySelector<HTMLButtonElement>('#vm-tab-folders')?.click();
    await messagesAnswered(mock);
    expect(screen.querySelector('.vm-row--folder button')?.getAttribute('title')).toBe(
      'A long folder name',
    );
  });

  it('take an open preview down when they scroll away from under it', async () => {
    URL.createObjectURL = () => 'blob:vaultamark/preview';
    URL.revokeObjectURL = () => undefined;
    await mock.sendMessage({ type: 'SET_SETTINGS', settings: { localThumbnails: true } });
    mock.captureResult = captured();
    await mock.sendMessage({ type: 'ADD_ACTIVE_TAB' });

    const screen = await openPopup();
    screen.querySelector<HTMLButtonElement>('.vm-row-eye')?.click();
    await vi.waitFor(() => {
      expect(screen.querySelector('.vm-thumb-card')).not.toBe(null);
    });

    screen.querySelector('.vm-list')?.dispatchEvent(new Event('scroll'));
    expect(screen.querySelector('.vm-thumb-card')).toBe(null);
  });
});
