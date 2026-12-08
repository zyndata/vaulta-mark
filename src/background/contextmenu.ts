/**
 * The right-click entries — two of the four add entry points (D25).
 *
 * "Add to VaultaMark" on a page or a selection vaults the page you are looking at; "Add link to
 * VaultaMark" vaults the link you right-clicked without opening it. Both are user gestures on the
 * active tab, which is what grants `activeTab` and is why neither needs a host permission.
 *
 * Menus are **recreated from scratch** on every install and browser start. `contextMenus.create`
 * fails with "duplicate id" rather than replacing, and an MV3 worker restarts constantly, so
 * `removeAll()` first is the only shape that is safe to run twice — *in sequence*. Two rebuilds
 * running at once are a different matter, and {@link installContextMenus} is where that is handled.
 *
 * Handlers are injected, as in `commands.ts`: this module has no idea what a vault is, and a test
 * can assert what a click dispatches to without unlocking one.
 */

import { msg } from '../ui/dom.js';

export const MENU_IDS = {
  /** Right-click on a page, or on a text selection. Vaults the page. */
  addPage: 'vm.add-page',
  /** Right-click on a link. Vaults the link's target. */
  addLink: 'vm.add-link',
} as const;

export interface ContextMenuDeps {
  readonly addActiveTab: () => Promise<unknown>;
  readonly addUrl: (url: string, title?: string) => Promise<unknown>;
}

/**
 * The tail of the rebuilds asked for so far. See {@link installContextMenus}.
 *
 * Module scope in an MV3 worker is per-worker-lifetime, which is exactly the scope that needs
 * covering: the overlap this guards against is two events delivered to the *same* worker.
 */
let rebuilding: Promise<void> = Promise.resolve();

/**
 * (Re)create the entries. Safe to call on every worker start, and safe to call twice at once.
 *
 * **Rebuilds are queued rather than run side by side**, which is not decoration. `onInstalled` and
 * `onStartup` both fire when a browser starts up on an extension that was updated while it was
 * closed, and both call this. Interleaved, the two runs go: remove, remove, create, create,
 * *create* — because the second `removeAll()` was already in flight when the first run's items
 * were made, so it removed nothing and its creates landed on top of them. Chrome answers the
 * second pair with `Unchecked runtime.lastError: Cannot create item with duplicate id vm.add-page`
 * (maintainer-reported 2026-08-23) and the menus are left as whichever run won. Sequenced, the
 * later `removeAll()` sees the earlier run's items and clears them, which is the shape the
 * `removeAll`-first design assumed all along.
 *
 * `documentUrlPatterns` is deliberately absent: the entries appear everywhere, including on the
 * pages we refuse to vault, and the refusal explains itself when clicked. Hiding the entry on a
 * `chrome://` page would be tidier and would also make the extension look broken exactly where a
 * new user first tries it.
 */
export function installContextMenus(): Promise<void> {
  // A failed rebuild must not poison the queue: the next caller's job is to rebuild the menus, and
  // it can do that whatever happened to the one before it.
  const run = rebuilding.then(rebuildMenus, rebuildMenus);
  rebuilding = run.catch(() => undefined);
  return run;
}

async function rebuildMenus(): Promise<void> {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: MENU_IDS.addPage,
    title: msg('menuAddPage'),
    contexts: ['page', 'selection'],
  });
  chrome.contextMenus.create({
    id: MENU_IDS.addLink,
    title: msg('menuAddLink'),
    contexts: ['link'],
  });
}

/**
 * Longest selection taken as a link's title: the ceiling `content/og.ts` puts on an `og:title`.
 * In UTF-16 units, as that one is.
 */
const MAX_LINK_TITLE = 300;

/**
 * The selection cleaned into a title, or `undefined` for none (ARCHITECTURE §3.5).
 *
 * `selectionText` is not the link's text. Chrome sends the whole frame selection whenever the
 * right-click lands inside one — the link's own text only when that is all that happens to be
 * selected — and the page chooses what is selected, can hide the highlight, and is not cut short by
 * anything on Chrome's side. So it is page input: format characters (zero-width, direction
 * overrides) go, whitespace and control characters collapse to single spaces, and what is still
 * longer than a title is no title at all, which leaves `titleFor` to fall back to the host. Dropped
 * rather than cut: the first few hundred characters of a selected paragraph make no better a title
 * than that.
 *
 * Here and not in `vault/model.ts`, so a title from an import, a sync or the user's own typing is
 * never cut on its way in.
 */
function linkTitle(selection: string | undefined): string | undefined {
  const text = selection
    ?.replace(/\p{Cf}/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  return text === undefined || text === '' || text.length > MAX_LINK_TITLE ? undefined : text;
}

/** Dispatch one click. Unknown ids are ignored — a menu from a previous version can still fire. */
export async function handleMenuClick(
  info: chrome.contextMenus.OnClickData,
  deps: ContextMenuDeps,
): Promise<void> {
  if (info.menuItemId === MENU_IDS.addLink) {
    const url = info.linkUrl;
    if (url === undefined || url === '') return;
    await deps.addUrl(url, linkTitle(info.selectionText));
    return;
  }
  if (info.menuItemId === MENU_IDS.addPage) await deps.addActiveTab();
}

/**
 * Register the click listener.
 *
 * Called synchronously from the service-worker entry: a context-menu click is one of the events
 * that wakes a dead worker, and MV3 only delivers it to listeners registered during the initial
 * evaluation.
 */
export function registerContextMenuListener(deps: ContextMenuDeps): void {
  chrome.contextMenus.onClicked.addListener((info) => {
    void handleMenuClick(info, deps);
  });
}
