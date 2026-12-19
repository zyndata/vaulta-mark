/**
 * An in-memory `chrome.*` for unit and integration tests.
 *
 * The parts that matter are the storage areas: `chrome.storage.sync` is a hostile little API
 * with per-item byte caps, a total byte cap, an item-count cap and two write-rate ceilings, and
 * every one of those turns into a user-visible failure in the field if we only ever test against
 * an infinite in-memory map. So the mock enforces them, with an injectable clock so a test can
 * exhaust a rate budget without waiting a minute.
 *
 * Everything else (runtime, alarms, windows, permissions, identity, i18n) is a straightforward
 * fake with listener plumbing and a manual trigger, because MV3 gives us no way to provoke those
 * events from inside a test.
 *
 * Not a general-purpose `chrome` implementation: it models what VaultaMark actually calls, and
 * fails loudly on the rest.
 */

import { OPTIONAL_PERMISSIONS } from '../../build/manifest.js';
import { resetPluralLocale } from '../../src/ui/plural.js';

/** Chrome's documented `chrome.storage.sync` limits — docs/ARCHITECTURE.md §5.2. */
export const SYNC_LIMITS = {
  QUOTA_BYTES: 102_400,
  QUOTA_BYTES_PER_ITEM: 8_192,
  MAX_ITEMS: 512,
  MAX_WRITE_OPERATIONS_PER_HOUR: 1_800,
  MAX_WRITE_OPERATIONS_PER_MINUTE: 120,
} as const;

/** `chrome.storage.local`'s cap. `storage.session` has its own, much smaller one. */
export const LOCAL_LIMITS = {
  QUOTA_BYTES: 10_485_760,
} as const;

export const SESSION_LIMITS = {
  QUOTA_BYTES: 10_485_760,
} as const;

/** A stand-in for the 32-character id Chrome assigns; only its shape matters to us. */
const EXTENSION_ID = 'vaultamarktestextensionidaaaaaaaa';

export type StoredValue = unknown;

/** One `chrome.scripting.executeScript` call, as the thumbnail tests read them back. */
export interface MockInjection {
  readonly tabId?: number;
  readonly files?: readonly string[];
  /** Whether this was the `func:` reader injection rather than the `files:` one. */
  readonly hasFunc: boolean;
  /**
   * What was passed to the `func:` injection — the worker's `CaptureRequest` since Phase 19.
   *
   * Recorded because *what the worker asked the page for* is now a claim worth testing on its own:
   * "an icon was not stored" and "an icon was never asked for" are different products, and only the
   * second one honours §10.1's rule that an upgrade never overwrites.
   */
  readonly args?: readonly unknown[];
}
export type StorageSnapshot = Record<string, StoredValue>;

export interface StorageChange {
  oldValue?: StoredValue;
  newValue?: StoredValue;
}

type ChangeListener = (changes: Record<string, StorageChange>, areaName: string) => void;

export interface Clock {
  now(): number;
  /** Move the mock clock forward. Rate budgets are recomputed against it, nothing else. */
  advance(ms: number): void;
}

export function createClock(start = 1_750_000_000_000): Clock {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

interface AreaLimits {
  quotaBytes: number;
  quotaBytesPerItem?: number;
  maxItems?: number;
  maxWritesPerMinute?: number;
  maxWritesPerHour?: number;
}

/** Chrome charges the key name plus the JSON encoding of the value against the quota. */
export function itemBytes(key: string, value: StoredValue): number {
  return key.length + JSON.stringify(value).length;
}

class StorageArea {
  readonly #data = new Map<string, StoredValue>();
  /**
   * What each stored item is charged, measured when it was written, and their sum. Measuring the
   * whole area again on every write made a test that writes beside megabytes of data spend seconds
   * serialising what had not changed. Chrome serialises a value when it is written, so a stored
   * object changed afterwards in place changes nothing it is charged for — here neither.
   */
  readonly #sizes = new Map<string, number>();
  #total = 0;
  readonly #writes: number[] = [];

  constructor(
    private readonly name: string,
    private readonly limits: AreaLimits,
    private readonly clock: Clock,
    private readonly emit: (changes: Record<string, StorageChange>, area: string) => void,
  ) {}

  get QUOTA_BYTES(): number {
    return this.limits.quotaBytes;
  }

  get QUOTA_BYTES_PER_ITEM(): number | undefined {
    return this.limits.quotaBytesPerItem;
  }

  get MAX_ITEMS(): number | undefined {
    return this.limits.maxItems;
  }

  /** Test helper: the raw contents, without going through the quota machinery. */
  snapshot(): StorageSnapshot {
    return Object.fromEntries(this.#data);
  }

  /** Test helper: the number of write operations charged in the current minute. */
  writesInLastMinute(): number {
    return this.#writesSince(60_000);
  }

  get = (
    keys?: string | string[] | Record<string, StoredValue> | null,
  ): Promise<StorageSnapshot> => {
    if (keys === undefined || keys === null) return Promise.resolve(this.snapshot());

    const result: StorageSnapshot = {};
    if (typeof keys === 'string') {
      if (this.#data.has(keys)) result[keys] = this.#data.get(keys);
      return Promise.resolve(result);
    }
    if (Array.isArray(keys)) {
      for (const key of keys) if (this.#data.has(key)) result[key] = this.#data.get(key);
      return Promise.resolve(result);
    }
    for (const [key, fallback] of Object.entries(keys)) {
      result[key] = this.#data.has(key) ? this.#data.get(key) : fallback;
    }
    return Promise.resolve(result);
  };

  set = (items: Record<string, StoredValue>): Promise<void> => {
    const rateError = this.#chargeWrite();
    if (rateError) return Promise.reject(rateError);

    const { quotaBytesPerItem, maxItems, quotaBytes } = this.limits;

    const sizes = new Map<string, number>();
    for (const [key, value] of Object.entries(items)) {
      if (value === undefined) {
        return Promise.reject(
          new Error(`${this.name}: value for "${key}" is not JSON-serializable`),
        );
      }
      const size = itemBytes(key, value);
      if (quotaBytesPerItem !== undefined && size > quotaBytesPerItem) {
        return Promise.reject(new Error('QUOTA_BYTES_PER_ITEM quota exceeded'));
      }
      sizes.set(key, size);
    }

    let count = this.#data.size;
    let total = this.#total;
    for (const [key, size] of sizes) {
      if (!this.#data.has(key)) count += 1;
      total += size - (this.#sizes.get(key) ?? 0);
    }

    if (maxItems !== undefined && count > maxItems) {
      return Promise.reject(new Error('MAX_ITEMS quota exceeded'));
    }
    if (total > quotaBytes) {
      return Promise.reject(new Error('QUOTA_BYTES quota exceeded'));
    }

    const changes: Record<string, StorageChange> = {};
    for (const [key, value] of Object.entries(items)) {
      const oldValue = this.#data.get(key);
      if (this.#data.has(key)) changes[key] = { oldValue, newValue: value };
      else changes[key] = { newValue: value };
      this.#data.set(key, value);
      this.#sizes.set(key, sizes.get(key) ?? 0);
    }
    this.#total = total;
    this.emit(changes, this.name);
    return Promise.resolve();
  };

  remove = (keys: string | string[]): Promise<void> => {
    const rateError = this.#chargeWrite();
    if (rateError) return Promise.reject(rateError);

    const changes: Record<string, StorageChange> = {};
    for (const key of typeof keys === 'string' ? [keys] : keys) {
      if (!this.#data.has(key)) continue;
      changes[key] = { oldValue: this.#data.get(key) };
      this.#data.delete(key);
      this.#total -= this.#sizes.get(key) ?? 0;
      this.#sizes.delete(key);
    }
    if (Object.keys(changes).length > 0) this.emit(changes, this.name);
    return Promise.resolve();
  };

  clear = (): Promise<void> => {
    const rateError = this.#chargeWrite();
    if (rateError) return Promise.reject(rateError);

    const changes: Record<string, StorageChange> = {};
    for (const [key, value] of this.#data) changes[key] = { oldValue: value };
    this.#data.clear();
    this.#sizes.clear();
    this.#total = 0;
    if (Object.keys(changes).length > 0) this.emit(changes, this.name);
    return Promise.resolve();
  };

  getBytesInUse = (keys?: string | string[] | null): Promise<number> => {
    if (keys === undefined || keys === null) return Promise.resolve(this.#total);
    const list = typeof keys === 'string' ? [keys] : keys;
    let total = 0;
    for (const key of list) total += this.#sizes.get(key) ?? 0;
    return Promise.resolve(total);
  };

  /** `storage.session` only; recorded so a test can assert we set TRUSTED_CONTEXTS. */
  accessLevel: string | undefined = undefined;
  setAccessLevel = (options: { accessLevel: string }): Promise<void> => {
    this.accessLevel = options.accessLevel;
    return Promise.resolve();
  };

  #writesSince(windowMs: number): number {
    const cutoff = this.clock.now() - windowMs;
    return this.#writes.filter((at) => at > cutoff).length;
  }

  #chargeWrite(): Error | null {
    const { maxWritesPerMinute, maxWritesPerHour } = this.limits;
    if (maxWritesPerMinute === undefined && maxWritesPerHour === undefined) return null;

    if (maxWritesPerMinute !== undefined && this.#writesSince(60_000) >= maxWritesPerMinute) {
      return new Error('MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded');
    }
    if (maxWritesPerHour !== undefined && this.#writesSince(3_600_000) >= maxWritesPerHour) {
      return new Error('MAX_WRITE_OPERATIONS_PER_HOUR quota exceeded');
    }

    this.#writes.push(this.clock.now());
    return null;
  }
}

class Event<Listener extends (...args: never[]) => unknown> {
  readonly listeners = new Set<Listener>();
  addListener = (listener: Listener): void => void this.listeners.add(listener);
  removeListener = (listener: Listener): void => void this.listeners.delete(listener);
  hasListener = (listener: Listener): boolean => this.listeners.has(listener);
  hasListeners = (): boolean => this.listeners.size > 0;
}

/** A window as `chrome.windows.getAll` / `getLastFocused` answer it. The shape fields are optional, as in Chrome. */
export interface MockWindow {
  id: number;
  incognito: boolean;
  type: string;
  state?: string;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
}

/** What `chrome.windows.create` was asked for. */
export interface MockWindowCreate {
  url?: string | string[];
  incognito?: boolean;
  focused?: boolean;
  state?: string;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
}

export interface ChromeMock {
  /** The object to install as `globalThis.chrome`. */
  readonly chrome: typeof chrome;
  readonly clock: Clock;
  readonly storage: {
    readonly local: StorageArea;
    readonly sync: StorageArea;
    readonly session: StorageArea;
  };
  /** Permissions the profile has granted. Optional ones start ungranted, as in a fresh install. */
  readonly grantedPermissions: Set<string>;
  /** Windows created via `chrome.windows.create`, in order. */
  readonly createdWindows: MockWindowCreate[];
  /** Alarms currently armed, by name. */
  readonly alarms: Map<string, { periodInMinutes?: number; scheduledTime: number }>;
  /**
   * Drop every registered listener, the way MV3 tearing the service worker down does.
   *
   * Call this before re-importing the worker in a test that simulates a restart. Without it the
   * old module registry keeps answering messages alongside the new one — two workers over one
   * storage area, which is a state Chrome never produces.
   *
   * Listeners only, and nothing is landed for the worker that goes: its timers and whatever it was
   * doing run on until the test ends, where `setup/own-browser.ts` stops them.
   */
  terminateWorker(): void;
  /** Fire `chrome.runtime.onInstalled`. */
  triggerInstalled(reason?: string): void;
  /** Fire `chrome.runtime.onStartup`. */
  triggerStartup(): void;
  /** Fire `chrome.alarms.onAlarm` for one armed alarm. */
  triggerAlarm(name: string): void;
  /** Fire `chrome.commands.onCommand`, as a keyboard shortcut does. */
  triggerCommand(name: string): void;
  /**
   * Fire `chrome.windows.onFocusChanged`, and record the focus state it announces.
   *
   * Pass `WINDOW_ID_NONE` (-1) for "no Chrome window has focus" — which `getLastFocused()` then
   * reports as `focused: false`, exactly as the browser does. Firing `-1` and then a window id is
   * the switch-between-windows pair Chrome really delivers.
   */
  triggerFocusChanged(windowId: number): void;
  /**
   * Fire `chrome.idle.onStateChanged`. Throws when the optional `idle` permission is not granted,
   * because Chrome does not expose `chrome.idle` at all in that case.
   */
  triggerIdleState(state: 'active' | 'idle' | 'locked'): void;
  /** Tabs created via `chrome.tabs.create`, in order. */
  readonly createdTabs: { url?: string; windowId?: number; active?: boolean }[];
  /**
   * The tabs `chrome.tabs.query` answers with. Replace the contents to change the active tab.
   *
   * A tab whose `url` is at this extension's origin is one of our pages, and is what
   * `chrome.runtime.getContexts` reports as a `TAB` context — which Chrome does without any
   * permission, as it is the extension's own document.
   */
  readonly openTabs: {
    id: number;
    url?: string;
    title?: string;
    active?: boolean;
    /** The window the tab is in. Absent is window 1, so a test about one window need not say so. */
    windowId?: number;
    /** What Chrome resolved as this page's icon. Sensitive: present only under `activeTab` (§10.1). */
    favIconUrl?: string;
  }[];
  /** Tab ids passed to `chrome.tabs.remove`, in order. */
  readonly removedTabs: number[];
  /**
   * Script injections performed through `chrome.scripting.executeScript`, in order.
   *
   * Phase 11's tier gate is "nothing is injected", not "the result is thrown away", so a test that
   * only checked the stored item would pass against a build that injected on every add. This is
   * what makes the difference observable.
   */
  readonly injections: MockInjection[];
  /**
   * What a `func:` injection answers with — the page's `CaptureResult`, as Chrome would serialise
   * it. `null` models a page with no capture hook: navigated away, or never injected into.
   */
  captureResult: unknown;
  /** Make every injection fail, as a restricted page or a missing `activeTab` grant does. */
  injectionFails: boolean;
  /** The windows `chrome.windows.getAll` answers with, plus everything `create` appended. */
  readonly openWindows: MockWindow[];
  /** What `chrome.extension.isAllowedIncognitoAccess()` answers. Off, as a fresh install is. */
  incognitoAccess: boolean;
  /** Context menus currently created, by id. `removeAll` empties it. */
  readonly menus: Map<string, { title?: string; contexts?: readonly string[] }>;
  /**
   * Chrome's own bookmark tree, as `chrome.bookmarks.getTree` answers it.
   *
   * Replace the contents to change what an import sees. The outer node is the unnamed real root,
   * exactly as Chrome reports it — `readNativeTree` drops it and promotes its children, and a mock
   * that skipped it would let that bug through.
   */
  readonly bookmarkRoots: MockBookmarkNode[];
  /** What `chrome.identity` does. Present whether or not the permission has been granted. */
  readonly identity: MockIdentity;
  /**
   * The profile's browsing history, as `chrome.history.search` answers it.
   *
   * Push entries to set a scenario up. `deleteUrl` removes from here, so the state after a cleanup
   * is observable rather than only the call list.
   */
  readonly historyEntries: MockHistoryEntry[];
  /** The `text` of every `history.search`, in order. Non-vaulted domains must never appear. */
  readonly historySearches: string[];
  /** URLs passed to `chrome.history.deleteUrl`, in order. The exact list Phase 9 asserts on. */
  readonly deletedHistory: string[];
  /** URLs `deleteUrl` refuses, the way Chrome refuses one it does not consider deletable. */
  readonly undeletableHistory: Set<string>;
  /** Ids passed to `chrome.bookmarks.removeTree`, in order. */
  readonly removedBookmarks: string[];
  /** Ids `removeTree` refuses, the way Chrome refuses its permanent folders. */
  readonly undeletableBookmarks: Set<string>;
  /** Fire `chrome.contextMenus.onClicked`. */
  triggerMenuClick(info: { menuItemId: string; linkUrl?: string; selectionText?: string }): void;
  /** The toolbar badge's current text, as `chrome.action.setBadgeText` left it. */
  badgeText(): string;
  /** The size-to-path map of the last `chrome.action.setIcon`, or `null` if it was never called. */
  actionIcon(): Record<string, string> | null;
  /** The last `chrome.action.setTitle`, or `null` if it was never called. */
  actionTitle(): string | null;
  /** `chrome.idle.setDetectionInterval`'s last argument, or `undefined` if never called. */
  idleDetectionInterval(): number | undefined;
  /** Send a message the way a popup would, resolving with the first response given. */
  sendMessage(message: unknown): Promise<unknown>;
  /**
   * Messages sent — by a test, a page or the worker — and not answered yet. What a page test waits
   * on to know that every request it made has had its answer.
   */
  messagesInFlight(): number;
  /**
   * Register an extra `onMessage` listener, the way an open extension page does. Returns the
   * messages it received — which is how a test observes a broadcast from the service worker.
   */
  observeMessages(): unknown[];

}

/**
 * One end of a mocked `chrome.runtime` port.
 *
 * Structural rather than a re-export of `chrome.runtime.Port`, because the real type carries a
 * `sender` and a handful of fields no test sets — and a mock that has to fill them in to compile
 * is a mock that drifts.
 */
export interface MockPort {
  readonly name: string;
  postMessage(message: unknown): void;
  disconnect(): void;
  readonly onMessage: { addListener(listener: (message: unknown) => void): void };
  readonly onDisconnect: { addListener(listener: () => void): void };
}

/** One entry of the mocked history. Mirrors the fields `chrome.history.HistoryItem` gives us. */
export interface MockHistoryEntry {
  url: string;
  title?: string;
  visitCount?: number;
  lastVisitTime?: number;
}

/** The knobs on `chrome.identity`. See the getter that installs it for what each one models. */
export interface MockIdentity {
  /** What `getAuthToken` answers. `null` makes it reject — a profile not signed into Chrome. */
  token: string | null;
  /** Make the non-interactive call fail, as Chrome does before the first consent. */
  needsInteraction: boolean;
  /** Tokens passed to `removeCachedAuthToken`, in order. */
  readonly removedTokens: string[];
  /** Authorization URLs `launchWebAuthFlow` was given, in order. */
  readonly authFlowUrls: string[];
  /** Every `getAuthToken` call, so a test can assert the scope list it asked for. */
  readonly calls: { interactive: boolean; scopes: string[] }[];
  /** The redirect the flow lands on, or `null` for a window the user closed. */
  webAuthFlow: (url: string) => string | null;
  /**
   * What happens while a consent window is open, awaited before it answers: by `launchWebAuthFlow`,
   * and by an interactive `getAuthToken` on a signed-in profile. Google's window can stay up for
   * minutes, and a test locks the vault in here.
   */
  whileConsenting: () => void | Promise<void>;
}

/** One node of the mocked bookmark tree. Mirrors `chrome.bookmarks.BookmarkTreeNode`. */
export interface MockBookmarkNode {
  id: string;
  title: string;
  url?: string;
  dateAdded?: number;
  children?: MockBookmarkNode[];
}

export interface ChromeMockOptions {
  clock?: Clock;
  manifestVersion?: string;
  grantedPermissions?: readonly string[];
  /** Whether "Allow in Incognito" starts on. Off by default, as it is on a fresh install. */
  incognitoAccess?: boolean;
  /**
   * The browser UI language, which `src/ui/plural.ts` resolves into a locale and asks
   * `Intl.PluralRules` about. `en` unless a test is about a language with more than two forms.
   */
  uiLanguage?: string;
}

export function createChromeMock(options: ChromeMockOptions = {}): ChromeMock {
  const clock = options.clock ?? createClock();
  const onChanged = new Event<ChangeListener>();

  const emit = (changes: Record<string, StorageChange>, area: string): void => {
    for (const listener of onChanged.listeners) listener(changes, area);
  };

  const local = new StorageArea('local', { quotaBytes: LOCAL_LIMITS.QUOTA_BYTES }, clock, emit);
  const session = new StorageArea(
    'session',
    { quotaBytes: SESSION_LIMITS.QUOTA_BYTES },
    clock,
    emit,
  );
  const sync = new StorageArea(
    'sync',
    {
      quotaBytes: SYNC_LIMITS.QUOTA_BYTES,
      quotaBytesPerItem: SYNC_LIMITS.QUOTA_BYTES_PER_ITEM,
      maxItems: SYNC_LIMITS.MAX_ITEMS,
      maxWritesPerMinute: SYNC_LIMITS.MAX_WRITE_OPERATIONS_PER_MINUTE,
      maxWritesPerHour: SYNC_LIMITS.MAX_WRITE_OPERATIONS_PER_HOUR,
    },
    clock,
    emit,
  );

  type MessageListener = (
    message: unknown,
    sender: unknown,
    sendResponse: (response?: unknown) => void,
  ) => boolean | undefined;
  type AlarmListener = (alarm: { name: string; scheduledTime: number }) => void;
  type InstalledListener = (details: { reason: string }) => void;
  type StartupListener = () => void;
  type FocusListener = (windowId: number) => void;
  type ConnectListener = (port: MockPort) => void;
  type CommandListener = (name: string) => void;
  type IdleListener = (state: 'active' | 'idle' | 'locked') => void;
  type MenuListener = (info: {
    menuItemId: string;
    linkUrl?: string;
    selectionText?: string;
  }) => void;

  const onConnect = new Event<ConnectListener>();
  /** Both ends of every port that is still open, so a worker teardown can close them all. */
  const openPorts: { page: MockPort; worker: MockPort }[] = [];

  /**
   * One end of a port. Two of these are wired together by {@link connect}.
   *
   * Kept as close to `chrome.runtime.Port` as a test needs: a name, two events, and the two verbs.
   * `postMessage` after a disconnect throws, as Chrome's does — `shared/focus-beacon.ts` catches
   * exactly that and reconnects.
   */
  function makePort(name: string): MockPort & {
    deliver: (message: unknown) => void;
    close: () => void;
    closed: boolean;
  } {
    const messageListeners = new Event<(message: unknown) => void>();
    const disconnectListeners = new Event<() => void>();
    return {
      name,
      closed: false,
      onMessage: messageListeners,
      onDisconnect: disconnectListeners,
      postMessage: () => undefined,
      disconnect: () => undefined,
      deliver: (message: unknown) => {
        for (const listener of [...messageListeners.listeners]) listener(message);
      },
      close: () => {
        for (const listener of [...disconnectListeners.listeners]) listener();
      },
    };
  }

  /** `chrome.runtime.connect` from a page: build both ends, hand the worker its one. */
  function connect(info?: { name?: string }): MockPort {
    const name = info?.name ?? '';
    const page = makePort(name);
    const worker = makePort(name);
    const pair = { page, worker };

    const drop = (): void => {
      if (page.closed) return;
      page.closed = true;
      worker.closed = true;
      const index = openPorts.indexOf(pair);
      if (index >= 0) openPorts.splice(index, 1);
    };

    page.postMessage = (message: unknown) => {
      if (page.closed) throw new Error('Attempting to use a disconnected port object');
      worker.deliver(message);
    };
    worker.postMessage = (message: unknown) => {
      if (worker.closed) throw new Error('Attempting to use a disconnected port object');
      page.deliver(message);
    };
    page.disconnect = () => {
      const wasOpen = !page.closed;
      drop();
      if (wasOpen) worker.close();
    };
    worker.disconnect = () => {
      const wasOpen = !worker.closed;
      drop();
      if (wasOpen) page.close();
    };

    openPorts.push(pair);
    if (!onConnect.hasListeners()) {
      // What Chrome does with a connect nobody is listening for, and it is not "nothing": the port
      // comes back as normal, then drops a task later with `runtime.lastError` set to "Could not
      // establish connection. Receiving end does not exist." A page sees it only through its own
      // `onDisconnect`, which is why the drop has to be deferred — the caller has not added that
      // listener yet. `shared/focus-beacon.ts` is written around exactly this sequence.
      setTimeout(() => {
        if (page.closed) return;
        api.runtime.lastError = {
          message: 'Could not establish connection. Receiving end does not exist.',
        };
        drop();
        page.close();
        api.runtime.lastError = undefined;
      }, 0);
      return page;
    }
    for (const listener of [...onConnect.listeners]) listener(worker);
    return page;
  }

  const onMessage = new Event<MessageListener>();
  const onInstalled = new Event<InstalledListener>();
  const onStartup = new Event<StartupListener>();
  const onAlarm = new Event<AlarmListener>();
  const onFocusChanged = new Event<FocusListener>();
  const onCommand = new Event<CommandListener>();
  const onIdleStateChanged = new Event<IdleListener>();
  const onMenuClicked = new Event<MenuListener>();

  const grantedPermissions = new Set<string>([
    'storage',
    'activeTab',
    'scripting',
    'contextMenus',
    'alarms',
    'favicon',
    ...(options.grantedPermissions ?? []),
  ]);

  const createdWindows: MockWindowCreate[] = [];
  const createdTabs: { url?: string; windowId?: number; active?: boolean }[] = [];
  const removedTabs: number[] = [];
  const openTabs: {
    id: number;
    url?: string;
    title?: string;
    active?: boolean;
    windowId?: number;
    favIconUrl?: string;
  }[] = [];
  const injections: MockInjection[] = [];
  let captureResult: unknown = null;
  let injectionFails = false;
  const openWindows: MockWindow[] = [];
  // -1 is `WINDOW_ID_NONE`: a browser whose windows are all in the background, which is the state
  // `handleFocusChange` has to tell apart from a switch between two of them. The two ids differ the
  // way Chrome's do — `getLastFocused()` still names a window while none of them holds focus.
  let focusedWindowId = -1;
  let lastFocusedWindowId = -1;
  const setFocus = (windowId: number): void => {
    focusedWindowId = windowId;
    if (windowId !== -1) lastFocusedWindowId = windowId;
  };
  const menus = new Map<string, { title?: string; contexts?: readonly string[] }>();
  const bookmarkRoots: MockBookmarkNode[] = [{ id: '0', title: '', children: [] }];
  const removedBookmarks: string[] = [];
  const undeletableBookmarks = new Set<string>(['0', '1', '2']);
  const historyEntries: MockHistoryEntry[] = [];
  const historySearches: string[] = [];
  const deletedHistory: string[] = [];
  const undeletableHistory = new Set<string>();
  const alarms = new Map<string, { periodInMinutes?: number; scheduledTime: number }>();
  const identityCalls: { interactive: boolean; scopes: string[] }[] = [];
  const identity: MockIdentity = {
    token: 'chrome-identity-token',
    needsInteraction: false,
    removedTokens: [],
    authFlowUrls: [],
    // The default is a profile that approves: the redirect Chrome would land on, carrying a code.
    webAuthFlow: () => `https://${EXTENSION_ID}.chromiumapp.org/?code=web-auth-code`,
    whileConsenting: () => undefined,
    calls: identityCalls,
  };
  let idleDetectionInterval: number | undefined;
  let incognitoAccess = options.incognitoAccess ?? false;
  let badgeText = '';
  let actionIcon: Record<string, string> | null = null;
  let actionTitle: string | null = null;

  let unanswered = 0;
  const sendMessage = (message: unknown): Promise<unknown> => {
    unanswered += 1;
    return new Promise((resolve) => {
      const answer = (response: unknown): void => {
        resolve(response);
        unanswered -= 1;
      };
      // Chrome's contract: the first `sendResponse` wins, and a listener that returns `true`
      // keeps the channel open to answer later. Only the first answer counts, so the trailing
      // one only fires for messages nobody claimed.
      let answered = false;
      const once = (response: unknown): void => {
        if (answered) return;
        answered = true;
        answer(response);
      };
      let asyncListener = false;
      for (const listener of onMessage.listeners) {
        if (listener(message, { id: EXTENSION_ID }, once) === true) asyncListener = true;
      }
      if (!asyncListener) once(undefined);
    });
  };

  const api = {
    runtime: {
      id: EXTENSION_ID,
      lastError: undefined as { message: string } | undefined,
      // `optional_permissions` is taken from the real manifest source rather than spelled out, so
      // the mock cannot drift from the list the extension actually declares — `background/
      // diagnostics.ts` asks Chrome about each entry of it by name.
      getManifest: () => ({
        version: options.manifestVersion ?? '0.0.0',
        manifest_version: 3,
        optional_permissions: [...OPTIONAL_PERMISSIONS],
      }),
      getURL: (path: string) => `chrome-extension://${EXTENSION_ID}/${path.replace(/^\//, '')}`,
      sendMessage,
      connect,
      // Our pages in tabs, as `TAB` contexts at frame 0. Nothing else is modelled: the popup closes
      // itself and is never a tab, and the worker is not asked about.
      getContexts: (filter: { contextTypes?: string[] }) =>
        Promise.resolve(
          filter.contextTypes !== undefined && !filter.contextTypes.includes('TAB')
            ? []
            : openTabs
                .filter((tab) => tab.url?.startsWith(`chrome-extension://${EXTENSION_ID}/`) === true)
                .map((tab) => ({
                  contextId: `tab-${String(tab.id)}`,
                  contextType: 'TAB',
                  documentUrl: tab.url,
                  documentOrigin: `chrome-extension://${EXTENSION_ID}`,
                  frameId: 0,
                  incognito: false,
                  tabId: tab.id,
                  windowId: tab.windowId ?? 1,
                })),
        ),
      onMessage,
      onConnect,
      onInstalled,
      onStartup,
    },
    storage: {
      local,
      sync,
      session,
      onChanged,
    },
    alarms: {
      create: (
        name: string,
        info: { when?: number; delayInMinutes?: number; periodInMinutes?: number },
      ) => {
        const scheduledTime =
          info.when ?? clock.now() + (info.delayInMinutes ?? info.periodInMinutes ?? 0) * 60_000;
        alarms.set(
          name,
          info.periodInMinutes === undefined
            ? { scheduledTime }
            : { scheduledTime, periodInMinutes: info.periodInMinutes },
        );
        return Promise.resolve();
      },
      clear: (name: string) => Promise.resolve(alarms.delete(name)),
      clearAll: () => {
        alarms.clear();
        return Promise.resolve(true);
      },
      get: (name: string) => {
        const alarm = alarms.get(name);
        return Promise.resolve(alarm === undefined ? undefined : { name, ...alarm });
      },
      getAll: () => Promise.resolve([...alarms].map(([name, alarm]) => ({ name, ...alarm }))),
      onAlarm,
    },
    windows: {
      WINDOW_ID_NONE: -1,
      create: (options_: MockWindowCreate) => {
        createdWindows.push(options_);
        const window_ = {
          id: 1000 + createdWindows.length,
          incognito: options_.incognito ?? false,
          type: 'normal',
        };
        openWindows.push(window_);
        if (options_.focused !== false) setFocus(window_.id);
        return Promise.resolve(window_);
      },
      /**
       * The most recently focused window, with `focused` saying whether it still holds focus.
       *
       * Rejects when there is no window, as Chrome does — a caller must handle "the last window
       * just closed" rather than read `focused` off `undefined`.
       */
      getLastFocused: (query?: { windowTypes?: string[] }) => {
        const eligible = openWindows.filter(
          (candidate) =>
            query?.windowTypes === undefined || query.windowTypes.includes(candidate.type),
        );
        const window_ =
          eligible.find((candidate) => candidate.id === lastFocusedWindowId) ?? eligible[0];
        if (window_ === undefined) return Promise.reject(new Error('No window is open'));
        return Promise.resolve({ ...window_, focused: focusedWindowId === window_.id });
      },
      /**
       * Every window, each saying whether it holds the focus.
       *
       * The `focused` flag is the whole point for `background/autolock.ts`, which asks this rather
       * than `getLastFocused()` — a browser in the background still *has* a last-focused window,
       * and the difference between the two questions is the bug this mock now reproduces.
       */
      getAll: (query?: { windowTypes?: string[] }) =>
        Promise.resolve(
          openWindows
            .filter(
              (window_) =>
                query?.windowTypes === undefined || query.windowTypes.includes(window_.type),
            )
            .map((window_) => ({ ...window_, focused: focusedWindowId === window_.id })),
        ),
      update: (windowId: number, info?: { focused?: boolean }) => {
        const window_ = openWindows.find((candidate) => candidate.id === windowId);
        if (window_ === undefined) return Promise.reject(new Error(`No window with id ${windowId}`));
        if (info?.focused === true) setFocus(windowId);
        return Promise.resolve(window_);
      },
      remove: () => Promise.resolve(),
      onFocusChanged,
    },
    tabs: {
      create: (options_: { url?: string; windowId?: number; active?: boolean }) => {
        createdTabs.push(options_);
        return Promise.resolve({ id: createdTabs.length, url: options_.url });
      },
      // `activeTab` is what makes `url` and `title` readable here without a host permission, so a
      // tab whose grant is missing is modelled as one with no `url` — which is what Chrome does.
      query: (query: { active?: boolean; windowId?: number }) =>
        Promise.resolve(
          openTabs.filter(
            (tab) =>
              (query.active !== true || tab.active === true) &&
              (query.windowId === undefined || (tab.windowId ?? 1) === query.windowId),
          ),
        ),
      // By id, whatever has focus — which is what lets a capture go back to the tab an add read.
      // Rejects for a tab that is gone, as Chrome does.
      get: (tabId: number) => {
        const tab = openTabs.find((candidate) => candidate.id === tabId);
        return tab === undefined
          ? Promise.reject(new Error(`No tab with id: ${String(tabId)}.`))
          : Promise.resolve(tab);
      },
      remove: (tabId: number) => {
        removedTabs.push(tabId);
        const at = openTabs.findIndex((tab) => tab.id === tabId);
        if (at >= 0) openTabs.splice(at, 1);
        return Promise.resolve();
      },
    },
    scripting: {
      /**
       * Two shapes, because the product performs two injections (ARCHITECTURE §14.1): a `files:`
       * one that publishes the capture hook and reports nothing — a bundled IIFE's completion value
       * is always `undefined` — and a `func:` one that calls it and is what Chrome serialises an
       * answer from.
       */
      executeScript: (options: {
        target?: { tabId?: number };
        files?: readonly string[];
        func?: unknown;
        args?: readonly unknown[];
      }) => {
        injections.push({
          ...(options.target?.tabId === undefined ? {} : { tabId: options.target.tabId }),
          ...(options.files === undefined ? {} : { files: [...options.files] }),
          hasFunc: options.func !== undefined,
          ...(options.args === undefined ? {} : { args: [...options.args] }),
        });
        if (injectionFails) {
          return Promise.reject(new Error('Cannot access contents of the page.'));
        }
        /*
         * A function models a page that answers differently depending on what it was asked for —
         * which is the whole of Phase 19's icon half, where the worker either passes an `iconUrl`
         * or does not. A plain value keeps every test written before that unchanged.
         */
        const answer =
          typeof captureResult === 'function'
            ? (captureResult as (...args: readonly unknown[]) => unknown)(...(options.args ?? []))
            : captureResult;
        return Promise.resolve([
          { frameId: 0, result: options.func === undefined ? undefined : answer },
        ]);
      },
    },
    extension: {
      isAllowedIncognitoAccess: () => Promise.resolve(incognitoAccess),
    },
    contextMenus: {
      create: (properties: { id?: string; title?: string; contexts?: readonly string[] }) => {
        const id = properties.id ?? `generated-${menus.size}`;
        if (menus.has(id)) throw new Error(`Cannot create item with duplicate id ${id}`);
        menus.set(id, { ...(properties.title === undefined ? {} : { title: properties.title }),
          ...(properties.contexts === undefined ? {} : { contexts: properties.contexts }) });
        return id;
      },
      remove: (id: string) => {
        menus.delete(id);
        return Promise.resolve();
      },
      removeAll: () => {
        menus.clear();
        return Promise.resolve();
      },
      onClicked: onMenuClicked,
    },
    action: {
      setBadgeText: (details: { text?: string }) => {
        badgeText = details.text ?? '';
        return Promise.resolve();
      },
      getBadgeText: () => Promise.resolve(badgeText),
      setBadgeBackgroundColor: () => Promise.resolve(),
      // Recorded rather than swallowed: "the icon survives a worker restart" (ARCHITECTURE §16) is a claim
      // about the exact paths handed to Chrome, and a stub that returned a resolved promise would
      // pass against a build that never called it.
      setIcon: (details: { path?: Record<string, string> }) => {
        actionIcon = details.path ?? null;
        return Promise.resolve();
      },
      setTitle: (details: { title?: string }) => {
        actionTitle = details.title ?? null;
        return Promise.resolve();
      },
    },
    commands: {
      getAll: () => Promise.resolve([]),
      onCommand,
    },
    // Present only when the optional `idle` permission has been granted (D26), because that is how
    // Chrome behaves: the namespace is simply absent, which is what `autolock.ts` checks for.
    ...(grantedPermissions.has('idle')
      ? {
          idle: {
            queryState: () => Promise.resolve('active' as const),
            setDetectionInterval: (seconds: number) => {
              idleDetectionInterval = seconds;
            },
            onStateChanged: onIdleStateChanged,
          },
        }
      : {}),
    permissions: {
      contains: (request: { permissions?: string[]; origins?: string[] }) =>
        Promise.resolve((request.permissions ?? []).every((name) => grantedPermissions.has(name))),
      request: (request: { permissions?: string[]; origins?: string[] }) => {
        for (const name of request.permissions ?? []) grantedPermissions.add(name);
        return Promise.resolve(true);
      },
      remove: (request: { permissions?: string[]; origins?: string[] }) => {
        for (const name of request.permissions ?? []) grantedPermissions.delete(name);
        return Promise.resolve(true);
      },
      getAll: () => Promise.resolve({ permissions: [...grantedPermissions], origins: [] }),
    },
    i18n: {
      // Returning the key keeps assertions readable and makes a missing string obvious.
      getMessage: (key: string) => key,
      // Real, not a stub: `plural()` resolves this against SHIPPED_LOCALES and hands the answer to
      // `Intl.PluralRules`, so a test that wants Polish's four forms sets it and gets them.
      getUILanguage: () => options.uiLanguage ?? 'en',
    },
  };

  /**
   * `chrome.history` exists only while the optional permission is granted — a getter, for the same
   * reason `bookmarks` is one: the namespace appears the moment the grant does.
   *
   * `search` reproduces the property that makes this feature hard to get right: it is a **substring**
   * match over URL and title, so a query for `example.com` answers with `notexample.community` and
   * with anything whose title happens to mention it. Any mock that matched on host would let the
   * bug this whole module exists to prevent pass its tests.
   */
  Object.defineProperty(api, 'history', {
    enumerable: true,
    get: () =>
      grantedPermissions.has('history')
        ? {
            search: (query: { text: string; maxResults?: number; startTime?: number }) => {
              historySearches.push(query.text);
              const text = query.text.toLowerCase();
              const hits = historyEntries.filter(
                (entry) =>
                  entry.url.toLowerCase().includes(text) ||
                  (entry.title ?? '').toLowerCase().includes(text),
              );
              // `maxResults: 0` is Chrome's "no limit"; anything else caps.
              const capped =
                query.maxResults === undefined || query.maxResults === 0
                  ? hits
                  : hits.slice(0, query.maxResults);
              return Promise.resolve(capped.map((entry) => ({ ...entry })));
            },
            deleteUrl: (details: { url: string }) => {
              // Chrome rejects a URL it does not consider deletable — a malformed one, or one that
              // is no longer there. A cleanup must survive that without abandoning the batch.
              if (undeletableHistory.has(details.url)) {
                return Promise.reject(new Error('Url is invalid.'));
              }
              deletedHistory.push(details.url);
              const at = historyEntries.findIndex((entry) => entry.url === details.url);
              if (at >= 0) historyEntries.splice(at, 1);
              return Promise.resolve();
            },
          }
        : undefined,
  });

  /**
   * `chrome.identity` exists only while the optional permission is granted — a getter, like
   * `history` and `bookmarks`, because the Drive connect flow asks for the grant and then reaches
   * for the namespace in the same click.
   *
   * `identity.token` being `null` is how a profile that is **not signed into Chrome** is modelled:
   * `getAuthToken` rejects exactly as Chrome does, which is the condition the PKCE fallback exists
   * for and is otherwise impossible to reproduce in a test.
   */
  Object.defineProperty(api, 'identity', {
    enumerable: true,
    get: () =>
      grantedPermissions.has('identity')
        ? {
            getAuthToken: async (details: { interactive?: boolean; scopes?: string[] }) => {
              identityCalls.push({
                interactive: details.interactive === true,
                scopes: [...(details.scopes ?? [])],
              });
              const token = identity.token;
              if (token === null) throw new Error('The user is not signed in.');
              if (details.interactive !== true && identity.needsInteraction) {
                throw new Error('User interaction required.');
              }
              if (details.interactive === true) await identity.whileConsenting();
              return { token, grantedScopes: details.scopes ?? [] };
            },
            removeCachedAuthToken: (details: { token: string }) => {
              identity.removedTokens.push(details.token);
              return Promise.resolve();
            },
            getRedirectURL: () => `https://${EXTENSION_ID}.chromiumapp.org/`,
            launchWebAuthFlow: async (details: { url: string; interactive?: boolean }) => {
              identity.authFlowUrls.push(details.url);
              await identity.whileConsenting();
              const redirect = identity.webAuthFlow(details.url);
              if (redirect === null) throw new Error('The user did not approve access.');
              return redirect;
            },
          }
        : undefined,
  });

  /**
   * `chrome.bookmarks` exists only while the optional permission is granted.
   *
   * A **getter**, not a conditional property, because a permission granted at runtime makes the
   * namespace appear at runtime — which is exactly the sequence the import screen performs (ask,
   * then read). A snapshot taken when the mock was built would let a "read before the grant" bug
   * pass in tests and fail in Chrome.
   */
  Object.defineProperty(api, 'bookmarks', {
    enumerable: true,
    get: () =>
      grantedPermissions.has('bookmarks')
        ? {
            getTree: () => Promise.resolve(structuredClone(bookmarkRoots)),
            removeTree: (id: string) => {
              if (undeletableBookmarks.has(id)) {
                return Promise.reject(new Error("Can't modify the root bookmark folders."));
              }
              removedBookmarks.push(id);
              return Promise.resolve();
            },
          }
        : undefined,
  });

  return {
    chrome: api as unknown as typeof chrome,
    clock,
    storage: { local, sync, session },
    grantedPermissions,
    createdWindows,
    createdTabs,
    removedTabs,
    openTabs,
    openWindows,
    injections,
    get captureResult() {
      return captureResult;
    },
    set captureResult(value: unknown) {
      captureResult = value;
    },
    get injectionFails() {
      return injectionFails;
    },
    set injectionFails(fails: boolean) {
      injectionFails = fails;
    },
    menus,
    alarms,
    historyEntries,
    historySearches,
    deletedHistory,
    undeletableHistory,
    bookmarkRoots,
    removedBookmarks,
    undeletableBookmarks,
    identity,
    get incognitoAccess() {
      return incognitoAccess;
    },
    set incognitoAccess(allowed: boolean) {
      incognitoAccess = allowed;
    },
    badgeText: () => badgeText,
    actionIcon: () => actionIcon,
    actionTitle: () => actionTitle,
    terminateWorker: () => {
      // Listeners first, then the ports: the worker is gone before the page is told, so a page
      // that reconnects on the spot is connecting to a worker that has not started yet. A test
      // that wants the restart as Chrome performs it disconnects the worker's end of the port
      // instead, which leaves the listeners standing for the instance that takes over.
      // `storage.onChanged` too: no page of ours listens to it, so every listener is a worker's,
      // and one left standing ran a sync with the vault its worker held before the restart.
      for (const event of [
        onChanged,
        onMessage,
        onInstalled,
        onStartup,
        onAlarm,
        onFocusChanged,
        onCommand,
        onConnect,
        onIdleStateChanged,
        onMenuClicked,
      ]) {
        event.listeners.clear();
      }
      for (const { worker } of [...openPorts]) worker.disconnect();
    },
    triggerMenuClick: (info) => {
      for (const listener of onMenuClicked.listeners) listener(info);
    },
    triggerInstalled: (reason = 'install') => {
      for (const listener of onInstalled.listeners) listener({ reason });
    },
    triggerStartup: () => {
      for (const listener of onStartup.listeners) listener();
    },
    triggerAlarm: (name) => {
      const alarm = alarms.get(name);
      if (alarm === undefined) throw new Error(`no alarm named "${name}" is armed`);
      for (const listener of onAlarm.listeners)
        listener({ name, scheduledTime: alarm.scheduledTime });
    },
    triggerCommand: (name) => {
      for (const listener of onCommand.listeners) listener(name);
    },
    triggerFocusChanged: (windowId) => {
      setFocus(windowId);
      for (const listener of onFocusChanged.listeners) listener(windowId);
    },
    triggerIdleState: (state) => {
      if (!grantedPermissions.has('idle')) {
        throw new Error('chrome.idle needs the optional "idle" permission');
      }
      for (const listener of onIdleStateChanged.listeners) listener(state);
    },
    idleDetectionInterval: () => idleDetectionInterval,
    sendMessage,
    messagesInFlight: () => unanswered,
    observeMessages: () => {
      const received: unknown[] = [];
      onMessage.addListener((message) => {
        received.push(message);
        return undefined;
      });
      return received;
    },
  };
}

/**
 * Install the mock as `globalThis.chrome`, for the test that calls this and what it starts — or, from
 * `beforeAll`, for the file's tests that install none. Call `uninstallChromeMock()` in `afterEach`.
 */
export function installChromeMock(options: ChromeMockOptions = {}): ChromeMock {
  const mock = createChromeMock(options);
  (globalThis as { chrome?: typeof chrome }).chrome = mock.chrome;
  return mock;
}

export function uninstallChromeMock(): void {
  // Assigned, not deleted: the property itself is `setup/own-browser.ts`'s.
  (globalThis as { chrome?: typeof chrome | undefined }).chrome = undefined;
  // `plural()` caches the resolved UI language for the life of the module, which in a browser is the
  // life of the document and here is the life of the whole run. A test that installs a Polish mock
  // would otherwise leave every test after it counting in Polish.
  resetPluralLocale();
}
