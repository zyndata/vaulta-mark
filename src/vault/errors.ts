/**
 * The error taxonomy for the vault layer.
 *
 * Same rule as `src/crypto/errors.ts`: nothing crosses a module boundary as a bare `Error`, because
 * the caller's response differs completely between "you asked for an item that is not there" (a
 * bug, or a stale UI) and "these bytes are not a vault" (a restore-from-backup situation).
 *
 * Schema-version failures deliberately reuse `UnsupportedSchemaError` from the crypto taxonomy
 * rather than growing a second one: it is the error a caller already catches around unlock, and
 * splitting it would make every call site handle two names for one condition.
 *
 * Every message here is a *developer* string. User-facing text lives in `_locales` (Phase 12).
 */

import { CorruptVaultError, WrongPasswordError } from '../crypto/errors.js';

/** Base class for everything this layer throws, so a caller can catch the whole family. */
export class VaultError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** A mutation named an item that is not in the vault. */
export class ItemNotFoundError extends VaultError {
  constructor(
    readonly itemId: string,
    options?: ErrorOptions,
  ) {
    super(`No vault item with id ${itemId}.`, options);
  }
}

/**
 * A mutation that the vault refuses to perform: an unknown parent, a folder moved inside itself,
 * a bookmark used as a parent, a duplicate id.
 *
 * These are caller bugs rather than user errors, and they are rejected before anything is written
 * — a half-applied mutation batch would leave the item tree inconsistent behind an intact GCM tag,
 * which is the worst kind of corruption because nothing detects it.
 */
export class InvalidMutationError extends VaultError {}

/** An operation that needs the DEK ran while the vault was locked. Always a caller bug. */
export class VaultLockedError extends VaultError {
  constructor(operation: string, options?: ErrorOptions) {
    super(`The vault is locked; ${operation} requires an unlocked vault.`, options);
  }
}

/**
 * `create()` on a device that already has a vault, `unlock()` on one that has none, or the undo of
 * an import when there is no import left to undo.
 */
export class VaultStateError extends VaultError {}

/** Why a URL cannot be vaulted. Each reason gets its own sentence in the UI. */
export type UnsupportedUrlReason =
  | 'internal-page'
  | 'local-file'
  | 'unsupported-scheme'
  | 'too-long';

/**
 * A URL VaultaMark refuses to store.
 *
 * The reasons are separate because the answers are: a `chrome://` page is not a bookmark anyone
 * could reopen later, a `file://` URL will not open in an incognito window at all, and everything
 * else — `javascript:`, `data:`, `blob:` — is a scheme whose "bookmark" is a payload rather than a
 * destination. Refusing at the point of adding is deliberate: a vault entry that cannot be opened
 * is worse than a refusal the user sees while the tab is still in front of them.
 *
 * `too-long` is the odd one out — the address would open — and is refused for what it would cost:
 * past the limit, one bookmark is a large share of `chrome.storage.sync`, and a page decides how
 * long a link is (ARCHITECTURE §3.5).
 */
export class UnsupportedUrlError extends VaultError {
  constructor(
    readonly reason: UnsupportedUrlReason,
    options?: ErrorOptions,
  ) {
    super(`This URL cannot be vaulted (${reason}).`, options);
  }
}

/**
 * A master password below the hard floor of `MIN_PASSWORD_LENGTH` (ARCHITECTURE §4.6).
 *
 * Enforced in the repository rather than only in the UI, because there is no recovery: a vault
 * created through some future code path that forgot to check would be permanently weak, and the
 * one place that cannot forget is the one that writes the header.
 */
export class WeakPasswordError extends VaultError {
  constructor(readonly minimumLength: number, options?: ErrorOptions) {
    super(`A master password must be at least ${minimumLength} characters.`, options);
  }
}

/**
 * A vault on this computer that the right password could not open, because of what is stored
 * (ARCHITECTURE §5.4.2).
 *
 * A `CorruptVaultError`, so everything that catches that family still does; separate, so the unlock
 * form can say which of the two things it is. `repairable: false` — a bucket does not open under
 * the key, or the bucket table cannot be rebuilt — leaves nothing to try. `repairable: true` means
 * the repair was possible and could not be written: the copy of the damaged records, or the header
 * after it, did not land.
 */
export class VaultDamagedError extends CorruptVaultError {
  constructor(
    readonly repairable: boolean,
    options?: ErrorOptions,
  ) {
    super(
      repairable
        ? 'The vault was damaged by an interrupted save, and the repair could not be written.'
        : 'The vault is damaged in a way that cannot be repaired.',
      options,
    );
  }
}

/**
 * A file picked for an import that is damaged, or that VaultaMark did not make (ARCHITECTURE §11.1).
 *
 * A `CorruptVaultError`, as reading the file throws; separate, because the sentence for that one is
 * about the vault on this computer and sends the reader to restore a backup — which is what they
 * were doing, into a vault with nothing wrong with it.
 */
export class DamagedFileError extends CorruptVaultError {}

/**
 * A wrong password, on a computer whose own password change another computer's replaced before it
 * was synced (ARCHITECTURE §6.3).
 *
 * A `WrongPasswordError`, so everything that catches that still does; separate, so the form can say
 * why the password this computer last set is refused: it was changed on another computer too, and
 * that change is the one kept.
 */
export class PasswordChangedElsewhereError extends WrongPasswordError {}
