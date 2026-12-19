/** The conflict screen: whatever the two sides differ in is on both of them. */

// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it } from 'vitest';

import { conflictScreen } from '../../../src/manager/sync.js';
import type { ConflictSide, ConflictView } from '../../../src/shared/messages.js';
import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';

const SIDE: ConflictSide = {
  deleted: false,
  title: 'Recipes',
  url: 'https://example.com/',
  note: '',
  tags: [],
  folder: '',
  updatedAt: 0,
};

/** The rows of both sides: the field, its value, and whether it is marked as different. */
function sides(
  fields: readonly string[],
  mine: Partial<ConflictSide>,
  theirs: Partial<ConflictSide>,
): [string | null | undefined, string | null | undefined, boolean][][] {
  const conflict: ConflictView = {
    id: 'one',
    kind: 'field',
    fields,
    mine: { ...SIDE, ...mine },
    theirs: { ...SIDE, ...theirs },
    canKeepBoth: true,
    detectedAt: 0,
  };
  const screen = conflictScreen({
    conflicts: [conflict],
    resolve: () => undefined,
    onBack: () => undefined,
  });
  return [...screen.querySelectorAll('.vm-conflict-side')].map((side) =>
    [...side.querySelectorAll('.vm-conflict-field')].map((row) => [
      row.firstElementChild?.textContent,
      row.lastElementChild?.textContent,
      row.classList.contains('is-changed'),
    ]),
  );
}

beforeEach(() => {
  installChromeMock();
});

afterEach(() => {
  uninstallChromeMock();
});

const SAME = [
  ['conflictFieldTitle', 'Recipes', false],
  ['conflictFieldUrl', 'https://example.com/', false],
];

it.each<[string, string, Partial<ConflictSide>, string, string]>([
  ['parentId', 'conflictFieldFolder', { folder: 'Kitchen' }, 'Kitchen', 'detailAtTopLevel'],
  ['note', 'conflictFieldNote', { note: 'With less salt' }, 'With less salt', 'conflictFieldEmpty'],
  ['tags', 'conflictFieldTags', { tags: ['food', 'home'] }, 'food, home', 'conflictFieldEmpty'],
])('says of a side with no %s that it has none', (field, label, value, shown, empty) => {
  expect(sides([field], value, {})).toEqual([
    [...SAME, [label, shown, true]],
    [...SAME, [label, empty, true]],
  ]);
  expect(sides([field], {}, value)).toEqual([
    [...SAME, [label, empty, true]],
    [...SAME, [label, shown, true]],
  ]);
});

it('leaves out what neither side has', () => {
  expect(sides(['title'], { title: 'Cakes' }, {})).toEqual([
    [['conflictFieldTitle', 'Cakes', true], SAME[1]],
    [['conflictFieldTitle', 'Recipes', true], SAME[1]],
  ]);
});
