/**
 * Schema migrations (ARCHITECTURE §3.3).
 *
 * An ordered registry of `(from, to, run)` steps applied in sequence over the **decrypted** item
 * set. The rules that matter:
 *
 * - A vault older than us is migrated in memory on unlock and written back on the next commit, so
 *   a user who never edits anything never has their vault rewritten under them.
 * - A vault **newer** than us throws `UnsupportedSchemaError` and is never written. Downgrade-
 *   writing would silently destroy whatever the newer version added, and the user would not find
 *   out until they opened the vault on the device that could read it.
 * - Steps are pure functions with a committed fixture each, so they are exercised by a real vault
 *   rather than being dead code that first runs on someone's only copy.
 *
 * `v1` is deliberately reserved as "pre-tags/notes/thumbs, integer ordering" — it never shipped,
 * and it exists so this machinery is tested rather than theoretical.
 */

import { CorruptVaultError, UnsupportedSchemaError } from '../crypto/errors.js';
import { FIRST_ORDER, isOrderKey, ordersBetween } from './order.js';
import { ROOT_ID, SCHEMA_VERSION, type BucketPayload, type VaultItem } from './types.js';

/** The loose shape a migration works on: a payload whose items have not been validated yet. */
export interface RawPayload {
  readonly items: readonly Record<string, unknown>[];
}

export interface MigrationStep {
  readonly from: number;
  readonly to: number;
  readonly run: (payload: RawPayload) => RawPayload;
}

/**
 * v1 → v2.
 *
 * v1 had no `tags`, `note`, `og` or `thumb`, and ordered siblings with an integer `order`. The
 * integers become fractional index keys (`order.ts`) so that from here on a reorder touches one
 * item; the new optional fields are left **absent** rather than written as `[]`/`""`, because
 * absent and empty mean the same thing to every reader (`tagsOf`, `noteOf`) and an empty array in
 * every item costs real bytes against a 100 KB sync quota.
 */
const v1ToV2: MigrationStep = {
  from: 1,
  to: 2,
  run: (payload) => {
    const bySibling = new Map<string, Record<string, unknown>[]>();
    for (const item of payload.items) {
      const parentId = typeof item['parentId'] === 'string' ? item['parentId'] : ROOT_ID;
      const group = bySibling.get(parentId) ?? [];
      group.push(item);
      bySibling.set(parentId, group);
    }

    const items: Record<string, unknown>[] = [];
    for (const group of bySibling.values()) {
      group.sort((a, b) => numericOrder(a) - numericOrder(b));
      const keys = ordersBetween(null, null, group.length);
      group.forEach((item, index) => {
        items.push({ ...item, order: keys[index] });
      });
    }
    return { items };
  },
};

/** Every migration this build knows, in application order. */
export const MIGRATIONS: readonly MigrationStep[] = [v1ToV2];

/**
 * Migrate a decrypted payload from schema version `from` up to `to` (our version by default).
 *
 * Throws `UnsupportedSchemaError` for a newer vault and `CorruptVaultError` when there is no path —
 * a version we once knew and dropped, or a header claiming something that was never a version.
 *
 * `strict` is how an import reads a file (ARCHITECTURE §11.1): an item {@link asVaultItem} would
 * have to tidy or leave out refuses the whole file instead, naming the item's position and nothing
 * it holds.
 */
export function migrate(
  raw: unknown,
  from: number,
  to: number = SCHEMA_VERSION,
  strict = false,
): BucketPayload {
  if (!Number.isSafeInteger(from) || from < 1) {
    throw new CorruptVaultError(`Vault declares an invalid schema version ${String(from)}.`);
  }
  if (from > to) throw new UnsupportedSchemaError(from, to);

  let payload = asRawPayload(raw);
  let version = from;
  while (version < to) {
    const step = MIGRATIONS.find((candidate) => candidate.from === version);
    if (step === undefined) {
      throw new CorruptVaultError(`No migration path from schema version ${version} to ${to}.`);
    }
    payload = step.run(payload);
    version = step.to;
  }
  return { items: payload.items.flatMap((item, index) => asVaultItem(item, index, strict) ?? []) };
}

/** Whether `migrate` would change anything — i.e. whether unlock has to mark the vault dirty. */
export function needsMigration(schemaVersion: number): boolean {
  return schemaVersion < SCHEMA_VERSION;
}

function asRawPayload(raw: unknown): RawPayload {
  if (raw === null || typeof raw !== 'object') {
    throw new CorruptVaultError('Vault payload is not an object.');
  }
  const items = (raw as { items?: unknown }).items;
  if (!Array.isArray(items)) {
    throw new CorruptVaultError('Vault payload has no items array.');
  }
  for (const item of items) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new CorruptVaultError('Vault payload contains an item that is not an object.');
    }
  }
  return { items: items as Record<string, unknown>[] };
}

const isString = (value: unknown): boolean => typeof value === 'string';
const isNumber = (value: unknown): boolean => typeof value === 'number';
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
/** Absent, or what `check` asks for. */
const optional = (value: unknown, check: (value: unknown) => boolean): boolean =>
  value === undefined || check(value);

/** The optional fields of ARCHITECTURE §3.2, and the shape each must have to be kept. */
const OPTIONAL_FIELDS: readonly (readonly [string, (value: unknown) => boolean])[] = [
  ['deleted', (value) => value === true],
  ['deletedAt', isNumber],
  ['note', isString],
  ['tags', (value) => Array.isArray(value) && value.every(isString)],
  ['openedAt', isNumber],
  ['openCount', isNumber],
  [
    'og',
    (value) =>
      isRecord(value) &&
      optional(value['title'], isString) &&
      optional(value['description'], isString),
  ],
  [
    'thumb',
    (value) =>
      isRecord(value) &&
      isString(value['sha256']) &&
      ['w', 'h', 'bytes', 'at'].every((key) => isNumber(value[key])) &&
      (value['src'] === 'og' || value['src'] === 'twitter') &&
      optional(value['driveId'], isString),
  ],
];

/**
 * Whether an address is a script or a document of its own rather than a place: `javascript:` or
 * `data:` (ARCHITECTURE §3.5). No version ever saved one — every way in is held to an allowlist — so
 * only a file made or edited by something else brings one.
 *
 * `URL` decides, as it does when the address is opened: it drops spaces and control characters in
 * front and tabs and line breaks anywhere, and ignores case. Trimmed first, because `normalizeUrl`
 * trims more than `URL` does: one behind a no-break space is no address to `URL`, and became a script
 * the first time anything here wrote it again. What `URL` still cannot parse has no scheme, and is
 * left alone.
 *
 * Asked of every bookmark at every unlock, so an address is parsed only if its first visible
 * character could start either scheme.
 */
export function isPayloadUrl(url: string): boolean {
  if (!/^[\s\p{Cc}]*[dj]/iu.test(url)) return false;
  try {
    return ['javascript:', 'data:'].includes(new URL(url.trim()).protocol);
  } catch {
    return false;
  }
}

/**
 * The one place a decrypted payload becomes a typed `VaultItem` (ARCHITECTURE §3.3).
 *
 * A required field that is missing or mistyped refuses the payload: that is a migration step that
 * forgot a field, or a vault written by a build with a bug, and it must not propagate as a
 * plausible-looking item that breaks something three layers up.
 *
 * The rest is **hostile input**, because authentication proves only that whoever sealed the bytes
 * knew the password — a `.vmv` is sealed under one its author chose. An optional field of the wrong
 * shape is dropped and an unusable `order` becomes the first key: one item with `tags: 5` broke the
 * tag list, search and every later merge on every computer that held it, and a vault or a peer that
 * already holds one is not reached by any check at the import. Every computer tidies the same bytes
 * the same way, so merges still agree; and a well-formed item is returned as the very object it came
 * in as, so reading never changes a byte of a vault any build wrote.
 *
 * An item under an id no build mints — empty, or the root's — is left out (`null`): the id is the
 * item, so there is nothing to tidy. One named after the root is the parent of the whole top level,
 * and deleting it deletes all of that; an empty one cannot be opened, edited or deleted. A bookmark
 * whose address is a script or a page of its own is left out too ({@link isPayloadUrl}). An item that
 * is its own parent is kept, since a merge or an import puts it at the top level.
 *
 * `strict` (an import, §11.1) refuses whatever would be tidied or left out, because there the user
 * still has the file and nothing has been written. Reading leaves nothing behind that this refuses,
 * so a file this build writes is one it restores. Errors name the item's position in the payload,
 * never anything it holds.
 */
function asVaultItem(
  raw: Record<string, unknown>,
  index: number,
  strict: boolean,
): VaultItem | null {
  const fail = (what: string): never => {
    throw new CorruptVaultError(`Vault item ${index} has ${what}.`);
  };
  const type = raw['type'];
  if (type !== 'bookmark' && type !== 'folder') fail('an unknown type');
  for (const field of ['id', 'parentId', 'title', 'order'] as const) {
    if (!isString(raw[field])) fail(`no string "${field}"`);
  }
  for (const field of ['createdAt', 'updatedAt', 'rev'] as const) {
    if (!isNumber(raw[field])) fail(`no numeric "${field}"`);
  }
  if (type === 'bookmark' && !isString(raw['url'])) fail('no string "url"');

  const id = raw['id'];
  if (id === '' || id === ROOT_ID) return strict ? fail('an unusable "id"') : null;
  if (type === 'bookmark' && isPayloadUrl(raw['url'] as string)) {
    return strict ? fail('an unusable "url"') : null;
  }
  let item = raw;
  const tidied = (field: string): Record<string, unknown> => {
    if (strict) fail(`an unusable "${field}"`);
    return (item = item === raw ? { ...raw } : item);
  };
  for (const [field, valid] of OPTIONAL_FIELDS) {
    if (raw[field] !== undefined && !valid(raw[field])) Reflect.deleteProperty(tidied(field), field);
  }
  if (!isOrderKey(raw['order'] as string)) tidied('order')['order'] = FIRST_ORDER;
  // Checked field by field above; there is no narrowing a type predicate could do here that this has
  // not already done.
  return item as unknown as VaultItem;
}

/** v1 ordering was an integer. Anything else sorts to the front, deterministically. */
function numericOrder(item: Record<string, unknown>): number {
  const order = item['order'];
  return typeof order === 'number' && Number.isFinite(order) ? order : 0;
}
