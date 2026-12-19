/**
 * The sync vocabulary the UI speaks — status, "sync now", and settling a conflict.
 *
 * `items.ts` is the popup's vocabulary and `organize.ts` is the manager's; this is the sync view's,
 * and it exists for the same reason they do: `src/sync/` is written to be testable without a
 * `chrome` in scope, so the part that knows about sessions, broadcasts and the idle window lives
 * here instead.
 *
 * The one piece of real logic in this file is {@link resolve}. A conflict is settled by making a
 * *normal local edit* — the same mutations the manager would produce if a person had typed the
 * answer — and then dropping the record. That is deliberate: it means resolution goes through the
 * same validation, the same batch atomicity and the same revision bookkeeping as everything else,
 * and the merge engine has nothing special to know about it. What the record does while it exists
 * is keep the item out of the outbound view (`outboundView`), so the other device's answer survives
 * untouched until someone chooses.
 */

import {
  broadcast,
  type ConflictSide,
  type ConflictView,
  type DriveSignInResponse,
  type DriveStateResponse,
  type MigrationResponse,
  type SyncStatusResponse,
} from '../shared/messages.js';
import type { ConflictResolution } from '../shared/messages.js';
import { readSettings } from '../storage/local.js';
import type { VaultCipher } from '../storage/repo.js';
import { ChromeSyncProvider } from '../sync/chrome-provider.js';
import { DriveAuth, hasDrivePermissions } from '../sync/drive/auth.js';
import { DriveSyncProvider } from '../sync/drive/provider.js';
import {
  clearAccessToken,
  clearDriveRecord,
  readDriveRecord,
  writeDriveRecord,
} from '../sync/drive/record.js';
import {
  canKeepBoth,
  fetchRemote,
  holdSync,
  listConflicts,
  markAdopted,
  replaceRemote,
  settleConflicts,
  status,
  syncNow,
  type ReplaceOffer,
} from '../sync/engine.js';
import { migrateProvider, type MigrationDeps } from '../sync/migration.js';
import { WriteBudget } from '../sync/rate.js';
import type { Conflict } from '../sync/merge.js';
import { Offline, type ProviderId } from '../sync/provider.js';
import { ItemNotFoundError, VaultStateError } from '../vault/errors.js';
import type { Mutation } from '../vault/model.js';
import { ROOT_ID, isBookmark, isDeleted, noteOf, tagsOf, type ItemMap, type VaultItem } from '../vault/types.js';
import { requireVault } from './items.js';
import * as session from './session.js';

/** The sync status, as the wire carries it. Answerable while locked — see `SyncStatusResponse`. */
export async function syncStatus(): Promise<SyncStatusResponse> {
  return toWire(await status());
}

/** Run the whole state machine now, and answer with where it got to. */
export async function runSyncNow(): Promise<SyncStatusResponse> {
  await session.touch();
  return toWire(await syncNow());
}

/* ------------------------------------------------------------------ Drive (Phase 10) */

/**
 * What the settings screen draws the Drive section from.
 *
 * Answerable while the vault is locked, like the sync status is and for the same reason: none of it
 * describes a bookmark. `connected` is deliberately "the provider in force *and* an account we have
 * seen", not "there is a token" — a token in `storage.session` says the browser has not been
 * restarted, which is not what anyone means by connected.
 */
export async function driveState(): Promise<DriveStateResponse> {
  const [settings, record, granted] = await Promise.all([
    readSettings(),
    readDriveRecord(),
    hasDrivePermissions(),
  ]);
  return {
    type: 'DRIVE_STATE',
    configured: new DriveAuth().configured,
    granted,
    connected: settings.providerId === 'drive',
    email: record.email,
    fileLink: record.webViewLink,
  };
}

/**
 * Connect Drive and move the vault there.
 *
 * The consent screen is opened from here — `chrome.identity` works from a worker — but the optional
 * *permission* cannot be: `chrome.permissions.request` needs a page and a user gesture, so the UI
 * has already asked before this message is sent, and this refuses rather than silently failing if
 * it did not.
 */
export async function connectDrive(replaceExisting = false): Promise<MigrationResponse> {
  const { drive: provider, chrome } = providers();
  await session.touch();
  if (!(await hasDrivePermissions())) {
    return { type: 'MIGRATION', ok: false, providerId: (await readSettings()).providerId, reason: 'auth' };
  }
  try {
    // Interactive, once, here: this is the click. Everything afterwards is non-interactive, which is
    // what keeps a background sync from putting a consent window in front of someone.
    await provider.auth.token({ interactive: true });
  } catch {
    return { type: 'MIGRATION', ok: false, providerId: (await readSettings()).providerId, reason: 'auth' };
  }
  return await migrate('drive', {
    provider: (id) => (id === 'drive' ? provider : chrome()),
    replaceExisting,
  });
}

/**
 * Sign in to Google again, and sync, with the vault staying on Drive (§13.2).
 *
 * The way back from `AUTH_REQUIRED`. Every sync asks for its token without a person on purpose, so
 * once Google stops handing one over — access withdrawn on the account page, a refresh token it
 * refused, a vault adopted on the PKCE route whose refresh token was sealed under the departed
 * vault's key — this is the one request that may put a consent screen up. The permission is the
 * page's to ask for, in the click, as it is for the connect.
 *
 * Unlocked, because a refresh token that arrives while locked is dropped and the dead end would
 * come back with the next browser start — at the press, and again once Google has answered, since
 * its window can stay up past an idle timeout; and only while Drive is in force, so a page left
 * open across a disconnect cannot take back a grant that was just handed back.
 */
export async function reauthorizeDrive(): Promise<DriveSignInResponse> {
  // Before the first `await`: the access token Google sends back may arrive after a lock (§5.5).
  const sessionWrites = session.sessionWriteGuard();
  await requireVault();
  await session.touch();
  if ((await readSettings()).providerId !== 'drive' || !(await hasDrivePermissions())) {
    return { type: 'DRIVE_SIGN_IN', ok: false, reason: 'auth' };
  }
  // The cached access token first. `token()` hands back one that is still good without asking
  // anybody, and an hour after an adoption that is exactly what is cached: the consent would never
  // run, no refresh token would be sealed, and the same dead end would be back on the hour.
  await clearAccessToken();
  try {
    await new DriveAuth({ cipher: () => cipher(), sessionWrites }).token({ interactive: true });
  } catch (error) {
    const reason = error instanceof Offline ? 'offline' : 'auth';
    return { type: 'DRIVE_SIGN_IN', ok: false, reason };
  }
  // Answering "signed in" over a refresh token that was dropped would put the dead end back behind
  // a success message. A lock and an unlock while the window was open sealed it under the open key.
  await requireVault();
  const record = await readDriveRecord();
  if (record.mode === 'web' && record.refreshToken === null) {
    return { type: 'DRIVE_SIGN_IN', ok: false, reason: 'auth' };
  }
  // Its status reaches every open page as `SYNC_CHANGED`, the error this cleared included.
  await syncNow();
  return { type: 'DRIVE_SIGN_IN', ok: true };
}

/**
 * Move back to Chrome sync, and hand the Drive grant back.
 *
 * The revoke happens **after** the migration succeeded, and only then: a failed migration must leave
 * the device syncing through Drive exactly as it was, and a device with no token would not be.
 */
export async function disconnectDrive(deleteRemote: boolean): Promise<MigrationResponse> {
  const { drive: provider, chrome } = providers();
  await session.touch();
  const result = await migrate('chrome', {
    provider: (id) => (id === 'drive' ? provider : chrome()),
    // The Drive copy stays unless asked for: it is a file in the user's own Drive, and §6.6 says so.
    clearSource: false,
  });
  if (!result.ok) return result;

  // Best-effort, and after the fact. The vault is already back in Chrome sync and verified there;
  // a revoke that fails because the network dropped must not turn a completed disconnect into a
  // failure, which would leave the user believing they are still on Drive.
  try {
    if (deleteRemote) await provider.deleteRemote();
    await provider.disconnect();
  } catch {
    /* the grant stays until Google expires it, or the user withdraws it from their account page */
  }
  await clearDriveRecord();
  await broadcast({ type: 'SYNC_CHANGED', status: await syncStatus() });
  return result;
}

/* ------------------------------------------------------------------ taking a vault out of sync */

/**
 * Remove this vault's copy from whichever backend it syncs through.
 *
 * Destroying the vault. "Destroy my vault" that erased the local copy and left the encrypted one in
 * `storage.sync` is the bug this exists to fix, and it was not a cosmetic one: the profile came back
 * offering to *adopt* the vault it had just been told to destroy, and a freshly created replacement
 * — same password typed again, but a new random DEK, because that is what "new vault" means — could
 * never open those bytes. The result was a permanent `VAULT_MISMATCH` with no way out of it, on the
 * one code path whose entire promise is that afterwards there is nothing left. Taking the sync area
 * over ({@link replaceRemoteVault}) is the engine's to do, which judges the copy before it removes
 * anything.
 *
 * Never throws. It is best-effort by nature — Drive may be offline, the grant may have been
 * withdrawn from Google's account page — and a destroy that refused to proceed because a network
 * request failed would be a destroy that cannot be completed on a train. The boolean is reported so
 * the screen can say which of the two things happened rather than claiming both.
 */
async function removeRemoteVault(): Promise<boolean> {
  const { drive: provider, chrome } = providers();
  const { providerId } = await readSettings();
  try {
    if (providerId === 'drive') {
      await provider.init();
      await provider.deleteRemote();
      await provider.disconnect();
      await clearDriveRecord();
      return true;
    }
    // `storage.sync` has no "stop using it but leave the copy behind": the keys *are* the copy, and
    // the Chrome provider's `disconnect()` is documented as deliberately destructive for exactly
    // this reason (§6.6).
    await chrome().disconnect();
    return true;
  } catch {
    return false;
  }
}

/**
 * The synced copy, as part of destroying the vault.
 *
 * Called **before** the local erase, and it has to be: on Drive the file ids and the sealed refresh
 * token live in `storage.local` under `vm.drive`, which `clearVault()` removes along with everything
 * else — so a Drive vault destroyed the other way round would leave an orphaned folder in the user's
 * Drive that nothing in the extension could still find.
 */
export async function destroyRemoteVault(): Promise<boolean> {
  return await removeRemoteVault();
}

/**
 * Replace whatever is in the sync area with this vault.
 *
 * The way out of `VAULT_MISMATCH`. Two vaults sharing one sync area cannot be merged — they are
 * different keys, and §6.5 has nothing to say about it — so the only answers are "one of them goes"
 * and "one of them moves to a different backend". Until now the UI stated the problem and offered
 * neither: the toolbar's status *is* a Sync-now button, so the only thing to click retried the merge
 * that cannot work and appeared to do nothing at all. And the way out of a copy of this vault that
 * has stayed unfinished or unreadable for a day, which nothing else will ever finish (§6.3).
 *
 * Deliberately not offered as a repair the engine performs on its own. It discards another vault's
 * only synced copy, or whatever an unfinished upload carried, and on a second computer either may
 * be what somebody still wants. The engine judges the copy again before it removes anything, and
 * answers with that judgement when it is not the one `offer` names (`replaceRemote`).
 */
export async function replaceRemoteVault(offer: ReplaceOffer): Promise<SyncStatusResponse> {
  // Unlocked, or there is no vault to put there. Throws `VaultLockedError`, which the wire turns
  // into `VAULT_LOCKED` — the same answer every other vault operation gives.
  await requireVault();
  await session.touch();
  return toWire(await replaceRemote(offer));
}

/**
 * The other answer to the same question: keep the vault that is in the sync area, not this one.
 *
 * {@link replaceRemoteVault} settles "two vaults, one sync area" by discarding the remote. This
 * settles it by discarding the local, which is the right way round in the two situations that
 * actually produce a mismatch in the field:
 *
 * - **A profile that lost its vault.** A new extension id, a reinstall, a cleared profile: the
 *   synced copy is untouched, but `storage.local` is empty, so a vault created with the same
 *   password again gets a *new random DEK* and cannot open a byte of it. Retrying the merge can
 *   never work, and the copy on the other side is the one with the bookmarks in it.
 * - **A second computer joining through Drive.** Adoption from an empty profile only ever covered
 *   the backend in `vm.settings`, which is `chrome` until a migration succeeds — and the migration
 *   is exactly what a mismatch refuses. So this is also the door that was missing.
 *
 * `from` is passed rather than read, because the refused migration left `providerId` on the backend
 * being *left*: a Drive connection that was turned down still has an authorized Drive behind it and
 * a vault waiting in it, and that is the one being asked for.
 *
 * The Drive record is read before the adoption and written back after it, minus the refresh token.
 * The ids in it — which folder, which file — describe where the ciphertext is kept and are still
 * true of the adopted vault; `clearVault()` takes them because they live under `vm.`, and losing
 * them would leave the provider to find its own folder again by name. The token cannot come with
 * them: it is sealed under the *old* vault's `k_items` (§13.2) and is so much noise now. A profile
 * on the PKCE route therefore signs in once more: the status line says so once the access token
 * cached for the hour runs out, and {@link reauthorizeDrive} is the button that does it.
 */
export async function adoptRemoteVault(
  password: string,
  from: ProviderId,
): Promise<SyncStatusResponse> {
  // Unlocked first, and that is a gate rather than plumbing: this erases the vault that is on this
  // profile, so it must not be reachable by somebody who does not hold *its* master password.
  // Destroying a vault is refused while locked for exactly the same reason. A profile with no vault
  // at all never arrives here — joining from empty is `session.unlock`, which asks for one password
  // and erases nothing.
  await requireVault();
  await session.touch();

  const remote = await fetchRemote(from);
  if (remote === null) {
    throw new VaultStateError('There is no vault in that sync area to join.');
  }

  // The engine is the adoption's until the base is recorded (§6.5.1): a sync of the vault being
  // replaced finishes before anything is erased, and none starts on either vault meanwhile.
  await holdSync(async () => {
    const drive = await readDriveRecord();
    await session.adoptRemoteVault(remote.vault, password, from);
    if (from === 'drive') await writeDriveRecord({ ...drive, refreshToken: null });

    // The merge base, for the same reason the empty-profile adoption records one: without it the
    // next sync reads every item as a local add and pushes the whole vault back where it came from.
    const repo = await requireVault();
    await markAdopted(repo, repo.items(), remote.stamp, remote.vault.header);
  });

  // Every open page is now showing another vault's bookmarks. `VAULT_CHANGED` is what makes the
  // manager reload its list, and `settingsArrived` is the same call a merge makes when preferences
  // cross — the adopted vault brought its theme and its idle window with it, and the second of
  // those has an alarm behind it.
  await broadcast({ type: 'VAULT_CHANGED' });
  await session.settingsArrived();

  // A run rather than a status read, and for a reason the tests found: `lastError` is remembered
  // until the next attempt clears it, so a screen asked for the status here would still be showing
  // `VAULT_MISMATCH` — the very thing that has just been settled — until something else happened to
  // sync. The run itself has nothing to do (the base was recorded a few lines up) and says so.
  const current = toWire(await syncNow());
  await broadcast({ type: 'SYNC_CHANGED', status: current });
  return current;
}

async function migrate(
  target: 'chrome' | 'drive',
  deps: Pick<MigrationDeps, 'provider' | 'clearSource' | 'replaceExisting'>,
): Promise<MigrationResponse> {
  const result = await migrateProvider(target, {
    ...deps,
    repository: () => session.currentRepository(),
    // `migrateProvider` has always reported where it had got to, and until Phase 12 nothing was
    // listening: settings said "Asking Google for permission…" for the whole run, including the
    // upload of an entire vault. One `await` would serialise the migration behind a message send
    // to pages that may not exist, so these are fired and dropped — a progress line is the one
    // thing that must never be able to hold up the work it is describing.
    onPhase: (phase) => void broadcast({ type: 'MIGRATION_PROGRESS', phase }),
    // A vault found in the target is merged in, and what it brought is now on this computer.
    onVaultChanged: () => broadcast({ type: 'VAULT_CHANGED' }),
  });
  // The provider changed under every open page: the status line, the quota bar and the whole Drive
  // section are drawn from it.
  await broadcast({ type: 'SYNC_CHANGED', status: await syncStatus() });
  return {
    type: 'MIGRATION',
    ok: result.ok,
    providerId: result.providerId,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.fits === undefined ? {} : { fits: result.fits }),
    ...(result.items === undefined ? {} : { items: result.items }),
    ...(result.joined === undefined ? {} : { joined: result.joined }),
    ...(result.merged === undefined ? {} : { merged: result.merged }),
  };
}

/**
 * The two providers for one piece of work, with the session's lock check as it began (§5.5): a lock
 * landing in a migration or a removal must not find a Drive token or the write budget put back into
 * the area it emptied. Taken before the work's first `await`.
 */
function providers(): { readonly drive: DriveSyncProvider; readonly chrome: () => ChromeSyncProvider } {
  const sessionWrites = session.sessionWriteGuard();
  return {
    drive: new DriveSyncProvider({ cipher: () => cipher(), sessionWrites }),
    chrome: () => new ChromeSyncProvider({ budget: new WriteBudget({ sessionWrites }) }),
  };
}

/** The unlocked vault's cipher, or `null`. Never throws — the Drive path runs while locked too. */
async function cipher(): Promise<VaultCipher | null> {
  try {
    return (await session.currentRepository())?.cipher() ?? null;
  } catch {
    return null;
  }
}

function toWire(current: Awaited<ReturnType<typeof status>>): SyncStatusResponse {
  return { type: 'SYNC_STATUS', ...current };
}

/* ------------------------------------------------------------------ conflicts */

export async function conflicts(): Promise<ConflictView[]> {
  const repo = await requireVault();
  await session.touch();
  const items = repo.items();
  return (await listConflicts(repo)).map((conflict) => view(conflict, items));
}

/**
 * This device's side is what the vault holds now, which is what "keep mine" keeps; the record's own
 * copy dates from the last merge. Where the vault holds none (§6.5) it is shown as deleted, and
 * keeping both is not offered, as for any deletion.
 */
function view(conflict: Conflict, items: ItemMap): ConflictView {
  const mine = items.get(conflict.id) ?? { ...conflict.mine, deleted: true };
  return {
    id: conflict.id,
    kind: conflict.kind,
    fields: conflict.fields,
    mine: side(mine, items),
    theirs: side(conflict.theirs, items),
    canKeepBoth: canKeepBoth(conflict) && !isDeleted(mine),
    detectedAt: conflict.detectedAt,
  };
}

/**
 * One side, flattened for display.
 *
 * The parent is sent as a *title* rather than an id: "moved to Reading" is a sentence someone can
 * act on and a UUID is not, and the receiving page has no way to resolve one into the other for a
 * folder that only exists on the other device.
 */
function side(item: VaultItem, items: ItemMap): ConflictSide {
  const parent = item.parentId === ROOT_ID ? undefined : items.get(item.parentId);
  return {
    title: item.title,
    ...(isBookmark(item) ? { url: item.url } : {}),
    note: noteOf(item),
    tags: tagsOf(item),
    folder: parent?.title ?? '',
    deleted: isDeleted(item),
    updatedAt: item.updatedAt,
  };
}

/**
 * Settle conflicts, and push the answer.
 *
 * `force` on the sync afterwards, because "keep mine" changes no bookmark: the item already holds
 * this device's version and the only thing that moved is the record that was holding it back from
 * being pushed. Without it the engine would look at an unchanged `vaultRev`, conclude there was
 * nothing to send, and leave the resolution sitting on one device.
 *
 * The answer is written with the engine held ({@link settleConflicts}), and the sync is asked for
 * only after: from inside the hold it would wait for the hold, which is waiting for it.
 */
export async function resolve(
  ids: readonly string[],
  resolution: ConflictResolution,
): Promise<number> {
  const repo = await requireVault();
  const settled = await settleConflicts(repo, ids, (conflict, items) =>
    resolutionMutations(conflict, resolution, items),
  );
  if (settled === 0) throw new ItemNotFoundError(ids[0] ?? '');

  await session.touch();
  await broadcast({ type: 'VAULT_CHANGED' });
  await syncNow({ force: true });
  return settled;
}

/**
 * What settling one conflict does to the local vault.
 *
 * - **mine** — nothing. The item already is this device's version; dropping the record is the
 *   whole change, and it is what lets the next push carry it.
 * - **theirs** — become the other version, including its deletion and its folder. Worked out against
 *   what the vault holds now, not the record's copy of this side: the item may have been deleted
 *   here since, or be gone from the vault altogether, and so may that folder (§6.5). One mutation
 *   that does not fit refuses the whole batch, every other conflict's answer included.
 * - **both** — keep this device's, and add the other one beside it under a fresh id with a
 *   "(conflicted copy)" title. The only answer that discards nothing, and the reason it is offered
 *   at all.
 *
 * The awkward case is an id that is a bookmark on one device and a folder on the other, which only
 * an import that reused an id can produce. There is no patch that turns one into the other, so
 * "keep theirs" deletes this device's item and adds theirs as a new one — the id is lost, which is
 * the lesser of the two losses available.
 */
function resolutionMutations(
  conflict: Conflict,
  resolution: ConflictResolution,
  items: ItemMap,
): Mutation[] {
  const { id, theirs } = conflict;
  if (resolution === 'mine') return [];

  if (resolution === 'both') {
    return canKeepBoth(conflict) ? [{ kind: 'add', input: copyOf(theirs) }] : [];
  }

  const mine = items.get(id);
  if (isDeleted(theirs)) return mine === undefined ? [] : [{ kind: 'delete', id }];
  if (mine === undefined) return putBack(theirs, items);
  if (mine.type !== theirs.type) {
    return [{ kind: 'delete', id }, { kind: 'add', input: copyOf(theirs) }];
  }

  const mutations: Mutation[] = [];
  if (isDeleted(mine)) mutations.push({ kind: 'restore', id });
  mutations.push({
    kind: 'update',
    id,
    patch: {
      title: theirs.title,
      ...(isBookmark(theirs) ? { url: theirs.url } : {}),
      ...(isBookmark(theirs)
        ? { note: theirs.note ?? null, tags: theirs.tags === undefined ? null : [...theirs.tags] }
        : {}),
    },
  });
  if (mine.parentId !== theirs.parentId && holdsFolder(items, theirs.parentId)) {
    mutations.push({ kind: 'move', id, parentId: theirs.parentId });
  }
  return mutations;
}

/** Whether an item can be put under `id` here: the top level, or a folder the vault holds live. */
function holdsFolder(items: ItemMap, id: string): boolean {
  const folder = items.get(id);
  return id === ROOT_ID || (folder?.type === 'folder' && !isDeleted(folder));
}

/**
 * The other version, into a vault that holds nothing under its id.
 *
 * Under that id and with its own title: it is the other device's bookmark, and a copy under a fresh
 * id would delete that one there and leave this in its place. With its preview, which no other copy
 * holds.
 */
function putBack(theirs: VaultItem, items: ItemMap): Mutation[] {
  const { id, title } = theirs;
  const parentId = holdsFolder(items, theirs.parentId) ? theirs.parentId : ROOT_ID;
  const mutations: Mutation[] = [
    { kind: 'add', input: { ...copyOf(theirs), id, title, parentId } },
  ];
  if (isBookmark(theirs)) {
    const patch = { og: theirs.og ?? null, thumb: theirs.thumb ?? null };
    mutations.push({ kind: 'update', id, patch });
  }
  return mutations;
}

/**
 * The other version as a new item.
 *
 * `parentId` is deliberately **not** carried over: the folder it names may be one this device has
 * never heard of, and an add into an unknown parent rejects the whole batch. The copy lands at the
 * top level, where it is visible and can be filed.
 */
function copyOf(item: VaultItem): Extract<Mutation, { kind: 'add' }>['input'] {
  const title = `${item.title} ${chrome.i18n.getMessage('conflictCopySuffix')}`.trim();
  if (!isBookmark(item)) return { type: 'folder', title };
  return {
    type: 'bookmark',
    url: item.url,
    title,
    ...(item.note === undefined ? {} : { note: item.note }),
    ...(item.tags === undefined ? {} : { tags: [...item.tags] }),
  };
}
