/**
 * The two housekeeping sweeps, and what stops them (ARCHITECTURE §14.6).
 *
 * The sweeps compare what is stored — pictures, icons, the notes of what Drive holds — with the
 * vault, and delete the difference here and on Drive. Both wait many times on the way, and a lock
 * can land in any of those waits: from then on nothing may be named, compared or deleted (INV-7).
 *
 * The lock is therefore made to land in *every* wait in turn rather than in a chosen few: each
 * operation a sweep waits for is counted, and one run is made per count until a run ends without
 * reaching it.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  resetIconState,
  sweepOrphans as sweepIconsOf,
} from '../../../src/background/favicons.js';
import { sweepOrphans as sweepThumbsOf } from '../../../src/background/thumbs.js';
import { toBase64Url, type Bytes } from '../../../src/crypto/codec.js';
import { sha256 } from '../../../src/crypto/hash.js';
import { listIconNames, listThumbIds, onDriveKey } from '../../../src/storage/local.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import { configureSync, resetSync } from '../../../src/sync/engine.js';
import { saveIcon } from '../../../src/thumbs/favicons.js';
import { saveThumb } from '../../../src/thumbs/store.js';
import { VaultLockedError } from '../../../src/vault/errors.js';
import { notedNames } from '../../helpers/on-drive.js';
import { fakeDrive, type FakeProvider } from '../../helpers/provider.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';

let mock: ChromeMock;
let repo: VaultRepository;
let drive: FakeProvider;

/** The vault every run starts from, built once: the key derivation is the slow part. */
let vault: {
  readonly stored: Record<string, unknown>;
  readonly thumbs: ReadonlyMap<string, Uint8Array>;
  readonly icons: ReadonlyMap<string, Uint8Array>;
  readonly dek: Bytes;
  /** The stored names of the two hosts still in the vault, and the first one alone. */
  readonly liveIcons: readonly string[];
  readonly keptIcon: string;
};

/**
 * Two bookmarks that stay, one of them with a picture its record no longer names; two that have
 * left the vault, their pictures and icons still stored here and on Drive; and the notes of a third,
 * evicted from here before it left.
 */
async function buildVault(): Promise<void> {
  installChromeMock();
  repo = new VaultRepository({ coalesceMs: 0 });
  await repo.create(PASSWORD);
  drive = fakeDrive();
  for (const id of ['kept', 'unnamed', 'gone-1', 'gone-2']) {
    const bytes = new Uint8Array(600).fill(id.length);
    const { sealedBytes } = await saveThumb({ cipher: repo.thumbCipher(), provider: drive }, id, bytes);
    const icons = { cipher: repo.iconCipher(), provider: drive };
    await saveIcon(icons, `${id}.example`, new Uint8Array(300).fill(id.length));
    if (id.startsWith('gone')) continue;
    const url = `https://${id}.example/`;
    await repo.apply([{ kind: 'add', input: { type: 'bookmark', id, title: id, url } }]);
    if (id !== 'kept') continue;
    const digest = toBase64Url(await sha256(bytes));
    const thumb = { sha256: digest, w: 1, h: 1, bytes: sealedBytes, src: 'og' as const, at: 1 };
    await repo.apply([{ kind: 'update', id, patch: { thumb } }]);
  }
  await repo.flush();
  const keptIcon = await repo.iconCipher().name('kept.example');
  await chrome.storage.local.set({
    [onDriveKey('thumb', 'kept')]: 'digest',
    [onDriveKey('thumb', 'evicted')]: 'digest',
    [onDriveKey('icon', keptIcon)]: 'digest',
    [onDriveKey('icon', 'evicted-host')]: 'digest',
  });
  vault = {
    stored: await chrome.storage.local.get(null),
    thumbs: new Map(drive.thumbs),
    icons: new Map(drive.icons),
    dek: repo.exportDek(),
    liveIcons: [keptIcon, await repo.iconCipher().name('unnamed.example')].sort(),
    keptIcon,
  };
  uninstallChromeMock();
}

beforeAll(buildVault, 30_000);

async function open(): Promise<void> {
  repo = new VaultRepository({ coalesceMs: 0 });
  await repo.unlockWithDek(vault.dek);
}

/** A worker that has just woken, with the vault of {@link buildVault} open. */
async function start(): Promise<void> {
  uninstallChromeMock();
  mock = installChromeMock();
  resetIconState();
  resetSync();
  await chrome.storage.local.set(vault.stored);
  drive = fakeDrive();
  for (const [id, bytes] of vault.thumbs) drive.thumbs.set(id, bytes);
  for (const [name, bytes] of vault.icons) drive.icons.set(name, bytes);
  configureSync({ repository: () => Promise.resolve(repo), provider: () => drive });
  await open();
}

beforeEach(start);

afterEach(() => {
  vi.restoreAllMocks();
  resetSync();
  uninstallChromeMock();
});

/** What the worker runs after a purge, in its order (`background/index.ts`). */
async function sweep(): Promise<void> {
  await sweepThumbsOf(repo);
  await sweepIconsOf(repo);
}

/** What is left of the pictures, the icons and the notes, here and on Drive. */
async function left(): Promise<Record<string, readonly string[]>> {
  const stored = mock.storage.local.snapshot();
  return {
    thumbsHere: (await listThumbIds()).sort(),
    iconsHere: (await listIconNames()).sort(),
    thumbsOnDrive: [...drive.thumbs.keys()].sort(),
    iconsOnDrive: [...drive.icons.keys()].sort(),
    thumbNotes: notedNames(stored, 'thumb'),
    iconNotes: notedNames(stored, 'icon'),
  };
}

type Operation = (...args: unknown[]) => Promise<unknown>;

/**
 * Lock the vault while the `at`-th operation a sweep waits for is under way — it has been asked for
 * and has not answered yet — and record every deletion and every use of a key asked for after that.
 */
function lockDuring(at: number): { readonly locked: () => boolean; readonly after: string[] } {
  const after: string[] = [];
  let count = 0;
  let locked = false;
  const watch = (target: object, method: string, isUse: boolean): void => {
    const methods = target as Record<string, Operation>;
    const original = methods[method]!.bind(target);
    vi.spyOn(methods, method).mockImplementation(async (...args: unknown[]) => {
      if (locked && isUse) after.push(method);
      const answer = await original(...args);
      count += 1;
      if (count === at) {
        locked = true;
        // Without a flush, as the panic lock: the keys and the items are gone in this tick.
        await repo.lock({ flush: false });
      }
      return answer;
    });
  };
  watch(chrome.storage.local, 'get', false);
  watch(chrome.storage.local, 'set', false);
  watch(chrome.storage.local, 'remove', true);
  watch(drive, 'init', false);
  watch(drive, 'deleteThumb', true);
  watch(drive, 'deleteIcon', true);
  // Naming a host is the one thing a sweep does with a key.
  watch(crypto.subtle, 'sign', true);
  return { locked: () => locked, after };
}

describe('a lock in the middle of a sweep (INV-7)', () => {
  it('stops it at that wait, and the next run finishes the work', async () => {
    const finished = {
      thumbsHere: ['kept'],
      iconsHere: vault.liveIcons,
      // Drive's file for a picture no record names is the business of the computer that cleared it.
      thumbsOnDrive: ['kept', 'unnamed'],
      iconsOnDrive: vault.liveIcons,
      thumbNotes: ['kept'],
      iconNotes: [vault.keptIcon],
    };
    await sweep();
    expect(await left()).toEqual(finished);

    let waits = 0;
    for (;;) {
      await start();
      const run = lockDuring(waits + 1);
      const outcome = await sweep().catch((error: unknown) => error);
      vi.restoreAllMocks();
      if (!run.locked()) break;
      waits += 1;

      // Ended, or refused as any work on a locked vault is — which is what the alarm swallows.
      if (outcome !== undefined) expect(outcome, `wait ${waits}`).toBeInstanceOf(VaultLockedError);
      expect(run.after, `asked for after a lock in wait ${waits}`).toEqual([]);

      // Nothing the interrupted run left is out of the next one's reach — on Drive least of all,
      // where a sweep deletes only what it finds stored here.
      await open();
      await sweep();
      expect(await left(), `after a lock in wait ${waits}`).toEqual(finished);
    }
    // The loop did reach the waits it is about: at least the lists, the names and the deletions.
    expect(waits).toBeGreaterThan(15);
  }, 60_000);
});
