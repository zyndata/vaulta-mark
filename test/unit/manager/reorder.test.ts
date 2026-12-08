/**
 * Where a drag or an Alt+arrow in the manager's list puts what it moves (`placeAt`).
 *
 * A folder listing is drawn subfolders first whatever their order keys say, while both kinds share
 * one key order, so the row drawn above a bookmark can be a folder whose key is anywhere among the
 * bookmarks'. The manager used to name every position as "after the row above", which for the first
 * bookmark slot was "after the last folder" — a place nobody could see. These tables pin the rule
 * that replaced it: a position is named by a row of the moved block's own kind.
 *
 * `src/manager/**` is excluded from the coverage gates, and this file is here for the reason
 * `dnd.test.ts` is: the function is arithmetic over rows, with no worker and no DOM.
 */

import { describe, expect, it } from 'vitest';

import { placeAt } from '../../../src/manager/state.js';
import type { ListRow } from '../../../src/shared/messages.js';

function rows(...spec: string[]): ListRow[] {
  // `F…` is a folder and anything else a bookmark, which is all `placeAt` reads besides the id.
  return spec.map((id) => ({
    id,
    type: id.startsWith('F') ? 'folder' : 'bookmark',
    parentId: 'root',
    title: id,
    tags: [],
    hasNote: false,
    hasPreview: false,
    createdAt: 0,
    updatedAt: 0,
  }));
}

const LISTING = rows('F1', 'F2', 'A', 'B', 'C');

describe('a bookmark', () => {
  it('put above the first bookmark lands before it, not after the folder drawn above it', () => {
    expect(placeAt(LISTING, 2, 'bookmark', new Set(['C']))).toEqual({ beforeId: 'A' });
  });

  it('put between two bookmarks lands before the lower one', () => {
    expect(placeAt(LISTING, 3, 'bookmark', new Set(['C']))).toEqual({ beforeId: 'B' });
  });

  it('put below the last bookmark lands after it, skipping the rows that are moving', () => {
    expect(placeAt(LISTING, 5, 'bookmark', new Set(['A']))).toEqual({ afterId: 'C' });
    expect(placeAt(LISTING, 5, 'bookmark', new Set(['C']))).toEqual({ afterId: 'B' });
  });

  it('skips a row of the block that sits where the position is', () => {
    // Dragging A and B onto B's own top edge: B is about to move, so the place is in front of C.
    expect(placeAt(LISTING, 3, 'bookmark', new Set(['A', 'B']))).toEqual({ beforeId: 'C' });
  });
});

describe('a folder', () => {
  it('put below the last folder lands after it, never before the first bookmark', () => {
    // "Before A" would be a folder placed by a bookmark's key: wherever A happens to sit.
    expect(placeAt(LISTING, 2, 'folder', new Set(['F1']))).toEqual({ afterId: 'F2' });
  });

  it('put above the first folder lands before it', () => {
    expect(placeAt(LISTING, 0, 'folder', new Set(['F2']))).toEqual({ beforeId: 'F1' });
  });
});

it('has nowhere to go when nothing of its kind is left but the block itself', () => {
  expect(placeAt(LISTING, 0, 'folder', new Set(['F1', 'F2']))).toBeNull();
  expect(placeAt(rows('A'), 1, 'bookmark', new Set(['A']))).toBeNull();
});

it('reads a listing with no folders in it the way it always did', () => {
  const plain = rows('A', 'B', 'C');
  expect(placeAt(plain, 0, 'bookmark', new Set(['C']))).toEqual({ beforeId: 'A' });
  expect(placeAt(plain, 3, 'bookmark', new Set(['A']))).toEqual({ afterId: 'C' });
});
