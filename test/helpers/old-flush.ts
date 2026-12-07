/**
 * A flush as 1.2.3 and earlier wrote it, cut short (ARCHITECTURE §5.4.2).
 *
 * Up to 1.2.3 a flush was three `storage.local` calls: the dirty buckets in one `set`, the buckets
 * that came out empty in one `remove`, then the header in a second `set`. Today's flush seals the
 * same buckets and the same header and writes them in one `set`, removals after. So the old
 * sequence is replayed exactly by letting today's code do the sealing and splitting its one write
 * back into the three calls it used to be — which bucket a call wrote, and what bytes, is today's
 * code's own answer, not a fixture's.
 *
 * Each of the old calls was one LevelDB batch, so a worker that ended could only end between them.
 * `survive` is how many of them land; everything after the cut fails, the way a dead worker's
 * writes do.
 */

import type { StorageSnapshot } from '../mocks/chrome.js';
import { LOCAL_KEYS, bucketKey } from '../../src/storage/local.js';
import type { VaultHeader } from '../../src/vault/types.js';

interface LocalArea {
  get: (keys?: string | string[] | null) => Promise<StorageSnapshot>;
  set: (items: Record<string, unknown>) => Promise<void>;
  remove: (keys: string | string[]) => Promise<void>;
}

/**
 * Run `run` with `area` writing as the three-call flush did, and let `survive` of the old calls
 * through. Returns how many old calls the run attempted, so a caller can cut at every point.
 */
export async function withOldFlush(
  area: LocalArea,
  survive: number,
  run: () => Promise<unknown>,
): Promise<number> {
  const { get, set, remove } = area;
  let attempted = 0;
  const call = (write: () => Promise<void>): Promise<void> => {
    attempted += 1;
    return attempted <= survive ? write() : Promise.reject(new Error('The worker is gone.'));
  };

  area.set = async (items) => {
    if (!(LOCAL_KEYS.meta in items)) return call(() => set(items));
    const header = items[LOCAL_KEYS.meta] as VaultHeader;
    const before = (await get(LOCAL_KEYS.meta))[LOCAL_KEYS.meta] as VaultHeader | undefined;
    const buckets = Object.fromEntries(
      Object.entries(items).filter(([key]) => key !== LOCAL_KEYS.meta),
    );
    // What 1.2.3 removed: every bucket this write left with nothing in it. Ones that had nothing
    // stored before were removed too, which changed nothing, so only the stored ones are named.
    const emptied = header.buckets
      .filter((meta) => meta.parts === 0)
      .filter((meta) => (before?.buckets.find((old) => old.i === meta.i)?.parts ?? 0) > 0)
      .map((meta) => bucketKey(meta.i));
    if (Object.keys(buckets).length > 0) await call(() => set(buckets));
    if (emptied.length > 0) await call(() => remove(emptied));
    await call(() => set({ [LOCAL_KEYS.meta]: header }));
  };
  // Today's removal, after its one `set`: already made above in the old order, so it is not one of
  // the old calls — but a dead worker still does not get to make it.
  area.remove = (keys) =>
    attempted > survive ? Promise.reject(new Error('The worker is gone.')) : remove(keys);

  try {
    await run().catch(() => undefined);
  } finally {
    area.set = set;
    area.remove = remove;
  }
  return attempted;
}
