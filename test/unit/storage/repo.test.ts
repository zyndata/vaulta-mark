import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fromBase64Url, toBase64Url, type Bytes } from '../../../src/crypto/codec.js';
import {
  CorruptVaultError,
  UnsupportedSchemaError,
  WrongPasswordError,
} from '../../../src/crypto/errors.js';
import { bucketOf } from '../../../src/storage/buckets.js';
import { LOCAL_KEYS, bucketKey, readHeader, readPastSalts } from '../../../src/storage/local.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import {
  PasswordChangedElsewhereError,
  VaultLockedError,
  VaultStateError,
  WeakPasswordError,
} from '../../../src/vault/errors.js';
import {
  DEFAULT_BUCKET_COUNT,
  SCHEMA_VERSION,
  TOMBSTONE_TTL_MS,
  VAULT_MAGIC,
  isDeleted,
  type VaultHeader,
} from '../../../src/vault/types.js';
import {
  installChromeMock,
  uninstallChromeMock,
  type ChromeMock,
  type StorageSnapshot,
} from '../../mocks/chrome.js';

const PASSWORD = 'correct horse battery staple';
const NOW = 1_750_000_000_000;

let mock: ChromeMock;

/**
 * One created vault, reused across the suite.
 *
 * PBKDF2 at 600,000 iterations is ~half a second by design, so creating a vault per test would
 * make this file take minutes. The snapshot is restored into a fresh mock instead, and the tests
 * that genuinely need an unlock pay for one.
 */
let seeded: StorageSnapshot;

/** A repository with the coalescer effectively disabled, so writes happen when a test says so. */
function repository(coalesceMs = 60_000): VaultRepository {
  let next = 0;
  return new VaultRepository({
    now: () => NOW,
    newId: () => `id-${String(++next)}`,
    coalesceMs,
  });
}

function restore(snapshot: StorageSnapshot): void {
  void mock.storage.local.set(structuredClone(snapshot));
}

/** Record the keys of every `storage.local.set` while `run` executes. */
async function capturedWrites(run: () => Promise<void>): Promise<string[][]> {
  const calls: string[][] = [];
  const original = mock.storage.local.set;
  mock.storage.local.set = (items) => {
    calls.push(Object.keys(items));
    return original(items);
  };
  try {
    await run();
  } finally {
    mock.storage.local.set = original;
  }
  return calls;
}

beforeAll(async () => {
  const bootstrap = installChromeMock();
  const repo = repository();
  await repo.create(PASSWORD);
  await repo.flush();
  seeded = bootstrap.storage.local.snapshot();
  uninstallChromeMock();
}, 30_000);

beforeEach(() => {
  mock = installChromeMock();
});

afterEach(() => {
  uninstallChromeMock();
});

describe('create', () => {
  it('writes a plaintext header and no buckets', () => {
    const header = seeded[LOCAL_KEYS.meta] as VaultHeader;
    expect(header.magic).toBe(VAULT_MAGIC);
    expect(header.schemaVersion).toBe(SCHEMA_VERSION);
    expect(header.bucketCount).toBe(DEFAULT_BUCKET_COUNT);
    expect(header.buckets).toHaveLength(DEFAULT_BUCKET_COUNT);
    expect(header.buckets.every((meta) => meta.parts === 0)).toBe(true);
    expect(header.vaultRev).toBe(1);
    // An empty vault stores nothing: sixteen sealed empty payloads would cost ~7 KB of a 100 KB
    // sync quota to say nothing at all.
    expect(Object.keys(seeded).filter((key) => key.startsWith(LOCAL_KEYS.bucketPrefix))).toEqual(
      [],
    );
  });

  it('generates a 32-byte salt and a 48-byte wrapped DEK', () => {
    const header = seeded[LOCAL_KEYS.meta] as VaultHeader;
    expect(fromBase64Url(header.kdf.salt)).toHaveLength(32);
    expect(fromBase64Url(header.wrappedDek.iv)).toHaveLength(12);
    expect(fromBase64Url(header.wrappedDek.ct)).toHaveLength(48);
    expect(header.kdf.iterations).toBe(600_000);
  });

  it('leaves the vault unlocked', async () => {
    restore(seeded);
    const repo = repository();
    expect(repo.locked).toBe(true);
    await expect(repo.exists()).resolves.toBe(true);
  });

  it('refuses to create over an existing vault', async () => {
    restore(seeded);
    await expect(repository().create(PASSWORD)).rejects.toThrow(VaultStateError);
  });

  it('refuses a password below the hard floor, and writes nothing (ARCHITECTURE §4.6)', async () => {
    await expect(repository().create('nine char')).rejects.toThrow(WeakPasswordError);
    expect(mock.storage.local.snapshot()).toEqual({});
  });

  it('counts the floor in code points, not UTF-16 units', async () => {
    // Nine emoji: eighteen UTF-16 units, so a `.length` check would wave this through.
    const nineEmoji = '🔒🔑🐈🍎🌍🚀🎈🧊🦊';
    expect(nineEmoji.length).toBe(18);
    await expect(repository().create(nineEmoji)).rejects.toThrow(WeakPasswordError);
  });
});

describe('the DEK, in and out', () => {
  it('reopens a vault from an exported DEK with no password and no KDF', async () => {
    restore(seeded);
    const first = repository();
    await first.unlock(PASSWORD);
    await first.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
    ]);
    await first.flush();
    const dek = first.exportDek();
    expect(dek).toHaveLength(32);

    const second = repository();
    await second.unlockWithDek(dek);

    expect(second.getAll().map((item) => item.title)).toEqual(['A']);
    await second.lock({ flush: false });
    // The caller keeps ownership of its buffer: locking the second repository must not have
    // zeroed the bytes the first one handed over.
    expect(dek.some((byte) => byte !== 0)).toBe(true);
    await first.lock({ flush: false });
  }, 60_000);

  it('refuses to export a key it does not have', () => {
    expect(() => repository().exportDek()).toThrow(VaultLockedError);
  });

  it('reports a vault from a newer build before adopting the key', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    const dek = repo.exportDek();
    await repo.lock({ flush: false });

    await mock.storage.local.set({
      [LOCAL_KEYS.meta]: { ...(seeded[LOCAL_KEYS.meta] as VaultHeader), schemaVersion: 99 },
    });
    await expect(repository().unlockWithDek(dek)).rejects.toThrow(UnsupportedSchemaError);
  }, 60_000);

  it('refuses when there is no vault', async () => {
    await expect(repository().unlockWithDek(new Uint8Array(32))).rejects.toThrow(VaultStateError);
  });
});

describe('unlock', () => {
  it('refuses when there is no vault', async () => {
    await expect(repository().unlock(PASSWORD)).rejects.toThrow(VaultStateError);
  });

  it('rejects a vault from a newer build before deriving anything', async () => {
    restore(seeded);
    await mock.storage.local.set({
      [LOCAL_KEYS.meta]: { ...(seeded[LOCAL_KEYS.meta] as VaultHeader), schemaVersion: 99 },
    });
    // Cheap on purpose: the user is told to update, not told their password is wrong.
    await expect(repository().unlock(PASSWORD)).rejects.toThrow(UnsupportedSchemaError);
  });

  it('rejects a wrong password without returning a key', async () => {
    restore(seeded);
    const repo = repository();
    await expect(repo.unlock('not the password')).rejects.toThrow(WrongPasswordError);
  }, 30_000);

  it('rebuilds a listed bucket that is not stored as empty, and says items may be missing', async () => {
    // What the old three-call flush left when it removed a bucket and stopped before the header
    // (§5.4.2): refused on every open until this was repaired at a password unlock.
    // `repair.test.ts` holds the other states, and the refusal that stays on the key alone.
    restore(seeded);
    const header = seeded[LOCAL_KEYS.meta] as VaultHeader;
    await mock.storage.local.set({
      [LOCAL_KEYS.meta]: {
        ...header,
        buckets: header.buckets.map((meta) => (meta.i === 0 ? { ...meta, parts: 1 } : meta)),
      },
    });
    const repo = repository();
    await expect(repo.unlock(PASSWORD)).resolves.toEqual({ missing: true, evicted: false });
    expect(repo.header().buckets[0]).toMatchObject({ parts: 0, tag: header.buckets[0]?.tag });
    await repo.lock({ flush: false });
  }, 30_000);
});

describe('an unlocked vault', () => {
  let repo: VaultRepository;

  beforeEach(async () => {
    restore(seeded);
    repo = repository();
    await repo.unlock(PASSWORD);
  }, 30_000);

  afterEach(async () => {
    await repo.lock({ flush: false });
  });

  it('starts empty', () => {
    expect(repo.getAll()).toEqual([]);
    expect(repo.header().vaultRev).toBe(1);
  });

  it('adds items and bumps the vault revision once per batch', async () => {
    const changed = await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/b', title: 'B' } },
    ]);
    expect(changed).toHaveLength(2);
    expect(repo.getAll()).toHaveLength(2);
    expect(repo.header().vaultRev).toBe(2);
  });

  it('loses nothing when two writes overlap, and gives each its own revision', async () => {
    /*
     * The lost update `apply`'s serialisation exists to prevent (Phase 12).
     *
     * `apply` reads `#header.vaultRev`, computes the new item set from `#items`, and only then
     * awaits — `bucketOf` is HMAC and therefore async. Two overlapping calls would both read the
     * old revision and commit two different item sets at the same one, which is a lost bookmark
     * under a revision number saying nothing happened.
     *
     * It is reachable without a test provoking it: `chrome.runtime.onMessage` delivers the next
     * message without waiting for the previous handler's promise, so a keyboard-command add while
     * the popup is adding is enough — and the two devices in a sync pair would then disagree about
     * a revision that had already been exchanged.
     */
    const before = repo.header().vaultRev;
    await Promise.all(
      Array.from({ length: 20 }, async (_unused, index) =>
        repo.apply([
          {
            kind: 'add',
            input: {
              type: 'bookmark',
              url: `https://example.org/${String(index)}`,
              title: `Item ${String(index)}`,
            },
          },
        ]),
      ),
    );

    expect(repo.getAll()).toHaveLength(20);
    // One revision per call, none shared: twenty adds are twenty revisions, not one and nineteen
    // silent overwrites.
    expect(repo.header().vaultRev).toBe(before + 20);
    expect(new Set(repo.getAll().map((item) => item.title)).size).toBe(20);
  });

  it('keeps the revision of a write that lands while a flush is sealing', async () => {
    /*
     * A flush captures the header, then awaits sealing; an `apply` is free to run in that await —
     * flushes and writes are two different queues. The flush used to finish by putting its
     * *captured* header back, so the newer write's `vaultRev` was undone: the item kept its new
     * revision while the vault said it had none, and a sync seeing an unchanged `vaultRev` decided
     * there was nothing to push.
     */
    const add = (name: string) =>
      repo.apply([
        {
          kind: 'add',
          input: { type: 'bookmark', url: `https://example.org/${name}`, title: name },
        },
      ]);
    await add('first');
    const before = repo.header().vaultRev;

    await Promise.all([repo.flush(), add('second')]);
    expect(repo.header().vaultRev).toBe(before + 1);

    await repo.flush();
    expect((await readHeader())?.vaultRev).toBe(before + 1);
  });

  it('commits a write that lands during a replaceAll above the revision it adopted', async () => {
    /*
     * The sync engine adopts a merged header with `replaceAll` and then records that revision as
     * pushed. `replaceAll` used to install the items, await a `bucketOf` per item, and only then
     * install the header — so an `apply` in that loop built on the new items under the old header
     * and ended at the adopted revision. The write was on disk and `vaultRev === lastSyncedRev`
     * said there was nothing to send.
     */
    const add = (name: string) =>
      repo.apply([
        {
          kind: 'add',
          input: { type: 'bookmark', url: `https://example.org/${name}`, title: name },
        },
      ]);
    await add('first');
    const header = repo.header();
    const adopted = { ...header, vaultRev: header.vaultRev + 5 };

    await Promise.all([repo.replaceAll(repo.items(), adopted), add('second')]);

    expect(
      repo
        .getAll()
        .map((item) => item.title)
        .sort(),
    ).toEqual(['first', 'second']);
    expect(repo.header().vaultRev).toBeGreaterThan(adopted.vaultRev);
    await repo.flush();
    expect((await readHeader())?.vaultRev).toBe(repo.header().vaultRev);
  });

  // A merge taking another device's password change replaces this install's wrapping as surely as
  // a change made here does, and a migration needs to know the one it replaced is the older.
  it('remembers the wrapping a replaceAll takes over from, and nothing when it keeps it', async () => {
    const header = repo.header();
    await repo.replaceAll(repo.items(), { ...header, vaultRev: header.vaultRev + 1 });
    expect(await readPastSalts()).toEqual([]);

    const other = { ...header.kdf, salt: toBase64Url(new Uint8Array(32).fill(7)) };
    await repo.replaceAll(repo.items(), { ...repo.header(), kdf: other });
    expect(await readPastSalts()).toEqual([header.kdf.salt]);
    expect(repo.header().kdf.salt).toBe(other.salt);
  });

  it('does not wedge the queue when one write in it fails', async () => {
    // The chain must swallow a rejection while still handing it to *that* caller — otherwise one
    // bad mutation stops every later write in the worker's lifetime.
    await expect(repo.apply([{ kind: 'delete', id: 'no-such-item' }])).rejects.toThrow();
    const changed = await repo.apply([
      {
        kind: 'add',
        input: { type: 'bookmark', url: 'https://example.org/after', title: 'After' },
      },
    ]);
    expect(changed).toHaveLength(1);
  });

  it('writes only the buckets that changed', async () => {
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/b', title: 'B' } },
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/c', title: 'C' } },
    ]);
    await repo.flush();

    const target = repo.getAll()[0]!;
    const writes = await capturedWrites(async () => {
      await repo.apply([{ kind: 'update', id: target.id, patch: { title: 'Renamed' } }]);
      expect(repo.dirtyBuckets().size).toBe(1);
      await repo.flush();
    });

    const bucketWrites = writes.flat().filter((key) => key.startsWith(LOCAL_KEYS.bucketPrefix));
    expect(bucketWrites).toHaveLength(1);
    expect(writes.flat()).toContain(LOCAL_KEYS.meta);
  });

  it('writes nothing for an edit that changes nothing', async () => {
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
    ]);
    await repo.flush();
    const target = repo.getAll()[0]!;

    const writes = await capturedWrites(async () => {
      const changed = await repo.apply([{ kind: 'update', id: target.id, patch: { title: 'A' } }]);
      expect(changed).toEqual([]);
      await repo.flush();
    });
    expect(writes).toEqual([]);
    expect(repo.header().vaultRev).toBe(2);
  });

  it('coalesces a burst of edits into one write', async () => {
    // Fake timers, so the 5 ms window cannot expire *during* the burst.
    //
    // With a real timer this asserted that five awaited `apply` calls fit inside five milliseconds,
    // which is true on an idle machine and a coin toss on a busy one — the suite runs sixty files in
    // parallel. Freezing the clock tests what the sentence below actually claims: the coalescer arms
    // one timer for a whole burst, and the flush that follows is one write.
    vi.useFakeTimers();
    const fast = repository(5);
    try {
      restore(seeded);
      await fast.unlock(PASSWORD);
      const writes = await capturedWrites(async () => {
        for (let i = 0; i < 5; i++) {
          await fast.apply([
            {
              kind: 'add',
              input: { type: 'bookmark', url: `https://example.org/${String(i)}`, title: 'x' },
            },
          ]);
        }
        await fast.flush();
      });
      // One `set` for the buckets and the header together, however many mutations went in.
      expect(writes).toHaveLength(1);
    } finally {
      await fast.lock({ flush: false });
      vi.useRealTimers();
    }
  }, 30_000);

  it('excludes tombstones from getAll but keeps them in the payload', async () => {
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
    ]);
    const id = repo.getAll()[0]!.id;
    await repo.apply([{ kind: 'delete', id }]);

    expect(repo.getAll()).toEqual([]);
    const withDeleted = repo.getAll({ includeDeleted: true });
    expect(withDeleted).toHaveLength(1);
    expect(isDeleted(withDeleted[0]!)).toBe(true);
    expect(repo.getItem(id)).toBeDefined();
  });

  it('purges tombstones past the TTL and writes the result immediately', async () => {
    const old = new VaultRepository({
      now: () => NOW,
      newId: () => 'old-item',
      coalesceMs: 60_000,
    });
    restore(seeded);
    await old.unlock(PASSWORD);
    try {
      await old.apply([
        { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
      ]);
      await old.apply([{ kind: 'delete', id: 'old-item' }]);
      await old.flush();

      expect(await old.purge(TOMBSTONE_TTL_MS)).toEqual([]);
      expect(await old.purge(-1)).toEqual(['old-item']);
      expect(old.getAll({ includeDeleted: true })).toEqual([]);
      expect(old.dirtyBuckets().size).toBe(0);
    } finally {
      await old.lock({ flush: false });
    }
  }, 30_000);

  it('searches the items it holds and drops the index on a change', async () => {
    await repo.apply([
      {
        kind: 'add',
        input: { type: 'bookmark', url: 'https://example.org/a', title: 'Padding oracles' },
      },
    ]);
    expect(repo.search('padding').map((hit) => hit.item.title)).toEqual(['Padding oracles']);

    const id = repo.getAll()[0]!.id;
    await repo.apply([{ kind: 'update', id, patch: { title: 'Something else' } }]);
    expect(repo.search('padding')).toEqual([]);
    expect(repo.search('something')).toHaveLength(1);
  });

  it('exposes the item map for the pure model functions', async () => {
    await repo.apply([{ kind: 'add', input: { type: 'folder', title: 'Reading' } }]);
    expect(repo.items().size).toBe(1);
  });
});

describe('lock', () => {
  it('forgets the header, the items and the keys', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
    ]);

    await repo.lock();
    expect(repo.locked).toBe(true);
    expect(() => repo.getAll()).toThrow(VaultLockedError);
    expect(() => repo.getItem('x')).toThrow(VaultLockedError);
    expect(() => repo.header()).toThrow(VaultLockedError);
    expect(() => repo.search('a')).toThrow(VaultLockedError);
    expect(() => repo.items()).toThrow(VaultLockedError);
    await expect(repo.apply([])).rejects.toThrow(VaultLockedError);
    await expect(repo.purge()).rejects.toThrow(VaultLockedError);
    await expect(repo.changePassword(PASSWORD, 'x')).rejects.toThrow(VaultLockedError);
  }, 30_000);

  it('flushes pending writes by default, so a lock timer cannot eat the last edit', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
    ]);
    await repo.lock();

    const header = await readHeader();
    expect(header!.vaultRev).toBe(2);
    expect(header!.buckets.some((meta) => meta.parts > 0)).toBe(true);
  }, 30_000);

  it('skips the flush when asked, which is what panic-lock needs', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
    ]);
    await repo.lock({ flush: false });

    expect((await readHeader())!.vaultRev).toBe(1);
  }, 30_000);

  it('is safe to call twice', async () => {
    const repo = repository();
    await repo.lock();
    await expect(repo.lock()).resolves.toBeUndefined();
  });
});

describe('changePassword', () => {
  it('re-wraps 32 bytes and leaves every bucket untouched', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
    ]);
    await repo.flush();

    const before = await readHeader();
    const bucketsBefore = Object.fromEntries(
      Object.entries(mock.storage.local.snapshot()).filter(([key]) =>
        key.startsWith(LOCAL_KEYS.bucketPrefix),
      ),
    );

    await repo.changePassword(PASSWORD, 'a different long passphrase');
    const after = await readHeader();

    expect(after!.wrappedDek).not.toEqual(before!.wrappedDek);
    expect(after!.kdf.salt).not.toBe(before!.kdf.salt);
    // ARCHITECTURE §4.1: no ciphertext moves, so no bucket tag may change.
    expect(after!.buckets.map((meta) => meta.tag)).toEqual(before!.buckets.map((meta) => meta.tag));
    expect(
      Object.fromEntries(
        Object.entries(mock.storage.local.snapshot()).filter(([key]) =>
          key.startsWith(LOCAL_KEYS.bucketPrefix),
        ),
      ),
    ).toEqual(bucketsBefore);
    expect(after!.vaultRev).toBe(before!.vaultRev + 1);

    await repo.lock();
    const reopened = repository();
    await reopened.unlock('a different long passphrase');
    expect(reopened.getAll()).toHaveLength(1);
    await reopened.lock({ flush: false });
  }, 60_000);

  /**
   * A migration finding a copy that holds one of these knows it is older than this install's own
   * wrapping (ARCHITECTURE §6.6). Once the change has been synced nothing else says so: the base
   * holds the new wrapping, and a copy left in the other backend still holds the old one.
   */
  it('remembers each wrapping it replaces', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    const first = repo.header().kdf.salt;
    try {
      await repo.changePassword(PASSWORD, 'a different long passphrase');
      const second = repo.header().kdf.salt;
      expect(await readPastSalts()).toEqual([first]);
      await repo.changePassword('a different long passphrase', 'a third long passphrase');
      expect(await readPastSalts()).toEqual([first, second]);
      expect(await readPastSalts()).not.toContain(repo.header().kdf.salt);
    } finally {
      await repo.lock({ flush: false });
    }
  }, 60_000);

  /**
   * What a sync's merge asks to tell a change of this computer's own from a wrapping it took from
   * another (ARCHITECTURE §6.3): a wrapping off the merge base is not enough.
   */
  it('records the wrapping it made, and the next one it makes', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    try {
      expect(mock.storage.local.snapshot()[LOCAL_KEYS.ownWrapping]).toBeUndefined();
      await repo.changePassword(PASSWORD, 'a different long passphrase');
      expect(mock.storage.local.snapshot()[LOCAL_KEYS.ownWrapping]).toBe(repo.header().kdf.salt);
      await repo.changePassword('a different long passphrase', 'a third long passphrase');
      expect(mock.storage.local.snapshot()[LOCAL_KEYS.ownWrapping]).toBe(repo.header().kdf.salt);
    } finally {
      await repo.lock({ flush: false });
    }
  }, 60_000);

  it('keeps the bucket table a write produced while the keys were being derived', async () => {
    /*
     * Two PBKDF2 runs are seconds. A write and its flush in that time re-seal a bucket and record
     * its new tag in the header; spreading the header taken before the derivation put the old
     * table back, and the next unlock met a bucket whose tag did not match — or skipped one the
     * stale table said was empty.
     */
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
    ]);
    await repo.flush();

    const changing = repo.changePassword(PASSWORD, 'a different long passphrase');
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/b', title: 'B' } },
    ]);
    await repo.flush();
    await changing;

    await repo.lock();
    const reopened = repository();
    await reopened.unlock('a different long passphrase');
    expect(
      reopened
        .getAll()
        .map((item) => item.title)
        .sort(),
    ).toEqual(['A', 'B']);
    await reopened.lock({ flush: false });
  }, 60_000);

  it('refuses a new password below the hard floor', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    try {
      await expect(repo.changePassword(PASSWORD, 'too short')).rejects.toThrow(WeakPasswordError);
      expect((await readHeader())!.kdf.salt).toBe(
        (seeded[LOCAL_KEYS.meta] as VaultHeader).kdf.salt,
      );
      expect(await readPastSalts()).toEqual([]);
    } finally {
      await repo.lock({ flush: false });
    }
  }, 60_000);

  it('refuses a wrong current password even while unlocked', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    try {
      await expect(repo.changePassword('wrong', 'whatever else')).rejects.toThrow(
        WrongPasswordError,
      );
      expect((await readHeader())!.kdf.salt).toBe(
        (seeded[LOCAL_KEYS.meta] as VaultHeader).kdf.salt,
      );
      expect(await readPastSalts()).toEqual([]);
    } finally {
      await repo.lock({ flush: false });
    }
  }, 60_000);
});

/**
 * A password change made here that another computer's replaced before it was synced (ARCHITECTURE
 * §6.3). The merge that took the other wrapping leaves `vm.passwordNotice` naming it; these are the
 * three places a password is checked against the stored wrapping.
 */
describe('a password change of this computer’s that another computer’s replaced', () => {
  const storedSalt = (): string => (seeded[LOCAL_KEYS.meta] as VaultHeader).kdf.salt;

  async function noticeFor(salt: string): Promise<void> {
    await mock.storage.local.set({ [LOCAL_KEYS.passwordNotice]: { salt } });
  }

  async function failure(attempt: Promise<unknown>): Promise<unknown> {
    try {
      await attempt;
    } catch (error) {
      return error;
    }
    throw new Error('expected the password to be refused');
  }

  it('answers a wrong password at an unlock with it, every time, as a wrong password', async () => {
    restore(seeded);
    await noticeFor(storedSalt());
    for (let attempt = 0; attempt < 2; attempt++) {
      const error = await failure(repository().unlock('not the password'));
      expect(error).toBeInstanceOf(PasswordChangedElsewhereError);
      expect(error).toBeInstanceOf(WrongPasswordError);
    }
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.passwordNotice]).toEqual({ salt: storedSalt() });
  }, 60_000);

  it('answers a wrong current password for a change, and for an export, with it', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    await noticeFor(storedSalt());
    try {
      await expect(repo.verifyPassword('not the password')).rejects.toThrow(
        PasswordChangedElsewhereError,
      );
      await expect(
        repo.changePassword('not the password', 'a different long passphrase'),
      ).rejects.toThrow(PasswordChangedElsewhereError);
      expect((await readHeader())!.kdf.salt).toBe(storedSalt());
    } finally {
      await repo.lock({ flush: false });
    }
  }, 60_000);

  it('is only a wrong password when the notice names a wrapping the vault no longer holds', async () => {
    restore(seeded);
    await noticeFor('a-salt-this-vault-no-longer-holds');
    const error = await failure(repository().unlock('not the password'));
    expect(error).toBeInstanceOf(WrongPasswordError);
    expect(error).not.toBeInstanceOf(PasswordChangedElsewhereError);
  }, 60_000);

  it('is taken off by a password found right — at an unlock, or for a change or an export', async () => {
    restore(seeded);
    await noticeFor(storedSalt());
    const repo = repository();
    await repo.unlock(PASSWORD);
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.passwordNotice]).toBeUndefined();
    try {
      await noticeFor(storedSalt());
      await repo.verifyPassword(PASSWORD);
      expect(mock.storage.local.snapshot()[LOCAL_KEYS.passwordNotice]).toBeUndefined();
    } finally {
      await repo.lock({ flush: false });
    }
    const error = await failure(repository().unlock('not the password'));
    expect(error).not.toBeInstanceOf(PasswordChangedElsewhereError);
  }, 60_000);

  it('is erased with the vault', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    await repo.changePassword(PASSWORD, 'a different long passphrase');
    await noticeFor(repo.header().kdf.salt);
    await repo.destroy();
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.passwordNotice]).toBeUndefined();
    expect(mock.storage.local.snapshot()[LOCAL_KEYS.ownWrapping]).toBeUndefined();
  }, 60_000);
});

describe('destroy', () => {
  it('locks and removes every trace', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
    ]);
    await repo.flush();

    await repo.destroy();
    expect(repo.locked).toBe(true);
    expect(
      Object.keys(mock.storage.local.snapshot()).filter((key) => key.startsWith('vm.')),
    ).toEqual([]);
    await expect(repo.exists()).resolves.toBe(false);
  }, 30_000);

  // A save is sealed first and written after (§5.1). Erased in between, its bucket and the header
  // came back after the erase: a header with no vault behind it, which neither unlocks nor lets a
  // new vault be created.
  it('waits for a write already under way, and erases what it wrote', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
    ]);

    const set = mock.storage.local.set;
    let reached!: () => void;
    const atWrite = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    mock.storage.local.set = async (items) => {
      if (LOCAL_KEYS.meta in items) {
        mock.storage.local.set = set;
        reached();
        await held;
      }
      await set(items);
    };

    const flushing = repo.flush();
    await atWrite;
    const destroyed = repo.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await Promise.all([flushing, destroyed]);

    expect(
      Object.keys(mock.storage.local.snapshot()).filter((key) => key.startsWith('vm.')),
    ).toEqual([]);
    await expect(repo.exists()).resolves.toBe(false);
  }, 30_000);
});

describe('damaged storage', () => {
  it('reports a tampered bucket as corruption, not as a wrong password', async () => {
    restore(seeded);
    const repo = repository();
    await repo.unlock(PASSWORD);
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
    ]);
    await repo.flush();
    const header = repo.header();
    await repo.lock({ flush: false });

    const damagedIndex = header.buckets.find((meta) => meta.parts > 0)!.i;
    const stored = mock.storage.local.snapshot()[bucketKey(damagedIndex)] as string;
    const bytes = fromBase64Url(stored);
    bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 0x01;
    await mock.storage.local.set({ [bucketKey(damagedIndex)]: toBase64Url(bytes) });

    await expect(repository().unlock(PASSWORD)).rejects.toThrow(CorruptVaultError);
  }, 60_000);
});

describe('a vault that came off a provider', () => {
  let repo: VaultRepository;
  /** A tag no key of this vault produced: what another vault's header looks like from here. */
  const foreignTag = toBase64Url(new Uint8Array(8).fill(7));

  beforeEach(async () => {
    restore(seeded);
    repo = repository();
    await repo.unlock(PASSWORD);
  }, 30_000);

  afterEach(async () => {
    await repo.lock({ flush: false });
  });

  it('opens an empty vault of its own as an empty one', async () => {
    const opened = await repo.openVault({ header: repo.header(), buckets: new Map() });
    expect(opened.items.size).toBe(0);
  });

  /**
   * An empty vault stores no bucket, so its header is all there is to check — and every entry in it
   * is a tag over `{"items":[]}` under the vault's own `k_hmac`. Another vault's empty header carries
   * the same entries under another key. Skipping them read it as *this* vault with everything
   * deleted, and the merge that followed did the deleting (§6.5.1).
   */
  it('refuses an empty vault whose tags were made under another key', async () => {
    const header = repo.header();
    const foreign: VaultHeader = {
      ...header,
      buckets: header.buckets.map((meta) => ({ ...meta, tag: foreignTag })),
    };
    await expect(repo.openVault({ header: foreign, buckets: new Map() })).rejects.toThrow(
      CorruptVaultError,
    );
  });

  it('refuses an empty bucket with another key’s tag beside buckets that open', async () => {
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
    ]);
    const sealed = await repo.sealSnapshot(repo.items());
    const empty = sealed.header.buckets.find((meta) => meta.parts === 0)!.i;
    const tampered: VaultHeader = {
      ...sealed.header,
      buckets: sealed.header.buckets.map((meta) =>
        meta.i === empty ? { ...meta, tag: foreignTag } : meta,
      ),
    };
    await expect(repo.openVault({ ...sealed, header: tampered })).rejects.toThrow(
      CorruptVaultError,
    );
  });

  it('refuses a header with no bucket table, which proves nothing about whose it is', async () => {
    const header: VaultHeader = { ...repo.header(), bucketCount: 0, buckets: [] };
    await expect(repo.openVault({ header, buckets: new Map() })).rejects.toThrow(CorruptVaultError);
  });

  /*
   * §6.3: what tells this vault caught half way through a push from another vault is whether
   * *anything* in it is this vault's — not whether the bucket that failed opens, because one cut
   * short by a push that changed its part count opens under no key at all.
   */
  it('recognises itself torn: a bucket under another tag, or cut short, beside ones that open', async () => {
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', id: 'a', url: 'https://example.org/a', title: 'A' } },
    ]);
    const sealed = await repo.sealSnapshot(repo.items());
    const stored = sealed.header.buckets.find((meta) => meta.parts > 0)!;
    const bytes = sealed.buckets.get(stored.i)!;

    const retagged: VaultHeader = {
      ...sealed.header,
      buckets: sealed.header.buckets.map((meta) =>
        meta.i === stored.i ? { ...meta, tag: foreignTag } : meta,
      ),
    };
    await expect(repo.openVault({ ...sealed, header: retagged })).rejects.toThrow(CorruptVaultError);
    expect(await repo.recognises({ ...sealed, header: retagged })).toBe(true);

    const cut = new Map(sealed.buckets).set(stored.i, bytes.subarray(0, bytes.length - 40));
    await expect(repo.openVault({ ...sealed, buckets: cut })).rejects.toThrow(CorruptVaultError);
    expect(await repo.recognises({ ...sealed, buckets: cut })).toBe(true);
  });

  it('does not recognise another vault: nothing opens and no empty tag is its own', async () => {
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', id: 'a', url: 'https://example.org/a', title: 'A' } },
    ]);
    const sealed = await repo.sealSnapshot(repo.items());
    const stored = sealed.header.buckets.find((meta) => meta.parts > 0)!;
    const garbled = new Uint8Array(sealed.buckets.get(stored.i)!);
    garbled[garbled.length - 1] = (garbled.at(-1) ?? 0) ^ 0x01;
    const foreign: VaultHeader = {
      ...sealed.header,
      buckets: sealed.header.buckets.map((meta) => ({ ...meta, tag: foreignTag })),
    };

    expect(
      await repo.recognises({ header: foreign, buckets: new Map([[stored.i, garbled]]) }),
    ).toBe(false);
    const untabled: VaultHeader = { ...foreign, bucketCount: 0, buckets: [] };
    expect(await repo.recognises({ header: untabled, buckets: new Map() })).toBe(false);
  });

  /*
   * §6.3: a pull read only in part is another vault's on positive evidence alone — an empty bucket
   * whose tag only another key can have made. Nothing recognisable is not that: this vault's own
   * torn copy, with something in every bucket and no bucket whole, has nothing to recognise either.
   */
  it('disowns only a pull whose empty buckets carry another key’s tag, and nothing of its own', async () => {
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', id: 'a', url: 'https://example.org/a', title: 'A' } },
    ]);
    const sealed = await repo.sealSnapshot(repo.items());
    const stored = sealed.header.buckets.find((meta) => meta.parts > 0)!;
    const garbled = new Uint8Array(sealed.buckets.get(stored.i)!);
    garbled[garbled.length - 1] = (garbled.at(-1) ?? 0) ^ 0x01;
    const foreign: VaultHeader = {
      ...sealed.header,
      buckets: sealed.header.buckets.map((meta) => ({ ...meta, tag: foreignTag })),
    };

    // Another key's empty tag, and nothing that opens: another vault.
    expect(await repo.disowns({ header: foreign, buckets: new Map() })).toBe(true);
    // The same header beside a bucket that opens here: this vault, torn, whatever the tags say.
    expect(await repo.disowns({ header: foreign, buckets: sealed.buckets })).toBe(false);
    // No empty bucket to read, and no whole one that opens: nothing either way.
    const full: VaultHeader = {
      ...sealed.header,
      buckets: sealed.header.buckets.map((meta) => ({ ...meta, parts: 1, tag: foreignTag })),
    };
    expect(await repo.disowns({ header: full, buckets: new Map() })).toBe(false);
    expect(await repo.disowns({ header: full, buckets: new Map([[stored.i, garbled]]) })).toBe(false);
    // This vault's own empty tags, nothing whole: this vault.
    expect(await repo.disowns({ header: sealed.header, buckets: new Map() })).toBe(false);
  });

  it('says whether stored bucket bytes hold what a tag says, and throws for none that do not', async () => {
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', id: 'a', url: 'https://example.org/a', title: 'A' } },
    ]);
    const sealed = await repo.sealSnapshot(repo.items());
    const stored = sealed.header.buckets.find((meta) => meta.parts > 0)!;
    const bytes = sealed.buckets.get(stored.i)!;

    expect(await repo.bucketHolds(stored.i, bytes, stored.tag)).toBe(true);
    expect(await repo.bucketHolds(stored.i, bytes, foreignTag)).toBe(false);
    expect(await repo.bucketHolds(stored.i + 1, bytes, stored.tag)).toBe(false);
    expect(await repo.bucketHolds(stored.i, bytes.subarray(0, 30), stored.tag)).toBe(false);
  });
});

describe('a flush cut short', () => {
  /*
   * The worker can end between any two storage operations: Chrome closing, the extension reloading,
   * an idle teardown after a write failed. A flush used to be three of them — the buckets, the
   * removals, then the header — and storage keeps one copy of a bucket, overwritten in place. A
   * bucket rewritten with no header to match, or removed while the header still listed it, failed
   * the integrity check on every later open, and nothing in the extension could unlock, adopt over
   * or destroy a vault that would not open.
   *
   * Whatever prefix of a flush's writes lands, the next open has to find the vault as it was before
   * the edit or as it is after it.
   */
  const ADDED = 'added-later';
  let dek: Bytes;
  let before: StorageSnapshot;
  let storedId: string;

  /** A worker rebuilding from the DEK, as `background/session.ts` does: no KDF per case. */
  function worker(): VaultRepository {
    return new VaultRepository({ now: () => NOW, newId: () => ADDED, coalesceMs: 60_000 });
  }

  async function reset(): Promise<void> {
    await mock.storage.local.clear();
    await mock.storage.local.set(structuredClone(before));
  }

  /** Let `survive` storage writes through and fail every later one. Returns how many were tried. */
  async function cutAfter(survive: number, run: () => Promise<unknown>): Promise<number> {
    const area = mock.storage.local;
    const { set, remove } = area;
    let tried = 0;
    const gone = (): Promise<void> => Promise.reject(new Error('The worker is gone.'));
    area.set = (items) => (tried++ < survive ? set(items) : gone());
    area.remove = (keys) => (tried++ < survive ? remove(keys) : gone());
    try {
      await run().catch(() => undefined);
    } finally {
      area.set = set;
      area.remove = remove;
    }
    return tried;
  }

  async function titlesOnOpen(): Promise<string[]> {
    const repo = worker();
    await repo.unlockWithDek(dek);
    try {
      return repo.getAll().map((item) => item.title);
    } finally {
      await repo.lock({ flush: false });
    }
  }

  beforeAll(async () => {
    const bootstrap = installChromeMock();
    await bootstrap.storage.local.set(structuredClone(seeded));
    const repo = repository();
    await repo.unlock(PASSWORD);
    await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'A' } },
    ]);
    await repo.flush();
    storedId = repo.getAll()[0]!.id;
    dek = repo.exportDek();
    before = structuredClone(bootstrap.storage.local.snapshot());
    await repo.lock({ flush: false });
    uninstallChromeMock();
  }, 30_000);

  const edits: readonly (readonly [string, (repo: VaultRepository) => Promise<unknown>])[] = [
    [
      'rewrites a stored bucket in place',
      (repo) => repo.apply([{ kind: 'update', id: storedId, patch: { title: 'Renamed' } }]),
    ],
    [
      'stores a bucket for the first time',
      (repo) =>
        repo.apply([
          { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/b', title: 'B' } },
        ]),
    ],
    [
      'empties a stored bucket and removes it',
      async (repo) => {
        await repo.apply([{ kind: 'delete', id: storedId }]);
        // Past any TTL at all, so the tombstone goes and the bucket is left with nothing in it.
        await repo.purge(-1);
      },
    ],
  ];

  it.each(edits)(
    'opens as it was or as it became, wherever a flush that %s stops',
    async (_name, edit) => {
      // The added item has to reach a bucket nothing is stored in, or the second row is the first.
      expect(await bucketOf(ADDED, DEFAULT_BUCKET_COUNT)).not.toBe(
        await bucketOf(storedId, DEFAULT_BUCKET_COUNT),
      );

      await reset();
      const whole = worker();
      await whole.unlockWithDek(dek);
      const total = await cutAfter(Number.POSITIVE_INFINITY, async () => {
        await edit(whole);
        await whole.flush();
      });
      await whole.lock({ flush: false });
      const outcomes = [['A'], await titlesOnOpen()];
      expect(outcomes[1]).not.toEqual(outcomes[0]);

      for (let survive = 0; survive < total; survive++) {
        await reset();
        const cut = worker();
        await cut.unlockWithDek(dek);
        await cutAfter(survive, async () => {
          await edit(cut);
          await cut.flush();
        });
        await cut.lock({ flush: false });
        const opened = await titlesOnOpen().catch((error: unknown) => error);
        expect(
          outcomes,
          `stopped after ${String(survive)} of ${String(total)} writes`,
        ).toContainEqual(opened);
      }
    },
  );
});
