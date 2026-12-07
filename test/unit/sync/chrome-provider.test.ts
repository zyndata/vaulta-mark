/**
 * `ChromeSyncProvider` against the real `chrome.storage.sync` limits (ARCHITECTURE §5.2).
 *
 * The mock enforces `QUOTA_BYTES`, `QUOTA_BYTES_PER_ITEM`, `MAX_ITEMS` and both write-rate
 * ceilings, so a provider that writes an 8 KB value or floods the budget fails here rather than in
 * the field. The provider never decrypts anything, so the "vault" in these tests is a header and a
 * few maps of arbitrary bytes — which is the point of the interface.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { toBase64Url, type Bytes } from '../../../src/crypto/codec.js';
import {
  ChromeSyncProvider,
  SYNC_BUCKET_PREFIX,
  SYNC_META_KEY,
  partKey,
  splitIntoParts,
  stampOf,
} from '../../../src/sync/chrome-provider.js';
import {
  CorruptRemote,
  HeavyTierUnsupported,
  PreconditionFailed,
  QuotaExceeded,
  RemoteUnfinished,
  type RemoteStamp,
} from '../../../src/sync/provider.js';
import { WriteBudget, type BudgetStore } from '../../../src/sync/rate.js';
import { SYNC_PART_CHARS, partsFor } from '../../../src/storage/quota.js';
import { LOCAL_KEYS, readPushStarted } from '../../../src/storage/local.js';
import { SCHEMA_VERSION, VAULT_MAGIC, type EncryptedVault, type VaultHeader } from '../../../src/vault/types.js';
import { installChromeMock, itemBytes, uninstallChromeMock, SYNC_LIMITS, type ChromeMock } from '../../mocks/chrome.js';

let mock: ChromeMock;
let budgetLog: number[] = [];

const budgetStore: BudgetStore = {
  read: () => Promise.resolve(budgetLog),
  write: (stamps) => {
    budgetLog = [...stamps];
    return Promise.resolve();
  },
};

function provider(): ChromeSyncProvider {
  return new ChromeSyncProvider({
    budget: new WriteBudget({ now: () => mock.clock.now(), store: budgetStore }),
    now: () => mock.clock.now(),
  });
}

/** Deterministic pseudo-ciphertext: the provider never looks inside, only at the length. */
function bytes(length: number, seed = 1): Bytes {
  const out = new Uint8Array(new ArrayBuffer(length));
  for (let index = 0; index < length; index++) out[index] = (index * 31 + seed) % 251;
  return out;
}

function vault(buckets: ReadonlyMap<number, Bytes>, vaultRev = 1, bucketCount = 4): EncryptedVault {
  const header: VaultHeader = {
    magic: VAULT_MAGIC,
    schemaVersion: SCHEMA_VERSION,
    kdf: { alg: 'PBKDF2-HMAC-SHA256', iterations: 600_000, salt: toBase64Url(new Uint8Array(32)) },
    wrappedDek: { iv: 'AAAAAAAAAAAAAAAA', ct: 'A'.repeat(64) },
    vaultRev,
    bucketCount,
    buckets: Array.from({ length: bucketCount }, (_unused, i) => {
      const sealed = buckets.get(i);
      return {
        i,
        rev: vaultRev,
        parts: sealed === undefined ? 0 : partsFor(sealed.length),
        // Stands in for `HMAC(k_hmac, plaintext)`: the provider only ever compares tags for
        // equality, so what matters is that identical content produces an identical tag.
        tag: sealed === undefined ? 'empty' : `tag-${String(sealed.length)}-${String(sealed[0])}`,
      };
    }),
    createdAt: 1,
    updatedAt: 1,
    deviceId: 'device-under-test',
  };
  return { header, buckets };
}

beforeEach(() => {
  mock = installChromeMock();
  budgetLog = [];
});

afterEach(() => {
  uninstallChromeMock();
});

/* ------------------------------------------------------------------ the happy path */

describe('peek and push', () => {
  it('peeks at nothing when no device has ever pushed', async () => {
    expect(await provider().peek()).toBeNull();
    expect(await provider().pullLight()).toBeNull();
  });

  it('creates the remote, and reads only the header to say so', async () => {
    const local = vault(new Map([[0, bytes(400)]]));
    const stamp = await provider().pushLight(local, null);

    expect(stamp.vaultRev).toBe(1);
    expect(await provider().peek()).toEqual(stamp);

    const keys = Object.keys(mock.storage.sync.snapshot());
    expect(keys).toContain(SYNC_META_KEY);
    expect(keys).toContain(partKey(0, 0));
  });

  it('round-trips every bucket byte for byte', async () => {
    const buckets = new Map([
      [0, bytes(400, 3)],
      [2, bytes(21_000, 7)],
    ]);
    await provider().pushLight(vault(buckets), null);

    const pulled = await provider().pullLight();
    expect(pulled).not.toBeNull();
    expect([...pulled!.buckets.keys()].sort()).toEqual([0, 2]);
    expect([...pulled!.buckets.get(0)!]).toEqual([...buckets.get(0)!]);
    expect([...pulled!.buckets.get(2)!]).toEqual([...buckets.get(2)!]);
  });

  it('splits a bucket into parts that each fit Chrome’s per-item cap', async () => {
    // 21,000 bytes is 28,000 base64url characters — four parts at 7,600 each.
    await provider().pushLight(vault(new Map([[0, bytes(21_000)]])), null);

    const snapshot = mock.storage.sync.snapshot();
    const parts = Object.keys(snapshot).filter((key) => key.startsWith(SYNC_BUCKET_PREFIX));
    expect(parts).toHaveLength(4);
    for (const key of parts) {
      expect((snapshot[key] as string).length).toBeLessThanOrEqual(SYNC_PART_CHARS);
      expect(itemBytes(key, snapshot[key])).toBeLessThanOrEqual(SYNC_LIMITS.QUOTA_BYTES_PER_ITEM);
    }
  });
});

/* ------------------------------------------------------------------ writing as little as possible */

describe('what a push actually writes', () => {
  it('writes buckets before the header, always', async () => {
    const calls: string[][] = [];
    const original = mock.storage.sync.set;
    mock.storage.sync.set = (items) => {
      calls.push(Object.keys(items));
      return original(items);
    };

    await provider().pushLight(vault(new Map([[0, bytes(400)]])), null);

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual([partKey(0, 0)]);
    expect(calls[1]).toEqual([SYNC_META_KEY]);
  });

  it('skips a bucket whose plaintext tag did not change', async () => {
    const first = new Map([
      [0, bytes(400, 1)],
      [1, bytes(400, 2)],
    ]);
    const stamp = await provider().pushLight(vault(first, 1), null);

    // Bucket 1 is re-sealed with completely different ciphertext — a fresh IV changes every byte —
    // but its plaintext, and therefore its tag, is the same. It must not be written again.
    const second = new Map([
      [0, bytes(410, 1)],
      [1, bytes(400, 2)],
    ]);
    const written: string[] = [];
    const original = mock.storage.sync.set;
    mock.storage.sync.set = (items) => {
      written.push(...Object.keys(items));
      return original(items);
    };

    await provider().pushLight(vault(second, 2), stamp);
    expect(written).toContain(partKey(0, 0));
    expect(written).not.toContain(partKey(1, 0));
  });

  it('removes the parts a shrinking bucket no longer needs', async () => {
    const stamp = await provider().pushLight(vault(new Map([[0, bytes(21_000)]])), null);
    expect(Object.keys(mock.storage.sync.snapshot())).toContain(partKey(0, 3));

    await provider().pushLight(vault(new Map([[0, bytes(400)]]), 2), stamp);
    const keys = Object.keys(mock.storage.sync.snapshot());
    expect(keys).toContain(partKey(0, 0));
    expect(keys).not.toContain(partKey(0, 1));
    expect(keys).not.toContain(partKey(0, 3));
  });

  it('spends at most three writes on a whole push', async () => {
    const stamp = await provider().pushLight(vault(new Map([[0, bytes(21_000)]])), null);
    const before = budgetLog.length;
    await provider().pushLight(vault(new Map([[0, bytes(400)]]), 2), stamp);
    expect(budgetLog.length - before).toBeLessThanOrEqual(3);
  });
});

/* ------------------------------------------------------------------ an unfinished push */

describe('the record of a push in progress (§6.3)', () => {
  it('is written before the first part, over the stamp being pushed over, and cleared once landed', async () => {
    const stamp = await provider().pushLight(vault(new Map([[0, bytes(400)]])), null);
    expect(await readPushStarted()).toBeNull();

    const seen: unknown[] = [];
    const original = mock.storage.sync.set;
    mock.storage.sync.set = async (items) => {
      seen.push((await mock.chrome.storage.local.get(LOCAL_KEYS.pushStarted))[LOCAL_KEYS.pushStarted]);
      await original(items);
    };
    await provider().pushLight(vault(new Map([[0, bytes(500)]]), 2), stamp);

    expect(seen[0]).toEqual({
      providerId: 'chrome',
      over: stamp.contentHash,
      overVersion: null,
      rev: 2,
      touched: [0],
    });
    expect(await readPushStarted()).toBeNull();
  });

  // What it wrote and what it emptied: the buckets it can have left torn, and no others.
  it('names the buckets it writes or removes parts of', async () => {
    const stamp = await provider().pushLight(
      vault(new Map([[0, bytes(400, 1)], [1, bytes(21_000, 2)], [2, bytes(400, 3)]])),
      null,
    );
    const original = mock.storage.sync.set;
    mock.storage.sync.set = async (items) => {
      if (SYNC_META_KEY in items) throw new Error('the browser went away');
      await original(items);
    };

    await expect(
      provider().pushLight(vault(new Map([[0, bytes(400, 1)], [2, bytes(410, 3)]]), 2), stamp),
    ).rejects.toThrow();
    expect((await readPushStarted())?.touched).toEqual([1, 2]);
  });

  it('is left behind by a push that stopped before its header', async () => {
    const stamp = await provider().pushLight(vault(new Map([[0, bytes(400)]])), null);
    const original = mock.storage.sync.set;
    mock.storage.sync.set = async (items) => {
      if (SYNC_META_KEY in items) throw new Error('the browser went away');
      await original(items);
    };

    await expect(provider().pushLight(vault(new Map([[0, bytes(500)]]), 2), stamp)).rejects.toThrow();
    expect(await readPushStarted()).toEqual({
      providerId: 'chrome',
      over: stamp.contentHash,
      overVersion: null,
      rev: 2,
      touched: [0],
    });
  });

  it('is not written by a push refused before it wrote anything', async () => {
    const stale = await provider().pushLight(vault(new Map([[0, bytes(400)]])), null);
    const current = await provider().pushLight(vault(new Map([[0, bytes(500)]]), 2), stale);

    await expect(
      provider().pushLight(vault(new Map([[0, bytes(600)]]), 3), stale),
    ).rejects.toBeInstanceOf(PreconditionFailed);
    await expect(
      provider().pushLight(vault(new Map([[0, bytes(90_000)]]), 3), current),
    ).rejects.toBeInstanceOf(QuotaExceeded);
    expect(await readPushStarted()).toBeNull();
  });
});

/* ------------------------------------------------------------------ what the copy is */

/*
 * What a copy waited on for a day is kept against (§6.3). A push cut short before its header leaves
 * the stamp exactly where it was, and the copy is not the same one for that.
 */
describe('the fingerprint of the copy', () => {
  it('moves with a push cut short before its header, which the stamp does not', async () => {
    const stamp = await provider().pushLight(vault(new Map([[0, bytes(400)]])), null);
    const before = await provider().fingerprint();
    expect(await provider().fingerprint()).toBe(before);

    const original = mock.storage.sync.set;
    mock.storage.sync.set = async (items) => {
      if (SYNC_META_KEY in items) throw new Error('the browser went away');
      await original(items);
    };
    await expect(provider().pushLight(vault(new Map([[0, bytes(500)]]), 2), stamp)).rejects.toThrow();
    mock.storage.sync.set = original;

    expect((await provider().peek())?.contentHash).toBe(stamp.contentHash);
    expect(await provider().fingerprint()).not.toBe(before);
  });

  it('is of the vault alone, and says nothing of what is in it', async () => {
    await provider().pushLight(vault(new Map([[0, bytes(400)]])), null);
    const before = await provider().fingerprint();
    await mock.storage.sync.set({ 'some.other.key': 'x' });
    expect(await provider().fingerprint()).toBe(before);

    const stored = JSON.stringify(mock.storage.sync.snapshot());
    expect(before).toMatch(/^[\w-]{43}$/u);
    expect(stored).not.toContain(before);
  });

  // A header that cannot be read still makes a copy that can be told from another.
  it('answers over a header that cannot be read', async () => {
    await mock.storage.sync.set({ [SYNC_META_KEY]: 'not a header' });
    const first = await provider().fingerprint();
    await mock.storage.sync.set({ [SYNC_META_KEY]: 'not a header either' });
    expect(await provider().fingerprint()).not.toBe(first);
  });
});

/* ------------------------------------------------------------------ what a push vouches for */

describe('the buckets a push leaves in place (§6.3)', () => {
  const two = (first: Bytes) =>
    new Map([
      [0, first],
      [1, bytes(21_000, 2)],
    ]);

  it('are checked, with the bytes stored and the tag the header gives them, and nothing else is', async () => {
    const stamp = await provider().pushLight(vault(two(bytes(400, 1)), 1), null);
    const asked: { index: number; length: number; tag: string }[] = [];

    await provider().pushLight(vault(two(bytes(410, 1)), 2), stamp, (index, sealed, tag) => {
      asked.push({ index, length: sealed.length, tag });
      return Promise.resolve(true);
    });

    expect(asked).toEqual([{ index: 1, length: 21_000, tag: 'tag-21000-2' }]);
  });

  it('refuse the push, before anything is written or charged, when one holds other bytes', async () => {
    const stamp = await provider().pushLight(vault(two(bytes(400, 1)), 1), null);
    const before = JSON.stringify(mock.storage.sync.snapshot());
    const spent = budgetLog.length;

    await expect(
      provider().pushLight(vault(two(bytes(410, 1)), 2), stamp, () => Promise.resolve(false)),
    ).rejects.toBeInstanceOf(RemoteUnfinished);

    expect(JSON.stringify(mock.storage.sync.snapshot())).toBe(before);
    expect(budgetLog.length).toBe(spent);
    expect(await readPushStarted()).toBeNull();
  });

  it('refuse it when a part the header lists is not there, without asking about the rest of it', async () => {
    const stamp = await provider().pushLight(vault(two(bytes(400, 1)), 1), null);
    await mock.storage.sync.remove(partKey(1, 2));
    let asked = false;

    await expect(
      provider().pushLight(vault(two(bytes(410, 1)), 2), stamp, () => {
        asked = true;
        return Promise.resolve(true);
      }),
    ).rejects.toBeInstanceOf(RemoteUnfinished);
    expect(asked).toBe(false);
  });

  /*
   * An undone replace import puts a bucket back to exactly what the header lists — nothing to write
   * by its tag — over the bytes this install's own interrupted push left there. Refusing that left
   * the one computer that could finish the push unable to, for good.
   */
  describe('when the push that left one was this install’s own', () => {
    // What a real check does with real ciphertext: the bytes hold what the tag says, or they do not.
    const verify = (_index: number, sealed: Bytes, tag: string) =>
      Promise.resolve(tag === `tag-${String(sealed.length)}-${String(sealed[0])}`);

    async function tornByOwnPush(): Promise<RemoteStamp> {
      const stamp = await provider().pushLight(vault(two(bytes(400, 1)), 1), null);
      const original = mock.storage.sync.set;
      mock.storage.sync.set = async (items) => {
        if (SYNC_META_KEY in items) throw new Error('the browser went away');
        await original(items);
      };
      try {
        const imported = new Map([
          [0, bytes(400, 1)],
          [1, bytes(21_000, 3)],
        ]);
        await expect(provider().pushLight(vault(imported, 2), stamp)).rejects.toThrow();
      } finally {
        mock.storage.sync.set = original;
      }
      return stamp;
    }

    it('are written again over that very header, and the push goes through', async () => {
      const stamp = await tornByOwnPush();

      const undone = vault(two(bytes(410, 1)), 3);
      await provider().pushLight(undone, stamp, verify);

      const stored = mock.storage.sync.snapshot();
      for (const [key, value] of splitIntoParts(undone)) expect(stored[key]).toBe(value);
      expect(await provider().pullLight()).toEqual(undone);
      expect(await readPushStarted()).toBeNull();
    });

    it('are refused all the same when its record names another header', async () => {
      const stamp = await tornByOwnPush();
      await mock.chrome.storage.local.set({
        [LOCAL_KEYS.pushStarted]: {
          providerId: 'chrome',
          over: 'another header',
          overVersion: null,
          rev: 2,
          touched: [1],
        },
      });
      const before = JSON.stringify(mock.storage.sync.snapshot());

      await expect(
        provider().pushLight(vault(two(bytes(410, 1)), 3), stamp, verify),
      ).rejects.toBeInstanceOf(RemoteUnfinished);
      expect(JSON.stringify(mock.storage.sync.snapshot())).toBe(before);
    });

    /*
     * A push refused at its first write leaves a record over the same header as one cut short. The
     * bucket torn under it is then another computer's push over that header, maybe still arriving,
     * and the record says so by not naming it.
     */
    it('are refused all the same when its record does not name that bucket', async () => {
      const stamp = await tornByOwnPush();
      await mock.chrome.storage.local.set({
        [LOCAL_KEYS.pushStarted]: {
          providerId: 'chrome',
          over: stamp.contentHash,
          overVersion: null,
          rev: 2,
          touched: [0],
        },
      });
      const before = JSON.stringify(mock.storage.sync.snapshot());

      await expect(
        provider().pushLight(vault(two(bytes(410, 1)), 3), stamp, verify),
      ).rejects.toBeInstanceOf(RemoteUnfinished);
      expect(JSON.stringify(mock.storage.sync.snapshot())).toBe(before);
    });
  });

  it('are none on a first push, and none when every bucket is being written', async () => {
    let asked = 0;
    const verify = () => {
      asked++;
      return Promise.resolve(true);
    };
    const stamp = await provider().pushLight(vault(two(bytes(400, 1)), 1), null, verify);
    await provider().pushLight(
      vault(new Map([[0, bytes(410, 1)], [1, bytes(20_000, 2)]]), 2),
      stamp,
      verify,
    );
    expect(asked).toBe(0);
  });
});

/* ------------------------------------------------------------------ compare-and-swap */

describe('compare-and-swap', () => {
  it('refuses a push whose expected stamp is stale, and says what is there now', async () => {
    const stale = await provider().pushLight(vault(new Map([[0, bytes(400)]])), null);
    const current = await provider().pushLight(vault(new Map([[0, bytes(500)]]), 2), stale);

    await expect(
      provider().pushLight(vault(new Map([[0, bytes(600)]]), 3), stale),
    ).rejects.toBeInstanceOf(PreconditionFailed);

    try {
      await provider().pushLight(vault(new Map([[0, bytes(600)]]), 3), stale);
    } catch (error) {
      expect((error as PreconditionFailed).current).toEqual(current);
    }
  });

  it('refuses to create a remote that already exists', async () => {
    await provider().pushLight(vault(new Map([[0, bytes(400)]])), null);
    await expect(
      provider().pushLight(vault(new Map([[0, bytes(400)]]), 2), null),
    ).rejects.toBeInstanceOf(PreconditionFailed);
  });

  it('notices a remote that moved between the check and the write', async () => {
    const stamp = await provider().pushLight(vault(new Map([[0, bytes(400)]])), null);

    // Another device lands its header in the window between our verification read and our own set.
    const original = mock.storage.sync.set;
    mock.storage.sync.set = async (items) => {
      await original(items);
      if (SYNC_META_KEY in items) {
        mock.storage.sync.set = original;
        await original({ [SYNC_META_KEY]: vault(new Map(), 99).header });
      }
    };

    await expect(
      provider().pushLight(vault(new Map([[0, bytes(500)]]), 2), stamp),
    ).rejects.toBeInstanceOf(PreconditionFailed);
  });

  it('gives the same stamp for the same header and a different one for a changed bucket', async () => {
    const one = await stampOf(vault(new Map([[0, bytes(400)]])).header, 0);
    const same = await stampOf(vault(new Map([[0, bytes(400)]])).header, 0);
    const other = await stampOf(vault(new Map([[0, bytes(401)]])).header, 0);
    expect(same.contentHash).toBe(one.contentHash);
    expect(other.contentHash).not.toBe(one.contentHash);
  });
});

/* ------------------------------------------------------------------ failure */

describe('when things are wrong', () => {
  it('refuses a vault that would not fit in the quota', async () => {
    // Comfortably past 102,400 bytes once base64url has added its third.
    await expect(
      provider().pushLight(vault(new Map([[0, bytes(90_000)]])), null),
    ).rejects.toBeInstanceOf(QuotaExceeded);
  });

  it('reports a header it cannot read as a corrupt remote', async () => {
    await mock.storage.sync.set({ [SYNC_META_KEY]: { not: 'a header' } });
    await expect(provider().peek()).rejects.toBeInstanceOf(CorruptRemote);
    await expect(provider().pullLight()).rejects.toBeInstanceOf(CorruptRemote);
  });

  /*
   * A header that cannot be read gives no stamp, and the day a copy is waited on before it may be
   * replaced is kept against one (§6.3). So the refusal says what is there instead: the same for the
   * same bytes, so the wait goes on, and different for anything else, so it starts again.
   */
  it('fingerprints a header it cannot read, without saying what is in it', async () => {
    const fingerprintOf = async (): Promise<string | null> => {
      const error = await provider().peek().then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(CorruptRemote);
      return (error as CorruptRemote).fingerprint;
    };
    await mock.storage.sync.set({ [SYNC_META_KEY]: { not: 'a header' } });
    const first = await fingerprintOf();
    expect(first).toMatch(/^[A-Za-z0-9_-]{20,}$/u);
    expect(first).not.toContain('header');
    expect(await fingerprintOf()).toBe(first);

    await mock.storage.sync.set({ [SYNC_META_KEY]: { not: 'a header either' } });
    expect(await fingerprintOf()).not.toBe(first);
  });

  it('reports a torn push — a header promising a part that is not there', async () => {
    await provider().pushLight(vault(new Map([[0, bytes(21_000)]])), null);
    await mock.storage.sync.remove(partKey(0, 2));
    await expect(provider().pullLight()).rejects.toBeInstanceOf(CorruptRemote);
  });

  /*
   * What is whole goes with the refusal: the header and every bucket whose parts are all there,
   * which is what the engine asks whether this is this vault, torn, or another vault's push cut
   * short (§6.3). A bucket missing a part is left out, never handed over short of its bytes.
   */
  it('hands over what of a torn push is whole, and nothing that is not', async () => {
    const pushed = vault(new Map([[0, bytes(21_000)], [2, bytes(300, 7)]]));
    await provider().pushLight(pushed, null);
    await mock.storage.sync.remove(partKey(0, 2));
    const error = await provider().pullLight().then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(CorruptRemote);
    const readable = (error as CorruptRemote).readable;
    expect(readable?.header).toEqual(pushed.header);
    expect([...(readable?.buckets.keys() ?? [])]).toEqual([2]);
    expect(readable?.buckets.get(2)).toEqual(bytes(300, 7));
  });

  it('reports a part that is not base64url', async () => {
    await provider().pushLight(vault(new Map([[0, bytes(400)]])), null);
    await mock.storage.sync.set({ [partKey(0, 0)]: 'not base64url!!' });
    await expect(provider().pullLight()).rejects.toBeInstanceOf(CorruptRemote);
  });
});

/* ------------------------------------------------------------------ the rest of the interface */

describe('capabilities and housekeeping', () => {
  it('has no heavy tier, and says so both ways', async () => {
    const chrome_ = provider();
    expect(chrome_.capabilities.heavyTier).toBe(false);
    expect(chrome_.capabilities.maxLightBytes).toBe(SYNC_LIMITS.QUOTA_BYTES);
    // A missing preview is a fact, not a failure; storing one is a caller bug.
    await expect(chrome_.getThumb()).resolves.toBeNull();
    await expect(chrome_.putThumb()).rejects.toBeInstanceOf(HeavyTierUnsupported);
    await expect(chrome_.deleteThumb()).rejects.toBeInstanceOf(HeavyTierUnsupported);
  });

  it('reports usage against the documented ceiling, with the warn and block bands', async () => {
    await provider().pushLight(vault(new Map([[0, bytes(400)]])), null);
    const usage = await provider().usage();
    expect(usage.quotaBytes).toBe(SYNC_LIMITS.QUOTA_BYTES);
    expect(usage.usedBytes).toBeGreaterThan(0);
    expect((await provider().quota()).level).toBe('ok');
  });

  it('takes the vault out of the sync area on disconnect', async () => {
    await provider().pushLight(vault(new Map([[0, bytes(400)]])), null);
    await mock.storage.sync.set({ 'unrelated.key': 'kept' });

    await provider().disconnect();

    const keys = Object.keys(mock.storage.sync.snapshot());
    expect(keys).toEqual(['unrelated.key']);
    // Nothing to remove is not an error, and must not spend a write.
    const before = budgetLog.length;
    await provider().disconnect();
    expect(budgetLog).toHaveLength(before);
  });

  it('initialises without touching storage', async () => {
    await provider().init();
    expect(Object.keys(mock.storage.sync.snapshot())).toEqual([]);
  });
});
