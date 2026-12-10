/**
 * Opening the vault stored on this computer — and, with the right password, repairing one that the
 * three-call flush of 1.2.3 and earlier left torn (ARCHITECTURE §5.4.2).
 *
 * That flush wrote the dirty buckets, removed the emptied ones and wrote the header as three
 * `storage.local` calls, so a worker that ended in between left a header describing buckets that
 * were no longer there: a rewritten bucket failed its tag, a removed one was still listed, and a
 * first-time one sat under an entry that said *empty* and was ignored. Each stored bucket that
 * opens under the key says, by itself, what its entry should be; that is all a repair uses.
 *
 * **Only a password unlock repairs** (`proven`): the wrapped key opening under what was typed is the
 * proof this key is the vault's. A worker rebuilding from `storage.session` opens as it always has.
 * Nothing is written until everything has opened and decoded, the damaged records are copied
 * before the header is replaced, and repairs run one at a time for the whole worker, each from a
 * fresh read — so a repair cut short is done again from the start, and two unlocks repair once.
 *
 * A repair Chrome refuses for room makes room once — with Drive the provider, from the cached
 * pictures and icons and from nothing else, just enough and by their caps' own order, saying so on
 * disk before anything goes — and is made again from the start (§5.4.2).
 */

import { fromBase64Url, utf8 } from '../crypto/codec.js';
import { CorruptVaultError } from '../crypto/errors.js';
import { equalBytes } from '../crypto/hash.js';
import { VaultDamagedError, VaultStateError } from '../vault/errors.js';
import { migrate, type RawPayload } from '../vault/migrate.js';
import { parseSyncedSettings, type SyncedSettings } from '../vault/settings-sync.js';
import {
  SETTINGS_BUCKET,
  type BucketMeta,
  type VaultHeader,
  type VaultItem,
} from '../vault/types.js';
import { bucketTag, openBucket, openBucketWithTag } from './codec.js';
import {
  LOCAL_KEYS,
  bucketKey,
  makeRoomForRepair,
  parseHeader,
  parseRepairNotice,
  readBuckets,
  readStoredVault,
  refusedForRoom,
  takeRepairNotice,
  writeRepairedHeader,
  writeSetAside,
  type RepairWrites,
} from './local.js';
import { partsFor } from './quota.js';

export interface BucketKeys {
  readonly items: CryptoKey;
  readonly hmac: CryptoKey;
}

/** What a repair did, for the sentence the person is shown. */
export interface Repaired {
  /**
   * What some bucket held may be gone: a listed one was not stored and was rebuilt as empty, or one
   * stored under an entry that says empty held items the repair did not take (C′).
   */
  readonly missing: boolean;
  /** Cached pictures or icons were removed to make the repair's room (§5.4.2). */
  readonly evicted: boolean;
}

export interface StoredVault {
  readonly header: VaultHeader;
  readonly items: readonly VaultItem[];
  readonly settings: SyncedSettings;
  readonly repaired: Repaired | null;
}

/** A stored bucket that opened, and — when its entry is not what it says — what that should be. */
interface Opened {
  readonly meta: BucketMeta;
  readonly payload: RawPayload;
  readonly rebuilt?: { readonly value: string; readonly tag: string; readonly parts: number };
}

/**
 * Repairs, one at a time for every repository in this worker. Settles to nothing, never to the vault
 * an open produced: module scope outlives every lock, and INV-7 is that nothing here holds a
 * decrypted item after one.
 */
let queue: Promise<void> = Promise.resolve();

/**
 * Open the vault `header` describes with `keys`. With `proven`, a torn vault is repaired first, or
 * refused with `VaultDamagedError`; without it, it is refused as it always was.
 */
export async function openStored(
  header: VaultHeader,
  keys: BucketKeys,
  options: { readonly proven: boolean; readonly now: number },
): Promise<StoredVault> {
  if (!options.proven) return decode(header, await openAsListed(header, keys), null);
  return await inQueue(() => openOrRepair(header, keys, options.now));
}

/**
 * Take what a repair left to be said off disk, if anything (§5.4.2) — in the repairs' queue. The
 * taking is a read and a removal: two unlocks taking at once would both read it before either
 * removed it, and both popups would say it.
 */
export async function takeNotice(): Promise<Repaired | null> {
  return await inQueue(takeRepairNotice);
}

function inQueue<T>(run: () => Promise<T>): Promise<T> {
  const turn = queue.then(run);
  queue = turn.then(
    () => undefined,
    () => undefined,
  );
  return turn;
}

/** The open as it has always been: every listed bucket, each against its tag. */
async function openAsListed(header: VaultHeader, keys: BucketKeys): Promise<Opened[]> {
  const sealed = await readBuckets(
    header.buckets.filter((meta) => meta.parts > 0).map((meta) => meta.i),
  );
  const opened: Opened[] = [];
  for (const meta of header.buckets) {
    if (meta.parts === 0) continue;
    const bytes = sealed.get(meta.i);
    if (bytes === undefined) {
      throw new CorruptVaultError(`Vault header lists bucket ${meta.i}, which is not stored.`);
    }
    opened.push({
      meta,
      payload: await openBucket(keys.items, keys.hmac, meta.i, bytes, meta.tag),
    });
  }
  return opened;
}

/**
 * A repair Chrome refused for room, with what it was writing — ciphertext and a plaintext header,
 * nothing decrypted — for the room to be measured against. Never leaves this module: the unlock is
 * answered with `VaultDamagedError`.
 */
class RefusedForRoom extends Error {
  constructor(
    readonly writes: RepairWrites,
    options: ErrorOptions,
  ) {
    super('storage.local had no room for the repair.', options);
  }
}

/**
 * One repair, and — when Chrome refused it for room — one more, after room was made from the
 * picture and icon caches (§5.4.2, *When there is no room*). Each attempt reads afresh and writes the
 * copy before the header. No room made, or a second refusal, answers as the first attempt would
 * have; a failure for anything but room removes nothing. The room is said on disk before it is made,
 * so whichever unlock does repair says it, this one or a later one. The first attempt's decrypted
 * vault is gone with its frame before anything is removed: only what it was writing is carried over.
 */
async function openOrRepair(
  proven: VaultHeader,
  keys: BucketKeys,
  now: number,
): Promise<StoredVault> {
  try {
    return await repairOnce(proven, keys, now);
  } catch (error) {
    if (!(error instanceof RefusedForRoom)) throw error;
    // A removal that fails part way has removed only cache entries; the next unlock goes on.
    const removed = await makeRoomForRepair(error.writes).catch(() => 0);
    if (removed === 0) throw new VaultDamagedError(true, { cause: error.cause });
  }
  try {
    return await repairOnce(proven, keys, now, true);
  } catch (error) {
    if (error instanceof RefusedForRoom) throw new VaultDamagedError(true, { cause: error.cause });
    throw error;
  }
}

/** `evicted`: the room this attempt writes in was made from the caches, which its notice says. */
async function repairOnce(
  proven: VaultHeader,
  keys: BucketKeys,
  now: number,
  evicted = false,
): Promise<StoredVault> {
  const indices = proven.buckets.map((meta) => meta.i);
  const stored = await readStoredVault(indices);
  const raw = stored[LOCAL_KEYS.meta];
  const header = parseHeader(raw);
  if (
    header.kdf.salt !== proven.kdf.salt ||
    header.wrappedDek.iv !== proven.wrappedDek.iv ||
    header.wrappedDek.ct !== proven.wrappedDek.ct ||
    header.buckets.some((meta) => !indices.includes(meta.i))
  ) {
    throw new VaultStateError('The vault changed while it was being unlocked.');
  }

  const opened: Opened[] = [];
  /** Stored under an entry that stays empty: set aside if a repair runs, never opened. */
  const leftOut: string[] = [];
  let removed = false;
  let missing = false;
  let unreadable = false;
  for (const meta of header.buckets) {
    const value = stored[bucketKey(meta.i)];
    if (meta.parts === 0) {
      // Stored under an entry that says empty. The current flush leaves the bucket as it was before
      // it was emptied; the old one left a bucket it wrote for the first time. Only the second can
      // hold an item written after its entry was — and not every first write does (C′).
      if (value === undefined) continue;
      const found = await tryOpen(keys, meta.i, value);
      if (found?.payload.items.some((item) => newer(item['rev'], meta.rev)) === true) {
        opened.push({ meta, payload: found.payload, rebuilt: found });
      } else {
        leftOut.push(bucketKey(meta.i));
        if ((found?.payload.items.length ?? 0) > 0) missing = true;
      }
      continue;
    }
    if (value === undefined) {
      removed = missing = true;
      continue;
    }
    const found = await tryOpen(keys, meta.i, value);
    if (found === null) unreadable = true;
    else if (meta.tag === '' || equalBytes(utf8(found.tag), utf8(meta.tag))) {
      opened.push({ meta, payload: found.payload });
    } else opened.push({ meta, payload: found.payload, rebuilt: found });
  }
  if (unreadable) throw new VaultDamagedError(false);

  const rebuilt = opened.filter((entry) => entry.rebuilt !== undefined);
  // C′ alone is no reason to repair: the current flush leaves that shape too, and a read stays one.
  if (!removed && rebuilt.length === 0) return decode(header, opened, null);
  if (!wellFormed(header)) throw new VaultDamagedError(false);

  // What the person is told, with what an earlier repair left untold folded in: the notice on disk
  // is replaced by this one, and neither "may be missing" nor "pictures were removed" is something
  // a second repair can take back.
  const untold = parseRepairNotice(stored[LOCAL_KEYS.repairNotice]);
  const notice = {
    missing: missing || untold?.missing === true,
    evicted: evicted || untold?.evicted === true,
  };
  let vault: StoredVault;
  try {
    vault = decode(header, opened, notice);
  } catch (error) {
    throw new VaultDamagedError(false, { cause: error });
  }

  // Past everything the torn write could have reached, so the repair is a local edit to sync.
  let top = header.vaultRev;
  for (const { payload } of rebuilt) {
    for (const item of payload.items) if (newer(item['rev'], top)) top = item['rev'] as number;
  }
  const rev = top + 1;
  const empty = await bucketTag(keys.hmac, { items: [] });
  const entries = new Map<number, BucketMeta>();
  for (const meta of header.buckets) {
    if (meta.parts > 0 && stored[bucketKey(meta.i)] === undefined) {
      entries.set(meta.i, { i: meta.i, rev, parts: 0, tag: empty });
    }
  }
  const aside: Record<string, unknown> = { [LOCAL_KEYS.meta]: raw };
  // The repaired header is the last word on these slots, and the next write overwrites them.
  for (const key of leftOut) aside[key] = stored[key];
  for (const { meta, rebuilt: found } of rebuilt) {
    if (found === undefined) continue;
    entries.set(meta.i, { i: meta.i, rev, parts: found.parts, tag: found.tag });
    aside[bucketKey(meta.i)] = found.value;
  }
  const repaired: VaultHeader = {
    ...header,
    vaultRev: rev,
    updatedAt: now,
    buckets: header.buckets.map((meta) => entries.get(meta.i) ?? meta),
  };

  try {
    await writeSetAside(aside);
    await writeRepairedHeader(repaired, notice);
  } catch (error) {
    if (refusedForRoom(error)) {
      throw new RefusedForRoom({ aside, header: repaired, notice }, { cause: error });
    }
    throw new VaultDamagedError(true, { cause: error });
  }
  return { ...vault, header: repaired };
}

/** A stored bucket opened under the key, or `null` for anything that does not. */
async function tryOpen(
  keys: BucketKeys,
  index: number,
  value: unknown,
): Promise<{ payload: RawPayload; value: string; tag: string; parts: number } | null> {
  if (typeof value !== 'string') return null;
  try {
    const sealed = fromBase64Url(value);
    const { payload, tag } = await openBucketWithTag(keys.items, keys.hmac, index, sealed);
    return { payload, value, tag, parts: partsFor(sealed.length) };
  } catch {
    return null;
  }
}

function newer(rev: unknown, than: number): boolean {
  return typeof rev === 'number' && rev > than;
}

/** One entry for each index in `[0, bucketCount)`: a table a repair can write back. */
function wellFormed(header: VaultHeader): boolean {
  const { bucketCount, buckets } = header;
  if (!Number.isSafeInteger(bucketCount) || buckets.length !== bucketCount) return false;
  const seen = new Set<number>();
  for (const { i, parts } of buckets) {
    if (!Number.isSafeInteger(i) || i < 0 || i >= bucketCount || seen.has(i)) return false;
    if (!Number.isSafeInteger(parts) || parts < 0) return false;
    seen.add(i);
  }
  return true;
}

function decode(
  header: VaultHeader,
  opened: readonly Opened[],
  repaired: Repaired | null,
): StoredVault {
  const settings = opened.find((entry) => entry.meta.i === SETTINGS_BUCKET);
  return {
    header,
    items: migrate({ items: opened.flatMap((entry) => entry.payload.items) }, header.schemaVersion)
      .items,
    settings: parseSyncedSettings(
      (settings?.payload as { settings?: unknown } | undefined)?.settings,
    ),
    repaired,
  };
}
