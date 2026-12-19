/**
 * Stored favicons: one sealed icon per host, kept so a vault restored on a second computer shows
 * real icons instead of a column of initials (ARCHITECTURE §10.1, issue #6).
 *
 * It is `store.ts` one level of indirection further along, and the indirection is the point.
 *
 * - **Keyed by host, not by item.** Fifty bookmarks on one host share one file. That is what makes
 *   icons about two orders of magnitude cheaper than thumbnails, which are per item because every
 *   page has a different picture.
 * - **The stored name is an HMAC of the host, never the host.** The set of domains is enumerable:
 *   an unkeyed name would let anyone holding the Drive folder hash the top million sites and read
 *   off which files are present — the leak D28 refuses a third-party favicon service over. This
 *   module never writes a host anywhere; it asks {@link IconCipher.name} and files the answer.
 * - **Nothing here has a key**, exactly as `store.ts` has none. The repository lends naming,
 *   sealing and opening, and keeps the key to itself.
 *
 * What this module does *not* do is decide when to capture. Reading `_favicon/` needs `chrome`, so
 * that lives in `background/favicons.ts`, with the three moments it is allowed to happen at.
 */

import type { Bytes } from '../crypto/codec.js';
import { equalBytes } from '../crypto/hash.js';
import {
  deleteIcons,
  fitCaches,
  forgetOnDrive,
  keepCaptured,
  listIconNames,
  listOnDrive,
  readIcon,
  readIconsLru,
  writeIcon,
  writeIconsLru,
} from '../storage/local.js';
import type { IconCipher } from '../storage/repo.js';
import type { SyncProvider } from '../sync/provider.js';
import { dropOrphans, hasHeavyTier, type DeferUpload } from './store.js';

/**
 * The most of `storage.local` the icon cache may take (§5.1) — less, when the room the vault leaves
 * the two caches is smaller.
 *
 * 1 MB beside the thumbnail cache's 8, and its own cache rather than a share of one: an evicted
 * picture costs one round trip for one item, while an evicted icon costs one for every row on that
 * host — and a vault whose pictures filled a shared cache would leave a restored profile looking
 * exactly as it did before any of this existed. At 1–3 KB an icon this holds a few hundred hosts,
 * which is more than the vault sizes §5.3 calls comfortable.
 */
export const ICON_CACHE_BYTES = 1024 * 1024;

/**
 * The largest response we will keep.
 *
 * A favicon is 1–3 KB. These bytes come from Chrome's own cache rather than from a page, so this is
 * not the hostile-input boundary §14.2 is — it is a bound on how wrong that assumption can be.
 */
export const MAX_ICON_BYTES = 64 * 1024;

/* -------------------------------------------------- where an icon came from (§10.1, D37) */

/**
 * The two sources an icon can have.
 *
 * `chrome` is `_favicon/` — the browser's own database, free to read and stored exactly as returned.
 * `page` is Phase 19's: the bytes the page itself served for `tab.favIconUrl`, fetched in page
 * context and put through `processIcon`. It decided what a refresh was allowed to destroy until a
 * refresh stopped destroying anything (§10.1); it is still written, and read, so a later rule can ask.
 */
export type IconSource = 'chrome' | 'page';

/**
 * The frame that carries {@link IconSource} inside the sealed plaintext: `0xF0 'V' 'M' <source>`.
 *
 * **`0xF0` is the whole trick.** No image format this store can hold begins with it — PNG is `0x89`,
 * JPEG `0xFF 0xD8`, GIF `'G'`, BMP `'B'`, WebP `'R'`, ICO and AVIF `0x00` — so a stored blob that
 * does not start with this frame cannot be an ambiguous case. It is an icon written **before Phase
 * 19**, and every one of those is a `_favicon/` response. {@link unframeIcon} reads it as `chrome`
 * and hands back the bytes untouched.
 *
 * That is what makes this free to introduce: nothing already in a vault is invalidated, nothing is
 * re-uploaded on upgrade, and no `SCHEMA_VERSION` is involved — the icon store is not part of the
 * vault format (§10.1).
 *
 * It lives in the plaintext rather than in the AAD because the AAD has to be built *before* the blob
 * opens; a provenance field there would mean sealing under one of two AADs and, at read time,
 * trying both to see which authenticates.
 */
const FRAME_MAGIC = Object.freeze([0xf0, 0x56, 0x4d]); // 0xF0 'V' 'M'

/** The byte that names the source, and the only part of the frame that varies. */
const SOURCE_BYTE: Readonly<Record<IconSource, number>> = { chrome: 0x63, page: 0x70 }; // 'c', 'p'

/** Wrap icon bytes for storage. The inverse of {@link unframeIcon}. */
export function frameIcon(source: IconSource, bytes: Bytes): Bytes {
  const framed = new Uint8Array(FRAME_MAGIC.length + 1 + bytes.length);
  framed.set(FRAME_MAGIC, 0);
  framed[FRAME_MAGIC.length] = SOURCE_BYTE[source];
  framed.set(bytes, FRAME_MAGIC.length + 1);
  return framed;
}

/**
 * Read a stored blob back into its source and its image bytes.
 *
 * An unframed blob — or one carrying a source byte this build does not know — is `chrome` with the
 * bytes as they are. Both are the same judgement: this is an older or stranger writer's icon, it is
 * a cache of something re-capturable, and the browser's own is the plainer reading of the two.
 */
export function unframeIcon(stored: Bytes): { readonly source: IconSource; readonly bytes: Bytes } {
  const framed =
    stored.length > FRAME_MAGIC.length &&
    FRAME_MAGIC.every((byte, at) => stored[at] === byte) &&
    stored[FRAME_MAGIC.length] === SOURCE_BYTE.page;
  return framed
    ? { source: 'page', bytes: stored.subarray(FRAME_MAGIC.length + 1) }
    : { source: 'chrome', bytes: unframeChrome(stored) };
}

/** Strip a `chrome` frame if there is one; hand back an unframed blob as it stands. */
function unframeChrome(stored: Bytes): Bytes {
  const framed =
    stored.length > FRAME_MAGIC.length &&
    FRAME_MAGIC.every((byte, at) => stored[at] === byte) &&
    stored[FRAME_MAGIC.length] === SOURCE_BYTE.chrome;
  return framed ? stored.subarray(FRAME_MAGIC.length + 1) : stored;
}

export interface IconStoreDeps {
  readonly cipher: IconCipher;
  /** The active provider, or `null` when there is no backend to reach. */
  readonly provider: SyncProvider | null;
  readonly now?: () => number;
}

/**
 * The host an icon is filed under: the URL's `host`, with a leading `www.` dropped.
 *
 * The same string the row shows under the title (`ui/favicon.ts`, `displayHost`), so one icon
 * serves the rows that look to a reader like they share a site. `null` for anything `URL` will not
 * parse — a bookmark is stored as the user saved it, and one that is not a URL keeps its letter.
 */
export function iconHost(pageUrl: string): string | null {
  try {
    const host = new URL(pageUrl).host.replace(/^www\./u, '');
    return host === '' ? null : host;
  } catch {
    return null;
  }
}

/** What a `_favicon/` response is worth keeping as. */
export type IconVerdict = 'store' | 'placeholder' | 'empty' | 'too-large';

/**
 * Judge one `_favicon/` response.
 *
 * **The placeholder check is the one that matters.** Chrome answers for a site it knows nothing
 * about with a generic globe, at HTTP 200 — two never-visited hosts get byte-identical bytes — so
 * without this the vault fills with hundreds of copies of one picture. The comparison is against
 * the bytes this same Chrome returns for a page that can never have an icon, not against a hash
 * committed to this repository: the globe differs per requested size and is free to change with a
 * Chrome version or a theme (§10.1, measured).
 *
 * A `null` placeholder means the calibration itself failed, and then nothing is stored — an unknown
 * globe is a globe we would otherwise store several hundred times.
 */
export function classifyIcon(bytes: Bytes, placeholder: Bytes | null): IconVerdict {
  if (bytes.length === 0) return 'empty';
  if (bytes.length > MAX_ICON_BYTES) return 'too-large';
  if (placeholder === null || equalBytes(bytes, placeholder)) return 'placeholder';
  return 'store';
}

/**
 * Seal one host's icon, write both copies, then bring the cache back under its cap.
 *
 * `source` is stamped into the plaintext by {@link frameIcon} before sealing, so it travels with the
 * bytes to Drive and back and costs no second read to recover.
 *
 * Given `defer`, the push to the provider is handed to the caller instead of awaited, exactly as
 * `saveThumb` does it (`store.ts`, {@link DeferUpload}), and `pushed` answers `false`.
 */
export async function saveIcon(
  deps: IconStoreDeps,
  host: string,
  bytes: Bytes,
  source: IconSource = 'chrome',
  defer?: DeferUpload,
): Promise<{ readonly name: string; readonly pushed: boolean }> {
  const name = await deps.cipher.name(host);
  const sealed = await deps.cipher.seal(name, frameIcon(source, bytes));
  await keepCaptured(async () => {
    await writeIcon(name, sealed, deps.cipher.epoch);
    await touchIcon(deps, name);
  });
  await evictIcons();

  const provider = deps.provider;
  if (provider === null || !hasHeavyTier(provider)) return { name, pushed: false };
  const push = async (): Promise<boolean> => {
    try {
      await provider.putIcon(name, sealed);
      return true;
    } catch {
      // Offline, unauthorized, rate-limited. The local copy is already good, and an icon is not
      // worth reporting a failure over. Nothing re-pushes it: an add for the same host finds the
      // local copy and stops, so only an explicit refresh carries it up.
      return false;
    }
  };
  if (defer !== undefined) {
    defer(async () => {
      await push();
    });
    return { name, pushed: false };
  }
  return { name, pushed: await push() };
}

/**
 * The plaintext bytes of one host's icon, or `null`.
 *
 * Local cache first, and on a miss the provider — which is a network request, and is the whole
 * point of the feature: on a freshly restored profile the local cache is empty and Drive holds
 * every icon the vault has. It happens for a host whose row is on screen, never for the vault at
 * large (§10.1, "three moments").
 */
export async function loadIcon(deps: IconStoreDeps, host: string): Promise<StoredIcon | null> {
  const name = await deps.cipher.name(host);

  const cached = await readIcon(name);
  if (cached !== null) {
    const bytes = await openQuietly(deps, name, cached);
    if (bytes !== null) {
      await touchIcon(deps, name).catch(() => undefined);
      return unframeIcon(bytes);
    }
    // Sealed bytes that will not open belong to another vault, or to an older schema (§10.1). Drop
    // them so the miss path can replace them; an icon is a cache of something re-capturable.
    await deleteIcons([name]);
  }

  if (!hasHeavyTier(deps.provider)) return null;

  let fetched: Bytes | null;
  try {
    const raw = (await deps.provider?.getIcon(name)) ?? null;
    // Copied into a plain `ArrayBuffer`-backed view for the reason `store.ts` copies: a bare
    // `Uint8Array` from a provider may be `SharedArrayBuffer`-backed, and is then not a
    // `BufferSource` the crypto layer will take.
    fetched = raw === null ? null : new Uint8Array(raw);
  } catch {
    return null;
  }
  if (fetched === null) return null;

  const bytes = await openQuietly(deps, name, fetched);
  if (bytes === null) return null;

  // Kept if it can be, as a picture is (§14.6): the row is drawn now, the cache is for the next.
  await writeIcon(name, fetched, deps.cipher.epoch)
    .then(() => touchIcon(deps, name))
    .catch(() => undefined);
  await evictIcons().catch(() => undefined);
  return unframeIcon(bytes);
}

/** One stored icon: the image bytes, and where they came from. */
export interface StoredIcon {
  readonly source: IconSource;
  readonly bytes: Bytes;
}

/** Whether this device already holds an icon for a host, without opening it. */
export async function hasIcon(deps: IconStoreDeps, host: string): Promise<boolean> {
  return (await readIcon(await deps.cipher.name(host))) !== null;
}

/** Forget the icons for a set of hosts: the local copy always, the remote one best-effort. */
export async function dropIcons(deps: IconStoreDeps, hosts: readonly string[]): Promise<void> {
  if (hosts.length === 0) return;
  const names = await Promise.all(hosts.map((host) => deps.cipher.name(host)));
  await deleteIcons(names);
  if (!hasHeavyTier(deps.provider)) return;
  for (const name of names) {
    try {
      await deps.provider?.deleteIcon(name);
    } catch {
      // Same as a thumbnail: refusing to tidy up because Drive is unreachable would be worse than
      // one sealed blob left behind in the user's own folder.
    }
  }
}

/**
 * Drop the icons of hosts that are no longer in the vault (§10.1, §14.6).
 *
 * By comparison rather than by list, and that is not an optimisation: a **host** leaves the vault
 * when its last bookmark does, and no delete ever mentions a host. The same walk catches what a
 * merge, an import or a rollback left behind.
 *
 * What Drive is on record as holding is compared too, and not only for the icons stored here: one
 * the cap evicted before its host left leaves an entry nothing else would ever forget (§14.6).
 *
 * `unchanged` answers whether the vault still holds the items `liveHosts` was read from, and throws
 * once it is locked. It is asked after every wait. Any change ends the sweep, as a host that came back
 * cannot be told without keying them all again; and the cipher's keys outlive a lock, after which no
 * host may be named with them, nor anything deleted.
 */
export async function sweepIcons(
  deps: IconStoreDeps,
  liveHosts: Iterable<string>,
  unchanged: () => boolean,
): Promise<readonly string[]> {
  const stored = await listIconNames();
  const noted = await listOnDrive('icon');
  if (stored.length === 0 && noted.length === 0) return [];
  const live = new Set<string>();
  for (const host of new Set(liveHosts)) {
    if (!unchanged()) return [];
    live.add(await deps.cipher.name(host));
  }
  const gone = (name: string): boolean => unchanged() && !live.has(name);
  const onDrive = (drive: SyncProvider, name: string): Promise<void> => drive.deleteIcon(name);
  const dropped = await dropOrphans(stored, gone, deps.provider, onDrive, deleteIcons);
  const left = noted.filter(gone);
  if (left.length > 0) await forgetOnDrive('icon', ...left);
  return dropped;
}

/** Record that an icon was shown. The whole of the LRU's input. */
export async function touchIcon(deps: IconStoreDeps, name: string): Promise<void> {
  const lru = await readIconsLru();
  lru[name] = (deps.now ?? Date.now)();
  await writeIconsLru(lru, deps.cipher.epoch);
}

/**
 * Bring the icon cache back under its cap and the room the vault leaves it (§5.1),
 * least-recently-shown first — and the pictures under what the room leaves beside the icons, since
 * pictures give way first. Local only: Drive is the system of record, which is what makes the cap
 * safe to enforce.
 */
export async function evictIcons(cap: number = ICON_CACHE_BYTES): Promise<readonly string[]> {
  return (await fitCaches({ icon: cap })).icon;
}

async function openQuietly(
  deps: IconStoreDeps,
  name: string,
  sealed: Bytes,
): Promise<Bytes | null> {
  try {
    return await deps.cipher.open(name, sealed);
  } catch {
    return null;
  }
}
