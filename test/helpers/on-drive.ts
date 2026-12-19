/**
 * What the records of what Drive holds say, read out of `storage.local` (ARCHITECTURE §5.1, §13.3).
 *
 * Each entry is its own key — `vm.thumbsOnDrive.<itemId>`, `vm.iconsOnDrive.<name>` — so "the
 * record" a test asks about is every key under one prefix, gathered into the name → digest map the
 * assertions compare. No entry at all is `{}`: with one key per entry there is no record left
 * behind empty, and nothing to tell apart from one removed.
 */

import { LOCAL_KEYS, type CachedKind } from '../../src/storage/local.js';

export function notesOf(
  stored: Readonly<Record<string, unknown>>,
  kind: CachedKind,
): Record<string, unknown> {
  const prefix = kind === 'thumb' ? LOCAL_KEYS.thumbsOnDrivePrefix : LOCAL_KEYS.iconsOnDrivePrefix;
  return Object.fromEntries(
    Object.entries(stored)
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => [key.slice(prefix.length), value]),
  );
}

/** The names one record holds an entry for, sorted. */
export function notedNames(stored: Readonly<Record<string, unknown>>, kind: CachedKind): string[] {
  return Object.keys(notesOf(stored, kind)).sort();
}
