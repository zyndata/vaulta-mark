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
 * - **Trailing slashes and fragments are noise.** `example.com/a`, `example.com/a/` and
 *   `example.com/a#top` are one page to a person and three strings to a computer.
 *
 * And the trap in the other direction: a query string is often the *identity* of the page.
 * `youtube.com/watch?v=a` and `youtube.com/watch?v=b` are two different videos, and `index.php` and
 * `index.php?topic=101` are a forum's front page and one of its topics. A rule that ignored the
 * query — or let a bookmark without one stand for every query on its path, which is what this did
 * up to 1.2.3 — offers to forget one page and deletes the others.
 *
 * The rule that follows: take the tracking parameters off **both** sides, then compare origin, path
 * and what is left of the query exactly, all normalized, ignoring the fragment. A decoration nobody
 * listed, such as `?ref=x`, is therefore a parameter like any other, and a bookmark saved without it
 * does not match a visit that carried it — the trade §12.6 accepts, because missing a page is the
 * recoverable direction.
 *
 * Pure, and dependency-free like `domain.ts`: no `chrome.*`, no vault types. The list of tracking
 * parameters is handed in (`isTrackingParam` in `vault/model.ts`) so that it is the add-time strip's
 * own and cannot drift from it. What this decides is used to *offer* a deletion the user then
 * confirms, never to widen an automatic one.
 */

/** Whether a query parameter is decoration the comparison drops — the tracking strip's list. */
export type IsDecoration = (name: string) => boolean;

/**
 * A URL reduced to the page it names, or `null` if it is not a URL we compare.
 *
 * Lowercased host, no fragment, no trailing slash on the path, no decoration, and the remaining
 * parameters sorted — two orderings of the same parameters are one page, and Chrome hands back
 * whichever the link used. Re-encoded rather than joined as decoded text, so that `x=1%26y=2` stays
 * one parameter instead of reading as the two of `x=1&y=2`.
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
  const params = [...parsed.searchParams]
    .filter(([key]) => !isDecoration(key))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const query = new URLSearchParams(params).toString();
  return query === '' ? `${parsed.origin}${path}` : `${parsed.origin}${path}?${query}`;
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
