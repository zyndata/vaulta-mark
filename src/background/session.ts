/**
 * Key custody: the only place in the extension that decides whether the vault is unlocked.
 *
 * MV3 terminates the service worker after roughly 30 seconds of inactivity, so a DEK held only in
 * a module-scope variable would mean a password prompt every time the user opened the popup. The
 * unlocked DEK therefore lives in `chrome.storage.session` (D14, ARCHITECTURE §5.5), which is
 * memory-backed, never written to disk, cleared when the browser exits, and restricted to trusted
 * contexts. The tradeoff is documented in the threat model and in `SECURITY.md`.
 *
 * Two consequences shape this file:
 *
 * - **The module-scope `repository` is a cache, not the state.** `chrome.storage.session` is the
 *   state. A cold worker rebuilds the repository from it; a locked vault has neither.
 * - **`unlockedUntil` is checked on every read, not only when the alarm fires** (§7.3). An attacker
 *   who suppresses alarms still cannot use an expired session, and a worker that was asleep across
 *   the deadline locks the moment it wakes.
 *
 * INV-7: after {@link lock}, `chrome.storage.session` is empty and no variable here holds the DEK
 * or a decrypted item.
 */

import { fromBase64Url, toBase64Url } from '../crypto/codec.js';
import { zero } from '../crypto/wipe.js';
import { expireRollback } from '../io/rollback.js';
import {
  clearVault,
  readHeader,
  readOnboarding,
  readSettings,
  writeOnboarding,
  writeSettings,
} from '../storage/local.js';
import { takeNotice, type Repaired } from '../storage/repair.js';
import { VaultRepository } from '../storage/repo.js';
import {
  fetchRemote,
  hasRemoteVault,
  holdSync,
  markAdopted,
  noteClock,
  scheduleProbe,
  scheduleSync,
} from '../sync/engine.js';
import type { LockReason, OnboardingPatch, SettingsPatch } from '../shared/messages.js';
import { broadcast } from '../shared/messages.js';
import { VaultLockedError, VaultStateError } from '../vault/errors.js';
import { applyToolbarAppearance } from './appearance.js';
import { applySyncedSettings, stampSettings } from '../vault/settings-sync.js';
import type { EncryptedVault, OnboardingRecord, VaultSettings } from '../vault/types.js';
import {
  applyIdleDetection,
  armAutolock,
  armFocusWatch,
  clearAutolock,
  clearFocusWatch,
  deadlineFrom,
  neverExpires,
  owningWindowId,
} from './autolock.js';
import { resetIconMisses } from './icon-cache.js';
import { forgetIncognitoAccess } from './incognito.js';

/** The single `chrome.storage.session` key VaultaMark owns (ARCHITECTURE §5.5). */
export const SESSION_KEY = 'vm.session';

/** What `vm.session` holds. Never anything derived from vault *content*. */
interface SessionRecord {
  /** base64url of the 32-byte DEK. */
  readonly dek: string;
  readonly unlockedUntil: number;
  readonly providerId: VaultSettings['providerId'];
  /**
   * The window this session was opened in, for "lock when the window loses focus" (§7.3).
   *
   * A browser window id and nothing else — it says where the user was, never anything about what
   * the vault holds. Here rather than in module scope because MV3 kills the worker every thirty
   * seconds and a policy that forgot which window it was watching would have to re-adopt whichever
   * one it woke up to, which is the same as having no policy.
   */
  readonly focusWindowId: number | null;
}

export interface SessionState {
  /** Whether this profile holds a vault at all — the difference between "create" and "unlock". */
  readonly exists: boolean;
  /**
   * There is no vault *here*, but there is one waiting in the sync area.
   *
   * The difference between "create a vault" and "this is a second computer — type the password you
   * already have". Only ever true when {@link exists} is false.
   */
  readonly adoptable: boolean;
  readonly locked: boolean;
  readonly unlockedUntil: number | null;
}

export interface LockOptions {
  readonly reason?: LockReason;
  /** Write pending changes before dropping the key. Defaults to `false` only for a panic-lock. */
  readonly flush?: boolean;
}

/**
 * The decrypted vault, while this particular worker instance is alive.
 *
 * Rebuilt from `storage.session` after every worker restart. Never read directly — go through
 * {@link currentRepository}, which enforces the deadline first.
 */
let repository: VaultRepository | null = null;

/**
 * The rebuild a cold worker is running, shared by every caller that asks while it runs.
 *
 * Messages are not queued, so the first thing a woken worker often sees is two or three at once —
 * a list and a preview, an open and a sync. Each building its own vault would leave one cached and
 * the others in the hands of handlers about to write through them, and a repository writes the
 * header from *its* bucket table: the next write through the cached one puts back a tag for a
 * bucket another instance has rewritten, and the vault no longer opens. One worker, one vault.
 */
let rebuilding: {
  readonly generation: number;
  readonly vault: Promise<VaultRepository | null>;
} | null = null;

/**
 * Bumped synchronously on the way into every lock.
 *
 * A read-modify-write of the session record (`touch`, `rememberFocusHolder`) awaits between the
 * read and the write, and a lock that clears `storage.session` in that gap would otherwise be
 * undone by the write — putting the DEK back after a panic-lock said it was gone. Checking this
 * in the same tick as the `set()` call is enough: `storage.session` applies operations in the order
 * they were issued, and a lock always bumps it before issuing its `clear()`.
 */
let lockGeneration = 0;

/**
 * Locks that have started and not yet cleared `storage.session`.
 *
 * The generation alone covers a write that *began* before a lock. It does not cover one that begins
 * during it: a lock bumps the generation on the way in, then runs the history hook and the flush —
 * seconds, on a vault with history cleanup on — and only then clears the record. A `touch()` or a
 * `currentRepository()` starting in that window read the bumped generation, found the record still
 * there, and either wrote it back after the clear or rebuilt an unlocked repository into module
 * scope that outlived the lock (INV-7). While this is non-zero, nothing reads the record as "open".
 */
let locking = 0;

/**
 * The locks counted in `locking`, as something to wait for. Only {@link destroyVault} does: a lock
 * that landed in the middle of a destroy may still be saving, and the erase has to come after that.
 */
const locksUnderWay = new Set<Promise<void>>();

/**
 * Saves a lock closed a repository on without waiting for: the panic lock drops the key and leaves a
 * save already being sealed to land (§5.1). An erase — a destroy, an adoption over the vault — finds
 * no repository open by then, and waits for these instead before it removes anything.
 */
const savesUnderWay = new Set<Promise<void>>();

async function savesLanded(): Promise<void> {
  while (savesUnderWay.size > 0) await Promise.allSettled([...savesUnderWay]);
}

/**
 * Every repository a lock has taken out of module scope. A lock closes what it takes, after its
 * history hook has read it; anyone else holding the same repository must leave it to that lock.
 * Weak, so it keeps nothing reachable a lock has closed (INV-7).
 */
const takenByLock = new WeakSet<VaultRepository>();

/**
 * Every repository an unlock, a create or an adoption has cached and not yet written the session
 * record for (§5.5). In that window there is no record, which {@link forget} would otherwise read
 * as a lock this worker missed — closing the vault being opened under the unlock, with no lock made.
 * A real lock does not go through `forget` and takes it as any other. Weak, like `takenByLock`.
 */
const opening = new WeakSet<VaultRepository>();

/** A lock started after `generation` was read, or one is under way now. Check in the write's tick. */
function lockIntervened(generation: number): boolean {
  return locking > 0 || generation !== lockGeneration;
}

/**
 * The generation for a writer of this area to check against later. Read while a lock is under way,
 * one no generation equals: that lock is still running when this work began, and a read of the
 * record answered after its `clear()` must not find "no lock since" (§5.5). Not for an unlock, a
 * create or an adoption — one begun while an idle lock finishes is meant to succeed.
 */
function writerGeneration(): number {
  return locking > 0 ? Number.NaN : lockGeneration;
}

/**
 * Work that needs the open vault, run on the way into a lock.
 *
 * Injected from the service-worker entry rather than imported, for the same reason the sync engine's
 * hooks are: `background/history.ts` reaches the vault through `items.ts`, which imports this file,
 * so importing it back would be a cycle. This way the dependency runs one way and a test can lock a
 * vault without a history implementation existing at all.
 */
type BeforeLock = (repo: VaultRepository, settings: VaultSettings) => Promise<void>;

let beforeLock: BeforeLock | null = null;

export function configureLockHooks(hooks: { readonly beforeLock: BeforeLock }): void {
  beforeLock = hooks.beforeLock;
}

/**
 * Make the session area's trusted-contexts restriction explicit rather than implicit.
 *
 * `TRUSTED_CONTEXTS` is already the default, so this changes nothing at runtime today. It is here
 * so that a future Chrome default, or a stray `setAccessLevel` elsewhere, cannot quietly expose the
 * DEK to content scripts.
 */
export async function hardenSessionStorage(): Promise<void> {
  await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
}

/* ------------------------------------------------------------------ the record */

async function readRecord(): Promise<SessionRecord | null> {
  const raw = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY];
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Partial<SessionRecord>;
  if (typeof record.dek !== 'string' || typeof record.unlockedUntil !== 'number') return null;
  return {
    dek: record.dek,
    unlockedUntil: record.unlockedUntil,
    providerId: record.providerId === 'drive' ? 'drive' : 'chrome',
    focusWindowId: typeof record.focusWindowId === 'number' ? record.focusWindowId : null,
  };
}

async function writeRecord(record: SessionRecord): Promise<void> {
  await chrome.storage.session.set({ [SESSION_KEY]: record });
}

/* ------------------------------------------------------------------ lifecycle */

/**
 * Create a vault and open a session on it.
 *
 * There is no recovery of any kind: nothing stored here or anywhere else could be used to get back
 * into this vault without the password (D12). The UI's job is to make sure the user knows that
 * before this runs, which is why the popup asks for a typed confirmation rather than a checkbox.
 */
export async function createVault(password: string): Promise<number> {
  const generation = lockGeneration;
  const next = new VaultRepository();
  await next.create(password);
  return await openSession(next, generation);
}

/**
 * Unlock with the master password.
 *
 * One entry point for two situations that are the same thing to the person typing: a vault that is
 * already on this device, and a vault that is on another one and has been waiting in the sync area
 * since. The second is how a second computer joins — there is nothing to export, copy or scan,
 * because the KDF salt and the wrapped data key are in the header the other device already pushed.
 *
 * Throws `WrongPasswordError` on a failed DEK unwrap either way (D12), and `VaultStateError` when
 * there is no vault in either place.
 *
 * Ends by asking whether the remote moved (§13.4). Every trigger that fired while the vault was
 * locked — a browser start, a wake, another computer's push arriving — found no key and did
 * nothing, so this is the first moment what changed elsewhere can be taken in. Forced past the
 * probe interval for that reason, and deferred rather than awaited so the unlock's answer does not
 * wait on Drive's round trip.
 *
 * `repaired` says whether the vault here was one the old flush left torn, repaired on the way in
 * (§5.4.2) — always before the session, and so before anything could sync it — or by an earlier
 * unlock that never got to say so.
 */
export async function unlock(
  password: string,
): Promise<{ readonly unlockedUntil: number; readonly repaired: Repaired | null }> {
  const generation = lockGeneration;
  const next = new VaultRepository();
  let repaired: Repaired | null = null;
  const here = await next.exists();
  if (here) repaired = await next.unlock(password);
  else await adoptSyncedVault(next, password);
  const unlockedUntil = await openSession(next, generation);
  scheduleProbe(0, true);
  return { unlockedUntil, repaired: here ? await repairToSay(repaired) : null };
}

/**
 * What a repair did, said by the unlock that opened a session (§5.4.2). The notice is written with
 * the repaired header — and, for room made for it, before anything is removed — and taken only
 * here, so a repair whose unlock a lock overtook, or whose worker ended before it answered, is said
 * now instead — for a bucket rebuilt as empty, the only sign anywhere that bookmarks may be missing.
 *
 * What was taken, and not this unlock's own repair: with two unlocks at once, the other may have
 * taken the notice this one's repair wrote, and said it. Only a notice that cannot be taken at all
 * leaves the repair this unlock made to be said by it. Never throws: the session is already open,
 * and an unlock answering an error over an open vault would be the worse outcome.
 */
async function repairToSay(repaired: Repaired | null): Promise<Repaired | null> {
  try {
    return await takeNotice();
  } catch {
    return repaired;
  }
}

/**
 * Join a vault that is already in the sync area.
 *
 * Ordered so a mistyped password costs nothing: the vault is pulled, then `adopt` derives the key
 * and decrypts it *before* writing anything, so a failure leaves the profile as empty as it was.
 * The merge base is recorded last — without it the first sync would see no base, read every item as
 * a local add, and push the whole vault straight back at the device it just came from.
 */
async function adoptSyncedVault(repo: VaultRepository, password: string): Promise<void> {
  const remote = await fetchRemote();
  if (remote === null) {
    throw new VaultStateError('There is no vault on this profile, and none in sync, to unlock.');
  }
  await repo.adopt(remote.vault, password);
  await markAdopted(repo, repo.items(), remote.stamp, remote.vault.header);
}

/**
 * Join a synced vault **instead of** the one this profile holds, and open a session on it.
 *
 * The end of the "two vaults, one sync area" dead end, from the side that keeps the *other* one.
 * `repo.adoptOver` documents why the ordering makes it safe; what this adds is the part that is
 * about a session rather than about storage.
 *
 * The old repository is stood down first, and **flushed** rather than dropped: its pending edits are
 * about to be erased if this succeeds, but if the password is wrong nothing is erased at all and
 * losing the last thing someone typed to a failed attempt would be a bug. The erase leaves this
 * computer's own settings (§6.5.1), and their backend is set to the one adopted from before the
 * session starts — it describes this device, and no vault can carry it. The session start lays the
 * adopted vault's record over the rest.
 *
 * On a wrong password `repository` is left null with the *old* DEK still in `storage.session`, which
 * is what makes it free: the next `currentRepository()` rebuilds the vault that is still here. Once
 * the password is proven that session ends, before anything is erased (§5.5): the record goes, every
 * read of it so far stands down as before a lock, and the erase waits for the old vault's writes.
 * A failure past that point locks this profile rather than leave the old key over an erased vault.
 */
export async function adoptRemoteVault(
  vault: EncryptedVault,
  password: string,
  providerId: VaultSettings['providerId'],
): Promise<number> {
  let generation = lockGeneration;
  const previous = repository;
  repository = null;
  if (previous !== null) await previous.lock();

  const next = new VaultRepository();
  // Set in the hook, which the narrowing of a `let` cannot see.
  let ended = false as boolean;
  try {
    await next.adoptOver(vault, password, async () => {
      ended = true;
      // A lock before the proof still wins, as over an unlock. The bump is what a rebuild, a touch
      // or a settings write that read the old record checks in its own tick; the record leaves in
      // the same one, so a request from here on finds none.
      const won = lockIntervened(generation);
      lockGeneration += 1;
      if (!won) generation = lockGeneration;
      const stale = repository;
      repository = null;
      await chrome.storage.session.remove(SESSION_KEY);
      while (locksUnderWay.size > 0) await Promise.allSettled([...locksUnderWay]);
      // Rebuilt from the old record while the key was derived, and maybe being written through —
      // closed here, or by a panic lock that did not wait for the save.
      await stale?.lock({ flush: false });
      await stale?.settled();
      await savesLanded();
      // Which hosts have no stored icon is a fact about the vault going (§10.1).
      resetIconMisses();
    });
    return await openSession(next, generation, async () => {
      await writeSettings({ ...(await readSettings()), providerId });
    });
  } catch (error) {
    // Past the proof the old record is gone and its vault part-erased, or the adopted vault is
    // cached with no session around it: what is left goes as at a lock, the adopted vault with it —
    // unless a lock since has done that already (§5.5).
    try {
      if (ended && !lockIntervened(generation)) await lock();
    } finally {
      // A lock that took it closes it after its history cleanup, as at an unlock.
      if (!takenByLock.has(next)) await next.lock({ flush: false });
    }
    throw error;
  }
}

/**
 * Cache a vault just opened and open the session on it, marked as being opened throughout (§5.5):
 * until the record is written, or the opening gives way to a lock or fails, no request finding no
 * record closes it. `first` runs inside the mark, before the session is started.
 */
async function openSession(
  next: VaultRepository,
  generation: number,
  first?: () => Promise<void>,
): Promise<number> {
  repository = next;
  opening.add(next);
  try {
    if (first !== undefined) await first();
    return await startSession(next, generation);
  } finally {
    opening.delete(next);
  }
}

/**
 * Write the record for a vault just opened — unless a lock began after `generation` was read.
 *
 * Read by the caller before the password was tried: the key derivation, a repair (§5.4.2) and the
 * settings read below all await, and a lock landing in any of them has already cleared this area
 * and told every page. Writing the key after it would undo that (INV-7), so the vault is closed
 * instead — by the lock, if it took it (§5.5) — and the caller answers that it is locked. What it
 * wrote to `storage.local` stays.
 */
async function startSession(repo: VaultRepository, generation: number): Promise<number> {
  await adoptVaultSettings(repo);
  const settings = await readSettings();
  const now = Date.now();
  const unlockedUntil = deadlineFrom(settings, now);

  // Which window the vault was unlocked in, asked for before the key is written so the answer is
  // part of the session rather than something bolted on after it (§7.3).
  const focusWindowId = settings.lockOnBrowserBlur ? await owningWindowId() : null;

  if (lockIntervened(generation)) {
    if (repository === repo) repository = null;
    // A lock that took it is reading it for the history cleanup and closes it afterwards; closing
    // it here would empty it under that cleanup. One that has not is the unlock's to close.
    if (!takenByLock.has(repo)) await repo.lock({ flush: false });
    throw new VaultLockedError('opening a session');
  }
  const dek = repo.exportDek();
  try {
    await writeRecord({
      dek: toBase64Url(dek),
      unlockedUntil,
      providerId: settings.providerId,
      focusWindowId,
    });
  } finally {
    // The base64url string is what `storage.session` keeps; this buffer was only a courier.
    zero(dek);
  }

  await armAutolock(unlockedUntil, now);
  await armFocusWatch(settings);
  applyIdleDetection(settings);
  await broadcast({ type: 'SESSION_UNLOCKED', unlockedUntil });
  return unlockedUntil;
}

/**
 * Take on the preferences the vault carries (PLAN §9 Phase 10).
 *
 * Run on every unlock, which is also what makes a freshly adopted vault arrive with its theme, its
 * idle timeout and the rest already set — the DoD item this exists for. The per-device fields are
 * untouched by construction: `applySyncedSettings` only overwrites what travelled, and column
 * widths, the toolbar or the provider id never do — on an adoption over a vault too, whose erase
 * leaves `vm.settings` for this to be laid over (§6.5.1).
 *
 * The record is only ever *written* while unlocked, so the vault is the authority here and the
 * local file cannot be holding something newer.
 */
async function adoptVaultSettings(repo: VaultRepository): Promise<void> {
  const record = repo.syncedSettings();
  if (Object.keys(record).length === 0) return;
  const current = await readSettings();
  const next = applySyncedSettings(current, record);
  if (JSON.stringify(next) !== JSON.stringify(current)) await writeSettings(next);
}

/**
 * A merge brought settings across from another device.
 *
 * The engine has already written `vm.settings`; what is left is the part that is not a file — the
 * auto-lock alarm has to be re-armed against a possibly shorter idle window, and every open page
 * has to hear about it.
 *
 * Shorter, never longer (§6.7): another computer's change is not activity on this one, so the
 * deadline is the earlier of the two — except to or from "never", where there is no earlier.
 */
export async function settingsArrived(): Promise<void> {
  const settings = await readSettings();
  applyIdleDetection(settings);
  const generation = writerGeneration();
  const record = await readRecord();
  // A lock in the gap would be undone by writing the record back — the DEK with it.
  if (record !== null && !lockIntervened(generation)) {
    const now = Date.now();
    const proposed = deadlineFrom(settings, now);
    const unlockedUntil =
      neverExpires(proposed) || neverExpires(record.unlockedUntil)
        ? proposed
        : Math.min(proposed, record.unlockedUntil);
    if (unlockedUntil !== record.unlockedUntil) {
      await writeRecord({ ...record, unlockedUntil });
      await armAutolock(unlockedUntil, now);
    }
    await armFocusWatch(settings);
  }
  await broadcast({ type: 'SETTINGS_CHANGED', settings });
}

/**
 * Forget every secret.
 *
 * Pending writes are flushed first, because losing the last thing a user typed to a lock timer is
 * a bug and not a security feature. A panic-lock is the exception: there, immediacy is the whole
 * point, so the key leaves `storage.session` before anything that could await a write.
 */
export async function lock(options: LockOptions = {}): Promise<void> {
  lockGeneration += 1;
  locking += 1;
  const running = lockNow(options);
  locksUnderWay.add(running);
  try {
    await running;
  } finally {
    locksUnderWay.delete(running);
    locking -= 1;
  }
}

async function lockNow(options: LockOptions): Promise<void> {
  const reason = options.reason ?? 'manual';
  const flush = options.flush ?? reason !== 'panic';

  // **Rehydrated if this worker is cold**, not just read from the cache. MV3 tears the worker down
  // every thirty seconds, so `repository` is null for most locks that matter — the idle alarm, the
  // toolbar button on a popup that just woke us — and a hook that only ran when the cache happened
  // to be warm would run almost never in the field, and always in a test.
  let current = repository;
  if (current !== null) takenByLock.add(current);
  if (flush && current === null && beforeLock !== null) current = await rehydrateForLock();
  repository = null;

  // History hygiene runs here or nowhere: it needs the decrypted vault, and one line further down
  // there is no key. Skipped on a panic-lock for the same reason the flush is — someone reaching
  // for that shortcut wants the key gone now, not after a few hundred `deleteUrl` round trips.
  if (flush && current !== null && beforeLock !== null) {
    await beforeLock(current, await readSettings());
  }

  if (!flush) await chrome.storage.session.clear();
  if (current !== null) {
    await current.lock({ flush });
    const saving = current.settled();
    savesUnderWay.add(saving);
    void saving.then(() => savesUnderWay.delete(saving));
  }
  // INV-7 is "empty", not "our key is gone": `clear()` rather than `remove(SESSION_KEY)`, so a key
  // written by a later phase cannot survive a lock by being forgotten here.
  await chrome.storage.session.clear();
  await clearAutolock();
  await clearFocusWatch();
  // "Cached per session" (§9) means per *unlocked* session: the next unlock re-reads the toggle
  // rather than inheriting an answer from before the user was last sent to fix it.
  forgetIncognitoAccess();
  // Hosts of the vault, in the clear (§10.1): nothing of it outlives the lock in memory (INV-7).
  resetIconMisses();
  await broadcast({ type: 'SESSION_LOCKED', reason });
  // A reading of the clock for the day's wait (§6.3): what a vault locked from here on is known to
  // have reached. `storage.local` only, no key involved, and after the pages are told, so a panic
  // lock reaches them no later for it.
  await noteClock();
}

/**
 * The unlocked vault, or `null`.
 *
 * Rehydrates a cold worker from `storage.session`, and locks instead if the idle window has
 * expired. Everything above this module that needs the vault goes through here, so there is no
 * path that can read items on an expired session.
 */
export async function currentRepository(): Promise<VaultRepository | null> {
  // A lock under way has already let go of `repository` and is about to clear the record; reading
  // the record as an open session now would hand out a vault the lock is in the middle of closing.
  if (locking > 0) return null;
  const generation = lockGeneration;
  const record = await readRecord();
  if (record === null) {
    await forget();
    return null;
  }
  if (record.unlockedUntil <= Date.now()) {
    await lock({ reason: 'expired' });
    return null;
  }

  const cached = repository;
  if (cached !== null && !cached.locked) return cached;

  // Joined only under the same generation: a rebuild that began before a lock is about to discard
  // itself, and a caller that read the record after it must not be handed that `null`.
  let pending = rebuilding;
  if (pending?.generation !== generation) {
    pending = { generation, vault: rebuild(record, generation) };
    rebuilding = pending;
  }
  try {
    return await pending.vault;
  } finally {
    if (rebuilding === pending) rebuilding = null;
  }
}

async function rebuild(record: SessionRecord, generation: number): Promise<VaultRepository | null> {
  const next = await openFromRecord(record);
  if (next === null) return null;
  // Rebuilding derives keys, which takes long enough for a lock to start and finish around it.
  // Caching the result then would leave a decrypted vault in module scope after `SESSION_LOCKED`.
  if (lockIntervened(generation)) {
    await next.lock({ flush: false });
    return null;
  }
  // An unlock or an adoption opened the vault while this one was decrypting. Theirs is the newer
  // and the one already handed out; replacing it would be two writers on one header again.
  const live = repository;
  if (live !== null && !live.locked) {
    await next.lock({ flush: false });
    return live;
  }
  repository = next;
  return next;
}

/** Rebuild a repository from a session record. The DEK buffer is a courier and is wiped either way. */
async function openFromRecord(record: SessionRecord): Promise<VaultRepository | null> {
  const dek = fromBase64Url(record.dek);
  const next = new VaultRepository();
  try {
    await next.unlockWithDek(dek);
  } finally {
    zero(dek);
  }
  return next;
}

/**
 * The vault, for the work that happens *during* a lock.
 *
 * Deliberately does not go through {@link currentRepository}: that one locks an expired session,
 * and calling it from inside `lock()` would recurse. It also deliberately does **not** check the
 * deadline. An idle-expiry lock is exactly when "clear vaulted domains from history on every lock"
 * is meant to fire, and the key it would use is the one this call is about to destroy a few lines
 * later — the vault is not being opened, it is being closed with the lid still up.
 *
 * Never throws. A repository that will not rebuild is a lock that proceeds without the hook, which
 * is the right way round to be wrong: the alternative is a key that stays in memory because a
 * history deletion could not be set up.
 */
async function rehydrateForLock(): Promise<VaultRepository | null> {
  try {
    const record = await readRecord();
    return record === null ? null : await openFromRecord(record);
  } catch {
    return null;
  }
}

/**
 * Drop the cached repository without touching storage.
 *
 * Reached when `storage.session` no longer holds a record but this worker still has a decrypted
 * vault in memory — something locked us deliberately, so pending writes are not flushed. Except a
 * vault still {@link opening}: no record is written for it *yet*, and that is not a lock (§5.5).
 */
async function forget(): Promise<void> {
  const current = repository;
  if (current !== null && opening.has(current)) return;
  repository = null;
  if (current !== null) await current.lock({ flush: false });
}

/* ------------------------------------------------------------------ the idle window */

/** Everything a UI needs to pick a screen. Enforces the deadline as a side effect. */
export async function state(): Promise<SessionState> {
  const exists = (await readHeader()) !== null;
  // Asked only when there is nothing here. A peek is one `storage.sync` read, and a profile that
  // already holds a vault would be paying it on every popup open for an answer nobody looks at.
  const adoptable = exists ? false : await hasRemoteVault();
  const record = await readRecord();
  if (record === null) return { exists, adoptable, locked: true, unlockedUntil: null };
  if (record.unlockedUntil <= Date.now()) {
    await lock({ reason: 'expired' });
    return { exists, adoptable, locked: true, unlockedUntil: null };
  }
  return { exists, adoptable, locked: false, unlockedUntil: record.unlockedUntil };
}

/**
 * Whether a session is open, cheaply.
 *
 * `state()` answers this too, but it pays for a header read and — on an empty profile — a
 * `storage.sync` peek, which is far too much for something the focus watch asks twice a minute.
 * The deadline is honoured rather than enforced: a caller that finds it passed is told "locked",
 * and the lock itself happens on the next `currentRepository()` or alarm, which is where the
 * flushing and the history hygiene belong.
 */
export async function isUnlocked(): Promise<boolean> {
  const record = await readRecord();
  return record !== null && record.unlockedUntil > Date.now();
}

/** The window the open session belongs to, or `null` — including when nothing is open. */
export async function focusHolder(): Promise<number | null> {
  return (await readRecord())?.focusWindowId ?? null;
}

/**
 * Record which window the session belongs to.
 *
 * Only ever called for a session that has none — either because the vault was unlocked while the
 * toolbar popup covered every window, or because the setting was switched on mid-session.
 */
export async function rememberFocusHolder(windowId: number): Promise<void> {
  const generation = writerGeneration();
  const record = await readRecord();
  if (record === null || record.focusWindowId === windowId) return;
  if (lockIntervened(generation)) return;
  await writeRecord({ ...record, focusWindowId: windowId });
}

/**
 * "The user did something": push the deadline out and re-arm the alarm.
 *
 * Returns the new deadline, or `null` if the vault is locked — a touch never unlocks anything.
 */
export async function touch(): Promise<number | null> {
  const generation = writerGeneration();
  const record = await readRecord();
  if (record === null) return null;
  const now = Date.now();
  if (record.unlockedUntil <= now) {
    await lock({ reason: 'expired' });
    return null;
  }

  const settings = await readSettings();
  const unlockedUntil = deadlineFrom(settings, now);
  // A "never" session has nothing to extend, and rewriting the record on every user action would
  // be a storage write per keystroke for no benefit.
  if (neverExpires(unlockedUntil)) return record.unlockedUntil;

  // A lock landed while the settings were being read, or is still running; writing now would
  // resurrect the key.
  if (lockIntervened(generation)) return null;
  await writeRecord({ ...record, unlockedUntil });
  await armAutolock(unlockedUntil, now);
  return unlockedUntil;
}

/* ------------------------------------------------------------------ the quick menu's folder */

/**
 * `storage.session` key for the folder the quick menu last showed (ARCHITECTURE §19).
 *
 * In the session area, beside the key, because it is meant to last exactly as long as the key does:
 * the lock's `clear()` takes it with everything else, so a locked vault keeps no trace of where
 * anyone was looking. An id and never a title — nothing readable about the vault is in it.
 */
export const POPUP_FOLDER_KEY = 'vm.popupFolder';

/**
 * The lock check for a write to `storage.session` made outside this file — the history queue an open
 * leaves, and the sync engine's probe timestamp, Drive token and write budget (§5.5) — and for the
 * hosts with no stored icon, which a lock forgets with this area (§10.1). Take it when the work
 * begins, before its first `await`; ask it in the tick of the write.
 *
 * Taken during a lock, it stays shut after that lock too: an add builds its icon and preview
 * providers under a lock whose history cleanup still has the vault open, and uploads after it.
 */
export function sessionWriteGuard(): () => boolean {
  const generation = writerGeneration();
  return () => !lockIntervened(generation);
}

/** Which lock the caller is reading under, for {@link rememberPopupFolder}. */
export function currentLockGeneration(): number {
  return writerGeneration();
}

/** The folder the quick menu last showed in this unlocked session, if it showed one. */
export async function popupFolder(): Promise<string | null> {
  const raw = (await chrome.storage.session.get(POPUP_FOLDER_KEY))[POPUP_FOLDER_KEY];
  return typeof raw === 'string' && raw !== '' ? raw : null;
}

/**
 * Remember the folder the quick menu is showing — unless a lock began after `generation` was read.
 *
 * The same guard as every write of the record, checked in the write's own tick: the caller read the
 * vault, sorted a folder and awaited the settings in between, and a write that landed after a lock's
 * `clear()` would leave the session area holding something on a locked vault (INV-7).
 */
export async function rememberPopupFolder(folderId: string, generation: number): Promise<void> {
  if (lockIntervened(generation)) return;
  await chrome.storage.session.set({ [POPUP_FOLDER_KEY]: folderId });
}

/**
 * The auto-lock alarm fired. Lock if the deadline really has passed, otherwise re-arm.
 *
 * Chrome clamps and coalesces alarms, so "the alarm fired" and "the deadline passed" are different
 * statements (§7.3). This function is the one that only trusts the second.
 */
export async function enforceDeadline(): Promise<void> {
  const record = await readRecord();
  if (record === null) {
    await forget();
    await clearAutolock();
    return;
  }
  const now = Date.now();
  if (record.unlockedUntil <= now) {
    await lock({ reason: 'expired' });
    return;
  }
  await armAutolock(record.unlockedUntil, now);
}

/* ------------------------------------------------------------------ the master password */

/**
 * Re-wrap the data key under a new password.
 *
 * The session record is left alone on purpose: it holds the **DEK**, and the DEK does not change —
 * that is the entire point of the two-level hierarchy (D10). Thirty-two bytes are re-encrypted, no
 * bucket moves, and the vault stays open under the session it was already open under. A user who
 * changes their password mid-session should not be thrown back to a lock screen for it.
 *
 * It is pushed like any other change. It used to wait for the next edit, or for another device's
 * push, to carry it — and until then the synced copy, and every other device, went on opening with
 * the old password, which may be the reason it was changed.
 */
export async function changePassword(current: string, next: string): Promise<void> {
  const repo = await currentRepository();
  if (repo === null) throw new VaultLockedError('changing the master password');
  await repo.changePassword(current, next);
  scheduleSync();
  await touch();
}

/**
 * Erase the vault from this profile, irreversibly, once `beforeErase` has run — which is how the
 * router deals with the synced copy first (ARCHITECTURE §5.1).
 *
 * **Open, or refused before anything is touched.** The check used to come after the synced copy had
 * already gone, so a destroy that arrived on a locked vault was refused with that copy removed.
 *
 * **Then finished, whatever locks in the meantime.** `beforeErase` is a round trip — Drive's, or a
 * slow `storage.sync` — and a lock landing in it (idle, blur, the panic shortcut) made the erase
 * refuse with `VAULT_LOCKED`: the synced copy gone, the vault here kept, and a manager that could
 * only say the vault was locked. A lock is not a change of mind, and erasing needs no key, so the
 * erase goes ahead without one. The repository is asked for again rather than held across the
 * round trip, where it would be a key outliving that lock; and the lock is let finish first, because
 * it saves what is pending, and a save landing after the erase would leave a bucket and a header
 * on a profile just told it had none. For the same reason the erase waits for any save already
 * under way, and a sync already running finishes before any of it.
 *
 * Ordered so that a failure part-way through cannot leave a usable key beside an erased vault: the
 * repository drops its keys and clears `storage.local` first, then the session record goes, then
 * the alarms. The UI is told with `SESSION_LOCKED` — from every open page's point of view the
 * difference between "locked" and "gone" is a `GET_STATE` away, and `exists` will answer it.
 */
export async function destroyVault<T>(beforeErase: () => Promise<T>): Promise<T> {
  if ((await currentRepository()) === null) throw new VaultLockedError('destroying the vault');
  // With the sync engine to itself (§5.1): a sync already running lands its push and its records
  // before the synced copy goes and the erase runs, rather than after them.
  const before = await holdSync(async () => {
    const removed = await beforeErase();
    let repo: VaultRepository | null;
    do {
      await Promise.allSettled([...locksUnderWay]);
      repo = await currentRepository();
    } while (locksUnderWay.size > 0);
    lockGeneration += 1;
    locking += 1;
    try {
      repository = null;
      // `null` when a lock has closed it: nothing left to drop keys from, only bytes on disk — and
      // maybe a save the panic lock left running on it, which lands first.
      await savesLanded();
      await (repo === null ? clearVault() : repo.destroy());
      await chrome.storage.session.clear();
    } finally {
      locking -= 1;
    }
    return removed;
  });
  await clearAutolock();
  await clearFocusWatch();
  forgetIncognitoAccess();
  resetIconMisses();
  await broadcast({ type: 'SESSION_LOCKED', reason: 'manual' });
  return before;
}

/**
 * Periodic upkeep. With or without the key: note the clock, and delete a replace-import undo whose
 * 24 hours are over (§11.1). With it: purge tombstones past the 90-day TTL (D20), then drop the
 * thumbnails of items that are no longer there, the cached ones no record names, and the icons of
 * hosts that are no longer anywhere in the vault (§14.6, §10.1). Those sweeps stand down while an undo
 * is still on offer, so an expired one is deleted before them and not after.
 *
 * The sweep is injected for the same reason `beforeLock` is — `background/thumbs.ts` reaches the
 * repository through this file, so importing it back would be a cycle.
 */
export async function housekeep(): Promise<void> {
  // The alarm fires every twelve hours whether the vault is open or not, which makes it the one
  // reading of the clock a vault locked for days still gets (§6.3) — and the one look at an undo
  // nobody opened the Import/Export screen for again.
  await noteClock();
  await expireRollback(Date.now());
  const repo = await currentRepository();
  if (repo === null) return;
  try {
    await repo.purge();
    if (afterPurge !== null) await afterPurge(repo);
  } catch (error) {
    // The sweeps wait on Drive and on a sync in flight, and a lock meanwhile took their key. That
    // ends the run, and the next alarm sweeps again (§14.6): nothing in the worker awaits this one.
    if (!(error instanceof VaultLockedError && repo.locked)) throw error;
  }
}

type AfterPurge = (repo: VaultRepository) => Promise<unknown>;

let afterPurge: AfterPurge | null = null;

export function configureHousekeeping(hooks: { readonly afterPurge: AfterPurge }): void {
  afterPurge = hooks.afterPurge;
}

/* ------------------------------------------------------------------ settings */

export async function settings(): Promise<VaultSettings> {
  return await readSettings();
}

/* ------------------------------------------------------------------ onboarding */

export async function onboarding(): Promise<OnboardingRecord> {
  return await readOnboarding();
}

/**
 * Record progress through the first-run flow.
 *
 * The completion *timestamp* is stamped here rather than sent by the page — see `OnboardingPatch`.
 * `completed: false` clears it, which is the whole of "Replay onboarding": the flow's own resume
 * logic then sees an unfinished record and starts from the top.
 */
export async function updateOnboarding(patch: OnboardingPatch): Promise<OnboardingRecord> {
  const current = await readOnboarding();
  const next: OnboardingRecord = {
    completedAt:
      patch.completed === undefined
        ? current.completedAt
        : patch.completed
          ? (current.completedAt ?? Date.now())
          : null,
    // A replay starts at the beginning unless the same patch says otherwise, so "run it again" does
    // not drop the user back on the last step they finished.
    step: patch.step ?? (patch.completed === false ? 0 : current.step),
    incognitoSkipped: patch.incognitoSkipped ?? current.incognitoSkipped,
  };
  await writeOnboarding(next);
  return next;
}

/**
 * Apply a settings patch.
 *
 * A shortened idle window takes effect immediately rather than at the next user action: someone who
 * has just moved the timeout from 60 minutes to 1 is asking for the vault to be less exposed *now*.
 */
export async function updateSettings(patch: SettingsPatch): Promise<VaultSettings> {
  const current = await readSettings();
  const next: VaultSettings = {
    theme: patch.theme ?? current.theme,
    idleTimeoutMinutes: patch.idleTimeoutMinutes ?? current.idleTimeoutMinutes,
    providerId: patch.providerId ?? current.providerId,
    lockOnBrowserBlur: patch.lockOnBrowserBlur ?? current.lockOnBrowserBlur,
    stripTrackingParams: patch.stripTrackingParams ?? current.stripTrackingParams,
    reuseIncognitoWindow: patch.reuseIncognitoWindow ?? current.reuseIncognitoWindow,
    clearHistoryOnLock: patch.clearHistoryOnLock ?? current.clearHistoryOnLock,
    quickClose: patch.quickClose ?? current.quickClose,
    localThumbnails: patch.localThumbnails ?? current.localThumbnails,
    thumbnailsOffered: patch.thumbnailsOffered ?? current.thumbnailsOffered,
    sortBy: patch.sortBy ?? current.sortBy,
    toolbarIcon: patch.toolbarIcon ?? current.toolbarIcon,
    // `??` rather than `||`: the empty string is a legal value here — it means "use the manifest's
    // own tooltip" — and clearing the field is the only way back to it.
    toolbarTitle: patch.toolbarTitle ?? current.toolbarTitle,
    sidebarWidth: patch.sidebarWidth ?? current.sidebarWidth,
    detailWidth: patch.detailWidth ?? current.detailWidth,
    popupView: patch.popupView ?? current.popupView,
  };
  await writeSettings(next);
  applyIdleDetection(next);
  // The toolbar is the one setting whose effect is outside any window this page could repaint, so
  // it is applied here rather than left to the `SETTINGS_CHANGED` broadcast — which the worker does
  // not receive from itself in any case.
  await applyToolbarAppearance(next);

  // The synced half goes into the vault, where it is encrypted and where other devices will find
  // it. Stamped rather than replaced wholesale: a field whose value did not change keeps its old
  // timestamp, so opening the settings screen cannot outrank another device's real edit. A width
  // change moves nothing here and therefore costs no sync.
  const repo = await currentRepository();
  if (repo !== null) {
    const stamped = stampSettings(repo.syncedSettings(), current, next, Date.now());
    if (await repo.setSyncedSettings(stamped)) scheduleSync();
  }

  const generation = writerGeneration();
  const record = await readRecord();
  if (record !== null && !lockIntervened(generation)) {
    const now = Date.now();
    const unlockedUntil = deadlineFrom(next, now);
    // Switching the blur lock on has to start the watch that implements it, and bind the session to
    // the window it was switched on in — the toggle is a live one, not something that waits for the
    // next unlock.
    //
    // *Only* switching it on. Every other change — a theme, an idle timeout, the quick menu's tab,
    // which is a click and not a decision about windows — keeps the window the session is already
    // bound to: re-asking Chrome which window is in front would hand the session to whichever one
    // the settings happened to be changed from (ARCHITECTURE §7.3).
    const focusWindowId = !next.lockOnBrowserBlur
      ? null
      : current.lockOnBrowserBlur && record.focusWindowId !== null
        ? record.focusWindowId
        : await owningWindowId();
    // Checked again in the write's own tick: a lock that cleared the record while the window was
    // being looked up — the idle alarm, the panic shortcut — would otherwise get its DEK back.
    if (!lockIntervened(generation)) {
      await writeRecord({ ...record, unlockedUntil, providerId: next.providerId, focusWindowId });
      await armAutolock(unlockedUntil, now);
      await armFocusWatch(next);
    }
  }

  await broadcast({ type: 'SETTINGS_CHANGED', settings: next });
  return next;
}
