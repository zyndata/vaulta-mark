/**
 * The toolbar badge — the only channel the keyboard shortcut and the context menu have back to the
 * user, since neither has a window and `chrome.notifications` would mean a permission we will not
 * add (INV-9).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  APPEARANCE_DELAY_MS,
  applyToolbarAppearance,
  scheduleToolbarAppearance,
} from '../../../src/background/appearance.js';
import { BADGE_MS, clearBadge, flashBadge } from '../../../src/background/badge.js';
import { LOCAL_KEYS } from '../../../src/storage/local.js';
import { DEFAULT_SETTINGS, type VaultSettings } from '../../../src/vault/types.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

let mock: ChromeMock;

/** The mock's `i18n.getMessage` answers with the key, so this is the add form's sentence. */
const TOO_LONG = 'errorUrlTooLong';

async function storeSettings(patch: Partial<VaultSettings>): Promise<void> {
  await mock.storage.local.set({ [LOCAL_KEYS.settings]: { ...DEFAULT_SETTINGS, ...patch } });
}

/**
 * Every state the toolbar button passes through, one entry after each badge or tooltip write.
 *
 * A worker can be torn down between any two of those writes, so each entry is a state the user
 * might be left looking at — which is what "the tooltip cannot outlive its badge" is a claim about.
 */
function watchToolbar(): { badge: string; title: string | null }[] {
  const states: { badge: string; title: string | null }[] = [];
  const record = (): void => {
    states.push({ badge: mock.badgeText(), title: mock.actionTitle() });
  };
  // The promise overloads the worker calls; `vi.spyOn` would otherwise type the callback ones.
  const action = chrome.action as unknown as {
    setBadgeText(details: { text?: string }): Promise<void>;
    setTitle(details: { title: string }): Promise<void>;
  };
  const setBadgeText = action.setBadgeText.bind(action);
  const setTitle = action.setTitle.bind(action);
  vi.spyOn(action, 'setBadgeText').mockImplementation(async (details) => {
    await setBadgeText(details);
    record();
  });
  vi.spyOn(action, 'setTitle').mockImplementation(async (details) => {
    await setTitle(details);
    record();
  });
  return states;
}

beforeEach(() => {
  vi.useFakeTimers();
  mock = installChromeMock();
});

afterEach(async () => {
  await clearBadge();
  uninstallChromeMock();
  vi.useRealTimers();
});

describe('flashBadge', () => {
  it('shows a glyph and clears it again', async () => {
    await flashBadge('added');
    expect(mock.badgeText()).toBe('✓');

    await vi.advanceTimersByTimeAsync(BADGE_MS);
    expect(mock.badgeText()).toBe('');
  });

  it('gives every outcome its own glyph', async () => {
    const seen = new Set<string>();
    for (const kind of ['added', 'duplicate', 'locked', 'refused'] as const) {
      await flashBadge(kind);
      seen.add(mock.badgeText());
    }
    expect(seen.size).toBe(4);
  });

  it('never puts anything but a glyph on the toolbar', async () => {
    // Chrome truncates a badge to about four characters, and nothing here may ever grow into a
    // title, a host or a URL — so the assertion is on the *length*, counted in grapheme clusters
    // because 🔒 is two UTF-16 units and one glyph.
    const graphemes = new Intl.Segmenter('en');
    for (const kind of ['added', 'duplicate', 'locked', 'refused', 'tooLong'] as const) {
      await flashBadge(kind);
      expect([...graphemes.segment(mock.badgeText())]).toHaveLength(1);
    }
  });

  it('restarts the timer rather than letting the first one clear the second glyph', async () => {
    await flashBadge('added');
    await vi.advanceTimersByTimeAsync(BADGE_MS - 100);
    await flashBadge('duplicate');

    await vi.advanceTimersByTimeAsync(200);
    expect(mock.badgeText()).toBe('=');

    await vi.advanceTimersByTimeAsync(BADGE_MS);
    expect(mock.badgeText()).toBe('');
  });
});

describe('clearBadge', () => {
  it('clears a glyph a torn-down worker left behind', async () => {
    await flashBadge('added');
    await clearBadge();
    expect(mock.badgeText()).toBe('');
  });

  it('takes the too-long sentence down with its glyph', async () => {
    await storeSettings({ toolbarTitle: 'Notes' });
    await flashBadge('tooLong');
    await clearBadge();
    expect(mock.badgeText()).toBe('');
    expect(mock.actionTitle()).toBe('Notes');
  });
});

/**
 * An address too long to save, refused from the shortcut or the context menu (ARCHITECTURE §3.5,
 * §16.3). Those have no page to say why on, so the tooltip says it — while the `!` shows, and not
 * a moment longer.
 */
describe('the too-long refusal', () => {
  it('shows the glyph every refusal shows', async () => {
    await flashBadge('refused');
    const refused = mock.badgeText();
    await flashBadge('tooLong');
    expect(mock.badgeText()).toBe(refused);
  });

  it('says why in the tooltip while its glyph shows, then puts the chosen tooltip back', async () => {
    await storeSettings({ toolbarTitle: 'Reading list' });
    await applyToolbarAppearance();

    await flashBadge('tooLong');
    expect(mock.badgeText()).toBe('!');
    expect(mock.actionTitle()).toBe(TOO_LONG);

    await vi.advanceTimersByTimeAsync(BADGE_MS);
    expect(mock.badgeText()).toBe('');
    expect(mock.actionTitle()).toBe('Reading list');
  });

  it('puts the shipped tooltip back rather than none at all', async () => {
    await flashBadge('tooLong');
    await vi.advanceTimersByTimeAsync(BADGE_MS);
    // `setTitle('')` would leave the button with no tooltip (ARCHITECTURE §16.3).
    expect(mock.actionTitle()).toBe('actionTitle');
  });

  it('is the only badge that touches the tooltip', async () => {
    await storeSettings({ toolbarTitle: 'Notes' });
    await applyToolbarAppearance();
    const setTitle = vi.spyOn(chrome.action, 'setTitle');

    for (const kind of ['added', 'duplicate', 'locked', 'refused'] as const) {
      await flashBadge(kind);
      await vi.advanceTimersByTimeAsync(BADGE_MS);
    }
    expect(setTitle).not.toHaveBeenCalled();
    expect(mock.actionTitle()).toBe('Notes');
  });

  it('goes when another badge replaces its glyph', async () => {
    await storeSettings({ toolbarTitle: 'Notes' });
    await flashBadge('tooLong');
    await flashBadge('added');
    expect(mock.badgeText()).toBe('✓');
    expect(mock.actionTitle()).toBe('Notes');
  });

  it('stays for a second refusal, and for the whole of the restarted timer', async () => {
    await flashBadge('tooLong');
    await vi.advanceTimersByTimeAsync(BADGE_MS - 100);
    await flashBadge('tooLong');
    await vi.advanceTimersByTimeAsync(200);
    expect(mock.actionTitle()).toBe(TOO_LONG);

    await vi.advanceTimersByTimeAsync(BADGE_MS);
    expect(mock.actionTitle()).toBe('actionTitle');
  });

  it('is never on the button without its glyph, whichever way the glyph goes', async () => {
    const states = watchToolbar();
    await storeSettings({ toolbarTitle: 'Notes' });

    await flashBadge('tooLong');
    await vi.advanceTimersByTimeAsync(BADGE_MS);
    await flashBadge('tooLong');
    await flashBadge('duplicate');
    await flashBadge('tooLong');
    await clearBadge();

    // Not vacuous: the sentence was up, three times.
    expect(states.filter((state) => state.title === TOO_LONG).length).toBeGreaterThanOrEqual(3);
    expect(states.filter((state) => state.title === TOO_LONG && state.badge !== '!')).toEqual([]);
    expect(states.at(-1)).toEqual({ badge: '', title: 'Notes' });
  });

  it('keeps the sentence with its glyph when a refusal lands while the badge is clearing', async () => {
    const states = watchToolbar();
    await storeSettings({ toolbarTitle: 'Notes' });
    await flashBadge('tooLong');

    // The timer fires and its clear starts — the tooltip first, which reads the settings — and a
    // second refusal arrives before that clear has reached the glyph.
    vi.advanceTimersByTime(BADGE_MS);
    await flashBadge('tooLong');
    expect(mock.badgeText()).toBe('!');
    expect(mock.actionTitle()).toBe(TOO_LONG);

    await vi.advanceTimersByTimeAsync(BADGE_MS);
    expect(states.filter((state) => state.title === TOO_LONG && state.badge !== '!')).toEqual([]);
    expect(states.at(-1)).toEqual({ badge: '', title: 'Notes' });
  });

  it('is not overwritten by the appearance a cold worker applies after it', async () => {
    // A context-menu click wakes the worker, which schedules its toolbar appearance for a quarter
    // of a second later — and a refusal that needs no vault is quicker than that.
    await storeSettings({ toolbarTitle: 'Notes' });
    scheduleToolbarAppearance();
    await flashBadge('tooLong');

    await vi.advanceTimersByTimeAsync(APPEARANCE_DELAY_MS);
    expect(mock.actionTitle()).toBe(TOO_LONG);

    await vi.advanceTimersByTimeAsync(BADGE_MS);
    expect(mock.actionTitle()).toBe('Notes');
  });

  it('puts back the tooltip chosen while it showed, not the one before', async () => {
    await storeSettings({ toolbarTitle: 'Old' });
    await applyToolbarAppearance();
    await flashBadge('tooLong');

    // What `updateSettings` does with a new tooltip from Settings.
    await storeSettings({ toolbarTitle: 'New' });
    await applyToolbarAppearance({ ...DEFAULT_SETTINGS, toolbarTitle: 'New' });
    expect(mock.actionTitle()).toBe(TOO_LONG);

    await vi.advanceTimersByTimeAsync(BADGE_MS);
    expect(mock.actionTitle()).toBe('New');
  });

  it('does not outlive a worker torn down before its timer fired', async () => {
    await storeSettings({ toolbarTitle: 'Notes' });
    await flashBadge('tooLong');

    // The timer and the module go with the worker; Chrome keeps the badge and the tooltip.
    vi.clearAllTimers();
    mock.terminateWorker();
    vi.resetModules();
    const restarted = await import('../../../src/background/appearance.js');
    restarted.scheduleToolbarAppearance();
    await vi.advanceTimersByTimeAsync(restarted.APPEARANCE_DELAY_MS);

    // The glyph may be left behind until the next badge or browser start — untidy and harmless,
    // and the one direction allowed. The sentence may not.
    expect(mock.actionTitle()).toBe('Notes');
  });

  /**
   * A worker torn down while the sentence was up, and the one that takes over.
   *
   * Chrome keeps the badge and the tooltip; the hold, the timers and the modules go with the worker.
   */
  async function restartWithSentenceUp(): Promise<{
    appearance: typeof import('../../../src/background/appearance.js');
    badge: typeof import('../../../src/background/badge.js');
  }> {
    await storeSettings({ toolbarTitle: 'Notes' });
    await flashBadge('tooLong');
    // Not vacuous: both are up when the worker goes.
    expect(mock.badgeText()).toBe('!');
    expect(mock.actionTitle()).toBe(TOO_LONG);

    vi.clearAllTimers();
    mock.terminateWorker();
    vi.resetModules();
    return {
      appearance: await import('../../../src/background/appearance.js'),
      badge: await import('../../../src/background/badge.js'),
    };
  }

  it.each(['added', 'duplicate', 'locked', 'refused'] as const)(
    'goes before the next badge, %s, in a worker that did not put it up',
    async (kind) => {
      const { appearance, badge } = await restartWithSentenceUp();
      const states = watchToolbar();

      // The gesture that woke the worker answers before the wake's deferred apply, whose quarter
      // of a second is exactly the window this is about.
      appearance.scheduleToolbarAppearance();
      await badge.flashBadge(kind);
      expect(mock.actionTitle()).toBe('Notes');

      await vi.advanceTimersByTimeAsync(BADGE_MS);
      expect(states.filter((state) => state.title === TOO_LONG && state.badge !== '!')).toEqual([]);
      expect(states.at(-1)).toEqual({ badge: '', title: 'Notes' });
    },
  );

  it('goes before the glyph when a worker that did not put it up clears the badge', async () => {
    const { badge } = await restartWithSentenceUp();
    const states = watchToolbar();

    await badge.clearBadge();
    expect(states.filter((state) => state.title === TOO_LONG && state.badge !== '!')).toEqual([]);
    expect(states.at(-1)).toEqual({ badge: '', title: 'Notes' });
  });

  it('costs a restarted worker no second apply once its wake has put the tooltip back', async () => {
    const { appearance, badge } = await restartWithSentenceUp();
    appearance.scheduleToolbarAppearance();
    await vi.advanceTimersByTimeAsync(APPEARANCE_DELAY_MS);
    expect(mock.actionTitle()).toBe('Notes');

    const setTitle = vi.spyOn(chrome.action, 'setTitle');
    await badge.flashBadge('added');
    await vi.advanceTimersByTimeAsync(BADGE_MS);
    expect(setTitle).not.toHaveBeenCalled();
  });
});
