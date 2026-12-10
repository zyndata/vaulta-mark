/**
 * Is this history entry *this bookmark's page*? (ARCHITECTURE §12.6)
 *
 * Both sides lose their tracking parameters — the same list the add-time strip uses — and what is
 * left is compared exactly. Both halves of that are asserted here rather than left to be re-derived
 * from the source:
 *
 * - **The strip is undone on the comparison, not guessed at.** `stripTrackingParams` is on by
 *   default, so the vault routinely holds a shorter address than the browser visited — and that is
 *   as true of `product.php?id=5` as of `/post`.
 * - **Any other parameter is part of the page.** `watch?v=a` and `watch?v=b` are two videos, and
 *   `index.php` and `index.php?topic=101` are two pages of a forum. A rule that let a bookmark with
 *   no query stand for every query on its path offered to forget one page and deleted the others.
 *
 * Everything here is decided *before* a `deleteUrl`, so a wrong answer in the widening direction is
 * somebody's browsing history. The hostile-input table at the bottom is there for the same reason
 * the one in `domain.test.ts` is.
 */

import { describe, expect, it } from 'vitest';

import { isSamePage, pageIndex, pageKeyOf } from '../../../src/history/match.js';
import { duplicateKeyOf, isTrackingParam } from '../../../src/vault/model.js';

/** The pairwise rule with the list the product hands it. */
function same(item: string, entry: string): boolean {
  return isSamePage(item, entry, isTrackingParam);
}

describe('the same page in two spellings', () => {
  const SAME: readonly (readonly [string, string, string])[] = [
    ['identical', 'https://example.com/a', 'https://example.com/a'],
    ['a fragment', 'https://example.com/a', 'https://example.com/a#section'],
    ['a trailing slash', 'https://example.com/a', 'https://example.com/a/'],
    ['a trailing slash on the bookmark', 'https://example.com/a/', 'https://example.com/a'],
    ['the host in capitals', 'https://example.com/a', 'https://EXAMPLE.com/a'],
    ['tracking parameters the vault stripped', 'https://example.com/a', 'https://example.com/a?utm_source=x'],
    ['several of them', 'https://example.com/a', 'https://example.com/a?utm_source=x&fbclid=y'],
    // The case a rule that only widened query-less bookmarks could never see: the page *is* named
    // by its query, and the visit carried a campaign parameter beside it.
    [
      'tracking parameters beside the query that names the page',
      'https://shop.example.com/product.php?id=5',
      'https://shop.example.com/product.php?id=5&utm_source=newsletter',
    ],
    [
      'tracking parameters in the middle of that query',
      'https://shop.example.com/product.php?id=5&size=m',
      'https://shop.example.com/product.php?gclid=abc&size=m&id=5',
    ],
    // `stripTrackingParams` off: the bookmark keeps them, and the visit may not have had them.
    ['tracking parameters the vault kept', 'https://example.com/a?utm_source=x', 'https://example.com/a'],
    ['different tracking parameters on each side', 'https://example.com/a?utm_source=x', 'https://example.com/a?fbclid=y'],
    ['the same query in another order', 'https://example.com/a?b=2&c=3', 'https://example.com/a?c=3&b=2'],
    ['the root path', 'https://example.com', 'https://example.com/'],
    ['a port that is stated', 'https://example.com:443/a', 'https://example.com/a'],
    // An empty route is no fragment, as it is to the duplicate key: the app itself.
    ['an empty route', 'https://app.example.com/', 'https://app.example.com/#/'],
    ['an empty hashbang', 'https://app.example.com/', 'https://app.example.com/#!'],
    ['an empty hashbang route', 'https://app.example.com/', 'https://app.example.com/#!/'],
    ['tracking parameters in front of a route', 'https://app.example.com/#/inbox', 'https://app.example.com/?utm_source=mail#/inbox'],
    ['a route the parser escapes', 'https://app.example.com/#/a b', 'https://app.example.com/#/a%20b'],
  ];

  for (const [what, item, entry] of SAME) {
    it(`matches across ${what}`, () => {
      expect(same(item, entry)).toBe(true);
    });
  }
});

describe('two different pages', () => {
  const DIFFERENT: readonly (readonly [string, string, string])[] = [
    ['a different path', 'https://example.com/a', 'https://example.com/b'],
    ['a path that starts the same', 'https://example.com/a', 'https://example.com/a-archive'],
    ['a deeper path', 'https://example.com/a', 'https://example.com/a/b'],
    ['a different host', 'https://example.com/a', 'https://other.com/a'],
    ['a subdomain', 'https://example.com/a', 'https://www.example.com/a'],
    ['a different scheme', 'https://example.com/a', 'http://example.com/a'],
    ['a different port', 'https://example.com:8443/a', 'https://example.com/a'],
    // The one that matters: the query *is* the page here, so no tracking rule may apply to it.
    ['a different query', 'https://www.youtube.com/watch?v=a', 'https://www.youtube.com/watch?v=b'],
    ['a missing query', 'https://www.youtube.com/watch?v=a', 'https://www.youtube.com/watch'],
    ['an extra parameter on a bookmark that has one', 'https://example.com/a?b=2', 'https://example.com/a?b=2&c=3'],
    // And the same thing from the bookmark's side: a bookmark with no query is one page, not every
    // page its path routes to.
    ['a query on a page the bookmark names without one', 'https://forum.example.org/index.php', 'https://forum.example.org/index.php?topic=101'],
    ['a search on a site whose front page is the bookmark', 'https://example.com/', 'https://example.com/?q=private+matter'],
    ['a second parameter routing the same script', 'https://forum.example.org/index.php', 'https://forum.example.org/index.php?action=profile;u=7'],
    // The trade-off §12.6 accepts: a decoration nobody listed is a parameter like any other.
    ['a decoration that is not on the tracking list', 'https://example.com/a', 'https://example.com/a?ref=x'],
    // A route names a page of a single-page app (§3.5.1), and the vault holds two of them as two
    // bookmarks: forgetting one under its title may not delete the other's visits.
    ['two routes of one web app', 'https://app.example.com/#/inbox', 'https://app.example.com/#/settings'],
    ['two hashbang routes', 'https://app.example.com/#!/inbox', 'https://app.example.com/#!/settings'],
    ['a route and the app it belongs to', 'https://app.example.com/#/inbox', 'https://app.example.com/'],
    ['a route in other letters', 'https://app.example.com/#/inbox', 'https://app.example.com/#/Inbox'],
    // Kept as written, as the duplicate key keeps it: missing a visit is the recoverable direction.
    ['a route with a query of its own', 'https://app.example.com/#/inbox', 'https://app.example.com/#/inbox?utm_source=mail'],
  ];

  for (const [what, item, entry] of DIFFERENT) {
    it(`refuses ${what}`, () => {
      expect(same(item, entry)).toBe(false);
    });
  }

  it('compares the same way from either side', () => {
    // The bookmark is no longer the side that widens: both lose the same parameters and what is left
    // has to be equal, so swapping the two arguments cannot change the answer.
    const pairs = [
      ['https://example.com/a', 'https://example.com/a?utm_source=x'],
      ['https://example.com/a', 'https://example.com/a?topic=1'],
      ['https://www.youtube.com/watch?v=a', 'https://www.youtube.com/watch?v=a&fbclid=y'],
    ] as const;
    for (const [a, b] of pairs) expect(same(a, b)).toBe(same(b, a));
  });
});

describe('hostile and malformed input', () => {
  const NOT_URLS = ['', 'not a url', 'javascript:alert(1)//https://example.com/a', '://example.com'];

  for (const value of NOT_URLS) {
    it(`answers false rather than throwing for ${JSON.stringify(value)}`, () => {
      expect(same(value, 'https://example.com/a')).toBe(false);
      expect(same('https://example.com/a', value)).toBe(false);
    });
  }

  it('has no key for something that is not a URL', () => {
    expect(pageKeyOf('not a url', isTrackingParam)).toBeNull();
  });

  it('does not let a fragment smuggle a different page in', () => {
    expect(same('https://example.com/a', 'https://example.com/b#/a')).toBe(false);
  });

  const SMUGGLED: readonly (readonly [string, string, string])[] = [
    // Decoded naively, `x=1%26y=2` is the pair `x` = `1&y=2`, and joined back with `&` it reads as
    // the two pairs of the other address.
    ['an encoded ampersand', 'https://example.com/a?x=1&y=2', 'https://example.com/a?x=1%26y=2'],
    ['an encoded equals sign', 'https://example.com/a?x=1', 'https://example.com/a?x%3D1'],
    // A tracking parameter's *name* as a value is a value, and it names something.
    ['a tracking name used as a value', 'https://example.com/a', 'https://example.com/a?ref=utm_source'],
    // The strip is case-sensitive, so this comparison is too: what the vault did not strip at add
    // time is not taken off here either.
    ['a tracking name in capitals', 'https://example.com/a', 'https://example.com/a?UTM_SOURCE=x'],
  ];

  for (const [what, item, entry] of SMUGGLED) {
    it(`does not take ${what} for the same page`, () => {
      expect(same(item, entry)).toBe(false);
    });
  }

  /*
   * A query is bytes, and not every site encodes them in UTF-8: an older Polish site in ISO-8859-2
   * or windows-1250 writes `ą` as `%B1` and `ę` as `%EA`. Decoded as UTF-8 both are U+FFFD, so a
   * comparison of decoded text called two searches one page and deleted both from history.
   */
  const LEGACY: readonly (readonly [string, string, string])[] = [
    ['two searches in a single-byte encoding', 'https://example.pl/szukaj.php?q=%B1', 'https://example.pl/szukaj.php?q=%EA'],
    ['two product names in one', 'https://example.pl/produkt.php?id=%B3%F3d%BC', 'https://example.pl/produkt.php?id=%A1%E6d%A6'],
    ['one byte against its UTF-8 replacement', 'https://example.com/a?id=%FF', 'https://example.com/a?id=%EF%BF%BD'],
    ['a byte against a broken escape', 'https://example.com/a?id=%FF', 'https://example.com/a?id=%'],
    ['a legacy name', 'https://example.pl/a?%B1=1', 'https://example.pl/a?%EA=1'],
  ];

  for (const [what, item, entry] of LEGACY) {
    it(`tells apart ${what}`, () => {
      expect(same(item, entry)).toBe(false);
    });
  }
});

describe('the same bytes in two spellings', () => {
  const SAME_BYTES: readonly (readonly [string, string, string])[] = [
    ['a legacy byte in either case', 'https://example.pl/szukaj.php?q=%B1', 'https://example.pl/szukaj.php?q=%b1'],
    ['a legacy byte beside a tracking parameter', 'https://example.pl/szukaj.php?q=%B1', 'https://example.pl/szukaj.php?q=%B1&utm_source=x'],
    ['a colon written and escaped', 'https://g.example.com/d?var-host=a:9100', 'https://g.example.com/d?var-host=a%3A9100'],
    ['a space as + and as %20', 'https://example.com/s?q=a+b', 'https://example.com/s?q=a%20b'],
    ['a letter escaped for no reason', 'https://example.com/a?id=A', 'https://example.com/a?id=%41'],
    ['a name with no value and an empty one', 'https://example.com/w?edit', 'https://example.com/w?edit='],
    ['UTF-8 written and escaped', 'https://example.com/s?q=żółw', 'https://example.com/s?q=%C5%BC%C3%B3%C5%82w'],
    ['an escaped tracking name', 'https://example.com/a', 'https://example.com/a?utm%5Fsource=x'],
    ['an empty pair', 'https://example.com/a?id=7', 'https://example.com/a?id=7&&'],
  ];

  for (const [what, item, entry] of SAME_BYTES) {
    it(`matches ${what}`, () => {
      expect(same(item, entry)).toBe(true);
    });
  }

  it('keeps a plus that was escaped apart from a space', () => {
    expect(same('https://example.com/s?q=a%2Bb', 'https://example.com/s?q=a+b')).toBe(false);
  });
});

describe('the index over many entries', () => {
  it('answers exactly what the pairwise rule would', () => {
    const entries = [
      'https://example.com/a?utm_source=x',
      'https://www.youtube.com/watch?v=b',
      'https://shop.example.com/product.php?id=5&utm_medium=email',
      'https://forum.example.org/index.php?topic=101',
      'not a url',
    ];
    const index = pageIndex(entries, isTrackingParam);

    for (const item of [
      'https://example.com/a',
      'https://www.youtube.com/watch?v=a',
      'https://example.com/z',
      'https://shop.example.com/product.php?id=5',
      'https://forum.example.org/index.php',
    ]) {
      expect(index.has(item)).toBe(entries.some((entry) => same(item, entry)));
    }
  });

  it('finds a bookmark whose own query is present', () => {
    expect(
      pageIndex(['https://www.youtube.com/watch?v=b'], isTrackingParam).has('https://www.youtube.com/watch?v=b'),
    ).toBe(true);
  });

  it('finds a bookmark with a query whose visit carried tracking parameters', () => {
    const index = pageIndex(['https://shop.example.com/product.php?id=5&utm_source=newsletter'], isTrackingParam);
    expect(index.has('https://shop.example.com/product.php?id=5')).toBe(true);
  });

  it('does not let a bookmark with no query stand for every query on its path', () => {
    const index = pageIndex(
      ['https://forum.example.org/index.php?topic=101', 'https://forum.example.org/index.php?topic=202'],
      isTrackingParam,
    );
    expect(index.has('https://forum.example.org/index.php')).toBe(false);
  });

  it('is empty when there is nothing in it', () => {
    expect(pageIndex([], isTrackingParam).has('https://example.com/a')).toBe(false);
  });

  it('ignores entries it cannot parse rather than refusing the whole scan', () => {
    expect(pageIndex(['nonsense', 'https://example.com/a'], isTrackingParam).has('https://example.com/a')).toBe(true);
  });
});

describe('a route', () => {
  it('is part of the page here exactly when it is part of the page to the duplicate key', () => {
    // Two rules about one question — is the part after # a page of the app? — written in two
    // modules that may not import each other. They are held to one answer instead.
    const FRAGMENTS = [
      '', '#', '#top', '#inbox', '#label/Receipts', '#%2Finbox',
      '#/', '#!', '#!/', '#//', '#!//',
      '#/inbox', '#/Inbox', '#!/inbox', '#!inbox', '#/inbox?x=1', '#/a#b',
    ];
    for (const base of ['https://app.example.com/', 'https://app.example.com/mail/']) {
      for (const a of FRAGMENTS) {
        for (const b of FRAGMENTS) {
          const page = pageKeyOf(base + a, isTrackingParam) === pageKeyOf(base + b, isTrackingParam);
          const duplicate = duplicateKeyOf(base + a) === duplicateKeyOf(base + b);
          expect(page, `${base}${a} against ${base}${b}`).toBe(duplicate);
        }
      }
    }
  });

  it('is found by the index only where it was visited', () => {
    const index = pageIndex(['https://app.example.com/#/settings', 'https://app.example.com/'], isTrackingParam);
    expect(index.has('https://app.example.com/#/settings')).toBe(true);
    expect(index.has('https://app.example.com/#/inbox')).toBe(false);
  });
});

describe('the list it is handed', () => {
  it('is the one the add-time strip uses, and no other', () => {
    // The comparison undoes exactly what `withoutTrackingParams` did, so the two must agree on
    // every name — including one they both leave alone.
    for (const name of ['utm_source', 'fbclid', 'gclid', '_hsenc']) expect(isTrackingParam(name)).toBe(true);
    for (const name of ['ref', 'id', 'v', 'q', 'UTM_SOURCE']) expect(isTrackingParam(name)).toBe(false);
  });

  it('is what decides, rather than a list of its own', () => {
    const none = (): boolean => false;
    expect(isSamePage('https://example.com/a', 'https://example.com/a?utm_source=x', none)).toBe(false);
    expect(isSamePage('https://example.com/a', 'https://example.com/a?ref=x', (name) => name === 'ref')).toBe(true);
  });
});
