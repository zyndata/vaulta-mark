/**
 * Moving a vault between backends (ARCHITECTURE §6.6, D24).
 *
 * The whole design of this module comes from one sentence in the spec: **if verification fails, the
 * original provider stays active and nothing is flipped.** So the order is upload, verify, *then*
 * flip — and the flip is a single settings write that either happened or did not. A migration that
 * fails leaves a device syncing exactly where it was syncing before, with an extra copy of the vault
 * sitting in a backend it is not using. That is the safe way to be wrong.
 *
 * Three things worth reading twice:
 *
 * - **Verification re-reads.** `peek()` has to report the revision we pushed, and `pullLight()` has
 *   to decrypt back to the *same item set*. Not "the push returned 200" — a backend that accepted
 *   bytes it will not give back is exactly the failure this step exists to catch, and it is the one
 *   nobody would notice until the other device stopped seeing changes.
 * - **Drive → Chrome can be refused.** The Chrome tier is a hard 100 KB, and a vault that grew on
 *   Drive may simply not fit. Refusing with a number ("about 600 bookmarks fit; you have 2,400") is
 *   the only useful answer; migrating 600 of them is not a thing anyone wants.
 * - **A vault that is already there is adopted, not overwritten.** Connecting Drive to a folder that
 *   already holds a vault is the normal case for a second computer, and uploading over it would
 *   destroy whatever the first one had. If it opens under this vault's key it is *merged*, by the
 *   engine's own merge, written here and pushed there before anything is verified or flipped — and
 *   what is verified is the merge. If it does not open, the two are different vaults and the
 *   migration is refused rather than resolved.
 */

import { CorruptVaultError } from '../crypto/errors.js';
import {
  clearBase,
  clearPushStarted,
  clearWaitingOn,
  readBaseMeta,
  readPastSalts,
  readPushStarted,
  readSettings,
  writePushStarted,
  writeSettings,
  type PushStarted,
} from '../storage/local.js';
import type { VaultRepository } from '../storage/repo.js';
import { BLOCK_RATIO, SYNC_QUOTA_BYTES, projectSyncUsage } from '../storage/quota.js';
import type { SyncedSettings } from '../vault/settings-sync.js';
import { isDeleted, type EncryptedVault, type ItemMap, type VaultHeader } from '../vault/types.js';
import { loadConflicts, saveBase } from './base.js';
import { ChromeSyncProvider } from './chrome-provider.js';
import { DriveSyncProvider } from './drive/provider.js';
import { holdSync, mergeRemote, planMerge } from './engine.js';
import { sameItems } from './merge.js';
import {
  AuthRequired,
  CorruptRemote,
  Offline,
  RemoteUnfinished,
  type ProviderId,
  type RemoteStamp,
  type SyncProvider,
} from './provider.js';

/** Where a migration got to. Reported as it goes, so a slow upload is not a frozen screen. */
export type MigrationPhase =
  | 'authorizing'
  | 'uploading'
  | 'verifying'
  | 'switching'
  | 'cleaning'
  | 'done';

/** Why a migration did not happen. Each one is something the UI can say a useful sentence about. */
export type MigrationFailure =
  /** The vault is locked; there is nothing to move and no key to move it with. */
  | 'locked'
  /** Drive would not authorize: the consent screen was closed, or there is no OAuth client. */
  | 'auth'
  | 'offline'
  /** The vault does not fit in `chrome.storage.sync`. {@link MigrationResult.fits} says roughly how much would. */
  | 'too-large'
  /** The target already holds a *different* vault. Neither is damaged; they cannot be merged. */
  | 'mismatch'
  /**
   * The target holds this vault, torn by a push another computer has not finished (§6.3). Neither
   * merged nor written over: tried again, it is complete. Chrome sync only.
   */
  | 'unfinished'
  /**
   * The copy in the target cannot be read: a Drive file that does not decode or does not open, or a
   * header that cannot be read on either backend — what the engine reports as `CORRUPT_REMOTE`
   * (§6.3). Neither merged nor written over, and no answer to it is offered here (§6.6).
   */
  | 'unreadable'
  /** The copy did not read back as what was sent. Nothing was flipped. */
  | 'verify'
  | 'unknown';

export interface MigrationResult {
  readonly ok: boolean;
  /** The provider in force **after** the attempt — unchanged from before, when `ok` is false. */
  readonly providerId: ProviderId;
  readonly reason?: MigrationFailure;
  /** How many bookmarks the Chrome tier would hold, when the answer is `too-large`. */
  readonly fits?: number;
  /** How many the vault has, for the same message. */
  readonly items?: number;
  /**
   * `too-large` only: what did not fit is this vault joined with the one already in Chrome sync,
   * and {@link items} counts the two together.
   */
  readonly joined?: boolean;
  /**
   * Failures only: the vault found in the target was merged into this one before the migration
   * stopped, and the merge stays. Whatever says the migration failed must not also say nothing
   * changed.
   */
  readonly merged?: boolean;
}

export interface MigrationDeps {
  readonly repository: () => Promise<VaultRepository | null>;
  /** Injected in tests; the real ones are built here so the caller need not know how. */
  readonly provider?: (id: ProviderId) => SyncProvider;
  readonly onPhase?: (phase: MigrationPhase) => void;
  /**
   * Told when adopting the vault found in the target changed the local item set, so open pages
   * reload. Told when it happens rather than at the end: the merge stays written here even if the
   * migration goes on to fail.
   */
  readonly onVaultChanged?: () => void | Promise<void>;
  readonly now?: () => number;
  /**
   * Take the vault out of the backend being left.
   *
   * Defaults to **true for Chrome → Drive** and false the other way, and §6.6 is explicit about
   * why the two differ: `storage.sync` is a shared area, and a copy left behind there is a second
   * system of record that other devices keep pulling. A Drive file is a file in the user's own
   * Drive, and deleting it is not ours to do by default.
   */
  readonly clearSource?: boolean;
  /**
   * Delete a *different* vault found in the target and put this one there, instead of refusing.
   *
   * Default false, and the default is the important half: a vault already in the target is normally
   * this same vault, put there by another computer, and adopting it is what makes a second device
   * work at all. This is only ever true because someone was shown `'mismatch'` and chose to take the
   * folder over, which discards the other vault's only synced copy.
   */
  readonly replaceExisting?: boolean;
}

/**
 * Move to `target`, or explain why not.
 *
 * Never throws. Every failure is a {@link MigrationFailure} the UI turns into a sentence, because
 * every one of them is something the person in front of the screen has to decide what to do about.
 */
export async function migrateProvider(
  target: ProviderId,
  deps: MigrationDeps,
): Promise<MigrationResult> {
  // With the engine held, from where the provider in force is read to the flip: an adoption writes
  // the vault and its conflicts as a sync does, and a sync beside it would write over them.
  return await holdSync(async () => {
    const started = await readPushStarted();
    let moved = false;
    try {
      const result = await move(target, deps);
      moved = result.ok;
      return result;
    } finally {
      if (!moved) await putBack(started);
    }
  });
}

/**
 * Put back the record of a push this computer has not seen land, as the move found it (§6.3, §6.6).
 *
 * There is one record, and the move's push into the target writes it before its first byte and
 * clears it once it has landed, as every push does. A move that does not happen leaves the backend
 * it found in force, and the record is that backend's: a push cut short there is this computer's to
 * finish, and only an exact match tells it so. Left as the move's own, or as none, it told this
 * computer nothing, and it waited on its own push like every other.
 */
async function putBack(started: PushStarted | null): Promise<void> {
  try {
    const left = await readPushStarted();
    if (JSON.stringify(left) === JSON.stringify(started)) return;
    if (started === null) await clearPushStarted();
    else await writePushStarted(started);
  } catch {
    // Nothing more to try: the record stays what the move left, as it did before this existed.
  }
}

async function move(target: ProviderId, deps: MigrationDeps): Promise<MigrationResult> {
  const settings = await readSettings();
  const from = settings.providerId;
  const repo = await deps.repository();
  if (repo === null) return { ok: false, providerId: from, reason: 'locked' };

  const to = providerFor(target, deps);
  const items = repo.items();
  // Set once an adoption has written what it found here, and every failure after that says so.
  const adoption: Adoption = { merged: false };
  const failed = (reason: MigrationFailure): MigrationResult => ({
    ok: false,
    providerId: from,
    reason,
    ...(adoption.merged ? { merged: true } : {}),
  });

  try {
    await repo.flush();

    if (target === 'chrome') {
      const room = await fitsInChromeSync(repo, items);
      if (!room.fits) return { ok: false, providerId: from, ...tooLarge(room, false) };
    }

    deps.onPhase?.('authorizing');
    await to.init();

    deps.onPhase?.('uploading');
    const placed = await placeVault(repo, to, items, deps, adoption);
    if ('reason' in placed) return { ok: false, providerId: from, ...placed };

    deps.onPhase?.('verifying');
    if (!(await verify(repo, to, placed))) return failed('verify');

    // Everything above this line is reversible by doing nothing. An adopted vault's merge is no
    // exception: it is more of the same vault, and it travels through the backend still in force if
    // the flip never happens. Everything below it is the flip.
    deps.onPhase?.('switching');
    await writeSettings({ ...(await readSettings()), providerId: target });
    await clearBase();
    // How long a copy in the backend being left has been waited on is a fact about that backend
    // (§6.3), and the next verdict here starts its own.
    await clearWaitingOn();
    await saveBase(repo.cipher(), placed.items, {
      lastSyncedRev: placed.vaultRev,
      providerId: target,
      syncedAt: now(deps),
      remoteHash: placed.remoteHash,
      kdfSalt: placed.kdfSalt,
    });

    const clearSource = deps.clearSource ?? target === 'drive';
    if (clearSource && from !== target) {
      deps.onPhase?.('cleaning');
      // Best-effort: the vault is already safely in the new backend and verified there, so failing
      // to tidy the old one must not undo a migration that worked.
      try {
        await providerFor(from, deps).disconnect();
      } catch {
        /* the old copy stays; harmless, and the user can clear it from settings */
      }
    }

    deps.onPhase?.('done');
    return { ok: true, providerId: target };
  } catch (error) {
    return failed(failureOf(error));
  }
}

/** What the target holds once the vault is there: the base the flip records. */
interface Placed {
  readonly items: ItemMap;
  readonly vaultRev: number;
  readonly remoteHash: string;
  readonly kdfSalt: string;
}

/** Whether an adoption has changed this vault yet: see {@link MigrationResult.merged}. */
interface Adoption {
  merged: boolean;
}

/** A target left as it was found, and why, in the result's own terms. */
type Refused = Pick<MigrationResult, 'fits' | 'items' | 'joined'> & {
  readonly reason: MigrationFailure;
};

function tooLarge(room: ChromeSyncRoom, joined: boolean): Refused {
  return {
    reason: 'too-large',
    fits: room.capacity,
    items: room.bookmarks,
    ...(joined ? { joined } : {}),
  };
}

/**
 * Put the vault in the target backend, or adopt what is already there.
 *
 * `'mismatch'` rather than an exception because it is not an error in the mechanism: it means the
 * target holds a vault this key cannot open, which is a situation with legitimate answers on both
 * sides — keep this vault and take the folder over, or keep that one and join it — and none of them
 * is ours to choose. Note it is *not* evidence of a different password: a vault created a second
 * time with the same one has a new random DEK and is just as unreadable, which is precisely the case
 * a profile that lost its `storage.local` lands in.
 *
 * `replaceExisting` is that first answer, and it can only arrive from someone who was told. The
 * deletion is what makes the push that follows work: `pushLight` compares against what was found,
 * and a stamp for a vault that is no longer there would fail its own precondition.
 *
 * A target in which anything opens under this vault's key is not another vault, whatever else in it
 * fails: it is this one, torn — the judgement the engine makes (§6.3), and it has to be made the same
 * way here, and said in the same terms. Called a mismatch, it was offered with the two answers to one
 * beside it, and the first deleted a copy holding another computer's push. Neither those answers nor
 * a merge apply, and `replaceExisting` does not change that: on Chrome sync it is `'unfinished'`, and
 * so is a pull that cannot be read because a part is not there yet; a Drive file has no middle to be
 * caught in, and one that does not decode or does not open is `'unreadable'`, as is a header neither
 * backend can read. A pull that could not be read used to fall through to `'unknown'`, "that did
 * not work". A Chrome-sync pull missing a part is judged as the engine judges it: a mismatch like
 * any other only when what of it can be read says it is another vault's, and `'unfinished'`
 * otherwise. Judged on nothing in it being this vault's, a move with `replaceExisting` deleted this
 * vault's own unfinished push from a vault with something in every bucket.
 */
async function placeVault(
  repo: VaultRepository,
  to: SyncProvider,
  items: ItemMap,
  deps: MigrationDeps,
  adoption: Adoption,
): Promise<Placed | Refused> {
  const torn: Refused = { reason: to.id === 'drive' ? 'unreadable' : 'unfinished' };
  // Read before the pull, and the only stamp anything here pushes against: a device writing in the
  // gap is refused rather than overwritten (§6.3).
  const peeked = await readable(() => to.peek(), { reason: 'unreadable' });
  if ('reason' in peeked) return peeked;
  let expect = peeked.read;
  if (expect !== null) {
    let pulled: EncryptedVault | null = null;
    try {
      pulled = await to.pullLight();
    } catch (error) {
      if (!(error instanceof CorruptRemote)) throw error;
      // A pull missing a part is another vault's push, cut short after it shrank a bucket, only when
      // what of it could be read says so — as the engine judges it. Nothing recognisable in it is
      // also this vault's own push over every bucket, cut short, which nothing may delete.
      if (error.readable === null || !(await repo.disowns(error.readable))) return torn;
      const refused = await anotherVault(to, deps);
      if (refused !== null) return refused;
      expect = null;
    }
    if (pulled !== null) {
      let found: { items: ItemMap; settings: SyncedSettings } | null = null;
      try {
        found = await repo.openVault(pulled);
      } catch (error) {
        if (!(error instanceof CorruptVaultError)) throw error;
        if (await repo.recognises(pulled)) return torn;
        const refused = await anotherVault(to, deps);
        if (refused !== null) return refused;
        expect = null;
      }
      if (found !== null) {
        return await adopt(repo, to, pulled.header, found, expect, deps, adoption);
      }
    }
  }
  const vaultRev = repo.header().vaultRev;
  const vault = await repo.sealSnapshot(items, vaultRev);
  const stamp = await to.pushLight(vault, expect);
  return { items, vaultRev, remoteHash: stamp.contentHash, kdfSalt: vault.header.kdf.salt };
}

/**
 * Another vault's copy in the target: left alone and reported, or cleared away when the person was
 * told and chose to take the target over. `null` once it has been cleared.
 */
async function anotherVault(to: SyncProvider, deps: MigrationDeps): Promise<Refused | null> {
  if (deps.replaceExisting !== true) return { reason: 'mismatch' };
  // "Clear the target", spelled the way each backend spells it: Drive keeps its files through a
  // disconnect and deletes them on request, `storage.sync` has only the destructive one.
  if (to.deleteRemote === undefined) await to.disconnect();
  else await to.deleteRemote();
  return null;
}

/** A read of the target, or — when what is there cannot be read — the refusal that says so. */
async function readable<T>(
  read: () => Promise<T>,
  refused: Refused,
): Promise<{ readonly read: T } | Refused> {
  try {
    return { read: await read() };
  } catch (error) {
    if (error instanceof CorruptRemote) return refused;
    throw error;
  }
}

/**
 * Join the vault found in the target by merging it into this one, and push the merge there.
 *
 * This used to push this device's items over it instead, and every check passed: the stamp was
 * current, the read-back matched what was sent, and the base recorded at the flip described that
 * push. The first computer's next sync then measured it against *its* base, read everything missing
 * from it as purged and everything older in it as this device's edit — and what it had added and
 * changed since moving was gone from both computers, with no conflict and no error.
 *
 * The base is the question, and `vm.base` is the wrong answer: it describes the backend being left,
 * which holds whatever this device pushed there after the first computer had gone, none of it ever
 * seen by the target. Measured against it, this device's own adds read as purged there and its own
 * edits as the target putting the old value back. Nothing here records where the two last agreed,
 * so the merge is a first sync (§6.4): what one side alone has is kept, and what both have and
 * disagree about is asked about.
 *
 * That holds for a copy this device was the last to write, too, though its `deviceId` on the header
 * makes it look like an ancestor. What a device pushes is the outbound view, with the other side of
 * every conflict it is holding back in place of its own, so that copy is an ancestor of this vault
 * only together with those records — and a record can be gone by the time the device comes back,
 * settled against another backend whose copy happened to agree with it. Measured against the copy,
 * this device's side then reads as an edit made since, and it replaces the other computer's edit
 * everywhere without anyone having been asked.
 *
 * Into Chrome sync, what is measured against the quota is the merge, before any of it is written:
 * this vault on its own can fit and the two together not, and Chrome refusing the push only after
 * the merge had been written here answered "that did not work" instead of how much would fit.
 *
 * Once the merge is written here it stays, whatever happens to the push, the read-back and the
 * flip. Open pages are told then rather than after the push, which a failure skipped, and so is
 * the result: settings used to report such a failure as "nothing was changed".
 */
async function adopt(
  repo: VaultRepository,
  to: SyncProvider,
  header: VaultHeader,
  found: { readonly items: ItemMap; readonly settings: SyncedSettings },
  expect: RemoteStamp | null,
  deps: MigrationDeps,
  adoption: Adoption,
): Promise<Placed | Refused> {
  const pending = await loadConflicts(repo.cipher());
  if (to.id === 'chrome') {
    const plan = planMerge(repo, null, header, found, pending);
    const room = await fitsInChromeSync(repo, plan.outbound, plan.settings);
    if (!room.fits) return tooLarge(room, true);
  }
  const asked = new Set(pending.map((conflict) => conflict.id));
  const settled = await mergeRemote(
    repo,
    to,
    null,
    await sharedWrapping(header),
    header,
    found,
    pending,
    expect,
    async (plan) => {
      // New bookmarks, or a new question about one: either is something on screen that was not.
      const fresh = plan.conflicts.some((conflict) => !asked.has(conflict.id));
      if (plan.changed || fresh) adoption.merged = true;
      if (plan.changed) await deps.onVaultChanged?.();
    },
  );
  return {
    items: settled.outbound,
    vaultRev: settled.vaultRev,
    remoteHash: settled.remoteHash,
    kdfSalt: settled.kdfSalt,
  };
}

/**
 * The wrapping of the key this computer and the copy last had in common: what an adoption's merge
 * measures a password change against (`wrapSide`). Not null like the item base — every wrapping
 * draws a fresh salt, so for this one thing there is an ancestor to name.
 *
 * The copy's own, when this computer has held it and replaced it since: the copy then holds a
 * wrapping older than this computer's, whichever backend it is in and whoever wrote it last, and a
 * password changed here is kept whether it was synced elsewhere or not. Otherwise the salt recorded
 * against the backend being left, which still tells a password changed here and not yet synced from
 * a copy holding the one that backend had. A copy holding a wrapping this computer has never had is
 * another computer's change, and its wrapping stands.
 *
 * The recorded salt alone used to be the answer, and it describes the wrong backend. A change synced
 * where this computer was is in it, so a copy in the other backend still holding the wrapping from
 * before read as a password changed there since: the move took the old wrapping and pushed it, and
 * the old password opened the vault again while the new one was refused. One computer was enough —
 * the Drive file a move to Chrome sync leaves behind by default.
 */
async function sharedWrapping(found: VaultHeader): Promise<string | null> {
  if ((await readPastSalts()).includes(found.kdf.salt)) return found.kdf.salt;
  return (await readBaseMeta())?.kdfSalt ?? null;
}

/**
 * Read it back, and check it is what was placed there.
 *
 * The item comparison is `sameItems`, the same one the engine uses to decide whether two sides
 * agree — so "verified" here means exactly what "nothing to push" means there. After an adoption,
 * what was placed is the merge with every held conflict's other side, not this device's items.
 */
async function verify(repo: VaultRepository, to: SyncProvider, placed: Placed): Promise<boolean> {
  const stamp = await to.peek();
  if (stamp?.vaultRev !== placed.vaultRev) return false;
  const pulled = await to.pullLight();
  if (pulled === null) return false;
  try {
    return sameItems(await repo.openEncrypted(pulled), placed.items);
  } catch {
    return false;
  }
}

export interface ChromeSyncRoom {
  readonly fits: boolean;
  /** About how many bookmarks of this vault's own average size would fit. */
  readonly capacity: number;
  readonly bookmarks: number;
}

/**
 * Would this item set fit in `chrome.storage.sync`?
 *
 * Measured against the same 95 % ratio the quota bar turns red at, on the items sealed exactly as a
 * push seals them. It used to be an estimate — the plaintext, a third of it for compression — and
 * the guess was wrong both ways: notes that compress well were refused when they would have fitted,
 * and notes that do not were let through to a push Chrome's quota refused, which reached the user as
 * "that did not work". A migration happens once, and sealing the vault one extra time to answer
 * exactly costs less than either. Rebuilt from the items rather than read off the header, because
 * `BucketMeta.parts` counts provider items and means nothing about a vault that lived on Drive.
 *
 * The capacity is the honest one: the average cost of *this vault's own* items, not a figure from
 * the documentation. A vault of 2,000 bookmarks with long notes and one of 2,000 bare URLs do not
 * have the same answer.
 */
export async function fitsInChromeSync(
  repo: VaultRepository,
  items: ItemMap,
  settings?: SyncedSettings,
): Promise<ChromeSyncRoom> {
  const sealed = await repo.sealSnapshot(items, undefined, settings);
  const sizes = new Map<number, number>();
  for (const [index, bytes] of sealed.buckets) sizes.set(index, bytes.byteLength);
  const projected = projectSyncUsage(sealed.header, sizes, SYNC_QUOTA_BYTES);
  const bookmarks = [...items.values()].filter((item) => !isDeleted(item)).length;
  const usable = SYNC_QUOTA_BYTES * BLOCK_RATIO;
  const perItem = bookmarks === 0 ? 0 : projected.totalBytes / bookmarks;
  return {
    fits: projected.totalBytes <= usable,
    capacity: perItem === 0 ? bookmarks : Math.floor(usable / perItem),
    bookmarks,
  };
}

function failureOf(error: unknown): MigrationFailure {
  if (error instanceof AuthRequired) return 'auth';
  if (error instanceof Offline) return 'offline';
  // An adoption's push, refused by the provider's own check on what it leaves in place (§6.3).
  if (error instanceof RemoteUnfinished) return 'unfinished';
  return 'unknown';
}

function providerFor(id: ProviderId, deps: MigrationDeps): SyncProvider {
  const custom = deps.provider;
  if (custom !== undefined) return custom(id);
  return id === 'drive'
    ? new DriveSyncProvider({
        cipher: async () => (await deps.repository())?.cipher() ?? null,
      })
    : new ChromeSyncProvider();
}

function now(deps: MigrationDeps): number {
  return (deps.now ?? Date.now)();
}
