/**
 * The toolbar badge — the only way a keyboard shortcut or a context-menu click can say what it did.
 *
 * Neither of those entry points has a window to render into, and the obvious answer,
 * `chrome.notifications`, needs a permission we do not have and will not add for a confirmation
 * message (INV-9, D25). `chrome.action.setBadgeText` needs nothing at all, is visible exactly where
 * the user just clicked, and cannot leak: the text is a single glyph and never contains a title, a
 * URL or a host.
 *
 * The badge clears itself after a moment. If the service worker is torn down first the glyph stays
 * up until the next event, which is untidy and harmless — and preferable to an alarm, whose minimum
 * granularity is thirty seconds and which would still lose the race.
 *
 * One refusal says why in words. An address too long to save (§3.5) has a sentence the add form
 * shows, and from here the only place for it is the button's tooltip — so while `tooLong`'s glyph
 * shows, the tooltip is that sentence (`holdToolbarTitle`, §16.3). It is a fixed `_locales`
 * string, never anything the page supplied. It goes up after its glyph and comes down before it,
 * so a teardown in between can leave the glyph without the sentence, never the sentence alone.
 */

import { holdToolbarTitle } from './appearance.js';

/** How long a confirmation stays on the toolbar button. */
export const BADGE_MS = 2_000;

export type BadgeKind = 'added' | 'duplicate' | 'locked' | 'refused' | 'tooLong';

/** One glyph each. Chrome truncates a badge to about four characters at this font size. */
const GLYPHS: Record<BadgeKind, string> = {
  added: '✓',
  duplicate: '=',
  locked: '🔒',
  refused: '!',
  tooLong: '!',
};

const COLORS: Record<BadgeKind, string> = {
  added: '#1c6b3c',
  duplicate: '#2f4bc4',
  locked: '#5c6370',
  refused: '#b3261e',
  tooLong: '#b3261e',
};

let clearTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Every badge change, one after another.
 *
 * Each is several awaited calls, and two interleaved can split a sentence from its glyph: a clear
 * that has put the tooltip back while a refusal puts up `!` and its sentence, then blanks the glyph.
 */
let queue: Promise<unknown> = Promise.resolve();

function queued(change: () => Promise<void>): Promise<void> {
  const run = queue.then(change);
  queue = run.catch(() => undefined);
  return run;
}

/** Show a confirmation glyph on the toolbar button, then clear it. */
export function flashBadge(kind: BadgeKind): Promise<void> {
  return queued(async () => {
    if (clearTimer !== null) clearTimeout(clearTimer);
    const tooLong = kind === 'tooLong';
    // Down before another glyph replaces the one it explained.
    if (!tooLong) await holdToolbarTitle(null);
    await chrome.action.setBadgeBackgroundColor({ color: COLORS[kind] });
    await chrome.action.setBadgeText({ text: GLYPHS[kind] });
    if (tooLong) await holdToolbarTitle(chrome.i18n.getMessage('errorUrlTooLong'));
    clearTimer = setTimeout(() => {
      clearTimer = null;
      // A torn-down worker's rejection out of a timer fails whatever runs next (`appearance.ts`).
      void clearBadge().catch(() => undefined);
    }, BADGE_MS);
  });
}

/** Clear the badge now. Called at worker start, in case one was left behind by a teardown. */
export function clearBadge(): Promise<void> {
  return queued(async () => {
    if (clearTimer !== null) {
      clearTimeout(clearTimer);
      clearTimer = null;
    }
    await holdToolbarTitle(null);
    await chrome.action.setBadgeText({ text: '' });
  });
}
