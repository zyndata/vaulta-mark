/**
 * `chrome.storage.local` — the working copy (ARCHITECTURE §5.1).
 *
 * The app reads and writes here; the sync providers are transport (D17). Keeping the two apart is
 * what keeps UI latency off the sync path and gives the merge engine a stable local snapshot to
 * work against.
 *
 * **Nothing in this file may write vault content in the clear (INV-6).** The header is the single
 * documented exception, and only because the KDF parameters are what we need in order to derive the
 * key — they cannot themselves sit behind it. Everything else arrives already sealed, and this
 * module's only contribution is base64url: `chrome.storage.local` JSON-serialises its values, so a
 * `Uint8Array` handed to it comes back as `{"0":12,"1":…}` — five bytes of storage per byte of
 * ciphertext, and a silent shape change on the way back out.
 */

import { fromBase64Url, toBase64Url, type Bytes } from '../crypto/codec.js';
import { CorruptVaultError } from '../crypto/errors.js';
import { sha256 } from '../crypto/hash.js';
import { KDF_ALGORITHM } from '../crypto/kdf.js';
import {
  DEFAULT_ONBOARDING,
  DEFAULT_SETTINGS,
  DETAIL_WIDTH,
  SIDEBAR_WIDTH,
  VAULT_MAGIC,
  clampPaneWidth,
  isPopupView,
  isSortKey,
  isToolbarIconId,
  normalizeToolbarTitle,
  type BaseMeta,
  type BucketMeta,
  type OnboardingRecord,
  type PaneWidth,
  type RollbackMeta,
  type VaultHeader,
  type VaultSettings,
} from '../vault/types.js';

/** Every key VaultaMark owns in `storage.local`. Phase 3 writes the first five. */
export const LOCAL_KEYS = {
  meta: 'vm.meta',
  bucketPrefix: 'vm.buckets.',
  base: 'vm.base',
  baseMeta: 'vm.baseMeta',
  settings: 'vm.settings',
  thumbPrefix: 'vm.thumbs.',
  thumbsLru: 'vm.thumbsLru',
  /**
   * What Drive is on record as holding for one picture, under its item id (§5.1): one key per entry,
   * so a note writes its own. Read by a repair, or a save, short of room.
   */
  thumbsOnDrivePrefix: 'vm.thumbsOnDrive.',
  /** One host's favicon, under its keyed name — never under the host (§10.1). */
  iconPrefix: 'vm.icons.',
  iconsLru: 'vm.iconsLru',
  /** The same as `thumbsOnDrivePrefix`, for one stored favicon, under its keyed name. */
  iconsOnDrivePrefix: 'vm.iconsOnDrive.',
  conflicts: 'vm.conflicts',
  /** The one-shot undo behind a replace-mode import. Sealed; expires after 24 hours (Phase 8). */
  rollback: 'vm.rollback',
  rollbackMeta: 'vm.rollbackMeta',
  onboarding: 'vm.onboarding',
  /** The history-cleanup queue's sealed copy (§9), for a session that ends before its lock drains it. */
  historyQueue: 'vm.historyQueue',
  /** The salts of wrappings of the data key this install has replaced (§6.3). */
  pastSalts: 'vm.pastSalts',
  /** The salt of the wrapping the last password change on this install made (§6.3). */
  ownWrapping: 'vm.ownWrapping',
  /** A password change made here that another computer's replaced, not yet told (§6.3). */
  passwordNotice: 'vm.passwordNotice',
  /** A push to the sync backend this install began writing and has not seen land (§6.3). */
  pushStarted: 'vm.pushStarted',
  /** A synced copy this install's syncs have found torn or unreadable, and since when (§6.3). */
  waitingOn: 'vm.waitingOn',
  /** The latest reading of this install's clock the worker has noted (§6.3). */
  clockSeen: 'vm.clockSeen',
  /** What a repair at unlock replaced, byte for byte (§5.4.2). Local only, read by nothing. */
  setAside: 'vm.setAside',
  /** A repair at unlock the person has not been told about yet (§5.4.2). No content. */
  repairNotice: 'vm.repairNotice',
  /**
   * The Drive connection (§13.2), read and written by `sync/drive/record.ts`. Named here because the
   * records of what Drive holds are kept only while it is on record.
   */
  drive: 'vm.drive',
} as const;

export function bucketKey(index: number): string {
  return `${LOCAL_KEYS.bucketPrefix}${index}`;
}

/* ------------------------------------------------------------------ header */

export async function readHeader(): Promise<VaultHeader | null> {
  const raw = (await area().get(LOCAL_KEYS.meta))[LOCAL_KEYS.meta];
  return raw === undefined ? null : parseHeader(raw);
}

export async function writeHeader(header: VaultHeader): Promise<void> {
  await area().set({ [LOCAL_KEYS.meta]: header });
}

/**
 * Validate a stored header.
 *
 * This is the first thing that runs against bytes we did not just produce, and everything after it
 * trusts the result — so it checks shape rather than assuming it. A **newer** `schemaVersion` is
 * deliberately *not* rejected here: `repo.unlock()` raises `UnsupportedSchemaError` for that, with
 * the version numbers the UI needs to explain itself.
 */
export function parseHeader(raw: unknown): VaultHeader {
  if (raw === null || typeof raw !== 'object') {
    throw new CorruptVaultError('Vault header is not an object.');
  }
  const header = raw as Record<string, unknown>;
  if (header['magic'] !== VAULT_MAGIC) {
    throw new CorruptVaultError('Stored data is not a VaultaMark vault header.');
  }
  for (const field of [
    'schemaVersion',
    'vaultRev',
    'bucketCount',
    'createdAt',
    'updatedAt',
  ] as const) {
    if (typeof header[field] !== 'number' || !Number.isFinite(header[field])) {
      throw new CorruptVaultError(`Vault header is missing a numeric "${field}".`);
    }
  }
  if (typeof header['deviceId'] !== 'string') {
    throw new CorruptVaultError('Vault header is missing a device id.');
  }

  const kdf = header['kdf'];
  if (
    kdf === null ||
    typeof kdf !== 'object' ||
    typeof (kdf as Record<string, unknown>)['iterations'] !== 'number' ||
    typeof (kdf as Record<string, unknown>)['salt'] !== 'string'
  ) {
    throw new CorruptVaultError('Vault header has no usable KDF parameters.');
  }
  // Checked against the value rather than merely against `string`, because `VaultHeader.kdf.alg` is
  // that one literal type and the cast at the bottom of this function is what makes it true. A
  // header saying anything else would type as the algorithm we support while being something else —
  // which callers, quite reasonably, then decline to re-check.
  if ((kdf as Record<string, unknown>)['alg'] !== KDF_ALGORITHM) {
    throw new CorruptVaultError('Vault header names an unsupported key-derivation algorithm.');
  }

  const wrapped = header['wrappedDek'];
  if (
    wrapped === null ||
    typeof wrapped !== 'object' ||
    typeof (wrapped as Record<string, unknown>)['iv'] !== 'string' ||
    typeof (wrapped as Record<string, unknown>)['ct'] !== 'string'
  ) {
    throw new CorruptVaultError('Vault header has no usable wrapped data key.');
  }

  const buckets = header['buckets'];
  if (!Array.isArray(buckets)) {
    throw new CorruptVaultError('Vault header has no bucket table.');
  }
  for (const meta of buckets) {
    if (
      meta === null ||
      typeof meta !== 'object' ||
      typeof (meta as BucketMeta).i !== 'number' ||
      typeof (meta as BucketMeta).rev !== 'number' ||
      typeof (meta as BucketMeta).parts !== 'number' ||
      typeof (meta as BucketMeta).tag !== 'string'
    ) {
      throw new CorruptVaultError('Vault header has a malformed bucket entry.');
    }
  }

  // Every field above has been checked individually; the cast records that, and there is no
  // narrowing left for a type predicate to do.
  return raw as VaultHeader;
}

/* ------------------------------------------------------------------ buckets */

/** Read one sealed bucket. `null` means the bucket is empty and was never stored. */
export async function readBucket(index: number): Promise<Bytes | null> {
  const key = bucketKey(index);
  const raw = (await area().get(key))[key];
  if (raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw new CorruptVaultError(`Stored bucket ${index} is not a base64url string.`);
  }
  return fromBase64Url(raw);
}

/** Read several buckets in one call. Missing ones are simply absent from the result. */
export async function readBuckets(indices: Iterable<number>): Promise<Map<number, Bytes>> {
  const wanted = [...indices];
  const stored = await area().get(wanted.map(bucketKey));
  const out = new Map<number, Bytes>();
  for (const index of wanted) {
    const raw = stored[bucketKey(index)];
    if (raw === undefined) continue;
    if (typeof raw !== 'string') {
      throw new CorruptVaultError(`Stored bucket ${index} is not a base64url string.`);
    }
    out.set(index, fromBase64Url(raw));
  }
  return out;
}

/**
 * Write sealed buckets **and the header that describes them in one `set`**, then delete the
 * buckets that became empty (ARCHITECTURE §5.4.1).
 *
 * One call is what lets a flush survive the worker dying in the middle of it. Storage keeps one
 * copy of a bucket, overwritten in place, so a header that lags behind its buckets points at
 * nothing that still exists: a bucket stored without its header, or a header without its bucket,
 * fails the integrity check on every later open, and a vault that will not open cannot be unlocked,
 * adopted over or destroyed from inside the extension. Chrome writes the keys of one `set` as a
 * single LevelDB batch, so either the revision lands whole or the previous one is still there.
 *
 * Removals come after, because nothing sets and removes in one call. Stopped between the two, the
 * header already says the bucket is empty and an open never reads it; the bytes stay until that
 * bucket is next written.
 */
export async function writeBucketsWithHeader(
  sealed: ReadonlyMap<number, Bytes | null>,
  header: VaultHeader,
): Promise<void> {
  const updates: Record<string, unknown> = {};
  const removals: string[] = [];
  for (const [index, bytes] of sealed) {
    if (bytes === null) removals.push(bucketKey(index));
    else updates[bucketKey(index)] = toBase64Url(bytes);
  }
  updates[LOCAL_KEYS.meta] = header;
  await setVault(updates);
  if (removals.length > 0) await area().remove(removals);
}

/**
 * `vm.meta`, the named buckets and any untold repair notice as stored, unparsed, in **one** `get` —
 * so a write landing in between cannot make a whole vault look torn (§5.4.2).
 */
export async function readStoredVault(
  indices: Iterable<number>,
): Promise<Record<string, unknown>> {
  return area().get([LOCAL_KEYS.meta, LOCAL_KEYS.repairNotice, ...[...indices].map(bucketKey)]);
}

/** What a repair at unlock is to tell the person (§5.4.2). Never anything the vault holds. */
export interface RepairNotice {
  readonly missing: boolean;
  /** It removed cached pictures or icons to make its room. */
  readonly evicted: boolean;
}

/**
 * Read a stored notice. Only a repair writes one, so anything here that is not one is damage, and
 * "some bookmarks may be missing" is the side of the sentence to be wrong on. "Pictures were
 * removed" is said only when a repair wrote it: wrongly, it sends the person to refresh for nothing.
 */
export function parseRepairNotice(raw: unknown): RepairNotice | null {
  if (raw === undefined) return null;
  const { missing, evicted } =
    raw !== null && typeof raw === 'object' ? (raw as Partial<Record<string, unknown>>) : {};
  return { missing: missing !== false, evicted: evicted === true };
}

/**
 * The repaired header and what the person is to be told about it, in **one** `set` (§5.4.2): a
 * header that lands without its notice is a repair nobody hears of if the unlock goes no further.
 */
export async function writeRepairedHeader(
  header: VaultHeader,
  notice: RepairNotice,
): Promise<void> {
  await area().set(repairedHeaderRecord(header, notice));
}

function repairedHeaderRecord(header: VaultHeader, notice: RepairNotice): Record<string, unknown> {
  return { [LOCAL_KEYS.meta]: header, [LOCAL_KEYS.repairNotice]: notice };
}

/**
 * Take the untold notice off disk, if there is one: the caller is the one that says it (§5.4.2).
 * A read and then a removal, so two at once would both find it: `repair.ts` runs it in its queue.
 */
export async function takeRepairNotice(): Promise<RepairNotice | null> {
  const notice = parseRepairNotice(
    (await area().get(LOCAL_KEYS.repairNotice))[LOCAL_KEYS.repairNotice],
  );
  if (notice !== null) await area().remove(LOCAL_KEYS.repairNotice);
  return notice;
}

/** Keep what a repair replaces, under `vm.setAside`, before the repair is written (§5.4.2). */
export async function writeSetAside(records: Record<string, unknown>): Promise<void> {
  await area().set(setAsideRecord(records));
}

function setAsideRecord(records: Record<string, unknown>): Record<string, unknown> {
  return { [LOCAL_KEYS.setAside]: records };
}

/* ------------------------------------------------------------------ merge base (Phase 7) */

export async function readBase(): Promise<Bytes | null> {
  const raw = (await area().get(LOCAL_KEYS.base))[LOCAL_KEYS.base];
  if (raw === undefined) return null;
  if (typeof raw !== 'string') throw new CorruptVaultError('Stored merge base is not base64url.');
  return fromBase64Url(raw);
}

export async function writeBase(sealed: Bytes, meta: BaseMeta): Promise<void> {
  await setVault({ [LOCAL_KEYS.base]: toBase64Url(sealed), [LOCAL_KEYS.baseMeta]: meta });
}

export async function readBaseMeta(): Promise<BaseMeta | null> {
  const raw = (await area().get(LOCAL_KEYS.baseMeta))[LOCAL_KEYS.baseMeta];
  return raw === undefined ? null : (raw as BaseMeta);
}

/** Forget the merge base. The next sync then treats the remote as unrelated and merges from `null`. */
export async function clearBase(): Promise<void> {
  await area().remove([LOCAL_KEYS.base, LOCAL_KEYS.baseMeta]);
}

/* ------------------------------------------------------------------ replaced wrappings */

/** A password changes a handful of times in a vault's life; this bounds a record nothing prunes. */
const PAST_SALTS_KEPT = 32;

/**
 * `vm.pastSalts` — the `kdf.salt` of every wrapping of the data key this install has held and then
 * replaced, oldest first (ARCHITECTURE §6.3).
 *
 * Every wrapping draws a fresh salt, so a copy holding one of these is older than this install's own
 * wrapping, whichever backend it turns up in and whoever wrote it last. That is the one thing a
 * migration's adoption cannot read off the merge base, which describes the backend being left.
 * Kept apart from `vm.baseMeta`, which every flip clears for the backend it moves to: this is about
 * the install, not about a backend. Plaintext for the reason `vm.meta` is: a salt is public, and
 * each of these sat in `vm.meta` once.
 *
 * Never throws, and anything unreadable is an empty record: what that costs is a later migration's
 * knowledge of a wrapping, and it falls back to the base.
 */
export async function readPastSalts(): Promise<readonly string[]> {
  try {
    const raw = (await area().get(LOCAL_KEYS.pastSalts))[LOCAL_KEYS.pastSalts];
    return saltsOf(raw);
  } catch {
    return [];
  }
}

function saltsOf(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((salt): salt is string => typeof salt === 'string') : [];
}

/**
 * Note a wrapping this install is replacing, before the replacement reaches `vm.meta`: a crash
 * between the two leaves the salt still in use on the record, which is harmless, because a copy
 * holding the same wrapping as this install is never asked which is the newer.
 *
 * `made` is the replacement, when a password change here made it: `vm.ownWrapping`, in the same
 * `set`, which is how a merge tells a change of this install's own from a wrapping it took from
 * another (§6.3). One that does not land names a salt nothing holds.
 *
 * Never throws either. Failing a password change or a merge because the note beside it could not be
 * written would cost more than the note is worth — here, a sentence the next wrong password says.
 */
export async function rememberPastSalt(salt: string, made?: string): Promise<void> {
  try {
    const kept = (await readPastSalts()).filter((past) => past !== salt);
    kept.push(salt);
    await area().set({
      [LOCAL_KEYS.pastSalts]: kept.slice(-PAST_SALTS_KEPT),
      ...(made === undefined ? {} : { [LOCAL_KEYS.ownWrapping]: made }),
    });
  } catch {
    /* see readPastSalts: the record is a help to a migration, not something it depends on */
  }
}

/* ------------------------------------------------------------------ a password change that lost */

/**
 * What a merge reads to tell whether the wrapping it is replacing was a password change of this
 * install's own that never reached the sync area (ARCHITECTURE §6.3), in one `get`: `own` is
 * `vm.ownWrapping`, the salt of the wrapping the last password change here made; `notice` is the
 * salt `vm.passwordNotice` names — the wrapping, from another computer, that replaced such a change
 * and that nobody here has been told of yet; `past` is `vm.pastSalts`.
 *
 * Plaintext for the reason `vm.meta` is: a salt is public, and each of these is or was in it. Never
 * throws, and anything unreadable is no record: what that costs is a sentence, never a password.
 */
export async function readWrappingRecords(): Promise<{
  readonly own: string | null;
  readonly notice: string | null;
  readonly past: readonly string[];
}> {
  let stored: Record<string, unknown> = {};
  try {
    stored = await area().get([
      LOCAL_KEYS.ownWrapping,
      LOCAL_KEYS.passwordNotice,
      LOCAL_KEYS.pastSalts,
    ]);
  } catch {
    /* no record: see above */
  }
  const own = stored[LOCAL_KEYS.ownWrapping];
  const notice = (stored[LOCAL_KEYS.passwordNotice] as { salt?: unknown } | null | undefined)?.salt;
  return {
    own: typeof own === 'string' ? own : null,
    notice: typeof notice === 'string' ? notice : null,
    past: saltsOf(stored[LOCAL_KEYS.pastSalts]),
  };
}

/**
 * `null` takes the notice off: a password proven right here, by whoever typed it, knows which one
 * opens the vault. Never throws either way.
 */
export async function writePasswordNotice(salt: string | null): Promise<void> {
  try {
    if (salt === null) await area().remove(LOCAL_KEYS.passwordNotice);
    else await area().set({ [LOCAL_KEYS.passwordNotice]: { salt } });
  } catch {
    /* a notice that is not written is a sentence not said; one not removed names a wrapping that a
       later change replaces, or one the person can open with what the sentence tells them */
  }
}

/* ------------------------------------------------------------------ an unfinished push */

/**
 * `vm.pushStarted` — a push this install began writing to its sync backend and has not seen land
 * (ARCHITECTURE §6.3).
 *
 * A push is the only write whose half-way state other computers can see, and they cannot tell an
 * unfinished push from anything else that leaves the remote torn. The computer that made it can,
 * with this: `over` is the stamp it was pushing over, `overVersion` Drive's own change count for
 * the file it was replacing (`null` on Chrome sync, which keeps none, and for a push that created
 * the file), `rev` the revision it carried, and `touched` the buckets a Chrome-sync push writes or
 * removes parts of — the only ones it can have left torn (empty on Drive, whose upload is the whole
 * file). No content, so nothing sealed, and nothing of it leaves this install.
 */
export interface PushStarted {
  readonly providerId: VaultSettings['providerId'];
  readonly over: string | null;
  readonly overVersion: string | null;
  readonly rev: number;
  readonly touched: readonly number[];
}

/** Never throws: an unreadable record is no record, and the remote is waited for like any other. */
export async function readPushStarted(): Promise<PushStarted | null> {
  try {
    const raw: unknown = (await area().get(LOCAL_KEYS.pushStarted))[LOCAL_KEYS.pushStarted];
    if (typeof raw !== 'object' || raw === null) return null;
    const { providerId, over, overVersion = null, rev, touched = [] } = raw as Record<string, unknown>;
    if (providerId !== 'chrome' && providerId !== 'drive') return null;
    if (over !== null && typeof over !== 'string') return null;
    // Absent is `null`, which on Drive matches no file: a record from before it was kept is waited
    // on rather than trusted. The same for `touched`: absent, it names no bucket to write again.
    if (overVersion !== null && typeof overVersion !== 'string') return null;
    if (typeof rev !== 'number') return null;
    if (!Array.isArray(touched) || !touched.every(isBucketIndex)) return null;
    return { providerId, over, overVersion, rev, touched };
  } catch {
    return null;
  }
}

function isBucketIndex(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

/**
 * Written before a push's first byte, and allowed to throw: a push that went out unrecorded and was
 * then cut short is one no computer would ever finish.
 *
 * `carries` is the salt of the wrapping the push carries. When it is `vm.ownWrapping`, that record
 * goes first (§6.3): from here on the change may be in the sync area whatever answer comes back — an
 * upload Drive applied before the connection dropped, a push that landed and whose base was never
 * written — and a merge that still took it for a change never synced would tell this computer its
 * change lost when another computer had taken it and changed the password from it since. Allowed to
 * throw for the same reason as the record.
 *
 * Saved as the vault is, making its room when refused for it (§5.1): it is a new key at every push,
 * so a storage the saves have walked to its last bytes refuses it while they still land.
 */
export async function writePushStarted(record: PushStarted, carries?: string): Promise<void> {
  if (
    carries !== undefined &&
    (await area().get(LOCAL_KEYS.ownWrapping))[LOCAL_KEYS.ownWrapping] === carries
  ) {
    await area().remove(LOCAL_KEYS.ownWrapping);
  }
  await setVault({ [LOCAL_KEYS.pushStarted]: record });
}

/**
 * Once the push has landed. Never throws: a record left behind matches no remote that follows — the
 * header it names has been replaced (Chrome sync), or the file has moved on from the one change past
 * it that a cut-short upload of this push would be (Drive).
 */
export async function clearPushStarted(): Promise<void> {
  try {
    await area().remove(LOCAL_KEYS.pushStarted);
  } catch {
    /* see above */
  }
}

/* ------------------------------------------------------------------ a synced copy waited on */

/**
 * `vm.waitingOn` — a synced copy this install's syncs have found torn or unreadable (§6.3): the
 * provider, the copy they found, the time the wait on it is measured from, and the latest time a
 * sync here found it so.
 *
 * The clock behind offering to replace a copy nobody finishes. `stamp` is a fingerprint of the
 * remote and never its contents. `since` is never moved while the copy stays, and `seen` is the
 * latest reading of the clock this wait has taken: a record started again starts no earlier than
 * it, which is what keeps a clock set back from bringing the offer forward. Local bookkeeping,
 * nothing sealed, and nothing of it leaves this install.
 */
export interface WaitingOn {
  readonly providerId: VaultSettings['providerId'];
  readonly stamp: string;
  readonly since: number;
  readonly seen: number;
}

/** Never throws: an unreadable record is no record, and the wait starts again from the next sync. */
export async function readWaitingOn(): Promise<WaitingOn | null> {
  try {
    const raw: unknown = (await area().get(LOCAL_KEYS.waitingOn))[LOCAL_KEYS.waitingOn];
    if (typeof raw !== 'object' || raw === null) return null;
    const { providerId, stamp, since, seen = since } = raw as Record<string, unknown>;
    if (providerId !== 'chrome' && providerId !== 'drive') return null;
    if (typeof stamp !== 'string' || stamp === '') return null;
    if (typeof since !== 'number' || !Number.isFinite(since)) return null;
    if (typeof seen !== 'number' || !Number.isFinite(seen)) return null;
    // A reading later than the start is the only kind there can be; one earlier says nothing more.
    return { providerId, stamp, since, seen: Math.max(since, seen) };
  } catch {
    return null;
  }
}

/**
 * Never throws either: a record that could not be written is a wait that starts again later, and
 * a sync is not to fail over its bookkeeping.
 */
export async function writeWaitingOn(record: WaitingOn): Promise<void> {
  try {
    await area().set({ [LOCAL_KEYS.waitingOn]: record });
  } catch {
    /* see above */
  }
}

/** Once the copy has synced, or the provider changed. Never throws. */
export async function clearWaitingOn(): Promise<void> {
  try {
    await area().remove(LOCAL_KEYS.waitingOn);
  } catch {
    /* a record left behind names a stamp no later verdict will match, or a provider not in force */
  }
}

/**
 * `vm.clockSeen` — the latest reading of this install's clock the worker has noted (§6.3).
 *
 * What a wait on a copy is started no earlier than, so that a clock set back and then put right
 * does not read as a day gone by. The engine decides when to note one; this only keeps it. Never
 * throws, and anything unreadable is no note: what that costs is the floor under the next wait,
 * which then starts at the other readings §6.3 names.
 */
export async function readClockSeen(): Promise<number | null> {
  try {
    const raw: unknown = (await area().get(LOCAL_KEYS.clockSeen))[LOCAL_KEYS.clockSeen];
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** Never throws either: nothing that notes the time is to fail over it. */
export async function writeClockSeen(at: number): Promise<void> {
  try {
    await area().set({ [LOCAL_KEYS.clockSeen]: at });
  } catch {
    /* the next note takes it again */
  }
}

/* ------------------------------------------------------------------ conflicts (Phase 7) */

/**
 * The pending conflicts, sealed.
 *
 * Encrypted for the same reason the buckets are: a conflict record carries both versions of a
 * bookmark in full — its title, its URL, its note — and INV-6 does not have an exception for
 * "temporarily, while the user decides".
 */
export async function readConflicts(): Promise<Bytes | null> {
  const raw = (await area().get(LOCAL_KEYS.conflicts))[LOCAL_KEYS.conflicts];
  if (raw === undefined) return null;
  if (typeof raw !== 'string') throw new CorruptVaultError('Stored conflicts are not base64url.');
  return fromBase64Url(raw);
}

export async function writeConflicts(sealed: Bytes | null): Promise<void> {
  if (sealed === null) await area().remove(LOCAL_KEYS.conflicts);
  else await setVault({ [LOCAL_KEYS.conflicts]: toBase64Url(sealed) });
}

/* ------------------------------------------------------------------ rollback (Phase 8) */

/**
 * The pre-replace snapshot behind a replace-mode import, and the plaintext note of when it expires.
 *
 * Sealed for the same reason the merge base is: it is a whole copy of the item set. The metadata
 * beside it is two timestamps and nothing else, so it can be read — "is there an undo, and until
 * when?" — without a key.
 */
export async function readRollback(): Promise<Bytes | null> {
  const raw = (await area().get(LOCAL_KEYS.rollback))[LOCAL_KEYS.rollback];
  if (raw === undefined) return null;
  if (typeof raw !== 'string') throw new CorruptVaultError('Stored rollback is not base64url.');
  return fromBase64Url(raw);
}

export async function readRollbackMeta(): Promise<RollbackMeta | null> {
  const raw = (await area().get(LOCAL_KEYS.rollbackMeta))[LOCAL_KEYS.rollbackMeta];
  if (raw === null || typeof raw !== 'object') return null;
  const meta = raw as Partial<RollbackMeta>;
  if (typeof meta.createdAt !== 'number' || typeof meta.expiresAt !== 'number') return null;
  return { createdAt: meta.createdAt, expiresAt: meta.expiresAt };
}

export async function writeRollback(sealed: Bytes, meta: RollbackMeta): Promise<void> {
  await setVault({
    [LOCAL_KEYS.rollback]: toBase64Url(sealed),
    [LOCAL_KEYS.rollbackMeta]: meta,
  });
}

export async function clearRollback(): Promise<void> {
  await area().remove([LOCAL_KEYS.rollback, LOCAL_KEYS.rollbackMeta]);
}

/* ------------------------------------------------------------------ the history queue (§9) */

/**
 * The hosts "clear this site afterwards" queued, sealed (base64url, `purpose: 'history'`): what keeps
 * that promise past Chrome closing before the vault locks. Opened by the caller; not a string is none.
 */
export async function readHistoryRecord(): Promise<string | null> {
  const raw = (await area().get(LOCAL_KEYS.historyQueue))[LOCAL_KEYS.historyQueue];
  return typeof raw === 'string' ? raw : null;
}

export async function writeHistoryRecord(sealed: string | null): Promise<void> {
  if (sealed === null) await area().remove(LOCAL_KEYS.historyQueue);
  else await area().set({ [LOCAL_KEYS.historyQueue]: sealed });
}

/* ------------------------------------------------------------------ thumbnails (Phase 11) */

/**
 * Moved on by every erase of the vault, before it lists what to remove (§5.1). A heavy-tier cipher
 * carries the value it was lent under, and its key outlives the lock a destroy makes: a picture, an
 * icon or an LRU entry is written only while the two agree, checked in the tick the write is issued.
 * One issued before the erase lands first and is removed with the rest.
 */
let erasures = 0;

/** Which erase of the vault this profile is past, for a cipher being lent. */
export function vaultEpoch(): number {
  return erasures;
}

export function thumbKey(itemId: string): string {
  return `${LOCAL_KEYS.thumbPrefix}${itemId}`;
}

/** One sealed thumbnail. `null` means this device does not hold the bytes — see §14.5. */
export async function readThumb(itemId: string): Promise<Bytes | null> {
  const key = thumbKey(itemId);
  const raw = (await area().get(key))[key];
  if (raw === undefined) return null;
  // Deliberately *not* `CorruptVaultError`: a damaged thumbnail is a missing picture, not a damaged
  // vault, and the one thing this must never do is turn a decoration into a "your vault is broken".
  if (typeof raw !== 'string') return null;
  return fromBase64Url(raw);
}

/** `epoch` is the sealing cipher's ({@link vaultEpoch}): nothing is written for an erased vault. */
export async function writeThumb(itemId: string, sealed: Bytes, epoch: number): Promise<void> {
  if (epoch === erasures) await area().set({ [thumbKey(itemId)]: toBase64Url(sealed) });
}

/** Forget thumbnails by item id, and drop them from the LRU in the same breath. */
export async function deleteThumbs(itemIds: readonly string[]): Promise<void> {
  if (itemIds.length === 0) return;
  const epoch = erasures;
  await area().remove(itemIds.map(thumbKey));
  const lru = await readThumbsLru();
  let touched = false;
  for (const id of itemIds) {
    if (Reflect.deleteProperty(lru, id)) touched = true;
  }
  if (touched) await writeThumbsLru(lru, epoch);
}

/** Every item id this device holds thumbnail bytes for. */
export async function listThumbIds(): Promise<string[]> {
  return namesUnder(LOCAL_KEYS.thumbPrefix);
}

/** What the cached thumbnails are charging `storage.local`, by item id. */
export async function thumbBytesInUse(itemIds: readonly string[]): Promise<number> {
  if (itemIds.length === 0) return 0;
  return area().getBytesInUse(itemIds.map(thumbKey));
}

/**
 * `vm.thumbsLru` — item id → epoch ms of the last time the picture was looked at (§14.6).
 *
 * Plaintext, and that is defensible for exactly one reason: the keys it holds are already visible
 * beside it. `vm.thumbs.<itemId>` puts the same ids in `storage.local` by the layout §5.1 specifies,
 * so this map leaks no id that enumerating the area would not. It holds no title, no URL and no host
 * — INV-6 is intact — and it is local-only: it is never pushed to a provider, and `destroy()` takes
 * it with everything else.
 */
export async function readThumbsLru(): Promise<Record<string, number>> {
  return parseLru((await area().get(LOCAL_KEYS.thumbsLru))[LOCAL_KEYS.thumbsLru]);
}

/** A stored LRU map, keeping only the entries that are a time. */
function parseLru(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw === null || typeof raw !== 'object') return out;
  for (const [name, at] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof at === 'number' && Number.isFinite(at)) out[name] = at;
  }
  return out;
}

/**
 * The order both caches give up their entries in (§14.6): least recently viewed (or shown) first,
 * and an entry with no LRU time before all of those — the only way to have bytes and no entry is a
 * write interrupted between the two, and a picture nobody has looked at is the cheapest to lose.
 * Ties keep the order given. The caps use it, and so does a repair short of room (§5.4.2).
 */
export function oldestViewedFirst(
  names: readonly string[],
  lru: Readonly<Record<string, number>>,
): string[] {
  return [...names].sort((a, b) => (lru[a] ?? 0) - (lru[b] ?? 0));
}

export async function writeThumbsLru(lru: Record<string, number>, epoch: number): Promise<void> {
  if (epoch === erasures) await area().set({ [LOCAL_KEYS.thumbsLru]: lru });
}

/* ------------------------------------------------------------------ favicons (Phase 17) */

/**
 * The same shape as the thumbnail cache above, one level of indirection further away from anything
 * readable: `name` is `HMAC-SHA256(k_icons, host)`, so this half of `storage.local` can be
 * enumerated without learning a single domain (ARCHITECTURE §10.1).
 */
export function iconKey(name: string): string {
  return `${LOCAL_KEYS.iconPrefix}${name}`;
}

/** One sealed favicon. `null` means this device does not hold the bytes. */
export async function readIcon(name: string): Promise<Bytes | null> {
  const key = iconKey(name);
  const raw = (await area().get(key))[key];
  if (raw === undefined || typeof raw !== 'string') return null;
  return fromBase64Url(raw);
}

/** As {@link writeThumb}: nothing is written for an erased vault. */
export async function writeIcon(name: string, sealed: Bytes, epoch: number): Promise<void> {
  if (epoch === erasures) await area().set({ [iconKey(name)]: toBase64Url(sealed) });
}

/** Forget favicons by keyed name, and drop them from the LRU in the same breath. */
export async function deleteIcons(names: readonly string[]): Promise<void> {
  if (names.length === 0) return;
  const epoch = erasures;
  await area().remove(names.map(iconKey));
  const lru = await readIconsLru();
  let touched = false;
  for (const name of names) {
    if (Reflect.deleteProperty(lru, name)) touched = true;
  }
  if (touched) await writeIconsLru(lru, epoch);
}

/** Every keyed name this device holds favicon bytes for. */
export async function listIconNames(): Promise<string[]> {
  return namesUnder(LOCAL_KEYS.iconPrefix);
}

/** What the cached favicons are charging `storage.local`, by keyed name. */
export async function iconBytesInUse(names: readonly string[]): Promise<number> {
  if (names.length === 0) return 0;
  return area().getBytesInUse(names.map(iconKey));
}

/**
 * `vm.iconsLru` — keyed name → epoch ms of the last time that icon was shown (§10.1).
 *
 * Plaintext like `vm.thumbsLru`, and with even less to say: its keys are HMACs of hosts under a key
 * derived from the master password, so unlike an item id they cannot be lined up against anything.
 */
export async function readIconsLru(): Promise<Record<string, number>> {
  return parseLru((await area().get(LOCAL_KEYS.iconsLru))[LOCAL_KEYS.iconsLru]);
}

export async function writeIconsLru(lru: Record<string, number>, epoch: number): Promise<void> {
  if (epoch === erasures) await area().set({ [LOCAL_KEYS.iconsLru]: lru });
}

/* ------------------------------------------------------------------ what Drive holds (§5.1) */

/** The two heavy-tier caches, as the records of what Drive holds name them. */
export type CachedKind = 'thumb' | 'icon';

const ON_DRIVE: Readonly<Record<CachedKind, string>> = {
  thumb: LOCAL_KEYS.thumbsOnDrivePrefix,
  icon: LOCAL_KEYS.iconsOnDrivePrefix,
};

/** Where what Drive is on record as holding for one picture or icon is kept: its own key (§5.1). */
export function onDriveKey(kind: CachedKind, name: string): string {
  return `${ON_DRIVE[kind]}${name}`;
}

/**
 * Every change to the two records, and every removal of the connection they describe, one at a
 * time (§13.3). A note reads `vm.drive` and its entry and then writes the entry; a disconnect
 * landing between the read and the write would otherwise be undone by it, leaving an entry about a
 * connection that is gone.
 */
let onDriveTurns: Promise<void> = Promise.resolve();

/**
 * Moved on by every removal of the connection or of both records. A note carries the value it had
 * when its request set out, and finding it moved means that request belongs to a connection this
 * profile has let go of since — even when another one has been made in the meantime.
 */
let onDriveEpochValue = 0;

function onDriveTurn<T>(run: () => Promise<T>): Promise<T> {
  const turn = onDriveTurns.then(run);
  onDriveTurns = turn.then(
    () => undefined,
    () => undefined,
  );
  return turn;
}

/** Taken by a heavy-tier request as it sets out, and handed to {@link noteOnDrive} when it lands. */
export function onDriveEpoch(): number {
  return onDriveEpochValue;
}

/**
 * Note that Drive holds `sealed` for one picture or icon: it accepted their upload, or served their
 * download (ARCHITECTURE §5.1, §13.3). The Drive provider is the one caller, and `since` is what
 * {@link onDriveEpoch} said when its request set out.
 *
 * Written only when the connection that request was made on is the one still on record: `vm.drive`
 * is there, and nothing has forgotten it or the records since. A request in flight across a
 * disconnect may have reached a folder that was then deleted, or an account no longer connected.
 *
 * A digest of the bytes rather than a flag, because what a repair short of room has to know is
 * whether *the bytes stored here* are the ones Drive has — and a picture re-captured since its last
 * push is not. Of ciphertext, so it says nothing the sealed value beside it does not. Under its own
 * key, so a note writes one entry: a map rewritten whole grew with every note before it.
 *
 * Never throws: a note that does not land leaves that one entry unremovable, which is the side to
 * be wrong on, and the request it follows has already succeeded.
 */
export async function noteOnDrive(
  kind: CachedKind,
  name: string,
  sealed: Uint8Array,
  since: number,
): Promise<void> {
  try {
    const key = onDriveKey(kind, name);
    const digest = await digestOf(new Uint8Array(sealed));
    await onDriveTurn(async () => {
      if (onDriveEpochValue !== since) return;
      const stored = await area().get([LOCAL_KEYS.drive, key]);
      if (stored[LOCAL_KEYS.drive] === undefined || stored[key] === digest) return;
      await area().set({ [key]: digest });
    });
  } catch {
    /* see above */
  }
}

/**
 * Forget entries, in one call: one before the file it describes is deleted from Drive, or every
 * entry whose item or host the housekeeping sweep found gone from the vault (§14.6). Throws when it
 * cannot: a delete then does not happen, and a record that still names a file Drive keeps is a true
 * one; a sweep leaves them to the next.
 */
export async function forgetOnDrive(kind: CachedKind, ...names: readonly string[]): Promise<void> {
  await onDriveTurn(() => area().remove(names.map((name) => onDriveKey(kind, name))));
}

/**
 * The names one record holds an entry for: what the sweeps compare against the vault, for the
 * entries whose picture or icon this computer no longer holds (§14.6).
 */
export async function listOnDrive(kind: CachedKind): Promise<string[]> {
  return namesUnder(ON_DRIVE[kind]);
}

/**
 * Forget both records — the Drive copy is being deleted, or the connection forgotten — and `also`
 * with them, in the same call: `vm.drive`, when it is the connection that goes. No note in flight
 * lands after this, whatever it was a note of.
 */
export async function clearOnDrive(also: readonly string[] = []): Promise<void> {
  await onDriveTurn(async () => {
    onDriveEpochValue += 1;
    const keys = Object.keys(await area().get(null)).filter(
      (key) => key.startsWith(ON_DRIVE.thumb) || key.startsWith(ON_DRIVE.icon),
    );
    await area().remove([...keys, ...also]);
  });
}

/** Every name stored under `prefix`, in one read of the whole area. */
async function namesUnder(prefix: string): Promise<string[]> {
  return Object.keys(await area().get(null))
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
}

async function digestOf(bytes: Bytes): Promise<string> {
  return toBase64Url(await sha256(bytes));
}

/* ------------------------------------------------------------------ the caches' room (§5.1) */

const CACHES: Readonly<Record<CachedKind, { readonly prefix: string; readonly lru: string }>> = {
  thumb: { prefix: LOCAL_KEYS.thumbPrefix, lru: LOCAL_KEYS.thumbsLru },
  icon: { prefix: LOCAL_KEYS.iconPrefix, lru: LOCAL_KEYS.iconsLru },
};

/** What the two caches leave free beyond half again of everything else stored (§5.1). */
export const CACHE_HEADROOM = 256 * 1024;

/**
 * Bring the picture and icon caches within their caps and the room the vault leaves them (§5.1,
 * §14.6), and answer what went. The room is `QUOTA_BYTES` less half again of everything else stored
 * and {@link CACHE_HEADROOM}: the two caches together keep no more, and what they leave is the
 * vault's to grow into until a cache write measures again. The icons are held to the smaller of
 * their cap and the room, then the pictures to the smaller of theirs and what the room leaves beside
 * the icons — pictures give way first. A cache `caps` does not name is held to the room alone, and
 * with no quota to read each to its cap alone. Each gives up its entries by
 * {@link oldestViewedFirst}, locally only, in one `remove`.
 */
export async function fitCaches(
  caps: Partial<Readonly<Record<CachedKind, number>>>,
): Promise<Readonly<Record<CachedKind, readonly string[]>>> {
  const keys = Object.keys(await area().get(null));
  const [thumbs, icons] = (['thumb', 'icon'] as const).map((kind) => {
    const { prefix } = CACHES[kind];
    return keys.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
  }) as [string[], string[]];
  const held = {
    thumb: await cachedBytes('thumb', thumbs),
    icon: await cachedBytes('icon', icons),
  };
  let room = Infinity;
  const quota: unknown = area().QUOTA_BYTES;
  const used: unknown = await area().getBytesInUse(null);
  if (isCount(quota) && quota > 0 && isCount(used)) {
    room = quota - 1.5 * (used - held.thumb - held.icon) - CACHE_HEADROOM;
  }
  const icon = await fitCache('icon', icons, held.icon, Math.min(caps.icon ?? Infinity, room));
  const thumb = await fitCache(
    'thumb',
    thumbs,
    held.thumb,
    Math.min(caps.thumb ?? Infinity, room - icon.left),
  );
  return { thumb: thumb.evicted, icon: icon.evicted };
}

async function cachedBytes(kind: CachedKind, names: readonly string[]): Promise<number> {
  return names.length === 0
    ? 0
    : area().getBytesInUse(names.map((name) => `${CACHES[kind].prefix}${name}`));
}

/** One cache brought under `cap`, least recently viewed first; `used` is what it holds now. */
async function fitCache(
  kind: CachedKind,
  names: readonly string[],
  used: number,
  cap: number,
): Promise<{ readonly evicted: string[]; readonly left: number }> {
  if (used <= cap) return { evicted: [], left: used };
  const { prefix, lru } = CACHES[kind];
  const evicted: string[] = [];
  for (const name of oldestViewedFirst(names, parseLru((await area().get(lru))[lru]))) {
    if (used <= cap) break;
    used -= await area().getBytesInUse(`${prefix}${name}`);
    evicted.push(name);
  }
  // One `remove` for the batch: this runs on the write path, and a hundred storage operations where
  // one would do is a hundred chances for the worker to be torn down halfway.
  await (kind === 'thumb' ? deleteThumbs : deleteIcons)(evicted);
  return { evicted, left: used };
}

/* ---------------------------------------------------------- room for a repair or a save (§5.4.2) */

/**
 * Whether `storage.local` refused a write for want of room.
 *
 * Chrome's own words, and the only ones it has for it. Measured 2026-12-07 in Playwright's Chromium
 * 159, filling the area from the real service worker: `Resource::kQuotaBytes quota exceeded`, in the
 * promise's rejection and in `runtime.lastError` alike. Older Chromes said `QUOTA_BYTES quota
 * exceeded`, which is what the test mock answers. `storage.local` has no other quota — no cap per
 * item, no count of items — so nothing else says it.
 */
export function refusedForRoom(error: unknown): boolean {
  return error instanceof Error && /quota exceeded/iu.test(error.message);
}

/**
 * What a repair asks for beyond the room it measures it needs (§5.4.2), and a save too (§5.1).
 * Chrome counts a value as its key plus its JSON, as the measurement does, but writes a timestamp
 * as a double (`….0`); and the worker may write a clock reading or the settings before the second
 * attempt. Less than a picture. Also how far a measurement may find room where Chrome found none and
 * still be that error.
 */
export const REPAIR_ROOM_MARGIN = 16 * 1024;

/** The two `set`s a repair makes, as {@link writeSetAside} and {@link writeRepairedHeader} make them. */
export interface RepairWrites {
  readonly aside: Record<string, unknown>;
  readonly header: VaultHeader;
  /** With any notice an earlier repair left untold folded in, as a repair writes it. */
  readonly notice: RepairNotice;
}

/** One cached picture or icon, as a repair short of room may take it. */
interface CacheEntry {
  readonly kind: CachedKind;
  readonly name: string;
  readonly key: string;
}

/**
 * Make room for a repair at unlock Chrome refused for it (§5.4.2), from the picture and icon caches
 * and nothing else, and only with Drive the provider in force: there they are caches of what Drive
 * holds, which their caps already evict without asking it; on the Chrome tier nothing cached has a
 * second copy. `writes` is what the refused attempt was writing. Answers how many entries went; `0`
 * means nothing was written at all.
 *
 * What Drive is on record as holding goes first, then the rest, pictures before icons and each cache
 * by its cap's own order — just enough to free what the writes need, with {@link REPAIR_ROOM_MARGIN}.
 * Nothing, when the whole of both caches would not free what they need without it; both caches whole,
 * when the need cannot be measured. Before anything goes, the notice the writes carry is written
 * with `evicted`: whichever unlock repairs folds it in, so the removal is said even when the attempt
 * after it goes no further — and once more after the bytes, when Chrome had no room for it before.
 * The LRU maps lose their entries first, in one `set` — a smaller value, which Chrome takes from a
 * full area — and the bytes go after, in one `remove`. Cut in between, the bytes are left with no
 * LRU entry, which the order puts first again. The records of what Drive holds are left as they
 * are: removing this computer's copy changes nothing on Drive. Nothing is decrypted.
 */
export async function makeRoomForRepair(writes: RepairWrites): Promise<number> {
  return makeRoom(
    [setAsideRecord(writes.aside), repairedHeaderRecord(writes.header, writes.notice)],
    true,
    { [LOCAL_KEYS.repairNotice]: { ...writes.notice, evicted: true } },
  );
}

/**
 * One `set` of what the vault is made of — the buckets with their header, the merge base, the
 * pending conflicts, a replace import's undo — or of a push's record that it has started, which a
 * sync cannot go on without (§5.1). Refused for room, it takes its room from the caches as a repair
 * does, measuring an unmeasurable need as none, and is made once more: the vault grew since a cache
 * write last measured the room they leave it, and a save that fails is an edit a lock drops. The
 * second answer is the save's.
 *
 * Landed after taking room, it brings the caches within the room too. Just enough leaves the margin
 * and no more, and the saves after it spend that, until a write that is not a save is refused while
 * every save still lands.
 */
async function setVault(items: Record<string, unknown>): Promise<void> {
  try {
    await area().set(items);
  } catch (error) {
    if (!refusedForRoom(error)) throw error;
    const took = await makeRoom([items], false).catch(() => 0);
    await area().set(items);
    if (took > 0) await fitCaches({}).catch(() => undefined);
  }
}

/**
 * A capture's writes to the picture or icon cache (§5.1, §14.6). Refused for room, they are made
 * once more after the caches are brought within their room — what the pass after them would have
 * done had there been room — on every tier, as that pass runs on every tier. The second answer is
 * the capture's: its write is the only copy there is until the push.
 */
export async function keepCaptured(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (!refusedForRoom(error)) throw error;
    await fitCaches({}).catch(() => undefined);
    await write();
  }
}

/**
 * {@link makeRoomForRepair} for any `set`s Chrome refused for room. `whole` is what a need that cannot
 * be measured takes: both caches, for a repair; nothing, for a save, which tries again anyway.
 * `notice` is written before anything is taken, and once more after the bytes if it was not.
 */
async function makeRoom(
  writes: readonly Readonly<Record<string, unknown>>[],
  whole: boolean,
  notice?: Readonly<Record<string, unknown>>,
): Promise<number> {
  if ((await readSettings()).providerId !== 'drive') return 0;
  const stored = await area().get(null);
  const order = await evictionOrder(stored);
  if (order.length === 0) return 0;
  const short = await shortBy(writes);
  const taken = short !== null ? await enoughOf(order, short) : whole ? order : [];
  if (taken.length === 0) return 0;

  const tell = (): Promise<boolean> =>
    notice === undefined
      ? Promise.resolve(true)
      : area()
          .set(notice)
          .then(
            () => true,
            () => false,
          );
  const told = await tell();
  const lru: Record<string, Record<string, number>> = {};
  for (const kind of ['thumb', 'icon'] as const) {
    const names = taken.filter((entry) => entry.kind === kind).map((entry) => entry.name);
    const kept = without(stored[CACHES[kind].lru], names);
    if (kept !== null) lru[CACHES[kind].lru] = kept;
  }
  if (Object.keys(lru).length > 0) await area().set(lru);
  await area().remove(taken.map((entry) => entry.key).sort());
  if (!told) await tell();
  return taken.length;
}

/**
 * Every cached picture and icon, in the order a repair short of room takes them: those whose stored
 * bytes Drive is on record as holding, then the rest; in each, pictures before icons — an icon serves
 * every row on its host (§5.1) — and each cache least recently viewed first.
 */
async function evictionOrder(stored: Record<string, unknown>): Promise<CacheEntry[]> {
  const proven: CacheEntry[] = [];
  const rest: CacheEntry[] = [];
  for (const kind of ['thumb', 'icon'] as const) {
    const { prefix, lru } = CACHES[kind];
    const names = Object.keys(stored)
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
    for (const name of oldestViewedFirst(names, parseLru(stored[lru]))) {
      const key = `${prefix}${name}`;
      const held = await heldByDrive(stored[key], stored[onDriveKey(kind, name)]);
      (held ? proven : rest).push({ kind, name, key });
    }
  }
  return [...proven, ...rest];
}

/** Whether a stored value is, byte for byte, what its entry says Drive holds. */
async function heldByDrive(value: unknown, digest: unknown): Promise<boolean> {
  if (typeof digest !== 'string' || typeof value !== 'string') return false;
  try {
    return (await digestOf(fromBase64Url(value))) === digest;
  } catch {
    // Not base64url: not anything Drive was sent.
    return false;
  }
}

/**
 * How many bytes `writes` — `set`s, in order — would take `storage.local` past its quota, at the
 * fuller moment: what is stored, by Chrome's own count, and for each key set the key and its new
 * value's JSON in place of what Chrome counts for the old one.
 *
 * That count of the writes runs a few bytes under Chrome's — a timestamp is a double to Chrome — so
 * it can find room where Chrome has just refused for want of it. Room short of the margin is that
 * error, and is answered as one byte short: the least Chrome can lack, with the margin on top of it.
 * `null` when the need cannot be told: Chrome answers no quota or no count, or the count finds the
 * margin or more of room, which no error it allows for explains.
 */
async function shortBy(
  writes: readonly Readonly<Record<string, unknown>>[],
): Promise<number | null> {
  try {
    // Typed as numbers, and asked anyway: they are another program's answers.
    const quota: unknown = area().QUOTA_BYTES;
    const stored: unknown = await area().getBytesInUse(null);
    if (!isCount(quota) || quota === 0 || !isCount(stored)) return null;
    let used = stored;
    let fullest = used;
    const written = new Map<string, number>();
    for (const write of writes) {
      for (const [key, value] of Object.entries(write)) {
        const replaced: unknown = written.get(key) ?? (await area().getBytesInUse(key));
        if (!isCount(replaced)) return null;
        const size = byteLength(key) + byteLength(JSON.stringify(value));
        written.set(key, size);
        used += size - replaced;
      }
      fullest = Math.max(fullest, used);
    }
    if (fullest > quota) return fullest - quota;
    return quota - fullest < REPAIR_ROOM_MARGIN ? 1 : null;
  } catch {
    return null;
  }
}

/**
 * The first entries of `order` that free `short` bytes and the margin — all of them, if they hold
 * less than that — or none, if all of them would not free even `short`: emptying both caches is a
 * loss worth taking only for a repair that then lands.
 */
async function enoughOf(
  order: readonly CacheEntry[],
  short: number,
): Promise<readonly CacheEntry[]> {
  const all: unknown = await area().getBytesInUse(order.map((entry) => entry.key));
  if (!isCount(all)) return order;
  if (all < short) return [];
  const taken: CacheEntry[] = [];
  let freed = 0;
  for (const entry of order) {
    if (freed >= short + REPAIR_ROOM_MARGIN) break;
    const size: unknown = await area().getBytesInUse(entry.key);
    if (isCount(size)) freed += size;
    taken.push(entry);
  }
  return taken;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** UTF-8 bytes, which is what Chrome counts a key and a value's JSON in. */
function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** An LRU map without `names`, or `null` when it holds none of them and needs no write. */
function without(raw: unknown, names: readonly string[]): Record<string, number> | null {
  if (raw === null || typeof raw !== 'object') return null;
  const gone = new Set(names);
  const entries = Object.entries(raw as Record<string, unknown>);
  if (!entries.some(([name]) => gone.has(name))) return null;
  const kept: Record<string, number> = {};
  for (const [name, at] of entries) {
    if (!gone.has(name) && typeof at === 'number' && Number.isFinite(at)) kept[name] = at;
  }
  return kept;
}

/* ------------------------------------------------------------------ onboarding (Phase 9) */

/**
 * How far the first-run flow got.
 *
 * Never throws, for the same reason {@link readSettings} does not: the worst case of a corrupted
 * record is that someone is shown the introduction a second time, and the worst case of throwing is
 * that a fresh install cannot open the page that creates the vault.
 */
export async function readOnboarding(): Promise<OnboardingRecord> {
  const raw = (await area().get(LOCAL_KEYS.onboarding))[LOCAL_KEYS.onboarding];
  if (raw === null || typeof raw !== 'object') return DEFAULT_ONBOARDING;
  const stored = raw as Partial<OnboardingRecord>;
  return {
    completedAt:
      typeof stored.completedAt === 'number' && Number.isFinite(stored.completedAt)
        ? stored.completedAt
        : null,
    step:
      typeof stored.step === 'number' && Number.isInteger(stored.step) && stored.step >= 0
        ? stored.step
        : DEFAULT_ONBOARDING.step,
    incognitoSkipped:
      typeof stored.incognitoSkipped === 'boolean'
        ? stored.incognitoSkipped
        : DEFAULT_ONBOARDING.incognitoSkipped,
  };
}

export async function writeOnboarding(record: OnboardingRecord): Promise<void> {
  await area().set({ [LOCAL_KEYS.onboarding]: record });
}

/* ------------------------------------------------------------------ settings */

/**
 * Settings, with defaults filled in for anything absent or of the wrong type.
 *
 * Never throws: a corrupted settings blob must not be able to keep a user out of their vault. The
 * worst case is a theme reset, and that is a much better failure than a lock screen that will not
 * render.
 */
export async function readSettings(): Promise<VaultSettings> {
  const raw = (await area().get(LOCAL_KEYS.settings))[LOCAL_KEYS.settings];
  if (raw === null || typeof raw !== 'object') return DEFAULT_SETTINGS;
  const stored = raw as Partial<VaultSettings>;
  return {
    theme: pick(stored.theme, DEFAULT_SETTINGS.theme, ['system', 'light', 'dark']),
    // `0` is a legal value and means "never auto-lock" (`IDLE_TIMEOUT_NEVER`); a negative or
    // non-finite one is corruption and falls back to the default.
    idleTimeoutMinutes:
      typeof stored.idleTimeoutMinutes === 'number' &&
      Number.isFinite(stored.idleTimeoutMinutes) &&
      stored.idleTimeoutMinutes >= 0
        ? stored.idleTimeoutMinutes
        : DEFAULT_SETTINGS.idleTimeoutMinutes,
    providerId: pick(stored.providerId, DEFAULT_SETTINGS.providerId, ['chrome', 'drive']),
    lockOnBrowserBlur:
      typeof stored.lockOnBrowserBlur === 'boolean'
        ? stored.lockOnBrowserBlur
        : DEFAULT_SETTINGS.lockOnBrowserBlur,
    stripTrackingParams:
      typeof stored.stripTrackingParams === 'boolean'
        ? stored.stripTrackingParams
        : DEFAULT_SETTINGS.stripTrackingParams,
    reuseIncognitoWindow:
      typeof stored.reuseIncognitoWindow === 'boolean'
        ? stored.reuseIncognitoWindow
        : DEFAULT_SETTINGS.reuseIncognitoWindow,
    clearHistoryOnLock:
      typeof stored.clearHistoryOnLock === 'boolean'
        ? stored.clearHistoryOnLock
        : DEFAULT_SETTINGS.clearHistoryOnLock,
    quickClose:
      typeof stored.quickClose === 'boolean' ? stored.quickClose : DEFAULT_SETTINGS.quickClose,
    localThumbnails:
      typeof stored.localThumbnails === 'boolean'
        ? stored.localThumbnails
        : DEFAULT_SETTINGS.localThumbnails,
    thumbnailsOffered:
      typeof stored.thumbnailsOffered === 'boolean'
        ? stored.thumbnailsOffered
        : DEFAULT_SETTINGS.thumbnailsOffered,
    sortBy: isSortKey(stored.sortBy) ? stored.sortBy : DEFAULT_SETTINGS.sortBy,
    toolbarIcon: isToolbarIconId(stored.toolbarIcon)
      ? stored.toolbarIcon
      : DEFAULT_SETTINGS.toolbarIcon,
    // Normalised on the way out as well as on the way in, for the same reason a width is clamped
    // both ways: a stored value is only as trustworthy as the last thing that wrote it, and this one
    // ends up on a `chrome.action.setTitle` call.
    toolbarTitle:
      typeof stored.toolbarTitle === 'string'
        ? normalizeToolbarTitle(stored.toolbarTitle)
        : DEFAULT_SETTINGS.toolbarTitle,
    sidebarWidth: paneWidth(stored.sidebarWidth, SIDEBAR_WIDTH),
    detailWidth: paneWidth(stored.detailWidth, DETAIL_WIDTH),
    popupView: isPopupView(stored.popupView) ? stored.popupView : DEFAULT_SETTINGS.popupView,
  };
}

/** A stored column width, clamped — see {@link clampPaneWidth}. Anything else is the default. */
function paneWidth(value: unknown, bounds: PaneWidth): number {
  return typeof value === 'number' ? clampPaneWidth(value, bounds) : bounds.initial;
}

export async function writeSettings(settings: VaultSettings): Promise<void> {
  await area().set({ [LOCAL_KEYS.settings]: settings });
}

/* ------------------------------------------------------------------ housekeeping */

/** Every `vm.` key currently present. */
export async function listVaultKeys(): Promise<string[]> {
  return Object.keys(await area().get(null)).filter((key) => key.startsWith('vm.'));
}

/**
 * Remove everything VaultaMark owns, settings included.
 *
 * Enumerates rather than deleting a fixed list: a key added by a later phase and forgotten here
 * would leave sealed vault content on disk after the user asked for it to be gone, which is the one
 * outcome `destroy()` exists to prevent.
 *
 * `keepDevice` leaves the records of this computer rather than of the vault going, for an adoption
 * over this vault (§6.5.1): `vm.clockSeen` — erased, a clock set back when the synced vault was
 * taken started the next wait at the backdated time (§6.3) — the setup guide's progress, and the
 * settings, which the adopted vault's record is laid over (§6.7).
 *
 * It forgets the Drive connection with everything else, so it takes its turn with the notes of what
 * Drive holds: one in flight lands before it, and is erased with the rest, or not at all. A picture
 * or an icon still on its way is the same, by {@link vaultEpoch}.
 */
export async function clearVault(options: { readonly keepDevice?: boolean } = {}): Promise<void> {
  const kept: readonly string[] =
    options.keepDevice === true
      ? [LOCAL_KEYS.clockSeen, LOCAL_KEYS.onboarding, LOCAL_KEYS.settings]
      : [];
  await onDriveTurn(async () => {
    onDriveEpochValue += 1;
    // In the tick the listing is issued: a heavy-tier write that passed its check is listed.
    erasures += 1;
    const keys = (await listVaultKeys()).filter((key) => !kept.includes(key));
    if (keys.length > 0) await area().remove(keys);
  });
}

/** Bytes `storage.local` is charging us for. */
export async function localBytesInUse(): Promise<number> {
  return area().getBytesInUse(null);
}

function pick<T extends string>(value: unknown, fallback: T, allowed: readonly T[]): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

/**
 * Resolved per call rather than captured at module load.
 *
 * The service worker is torn down and restarted constantly (§7), and tests install a fresh mock
 * between cases; a module-scope reference to `chrome.storage.local` would pin whichever object
 * happened to exist when this file was first imported.
 */
function area(): chrome.storage.LocalStorageArea {
  return chrome.storage.local;
}
