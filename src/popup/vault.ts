/**
 * The unlocked popup: add this page, find something, open it in incognito, delete it, undo that.
 *
 * Everything here is a message to the service worker. The popup holds no key, no repository and no
 * copy of the vault beyond the rows currently on screen — it asks for a list, renders it, and
 * throws it away when the window closes, which for a popup is a few seconds later.
 *
 * The two states worth designing rather than defaulting:
 *
 * - **A duplicate is not an error.** Adding a page that is already vaulted answers with the item
 *   that was already there and offers to open it, because that is what the user was going to do.
 * - **A delete is confirmed, and then undoable for eight seconds.** The confirmation is the
 *   project's one dialog (`ui/dialog.ts`), the same question the manager asks; the delete behind it
 *   is real and written through immediately — a popup that closes must not lose it — and undo
 *   restores the tombstone under the same id, so it stays one bookmark rather than becoming two on
 *   the next device.
 *
 * And two lists behind two tabs (ARCHITECTURE §19): **Recent**, newest first, which is what the
 * popup always was, and **Folders**, the manager's tree walked one folder at a time. The filter is
 * the same box over both and always searches the whole vault — a result says which folder it is in
 * instead. "Add this page" saves into the folder on screen, and only while the Folders tab is the
 * one showing it: a save that depended on a folder the user could no longer see would be a save
 * they could not find.
 */

import {
  send,
  type Crumb,
  type ErrorCode,
  type ItemSummary,
  type ListRow,
  type PreviewCapture,
  type StateResponse,
  type ThumbResponse,
} from '../shared/messages.js';
import { confirmDialog, dialogText, offerDialog } from '../ui/dialog.js';
import { append, h, msg, on, render } from '../ui/dom.js';
import { displayHost, faviconImage } from '../ui/favicon.js';
import { highlight } from '../ui/highlight.js';
import { plural } from '../ui/plural.js';
import { ThumbPopover } from '../ui/thumb.js';
import { ROOT_ID, capturesPreviews, type PopupView, type VaultSettings } from '../vault/types.js';

/** How long the undo toast stays up, per PLAN §9 Phase 5. */
const UNDO_MS = 8_000;

/** Keystrokes settle before the vault is searched again. Short enough to feel instant. */
const FILTER_DEBOUNCE_MS = 120;

/**
 * What a bookmark row needs, from either list.
 *
 * `LIST_ITEMS` answers with summaries and `BROWSE_FOLDER` with the manager's `ListRow`s, whose
 * `url` is optional because a folder has none. Narrowing both to this keeps one row builder, one
 * delete and one undo for the two tabs.
 */
interface BookmarkRow {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly hasPreview: boolean;
  readonly folder?: readonly string[];
}

/**
 * Where focus goes once a folder is drawn: its first row, a row by id, the panel, or nowhere new.
 *
 * Rows only when the move was made from the keyboard. A row with focus is drawn highlighted, and
 * after a mouse click that reads as the pointer resting on a row it is nowhere near — so a click
 * puts focus on the panel instead, which draws nothing and still keeps the keyboard in the list
 * rather than dropping it back at the top of the document. `reveal` scrolls a row into view
 * without focusing it: the folder a mouse user just came up out of.
 */
type FocusAfter =
  | { readonly kind: 'first' }
  | { readonly kind: 'row'; readonly id: string }
  | { readonly kind: 'panel'; readonly reveal?: string }
  | null;

/** Breadcrumbs longer than this lose their middle to a "…": the top, the parent and here stay. */
const MAX_CRUMBS = 4;

/** Whether a click came from the keyboard. Enter and Space on a button click with `detail` 0. */
function fromKeyboard(event: Event): boolean {
  return event instanceof UIEvent && event.detail === 0;
}

/**
 * What *Refresh preview and icon* says it did (§14.5).
 *
 * **Two sentences, assembled rather than enumerated.** The two halves fail independently — the
 * common page has an icon and no `og:image` — so a single key per combination would be six
 * strings in English and more in languages with more of them, each saying the same two things in
 * a different order. Each half contributes one finished sentence, and the icon contributes none
 * at all on a tier that keeps no icons: telling somebody a feature they have not turned on did
 * not happen is noise, not an answer.
 *
 * **The picture's sentence is chosen from what the capture came to**, not from `state`: one that
 * could not fetch the picture keeps the old one and answers `ready`, and "This page offered no
 * preview picture." was the answer to everything else — Drive out of reach, a page that never let
 * the script in, a picture it fetched and refused. And the icon says nothing about a page that was
 * never read, for the same reason.
 */
export function refreshNotice(response: ThumbResponse): string {
  const preview = previewSentence(response.capture);
  const read = response.capture !== undefined && READ.has(response.capture);
  const icon = !read
    ? ''
    : response.icon === 'stored'
      ? msg('iconRefreshed')
      : response.icon === 'none'
        ? msg('iconRefreshFailed')
        : '';
  return icon === '' ? preview : `${preview} ${icon}`;
}

/** The outcomes that came of actually reading the page, and so have an icon half to report. */
const READ: ReadonlySet<PreviewCapture> = new Set(['stored', 'none', 'blocked', 'refused']);

function previewSentence(capture: PreviewCapture | undefined): string {
  switch (capture) {
    case 'stored':
      return msg('thumbRefreshed');
    case 'none':
      return msg('thumbRefreshFailed');
    case 'blocked':
      return msg('thumbRefreshBlocked');
    case 'refused':
      return msg('thumbRefreshRefused');
    case 'offline':
      return msg('thumbRefreshOffline');
    case 'off':
      return msg('thumbRefreshOff');
    default:
      return msg('thumbRefreshUnread');
  }
}

export interface VaultScreenDeps {
  readonly state: StateResponse;
  /** Re-ask the worker for everything and re-render the popup. The lock button's path. */
  readonly refresh: () => Promise<void>;
  readonly errorText: (code: ErrorCode) => string;
  readonly patchSettings: (patch: Partial<VaultSettings>) => Promise<void>;
  /**
   * Where "Add this page" goes.
   *
   * The header, filled by this screen rather than by the shell: the button's whole behaviour —
   * duplicates, refusals, the notice it writes into — belongs to the vault screen, and only the
   * vault screen may show it. A lock screen with an add button on it is a lock screen that lies.
   */
  readonly headerSlot: HTMLElement;
  /** Swap the popup over to the settings screen. */
  readonly openSettings: () => void;
  /** What the unlock repaired (§5.4.2), said above everything else until the shell drops it. */
  readonly repaired?: { readonly missing: boolean; readonly evicted: boolean } | null;
}

export function vaultScreen(deps: VaultScreenDeps): HTMLElement {
  /**
   * The floating preview card, hosted on the screen rather than on the list.
   *
   * `.vm-list` is the popup's scrolling box, and a card appended inside it would be clipped by the
   * first row it overhung. The screen is the nearest ancestor that both contains the rows and does
   * not scroll, which is exactly what `position()` in `ui/thumb.ts` measures against.
   */
  const screen = h('div', { class: 'vm-vault' });
  const popover = new ThumbPopover({
    host: screen,
    fetch: async (id) => {
      const response = await send({ type: 'GET_THUMB', id });
      if (response.type === 'ERROR') {
        return { state: 'none', image: null, width: 0, height: 0, ogTitle: null, ogDescription: null };
      }
      return response;
    },
  });

  const notice = h('p', { class: 'vm-notice', role: 'status', hidden: true });
  const listBox = h('ul', { class: 'vm-list' });
  // An open preview is beside its row, and stays there when the row scrolls away.
  on(listBox, 'scroll', () => {
    popover.close();
  });
  const crumbsBox = h('nav', { class: 'vm-crumbs', 'aria-label': msg('popupFolderPath') });
  const summary = h('p', { class: 'vm-small vm-muted vm-count', role: 'status' });
  const toastBox = h('div', { class: 'vm-toast-slot' });
  const filter = h('input', {
    type: 'search',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: msg('vaultFilterPlaceholder'),
    'aria-label': msg('vaultFilterLabel'),
  });

  const addButton = h(
    'button',
    {
      class: 'vm-button vm-button--inline vm-add-button',
      type: 'button',
      onclick: () => {
        void addCurrentPage();
      },
    },
    msg('vaultAddButton'),
  );
  render(deps.headerSlot, addButton);

  let filterTimer: ReturnType<typeof setTimeout> | null = null;
  /** Guards against a slower earlier query landing on top of a later one. */
  let latestList = 0;

  /** Which tab is showing. Starts where the last popup left it: a setting, so it outlives a lock. */
  let view: PopupView = deps.state.settings.popupView;
  /**
   * The folder the Folders tab is showing, or null until the worker has said.
   *
   * Null on the way in on purpose: the worker remembers the folder until the vault locks, and the
   * popup is a new document every time it opens, so the first `BROWSE_FOLDER` asks for "wherever I
   * was" and learns the answer from the breadcrumbs that come back.
   */
  let folderId: string | null = null;
  /** The breadcrumbs of {@link folderId}, outermost first. Empty at the top level. */
  let folderPath: readonly Crumb[] = [];
  let focusAfter: FocusAfter = null;
  /**
   * Set by a move to another folder or tab, so the new list starts at its top. The list box is the
   * same element whatever it shows, and its scroll position would otherwise carry over — leaving
   * the subfolders, which come first, above the fold of a folder that was just opened.
   */
  let moved = false;
  /**
   * The bookmark the notice is about while it says that one is in the vault — already there, or just
   * saved — or `null`.
   *
   * Those are the notices that stay true only for as long as a bookmark exists, and nothing from
   * the worker takes them down when it stops: the popup ignores `VAULT_CHANGED` (`popup.ts`) and
   * re-reads only what it changed itself. Deleting that page's own row from the list under it is
   * the change made here that falsifies them, so the delete asks.
   */
  let noticeAbout: string | null = null;

  const tabs: Record<PopupView, HTMLButtonElement> = {
    recent: tabButton('recent', msg('popupTabRecent')),
    folders: tabButton('folders', msg('popupTabFolders')),
  };
  const tabList = h(
    'div',
    { class: 'vm-tabs', role: 'tablist', 'aria-label': msg('popupTabsLabel') },
    tabs.recent,
    tabs.folders,
  );
  /*
   * One panel for both tabs: what is in it changes, the box does not. The list cannot be the panel
   * itself — a `ul` given `role="tabpanel"` stops being a list, and its rows stop being list items.
   */
  const panel = h(
    'div',
    { class: 'vm-tab-panel', role: 'tabpanel', id: 'vm-tab-panel', tabindex: '-1' },
    crumbsBox,
    listBox,
  );

  function showNotice(text: string | null, kind: 'info' | 'danger' = 'info'): void {
    render(notice, text);
    notice.hidden = text === null;
    notice.classList.toggle('vm-notice--danger', kind === 'danger');
    notice.classList.remove('vm-notice--actions');
    noticeAbout = null;
  }

  /** A notice with actions next to it — "already vaulted", and the way to refresh its preview. */
  function showNoticeWith(text: string, ...actions: HTMLElement[]): void {
    render(notice, h('span', null, text), ...actions);
    notice.hidden = false;
    notice.classList.remove('vm-notice--danger');
    notice.classList.add('vm-notice--actions');
    noticeAbout = null;
  }

  async function reload(): Promise<void> {
    // The rows about to be replaced are what the open card is anchored to. Left alone it would hang
    // over the new list, pointing at a bookmark that is no longer under it.
    popover.close();
    const token = ++latestList;
    const query = filter.value.trim();

    // The Folders tab asks for its folder when there is no search to show instead — and once even
    // with one, if it has never asked, so the breadcrumbs and "Add this page" know where they are.
    if (view === 'folders' && (query === '' || folderId === null)) {
      const response = await send({
        type: 'BROWSE_FOLDER',
        ...(folderId === null ? {} : { folderId }),
      });
      if (token !== latestList) return;
      if (response.type === 'ERROR') {
        failed(response.code);
        return;
      }
      folderPath = response.path;
      folderId = folderPath.at(-1)?.id ?? ROOT_ID;
      paintCrumbs();
      if (query === '') {
        paintFolder(response.items);
        return;
      }
    }

    const response = await send({
      type: 'LIST_ITEMS',
      ...(query === '' ? {} : { query }),
    });
    if (token !== latestList) return;

    if (response.type === 'ERROR') {
      failed(response.code);
      return;
    }

    render(
      listBox,
      ...(response.items.length === 0
        ? [
            h(
              'li',
              { class: 'vm-empty' },
              // An empty vault and an empty result are different situations and read differently.
              query === '' ? msg('vaultEmpty') : msg('vaultNoMatches', [query]),
            ),
          ]
        : response.items.map((item) => row(item, response.terms))),
    );
    summary.textContent =
      response.total > response.items.length
        ? msg('vaultShowingCount', [String(response.items.length), String(response.total)])
        : '';
    settle();
  }

  /** A list that could not be read. */
  function failed(code: ErrorCode): void {
    // A locked vault here means the idle window expired while the popup was open; the shell
    // re-renders on the broadcast, so this only has to not show a stale list.
    render(listBox);
    summary.textContent = '';
    showNotice(deps.errorText(code), 'danger');
  }

  /* ---------------------------------------------------------------- the folders tab */

  /**
   * One folder: its subfolders first, then its bookmarks, in the manager's order.
   *
   * The first bookmark after a run of folders carries a rule above it, so the two kinds read as two
   * groups — the folder rows are places to go and the others are pages to open, and a click means a
   * different thing on each.
   */
  function paintFolder(rows: readonly ListRow[]): void {
    summary.textContent = '';
    if (rows.length === 0) {
      render(
        listBox,
        h(
          'li',
          { class: 'vm-empty' },
          // An empty folder is somewhere to put things; an empty vault is where to start.
          folderPath.length === 0 ? msg('vaultEmpty') : msg('popupFolderEmpty'),
        ),
      );
    } else {
      let folders = 0;
      render(
        listBox,
        ...rows.map((entry, index) => {
          if (entry.type === 'folder') {
            folders += 1;
            return folderRow(entry);
          }
          const { id, title, url, hasPreview } = entry;
          const element = row({ id, title, url: url ?? '', hasPreview }, []);
          if (index > 0 && index === folders) element.classList.add('vm-row--after-folders');
          return element;
        }),
      );
    }
    settle();
  }

  /**
   * A folder row: a button that goes into it.
   *
   * Named by what it shows, like the manager's tree: the title and the number beside it, with the
   * word the number counts — "Recipes, 9 bookmarks" — so the name a screen reader announces
   * contains the text on screen (WCAG 2.5.3). The space between the two spans is what makes that
   * true for the accessibility check as well: without it the visible text is "Recipes9".
   */
  function folderRow(entry: ListRow): HTMLElement {
    const count = entry.descendants ?? 0;
    return h(
      'li',
      { class: 'vm-row vm-row--folder' },
      h(
        'button',
        {
          class: 'vm-row-open',
          type: 'button',
          title: entry.title,
          'data-id': entry.id,
          'aria-label': plural('navCountedLabel', count, [entry.title, String(count)]),
          onclick: (event: Event) => {
            void showFolder(entry.id, fromKeyboard(event) ? { kind: 'first' } : { kind: 'panel' });
          },
        },
        h('span', { class: 'vm-row-folder-icon', 'aria-hidden': 'true' }, '📁'),
        h('span', { class: 'vm-row-text' }, h('span', { class: 'vm-row-title' }, entry.title)),
        ' ',
        h('span', { class: 'vm-row-count vm-small' }, String(count)),
        h('span', { class: 'vm-row-chevron', 'aria-hidden': 'true' }, '›'),
      ),
    );
  }

  /**
   * Where the folder on screen is, and the way back out.
   *
   * Hidden on the Recent tab. On the Folders tab it stays up during a search as well: the results
   * come from the whole vault and say so on each row, but the breadcrumbs still answer "where will
   * Add this page put it", which a search does not change.
   */
  function paintCrumbs(): void {
    crumbsBox.hidden = view !== 'folders';
    const here = folderPath.at(-1);
    addButton.title =
      view === 'folders' && here !== undefined ? msg('popupAddInto', [here.title]) : '';
    if (crumbsBox.hidden) return;

    const parts: Node[] = [];
    if (here !== undefined) {
      parts.push(
        h(
          'button',
          {
            class: 'vm-crumbs-up',
            type: 'button',
            'aria-label': msg('popupFolderUp'),
            title: msg('popupFolderUp'),
            onclick: (event: Event) => {
              void goUp(fromKeyboard(event) ? 'row' : 'panel');
            },
          },
          '←',
        ),
      );
    }
    const trail: Crumb[] = [{ id: ROOT_ID, title: msg('navAllBookmarks') }, ...folderPath];
    // A deep path keeps its ends and folds its middle: past four, every ancestor would be squeezed
    // to a letter and the folder on screen — the one crumb that answers "where am I" — with them.
    const hidden = trail.length > MAX_CRUMBS ? trail.slice(1, -2) : [];
    trail.forEach((crumb, index) => {
      const next = trail[index + 1];
      if (hidden.includes(crumb)) {
        if (crumb !== hidden[0]) return;
        const names = hidden.map((folder) => folder.title).join(' › ');
        parts.push(
          h('span', { class: 'vm-crumb-sep', 'aria-hidden': 'true' }, '›'),
          h(
            'span',
            { class: 'vm-crumb-gap', title: names },
            h('span', { 'aria-hidden': 'true' }, '…'),
            h('span', { class: 'vm-visually-hidden' }, names),
          ),
        );
        return;
      }
      if (index > 0) parts.push(h('span', { class: 'vm-crumb-sep', 'aria-hidden': 'true' }, '›'));
      parts.push(
        next === undefined
          ? h(
              'span',
              { class: 'vm-crumb vm-crumb--here', 'aria-current': 'location', title: crumb.title },
              crumb.title,
            )
          : h(
              'button',
              {
                class: 'vm-crumb',
                type: 'button',
                title: crumb.title,
                onclick: (event: Event) => {
                  // Back up to an ancestor with the keyboard on the folder that was left, which is
                  // the row a person retracing their steps is looking for; a mouse user gets it
                  // scrolled into view instead.
                  void showFolder(
                    crumb.id,
                    fromKeyboard(event)
                      ? { kind: 'row', id: next.id }
                      : { kind: 'panel', reveal: next.id },
                  );
                },
              },
              crumb.title,
            ),
      );
    });
    render(crumbsBox, ...parts);
  }

  /**
   * Show another folder.
   *
   * Going somewhere is a new question, so a search in the filter is dropped rather than carried
   * into a folder it would hide.
   */
  async function showFolder(id: string, focus: FocusAfter): Promise<void> {
    folderId = id;
    focusAfter = focus;
    moved = true;
    filter.value = '';
    await reload();
  }

  /**
   * One level up. `focus` says what to do with focus, which depends on where it was: on the rows
   * or the breadcrumbs about to be redrawn (`row`, back onto the folder that was left), on them by
   * mouse (`panel`), or somewhere that survives the redraw, like the filter (`stay`).
   */
  async function goUp(focus: 'row' | 'panel' | 'stay'): Promise<void> {
    const here = folderPath.at(-1);
    if (here === undefined) return;
    await showFolder(
      folderPath.at(-2)?.id ?? ROOT_ID,
      focus === 'row'
        ? { kind: 'row', id: here.id }
        : focus === 'panel'
          ? { kind: 'panel', reveal: here.id }
          : null,
    );
  }

  /**
   * After a list is drawn: back to its top if it is a new place, and focus where it belongs.
   *
   * The button that was pressed has just been replaced along with every other row, and focus on a
   * removed element falls to the document — Tab would then start again from the top of the popup.
   * A folder with nothing in it hands focus to the way back out instead.
   */
  function settle(): void {
    if (moved) {
      listBox.scrollTop = 0;
      moved = false;
    }
    const target = focusAfter;
    focusAfter = null;
    if (target === null) return;
    const buttons = [...listBox.querySelectorAll<HTMLButtonElement>('.vm-row-open')];
    const byId = (id: string): HTMLButtonElement | undefined =>
      buttons.find((candidate) => candidate.dataset['id'] === id);
    if (target.kind === 'panel') {
      if (target.reveal !== undefined) byId(target.reveal)?.scrollIntoView({ block: 'nearest' });
      panel.focus({ preventScroll: true });
      return;
    }
    const button = target.kind === 'first' ? buttons[0] : byId(target.id);
    (button ?? crumbsBox.querySelector<HTMLButtonElement>('button') ?? filter).focus();
  }

  /* ---------------------------------------------------------------- the tabs */

  function tabButton(which: PopupView, label: string): HTMLButtonElement {
    return h(
      'button',
      {
        class: 'vm-tab',
        type: 'button',
        role: 'tab',
        id: `vm-tab-${which}`,
        'aria-controls': 'vm-tab-panel',
        onclick: () => {
          void switchView(which, false);
        },
      },
      label,
    );
  }

  /** Mark the tab that is showing — selected, and the one Tab reaches (a roving tab stop). */
  function paintTabs(): void {
    for (const which of ['recent', 'folders'] as const) {
      const selected = which === view;
      tabs[which].setAttribute('aria-selected', String(selected));
      tabs[which].tabIndex = selected ? 0 : -1;
    }
    panel.setAttribute('aria-labelledby', tabs[view].id);
    paintCrumbs();
  }

  /**
   * Switch tabs, and remember the choice.
   *
   * Remembered as a setting rather than in the session: which list someone reaches for is a habit,
   * and a habit that reset at every lock would be a tab clicked on every unlock. Sent directly
   * rather than through the shell's `patchSettings`, which repaints the whole popup after it
   * writes — the shell lets the broadcast this causes go by for the same reason (`popup.ts`).
   */
  async function switchView(next: PopupView, moveFocus: boolean): Promise<void> {
    if (moveFocus) tabs[next].focus();
    if (next === view) return;
    view = next;
    moved = true;
    paintTabs();
    void send({ type: 'SET_SETTINGS', settings: { popupView: next } });
    await reload();
  }

  /* ---------------------------------------------------------------- one row */

  function row(item: BookmarkRow, terms: readonly string[]): HTMLElement {
    const open = h(
      'button',
      {
        class: 'vm-row-open',
        type: 'button',
        title: item.url,
        onclick: () => {
          void openItem(item);
        },
      },
      faviconImage(item.url),
      h(
        'span',
        { class: 'vm-row-text' },
        h('span', { class: 'vm-row-title' }, ...highlight(item.title, terms)),
        h(
          'span',
          { class: 'vm-row-host vm-small vm-muted' },
          displayHost(item.url),
          ...whereItIs(item.folder),
        ),
      ),
    );

    const remove = h(
      'button',
      {
        class: 'vm-row-delete',
        type: 'button',
        'aria-label': msg('vaultDeleteLabel', [item.title]),
        title: msg('vaultDeleteLabel', [item.title]),
        onclick: () => {
          void deleteItem(item);
        },
      },
      '×',
    );

    return h('li', { class: 'vm-row' }, open, ...eye(item), remove);
  }

  /**
   * "· 📁 Work › Projects" after the address, for a bookmark that is in a folder.
   *
   * On the Recent tab and in every search, which is where a row's folder is not already on screen
   * in the breadcrumbs. The folder glyph and the dot are drawn, not read; what a screen reader hears
   * instead is "in folder Work › Projects", after the address.
   */
  function whereItIs(folder: readonly string[] | undefined): Node[] {
    if (folder === undefined || folder.length === 0) return [];
    const path = folder.join(' › ');
    return [
      document.createTextNode(' '),
      h(
        'span',
        { class: 'vm-row-path', title: path },
        h('span', { 'aria-hidden': 'true' }, '· 📁 '),
        h('span', { class: 'vm-visually-hidden' }, `${msg('popupInFolder')} `),
        path,
      ),
    ];
  }

  /**
   * The eye that opens a row's preview — nothing at all when there is none to open.
   *
   * Deliberately **not** the manager's arrangement, where an empty same-width `span` sits on every
   * row. There it is load-bearing: the list is windowed and every column after the eye would shift
   * as rows scrolled past. Here the row is a two-item flex with the delete button pinned at the end,
   * so an eye that only sometimes exists moves nothing.
   *
   * It is also a real `button` here, where the manager's is a `span`: the manager's row is an
   * `option` in a `listbox` and may not contain interactive descendants, and this one is an `li`
   * that already holds two buttons. That is worth having — hover is not available to a keyboard, and
   * a focused button answers Enter and Space with the same click that pins the card, so the popup
   * needs no equivalent of the manager's separate `p` binding.
   */
  function eye(item: BookmarkRow): HTMLElement[] {
    if (!item.hasPreview) return [];
    const button = h(
      'button',
      {
        class: 'vm-row-eye',
        type: 'button',
        'aria-label': msg('vaultPreviewLabel', [item.title]),
        title: msg('vaultPreviewLabel', [item.title]),
        onclick: () => {
          popover.toggle(button, item.id);
        },
        onmouseenter: () => {
          popover.hover(button, item.id);
        },
        onmouseleave: () => {
          popover.cancelHover();
        },
      },
      '👁',
    );
    return [button];
  }

  /* ---------------------------------------------------------------- actions */

  async function openItem(item: BookmarkRow): Promise<void> {
    const response = await send({ type: 'OPEN_ITEM', id: item.id });
    if (response.type === 'ERROR') {
      showNotice(deps.errorText(response.code), 'danger');
      return;
    }
    if (response.status === 'needs-incognito-access') {
      // The guided prompt lives on the manager page: it sends the user to a `chrome://` tab and
      // waits for them to come back, and it carries a fallback with a history checkbox under it —
      // neither of which survives in a popup that closes the moment focus leaves it (§9).
      await chrome.tabs.create({
        url: chrome.runtime.getURL(`manager.html#incognito=${encodeURIComponent(item.id)}`),
      });
    }
    window.close();
  }

  /**
   * Save the tab behind the popup — into the folder on screen when the Folders tab is showing one.
   *
   * The notice names the folder, because a bookmark that went somewhere other than the top level is
   * one the user has to be able to find again. A folder that went away while the popup was open (a
   * sync, the manager in another window) fails the add instead of quietly saving it somewhere else,
   * and the list goes back to wherever is still there.
   */
  async function addCurrentPage(): Promise<void> {
    addButton.disabled = true;
    showNotice(null);
    const target = view === 'folders' ? (folderPath.at(-1) ?? null) : null;
    const response = await send({
      type: 'ADD_ACTIVE_TAB',
      ...(target === null ? {} : { parentId: target.id }),
    });
    addButton.disabled = false;

    if (response.type === 'ERROR') {
      const gone = response.code === 'ITEM_NOT_FOUND' || response.code === 'INVALID_MUTATION';
      if (target !== null && gone) {
        showNotice(msg('popupFolderGone', [target.title]), 'danger');
        // Forget the folder rather than re-ask for it by id: with a search in the filter, `reload`
        // would otherwise go straight to the results and leave the breadcrumbs — and the next add —
        // pointing at the folder that has just been reported gone. Asked for afresh, the worker
        // answers with wherever is still there.
        folderId = null;
        await reload();
        return;
      }
      showNotice(deps.errorText(response.code), 'danger');
      return;
    }
    if (response.status === 'duplicate') {
      showAlreadySaved(response.item);
      return;
    }
    showNotice(
      target === null
        ? msg('vaultAdded', [response.item.title])
        : msg('vaultAddedTo', [response.item.title, target.title]),
    );
    noticeAbout = response.item.id;
    filter.value = '';
    await reload();
    if (response.offerThumbnails === true) await offerThumbnails();
  }

  /**
   * "You already have this page" — with the one thing worth doing about it.
   *
   * **This is where re-capturing lives** (§14.5), the preview and the page's own icon together
   * (§10.1, D37). The page is in the tab in front of us and opening this popup was a gesture on it,
   * so `activeTab` covers the injection — the one arrangement in the whole extension where either
   * is possible without a host permission. The manager's button can only open the page and point
   * here.
   *
   * **One button, because there was only ever one request.** The preview and the icon come off the
   * same script in the same page on the same visit; offering them separately meant two injections
   * and two labels for one gesture, and the icon one was the only place in the product that
   * answered a click with instructions for a different click. It is also the moment that reaches a
   * site the user opens exclusively through the vault: those open in incognito, an incognito
   * profile writes no favicon entry, and `_favicon/` will answer with the generic globe for that
   * host for ever.
   *
   * **No "open it" here.** This notice is only ever shown about the page in the tab behind the
   * popup, from either of its two entry points, so the page is already open — and the row for it is
   * in the list below, which is where opening anything belongs.
   *
   * Shown from two places: after an add that turned out to be a duplicate, and on open, from
   * `LOOKUP_ACTIVE_TAB`. The second is what makes the refresh reachable in two clicks instead of
   * three — an instruction that began "press Add this page" to *refresh* something was misread often
   * enough to be reported as the button not working.
   *
   * **No button where nothing is captured** (§14.4) — Chrome sync, with the "keep thumbnails on this
   * device" offer declined or never answered, which is the default. The worker turns that refresh
   * away before the page is touched, and its answer reads exactly like a page with no card, so the
   * button did nothing and then blamed the page: "This page offered no preview picture." The
   * sentence about the page being saved is still true there, and still saves pressing *Add*. The
   * settings are the ones this screen was drawn with, and turning the offer on repaints it.
   *
   * Taken down when the row it is about is deleted from the list below, and put back by the undo.
   */
  function showAlreadySaved(item: ItemSummary): void {
    if (capturesPreviews(deps.state.settings)) {
      showNoticeWith(
        msg('vaultAlreadySaved'),
        h(
          'button',
          {
            class: 'vm-button vm-button--quiet vm-button--inline',
            type: 'button',
            onclick: () => {
              void refreshPreview(item);
            },
          },
          msg('thumbRefresh'),
        ),
      );
    } else {
      showNotice(msg('vaultAlreadySaved'));
    }
    noticeAbout = item.id;
  }

  /**
   * Ask, once, whether the page in front of us is already in the vault.
   *
   * Silent about every failure. There is no tab on a `chrome://` page, no grant on some, and no
   * answer at all while the vault is relocking — none of which the user asked about by opening a
   * popup, so none of which may write a message into it.
   */
  async function announceIfSaved(): Promise<void> {
    const response = await send({ type: 'LOOKUP_ACTIVE_TAB' });
    if (response.type === 'ERROR' || response.item === null) return;
    // A notice that arrived while the user was already reading one stays out of the way.
    if (!notice.hidden) return;
    showAlreadySaved(response.item);
  }

  /** Re-capture the preview and the icon for the page in front of us, from one visit to it. */
  async function refreshPreview(item: ItemSummary): Promise<void> {
    showNotice(msg('thumbRefreshing'));
    const response = await send({ type: 'REFRESH_THUMB', id: item.id });
    if (response.type === 'ERROR') {
      showNotice(deps.errorText(response.code), 'danger');
      return;
    }
    showNotice(refreshNotice(response));
  }

  /**
   * The one-time offer behind "keep thumbnails on this device only" (§14.4).
   *
   * Made after the first successful add on a backend that cannot store pictures, and marked as made
   * **whichever way it is answered** — including by dismissing the dialog. A question that comes back
   * because it was ignored is a question that trains people to ignore it, and the setting is in
   * Settings → Privacy from then on either way.
   *
   * **Except by a lock**, which takes every dialog down (§17.2) and is nobody ignoring anything.
   * Written down as declined, the offer was never made again — on a panic lock too, in the moment
   * before the popup closed itself — so a lock leaves it to the next save from the popup.
   */
  async function offerThumbnails(): Promise<void> {
    const accepted = await offerDialog({
      heading: msg('thumbOfferHeading'),
      body: [dialogText('thumbOfferBody'), dialogText('thumbOfferCost')],
      confirmLabel: msg('thumbOfferConfirm'),
    });
    if (accepted === null) return;
    await deps.patchSettings({ thumbnailsOffered: true, localThumbnails: accepted });
  }

  async function deleteItem(item: BookmarkRow): Promise<void> {
    // The same question, in the same words, as the manager's delete. A "×" beside every row is a
    // target the pointer finds by accident on its way to the row itself, and the undo toast below
    // only helps someone who was looking at the popup when it happened.
    const confirmed = await confirmDialog({
      heading: msg('deleteConfirmHeadingTitled', [item.title]),
      body: [dialogText('deleteConfirmBody')],
      confirmLabel: msg('deleteConfirmButton'),
      danger: true,
    });
    if (!confirmed) return;

    const response = await send({ type: 'DELETE_ITEMS', ids: [item.id] });
    if (response.type === 'ERROR') {
      showNotice(deps.errorText(response.code), 'danger');
      return;
    }
    // Left up, "already in your vault" or "Saved" sat above the toast saying the page had just been
    // deleted, and the first one's button asked the worker to refresh a bookmark that was gone.
    const wasNoticed = noticeAbout === item.id;
    if (wasNoticed) showNotice(null);
    await reload();
    showUndoToast(item, wasNoticed);
  }

  /** `renotice`: the delete took down the notice that the page is in the vault, so an undo asks again. */
  function showUndoToast(item: BookmarkRow, renotice: boolean): void {
    const toast = h(
      'div',
      // The window the undo is open for is drawn rather than described: `--vm-undo-ms` drives the
      // filling bar in `ui/styles.css`, and it comes from the same constant as the timer below so
      // the bar cannot fill while the button still works, or the other way round.
      { class: 'vm-toast vm-toast--timed', role: 'status', style: `--vm-undo-ms: ${String(UNDO_MS)}ms` },
      h('span', null, msg('vaultDeleted', [item.title])),
      h(
        'button',
        {
          class: 'vm-button vm-button--quiet vm-button--inline',
          type: 'button',
          onclick: () => {
            void (async () => {
              render(toastBox);
              const response = await send({ type: 'RESTORE_ITEMS', ids: [item.id] });
              if (response.type === 'ERROR') showNotice(deps.errorText(response.code), 'danger');
              await reload();
              // Asked again rather than redrawn from the row: the lookup is what puts this notice
              // up everywhere else, and it answers for what the restore actually left.
              if (renotice && response.type !== 'ERROR') await announceIfSaved();
            })();
          },
        },
        msg('vaultUndo'),
      ),
    );
    render(toastBox, toast);
    setTimeout(() => {
      if (toast.isConnected) render(toastBox);
    }, UNDO_MS);
  }

  /* ---------------------------------------------------------------- assembly */

  filter.addEventListener('input', () => {
    if (filterTimer !== null) clearTimeout(filterTimer);
    filterTimer = setTimeout(() => {
      filterTimer = null;
      void reload();
    }, FILTER_DEBOUNCE_MS);
  });

  /*
   * Backspace in an empty filter goes up a folder, the way it does in a file dialog. Not on a held
   * key: someone holding Backspace to clear a long search would otherwise keep going, up through
   * every folder above them, once the text ran out.
   */
  filter.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key !== 'Backspace' || event.repeat || filter.value !== '') return;
    if (view !== 'folders' || folderPath.length === 0) return;
    event.preventDefault();
    void goUp('stay');
  });

  // Alt+← goes up from anywhere on the screen — the browser's own "back", which a popup has no use
  // for. The keyboard follows only if it was on the rows being replaced.
  //
  // Not from a filter with text in it: on macOS Option+← is "back one word" in every text field,
  // and taking it over would empty the search being edited.
  screen.addEventListener('keydown', (event: KeyboardEvent) => {
    if (!event.altKey || event.key !== 'ArrowLeft') return;
    if (view !== 'folders' || folderPath.length === 0) return;
    if (event.target === filter && filter.value !== '') return;
    event.preventDefault();
    const active = document.activeElement;
    const onRows = active !== null && (listBox.contains(active) || crumbsBox.contains(active));
    void goUp(onRows ? 'row' : 'stay');
  });

  // The arrows move between the two tabs and switch as they go (WAI-ARIA tabs, automatic
  // activation: drawing a list is cheap, so there is no reason to make the keyboard press Enter as
  // well).
  // Unmodified keys only — Alt+← belongs to "up a folder" below, and must reach it unchanged.
  tabList.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const next: PopupView | null =
      event.key === 'ArrowLeft' || event.key === 'ArrowRight'
        ? view === 'recent'
          ? 'folders'
          : 'recent'
        : event.key === 'Home'
          ? 'recent'
          : event.key === 'End'
            ? 'folders'
            : null;
    if (next === null) return;
    event.preventDefault();
    void switchView(next, true);
  });

  paintTabs();
  void reload();
  void announceIfSaved();

  append(
    screen,
    /*
     * A heading nobody sees, and the only thing that names this screen.
     *
     * The popup's three states — create, unlock, unlocked — differ visually by what is in them, and
     * for a screen reader they differed by nothing at all: `h1` is the wordmark on all three, and
     * below it the unlocked one is a search box and a list. So the answer to "where am I" was
     * "VaultaMark", which is also the answer on the locked screen. `vm-visually-hidden` rather than
     * `hidden`, because `hidden` takes it out of the accessibility tree along with the pixels.
     */
    h('h2', { class: 'vm-visually-hidden' }, msg('unlockedHeading')),
    // Its own line rather than `notice`, which the add button and the "already saved" lookup write
    // into: this one is about the unlock, and stays for as long as the shell keeps passing it.
    deps.repaired != null &&
      h(
        'p',
        { class: `vm-notice${deps.repaired.missing ? ' vm-notice--danger' : ''}`, role: 'status' },
        msg(deps.repaired.missing ? 'unlockRepairedMissing' : 'unlockRepaired'),
      ),
    // Beside it, and only with it: what the repair took to make its room (§5.4.2).
    deps.repaired?.evicted === true &&
      h('p', { class: 'vm-notice', role: 'status' }, msg('unlockRepairedEvicted')),
    notice,
    h('div', { class: 'vm-field vm-field--filter' }, filter),
    tabList,
    panel,
    summary,
    toastBox,
    footer(deps),
  );
  return screen;
}

/* ------------------------------------------------------------------ footer */

/**
 * Lock, manager, settings — the three things that are not a bookmark.
 *
 * All three are words. A gear glyph is only obvious to people who have already learned it, and one
 * icon between two labelled buttons reads as a different *kind* of control rather than as the third
 * member of a row. Spread across the full width rather than centred as a group, so each one sits in
 * a fixed place the pointer can learn.
 *
 * The order is left-to-right by how far each one takes you: locking keeps you here, the manager is
 * the same vault in a bigger window, settings is somewhere else entirely.
 */
function footer(deps: VaultScreenDeps): HTMLElement {
  return h(
    'div',
    { class: 'vm-footer' },
    h(
      'button',
      {
        class: 'vm-button vm-button--danger vm-button--inline',
        type: 'button',
        onclick: () => {
          void (async () => {
            await send({ type: 'LOCK' });
            await deps.refresh();
          })();
        },
      },
      msg('unlockedLockButton'),
    ),
    h(
      'button',
      {
        class: 'vm-button vm-button--quiet vm-button--inline',
        type: 'button',
        onclick: () => {
          void (async () => {
            // A tab rather than the `<a target="_blank">` this used to be: the popup closes the
            // moment focus leaves it, and closing it ourselves afterwards is the difference
            // between one manager tab and one manager tab plus a popup that outlived its window.
            await chrome.tabs.create({ url: chrome.runtime.getURL('manager.html') });
            window.close();
          })();
        },
      },
      msg('popupOpenManager'),
    ),
    h(
      'button',
      {
        class: 'vm-button vm-button--quiet vm-button--inline',
        type: 'button',
        onclick: deps.openSettings,
      },
      msg('settingsHeading'),
    ),
  );
}
