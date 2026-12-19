/**
 * @vitest-environment jsdom
 *
 * A lock takes the manager down, not only off the screen (ARCHITECTURE §7.4).
 *
 * The page used to blank itself and stay what it was underneath: its listeners held the list, the
 * folders, the open bookmark and the search for as long as the tab was open, and went on asking the
 * worker for them. So this is about what is left *after* the lock: no listener and no timer of the
 * manager's, nothing sent, nothing drawn by an answer that comes late — and the answers somebody is
 * still owed, said as they always were.
 *
 * The real page, entered through `manager.ts`, with the worker stood in for by a table of answers,
 * because the cases are about which answer is still on its way when the lock lands.
 * `test/e2e/lock-memory.spec.ts` looks into the heap of the real one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  Broadcast,
  ErrorResponse,
  Request,
  ResponseMap,
} from '../../../src/shared/messages.js';
import { DEFAULT_SETTINGS } from '../../../src/vault/types.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

type Listen = (type: string, listener: EventListener) => void;
type Answers = { [K in Request['type']]?: ResponseMap[K] | ErrorResponse };

/** In every name, address, note, tag and search below. */
const MARK = 'zq';

const ROW = {
  id: 'one',
  type: 'bookmark',
  parentId: 'root',
  title: 'zq title',
  url: 'https://zq.example/',
  tags: ['zq tag'],
  hasNote: true,
  hasPreview: true,
  createdAt: 1,
  updatedAt: 1,
} as const;

/** The smallest JPEG `sniffImageType` knows, in base64url. */
const PICTURE = '_9j_';

const SYNCED: ResponseMap['GET_SYNC_STATUS'] = {
  type: 'SYNC_STATUS',
  phase: 'idle',
  providerId: 'drive',
  lastSyncedAt: 1,
  conflicts: 1,
  error: 'VAULT_MISMATCH',
  retryAfterMs: null,
  usedBytes: 0,
  quotaBytes: 0,
  waitedOut: false,
  incomplete: false,
};

const SIDE = { title: 'zq title', note: 'zq note', tags: ['zq tag'], folder: 'zq folder' };

const VAULT: Answers = {
  GET_STATE: {
    type: 'STATE',
    exists: true,
    adoptable: false,
    locked: false,
    unlockedUntil: null,
    settings: DEFAULT_SETTINGS,
  },
  SET_SETTINGS: { type: 'SETTINGS', settings: DEFAULT_SETTINGS },
  GET_TREE: {
    type: 'TREE',
    folders: [{ id: 'folder', parentId: 'root', title: 'zq folder', direct: 0, descendants: 0 }],
    tags: [{ tag: 'zq tag', count: 1 }],
    total: 1,
    untagged: 0,
    duplicates: 1,
  },
  LIST_VIEW: {
    type: 'VIEW',
    items: [ROW],
    path: [{ id: 'root', title: 'zq top' }],
    terms: ['zq'],
    ranked: false,
  },
  GET_ITEM: { type: 'ITEM', item: { ...ROW, note: 'zq note', path: [] } },
  GET_THUMB: {
    type: 'THUMB',
    id: 'one',
    state: 'ready',
    image: PICTURE,
    width: 1,
    height: 1,
    ogTitle: 'zq page title',
    ogDescription: null,
  },
  GET_ICON: { type: 'ICON', url: ROW.url, image: PICTURE, available: true },
  REFRESH_ICON: { type: 'ICON', url: ROW.url, image: PICTURE, available: true },
  LIST_DUPLICATES: {
    type: 'DUPLICATES',
    groups: [
      {
        key: 'zq',
        items: [
          { ...ROW, path: [] },
          { ...ROW, id: 'two', path: [] },
        ],
      },
    ],
  },
  LIST_CONFLICTS: {
    type: 'CONFLICTS',
    conflicts: [
      {
        id: 'one',
        kind: 'field',
        fields: ['title'],
        mine: { ...SIDE, deleted: false, updatedAt: 1 },
        theirs: { ...SIDE, deleted: false, updatedAt: 2 },
        canKeepBoth: true,
        detectedAt: 1,
      },
    ],
  },
  HISTORY_PRESENCE: { type: 'HISTORY_PRESENCE', granted: true, ids: ['one'] },
  GET_SYNC_STATUS: SYNCED,
  SYNC_NOW: { ...SYNCED, conflicts: 0, error: null },
  GET_DRIVE_STATE: {
    type: 'DRIVE_STATE',
    configured: true,
    granted: true,
    connected: true,
    email: null,
    fileLink: null,
  },
  GET_ONBOARDING: { type: 'ONBOARDING', completedAt: 1, step: 5, incognitoSkipped: false },
  GET_ROLLBACK: {
    type: 'ROLLBACK',
    available: true,
    createdAt: 1,
    expiresAt: Date.now() + 3_600_000,
  },
  NATIVE_TREE: { type: 'NATIVE_TREE_STATE', granted: false, nodes: [] },
  UPDATE_ITEM: { type: 'OK' },
  DELETE_ITEMS: { type: 'OK' },
  CHANGE_PASSWORD: { type: 'OK' },
  DESTROY_VAULT: { type: 'DESTROYED', remoteRemoved: true },
  PREVIEW_IMPORT: {
    type: 'IMPORT_PREVIEW',
    bookmarks: 3,
    folders: 0,
    deleted: 0,
    oldest: null,
    newest: null,
    createdAt: 1,
    createdBy: 'VaultaMark',
    schemaVersion: 1,
    includesThumbs: false,
    known: 0,
    origin: 'backup',
  },
  IMPORT_VAULT: {
    type: 'IMPORT_RESULT',
    mode: 'merge',
    total: 4,
    bookmarks: 3,
    added: 3,
    updated: 0,
    conflicts: 0,
    rollback: false,
  },
};

let mock: ChromeMock;
let answers: Answers;
/** Every request the page made, by name. */
let sent: string[];
/** The requests whose answers are kept back, and the ones being kept. */
let holding: Set<string>;
let late: (() => void)[];
/** How many answers the page has not read yet. Each test's own: one that fails leaves some behind. */
let unread: { count: number };

/** The types listened for on the document and on the window, one for each listener. */
let listeners: Map<EventTarget, string[]>;
let objectUrls: Set<string>;

/** Let the page act on every answer there is. */
async function settled(): Promise<void> {
  let calm = 0;
  while (calm < 5) {
    await new Promise((resolve) => setImmediate(resolve));
    calm = unread.count === 0 ? calm + 1 : 0;
  }
}

async function broadcast(message: Broadcast): Promise<void> {
  void mock.sendMessage(message);
  await settled();
}

async function lock(): Promise<void> {
  await broadcast({ type: 'SESSION_LOCKED', reason: 'manual' });
  expect(document.querySelector('#vm-root')?.textContent).toBe('managerLocked');
}

/** Every answer that was kept back arrives. */
async function release(): Promise<void> {
  expect(late.length).toBeGreaterThan(0);
  for (const answer of late.splice(0)) answer();
  await settled();
}

/** Open the page, as `manager.ts` does, over the vault in `answers`. */
async function open(): Promise<void> {
  document.body.innerHTML = '<div id="vm-root"></div><div id="vm-status"></div>';
  vi.resetModules();
  await import('../../../src/manager/manager.js');
  await settled();
}

function find(selector: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`no ${selector}`);
  return found;
}

/** The button that reads, or is called, `label`, a count after it or not. */
async function press(label: string): Promise<void> {
  // The mock's i18n answers with the key, and a dialog comes after the page it is the one meant over.
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')].reverse();
  const button =
    buttons.find((found) => found.textContent === label) ??
    buttons.find((found) => found.textContent.startsWith(label));
  if (button === undefined) throw new Error(`no ${label}`);
  button.click();
  await settled();
}

async function selectRow(): Promise<void> {
  find('.vm-row').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  find('.vm-row').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  await settled();
}

function type(selector: string, text: string): void {
  const box = find(selector) as HTMLInputElement;
  box.value = text;
  box.dispatchEvent(new Event('input', { bubbles: true }));
}

async function submit(selector: string): Promise<void> {
  find(selector).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await settled();
}

/** Pick a backup and give its password, up to the question of what to do with it. */
async function pickBackup(mode: 'merge' | 'replace'): Promise<void> {
  await press('managerIoButton');
  const picker = find('.vm-io input[type="file"]');
  const file = { name: 'backup.vmv', text: () => Promise.resolve('{}') };
  Object.defineProperty(picker, 'files', { value: [file] });
  picker.dispatchEvent(new Event('change'));
  await settled();
  type('dialog input', 'password');
  await submit('dialog form');
  (find(`#vm-import-mode-${mode}`) as HTMLInputElement).checked = true;
  await submit('dialog form');
}

async function armDestroy(): Promise<void> {
  await press('managerSettingsButton');
  type('.vm-danger-zone input[type="text"]', 'settingsDestroyPhrase');
  await press('settingsDestroyButton');
}

beforeEach(() => {
  mock = installChromeMock();
  // Something to hold the focus beacon's port, as the worker does.
  mock.chrome.runtime.onConnect.addListener(() => undefined);
  answers = { ...VAULT };
  sent = [];
  holding = new Set();
  late = [];
  const own = { count: 0 };
  unread = own;
  vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(((message: Request) => {
    sent.push(message.type);
    const answer = answers[message.type] ?? { type: 'ERROR', code: 'UNKNOWN' };
    return new Promise((resolve) => {
      const respond = (): void => {
        own.count += 1;
        setImmediate(() => {
          own.count -= 1;
          resolve(structuredClone(answer));
        });
      };
      if (holding.has(message.type)) late.push(respond);
      else respond();
    });
  }) as never);

  listeners = new Map();
  for (const target of [document, window]) {
    const types: string[] = [];
    listeners.set(target, types);
    // Called as Vitest's `window` has them: bound to jsdom's own.
    const add = target.addEventListener.bind(target) as Listen;
    const remove = target.removeEventListener.bind(target) as Listen;
    vi.spyOn(target, 'addEventListener').mockImplementation(((...args: Parameters<Listen>) => {
      types.push(args[0]);
      add(...args);
    }) as never);
    vi.spyOn(target, 'removeEventListener').mockImplementation(((...args: Parameters<Listen>) => {
      if (types.includes(args[0])) types.splice(types.indexOf(args[0]), 1);
      remove(...args);
    }) as never);
  }

  objectUrls = new Set();
  URL.createObjectURL = () => {
    const url = `blob:${String(objectUrls.size)}:${String(Math.random())}`;
    objectUrls.add(url);
    return url;
  };
  URL.revokeObjectURL = (url) => void objectUrls.delete(url);

  // jsdom's `<dialog>` is inert: enough of one to open and answer.
  Object.assign(window.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      if (!this.open) return;
      this.open = false;
      this.dispatchEvent(new Event('close'));
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  document.documentElement.removeAttribute('data-theme');
  uninstallChromeMock();
});

/* ------------------------------------------------------------------ what is left */

describe('a locked manager page', () => {
  it('keeps only the listeners of the page itself', async () => {
    await open();
    for (const screen of ['managerSettingsButton', 'managerIoButton', 'navDuplicates']) {
      await press(screen);
    }
    await press('conflictReview');
    await lock();

    // The focus beacon's, and nothing of the manager's: its keys, its drags.
    expect(listeners.get(window)).toEqual(['focus', 'blur']);
    expect(listeners.get(document)).toEqual(['visibilitychange']);
    // `manager.ts` closes the dialogs on a lock and follows the theme.
    expect(chrome.runtime.onMessage).toHaveProperty('listeners.size', 2);
  });

  it('has no timer of the manager left running', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await open();
    const before = vi.getTimerCount();
    // The undo offer's own end, hours from now.
    await press('managerIoButton');
    await press('ioBack');
    await selectRow();
    await press('actionDelete');
    await submit('dialog form');
    expect(document.querySelector('.vm-toast')).not.toBeNull();
    type('.vm-search', 'zq search');
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    find('.vm-row').dispatchEvent(new MouseEvent('mouseenter'));
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(before + 4);

    await lock();
    // jsdom's own, a frame after the focus moved.
    vi.advanceTimersByTime(20);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still saves a column width set just before the lock', async () => {
    await open();
    find('.vm-resizer').dispatchEvent(new KeyboardEvent('keydown', { key: 'End' }));
    await lock();
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(sent.filter((name) => name === 'SET_SETTINGS')).toHaveLength(1);
  });

  it('has nothing of the vault in the elements it took off the page, or in a picture', async () => {
    await open();
    const drawn = (): HTMLInputElement[] => [...find('#vm-root').querySelectorAll<never>('*')];
    const before = drawn();
    await selectRow();
    type('.vm-detail [name="note"]', 'zq typed');
    type('.vm-search', 'zq search');
    const taken = drawn();
    expect(taken.filter((element) => element.textContent.includes(MARK)).length).toBeGreaterThan(9);
    // What a repaint took off earlier is out of the manager's sight, and Chrome may still hold it.
    const gone = before.filter((element) => !element.isConnected);
    expect(gone.filter((element) => element.textContent.includes(MARK)).length).toBeGreaterThan(5);
    expect(objectUrls.size).toBeGreaterThan(0);

    await lock();
    for (const element of [...taken, ...gone]) {
      expect(element.childNodes).toHaveLength(0);
      expect(element.outerHTML).not.toContain(MARK);
      if (element.matches('input, textarea')) expect(element.value).toBe('');
    }
    expect(objectUrls.size).toBe(0);

    // Nor are the site icons kept, under the addresses they are for.
    const { faviconImage } = await import('../../../src/ui/favicon.js');
    faviconImage(ROW.url);
    await settled();
    expect(objectUrls.size).toBe(0);
  });

  it('goes on following the theme', async () => {
    await open();
    await lock();
    await broadcast({ type: 'SETTINGS_CHANGED', settings: { ...DEFAULT_SETTINGS, theme: 'dark' } });
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('has nothing to do with what the worker announces, the next unlock included', async () => {
    await open();
    await press('managerIoButton');
    await lock();
    const page = document.body.innerHTML;
    sent = [];

    await broadcast({ type: 'SESSION_UNLOCKED', unlockedUntil: Date.now() + 60_000 });
    await broadcast({ type: 'VAULT_CHANGED' });
    await broadcast({ type: 'SYNC_CHANGED', status: SYNCED });
    await broadcast({ type: 'IO_PROGRESS', job: 'import', done: 1, total: 2 });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '/' }));

    expect(sent).toEqual([]);
    expect(document.body.innerHTML).toBe(page);
  });
});

/* ------------------------------------------------------------------ late answers */

describe('an answer that comes after the lock draws nothing and asks for nothing', () => {
  it.each<[string, Request['type'], () => Promise<void>]>([
    ['the list', 'LIST_VIEW', () => broadcast({ type: 'VAULT_CHANGED' })],
    ['the folders and tags', 'GET_TREE', () => broadcast({ type: 'VAULT_CHANGED' })],
    ['what Chrome’s history holds', 'HISTORY_PRESENCE', () => broadcast({ type: 'VAULT_CHANGED' })],
    ['a bookmark', 'GET_ITEM', selectRow],
    ['its picture', 'GET_THUMB', selectRow],
    ['a site icon', 'GET_ICON', () => broadcast({ type: 'VAULT_CHANGED' })],
    ['the duplicates', 'LIST_DUPLICATES', () => press('navDuplicates')],
    ['the settings screen', 'GET_SYNC_STATUS', () => press('managerSettingsButton')],
    ['the undo on offer', 'GET_ROLLBACK', () => press('managerIoButton')],
    [
      'the question before taking on the synced vault',
      'GET_TREE',
      async () => {
        await press('managerSettingsButton');
        await press('syncMismatchKeepRemote');
      },
    ],
    ['the question before a replace', 'GET_TREE', () => pickBackup('replace')],
  ])('%s', async (_name, request, ask) => {
    // Nothing cached from the page's first draw, so the icon is asked for again by the repaint.
    if (request === 'GET_ICON') holding.add(request);
    await open();
    holding.add(request);
    await ask();
    await lock();
    const page = document.body.innerHTML;
    const pictures = objectUrls.size;
    sent = [];

    await release();

    expect(sent).toEqual([]);
    expect(document.body.innerHTML).toBe(page);
    expect(objectUrls.size).toBe(pictures);
  });
});

/* ------------------------------------------------------------------ owed answers */

describe('the answer to what somebody asked for is said over the locked page', () => {
  /** Ask, lock while the worker is at it, and let it answer. */
  async function caughtBy(request: Request['type'], ask: () => Promise<void>): Promise<void> {
    await open();
    holding.add(request);
    await ask();
    await lock();
    expect(find('#vm-status').textContent).toBe('');
    sent = [];
    await release();
    // Saying it asks the worker for nothing.
    expect(sent).toEqual([]);
  }

  it('a destroy, whatever became of the synced copy', async () => {
    for (const [remoteRemoved, sentence] of [
      [true, 'settingsDestroyed'],
      [null, 'settingsDestroyedRemoteKept'],
      [false, 'settingsDestroyedRemoteFailed'],
    ] as const) {
      holding.clear();
      answers.DESTROY_VAULT = { type: 'DESTROYED', remoteRemoved };
      await caughtBy('DESTROY_VAULT', async () => {
        await armDestroy();
        await press('settingsDestroyButton');
      });
      expect(find('#vm-status').textContent).toBe(sentence);
      expect(find('#vm-root').textContent).toBe('managerNoVault');
    }
  });

  it('a destroy that was refused, before the lock is heard of or after', async () => {
    answers.DESTROY_VAULT = { type: 'ERROR', code: 'VAULT_LOCKED' };
    await caughtBy('DESTROY_VAULT', async () => {
      await armDestroy();
      await press('settingsDestroyButton');
    });
    expect(find('#vm-status [role="alert"]').textContent).toBe('settingsDestroyLocked');

    holding.clear();
    await open();
    await armDestroy();
    await press('settingsDestroyButton');
    await lock();
    expect(find('#vm-status [role="alert"]').textContent).toBe('settingsDestroyLocked');
  });

  it.each<[string, ResponseMap['UPDATE_ITEM'] | ErrorResponse, string]>([
    ['a save', { type: 'OK' }, 'detailSaved'],
    ['a save that was refused', { type: 'ERROR', code: 'VAULT_LOCKED' }, 'errorVaultLocked'],
  ])('%s', async (_name, answer, sentence) => {
    answers.UPDATE_ITEM = answer;
    await caughtBy('UPDATE_ITEM', async () => {
      await selectRow();
      await submit('.vm-detail form');
    });
    expect(find('#vm-status').textContent).toBe(sentence);
  });

  it.each<[string, ResponseMap['CHANGE_PASSWORD'] | ErrorResponse, string]>([
    ['a new password', { type: 'OK' }, 'settingsPasswordChanged'],
    ['a new password refused', { type: 'ERROR', code: 'WRONG_PASSWORD' }, 'errorWrongPassword'],
  ])('%s', async (_name, answer, sentence) => {
    answers.CHANGE_PASSWORD = answer;
    await caughtBy('CHANGE_PASSWORD', async () => {
      await press('managerSettingsButton');
      for (const box of document.querySelectorAll<HTMLInputElement>('[type="password"]')) {
        box.value = 'a long enough password';
      }
      await press('settingsChangePassword');
    });
    expect(find('#vm-status').textContent).toBe(sentence);
  });

  it.each<[string, ResponseMap['DISCONNECT_DRIVE'] | ErrorResponse, string]>([
    ['a move', { type: 'MIGRATION', ok: true, providerId: 'chrome' }, 'syncDriveDisconnected'],
    [
      'a move that failed',
      { type: 'MIGRATION', ok: false, providerId: 'drive', reason: 'locked' },
      'syncMigrateFailedLocked',
    ],
    ['a move that was refused', { type: 'ERROR', code: 'VAULT_LOCKED' }, 'errorVaultLocked'],
  ])('%s from one sync to the other', async (_name, answer, sentence) => {
    answers.DISCONNECT_DRIVE = answer;
    await caughtBy('DISCONNECT_DRIVE', async () => {
      await press('managerSettingsButton');
      await press('syncDriveDisconnect');
      await submit('dialog form');
    });
    expect(find('#vm-status').textContent).toBe(sentence);
  });

  it('a screen that did not come', async () => {
    await caughtBy('LIST_CONFLICTS', () => press('conflictReview'));
    expect(find('#vm-status').textContent).toBe('errorVaultLocked');
    expect(find('#vm-root').textContent).toBe('managerLocked');
  });

  it('a sync', async () => {
    await caughtBy('SYNC_NOW', async () => {
      find('.vm-sync-slot button').click();
      await settled();
    });
    expect(find('#vm-status').textContent).toBe('syncNowDone');
  });

  it('an import', async () => {
    await caughtBy('IMPORT_VAULT', () => pickBackup('merge'));
    expect(find('#vm-status').textContent).toContain('ioImportDone');
  });

  /** What the worker answers once the vault is shut. The requests still open had theirs before. */
  function shut(): void {
    const locked: ErrorResponse = { type: 'ERROR', code: 'VAULT_LOCKED' };
    for (const name of ['GET_TREE', 'LIST_VIEW', 'GET_ITEM', 'LIST_CONFLICTS'] as const) {
      answers[name] = locked;
    }
  }

  it('a settled conflict, and not that the next ones cannot be shown', async () => {
    answers.RESOLVE_CONFLICTS = { type: 'COUNT', count: 1 };
    await caughtBy('RESOLVE_CONFLICTS', async () => {
      await press('conflictReview');
      await press('conflictKeepMine');
      shut();
    });
    expect(find('#vm-status').textContent).toContain('conflictResolved');
  });

  it('a settled conflict, when the lock comes as the next ones are asked for', async () => {
    answers.RESOLVE_CONFLICTS = { type: 'COUNT', count: 1 };
    await open();
    await press('conflictReview');
    holding.add('LIST_CONFLICTS');
    await press('conflictKeepMine');
    await lock();
    await release();
    expect(find('#vm-status').textContent).toContain('conflictResolved');
  });

  it('an import that left conflicts, and not that they cannot be shown', async () => {
    const { IMPORT_VAULT } = VAULT;
    answers.IMPORT_VAULT = { ...(IMPORT_VAULT as ResponseMap['IMPORT_VAULT']), conflicts: 2 };
    await caughtBy('IMPORT_VAULT', async () => {
      await pickBackup('merge');
      shut();
    });
    expect(find('#vm-status').textContent).toContain('ioImportDoneDiffer');
  });

  it.each<[string, string, ResponseMap['CLEAR_VAULTED_HISTORY'] | ErrorResponse, string]>([
    ['', 'historyClearButton', { type: 'COUNT', count: 3 }, 'historyCleared'],
    [' of one site', 'historyReviewRemove', { type: 'COUNT', count: 3 }, 'historyCleared'],
    [
      ' that was refused',
      'historyClearButton',
      { type: 'ERROR', code: 'VAULT_LOCKED' },
      'errorVaultLocked',
    ],
  ])('a history clean-up%s', async (_which, button, answer, sentence) => {
    mock.grantedPermissions.add('history');
    answers.PREVIEW_HISTORY_CLEANUP = {
      type: 'HISTORY_PREVIEW',
      granted: true,
      domains: [
        { domain: 'zq.example', entries: 3 },
        { domain: 'zq.invalid', entries: 1 },
      ],
      searched: 2,
      entries: 4,
    };
    answers.CLEAR_VAULTED_HISTORY = answer;
    await caughtBy('CLEAR_VAULTED_HISTORY', async () => {
      await press('managerSettingsButton');
      await press('historyCheckButton');
      await press(button);
      await submit('dialog form');
    });
    expect(find('#vm-status').textContent).toContain(sentence);
  });

  it('and a confirmation clears itself, as it does on the open page', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await caughtBy('SYNC_NOW', async () => {
      find('.vm-sync-slot button').click();
      await settled();
    });
    expect(find('#vm-status').textContent).toBe('syncNowDone');
    vi.advanceTimersByTime(6_000);
    expect(find('#vm-status').textContent).toBe('');
  });
});
