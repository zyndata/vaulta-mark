/**
 * The sync orchestrator (ARCHITECTURE §6.3): what runs, in what order, and what happens when it is
 * interrupted.
 *
 * Everything here is written for a runtime that can be killed at any instruction. An MV3 service
 * worker is torn down after ~30 seconds of inactivity, so there is no such thing as a sync that is
 * "in progress" across a wake: every trigger re-derives the whole situation from three durable
 * facts — `vm.baseMeta`, the local buckets, and a fresh `peek()` — and does the right thing from
 * wherever it finds itself. Nothing is remembered in a module variable that matters.
 *
 * The order of writes is the part worth reading twice:
 *
 * 1. **The merged vault is written locally first.** A crash after this leaves a device holding the
 *    merge it computed, which is the one copy nobody else can reconstruct.
 * 2. **Conflicts are persisted next**, before anything is pushed, so a crash cannot lose the record
 *    of a disagreement while still pushing the resolution of it.
 * 3. **Then the push**, buckets before header (the provider's job). Open pages are told what the
 *    merge changed just before it: the merge stays here whatever becomes of the push.
 * 4. **The merge base is written last, and only after the push succeeded**, because the base means
 *    exactly one thing: *this is what the remote has*. Writing it earlier would be a lie the next
 *    merge believes.
 *
 * And the rule that makes all of it safe: {@link merge} is idempotent, so redoing any step costs
 * work rather than data.
 */

import { CorruptVaultError } from '../crypto/errors.js';
import {
  clearBase,
  clearWaitingOn,
  readBaseMeta,
  readClockSeen,
  readHeader,
  readPushStarted,
  readSettings,
  readWaitingOn,
  readWrappingRecords,
  writeClockSeen,
  writePasswordNotice,
  writeSettings,
  writeWaitingOn,
  type WaitingOn,
} from '../storage/local.js';
import type { VaultCipher, VaultRepository } from '../storage/repo.js';
import {
  applySyncedSettings,
  mergeSyncedSettings,
  sameSyncedSettings,
  type SyncedSettings,
} from '../vault/settings-sync.js';
import { applyMutations, type Mutation } from '../vault/model.js';
import type { BaseMeta, EncryptedVault, ItemMap, VaultHeader } from '../vault/types.js';
import { loadBase, loadConflicts, saveBase, saveConflicts } from './base.js';
import { ChromeSyncProvider } from './chrome-provider.js';
import { DriveSyncProvider } from './drive/provider.js';
import { merge, outboundView, pendingAfter, sameItems, type Conflict } from './merge.js';
import {
  AuthRequired,
  CorruptRemote,
  Offline,
  PreconditionFailed,
  QuotaExceeded,
  RateLimited,
  RemoteUnfinished,
  VaultMismatch,
  type ProviderId,
  type RemoteStamp,
  type SyncProvider,
} from './provider.js';
import { WriteBudget } from './rate.js';

/** Where the state machine is. Reported to the UI; never persisted. */
export type SyncPhase =
  | 'idle'
  | 'peeking'
  | 'pulling'
  | 'merging'
  | 'pushing'
  /** Finished, but there are unresolved conflicts. The vault is fully usable. */
  | 'conflict'
  | 'error'
  /** The vault is locked, so there is nothing to sync and no key to sync it with. */
  | 'locked';

/** The wire form of a sync failure. Same reasoning as `ErrorCode` in `shared/messages.ts`. */
export type SyncErrorCode =
  | 'QUOTA_EXCEEDED'
  | 'RATE_LIMITED'
  | 'OFFLINE'
  | 'AUTH_REQUIRED'
  | 'CORRUPT_REMOTE'
  | 'PRECONDITION_FAILED'
  | 'VAULT_LOCKED'
  /** Two different vaults are sharing one sync area. Neither is damaged; they cannot be merged. */
  | 'VAULT_MISMATCH'
  /** Another computer's push is on its way, or was cut short. Nothing was written; it is waited for. */
  | 'REMOTE_UNFINISHED'
  | 'UNKNOWN';

export interface SyncStatus {
  readonly phase: SyncPhase;
  readonly providerId: ProviderId;
  /** Epoch ms of the last successful sync, or `null` if this device has never completed one. */
  readonly lastSyncedAt: number | null;
  readonly conflicts: number;
  readonly error: SyncErrorCode | null;
  /** How long to wait before the next attempt is worth making, when the error says so. */
  readonly retryAfterMs: number | null;
  readonly usedBytes: number;
  readonly quotaBytes: number;
  /**
   * The error is `REMOTE_UNFINISHED` or `CORRUPT_REMOTE`, and syncs here have found the synced copy
   * so, unchanged, for {@link WAIT_BEFORE_REPLACE_MS}: Settings may offer to replace it with this
   * computer's copy (§6.3). What the page is told, never what the worker trusts — {@link
   * replaceRemote} asks again.
   */
  readonly waitedOut: boolean;
  /**
   * The error is `VAULT_MISMATCH`, read off a copy that could not be read whole — another vault's
   * push caught half way (§6.3). Using that copy here cannot work until it is whole, so Settings
   * offers only the overwrite (§6.5.1).
   */
  readonly incomplete: boolean;
}

/**
 * How long a copy stays torn or unreadable, unchanged, before replacing it may be offered (§6.3):
 * long enough for a computer cut short mid-push to come back and finish, and short enough that one
 * that never will is not a dead end for good.
 */
export const WAIT_BEFORE_REPLACE_MS = 24 * 60 * 60 * 1000;

/**
 * How far the clock moves on before the worker notes it again (§6.3), so that most of the times it
 * runs write nothing. A clock set back brings the offer forward by at most the smaller of the
 * set-back and the time from the last note before it to the sighting that starts the wait; this
 * step is part of that time. An adoption over this vault keeps the note. A destroy removes it, and a
 * profile with no vault notes nothing, so a vault made or joined on a clock already set back has no
 * note from before the set-back, and all of it can come off.
 */
export const CLOCK_NOTE_STEP_MS = 60 * 60 * 1000;

/** Everything the engine needs from the rest of the extension, injected so it stays testable. */
export interface EngineDeps {
  /** The unlocked vault, or `null`. Enforces the idle deadline before answering (session.ts). */
  readonly repository: () => Promise<VaultRepository | null>;
  readonly provider?: (id: ProviderId) => SyncProvider;
  readonly now?: () => number;
  /**
   * Told once a merge that changed the local item set is written, or one of its writes refused, so
   * open UIs reload: a run's, and an adoption's in a provider migration (§6.6). Before the push,
   * which does not wait for this and must not fail for it: it may not throw or reject.
   */
  readonly onVaultChanged?: () => void | Promise<void>;
  /**
   * Told after a merge brought settings across from another device.
   *
   * The engine writes `vm.settings` itself — it is the one that knows what the merge decided — but
   * a changed idle timeout has to re-arm an alarm and every open page has to hear about a changed
   * theme, and neither of those belongs in `src/sync/**`.
   */
  readonly onSettingsChanged?: () => void | Promise<void>;
  readonly onStatus?: (status: SyncStatus) => void | Promise<void>;
  /**
   * A lock check for a write to `storage.session` that awaits before it writes — the probe's
   * timestamp, and the Drive token and write budget of each provider built for a piece of work:
   * taken when that work begins, before its first `await`, asked in the write's own tick, `false`
   * once a lock has begun since (§5.5). The session owns the answer, and `src/sync/**` cannot import
   * it.
   */
  readonly sessionWrites?: () => () => boolean;
}

/** How long a local change waits for its neighbours before it is pushed (§6.3). */
export const LOCAL_CHANGE_DEBOUNCE_MS = 3_000;

export interface SyncOptions {
  /**
   * Push even when nothing looks to have moved.
   *
   * Resolving a conflict as "keep mine" changes no bookmark — the item already holds this device's
   * version, and the only thing that moved is the record that was keeping it out of the outbound
   * view. Without this the engine would see an unchanged `vaultRev`, conclude there was nothing to
   * send, and leave the resolution on one device.
   */
  readonly force?: boolean;
}

let deps: EngineDeps | null = null;
let inFlight: Promise<SyncStatus> | null = null;
/** Set when a trigger arrives during a sync: the run in flight cannot include what it did not see. */
let rerun = false;
/** Whether one of those triggers asked to be forced: the re-run is the run that answers it. */
let rerunForce = false;
/** Settles when the provider migration that has the engine to itself is over. See {@link holdSync}. */
let held: Promise<void> | null = null;
let debounce: ReturnType<typeof setTimeout> | null = null;
let phase: SyncPhase = 'idle';
let lastError: SyncErrorCode | null = null;
/** Whether {@link lastError}'s mismatch was read off a copy that is not whole. */
let lastIncomplete = false;
let retryAfterMs: number | null = null;
/**
 * The stamp the run in flight judged the remote by: what a verdict it reaches is about, for the
 * clock behind {@link SyncStatus.waitedOut}. One run's, set again by the next; it is never read
 * across a wake, and a verdict with none to go by restarts that clock rather than extending it.
 */
let judged: RemoteStamp | null = null;

export function configureSync(next: EngineDeps): void {
  deps = next;
}

/** Test seam: drop the injected dependencies and any pending debounce. */
export function resetSync(): void {
  if (debounce !== null) clearTimeout(debounce);
  if (probeTimer !== null) clearTimeout(probeTimer);
  debounce = null;
  probeTimer = null;
  deps = null;
  inFlight = null;
  rerun = false;
  rerunForce = false;
  held = null;
  forgetVerdict();
}

/**
 * Forget how the last run ended. Its error is about the backend it ran against, so a migration calls
 * this as it flips (§6.6): told that Chrome sync was full, somebody connected Drive, and the status
 * went on saying the storage was full — by then under Drive's name.
 */
export function forgetVerdict(): void {
  phase = 'idle';
  lastError = null;
  lastIncomplete = false;
  retryAfterMs = null;
  judged = null;
}

/**
 * A local change happened. Push it, once the burst it belongs to has settled.
 *
 * Debounced rather than immediate because a bulk tag of forty bookmarks is one revision but arrives
 * as one message, and because typing a note is a change per keystroke to everything upstream of the
 * repository's own coalescer.
 */
export function scheduleSync(delayMs: number = LOCAL_CHANGE_DEBOUNCE_MS): void {
  if (debounce !== null) clearTimeout(debounce);
  debounce = setTimeout(() => {
    debounce = null;
    void syncNow();
  }, delayMs);
}

/**
 * At most one freshness probe a minute, across every wake event (§13.4).
 *
 * The triggers are all the same question asked by different parts of the browser — the worker
 * woke, the machine came back from idle — and on Drive each one costs a network request. Sixty
 * seconds is the ceiling §13.4 sets. An unlock is the exception, and forces its probe past it.
 */
export const PROBE_INTERVAL_MS = 60_000;

/** `storage.session`: memory-backed, so it survives a worker teardown and not a browser restart. */
const PROBE_KEY = 'vm.probedAt';

let probeTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Probe once the worker has finished waking up.
 *
 * The timer lives here rather than at the service worker's module scope for the same reason the
 * debounce does: {@link resetSync} has to be able to cancel it. A timer nobody can cancel is one
 * that fires into whatever world exists when it comes due — which in a test suite is the next
 * test's browser, and in Chrome is an extension that has been reloaded underneath it.
 */
export function scheduleProbe(delayMs: number = LOCAL_CHANGE_DEBOUNCE_MS, force = false): void {
  if (probeTimer !== null) clearTimeout(probeTimer);
  probeTimer = setTimeout(() => {
    probeTimer = null;
    void probe(force);
  }, delayMs);
}

/**
 * A wake event happened; check whether the remote moved, but not too often.
 *
 * The last probe time lives in `storage.session` rather than in a module variable **because the
 * variable would be the thing being defended against**: MV3 tears the worker down every ~30 seconds,
 * so a module-scope timestamp resets exactly as often as the events this is coalescing arrive, and
 * the coalescing would do nothing at all in the field while passing every test.
 */
export async function probe(force = false): Promise<void> {
  try {
    const open = sessionWrites();
    // Every start of the worker and every wake from idle comes through here, the vault locked or
    // not, and each is a reading of the clock for the day's wait (§6.3). `storage.local` only.
    await noteClock();
    // A locked vault has nothing to sync and no key to sync it with, and — the part that matters —
    // INV-7 says `storage.session` is *empty* after a lock. Writing a probe timestamp into it a few
    // seconds later would put a key back in an area whose emptiness is the invariant.
    if ((await deps?.repository()) == null) return;
    const at = now();
    if (!force) {
      const last = (await chrome.storage.session.get(PROBE_KEY))[PROBE_KEY];
      if (typeof last === 'number' && at - last < PROBE_INTERVAL_MS) return;
    }
    // The same, for a lock that began after the vault was found open: its `clear()` may already
    // have run, and this write would land after it.
    if (!open()) return;
    await chrome.storage.session.set({ [PROBE_KEY]: at });
  } catch {
    // Same guard, and the same reason, as `attempt()` below: this is reached from a timer and from
    // browser events, and a timer can fire into a world that is no longer there — a worker torn
    // down between the wake and the deadline, an extension being reloaded. Nobody to report it to.
    return;
  }
  await syncNow();
}

/**
 * Run a sync, or join the one already running.
 *
 * Single-flight: concurrent triggers coalesce into one run, and a trigger that arrives *during* a
 * run schedules exactly one more afterwards — the run in flight peeked before that change existed
 * and cannot be assumed to have carried it. That one is forced when a trigger that joined asked to
 * be, and only then: the run in flight has already answered its own caller, and on Chrome sync its
 * push is itself a trigger. None starts while a migration holds the engine ({@link holdSync}); it
 * waits, and runs once that is over.
 */
export async function syncNow(options: SyncOptions = {}): Promise<SyncStatus> {
  while (held !== null) await held;
  if (inFlight !== null) {
    rerun = true;
    rerunForce ||= options.force === true;
    return await inFlight;
  }
  const run = (async () => {
    try {
      return await attempt(options.force === true);
    } finally {
      inFlight = null;
    }
  })();
  inFlight = run;
  const result = await run;
  if (rerun) {
    const force = rerunForce;
    rerun = false;
    rerunForce = false;
    return await syncNow({ force });
  }
  return result;
}

/**
 * Run a provider migration (§6.6) with the engine to itself: once the sync in flight is over, and
 * with every sync asked for meanwhile waiting until it is done.
 *
 * A migration that adopts the vault it finds writes the vault, its conflicts and then the base, as
 * a sync does, and nothing used to keep a sync from running beside it — `storage.onChanged` starts
 * one whenever another computer writes to Chrome sync. That run syncs through the backend being
 * left: conflicts it read before the adoption wrote its own go back over them, and a base it
 * records after the flip describes the wrong backend. A sync that waits runs afterwards, through
 * whichever backend the migration left in force.
 */
export async function holdSync<T>(task: () => Promise<T>): Promise<T> {
  while (held !== null) await held;
  let release: (() => void) | undefined;
  held = new Promise((resolve) => {
    release = resolve;
  });
  try {
    while (inFlight !== null) await inFlight;
    return await task();
  } finally {
    held = null;
    release?.();
  }
}

/** `open`: the lock check of the work asking, when that is a run (§5.5) — the usage is a request. */
export async function status(open = sessionWrites()): Promise<SyncStatus> {
  const settings = await readSettings();
  const meta = await readBaseMeta();
  const repo = await deps?.repository();
  const conflicts = repo === null || repo === undefined ? 0 : (await loadConflicts(repo.cipher())).length;
  const usage =
    repo === null || repo === undefined
      ? { usedBytes: 0, quotaBytes: 0 }
      : await usageOf(providerFor(settings.providerId, open));
  const waiting = lastError === 'REMOTE_UNFINISHED' || lastError === 'CORRUPT_REMOTE';
  return {
    phase: repo === null || repo === undefined ? 'locked' : conflicts > 0 ? 'conflict' : phase,
    providerId: settings.providerId,
    lastSyncedAt: meta?.syncedAt ?? null,
    conflicts,
    error: lastError,
    retryAfterMs,
    ...usage,
    waitedOut:
      repo !== null && repo !== undefined && waiting && (await waitedOn(settings.providerId)) !== null,
    incomplete: lastError === 'VAULT_MISMATCH' && lastIncomplete,
  };
}

/* ------------------------------------------------------------------ a copy waited on for a day */

/**
 * The record of a copy waited on under `providerId` for {@link WAIT_BEFORE_REPLACE_MS}, or `null`.
 *
 * Measured from a start nothing moves while the stamp stays, and that is never earlier than a reading
 * this clock has already taken: a clock set back reads earlier than it, which is no day past it, and
 * the offer cannot come early that way (§6.3).
 */
async function waitedOn(providerId: ProviderId): Promise<WaitingOn | null> {
  const record = await readWaitingOn();
  if (record?.providerId !== providerId) return null;
  return now() - record.since >= WAIT_BEFORE_REPLACE_MS ? record : null;
}

/** A stamp as the clock keys it: every field that moves when anyone writes the copy. */
function keyOf(stamp: RemoteStamp | null): string | null {
  if (stamp === null) return null;
  return `${String(stamp.vaultRev)}:${stamp.contentHash}:${stamp.version ?? ''}`;
}

/**
 * Keep the clock after a run that ended in `error` (§6.3).
 *
 * A verdict over the copy the record names leaves its start alone, and notes the reading; over any
 * other — another computer finished, or pushed, or tried to, or the provider changed — it starts
 * again. A verdict with nothing to key it to is not the same copy as anything, so the record goes.
 * Other failures say nothing about the copy and leave it as it is: a day offline is still a day.
 *
 * The copy is what the provider's {@link SyncProvider.fingerprint} says, where it has one: on
 * Chrome sync a push that never finishes leaves the header, and so the stamp, where it was, and a
 * computer cut short again — still holding the record to finish — had its copy offered for
 * replacing a day after the first time. Elsewhere it is the stamp the verdict was reached against,
 * or what a header that cannot be read carries instead.
 *
 * Starting again starts at the latest reading of this clock there is, not at what it reads now. A
 * clock set back reads earlier than times it has already read, and the correction that follows looks
 * exactly like a day going by: a copy that changed while it was behind was offered a minute after it
 * was first seen. The record being replaced holds the latest reading of its own wait, the last
 * successful sync's time is the latest of any wait that ended in one, and {@link noteClock}'s is the
 * latest the worker took, to within the hour, whenever it ran.
 */
async function noteWaiting(
  provider: SyncProvider,
  providerId: ProviderId,
  error: unknown,
): Promise<void> {
  if (!(error instanceof CorruptRemote) && !(error instanceof RemoteUnfinished)) return;
  let stamp: string | null;
  try {
    stamp =
      provider.fingerprint === undefined
        ? ((error instanceof CorruptRemote ? error.fingerprint : null) ?? keyOf(judged))
        : await provider.fingerprint();
  } catch {
    // Nothing to tell this copy from another by: not the same one as anything (above).
    stamp = null;
  }
  const record = await readWaitingOn();
  if (stamp === null) {
    if (record !== null) await clearWaitingOn();
    return;
  }
  const at = now();
  if (record?.providerId === providerId && record.stamp === stamp) {
    if (at > record.seen) await writeWaitingOn({ ...record, seen: at });
    return;
  }
  const since = Math.max(
    at,
    record?.seen ?? at,
    (await readBaseMeta())?.syncedAt ?? at,
    (await readClockSeen()) ?? at,
  );
  await writeWaitingOn({ providerId, stamp, since, seen: since });
}

/**
 * Note what this clock reads, for a wait started later (§6.3) — once it has moved on
 * {@link CLOCK_NOTE_STEP_MS} from the last note, and never back.
 *
 * Whenever the worker runs, the vault locked or not: every sync, the ones with nothing to do and the
 * ones that find the vault locked included; the probe every start of the worker and every wake from
 * idle runs; the housekeeping alarm; every lock. Those are the readings nothing else keeps. Taken by
 * syncs of an unlocked vault alone, a vault locked for days kept a note as old as its last sync, and
 * a clock set back past it brought the offer forward by those days: the worker replaced a push its
 * computer still held the record to finish. `storage.local` only, no network, and nothing on a
 * profile with no vault — a destroy leaves no `vm.` key for a waking worker to put back.
 *
 * Never moved back, so a reading taken while the clock ran ahead postpones every later wait here
 * until the clock passes it: a margin that lowered it would let a clock set back by more than that
 * margin through, and the postponing side deletes nothing (§6.3). Never throws.
 */
export async function noteClock(): Promise<void> {
  try {
    const at = now();
    const noted = await readClockSeen();
    if (noted !== null && at < noted + CLOCK_NOTE_STEP_MS) return;
    if ((await readHeader()) === null) return;
    await writeClockSeen(at);
  } catch {
    // A note about the time is not worth failing whatever is running for: the next one notes it.
  }
}

/**
 * Which offer to replace the synced copy a request confirms (§6.3, §6.5.1): another vault's copy,
 * found as `VAULT_MISMATCH`, or a copy of this vault waited on for a day.
 */
export type ReplaceOffer = 'mismatch' | 'waited-out';

/**
 * Replace the synced copy with this vault, when it is the copy the confirmed offer was for (§6.3,
 * §6.5.1).
 *
 * Two copies may be: another vault's, found as `VAULT_MISMATCH`, and a copy of this one that syncs
 * here have waited on for a day. The request says which one was offered, and only that one goes:
 * the two confirmations say different things are lost, and a page drawn before the copy turned into
 * the other — another vault taking the area over a copy waited on, or the reverse — had the worker
 * delete what nobody was told about, on Drive another vault's whole folder. The page may also be a
 * while old and the copy finished, pushed over or settled since, so the worker judges it again
 * rather than trusting the page: one sync, with the engine held so that nothing runs between it and
 * the removal, and for a waited-out copy one more look as the removal is about to start. Anything
 * else is answered with that sync's status, and nothing is removed.
 *
 * What goes is the area on Chrome sync. On Drive it is the whole folder for another vault, and the
 * vault file alone for this one: the pictures and icons beside it are this vault's. The base goes
 * once the copy has — a removal that failed leaves a remote the base still describes — and this
 * vault is then pushed into the space, as the first push to an empty backend is.
 *
 * A lock ends it, and is answered as one wherever it lands. The vault is asked for once more just
 * before the removal: the sync and the look since take time — on Drive, network round trips — and
 * the idle deadline, a panic lock or the focus lock landing in it removed the copy all the same. A
 * lock after the removal leaves the copy gone and this vault to be pushed by the sync unlocking
 * runs. A locked run reports the verdict from before the lock, which the page read as nothing
 * having been replaced.
 */
export async function replaceRemote(offer: ReplaceOffer): Promise<SyncStatus> {
  const open = sessionWrites();
  return await holdSync(async () => {
    const judgedNow = await attempt(false);
    if (judgedNow.phase === 'locked') return asLocked(judgedNow);
    const settings = await readSettings();
    const provider = providerFor(settings.providerId, open);
    try {
      let remove: () => Promise<void>;
      if (offer === 'mismatch' && judgedNow.error === 'VAULT_MISMATCH') {
        remove = async () => {
          if (provider.deleteRemote === undefined) await provider.disconnect();
          else await provider.deleteRemote();
        };
      } else if (
        offer === 'waited-out' &&
        judgedNow.waitedOut &&
        (await stillWaitedOut(provider, settings.providerId))
      ) {
        remove = async () => {
          if (provider.deleteLight === undefined) await provider.disconnect();
          else await provider.deleteLight();
        };
      } else {
        return judgedNow;
      }
      if ((await deps?.repository()) == null) return asLocked(await status(open));
      await remove();
    } catch (error) {
      fail(error);
      const current = await status(open);
      await deps?.onStatus?.(current);
      return current;
    }
    // The base says "this is what the remote has". After a deletion that is a lie, and a merge
    // that believed it would read whatever appears there next as every item deleted.
    await clearBase();
    const pushed = await attempt(true);
    return pushed.phase === 'locked' ? asLocked(pushed) : pushed;
  });
}

/** A locked answer to a replace: no verdict on the copy, which the page would take for one. */
function asLocked(current: SyncStatus): SyncStatus {
  return {
    ...current,
    phase: 'locked',
    error: 'VAULT_LOCKED',
    retryAfterMs: null,
    waitedOut: false,
    incomplete: false,
  };
}

/**
 * Whether the copy there now is the one the record has waited a day on: a fresh look, not a sync —
 * at the provider's fingerprint where it has one, as {@link noteWaiting} keyed it.
 */
async function stillWaitedOut(provider: SyncProvider, providerId: ProviderId): Promise<boolean> {
  const record = await waitedOn(providerId);
  if (record === null) return false;
  if (provider.fingerprint !== undefined) return (await provider.fingerprint()) === record.stamp;
  let stamp: string | null;
  try {
    stamp = keyOf(await provider.peek());
  } catch (error) {
    if (!(error instanceof CorruptRemote)) throw error;
    stamp = error.fingerprint;
  }
  return stamp === record.stamp;
}

/**
 * How much room the backend reports, or zeroes.
 *
 * Deliberately swallows: `usage()` is a network request on the Drive tier, so it fails whenever
 * Drive is disconnected, unauthorized or unreachable — and a status line that cannot say "sync needs
 * you to sign in again" because asking how full the disk is threw on the way to saying it would be
 * the failure reporting its own failure. The quota bar is absent; everything else still answers.
 */
async function usageOf(provider: SyncProvider): Promise<{ usedBytes: number; quotaBytes: number }> {
  try {
    return await provider.usage();
  } catch {
    return { usedBytes: 0, quotaBytes: 0 };
  }
}

/* ------------------------------------------------------------------ the run */

/**
 * One run, and the outer guard that makes {@link syncNow} incapable of rejecting.
 *
 * The guard is not belt-and-braces. A sync is reached from a timer, and a timer can fire into a
 * world that is no longer there: an MV3 worker torn down between the debounce and its deadline, an
 * extension being reloaded, a test swapping the `chrome` global out from under it. There is nobody
 * to report that to and nothing to retry it against — but an unhandled rejection from a background
 * task is noise in a console that is supposed to stay empty, and in a service worker it is noise
 * nobody will ever read.
 */
async function attempt(force: boolean): Promise<SyncStatus> {
  try {
    const open = sessionWrites();
    // Before the lock check: a sync that finds the vault locked is a reading of the clock too.
    await noteClock();
    const repo = await deps?.repository();
    if (repo === null || repo === undefined) {
      phase = 'locked';
      return await status(open);
    }

    const settings = await readSettings();
    const provider = providerFor(settings.providerId, open);
    lastError = null;
    lastIncomplete = false;
    retryAfterMs = null;
    judged = null;

    try {
      await provider.init();
      await run(repo, provider, settings.providerId, force);
      // Read first so that the ordinary run, with nothing waited on, writes nothing.
      if ((await readWaitingOn()) !== null) await clearWaitingOn();
    } catch (error) {
      fail(error);
      await noteWaiting(provider, settings.providerId, error);
    }

    const current = await status(open);
    await deps?.onStatus?.(current);
    return current;
  } catch (error) {
    fail(error);
    return {
      phase,
      providerId: 'chrome',
      lastSyncedAt: null,
      conflicts: 0,
      error: lastError,
      retryAfterMs: null,
      usedBytes: 0,
      quotaBytes: 0,
      waitedOut: false,
      incomplete: false,
    };
  }
}

/** Record a run's failure as the status reports it. */
function fail(error: unknown): void {
  phase = 'error';
  lastError = toSyncErrorCode(error);
  lastIncomplete = error instanceof VaultMismatch && error.incomplete;
  retryAfterMs = error instanceof RateLimited ? error.retryAfterMs : null;
}

/** The state machine proper. */
async function run(
  repo: VaultRepository,
  provider: SyncProvider,
  providerId: ProviderId,
  force: boolean,
): Promise<void> {
  const cipher = repo.cipher();
  // Anything the coalescer is still holding is part of "what this device has", and a push that
  // raced it would send a vault one edit behind and immediately need another round trip.
  await repo.flush();

  phase = 'peeking';
  const remote = await provider.peek();
  judged = remote;
  const meta = await readBaseMeta();
  const conflicts = await loadConflicts(cipher);
  const header = repo.header();

  if (remote === null) {
    // Nothing there yet: this device is the one that creates the remote vault.
    await publish(repo, provider, providerId, repo.items(), conflicts, header.vaultRev, null);
    return;
  }

  const remoteMoved = meta?.remoteHash !== remote.contentHash;
  const localMoved = meta?.lastSyncedRev !== header.vaultRev;

  if (!remoteMoved && !localMoved && !force) {
    phase = conflicts.length > 0 ? 'conflict' : 'idle';
    return;
  }

  let seen: RemoteStamp | null = remote;
  if (!remoteMoved) {
    try {
      await publish(repo, provider, providerId, repo.items(), conflicts, header.vaultRev, remote);
      return;
    } catch (error) {
      // Someone wrote between the peek and the push. Their stamp is on the error, so there is
      // nothing to re-read: fall straight through to the merge. A refusal with no stamp on it is
      // asked once more — Drive's `If-Match` 412 cannot say what it found, and a merge pushed
      // against "nothing there" would only be refused again.
      if (!(error instanceof PreconditionFailed)) throw error;
      seen = error.current ?? (await provider.peek());
      judged = seen;
    }
  }

  await reconcile(repo, provider, providerId, conflicts, seen, meta?.kdfSalt ?? null);
}

/**
 * Pull, merge, write, push.
 *
 * The pull is unconditional here even when the local side is clean: a "fast-path pull" that skipped
 * the merge would have to trust that `lastSyncedRev` describes the local vault exactly, and the one
 * case where it does not — a pending conflict, where the local side deliberately differs from what
 * was last pushed — is exactly the case where overwriting local would discard the user's version.
 * The merge is cheap and it is right in both cases.
 *
 * `seen` is a stamp read **before** the pull, and it is the only stamp this merge may push against
 * or record. Everything after the pull — decrypting, merging, rewriting every bucket locally — is
 * long enough for another device to push, and a stamp read after that describes a remote this merge
 * never saw: pushed against, it waves an overwrite of that device's work through the
 * compare-and-swap; recorded in the base, it tells the next run there is nothing new to pull. A
 * stamp from before the pull can only be as new as what was pulled or older, and older fails safe —
 * a refused push, or one more merge.
 *
 * `baseSalt` is the other half of the base: which wrapping of the key the remote held when it was
 * written. See {@link wrapSide}.
 */
async function reconcile(
  repo: VaultRepository,
  provider: SyncProvider,
  providerId: ProviderId,
  pending: readonly Conflict[],
  seen: RemoteStamp | null,
  baseSalt: string | null,
): Promise<void> {
  phase = 'pulling';
  const cipher = repo.cipher();

  let pulled;
  try {
    pulled = await provider.pullLight();
  } catch (error) {
    if (!(error instanceof CorruptRemote)) throw error;
    // Another vault's push cut short after it shrank a bucket leaves a pull like this too, and what
    // of it could be read says so when an empty bucket carries another key's tag. Only then: this
    // vault's own push over every bucket, cut short, leaves nothing to recognise either, and taken
    // for another vault its computer could not finish it and the overwrite answer was offered.
    if (error.readable !== null && (await repo.disowns(error.readable))) {
      throw new VaultMismatch('The synced vault was written by a different vault.', {
        cause: error,
        incomplete: true,
      });
    }
    await unfinished(repo, provider, providerId, pending, seen, error);
    return;
  }
  if (pulled === null) {
    await publish(repo, provider, providerId, repo.items(), pending, repo.header().vaultRev, null);
    return;
  }

  phase = 'merging';
  let remote: { items: ItemMap; settings: SyncedSettings };
  try {
    remote = await repo.openVault(pulled);
  } catch (error) {
    if (!(error instanceof CorruptVaultError)) throw error;
    // A remote in which nothing opens under this vault's key is not corruption — it is somebody
    // else's vault. Saying so is the difference between a status a user can act on and one that
    // retries forever without explaining itself. One in which something does is this vault, caught
    // between a push's buckets and its header.
    if (!(await repo.recognises(pulled))) {
      throw new VaultMismatch('The synced vault was written by a different vault.', { cause: error });
    }
    await unfinished(repo, provider, providerId, pending, seen, error);
    return;
  }

  const base = await loadBase(cipher);
  // The header the merge starts from: nothing is awaited between this and its own read of it.
  const local = repo.header();
  const settled = await mergeRemote(
    repo,
    provider,
    base,
    baseSalt,
    pulled.header,
    remote,
    pending,
    seen,
    () => noteReplaced(baseSalt, local, pulled.header),
  );
  await saveBase(cipher, settled.outbound, {
    lastSyncedRev: settled.vaultRev,
    providerId,
    syncedAt: now(),
    remoteHash: settled.remoteHash,
    kdfSalt: settled.kdfSalt,
  });
}

/**
 * A remote that is torn or cannot be read (§6.3): finished, if the push that left it so was this
 * device's own, and otherwise left exactly as it is — reported as a push another computer has not
 * finished on Chrome sync, and as a copy that cannot be read on Drive.
 *
 * It is never merged — what is there is part of a push whose other parts may not have arrived — and
 * never written over by a device that cannot open it. Its header is a revision some computer pushed
 * whole, which every computer that synced it holds as its base, and a copy that has not merged it
 * pushed over it reads on each of those as everything that revision did being undone.
 *
 * The device that made the push is the exception, because it is a device for which pushing again
 * undoes nothing: the remote under the torn bytes is one it had merged before it pushed. Its record,
 * `vm.pushStarted`, is how it knows — what it pushed over, not whose the torn bytes are — and only an
 * exact match will do: a push that failed before a byte left leaves its record too. On Chrome sync
 * the header never moved, so the record's `over` is the stamp the torn remote still shows, and the
 * provider then writes a kept bucket again only if the record names it. On Drive the new
 * `appProperties` arrived with half a body, so the file carries the record's revision; but revisions
 * are small numbers every computer counts up, and another computer's upload cut short at the same one
 * matches too. So the file must also be one `version` past the one this push went over: then what it
 * replaced is what this device had merged, whoever's upload it was — and one that was another
 * computer's is still on that computer, which merges it back once the file has moved on.
 */
async function unfinished(
  repo: VaultRepository,
  provider: SyncProvider,
  providerId: ProviderId,
  pending: readonly Conflict[],
  seen: RemoteStamp | null,
  cause: unknown,
): Promise<void> {
  const started = await readPushStarted();
  const mine =
    seen !== null &&
    started?.providerId === provider.id &&
    (provider.id === 'chrome'
      ? started.over === seen.contentHash
      : started.rev === seen.vaultRev && oneChangePast(started.overVersion, seen.version));
  if (!mine) {
    // A Drive file is replaced in one request and has no middle for an upload to be caught in, so
    // one nobody here can read is damaged — by an upload cut short, or by a tool. Only the computer
    // whose upload it was could say so, and it has just been asked; nothing else knows there is
    // such a computer, and "another device has not finished" sent people to wait for one that may
    // never have existed.
    if (provider.id === 'drive') {
      throw new CorruptRemote('The synced vault file cannot be read.', { cause });
    }
    throw new RemoteUnfinished('Another device has not finished pushing to the synced vault.', {
      cause,
    });
  }
  await publish(repo, provider, providerId, repo.items(), pending, repo.header().vaultRev, seen);
}

/**
 * Whether Drive's change count went from `before` to `after` in exactly one step. Anything else —
 * no count to start from, a file that has moved on further, a count that is not a number — is no.
 */
function oneChangePast(before: string | null, after: string | undefined): boolean {
  if (before === null || after === undefined) return false;
  if (!/^\d{1,15}$/u.test(before) || !/^\d{1,15}$/u.test(after)) return false;
  return Number(after) === Number(before) + 1;
}

/** What a merge left behind: what the remote now holds, at which revision, under which stamp. */
export interface Settled {
  readonly outbound: ItemMap;
  readonly vaultRev: number;
  readonly remoteHash: string;
  /** The salt of the wrapping the remote now holds, for the next base. See {@link wrapSide}. */
  readonly kdfSalt: string;
}

/** A merge worked out against the vault as it stands, with nothing written anywhere. */
export interface MergePlan {
  readonly merged: ItemMap;
  readonly conflicts: readonly Conflict[];
  /** What the remote is to hold: the merge, with the remote's side of every held conflict. */
  readonly outbound: ItemMap;
  readonly settings: SyncedSettings;
  readonly settingsMoved: boolean;
  /** Whether the merge changes the local item set, so open pages reload. */
  readonly changed: boolean;
}

/**
 * Work out what merging an opened remote into this vault would give, and write nothing.
 *
 * Exported for a migration to Chrome sync (§6.6), which has to know whether what it would push
 * fits before anything is written. Measuring it means sealing it, which is an `await`, so the plan
 * is for looking at and never for committing: an edit landing during that `await` would be lost
 * by a commit built on a plan made before it. {@link mergeRemote} plans again at the moment it
 * writes.
 */
export function planMerge(
  repo: VaultRepository,
  base: ItemMap | null,
  remoteHeader: VaultHeader,
  remote: { readonly items: ItemMap; readonly settings: SyncedSettings },
  pending: readonly Conflict[],
): MergePlan {
  const result = merge(base, repo.items(), remote.items, {
    now: now(),
    remoteDevice: remoteHeader.deviceId,
  });
  const conflicts = pendingAfter(pending, result, remote.items);

  // Preferences merge last-writer-wins per field and never raise a conflict (PLAN §9 Phase 10):
  // two devices disagreeing about a theme is not a disagreement worth interrupting anybody over.
  const localSettings = repo.syncedSettings();
  const settings = mergeSyncedSettings(localSettings, remote.settings);
  return {
    merged: result.merged,
    conflicts,
    outbound: outboundView(result.merged, conflicts),
    settings,
    settingsMoved: !sameSyncedSettings(settings, localSettings),
    changed: result.changed.length > 0,
  };
}

/**
 * Merge an opened remote into this vault, write the result here, and push it there unless the
 * remote already holds it — everything {@link reconcile} does after the pull except choosing the
 * base and recording the next one.
 *
 * Those two are left to the caller because a provider migration adopting a vault it found in the
 * backend it is moving to (§6.6) answers both differently: the stored base describes the backend
 * being left, and the next one must not be written until the flip to the new one has happened.
 * The order of writes is the engine's either way — local first, conflicts next, then the push —
 * and nothing is awaited between reading this vault and writing the merge over it. Open pages are
 * told between the conflicts and the push, for both callers, and so is `onMerged` — also when one of
 * the writes here was refused, with `recorded` false if the conflicts are then not stored. Whatever
 * fails from there on leaves this vault changed, which a migration that fails has to say.
 *
 * `baseSalt` is the wrapping of the key the base was written against (see {@link wrapSide}). A
 * migration passes one although its item base is null — the wrapping this device and the copy last
 * had in common, which is not always the one in `vm.baseMeta`: that describes the backend being
 * left (see `sharedWrapping` in migration.ts).
 */
export async function mergeRemote(
  repo: VaultRepository,
  provider: SyncProvider,
  base: ItemMap | null,
  baseSalt: string | null,
  remoteHeader: VaultHeader,
  remote: { readonly items: ItemMap; readonly settings: SyncedSettings },
  pending: readonly Conflict[],
  seen: RemoteStamp | null,
  onMerged?: (plan: MergePlan, recorded: boolean) => void | Promise<void>,
): Promise<Settled> {
  const cipher = repo.cipher();
  const header = repo.header();
  const plan = planMerge(repo, base, remoteHeader, remote, pending);
  const { merged, conflicts, outbound, settings, settingsMoved } = plan;
  const done = conflicts.length > 0 ? 'conflict' : 'idle';
  const wrap = wrapSide(baseSalt, header, remoteHeader);
  const write = async (next: VaultHeader): Promise<void> => {
    const writing = repo.replaceAll(merged, next, settings);
    // It takes the items before its first write, or not at all.
    const taken = repo.items() === merged;
    let recorded = false;
    try {
      await writing;
      if (settingsMoved) await adoptSettings(settings);
      await saveConflicts(cipher, conflicts);
      recorded = true;
    } finally {
      // Also when one of those was refused: the vault answers with the merge all the same, and the
      // next run finds nothing left to change. Before the push and not waited for: it may fail, and
      // a busy page may take its time. Asked of the vault in the same tick, so nothing is announced
      // after the lock that closed it (§6.3).
      if (taken) {
        if (plan.changed && !repo.locked) void deps?.onVaultChanged?.();
        await onMerged?.(plan, recorded);
      }
    }
  };

  /*
   * The remote already holds what we were about to send it.
   *
   * This is the case that decides whether two devices ever settle. Without it, every merge would
   * end in a push at a fresh revision, the other device would see a moved remote, merge, push back
   * at a fresher one, and the two would trade revisions forever without a single bookmark
   * changing. Adopting the remote's `vaultRev` verbatim here — rather than inventing a higher one —
   * is what lets both sides agree they are done.
   *
   * A password changed here and not there is the one difference the items cannot show, and adopting
   * the remote's header over it put the old wrapping back: the new password stopped opening the
   * vault and the old one opened it again. That is a push, like any other change of ours.
   */
  if (
    wrap === 'remote' &&
    sameItems(outbound, remote.items) &&
    sameSyncedSettings(settings, remote.settings)
  ) {
    await write(remoteHeader);
    phase = done;
    return {
      outbound,
      vaultRev: remoteHeader.vaultRev,
      remoteHash: seen?.contentHash ?? '',
      kdfSalt: remoteHeader.kdf.salt,
    };
  }

  const rev = Math.max(header.vaultRev, remoteHeader.vaultRev) + 1;
  await write(adoptHeader(header, remoteHeader, rev, wrap));
  const pushed = await push(repo, provider, outbound, rev, seen);
  phase = done;
  return {
    outbound,
    vaultRev: rev,
    remoteHash: pushed.stamp.contentHash,
    kdfSalt: pushed.kdfSalt,
  };
}

/**
 * Seal, push, and record the result as the new merge base.
 *
 * What goes out is {@link outboundView}: this device's vault with the *remote* side put back for
 * every unresolved conflict. That is §6.5 in one line — nothing is pushed for a conflicted item, so
 * the other device's answer survives untouched, while the rest of the vault keeps syncing normally.
 */
async function publish(
  repo: VaultRepository,
  provider: SyncProvider,
  providerId: ProviderId,
  items: ItemMap,
  conflicts: readonly Conflict[],
  vaultRev: number,
  expect: RemoteStamp | null,
): Promise<void> {
  const outbound = outboundView(items, conflicts);
  const pushed = await push(repo, provider, outbound, vaultRev, expect);

  const meta: BaseMeta = {
    lastSyncedRev: vaultRev,
    providerId,
    syncedAt: now(),
    remoteHash: pushed.stamp.contentHash,
    kdfSalt: pushed.kdfSalt,
  };
  await saveBase(repo.cipher(), outbound, meta);
  phase = conflicts.length > 0 ? 'conflict' : 'idle';
}

/** What a push sent, as far as the next base needs to know. */
interface Pushed {
  readonly stamp: RemoteStamp;
  /**
   * The salt of the wrapping that went out: read off the header as sealed rather than as it was
   * when the run began, because a password change landing in between goes out with the push.
   */
  readonly kdfSalt: string;
}

async function push(
  repo: VaultRepository,
  provider: SyncProvider,
  outbound: ItemMap,
  vaultRev: number,
  expect: RemoteStamp | null,
): Promise<Pushed> {
  phase = 'pushing';
  const vault = await repo.sealSnapshot(outbound, vaultRev);
  const stamp = await provider.pushLight(vault, expect, (index, sealed, tag) =>
    repo.bucketHolds(index, sealed, tag),
  );
  return { stamp, kdfSalt: vault.header.kdf.salt };
}

/**
 * Put a merged settings record into effect on this device.
 *
 * `vm.settings` is written here rather than left for the UI to notice, because the settings it
 * holds are read before the vault is unlocked — the lock screen honours the theme and the auto-lock
 * alarm is armed from the idle timeout. The two excluded fields (`sidebarWidth`/`detailWidth` and
 * `providerId`) survive untouched: `applySyncedSettings` only ever overwrites what travelled.
 */
async function adoptSettings(settings: SyncedSettings): Promise<void> {
  await writeSettings(applySyncedSettings(await readSettings(), settings));
  await deps?.onSettingsChanged?.();
}

/**
 * The header the merged vault commits under.
 *
 * `kdf` and `wrappedDek` are vault-global rather than per-device — they are how a password changed
 * on one machine reaches the others — and they come from the side {@link wrapSide} chose. Everything
 * else that identifies *this install*, `deviceId` above all, is preserved by `replaceAll`.
 */
function adoptHeader(
  local: VaultHeader,
  remote: VaultHeader,
  rev: number,
  wrap: 'local' | 'remote',
): VaultHeader {
  const keyed = wrap === 'remote' ? remote : local;
  return {
    ...local,
    kdf: keyed.kdf,
    wrappedDek: keyed.wrappedDek,
    bucketCount: (remote.vaultRev > local.vaultRev ? remote : local).bucketCount,
    createdAt: Math.min(local.createdAt, remote.createdAt),
    vaultRev: rev,
  };
}

/**
 * Which side's wrapping of the data key a merge keeps.
 *
 * Only a password change moves it, and every one draws a fresh salt, so the salt names the
 * wrapping. Which of two is newer is asked the way it is of an item (§6.4): against the base. The
 * side still holding the salt the base was written with did not change the password, and the other
 * did. Both having changed it is two new passwords nobody has reconciled, and the one already in the
 * sync area stands, as a conflicted item's remote side does (§6.5) — which is also what every later
 * merge of the two concludes, so they converge.
 *
 * A migration's adoption (§6.6) has no base for the copy it found, and passes the wrapping the two
 * last had in common instead: the copy's own when this device has held it and replaced it since, so
 * that this device's is kept, and otherwise the salt recorded against the backend being left. A copy
 * that differs from that may hold a change made on either side since the two parted; nothing here
 * can tell which, and it gets the same answer as both having changed.
 *
 * It used to be the side with the higher `vaultRev`, which counts edits. A device with as many
 * since the last sync as a password change makes, or more, put the old wrapping back on every
 * device, and the old password opened the vault while the new one was refused. It is still the
 * answer when nothing was recorded to measure against — a base an older build wrote, or no base.
 */
export function wrapSide(
  baseSalt: string | null,
  local: VaultHeader,
  remote: VaultHeader,
): 'local' | 'remote' {
  if (local.kdf.salt === remote.kdf.salt) return 'remote';
  if (baseSalt === null) return remote.vaultRev > local.vaultRev ? 'remote' : 'local';
  return remote.kdf.salt === baseSalt ? 'local' : 'remote';
}

/**
 * Keep the notice that a password change of this computer's own was just replaced by another
 * computer's, for the next wrong password here to say so (§6.3). Run by a sync's merge once it is
 * written, or a write of it refused, and before the push, which may fail; never by a migration's
 * adoption, whose base cannot prove the copy's wrapping another computer's.
 *
 * Its own change is a wrapping it made that no push has begun to carry (`vm.ownWrapping`, which a
 * push's first byte takes off), and not the base's. Off the base alone is not enough: a merge that
 * took another computer's wrapping and then failed to push leaves that too, with nothing changed
 * here — and so does a push of this computer's change that landed unseen, which another computer
 * may have taken and changed the password from since. The wrapping that replaced it must be none
 * this computer has held, or it is this computer's own coming back. A notice already naming the
 * wrapping replaced moves to the new one: nobody here has typed a password since. Never throws.
 */
async function noteReplaced(
  baseSalt: string | null,
  local: VaultHeader,
  remote: VaultHeader,
): Promise<void> {
  const mine = local.kdf.salt;
  const theirs = remote.kdf.salt;
  if (mine === theirs || wrapSide(baseSalt, local, remote) !== 'remote') return;
  const { own, notice, past } = await readWrappingRecords();
  const lost = baseSalt !== null && mine !== baseSalt && mine === own;
  if ((lost || notice === mine) && !past.includes(theirs)) await writePasswordNotice(theirs);
}

/* ------------------------------------------------------------------ adopting a synced vault */

/**
 * Is there a vault waiting in the sync area?
 *
 * One `peek()` — the header and nothing else, no ciphertext and no key. Asked by a profile that has
 * no vault of its own, to decide whether to offer *unlock* or *create*. Never throws: a backend
 * that cannot answer is not a reason to keep someone out of a screen, and the worst case is being
 * offered the create flow when a synced vault existed after all.
 */
export async function hasRemoteVault(): Promise<boolean> {
  try {
    const open = sessionWrites();
    const settings = await readSettings();
    return (await providerFor(settings.providerId, open).peek()) !== null;
  } catch {
    return false;
  }
}

/**
 * The provider this profile is currently syncing through, initialised.
 *
 * Exported for the heavy tier (Phase 11): thumbnails go to the same backend the vault does, and
 * `background/thumbs.ts` should not have to re-read the settings and construct one — that is how a
 * second cache of Drive file ids comes into existence. `init()` may fail (offline, unauthorized);
 * the caller decides what that means, and for a picture it means "not right now".
 */
export async function currentProvider(): Promise<SyncProvider> {
  const open = sessionWrites();
  const provider = providerFor((await readSettings()).providerId, open);
  await provider.init();
  return provider;
}

/**
 * The synced vault as ciphertext, with the stamp it was read at. `null` if there is none.
 *
 * `from` names the backend explicitly, and the case that needs it is a Drive connection that was
 * *refused*: `placeVault` found another vault there and left `providerId` on `chrome`, so a profile
 * asking "let me join the one in Drive instead" would otherwise be answered by Chrome sync.
 */
export async function fetchRemote(
  from?: ProviderId,
): Promise<{ vault: EncryptedVault; stamp: RemoteStamp } | null> {
  const open = sessionWrites();
  const provider = providerFor(from ?? (await readSettings()).providerId, open);
  await provider.init();
  const stamp = await provider.peek();
  if (stamp === null) return null;
  const vault = await provider.pullLight();
  return vault === null ? null : { vault, stamp };
}

/**
 * Record a freshly adopted vault as the merge base.
 *
 * Without this the next sync would see no base, treat every item as a local add, and push the whole
 * vault straight back at the device it just came from. With it, the first sync after adoption
 * correctly concludes there is nothing to do.
 */
export async function markAdopted(
  repo: VaultRepository,
  items: ItemMap,
  stamp: RemoteStamp,
  header: VaultHeader,
): Promise<void> {
  const settings = await readSettings();
  await saveBase(repo.cipher(), items, {
    lastSyncedRev: header.vaultRev,
    providerId: settings.providerId,
    syncedAt: now(),
    remoteHash: stamp.contentHash,
    kdfSalt: header.kdf.salt,
  });
}

/* ------------------------------------------------------------------ conflict resolution */

/**
 * What resolving a conflict does to the vault, expressed as the item the local side should hold.
 *
 * `mine` keeps what is already there and simply drops the record, which is what lets the next push
 * carry it: an item stops being overlaid with the remote side the moment its conflict is gone.
 * `theirs` adopts the other version. `both` keeps this device's and adds theirs beside it under a
 * fresh id, which is the only answer that loses nothing at all — and the only one available when
 * one side is a tombstone, where "keep both" would mean keeping a deletion.
 */
export function canKeepBoth(conflict: Conflict): boolean {
  return conflict.kind !== 'edit-delete';
}

export async function listConflicts(repo: VaultRepository): Promise<Conflict[]> {
  return await loadConflicts(repo.cipher());
}

/**
 * Answer conflicts: apply what `answer` makes of each record named, then drop those records.
 * Returns how many were answered; the caller pushes the answer with a forced sync, once this is over.
 *
 * The answers go in as one batch, which a single mutation that does not fit refuses whole. So each is
 * asked for over the vault as the ones before it will leave it: a folder one of them deletes takes
 * what is in it along, and one that another brings back is there to be moved into.
 *
 * With the engine to itself (§6.5): a run already going read the records before the answer, and
 * would write an answered one back — its merge finds the two sides still apart — or push the other
 * side under it. So the records are read once that run is over, and none starts until they are
 * written.
 */
export async function settleConflicts(
  repo: VaultRepository,
  ids: readonly string[],
  answer: (conflict: Conflict, items: ItemMap) => Mutation[],
): Promise<number> {
  return await holdSync(async () => {
    const chosen = (await listConflicts(repo)).filter((conflict) => ids.includes(conflict.id));
    const mutations: Mutation[] = [];
    let items = repo.items();
    for (const conflict of chosen) {
      const answered = answer(conflict, items);
      items = applyMutations(items, answered, { now: now(), rev: 0 }).items;
      mutations.push(...answered);
    }
    if (mutations.length > 0) {
      await repo.apply(mutations);
      await repo.flush();
    }
    if (chosen.length > 0) {
      await forgetConflicts(
        repo,
        chosen.map((conflict) => conflict.id),
      );
    }
    return chosen.length;
  });
}

/** Drop conflict records by item id, leaving the rest pending. */
export async function forgetConflicts(
  repo: VaultRepository,
  ids: readonly string[],
): Promise<Conflict[]> {
  const cipher = repo.cipher();
  const dropped = new Set(ids);
  const kept = (await loadConflicts(cipher)).filter((conflict) => !dropped.has(conflict.id));
  await saveConflicts(cipher, kept);
  return kept;
}

/* ------------------------------------------------------------------ plumbing */

export function toSyncErrorCode(error: unknown): SyncErrorCode {
  if (error instanceof QuotaExceeded) return 'QUOTA_EXCEEDED';
  if (error instanceof RateLimited) return 'RATE_LIMITED';
  if (error instanceof Offline) return 'OFFLINE';
  if (error instanceof AuthRequired) return 'AUTH_REQUIRED';
  if (error instanceof CorruptRemote) return 'CORRUPT_REMOTE';
  if (error instanceof PreconditionFailed) return 'PRECONDITION_FAILED';
  if (error instanceof VaultMismatch) return 'VAULT_MISMATCH';
  if (error instanceof RemoteUnfinished) return 'REMOTE_UNFINISHED';
  return 'UNKNOWN';
}

/**
 * The live provider for a settings value, built for one piece of work.
 *
 * Built each time rather than cached, because each carries `open`, the session's lock check as that
 * work began (§5.5): a token or a write budget kept in `storage.session` must not be put back by a
 * run a lock overtook, and a provider cached across that lock could not tell. Cheap, and holding
 * nothing that matters across a teardown — the Drive one's file ids live in `storage.local` and its
 * token in `storage.session`, so a worker Chrome killed mid-sync rebuilds them anyway.
 */
function providerFor(id: ProviderId, open: () => boolean): SyncProvider {
  const custom = deps?.provider;
  if (custom !== undefined) return custom(id);
  return id === 'drive'
    ? new DriveSyncProvider({ cipher: () => vaultCipher(), sessionWrites: open })
    : new ChromeSyncProvider({ budget: new WriteBudget({ sessionWrites: open }) });
}

/** The session's lock check for a piece of work starting now. Take it before the first `await`. */
function sessionWrites(): () => boolean {
  return deps?.sessionWrites?.() ?? (() => true);
}

/**
 * The unlocked vault's cipher, for the one thing on the Drive path that has to be sealed.
 *
 * `null` while the vault is locked, which is the honest answer and the one that makes a refresh
 * token unusable without the master password (§13.2). Never throws: this is asked for on a path
 * that already has to work when the vault is locked.
 */
async function vaultCipher(): Promise<VaultCipher | null> {
  try {
    return (await deps?.repository())?.cipher() ?? null;
  } catch {
    return null;
  }
}

function now(): number {
  return (deps?.now ?? Date.now)();
}

