/**
 * @vitest-environment jsdom
 *
 * What the quick menu says after an unlock repaired a vault the old flush left torn, and when it
 * cannot (ARCHITECTURE §5.4.2): the real popup shell, against the real service worker.
 *
 * The shell rather than the vault screen alone, because the decision under test is the shell's. The
 * popup repaints its whole screen on every `SESSION_UNLOCKED`, which arrives right after the unlock
 * answer it is about — a notice drawn once by the screen the answer reached is gone a moment later,
 * and a test of the screen alone would pass. And the sentence belongs to one unlock: it must not be
 * on the screen of the next one.
 *
 * `src/popup/**` is excluded from the coverage gates as page glue; this is here because nothing else
 * can see the repaint take the sentence away. The E2E suite could, but only by tearing a vault
 * inside a real profile, which is the same records this writes.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';
import { withOldFlush } from '../../helpers/old-flush.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import type { StorageSnapshot } from '../../mocks/chrome.js';
import type { VaultHeader } from '../../../src/vault/types.js';

const PASSWORD = 'a reasonably long master password';

let mock: ChromeMock;
/** A vault whose one bookmark was renamed by a flush that stopped before its header. */
let torn: StorageSnapshot;

/** Let every message already sent be answered. The worker's replies are a few awaits deep. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Start the worker and open the popup over `storage`, as a fresh popup document does. */
async function openPopup(storage: StorageSnapshot): Promise<void> {
  uninstallChromeMock();
  mock = installChromeMock();
  await mock.storage.local.set(structuredClone(storage));
  vi.resetModules();
  await import('../../../src/background/index.js');
  document.body.innerHTML =
    '<header><div id="vm-header-action"></div></header><main id="vm-root"></main>';
  await import('../../../src/popup/popup.js');
  await vi.waitFor(() => {
    expect(document.querySelector('form input[type="password"]')).not.toBe(null);
  });
}

/** Type the password into the unlock form and send it, as a person does. */
function unlock(): void {
  const password = document.querySelector<HTMLInputElement>('form input[type="password"]');
  if (password === null) throw new Error('no unlock form');
  password.value = PASSWORD;
  password.form?.dispatchEvent(new Event('submit', { cancelable: true }));
}

/** The unlocked screen's notices, by their text: the mock's `getMessage` answers with the key. */
function notices(): string[] {
  return [...document.querySelectorAll<HTMLElement>('.vm-vault .vm-notice')]
    .filter((element) => !element.hidden)
    .map((element) => element.textContent);
}

function errorShown(): string | null {
  const box = document.querySelector<HTMLElement>('form [role="alert"]');
  return box === null || box.hidden ? null : box.textContent;
}

beforeAll(async () => {
  const bootstrap = installChromeMock();
  const repo = new VaultRepository({ coalesceMs: 60_000 });
  await repo.create(PASSWORD);
  await repo.apply([
    { kind: 'add', input: { type: 'bookmark', url: 'https://example.org/a', title: 'Kept' } },
  ]);
  await repo.flush();
  const [item] = repo.getAll();
  await withOldFlush(bootstrap.storage.local, 1, async () => {
    await repo.apply([{ kind: 'update', id: item!.id, patch: { title: 'Renamed' } }]);
    await repo.flush();
  });
  await repo.lock({ flush: false });
  torn = structuredClone(bootstrap.storage.local.snapshot());
  uninstallChromeMock();
}, 30_000);

beforeEach(() => {
  document.body.replaceChildren();
});

afterAll(() => {
  uninstallChromeMock();
});

describe('after an unlock that repaired the vault', () => {
  it('says so, and keeps saying it through the repaint the unlock causes', async () => {
    await openPopup(torn);
    unlock();
    await vi.waitFor(() => {
      expect(document.querySelector('.vm-vault')).not.toBe(null);
    });
    await settle();
    expect(notices()).toContain('unlockRepaired');
    expect(notices()).not.toContain('unlockRepairedEvicted');
  }, 30_000);

  it('says, beside it, that previews and icons were removed when the repair made its room', async () => {
    // The repair that made its room is said by whichever unlock takes its notice: here the next.
    await openPopup({ ...torn, 'vm.repairNotice': { missing: false, evicted: true } });
    unlock();
    await vi.waitFor(() => {
      expect(document.querySelector('.vm-vault')).not.toBe(null);
    });
    await settle();
    expect(notices()).toEqual(expect.arrayContaining(['unlockRepaired', 'unlockRepairedEvicted']));
    const said = notices();
    expect(said.indexOf('unlockRepairedEvicted')).toBe(said.indexOf('unlockRepaired') + 1);

    // Said once: the next unlock says neither.
    await mock.sendMessage({ type: 'LOCK' });
    await vi.waitFor(() => {
      expect(document.querySelector('form input[type="password"]')).not.toBe(null);
    });
    unlock();
    await vi.waitFor(() => {
      expect(document.querySelector('.vm-vault')).not.toBe(null);
    });
    await settle();
    expect(notices()).not.toContain('unlockRepaired');
    expect(notices()).not.toContain('unlockRepairedEvicted');
  }, 30_000);

  it('says items may be missing when a listed bucket was not there to repair', async () => {
    const header = torn['vm.meta'] as VaultHeader;
    const listed = `vm.buckets.${String(header.buckets.find((meta) => meta.parts > 0)!.i)}`;
    const missing = Object.fromEntries(Object.entries(torn).filter(([key]) => key !== listed));
    await openPopup(missing);
    unlock();
    await vi.waitFor(() => {
      expect(document.querySelector('.vm-vault')).not.toBe(null);
    });
    await settle();
    expect(notices()).toContain('unlockRepairedMissing');
  }, 30_000);

  it('does not say it again after the vault locks and opens again', async () => {
    await openPopup(torn);
    unlock();
    await vi.waitFor(() => {
      expect(notices()).toContain('unlockRepaired');
    });
    await mock.sendMessage({ type: 'LOCK' });
    await vi.waitFor(() => {
      expect(document.querySelector('form input[type="password"]')).not.toBe(null);
    });
    unlock();
    await vi.waitFor(() => {
      expect(document.querySelector('.vm-vault')).not.toBe(null);
    });
    await settle();
    expect(notices()).not.toContain('unlockRepaired');
  }, 30_000);
});

describe('when the vault cannot be repaired', () => {
  it('says so on the unlock form, and stays there', async () => {
    const header = torn['vm.meta'] as VaultHeader;
    const listed = `vm.buckets.${String(header.buckets.find((meta) => meta.parts > 0)!.i)}`;
    const damaged = structuredClone(torn);
    damaged[listed] = (damaged[listed] as string).slice(0, -8);
    await openPopup(damaged);
    unlock();
    await vi.waitFor(() => {
      expect(errorShown()).toBe('errorVaultDamaged');
    });
    expect(document.querySelector('.vm-vault')).toBe(null);
  }, 30_000);
});
