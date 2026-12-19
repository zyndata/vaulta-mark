/**
 * The sync surface the UI talks to, driven over the real message router.
 *
 * The interesting half of this file is conflict resolution. A conflict is settled by making a
 * *normal local edit* — the same mutations the manager would produce if a person had typed the
 * answer — so the assertions are about the vault afterwards rather than about the record: what
 * "keep theirs" leaves behind is an item that looks exactly like theirs, and what "keep both"
 * leaves behind is two items.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { onBroadcast, type ConflictView } from '../../../src/shared/messages.js';
import type { Conflict } from '../../../src/sync/merge.js';
import type { VaultItem } from '../../../src/vault/types.js';
import { fakeDrive } from '../../helpers/provider.js';
import { drainWorker, onAnotherComputer } from '../../helpers/worker.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';

let mock: ChromeMock;

async function startWorker(): Promise<void> {
  mock.terminateWorker();
  vi.resetModules();
  await import('../../../src/background/index.js');
}

async function send(message: unknown): Promise<Record<string, unknown>> {
  return (await mock.sendMessage(message)) as Record<string, unknown>;
}

/** The unlocked repository this worker is using, for seeding state the wire cannot express. */
async function repository(): Promise<
  NonNullable<Awaited<ReturnType<typeof import('../../../src/background/session.js').currentRepository>>>
> {
  const session = await import('../../../src/background/session.js');
  const repo = await session.currentRepository();
  if (repo === null) throw new Error('the vault is locked');
  return repo;
}

/**
 * Plant a conflict record, as a merge against a divergent remote would have left one.
 *
 * Reaching for `sync/base.ts` rather than staging a second device: what is under test here is what
 * *resolution* does, and the merge that produces a conflict has its own suite.
 */
async function plantConflict(id: string, theirs: Partial<VaultItem> & { title: string }): Promise<void> {
  const repo = await repository();
  const mine = repo.getItem(id);
  if (mine === undefined) throw new Error(`no item ${id}`);
  const base = await import('../../../src/sync/base.js');

  const conflict: Conflict = {
    id,
    kind: theirs.deleted === true ? 'edit-delete' : 'field',
    fields: theirs.deleted === true ? [] : ['title'],
    mine,
    theirs: { ...mine, ...theirs } as VaultItem,
    base: mine,
    detectedAt: Date.now(),
    remoteDevice: 'the-other-device',
  };
  await base.saveConflicts(repo.cipher(), [conflict]);
}

async function addBookmark(url: string, title: string): Promise<string> {
  const response = await send({ type: 'ADD_URL', url, title });
  return (response['item'] as { id: string }).id;
}

async function itemsOf(): Promise<VaultItem[]> {
  return [...(await repository()).getAll()];
}

beforeEach(async () => {
  mock = installChromeMock();
  await startWorker();
  await send({ type: 'CREATE_VAULT', password: PASSWORD });
});

afterEach(async () => {
  await drainWorker();
  mock.terminateWorker();
  uninstallChromeMock();
});

/* ------------------------------------------------------------------ Drive */

/**
 * The Drive surface over the wire.
 *
 * What is *not* here is a successful connection: the mocked manifest carries no `oauth2` block, so
 * `DriveAuth` is unconfigured and every path stops at authorization — which is exactly what a
 * source build with no Google project does, and is the reason these tests never reach the network.
 * The migration itself is proved end to end against a mocked Drive in
 * `test/integration/provider-migration.test.ts`.
 */
describe('Drive', () => {
  it('reports a build with no Google project as unavailable rather than broken', async () => {
    const state = await send({ type: 'GET_DRIVE_STATE' });
    expect(state).toEqual({
      type: 'DRIVE_STATE',
      configured: false,
      granted: false,
      connected: false,
      email: null,
      fileLink: null,
    });
  });

  it('answers while the vault is locked', async () => {
    await send({ type: 'LOCK' });
    expect((await send({ type: 'GET_DRIVE_STATE' }))['type']).toBe('DRIVE_STATE');
  });

  it('refuses to connect before the optional permission has been granted', async () => {
    const result = await send({ type: 'CONNECT_DRIVE' });
    expect(result).toMatchObject({ type: 'MIGRATION', ok: false, reason: 'auth' });
    // Nothing flipped: `chrome.permissions.request` needs a page and a user gesture, so a worker
    // that tried anyway would fail somewhere far less legible than here.
    expect((await send({ type: 'GET_SYNC_STATUS' }))['providerId']).toBe('chrome');
  });

  it('refuses to connect when the build has no OAuth client, and changes nothing', async () => {
    mock.grantedPermissions.add('identity');
    const result = await send({ type: 'CONNECT_DRIVE' });
    expect(result).toMatchObject({ ok: false, reason: 'auth', providerId: 'chrome' });
    expect((await send({ type: 'GET_SYNC_STATUS' }))['providerId']).toBe('chrome');
  });

  it('completes a disconnect even though revoking the grant cannot succeed here', async () => {
    // The vault is already on Chrome sync, so the migration is a no-op that still has to verify —
    // and the Drive teardown afterwards is best-effort by design: a revoke that fails must not
    // report a completed disconnect as a failure.
    await addBookmark('https://example.com/one', 'One');
    const result = await send({ type: 'DISCONNECT_DRIVE' });
    expect(result).toMatchObject({ type: 'MIGRATION', ok: true, providerId: 'chrome' });
  });

  it('narrates the migration to open pages instead of leaving one sentence on screen', async () => {
    /*
     * `migrateProvider` has reported its phase since Phase 10 and nothing was subscribed until
     * Phase 12, so settings said "Asking Google for permission…" through the authorization, the
     * upload of an entire vault, a verifying read-back and the switch. The assertion is on the
     * *sequence*, because that is the part that was missing: one phase is what the bug looked like.
     *
     * Heard through `onBroadcast`, the way settings hears it. The worker sent the full sequence from
     * the day it was wired up; the page's parser did not know the type and dropped every one, and a
     * test reading the raw wire could not tell the difference.
     */
    await addBookmark('https://example.com/one', 'One');
    const phases: string[] = [];
    const unsubscribe = onBroadcast((message) => {
      if (message.type === 'MIGRATION_PROGRESS') phases.push(message.phase);
    });
    await send({ type: 'DISCONNECT_DRIVE' });
    unsubscribe();

    // `authorizing` is emitted in both directions — it wraps the *target* backend's `init()`, so
    // on a disconnect it is Chrome sync being prepared and nothing is asked of Google. Settings
    // says "Getting ready…" rather than "Asking Google for permission…" on this path for exactly
    // that reason. `done` is last, and is the one phase settings deliberately does not render:
    // the outcome sentence replaces it.
    expect(phases).toEqual(['authorizing', 'uploading', 'verifying', 'switching', 'done']);
  });
});

/* ------------------------------------------------------------------ status */

describe('sync status', () => {
  it('answers with a provider, a quota and no conflicts on a fresh vault', async () => {
    const status = await send({ type: 'GET_SYNC_STATUS' });
    expect(status['type']).toBe('SYNC_STATUS');
    expect(status['providerId']).toBe('chrome');
    expect(status['conflicts']).toBe(0);
    expect(status['quotaBytes']).toBe(102_400);
    expect(status['lastSyncedAt']).toBeNull();
  });

  it('answers while the vault is locked, without a key and without failing', async () => {
    await send({ type: 'LOCK' });
    const status = await send({ type: 'GET_SYNC_STATUS' });
    expect(status['phase']).toBe('locked');
    expect(status['conflicts']).toBe(0);
  });

  it('pushes on demand and records when it last succeeded', async () => {
    await addBookmark('https://example.com/one', 'One');
    const status = await send({ type: 'SYNC_NOW' });

    expect(status['error']).toBeNull();
    expect(status['lastSyncedAt']).toEqual(expect.any(Number));
    expect(Object.keys(mock.storage.sync.snapshot())).toContain('vm.s.meta');
  });

  it('puts no readable vault content into storage.sync (INV-6)', async () => {
    await addBookmark('https://very-private.example/path', 'Secret bookmark title');
    await send({ type: 'SYNC_NOW' });

    const synced = JSON.stringify(mock.storage.sync.snapshot());
    expect(synced).not.toContain('Secret bookmark title');
    expect(synced).not.toContain('very-private.example');
  });
});

/* ------------------------------------------------------------------ telling open pages (§6.3) */

describe('what a sync merged, told to open pages before it is sent', () => {
  let folder: string;
  let one: string;
  /** What every open page has been sent, by type, in order. */
  let heard: string[];

  /** Another computer moved `one` to `folder`; this one has a bookmark of its own to send. */
  beforeEach(async () => {
    folder = (await send({ type: 'CREATE_FOLDER', title: 'Recipes' }))['id'] as string;
    one = await addBookmark('https://example.com/one', 'One');
    await onAnotherComputer(mock, startWorker, async () => {
      await send({ type: 'MOVE_ITEMS', ids: [one], parentId: folder });
    });
    await addBookmark('https://example.com/unsent', 'Unsent');
    await (await repository()).flush();
    listen();
  });

  function listen(): void {
    heard = [];
    onBroadcast((message) => {
      heard.push(message.type);
    });
  }

  /** Stop the next call of `name` on one storage area, until `go` lets it run or refuses it. */
  function hold(
    area: 'local' | 'sync',
    name: 'set' | 'remove',
    when: (arg: unknown) => boolean = () => true,
  ): { reached: Promise<void>; go: (refused?: Error) => void } {
    const target = mock.storage[area] as unknown as Record<string, (arg: unknown) => Promise<unknown>>;
    const original = target[name]!;
    let reach: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    let go: (refused?: Error) => void = () => undefined;
    const gate = new Promise<Error | undefined>((resolve) => (go = resolve));
    target[name] = async (arg) => {
      if (!when(arg)) return await original(arg);
      target[name] = original;
      reach();
      const refused = await gate;
      if (refused !== undefined) throw refused;
      return await original(arg);
    };
    return { reached, go };
  }

  const told = (): string[] =>
    heard.filter((type) => type !== 'SYNC_CHANGED' && type !== 'MIGRATION_PROGRESS');

  /** Long enough for a message, or a sync, that should not come to have come. */
  async function quiet(): Promise<void> {
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('who can ask for it at once, while the send is still going', async () => {
    const asked: Promise<Record<string, unknown>>[] = [];
    onBroadcast((message) => {
      if (message.type !== 'VAULT_CHANGED') return;
      asked.push(
        send({ type: 'GET_TREE' }),
        send({ type: 'LIST_VIEW', folderId: folder, sort: 'title' }),
        send({ type: 'GET_SYNC_STATUS' }),
        send({ type: 'GET_STATE' }),
      );
    });
    const sending = hold('sync', 'set');
    const run = send({ type: 'SYNC_NOW' });
    await sending.reached;
    expect(told()).toEqual(['VAULT_CHANGED']);

    // Answered with the send held: none of them waits for it, or for the engine.
    const [tree, view, status, state] = await Promise.all(asked);
    expect(tree).toMatchObject({ type: 'TREE' });
    expect(JSON.stringify(tree)).toContain(folder);
    expect((view!['items'] as { id: string }[]).map((row) => row.id)).toEqual([one]);
    expect(status).toMatchObject({ type: 'SYNC_STATUS', phase: 'pushing', error: null });
    expect(state).toMatchObject({ type: 'STATE', locked: false });

    sending.go(new Error('refused'));
    expect(await run).toMatchObject({ phase: 'error', error: 'UNKNOWN' });
    await quiet();
    // One run, and one announcement: nothing that was asked started another sync.
    expect(heard).toEqual(['VAULT_CHANGED', 'SYNC_CHANGED']);

    expect(await send({ type: 'SYNC_NOW' })).toMatchObject({ error: null });
    expect(told()).toEqual(['VAULT_CHANGED']);
  });

  it.each([
    ['panic lock', { type: 'LOCK', panic: true }],
    ['lock', { type: 'LOCK' }],
  ])('before a %s that lands in the send, and nothing after it', async (_name, lock) => {
    const sending = hold('sync', 'set');
    const run = send({ type: 'SYNC_NOW' });
    await sending.reached;
    await send(lock);
    expect(told()).toEqual(['VAULT_CHANGED', 'SESSION_LOCKED']);

    sending.go();
    await run;
    await quiet();
    expect(told()).toEqual(['VAULT_CHANGED', 'SESSION_LOCKED']);
    expect(mock.storage.session.snapshot()).toEqual({});
  });

  it.each([
    ['panic lock', { type: 'LOCK', panic: true }],
    ['lock', { type: 'LOCK' }],
  ])('unless a %s came first', async (_name, lock) => {
    // The merge is written, and its conflicts are being recorded: none, so the key is removed.
    const recording = hold('local', 'remove', (keys) => keys === 'vm.conflicts');
    const sent = vi.spyOn(mock.storage.sync, 'set');
    const run = send({ type: 'SYNC_NOW' });
    await recording.reached;
    await send(lock);
    recording.go();
    await run;
    await quiet();

    expect(told()).toEqual(['SESSION_LOCKED']);
    expect(sent).not.toHaveBeenCalled();
    expect(mock.storage.session.snapshot()).toEqual({});
  });

  it.each([
    ['panic lock', { type: 'LOCK', panic: true }],
    ['lock', { type: 'LOCK' }],
  ])('nor after a %s, when the write it landed in is refused', async (_name, lock) => {
    const recording = hold('local', 'remove', (keys) => keys === 'vm.conflicts');
    const run = send({ type: 'SYNC_NOW' });
    await recording.reached;
    await send(lock);
    recording.go(new Error('refused'));
    await run;
    await quiet();
    expect(told()).toEqual(['SESSION_LOCKED']);
    expect(mock.storage.session.snapshot()).toEqual({});
  });

  it.each<[string, () => Promise<never>]>([
    ['reaches nobody', () => Promise.reject(new Error('Receiving end does not exist.'))],
    ['is never answered', () => new Promise<never>(() => undefined)],
  ])('also when the message %s', async (_name, outcome) => {
    let announced = 0;
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(((message: { type: string }) => {
      if (message.type !== 'VAULT_CHANGED') return mock.sendMessage(message);
      announced += 1;
      return outcome();
    }) as never);

    expect(await send({ type: 'SYNC_NOW' })).toMatchObject({ error: null });
    expect(announced).toBe(1);
    const { ChromeSyncProvider } = await import('../../../src/sync/chrome-provider.js');
    const synced = await (await repository()).openEncrypted((await new ChromeSyncProvider().pullLight())!);
    expect([...synced.values()].map((item) => item.title).sort()).toEqual(['One', 'Recipes', 'Unsent']);
  });

  /** The vault found in the backend it moves to is merged in by the engine's own merge (§6.6). */
  describe('and the same of what a move found and merged', () => {
    const move = { type: 'DISCONNECT_DRIVE' };

    /** A bookmark only the copy has: one both sides have and differ on is asked about instead. */
    beforeEach(async () => {
      await onAnotherComputer(mock, startWorker, async () => {
        await addBookmark('https://example.com/theirs', 'Theirs');
      });
      await addBookmark('https://example.com/unsent-too', 'Unsent too');
      await (await repository()).flush();
      listen();
    });

    it('which does not wait for the pages to take it', async () => {
      let announced = 0;
      vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(((message: { type: string }) => {
        if (message.type !== 'VAULT_CHANGED') return mock.sendMessage(message);
        announced += 1;
        return new Promise<never>(() => undefined);
      }) as never);

      expect(await send(move)).toMatchObject({ type: 'MIGRATION', ok: true });
      expect(announced).toBe(1);
      expect((await itemsOf()).map((item) => item.title)).toContain('Theirs');
    });

    it.each([
      ['panic lock', { type: 'LOCK', panic: true }],
      ['lock', { type: 'LOCK' }],
    ])('and says nothing of it after a %s', async (_name, lock) => {
      const recording = hold('local', 'remove', (keys) => keys === 'vm.conflicts');
      const run = send(move);
      await recording.reached;
      await send(lock);
      recording.go();
      // It stays, and the answer still says so.
      expect(await run).toMatchObject({ type: 'MIGRATION', ok: false, merged: true });
      await quiet();
      expect(told()).toEqual(['SESSION_LOCKED']);
    });

    it('before a lock that lands in the send', async () => {
      const sending = hold('sync', 'set');
      const run = send(move);
      await sending.reached;
      await send({ type: 'LOCK' });
      sending.go();
      await run;
      await quiet();
      expect(told()).toEqual(['VAULT_CHANGED', 'SESSION_LOCKED']);
    });
  });
});

/* ------------------------------------------------------------------ unlocking (§13.4) */

describe('unlocking', () => {
  /*
   * A locked vault has nothing to sync with, so every trigger that fires while it is locked — the
   * browser starting, the worker waking, another computer's push arriving — finds no key and does
   * nothing. The unlock is the first moment there is one, and nothing used to fire then: what
   * another computer had sent arrived only after the next edit here, or a press of "Sync now".
   */
  it('picks up what another computer sent while this one was locked, with nothing pressed', async () => {
    await addBookmark('https://example.com/one', 'One');
    await send({ type: 'SYNC_NOW' });
    await send({ type: 'LOCK' });
    const here = structuredClone(mock.storage.local.snapshot());

    // The other computer: the same vault one bookmark further on, its push in the sync area.
    await send({ type: 'UNLOCK', password: PASSWORD });
    await addBookmark('https://example.com/two', 'Two');
    await send({ type: 'SYNC_NOW' });
    await send({ type: 'LOCK' });
    await mock.storage.local.clear();
    await mock.storage.local.set(here);

    // A browser start: a cold worker, whose wake probe comes and goes long before anyone unlocks.
    await startWorker();
    const { scheduleProbe } = await import('../../../src/sync/engine.js');
    scheduleProbe(60 * 60_000);

    await send({ type: 'UNLOCK', password: PASSWORD });
    await vi.waitFor(
      async () => {
        expect((await itemsOf()).map((item) => item.title).sort()).toEqual(['One', 'Two']);
      },
      { timeout: 2_000 },
    );
  });

});

/* ------------------------------------------------------------------ the wake probe and INV-7 */

describe('the wake probe', () => {
  it('leaves the session area empty when the vault locks while it is deciding', async () => {
    const { probe } = await import('../../../src/sync/engine.js');
    const area = chrome.storage.session as unknown as {
      get: (keys: unknown) => Promise<Record<string, unknown>>;
    };
    const get = area.get.bind(area);
    let locked = false;
    vi.spyOn(area, 'get').mockImplementation(async (keys) => {
      if (keys === 'vm.probedAt' && !locked) {
        locked = true;
        await send({ type: 'LOCK', panic: true });
      }
      return await get(keys);
    });

    await probe();
    expect(locked).toBe(true);
    expect(mock.storage.session.snapshot()).toEqual({});
  });
});

/* ------------------------------------------------------------------ the mismatch escape */

/**
 * `VAULT_MISMATCH` is the one sync error with nothing behind it to retry, and until this landed it
 * was also the one with nothing to click: the toolbar's status *is* the Sync-now button, so the only
 * control on screen re-ran the merge that cannot work and appeared to do nothing at all.
 *
 * Reached most easily by the route the maintainer found it on — destroy a vault while deliberately
 * leaving its synced copy, then make a new one. Two different keys, one sync area.
 */
describe('replacing a mismatched synced vault', () => {
  const OTHER_PASSWORD = 'a completely different master password';

  async function strandAForeignVault(): Promise<void> {
    await addBookmark('https://example.com/one', 'One');
    await send({ type: 'SYNC_NOW' });
    await send({ type: 'DESTROY_VAULT', deleteRemote: false });
    await send({ type: 'CREATE_VAULT', password: OTHER_PASSWORD });
    await addBookmark('https://example.com/two', 'Two');
  }

  it('is what a mismatch actually looks like, before it is fixed', async () => {
    await strandAForeignVault();
    expect((await send({ type: 'SYNC_NOW' }))['error']).toBe('VAULT_MISMATCH');
  }, 60_000);

  it('deletes the other vault and pushes this one, so syncing works again', async () => {
    await strandAForeignVault();
    expect((await send({ type: 'SYNC_NOW' }))['error']).toBe('VAULT_MISMATCH');

    const replaced = await send({ type: 'REPLACE_REMOTE_VAULT', offer: 'mismatch' });
    expect(replaced).toMatchObject({ type: 'SYNC_STATUS', error: null });
    expect(replaced['lastSyncedAt']).toEqual(expect.any(Number));

    // And it stays fixed: a second run finds a remote it wrote and agrees there is nothing to do.
    expect((await send({ type: 'SYNC_NOW' }))['error']).toBeNull();
  }, 60_000);

  // A page drawn before the mismatch was settled elsewhere still offers it. The worker asks the
  // synced copy again, and a copy that syncs is not another vault's to delete (§6.5.1).
  it('removes nothing when the synced copy turns out to be fine', async () => {
    await addBookmark('https://example.com/one', 'One');
    expect((await send({ type: 'SYNC_NOW' }))['error']).toBeNull();
    const before = mock.storage.sync.snapshot();

    expect(await send({ type: 'REPLACE_REMOTE_VAULT', offer: 'mismatch' })).toMatchObject({
      type: 'SYNC_STATUS',
      error: null,
      waitedOut: false,
    });
    expect(mock.storage.sync.snapshot()).toEqual(before);
  }, 60_000);

  it('refuses while the vault is locked, rather than emptying the sync area', async () => {
    await strandAForeignVault();
    const before = mock.storage.sync.snapshot();
    await send({ type: 'LOCK' });

    expect(await send({ type: 'REPLACE_REMOTE_VAULT', offer: 'mismatch' })).toEqual({
      type: 'ERROR',
      code: 'VAULT_LOCKED',
    });
    expect(mock.storage.sync.snapshot()).toEqual(before);
  }, 60_000);
});

/* ------------------------------------------------------------------ the other answer */

/**
 * The same dead end, settled the other way round: keep the vault that is in the sync area.
 *
 * This is the answer for the situation `strandAForeignVault` actually models — a profile whose vault
 * went away with its `storage.local` and was made again with the same password, which is a *new*
 * vault and can never open the bytes on the other side. Until this landed the only offer was to
 * overwrite them, which is the wrong way round when the copy over there is the one with the
 * bookmarks in it.
 */
describe('adopting a mismatched synced vault', () => {
  const OTHER_PASSWORD = 'a completely different master password';

  /** A synced vault holding "One", and a local vault holding "Two" that cannot open it. */
  async function strandAForeignVault(): Promise<void> {
    await addBookmark('https://example.com/one', 'One');
    await send({ type: 'SYNC_NOW' });
    await send({ type: 'DESTROY_VAULT', deleteRemote: false });
    await send({ type: 'CREATE_VAULT', password: OTHER_PASSWORD });
    await addBookmark('https://example.com/two', 'Two');
  }

  it('replaces this profile’s vault with the synced one', async () => {
    await strandAForeignVault();
    expect((await send({ type: 'SYNC_NOW' }))['error']).toBe('VAULT_MISMATCH');

    const status = await send({
      type: 'ADOPT_REMOTE_VAULT',
      password: PASSWORD,
      from: 'chrome',
    });
    expect(status).toMatchObject({ type: 'SYNC_STATUS', error: null });

    // The vault that was here is gone, and the one that was in sync is open under the password that
    // belongs to it — which is the whole point: the two never shared a key.
    expect((await itemsOf()).map((item) => item.title)).toEqual(['One']);
  }, 60_000);

  // The toolbar's look is this computer's, and so are its columns (§6.5.1). Erased with the vault,
  // the next wake put the default icon and tooltip back on a computer someone had disguised it on.
  it('keeps this computer’s toolbar disguise and its columns, through the next wake', async () => {
    await strandAForeignVault();
    await send({
      type: 'SET_SETTINGS',
      settings: { toolbarIcon: 'folder', toolbarTitle: 'Notes', sidebarWidth: 300 },
    });

    await send({ type: 'ADOPT_REMOTE_VAULT', password: PASSWORD, from: 'chrome' });
    expect(await send({ type: 'GET_SETTINGS' })).toMatchObject({
      settings: { toolbarIcon: 'folder', toolbarTitle: 'Notes', sidebarWidth: 300 },
    });

    await startWorker();
    await vi.waitFor(() => {
      expect(mock.actionTitle()).toBe('Notes');
    });
  }, 60_000);

  // The vault being replaced may be syncing to the other backend when the adoption begins (§6.5.1).
  // Its run went on beside the adoption, and a push of it cut short left its record behind on the
  // adopted vault, written after the erase.
  it('lets a sync of the vault being replaced finish before anything is erased', async () => {
    const { ChromeSyncProvider } = await import('../../../src/sync/chrome-provider.js');
    const { configureSync } = await import('../../../src/sync/engine.js');
    const { LOCAL_KEYS, readPushStarted } = await import('../../../src/storage/local.js');
    const session = await import('../../../src/background/session.js');

    // The vault to join, kept as Drive would keep it; Chrome sync goes to the one replacing it.
    await addBookmark('https://example.com/one', 'One');
    await send({ type: 'SYNC_NOW' });
    const synced = new ChromeSyncProvider();
    const stamp = (await synced.peek())!;
    const vault = (await synced.pullLight())!;
    await send({ type: 'DESTROY_VAULT', deleteRemote: true });
    await send({ type: 'CREATE_VAULT', password: OTHER_PASSWORD });
    await addBookmark('https://example.com/two', 'Two');
    expect((await send({ type: 'SYNC_NOW' }))['error']).toBeNull();
    const inDrive = {
      ...fakeDrive(),
      peek: () => Promise.resolve(stamp),
      pullLight: () => Promise.resolve(vault),
    };
    configureSync({
      repository: () => session.currentRepository(),
      provider: (id) => (id === 'drive' ? inDrive : new ChromeSyncProvider()),
    });

    // Its next push is under way, and is cut short once its record is written.
    await addBookmark('https://example.com/three', 'Three');
    const local = mock.storage.local as unknown as Record<string, (arg: unknown) => Promise<unknown>>;
    const sync = mock.storage.sync as unknown as Record<string, (arg: unknown) => Promise<unknown>>;
    const set = local['set']!;
    const remove = local['remove']!;
    const syncSet = sync['set']!;
    let release: () => void = () => undefined;
    let recording: () => void = () => undefined;
    const recorded = new Promise<void>((resolve) => (recording = resolve));
    const letGo = new Promise<void>((resolve) => (release = resolve));
    local['set'] = async (items) => {
      if (LOCAL_KEYS.pushStarted in (items as object)) {
        local['set'] = set;
        recording();
        await letGo;
      }
      await set(items);
    };
    sync['set'] = (items) => {
      sync['set'] = syncSet;
      return Promise.reject(new Error(`cut short before ${Object.keys(items as object).length} keys`));
    };
    let erased: () => void = () => undefined;
    const erasing = new Promise<void>((resolve) => (erased = resolve));
    local['remove'] = async (keys) => {
      await remove(keys);
      if (Array.isArray(keys) && keys.includes(LOCAL_KEYS.meta)) erased();
    };

    const syncing = send({ type: 'SYNC_NOW' });
    await recorded;
    const adopting = send({ type: 'ADOPT_REMOTE_VAULT', password: PASSWORD, from: 'drive' });
    // Held until the erase has run, or for as long as it would have taken to.
    await Promise.race([erasing, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    release();
    await syncing;

    expect(await adopting).toMatchObject({ type: 'SYNC_STATUS', error: null });
    expect((await itemsOf()).map((item) => item.title)).toEqual(['One']);
    expect(await readPushStarted()).toBeNull();
  }, 60_000);

  it('records the base, so joining does not push the vault straight back', async () => {
    await strandAForeignVault();
    await send({ type: 'ADOPT_REMOTE_VAULT', password: PASSWORD, from: 'chrome' });

    const before = JSON.stringify(mock.storage.sync.snapshot());
    expect((await send({ type: 'SYNC_NOW' }))['error']).toBeNull();
    expect(JSON.stringify(mock.storage.sync.snapshot())).toBe(before);
  }, 60_000);

  it('changes nothing at all when the password is wrong', async () => {
    await strandAForeignVault();
    const before = mock.storage.sync.snapshot();

    expect(await send({ type: 'ADOPT_REMOTE_VAULT', password: 'not that one', from: 'chrome' })).toEqual(
      { type: 'ERROR', code: 'WRONG_PASSWORD' },
    );

    // Not a half-adopted profile: the vault that was here is still here, still unlocked, and the
    // synced copy is untouched. The old key never left `storage.session`, which is what makes a typo
    // free rather than fatal.
    expect((await itemsOf()).map((item) => item.title)).toEqual(['Two']);
    expect(mock.storage.sync.snapshot()).toEqual(before);
  }, 60_000);

  it('refuses while the vault is locked, rather than erasing it for a stranger', async () => {
    await strandAForeignVault();
    await send({ type: 'LOCK' });

    // Whoever is at the keyboard does not hold this vault's password, and knowing some *other*
    // vault's must not be a way to delete this one.
    expect(await send({ type: 'ADOPT_REMOTE_VAULT', password: PASSWORD, from: 'chrome' })).toEqual({
      type: 'ERROR',
      code: 'VAULT_LOCKED',
    });

    await send({ type: 'UNLOCK', password: OTHER_PASSWORD });
    expect((await itemsOf()).map((item) => item.title)).toEqual(['Two']);
  }, 60_000);

  it('says so when there is nothing in the sync area to join', async () => {
    await addBookmark('https://example.com/two', 'Two');
    expect(await send({ type: 'ADOPT_REMOTE_VAULT', password: PASSWORD, from: 'chrome' })).toEqual({
      type: 'ERROR',
      code: 'VAULT_STATE',
    });
  }, 60_000);
});

/* ------------------------------------------------------------------ conflicts */

describe('listing conflicts', () => {
  it('is empty when nothing is disputed', async () => {
    expect(await send({ type: 'LIST_CONFLICTS' })).toEqual({ type: 'CONFLICTS', conflicts: [] });
  });

  it('sends both versions, the fields that disagree, and whether both can be kept', async () => {
    const id = await addBookmark('https://example.com/one', 'Mine');
    await plantConflict(id, { title: 'Theirs' });

    const response = await send({ type: 'LIST_CONFLICTS' });
    const [conflict] = response['conflicts'] as Record<string, unknown>[];
    expect(conflict?.['id']).toBe(id);
    expect(conflict?.['fields']).toEqual(['title']);
    expect((conflict?.['mine'] as { title: string }).title).toBe('Mine');
    expect((conflict?.['theirs'] as { title: string }).title).toBe('Theirs');
    expect(conflict?.['canKeepBoth']).toBe(true);
  });

  it('does not offer "keep both" when one side is a deletion', async () => {
    const id = await addBookmark('https://example.com/one', 'Mine');
    await plantConflict(id, { title: 'Mine', deleted: true, deletedAt: Date.now() });

    const response = await send({ type: 'LIST_CONFLICTS' });
    const [conflict] = response['conflicts'] as Record<string, unknown>[];
    expect(conflict?.['canKeepBoth']).toBe(false);
    expect((conflict?.['theirs'] as { deleted: boolean }).deleted).toBe(true);
  });

  it('reports the conflict count in the status, so the banner needs no second request', async () => {
    const id = await addBookmark('https://example.com/one', 'Mine');
    await plantConflict(id, { title: 'Theirs' });
    const status = await send({ type: 'GET_SYNC_STATUS' });
    expect(status['conflicts']).toBe(1);
    expect(status['phase']).toBe('conflict');
  });
});

describe('resolving a conflict', () => {
  it('keeps this device’s version, and changes nothing about the item', async () => {
    const id = await addBookmark('https://example.com/one', 'Mine');
    await plantConflict(id, { title: 'Theirs' });

    expect(await send({ type: 'RESOLVE_CONFLICTS', ids: [id], resolution: 'mine' })).toEqual({
      type: 'COUNT',
      count: 1,
    });
    expect((await itemsOf()).map((item) => item.title)).toEqual(['Mine']);
    expect(await send({ type: 'LIST_CONFLICTS' })).toEqual({ type: 'CONFLICTS', conflicts: [] });
  });

  it('adopts the other version in full', async () => {
    const id = await addBookmark('https://example.com/one', 'Mine');
    await plantConflict(id, {
      title: 'Theirs',
      url: 'https://example.com/theirs',
      note: 'their note',
      tags: ['theirs'],
    });

    await send({ type: 'RESOLVE_CONFLICTS', ids: [id], resolution: 'theirs' });

    const [item] = await itemsOf();
    expect(item?.title).toBe('Theirs');
    expect(item?.type === 'bookmark' && item.url).toBe('https://example.com/theirs');
    expect(item?.type === 'bookmark' && item.note).toBe('their note');
    expect(item?.type === 'bookmark' && item.tags).toEqual(['theirs']);
  });

  it('tells open pages once, the sync that sends the answer included', async () => {
    const id = await addBookmark('https://example.com/one', 'Mine');
    await onAnotherComputer(mock, startWorker, async () => {
      await send({ type: 'UPDATE_ITEM', id, patch: { title: 'Theirs' } });
    });
    await send({ type: 'UPDATE_ITEM', id, patch: { title: 'Mine, edited' } });
    expect(await send({ type: 'SYNC_NOW' })).toMatchObject({ phase: 'conflict', conflicts: 1 });

    let told = 0;
    onBroadcast((message) => {
      if (message.type === 'VAULT_CHANGED') told += 1;
    });
    await send({ type: 'RESOLVE_CONFLICTS', ids: [id], resolution: 'theirs' });
    expect((await send({ type: 'SYNC_NOW' }))['phase']).toBe('idle');
    expect((await itemsOf()).map((item) => item.title)).toEqual(['Theirs']);
    expect(told).toBe(1);
  });

  it('applies their deletion when theirs is a tombstone', async () => {
    const id = await addBookmark('https://example.com/one', 'Mine');
    await plantConflict(id, { title: 'Mine', deleted: true, deletedAt: Date.now() });

    await send({ type: 'RESOLVE_CONFLICTS', ids: [id], resolution: 'theirs' });
    expect(await itemsOf()).toEqual([]);
  });

  it('keeps both, as two items, and discards nothing', async () => {
    const id = await addBookmark('https://example.com/one', 'Mine');
    await plantConflict(id, { title: 'Theirs' });

    await send({ type: 'RESOLVE_CONFLICTS', ids: [id], resolution: 'both' });

    const titles = (await itemsOf()).map((item) => item.title).sort();
    expect(titles).toHaveLength(2);
    expect(titles).toContain('Mine');
    // `chrome.i18n.getMessage` in the mock answers with the key, which is what makes the suffix
    // visible here at all — and asserting on the key rather than on English is the point.
    expect(titles.find((title) => title !== 'Mine')).toBe('Theirs conflictCopySuffix');
  });

  it('settles a whole batch in one request', async () => {
    const first = await addBookmark('https://example.com/one', 'One');
    const second = await addBookmark('https://example.com/two', 'Two');
    const repo = await repository();
    const base = await import('../../../src/sync/base.js');
    await base.saveConflicts(
      repo.cipher(),
      [first, second].map((id) => ({
        id,
        kind: 'field' as const,
        fields: ['title'],
        mine: repo.getItem(id)!,
        theirs: { ...repo.getItem(id)!, title: 'Theirs' },
        base: repo.getItem(id)!,
        detectedAt: Date.now(),
      })),
    );

    expect(
      await send({ type: 'RESOLVE_CONFLICTS', ids: [first, second], resolution: 'theirs' }),
    ).toEqual({ type: 'COUNT', count: 2 });
    expect((await itemsOf()).map((item) => item.title)).toEqual(['Theirs', 'Theirs']);
  });

  describe('on an item the vault no longer holds as the record has it', () => {
    /** 'One' in a folder and 'Two' at the top level, both synced. */
    async function twoSynced(): Promise<{ folder: string; one: string; two: string }> {
      const folder = (await send({ type: 'CREATE_FOLDER', title: 'Reading' }))['id'] as string;
      const one = await addBookmark('https://example.com/one', 'One');
      const two = await addBookmark('https://example.com/two', 'Two');
      await send({ type: 'MOVE_ITEMS', ids: [one], parentId: folder });
      expect((await send({ type: 'SYNC_NOW' }))['error']).toBeNull();
      return { folder, one, two };
    }

    /** A record for each item, its other side being that item with `change` made to it. */
    async function dispute(
      changes: Readonly<Record<string, (mine: VaultItem) => Record<string, unknown>>>,
    ): Promise<void> {
      const repo = await repository();
      const { saveConflicts } = await import('../../../src/sync/base.js');
      await saveConflicts(
        repo.cipher(),
        Object.entries(changes).map(([id, change]): Conflict => {
          const mine = repo.getItem(id)!;
          const theirs = { ...mine, ...change(mine) };
          const kind = theirs.deleted === true ? 'edit-delete' : 'field';
          return { id, kind, fields: [], mine, theirs, base: mine, detectedAt: Date.now() };
        }),
      );
    }

    const edited = (mine: VaultItem): Record<string, unknown> => ({
      title: `${mine.title} theirs`,
      ...(mine.type === 'bookmark' ? { url: `${mine.url}/theirs` } : {}),
    });
    const deleted = (): Record<string, unknown> => ({ deleted: true, deletedAt: Date.now() });

    /** Change what this vault holds under an id, without a word to the record. */
    async function rewrite(id: string, change: Record<string, unknown> | null): Promise<void> {
      const repo = await repository();
      const items = new Map(repo.items());
      if (change === null) items.delete(id);
      else items.set(id, { ...items.get(id)!, ...change });
      const header = repo.header();
      await repo.replaceAll(items, { ...header, vaultRev: header.vaultRev + 1 });
    }

    const LOSSES: readonly (readonly [string, (id: string) => Promise<void>])[] = [
      [
        'its address is a script a crafted file brought, left out at the unlock',
        async (id) => {
          await rewrite(id, { url: 'javascript:alert(1)' });
          await send({ type: 'LOCK' });
          await send({ type: 'UNLOCK', password: PASSWORD });
        },
      ],
      [
        'a replace import took it out',
        async (id) => {
          await rewrite(id, null);
        },
      ],
      [
        'it was deleted here while the question waited',
        async (id) => {
          await send({ type: 'DELETE_ITEMS', ids: [id] });
        },
      ],
    ];

    /**
     * What is in the sync area, opened with this vault's key.
     *
     * Once the engine is idle: an answer is told it was taken when the run it joined is over, and
     * where that was the probe an unlock starts, its own push is the run after that one (§6.3).
     */
    async function synced(): Promise<VaultItem[]> {
      const { fetchRemote, syncNow } = await import('../../../src/sync/engine.js');
      await syncNow();
      const remote = await fetchRemote();
      return [...(await (await repository()).openVault(remote!.vault)).items.values()];
    }

    /** The live bookmarks, as id, title, address and folder. */
    const outline = (items: readonly VaultItem[]): string[][] =>
      items
        .flatMap((item) =>
          item.type === 'bookmark' && item.deleted !== true
            ? [[item.id, item.title, item.url, item.parentId]]
            : [],
        )
        .sort((a, b) => (a[1]! < b[1]! ? -1 : 1));
    const titled = (items: readonly VaultItem[]): unknown[] => outline(items).map((row) => row[1]);

    it.each(LOSSES)('keeps theirs, and settles every other one with it: %s', async (_why, lose) => {
      const { folder, one, two } = await twoSynced();
      await dispute({ [one]: edited, [two]: edited });
      await lose(one);

      expect(
        await send({ type: 'RESOLVE_CONFLICTS', ids: [one, two], resolution: 'theirs' }),
      ).toEqual({ type: 'COUNT', count: 2 });

      // Under its own id and in its folder: a second one under another would delete the other
      // device's bookmark there and put a "(conflicted copy)" in its place.
      const expected = [
        [one, 'One theirs', 'https://example.com/one/theirs', folder],
        [two, 'Two theirs', 'https://example.com/two/theirs', 'root'],
      ];
      expect(outline(await itemsOf())).toEqual(expected);
      expect(outline(await synced())).toEqual(expected);
      expect(await send({ type: 'LIST_CONFLICTS' })).toEqual({ type: 'CONFLICTS', conflicts: [] });
    });

    it.each(LOSSES)('says it is deleted here, which is what "keep mine" keeps: %s', async (_why, lose) => {
      const { one } = await twoSynced();
      await dispute({ [one]: edited });
      await lose(one);

      const listed = (await send({ type: 'LIST_CONFLICTS' }))['conflicts'] as ConflictView[];
      expect(listed).toMatchObject([
        { mine: { deleted: true }, theirs: { title: 'One theirs', deleted: false }, canKeepBoth: false },
      ]);

      await send({ type: 'RESOLVE_CONFLICTS', ids: [one], resolution: 'mine' });
      expect(titled(await itemsOf())).toEqual(['Two']);
      expect(titled(await synced())).toEqual(['Two']);
    });

    it('shows this side as it is now, not as it was when the question was raised', async () => {
      const { one } = await twoSynced();
      await dispute({ [one]: edited });
      await send({ type: 'UPDATE_ITEM', id: one, patch: { title: 'One, renamed since' } });
      const listed = (await send({ type: 'LIST_CONFLICTS' }))['conflicts'] as ConflictView[];
      expect(listed).toMatchObject([{ mine: { title: 'One, renamed since' }, canKeepBoth: true }]);
    });

    it('agrees to their deletion of an item that is not here', async () => {
      const { one, two } = await twoSynced();
      await dispute({ [one]: deleted, [two]: edited });
      await rewrite(one, null);
      expect(
        await send({ type: 'RESOLVE_CONFLICTS', ids: [one, two], resolution: 'theirs' }),
      ).toEqual({ type: 'COUNT', count: 2 });
      expect(titled(await itemsOf())).toEqual(['Two theirs']);
    });

    it('puts theirs at the top level when the folder it was in is not here, preview and all', async () => {
      const preview = {
        og: { title: 'What the page calls itself' },
        thumb: { sha256: 'aa', w: 320, h: 180, bytes: 900, at: 5, src: 'og' },
      };
      const { folder, one } = await twoSynced();
      await dispute({ [one]: (mine) => ({ ...edited(mine), ...preview, tags: ['kept'] }) });
      await send({ type: 'DELETE_FOLDER', id: folder, mode: 'recursive' });
      await rewrite(one, null);

      await send({ type: 'RESOLVE_CONFLICTS', ids: [one], resolution: 'theirs' });
      expect((await itemsOf()).find((item) => item.id === one)).toMatchObject({
        title: 'One theirs',
        parentId: 'root',
        tags: ['kept'],
        ...preview,
      });
    });

    it('puts a folder back too', async () => {
      const { folder, one } = await twoSynced();
      await dispute({ [folder]: edited });
      await rewrite(one, { parentId: 'root' });
      await rewrite(folder, null);
      await send({ type: 'RESOLVE_CONFLICTS', ids: [folder], resolution: 'theirs' });
      expect((await itemsOf()).find((item) => item.id === folder)).toMatchObject({
        type: 'folder',
        title: 'Reading theirs',
      });
    });

    it('leaves the item where it is when their folder is not here', async () => {
      // A replace import that has the bookmark and not the folder the other device moved it to.
      const { folder, one, two } = await twoSynced();
      await dispute({ [one]: edited, [two]: edited });
      await rewrite(one, { parentId: 'root' });
      await rewrite(folder, null);
      expect(
        await send({ type: 'RESOLVE_CONFLICTS', ids: [one, two], resolution: 'theirs' }),
      ).toEqual({ type: 'COUNT', count: 2 });
      expect(outline(await itemsOf())).toMatchObject([
        [one, 'One theirs', 'https://example.com/one/theirs', 'root'],
        [two, 'Two theirs', 'https://example.com/two/theirs', 'root'],
      ]);
    });

    describe('where one answer makes or breaks the folder of the next', () => {
      // Records are answered in id order, so the folder's comes first.
      beforeEach(async () => {
        await (await repository()).apply([
          { kind: 'add', input: { type: 'folder', id: 'a', title: 'Reading' } },
          { kind: 'add', input: { type: 'bookmark', id: 'b', url: 'https://example.com/b' } },
        ]);
      });

      /** Keep theirs of both, and say where 'b' is then. */
      async function keepTheirs(): Promise<unknown> {
        expect(
          await send({ type: 'RESOLVE_CONFLICTS', ids: ['a', 'b'], resolution: 'theirs' }),
        ).toEqual({ type: 'COUNT', count: 2 });
        const [b, ...rest] = outline(await itemsOf());
        expect(rest).toEqual([]);
        return b;
      }

      it('keeps theirs of a bookmark they moved out of a folder they deleted', async () => {
        await send({ type: 'MOVE_ITEMS', ids: ['b'], parentId: 'a' });
        await dispute({ a: deleted, b: () => ({ title: 'Theirs', parentId: 'root' }) });
        expect(await keepTheirs()).toEqual(['b', 'Theirs', 'https://example.com/b', 'root']);
      });

      it('puts theirs in a folder that was deleted here and comes back', async () => {
        await dispute({ a: edited, b: () => ({ title: 'Theirs', parentId: 'a' }) });
        await send({ type: 'DELETE_FOLDER', id: 'a', mode: 'recursive' });
        expect(await keepTheirs()).toEqual(['b', 'Theirs', 'https://example.com/b', 'a']);
      });
    });
  });

  it('waits for a sync already running before it writes the answer', async () => {
    const id = await addBookmark('https://example.com/one', 'Mine');
    await plantConflict(id, { title: 'Theirs' });
    const { syncNow } = await import('../../../src/sync/engine.js');
    const base = await import('../../../src/sync/base.js');
    const pending = async (): Promise<string[]> =>
      (await base.loadConflicts((await repository()).cipher())).map((conflict) => conflict.id);

    // A run held at its first read of the sync area: it has read the records already.
    const original = mock.storage.sync.get;
    let reach = (): void => undefined;
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mock.storage.sync.get = async (keys) => {
      mock.storage.sync.get = original;
      reach();
      await gate;
      return await original(keys);
    };
    const running = syncNow();
    await reached;

    // That run would write the record back, or push the other side under it (§6.5).
    const answered = send({ type: 'RESOLVE_CONFLICTS', ids: [id], resolution: 'mine' });
    for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await pending()).toEqual([id]);

    release();
    await running;
    expect(await answered).toEqual({ type: 'COUNT', count: 1 });
    expect(await pending()).toEqual([]);
  });

  it('refuses an id that is not in conflict rather than reporting success', async () => {
    const response = await send({
      type: 'RESOLVE_CONFLICTS',
      ids: ['not-a-conflict'],
      resolution: 'mine',
    });
    expect(response).toEqual({ type: 'ERROR', code: 'ITEM_NOT_FOUND' });
  });

  it('rejects a resolution that is not one of the three', async () => {
    expect(
      await mock.sendMessage({ type: 'RESOLVE_CONFLICTS', ids: ['a'], resolution: 'whatever' }),
    ).toBeUndefined();
    expect(await mock.sendMessage({ type: 'RESOLVE_CONFLICTS', ids: [], resolution: 'mine' })).toBeUndefined();
  });

  it('needs an unlocked vault', async () => {
    await send({ type: 'LOCK' });
    expect(await send({ type: 'LIST_CONFLICTS' })).toEqual({
      type: 'ERROR',
      code: 'VAULT_LOCKED',
    });
  });
});
