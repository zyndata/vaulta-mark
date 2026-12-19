/**
 * Search hits, marked in a row's title.
 *
 * Shared by the manager's list and the quick menu, so a search reads the same in both: the worker
 * answers with the folded terms its query came down to, and this marks where they occur in the text
 * the row is about to show. The matching itself lives in `vault/search.ts`, next to the folding it
 * has to agree with — `beyonce` marks `Beyoncé` because both sides fold the same way.
 */

import { h } from './dom.js';
import { matchRanges } from '../vault/search.js';

/** Wrap every match in `<mark>`, leaving the rest of the string as text nodes. */
export function highlight(text: string, terms: readonly string[]): (Node | string)[] {
  const ranges = matchRanges(text, terms);
  if (ranges.length === 0) return [text];

  const out: (Node | string)[] = [];
  let at = 0;
  for (const range of ranges) {
    if (range.start > at) out.push(text.slice(at, range.start));
    out.push(h('mark', null, text.slice(range.start, range.end)));
    at = range.end;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}
