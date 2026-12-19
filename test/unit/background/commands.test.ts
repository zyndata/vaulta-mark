import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  COMMANDS,
  closeExtensionTabs,
  handleCommand,
  isCommandName,
  openManager,
  registerCommandListener,
  type CommandDeps,
} from '../../../src/background/commands.js';
import { buildManifest } from '../../../build/manifest.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

let mock: ChromeMock;

function deps(): CommandDeps {
  return {
    lock: vi.fn(() => Promise.resolve()),
    touch: vi.fn(() => Promise.resolve(null)),
    addActiveTab: vi.fn(() => Promise.resolve()),
    quickClose: vi.fn(() => Promise.resolve()),
  };
}

beforeEach(() => {
  mock = installChromeMock();
});

afterEach(() => {
  uninstallChromeMock();
});

describe('COMMANDS', () => {
  it('is exactly what the manifest declares', () => {
    expect(Object.keys(buildManifest('1.0.0').commands ?? {}).sort()).toEqual([...COMMANDS].sort());
  });

  it('recognises its own names and nothing else', () => {
    for (const name of COMMANDS) expect(isCommandName(name)).toBe(true);
    expect(isCommandName('add-current-tab ')).toBe(false);
    expect(isCommandName('_execute_action')).toBe(false);
  });
});

describe('handleCommand', () => {
  it('panic-locks without flushing', async () => {
    const d = deps();
    await handleCommand('panic-lock', d);
    expect(d.lock).toHaveBeenCalledWith('panic');
  });

  it('opens the manager in a tab of its own', async () => {
    await handleCommand('open-manager', deps());
    expect(mock.createdTabs).toEqual([
      { url: `chrome-extension://${mock.chrome.runtime.id}/manager.html` },
    ]);
  });

  it('vaults the active tab on add-current-tab', async () => {
    const d = deps();
    await handleCommand('add-current-tab', d);
    expect(d.addActiveTab).toHaveBeenCalledTimes(1);
    expect(d.lock).not.toHaveBeenCalled();
  });

  it('ignores a name it does not know — Chrome can deliver one after an update', async () => {
    const d = deps();
    await handleCommand('vaultamark-from-a-previous-version', d);
    expect(d.lock).not.toHaveBeenCalled();
    expect(d.touch).not.toHaveBeenCalled();
    expect(d.addActiveTab).not.toHaveBeenCalled();
    expect(mock.createdTabs).toEqual([]);
  });
});

describe('registerCommandListener', () => {
  it('dispatches a keypress', async () => {
    const d = deps();
    registerCommandListener(d);
    mock.triggerCommand('panic-lock');
    await vi.waitFor(() => {
      expect(d.lock).toHaveBeenCalledWith('panic');
    });
  });
});

/**
 * The panic lock's second half (ARCHITECTURE §7.4): every page of ours in a tab is closed, and a
 * window that would be left empty gets a new tab first — the last tab of the last window quits the
 * browser, measured.
 */
describe('closeExtensionTabs', () => {
  const ours = (path: string): string => `chrome-extension://${mock.chrome.runtime.id}/${path}`;

  /**
   * The mock's calls, as the one promise-returning overload the code uses, and writable — so a test
   * can wrap or break one. The mock is rebuilt for every test, so nothing leaks into the next.
   */
  interface Calls {
    tabs: {
      create: (properties: chrome.tabs.CreateProperties) => Promise<chrome.tabs.Tab>;
      remove: (tabId: number) => Promise<void>;
    };
    runtime: {
      getContexts: (
        filter: chrome.runtime.ContextFilter,
      ) => Promise<chrome.runtime.ExtensionContext[]>;
    };
  }
  const api = (): Calls => mock.chrome;

  /** Every tab call, in order, so "created before removed" is something a test can see. */
  function journal(): string[] {
    const calls: string[] = [];
    const { tabs } = api();
    const create = tabs.create.bind(tabs);
    const remove = tabs.remove.bind(tabs);
    tabs.create = (properties) => {
      calls.push(`create ${String(properties.windowId)}`);
      return create(properties);
    };
    tabs.remove = (tabId) => {
      calls.push(`remove ${String(tabId)}`);
      return remove(tabId);
    };
    return calls;
  }

  it('closes nothing when no page of ours is in a tab', async () => {
    mock.openTabs.push({ id: 1, url: 'https://a.invalid/' }, { id: 2 });
    await closeExtensionTabs();
    expect(mock.removedTabs).toEqual([]);
    expect(mock.createdTabs).toEqual([]);
  });

  it('closes ours and leaves a web page in the same window alone', async () => {
    mock.openTabs.push(
      { id: 1, url: 'https://a.invalid/' },
      { id: 2, url: ours('manager.html') },
      { id: 3, url: ours('manager.html?onboarding=1') },
      // A tab whose address this extension may not read is still somebody else's page.
      { id: 4 },
    );
    await closeExtensionTabs();
    expect([...mock.removedTabs].sort()).toEqual([2, 3]);
    expect(mock.createdTabs).toEqual([]);
  });

  it('replaces the last tab of a window with a new one, created before ours go', async () => {
    const calls = journal();
    mock.openTabs.push(
      { id: 1, url: 'https://a.invalid/', windowId: 1 },
      { id: 2, url: ours('manager.html'), windowId: 1 },
      { id: 5, url: ours('manager.html'), windowId: 2 },
      { id: 6, url: ours('manager.html?onboarding=1'), windowId: 2 },
    );
    await closeExtensionTabs();

    // Chrome's own New Tab page: no address from us, and only where the window would be emptied.
    expect(mock.createdTabs).toEqual([{ windowId: 2, active: true }]);
    expect([...mock.removedTabs].sort()).toEqual([2, 5, 6]);
    const created = calls.indexOf('create 2');
    expect(created).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('remove 5')).toBeGreaterThan(created);
    expect(calls.indexOf('remove 6')).toBeGreaterThan(created);
  });

  it('replaces the only tab of the only window', async () => {
    mock.openTabs.push({ id: 9, url: ours('manager.html'), windowId: 4 });
    await closeExtensionTabs();
    expect(mock.createdTabs).toEqual([{ windowId: 4, active: true }]);
    expect(mock.removedTabs).toEqual([9]);
  });

  it('goes on past a tab that fails to close, and does not throw', async () => {
    mock.openTabs.push(
      { id: 1, url: 'https://a.invalid/' },
      { id: 2, url: ours('manager.html') },
      { id: 3, url: ours('manager.html') },
      { id: 4, url: ours('popup.html') },
    );
    const { tabs } = api();
    const remove = tabs.remove.bind(tabs);
    tabs.remove = (tabId) =>
      tabId === 2 ? Promise.reject(new Error('No tab with id: 2.')) : remove(tabId);

    await expect(closeExtensionTabs()).resolves.toBeUndefined();
    expect([...mock.removedTabs].sort()).toEqual([3, 4]);
  });

  it('leaves one of ours, already locked, in a window it could not give a new tab', async () => {
    mock.openTabs.push(
      { id: 5, url: ours('manager.html'), windowId: 2 },
      { id: 6, url: ours('manager.html'), windowId: 2 },
      { id: 7, url: 'https://a.invalid/', windowId: 3 },
      { id: 8, url: ours('manager.html'), windowId: 3 },
    );
    api().tabs.create = () => Promise.reject(new Error('No window with id: 2.'));

    await expect(closeExtensionTabs()).resolves.toBeUndefined();
    // Window 2 keeps one tab rather than risk being the browser's last; window 3 is unaffected.
    expect([...mock.removedTabs].sort()).toEqual([6, 8]);
  });

  it('does nothing, and does not throw, when the contexts cannot be listed', async () => {
    mock.openTabs.push({ id: 2, url: ours('manager.html') });
    api().runtime.getContexts = () => Promise.reject(new Error('unavailable'));
    await expect(closeExtensionTabs()).resolves.toBeUndefined();
    expect(mock.removedTabs).toEqual([]);
  });

  it('closes only top-level pages — a frame of ours in a web page is not ours to close', async () => {
    mock.openTabs.push({ id: 1, url: 'https://a.invalid/' }, { id: 2, url: ours('manager.html') });
    const { runtime } = api();
    const listed = await runtime.getContexts({});
    runtime.getContexts = () =>
      Promise.resolve([...listed, { ...listed[0]!, contextId: 'framed', tabId: 1, frameId: 3 }]);
    await closeExtensionTabs();
    expect(mock.removedTabs).toEqual([2]);
  });

  it('asks only for tabs', async () => {
    const { runtime } = api();
    const list = runtime.getContexts.bind(runtime);
    const asked: chrome.runtime.ContextFilter[] = [];
    runtime.getContexts = (filter) => {
      asked.push(filter);
      return list(filter);
    };
    await closeExtensionTabs();
    expect(asked).toEqual([{ contextTypes: ['TAB'] }]);
  });

  it('joins a close already under way rather than opening a second new tab', async () => {
    mock.openTabs.push({ id: 5, url: ours('manager.html'), windowId: 2 });
    await Promise.all([closeExtensionTabs(), closeExtensionTabs()]);
    expect(mock.createdTabs).toEqual([{ windowId: 2, active: true }]);
    expect(mock.removedTabs).toEqual([5]);

    // And once it has finished, the next press is a close of its own.
    mock.openTabs.push({ id: 6, url: ours('manager.html'), windowId: 2 });
    await closeExtensionTabs();
    expect(mock.removedTabs).toEqual([5, 6]);
  });
});

describe('openManager', () => {
  it('uses an extension-origin URL, never an absolute one', async () => {
    await openManager();
    expect(mock.createdTabs[0]?.url).toMatch(/^chrome-extension:\/\//);
  });
});
