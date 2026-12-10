/**
 * Every answer the service worker gives, put through the half of the wire the pages run.
 *
 * A page never sees the worker's reply as such: `send()` hands it to `parseResponse`, and a
 * broadcast reaches a subscriber only through `parseBroadcast`. Both refuse a `type` they do not
 * know, and the refusal is silent — a perfect answer becomes `ERROR/UNKNOWN` and "Something went
 * wrong.", a perfect broadcast becomes nothing at all. The suites beside this one read the worker's
 * answers straight off the mock, which skips that half, and that is how the popup's "already in your
 * vault" notice and the Drive migration's progress line both shipped dead through several releases
 * with every test green.
 *
 * So this file sends **every request the protocol has** — one row per `Request['type']`, which the
 * compiler holds complete, so a new request cannot be added without a row — and asserts that what
 * the page receives is the answer `ResponseMap` promises for it, not an `ERROR` that happened to
 * parse. Whatever the worker broadcast on the way has to arrive at an `onBroadcast` subscriber
 * exactly as it was sent, and every `Broadcast['type']` names a request that provokes it, so none
 * of them is covered only by a list somebody remembered to extend.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Conflict } from '../../../src/sync/merge.js';
import {
  onBroadcast,
  parseResponse,
  type Broadcast,
  type Request,
  type ResponseMap,
} from '../../../src/shared/messages.js';
import { stubPublicSuffixAsset } from '../../helpers/psl.js';
import { drainWorker } from '../../helpers/worker.js';
import {
  installChromeMock,
  uninstallChromeMock,
  type ChromeMock,
  type MockBookmarkNode,
  type StorageSnapshot,
} from '../../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';
const OTHER_PASSWORD = 'a completely different master password';
const PAGE = 'https://example.com/articles/one';

/** Every optional permission a request can need, so no row answers a permission refusal instead. */
const GRANTED = ['bookmarks', 'history'];

const NATIVE_TREE: MockBookmarkNode[] = [
  {
    id: '0',
    title: '',
    children: [
      {
        id: '1',
        title: 'Bookmarks bar',
        children: [{ id: '10', title: 'Imported', url: 'https://imported.test/' }],
      },
    ],
  },
];

let mock: ChromeMock;
let seededLocal: StorageSnapshot;
let seededSession: StorageSnapshot;
/** The ids the seeded vault was given. Stable across tests, because every test restores the seed. */
let bookmark = '';
let folder = '';
/** A `.vmv` produced by a row's `before`, for the rows that read one. */
let backup = '';

async function startWorker(): Promise<void> {
  mock.terminateWorker();
  vi.resetModules();
  await import('../../../src/background/index.js');
}

/** The worker's answer, read straight off the mock. Setup only: the rows are what goes the page's way. */
async function ask(message: Request): Promise<Record<string, unknown>> {
  return (await mock.sendMessage(message)) as Record<string, unknown>;
}

/**
 * Leave a disagreement about the bookmark's title, as a merge against a divergent remote would.
 *
 * Planted rather than produced by a second device: the merge that finds a conflict has suites of its
 * own, and what this row needs is only something for a resolution to settle.
 */
async function plantConflict(): Promise<void> {
  const repo = await (await import('../../../src/background/session.js')).currentRepository();
  const mine = repo?.getItem(bookmark);
  if (repo === null || mine === undefined) throw new Error('the seeded vault is not open');
  const conflict: Conflict = {
    id: bookmark,
    kind: 'field',
    fields: ['title'],
    mine,
    theirs: { ...mine, title: 'Theirs' },
    base: mine,
    detectedAt: Date.now(),
    remoteDevice: 'the-other-device',
  };
  await (await import('../../../src/sync/base.js')).saveConflicts(repo.cipher(), [conflict]);
}

/** Produce a backup of the seeded vault under its own password. */
async function exportBackup(): Promise<void> {
  const file = await ask({ type: 'EXPORT_VAULT', password: PASSWORD, mode: 'vault' });
  backup = file['text'] as string;
}

/* ------------------------------------------------------------------ one row per request */

type RequestType = Request['type'];

interface Row<K extends RequestType> {
  /** Whatever has to be true first for this request to succeed: a locked vault, a backup to read. */
  readonly before?: () => Promise<void>;
  readonly request: () => Extract<Request, { type: K }>;
  /** `ResponseMap[K]`, spelled out — the compiler checks the spelling, the test checks the worker. */
  readonly answer: ResponseMap[K]['type'];
}

const ROWS: { readonly [K in RequestType]: Row<K> } = {
  PING: { request: () => ({ type: 'PING' }), answer: 'PONG' },
  GET_STATE: { request: () => ({ type: 'GET_STATE' }), answer: 'STATE' },
  CREATE_VAULT: {
    before: async () => {
      await ask({ type: 'DESTROY_VAULT' });
    },
    request: () => ({ type: 'CREATE_VAULT', password: OTHER_PASSWORD }),
    answer: 'OK',
  },
  UNLOCK: {
    before: async () => {
      await ask({ type: 'LOCK' });
    },
    request: () => ({ type: 'UNLOCK', password: PASSWORD }),
    answer: 'OK',
  },
  LOCK: { request: () => ({ type: 'LOCK' }), answer: 'OK' },
  TOUCH: { request: () => ({ type: 'TOUCH' }), answer: 'TOUCHED' },
  GET_SETTINGS: { request: () => ({ type: 'GET_SETTINGS' }), answer: 'SETTINGS' },
  SET_SETTINGS: {
    request: () => ({ type: 'SET_SETTINGS', settings: { theme: 'dark' } }),
    answer: 'SETTINGS',
  },
  ADD_ACTIVE_TAB: { request: () => ({ type: 'ADD_ACTIVE_TAB' }), answer: 'ADDED' },
  ADD_URL: {
    request: () => ({ type: 'ADD_URL', url: 'https://example.org/two', title: 'Two' }),
    answer: 'ADDED',
  },
  LIST_ITEMS: { request: () => ({ type: 'LIST_ITEMS' }), answer: 'ITEMS' },
  OPEN_ITEM: { request: () => ({ type: 'OPEN_ITEM', id: bookmark }), answer: 'OPENED' },
  DELETE_ITEMS: { request: () => ({ type: 'DELETE_ITEMS', ids: [bookmark] }), answer: 'OK' },
  RESTORE_ITEMS: {
    before: async () => {
      await ask({ type: 'DELETE_ITEMS', ids: [bookmark] });
    },
    request: () => ({ type: 'RESTORE_ITEMS', ids: [bookmark] }),
    answer: 'OK',
  },
  INCOGNITO_ACCESS: {
    request: () => ({ type: 'INCOGNITO_ACCESS' }),
    answer: 'INCOGNITO_ACCESS_STATE',
  },
  GET_THUMB: { request: () => ({ type: 'GET_THUMB', id: bookmark }), answer: 'THUMB' },
  REFRESH_THUMB: { request: () => ({ type: 'REFRESH_THUMB', id: bookmark }), answer: 'THUMB' },
  GET_ICON: { request: () => ({ type: 'GET_ICON', url: PAGE }), answer: 'ICON' },
  REFRESH_ICON: { request: () => ({ type: 'REFRESH_ICON', url: PAGE }), answer: 'ICON' },
  LOOKUP_ACTIVE_TAB: { request: () => ({ type: 'LOOKUP_ACTIVE_TAB' }), answer: 'ACTIVE_TAB' },
  GET_TREE: { request: () => ({ type: 'GET_TREE' }), answer: 'TREE' },
  LIST_VIEW: { request: () => ({ type: 'LIST_VIEW' }), answer: 'VIEW' },
  BROWSE_FOLDER: { request: () => ({ type: 'BROWSE_FOLDER', folderId: folder }), answer: 'VIEW' },
  LIST_DUPLICATES: { request: () => ({ type: 'LIST_DUPLICATES' }), answer: 'DUPLICATES' },
  GET_ITEM: { request: () => ({ type: 'GET_ITEM', id: bookmark }), answer: 'ITEM' },
  CREATE_FOLDER: {
    request: () => ({ type: 'CREATE_FOLDER', title: 'Later', parentId: folder }),
    answer: 'CREATED',
  },
  UPDATE_ITEM: {
    request: () => ({ type: 'UPDATE_ITEM', id: bookmark, patch: { title: 'Renamed' } }),
    answer: 'OK',
  },
  MOVE_ITEMS: {
    request: () => ({ type: 'MOVE_ITEMS', ids: [bookmark], parentId: folder }),
    answer: 'COUNT',
  },
  DELETE_FOLDER: {
    request: () => ({ type: 'DELETE_FOLDER', id: folder, mode: 'recursive' }),
    answer: 'OK',
  },
  TAG_ITEMS: {
    request: () => ({ type: 'TAG_ITEMS', ids: [bookmark], add: ['soon'] }),
    answer: 'COUNT',
  },
  RENAME_TAG: {
    request: () => ({ type: 'RENAME_TAG', from: 'later', to: 'soon' }),
    answer: 'COUNT',
  },
  DELETE_TAG: { request: () => ({ type: 'DELETE_TAG', tag: 'later' }), answer: 'COUNT' },
  COUNT_TRACKING_PARAMS: { request: () => ({ type: 'COUNT_TRACKING_PARAMS' }), answer: 'COUNT' },
  STRIP_TRACKING_PARAMS: { request: () => ({ type: 'STRIP_TRACKING_PARAMS' }), answer: 'COUNT' },
  CHANGE_PASSWORD: {
    request: () => ({
      type: 'CHANGE_PASSWORD',
      currentPassword: PASSWORD,
      newPassword: OTHER_PASSWORD,
    }),
    answer: 'OK',
  },
  DESTROY_VAULT: { request: () => ({ type: 'DESTROY_VAULT' }), answer: 'DESTROYED' },
  GET_SYNC_STATUS: { request: () => ({ type: 'GET_SYNC_STATUS' }), answer: 'SYNC_STATUS' },
  SYNC_NOW: { request: () => ({ type: 'SYNC_NOW' }), answer: 'SYNC_STATUS' },
  LIST_CONFLICTS: { request: () => ({ type: 'LIST_CONFLICTS' }), answer: 'CONFLICTS' },
  RESOLVE_CONFLICTS: {
    before: plantConflict,
    request: () => ({ type: 'RESOLVE_CONFLICTS', ids: [bookmark], resolution: 'mine' }),
    answer: 'COUNT',
  },
  REPLACE_REMOTE_VAULT: {
    request: () => ({ type: 'REPLACE_REMOTE_VAULT', offer: 'mismatch' }),
    answer: 'SYNC_STATUS',
  },
  ADOPT_REMOTE_VAULT: {
    // The situation the request exists for: the synced vault is one this profile's own vault
    // cannot open, because the local one was erased and made again.
    before: async () => {
      await ask({ type: 'SYNC_NOW' });
      await ask({ type: 'DESTROY_VAULT', deleteRemote: false });
      await ask({ type: 'CREATE_VAULT', password: OTHER_PASSWORD });
    },
    request: () => ({ type: 'ADOPT_REMOTE_VAULT', password: PASSWORD, from: 'chrome' }),
    answer: 'SYNC_STATUS',
  },
  EXPORT_VAULT: {
    request: () => ({ type: 'EXPORT_VAULT', password: PASSWORD, mode: 'vault' }),
    answer: 'FILE',
  },
  PREVIEW_IMPORT: {
    before: exportBackup,
    request: () => ({ type: 'PREVIEW_IMPORT', file: backup, password: PASSWORD }),
    answer: 'IMPORT_PREVIEW',
  },
  IMPORT_VAULT: {
    before: exportBackup,
    request: () => ({ type: 'IMPORT_VAULT', file: backup, password: PASSWORD, mode: 'merge' }),
    answer: 'IMPORT_RESULT',
  },
  GET_ROLLBACK: { request: () => ({ type: 'GET_ROLLBACK' }), answer: 'ROLLBACK' },
  ROLLBACK_IMPORT: {
    before: async () => {
      await exportBackup();
      await ask({ type: 'IMPORT_VAULT', file: backup, password: PASSWORD, mode: 'replace' });
    },
    request: () => ({ type: 'ROLLBACK_IMPORT' }),
    answer: 'COUNT',
  },
  NATIVE_TREE: { request: () => ({ type: 'NATIVE_TREE' }), answer: 'NATIVE_TREE_STATE' },
  IMPORT_NATIVE: {
    request: () => ({ type: 'IMPORT_NATIVE', ids: ['10'] }),
    answer: 'NATIVE_IMPORT',
  },
  DELETE_NATIVE: {
    request: () => ({ type: 'DELETE_NATIVE', ids: ['10'] }),
    answer: 'NATIVE_DELETE',
  },
  GET_DRIVE_STATE: { request: () => ({ type: 'GET_DRIVE_STATE' }), answer: 'DRIVE_STATE' },
  GET_DIAGNOSTICS: { request: () => ({ type: 'GET_DIAGNOSTICS' }), answer: 'DIAGNOSTICS' },
  // Refused for want of the `identity` grant — and refused *as a `MIGRATION`*, which is the point:
  // the outcome of a connect is always that answer, and the screen reads its `reason`.
  CONNECT_DRIVE: { request: () => ({ type: 'CONNECT_DRIVE' }), answer: 'MIGRATION' },
  DISCONNECT_DRIVE: { request: () => ({ type: 'DISCONNECT_DRIVE' }), answer: 'MIGRATION' },
  // Refused, Drive not being the provider here — and refused as the answer the screen reads.
  REAUTHORIZE_DRIVE: { request: () => ({ type: 'REAUTHORIZE_DRIVE' }), answer: 'DRIVE_SIGN_IN' },
  GET_ONBOARDING: { request: () => ({ type: 'GET_ONBOARDING' }), answer: 'ONBOARDING' },
  SET_ONBOARDING: {
    request: () => ({ type: 'SET_ONBOARDING', patch: { step: 1 } }),
    answer: 'ONBOARDING',
  },
  PREVIEW_HISTORY_CLEANUP: {
    request: () => ({ type: 'PREVIEW_HISTORY_CLEANUP' }),
    answer: 'HISTORY_PREVIEW',
  },
  CLEAR_VAULTED_HISTORY: { request: () => ({ type: 'CLEAR_VAULTED_HISTORY' }), answer: 'COUNT' },
  HISTORY_PRESENCE: { request: () => ({ type: 'HISTORY_PRESENCE' }), answer: 'HISTORY_PRESENCE' },
  FORGET_ITEM_HISTORY: {
    request: () => ({ type: 'FORGET_ITEM_HISTORY', id: bookmark }),
    answer: 'COUNT',
  },
};

/** Which request makes the worker send each broadcast. Also held complete by the compiler. */
const PROVOKED_BY: Readonly<Record<Broadcast['type'], RequestType>> = {
  SESSION_LOCKED: 'LOCK',
  SESSION_UNLOCKED: 'UNLOCK',
  SETTINGS_CHANGED: 'SET_SETTINGS',
  VAULT_CHANGED: 'ADD_URL',
  SYNC_CHANGED: 'SYNC_NOW',
  IO_PROGRESS: 'IMPORT_VAULT',
  MIGRATION_PROGRESS: 'DISCONNECT_DRIVE',
};

interface Exchange {
  /** What `send()` would hand the page: the parsed answer, or `null` where it says ERROR/UNKNOWN. */
  readonly received: unknown;
  readonly raw: Record<string, unknown>;
  /** Every broadcast the worker sent while answering, as it went onto the wire. */
  readonly sent: unknown[];
  /** The same broadcasts as an `onBroadcast` subscriber — an open page — received them. */
  readonly heard: Broadcast[];
}

/** Set a row up, then send its request the way a page does and listen the way a page does. */
async function exchange(type: RequestType): Promise<Exchange> {
  const row = ROWS[type];
  await row.before?.();

  const request = row.request();
  const observed = mock.observeMessages();
  const heard: Broadcast[] = [];
  const unsubscribe = onBroadcast((message) => heard.push(message));
  const raw = (await mock.sendMessage(request)) as Record<string, unknown>;
  unsubscribe();

  return {
    received: parseResponse(raw),
    raw,
    // The observer hears the request itself too; everything else on the wire came from the worker.
    sent: observed.filter((message) => message !== request),
    heard,
  };
}

// PBKDF2 at 600,000 iterations is half a second, so the vault is created once below and restored
// per test — and the rows that need a second vault or a backup still run it two or three times.
// Set here, while the file is being collected: each row takes its limit when it is collected.
vi.setConfig({ testTimeout: 30_000 });

beforeAll(async () => {
  mock = installChromeMock({ grantedPermissions: GRANTED });
  await startWorker();
  await ask({ type: 'CREATE_VAULT', password: PASSWORD });
  const added = await ask({ type: 'ADD_URL', url: PAGE, title: 'One' });
  bookmark = (added['item'] as { id: string }).id;
  folder = (await ask({ type: 'CREATE_FOLDER', title: 'Reading' }))['id'] as string;
  await ask({ type: 'TAG_ITEMS', ids: [bookmark], add: ['later'] });

  await drainWorker();
  seededLocal = structuredClone(mock.storage.local.snapshot());
  seededSession = structuredClone(mock.storage.session.snapshot());
  mock.terminateWorker();
  uninstallChromeMock();
}, 60_000);

beforeEach(async () => {
  mock = installChromeMock({ manifestVersion: '1.2.3', grantedPermissions: GRANTED });
  // The history rows reduce URLs to registrable domains, from a list the worker reads at first use.
  await stubPublicSuffixAsset();
  await mock.storage.local.set(structuredClone(seededLocal));
  await mock.storage.session.set(structuredClone(seededSession));
  mock.openTabs.push({ id: 7, url: PAGE, title: 'One', active: true });
  mock.bookmarkRoots.splice(0, mock.bookmarkRoots.length, ...structuredClone(NATIVE_TREE));
  mock.historyEntries.push({ url: PAGE }, { url: 'https://example.com/elsewhere' });
  backup = '';
  await startWorker();
});

afterEach(async () => {
  // Drained before the browser goes: the repository's coalesced write, the sync debounce and a sync
  // still running outlive the row that started them (`helpers/worker.ts`). Runs begun in one row
  // were ending rows later, pushing into those rows' Chrome sync, whose own workers synced in turn.
  await drainWorker();
  vi.unstubAllGlobals();
  uninstallChromeMock();
});

describe('what a page receives', () => {
  it.each(Object.keys(ROWS) as RequestType[])('%s is answered with its own type', async (type) => {
    const { received, raw, sent, heard } = await exchange(type);

    // Asserted on the worker's answer first, so a row that fails for its setup says which code it
    // was refused with rather than only that the page got nothing.
    expect(raw['type'], `${type} was answered ${JSON.stringify(raw)}`).toBe(ROWS[type].answer);
    expect(received, `${type}: the page could not read ${String(raw['type'])}`).toEqual(raw);
    expect(heard, `${type}: a broadcast an open page never heard`).toEqual(sent);
  });
});

describe('what an open page hears', () => {
  it.each(Object.entries(PROVOKED_BY))('%s reaches a subscriber', async (broadcast, type) => {
    const { heard } = await exchange(type);
    expect(heard.map((message) => message.type)).toContain(broadcast);
  });
});

describe('the time a row is given', () => {
  // A row's limit is fixed when `it.each` collects it, before any hook runs: set in `beforeAll`, it
  // never reached the rows, which kept the 5 s default.
  it('is the 30 s the rows that run the key derivation again need', ({ task }) => {
    expect(task.timeout).toBe(30_000);
  });
});
