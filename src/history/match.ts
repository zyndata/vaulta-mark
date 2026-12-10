/**
 * Whether a history entry is *this bookmark's page* (ARCHITECTURE §12.6).
 *
 * The rest of history hygiene works at the granularity of a registrable domain, and deliberately:
 * "clear the sites in my vault" is a promise about sites, and a domain is the unit Chrome's
 * substring search can be made safe at (`domain.ts`). One bookmark at a time is a different
 * question, asked in a different place — the row that warns and the button beside it in the detail
 * pane both name one page — and answering it with the domain rule would offer to delete a site's
 * entire history under the title of a single bookmark.
 *
 * So this compares pages, and the whole difficulty is that two spellings of the same page are
 * routine:
 *
 * - **A stored URL is not always the visited one.** `stripTrackingParams` is on by default, so the
 *   vault holds `example.com/post` for a page whose history entry is `example.com/post?utm_source=x`,
 *   and `product.php?id=5` for a visit to `product.php?id=5&utm_source=newsletter`.
 * - **Trailing slashes and anchors are noise.** `example.com/a`, `example.com/a/` and
 *   `example.com/a#top` are one page to a person and three strings to a computer. A route is not:
 *   `app.example/#/inbox` and `#/settings` are two screens of a single-page app, and two bookmarks.
 *
 * And the trap in the other direction: a query string is often the *identity* of the page.
 * `youtube.com/watch?v=a` and `youtube.com/watch?v=b` are two different videos, and `index.php` and
 * `index.php?topic=101` are a forum's front page and one of its topics. A rule that ignored the
 * query — or let a bookmark without one stand for every query on its path, which is what this did
 * up to 1.2.3 — offers to forget one page and deletes the others. So does a rule that drops a route.
 *
 * The rule that follows: take the tracking parameters off **both** sides, then compare origin, path
 * and what is left of the query exactly, all normalized, ignoring any fragment but a route. A
 * decoration nobody listed, such as `?ref=x`, is therefore a parameter like any other, and a bookmark
 * saved without it does not match a visit that carried it — the trade §12.6 accepts, because missing
 * a page is the recoverable direction.
 *
 * Pure, and dependency-free like `domain.ts`: no `chrome.*`, no vault types. The list of tracking
 * parameters is handed in (`isTrackingParam` in `vault/model.ts`) so that it is the add-time strip's
 * own and cannot drift from it. What this decides is used to *offer* a deletion the user then
 * confirms, never to widen an automatic one.
 */

/**
 * Whether a query parameter is decoration the comparison drops — the tracking strip's list. Asked
 * with the name as {@link bytesOf} writes it, which for every name on that list is the name itself.
 */
export type IsDecoration = (name: string) => boolean;

/**
 * A URL reduced to the page it names, or `null` if it is not a URL we compare.
 *
 * Lowercased host, no fragment but a route, no trailing slash on the path, no decoration, and the
 * remaining parameters sorted — two orderings of the same parameters are one page, and Chrome hands
 * back whichever the link used. Each name and value is the bytes it encodes ({@link bytesOf}), never
 * text decoded from them: decoded as UTF-8, every byte of a legacy encoding is U+FFFD, and two
 * searches on an ISO-8859-2 site were one page. Escaped rather than joined as decoded text, too, so
 * that `x=1%26y=2` stays one parameter instead of reading as the two of `x=1&y=2`.
 */
export function pageKeyOf(url: string, isDecoration: IsDecoration): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  // `URL` already lowercases the host and the scheme, and resolves `.` and `..` out of the path.
  const path = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/u, '') : '';
  // Split as `URLSearchParams` splits: on `&` only, empty pairs skipped, the name ending at the
  // first `=`.
  const query = parsed.search
    .slice(1)
    .split('&')
    .filter((pair) => pair !== '')
    .map((pair) => {
      const at = pair.includes('=') ? pair.indexOf('=') : pair.length;
      return [bytesOf(pair.slice(0, at)), bytesOf(pair.slice(at + 1))] as const;
    })
    .filter(([name]) => !isDecoration(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
  // A route (`#/…`, `#!…`) names a page, as written, by the duplicate key's rule (ARCHITECTURE
  // §3.5.1), which a test holds this to; an empty one is none. `#` is escaped everywhere before it.
  const { hash } = parsed;
  const route = /^#[/!]/.test(hash) && !/^#(?:\/|!\/?)$/.test(hash) ? hash : '';
  return `${parsed.origin}${path}${query === '' ? '' : `?${query}`}${route}`;
}

/**
 * The bytes a name or value stands for, written one way: `%41` and `A` are one byte, so are `%3a`
 * and `:`, and `+` is a space as `URLSearchParams` reads it. A letter, a digit or one of `_.*-`
 * stays itself, which is every character of a tracking parameter's name; any other byte is `%XX`.
 *
 * `URL` has already escaped every character of a query outside ASCII, so a character here is a byte.
 */
function bytesOf(part: string): string {
  return part.replace(/%([0-9A-Fa-f]{2})|[^\w.*-]/gu, (match, hex?: string) => {
    const byte = hex === undefined ? (match === '+' ? 0x20 : match.charCodeAt(0)) : parseInt(hex, 16);
    const char = String.fromCharCode(byte);
    return /[\w.*-]/u.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  });
}

/**
 * The same rule as {@link isSamePage}, asked of many entries at once.
 *
 * The presence scan asks "is this bookmark in history?" for every bookmark in the vault against
 * every history entry the domains turned up, and the pairwise form of that is a product of two
 * numbers that both grow with the vault. A set of page keys built once answers each bookmark in
 * constant time, and — because the rule is key equality — answers identically.
 */
export function pageIndex(urls: Iterable<string>, isDecoration: IsDecoration): PageIndex {
  const pages = new Set<string>();
  for (const url of urls) {
    const key = pageKeyOf(url, isDecoration);
    if (key !== null) pages.add(key);
  }
  return {
    has: (itemUrl: string): boolean => {
      const key = pageKeyOf(itemUrl, isDecoration);
      return key !== null && pages.has(key);
    },
  };
}

export interface PageIndex {
  /** Whether history holds an entry for the page this bookmark's URL names. */
  has(itemUrl: string): boolean;
}

/** Whether `historyUrl` is an entry for the page `itemUrl` names. The same answer either way round. */
export function isSamePage(itemUrl: string, historyUrl: string, isDecoration: IsDecoration): boolean {
  const key = pageKeyOf(itemUrl, isDecoration);
  return key !== null && key === pageKeyOf(historyUrl, isDecoration);
}
