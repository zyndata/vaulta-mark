/**
 * The add pipeline: what VaultaMark will and will not store, and what it does to a URL on the way
 * in (ARCHITECTURE §3.5, PLAN Phase 5).
 *
 * The scheme table is the part that matters most. Everything it lets through is something a user
 * will later click in the popup and expect to open in an incognito window; everything that gets
 * past it and cannot be reopened is a dead entry the user only finds out about later.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  MAX_URL_LENGTH,
  NoActiveTabError,
  activeTab,
  addActiveTab,
  addUrl,
  allowedUrl,
  findDuplicate,
  summarize,
  titleFor,
  vaultableUrl,
} from '../../../src/background/add.js';
import { VaultRepository } from '../../../src/storage/repo.js';
import { UnsupportedUrlError } from '../../../src/vault/errors.js';
import { withoutTrackingParams } from '../../../src/vault/model.js';
import { isBookmark, type Bookmark } from '../../../src/vault/types.js';
import { installChromeMock, uninstallChromeMock, type ChromeMock } from '../../mocks/chrome.js';

const PASSWORD = 'a reasonably long master password';

let mock: ChromeMock;

async function unlockedVault(): Promise<VaultRepository> {
  const repo = new VaultRepository({ coalesceMs: 0 });
  await repo.create(PASSWORD);
  return repo;
}

beforeEach(() => {
  mock = installChromeMock();
});

afterEach(() => {
  uninstallChromeMock();
});

describe('vaultableUrl', () => {
  it('keeps the query and the fragment — people bookmark anchors', () => {
    expect(vaultableUrl('https://example.com/docs?page=3#install')).toBe(
      'https://example.com/docs?page=3#install',
    );
  });

  it('lowercases the scheme and host and drops the default port', () => {
    expect(vaultableUrl('HTTPS://Example.COM:443/Path')).toBe('https://example.com/Path');
  });

  it('adds the trailing slash a bare origin has, because that is what the URL is', () => {
    expect(vaultableUrl('https://example.com')).toBe('https://example.com/');
  });

  it('trims whatever whitespace the tab or the clipboard brought along', () => {
    expect(vaultableUrl('  https://example.com/x  ')).toBe('https://example.com/x');
  });

  it.each([
    ['chrome://extensions/', 'internal-page'],
    ['chrome-extension://abcdef/popup.html', 'internal-page'],
    ['about:blank', 'internal-page'],
    ['devtools://devtools/bundled/inspector.html', 'internal-page'],
    ['view-source:https://example.com/', 'internal-page'],
    ['file:///C:/Users/someone/notes.txt', 'local-file'],
    ['javascript:alert(1)', 'unsupported-scheme'],
    ['data:text/html,<h1>hi</h1>', 'unsupported-scheme'],
    ['blob:https://example.com/1234', 'unsupported-scheme'],
    ['mailto:someone@example.com', 'unsupported-scheme'],
    ['not a url at all', 'unsupported-scheme'],
    ['', 'unsupported-scheme'],
  ])('refuses %s with reason %s', (url, reason) => {
    expect(() => vaultableUrl(url)).toThrow(UnsupportedUrlError);
    try {
      vaultableUrl(url);
    } catch (error) {
      expect((error as UnsupportedUrlError).reason).toBe(reason);
    }
  });

  it('leaves tracking parameters alone by default (§3.5)', () => {
    const url = 'https://example.com/a?utm_source=news&id=7';
    expect(vaultableUrl(url)).toBe(url);
  });

  it('strips them when the setting is on, and keeps everything else', () => {
    expect(
      vaultableUrl('https://example.com/a?utm_source=news&id=7&fbclid=abc', {
        stripTrackingParams: true,
      }),
    ).toBe('https://example.com/a?id=7');
  });

  it('drops the "?" with the last tracking parameter rather than leaving a bare one', () => {
    expect(
      vaultableUrl('https://example.com/a?utm_source=news', { stripTrackingParams: true }),
    ).toBe('https://example.com/a');
  });
});

/**
 * How long an address may be (ARCHITECTURE §3.5).
 *
 * A URL cannot be shortened the way a title can — any part of it may be the part that matters — so
 * an over-long one is refused rather than cut. The length that counts is the one that would be
 * stored, which is after normalization: `URL` percent-encodes, so a short string can make a long
 * address, and the tracking strip can bring a long one back under.
 */
describe('vaultableUrl and the length of an address', () => {
  /** An address of exactly `length` characters once stored. */
  function addressOf(length: number): string {
    const head = 'https://example.com/';
    return head + 'a'.repeat(length - head.length);
  }

  function reasonFor(run: () => unknown): string | null {
    try {
      run();
      return null;
    } catch (error) {
      expect(error).toBeInstanceOf(UnsupportedUrlError);
      return (error as UnsupportedUrlError).reason;
    }
  }

  it('is held to a limit of 2,048 characters', () => {
    expect(MAX_URL_LENGTH).toBe(2_048);
  });

  const TABLE: readonly (readonly [string, string, string | null])[] = [
    ['an address at the limit', addressOf(2_048), null],
    ['one character over it', addressOf(2_049), 'too-long'],
    ['an address a page made 150,000 characters long', addressOf(150_000), 'too-long'],
    ['whitespace around an address at the limit, which is trimmed first', `  ${addressOf(2_048)}\n`, null],
    // 700 characters typed, 4,220 stored: every `é` is two percent-encoded bytes.
    ['a short string that percent-encoding makes long', `https://example.com/${'é'.repeat(700)}`, 'too-long'],
    ['a long query', `https://example.com/search?q=${'a'.repeat(2_100)}`, 'too-long'],
    ['a long fragment', `https://example.com/#${'a'.repeat(2_100)}`, 'too-long'],
    // The scheme is the first thing refused: a 5 KB `javascript:` URL is not "too long".
    ['an over-long address with a refused scheme', `javascript:${'a'.repeat(3_000)}`, 'unsupported-scheme'],
  ];

  for (const [what, url, reason] of TABLE) {
    it(`${reason === null ? 'accepts' : 'refuses'} ${what}`, () => {
      expect(reasonFor(() => vaultableUrl(url))).toBe(reason);
    });
  }

  it('measures after the tracking strip, which may bring an address back under', () => {
    const url = `${addressOf(2_000)}?utm_source=${'n'.repeat(100)}`;
    expect(reasonFor(() => vaultableUrl(url))).toBe('too-long');
    expect(vaultableUrl(url, { stripTrackingParams: true })).toBe(addressOf(2_000));
  });

  it('lets an edit keep, or shorten, an address that was already longer', () => {
    // Saved before the limit, restored from a backup, or synced from a computer without it: the
    // bookmark has to stay editable, and its address may only get shorter.
    const stored = addressOf(3_000);
    expect(vaultableUrl(stored, { replacing: stored })).toBe(stored);
    expect(vaultableUrl(addressOf(2_500), { replacing: stored })).toBe(addressOf(2_500));
    expect(reasonFor(() => vaultableUrl(addressOf(3_001), { replacing: stored }))).toBe('too-long');
    // A stored address under the limit grants nothing: the limit is the floor of what is allowed.
    expect(reasonFor(() => vaultableUrl(addressOf(2_049), { replacing: addressOf(100) }))).toBe('too-long');
  });

  it('is not measured by allowedUrl, which refuses the same schemes', () => {
    // What "is this page saved?" asks with: it stores nothing, so it has nothing to measure.
    expect(allowedUrl(addressOf(3_000))).toBe(addressOf(3_000));
    expect(reasonFor(() => allowedUrl(`javascript:${'a'.repeat(3_000)}`))).toBe('unsupported-scheme');
    expect(reasonFor(() => allowedUrl('chrome://settings'))).toBe('internal-page');
  });

  it('lets an add find a page that is already saved, at any length, before refusing it', async () => {
    const repo = await unlockedVault();
    const [item] = await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: addressOf(3_000), title: 'Long' } },
    ]);
    await expect(addUrl(repo, { url: addressOf(3_000) })).resolves.toMatchObject({
      status: 'duplicate',
      item: { id: item!.id },
    });
    await expect(addUrl(repo, { url: addressOf(3_001) })).rejects.toMatchObject({ reason: 'too-long' });
  });
});

describe('withoutTrackingParams', () => {
  it('touches nothing that is not a campaign parameter', () => {
    const url = 'https://example.com/search?q=utm_source&page=2';
    expect(withoutTrackingParams(url)).toBe(url);
  });

  /**
   * The parameters on the list go, and every other character of the query stays as it was written
   * (§3.5). Re-encoding the rest, as `URLSearchParams` does on any delete, made an address longer —
   * `:` is `%3A` to it — and could change what a server reads: a forum that splits on `;` lost
   * `u=7` to `u%3D7`. Addresses come from pages, so the table is of what a page can write.
   */
  const TABLE: readonly (readonly [string, string, string])[] = [
    [
      'characters form-encoding escapes',
      'https://g.example.com/d?var-host=a.b:9100&path=/x/y,z&utm_source=m',
      'https://g.example.com/d?var-host=a.b:9100&path=/x/y,z',
    ],
    ['a parameter with no value', 'https://example.com/w?edit&utm_source=m', 'https://example.com/w?edit'],
    [
      "a forum's semicolons",
      'https://forum.example.org/index.php?action=profile;u=7&fbclid=x',
      'https://forum.example.org/index.php?action=profile;u=7',
    ],
    ['a space as %20 and as +', 'https://example.com/s?q=a%20b+c&gclid=1', 'https://example.com/s?q=a%20b+c'],
    ['an escape that is not one', 'https://example.com/s?q=100%&utm_medium=x', 'https://example.com/s?q=100%'],
    ['bytes in a legacy encoding', 'https://example.com/szukaj.php?q=%B1&utm_source=x', 'https://example.com/szukaj.php?q=%B1'],
    ['an empty pair', 'https://example.com/a?id=7&&utm_source=x', 'https://example.com/a?id=7&'],
    ['a query that starts with a second "?"', 'https://example.com/a??id=7&utm_source=x', 'https://example.com/a??id=7'],
    ['nothing to remove', 'https://g.example.com/d?from=now-1h:x&to=now', 'https://g.example.com/d?from=now-1h:x&to=now'],
    ['a name it escapes, which is still the name', 'https://example.com/a?utm%5Fsource=x&id=7', 'https://example.com/a?id=7'],
    ['a tracking name with no value', 'https://example.com/a?utm_source&id=7', 'https://example.com/a?id=7'],
    ['one given twice', 'https://example.com/a?utm_source=a&id=1&utm_source=b', 'https://example.com/a?id=1'],
    ['a tracking name in capitals, which is not on the list', 'https://example.com/a?UTM_SOURCE=x', 'https://example.com/a?UTM_SOURCE=x'],
    ['an = in the value of one', 'https://example.com/a?id=7&utm_content=a=b', 'https://example.com/a?id=7'],
    ['the last one, and the "?" with it', 'https://example.com/a?utm_source=x#top', 'https://example.com/a#top'],
    ['a bare "?"', 'https://example.com/a?', 'https://example.com/a'],
    ['no query at all', 'https://example.com/a#x?utm_source=y', 'https://example.com/a#x?utm_source=y'],
  ];

  for (const [what, input, expected] of TABLE) {
    it(`handles ${what}`, () => {
      expect(withoutTrackingParams(input)).toBe(expected);
    });
  }

  it('never makes an address longer', () => {
    for (const [, input] of TABLE) {
      expect(withoutTrackingParams(input).length).toBeLessThanOrEqual(new URL(input).href.length);
    }
  });
});

describe('titleFor', () => {
  it('prefers the page title, trimmed', () => {
    expect(titleFor('https://example.com/', '  Example Domain  ')).toBe('Example Domain');
  });

  it('falls back to the host, not the whole URL — a row is 20 rem wide', () => {
    expect(titleFor('https://example.com/a/b/c?d=e', undefined)).toBe('example.com');
    expect(titleFor('https://example.com/a', '   ')).toBe('example.com');
  });
});

describe('findDuplicate', () => {
  const bookmark = (id: string, url: string): Bookmark => ({
    id,
    parentId: 'root',
    type: 'bookmark',
    title: id,
    url,
    createdAt: 0,
    updatedAt: 0,
    order: 'a0',
    rev: 1,
  });

  it('matches the same page across a fragment and a reordered query', () => {
    const items = [bookmark('one', 'https://example.com/a?b=1&a=2')];
    expect(findDuplicate(items, 'https://example.com/a?a=2&b=1#section')?.id).toBe('one');
  });

  it('does not match a different path', () => {
    expect(findDuplicate([bookmark('one', 'https://example.com/a')], 'https://example.com/b')).toBe(
      undefined,
    );
  });

  it('does not match another route of a web app, and matches its own', () => {
    const items = [bookmark('inbox', 'https://app.example/#/inbox'), bookmark('root', 'https://app.example/')];
    expect(findDuplicate(items, 'https://app.example/#/settings')).toBe(undefined);
    expect(findDuplicate(items, 'https://app.example/#!/inbox')).toBe(undefined);
    expect(findDuplicate(items, 'https://app.example/?b=1#/inbox')).toBe(undefined);
    expect(findDuplicate(items, 'https://app.example#/inbox')?.id).toBe('inbox');
    // An empty route is the app's root.
    expect(findDuplicate(items, 'https://app.example/#/')?.id).toBe('root');
    expect(findDuplicate(items, 'https://app.example/#!')?.id).toBe('root');
  });

  it('ignores tombstones — a deleted bookmark is not "already vaulted"', () => {
    const deleted = { ...bookmark('one', 'https://example.com/a'), deleted: true as const };
    expect(findDuplicate([deleted], 'https://example.com/a')).toBe(undefined);
  });
});

describe('addUrl', () => {
  it('adds a bookmark and writes it through immediately', async () => {
    const repo = await unlockedVault();
    const result = await addUrl(repo, { url: 'https://example.com/x', title: 'Example' });

    expect(result.status).toBe('added');
    expect(result.item.title).toBe('Example');
    expect(result.item.url).toBe('https://example.com/x');
    // The service worker can be torn down 300 ms from now; an add the user watched succeed has to
    // have reached storage before this resolved.
    expect(repo.dirtyBuckets().size).toBe(0);
    expect(Object.keys(mock.storage.local.snapshot()).some((key) => key.startsWith('vm.buckets.')))
      .toBe(true);
  });

  it('answers with the existing item instead of adding a second one', async () => {
    const repo = await unlockedVault();
    const first = await addUrl(repo, { url: 'https://example.com/x', title: 'Example' });
    const second = await addUrl(repo, { url: 'https://example.com/x?#anchor', title: 'Again' });

    expect(second.status).toBe('duplicate');
    expect(second.item.id).toBe(first.item.id);
    expect(repo.getAll().filter(isBookmark)).toHaveLength(1);
  });

  it('refuses a browser page without touching the vault', async () => {
    const repo = await unlockedVault();
    await expect(addUrl(repo, { url: 'chrome://settings' })).rejects.toThrow(UnsupportedUrlError);
    expect(repo.getAll()).toHaveLength(0);
  });

  it('refuses an address a page made too long, without touching the vault', async () => {
    const repo = await unlockedVault();
    const url = `https://example.com/x?q=${'a'.repeat(150_000)}`;
    await expect(addUrl(repo, { url, title: 'Link' })).rejects.toMatchObject({ reason: 'too-long' });
    expect(repo.getAll()).toHaveLength(0);
    expect(repo.dirtyBuckets().size).toBe(0);
  });
});

describe('activeTab', () => {
  it('reads the active tab', async () => {
    mock.openTabs.push({ id: 1, url: 'https://example.com/', title: 'Example', active: true });
    mock.openTabs.push({ id: 2, url: 'https://other.example/', active: false });
    // The id rides along so the preview capture can go back to this tab and no other.
    expect(await activeTab()).toEqual({ id: 1, url: 'https://example.com/', title: 'Example' });
  });

  it('throws when there is no tab at all', async () => {
    await expect(activeTab()).rejects.toThrow(NoActiveTabError);
  });

  it('throws when activeTab did not grant the URL — Chrome reports it as absent', async () => {
    mock.openTabs.push({ id: 1, title: 'Something', active: true });
    await expect(activeTab()).rejects.toThrow(NoActiveTabError);
  });
});

describe('addActiveTab', () => {
  it('vaults whatever the active tab is showing', async () => {
    const repo = await unlockedVault();
    mock.openTabs.push({ id: 1, url: 'https://example.com/read', title: 'Read me', active: true });

    const result = await addActiveTab(repo);
    expect(result.status).toBe('added');
    expect(repo.getAll().filter(isBookmark).map((item) => item.url)).toEqual([
      'https://example.com/read',
    ]);
  });
});

describe('summarize', () => {
  /*
   * A closed list, checked by name. `hasPreview` is on it and the words behind it are not: the popup
   * draws an eye from a boolean and asks `GET_THUMB` for the card only when one is opened — the same
   * split as `ListRow.hasNote`. Anything else appearing here should fail this test and be argued for
   * rather than noticed later.
   */
  it('carries no note, tags, OG text or thumbnail onto the wire', async () => {
    const repo = await unlockedVault();
    const [added] = await repo.apply([
      {
        kind: 'add',
        input: {
          type: 'bookmark',
          url: 'https://example.com/',
          title: 'Example',
          tags: ['private'],
          note: 'a secret note',
        },
      },
    ]);
    expect(added !== undefined && isBookmark(added)).toBe(true);

    expect(Object.keys(summarize(added as Bookmark)).sort()).toEqual([
      'createdAt',
      'hasPreview',
      'id',
      'title',
      'url',
    ]);
  });

  it('reports a preview from the page’s words alone, not only from a picture', async () => {
    const repo = await unlockedVault();
    const [plain] = await repo.apply([
      { kind: 'add', input: { type: 'bookmark', url: 'https://example.com/a', title: 'A' } },
    ]);
    expect(summarize(plain as Bookmark).hasPreview).toBe(false);

    const [worded] = await repo.apply([
      { kind: 'update', id: (plain as Bookmark).id, patch: { og: { title: 'What the page says' } } },
    ]);
    expect(summarize(worded as Bookmark).hasPreview).toBe(true);
  });
});
