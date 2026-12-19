/**
 * The `SyncProvider` boundary (ARCHITECTURE §6.1) — the seam between "the vault" and "wherever the
 * vault is kept".
 *
 * A provider moves {@link EncryptedVault} bytes and **never sees a key**. That is the whole point of
 * the interface: adding the Drive backend was a networking exercise, not a cryptographic
 * one, and nothing on the other side of this file can weaken the vault however it is implemented.
 *
 * The two contracts a provider has to honour, both of which the merge engine depends on:
 *
 * - **`peek()` must not download the payload.** It answers with a {@link RemoteStamp} and nothing
 *   else. The sync engine peeks on every trigger — an unlock, a wake, a change on another
 *   device — and a peek that fetched the vault would turn the cheap "is there anything new?"
 *   question into the expensive one.
 * - **`pushLight()` is a compare-and-swap.** It is given the stamp the caller last saw, and must
 *   fail with {@link PreconditionFailed} rather than overwrite a remote that moved since. Neither
 *   backend offers a real CAS, so both approximate it — which is exactly why the merge engine is
 *   idempotent: a lost race costs a re-merge, never a bookmark.
 */

import type { Bytes } from '../crypto/codec.js';
import type { EncryptedVault } from '../vault/types.js';

/** A provider's answer to "has anything changed?", metadata only. */
export interface RemoteStamp {
  readonly vaultRev: number;
  /** `md5Checksum` on Drive, a hash of `vm.s.meta` on Chrome sync. Cheap change detection. */
  readonly contentHash: string;
  readonly modifiedAt: number;
  /**
   * Drive's `version`: its own count of every change made to the file, as a decimal string. What
   * tells a file one upload past another from one that has moved on further (§6.3). Chrome sync
   * keeps no such count.
   */
  readonly version?: string;
}

export interface ProviderCapabilities {
  /** Whether thumbnails (the heavy tier) can be stored here at all. */
  readonly heavyTier: boolean;
  /** The ceiling the light tier has to fit inside, in bytes. */
  readonly maxLightBytes: number;
}

export interface ProviderUsage {
  readonly usedBytes: number;
  readonly quotaBytes: number;
}

export type ProviderId = 'chrome' | 'drive';

/**
 * Whether stored bucket bytes hold what a header's tag says they do.
 *
 * A callback because the answer takes the vault key, which a provider never holds: the engine hands
 * in a check that does, and the provider hands it bytes.
 */
export type BucketCheck = (index: number, sealed: Bytes, tag: string) => Promise<boolean>;

export interface SyncProvider {
  readonly id: ProviderId;
  readonly capabilities: ProviderCapabilities;

  init(): Promise<void>;
  /** Metadata-only freshness probe. MUST NOT download the payload. `null` means "no remote yet". */
  peek(): Promise<RemoteStamp | null>;
  pullLight(): Promise<EncryptedVault | null>;
  /**
   * Compare-and-swap: fails with {@link PreconditionFailed} if the remote moved past `expect`.
   *
   * `verify` is asked about every bucket the push would leave in place on the remote, and a push
   * with one that fails writes nothing and throws {@link RemoteUnfinished} (§6.3) — unless the push
   * that left it was this install's own, over the very remote being replaced, and wrote that bucket,
   * in which case the bucket is written again instead. A provider that rewrites the whole vault on every push leaves
   * nothing in place, and has nothing to ask.
   */
  pushLight(
    vault: EncryptedVault,
    expect: RemoteStamp | null,
    verify?: BucketCheck,
  ): Promise<RemoteStamp>;

  getThumb(itemId: string): Promise<Uint8Array | null>;
  putThumb(itemId: string, blob: Uint8Array): Promise<void>;
  deleteThumb(itemId: string): Promise<void>;

  /**
   * The heavy tier's second kind of file: one favicon per host (Phase 17, ARCHITECTURE §10.1).
   *
   * Three methods rather than a `kind` parameter on the three above, because the two are keyed by
   * different things — an item id and a *keyed host name* — and a provider that filed them under
   * one name shape could no longer sweep either by comparison. `name` is already an HMAC when it
   * gets here; nothing below this line knows what a host is.
   */
  getIcon(name: string): Promise<Uint8Array | null>;
  putIcon(name: string, blob: Uint8Array): Promise<void>;
  deleteIcon(name: string): Promise<void>;

  usage(): Promise<ProviderUsage>;
  /** Stop using this backend. Does not delete what is already there unless the provider says so. */
  disconnect(): Promise<void>;

  /**
   * Remove the vault from this backend while staying connected to it.
   *
   * Optional, and only meaningful where disconnecting deliberately *keeps* the copy: a Drive file is
   * the user's own, so `disconnect()` leaves it and deleting it is a second explicit act.
   * `storage.sync` has no such distinction — the keys **are** the copy, which is why the Chrome
   * provider's `disconnect()` is documented as destructive — so it does not implement this and a
   * caller that needs "clear the target" falls back to disconnecting there.
   */
  deleteRemote?(): Promise<void>;

  /**
   * Remove the vault file alone, keeping the heavy tier beside it and the connection.
   *
   * How a copy waited on for a day is replaced on Drive (§6.3): the pictures and icons are this
   * vault's, sealed under its keys and read by every computer, and nothing about them is unfinished.
   * Optional for the reason {@link deleteRemote} is: on Chrome sync the area is the vault.
   */
  deleteLight?(): Promise<void>;

  /**
   * What the synced copy is, all of it, as a fingerprint: the same for the same bytes, different
   * once anything of it is written, and nothing of what it holds.
   *
   * What a copy waited on for a day is kept against (§6.3), where a {@link RemoteStamp} does not
   * move with every write. On Chrome sync a push that never finishes leaves the header where it was,
   * so one cut short again, or one whose parts are arriving and whose header is not, rewrites the
   * copy under the same stamp. Optional: Drive's stamp moves with every upload already.
   */
  fingerprint?(): Promise<string>;
}

/* ------------------------------------------------------------------ the error taxonomy */

/**
 * Base class for everything a provider throws.
 *
 * Same rule as the rest of the project: nothing crosses this boundary as a bare `Error`, because
 * the engine's response differs completely between "you are out of quota" (stop, tell the user, and
 * offer Drive), "you are going too fast" (wait exactly this long), and "someone else wrote first"
 * (re-merge and try again).
 */
export class SyncError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** The vault no longer fits in the backend. Recoverable only by deleting or moving to Drive. */
export class QuotaExceeded extends SyncError {
  constructor(
    readonly usedBytes: number,
    readonly quotaBytes: number,
    options?: ErrorOptions,
  ) {
    super(`Sync storage is full: ${usedBytes} of ${quotaBytes} bytes.`, options);
  }
}

/** The write-rate budget is spent. `retryAfterMs` is how long until it is not. */
export class RateLimited extends SyncError {
  constructor(
    readonly retryAfterMs: number,
    options?: ErrorOptions,
  ) {
    super(`Sync write budget exhausted; retry in ${retryAfterMs} ms.`, options);
  }
}

/**
 * The remote moved since the stamp the caller was working from.
 *
 * Carries the stamp that is there now, so the engine can go straight to a merge instead of peeking
 * again for something it already knows.
 */
export class PreconditionFailed extends SyncError {
  constructor(
    readonly current: RemoteStamp | null,
    options?: ErrorOptions,
  ) {
    super('The remote vault changed since it was last read.', options);
  }
}

/** No network. Expected, frequent, and not an error worth showing until it persists. */
export class Offline extends SyncError {}

/** The backend needs the user to sign in or re-grant. Drive is the only source. */
export class AuthRequired extends SyncError {}

/** A thumbnail operation on a provider that has no heavy tier. Check `capabilities` first. */
export class HeavyTierUnsupported extends SyncError {
  constructor(providerId: ProviderId, options?: ErrorOptions) {
    super(`The ${providerId} sync provider cannot store thumbnails.`, options);
  }
}

/**
 * What came back is not a vault: a part the header lists and the area does not have, a truncated
 * file, an unreadable header. A provider cannot tell a push still on its way from one that broke,
 * and says only this; the engine decides which it is (§6.3) — and on Drive, where nothing can be
 * half way, reports one no record of this computer accounts for with this class too.
 */
export class CorruptRemote extends SyncError {
  /**
   * What is there, when its header cannot be read and so gives no {@link RemoteStamp}: the same for
   * the same bytes and different for anything else, and never anything of what is in them. The
   * day a copy is waited on before it may be replaced is kept against it (§6.3). `null` where the
   * header was read and a stamp exists.
   */
  readonly fingerprint: string | null;

  /**
   * What of a pull could be read, when only part of it could: the header, and every bucket whose
   * parts are all there, a bucket missing one left out. Enough to ask whether any of it is this
   * vault's, which is what tells this vault torn from another vault's push cut short (§6.3); never
   * enough to open as a vault. `null` where there is nothing of the sort to read.
   */
  readonly readable: EncryptedVault | null;

  constructor(
    message: string,
    options: ErrorOptions & {
      readonly fingerprint?: string;
      readonly readable?: EncryptedVault;
    } = {},
  ) {
    super(message, options);
    this.fingerprint = options.fingerprint ?? null;
    this.readable = options.readable ?? null;
  }
}

/**
 * The backend answered a request with something this code has no other name for: a refusal such as
 * a `400` or a `409`, or a body that is not JSON — the page a proxy or a captive portal answers in
 * its place. It says that the request failed and nothing about the synced copy (§13.6), so it is
 * never {@link CorruptRemote}, which the engine reports as a synced copy that cannot be read.
 */
export class UnexpectedResponse extends SyncError {}

/**
 * The remote is torn or unreadable, and the push that left it so is not this device's to finish.
 *
 * Another computer's push is on its way or was cut short, and the engine writes nothing — no
 * merge, no push — until the computer whose push it is finishes it (§6.3). Raised by the engine on
 * a Chrome-sync pull, and by a provider whose push would have left one of that push's buckets in
 * place.
 */
export class RemoteUnfinished extends SyncError {}

/**
 * The synced vault cannot be opened with this device's key.
 *
 * Raised by the engine rather than by a provider — the provider moves bytes and has no way to know
 * — but it belongs to this taxonomy because it is what a caller has to distinguish. It means two
 * *different* vaults are sharing one sync area, which normally means someone created a second vault
 * on a profile that already had one waiting. Neither side is damaged and neither will overwrite the
 * other; they simply cannot be merged, and the only ways out are to destroy one of them or to move
 * one to a different backend.
 */
export class VaultMismatch extends SyncError {
  /**
   * Read off a copy that could not be read whole: on Chrome sync another vault's push caught half
   * way, whose header says whose it is (§6.3). Using it here cannot work until it is whole — the
   * adoption pulls it first, and that pull is refused — so Settings offers only the overwrite
   * (§6.5.1).
   */
  readonly incomplete: boolean;

  constructor(message: string, options: ErrorOptions & { readonly incomplete?: boolean } = {}) {
    super(message, options);
    this.incomplete = options.incomplete ?? false;
  }
}
