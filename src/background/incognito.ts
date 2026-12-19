/**
 * Opening a vaulted link, which VaultaMark does in incognito or explains why it cannot
 * (ARCHITECTURE §9).
 *
 * Incognito-only opening is half the product: a vaulted URL that is opened in a normal window lands
 * in history, in the omnibox's prediction data, and in whatever else the profile records — which is
 * the exact leak the vault exists to prevent. So the default path is an incognito window, the
 * fallback is a normal one, and the fallback is never taken without the user choosing it.
 *
 * The awkward part is that **there is no API to request incognito access.** `"Allow in Incognito"`
 * is a checkbox on `chrome://extensions`, which we can open but not operate, and Chrome offers no
 * permission prompt for it. All we can do is detect the state, explain it, **open** that page for
 * the user (`chrome.tabs.create` reaches a `chrome://` address — corrected 2026-08-17), and offer a
 * Re-check button — which is what the guided prompt in `ui/incognito-prompt.ts` does.
 *
 * `incognito: "spanning"` in the manifest (D29) is what makes any of this work: one service worker
 * across normal and incognito windows, so the vault the user just unlocked is still unlocked in the
 * window we open. Under `"split"` the incognito side would be a second, separately-locked instance.
 */

import { fromBase64Url, toBase64Url } from '../crypto/codec.js';
import type { OpenStatus } from '../shared/messages.js';
import { readHistoryRecord, writeHistoryRecord } from '../storage/local.js';
import type { VaultCipher } from '../storage/repo.js';

/**
 * The last `isAllowedIncognitoAccess()` answer, for this worker's lifetime.
 *
 * "Cached per session" in §9 means exactly this much: MV3 tears the worker down after ~30 seconds
 * of idle, so the cache is short-lived and self-healing by construction. That is a feature — the
 * one event that would invalidate it, the user flipping the toggle, is followed either by a new
 * worker or by the Re-check button, and observing it properly would mean the `management`
 * permission, which is not worth an install-time warning for a checkbox we can re-read for free.
 */
let cachedAccess: boolean | null = null;

/** Whether "Allow in Incognito" is on. `recheck` skips the cache — the Re-check button's path. */
export async function isAllowedIncognitoAccess(recheck = false): Promise<boolean> {
  if (!recheck && cachedAccess !== null) return cachedAccess;
  const allowed = await chrome.extension.isAllowedIncognitoAccess();
  cachedAccess = allowed;
  return allowed;
}

/** Drop the cached answer. Called on lock, so a fresh session never inherits a stale one. */
export function forgetIncognitoAccess(): void {
  cachedAccess = null;
}

/** `chrome://extensions/?id=<our id>` — the page the prompt's first step opens in a tab. */
export function extensionSettingsUrl(): string {
  return `chrome://extensions/?id=${chrome.runtime.id}`;
}

export interface OpenOptions {
  /** Reuse an open incognito window instead of creating one. From `reuseIncognitoWindow`. */
  readonly reuseWindow?: boolean;
  /** Open in a normal window even though incognito access is off. An explicit user choice only. */
  readonly force?: boolean;
}

/**
 * Open a URL the way §9 specifies.
 *
 * Returns rather than throws for the "not allowed" case: it is not a failure, it is the state the
 * UI has a whole screen for.
 */
export async function openVaulted(url: string, options: OpenOptions = {}): Promise<OpenStatus> {
  if (await isAllowedIncognitoAccess()) {
    if (options.reuseWindow === true) {
      const existing = await findIncognitoWindow();
      if (existing !== undefined) {
        await chrome.tabs.create({ windowId: existing, url, active: true });
        await focusWindow(existing);
        return 'incognito';
      }
    }
    await chrome.windows.create({ incognito: true, url, focused: true, ...(await sourceShape()) });
    return 'incognito';
  }

  if (options.force !== true) return 'needs-incognito-access';
  // The user was told, in the guided prompt, that this visit is recorded in history.
  await chrome.windows.create({ url, focused: true, ...(await sourceShape()) });
  return 'normal';
}

/* ------------------------------------------------------------------ the history queue */

/**
 * Hosts the user asked to clear from history after a normal-window fallback, kept twice (§9).
 *
 * The host of a vaulted URL *is* vault content, and INV-6 says vault content never reaches disk in
 * the clear. So the copy in the clear is in `chrome.storage.session` — memory-backed, restricted to
 * trusted contexts, emptied by `session.lock()` with the key — and the copy on disk, under the same
 * key name in `storage.local`, is sealed under the vault's key. That one is the promise outliving
 * what the session area does not: Chrome closing, or an update, before the vault locks.
 */
export const HISTORY_QUEUE_KEY = 'vm.historyQueue';

/**
 * Queue a URL's host for the history cleanup Phase 9 performs, in both copies. Duplicates collapse.
 *
 * `open` is the session's lock check, taken by the caller before the open began (§5.5): the window
 * opens first, and a lock landing meanwhile has emptied the session area and had its drain, so
 * nothing is written for it. The sealed copy is best-effort — `storage.local` can be full — and the
 * session copy then keeps the host until the lock.
 */
export async function queueHistoryCleanup(
  url: string,
  cipher: VaultCipher,
  open: () => boolean,
): Promise<void> {
  let host: string;
  try {
    // `hostname`, not `host`: the cleanup takes each entry's registrable domain and compares it to
    // what `urlBelongsTo` derives from history URLs' hostnames. A port made "192.168.1.10:5000" a
    // domain no history entry could belong to — a NAS bookmark's visit stayed in history for good.
    host = new URL(url).hostname;
  } catch {
    return;
  }
  if (host === '') return;
  const queued = new Set(await readHistoryQueue(cipher));
  if (queued.has(host)) return;
  queued.add(host);
  const hosts = [...queued];
  if (!open()) return;
  await chrome.storage.session.set({ [HISTORY_QUEUE_KEY]: hosts });
  try {
    const sealed = toBase64Url(await cipher.seal('history', '', hosts));
    if (open()) await writeHistoryRecord(sealed);
  } catch {
    // Kept in the session copy, which the lock drains; only a session ending first can lose it now.
  }
}

/**
 * The queued hosts, both copies. `background/history.ts` drains this; anything malformed, or sealed
 * under any other key or purpose, reads as empty.
 */
export async function readHistoryQueue(cipher: VaultCipher): Promise<readonly string[]> {
  const raw = (await chrome.storage.session.get(HISTORY_QUEUE_KEY))[HISTORY_QUEUE_KEY];
  return [...new Set([...hostsIn(raw), ...(await readSealedQueue(cipher))])];
}

/** The sealed copy alone — `sealed` as already read, if it was. Never throws. */
export async function readSealedQueue(
  cipher: VaultCipher,
  sealed?: string | null,
): Promise<string[]> {
  try {
    const stored = sealed === undefined ? await readHistoryRecord() : sealed;
    return stored === null ? [] : hostsIn(await cipher.open('history', '', fromBase64Url(stored)));
  } catch {
    return [];
  }
}

function hostsIn(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === 'string') : [];
}

/**
 * Forget the queue, both copies.
 *
 * Called once the cleanup on lock has had its turn (`background/history.ts`). The lock clears the
 * whole session area a moment later anyway; doing it explicitly here is what makes the drain
 * one-shot rather than "whatever survived", including on the path where the permission was never
 * granted and there was nothing to drain it *with*.
 */
export async function clearHistoryQueue(): Promise<void> {
  await chrome.storage.session.remove(HISTORY_QUEUE_KEY);
  await writeHistoryRecord(null);
}

/* ------------------------------------------------------------------ windows */

/** The id of an open incognito window, if there is one. Normal windows and popups are skipped. */
async function findIncognitoWindow(): Promise<number | undefined> {
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  return windows.find((window) => window.incognito)?.id;
}

/**
 * The shape of the window the open was asked from, for the new one to copy (§9).
 *
 * Chrome gives an API-created window its own default size and cascaded position, so without this a
 * link opened from a maximised browser lands in a smaller window beside it. The asking window is
 * the last-focused normal one whether the ask came from the manager's tab or from the popup — the
 * popup is not a window in Chrome's model, so the browser window it hangs off stays last-focused.
 *
 * `maximized` and `fullscreen` are passed as a state and nothing else, because Chrome refuses a
 * state combined with bounds. A minimised source has no shape worth copying, and no source at all
 * (the last window just closed) is Chrome's default — both are `{}`, never an error.
 */
async function sourceShape(): Promise<chrome.windows.CreateData> {
  let source: chrome.windows.Window;
  try {
    source = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
  } catch {
    return {};
  }
  if (source.state === 'maximized' || source.state === 'fullscreen') return { state: source.state };
  if (source.state === 'minimized') return {};
  const { left, top, width, height } = source;
  if (left === undefined || top === undefined || width === undefined || height === undefined) {
    return {};
  }
  return { left, top, width, height };
}

/**
 * Bring the reused window forward.
 *
 * Best-effort: a window that vanished between `getAll` and here is a race, not an error, and the
 * tab was created before this ran either way.
 */
async function focusWindow(windowId: number): Promise<void> {
  try {
    await chrome.windows.update(windowId, { focused: true });
  } catch {
    // Nothing to do and nothing to report — the tab is open.
  }
}
