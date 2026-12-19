/**
 * @vitest-environment jsdom
 *
 * The UI kit. It is 150 lines standing in for a framework (D3), so it gets tested like one: if `h`
 * mishandles a boolean attribute or `render` leaks a listener, every screen in the extension is
 * subtly wrong and nothing else would catch it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  append,
  applyTheme,
  createStore,
  h,
  localize,
  matchesPhrase,
  msg,
  on,
  qs,
  render,
  renderKeepingFocus,
  unlisten,
} from '../../../src/ui/dom.js';
import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';

beforeEach(() => {
  installChromeMock();
  document.body.replaceChildren();
  document.documentElement.removeAttribute('data-theme');
});

afterEach(() => {
  uninstallChromeMock();
});

describe('h', () => {
  it('builds an element with attributes and children', () => {
    const element = h('p', { class: 'vm-small', id: 'x' }, 'hello ', h('strong', null, 'world'));
    expect(element.outerHTML).toBe('<p class="vm-small" id="x">hello <strong>world</strong></p>');
  });

  it('spells a boolean attribute the way HTML does, and drops a false one', () => {
    expect(h('button', { disabled: true }).outerHTML).toBe('<button disabled=""></button>');
    expect(h('button', { disabled: false }).outerHTML).toBe('<button></button>');
    expect(h('button', { disabled: undefined }).outerHTML).toBe('<button></button>');
  });

  it('stringifies numbers, so a size or an index needs no ceremony at the call site', () => {
    expect(h('option', { value: 10 }, 10).outerHTML).toBe('<option value="10">10</option>');
  });

  it('takes listeners from on* keys', () => {
    const clicks: string[] = [];
    const button = h('button', { onclick: () => clicks.push('click') });
    button.click();
    expect(clicks).toEqual(['click']);
  });

  it('accepts no attributes at all', () => {
    expect(h('span').outerHTML).toBe('<span></span>');
  });
});

describe('on and unlisten', () => {
  it('takes off every listener an element was given, by `h` or after, and no other element’s', () => {
    const heard = vi.fn();
    const button = h('button', { onclick: heard });
    const other = h('button', { onclick: heard });
    on(button, 'click', () => {
      heard();
    });
    on(button, 'keydown', heard);
    button.click();
    button.dispatchEvent(new KeyboardEvent('keydown'));
    expect(heard).toHaveBeenCalledTimes(3);

    unlisten(button);
    button.click();
    button.dispatchEvent(new KeyboardEvent('keydown'));
    expect(heard).toHaveBeenCalledTimes(3);

    other.click();
    expect(heard).toHaveBeenCalledTimes(4);
  });
});

describe('append and render', () => {
  it('skips null, undefined and false so `cond && h(…)` reads inline', () => {
    const parent = h('div');
    append(parent, 'a', null, undefined, false, 0, 'b');
    expect(parent.textContent).toBe('a0b');
  });

  it('replaces everything under the parent', () => {
    const parent = h('div', null, h('span', null, 'old'));
    render(parent, h('span', null, 'new'));
    expect(parent.innerHTML).toBe('<span>new</span>');
    render(parent);
    expect(parent.innerHTML).toBe('');
  });
});

/**
 * A rebuilt region gives the keyboard back to what it was on. `render` alone removes the focused
 * element, and a browser hands the focus of a removed element to `<body>`: the next arrow key in a
 * rebuilt folder tree went nowhere.
 */
describe('renderKeepingFocus', () => {
  function slot(...children: HTMLElement[]): HTMLElement {
    const element = h('div', null, ...children);
    document.body.append(element);
    return element;
  }

  it('finds the focused element again by what it is, not by where it was', () => {
    const region = slot(h('li', { tabindex: -1, 'data-key': 'b' }, 'Banking 1'));
    qs(region, 'li').focus();

    renderKeepingFocus(
      region,
      null,
      h('li', { tabindex: -1, 'data-key': 'a' }, 'Archive 0'),
      h('li', { tabindex: -1, 'data-key': 'b' }, 'Banking 2'),
    );

    expect(document.activeElement?.textContent).toBe('Banking 2');
  });

  it('knows a field by its name and a button by its label, and keeps the caret', () => {
    const region = slot(
      h('input', { name: 'title', value: 'One' }),
      h('textarea', { name: 'note' }),
      h('button', { 'aria-label': 'Remove tag a' }, '×'),
      h('button', null, 'Save'),
    );
    const note = region.querySelector('textarea')!;
    note.value = 'half a sentence';
    note.focus();
    note.setSelectionRange(5, 6);

    const next = h('textarea', { name: 'note' });
    next.value = 'half a sentence';
    renderKeepingFocus(region, null, h('input', { name: 'title', value: 'One' }), next);
    expect(document.activeElement).toBe(next);
    expect([next.selectionStart, next.selectionEnd]).toEqual([5, 6]);

    qs(region, 'input').focus();
    renderKeepingFocus(region, null, next, h('input', { name: 'title' }));
    expect(document.activeElement?.getAttribute('name')).toBe('title');

    render(region, h('button', { 'aria-label': 'Remove tag a' }, '×'), h('button', null, 'Save'));
    qs(region, 'button').focus();
    renderKeepingFocus(
      region,
      null,
      h('button', null, 'Save'),
      h('button', { 'aria-label': 'Remove tag a' }, '×'),
    );
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Remove tag a');
  });

  it('tells two checkboxes apart, which have no text and here no name', () => {
    const boxes = (): HTMLElement[] =>
      ['first', 'second'].map((id) => h('input', { type: 'checkbox', id }));
    const region = slot(...boxes());
    qs(region, '#second').focus();

    renderKeepingFocus(region, null, ...boxes());

    expect(document.activeElement).toBe(qs(region, '#second'));
  });

  it('puts the focus back on an element that was taken out and put back', () => {
    const select = h('select', { 'aria-label': 'Sort' }, h('option', null, 'Newest'));
    const region = slot(select);
    select.focus();

    renderKeepingFocus(region, null, select);

    expect(document.activeElement).toBe(select);
  });

  it('hands the focus to the fallback when the element is gone or now disabled', () => {
    const list = h('div', { tabindex: 0 });
    document.body.append(list);
    const region = slot(h('button', null, 'Clear selection'));
    qs(region, 'button').focus();

    renderKeepingFocus(region, () => list, h('button', { disabled: true }, 'Clear selection'));
    expect(document.activeElement).toBe(list);

    qs(region, 'button').removeAttribute('disabled');
    qs(region, 'button').focus();
    renderKeepingFocus(region, null, h('button', null, 'Select all'));
    expect(document.activeElement).toBe(document.body);
  });

  it('leaves the focus alone when it was not in the region', () => {
    const search = h('input', { type: 'search' });
    document.body.append(search);
    const region = slot(h('button', null, 'Save'));
    search.focus();

    renderKeepingFocus(region, () => region, h('button', null, 'Save'));

    expect(document.activeElement).toBe(search);
  });
});

describe('qs', () => {
  it('finds an element', () => {
    document.body.append(h('div', { id: 'root' }));
    expect(qs(document, '#root').id).toBe('root');
  });

  it('throws rather than returning null, because a missing node is a bug in the HTML', () => {
    expect(() => qs(document, '#nope')).toThrow(/No element matches "#nope"/);
  });
});

describe('msg and localize', () => {
  it('goes through chrome.i18n, with and without substitutions', () => {
    const getMessage = vi.spyOn(chrome.i18n, 'getMessage');
    msg('someKey');
    msg('otherKey', ['1', '2']);
    expect(getMessage).toHaveBeenNthCalledWith(1, 'someKey');
    expect(getMessage).toHaveBeenNthCalledWith(2, 'otherKey', ['1', '2']);
  });

  it('fills every data-i18n element and ignores the rest', () => {
    document.body.append(
      h('p', { 'data-i18n': 'popupLoading' }),
      h('p', { class: 'untouched' }, 'literal'),
    );
    localize(document);
    // The mock returns the key, which makes a missing string obvious.
    expect(document.body.querySelector('[data-i18n]')?.textContent).toBe('popupLoading');
    expect(document.body.querySelector('.untouched')?.textContent).toBe('literal');
  });
});

describe('matchesPhrase', () => {
  const EXPECTED = 'I understand';

  it('ignores case, so a typed confirmation is not a spelling test', () => {
    for (const typed of ['I understand', 'i understand', 'I UNDERSTAND', 'i UnDeRsTaNd']) {
      expect(matchesPhrase(typed, EXPECTED)).toBe(true);
    }
  });

  it('ignores surrounding and doubled whitespace', () => {
    for (const typed of ['  I understand  ', 'I  understand', '\tI understand\n']) {
      expect(matchesPhrase(typed, EXPECTED)).toBe(true);
    }
  });

  it('still requires the phrase — this is the no-recovery gate, not a formality', () => {
    for (const typed of ['', 'I understan', 'understand', 'I understand!', 'rozumiem']) {
      expect(matchesPhrase(typed, EXPECTED)).toBe(false);
    }
  });
});

describe('createStore', () => {
  it('notifies subscribers on a real change and skips a no-op', () => {
    const store = createStore(1);
    const seen: number[] = [];
    store.subscribe((value) => seen.push(value));

    store.set(2);
    store.set(2);
    store.update((current) => current + 1);
    store.update((current) => current);

    expect(store.get()).toBe(3);
    expect(seen).toEqual([2, 3]);
  });

  it('unsubscribes', () => {
    const store = createStore('a');
    const seen: string[] = [];
    const off = store.subscribe((value) => seen.push(value));
    off();
    store.set('b');
    expect(seen).toEqual([]);
  });

  it('survives a subscriber that unsubscribes during a notification', () => {
    const store = createStore(0);
    const seen: number[] = [];
    const off = store.subscribe((value) => {
      seen.push(value);
      off();
    });
    store.set(1);
    store.set(2);
    expect(seen).toEqual([1]);
  });
});

describe('applyTheme', () => {
  it('pins an explicit theme and hands "system" back to prefers-color-scheme', () => {
    const root = document.documentElement;
    applyTheme('dark', root);
    expect(root.getAttribute('data-theme')).toBe('dark');
    applyTheme('light', root);
    expect(root.getAttribute('data-theme')).toBe('light');
    applyTheme('system', root);
    expect(root.hasAttribute('data-theme')).toBe(false);
  });
});
