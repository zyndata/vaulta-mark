/**
 * What a detail pane hands to the one that replaces it (`editsIn`), and what that one takes.
 *
 * Only what was typed and not saved, field by field, and only onto the same item: text typed for
 * one bookmark must never land in another's pane. The repaint around it is `repaint.test.ts`.
 *
 * `src/manager/**` is excluded from the coverage gates; this is here for the reason `dnd.test.ts` is.
 */

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';
import {
  detailPane,
  dropEdits,
  editsIn,
  type DetailDeps,
  type Edits,
} from '../../../src/manager/detail.js';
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

type Patch = Parameters<DetailDeps['save']>[0];

function pane(
  item: ItemDetail | null,
  edits?: Edits,
  save: (patch: Patch) => void = () => undefined,
): HTMLElement {
  return detailPane({
    item,
    selectionCount: item === null ? 0 : 1,
    loadThumb: () =>
      Promise.resolve({ state: 'none', image: null, width: 0, height: 0, ogTitle: null, ogDescription: null }),
    refreshPreview: () => undefined,
    capturing: false,
    save: (patch) => {
      save(patch);
      return Promise.resolve();
    },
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
  // Nothing typed is no edit: kept, it would be laid over a newer value (`paintDetail`).
  expect(editsIn(element)).toBeUndefined();

  box(element, 'note').value = 'typed';
  element.querySelector<HTMLInputElement>('.vm-chip-input')!.value = 'unfinished';
  expect(editsIn(element)).toEqual({ id: 'one', note: 'typed', tag: 'unfinished' });

  // Typed and taken back, but for the tag; then that too. And a field emptied is an edit.
  box(element, 'note').value = ITEM.note;
  expect(editsIn(element)).toEqual({ id: 'one', tag: 'unfinished' });
  element.querySelector<HTMLInputElement>('.vm-chip-input')!.value = '';
  expect(editsIn(element)).toBeUndefined();
  box(element, 'note').value = '';
  expect(editsIn(element)).toEqual({ id: 'one', note: '', tag: '' });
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

it('hands over nothing from a pane whose edits are done with', () => {
  const element = pane(ITEM, { id: 'one', note: 'typed', tag: '' });
  expect(editsIn(element)).toEqual({ id: 'one', note: 'typed', tag: '' });
  dropEdits(element);
  expect(editsIn(element)).toBeUndefined();
});

/* ------------------------------------------------------------------ a tag still in its box */

describe('a tag typed and not made a chip', () => {
  let element: HTMLElement;
  let saved: Patch[];

  function tagBox(): HTMLInputElement {
    return element.querySelector<HTMLInputElement>('.vm-chip-input')!;
  }

  function chips(): (string | null | undefined)[] {
    return [...element.querySelectorAll('.vm-chip')].map((chip) => chip.firstChild?.textContent);
  }

  function button(label: string): HTMLButtonElement {
    return [...element.querySelectorAll('button')].find((found) => found.textContent === label)!;
  }

  beforeEach(() => {
    saved = [];
    element = pane(ITEM, undefined, (patch) => saved.push(patch));
    document.body.append(element);
    tagBox().focus();
    tagBox().value = ' Typed ';
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  // A chip made here moves every button under it, between the mouse going down and coming up.
  it.each(['detailSave', 'detailOpen', 'detailShowQr'])('stays one as %s is pressed', (label) => {
    button(label).focus();
    expect(chips()).toEqual(['news']);
    expect(tagBox().value).toBe(' Typed ');
  });

  it('is saved by Save, once', () => {
    button('detailSave').focus();
    button('detailSave').click();
    expect(saved).toMatchObject([{ tags: ['news', 'typed'] }]);
    expect(tagBox().value).toBe('');

    // Typed again, and pressed again: it is there already.
    tagBox().focus();
    tagBox().value = 'typed';
    button('detailSave').focus();
    element.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(saved.at(-1)).toMatchObject({ tags: ['news', 'typed'] });
  });

  it('becomes one on the way to anything else', () => {
    // The note, which is also where Tab goes on the way to Save.
    box(element, 'note').focus();
    expect(chips()).toEqual(['news', 'typed']);
    expect(tagBox().value).toBe('');
    button('detailSave').focus();
    button('detailSave').click();
    expect(saved).toMatchObject([{ tags: ['news', 'typed'] }]);

    tagBox().focus();
    tagBox().value = 'nowhere';
    tagBox().blur();
    expect(chips()).toEqual(['news', 'typed', 'nowhere']);
  });
});
