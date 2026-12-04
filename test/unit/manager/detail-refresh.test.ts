/**
 * The detail pane's *Refresh preview and icon*, and the tier it is offered on (ARCHITECTURE §14.5).
 *
 * The button opens the page and names the popup's *Refresh preview and icon* as the step that
 * finishes the job. On Chrome sync with the "keep thumbnails on this device only" opt-in off — the
 * default — nothing is captured (§14.4) and the popup offers no such button, so here the pane offers
 * neither the button nor the sentence that sends people to it.
 *
 * `src/manager/**` is excluded from the coverage gates as import-time DOM glue; this is here for the
 * reason `dnd.test.ts` is.
 */

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';
import { detailPane } from '../../../src/manager/detail.js';
import type { ItemDetail } from '../../../src/shared/messages.js';
import { ROOT_ID } from '../../../src/vault/types.js';

const ITEM: ItemDetail = {
  id: 'one',
  type: 'bookmark',
  parentId: ROOT_ID,
  title: 'One',
  url: 'https://example.com/one',
  tags: [],
  hasNote: false,
  hasPreview: false,
  createdAt: 1,
  updatedAt: 1,
  note: '',
  path: [],
};

function pane(capturing: boolean): HTMLElement {
  return detailPane({
    item: ITEM,
    selectionCount: 1,
    loadThumb: () =>
      Promise.resolve({
        state: 'none',
        image: null,
        width: 0,
        height: 0,
        ogTitle: null,
        ogDescription: null,
      }),
    refreshPreview: () => undefined,
    capturing,
    save: () => Promise.resolve(),
    open: () => undefined,
    showQr: () => undefined,
    renameFolder: () => undefined,
    deleteFolder: () => undefined,
    inHistory: false,
    forgetHistory: () => undefined,
  });
}

function refreshButton(element: HTMLElement): HTMLButtonElement | null {
  return (
    [...element.querySelectorAll('button')].find((b) => b.textContent === 'thumbRefresh') ?? null
  );
}

beforeEach(() => {
  installChromeMock();
});

afterEach(() => {
  uninstallChromeMock();
});

describe('the detail pane’s refresh', () => {
  it('is offered, with the sentence naming the popup’s button, where previews are captured', () => {
    const element = pane(true);
    expect(refreshButton(element)).not.toBe(null);
    expect(element.textContent).toContain('thumbRefreshExplain');
  });

  it('is not offered where nothing is captured, and neither is the sentence', () => {
    const element = pane(false);
    expect(refreshButton(element)).toBe(null);
    expect(element.textContent).not.toContain('thumbRefreshExplain');
    // The preview section itself stays: a card's words can arrive from a device that captures.
    expect(element.textContent).toContain('thumbHeading');
  });
});
