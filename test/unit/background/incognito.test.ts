/**
 * Opening a vaulted link (ARCHITECTURE §9).
 *
 * The assertion that carries the product is the negative one: with "Allow in Incognito" off, and
 * without the user explicitly choosing the fallback, **no window opens at all**. A regression there
 * would not fail loudly — it would quietly start putting vaulted URLs into the user's history,
 * which is the one thing this extension exists to prevent.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  HISTORY_QUEUE_KEY,
  clearHistoryQueue,
  extensionSettingsUrl,
  forgetIncognitoAccess,
  isAllowedIncognitoAccess,
  openVaulted,
  queueHistoryCleanup,
  readHistoryQueue,
  readSealedQueue,
} from '../../../src/background/incognito.js';
import { toBase64Url, type Bytes } from '../../../src/crypto/codec.js';
import { generateDek, subkey } from '../../../src/crypto/keys.js';
import { openJson, sealJson } from '../../../src/storage/codec.js';
import type { VaultCipher } from '../../../src/storage/repo.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

const URL = 'https://example.com/private';

let mock: ChromeMock;

beforeEach(() => {
  mock = installChromeMock();
  forgetIncognitoAccess();
});

afterEach(() => {
  uninstallChromeMock();
});

describe('openVaulted, with incognito access', () => {
  beforeEach(() => {
    mock.incognitoAccess = true;
  });

  it('opens an incognito window', async () => {
    expect(await openVaulted(URL)).toBe('incognito');
    expect(mock.createdWindows).toEqual([{ incognito: true, url: URL, focused: true }]);
  });

  it('reuses an open incognito window when the setting is on', async () => {
    mock.openWindows.push({ id: 7, incognito: true, type: 'normal' });

    expect(await openVaulted(URL, { reuseWindow: true })).toBe('incognito');
    expect(mock.createdWindows).toEqual([]);
    expect(mock.createdTabs).toEqual([{ windowId: 7, url: URL, active: true }]);
  });

  it('opens a window when reuse is on but there is no incognito window to reuse', async () => {
    mock.openWindows.push({ id: 7, incognito: false, type: 'normal' });

    expect(await openVaulted(URL, { reuseWindow: true })).toBe('incognito');
    expect(mock.createdWindows).toEqual([{ incognito: true, url: URL, focused: true }]);
    expect(mock.createdTabs).toEqual([]);
  });

  it('opens a window of its own when reuse is off, even with one already open', async () => {
    mock.openWindows.push({ id: 7, incognito: true, type: 'normal' });

    expect(await openVaulted(URL, { reuseWindow: false })).toBe('incognito');
    expect(mock.createdWindows).toHaveLength(1);
    expect(mock.createdTabs).toEqual([]);
  });

  it('opens maximised when the window it was opened from is maximised', async () => {
    mock.openWindows.push({ id: 3, incognito: false, type: 'normal', state: 'maximized' });
    mock.triggerFocusChanged(3);

    expect(await openVaulted(URL)).toBe('incognito');
    // A state alone: Chrome refuses one combined with bounds.
    expect(mock.createdWindows).toEqual([
      { incognito: true, url: URL, focused: true, state: 'maximized' },
    ]);
  });

  it('keeps a full-screen source full screen', async () => {
    mock.openWindows.push({ id: 3, incognito: false, type: 'normal', state: 'fullscreen' });
    mock.triggerFocusChanged(3);

    await openVaulted(URL);
    expect(mock.createdWindows[0]?.state).toBe('fullscreen');
  });

  it('copies the bounds of a source in the normal state', async () => {
    mock.openWindows.push({
      id: 3,
      incognito: false,
      type: 'normal',
      state: 'normal',
      left: 40,
      top: 20,
      width: 1200,
      height: 800,
    });
    mock.triggerFocusChanged(3);

    await openVaulted(URL);
    expect(mock.createdWindows).toEqual([
      { incognito: true, url: URL, focused: true, left: 40, top: 20, width: 1200, height: 800 },
    ]);
  });

  it('takes the last-focused normal window, not a popup-type one', async () => {
    mock.openWindows.push({ id: 3, incognito: false, type: 'normal', state: 'maximized' });
    mock.openWindows.push({ id: 4, incognito: false, type: 'popup', state: 'normal', width: 300 });
    mock.triggerFocusChanged(3);

    await openVaulted(URL);
    expect(mock.createdWindows[0]?.state).toBe('maximized');
  });

  it("uses Chrome's default for a minimised source", async () => {
    mock.openWindows.push({ id: 3, incognito: false, type: 'normal', state: 'minimized' });
    mock.triggerFocusChanged(3);

    await openVaulted(URL);
    expect(mock.createdWindows).toEqual([{ incognito: true, url: URL, focused: true }]);
  });

  it('leaves a reused window the shape it has', async () => {
    mock.openWindows.push({ id: 3, incognito: false, type: 'normal', state: 'maximized' });
    mock.openWindows.push({ id: 7, incognito: true, type: 'normal', state: 'normal' });
    mock.triggerFocusChanged(3);
    const update = vi.spyOn(mock.chrome.windows, 'update');

    await openVaulted(URL, { reuseWindow: true });
    expect(update).toHaveBeenCalledWith(7, { focused: true });
  });

  it('survives the reused window vanishing between the lookup and the focus call', async () => {
    mock.openWindows.push({ id: 7, incognito: true, type: 'normal' });
    vi.spyOn(mock.chrome.windows, 'update').mockRejectedValue(new Error('No window with id 7'));

    expect(await openVaulted(URL, { reuseWindow: true })).toBe('incognito');
    expect(mock.createdTabs).toHaveLength(1);
  });
});

describe('openVaulted, without incognito access', () => {
  it('opens nothing and asks for the guided prompt', async () => {
    expect(await openVaulted(URL)).toBe('needs-incognito-access');
    expect(mock.createdWindows).toEqual([]);
    expect(mock.createdTabs).toEqual([]);
  });

  it('opens a normal window only when the caller passes force', async () => {
    expect(await openVaulted(URL, { force: true })).toBe('normal');
    expect(mock.createdWindows).toEqual([{ url: URL, focused: true }]);
    expect(mock.createdWindows[0]?.incognito).toBe(undefined);
  });

  it("gives the forced normal window the source window's shape too", async () => {
    mock.openWindows.push({ id: 3, incognito: false, type: 'normal', state: 'maximized' });
    mock.triggerFocusChanged(3);

    expect(await openVaulted(URL, { force: true })).toBe('normal');
    expect(mock.createdWindows).toEqual([{ url: URL, focused: true, state: 'maximized' }]);
  });

  it('does not fall back just because reuse is on', async () => {
    mock.openWindows.push({ id: 7, incognito: false, type: 'normal' });
    expect(await openVaulted(URL, { reuseWindow: true })).toBe('needs-incognito-access');
    expect(mock.createdTabs).toEqual([]);
  });
});

describe('isAllowedIncognitoAccess', () => {
  it('caches the answer for the worker\'s lifetime', async () => {
    const probe = vi.spyOn(mock.chrome.extension, 'isAllowedIncognitoAccess');

    expect(await isAllowedIncognitoAccess()).toBe(false);
    expect(await isAllowedIncognitoAccess()).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('re-reads on an explicit re-check — the Re-check button\'s path', async () => {
    expect(await isAllowedIncognitoAccess()).toBe(false);
    mock.incognitoAccess = true;

    expect(await isAllowedIncognitoAccess()).toBe(false);
    expect(await isAllowedIncognitoAccess(true)).toBe(true);
    // The re-check replaces the cached answer rather than bypassing it once.
    expect(await isAllowedIncognitoAccess()).toBe(true);
  });

  it('forgets the answer on request, so a lock does not hand it to the next session', async () => {
    expect(await isAllowedIncognitoAccess()).toBe(false);
    mock.incognitoAccess = true;
    forgetIncognitoAccess();
    expect(await isAllowedIncognitoAccess()).toBe(true);
  });
});

describe('extensionSettingsUrl', () => {
  it('names this extension, and is never something we could navigate to ourselves', () => {
    expect(extensionSettingsUrl()).toBe(`chrome://extensions/?id=${mock.chrome.runtime.id}`);
  });
});

describe('the history-cleanup queue', () => {
  let cipher: VaultCipher;
  /** The vault's data key, for a cipher built afresh as a worker after a restart builds one. */
  let dek: Bytes;

  beforeEach(async () => {
    dek = generateDek();
    cipher = await cipherOf(dek);
  });

  it('is in the clear only in storage.session, and sealed on disk (INV-6)', async () => {
    await queueHistoryCleanup('https://private.example/page?a=1', cipher, () => true);

    expect(await readHistoryQueue(cipher)).toEqual(['private.example']);
    expect(mock.storage.session.snapshot()[HISTORY_QUEUE_KEY]).toEqual(['private.example']);
    expect(mock.storage.local.snapshot()[HISTORY_QUEUE_KEY]).toEqual(expect.any(String));
    expect(JSON.stringify(mock.storage.local.snapshot())).not.toContain('private.example');
  });

  it('keeps the sealed copy when the session area goes, as on Chrome closing', async () => {
    await queueHistoryCleanup('https://private.example/page', cipher, () => true);
    await mock.chrome.storage.session.clear();

    expect(await readSealedQueue(await cipherOf(dek))).toEqual(['private.example']);
    expect(await readHistoryQueue(await cipherOf(dek))).toEqual(['private.example']);
  });

  it('collapses duplicates', async () => {
    await queueHistoryCleanup('https://a.example/one', cipher, () => true);
    await queueHistoryCleanup('https://a.example/two', cipher, () => true);
    await queueHistoryCleanup('https://b.example/', cipher, () => true);
    expect(await readHistoryQueue(cipher)).toEqual(['a.example', 'b.example']);
    expect(await readSealedQueue(cipher)).toEqual(['a.example', 'b.example']);
  });

  it('ignores a URL with no host to clean up', async () => {
    await queueHistoryCleanup('not a url', cipher, () => true);
    expect(await readHistoryQueue(cipher)).toEqual([]);
    expect(mock.storage.local.snapshot()).toEqual({});
  });

  it('queues the hostname without a port, which is what history URLs are matched by', async () => {
    // The cleanup takes each entry's registrable domain; with the port kept, "192.168.1.10:5000"
    // failed the IPv4 test and came out as "1.10:5000", which no history entry belongs to.
    await queueHistoryCleanup('http://192.168.1.10:5000/admin', cipher, () => true);
    await queueHistoryCleanup('https://dev.example:8443/', cipher, () => true);
    expect(await readHistoryQueue(cipher)).toEqual(['192.168.1.10', 'dev.example']);
  });

  it('writes nothing once the lock check says a lock has begun since the open started', async () => {
    await queueHistoryCleanup('https://private.example/page', cipher, () => false);
    expect(mock.storage.session.snapshot()).toEqual({});
    expect(mock.storage.local.snapshot()).toEqual({});
  });

  it('keeps the session copy when storage.local refuses the sealed one', async () => {
    vi.spyOn(chrome.storage.local, 'set').mockRejectedValue(new Error('QUOTA_BYTES quota exceeded'));
    await queueHistoryCleanup('https://private.example/page', cipher, () => true);
    expect(await readHistoryQueue(cipher)).toEqual(['private.example']);
  });

  it('forgets both copies', async () => {
    await queueHistoryCleanup('https://private.example/page', cipher, () => true);
    await clearHistoryQueue();
    expect(mock.storage.session.snapshot()).toEqual({});
    expect(mock.storage.local.snapshot()).toEqual({});
  });

  it('reads a corrupted session copy as an empty one', async () => {
    await mock.chrome.storage.session.set({ [HISTORY_QUEUE_KEY]: { nonsense: true } });
    expect(await readHistoryQueue(cipher)).toEqual([]);

    await mock.chrome.storage.session.set({ [HISTORY_QUEUE_KEY]: ['ok.example', 42] });
    expect(await readHistoryQueue(cipher)).toEqual(['ok.example']);
  });

  /*
   * The sealed copy is read back from disk, where anything able to write the profile directory can
   * put anything. Every row reads as no queue at all: never as an error, which on the lock path
   * would be a lock that cannot finish, and never as a host nobody queued here.
   */
  describe('read back from a stored value this vault did not seal as a queue', () => {
    const rows: readonly (readonly [string, () => Promise<unknown>])[] = [
      ['a number', () => Promise.resolve(42)],
      ['an object', () => Promise.resolve({ hosts: ['planted.example'] })],
      ['a list in the clear', () => Promise.resolve(['planted.example'])],
      ['an empty string', () => Promise.resolve('')],
      ['not base64url', () => Promise.resolve('*** not base64 ***')],
      ['a truncated seal', async () => (await sealedBy(cipher, ['planted.example'])).slice(0, 20)],
      [
        'the hosts sealed under another purpose',
        async () => toBase64Url(await cipher.seal('conflicts', '', ['planted.example'])),
      ],
      [
        'the hosts sealed under another vault’s key',
        async () => sealedBy(await cipherOf(generateDek()), ['planted.example']),
      ],
    ];

    it.each(rows)('%s', async (_name, stored) => {
      await mock.chrome.storage.local.set({ [HISTORY_QUEUE_KEY]: await stored() });
      expect(await readSealedQueue(cipher)).toEqual([]);
      expect(await readHistoryQueue(cipher)).toEqual([]);
    });

    it('keeps only the names from a list this vault sealed with other things in it', async () => {
      await mock.chrome.storage.local.set({
        [HISTORY_QUEUE_KEY]: await sealedBy(cipher, ['ok.example', 7, null, {}]),
      });
      expect(await readSealedQueue(cipher)).toEqual(['ok.example']);
    });
  });
});

/** A `VaultCipher` over a data key, built as `VaultRepository.cipher()` builds one. */
async function cipherOf(dek: Bytes): Promise<VaultCipher> {
  const key = await subkey(dek, 'items');
  return {
    seal: (purpose, id, value) => sealJson(key, purpose, id, value),
    open: (purpose, id, sealed) => openJson(key, purpose, id, sealed),
  };
}

async function sealedBy(by: VaultCipher, hosts: readonly unknown[]): Promise<string> {
  return toBase64Url(await by.seal('history', '', hosts));
}
