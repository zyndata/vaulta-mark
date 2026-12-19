/**
 * The two housekeeping sweeps, and what stops them (ARCHITECTURE §14.6).
 *
 * The sweeps compare what is stored — pictures, icons, the notes of what Drive holds — with the
 * vault, and delete the difference here and on Drive. Two things stop them: a lock, after which
 * nothing may be named, compared or deleted (INV-7); and an undo of a replace import still on offer,
 * which puts back what the import took out of the vault (§11.1).
 *
 * Both sweeps wait many times on the way, and a lock or an import can land in any of those waits. So
 * each is made to land in *every* wait in turn rather than in a chosen few: each operation a sweep
 * waits for is counted, and one run is made per count until a run ends without reaching it. A bookmark
 * coming back into the vault is the third thing that can land there: its picture and its icon are no
 * longer anything to delete.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  captureOnAdd,
  resetIconState,
  sweepOrphans as sweepIconsOf,
} from '../../../src/background/favicons.js';
import { get, sweepOrphans as sweepThumbsOf } from '../../../src/background/thumbs.js';
import { toBase64Url, type Bytes } from '../../../src/crypto/codec.js';
import { sha256 } from '../../../src/crypto/hash.js';
import { applyImport } from '../../../src/io/import-encrypted.js';
import { expireRollback, restoreRollback } from '../../../src/io/rollback.js';
import { listIconNames, listThumbIds, onDriveKey } from '../../../src/storage/local.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import { configureSync, resetSync } from '../../../src/sync/engine.js';
import { merge } from '../../../src/sync/merge.js';
import { saveIcon } from '../../../src/thumbs/favicons.js';
import { saveThumb } from '../../../src/thumbs/store.js';
import { VaultLockedError } from '../../../src/vault/errors.js';
import {
  ROLLBACK_TTL_MS,
  type Bookmark,
  type ItemMap,
  type ThumbMeta,
} from '../../../src/vault/types.js';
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
  /** The stored names of the icons of the two hosts that have left. */
  readonly goneIcons: Readonly<Record<Gone, string>>;
  /** The two bookmarks that have left as a file or another computer holds them, pictures and all. */
  readonly gone: Readonly<Record<Gone, Bookmark>>;
};

type Gone = 'gone-1' | 'gone-2';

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
  const records = new Map<string, ThumbMeta>();
  for (const id of ['kept', 'unnamed', 'gone-1', 'gone-2']) {
    const bytes = new Uint8Array(600).fill(id.length);
    const { sealedBytes } = await saveThumb({ cipher: repo.thumbCipher(), provider: drive }, id, bytes);
    const icons = { cipher: repo.iconCipher(), provider: drive };
    await saveIcon(icons, `${id}.example`, new Uint8Array(300).fill(id.length));
    const digest = toBase64Url(await sha256(bytes));
    const thumb = { sha256: digest, w: 1, h: 1, bytes: sealedBytes, src: 'og' as const, at: 1 };
    records.set(id, thumb);
    if (id.startsWith('gone')) continue;
    const url = `https://${id}.example/`;
    await repo.apply([{ kind: 'add', input: { type: 'bookmark', id, title: id, url } }]);
    if (id === 'kept') await repo.apply([{ kind: 'update', id, patch: { thumb } }]);
  }
  await repo.flush();
  const keptIcon = await repo.iconCipher().name('kept.example');
  const gone = (id: Gone): Bookmark => ({
    ...(repo.getItem('kept') as Bookmark),
    id,
    title: id,
    url: `https://${id}.example/`,
    thumb: records.get(id)!,
  });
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
    goneIcons: {
      'gone-1': await repo.iconCipher().name('gone-1.example'),
      'gone-2': await repo.iconCipher().name('gone-2.example'),
    },
    gone: { 'gone-1': gone('gone-1'), 'gone-2': gone('gone-2') },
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
 * Run `event` while the `at`-th operation a sweep waits for is under way — it has been asked for and
 * has not answered yet — and record every deletion and every use of a key asked for after that.
 */
function during(
  at: number,
  event: () => Promise<unknown>,
): { readonly landed: () => boolean; readonly after: string[] } {
  const after: string[] = [];
  let count = 0;
  let landed = false;
  const watch = (target: object, method: string, isUse: boolean): void => {
    const methods = target as Record<string, Operation>;
    const original = methods[method]!.bind(target);
    vi.spyOn(methods, method).mockImplementation(async (...args: unknown[]) => {
      if (landed && isUse) after.push(method);
      const answer = await original(...args);
      count += 1;
      if (count === at) {
        await event();
        landed = true;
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
  return { landed: () => landed, after };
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
      // Without a flush, as the panic lock: the keys and the items are gone in that tick.
      const run = during(waits + 1, () => repo.lock({ flush: false }));
      const outcome = await sweep().catch((error: unknown) => error);
      vi.restoreAllMocks();
      if (!run.landed()) break;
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

describe('while the undo of a replace import is on offer (§11.1)', () => {
  /** A file that holds one of the two bookmarks, without the picture its record names here. */
  function file(): ItemMap {
    const kept = { ...(repo.getItem('kept') as Bookmark) };
    Reflect.deleteProperty(kept, 'thumb');
    return new Map([['kept', kept]]);
  }

  async function replace(): Promise<void> {
    await applyImport(repo, file(), 'replace');
  }

  it('deletes nothing, so the undo brings the previews and icons back too', async () => {
    const before = await left();
    await replace();
    await sweep();
    // Every copy, the orphans of before the import included: they wait for the next run.
    expect(await left()).toEqual(before);

    await restoreRollback(repo, Date.now());
    expect(await get(repo, 'kept')).toMatchObject({ state: 'ready' });
    // And the first run after it deletes what it would have deleted without the import.
    await sweep();
    expect(await left()).toMatchObject({ thumbsHere: ['kept'], iconsHere: vault.liveIcons });
  });

  it('deletes in the first run after the offer is over', async () => {
    await replace();
    expect(await expireRollback(Date.now() + ROLLBACK_TTL_MS)).toBeNull();
    await sweep();
    expect(await left()).toEqual({
      thumbsHere: [],
      iconsHere: [vault.keptIcon],
      // The bookmark is in the vault still, with a record that names no picture: not Drive's file.
      thumbsOnDrive: ['kept'],
      iconsOnDrive: [vault.keptIcon],
      thumbNotes: ['kept'],
      iconNotes: [vault.keptIcon],
    });
  });

  it('deletes nothing the import took, wherever in a run the import lands', async () => {
    let waits = 0;
    for (;;) {
      await start();
      const run = during(waits + 1, replace);
      await sweep();
      vi.restoreAllMocks();
      if (!run.landed()) break;
      waits += 1;

      const after = await left();
      const at = `after an import in wait ${waits}`;
      expect(after['thumbsHere'], at).toContain('kept');
      expect(after['thumbsOnDrive'], at).toEqual(expect.arrayContaining(['kept', 'unnamed']));
      expect(after['iconsHere'], at).toEqual(expect.arrayContaining([...vault.liveIcons]));
      expect(after['iconsOnDrive'], at).toEqual(expect.arrayContaining([...vault.liveIcons]));
      expect(after['thumbNotes'], at).toContain('kept');
      expect(after['iconNotes'], at).toContain(vault.keptIcon);
    }
    expect(waits).toBeGreaterThan(15);
  }, 60_000);

  // Not a promise but the limit of one, as §14.6 states it: the offer is this computer's alone.
  it('is not known to another computer, whose sweep deletes its copies and Drive’s', async () => {
    // The other computer: in step with this one until the replaced vault reaches it.
    const base = repo.items();
    const { merged } = merge(base, base, file(), { now: Date.now() });
    expect([...merged.keys()]).toEqual(['kept']);
    const header = repo.header();
    await repo.replaceAll(merged, { ...header, vaultRev: header.vaultRev + 1 });
    await sweep();
    expect(await left()).toMatchObject({
      iconsHere: [vault.keptIcon],
      iconsOnDrive: [vault.keptIcon],
    });
  });
});

describe('a bookmark that comes back into the vault while a sweep runs', () => {
  const BOTH: readonly Gone[] = ['gone-1', 'gone-2'];

  /** Drive is on record as holding the pictures and icons of the two that have left as well. */
  async function noted(): Promise<void> {
    for (const id of BOTH) {
      await chrome.storage.local.set({
        [onDriveKey('thumb', id)]: 'digest',
        [onDriveKey('icon', vault.goneIcons[id])]: 'digest',
      });
    }
  }

  /** Back by a merge import, as by a sync: the item, and the record naming its picture. */
  async function back(id: Gone): Promise<void> {
    await applyImport(repo, new Map([[id, vault.gone[id]]]), 'merge');
  }

  /** Run `event` for the one the sweep has not reached, while it deletes the other's file on Drive. */
  function duringFirstDeletion(
    method: 'deleteThumb' | 'deleteIcon',
    event: (other: Gone) => Promise<void>,
  ): void {
    const original = drive[method].bind(drive);
    vi.spyOn(drive, method).mockImplementationOnce(async (name) => {
      await original(name);
      await event(BOTH.find((id) => id !== name && vault.goneIcons[id] !== name)!);
    });
  }

  it('keeps its picture, here and on Drive', async () => {
    await noted();
    let other: Gone | undefined;
    duringFirstDeletion('deleteThumb', async (id) => {
      other = id;
      await back(id);
      expect(await get(repo, id)).toMatchObject({ state: 'ready' });
    });
    await sweepThumbsOf(repo);

    expect(await get(repo, other!)).toMatchObject({ state: 'ready' });
    const after = await left();
    expect(after['thumbsHere']).toEqual([other, 'kept']);
    expect(after['thumbsOnDrive']).toEqual([other, 'kept', 'unnamed']);
    expect(after['thumbNotes']).toEqual([other, 'kept']);
  });

  it('keeps the icon an add on its host found stored, here and on Drive', async () => {
    await noted();
    let other: Gone | undefined;
    duringFirstDeletion('deleteIcon', async (id) => {
      other = id;
      const url = `https://${id}.example/new`;
      await repo.apply([{ kind: 'add', input: { type: 'bookmark', title: id, url } }]);
      await repo.flush();
      // So neither Chrome nor the page is asked for another.
      expect(await captureOnAdd(repo, url)).toBe('held');
    });
    await sweepIconsOf(repo);

    const icon = vault.goneIcons[other!];
    const after = await left();
    expect(after['iconsHere']).toContain(icon);
    expect(after['iconsOnDrive']).toContain(icon);
    expect(after['iconNotes']).toContain(icon);
  });

  it('keeps what is still stored of it, wherever in a run it comes back', async () => {
    let waits = 0;
    for (;;) {
      await start();
      await noted();
      let then: Record<string, readonly string[]> = {};
      const run = during(waits + 1, async () => {
        await back('gone-2');
        then = await left();
      });
      await sweep();
      vi.restoreAllMocks();
      if (!run.landed()) break;
      waits += 1;

      const after = await left();
      for (const [where, names] of Object.entries(then)) {
        const its = names.filter((name) => name === 'gone-2' || name === vault.goneIcons['gone-2']);
        expect(after[where], `${where}, back in wait ${waits}`).toEqual(expect.arrayContaining(its));
      }
      // The other one is still no bookmark's, and goes: in this run, or in the next.
      await sweep();
      const names = Object.values(await left()).flat();
      expect(names, `back in wait ${waits}`).not.toContain('gone-1');
      expect(names, `back in wait ${waits}`).not.toContain(vault.goneIcons['gone-1']);
    }
    expect(waits).toBeGreaterThan(15);
  }, 60_000);
});
