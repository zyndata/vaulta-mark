/**
 * The detail pane: everything about one item, and the only place any of it is edited.
 *
 * Edits are **explicit**. There is a Save button, and nothing is written until it is pressed. A
 * pane that saved as you typed would be pleasant right up to the first time someone selected the
 * wrong row and started typing over a note — and there is no version history to get it back from.
 *
 * So what is typed and not yet saved outlives a repaint it did not ask for. The pane is rebuilt
 * whenever the bookmark changes — in another window, by a sync, by a preview refresh — and a
 * rebuild used to refill every field from the vault, over a note half-written into it, which Save
 * then wrote back as it had been. The pane being replaced hands over what was typed into it
 * (`editsIn`), and the new one lays that over the item field by field: a field the user changed
 * keeps their text, the caret with it, and a field they left alone shows the change. Only over the
 * same item: when a change takes the bookmark out of the list the pane empties, and the manager
 * keeps the edits for the next time that bookmark is shown (`paintDetail` in `app.ts`).
 *
 * The tag input is a chip field rather than a comma-separated string, because tags are normalized
 * on the way in (lowercased, whitespace collapsed, deduped) and a text box would show the user
 * something different from what was stored the moment they pressed Save.
 *
 * This is also where a *folder* is renamed and deleted. The sidebar navigates; properties live
 * here, so there is one place to learn rather than two.
 */

import { h, msg, on, render } from '../ui/dom.js';
import { plural } from '../ui/plural.js';
import { inlinePreview, type ThumbData } from '../ui/thumb.js';
import type { ItemDetail } from '../shared/messages.js';
import { MAX_NOTE_LENGTH } from '../vault/types.js';

export interface DetailDeps {
  /** The single selected item, or `null` when zero or many are selected. */
  readonly item: ItemDetail | null;
  readonly selectionCount: number;
  /** The preview, fetched when the pane is built. Not part of `ItemDetail`: it is 40 KB. */
  readonly loadThumb: (id: string) => Promise<ThumbData>;
  /**
   * "Refresh preview and icon" was clicked (§14.5, §10.1).
   *
   * Named for what it is rather than for what it does, because what it *finishes* by doing is open
   * the page — re-capturing needs the page loaded and needs the `activeTab` grant that only a
   * gesture on that tab creates, and this window is not that tab. It still does everything it can
   * from here first, so the click is an action rather than an instruction. The pane says so in
   * words before the button is pressed.
   *
   * One button rather than two, matching the popup: the preview and the icon are one question —
   * "this row is showing the wrong thing, fix it" — and splitting them meant a second button whose
   * whole answer, on the site it existed for, was a paragraph telling you to press the first one.
   */
  readonly refreshPreview: (item: ItemDetail) => void;
  /**
   * Whether this device captures previews at all (§14.4) — `capturesPreviews` over the settings.
   *
   * Where it does not, the refresh is not offered here: the button can only open the page and name
   * the popup's *Refresh preview and icon* as the step that finishes the job, and the popup offers
   * no such button on that tier, because there is nothing it could capture.
   */
  readonly capturing: boolean;
  readonly save: (patch: {
    title: string;
    url?: string;
    note: string | null;
    tags: string[] | null;
  }) => Promise<void>;
  readonly open: (id: string) => void;
  /**
   * "Show QR code" was pressed (§17).
   *
   * The dialog is raised by the caller rather than from here, because it needs `openDialog` and
   * this file builds a pane — the same seam every other action in it uses.
   */
  readonly showQr: (item: ItemDetail) => void;
  readonly renameFolder: (item: ItemDetail) => void;
  readonly deleteFolder: (item: ItemDetail) => void;
  /**
   * Chrome's history still holds a visit to this page (§12.6).
   *
   * Not part of `ItemDetail`: it is a fact about the browser rather than about the bookmark, it
   * needs an optional permission to be known at all, and it changes without the vault changing.
   */
  readonly inHistory: boolean;
  /** Delete this one page's history entries. Confirms and reports; the pane only offers it. */
  readonly forgetHistory: (item: ItemDetail) => void;
  /** What was typed for this item and not saved: in the pane this one replaces, or an earlier one. */
  readonly edits?: Edits | undefined;
}

/** What was typed into a pane and not saved: each field that differs from the item it showed. */
export interface Edits {
  readonly id: string;
  readonly title?: string;
  readonly url?: string;
  readonly note?: string;
  readonly tags?: readonly string[];
  /** A tag typed into the chip box and not yet made a chip. */
  readonly tag: string;
}

let editReaders = new WeakMap<Element, () => Edits>();

/** The unsaved edits in `pane`: `undefined` when nothing was typed, or `detailPane` did not build it. */
export function editsIn(pane: Element | null): Edits | undefined {
  const edits = pane === null ? undefined : editReaders.get(pane)?.();
  // The id and the tag box are always in it.
  return edits?.tag === '' && Object.keys(edits).length === 2 ? undefined : edits;
}

/** What is in `pane` is done with — saved, or deleted: it is nobody's edit any more. */
export function dropEdits(pane: Element): void {
  editReaders.delete(pane);
}

/** So is what is in any pane, on the page or off it: each reader holds the bookmark it compares with. */
export function dropAllEdits(): void {
  editReaders = new WeakMap();
}

export function detailPane(deps: DetailDeps): HTMLElement {
  const aside = h('aside', { class: 'vm-detail', 'aria-label': msg('detailLabel') });

  if (deps.item === null) {
    render(
      aside,
      h(
        'p',
        { class: 'vm-muted' },
        deps.selectionCount > 1
          ? plural('detailMany', deps.selectionCount, [String(deps.selectionCount)])
          : msg('detailNothing'),
      ),
    );
    return aside;
  }

  const item = deps.item;
  const isFolder = item.type === 'folder';
  const kept = deps.edits?.id === item.id ? deps.edits : undefined;

  // Named so a repaint can find the one the keyboard was in (`renderKeepingFocus`).
  const title = h('input', {
    type: 'text',
    name: 'title',
    value: kept?.title ?? item.title,
    autocomplete: 'off',
  });
  const url = h('input', {
    type: 'text',
    name: 'url',
    value: kept?.url ?? item.url ?? '',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const note = h('textarea', { name: 'note', rows: 6, maxlength: MAX_NOTE_LENGTH });
  note.value = kept?.note ?? item.note;

  const counter = h('p', { class: 'vm-hint vm-small vm-muted' });
  const updateCounter = (): void => {
    counter.textContent = msg('detailNoteCount', [
      String(note.value.length),
      String(MAX_NOTE_LENGTH),
    ]);
  };
  on(note, 'input', updateCounter);
  updateCounter();

  const tags = tagField(kept?.tags ?? item.tags, kept?.tag);
  const save = h('button', { class: 'vm-button', type: 'submit' }, msg('detailSave'));

  editReaders.set(aside, () => {
    const chips = tags.value();
    return {
      id: item.id,
      ...(title.value === item.title ? {} : { title: title.value }),
      ...(url.value === (item.url ?? '') ? {} : { url: url.value }),
      ...(note.value === item.note ? {} : { note: note.value }),
      ...(chips.join('\n') === item.tags.join('\n') ? {} : { tags: chips }),
      tag: tags.typed(),
    };
  });

  const form = h(
    'form',
    {
      class: 'vm-detail-form',
      onsubmit: (event: Event) => {
        event.preventDefault();
        void (async () => {
          save.disabled = true;
          // Before the tags are read: the press that took the focus out of the box left it as typed.
          tags.commit();
          const next = tags.value();
          // The outcome is reported through the page's live region, not from here: a successful
          // save reloads the vault, and reloading rebuilds this pane — so anything written to an
          // element inside it lands on a node that has already been replaced.
          await deps.save({
            title: title.value,
            ...(isFolder ? {} : { url: url.value }),
            note: note.value === '' ? null : note.value,
            tags: next.length === 0 ? null : next,
          });
          save.disabled = false;
        })();
      },
    },
    field('detailFieldTitle', title),
    isFolder ? null : field('detailFieldUrl', url),
    isFolder ? null : field('detailFieldTags', tags.element),
    isFolder ? null : field('detailFieldNote', note, counter),
    save,
  );

  render(
    aside,
    h(
      'p',
      { class: 'vm-small vm-muted' },
      item.path.length === 0
        ? msg('detailAtTopLevel')
        : msg('detailInFolder', [item.path.map((crumb) => crumb.title).join(' / ')]),
    ),
    form,
    isFolder
      ? h(
          'div',
          { class: 'vm-detail-actions' },
          h(
            'button',
            {
              type: 'button',
              class: 'vm-button vm-button--quiet vm-button--inline',
              onclick: () => {
                deps.renameFolder(item);
              },
            },
            msg('folderRename'),
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'vm-button vm-button--danger vm-button--inline',
              onclick: () => {
                deps.deleteFolder(item);
              },
            },
            msg('folderDelete'),
          ),
        )
      : h(
          'div',
          { class: 'vm-detail-actions' },
          h(
            'button',
            {
              type: 'button',
              class: 'vm-button vm-button--quiet vm-button--inline',
              onclick: () => {
                deps.open(item.id);
              },
            },
            msg('detailOpen'),
          ),
          // Beside "Open in incognito" because it is the other way of getting to the page, and it
          // is a button rather than a drawn code because a QR sitting in the pane would be this
          // bookmark's address on screen for anyone who walked past (§17).
          h(
            'button',
            {
              type: 'button',
              class: 'vm-button vm-button--quiet vm-button--inline',
              onclick: () => {
                deps.showQr(item);
              },
            },
            msg('detailShowQr'),
          ),
        ),
    isFolder || !deps.inHistory ? null : historySection(item, deps),
    isFolder ? null : previewSection(item, deps),
    isFolder
      ? null
      : h(
          'p',
          { class: 'vm-small vm-muted' },
          plural('detailStats', item.openCount ?? 0, [
            new Date(item.createdAt).toLocaleDateString(),
            String(item.openCount ?? 0),
          ]),
        ),
  );

  return aside;
}

/**
 * "This page is still in Chrome's history", and the one button that fixes it (§12.6).
 *
 * Present only when there is something to delete, which is what makes it worth reading: a section
 * that was always there saying "nothing to do" would be a section people stop seeing. The warning
 * triangle on the row is the same fact from across the window, and this is the only place it can be
 * acted on — a row is an `option` in a listbox and may hold nothing that can be clicked.
 *
 * The scope is **this page**, and the copy says so, because the settings screen's cleanup is the
 * one that works site by site and the difference between the two is the whole reason both exist.
 */
function historySection(item: ItemDetail, deps: DetailDeps): HTMLElement {
  return h(
    'section',
    { class: 'vm-detail-history' },
    h('p', { class: 'vm-notice vm-notice--warning' }, msg('detailInHistory')),
    h('p', { class: 'vm-hint vm-small vm-muted' }, msg('detailInHistoryHint')),
    h(
      'button',
      {
        type: 'button',
        class: 'vm-button vm-button--quiet vm-button--inline',
        onclick: () => {
          deps.forgetHistory(item);
        },
      },
      msg('detailForgetHistory'),
    ),
  );
}

/**
 * The preview, and the plain sentence about what refreshing it costs.
 *
 * Painted asynchronously into a slot rather than awaited before the pane is built: the picture may
 * be a Drive round trip away (§14.6), and a detail pane that waited for it would be a detail pane
 * that stutters every time the selection moves. The slot keeps its shape while it is empty.
 *
 * Nothing here fetches unless the item claims a picture — `hasPreview` is the whole of what a render
 * is allowed to know without asking (INV-4).
 */
function previewSection(item: ItemDetail, deps: DetailDeps): HTMLElement {
  const slot = h('div', { class: 'vm-thumb-slot' });

  if (item.hasPreview) {
    void (async () => {
      const data = await deps.loadThumb(item.id);
      // The pane is rebuilt on every selection change, so by the time this resolves the element may
      // no longer be on the page. Painting into a detached node is harmless; releasing the object
      // URL when it is, is not optional.
      const card = inlinePreview(data);
      if (slot.isConnected) render(slot, card.element);
      else card.release();
    })();
  } else {
    slot.append(h('p', { class: 'vm-thumb-absent vm-small vm-muted' }, msg('thumbNone')));
  }

  return h(
    'section',
    { class: 'vm-detail-preview' },
    h('h3', { class: 'vm-small' }, msg('thumbHeading')),
    slot,
    deps.capturing
      ? h('p', { class: 'vm-hint vm-small vm-muted' }, msg('thumbRefreshExplain'))
      : null,
    deps.capturing
      ? h(
          'button',
          {
            type: 'button',
            class: 'vm-button vm-button--quiet vm-button--inline',
            onclick: () => {
              deps.refreshPreview(item);
            },
          },
          msg('thumbRefresh'),
        )
      : null,
  );
}

function field(labelKey: string, control: HTMLElement, extra?: HTMLElement): HTMLElement {
  return h('label', { class: 'vm-field' }, h('span', null, msg(labelKey)), control, extra ?? null);
}

/* ------------------------------------------------------------------ tag chips */

interface TagField {
  readonly element: HTMLElement;
  value(): string[];
  /** What is in the box and not yet a chip. */
  typed(): string;
  /** Make a chip of what is in the box. */
  commit(): void;
}

/**
 * A chip input over the tags of one item.
 *
 * Enter and comma commit the typed tag; Backspace on an empty box removes the last chip, which is
 * the behaviour everyone has already learned from every other chip input. Normalization is left to
 * the model — the field only trims and drops duplicates, so what is shown here is what will be
 * stored, without re-implementing the rules in a second place.
 */
function tagField(initial: readonly string[], typed = ''): TagField {
  let tags = [...initial];

  const chips = h('span', { class: 'vm-chips' });
  const input = h('input', {
    type: 'text',
    class: 'vm-chip-input',
    value: typed,
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: msg('detailTagsPlaceholder'),
    'aria-label': msg('detailFieldTags'),
  });

  const paint = (): void => {
    render(
      chips,
      ...tags.map((tag) =>
        h(
          'span',
          { class: 'vm-chip' },
          tag,
          h(
            'button',
            {
              type: 'button',
              class: 'vm-chip-remove',
              'aria-label': msg('detailRemoveTag', [tag]),
              onclick: () => {
                tags = tags.filter((entry) => entry !== tag);
                paint();
              },
            },
            '×',
          ),
        ),
      ),
    );
  };
  paint();

  const commit = (): void => {
    const typed = input.value.trim().toLowerCase();
    input.value = '';
    if (typed === '' || tags.includes(typed)) return;
    tags.push(typed);
    paint();
  };

  on(input, 'keydown', (event: KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ',') {
      // Enter inside a form submits it; committing a tag is not submitting the item.
      event.preventDefault();
      commit();
      return;
    }
    if (event.key === 'Backspace' && input.value === '' && tags.length > 0) {
      tags.pop();
      paint();
    }
  });
  /*
   * A tag typed and walked away from still counts — except to press a button. The focus leaves the
   * box as the mouse goes *down*, and a new chip moves everything under it: the button was gone by
   * the time the mouse came up, and the press did nothing. Save makes the chip itself; after any
   * other button the tag is still in the box.
   */
  on(input, 'blur', (event: FocusEvent) => {
    if (!(event.relatedTarget instanceof HTMLButtonElement)) commit();
  });

  return {
    element: h('span', { class: 'vm-tag-field' }, chips, input),
    value: () => [...tags],
    typed: () => input.value,
    commit,
  };
}
