/**
 * The service worker as a whole: the message router, the error-code mapping, the listeners it
 * registers during initial evaluation, and the cold-start budget.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AUTOLOCK_ALARM,
  BLUR_SETTLE_MS,
  HOUSEKEEPING_ALARM,
} from '../../../src/background/autolock.js';
import { BADGE_MS } from '../../../src/background/badge.js';
import { parseResponse } from '../../../src/shared/messages.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import { ERROR_KEYS } from '../../../src/ui/strings.js';
import { DEFAULT_SETTINGS, ROOT_ID, type VaultHeader } from '../../../src/vault/types.js';
import { budgetMs } from '../../helpers/budget.js';
import { withOldFlush } from '../../helpers/old-flush.js';
import {
  installChromeMock,
  uninstallChromeMock,
  type ChromeMock,
  type StorageSnapshot,
} from '../../mocks/chrome.js';

const PASSWORD = 'correct horse battery staple';

/** The sentences as shipped: the mock renders keys, so what a key says is checked here. */
function shipped(locale: 'en' | 'pl'): Record<string, { message: string } | undefined> {
  return JSON.parse(
    readFileSync(resolve(`public/_locales/${locale}/messages.json`), 'utf8'),
  ) as Record<string, { message: string } | undefined>;
}

/**
 * The cold-start budget from ARCHITECTURE §7.2, in milliseconds.
 *
 * The spec's 50 ms is the number that matters, because it is the one on the user's hardware. It is
 * tripled rather than dropped whenever this run cannot measure it honestly — a CI runner is about
 * 3× slower, and so, in effect, is a laptop running ninety-five test files at once. Which of the
 * two applies is decided in one place: see `test/helpers/budget.ts`.
 */
const COLD_START_BUDGET_MS = budgetMs(50, 150);

type WorkerModule = typeof import('../../../src/background/index.js');

let mock: ChromeMock;
let worker: WorkerModule;
let seeded: StorageSnapshot;

async function startWorker(): Promise<WorkerModule> {
  vi.resetModules();
  worker = await import('../../../src/background/index.js');
  return worker;
}

beforeAll(async () => {
  mock = installChromeMock();
  const repo = new VaultRepository({ coalesceMs: 0 });
  await repo.create(PASSWORD);
  await repo.apply([
    { kind: 'add', input: { type: 'bookmark', parentId: ROOT_ID, title: 'Seed', url: 'https://a.invalid/' } },
  ]);
  await repo.flush();
  seeded = structuredClone(mock.storage.local.snapshot());
  uninstallChromeMock();
}, 60_000);

beforeEach(async () => {
  mock = installChromeMock({ manifestVersion: '1.2.3' });
  await mock.storage.local.set(structuredClone(seeded));
  await startWorker();
});

afterEach(async () => {
  // The worker schedules a wake probe on every evaluation (§13.4). Cancelling it here is the same
  // hygiene `terminateWorker()` provides for listeners: a timer from a torn-down registry firing
  // into the next test's browser is the documented way this suite goes mysteriously wrong.
  (await import('../../../src/sync/engine.js')).resetSync();
  vi.restoreAllMocks();
  uninstallChromeMock();
});

describe('message router', () => {
  it('answers PING with the running version', async () => {
    await expect(mock.sendMessage({ type: 'PING' })).resolves.toEqual({
      type: 'PONG',
      version: '1.2.3',
    });
  });

  it('stays silent for messages that are not ours', async () => {
    for (const message of [null, undefined, 'PING', 42, {}, { type: 'NOT_OURS' }, []]) {
      await expect(mock.sendMessage(message)).resolves.toBeUndefined();
    }
  });

  it('reports a locked vault that exists, with its settings', async () => {
    await expect(mock.sendMessage({ type: 'GET_STATE' })).resolves.toEqual({
      type: 'STATE',
      exists: true,
      adoptable: false,
      locked: true,
      unlockedUntil: null,
      settings: DEFAULT_SETTINGS,
    });
  });

  it('unlocks, touches, reports and locks', async () => {
    await expect(mock.sendMessage({ type: 'UNLOCK', password: PASSWORD })).resolves.toEqual({
      type: 'OK',
    });

    const state = (await mock.sendMessage({ type: 'GET_STATE' })) as { locked: boolean };
    expect(state.locked).toBe(false);

    const touched = (await mock.sendMessage({ type: 'TOUCH' })) as { unlockedUntil: number };
    expect(touched.unlockedUntil).toBeGreaterThan(Date.now());

    await expect(mock.sendMessage({ type: 'LOCK' })).resolves.toEqual({ type: 'OK' });
    expect(mock.storage.session.snapshot()).toEqual({});
  }, 30_000);

  it('panic-locks when asked to', async () => {
    await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
    const seen = mock.observeMessages();
    await expect(mock.sendMessage({ type: 'LOCK', panic: true })).resolves.toEqual({ type: 'OK' });
    expect(seen).toContainEqual({ type: 'SESSION_LOCKED', reason: 'panic' });
  }, 30_000);

  /**
   * ARCHITECTURE §7.4: a panic lock closes every page of ours that is in a tab — after the key is
   * gone and the pages have been told, never before — and an ordinary lock closes nothing.
   */
  describe('the panic lock closes our tabs', () => {
    function openOurs(): void {
      const ours = `chrome-extension://${mock.chrome.runtime.id}`;
      mock.openTabs.push(
        { id: 1, url: 'https://a.invalid/', windowId: 1 },
        { id: 2, url: `${ours}/manager.html`, windowId: 1 },
        { id: 3, url: `${ours}/manager.html?onboarding=1`, windowId: 2 },
      );
    }

    it('on LOCK { panic: true }, once the session is empty and SESSION_LOCKED is out', async () => {
      await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
      openOurs();
      const seen = mock.observeMessages();
      const atRemoval: unknown[] = [];
      // Writable, as the one overload the worker calls; the mock is rebuilt for the next test.
      const tabs = mock.chrome.tabs as unknown as { remove: (tabId: number) => Promise<void> };
      const remove = tabs.remove.bind(tabs);
      tabs.remove = (tabId) => {
        atRemoval.push({
          session: mock.storage.session.snapshot(),
          told: seen.some(
            (message) => (message as { type?: unknown }).type === 'SESSION_LOCKED',
          ),
        });
        return remove(tabId);
      };

      await expect(mock.sendMessage({ type: 'LOCK', panic: true })).resolves.toEqual({
        type: 'OK',
      });
      expect([...mock.removedTabs].sort()).toEqual([2, 3]);
      // Window 2 held only the onboarding tab: it gets a new tab rather than closing.
      expect(mock.createdTabs).toEqual([{ windowId: 2, active: true }]);
      expect(atRemoval).toEqual([
        { session: {}, told: true },
        { session: {}, told: true },
      ]);
    }, 30_000);

    it('on the panic shortcut', async () => {
      await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
      openOurs();
      mock.triggerCommand('panic-lock');
      await vi.waitFor(() => {
        expect([...mock.removedTabs].sort()).toEqual([2, 3]);
      });
      expect(mock.storage.session.snapshot()).toEqual({});
    }, 30_000);

    it('even when the lock itself fails', async () => {
      await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
      openOurs();
      vi.spyOn(mock.chrome.alarms, 'clear').mockRejectedValue(new Error('alarms unavailable'));
      const answer = (await mock.sendMessage({ type: 'LOCK', panic: true })) as { type: string };
      expect(answer.type).toBe('ERROR');
      expect([...mock.removedTabs].sort()).toEqual([2, 3]);
    }, 30_000);

    it('not on an ordinary lock — the tab stays, repainted as locked', async () => {
      await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
      openOurs();
      await expect(mock.sendMessage({ type: 'LOCK' })).resolves.toEqual({ type: 'OK' });
      expect(mock.storage.session.snapshot()).toEqual({});
      expect(mock.removedTabs).toEqual([]);
      expect(mock.createdTabs).toEqual([]);
    }, 30_000);

    it('not on the idle deadline', async () => {
      await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
      openOurs();
      const stored = (await mock.storage.session.get('vm.session'))['vm.session'] as Record<
        string,
        unknown
      >;
      await mock.storage.session.set({ 'vm.session': { ...stored, unlockedUntil: Date.now() - 1 } });
      const state = (await mock.sendMessage({ type: 'GET_STATE' })) as { locked: boolean };
      expect(state.locked).toBe(true);
      expect(mock.removedTabs).toEqual([]);
    }, 30_000);
  });

  it('reads and writes settings', async () => {
    await expect(mock.sendMessage({ type: 'GET_SETTINGS' })).resolves.toEqual({
      type: 'SETTINGS',
      settings: DEFAULT_SETTINGS,
    });
    await expect(
      mock.sendMessage({ type: 'SET_SETTINGS', settings: { idleTimeoutMinutes: 30 } }),
    ).resolves.toEqual({
      type: 'SETTINGS',
      settings: { ...DEFAULT_SETTINGS, idleTimeoutMinutes: 30 },
    });
  });

  it('refuses a settings patch it cannot validate, instead of half-applying it', async () => {
    await expect(
      mock.sendMessage({ type: 'SET_SETTINGS', settings: { theme: 'chartreuse' } }),
    ).resolves.toBeUndefined();
    await expect(mock.sendMessage({ type: 'GET_SETTINGS' })).resolves.toEqual({
      type: 'SETTINGS',
      settings: DEFAULT_SETTINGS,
    });
  });
});

describe('errors on the wire', () => {
  it('reports a wrong password as its own code, not as a generic failure', async () => {
    await expect(mock.sendMessage({ type: 'UNLOCK', password: 'wrong' })).resolves.toEqual({
      type: 'ERROR',
      code: 'WRONG_PASSWORD',
    });
  }, 30_000);

  // ARCHITECTURE §6.3: what a merge leaves on the computer whose own password change lost.
  it('reports a wrong password as changed on another computer where this one’s change lost', async () => {
    const salt = (mock.storage.local.snapshot()['vm.meta'] as { kdf: { salt: string } }).kdf.salt;
    await mock.storage.local.set({ 'vm.passwordNotice': { salt } });
    await expect(mock.sendMessage({ type: 'UNLOCK', password: 'wrong' })).resolves.toEqual({
      type: 'ERROR',
      code: 'PASSWORD_CHANGED_ELSEWHERE',
    });
  }, 30_000);

  it('reports creating a vault where one already exists', async () => {
    await expect(
      mock.sendMessage({ type: 'CREATE_VAULT', password: PASSWORD }),
    ).resolves.toEqual({ type: 'ERROR', code: 'VAULT_STATE' });
  });

  it('reports a password below the floor without deriving anything', async () => {
    await mock.storage.local.clear();
    await expect(mock.sendMessage({ type: 'CREATE_VAULT', password: 'short' })).resolves.toEqual({
      type: 'ERROR',
      code: 'PASSWORD_TOO_SHORT',
    });
  });

  it('reports unlocking a profile that has no vault', async () => {
    await mock.storage.local.clear();
    await expect(mock.sendMessage({ type: 'UNLOCK', password: PASSWORD })).resolves.toEqual({
      type: 'ERROR',
      code: 'VAULT_STATE',
    });
  });

  it('maps every error class in the taxonomy', async () => {
    const crypto = await import('../../../src/crypto/errors.js');
    const vault = await import('../../../src/vault/errors.js');
    const add = await import('../../../src/background/add.js');

    expect(worker.toErrorCode(new crypto.WrongPasswordError())).toBe('WRONG_PASSWORD');
    expect(worker.toErrorCode(new vault.PasswordChangedElsewhereError())).toBe(
      'PASSWORD_CHANGED_ELSEWHERE',
    );
    expect(worker.toErrorCode(new crypto.CorruptVaultError())).toBe('CORRUPT_VAULT');
    expect(worker.toErrorCode(new vault.DamagedFileError())).toBe('FILE_DAMAGED');
    expect(worker.toErrorCode(new crypto.UnsupportedSchemaError(3, 2))).toBe('UNSUPPORTED_SCHEMA');
    expect(worker.toErrorCode(new vault.VaultDamagedError(false))).toBe('VAULT_DAMAGED');
    expect(worker.toErrorCode(new vault.VaultDamagedError(true))).toBe('VAULT_REPAIR_FAILED');
    expect(worker.toErrorCode(new vault.WeakPasswordError(10))).toBe('PASSWORD_TOO_SHORT');
    expect(worker.toErrorCode(new vault.VaultLockedError('reading'))).toBe('VAULT_LOCKED');
    expect(worker.toErrorCode(new vault.VaultStateError('nope'))).toBe('VAULT_STATE');
    expect(worker.toErrorCode(new vault.ItemNotFoundError('x'))).toBe('ITEM_NOT_FOUND');
    expect(worker.toErrorCode(new vault.UnsupportedUrlError('internal-page'))).toBe(
      'URL_INTERNAL_PAGE',
    );
    expect(worker.toErrorCode(new vault.UnsupportedUrlError('local-file'))).toBe('URL_LOCAL_FILE');
    expect(worker.toErrorCode(new vault.UnsupportedUrlError('unsupported-scheme'))).toBe(
      'URL_UNSUPPORTED_SCHEME',
    );
    expect(worker.toErrorCode(new vault.UnsupportedUrlError('too-long'))).toBe('URL_TOO_LONG');
    expect(worker.toErrorCode(new add.NoActiveTabError())).toBe('NO_ACTIVE_TAB');
    const sync = await import('../../../src/sync/provider.js');
    expect(worker.toErrorCode(new sync.RemoteUnfinished('in flight'))).toBe('SYNC_FAILED');
    expect(worker.toErrorCode(new sync.UnexpectedResponse('400'))).toBe('SYNC_FAILED');
    expect(worker.toErrorCode(new Error('something else'))).toBe('UNKNOWN');
    expect(worker.toErrorCode('not even an error')).toBe('UNKNOWN');
  });

  it('carries no message, so nothing sensitive can ride along', async () => {
    const response = await mock.sendMessage({ type: 'UNLOCK', password: 'wrong' });
    expect(Object.keys(response as object).sort()).toEqual(['code', 'type']);
  }, 30_000);
});

describe('unlocking a vault the old flush left torn (ARCHITECTURE §5.4.2)', () => {
  /** Rename the seed, and stop the 1.2.3 flush after its bucket and before its header. */
  async function tearSeed(): Promise<string> {
    const repo = new VaultRepository({ coalesceMs: 60_000 });
    await repo.unlock(PASSWORD);
    const [item] = repo.getAll();
    await withOldFlush(mock.storage.local, 1, async () => {
      await repo.apply([{ kind: 'update', id: item!.id, patch: { title: 'Renamed' } }]);
      await repo.flush();
    });
    await repo.lock({ flush: false });
    const header = mock.storage.local.snapshot()['vm.meta'] as VaultHeader;
    return `vm.buckets.${String(header.buckets.find((meta) => meta.parts > 0)!.i)}`;
  }

  it('answers REPAIRED, which a page reads as an answer and not as a failure', async () => {
    await tearSeed();
    const response = await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
    expect(response).toEqual({ type: 'REPAIRED', missing: false, evicted: false });
    expect(parseResponse(response)).toEqual(response);
    const state = (await mock.sendMessage({ type: 'GET_STATE' })) as { locked: boolean };
    expect(state.locked).toBe(false);
  }, 60_000);

  it('says items may be missing when a listed bucket was not there to repair', async () => {
    const key = await tearSeed();
    await mock.storage.local.remove(key);
    await expect(mock.sendMessage({ type: 'UNLOCK', password: PASSWORD })).resolves.toEqual({
      type: 'REPAIRED',
      missing: true,
      evicted: false,
    });
  }, 60_000);

  it('says previews and icons were removed when the repair made its room from them', async () => {
    // A repair whose unlock never got to say so: the next unlock says it, as it says "missing".
    await tearSeed();
    await mock.storage.local.set({ 'vm.repairNotice': { missing: false, evicted: true } });
    const response = await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
    expect(response).toEqual({ type: 'REPAIRED', missing: false, evicted: true });
    expect(parseResponse(response)).toEqual(response);
    expect(mock.storage.local.snapshot()).not.toHaveProperty('vm.repairNotice');
  }, 60_000);

  it('answers VAULT_DAMAGED when a bucket does not open, and stays locked', async () => {
    const key = await tearSeed();
    const value = mock.storage.local.snapshot()[key] as string;
    await mock.storage.local.set({ [key]: value.slice(0, -8) });
    await expect(mock.sendMessage({ type: 'UNLOCK', password: PASSWORD })).resolves.toEqual({
      type: 'ERROR',
      code: 'VAULT_DAMAGED',
    });
    expect(mock.storage.session.snapshot()).toEqual({});
  }, 60_000);

  it('answers VAULT_REPAIR_FAILED when the damaged records cannot be set aside first', async () => {
    await tearSeed();
    const used = await mock.storage.local.getBytesInUse(null);
    const filler = 'other.filler';
    const room = mock.storage.local.QUOTA_BYTES - used - filler.length - 2 - 100;
    await mock.storage.local.set({ [filler]: 'x'.repeat(room) });
    await expect(mock.sendMessage({ type: 'UNLOCK', password: PASSWORD })).resolves.toEqual({
      type: 'ERROR',
      code: 'VAULT_REPAIR_FAILED',
    });
    expect(mock.storage.session.snapshot()).toEqual({});
  }, 60_000);

  it('answers VAULT_REPAIR_FAILED when the copy landed and the repaired header did not, and the sentence holds for that too', async () => {
    await tearSeed();
    const torn = structuredClone(mock.storage.local.snapshot());
    const area = mock.storage.local;
    const { set } = area;
    area.set = (items) =>
      'vm.meta' in items ? Promise.reject(new Error('QUOTA_BYTES quota exceeded')) : set(items);
    try {
      await expect(mock.sendMessage({ type: 'UNLOCK', password: PASSWORD })).resolves.toEqual({
        type: 'ERROR',
        code: 'VAULT_REPAIR_FAILED',
      });
    } finally {
      area.set = set;
    }
    // The copy is on disk; the vault is as it was.
    expect(mock.storage.local.snapshot()['vm.setAside']).toBeDefined();
    expect(mock.storage.local.snapshot()['vm.meta']).toEqual(torn['vm.meta']);
    expect(mock.storage.session.snapshot()).toEqual({});

    // One code answers both failed writes, so its sentence must not say which one failed — the old
    // one told this person that the copy, which is on disk, could not be saved.
    const key = ERROR_KEYS.VAULT_REPAIR_FAILED;
    const never = { en: /copy[^.]*could not be saved/i, pl: /kopii nie udało się zapisać/i };
    for (const locale of ['en', 'pl'] as const) {
      expect(shipped(locale)[key]?.message, locale).not.toMatch(never[locale]);
    }
  }, 60_000);
});

describe('listeners registered during initial evaluation', () => {
  it('hardens storage.session and arms housekeeping on install and on browser start', async () => {
    mock.triggerInstalled();
    await vi.waitFor(() => {
      expect(mock.storage.session.accessLevel).toBe('TRUSTED_CONTEXTS');
      expect(mock.alarms.has(HOUSEKEEPING_ALARM)).toBe(true);
    });

    await chrome.alarms.clearAll();
    mock.triggerStartup();
    await vi.waitFor(() => {
      expect(mock.alarms.has(HOUSEKEEPING_ALARM)).toBe(true);
    });
  });

  it('locks on the auto-lock alarm once the deadline has passed', async () => {
    await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
    const state = (await mock.sendMessage({ type: 'GET_STATE' })) as { unlockedUntil: number };
    vi.spyOn(Date, 'now').mockReturnValue(state.unlockedUntil + 1);

    mock.triggerAlarm(AUTOLOCK_ALARM);

    await vi.waitFor(() => {
      expect(mock.storage.session.snapshot()).toEqual({});
    });
  }, 30_000);

  it('panic-locks from the keyboard command', async () => {
    await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
    mock.triggerCommand('panic-lock');
    await vi.waitFor(() => {
      expect(mock.storage.session.snapshot()).toEqual({});
    });
  }, 30_000);

  it('opens the manager from the keyboard command', async () => {
    mock.triggerCommand('open-manager');
    await vi.waitFor(() => {
      expect(mock.createdTabs).toHaveLength(1);
    });
  });

  it('creates the context menus on install and on browser start', async () => {
    mock.triggerInstalled();
    await vi.waitFor(() => {
      expect(mock.menus.size).toBe(2);
    });

    // `contextMenus.create` throws on a duplicate id, and the worker restarts constantly — so a
    // second start has to be a no-op rather than an exception nobody sees.
    mock.triggerStartup();
    await vi.waitFor(() => {
      expect(mock.menus.size).toBe(2);
    });
  });

  it('vaults the active tab from the keyboard shortcut and says so on the badge', async () => {
    await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
    mock.openTabs.push({ id: 1, url: 'https://example.com/x', title: 'X', active: true });

    mock.triggerCommand('add-current-tab');

    await vi.waitFor(() => {
      expect(mock.badgeText()).toBe('✓');
    });
    const listed = (await mock.sendMessage({ type: 'LIST_ITEMS' })) as { total: number };
    expect(listed.total).toBe(2);
  }, 30_000);

  it('says on the badge that the vault is locked, since a shortcut has no window', async () => {
    mock.openTabs.push({ id: 1, url: 'https://example.com/x', title: 'X', active: true });
    mock.triggerCommand('add-current-tab');

    await vi.waitFor(() => {
      expect(mock.badgeText()).toBe('🔒');
    });
  });

  it('vaults a link from the context menu', async () => {
    await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
    mock.triggerMenuClick({ menuItemId: 'vm.add-link', linkUrl: 'https://example.com/linked' });

    await vi.waitFor(() => {
      expect(mock.badgeText()).toBe('✓');
    });
    const listed = (await mock.sendMessage({ type: 'LIST_ITEMS', query: 'linked' })) as {
      total: number;
    };
    expect(listed.total).toBe(1);
  }, 30_000);

  it('flags a page it will not vault, rather than failing silently', async () => {
    await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
    mock.openTabs.push({ id: 1, url: 'chrome://settings/', title: 'Settings', active: true });

    mock.triggerMenuClick({ menuItemId: 'vm.add-page' });

    await vi.waitFor(() => {
      expect(mock.badgeText()).toBe('!');
    });
    // Only the too-long refusal has a sentence to put in the tooltip (§16.3).
    expect(mock.actionTitle()).not.toBe('errorUrlTooLong');
  }, 30_000);

  it('flags a link whose address is too long with the badge, and says why in the tooltip', async () => {
    // The sentence about saving the site's shorter link has a page to appear on from the popup, the
    // manager and the detail pane. From the context menu the toolbar button is the only channel:
    // its `!`, and for this refusal its tooltip for as long as the `!` shows (§3.5, §16.3).
    await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
    mock.triggerMenuClick({
      menuItemId: 'vm.add-link',
      linkUrl: `https://example.com/linked?q=${'a'.repeat(2_100)}`,
    });

    await vi.waitFor(() => {
      expect(mock.badgeText()).toBe('!');
      expect(mock.actionTitle()).toBe('errorUrlTooLong');
    });
    const listed = (await mock.sendMessage({ type: 'LIST_ITEMS', query: 'linked' })) as {
      total: number;
    };
    expect(listed.total).toBe(0);

    // The badge clears itself, and the button's own tooltip comes back with it — not `''`, which
    // would leave no tooltip at all.
    await vi.waitFor(
      () => {
        expect(mock.badgeText()).toBe('');
        expect(mock.actionTitle()).toBe('actionTitle');
      },
      { timeout: BADGE_MS * 3 },
    );
  }, 30_000);

  it('says the same from the keyboard shortcut, for a page whose address is too long', async () => {
    await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
    mock.openTabs.push({
      id: 1,
      url: `https://example.com/long?q=${'a'.repeat(2_100)}`,
      title: 'Long',
      active: true,
    });

    mock.triggerCommand('add-current-tab');

    await vi.waitFor(() => {
      expect(mock.badgeText()).toBe('!');
      expect(mock.actionTitle()).toBe('errorUrlTooLong');
    });
    await vi.waitFor(
      () => {
        expect(mock.actionTitle()).toBe('actionTitle');
      },
      { timeout: BADGE_MS * 3 },
    );
  }, 30_000);

  it('locks on blur only once the setting is on', async () => {
    // A window for the session to belong to. Chrome always has one; the mock does not until asked.
    const home = await chrome.windows.create({ url: 'https://example.com/', focused: true });
    await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });

    // Default is off, so losing focus changes nothing. Give the handler a turn to prove it.
    mock.triggerFocusChanged(chrome.windows.WINDOW_ID_NONE);
    await Promise.resolve();
    expect(mock.storage.session.snapshot()['vm.session']).toBeDefined();

    mock.triggerFocusChanged(home?.id ?? 0);
    await mock.sendMessage({ type: 'SET_SETTINGS', settings: { lockOnBrowserBlur: true } });

    // Fake timers for the settle, so the file does not spend real seconds waiting for it — and so
    // no stray timer of the worker's own outlives the mock this test installed.
    vi.useFakeTimers();
    try {
      // The focus coming back to the window the session belongs to is not a blur, whatever
      // `onFocusChanged` says on the way: the popup opening and closing is exactly this pair.
      mock.triggerFocusChanged(chrome.windows.WINDOW_ID_NONE);
      mock.triggerFocusChanged(home?.id ?? 0);
      await vi.advanceTimersByTimeAsync(BLUR_SETTLE_MS + 250);
      expect(mock.storage.session.snapshot()['vm.session']).toBeDefined();

      // Leaving that window is what locks — here by leaving Chrome altogether.
      mock.triggerFocusChanged(chrome.windows.WINDOW_ID_NONE);
      await vi.advanceTimersByTimeAsync(BLUR_SETTLE_MS + 250);
      expect(mock.storage.session.snapshot()).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  /*
   * The other Chrome window is not an exception, which is the whole difference from how this
   * behaved before 2026-08-22: the setting says "lock when the current window loses focus", and a
   * second Chrome window is something the current window lost focus to.
   */
  it('locks when the focus moves to another Chrome window', async () => {
    const home = await chrome.windows.create({ url: 'https://example.com/', focused: true });
    await mock.sendMessage({ type: 'UNLOCK', password: PASSWORD });
    mock.triggerFocusChanged(home?.id ?? 0);
    await mock.sendMessage({ type: 'SET_SETTINGS', settings: { lockOnBrowserBlur: true } });

    vi.useFakeTimers();
    try {
      const other = await chrome.windows.create({ incognito: true, focused: true });
      mock.triggerFocusChanged(other?.id ?? 0);
      await vi.advanceTimersByTimeAsync(BLUR_SETTLE_MS + 250);
      expect(mock.storage.session.snapshot()).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);
});

describe('cold start', () => {
  it('answers its first message inside the budget, without reading storage', async () => {
    uninstallChromeMock();
    mock = installChromeMock({ manifestVersion: '1.2.3' });
    const localGet = vi.spyOn(mock.storage.local, 'get');
    const sessionGet = vi.spyOn(mock.storage.session, 'get');

    /**
     * The **best** of several cold starts, not a single one.
     *
     * The number this is guarding is a property of the code — how much work the entry point does
     * before it can answer — and a single sample in a suite that runs sixty files in parallel
     * measures the machine's scheduler as much as the worker. Anything that genuinely made startup
     * expensive would be in every sample, so the minimum still catches it, while a run that lost its
     * timeslice to another worker's PBKDF2 no longer fails the build.
     *
     * The first sample also pays for Vite transforming the module graph, which Chrome never does:
     * the extension ships one already-bundled file. Later samples re-evaluate from a warm transform
     * cache, which is the closer analogue of a service worker waking up.
     */
    let best = Number.POSITIVE_INFINITY;
    let readsBeforeFirstAnswer = 0;
    for (let sample = 0; sample < 5; sample++) {
      vi.resetModules();
      const started = performance.now();
      await import('../../../src/background/index.js');
      const response = await mock.sendMessage({ type: 'PING' });
      best = Math.min(best, performance.now() - started);
      if (sample === 0) {
        readsBeforeFirstAnswer = localGet.mock.calls.length + sessionGet.mock.calls.length;
      }
      expect(response).toEqual({ type: 'PONG', version: '1.2.3' });
      mock.terminateWorker();
    }

    // The real guarantee behind the budget: the entry registers listeners and returns. Every
    // storage read, key derivation and decryption is lazy, so this holds however slow the runner is.
    //
    // Counted **up to the first answer** rather than over the whole test, because the entry does
    // schedule one thing: the wake probe (§13.4), three seconds out and deliberately after this.
    expect(readsBeforeFirstAnswer).toBe(0);
    expect(best).toBeLessThan(COLD_START_BUDGET_MS);
  }, 30_000);
});
