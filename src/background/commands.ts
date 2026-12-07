/**
 * Keyboard commands, declared in `build/manifest.ts` and dispatched here.
 *
 * The names are a closed set shared with the manifest; `handleCommand` ignores anything else,
 * because a user can rebind our shortcuts on `chrome://extensions/shortcuts` but Chrome can also
 * deliver a command name from an older installed version after an update.
 *
 * Handlers are injected rather than imported so this module does not depend on `session.ts`, and so
 * a test can assert what a keypress dispatches to without unlocking a vault.
 */

import type { LockReason } from '../shared/messages.js';

export const COMMANDS = [
  'add-current-tab',
  'panic-lock',
  'open-manager',
  'quick-close',
] as const;

export type CommandName = (typeof COMMANDS)[number];

const COMMAND_NAMES: ReadonlySet<string> = new Set<string>(COMMANDS);

export function isCommandName(name: string): name is CommandName {
  return COMMAND_NAMES.has(name);
}

export interface CommandDeps {
  readonly lock: (reason: LockReason) => Promise<void>;
  /** Re-arms the idle window. */
  readonly touch: () => Promise<unknown>;
  /** Vault the active tab and report the outcome on the toolbar badge — there is no window here. */
  readonly addActiveTab: () => Promise<void>;
  /** Close the active tab and delete its domain's history (§12.3). Off unless enabled. */
  readonly quickClose: () => Promise<void>;
}

/** The manager page, in a tab of its own. */
export async function openManager(): Promise<void> {
  await chrome.tabs.create({ url: chrome.runtime.getURL('manager.html') });
}

/** The close in progress, which a second press joins (ARCHITECTURE §7.4, point 5). */
let closing: Promise<void> | null = null;

/**
 * The panic lock's second half: close every page of ours that is in a tab (ARCHITECTURE §7.4).
 *
 * Called by whoever panic-locked, once the lock has returned — the key and the broadcast never wait
 * on a tab. `getContexts` lists this extension's own documents without a permission; the popup is
 * not among the tabs and closes itself on the broadcast. Never throws: by now the lock has
 * happened, and a tab that will not close has already had the vault taken off it by the lock.
 */
export function closeExtensionTabs(): Promise<void> {
  closing ??= closeAll().finally(() => {
    closing = null;
  });
  return closing;
}

async function closeAll(): Promise<void> {
  let contexts: chrome.runtime.ExtensionContext[];
  try {
    contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'] });
  } catch {
    return;
  }
  const byWindow = new Map<number, number[]>();
  for (const { tabId, windowId, frameId } of contexts) {
    // A frame of ours inside somebody else's tab is not ours to close.
    if (frameId !== 0 || tabId < 0) continue;
    const tabs = byWindow.get(windowId) ?? [];
    if (!tabs.includes(tabId)) tabs.push(tabId);
    byWindow.set(windowId, tabs);
  }
  await Promise.allSettled([...byWindow].map(([windowId, ours]) => closeIn(windowId, ours)));
}

/**
 * One window's share. Its last tab is replaced rather than closed: removing the only tab of the
 * only window quits the browser (measured, §7.4), so a window left with nothing of anyone else's
 * gets Chrome's New Tab page first. If that cannot be made, one of ours stays, already cleared.
 */
async function closeIn(windowId: number, ours: readonly number[]): Promise<void> {
  let spared = 0;
  try {
    const all = await chrome.tabs.query({ windowId });
    if (all.every((tab) => tab.id !== undefined && ours.includes(tab.id))) {
      await chrome.tabs.create({ windowId, active: true });
    }
  } catch {
    spared = 1;
  }
  await Promise.allSettled(ours.slice(spared).map((tabId) => chrome.tabs.remove(tabId)));
}

export async function handleCommand(name: string, deps: CommandDeps): Promise<void> {
  switch (name) {
    case 'panic-lock':
      // Panic-lock does not flush: someone reaching for this shortcut wants the key gone, and
      // waiting on a storage write to save a half-typed note defeats the point. The open UIs blank
      // themselves on the `SESSION_LOCKED` broadcast that `lock()` sends, and the `lock` wired in
      // here then closes them (`closeExtensionTabs`, §7.4).
      await deps.lock('panic');
      return;
    case 'open-manager':
      await openManager();
      return;
    case 'add-current-tab':
      // The keystroke is the user gesture that grants `activeTab` for the tab in front of them,
      // which is the whole reason this entry point can read a URL without a host permission (D25).
      // `addActiveTab` touches the idle window itself, on the path where there is a vault to touch.
      await deps.addActiveTab();
      return;
    case 'quick-close':
      // Deliberately does *not* touch the idle window. Quick-close is about the browser rather than
      // about the vault — it works while locked, and using it should not hold a vault open.
      await deps.quickClose();
      return;
    default:
      return;
  }
}

/**
 * Register the command listener.
 *
 * Called synchronously from the service-worker entry: a keyboard shortcut is one of the events that
 * *wakes* a dead worker, and MV3 only delivers it to listeners registered during the initial
 * evaluation.
 */
export function registerCommandListener(deps: CommandDeps): void {
  chrome.commands.onCommand.addListener((name) => {
    void handleCommand(name, deps);
  });
}
