/**
 * The sync orchestrator's own behaviour: single-flight, debounce, and what it does with a failure.
 *
 * The *outcomes* of syncing — what gets merged, what gets pushed, what converges — are covered by
 * `test/integration/two-device-{chrome,drive}.test.ts` against real providers and a real second
 * device.
 * What is left here is the scheduling and the error surface, which are exactly the parts a
 * two-device simulation cannot provoke on purpose.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearBase,
  readBaseMeta,
  readClockSeen,
  readWaitingOn,
  writeSettings,
  writeWaitingOn,
} from '../../../src/storage/local.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import { DEFAULT_SETTINGS, type VaultHeader } from '../../../src/vault/types.js';
import {
  CLOCK_NOTE_STEP_MS,
  LOCAL_CHANGE_DEBOUNCE_MS,
  PROBE_INTERVAL_MS,
  WAIT_BEFORE_REPLACE_MS,
  configureSync,
  holdSync,
  probe,
  replaceRemote,
  resetSync,
  scheduleProbe,
  scheduleSync,
  status,
  syncNow,
  toSyncErrorCode,
  wrapSide,
} from '../../../src/sync/engine.js';
import {
  AuthRequired,
  CorruptRemote,
  Offline,
  PreconditionFailed,
  QuotaExceeded,
  RateLimited,
  RemoteUnfinished,
  UnexpectedResponse,
  VaultMismatch,
  type RemoteStamp,
  type SyncProvider,
} from '../../../src/sync/provider.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';

let mock: ChromeMock;
let repo: VaultRepository;

/** A provider that does nothing, plus counters and a way to make any call fail. */
function stubProvider(over: Partial<SyncProvider> = {}): SyncProvider & { peeks: number; pushes: number } {
  const provider = {
    id: 'chrome' as const,
    capabilities: { heavyTier: false, maxLightBytes: 102_400 },
    peeks: 0,
    pushes: 0,
    init: () => Promise.resolve(),
    peek(): Promise<RemoteStamp | null> {
      provider.peeks += 1;
      return Promise.resolve(null);
    },
    pullLight: () => Promise.resolve(null),
    pushLight(): Promise<RemoteStamp> {
      provider.pushes += 1;
      return Promise.resolve({ vaultRev: 1, contentHash: 'hash', modifiedAt: 0 });
    },
    getThumb: () => Promise.resolve(null),
    putThumb: () => Promise.resolve(),
    deleteThumb: () => Promise.resolve(),
    getIcon: () => Promise.resolve(null),
    putIcon: () => Promise.resolve(),
    deleteIcon: () => Promise.resolve(),
    usage: () => Promise.resolve({ usedBytes: 10, quotaBytes: 102_400 }),
    disconnect: () => Promise.resolve(),
    ...over,
  };
  return provider;
}

function useProvider(provider: SyncProvider, unlocked = true): void {
  configureSync({
    repository: () => Promise.resolve(unlocked ? repo : null),
    provider: () => provider,
  });
}

beforeAll(async () => {
  mock = installChromeMock();
  repo = new VaultRepository();
  await repo.create(PASSWORD);
  await repo.flush();
}, 30_000);

afterAll(() => {
  resetSync();
  uninstallChromeMock();
});

beforeEach(() => {
  resetSync();
});

afterEach(() => {
  vi.useRealTimers();
});

/* ------------------------------------------------------------------ status */

describe('status', () => {
  it('says "locked" and asks the provider for nothing when there is no key', async () => {
    const provider = stubProvider();
    useProvider(provider, false);

    const result = await syncNow();
    expect(result.phase).toBe('locked');
    expect(provider.peeks).toBe(0);
  });

  it('reports the provider, its quota, and no error on a clean run', async () => {
    useProvider(stubProvider());
    const result = await syncNow();
    expect(result.phase).toBe('idle');
    expect(result.providerId).toBe('chrome');
    expect(result.quotaBytes).toBe(102_400);
    expect(result.error).toBeNull();
  });
});

/* ------------------------------------------------------------------ single flight */

describe('single-flight', () => {
  it('coalesces concurrent triggers into one run', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let peeks = 0;
    useProvider(
      stubProvider({
        peek: async () => {
          peeks += 1;
          await gate;
          return null;
        },
      }),
    );

    const first = syncNow();
    const second = syncNow();
    const third = syncNow();
    release?.();
    await Promise.all([first, second, third]);

    // One peek for the run in flight, plus one for the re-run the later triggers earned: they
    // arrived after the peek that would have had to see them, so their changes cannot be assumed
    // to have gone out with it. Three triggers, two runs — never three.
    expect(peeks).toBe(2);
  });

  it('runs once more for a trigger that arrived mid-run, and then stops', async () => {
    const provider = stubProvider();
    useProvider(provider);
    await syncNow();
    expect(provider.peeks).toBe(1);
    await syncNow();
    expect(provider.peeks).toBe(2);
  });

  /**
   * A provider whose remote is the one this device last pushed, so that only a forced run pushes,
   * and whose next peek waits until `release` is called.
   */
  async function unmovedAndHeld(): Promise<{
    provider: ReturnType<typeof stubProvider>;
    release: () => void;
  }> {
    let remote: RemoteStamp | null = null;
    let gate: Promise<void> | null = null;
    const provider = stubProvider({
      peek: async () => {
        provider.peeks += 1;
        if (gate !== null) await gate;
        return remote;
      },
    });
    useProvider(provider);
    await syncNow();
    remote = { vaultRev: 1, contentHash: 'hash', modifiedAt: 0 };
    expect((await readBaseMeta())?.remoteHash).toBe(remote.contentHash);
    let release = (): void => undefined;
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    provider.pushes = 0;
    return { provider, release };
  }

  it('forces the re-run when a forced trigger joined the run in flight', async () => {
    const { provider, release } = await unmovedAndHeld();

    // Settling a conflict as "keep mine" moves nothing a run can see, so its forced sync is the
    // only thing that carries it. Joining a plain run must not turn it into a plain one.
    const running = syncNow();
    const forced = syncNow({ force: true });
    release();
    await Promise.all([running, forced]);

    expect(provider.pushes).toBe(1);
  });

  it('does not force the re-run for a forced run that a plain trigger joined', async () => {
    const { provider, release } = await unmovedAndHeld();

    // The forced run pushes for its own caller. On Chrome sync that push is itself a trigger, so a
    // re-run that inherited the force would push again, and be joined by its own push again.
    const forced = syncNow({ force: true });
    const plain = syncNow();
    release();
    await Promise.all([forced, plain]);

    expect(provider.pushes).toBe(1);
    expect(provider.peeks).toBe(3);
  });
});

describe('holdSync', () => {
  it('starts a migration only once the sync in flight is over', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    useProvider(
      stubProvider({
        peek: async () => {
          await gate;
          order.push('sync');
          return null;
        },
      }),
    );

    const running = syncNow();
    const moving = holdSync(() => {
      order.push('migration');
      return Promise.resolve();
    });
    release?.();
    await Promise.all([running, moving]);
    expect(order).toEqual(['sync', 'migration']);
  });

  it('makes a sync asked for meanwhile wait, and run once the migration is over', async () => {
    const provider = stubProvider();
    useProvider(provider);
    const asked: { run: Promise<unknown> | null } = { run: null };

    await holdSync(async () => {
      asked.run = syncNow();
      for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
      expect(provider.peeks).toBe(0);
    });
    await asked.run;
    expect(provider.peeks).toBe(1);
  });
});

/* ------------------------------------------------------------------ the debounce */

describe('scheduleSync', () => {
  it('waits for the burst to settle, and fires once for all of it', async () => {
    vi.useFakeTimers();
    const provider = stubProvider();
    useProvider(provider);

    for (let change = 0; change < 20; change++) scheduleSync();
    expect(provider.peeks).toBe(0);

    await vi.advanceTimersByTimeAsync(LOCAL_CHANGE_DEBOUNCE_MS + 1);
    expect(provider.peeks).toBe(1);
  });

  it('is cancelled by resetSync, so a torn-down worker leaves no timer behind', async () => {
    vi.useFakeTimers();
    const provider = stubProvider();
    useProvider(provider);

    scheduleSync();
    resetSync();
    await vi.advanceTimersByTimeAsync(LOCAL_CHANGE_DEBOUNCE_MS + 1);
    expect(provider.peeks).toBe(0);
  });
});

/* ------------------------------------------------------------------ the wake probe */

describe('probe', () => {
  beforeEach(async () => {
    await chrome.storage.session.clear();
  });

  it('checks the remote on the first wake', async () => {
    const provider = stubProvider();
    useProvider(provider);
    await probe();
    expect(provider.peeks).toBe(1);
  });

  it('coalesces the wakes that follow into nothing, for a minute', async () => {
    const provider = stubProvider();
    useProvider(provider);
    let at = 1_800_000_000_000;
    configureSync({
      repository: () => Promise.resolve(repo),
      provider: () => provider,
      now: () => at,
    });

    await probe();
    at += PROBE_INTERVAL_MS - 1;
    await probe();
    await probe();
    expect(provider.peeks).toBe(1);

    at += 2;
    await probe();
    expect(provider.peeks).toBe(2);
  });

  it('remembers when it last probed in storage.session, not in a variable', async () => {
    // The variable is the thing being defended against: MV3 tears the worker down every ~30 s, so a
    // module-scope timestamp would reset as often as the events being coalesced arrive.
    useProvider(stubProvider());
    await probe();
    expect(mock.storage.session.snapshot()['vm.probedAt']).toBeTypeOf('number');
  });

  it('goes anyway when the caller says it must, as an unlock does', async () => {
    const provider = stubProvider();
    useProvider(provider);
    await probe();
    await probe(true);
    expect(provider.peeks).toBe(2);
  });

  it('can be scheduled forced, so a deferred probe still goes past the interval', async () => {
    vi.useFakeTimers();
    const provider = stubProvider();
    useProvider(provider);
    await probe();

    scheduleProbe(0, true);
    await vi.advanceTimersByTimeAsync(1);
    expect(provider.peeks).toBe(2);

    scheduleProbe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(provider.peeks).toBe(2);
  });

  /*
   * INV-7: `storage.session` is empty after a lock. The probe finds the vault open, then reads its
   * last timestamp — and a lock that lands in that read clears the area before the probe writes
   * one into it. The session's own writers stand down in that case; so does this one.
   */
  it('writes nothing, and syncs nothing, when a lock lands while it is deciding', async () => {
    const provider = stubProvider();
    let generation = 0;
    configureSync({
      repository: () => Promise.resolve(repo),
      provider: () => provider,
      sessionWrites: () => {
        const taken = generation;
        return () => taken === generation;
      },
    });
    const get = mock.storage.session.get.bind(mock.storage.session);
    mock.storage.session.get = async (keys) => {
      const found = await get(keys);
      generation += 1;
      await mock.storage.session.clear();
      return found;
    };

    try {
      await probe();
    } finally {
      mock.storage.session.get = get;
    }
    expect(mock.storage.session.snapshot()).toEqual({});
    expect(provider.peeks).toBe(0);
  });

  it('takes the lock check before its first await, so a lock during that one counts too', async () => {
    let generation = 0;
    configureSync({
      // The vault was open when the probe asked, and a lock began before the answer arrived.
      repository: async () => {
        if (generation === 0) {
          generation += 1;
          await mock.storage.session.clear();
        }
        return repo;
      },
      provider: () => stubProvider(),
      sessionWrites: () => {
        const taken = generation;
        return () => taken === generation;
      },
    });
    await probe(true);
    expect(mock.storage.session.snapshot()).toEqual({});
  });

  it('says nothing when it fires into a world that is no longer there', async () => {
    const saved = globalThis.chrome;
    (globalThis as { chrome?: typeof chrome | undefined }).chrome = undefined;
    await expect(probe()).resolves.toBeUndefined();
    (globalThis as { chrome?: typeof chrome }).chrome = saved;
  });
});

/* ------------------------------------------------------------------ failure */

describe('failure', () => {
  it('maps every provider error onto its wire code', () => {
    expect(toSyncErrorCode(new QuotaExceeded(1, 2))).toBe('QUOTA_EXCEEDED');
    expect(toSyncErrorCode(new RateLimited(500))).toBe('RATE_LIMITED');
    expect(toSyncErrorCode(new Offline('no network'))).toBe('OFFLINE');
    expect(toSyncErrorCode(new AuthRequired('sign in'))).toBe('AUTH_REQUIRED');
    expect(toSyncErrorCode(new CorruptRemote('torn'))).toBe('CORRUPT_REMOTE');
    expect(toSyncErrorCode(new PreconditionFailed(null))).toBe('PRECONDITION_FAILED');
    expect(toSyncErrorCode(new RemoteUnfinished('in flight'))).toBe('REMOTE_UNFINISHED');
    // A failed request with no other name: "syncing failed", and retried at the next trigger.
    expect(toSyncErrorCode(new UnexpectedResponse('400'))).toBe('UNKNOWN');
    expect(toSyncErrorCode(new Error('something else'))).toBe('UNKNOWN');
  });

  it('surfaces a full quota without throwing at the caller', async () => {
    useProvider(
      stubProvider({
        pushLight: () => Promise.reject(new QuotaExceeded(120_000, 102_400)),
      }),
    );
    const result = await syncNow();
    expect(result.phase).toBe('error');
    expect(result.error).toBe('QUOTA_EXCEEDED');
  });

  it('passes on how long to wait when the write budget is spent', async () => {
    useProvider(stubProvider({ pushLight: () => Promise.reject(new RateLimited(42_000)) }));
    const result = await syncNow();
    expect(result.error).toBe('RATE_LIMITED');
    expect(result.retryAfterMs).toBe(42_000);
  });

  it('never rejects, even when the world it was scheduled in has gone', async () => {
    // A timer firing into a torn-down MV3 worker: there is no `chrome`, no session, and nobody to
    // tell. An unhandled rejection from a background task is noise in a console that is supposed to
    // stay empty, so the run reports and returns instead.
    configureSync({
      repository: () => Promise.reject(new ReferenceError('chrome is not defined')),
    });
    const result = await syncNow();
    expect(result.phase).toBe('error');
    expect(result.error).toBe('UNKNOWN');
    expect(result.quotaBytes).toBe(0);
  });

  it('clears the previous error once a run succeeds', async () => {
    useProvider(stubProvider({ peek: () => Promise.reject(new Offline('no network')) }));
    expect((await syncNow()).error).toBe('OFFLINE');

    useProvider(stubProvider());
    expect((await syncNow()).error).toBeNull();
    expect((await status()).error).toBeNull();
  });
});

/* ------------------------------------------------------------------ the wrapped key */

describe('wrapSide', () => {
  /** A header with only the two things the decision may read: the wrapping's salt and the revision. */
  function header(salt: string, vaultRev: number): VaultHeader {
    const own = repo.header();
    return { ...own, kdf: { ...own.kdf, salt }, vaultRev };
  }

  // `O` was the wrapping when the two last agreed; each side is [salt, vaultRev], and the revisions
  // are there to show they are not what decides.
  it.each([
    { base: 'O', local: ['O', 9], remote: ['N', 3], kept: 'remote', why: 'the other device changed it' },
    { base: 'O', local: ['N', 3], remote: ['O', 9], kept: 'local', why: 'this one did, against more edits' },
    { base: 'O', local: ['N', 4], remote: ['O', 4], kept: 'local', why: 'this one did, against as many' },
    { base: 'O', local: ['A', 9], remote: ['B', 3], kept: 'remote', why: 'both did: the synced one stands' },
    { base: 'O', local: ['A', 3], remote: ['B', 9], kept: 'remote', why: 'both did, whatever the edits' },
    { base: 'O', local: ['S', 3], remote: ['S', 9], kept: 'remote', why: 'the same wrapping on both' },
    { base: null, local: ['A', 3], remote: ['B', 9], kept: 'remote', why: 'none recorded: higher rev' },
    { base: null, local: ['A', 9], remote: ['B', 3], kept: 'local', why: 'none recorded: higher rev here' },
    { base: null, local: ['A', 4], remote: ['B', 4], kept: 'local', why: 'none recorded: a tie stays' },
  ] as const)('$why → $kept', ({ base, local, remote, kept }) => {
    expect(wrapSide(base, header(local[0], local[1]), header(remote[0], remote[1]))).toBe(kept);
  });
});

/* ------------------------------------------------------------------ a copy waited on for a day */

/*
 * The clock behind offering to replace a copy nobody finishes (§6.3), and the worker's own check on
 * the request. The two-device suites cover the copy torn by a push; these cover what they cannot
 * make on purpose — a header that cannot be read at all, a copy that changes between the sync the
 * request runs and the removal, a removal that fails.
 */
describe('a copy waited on for a day', () => {
  const DAY = WAIT_BEFORE_REPLACE_MS;
  let clock = 1_800_000_000_000;

  /** A Chrome-sync area whose header cannot be read, named `name`, until it is removed. */
  function unreadable(
    names: () => string,
    over: Partial<SyncProvider> = {},
  ): SyncProvider & { peeks: number; pushes: number; removals: number[] } {
    const removals: number[] = [];
    const provider = stubProvider({
      peek: () =>
        removals.length > 0
          ? Promise.resolve(null)
          : Promise.reject(new CorruptRemote('unreadable header', { fingerprint: names() })),
      disconnect: () => {
        removals.push(clock);
        return Promise.resolve();
      },
      ...over,
    });
    return Object.assign(provider, { removals });
  }

  function use(provider: SyncProvider): void {
    configureSync({
      repository: () => Promise.resolve(repo),
      provider: () => provider,
      now: () => clock,
    });
  }

  beforeEach(async () => {
    clock = 1_800_000_000_000;
    await clearBase();
    await mock.storage.local.remove(['vm.waitingOn', 'vm.clockSeen']);
  });

  it('is timed from the first sync that finds it, by what the provider names it', async () => {
    let name = 'first';
    use(unreadable(() => name));

    const found = await syncNow();
    expect(found.error).toBe('CORRUPT_REMOTE');
    expect(found.waitedOut).toBe(false);
    expect(await readWaitingOn()).toEqual({
      providerId: 'chrome',
      stamp: 'first',
      since: clock,
      seen: clock,
    });

    clock += DAY - 1;
    expect((await syncNow()).waitedOut).toBe(false);
    // The start stays; the reading is noted, and a clock set back does not take it back.
    expect(await readWaitingOn()).toMatchObject({ since: clock - DAY + 1, seen: clock });
    clock -= 10;
    await syncNow();
    expect((await readWaitingOn())?.seen).toBe(clock + 10);
    clock += 10;
    clock += 1;
    expect((await syncNow()).waitedOut).toBe(true);
    expect((await status()).waitedOut).toBe(true);

    // Anything else there starts the wait again.
    name = 'second';
    clock += 1;
    expect((await syncNow()).waitedOut).toBe(false);
    expect((await readWaitingOn())?.since).toBe(clock);
  });

  it('is not offered while the vault is locked, or for a provider not in force', async () => {
    use(unreadable(() => 'same'));
    await syncNow();
    clock += DAY;
    expect((await syncNow()).waitedOut).toBe(true);

    await writeWaitingOn({
      providerId: 'drive',
      stamp: 'same',
      since: clock - 2 * DAY,
      seen: clock - 2 * DAY,
    });
    expect((await status()).waitedOut).toBe(false);
    // A record for the other backend is no record here: the next verdict starts its own.
    await syncNow();
    expect(await readWaitingOn()).toEqual({
      providerId: 'chrome',
      stamp: 'same',
      since: clock,
      seen: clock,
    });

    configureSync({ repository: () => Promise.resolve(null), now: () => clock });
    expect((await status()).waitedOut).toBe(false);
  });

  // On Chrome sync the stamp stays put under a push that never finishes; the copy is what moves.
  it('is kept against the whole copy where the provider can say what that is', async () => {
    let copy = 'parts as they were';
    const provider = unreadable(() => 'header', {
      fingerprint: () => Promise.resolve(copy),
    });
    use(provider);
    await syncNow();
    expect((await readWaitingOn())?.stamp).toBe('parts as they were');

    clock += DAY - 1;
    copy = 'parts written again';
    await syncNow();
    clock += 1;
    expect((await syncNow()).waitedOut).toBe(false);
    expect((await replaceRemote('waited-out')).error).toBe('CORRUPT_REMOTE');
    expect(provider.removals).toHaveLength(0);

    clock += DAY - 1;
    expect((await syncNow()).waitedOut).toBe(true);
    expect((await replaceRemote('waited-out')).error).toBeNull();
    expect(provider.removals).toHaveLength(1);
  });

  // The verdict is what the sync found; a copy that cannot be told apart is waited on from scratch.
  it('starts again, and keeps the verdict, when what the copy is cannot be read', async () => {
    await writeWaitingOn({ providerId: 'chrome', stamp: 'old', since: clock - DAY, seen: clock });
    use(
      unreadable(() => 'header', {
        fingerprint: () => Promise.reject(new Error('storage is gone')),
      }),
    );
    const found = await syncNow();
    expect(found.error).toBe('CORRUPT_REMOTE');
    expect(found.waitedOut).toBe(false);
    expect(await readWaitingOn()).toBeNull();
  });

  /*
   * The latest time this clock is known to have read is one every sync notes, to the hour — those
   * with nothing to find included, and those that succeed while the clock is behind, which record
   * that reading as the last sync's. A wait that starts after the clock went back starts there.
   */
  it('starts no earlier than the latest time any sync noted', async () => {
    use(stubProvider());
    await syncNow();
    expect(await readClockSeen()).toBe(clock);
    // Not noted again within the hour: a sync with nothing to do writes nothing.
    clock += CLOCK_NOTE_STEP_MS - 1;
    await syncNow();
    expect(await readClockSeen()).toBe(clock - CLOCK_NOTE_STEP_MS + 1);
    clock += 1;
    await syncNow();
    expect(await readClockSeen()).toBe(clock);
    const latest = clock;

    // Two days back, a sync that succeeds there, and then the copy turns up.
    clock -= 2 * DAY;
    expect((await syncNow()).error).toBeNull();
    expect((await readBaseMeta())?.syncedAt).toBe(clock);
    expect(await readClockSeen()).toBe(latest);
    use(unreadable(() => 'torn'));
    expect((await syncNow()).error).toBe('CORRUPT_REMOTE');
    expect(await readWaitingOn()).toMatchObject({ since: latest, seen: latest });

    // Put right: the copy has been there no time at all, and is offered a day after the note.
    clock = latest + DAY - 1;
    expect((await syncNow()).waitedOut).toBe(false);
    clock += 1;
    expect((await syncNow()).waitedOut).toBe(true);
  });

  /*
   * A vault locked for days used to keep a note as old as its last sync, and a clock set back past
   * it brought the offer forward by those days. The worker notes the clock whenever it runs, locked
   * or not — a sync that finds the vault locked, the probe every start of the worker and every wake
   * from idle runs — and asks the network nothing and `storage.session` nothing for it.
   */
  it.each([
    ['a sync', () => syncNow()],
    ['a probe', () => probe()],
  ] as const)('notes the clock on %s that finds the vault locked, and nothing else', async (_, run) => {
    const provider = stubProvider();
    configureSync({
      repository: () => Promise.resolve(null),
      provider: () => provider,
      now: () => clock,
    });
    await chrome.storage.session.clear();
    await run();
    expect(await readClockSeen()).toBe(clock);
    expect(provider.peeks).toBe(0);
    expect(mock.storage.session.snapshot()).toEqual({});
  });

  // Nothing to wait on, and nothing kept: a destroy leaves no `vm.` key for a waking worker to put back.
  it('notes nothing on a profile with no vault', async () => {
    const header = (await mock.storage.local.get('vm.meta'))['vm.meta'];
    await mock.storage.local.remove('vm.meta');
    try {
      configureSync({ repository: () => Promise.resolve(null), now: () => clock });
      await syncNow();
      await probe();
      expect(await readClockSeen()).toBeNull();
    } finally {
      await mock.storage.local.set({ 'vm.meta': header });
    }
  });

  /*
   * The reviewer's case: noted, then two days locked — the worker woken every twelve hours by the
   * housekeeping alarm, or by anything else — and the clock set back to before the first note. The
   * copy turns up, and the wait starts at the latest note, not at the one before the vault locked.
   */
  it('starts no earlier than a note taken while the vault was locked', async () => {
    use(stubProvider());
    await syncNow();
    const locked = (): void => {
      configureSync({ repository: () => Promise.resolve(null), now: () => clock });
    };
    locked();
    for (let wake = 0; wake < 4; wake++) {
      clock += DAY / 2;
      await probe();
    }
    const latest = clock;
    expect(await readClockSeen()).toBe(latest);

    clock -= 2 * DAY + DAY / 2;
    use(unreadable(() => 'torn'));
    expect((await syncNow()).error).toBe('CORRUPT_REMOTE');
    expect(await readWaitingOn()).toMatchObject({ since: latest });

    clock = latest + 60_000;
    expect((await syncNow()).waitedOut).toBe(false);
    clock = latest + DAY;
    expect((await syncNow()).waitedOut).toBe(true);
  });

  /*
   * The scope §6.3 states for the other side, pinned: a note taken while the clock ran a year ahead
   * stays through any number of syncs once the clock is right, and the wait on a copy met then
   * starts at it. Left so on purpose — a margin that lowered it would let a set-back past that
   * margin through — and it postpones; it deletes nothing.
   */
  it('keeps a note taken while the clock ran ahead, and postpones the wait to it', async () => {
    const YEAR = 365 * DAY;
    use(stubProvider());
    clock += YEAR;
    await syncNow();
    const ahead = clock;
    clock -= YEAR;
    for (let run = 0; run < 3; run++) {
      clock += DAY;
      await syncNow();
    }
    expect(await readClockSeen()).toBe(ahead);

    use(unreadable(() => 'torn'));
    expect((await syncNow()).error).toBe('CORRUPT_REMOTE');
    expect(await readWaitingOn()).toMatchObject({ since: ahead });
    clock += 30 * DAY;
    expect((await syncNow()).waitedOut).toBe(false);
  });

  /*
   * And the bound, exactly: what comes off the wait is never more than the time from the last note
   * taken before the clock went back to the sighting — here a computer off for ten hours after it.
   */
  it('is brought forward by no more than the time since the last note', async () => {
    use(stubProvider());
    await syncNow();
    const noted = clock;
    clock += 10 * 60 * 60 * 1000;
    const sighted = clock;

    clock -= 2 * DAY;
    use(unreadable(() => 'torn'));
    expect((await syncNow()).error).toBe('CORRUPT_REMOTE');

    clock = sighted + DAY - 10 * 60 * 60 * 1000 - 1;
    expect((await syncNow()).waitedOut).toBe(false);
    clock = noted + DAY;
    expect((await syncNow()).waitedOut).toBe(true);
  });

  it('goes once a sync succeeds', async () => {
    await writeWaitingOn({ providerId: 'chrome', stamp: 'old', since: clock - 1, seen: clock - 1 });
    expect(await readWaitingOn()).not.toBeNull();
    use(stubProvider());
    expect((await syncNow()).error).toBeNull();
    expect(await readWaitingOn()).toBeNull();
  });

  it('is replaced on request once a day has passed, and pushed into from here', async () => {
    const provider = unreadable(() => 'same');
    use(provider);
    await syncNow();

    clock += DAY - 1;
    const early = await replaceRemote('waited-out');
    expect(early.error).toBe('CORRUPT_REMOTE');
    expect(provider.removals).toHaveLength(0);
    expect(provider.pushes).toBe(0);

    clock += 1;
    const replaced = await replaceRemote('waited-out');
    expect(replaced.error).toBeNull();
    expect(replaced.waitedOut).toBe(false);
    expect(provider.removals).toHaveLength(1);
    expect(provider.pushes).toBe(1);
    expect(await readWaitingOn()).toBeNull();
  });

  // The sync the request runs judged one copy; a fresh look just before the removal finds another.
  it('is not replaced when the copy changes between the sync and the removal', async () => {
    let name = 'same';
    let peeks = 0;
    const provider = unreadable(() => {
      peeks += 1;
      return name;
    });
    use(provider);
    await syncNow();
    clock += DAY;
    expect((await syncNow()).waitedOut).toBe(true);

    const before = peeks;
    const changing = unreadable(() => {
      peeks += 1;
      // The request's own sync, then the look just before the removal.
      if (peeks === before + 2) name = 'another';
      return name;
    });
    use(changing);
    const refused = await replaceRemote('waited-out');
    expect(refused.error).toBe('CORRUPT_REMOTE');
    expect(changing.removals).toHaveLength(0);
    expect(changing.pushes).toBe(0);
  });

  it('keeps the base when the removal fails, and says why', async () => {
    let torn = false;
    const provider = unreadable(() => 'same', {
      peek: () =>
        torn
          ? Promise.reject(new CorruptRemote('unreadable header', { fingerprint: 'same' }))
          : Promise.resolve(null),
      disconnect: () => Promise.reject(new Offline('no network')),
    });
    use(provider);
    expect((await syncNow()).error).toBeNull();
    expect(await readBaseMeta()).not.toBeNull();

    torn = true;
    await syncNow();
    clock += DAY;
    const failed = await replaceRemote('waited-out');
    expect(failed.error).toBe('OFFLINE');
    expect(await readBaseMeta()).not.toBeNull();
  });

  // The verdict a locked run reports is the last one before the lock; it is no verdict on the copy.
  it('replaces nothing once the vault has locked, whatever the last sync found', async () => {
    const removals: number[] = [];
    const provider = stubProvider({
      peek: () => Promise.reject(new VaultMismatch('another vault')),
      disconnect: () => {
        removals.push(clock);
        return Promise.resolve();
      },
    });
    use(provider);
    expect((await syncNow()).error).toBe('VAULT_MISMATCH');

    configureSync({
      repository: () => Promise.resolve(null),
      provider: () => provider,
      now: () => clock,
    });
    // Said as a lock, not as the verdict from before it, which reads as the copy still being there.
    expect(await replaceRemote('mismatch')).toMatchObject({ phase: 'locked', error: 'VAULT_LOCKED' });
    expect(removals).toHaveLength(0);
  });

  /*
   * The request's sync found the copy it was offered for, and the vault locked before the removal:
   * the idle deadline, a panic lock, the focus lock — on Drive the look just before the removal is
   * a network round trip. Nothing goes, and the answer says the vault is locked.
   */
  describe('locked while the request runs', () => {
    let locked: boolean;

    function useLockable(provider: SyncProvider, onStatus?: () => void): void {
      configureSync({
        repository: () => Promise.resolve(locked ? null : repo),
        provider: () => provider,
        now: () => clock,
        ...(onStatus === undefined ? {} : { onStatus }),
      });
    }

    beforeEach(() => {
      locked = false;
    });

    it('removes nothing when the lock lands during the look before the removal', async () => {
      let peeks = 0;
      let lockAt = Infinity;
      const provider = unreadable(() => {
        peeks += 1;
        if (peeks === lockAt) locked = true;
        return 'same';
      });
      useLockable(provider);
      await syncNow();
      clock += DAY;
      expect((await syncNow()).waitedOut).toBe(true);

      // The request's own sync, then the look just before the removal.
      lockAt = peeks + 2;
      const answered = await replaceRemote('waited-out');
      expect(answered).toMatchObject({ phase: 'locked', error: 'VAULT_LOCKED' });
      expect(provider.removals).toHaveLength(0);
      expect(provider.pushes).toBe(0);
    });

    it('removes nothing when the lock lands right after the request’s sync', async () => {
      const removals: number[] = [];
      let lockOnStatus = false;
      const provider = stubProvider({
        peek: () => Promise.reject(new VaultMismatch('another vault')),
        disconnect: () => {
          removals.push(clock);
          return Promise.resolve();
        },
      });
      useLockable(provider, () => {
        if (lockOnStatus) locked = true;
      });
      expect((await syncNow()).error).toBe('VAULT_MISMATCH');

      lockOnStatus = true;
      const answered = await replaceRemote('mismatch');
      expect(answered).toMatchObject({ phase: 'locked', error: 'VAULT_LOCKED' });
      expect(removals).toHaveLength(0);
    });

    // The copy is gone and the base with it; unlocking syncs, and that sync pushes this vault.
    it('answers as a lock when the vault locks once the copy is gone', async () => {
      let lockOnRemoval = false;
      const provider = unreadable(() => 'same');
      configureSync({
        repository: () =>
          Promise.resolve(locked || (lockOnRemoval && provider.removals.length > 0) ? null : repo),
        provider: () => provider,
        now: () => clock,
      });
      await syncNow();
      clock += DAY;
      expect((await syncNow()).waitedOut).toBe(true);

      lockOnRemoval = true;
      const answered = await replaceRemote('waited-out');
      expect(answered).toMatchObject({ phase: 'locked', error: 'VAULT_LOCKED' });
      expect(provider.removals).toHaveLength(1);
      expect(provider.pushes).toBe(0);
      expect(await readBaseMeta()).toBeNull();

      lockOnRemoval = false;
      expect((await syncNow()).error).toBeNull();
      expect(provider.pushes).toBe(1);
    });
  });

  it('replaces nothing when nothing is wrong', async () => {
    const provider = unreadable(() => 'unused', { peek: () => Promise.resolve(null) });
    use(provider);
    expect((await replaceRemote('waited-out')).error).toBeNull();
    expect((await replaceRemote('mismatch')).error).toBeNull();
    expect(provider.removals).toHaveLength(0);
  });

  // On Drive the pictures and icons beside the file are this vault's: a waited-out copy is the
  // vault file alone. What a mismatch replaces is another vault's, folder and all, as before.
  it('removes the vault file alone on Drive', async () => {
    const calls: string[] = [];
    let gone = false;
    const provider = stubProvider({
      id: 'drive',
      peek: () =>
        gone
          ? Promise.resolve(null)
          : Promise.reject(new CorruptRemote('no revision', { fingerprint: '7:md5' })),
      deleteLight: () => {
        calls.push('deleteLight');
        gone = true;
        return Promise.resolve();
      },
      deleteRemote: () => {
        calls.push('deleteRemote');
        gone = true;
        return Promise.resolve();
      },
    });
    await writeSettings({ ...DEFAULT_SETTINGS, providerId: 'drive' });
    try {
      use(provider);
      await syncNow();
      clock += DAY;
      expect((await replaceRemote('waited-out')).error).toBeNull();
      expect(calls).toEqual(['deleteLight']);
    } finally {
      await writeSettings(DEFAULT_SETTINGS);
    }
  });

  /*
   * The request says which of the two offers was pressed, and the worker acts on that one only.
   * Each confirmation says what its own replace discards — another vault's only synced copy, or an
   * unfinished upload of this one — and a page drawn before the copy turned into the other must not
   * have the worker do what the person was never told about.
   */
  describe('pressed on a page drawn before the copy changed', () => {
    it.each(['chrome', 'drive'] as const)(
      'does not delete another vault on %s for a press that confirmed the day’s wait',
      async (id) => {
        const calls: string[] = [];
        let another = false;
        const provider = stubProvider({
          id,
          peek: () =>
            another
              ? Promise.reject(new VaultMismatch('another vault'))
              : Promise.reject(new CorruptRemote('unreadable header', { fingerprint: 'same' })),
          disconnect: () => {
            calls.push('disconnect');
            return Promise.resolve();
          },
          ...(id === 'drive'
            ? {
                deleteLight: () => {
                  calls.push('deleteLight');
                  return Promise.resolve();
                },
                deleteRemote: () => {
                  calls.push('deleteRemote');
                  return Promise.resolve();
                },
              }
            : {}),
        });
        await writeSettings({ ...DEFAULT_SETTINGS, providerId: id });
        try {
          use(provider);
          await syncNow();
          clock += DAY;
          expect((await syncNow()).waitedOut).toBe(true);

          another = true;
          const answered = await replaceRemote('waited-out');
          expect(answered.error).toBe('VAULT_MISMATCH');
          expect(calls).toEqual([]);
          expect(provider.pushes).toBe(0);
        } finally {
          await writeSettings(DEFAULT_SETTINGS);
        }
      },
    );

    it('does not replace a copy of this vault for a press that confirmed another vault’s', async () => {
      const provider = unreadable(() => 'same');
      use(provider);
      await syncNow();
      clock += DAY;
      expect((await syncNow()).waitedOut).toBe(true);

      const answered = await replaceRemote('mismatch');
      expect(answered.error).toBe('CORRUPT_REMOTE');
      expect(provider.removals).toHaveLength(0);
      expect(provider.pushes).toBe(0);
    });
  });
});

/* ------------------------------------------------------------------ the default provider */

describe('without an injected provider', () => {
  it('uses the Chrome sync area, which is what "zero configuration" means', async () => {
    configureSync({ repository: () => Promise.resolve(repo) });
    await syncNow();
    expect(Object.keys(mock.storage.sync.snapshot())).toContain('vm.s.meta');
  });

  it('answers a "drive" setting with Drive rather than quietly syncing somewhere else', async () => {
    await writeSettings({ ...DEFAULT_SETTINGS, providerId: 'drive' });
    configureSync({ repository: () => Promise.resolve(repo) });
    // No OAuth client and no `identity` grant in this mock, so the run fails at authorization —
    // which is the point: it reached Drive. Before Phase 10 this silently used Chrome sync.
    expect((await syncNow()).error).toBe('AUTH_REQUIRED');
    expect((await syncNow()).providerId).toBe('drive');
    await writeSettings(DEFAULT_SETTINGS);
  });
});
