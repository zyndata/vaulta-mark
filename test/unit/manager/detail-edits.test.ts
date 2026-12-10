/**
 * What a detail pane hands to the one that replaces it (`editsIn`), and what that one takes.
 *
 * Only what was typed and not saved, field by field, and only onto the same item: text typed for
 * one bookmark must never land in another's pane. The repaint around it is `repaint.test.ts`.
 *
 * `src/manager/**` is excluded from the coverage gates; this is here for the reason `dnd.test.ts` is.
 */

// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it } from 'vitest';

import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';
import { detailPane, editsIn, type Edits } from '../../../src/manager/detail.js';
import type { ItemDetail } from '../../../src/shared/messages.js';
import { ROOT_ID } from '../../../src/vault/types.js';

const ITEM: ItemDetail = {
  id: 'one',
  type: 'bookmark',
  parentId: ROOT_ID,
  title: 'One',
  url: 'https://example.com/one',
  tags: ['news'],
  hasNote: true,
  hasPreview: false,
  createdAt: 1,
  updatedAt: 1,
  note: 'stored note',
  path: [],
};

function pane(item: ItemDetail | null, edits?: Edits): HTMLElement {
  return detailPane({
    item,
    selectionCount: item === null ? 0 : 1,
    loadThumb: () =>
      Promise.resolve({ state: 'none', image: null, width: 0, height: 0, ogTitle: null, ogDescription: null }),
    refreshPreview: () => undefined,
    capturing: false,
    save: () => Promise.resolve(),
    open: () => undefined,
    showQr: () => undefined,
    renameFolder: () => undefined,
    deleteFolder: () => undefined,
    inHistory: false,
    forgetHistory: () => undefined,
    edits,
  });
}

function box(element: HTMLElement, name: string): HTMLInputElement {
  return element.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
}

beforeEach(() => {
  installChromeMock();
});

afterEach(() => {
  uninstallChromeMock();
});

it('hands over only the fields that were changed', () => {
  const element = pane(ITEM);
  expect(editsIn(element)).toEqual({ id: 'one', tag: '' });

  box(element, 'note').value = 'typed';
  element.querySelector<HTMLInputElement>('.vm-chip-input')!.value = 'unfinished';
  expect(editsIn(element)).toEqual({ id: 'one', note: 'typed', tag: 'unfinished' });
});

it('lays them over the same item, and the item shows through everywhere else', () => {
  const next = pane(
    { ...ITEM, title: 'Renamed elsewhere', updatedAt: 2 },
    { id: 'one', note: 'typed', tags: [], tag: 'half' },
  );
  expect(box(next, 'title').value).toBe('Renamed elsewhere');
  expect(box(next, 'url').value).toBe('https://example.com/one');
  expect(box(next, 'note').value).toBe('typed');
  expect(next.querySelectorAll('.vm-chip')).toHaveLength(0);
  expect(next.querySelector<HTMLInputElement>('.vm-chip-input')!.value).toBe('half');
  // A field emptied on purpose is an edit too, not "nothing typed".
  expect(box(pane(ITEM, { id: 'one', title: '', tag: '' }), 'title').value).toBe('');
});

it('never lays one bookmark’s edits over another’s', () => {
  const other = pane({ ...ITEM, id: 'two', title: 'Two' }, { id: 'one', title: 'typed for one', tag: 'x' });
  expect(box(other, 'title').value).toBe('Two');
  expect(other.querySelector<HTMLInputElement>('.vm-chip-input')!.value).toBe('');
});

it('has nothing to hand over from a pane that shows no item', () => {
  expect(editsIn(pane(null))).toBeUndefined();
  expect(editsIn(null)).toBeUndefined();
});
