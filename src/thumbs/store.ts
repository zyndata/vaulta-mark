/**
 * The heavy tier: where a thumbnail lives, and for how long (ARCHITECTURE §14.6, §5.1).
 *
 * Two copies, with different jobs. **Drive is the system of record** — it holds every thumbnail the
 * vault has, sealed, for as long as the vault does. **`storage.local` is a cache** — capped at 8 MB,
 * evicted least-recently-viewed first, and rebuildable one request at a time. That split is what
 * makes the cap safe to enforce: dropping a picture from the cache costs a round trip, not data.
 *
 * Everything written here is sealed under `k_thumbs` before it reaches either copy, and it is the
 * *same* sealed bytes that go to both — Drive receives ciphertext it cannot open, exactly as it
 * receives buckets (INV-6). Nothing in this module has a key; the repository lends it seal and open
 * through {@link ThumbCipher} and keeps the key to itself.
 *
 * On the Chrome tier there is no second copy: `capabilities.heavyTier` is false, the provider is not
 * asked, and eviction is genuinely lossy. That is the price of the "keep thumbnails on this device
 * only" opt-in and is why it is an opt-in (§14.4) — the picture is re-capturable from the page, and
 * an item whose bytes are gone renders as favicon-and-title like any other (§14.5).
 */

import { toBase64Url, type Bytes } from '../crypto/codec.js';
import { sha256 } from '../crypto/hash.js';
import {
  deleteThumbs,
  fitCaches,
  keepCaptured,
  readThumb,
  readThumbsLru,
  writeThumb,
  writeThumbsLru,
} from '../storage/local.js';
import type { ThumbCipher } from '../storage/repo.js';
import type { SyncProvider } from '../sync/provider.js';

/**
 * The most of `storage.local` the picture cache may take (§14.6).
 *
 * 8 MB of the 10 MB an extension gets without `unlimitedStorage`, and a ceiling rather than an
 * allowance: the vault is stored there twice, and with the icons' 1 MB beside it this left room for a
 * few thousand bookmarks. So the two caches also keep within the room the vault leaves them, which
 * shrinks as it grows (§5.1). We do not request `unlimitedStorage`: it is a permission whose warning
 * string is about disk usage, asked for in order to cache decorations.
 */
export const THUMB_CACHE_BYTES = 8 * 1024 * 1024;

export interface ThumbStoreDeps {
  readonly cipher: ThumbCipher;
  /** The active provider, or `null` when there is no backend to reach. */
  readonly provider: SyncProvider | null;
  readonly now?: () => number;
}

/** Whether this backend keeps thumbnails at all. `null` and the Chrome tier both answer false. */
export function hasHeavyTier(provider: SyncProvider | null): boolean {
  return provider?.capabilities.heavyTier === true;
}

/**
 * One write to the provider that a caller chose to run later. It never rejects: a failed push is
 * swallowed where it happens, exactly as it is when the push is not deferred.
 */
export type Upload = () => Promise<void>;

/**
 * Where a caller collects {@link Upload}s instead of waiting on them.
 *
 * The add path is the reason it exists. A push is a network round trip or three — with §13.6's
 * backoff behind every one of them — and on the add path it used to sit in front of things the user
 * is waiting for: the page injection that captures the preview, the vault record that makes the
 * preview *exist*, and the broadcast that shows it. The add now finishes all of those first and runs
 * the pushes last.
 */
export type DeferUpload = (upload: Upload) => void;

/** Run collected uploads, one at a time — they share one Drive quota and one token. */
export async function runUploads(uploads: readonly Upload[]): Promise<void> {
  for (const upload of uploads) await upload();
}

/**
 * Store a freshly captured thumbnail: seal once, write both copies, then enforce the cap.
 *
 * The push happens **after** the local write and its failure is not fatal: a device that captured a
 * picture and could not reach Drive still has the picture. Nothing re-pushes it later, though — on
 * another device the item keeps its `thumb` record and {@link loadThumb} answers `remote` until it
 * is re-captured: Drive has no such file, or after a refresh only the picture before, which the
 * record does not name. Given `defer`, the push is handed to the caller rather than awaited here,
 * and `pushed` answers `false` because it has not happened.
 *
 * A local write refused for room is made once more after the caches are brought within their room
 * (§14.6): a storage the vault has filled since the last cache write would otherwise lose the
 * picture and its push beside caches with megabytes to give.
 */
export async function saveThumb(
  deps: ThumbStoreDeps,
  itemId: string,
  bytes: Bytes,
  defer?: DeferUpload,
): Promise<{ readonly pushed: boolean; readonly sealedBytes: number }> {
  const sealed = await deps.cipher.seal(itemId, bytes);
  await keepCaptured(async () => {
    await writeThumb(itemId, sealed, deps.cipher.epoch);
    await touchThumb(deps, itemId);
  });
  await evictThumbs();
  // The *sealed* length, because that is what `ThumbMeta.bytes` is for: a quota estimate that costs
  // no decryption (§3.2).
  const sealedBytes = sealed.length;

  const provider = deps.provider;
  if (provider === null || !hasHeavyTier(provider)) return { pushed: false, sealedBytes };
  const push = async (): Promise<boolean> => {
    try {
      await provider.putThumb(itemId, sealed);
      return true;
    } catch {
      // Offline, unauthorized, rate-limited. Nothing to report and nobody to report it to: the
      // picture is a decoration and the local copy is already good.
      return false;
    }
  };
  if (defer !== undefined) {
    defer(async () => {
      await push();
    });
    return { pushed: false, sealedBytes };
  }
  return { pushed: await push(), sealedBytes };
}

/** What a viewer can be shown for one item. */
export type ThumbState =
  /** Bytes in hand. */
  | 'ready'
  /**
   * The item claims a thumbnail, this device does not hold it, and the backend that does cannot be
   * reached from here — or holds no file for it, or one that will not open, or only an earlier
   * picture than the one the record names (§14.1, §14.6). The row shows favicon and title with a
   * quiet "not on this computer" note rather than a spinner that never resolves (§14.5) — not "in
   * Drive": a Chrome-tier preview kept on one computer only reaches this state too, and has no Drive
   * copy.
   */
  | 'remote'
  /** No picture: none named by a record, and none on the backend this vault can open. */
  | 'none';

export interface LoadedThumb {
  readonly state: ThumbState;
  readonly bytes: Bytes | null;
}

/**
 * Every start and finish of a capture's picture write in this worker, and how many are under way.
 *
 * A capture writes the picture before its record and a view reads the record before the cache, so a
 * view in between sees bytes its record does not name and would drop — or overwrite with Drive's —
 * the picture the record is about to name (§14.6). Memory is enough: a view and a capture run in the
 * same worker, and a worker torn down takes both with it.
 */
let pictureWrites = 0;
let picturesWriting = 0;

/**
 * Count a picture write as under way, from before its bytes reach the cache until its record is
 * written. Call what comes back once, when the record is down or the attempt gave up.
 */
export function writingPicture(): () => void {
  pictureWrites++;
  picturesWriting++;
  return () => {
    pictureWrites++;
    picturesWriting--;
  };
}

/** Where picture writes stand, taken by a view in the same tick as it reads the record. */
export function pictureStamp(): number {
  return pictureWrites;
}

/** Whether no picture write started, finished or was under way since `stamp`. */
function settled(stamp: number): boolean {
  return pictureWrites === stamp && picturesWriting === 0;
}

/**
 * The plaintext bytes of one thumbnail.
 *
 * Local cache first, and on a miss the provider — which is a network request and therefore happens
 * only for a picture somebody asked to look at. **Nothing here runs while a list is merely being
 * rendered** (INV-4): the caller is a click on an eye icon or a hover that survived its delay.
 *
 * `expected` is the record's `sha256`, and **only bytes that match it are the picture** (§14.6).
 * The record and the bytes travel separately, so after a refresh or an address edit on another
 * computer this cache still holds the picture before; and Drive can lag the record, because the
 * push comes after it and a failed one is swallowed. Cached bytes that do not match are dropped and
 * fetched again; fetched bytes that do not match are not cached, and answer `remote` so that the
 * next view asks again — as do no file at all and one that will not open, when the record names a
 * picture.
 *
 * `stamp` is {@link pictureStamp} from when `expected` was read. If a capture wrote since, the cache
 * may hold a picture a newer record names, and nothing is dropped or cached — each check is made in
 * the same tick as the storage call it guards, so the call is queued before any later capture's.
 *
 * Bytes that are the picture are answered even when this computer cannot keep them, or cannot note
 * that they were viewed: those writes are for the next view, and a refusal is its round trip.
 */
export async function loadThumb(
  deps: ThumbStoreDeps,
  itemId: string,
  expected?: string,
  stamp = pictureStamp(),
): Promise<LoadedThumb> {
  const cached = await readThumb(itemId);
  if (cached !== null) {
    const bytes = await openQuietly(deps, itemId, cached);
    if (bytes !== null && (await names(expected, bytes))) {
      await touchThumb(deps, itemId).catch(() => undefined);
      return { state: 'ready', bytes };
    }
    // Sealed bytes that will not open are bytes from another vault, or a damaged value; bytes that
    // open and do not match are an older picture of this item. Either way this device does not have
    // the picture; drop the value so the miss path can replace it.
    if (settled(stamp)) await deleteThumbs([itemId]);
  }

  if (!hasHeavyTier(deps.provider)) return { state: 'remote', bytes: null };

  let fetched: Bytes | null;
  try {
    const raw = (await deps.provider?.getThumb(itemId)) ?? null;
    // Copied into a plain `ArrayBuffer`-backed view: `SyncProvider` answers with a bare
    // `Uint8Array`, which under TS 5.7+ may be backed by a `SharedArrayBuffer` and is therefore not
    // a `BufferSource` the crypto layer will take (`codec.ts`, `Bytes`).
    fetched = raw === null ? null : new Uint8Array(raw);
  } catch {
    return { state: 'remote', bytes: null };
  }
  // No file on Drive — the push failed or has not run yet (§14.1) — or one that will not open:
  // damaged, or sealed by another vault. With a record naming a picture, there is a picture, and this
  // is not where it is (§14.5).
  const bytes = fetched === null ? null : await openQuietly(deps, itemId, fetched);
  if (fetched === null || bytes === null) {
    return { state: expected === undefined ? 'none' : 'remote', bytes: null };
  }
  if (!(await names(expected, bytes))) return { state: 'remote', bytes: null };

  if (settled(stamp)) {
    // Kept if it can be (§14.6). The bytes are in hand and are the picture, so a storage that will
    // not keep them — full, most likely — costs the next view a round trip, never this one the
    // picture. The caches are fitted to their room either way, which makes room for the next.
    await writeThumb(itemId, fetched, deps.cipher.epoch)
      .then(() => touchThumb(deps, itemId))
      .catch(() => undefined);
    await evictThumbs().catch(() => undefined);
  }
  return { state: 'ready', bytes };
}

/**
 * Forget thumbnails for items that are going away.
 *
 * The local copy always goes. The remote copy is best-effort and its failure is swallowed, because
 * the alternative is refusing to delete a bookmark because Drive is unreachable — and the file left
 * behind is one sealed blob in the user's own Drive folder, which the next successful delete for
 * that item, or the user, can clear.
 */
export async function dropThumbs(deps: ThumbStoreDeps, itemIds: readonly string[]): Promise<void> {
  if (itemIds.length === 0) return;
  await deleteThumbs(itemIds);
  if (!hasHeavyTier(deps.provider)) return;
  for (const id of itemIds) {
    try {
      await deps.provider?.deleteThumb(id);
    } catch {
      // See above.
    }
  }
}

/**
 * Delete what a housekeeping sweep found nothing in the vault for, pictures or icons, an entry at a
 * time: Drive's copy, then the one here (§14.6).
 *
 * `gone` is asked in the tick each deletion is issued: what has come back into the vault since the
 * sweep compared is kept, and `gone` throws once the vault is locked, so a lock stops the sweep with
 * at most the one already asked for still to finish. Drive's copy goes first because a sweep deletes
 * there only what it finds stored here: cut short, it leaves the rest for the next one to find. A
 * deletion Drive refuses is swallowed, as in {@link dropThumbs}. Answers what left this computer.
 */
export async function dropOrphans(
  names: readonly string[],
  gone: (name: string) => boolean,
  provider: SyncProvider | null,
  onDrive: (drive: SyncProvider, name: string) => Promise<void>,
  here: (names: readonly string[]) => Promise<void>,
): Promise<readonly string[]> {
  const drive = hasHeavyTier(provider) ? provider : null;
  const dropped: string[] = [];
  for (const name of names) {
    if (!gone(name)) continue;
    try {
      if (drive !== null) await onDrive(drive, name);
    } catch {
      // See `dropThumbs`.
    }
    if (!gone(name)) continue;
    await here([name]);
    dropped.push(name);
  }
  return dropped;
}

/**
 * Take cached pictures no record names off this computer (§14.6): the bytes and their LRU entries,
 * and nothing on the provider. Answers whether it did.
 *
 * `stamp` is {@link pictureStamp} from when the records were read. A capture that wrote since may
 * have put a picture in the cache that its record is about to name, and then nothing is removed —
 * checked in the tick the removal is issued, as {@link loadThumb} checks.
 */
export async function dropUnnamedThumbs(
  itemIds: readonly string[],
  stamp: number,
): Promise<boolean> {
  if (itemIds.length === 0 || !settled(stamp)) return false;
  await deleteThumbs(itemIds);
  return true;
}

/** Record that a picture was looked at. This is the whole of the LRU's input. */
export async function touchThumb(deps: ThumbStoreDeps, itemId: string): Promise<void> {
  const lru = await readThumbsLru();
  lru[itemId] = (deps.now ?? Date.now)();
  await writeThumbsLru(lru, deps.cipher.epoch);
}

/**
 * Bring the cache back under the cap and the room the vault leaves it (§5.1), oldest view first —
 * the icons too, should the room have shrunk below what they hold.
 *
 * A thumbnail with no LRU entry sorts as never-viewed and goes first: the only way to have bytes and
 * no entry is a write that was interrupted between the two, and a picture nobody has looked at is
 * the cheapest thing to lose. Returns what was evicted, for the tests and for nothing else.
 */
export async function evictThumbs(cap: number = THUMB_CACHE_BYTES): Promise<readonly string[]> {
  return (await fitCaches({ thumb: cap })).thumb;
}

/** Whether `bytes` are the picture a record's digest names. No digest asks nothing. */
async function names(expected: string | undefined, bytes: Bytes): Promise<boolean> {
  return expected === undefined || toBase64Url(await sha256(bytes)) === expected;
}

/** Unseal, answering `null` rather than throwing — see {@link loadThumb} for why. */
async function openQuietly(
  deps: ThumbStoreDeps,
  itemId: string,
  sealed: Bytes,
): Promise<Bytes | null> {
  try {
    return await deps.cipher.open(itemId, sealed);
  } catch {
    return null;
  }
}
