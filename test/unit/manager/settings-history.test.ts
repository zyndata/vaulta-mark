/**
 * @vitest-environment jsdom
 *
 * Settings → Privacy: a clean-up panel and two switches that all need Chrome's `history` permission.
 *
 * Each asked for it on its own and told the others nothing. So the panel went on asking for a
 * permission a switch beneath it had just been given, and a switch stood on while the panel above it
 * said VaultaMark was not allowed to do what the switch is for.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { settingsScreen } from '../../../src/manager/settings.js';
import { DEFAULT_SETTINGS, type VaultSettings } from '../../../src/vault/types.js';
import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';

const LOCK = '#vm-set-clear-on-lock';
const CLOSE = '#vm-set-quick-close';

/** Whether Chrome allows it, what the person answers when asked, and how often they were. */
let granted: boolean;
let answer: boolean;
let asked: number;
let said: string[];
let patches: Partial<VaultSettings>[];
/** What the worker finds, when Chrome allows it to look. */
let entries: number;

async function settled(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
}

async function screen(settings: Partial<VaultSettings> = {}): Promise<HTMLElement> {
  const page = await settingsScreen({
    settings: { ...DEFAULT_SETTINGS, ...settings },
    patch: (patch) => {
      patches.push(patch);
      return Promise.resolve(true);
    },
    say: (text) => said.push(text),
    onBack: () => undefined,
    reopen: () => undefined,
    onDestroyed: () => undefined,
  });
  document.body.replaceChildren(page);
  return page;
}

function box(page: HTMLElement, id: string): HTMLInputElement {
  const found = page.querySelector<HTMLInputElement>(id);
  if (found === null) throw new Error(`no ${id}`);
  return found;
}

async function flip(page: HTMLElement, id: string): Promise<void> {
  box(page, id).click();
  await settled();
}

function offers(page: HTMLElement, label: string): boolean {
  return [...page.querySelectorAll('.vm-cleanup button')].some((found) => found.textContent === label);
}

async function press(page: HTMLElement, label: string): Promise<void> {
  const found = [...page.querySelectorAll<HTMLElement>('.vm-cleanup button')].find(
    (button) => button.textContent === label,
  );
  if (found === undefined) throw new Error(`no ${label}`);
  found.click();
  await settled();
}

beforeEach(() => {
  const mock = installChromeMock();
  granted = false;
  answer = true;
  asked = 0;
  said = [];
  patches = [];
  entries = 2;
  Object.assign(mock.chrome.permissions, {
    contains: () => Promise.resolve(granted),
    request: () => {
      if (!granted) {
        asked += 1;
        granted = answer;
      }
      return Promise.resolve(granted);
    },
  });
  chrome.runtime.onMessage.addListener(((request: { type: string }, _sender, respond) => {
    if (request.type === 'PREVIEW_HISTORY_CLEANUP') {
      const domains = granted ? [{ domain: 'example.com', entries }] : [];
      respond({ type: 'HISTORY_PREVIEW', granted, domains, searched: 1, entries: granted ? entries : 0 });
    } else respond({ type: 'ERROR', code: 'UNKNOWN' });
    return true;
  }) as Parameters<typeof chrome.runtime.onMessage.addListener>[0]);
});

afterEach(() => {
  document.body.replaceChildren();
  uninstallChromeMock();
});

describe('the permission, given to one control', () => {
  it.each([
    [LOCK, CLOSE],
    [CLOSE, LOCK],
  ])('is no longer asked for by the panel once %s has it, nor by %s', async (first, second) => {
    const page = await screen();
    expect(offers(page, 'historyGrantButton')).toBe(true);

    await flip(page, first);
    expect(box(page, first).checked).toBe(true);
    expect(box(page, second).checked).toBe(false);
    expect(offers(page, 'historyGrantButton')).toBe(false);
    expect(offers(page, 'historyCheckButton')).toBe(true);

    await flip(page, second);
    expect(box(page, second).checked).toBe(true);
    expect(asked).toBe(1);
    expect(patches).toHaveLength(2);
  });

  it('leaves what the panel found on the screen when a switch is turned on afterwards', async () => {
    const page = await screen();
    await press(page, 'historyGrantButton');
    await press(page, 'historyCheckButton');
    expect(page.querySelector('.vm-cleanup')?.textContent).toContain('example.com');
    const found = page.querySelector('.vm-cleanup-review');

    await flip(page, LOCK);
    expect(page.querySelector('.vm-cleanup-review')).toBe(found);
    expect(asked).toBe(1);
  });
});

describe('a refusal', () => {
  it('by a switch is said, leaves it off, and leaves the panel asking', async () => {
    answer = false;
    const page = await screen();
    await flip(page, CLOSE);
    expect(said).toEqual(['historyRefused']);
    expect(box(page, CLOSE).checked).toBe(false);
    expect(patches).toEqual([]);
    expect(offers(page, 'historyGrantButton')).toBe(true);

    answer = true;
    await press(page, 'historyGrantButton');
    expect(offers(page, 'historyCheckButton')).toBe(true);
    // Allowing it is not turning the switch on.
    expect(box(page, CLOSE).checked).toBe(false);
  });

  it('in the panel goes once a switch has been allowed', async () => {
    answer = false;
    const page = await screen();
    await press(page, 'historyGrantButton');
    expect(page.querySelector('.vm-cleanup')?.textContent).toContain('historyRefused');

    answer = true;
    await flip(page, LOCK);
    expect(page.querySelector('.vm-cleanup')?.textContent).not.toContain('historyRefused');
    expect(offers(page, 'historyCheckButton')).toBe(true);
  });
});

describe('the permission taken away in Chrome', () => {
  it('shows the switches as off, and as they were set once it is back', async () => {
    const page = await screen({ clearHistoryOnLock: true });
    expect(box(page, LOCK).checked).toBe(false);
    expect(offers(page, 'historyGrantButton')).toBe(true);

    await press(page, 'historyGrantButton');
    expect(box(page, LOCK).checked).toBe(true);
    expect(box(page, CLOSE).checked).toBe(false);
    expect(patches).toEqual([]);
  });

  it('is found out by a check while the screen is open, and given back through a switch', async () => {
    granted = true;
    const page = await screen({ quickClose: true });
    expect(box(page, CLOSE).checked).toBe(true);

    granted = false;
    await press(page, 'historyCheckButton');
    expect(offers(page, 'historyGrantButton')).toBe(true);
    expect(box(page, CLOSE).checked).toBe(false);

    await flip(page, LOCK);
    expect(offers(page, 'historyCheckButton')).toBe(true);
    expect(box(page, LOCK).checked).toBe(true);
    expect(box(page, CLOSE).checked).toBe(true);
  });

  it('is found out by a switch that is refused it', async () => {
    granted = true;
    const page = await screen({ clearHistoryOnLock: true });
    granted = false;
    answer = false;
    await flip(page, CLOSE);
    expect(box(page, LOCK).checked).toBe(false);
    expect(box(page, CLOSE).checked).toBe(false);
    expect(offers(page, 'historyGrantButton')).toBe(true);
  });

  it('does not keep a switch from being turned off', async () => {
    granted = true;
    const page = await screen({ clearHistoryOnLock: true });
    granted = false;
    await flip(page, LOCK);
    expect(patches).toEqual([{ clearHistoryOnLock: false }]);
    expect(asked).toBe(0);
  });
});
