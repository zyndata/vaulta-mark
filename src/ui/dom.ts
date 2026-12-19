/**
 * The whole UI kit: a handful of DOM helpers instead of a framework (D3).
 *
 * A popup that has to paint a lock screen in one frame does not need a virtual DOM, and a security
 * tool whose selling point is that you can read all of it does not need 40 KB of runtime it did not
 * write. What the UI actually needs is: build an element tree, replace a region of the document,
 * read a localized string, and re-render when something changes. That is this file.
 *
 * `virtual-list.ts` (Phase 6) is the only other thing planned here.
 */

export type Child = Node | string | number | false | null | undefined;

type Listener = (event: Event) => void;

/**
 * Attributes, plus `onclick`-style listeners.
 *
 * `false` and `undefined` drop the attribute entirely, so `{ disabled: isBusy }` reads the way it
 * looks; `true` sets it to the empty string, which is how HTML spells a boolean attribute.
 */
export type Attrs = Record<string, string | number | boolean | Listener | undefined>;

/** The listeners on each element, for {@link unlisten}. */
const listeners = new WeakMap<Element, [type: string, handler: Listener][]>();

/**
 * Listen on an element.
 *
 * The way to do it on anything drawn from the vault, and what `h` does with an `onclick`: a listener
 * holds whatever it was written over, and only one set up here can be taken off again when the page
 * has to let go of what it drew. Written down rather than tied to one `AbortSignal` for them all,
 * which was measured to make each repaint of the list a tenth slower.
 */
export function on<K extends keyof HTMLElementEventMap>(
  element: HTMLElement,
  type: K,
  handler: (event: HTMLElementEventMap[K]) => void,
): void {
  element.addEventListener(type, handler);
  const own = listeners.get(element);
  if (own === undefined) listeners.set(element, [[type, handler as Listener]]);
  else own.push([type, handler as Listener]);
}

/** Take every listener off an element that was set up here (§7.4). */
export function unlisten(element: Element): void {
  for (const [type, handler] of listeners.get(element) ?? []) {
    element.removeEventListener(type, handler);
  }
  listeners.delete(element);
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === false) continue;
    if (typeof value === 'function') {
      const type = name.replace(/^on/, '').toLowerCase();
      on(element, type as keyof HTMLElementEventMap, value);
      continue;
    }
    element.setAttribute(name, value === true ? '' : String(value));
  }
  append(element, ...children);
  return element;
}

/** Append children, skipping the falsy ones so `cond && h(…)` works inline. */
export function append(parent: ParentNode, ...children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.append(child instanceof Node ? child : String(child));
  }
}

/** Replace everything under `parent`. The only way this kit updates the document. */
export function render(parent: ParentNode, ...children: Child[]): void {
  parent.replaceChildren();
  append(parent, ...children);
}

/**
 * {@link render}, leaving the keyboard where it was.
 *
 * A browser hands the focus of a removed element to `<body>`, so a region rebuilt under the
 * keyboard left the next key going nowhere — → on a folder rebuilt the tree, and ↓ after it did
 * nothing. The focused element is found again in the new content by what it *is*: its `data-key`,
 * its `id`, its `name`, its `title`, its `aria-label`, or else its text — not by its place, which a
 * new sibling above it moves. Where nothing matches, or the match is now disabled, `fallback` gets it.
 * The caret goes back too, for a text field the user was typing in.
 */
export function renderKeepingFocus(
  parent: HTMLElement,
  fallback: (() => HTMLElement | null) | null,
  ...children: Child[]
): void {
  const was = document.activeElement as HTMLInputElement | null;
  const inside = was !== null && parent.contains(was);
  render(parent, ...children);
  if (!inside || document.activeElement === was) return;
  const key = focusKey(was);
  const next =
    [...parent.querySelectorAll<HTMLInputElement>(was.tagName)].find(
      (element) => !element.disabled && focusKey(element) === key,
    ) ?? fallback?.();
  next?.focus();
  // Only a text box has a caret: `selectionStart` is `null` on other inputs and absent elsewhere,
  // and setting one there throws.
  if (next === was || next?.tagName !== was.tagName || typeof was.selectionStart !== 'number') return;
  (next as HTMLInputElement).setSelectionRange(was.selectionStart, was.selectionEnd);
  next.scrollTop = was.scrollTop;
}

function focusKey(element: Element): string {
  const named = ['data-key', 'id', 'name', 'title', 'aria-label']
    .map((attribute) => element.getAttribute(attribute))
    .find((value) => value !== null);
  return named ?? element.textContent;
}

/**
 * `querySelector` that throws instead of returning `null`.
 *
 * A missing element is a bug in the HTML shipped alongside this code, not a runtime condition, and
 * a thrown error names it where `null` would surface three frames later as something else.
 */
export function qs(root: ParentNode, selector: string): HTMLElement {
  const found = root.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`No element matches "${selector}".`);
  return found;
}

/** A localized string. Every user-facing string in the UI comes through here (or `localize`). */
export function msg(key: string, substitutions?: readonly string[]): string {
  return substitutions === undefined
    ? chrome.i18n.getMessage(key)
    : chrome.i18n.getMessage(key, [...substitutions]);
}

/**
 * Whether a typed confirmation matches the phrase it is confirming.
 *
 * A typed confirmation exists to make someone stop and read (the no-recovery warning here; the
 * typed vault name behind "destroy vault" in Phase 6). Being fussy about capitalisation or a
 * trailing space would only teach people that the box is broken, so it is not.
 *
 * `toLowerCase`, deliberately not `toLocaleLowerCase`: the phrase is a fixed string from
 * `_locales`, and in a Turkish locale a correctly typed lowercase "i understand" would fold to a
 * different letter than the "I" in the expected phrase and stop matching.
 */
export function matchesPhrase(typed: string, expected: string): boolean {
  const normalize = (value: string): string => value.trim().replace(/\s+/gu, ' ').toLowerCase();
  return normalize(typed) === normalize(expected);
}

/** Fill every `data-i18n` element in a static document from `_locales`. */
export function localize(root: ParentNode): void {
  for (const element of root.querySelectorAll<HTMLElement>('[data-i18n]')) {
    const key = element.dataset['i18n'];
    if (key !== undefined) element.textContent = msg(key);
  }
}

/**
 * The smallest thing that deserves the name: a value, and listeners notified when it changes.
 *
 * `set` compares with `Object.is` and skips a no-op, which is what keeps a re-render from being
 * triggered by a `GET_STATE` poll that found nothing new.
 */
export interface Store<T> {
  get(): T;
  set(next: T): void;
  update(change: (current: T) => T): void;
  /** Returns an unsubscribe function. */
  subscribe(listener: (value: T) => void): () => void;
}

export function createStore<T>(initial: T): Store<T> {
  let value = initial;
  const listeners = new Set<(value: T) => void>();
  return {
    get: () => value,
    set: (next) => {
      if (Object.is(next, value)) return;
      value = next;
      for (const listener of [...listeners]) listener(value);
    },
    update: (change) => {
      const next = change(value);
      if (Object.is(next, value)) return;
      value = next;
      for (const listener of [...listeners]) listener(value);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Apply the theme setting to the document.
 *
 * `system` removes the attribute and lets the `prefers-color-scheme` rules in `styles.css` decide;
 * an explicit choice pins it. Kept here rather than in the popup so the manager page gets it for
 * free in Phase 6.
 */
export function applyTheme(theme: 'system' | 'light' | 'dark', root: HTMLElement): void {
  if (theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', theme);
}
