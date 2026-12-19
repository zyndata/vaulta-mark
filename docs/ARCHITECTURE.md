# VaultaMark — Architecture

Technical reference for [PLAN.md](../PLAN.md). This document is normative: where it and the code
disagree, one of them is a bug. Phases that change anything here must update it in the same PR.

**Contents**

1. [Component map](#1-component-map)
2. [Build system](#2-build-system)
3. [Vault format](#3-vault-format)
4. [Cryptography](#4-cryptography)
5. [Storage layout](#5-storage-layout)
6. [Sync and merge](#6-sync-and-merge)
7. [Service-worker lifecycle](#7-service-worker-lifecycle)
8. [Threat model](#8-threat-model)
9. [Incognito opening](#9-incognito-opening)
10. [Favicons](#10-favicons)
11. [Portable file format](#11-portable-file-format)
12. [History hygiene](#12-history-hygiene)
13. [Drive integration](#13-drive-integration)
14. [Thumbnails](#14-thumbnails)
15. [Dependencies policy](#15-dependencies-policy)
16. [Toolbar appearance](#16-toolbar-appearance)
17. [QR code for one address](#17-qr-code-for-one-address)
18. [Localisation](#18-localisation)
19. [The quick menu's folders](#19-the-quick-menus-folders)

---

## 1. Component map

```
src/
├─ background/          service worker — the ONLY place keys exist
│  ├─ index.ts          entry, message router, install/startup
│  ├─ session.ts        key custody, unlock/lock, storage.session
│  ├─ autolock.ts       alarms, idle, blur
│  ├─ commands.ts       keyboard shortcuts; the panic lock's closing of our tabs (§7.4)
│  ├─ contextmenu.ts    right-click entries
│  ├─ add.ts            add active tab / link — URL policy, duplicates
│  ├─ items.ts          the popup's vocabulary (add/list/open/delete/undo)
│  ├─ organize.ts       the manager's vocabulary (folders/edit/tags/bulk ops), batched
│  ├─ badge.ts          toolbar feedback for the entry points that have no window
│  ├─ incognito.ts      access detection + windows.create
│  └─ history.ts        vaulted-domain cleanup, quick-close
├─ crypto/              WebCrypto only — no other module may import crypto.subtle
│  ├─ kdf.ts  keys.ts  envelope.ts  codec.ts  hash.ts  wipe.ts  password.ts  errors.ts
├─ vault/               pure domain logic, zero I/O
│  ├─ types.ts  model.ts  order.ts  migrate.ts  search.ts  sort.ts  errors.ts
│  ├─ duplicates.ts    grouping by the wide normal form (§3.5.1)
├─ storage/             persistence of the working copy
│  ├─ repo.ts  local.ts  buckets.ts  codec.ts  quota.ts
├─ sync/                transport + reconciliation
│  ├─ provider.ts       the SyncProvider interface
│  ├─ chrome-provider.ts
│  ├─ drive/{auth.ts,api.ts,provider.ts}
│  ├─ merge.ts  engine.ts  base.ts  migration.ts
├─ thumbs/              validate.ts  process.ts  store.ts
├─ import/              native-bookmarks.ts
├─ history/             domain.ts (registrable domains)  cleanup.ts (chrome.history)
│                       public-suffix.ts  ← loads public/public-suffix-list.txt
│                                            (generated, `npm run update-psl`)
├─ io/                  export-encrypted.ts  import-encrypted.ts  rollback.ts
├─ content/             og-capture.ts   (injected on demand, never declared in the manifest)
├─ popup/               popup.ts (shell + create/unlock)  vault.ts (the unlocked screen, §19)
├─ manager/             manager.ts (entry/router)  app.ts (the shell)
│  ├─ state.ts          what the tab is looking at; the only thing that fetches
│  ├─ life.ts           requests, broadcasts, timers, elements: what a lock ends (§7.4)
│  ├─ sidebar.ts  list.ts  detail.ts  settings.ts  dnd.ts  sync.ts  io.ts
│  ├─ duplicates.ts    the cleanup screen
│  └─ onboarding/       steps.ts (the gates, pure)  screen.ts (the five screens)
├─ ui/                  dom.ts  favicon.ts  incognito-prompt.ts  virtual-list.ts  strings.ts
│                       dialog.ts  create-form.ts  address.ts  history-cleanup.ts
│                       tracking.ts  export-gate.ts  thumb.ts  diagnostics.ts  qr.ts
│                       highlight.ts  plural.ts  styles.css
├─ vendor/              third-party source, byte-identical to upstream (§15.1)
│  └─ qrcode-generator/ qrcode.js  ← MIT, unminified, loaded by import() from ui/qr.ts
└─ shared/              messages.ts  settings.ts  result.ts  time.ts  url.ts  appearance.ts
```

**Dependency direction is strictly one-way:**

```
ui → shared → vault → crypto
       ↑        ↑
   storage ─────┘
       ↑
     sync
       ↑
  background
```

`crypto` imports nothing from the project. `vault` is pure and testable in isolation. Nothing below
`background` may call `chrome.*` except `storage`, `sync`, and `ui/favicon.ts` (which only builds a
URL). This is enforced by an ESLint `import/no-restricted-paths` configuration.

---

## 2. Build system

### Why not `@crxjs/vite-plugin`

`@crxjs/vite-plugin` v2 has been in beta for an extended period with intermittent maintenance. A
build plugin that stalls blocks Chrome Web Store releases, and its HMR machinery injects code paths
we would then have to prove are absent from production builds (INV-1). Our requirements are small:

- four entries: `background` (ES module, no splitting), `popup`, `manager` (both HTML entries),
  `content/og-capture` (single-file IIFE, injected via `scripting.executeScript`)
- emit `manifest.json` from a typed source
- copy `public/` (icons, `_locales`)
- a dev watch loop

`build/mv3-plugin.ts` implements exactly that in ~80 lines we own and can audit.

### Entry configuration

| Entry | Format | Notes |
| --- | --- | --- |
| `background.js` | `es` module | `"type": "module"` in the manifest. **No code splitting** — a dynamic import in a service worker after termination is a common failure source. `output.codeSplitting = false` (Rolldown's name for what Rollup called `inlineDynamicImports`). |
| `popup.html` + `popup.js` | `es` | HTML entry, hashed asset names. |
| `manager.html` + `manager.js` | `es` | Same. |
| `og-capture.js` | `iife`, single file | `chrome.scripting.executeScript({ files: [...] })` needs one self-contained file with no imports. |

Target `chrome116`. `minify: 'oxc'` (Vite 8 bundles with Rolldown and ships no esbuild), `sourcemap: 'hidden'` (maps are built, uploaded as CI
artifacts for debugging, and **excluded from the store zip**).

### `manifest.json` (generated)

```jsonc
{
  "manifest_version": 3,
  "name": "__MSG_extName__",
  "description": "__MSG_extDescription__",
  "default_locale": "en",
  "version": "1.0.0",                       // from package.json, see build/version.ts
  "minimum_chrome_version": "116",
  "icons": { "16": "...", "32": "...", "48": "...", "128": "..." },
  "background": { "service_worker": "background.js", "type": "module" },
  "action": { "default_popup": "popup.html", "default_title": "__MSG_actionTitle__" },
  "options_page": "manager.html",
  "permissions": ["storage", "activeTab", "scripting", "contextMenus", "alarms", "favicon"],
  "optional_permissions": ["identity", "history", "bookmarks", "idle"],
  "optional_host_permissions": ["https://www.googleapis.com/*"],
  "content_security_policy": {
    "extension_pages": "script-src 'self'; object-src 'self'; frame-ancestors 'none'"
  },
  "incognito": "spanning",
  "commands": {
    "add-current-tab": { "suggested_key": { "default": "Ctrl+Shift+S", "mac": "Command+Shift+S" },
                         "description": "__MSG_cmdAdd__" },
    "panic-lock":      { "suggested_key": { "default": "Ctrl+Shift+L", "mac": "Command+Shift+L" },
                         "description": "__MSG_cmdLock__" },
    "open-manager":    { "suggested_key": { "default": "Ctrl+Shift+B", "mac": "Command+Shift+B" },
                         "description": "__MSG_cmdManager__" }
  },
  "web_accessible_resources": []            // deliberately empty
}
```

Notes:

- **No `content_scripts` declaration.** The OG capture script is injected on demand under `activeTab`.
  This is why we need no host permissions at install time.
- **No `web_accessible_resources`.** Nothing we ship should be reachable from a web page.
- **A `suggested_key` is a suggestion.** Chrome grants it only if nothing else has claimed the
  combination, and leaves it silently unbound otherwise — which is the usual explanation for a
  shortcut that appears to do nothing. Settings → *Keyboard shortcuts* (`src/manager/settings.ts`)
  reads the real bindings back with `chrome.commands.getAll()` and shows *Not set* where there is
  none, with a button that opens `chrome://extensions/shortcuts` — the only place a binding can be
  changed, since the API can declare and read but not set. On that address being openable at all,
  see the correction under §9. For the same reason no other sentence in the interface names a
  command's key: what a command is bound to is said in that list and nowhere else, so nothing can
  disagree with it. Keys that work inside our own pages — the list's *j* and *k*, *Enter* in the
  tag field — are not Chrome's to rebind, and are named where they work.
- `oauth2` is added in Phase 10 (Drive) with the single `drive.file` scope.
- Chrome 116+ is the floor: `CompressionStream` (Chrome 80), `OffscreenCanvas.convertToBlob` with
  WebP (Chrome 94+), `chrome.storage.session` (Chrome 102), `chrome.runtime.getContexts`
  (Chrome 116 — exactly the floor; below it the panic lock would close none of our tabs, §7.4),
  `chrome.action.openPopup` (Chrome 127 — used only behind a feature check).

### Version mapping (`build/version.ts`)

Chrome versions must be 1–4 dot-separated integers. SemVer pre-releases map deterministically:

| `package.json` | `manifest.json` |
| --- | --- |
| `1.2.3` | `1.2.3` |
| `1.2.0-rc.1` | `1.2.0.1` |
| `1.2.0-beta.4` | `1.2.0.4` |

Rule: strip the pre-release identifier's leading word, append its numeric suffix as a fourth
component. A release build (`1.2.3`) always sorts above any of its pre-releases, since `1.2.3` >
`1.2.3.N` is **false** in Chrome's comparison — so pre-releases must use the *next* patch's number
minus one, or simply never be published to the Store. **Decision: pre-releases are never uploaded to
the Store**, only attached to GitHub Releases. That removes the ordering problem entirely.

### Invariant scanners

`scripts/verify-no-remote-code.mjs` walks every file in `dist/` and fails on:

- `<script` with a `src` whose value is not a relative path
- `<link rel="stylesheet">` with an absolute `href`
- any string literal matching `https?://` that is not in `build/url-allowlist.json`
- `eval(`, `new Function(`, `Function(` used as a constructor, `setTimeout("…")` with a string body
- `import(` with a non-literal or non-relative specifier
- `importScripts(`, `WebAssembly.instantiate`/`compile` (we ship no WASM)
- `navigator.sendBeacon`, `XMLHttpRequest` (we use `fetch` only, and only in the Drive/thumb paths)
- `blob:`/`data:` used as a script or worker URL

`scripts/verify-manifest.mjs` fails on:

- `manifest_version !== 3`
- a CSP that is not the exact expected string, or that contains `unsafe-eval`, `unsafe-inline`,
  `wasm-unsafe-eval`, or any remote origin
- a `permissions`/`optional_permissions`/`host_permissions` set that differs from
  `build/permissions.lock.json` (INV-9 — changing it requires updating the lock file, which forces a
  reviewed diff and a CHANGELOG entry)
- a non-empty `web_accessible_resources` without an explicit allowlist entry
- any declared `content_scripts` (we inject only)

Both run in `npm run verify:invariants`, which runs in CI on every PR and in the release workflow.

---

## 3. Vault format

`SCHEMA_VERSION = 2`.

### 3.1 Header (plaintext)

Stored at `vm.meta` in `storage.local` and mirrored to the active provider. It **must** be plaintext:
we cannot derive the key without the KDF parameters.

```ts
interface VaultHeader {
  magic: 'VAULTAMARK';
  schemaVersion: 2;
  kdf: {
    alg: 'PBKDF2-HMAC-SHA256';
    iterations: number;          // 600000 at v2
    salt: string;                // base64url, 32 bytes, random per vault
  };
  wrappedDek: { iv: string; ct: string };   // AES-256-GCM(KEK, DEK): 12B IV, 32B+16B tag
  vaultRev: number;              // monotonic; incremented on every committed change
  bucketCount: number;           // 16 initially; 32, 64… after rebalance
  buckets: BucketMeta[];
  createdAt: number;             // epoch ms
  updatedAt: number;
  deviceId: string;              // random per install; used only for merge-conflict labels
}

interface BucketMeta {
  i: number;                     // bucket index
  rev: number;                   // vaultRev at which this bucket last changed
  parts: number;                 // how many storage items this bucket occupies; 0 = empty, unstored
  tag: string;                   // base64url of HMAC-SHA256(k_hmac, plaintext)[0..8]
}
```

Every index in `[0, bucketCount)` has an entry, empty buckets included. `parts: 0` means the bucket
holds no items and **nothing is stored for it** — an empty vault therefore occupies one header and
no bucket values, rather than sixteen sealed empty payloads costing ~7 KB of a 100 KB sync quota to
say nothing.

`tag`'s "plaintext" is the **canonical JSON** of the bucket payload — object keys sorted at every
depth, items ordered by id — taken before gzip. Canonical ordering is not cosmetic: the tag's whole
job is to answer "did this bucket's contents change?", and it can only do that if the same item set
always serialises to the same bytes. Without it, an item rebuilt with its fields in a different
order would report a change that never happened, costing one sync write per edit forever.

**What the header leaks:** that a VaultaMark vault exists, when it was created and last changed, how
many buckets it has (a coarse size signal), and how many revisions it has seen. It leaks **nothing**
about contents. `tag` is a keyed HMAC, not a plain hash, precisely so an observer cannot confirm a
guessed bucket content offline.

### 3.2 Bucket plaintext

```ts
interface BucketPayload {
  items: VaultItem[];
  settings?: SyncedSettings;    // bucket 0 only — see §6.7
}

type VaultItem = Bookmark | Folder;

interface ItemBase {
  id: string;                    // UUID v4, stable for the item's lifetime
  parentId: string;              // 'root' for top level
  title: string;
  createdAt: number;
  updatedAt: number;
  order: string;                 // fractional index — see §3.4
  rev: number;                   // vaultRev at last change to this item
  deleted?: true;                // tombstone
  deletedAt?: number;
}

interface Bookmark extends ItemBase {
  type: 'bookmark';
  url: string;
  note?: string;                 // soft cap 4096 chars
  tags?: string[];               // normalized: trimmed, lowercased, deduped, max 32 per item
  openedAt?: number;
  openCount?: number;
  og?: { title?: string; description?: string };
  thumb?: ThumbMeta;
}

interface Folder extends ItemBase { type: 'folder' }

// Absent and empty mean the same thing, and are read through accessors so no call site has to
// know which one it got:
tagsOf(item)  // item.tags ?? []
noteOf(item)  // item.note ?? ''

interface ThumbMeta {
  sha256: string;                // of the *plaintext* thumbnail bytes; integrity + dedupe
  w: number; h: number;
  bytes: number;                 // encrypted size
  src: 'og' | 'twitter';
  at: number;                    // capture time
  driveId?: string;              // Drive file id when synced
}
```

`settings` is the synced half of `vm.settings` (§6.7). It rides in **bucket 0 only**, which every
vault has, and is an *additive, optional* field rather than a `SCHEMA_VERSION` bump: an older build
reads the bucket, ignores the key and behaves exactly as before, and there is no item shape for a
migration to change. An empty record is left out entirely, so a vault where nobody has ever changed
a preference seals byte for byte what it sealed before the field existed. What it does affect is
bucket 0's plaintext tag — which is the point: changing a theme dirties one bucket and travels like
any other edit.

### 3.3 Schema versioning and migration

`src/vault/migrate.ts` holds an ordered registry of `(from, to, fn)` steps. `migrate()` applies them
in sequence. Rules:

- A vault whose `schemaVersion` is **lower** than ours is migrated in memory on unlock and written
  back on the next commit.
- A vault whose `schemaVersion` is **higher** throws `UnsupportedSchemaError`; the UI says
  "this vault was created by a newer version of VaultaMark — please update" and refuses to write.
  Never downgrade-write; that destroys data.
- Migrations are pure functions over the decrypted payload, unit-tested against committed fixtures
  in `test/fixtures/vault-v<N>.json`.
- Migration runs over the **whole item set**, not per bucket: a step may need to see an item's
  siblings (v1 → v2 does), and a bucket holds a hash-scattered slice rather than a subtree.
- `migrate()` is the one place a decrypted payload becomes typed `VaultItem`s, so it also validates
  every item. A required field that is missing or of the wrong type refuses the payload: that guards
  against a migration step that forgets a field, which would otherwise surface three layers up with
  no clue where it came from. An **optional** field of the wrong shape is dropped instead — `tags`
  that is not an array of strings, a `note` that is not a string, a `deleted` that is not `true`, an
  `openedAt`, `openCount` or `deletedAt` that is not a number, an `og` or a `thumb` not shaped as
  §3.2 says — and an `order` that is not a key §3.4 could have produced becomes `a0`. An item whose
  `id` no build gives — empty, or `root`, the name of the top level itself — is left out whole,
  because an id cannot be tidied: it is the item. One named `root` is the parent of everything at
  the top level, so deleting it deletes all of that with it; an empty one cannot be opened, edited
  or deleted. An item that is its own parent is kept: only its place is wrong, and a merge or an
  import puts it at the top level (§6.4).

  A bookmark whose address is a `javascript:` or a `data:` one is left out whole as well: it holds a
  script or a page of its own, not a place to go, and no version has ever saved one, because every
  way in has been held to §3.5's allowlist since 1.0.0. The scheme is whatever `new URL(url).protocol`
  says, since that is what the browser goes by: spaces and control characters in front, tabs and line
  breaks anywhere, and letter case do not hide it. The address is trimmed first, as `normalizeUrl`
  does: `URL` cannot parse one behind a no-break space, but the next thing to write that bookmark
  again would have stored the script without it. Nothing else about an address is judged here. A
  long one, a `file:` or `chrome:` one, and one `URL` cannot parse are carried as they are (§3.5).
  The question is put to every bookmark at every unlock, so an address is parsed only if its first
  visible character is a `d` or a `j`: 5,000 ordinary bookmarks are read in 0.9 ms, where it was
  0.8 (measured 2026-12-19).

  The other side of a pending conflict (§6.5) is read the same way, because *keep theirs* puts it
  into the vault. Tidied, it is still an answer; left out, for its address or its id, there is
  nothing to choose, and the record is dropped when the records are read. A record whose *own* side
  is the one left out stays: the other device's bookmark is a good one, and the record is what keeps
  it on the remote and offers it.

  Authentication does not make the bytes ours. A `.vmv` opens under a password its author chose, so
  it proves only that whoever made the file knew that password, and an import (§11.1) can bring in
  an item no build of VaultaMark wrote. One such item — `tags: 5` — broke the tag list, search and
  every later merge on every computer that held it, and an unusable `order` at the top level broke
  every add there; a check at the import alone does not reach a vault that already holds one, or a
  computer that receives it by sync from one that does. Dropping rather than refusing keeps such a
  vault unlockable. Every computer drops the same fields and items from the same bytes, so merges
  still agree.

  A computer still on 1.2.3 drops nothing, and goes on keeping and sending an item this build leaves
  out. The two do not trade pushes over it: this build takes in everything else that was sent, finds
  nothing of its own to send back, and sends nothing. Its next change of its own sends the vault as
  it reads it, without the item, and the older computer takes that for a purge (§6.4) and drops its
  copy — unless the item was edited there since its last sync, in which case it is kept, sent once
  more, and dropped after the next change from here. No conflict is raised at any point. A bookmark
  both hold whose address the older computer turned into a `javascript:` or `data:` one goes the same
  way: read here, it is gone from the synced copy, so it goes from this vault too, unless it was
  edited here since the last sync. (Run against the released 1.2.3 code on 2026-12-19.)

  **A well-formed item comes out as the very object that went in**, so reading never changes a byte
  of a vault any build wrote; what was dropped reaches storage with the next change to its bucket.
  An import is stricter, and refuses the file (§11.1).

**v1 → v2** (the one shipped migration): v1 lacked `tags`, `note`, `og`, `thumb`, and used integer
`order`. The step converts integer order to fractional indices, per parent. The new optional fields
are left **absent** rather than written as `[]` and `""`: absent and empty read identically through
`tagsOf`/`noteOf`, and an empty array in every item is real bytes against a 100 KB sync quota.

### 3.4 Ordering

Fractional indexing over the base-62 alphabet `0-9A-Za-z` — **in ASCII order**, so `<` on the strings
agrees with `<` on the digit values. `a0 < a0V < a1`. Inserting between two siblings generates a
midpoint string; only the moved item's `order` changes, so a reorder dirties one bucket instead of
renumbering a folder.

Keys carry a variable-length **integer part** whose length is encoded in the first character (`a` →
one digit above zero, `b` → two, …; `Z` → one digit below zero, `Y` → two, …). That prefix is what
keeps appends cheap: adding to the end of a list increments the integer part instead of appending a
digit, so a thousand sequential adds produce keys of length 2–3 rather than length 500. Only
inserting *between* two adjacent keys lengthens the fractional part, and then by one digit.

There is consequently **no "no midpoint available" case** and no renumbering path: a midpoint always
exists, because the fractional part can always grow. `ordersBetween(before, after, n)` exists for
laying out an imported folder in one pass and bisects rather than chaining, so `n` keys stay short.
Exhaustion needs the integer part to overflow 27 base-62 digits, which is not reachable.

`src/vault/order.ts` reproduces the well-known algorithm (as in the `fractional-indexing` package)
rather than depending on it: ~120 lines, load-bearing for data we cannot re-derive, and D4 wants a
written case for a runtime dependency. This is not that case.

### 3.5 Normalization rules

- **Tags:** `trim().toLowerCase()`, NFC-normalized, internal whitespace collapsed, empty rejected,
  max 64 chars, max 32 per item, deduped.
- **URLs:** stored as the user's tab reported them, with these applied: lowercase scheme and host,
  strip the default port, keep the fragment (people bookmark anchors), keep the query. UTM stripping
  is **on** by default and available as a setting; it removes campaign and click-identifier
  parameters only (`utm_*`, `gclid`, `fbclid`, `msclkid`, …) — nothing that could change which page
  a URL resolves to, which is what makes it safe to have on: none of it is load-bearing, and leaving
  it makes the same article saved from two mailings look like two bookmarks. The strip takes those
  parameters out of the query **as it was written** and leaves every other character of it alone.
  It never re-serializes what is left, as `URLSearchParams` does on any change: that form-encodes
  the rest, so an address grows (`:` is `%3A` to it), bytes in a legacy encoding (`%B1`) become an
  encoded U+FFFD, and a server can read something else (`action=profile;u=7` becomes
  `action=profile%3Bu%3D7`, and a forum that splits on `;` no longer finds `u`). So the strip only
  ever shortens an address, and one with nothing on the list comes out of it unchanged. A parameter
  is matched by its name as `URLSearchParams` decodes it, so `utm%5Fsource` goes too. Switching the
  setting on offers, once and only when there is something to offer, to apply the same strip to
  what is already saved (`organize.countTracked` / `organize.stripTracked`, `ui/tracking.ts`);
  nothing is ever rewritten without that being answered. That includes a save in the detail pane,
  which sends the address back with every save: an address sent back as it is stored (or as it
  normalizes to the stored one) is not an address edit, so it is not stripped, and not put to the
  allowlist or the length limit below either — those are questions about an address coming in
  (`organize.editItem`). Two bookmarks that collapse to the same
  address stay two bookmarks — a clean-up of addresses is not a licence to delete one of them;
  removing one is the separate, asked-for operation in §3.5.1. A URL `URL` cannot parse is kept
  verbatim: this is a bookmark manager, not a validator, and a user should get back exactly what
  they saved.
- **Duplicate keys** are computed on demand and **never stored** — a second normalization of the
  same URL sitting in the ciphertext would be redundant bytes and a second thing to migrate. There
  are **two** of them, and which one applies depends on what a match is about to do. See §3.5.1.

- **Which URLs may be vaulted at all** (`background/add.ts`, an allowlist of `http`, `https`, `ftp`,
  `ftps`): a browser-internal page (`chrome:`, `chrome-extension:`, `about:`, `devtools:`,
  `view-source:`, and the equivalents in other Chromium builds) is refused because nothing could
  reopen it later; `file:` is refused because an incognito window will not open it; everything else
  — `javascript:`, `data:`, `blob:`, `mailto:` — is refused because its "bookmark" is a payload
  rather than a destination. An allowlist rather than a denylist on purpose: forgetting to ban a
  scheme is unrecoverable, forgetting to allow one is a bug report. Input `URL` cannot parse is
  refused here too — it has no scheme to have checked — which is why this rule is separate from
  `normalizeUrl`, which keeps such input verbatim once it is already stored.
- **How long an address may be: 2,048 characters**, counted on the address as it would be stored:
  after normalization, which percent-encodes (700 characters of `é` make a 4,220-character
  address), and after the tracking strip, which only ever shortens one (above) and can bring a long
  one back under. Longer is refused — `UnsupportedUrlError('too-long')`, `URL_TOO_LONG` on the wire
  — and never cut, because any part of an address may be the part that matters, so there is no
  shorter version of it to keep. The limit is the sync tier's, not the web's. A page decides the
  address *Add link to VaultaMark* saves, and nothing on Chrome's side shortens it (Chrome takes
  2 MB): one bookmark whose address a page made 150,000 random characters long seals to more than
  the whole 100 KB of `chrome.storage.sync`, and every push from that computer then fails with
  `QUOTA_EXCEEDED` until the bookmark is found and edited. Measured on 2026-12-08 with the real
  codec and provider: a bookmark whose address is 2,048 of the least compressible characters an
  address can carry costs about 2.8 KB of `storage.sync` with an ordinary title — a little over a
  third of one 7,600-character part (§5.2) — and 4.1 KB with a 300-character title of random CJK
  beside it: still one part, with nearly half of it to spare, and less than the 5 % (5,120 bytes)
  between §5.3's second warning and the quota. Twice the limit, 4,096, measures 4.8 KB with
  the ordinary title and 6.2 KB with the other: four-fifths of a part, and more than that 5 %.
  2,048 is also where the sitemap protocol draws its line for an address, so a page meant to be
  linked to is rarely longer; what is longer is mostly an application keeping its whole state in
  the address — a dashboard with every filter in its query — and the refusal says to save the
  site's shorter link instead, wherever there is a page to say it on: the popup, the manager's add
  form, the detail pane. The two context-menu entries and the keyboard shortcut have only the
  toolbar button: they show its `!` as for every address they refuse (`addFromGesture`), and for
  this refusal alone the button's tooltip is the same sentence, `errorUrlTooLong`, for as long as
  the `!` shows (§16.3).

  Where it applies is one rule: **an address coming into a vault for the first time is held to
  it, and an address a vault already holds is carried as it is.** So it applies at every door
  `vaultableUrl` guards: the four add gestures, the detail pane's address box, and an import from
  Chrome's bookmarks, which skips such a bookmark, counts it with the refused schemes, and keeps it
  out of the deletion of the originals that follows (§11.1).
  Chrome keeps a bookmark of any length, and one copied in from there fills Chrome sync exactly as
  one saved from a page would. A `.vmv` restore — a backup or the Drive container — and a sync
  merge apply neither this nor the scheme allowlist: they carry a vault's own contents, saved
  through these doors or before they existed, and a restore that dropped what had been saved would
  not be one (§11.1). A `javascript:` or `data:` address is the one thing they do not carry, because
  no version ever saved one: a restore refuses the file, and reading a vault leaves the bookmark out
  (§3.3). There is no other way in: no plaintext bookmark file, HTML or JSON, is read.
  An edit is held to the larger of the limit and the address the bookmark already has
  (`replacing`), so an address saved before the limit existed — or restored, or synced from a
  computer without it — survives a save of the bookmark's title and may be shortened, but is never
  made longer; the tracking tidy-up above is held to the same rule.

  The limit is on what goes *in*, so a page that is already saved is found whatever its length. An
  add asks whether the page is there before it measures, and answers `duplicate` for one that is;
  the popup's `LOOKUP_ACTIVE_TAB` stores nothing and does not measure at all (`allowedUrl`, the
  allowlist and normalization without the limit). Refusing either would take away the one place a
  long bookmark's preview can be refreshed (§14.5), and tell the user that a page they have saved
  is too long to save.
- **The title *Add link to VaultaMark* saves** is the click's `selectionText`, which is the page's,
  not the link's: Chrome hands over the whole frame selection whenever the right-click lands inside
  one (it is the link's own text only when that is all that happens to be selected), a page can
  select whatever it likes and hide the highlight, and nothing on Chrome's side shortens it. So
  `background/contextmenu.ts` treats it as page input. Format characters (`\p{Cf}`: zero-width
  spaces, direction overrides) are removed, every run of whitespace and control characters becomes
  one space, and the ends are trimmed. What is then empty, or longer than **300** characters — the
  ceiling an `og:title` has (§14) — is not a link's text and is dropped, so the title falls back to
  the host, as for any page that gave none. Dropped rather than cut, because the first 300
  characters of a page's selection make no better a title than the host. The cap is at that door
  and nowhere else, not in `vault/model.ts`, so an import, a sync or the user's own edit of a title
  is never silently cut.
- **Search text:** NFKD-folded, combining marks stripped, lowercased. The search index is built on
  unlock and dropped on lock — it is never persisted, because a search index *is* the vault content
  reorganised, and writing one would break INV-6.

#### 3.5.1 The two duplicate keys

**Normative.** "The same page" is asked at two different moments, and the moments want different
answers. Both keys are pure, both are computed on demand, neither is ever stored.

| | Key | Where | What a match does |
| --- | --- | --- | --- |
| **Narrow** | `duplicateKeyOf(url)` — scheme + host + path + sorted query, a fragment dropped unless it is a route (below), a bare origin's trailing slash normalised away | `background/add.ts` (`findDuplicate`), `import/native-bookmarks.ts` | **Refuses the save.** The popup answers "you already have this page" and offers to open it |
| **Wide** | `duplicateKey(url)` — the same, **preceded by the tracking-parameter strip** | `vault/duplicates.ts`, the manager's duplicates screen | **Proposes a comparison.** Two rows side by side; nothing is removed until a button is pressed |

So `example.com/a` and `example.com/a?utm_source=x` are **one** address to the wide key and **two**
to the narrow one, while `watch?v=a` and `watch?v=b` are two videos to both — the query is kept,
only campaign parameters come off.

**A fragment is dropped unless it is a route** (maintainer decision, 2026-12-10). A plain anchor —
`…/guide#install`, `…/guide#usage` — is a place on one page, and both keys drop it. A fragment that
starts `#/` or `#!` is how a single-page app names its pages: `app.example/#/inbox` and
`app.example/#/settings` are two screens of one document, so both keys keep it, character for
character — its case, and a `?` or a second `#` inside it, included — and both can be saved. Up to
1.2.3 every fragment was dropped, so the second route was refused as "already saved". An empty
route (`#/`, `#!`, `#!/`) is no fragment, like an empty `#`: `app.example/` and `app.example/#/`
stay one page. The rule reads the literal text and nothing else, so an app that routes by a
fragment without the slash (`…/#inbox`, `…/#label/Receipts`) reads as anchors and the second is
refused; the import's deletion of the originals never takes such a duplicate (§11.1). The tracking
strip works on the query alone and leaves a route as it is. The keys are never stored, so the
change needed no migration. History's page match keeps a route by the same rule (§12.6).

**The asymmetry is the point, not an inconsistency to be tidied away.** A false match at add time
costs the user a bookmark they asked for and did not get; a false match in the cleanup screen costs
them a glance. The narrow key is therefore conservative and the wide one is not. The wide key
applies the strip whatever `stripTrackingParams` is set to, because that setting governs what
happens to the *next* thing saved, and a vault full of `?utm_source=` collected before it was
switched on is exactly the vault the screen exists for.

**Live items only, on both sides.** A tombstone is a bookmark the user already deleted, kept so the
merge engine can carry the deletion to another device (§6). Grouping one would offer to delete what
is already deleted, and would report a duplicate for a lone survivor whose earlier copy is gone.

`duplicateCount` — how many addresses are saved more than once, groups rather than copies — rides
on `GET_TREE` and is what the sidebar's *Duplicates* entry shows. Removal from the screen goes
through `DELETE_ITEMS`, so it is one `repo.apply`, one `vaultRev`, one set of tombstones and one
8-second undo, exactly like every other bulk delete.

---

## 4. Cryptography

Everything here lives in `src/crypto/`. **No other module may import `crypto.subtle`** (ESLint-enforced:
`no-restricted-syntax` bans the `subtle` member everywhere under `src/` except `src/crypto/**`).

| Module | Contents |
| --- | --- |
| `kdf.ts` | `deriveKek`, `generateKdfSalt`, `pbkdf2Sha256`, `KdfParams`, `RECOMMENDED_KDF_PARAMS` |
| `keys.ts` | `generateDek`, `wrapDek`, `unwrapDek`, `subkey`, `hkdfSha256` |
| `envelope.ts` | `seal`, `open`, `aadBytes`, `gcmEncrypt`, `gcmDecrypt`, the wire-format constants |
| `codec.ts` | `Bytes`, `gzip`/`gunzip`, `pad`/`unpad`, `toBase64Url`/`fromBase64Url`, `utf8`/`utf8Decode` |
| `hash.ts` | `sha256`, `hmacSha256`, `verifyHmacSha256`, `assertHmacSha256`, `equalBytes` |
| `wipe.ts` | `zero`, `zeroAll`, `Secret<T>` |
| `errors.ts` | `CryptoError`, `WrongPasswordError`, `CorruptVaultError`, `UnsupportedSchemaError` |
| `password.ts` | `estimateStrength`, `isCommonPassword`, `MIN_PASSWORD_LENGTH` |
| `data/` | the bundled common-password list — see §4.6 |

The module is storage-agnostic: it imports nothing from the rest of the project, touches no `chrome.*`
API, and knows nothing of the vault schema. `Bytes` (`Uint8Array<ArrayBuffer>`) is the byte type used
throughout; bare `Uint8Array` admits `SharedArrayBuffer`, which WebCrypto will not accept as a
`BufferSource`.

### 4.1 Key hierarchy

```
master password (never stored, never transmitted, never logged)
      │
      │  PBKDF2-HMAC-SHA256, 600,000 iterations, 32-byte random salt (from the header)
      ▼
    KEK  (256-bit, non-extractable where possible)
      │
      │  AES-256-GCM unwrap of header.wrappedDek
      ▼
    DEK  (256-bit, random at vault creation, never changes unless the vault is re-keyed)
      │
      │  HKDF-SHA256, salt = 32 zero bytes, info = "vaultamark/v2/<purpose>"
      ├──► k_items   — bucket payload encryption
      ├──► k_thumbs  — thumbnail and stored-favicon encryption
      ├──► k_hmac    — bucket integrity tags
      └──► k_icons   — the stored name of a favicon, keyed by host (§10.1)
```

**Why two levels.** Changing the master password re-derives the KEK and re-wraps 32 bytes. Nothing
else is touched: no re-encryption of the vault, no sync storm, no window in which the vault is
half-converted. Phase 6 asserts this (bucket tags must be unchanged after a password change).

**Why HKDF subkeys.** No key is ever used for two purposes. A hypothetical weakness in the thumbnail
path cannot be turned into an oracle against the item path.

`k_icons` is the one subkey that names things rather than encrypting them: a favicon's file name is
`HMAC-SHA256(k_icons, host)` truncated to 16 bytes, so the set of names on Drive cannot be matched
against a list of guessed domains (§10.1). Its bytes are sealed under `k_thumbs` like any other
heavy-tier blob — naming and sealing are two purposes, so they are two keys.

**What each level is, concretely.** The KEK is a non-extractable `CryptoKey` — the raw bits never
exist as JavaScript-reachable bytes, which costs us nothing because the KEK's only job is the DEK.
The DEK is the opposite: 32 raw bytes, because it has to survive in `chrome.storage.session` across
service-worker restarts (D14) and a `CryptoKey` does not serialise into it. Subkeys are
non-extractable `CryptoKey`s again; `subkey()` derives 32 bits' worth of material, imports it, and
zeroes the intermediate buffer before it returns. `SUBKEY_INFO_PREFIX` carries the schema version, so
a future v3 vault derives entirely different subkeys from the same DEK for free.

### 4.2 KDF parameters

| Parameter | Value | Note |
| --- | --- | --- |
| Algorithm | PBKDF2-HMAC-SHA256 | WebCrypto-native, no dependency |
| Iterations | 600,000 | OWASP 2023 floor for PBKDF2-SHA256; ~350–700 ms on typical hardware |
| Salt | 32 random bytes | Per vault, in the header |
| Output | 256 bits | |

Parameters are read from the header at unlock, never hard-coded at the call site, so raising the
iteration count later is a header change plus a re-wrap, not a format break. The vault records the
parameters it was created with; when the app's recommended parameters exceed the stored ones, the UI
offers an in-place upgrade (re-derive KEK with the new count, re-wrap the DEK) — a post-1.0 nicety,
but the format supports it from v2.

**Parameters we refuse to read.** `deriveKek` throws `CorruptVaultError` for an unrecognised `alg`,
a salt that is not exactly 32 bytes, or an iteration count below `MIN_KDF_ITERATIONS` (100,000) or
above `MAX_KDF_ITERATIONS` (10,000,000). The floor is not defending against a rewritten header —
lowering the count there does not help an attacker, since the DEK was wrapped under the original KEK
and would simply fail to unwrap. It defends against an *imported* vault built by something else
with an indefensibly cheap KDF, which would otherwise leave the user weakly protected while every
screen said "unlocked".

The ceiling defends against the opposite: a count from an imported file is a number its author
chose, and the derivation is the password check, so nothing can stop it once it starts. PBKDF2 runs
for as long as it is told to, and Chrome queues every other PBKDF2 of the extension behind it —
unlock, a backup, a password change, another import — and keeps it running after the worker that
asked for it is gone (measured 2026-12-07, Chromium 159). 4,294,967,295 iterations took about seven
minutes on a fast machine and would take hours on a slow one, which outlasts the auto-lock and
leaves the vault unable to unlock until it ends or Chrome restarts. Ten million is about sixteen
times the default: six to twelve seconds at the table's 350–700 ms for 600,000. `parseVmv` and
the container check in `io/vault-file.ts` apply both bounds too, so a file is refused with its
other structural faults, before any derivation starts.

**Every shipped build writes 600,000**, so neither bound refuses a vault, a backup or a sync header
any of them wrote. **A future default above ten million would be refused** by every build that
carries this ceiling — its vaults would not unlock there and its backups would not import. Raising
the default past the ceiling is therefore a format break in all but name: the ceiling has to rise
in a release before the one that writes the new count, and the change is versioned as RELEASE.md
§4 versions a crypto parameter change.

**On Argon2id:** memory-hard KDFs are meaningfully better against offline cracking. We are not
adopting one for 1.0 because the only practical route in MV3 is a WASM build, which requires adding
`'wasm-unsafe-eval'` to the CSP. Trading a documented, enforced, reviewable CSP for a KDF upgrade is
a bad deal against our threat model, where the primary adversary is a person with access to a device,
not a cluster. Revisit in backlog item B7 if a compiled-to-JS or native option appears.

### 4.3 Envelope format

`seal(key, plaintext, aad)` produces:

```
byte 0        : format version (0x02)
bytes 1..12   : IV (96-bit, from crypto.getRandomValues, fresh per operation)
bytes 13..N   : AES-256-GCM ciphertext ‖ 128-bit tag
```

AAD is the UTF-8 encoding of canonical JSON:

```jsonc
{ "v": 2, "purpose": "bucket", "id": "7" }
// or "thumb"/"<itemId>", "base"/"", "export"/"", "conflicts"/"", "history"/""
```

`conflicts` was added in Phase 7 for `vm.conflicts` (§5.1). It is a purpose of its own rather than a
second slot under `base` because the two hold different shapes with different lifetimes, and a purpose
is exactly the thing that stops one being opened as the other. `history` was added for the sealed
copy of the history-cleanup queue (`vm.historyQueue` in `storage.local`, §9) for the same reason, and
like `icon` it needed no `SCHEMA_VERSION` bump: `purpose` is a field of the AAD beside `v`, so a new
one leaves every existing seal valid.

The AAD is rebuilt field by field, never stringified from the caller's object: JSON key order follows
insertion order, so an AAD constructed with its fields in a different order would produce different
bytes and fail to authenticate a blob that is perfectly valid.

Binding the AAD prevents a bucket ciphertext being replayed into a different bucket slot, or a
thumbnail blob being served as a bucket. `open()` throws `CorruptVaultError` on any tag failure
except the DEK unwrap, which throws `WrongPasswordError`.

| Failure | Thrown by | Error |
| --- | --- | --- |
| GCM tag fails on `header.wrappedDek` | `unwrapDek` | `WrongPasswordError` |
| The same, on a computer whose own password change another computer's replaced (§6.3) | `VaultRepository` | `PasswordChangedElsewhereError`, a `WrongPasswordError` |
| `wrappedDek` is malformed (bad base64url, IV ≠ 12 B, ct ≠ 48 B) | `unwrapDek` | `CorruptVaultError` |
| GCM tag fails on any sealed blob | `open`, `gcmDecrypt` | `CorruptVaultError` |
| AAD does not match the one the blob was sealed with | `open` | `CorruptVaultError` |
| Version byte ≠ `0x02`, or blob shorter than 29 bytes of framing | `open` | `CorruptVaultError` |
| Padding, gzip or UTF-8 does not decode | `unpad`, `gunzip`, `utf8Decode` | `CorruptVaultError` |
| Header declares a schema version we do not know | vault layer (Phase 3) | `UnsupportedSchemaError` |

**`header.wrappedDek` is not an envelope.** It is a bare `{ iv, ct }` pair — 12-byte IV, 48-byte
ciphertext-plus-tag, both base64url — with **no version byte and no AAD**, because it is read before
we know anything at all, and its shape is fixed by the header format (§3.1). Everything else in the
vault goes through `seal`/`open`.

Random 96-bit IVs are safe here by a wide margin: GCM's birthday bound becomes a concern around 2³²
encryptions under one key, and a heavy user commits on the order of 10⁵ bucket writes in a decade.

**Known-answer tests.** `gcmEncrypt`/`gcmDecrypt` are exported precisely so the NIST-referenced GCM
vectors — which pin an IV and a raw AAD, and so cannot go through `seal` — run through the code the
product uses rather than through `crypto.subtle` directly, where a green test would only prove the
platform works. `test/fixtures/gcm-vectors.json` also pins one blob in our own envelope format: if
that test fails, the wire format changed, and a wire-format change needs a `SCHEMA_VERSION` bump and
a migration, not a regenerated fixture.

### 4.4 Compression and padding

Write order is **gzip → pad → seal**.

1. `gzip` the JSON payload with `CompressionStream('gzip')`. Typical bookmark JSON compresses 3–4×,
   which is what makes the `storage.sync` tier viable.
2. **Pad** the compressed bytes to a 256-byte boundary: prepend a 4-byte little-endian length, append
   zero bytes to the next multiple of 256. This coarsens the length side-channel — an observer sees
   "this bucket is 1.75 KB" instead of "this bucket contains exactly a 47-character URL".
3. `seal` with the purpose key.

Padded length is `ceil((4 + n) / 256) * 256`. A payload whose framed length already sits exactly on a
boundary gets no extra block: that case leaks "the length is a multiple of 256", which is a far
smaller signal than the bytes a whole spare block would cost across every bucket of a synced vault.
An empty payload still occupies one block, because the length prefix has to live somewhere.

Read reverses it. Padding is applied *after* compression because padding before compression would be
compressed away. `unpad` checks every structural expectation — a positive multiple of 256, a declared
length that fits — and treats a violation as corruption.

**Thumbnails are padded but not gzipped** (§14). A WebP is already entropy-coded, so deflating it
spends CPU to grow the payload by the size of a gzip header. The padding stays, because it is doing
different work: it is what keeps the stored length from being a fingerprint of the exact image.

### 4.5 Wiping

`src/crypto/wipe.ts` provides `zero(u8)` and a `Secret<T>` wrapper with `dispose()`. JavaScript gives
**no guarantee** that a value is unrecoverable from memory: strings are immutable and may be copied
by the GC, and `CryptoKey` internals are opaque. We therefore:

- keep raw key material in `Uint8Array`, never in `string`, wherever we control it
- zero those arrays on lock
- clear `chrome.storage.session` on lock
- never write key material to `storage.local` or `storage.sync`
- state the limitation plainly in `SECURITY.md` rather than implying a guarantee we cannot make

`Secret<T>` earns its place not by making bytes unrecoverable — it cannot — but by making a forgotten
release *visible*: a `Secret` still readable after `lock()` shows up in a diff, where a stray
`Uint8Array` in a module-scope variable does not. `dispose()` is idempotent, because MV3 races a lock
alarm against a user click as a matter of routine, and reading a disposed `Secret` throws rather than
handing back stale bytes. The default disposer zeroes a `Uint8Array` and does nothing else for
anything else; a `CryptoKey` has nothing we can reach into, and the code does not pretend otherwise.

### 4.6 Password policy

`src/crypto/password.ts` estimates strength from length, character-class variety, a bundled
~2,000-entry common-password list (compressed asset, no network), and repeat/sequence detection.
Hard minimum 10 characters. Below "good", the create-vault button stays enabled but requires a
second confirmation. We never block a user from their own choice; we make sure they made it knowingly.

The hard minimum is enforced in `VaultRepository.create()` and `changePassword()`, which throw
`WeakPasswordError` — not only in the UI. There is no recovery, so a vault created through some later
code path that forgot to check would be permanently weak, and the one place that cannot forget is the
one that writes the header. `passwordLength()` is the single definition of the count, so the floor and
the meter cannot disagree; it counts **code points**, which is why ten emoji are ten characters.

`estimateStrength(password)` returns `{ score: 0–4, bits, warnings, meetsMinimumLength, acceptable }`.
Warnings are **machine-readable codes** — `too-short`, `common-password`, `common-password-variant`,
`single-character-class`, `repeated-characters`, `sequential-characters`, `keyboard-pattern`,
`year-like` — never sentences: user-facing text belongs in `_locales`, and `src/` is where it must
not appear. Length is counted in code points, so ten emoji are ten characters. Pattern penalties are
multiplicative (a long passphrase that happens to contain "2024" is not punished like a short
password that is nothing but a pattern); a hit on the common-password list *caps* the estimate
instead, because a known password has no entropy worth the name whatever its character classes claim.

The list is checked case-insensitively and after leet substitution and trailing-digit stripping, so
`P@ssw0rd!!` is recognised as `password`. It ships as `src/crypto/data/common-passwords.ts` — the
newline-separated list, gzipped and base64url-encoded, decompressed lazily on the first call and
memoized — generated from the human-readable `src/crypto/data/common-passwords.txt` by
`scripts/gen-common-passwords.mjs`. The list is mechanically constructed from a curated core plus the
suffixes people actually append, **not** a breach dump: vendoring someone else's corpus of unclear
provenance into a GPL package, for a strength hint, is not a trade worth making. A test regenerates
the list and decompresses the shipped asset, so the three artefacts cannot drift apart.

---

## 5. Storage layout

### 5.1 `chrome.storage.local` — the working copy

| Key | Contents | Encrypted |
| --- | --- | --- |
| `vm.meta` | `VaultHeader` | no (by necessity) |
| `vm.buckets.<i>` | sealed bucket payload (single value, no part splitting locally) | yes (`k_items`) |
| `vm.base` | sealed merge base (item set as of the last successful sync) | yes (`k_items`) |
| `vm.baseMeta` | `{ lastSyncedRev, providerId, syncedAt, remoteHash, kdfSalt }` (§6.2) | no (no content) |
| `vm.pastSalts` | `kdf.salt` of each wrapping of the DEK this install has replaced, latest last, at most 32 (§6.3) | no (a salt is public) |
| `vm.pushStarted` | `{ providerId, over, overVersion, rev, touched }`: a push this install began writing and has not seen land — the stamp it pushed over, Drive's `version` of the file it pushed over (`null` on Chrome sync and for a push that created the file), the revision it carried, and the indices of the buckets a Chrome-sync push writes or removes parts of (empty on Drive) (§6.3) | no (no content) |
| `vm.waitingOn` | `{ providerId, stamp, since, seen }`: a synced copy this install's syncs have found torn or unreadable — the provider, the stamp they found it under (a fingerprint of the remote — on Chrome sync of everything the vault has in the area — never its contents), the time the wait is measured from, and the latest time a sync here found it so (§6.3) | no (no content) |
| `vm.clockSeen` | the latest reading of this install's clock the worker has noted: a number, written — while a vault exists — by a sync (the vault locked or not), a start of the worker or a wake from idle, the housekeeping alarm, or a lock, whichever finds the clock an hour or more past it. Never moved back: one taken while the clock ran ahead stays until the clock passes it, through any number of syncs, and only a destroy removes it. An adoption over this vault keeps it: it is a reading of this install's clock, not of the vault the adoption erases (§6.3, §6.5.1) | no (no content) |
| `vm.settings` | UI/behaviour settings: theme, idle timeout, provider id, toggles. An adoption over this vault keeps it, and lays the adopted vault's record over it (§6.5.1, §6.7) | no (no vault content) |
| `vm.setAside` | what a repair at unlock replaced (§5.4.2): `{ <storage key>: <value as it was stored> }` for `vm.meta`, each bucket whose header entry the repair rebuilt, and each bucket stored in a slot the repaired header still lists as empty — a byte-exact copy, written before the repair. Local only, never synced, read by nothing in this release; kept until a destroy or an adoption over this vault erases it, or a later repair replaces it | the buckets are (`k_items`), the header is what `vm.meta` is |
| `vm.repairNotice` | `{ missing, evicted }`: a repair at unlock (§5.4.2) the person has not been told about yet — `evicted` when it removed cached pictures or icons to make its room — written in the same `set` as the repaired header, and, with `evicted`, by a repair short of room before it removes anything; taken off by the next password unlock that opens a session, which says it. Local only, never synced; kept until then, or until a destroy or an adoption over this vault erases it | no (no content) |
| `vm.ownWrapping` | the `kdf.salt` of the wrapping of the DEK the last password change on this install made, while no push has begun to carry it: written before that change's header reaches `vm.meta`, and taken off before the first byte of a push carrying it, ahead of `vm.pushStarted`. Read by a sync's merge, to tell a password change made here and never offered to the sync area from a wrapping taken from another computer (§6.3). Local only, never synced; erased by a destroy or an adoption over this vault | no (a salt is public) |
| `vm.passwordNotice` | `{ salt }`: a password change made here that another computer's replaced before it was synced, and the wrapping that replaced it (§6.3) — written by the merge that took it, before its push, and moved by a later sync's merge that replaces that wrapping with another computer's — never by a migration's adoption. Read when a password is checked against `vm.meta`'s wrapping: a wrong one, while `salt` names that wrapping, is answered as a password changed on another computer. Taken off by a password found right for the wrapping it names — an unlock with no such notice writes nothing; erased by a destroy or an adoption over this vault. Local only, never synced | no (a salt is public) |
| — | *no key holds a bookmark's URL, host or title outside the sealed buckets* | — |
| `vm.thumbs.<itemId>` | sealed thumbnail bytes | yes (`k_thumbs`) |
| `vm.thumbsLru` | `{ itemId: lastViewedMs }` | no |
| `vm.thumbsOnDrive.<itemId>` | `digest`: for one picture, base64url of the SHA-256 of the sealed bytes Drive last answered for it — an upload Drive accepted, or a download Drive served. One key per entry, so a note writes its own entry and nothing else: one map rewritten whole at every note came to some 180 MB of writes for the first notes of 2,000 pictures. Written by the Drive provider and by nothing else, and only for a request made on the Drive connection still on record (`vm.drive`, §13.3); an item's entry goes before its Drive file is deleted, or at the housekeeping sweep once the item has left the vault, whether this computer still holds the picture or not (§14.6), and every entry when the Drive copy is deleted, the connection forgotten or the folder found gone (§13.6). Read by two things, both short of room: a repair at unlock (§5.4.2) and a save of the vault (§5.1), which take the cached pictures these entries prove Drive holds before any other. Local only, never synced | no (the ids `vm.thumbsLru` already holds; a digest of ciphertext) |
| `vm.icons.<name>` | sealed favicon bytes, one per host; `name` is keyed (§10.1) | yes (`k_thumbs`) |
| `vm.iconsLru` | `{ name: lastShownMs }` | no (the names are HMACs) |
| `vm.iconsOnDrive.<name>` | `digest`: the same as `vm.thumbsOnDrive.<itemId>`, for one stored favicon (§10.1) | no (the names are HMACs; a digest of ciphertext) |
| `vm.conflicts` | sealed pending-conflict records | yes (`k_items`) |
| `vm.rollback` | sealed pre-replace-import snapshot (§11) | yes (`k_items`) |
| `vm.rollbackMeta` | `{ createdAt, expiresAt }` | no (no content) |
| `vm.onboarding` | `{ completedAt, step, incognitoSkipped }` (§12.5). An adoption over this vault keeps it: it is the person at this computer's progress, not the vault's (§6.5.1) | no (no content) |
| `vm.historyQueue` | the hosts the incognito fallback queued for a history cleanup (§9), sealed: base64url of a JSON array of hostnames under AAD purpose `history`, id `''`. Written beside the session area's copy by an open in a normal window with *Clear this site from my history afterwards* ticked; removed by the lock that drains the queue, or by the drain after the next unlock. What a session that ended with no drain — Chrome closed, an update, a panic lock — left for the next one. Local only, never synced; erased unread by a destroy or an adoption over this vault | yes (`k_items`) |
| `vm.drive` | Drive linkage: mode, account address, folder/file ids, and the **sealed** refresh token (§13.2) | the token only (`k_items`) |

Every sealed value is stored as **base64url**, not as a `Uint8Array`. `chrome.storage.local`
JSON-serialises what it is given, so a byte array comes back as `{"0":12,"1":…}` — roughly five bytes
of quota per byte of ciphertext, and a silent shape change on the way out.

`vm.settings` holds `theme`, `idleTimeoutMinutes`, `providerId`, `lockOnBrowserBlur`,
`stripTrackingParams`, `reuseIncognitoWindow`, `clearHistoryOnLock`, `quickClose`,
`localThumbnails`, `thumbnailsOffered`, `sortBy`, the toolbar's appearance (`toolbarIcon`,
`toolbarTitle` — §16), the
manager's two column widths (`sidebarWidth`, `detailWidth`) and the quick menu's tab (`popupView` —
§19). It is deliberately plaintext and
deliberately incapable of holding vault content: the lock screen has to honour the theme, and the
auto-lock alarm has to be armed, before any key exists.

It is **half** of the settings, and the other half travels with the vault (§6.7). The preferences
that describe how the *vault* behaves — theme, idle timeout, lock-on-blur, the tracking strip, the
incognito-window reuse, the two history toggles and the sort order — are recorded inside the
ciphertext, so a second Chrome profile that adopts the synced vault arrives with them already set.
`sidebarWidth`, `detailWidth`, `providerId`, `localThumbnails`, `thumbnailsOffered`, `toolbarIcon`,
`toolbarTitle` and `popupView` stay here and
only here, because a column width describes a screen, a provider id describes this profile's
connection, "keep preview pictures on this device only" describes this computer's disk, and a
toolbar button describes a screen again: a laptop
must not inherit a desktop's columns, a profile with no Drive token must not be told to use Drive,
a machine that opted into local-only pictures has not opted the others in, and one computer being
in a shared office is the whole reason its toolbar was changed and no reason at all to change every
other one.

`sortBy` names one of six orders. Five are derived from a field of the item — date added, date
modified, title, recently opened, most opened — and the sixth, **`manual`** (Phase 12), reads
`item.order`, the fractional index the model has maintained since Phase 3 and which nothing
displayed until reordering arrived. That is what makes dragging a bookmark to a *position* mean
anything: under a derived order the list re-sorts itself on the next reload, so a drop between two
rows would be a gesture with no effect and no explanation. The manager therefore withdraws the
gesture rather than making it a no-op — reordering is offered only under `manual`, inside a folder,
with the search box empty, because order keys are unique within a parent and every cross-folder view
(a search, a tag filter, "Untagged") interleaves parents. Inside a folder there is one more line
a position stays on its own side of: the listing draws subfolders before bookmarks whatever their
keys say, and the two kinds share one key order, so a subfolder's key can sit anywhere among the
bookmarks'. A bookmark is therefore offered positions among the bookmarks and a folder among the
folders, a drag carrying both is offered none (only a folder to drop into), and Alt+↑ on the first
bookmark stays where it is, as it does on the first row. Alt+arrow on a selection holding both kinds
steps by its edge row — the first going up, the last going down — and stops where that row would
cross the line; the rest of the block goes to the same place in key order, so its rows of the other
kind land wherever that key falls among their own. A position is named by a row of the moved
block's own kind — *before* the next one (`MOVE_ITEMS`'s `beforeId`) wherever there is one, *after*
the last one only at the end of its kind — never by the row drawn above it, which for the first
bookmark is the last folder and names wherever that folder's key happens to be. A move that leaves
the folder drawn as it was — a drop back onto the rows' own place, or into the folder they already
end — is not made at all. Comparing keys cannot tell: the key minted for the same place is often not
the one the item has, because a deleted neighbour leaves a gap and a subfolder's key can sit among
the bookmarks' where no listing shows it. So the worker compares the folder as `manual` draws it,
folders first, before and after; when nothing moved it writes nothing, no revision and no sync, and
`MOVE_ITEMS` answers 0, to which the manager says nothing. The folder **tree**
offers no position at all. It is drawn A–Z at every level whatever the list is sorted by, so a line
between two of its folders would be a place it can never show: a folder dropped on a folder there
goes *into* it, over the whole row, and the keyboard's way to the same move is the toolbar's *Move
to…*. Where a folder sits among its siblings is set in the list — inside its parent, under `manual`
— and read by the list and the toolbar menu's *Folders* tab (§19), never by the tree. Keyboard
equivalent: **Alt+↑ / Alt+↓**, in the list. `manual` is deliberately not the default — a fresh
vault has never been arranged, so it would present the order things happened to be added in as a
choice somebody made.

`sortBy` is one order for the whole manager rather than one per folder, and that is a privacy
decision rather than a simplification. A per-folder preference has to be keyed by folder id, and
this file is plaintext, so it would put a map of folder ids on disk — leaking how many folders a
vault has and which of them are used. Small, but exactly the shape INV-6 exists to keep out of
`storage.local`. The same reasoning rules out user-defined saved filters: a saved filter is a query
string the user composed out of their own bookmarks, and there is nowhere plaintext to keep one.
Reading it never throws — a corrupted blob falls back to defaults field by field, because a bad theme
value must not be able to keep someone out of their vault.

The column widths are the line that reasoning draws, seen from the other side: a width describes the
window, not what is in it, so it says nothing about the vault however carefully it is read. Both are
clamped into range on the way in *and* on the way out — a stored width is only as trustworthy as the
last thing that wrote it, and a column of −4,000 px is a manager that cannot be used again without
clearing storage by hand.

`clearHistoryOnLock` and `quickClose` (§12) are the two settings here that delete data *outside* the
vault, and both are off by default. They are booleans about behaviour: the domains they act on are
derived from the decrypted vault at the moment they run and never written down, which is what keeps
a feature whose whole subject is "which sites are in your vault" on the right side of INV-6.

`idleTimeoutMinutes` is in minutes, defaults to **10**, and **`0` means "never auto-lock"** — the
value the UI offers as *Never*. A negative or non-finite value is corruption and falls back to the
default. "Never" is not "stay unlocked forever": `chrome.storage.session` is memory-backed and clears
when the browser exits, so the vault still locks on restart (§5.5, D14).

`destroy()` enumerates every `vm.` key rather than deleting a fixed list. A key added by a later
phase and forgotten there would leave sealed vault content on disk after the user asked for it to be
gone, which is the one outcome `destroy()` exists to prevent.

**Destroying also removes the synced copy, by default** (maintainer-reported after Phase 11). For a
long time it did not, and the consequence was worse than an incomplete erase. The profile came back
offering to *adopt* the vault it had just been told to destroy (`adoptable` is a `peek()`, and the
sync area still held one), and a replacement created with the same master password could never open
those bytes — a new vault is a new random DEK, which is exactly what `create` means — so the two
deadlocked on `VaultMismatch` forever, on the one code path whose entire promise is that afterwards
there is nothing left.

`DESTROY_VAULT` therefore carries `deleteRemote`, defaulting to **true**, and the router clears the
backend **before** the local erase: on Drive the file ids and the sealed refresh token live under
`vm.drive` in `storage.local`, so the other order would leave an orphaned folder in the user's Drive
that nothing here could still find. The remote step is best-effort and never blocks the local one —
a destroy that could not be completed offline would be the wrong kind of safe — and the response
reports which of the three things happened (removed / left on purpose / could not be reached) so the
screen says a true sentence rather than a reassuring one. The manager says it on the page's live
region, not on the settings screen the button is on: the destroy ends with a `SESSION_LOCKED`, which
has repainted that screen away before the answer arrives, and for a long time none of the three
sentences was ever on screen. "Could not be reached" stays up until something else is said; the
other two are confirmations and clear themselves. Unticking the box is offered for the case
it is actually for: another computer is still using the vault and its copy should survive.

**A lock does not split a destroy in two.** The vault has to be open, and that is checked **before**
the synced copy is touched; past that check the destroy finishes, whatever locks in the meantime.
Both halves used to hang on the local erase alone, which ran last and refused a locked vault, so a
destroy arriving on one was refused with its synced copy already gone, and a lock landing while that
copy was being removed — Drive's round trip, an idle timeout, the panic shortcut — left the same
half: nothing in sync, the vault still here, and a manager that could only say it was locked. A lock
is not a change of mind and an erase needs no key, so the erase goes ahead without one — after that
lock has finished, because a lock saves what is pending and a save landing after the erase would
leave a bucket and a header on a profile just told it had none. A destroy refused for a locked vault
says that nothing was erased, here or from sync, on the same live region. A panic lock closes the
manager as well (§7.4), and with it the sentence; the erase it landed in still finishes.

**Nor does a write already under way.** A save is sealed first and written after — an add's, the
coalescing timer's, a sync's merge — and a destroy that erased in between had that bucket and the
header written back after the erase: a profile holding a header and no vault, which neither unlocks
nor takes a new vault, and which a repair at unlock (§5.4.2) would rebuild part of the destroyed
vault from. So the erase waits for every write the repository has begun before it removes anything
— and for every write of a repository a panic lock took from the destroy meanwhile. That lock is the
one that does not wait for a save already being sealed: it drops the key and leaves the save to
land, which is right for a lock and was wrong inside a destroy, whose erase then found no vault open,
ran at once, and had the save land after it. Nothing new begins by then: the repository has dropped
its keys, so a flush finds nothing to write and an edit is refused. And the destroy has the sync
engine to itself (§6.6), from the synced copy's removal to the local erase: a sync already running
finishes first, and whatever it writes — the base, a conflict, the record of a push (§6.3) — lands
before the erase and goes with it, as its push lands before the synced copy is removed; a sync asked
for meanwhile waits, and finds no vault.

**Nor does a picture or an icon being stored.** The heavy tier seals with a cipher the repository
lends (§10.1, §14.6), and the key in it outlives the lock a destroy makes: a preview still being
sealed after its capture, or a preview or an icon still arriving from Drive, was written — sealed —
after the erase, with its LRU entry. Waiting for them is not an option, since a download is a
network round trip. So every erase moves a count on before it lists what to remove, a cipher
carries the count it was lent under, and a picture, an icon or an LRU entry is written only while
the two agree — checked in the tick the write is issued. One issued before the erase began lands
first and is removed with the rest, because `storage.local` takes operations in the order they were
issued. An adoption over the vault (§6.5.1) erases too, and the replaced vault's pictures stand
down the same way.

`chrome.storage.local` has a ~10 MB quota unless `unlimitedStorage` is requested. We deliberately do
**not** request it: VaultaMark's permission set produces no install-time warning today, and we intend
to keep it that way.

**Decision:** 1.0 clamps the thumbnail cache to **8 MB**, evicting least-recently-viewed first. Drive
is the system of record for thumbnails; the local copy is only a cache, so eviction costs a re-fetch,
not data. If a future release adds `unlimitedStorage`, the cap becomes user-configurable
(25 / 100 / 500 MB).

The stored favicons (§10.1) get **1 MB** of the same budget, on the same terms and with their own
LRU. Two caches rather than one shared cap, because they are not interchangeable: an evicted picture
costs one round trip for one item, while an evicted icon costs one for every row on that host, and a
vault whose pictures filled the cache would leave a restored profile looking exactly as it did
before this feature existed.

**The caches give way to the vault.** The two caps together left 1 MB of the 10 for everything else,
and everything else is chiefly the vault stored twice — the buckets and the merge base — and three
times for a day after a replace import. A Drive vault with both caches full filled that megabyte at
about 4,000 bookmarks (measured 2026-12-07 against `test/mocks/chrome.ts`, which counts as Chrome
does; real vaults compress differently), and past it every save was refused: the change stayed in
memory, a sync stopped at its first step, and a lock dropped it. So the caps are ceilings, and two
rules keep the vault's room:

- **The room.** The two caches together keep no more than `QUOTA_BYTES` less half again of
  everything else stored, less 256 KB: `QUOTA_BYTES − 1.5 × other − 256 KB`, where `other` is
  `getBytesInUse(null)` less the bytes of `vm.thumbs.*` and `vm.icons.*`. What that leaves free is
  the vault's to grow into — by half again, an import or a replace import's undo, plus a quarter of
  a megabyte — before a cache write measures again. Below about 2,000 bookmarks the 8 MB and 1 MB
  caps are the smaller numbers and nothing changes; above, the caches keep less as the vault grows.
  It is measured by the pass the caps already run after every cache write (§14.6): the icons are
  brought under the smaller of their cap and the room, then the pictures under the smaller of theirs
  and what the room leaves beside the icons — pictures give way first, for the reason above — each
  cache least recently viewed (or shown) first. Chrome naming no `QUOTA_BYTES` leaves the caps alone
  in force. The pass runs on every tier: on the Chrome tier it evicts what the caps would, a picture
  kept on this device only being a loss its opt-in already accepts (§14.4), and with Chrome sync's
  vault held small by its own quota (§5.3) the room rarely binds there.
- **A save refused for room** — the vault grew faster than the caches were measured, as an import
  with no picture viewed during it does — takes its room from the caches by the rule a repair short
  of room does (§5.4.2), and is made once more. A save is a `set` of the buckets with their header,
  the merge base, the pending conflicts, a replace import's undo, or a push's record that it has
  started (`vm.pushStarted`, §6.3), and *refused for room* is Chrome's `quota exceeded`. The room
  taken is what the save would add, plus the 16 KB margin: what Drive is on record as holding first,
  then the rest, pictures before icons, each least recently viewed first. Only with Drive the
  provider in force: on the Chrome tier nothing cached has a second copy, and a save removes nothing,
  as a repair does not. A measurement that finds room, or cannot be made, removes nothing either.
  The second attempt is made whatever was removed, and its answer is the save's. Once a save that
  took room has landed, the caches are brought within the room by the first rule's pass, so what is
  left free is the room rather than the margin.

**Why the push's record is a save, and why a save leaves the room behind it.** Just enough, alone,
left `storage.local` the margin from full, and the saves after it spent the margin. The push's
record — a sync's first write, and a new key each time — was then refused while every save before it
still landed: a sync failed at every retry and the change stayed off Drive, beside caches holding
megabytes that could have given way (measured 2026-12-08 against `test/mocks/chrome.ts`). The pass
after the save ends that state; the record making its own room covers a storage the saves walked
down to its last bytes without one of them being refused.

A **capture's write refused for room** — a picture an add or a refresh captured (§14.1), or a site's
icon (§10.1) — has the caches brought within the room first, which is what the pass after the write
would have done had there been room for it, and is written once more. On every tier, as the pass
runs on every tier. Refused again, or for anything else, the capture fails as before (§14.6).

What is left is the vault alone, stored twice, filling the 10 MB: tens of thousands of bookmarks,
well past the 5,000 PLAN targets. None of this is a format change: the caches are local-only and
lossy by design (§14.6), and on the Drive tier what they give up comes back from Drive when it is
next looked at — shown even when there is no room to keep it (§14.6, §10.1).

### 5.2 `chrome.storage.sync` — the ChromeSyncProvider transport

| Key | Contents |
| --- | --- |
| `vm.s.meta` | `VaultHeader` (JSON, plaintext header — same as local) |
| `vm.s.b<i>.<p>` | part `p` of bucket `i`, base64url of the sealed bytes |

Chrome's documented limits:

| Limit | Value |
| --- | --- |
| `QUOTA_BYTES` | 102,400 |
| `QUOTA_BYTES_PER_ITEM` | 8,192 (key + JSON-stringified value) |
| `MAX_ITEMS` | 512 |
| `MAX_WRITE_OPERATIONS_PER_HOUR` | 1,800 |
| `MAX_WRITE_OPERATIONS_PER_MINUTE` | 120 |

Our budget: **7,600 characters of base64url per part**, leaving headroom for the key name and JSON
quoting. Write-rate governor caps us at **100 writes/minute and 1,400/hour**, well under Chrome's
limits, with an exponential-backoff queue when the budget is exhausted. A part is written only when
its bucket's plaintext HMAC tag changed.

### 5.3 Capacity math

Per bookmark, typical:

| Field | Bytes (JSON, uncompressed) |
| --- | --- |
| `id` (UUID) | 44 |
| `url` | ~70 |
| `title` | ~50 |
| `tags` (2 short tags) | ~25 |
| `note` (usually empty) | 0–200 |
| timestamps, `rev`, `order`, `type`, `parentId` | ~90 |
| **Total** | **~280 (no note), ~400 (with a short note)** |

gzip on a homogeneous array of such records reliably reaches 3.5–4× (shared keys, shared URL
prefixes). Call it **~75 bytes compressed per bookmark**.

base64url expands by 4/3, and padding adds ≤ 256 bytes per bucket. With 16 buckets:

```
usable sync bytes            = 102,400
  − header (vm.s.meta, 16 buckets)   ≈ 1,400
  − base64 overhead (÷ 1.333)        → 75,750 sealed bytes
  − per-bucket envelope (13 B × 16)  ≈ 208
  − padding waste (≤128 B avg × 16)  ≈ 2,048
  ≈ 73,500 bytes of compressed payload
  ÷ 75 bytes per bookmark
  ≈ 980 bookmarks
```

**Measured, Phase 7.** `test/integration/sync-capacity.test.ts` builds a fixture of plausible
bookmarks — varied hosts, varied slugs, a title of a few words, two short tags, no note — seals them
with the real codec and pushes them through the real provider into a mock enforcing Chrome's actual
limits, until the quota refuses another batch. It reaches **1,100 bookmarks** in ~100 KB, crossing the
70 % warning at ~800.

The derivation above is therefore conservative by about 12 %, which is the right direction to be
wrong in. The published numbers stay where they are:

**Documented ceilings:** ~600 bookmarks comfortable, ~1,000 hard. The gap between the measured 1,100
and the quoted 600 is deliberate and is not slack for its own sake — the fixture carries no notes, and
a note is up to 4 KB. A vault where one bookmark in ten has a paragraph attached hits the ceiling
several hundred bookmarks earlier, and the number a user is given has to be the one that holds for
their vault rather than for the fixture. **Warn at 70 % of `QUOTA_BYTES`, with a "connect Drive" CTA,
and again at 95 %, where Settings → Sync's bar turns red — a warning, not a block.** Adds, edits and
deletes go on as before. Only when a push no longer fits does anything stop: the provider measures
what it would write before writing any of it, refuses with `QuotaExceeded` (`QUOTA_EXCEEDED` on the
wire), and the sync status says Chrome sync storage is full and to delete some bookmarks or connect
Drive. The bar then leaves it at that: "almost full" is not said under "full". Nothing is written,
so the synced copy stays whole at its last revision, and the changes stay on this computer until a
push fits again. The one place 95 % refuses anything is a move from Drive to Chrome sync (§6.6),
which does not start a vault already past it.

On Google Drive the bar is the whole account's storage, of which the vault is a small part. So there
is no warning at 70 %, and the one at 95 % and the error name Drive and say to free up space there.

Note also `MAX_ITEMS = 512`: at 7,600 chars/part, 512 parts would be 3.9 MB — the byte quota binds
first, so item count is never the limiting factor.

### 5.4 Bucketing

```
bucketOf(itemId, bucketCount) = SHA-256(itemId)[0..4] as big-endian uint32 % bucketCount
```

- Deterministic, so every device agrees without coordination.
- Uniform, so buckets stay balanced without rebalancing logic for normal growth.
- Independent of item content, so renaming a bookmark never moves it between buckets.

Items are sorted by id **inside** a bucket, so the same item set always serialises to the same bytes
— which is what the header's integrity tag depends on (§3.1).

`bucketCount` starts at 16 and doubles when the largest bucket exceeds 60 % of the per-part budget ×
parts, which in practice means a full rewrite roughly once per 1,000 items. A rebalance is a single
atomic commit that bumps `vaultRev` and rewrites everything; it is rare and is treated as a normal
(if large) sync push.

### 5.4.1 Writing: dirty tracking and ordering

`VaultRepository` keeps an item-id → bucket-index map (a SHA-256 per id, cached because it never
changes for an id) and a dirty set. A mutation marks the buckets its changed items belong to; a
300 ms coalescer then re-seals **only those** buckets, so a burst of edits is one write rather than
one per keystroke. An edit that changes nothing returns no changed items, marks nothing dirty, and
costs no write — otherwise a no-op would spend one of the 120 writes a minute buys and manufacture a
merge conflict out of nothing.

**The buckets and the header are written in one `storage.local.set`.** Each bucket has one key,
overwritten in place, so there is no previous revision of it for a lagging header to point at: a
bucket stored without its header fails the integrity tag on every later open, a header stored
without its bucket lists one that is not there, and a vault that will not open cannot be unlocked,
adopted over or destroyed from inside the extension. Chrome writes the keys of one `set` as a single
LevelDB batch, so a worker that dies mid-flush leaves the old revision whole or the new one whole.
This section used to say "buckets before the header", on the reasoning that the tag would detect
the gap — which it does, by refusing the vault for good. Vaults that 1.2.3 and earlier left torn
that way are repaired at the next password unlock (§5.4.2).

Buckets that became empty are **removed after** that call, because no single call both sets and
removes. Stopped in between, the header already says the bucket is empty, so no open reads it, and
the stale bytes are overwritten or removed the next time that bucket is written. A write that fails
leaves its buckets dirty rather than dropping them, so the next flush retries instead of leaving
`storage.local` a revision behind permanently.

The push to a provider is a different write with a different answer (§6.3): a push is several calls
that other computers can see between, and a torn remote is waited for until the computer whose
push it is finishes it — so there the order stays buckets first, header last.

`lock()` flushes pending writes first by default — losing the last thing a user typed to a lock timer
is a bug, not a security feature. Panic-lock (Phase 4) passes `flush: false`, where being immediate
is the whole point.

### 5.4.2 Repair at unlock: vaults the old flush left torn

Up to and including 1.2.3, a flush was three `storage.local` calls: the dirty buckets in one `set`,
the buckets that came out empty in one `remove`, then the header in a second `set`. A worker that
ended between two of them left a vault that no longer matched its header, and nothing in the
extension could get past one that refused to open. §5.4.1's one-call write stops new ones; this is
what happens to the ones already on disk (maintainer decision 4, 2026-12-04: *repair at unlock*).
No format changes: the repair writes a header of the shape every build writes.

**What the old flush could leave.** Each call is one LevelDB batch, so a cut falls between calls,
never inside one: after the first, or after the second.

| | Left by | Until now | At a password unlock now |
| --- | --- | --- | --- |
| **A** a stored bucket whose tag is not its entry's | a bucket rewritten in place, header not written | *"Integrity tag does not match"* on every open | **taken**: its tag and part count go into the header |
| **B** a bucket the header lists, not stored | a bucket emptied and removed, header not written | *"lists bucket i, which is not stored"* on every open | **rebuilt as empty**, and the person is told that items may be missing |
| **C** a stored bucket the header says is empty, holding an item newer than its entry | a bucket written for the first time, header not written | ignored on open, and its items overwritten by the next write to it | **taken**, like A |
| **C′** a stored bucket the header says is empty, holding nothing newer than its entry | the same first write, of items that kept older revisions (below); or §5.4.1's emptied bucket not yet removed | ignored on open, and overwritten by the next write to it | **ignored** — and when a repair runs, **kept aside**, and the person told that items may be missing |
| **D** a bucket that was to be emptied, still stored | a cut after the first call, when a removal was to follow | opens: its bytes still match the old header | **nothing to do**: what the write was removing stays — undone, not lost |

A cut after the first call leaves A, C and D together; after the second, A, B and C. A flush that only
emptied buckets had no first call, and one that only changed the header — a password change — was
one call. The same shapes are what two repositories writing one vault in one 1.2.3 worker could
leave (a header written from a bucket table another one had moved on from), and they are repaired
the same way.

**B is rebuilt as empty because only an emptied bucket was ever removed.** The old flush removed a
bucket when its new contents were nothing — a purge's tombstones aged out, or a merge, a
replace-import or an undo that left nothing in it — so empty is what the write that tore meant it to
hold, and the next sync works out the same removal again from the same base. A bucket removed by
anything else — by hand, by a tool — is indistinguishable from that, and what it held is gone with
it either way; so the sentence the person sees says that items may be missing whenever B was
rebuilt, rather than promising they are not.

**C is a test, not a rule, because the current flush leaves its own stored-but-empty bucket.**
§5.4.1 removes emptied buckets after its one `set`, and a worker that ends in between leaves the
header saying *empty* over bytes that are the bucket as it was *before*: items a purge, a merge or a
replace-import had just removed. Taking those back would undo that. So a stored bucket the header
lists as empty is taken only when it holds an item whose `rev` is greater than its entry's `rev`.
The entry records the revision at which the bucket last changed, so an item past it was written
after the header was — which is C; the items a removal left behind all changed before the bucket was
emptied — which is the current flush's leftover, and it is ignored as it always was. The test misses
four first writes: bucket 0 carrying only the synced settings (no item to read a revision off; the
settings are still in this computer's `vm.settings` and travel at their next change), items a merge
brought in with older revisions (still on the remote, and the base never recorded them, so the next
sync takes them again as *added remotely*, §6.4), items an import brought in with older revisions
(still in the file), and the person's own items put back by an undo of a replace-import (§11), which
restores them with the revisions they had, under entries the import stamped later — their one other
road back is the rollback record, for its 24 hours. The other way round, an item can carry a
revision above its bucket's entry without having been written after it: an import keeps the
revisions its file carried, and a merge that ends in exactly the synced set takes the synced copy's
`vaultRev` verbatim (§6.4), which can be below revisions this computer had reached. When such a
bucket is emptied and the current flush is stopped before its removal, what it held is taken back:
undone, not lost.

**C′ is kept aside whenever a repair runs.** A repair runs on A, B or C, which — the rare case just
described aside — only the old flush leaves; so a stored bucket under an *empty* entry beside them
is far more likely that flush's first write than the current flush's leftover. The repaired header
is the last word on that slot, and the next write there overwrites what it holds; so everything
stored in a slot the repaired header lists as empty goes into `vm.setAside` with the rest, and if
any of it opens under the key with an item in it, the answer says items may be missing — the
sentence B already gets. What does not open there is copied byte for byte and says nothing missing:
it is not this vault's to miss. An unlock that repairs nothing writes nothing for C′ and says
nothing: §5.4.1 leaves that shape on its own, a vault open in 1.2.3 had it ignored the same way, and
an unlock that repairs nothing writes nothing the vault is made of.

**Only with the right password.** The wrapped DEK opening under the KEK derived from what was typed
(§4.1) is the proof, and the only one taken. A wrong password is `WrongPasswordError` before a single
bucket is read, and never an integrity failure. A header that does not parse, or a wrap that is
malformed, is `CorruptVaultError` as before (§4.3): there is no key to rebuild a header with. A
worker rebuilding from `storage.session` (§7.1) does not repair either; it opens as it did, refusing
A and B and ignoring C. That costs nothing, because a torn vault is first met at a password unlock:
the update that brings this release in reloads the extension, which clears `storage.session`, and no
session can have opened a vault since it tore.

**What stops a repair.** Any bucket the header lists as stored that does not open under the key — a
GCM or AAD failure (truncated, another slot's, another key's), padding, gzip or JSON that does not
decode, no items array — or whose stored value is not a base64url string; a bucket table that is not
exactly one entry for each index in `[0, bucketCount)`; or an item set that the schema migration
refuses. Nothing is written, and the unlock answers `VAULT_DAMAGED`. What sits in a slot the header
says is empty and does not open, or opens and holds nothing newer, is not taken (C′ above).

**The order.**

1. One `get` of `vm.meta` and every `vm.buckets.<i>` of the table: one consistent read, so a write
   landing between two reads cannot pass for damage. Its header must carry the KDF salt and the
   wrapped DEK the password was just proven against; otherwise the vault moved during the unlock and
   it answers `VAULT_STATE`.
2. Every bucket opened, every tag computed, the item set decoded — nothing written yet.
3. **The damaged records set aside**: `vm.setAside` is written with `vm.meta` exactly as it was
   stored, every stored bucket whose entry the repair rebuilds (A and C) and every bucket stored in
   a slot the repaired header lists as empty (C′), keyed by their storage keys, in one `set`. If
   that write fails, nothing else is written and the unlock answers `VAULT_REPAIR_FAILED` — unless
   Chrome refused it for room, which is answered by making room once and starting again (*When
   there is no room*, below).
4. **The repaired header**, in one `set` of `vm.meta` and `vm.repairNotice` — what the person is to
   be told, `missing` and `evicted` included, so the header never lands without it. A notice an
   earlier repair left untold is folded in: `missing` if either says so, and `evicted` the same. No
   bucket is rewritten: their bytes are
   what the header now describes. A failure here answers `VAULT_REPAIR_FAILED` as well, with the
   vault as it was — and a refusal for room is met here exactly as at step 3.
5. The vault opened in memory from what step 2 decoded.

The repaired header is the stored one with `vaultRev` moved past everything it could have missed —
one above the greater of the stored `vaultRev` and the highest `rev` of an item in a rebuilt bucket —
`updatedAt` now, and the rebuilt entries at that revision with the tag and part count of the bytes
stored (B: `parts: 0`, the empty tag). Every other entry and field is as stored.

**When there is no room** (maintainer decisions, 2026-12-07). The repair is the one write an unlock
makes, so it is the one that can find `storage.local` full: the extension has 10 MB of it (§5.1),
the two picture caches may hold nine, and a repair refused for room was refused again at every
unlock after it — with the vault shut, nothing in the extension could make the room. So when step 3
or step 4 is refused for room, and only then:

1. If Drive is not the provider in force, nothing is removed or written, and the answer is
   `VAULT_REPAIR_FAILED`, as before (*what may be removed*, below).
2. The room the repair needs is measured: what the two writes of the attempt Chrome refused would
   add to `storage.local`, less the room it has left, plus a margin of 16 KB (*just enough*, below).
3. Cached pictures and icons are taken, in the order below, until they free that much. When the two
   caches together hold less than the room without its margin, nothing is taken or written, and the
   answer is `VAULT_REPAIR_FAILED`: emptying them would not let the repair land. When they hold less
   than the room with it, all of them are taken. Before anything is taken, `vm.repairNotice` is
   written, in a `set` of its own: the notice the refused attempt was writing, with `evicted`. Those
   taken then leave `vm.thumbsLru` and `vm.iconsLru`, in one `set`, and their bytes go after, in one
   `remove`. When Chrome has no room even for the notice, it is written once more after the bytes
   have gone.
4. The repair starts again from step 1 — a fresh read, in the same turn of the queue, step 3 before
   step 4 as always — and that attempt's answer is the unlock's. Its notice says `evicted`, so the
   person is told what went (*What the person sees*, below). Refused again, for room or for anything
   else, it is `VAULT_REPAIR_FAILED`, and the notice on disk stays for the unlock that does repair
   (*Restartable*, below). There is no third attempt.

*Refused for room* is Chrome's own answer: a `set` rejected with an error whose message says
`quota exceeded`. Measured 2026-12-07 in Playwright's Chromium (159), filling `storage.local` from
the real service worker: `Resource::kQuotaBytes quota exceeded`, in the promise's rejection and in
`runtime.lastError` alike, while a `set` that shrinks a value still lands. Older Chromes said
`QUOTA_BYTES quota exceeded`, which is what `test/mocks/chrome.ts` answers. `storage.local` has no
other quota — no cap per item, no count of items — so nothing else says it. Any other failure, a
worker going away mid-write among them, removes nothing and answers as before. A repair that writes
nothing is never short of room, so an unlock that repairs nothing still writes nothing, however full
the storage. The vault's own saves, a push's record among them, make room the same way (§5.1, *The
caches give way to the vault*), a capture's write makes it by the caches' room (§5.1), and no other
write in the extension does.

**What may be removed: the two caches, on the Drive tier, by their caps' own rule.** A picture
`vm.thumbs.<itemId>` or an icon `vm.icons.<name>`, and only when Drive is the provider in force —
`vm.settings.providerId`, the one place that is recorded, and the field the sync engine itself reads
to pick a provider. On the Drive tier the two are caches of what Drive holds, and their caps (§5.1)
already treat them so on every write: a cache over its cap loses its least recently viewed (or
shown) entries without Drive being asked, and a miss is fetched from Drive again when the preview is
opened or the row drawn (§14.6, §10.1). A repair short of room is one more reason to evict, and it
evicts by the same rule. On the Chrome tier, with or without the local-only opt-in, nothing cached
has a second copy and eviction there is genuinely lossy (§14.6): nothing is removed, and the repair
is `VAULT_REPAIR_FAILED`.

The order:

1. **What Drive is on record as holding.** Every entry for which `vm.thumbsOnDrive.<itemId>` or
   `vm.iconsOnDrive.<name>` (§5.1) holds the SHA-256 of exactly the sealed bytes stored here. The
   Drive provider writes those records only when Drive itself answered with the bytes — an upload it
   accepted, a download it served — so each of these costs a round trip when it is next looked at,
   and nothing more.
2. **Everything else in the two caches.** Drive is the system of record for these too, and most of
   them are on it, but nothing here proves those bytes are: a push that failed or never ran is not
   retried (§14.1), one stored again since — a refresh, a re-capture — has other bytes on Drive or
   none, and nothing cached before this release was recorded at all (*the ceiling*, below).

Within each, pictures before icons — an evicted picture costs one round trip for one item, an
evicted icon one for every row on its host (§5.1) — and each cache by its cap's own rule: least
recently viewed (or shown) first, and an entry with no LRU entry before all of those (§14.6).

Nothing else is ever removed: not `vm.meta`, a bucket, `vm.setAside`, `vm.repairNotice`, the merge
base, conflicts, the rollback, settings, `vm.drive`, `vm.pushStarted`, `vm.clockSeen`, the two
records, or anything in `storage.session`. The LRU maps lose exactly the entries whose bytes go, so
the cache reads as one that never held them. The two records are left as they are: they say what
Drive holds, which removing this computer's copy does not change — the caps' eviction leaves them
too — and the download that brings an entry back notes it again. Nothing is decrypted to decide any
of this: the digest is of ciphertext, and the ids and names are the ones already in the keys.

**What comes back, and what may not.** An entry removed comes back as any evicted one does: opening
a preview fetches the picture from Drive again, which writes the bytes and their LRU entry back, and
with Drive out of reach the card says the picture is not on this computer (§14.5) — the graceful
absence any evicted picture gets. An icon comes back the same way when its row is drawn (§10.1). An entry of
the second group that Drive never received — a push that failed — has nothing to come back from: the
card answers as it does on a computer the picture never reached (§14.1), and the row keeps what
`_favicon/` or its letter gives it, until *Refresh preview and icon* captures them again from the
page. That is the loss the 8 MB and 1 MB caps have always been able to cause on the Drive tier; a
repair causes it once, by the same rule, rather than leave the vault shut.

**Coming back needs no room.** The write that brings a picture back is a cache write like any
other, and the caches write before they evict (§14.6). A repair leaves `storage.local` about as full
as it was before the vault was torn, give or take the margin, so Chrome may refuse that write: the
picture Drive served is shown all the same, and not kept. The caches are then brought within the
room the vault leaves them (§5.1), and a later view has room to keep it. A repair that emptied more
than it needs would add nothing to that.

**Just enough, with a margin.** Chrome counts a value against the quota as its key plus its JSON,
and `getBytesInUse` answers in that count. So the need is `getBytesInUse` of everything stored, plus,
for each key the two writes set, the key's length and the length of its new value's JSON less
`getBytesInUse` of the value it replaces — taken at the fuller of the two moments, after the first
`set` and after the second — less `QUOTA_BYTES`. What each entry frees is `getBytesInUse` of its
key. The measurement can differ from Chrome's own count by a few bytes per number — Chrome writes a
timestamp as a double, `….0` — the worker may write a clock reading (§6.3) or the settings before
the second attempt, and the notice that attempt writes with its header is on disk already at its
first `set` (step 3); the 16 KB covers all three and is less than one picture. That error runs one
way, so it can leave the measurement finding room where Chrome has just refused for want of it —
two bytes for each timestamp in the two headers a repair writes, when that is all Chrome lacks. A
measurement that finds room, and less of it than the margin, is that error: the need is taken as
one byte, the least Chrome can be short, and the margin covers the rest, as it covers the error
everywhere else. An entry left is a round trip saved and, in the second group, one picture fewer
that may not be on Drive. **When the need cannot be measured** — Chrome answers no `QUOTA_BYTES` or
no number for what is stored, or the measurement finds the margin or more of room where Chrome has
just refused for want of it, which no error it allows for explains — both caches are taken whole
instead, in the order above, and the repair tries again.

**The ceiling, and why it is not one.** Nothing before this release recorded what Drive accepted,
and a vault the old flush tore stays shut until it is repaired: nothing can be pushed or fetched
before that unlock — the update reloads the extension, and the vault does not open torn. So every
repair of such a vault finds both records empty and the first group empty, and takes its room from
the second: the cached pictures least recently viewed first, as the 8 MB cap would. 1.2.3 sent every
picture and icon it captured on the Drive tier to Drive as well, so most of them are there and come
back when they are next looked at; one whose push failed is lost from this computer, as above. The
records collect from this release on — every upload Drive accepts and every download it serves is
noted — so a repair met later takes the copies it can prove first, and a later release can make more
of them. Telling 1.2.3's entries Drive holds from the ones it does not would mean asking Drive during
the unlock, which this release does not do.

**Restartable, and one at a time.** The worker can end after any step. Until step 4 lands, nothing
the vault is made of has changed, and the next unlock does it all again — step 3 writes the same
bytes a second time. Once it has landed, the next unlock finds a whole vault, opens it, and says
what the repair did — the notice landed with the header. Room made for a repair is the same: a
worker that ends after the removal and before the second attempt leaves the vault as it was and the
cache smaller, and the next unlock repairs it — in the room already made, or measuring again and
making the rest from what is left. It says `evicted` for the removal all the same: the notice
written before it is one an earlier repair left untold, which a repair folds in (step 4 of *The
order*) — and so is the one left by a second attempt that fails for anything else. Only when Chrome
had no room for that notice and the worker ends right after the removal is the removal recorded
nowhere, and the repair that lands does not say it. A worker that ends after the notice and before
the removal leaves the notice saying `evicted` of entries still stored; the next unlock is shorter
of room than this one was, and takes them. One that ends between the two halves of the removal
leaves bytes with no LRU entry, which the order puts first in their group — the state §14.6 already
sorts first — so the next unlock short of room takes them first. Repairs run in one queue for every
repository in the worker, and each starts again from step 1 inside it, so two unlocks at once — two
popups — repair once, and the second opens what the first wrote. The
taking of what a repair is to say (*What the person sees*, below) runs in the same queue, so no
unlock takes it while another is taking it or a repair is writing it.

**`vm.setAside` is kept for as long as the vault is on this computer.** Nothing in this release
reads it. It is the one copy of what a repair chose not to use — a header that is gone, buckets the
next write overwrites, C′ included — kept so that a repair that was wrong can still be undone, by
hand or by a later release. A destroy and an adoption over this vault remove it with every other
`vm.` key (§5.1); a later repair replaces it. It holds ciphertext and a plaintext header, as
`vm.buckets.*` and `vm.meta` do, so INV-6 is untouched; it is never synced and never logged.

**A repair is a local edit to the sync engine.** `vaultRev` moves past `lastSyncedRev`, so the next
sync merges or pushes the repaired vault like any other change (§6.3), and the merge base is left
alone. Nothing can be pushed before the repair is complete: a sync needs an open session, and the
session starts after step 5. What the next sync does with each state: A's bucket is newer than the
base and goes out as an edit; C's items are additions; B's emptiness is the removal the torn write
was making, worked out again from the same base; C′'s items are not in the vault that opens, so a
sync sees the slot as the header has it — as every build has read such a slot, 1.2.3 included, in a
vault it could open — and what they were is in `vm.setAside`; D's items are what the base still
holds, so a merge that had dropped them drops them again, and a purge's tombstones wait for the next
purge. `test/integration/two-device-*.test.ts` tears one computer's vault with the old three calls,
repairs it with the password and syncs both, on both backends.

**What the person sees.** The popup's unlock form is the only unlock there is (the manager does not
offer one). A repair answers `UNLOCK` with `REPAIRED` instead of `OK`, `missing: true` when B was
rebuilt or C′ held an item and `evicted: true` when room was made for it, and the quick menu shows
one sentence until the popup closes or the vault locks: the vault on this computer was damaged by an
interrupted save and has been repaired — and, with `missing`, that some bookmarks or folders may be
missing. With `evicted: true` — room was made for it, at this unlock or at one before it that could
not finish (*When there is no room*, above) — a second sentence beside it says that some preview
pictures and site icons kept on this computer were removed for the repair: those saved in the
person's Drive come back when shown, and *Refresh preview and icon* brings back the others. It is
taken, folded and said with the first, never apart from it.
**Said once, by the unlock that opens a session.** That unlock takes `vm.repairNotice` off disk
after the session record is written, and answers what it held. An unlock a lock overtook (§5.5)
opens no session and takes nothing, and a worker that ends between step 4 and the taking leaves the
notice where it is; either way the next password unlock — which finds nothing to repair — answers
`REPAIRED` with it instead of `OK`. For B that sentence is the only sign anywhere that something may
be gone, which is why it is kept on disk rather than in the answer alone. Once taken it is gone: the
unlock after says nothing, and an answer that reaches no page — the popup closed while the password
was being checked — takes the sentence with it.

**An unlock answers what it took, not what it repaired.** Two unlocks at once — two popups — repair
once, and then open their sessions in whichever order they finish: the one that repaired may find
the notice already taken by the other, which has said it. It says nothing then; answering with its
own repair as well would put the sentence in both popups. And the taking is two calls, a read and a
removal, so two unlocks that reach it together would both read it before either removed it: it is
taken in the repairs' queue (*Restartable, and one at a time*, above), one unlock at a time. So one
popup of the two says it — the first to open its session — and the other opens as after any unlock.
Only when the notice cannot be read or removed at all does an unlock say what its own repair did,
if it made one, instead: an unlock that repaired is not left silent by a storage that failed after
its repair landed, and the notice still on disk is said again at the next unlock — twice rather than
never, the side of a sentence that may be the only sign of a loss to be wrong on.

`VAULT_DAMAGED` and `VAULT_REPAIR_FAILED` are errors on the unlock form, and each says what still
works: the vault here was left as it was, a synced copy and backup files are not affected, and
removing VaultaMark and adding it again clears this computer's copy, after which the synced copy can
be joined with the same password (§6.5.1) or a backup imported into a new vault — flows that exist
already; this adds none. `VAULT_REPAIR_FAILED` answers a failed step 3 and a failed step 4 alike,
and after step 4 the copy is on disk, so its sentence says that the repair could not be saved and
that the vault was left as it was — true of both — and never which write it was. It stays true after
room was made and the second attempt failed too: what went is the picture cache, not the vault, so
the sentence is the same. Nor does a repair that made room say anything more when it succeeds, any
more than the caps say anything when they evict: a picture it removed is fetched again when it is
opened, and one Drive never received is captured again with *Refresh preview*.
Nothing is logged, here or anywhere: the repair's only output is that answer.

**What it lets someone do.** A repair takes any bucket that opens under the key, so a person able to
write the profile directory can put back an older copy of one bucket and have it opened — with the
sentence — where it used to be refused. The same person can put back an older copy of the whole
vault, header included, which no tag detects at all; the repair adds nothing to that.

### 5.5 `chrome.storage.session` — key custody

```jsonc
{
  "vm.session": { "dek": "<base64url 32B>", "unlockedUntil": 1750000600000, "providerId": "chrome" },
  // Hosts queued for the Phase-9 history cleanup by the normal-window fallback (§9). Vault-derived,
  // so in the clear only here, in memory — see INV-6. Its sealed twin in `storage.local` (§5.1) is
  // the copy that outlives the browser closing before the vault locks.
  "vm.historyQueue": ["example.com"],
  // The Drive access token (§13.2). A credential, so it gets the DEK's custody rather than a place
  // on disk. `storage.local` holds the *sealed* refresh token; this holds the short-lived one.
  "vm.driveToken": { "token": "<opaque>", "expiresAt": 1750003600000 },
  // When the last freshness probe ran (§13.4). Here rather than in a module variable because the
  // module variable is what is being defended against: MV3 tears the worker down every ~30 s, so a
  // module-scope timestamp would reset as often as the events it is coalescing arrive.
  "vm.probedAt": 1750000550000,
  // The writes charged to `storage.sync` in the last hour, for the write-rate governor (§5.2).
  // Timestamps only, here for the same reason as the probe's.
  "vm.syncWrites": [1750000540000, 1750000541000],
  // The folder the quick menu last showed (§19). An id, never a title; it lasts exactly as long as
  // the key does, which is the point of keeping it beside the key.
  "vm.popupFolder": "6f1c…"
}
```

Everything in this area is written **while the vault is unlocked** — one exception is below — **and
never by work a lock overtook**, and INV-7 is "empty after `lock()`", not "our key is gone":
`lock()` calls `clear()`.
That is also why the probe writes nothing when the vault is locked — a timestamp arriving a few
seconds after a lock would put a key back into an area whose emptiness is the invariant. Nor when a
lock lands while it is deciding: the probe finds the vault open, then reads its last timestamp, and
a lock can clear the area in between. So it takes the session's lock check before its first `await`
and asks it again in the tick of the write, as the session record's own writers do.

Every other writer here awaits between starting its work and writing, and takes the same check the
same way — when its work begins, not when it writes. An open in a normal window (§9) waits for the
window before it queues the host; a sync, a migration, a thumbnail upload or a destroy that began
unlocked goes on asking Drive for an access token on every request (§13.2) and charging
`storage.sync` writes to the budget (§5.2) until it ends, and a lock can clear the area in any of
those gaps. Taken at each write, the check would see a lock that landed between two requests as the
past, and the next request would put a token back. A lock that began since makes each of them write
nothing here, and stops nothing else: the token is still used for the request it was fetched for,
and a write the budget did not record is one the lock's `clear()` had forgotten along with every
other. `src/sync/**` cannot see the session, so the check is handed to the engine with its other
dependencies, and the engine and the router hand it to each provider they build for a piece of work.
Signing in to Google again (§13.2) takes the same check, handed to the `DriveAuth` it asks through,
for the access token Google sends back: its window can stay open for minutes, and a lock can land
before it answers.

**Taken while a lock is under way, the check stays shut after that lock**, as one taken before it
does. Not everything that began unlocked takes it at its first step: an add holds the vault from
there, but builds the provider for its icon (§10.1) and for its preview (§14.1) only when it comes
to each, after the bookmark is in — and a lock that cleans history (§12.2) reads that same
repository before closing it, so the add goes on under the lock, takes its check then, and seals
what it is to push. Its uploads reach Drive after the lock's `clear()`; a check that read "a lock
under way" as shut only until that lock ended would let each of them put a token back. The session
record's own writers and the quick menu's folder (§19) take it the same way: a read of the record
issued during a lock, and answered after that lock's `clear()`, writes nothing back.

The exception is why the check asks "has a lock begun since this work started, or was one under
way?" and not "is the vault unlocked?": on a profile with no vault yet, finding the synced one to
adopt (§6.5.1) asks Drive, and caches a token, while nothing is unlocked at all. That token opens
only ciphertext (`drive.file`, §13.1), and no lock was made for that work to be overtaken by. It is
also why nothing sweeps this area after a lock: a sweep would take that token too.

An unlock writes the record too, and takes longest of anything to get there: it derives a key,
repairs a vault the old flush tore (§5.4.2), reads the settings the session opens with — and a lock,
the panic shortcut above all, can land anywhere in that, clear this area and tell every page the
vault is locked. So an unlock reads the same check before it tries the password, and asks it again
in the tick of writing the record. A lock that landed in between wins: the repository the unlock
opened is closed rather than cached, nothing is written here, nothing is broadcast, and the unlock
answers `VAULT_LOCKED`. **Closed by whoever holds it.** The unlock caches the repository before it
reads the settings, so a lock landing after that takes it like any open vault, and runs the history
cleanup (§12.2) on it before closing it — reads of its own that can outlast the rest of the unlock.
An unlock that closed the repository then would empty it under that cleanup, which would read no
domain from it and delete nothing, on a lock that had promised to. So the unlock closes it only
when no lock has taken it — the lock landed before it was cached, or another unlock replaced it —
and otherwise leaves it to the lock, which closes it after the cleanup as it closes any vault. The same holds for creating a vault and for adopting one. What any of them
wrote to `storage.local` on the way — a repair, an adoption, a new vault — stays: that is the vault,
not the session, and the next unlock opens it. A repair overtaken so keeps its sentence too: it
is on disk beside the header, and the next unlock says it (§5.4.2).

**Opening is not a lock nobody made.** Between caching the repository and writing the record, an
unlock's vault sits in module scope with no record beside it — which is also what a cached vault
looks like after some lock has cleared this area. Anything that needs the vault and arrives in that
window reads no record: the housekeeping alarm, a sync or a freshness probe, a page's request, an
auto-lock alarm a session the browser ended left armed. That path drops a cached repository as a
lock this worker missed, and it used to drop the unlock's own: no lock had been made, and the
unlock answered `VAULT_LOCKED` all the same. So the unlock marks the repository it caches as being
opened, until the record is written or the unlock gives way, and that path leaves a repository so
marked where it is: the request is answered as on a locked vault — true until the record is
written — and nothing is closed. The mark is weak and module-scoped, like the lock's own, and
keeps nothing alive. A real lock is not that path: it takes the repository as it takes any other,
and the unlock gives way to it as above, so INV-7 holds unchanged. An unlock that fails for any other
reason after caching drops the mark too, and the next request closes what it cached. The same holds
for creating a vault and for adopting one.

**An adoption over the vault here ends its session once the password is proven** (§6.5.1). Until
then the vault here is the open one — a wrong password has to cost nothing — and anything that needs
it while the key is derived rebuilds it from the record as usual. From the moment the adopted vault
has been decrypted the vault here is about to be erased, and nothing may hand it out or write it any
more. It used to be both: a rebuild cached during the adoption, or a write through it, put the old
vault's header back over the adopted one under a key that no longer opened it; and once the adopted
vault was cached, it was handed out under the *old* record, which a cold worker would rebuild the
old key from. So the adoption takes the record out of this area first, and counts as a lock for
everything that read it before — a rebuild under way discards itself, and a touch or a settings
change does not write the old key back over the new record. A request from then on reads no
session, and the adopted vault, once cached, is marked as being opened like an unlock's. Then it
waits for any lock under way, closes a rebuild of the old vault that was cached, and waits for every
write the old vault's repositories had begun — one a panic lock closed without waiting for it
included, as in a destroy (§5.1); only then does the erase run. A lock that landed before the
password was proven still wins, as it does over an unlock: the adopted vault is on disk, and no
session is opened on it. One that fails after the proof leaves the profile locked, never the old key
over an erased vault.

`chrome.storage.session` is memory-backed, cleared when the browser exits, and (with the default
access level) unreachable from content scripts. We additionally call
`chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })` at startup to make that
explicit rather than implicit.

This is a deliberate weakening relative to "the key exists only in a service-worker local variable",
and the reason is §7: MV3 kills the worker after ~30 seconds of inactivity, so a memory-only key
means a password prompt every few minutes. The tradeoff is documented in the threat model, in
`SECURITY.md`, and in the Settings UI.

---

## 6. Sync and merge

### 6.1 The `SyncProvider` interface

```ts
export interface RemoteStamp {
  vaultRev: number;
  contentHash: string;      // md5Checksum (Drive) or a hash of vm.s.meta (chrome)
  modifiedAt: number;
}

export interface SyncProvider {
  readonly id: 'chrome' | 'drive';
  readonly capabilities: { heavyTier: boolean; maxLightBytes: number };

  init(): Promise<void>;
  /** Metadata-only freshness probe. MUST NOT download the payload. */
  peek(): Promise<RemoteStamp | null>;
  pullLight(): Promise<EncryptedVault | null>;
  /**
   * Compare-and-swap: fails with PreconditionFailed if the remote moved past `expect`.
   * `verify` checks, with the key the provider never sees, a bucket the push leaves in place (§6.3).
   */
  pushLight(
    v: EncryptedVault,
    expect: RemoteStamp | null,
    verify?: (index: number, sealed: Uint8Array, tag: string) => Promise<boolean>,
  ): Promise<RemoteStamp>;

  getThumb(itemId: string): Promise<Uint8Array | null>;
  putThumb(itemId: string, blob: Uint8Array): Promise<void>;
  deleteThumb(itemId: string): Promise<void>;

  usage(): Promise<{ usedBytes: number; quotaBytes: number }>;
  disconnect(): Promise<void>;
}
```

`EncryptedVault` is `{ header: VaultHeader; buckets: Map<number, Uint8Array> }` — the provider moves
ciphertext and never sees a key. Providers that lack a heavy tier throw `HeavyTierUnsupported` from
the thumb methods; callers check `capabilities.heavyTier` first.

Error taxonomy: `QuotaExceeded`, `RateLimited(retryAfterMs)`, `PreconditionFailed(currentStamp)`,
`Offline`, `AuthRequired`, `HeavyTierUnsupported`, `CorruptRemote` (a synced copy that cannot be
read; one whose header cannot be read at all carries a fingerprint of what is there instead of a
stamp — §6.3), `RemoteUnfinished` (a push in flight or interrupted, waited for rather than written
over — §6.3), `UnexpectedResponse` (an answer the backend gave that says something about the request
and nothing about the synced copy — §13.6).

### 6.2 Revisions and lineage

| Field | Where | Meaning |
| --- | --- | --- |
| `item.rev` | per item | the `vaultRev` at which this item last changed |
| `item.updatedAt` | per item | wall-clock ms, used only for display and as a tiebreaker |
| `header.vaultRev` | per vault | monotonic counter, incremented on every committed local change |
| `vm.baseMeta.lastSyncedRev` | local only | the `vaultRev` of the last state successfully synced |
| `vm.baseMeta.remoteHash` | local only | `contentHash` of the remote stamp the base was written against |
| `vm.baseMeta.kdfSalt` | local only | `kdf.salt` of that remote header: which wrapping of the DEK it held |
| `vm.pastSalts` | local only | `kdf.salt` of every wrapping this install held and replaced: older than its own (§6.3) |
| `vm.base` | local only | the encrypted item set as of `lastSyncedRev` — the merge base |

Wall clocks are never trusted for correctness. `updatedAt` breaks ties in the UI ("which looks newer")
but every merge decision is made from the base comparison, not from timestamps.

`remoteHash` exists because `lastSyncedRev` alone cannot answer *has the remote moved?*. Two devices
can both reach revision 7 with entirely different contents, and a revision number that matched would
wave a genuinely divergent remote straight past the merge. The hash is over the remote **header**,
which already carries every bucket's tag, so comparing it costs one `peek()` and no decryption.

`kdfSalt` is the base for the one thing in the header that is not about items: the wrapped DEK, which
a password change replaces and nothing else touches (§4.1). Every wrapping draws a fresh salt, so the
salt names it, and it is public already — it is in `vm.meta` beside it. A base written before the
field existed lacks it, and every base written since carries it; an older build reading one ignores
it.

### 6.3 The sync state machine

```
        local change (debounced 3 s)
        storage.onChanged from another device      ← this is the whole of "zero configuration":
        unlock / SW wake / idle → active              Chrome replicates the area and tells us
        manual "Sync now"                             nothing to poll, nothing to set up
                 │
                 ▼
    ┌────────► IDLE
    │            │  trigger (single-flight; concurrent triggers coalesce,
    │            │           one that lands mid-run earns exactly one re-run)
    │            ▼
    │         PEEKING ── provider.peek() ──┐
    │            │                          │ remote is null (first sync)
    │            ▼                          ▼
    │   remoteHash unchanged?           PUSHING (create remote)
    │       │yes          │no
    │       ▼             ▼
    │  vaultRev moved?  PULLING ─► MERGING ─► outbound == remote?
    │   │no      │yes      │                    │yes            │no
    │   ▼        ▼         │                    ▼               ▼
    │  IDLE   PUSHING ─────┘             adopt remote rev    PUSHING
    │           │PreconditionFailed        (push nothing)       │
    │           └──────────────────────────────────────────► set base
    │                                                            │
    └────────────────────────────────────────────────────────► IDLE
                                    conflicts pending ⇒ CONFLICT
                                    (banner; the vault stays usable and
                                     everything else keeps syncing)
```

Every transition is restartable: the service worker can die at any point and the next trigger
re-derives the correct state from `vm.baseMeta`, the local buckets, and a fresh `peek()`. Nothing is
remembered in a module variable that matters.

**A forced trigger that lands mid-run forces the re-run it earns.** A forced sync pushes when nothing
looks to have moved, which is how a resolution that changed no bookmark leaves the device (§6.5).
Joining a run in flight used to turn it into a plain one, and the re-run found nothing to send. The
force goes to the re-run only when a trigger that joined asked for it: the run in flight has already
answered its own caller, and on Chrome sync its push is itself a trigger, so a re-run that inherited
its force would push again and be joined by that push.

**The order of writes is the part that survives a crash.** The merged vault is written locally first,
because it is the one copy nobody else can reconstruct. Conflicts are persisted next, before anything
is pushed, so a crash cannot lose the record of a disagreement while pushing the resolution of it.
Then the push, **buckets first, header last**, so a crash mid-push leaves a remote whose header still
points at the old revision rather than a header pointing at bytes that are not there. That does not
make the new bytes unreferenced, which this section used to say: on Chrome sync a bucket's parts
live under fixed keys (`vm.s.b<i>.<p>`), so they land under the very keys the old header lists, and
the remote is *torn* until the push finishes (below). The merge base is written **last, and only
after the push succeeded**, because the base means
exactly one thing — *this is what the remote has* — and writing it earlier would be a lie the next
merge believes.

**Open pages are told what a merge changed once it is written here, before the push** — one
`VAULT_CHANGED` for a merge that changed an item, an adoption's (§6.6) included; none for a merge
that changed nothing or for a run that only pushes. The merge stays here whatever becomes of the
push, and the next run, finding it, changes nothing. Announced after the push, as it used to be, it
was never announced when the push failed: an open manager went on listing bookmarks where they had
been until some other change was announced. A merge is announced as well when one of its own writes
here is refused — the vault, the settings that came with it, the conflicts. The vault answers from
memory, which took the merge before the first of them: a page that asks is shown it, and the next run
finds nothing left to change. The push does not wait for the pages to take the message, so a busy one
cannot hold it up. If a lock has closed the vault by then, that is what the pages are told, and
nothing of the merge is announced after it. What became of the push is in the status sent when the
run ends (`SYNC_CHANGED`).

**A merge pushes against the stamp it pulled at, and records that one — never a fresher stamp.**
It is the stamp of the `peek()` that started the run, or the one carried by the `PreconditionFailed`
that sent the run to the merge: read *before* the pull either way. Decrypting, merging and rewriting
every local bucket is long enough for another device to push, and a stamp read after all that
describes a remote this merge never saw. As the push's `expect` it waves an overwrite of the other
device's work through the compare-and-swap, and the other device's next merge then reads everything
that was overwritten as purged. As `remoteHash` in the base it tells the next run there is nothing
to pull, and that device's next edit goes out over the push it never fetched. A stamp from before
the pull can only be as new as what was pulled, or older — and older fails safe: the push is refused
with `PRECONDITION_FAILED` and the next trigger merges again (on Chrome sync the other device's
write *is* that trigger, through `storage.onChanged`), or the next run sees a moved remote and merges
once more.

**A password change is merged against the base, not counted.** `kdf` and `wrappedDek` are
vault-global — they are how a password changed on one device reaches the others — so a merge has to
choose whose to keep. It used to take them from the side with the higher `vaultRev`, and to adopt the
remote's header outright whenever the remote already held the merged items. Neither knows anything
about passwords. `vaultRev` counts edits, so a device with as many since the last sync as a password
change makes, or more, put the old wrapping back; and a change that touched nothing but the header
was invisible to "the remote already has it". The change was reported as done and then undone on
every device and in the synced copy: the new password refused, the old one — perhaps the reason for
the change — opening the vault again.

So the merge asks what it asks of an item (§6.4), against `vm.baseMeta.kdfSalt`: the side still
holding the base's salt did not change the password, and the other did. A wrapping changed here and
not there is pushed even when the items agree. Both having changed it is two new passwords nobody has
reconciled, and the one already in the sync area stands, as a conflicted item's remote side does
(§6.5). Every later merge of the two reaches the same answer, so they converge. The computer whose
own change lost is told, at the next password typed on it (below). With no salt recorded — a base an
older build wrote, or no base — there is nothing to measure against, and the higher revision is still
the guess.

A password change is also pushed like any other local change, on the same debounce. It used to wait
for the next edit, or another device's push, to carry it, and until then the synced copy and every
other device went on opening with the old password.

A migration's adoption (§6.6) merges items against no base, but the wrapping has one it can name:
the wrapping this device and the copy last had in common. When this device has held the copy's
wrapping and replaced it since — by a password change here, or by taking another device's in a
merge — that is the copy's own salt, and this device's wrapping is kept: a copy holding one it has
moved away from is older, whichever backend it is in and whoever wrote it last. `vm.pastSalts`
(§5.1) is what says so, written by the repository before the replacing header reaches `vm.meta`.
Otherwise it is the salt recorded against the backend being left, which still tells a password
changed here and not yet synced from a copy holding the one that backend had. A copy holding a
wrapping this device has never had is another device's change, and gets the answer both-changed
gets: the copy's stands. An ordinary sync has an exact base, and does not read `vm.pastSalts`.

The recorded salt alone used to be the answer, and it describes the wrong backend. A change synced
where this device was is in it — and a change is pushed right away, so it nearly always is — and a
copy in the other backend still holding the wrapping from before read as a password changed there
since. The move took the old wrapping and pushed it, and the old password opened the vault here and
in the new backend while the new one was refused, with nothing said. One computer was enough: the
Drive file a move to Chrome sync leaves behind by default, found again on the way back.

**The computer whose own change was replaced says so, at the next password typed on it.** Two
changes made out of touch with each other are the only way there: both made while each still had the
other's last sync as its base, or one made and its vault locked before the push — nothing syncs while
the vault is locked, so the next unlock there opens with its own new password, and the merge after it
takes the other's. The backend makes no difference; both feed the same merge.

That computer can tell from its own records, at the merge that replaces its wrapping and at no other
moment: its wrapping is one it made and no push has carried — `vm.ownWrapping`, the salt of the
wrapping the last password change on this install made, written before that change's header and
taken off before the first byte of a push carrying it — and not the base's, so it was never synced;
and the remote's is not the base's either, nor one this install has held (`vm.pastSalts`). The first
is not optional. A wrapping off the base is not evidence of a change made here: a merge that took
another computer's wrapping and then failed to push leaves exactly that, with nothing changed here,
and a second change elsewhere before the next sync would have it told that a password it never set
had lost. Nor is a change made here off the base evidence that it never left: a push that landed
and whose answer was lost — Drive applied the upload and the connection dropped — or whose base was
never written leaves the base on the wrapping from before it, and another computer may have taken
the change and changed the password from it since. Its record goes when that push begins, so its
merge then finds no change of its own. The last guards against this computer's own wrapping coming
back to it — a push that landed and whose base was never written, then another change here.

What it keeps is `vm.passwordNotice`, `{ salt }` of the wrapping that replaced its own: written once
the merge has been written here, or one of its writes refused, and before the push. After a failure
of either, the next merge finds the two wrappings the same and has nothing to see. A later sync's
merge that replaces that wrapping with yet another computer's moves the notice to it: until a
password is proven here, the one the person knows is still the one they set, and the one that opens
the vault is still another computer's. A migration's adoption does not (below). Local only, never
synced, and no content — a salt is public, and this one is in `vm.meta` beside it.

It is said when a password checked against this computer's stored wrapping — at an unlock, as the
current password of a change, for an export under the vault's password — is wrong while the notice
names the wrapping `vm.meta` holds. That is `PasswordChangedElsewhereError`
(`PASSWORD_CHANGED_ELSEWHERE`), a `WrongPasswordError` worded as the password having been changed on
another computer as well, that change being the one kept, and the password set there being the one to
use. Not at the sync: it runs in the background, mostly with no page open, and nothing is different
for the person until a password is asked for — the session stays open under the key it was opened
with, which no password change moves (§4.1). Not at every unlock either: someone who types the other
computer's password already knows. It is said at every wrong password until one is proven right here,
which takes the notice off — at an unlock, a change or an export alike; an unlock with no notice to
take writes nothing. A destroy and an adoption over this vault erase it with everything else, and a
notice naming a wrapping `vm.meta` no longer holds says nothing, and is left.

It is never said on the computer whose change was kept — its merge found the remote still holding the
base's wrapping, and pushed its own; or the push carrying it landed unseen, and its record of the
change went before that push began — nor on one that changed nothing: its wrapping is the base's, or
not one it made. And it says nothing where this computer cannot tell:

- **no salt in the base** — one an older build wrote, or none: which side changed is the revision's
  guess, and so would be whether the change undone was this computer's;
- **a migration's adoption** (§6.6): the copy found may hold a wrapping this computer once had and
  `vm.pastSalts` does not list — replaced before the record was kept, or one of more than 32 — so a
  wrapping "never held here" is not proven another computer's. That holds for a notice already
  held, too: it is left naming the wrapping it named, and says nothing while `vm.meta` holds
  another. Moved onto a copy left behind before the record was kept, it would send the person to
  the password of the computer whose change beat theirs, which opens the vault no more than theirs;
- **two pushes at once on Chrome sync**, which has no compare-and-swap: both read back as written on
  their own computers, and the one written over later takes the other's as a change made after its
  own was synced — which, on its records, it is;
- **a worker that ends between the merge's write and the notice's**: the merge is done, and the next
  one finds the two wrappings the same;
- **a change a push has begun to carry**: from that push's first byte the change may be in the sync
  area whatever answer comes back, so a push cut short on its way out, or refused by Drive's
  `If-Match` once its upload was sent, leaves it silent if the change then loses after all. One
  refused before it wrote anything — the stamp it was to push over had moved, the quota, the write
  budget — keeps the record.

One case says it and is not quite right. A computer still on 1.2.3, back after missing an earlier
change, puts the wrapping from before it back by revision count (the bug above). A computer of this
build with a change of its own not yet synced takes that wrapping, and is told the password was
changed on another computer when the other computer put an old one back. Only while 1.2.3 computers
sync the same vault — and the password the sentence sends the person to is still the one that opens
it.

**A torn remote is waited for — never merged, and never written over on the engine's own
judgement** (one that stays so for a day can be replaced on request, below). A remote is torn when
its header and its buckets come from different pushes. On Chrome sync that is the ordinary state of a
push in flight, not only of a broken one: a push is three calls, and Chrome replicates the area to
the other computers key by key, so one of them can hold a push's new parts for some seconds before
its header arrives — or for days, when the computer that pushed lost its connection, or was closed,
between the two. The puller sees a bucket that opens under this vault's key and does not match the
tag the header gives it, or a part the header lists and the area does not have. A Drive file is
replaced in one request and cannot be caught half way like that, but one that does not decode — an
upload that was cut short, a tool that mangled the file — is the same thing from here: a remote
nobody can read.

Either way the engine writes nothing — no merge, no push, no base — and says so, in the terms of the
backend. On Chrome sync the run ends in `RemoteUnfinished` (`REMOTE_UNFINISHED` on the wire), which
the UI words as another computer not having finished sending its changes yet, and the next trigger
looks again; the header arriving is itself that trigger (`storage.onChanged`). On Drive it ends in
`CorruptRemote` (`CORRUPT_REMOTE`), worded as the synced copy not being readable, so nothing was
written to it. That is the whole of what this computer can know there: a file has no middle for an
upload in progress to be caught in, so one it cannot read is damaged, whether by an upload cut short
or by a tool. Saying another computer had not finished sent someone to wait for a computer that may
never have existed. The computer whose upload it was, when there is one, knows it from its own record
(below) and finishes it — and it is the only one that can say "mine", so nothing else says "theirs".
Both verdicts cover what the pull reads with a bucket that does not open, as long as something in it
is this vault's, and what it cannot read whole, unless what can be read of it says it is another
vault's; either of those is `VaultMismatch` (below).

This section used to repair a torn remote by pushing the puller's own copy over it, and said that
lost nothing, because "a torn remote is by definition a *partial* copy of some device's local state".
It is not partial. Its header is a revision some computer pushed in full, and every computer that has
synced it holds it as its base — while the puller, which cannot open it, cannot have merged it. Its
copy pushed over that revision reads, on each of those computers, as everything the revision added
having been deleted and everything it changed having been changed back (§6.4: in the base and absent
from the remote is a purge; changed on the remote only is taken). On Chrome sync it rarely got that
far: the tags are checked when the pull is opened, not when it is read, so the torn remote was
reported as `VaultMismatch` — a different vault — with the two answers to that offered beside it,
neither of which could work. Merging what is there is no better, and was decided against: the torn
bucket is part of a push whose other buckets may not have arrived, and a merge of half a push is a
merge of a vault no computer ever held.

**The computer whose push was interrupted is the one that finishes it**, on its next sync — or, put
exactly, a computer whose own unfinished push went over what the torn remote still shows, which is
how that one is recognised. Nothing in the torn bytes says whose they are, and the record that
recognises it does not either: it says what this computer pushed over. Before a push writes its
first byte, the provider records locally what it is about to do — `vm.pushStarted`: the provider,
the stamp it is pushing over (and on Drive that file's `version`), the revision it carries, and on
Chrome sync the buckets it writes or empties — and removes the record once the push has landed and
read back. A sync that finds the remote torn or unreadable, and that record pointing at it, pushes
again against it. Pushing again is safe for the reason the first attempt was, whoever's push left
the torn bytes: the remote it replaces was this device's base, or a remote it had already merged and
written locally before that attempt went out (the order of writes above).

*Pointing at it* is exact on purpose. A record is left behind by every push that did not land — one
that failed before a byte of it left as surely as one cut short — and taking one for a match it is
not pushes this device's copy over a revision it never merged, which is the loss this section exists
to prevent. On Chrome sync the header of an interrupted push never moved, so the match is the very
stamp the push was going over. On Drive the new `appProperties` arrive with the bytes or not at all,
so an unreadable file carries the revision of the upload that left it — but a revision is a small
number every computer counts up one edit at a time, and another computer's upload cut short at the
same one as an upload that failed here is not even unlikely. So the file must also be exactly one
change past the one this device uploaded over: Drive's `version` counts every change made to a file,
and one step on from the recorded `version` means the file the unreadable one replaced is the one
this device had merged. Whoever's upload it was, pushing over it then undoes nothing anywhere. A
Drive that counted one upload as more than one change, or a push that created the file and so has no
`version` to count from, is a record that matches nothing — which is waiting, and loses nothing.

So on Drive the computer that finishes a cut-short upload is not always the one whose upload it was:
one whose own upload at that revision, over that same file, never left matches it as well, and
pushes its copy over. Nothing is lost by that either. The computer whose upload was cut short still
holds what it carried, finds the file moved on, and merges it in on its next sync. On Chrome sync a
record must also name the torn bucket (below), so a push of this device's that never wrote it
finishes nothing there; a push that writes that bucket anyway, because its own contents changed,
replaces the torn bytes as any push over a header it has merged does.

The record is local bookkeeping only. Nothing about it reaches the sync area, so a computer on an
older version reads everything this one writes — but it keeps no record, and it still repairs the
old way, by the torn remote's shape. It is also one record, and it is the backend in force's. A move
to the other backend pushes there through the same record (§6.6), so a move that does not happen —
the connection dropped half way through its upload, the copy did not read back — puts back the
record it found. It used to leave its own in its place, or none once its push had landed, and the
one computer that could finish its push here found no record pointing at it, and waited like every
other. 1.2.3 takes a remote whose header lists a part the area does
not have — what a push leaves when it stops after shrinking or emptying a bucket — and on Drive any
file it cannot read, for damage, and pushes its own copy over it, whoever's push it was: its own,
which finishes it, or another computer's, whose revision every computer that synced it then reads as
undone. That holds for the torn remotes this version leaves, too, for as long as a 1.2.3 computer
shares the profile or the folder. A torn remote whose parts are all there, one of them disagreeing
with the header's tag, it finishes only when its next sync happens to write that bucket again, which
it does when the interrupted push went over its base: its next sync finds the remote where it left
it, and pushes the bucket it changed. When that push followed a merge, its next sync reads the torn
remote back and reports `VaultMismatch`. Updated, it has no record of a push it left torn, and every
computer waits on that remote — or, on Drive, reports it unreadable — and writes nothing over it. On
Chrome sync it mends like the race below; a Drive file left so is, like one a tool mangled, mended by
nothing here on its own, until somebody asks for the replace below.

**A push checks the buckets it leaves in place.** On Chrome sync a push writes only the buckets whose
tag differs from the remote header's (§5.2), and the header it then writes vouches for all of them,
the ones it did not write included. So before writing anything it reads those and verifies each
against the header it is replacing, through a callback that holds the key the provider never sees. One
that does not verify is a push in flight or interrupted over that header, and the push is refused
with `RemoteUnfinished`, having written nothing — unless `vm.pushStarted` says this device's own push
went over that very header and wrote or emptied that bucket. Then the bucket is written again, with
the contents the header lists, and the push goes on. Most of the time a bucket this device's
unfinished push rewrote is one whose contents it changed, so the tags differ and the push writes it
anyway. Not always: a replace import and the undo of one install items as the file or the snapshot
has them, with no new stamp, so they can bring a bucket's contents back to exactly what the header
lists — over this device's own torn bytes. Refused there, the one computer that could finish the push
never did, and every other one waited on it for good.
Without this check a computer that had not touched the torn bucket published its own header over it,
and the split was permanent: the interrupted computer found a remote that had moved, could not open
it, and had no record pointing at it, and the bucket stayed torn until some edit to a bookmark in it
happened to rewrite it. A Drive push writes the whole file, leaves nothing in place, and has nothing
to check.

The bucket has to be named, not only the header. A push refused at its very first write leaves its
record as surely as one cut short, so a record can name the header another computer's push is going
over while this device wrote nothing — and on Chrome sync it is that push's parts arriving which
starts this device's next sync (`storage.onChanged`). Matched on the header alone, such a record had
this device write the header's contents back over a push still arriving and publish its own header;
the other header landed afterwards listing bytes that were gone, and the two computers were split for
good. So `touched` lists the buckets the push writes or removes parts of, and a bucket it does not
list is waited for. What a
listed one can still hold is another computer's push over the same header that wrote the same
bucket, while an undone import here put it back; writing the header's contents over that is the race
below, and no worse than it.

**Another vault is a remote, read whole, in which nothing is this vault's.** `VaultMismatch`
(§6.5.1) is reported when no bucket opens under this vault's key and no empty bucket carries this
vault's empty tag. A remote in which anything does is this vault, torn — including one where a
bucket opens under no key at all, which is what a push that changed a bucket's part count leaves
when it stops half way: the header lists one part, the area holds the first of two new ones, and
truncated ciphertext opens under nothing.

**A pull that cannot be read whole is another vault's only when what of it can be read says so.** On
Chrome sync a header listing a part the area does not have still leaves the header, every bucket
whose parts are all there, and the empty buckets' tags. Anything of those that is this vault's makes
it this vault, torn, as above. An empty bucket whose tag is not this vault's empty tag makes it
another vault's — that tag is one value per key, so another key wrote the header — caught half way
through a push of its own, and that is `VaultMismatch`. A whole bucket that does not open says
nothing either way: one whose parts two pushes wrote with an unchanged part count does not open under
this key either, and one written under another key looks the same from here.

A vault with something in every bucket has, as often as not, neither to show. A push that changes the
part count of every bucket and stops before its header — the purge after everything was deleted, a
replace import or the undo of one — leaves the old header over no whole bucket and no empty one, and
so does a push still arriving after the area was emptied, whose header has come and none of whose
parts have. Such a pull says nothing about whose it is, and it goes to the wait like any other torn
remote: what this vault cannot read is far likelier its own push, which the computer that made it
can still finish, than another vault's. For a while it was decided the other way, on nothing in it
being recognisable, and this vault's own torn copy was reported as another vault: the computer whose
push it was could no longer finish it, the day's wait never started, and *Overwrite the synced copy*
(§6.5.1) put an older copy of this vault over it, which every other computer merged as that
revision undone — on a vault whose bookmarks had all been deleted, every one of them back. A move into
Chrome sync with `replaceExisting` (§6.6) deleted the copy outright. Before that, every such pull
went to the wait without being asked, and another vault's copy caught half way, empty buckets and
all, was offered a day later under a sentence about an unfinished upload of this vault while its own
computer still held the record to finish it. What is left of that is another vault's copy with
something in every bucket and nothing whole: it is waited on, and a day later offered for
replacing, as this vault's would be (below). A Drive file that does not decode has nothing in it to
judge by at all, and is unreadable (above) whoever's it is.

What this cannot close is the race a missing compare-and-swap leaves open (§6.1). Two computers
pushing within the seconds Chrome takes to replicate can interleave so that the header one of them
wrote lists a bucket whose bytes the other wrote — each having read its own push back, neither
holding a record. Only one of the two can mend that. The computer whose header lost holds a base the
remote no longer has, so every sync it makes reads the remote, finds it torn and waits; editing the
bookmark there changes nothing, because it never gets as far as a push. The computer whose header
won holds that header as its base, so it has nothing to pull and reports nothing. It finds the torn
bucket only when it next pushes, and its own check refuses a push that leaves that bucket in place.
The remote mends when that computer writes the bucket again — an edit there to a bookmark in it —
and the other computer then merges as usual. What the race itself overwrote stays overwritten: the
losing computer's last change to that bookmark comes back as the winner's, or as a conflict if it was
edited again meanwhile — §6.1's lost race, not something the mending adds. Before, the same race ended
in `VaultMismatch` on one of them and a permanent split. Any Chrome-sync remote no record accounts
for, such as one an older version tore (above), is waited for and mended the same way: by the
computer whose header it is. A Drive file a tool mangled is reported unreadable, and nothing here
replaces it on its own: every computer's sync reads it, none has it as its base.

**A copy waited on for a day can be replaced — on request, never by the engine.** Waiting is right
while somebody can still finish, and a dead end once nobody will: the computer whose push was cut
short was reset or retired, a torn remote an older version left has no record anywhere, a Drive file
was mangled. So when syncs have reported `REMOTE_UNFINISHED` or `CORRUPT_REMOTE` over one and the
same copy, unchanged, for 24 hours, Settings → Sync offers *this computer's copy replaces the synced
copy*. It is the replace §6.5.1 offers for `VaultMismatch`, not a mechanism of its own, behind a
second press whose sentence says what goes: the synced copy, whichever vault it belongs to, with
whatever the unfinished upload carried and anything that is only in that copy. Every other computer
then merges the new copy against the base it holds, as after any push (§6.4): what it changed since
is kept or asked about, and what it had from the discarded copy — a revision it synced and this
computer never read — reads there as undone. That is the loss the sentence names, and the reason a
person decides it.

**The sentence says plainly that the copy may be another vault's** (maintainer decision,
2026-12-07). A copy that cannot be read whole cannot be checked against this vault. On Drive a file
that does not decode carries nothing that says which vault it is; on Chrome sync neither does a torn
copy with nothing whole in it and no empty bucket (above), and another vault's caught that way looks
exactly like this vault's. So the confirmation says that the copy cannot be read as it stands and
so cannot be checked against this vault, that it may belong to another vault, and that replacing it
deletes it whichever vault it belongs to. It is one sentence, true in every case it is shown — a
copy the pull did read whole, with a bucket of this vault's beside one that does not verify, is shown
it too, and may still be another vault's header over this vault's parts — rather than one per
verdict, which would have to know what nothing here can. Nothing in the vault format says whose a copy is, and
nothing was added to say it: what is stored and what is synced stay what 1.2.3 reads.

The clock is `vm.waitingOn` (§5.1), local bookkeeping keyed to the provider and to what the copy is.
On Drive that is the stamp of the `peek()` the verdict was reached against — `vaultRev`,
`contentHash` and `version`, which move with every upload — or, for a file with no revision on it and
so no stamp, the `version` and checksum its `CorruptRemote` carries. On Chrome sync it is a hash over
every `vm.s.*` value in the area, the header and every part, read locally as the verdict is reached.
The header's stamp alone is not enough there: a push that never finishes leaves the header where it
was, so a computer whose push is cut short a second time, or whose parts are arriving while its
header has not, rewrites the copy without moving the stamp. Keyed on the header, the clock ran on
over a copy its computer had written to within the hour and still held the record to finish — and
replaced it. A run that ends in either verdict over the copy the record names leaves its start alone;
over any other, it starts the record again. Any successful sync removes it, and so do a provider
change — a disconnect from Drive is one — and a destroy, which removes every `vm.` key. Another
computer finishing, or pushing, or trying to, changes the copy, and the clock restarts: the offer is
for a copy nobody has touched in a day, not one somebody is still working on.

A clock set back cannot bring the offer forward past a time this computer has noted. The start is
never moved while the copy stays, and a record started again starts at the latest of four readings
of this clock: now, the latest a run over the record it replaces took (`seen`, which every run
ending in either verdict moves on), the time of the last sync that succeeded
(`vm.baseMeta.syncedAt`), and `vm.clockSeen` (§5.1), which the worker notes whenever it runs. Now
alone is not enough. A clock set back reads earlier than times it has already read, and the
correction that follows — an NTP resync, a battery, a hand — looks exactly like time going by: a copy
that changed while the clock was two days behind was offered a minute after it was first seen. The
wait is measured from the latest time this clock is known to have read, so a reading earlier than
that is no day past it.

The other three alone did not know that time. Each is written by a run that found something — a
verdict, or a push or a merge — so a computer whose syncs had had nothing to do for days, set back
before it first met the copy, started the wait at the backdated reading; and a sync that succeeded
while the clock was behind wrote that reading as the last sync's, and the next wait started there.
Either way the correction offered the copy a minute after it was first seen, and the worker, which
asks the same record, replaced a push its computer still held the record to finish.

So the worker notes the clock whenever it runs, the vault locked or not: every sync, idle ones and
ones that find the vault locked included; every start of the worker and every wake of the machine
from idle (the probe, §13.4); the housekeeping alarm (§7.3), every twelve hours while the browser
runs; and every lock. Each writes only once the clock has moved on an hour or more from the last
note, so most of them write nothing; none asks the network for anything, none writes to
`storage.session`, and none writes on a profile with no vault, so a destroy leaves no `vm.` key for
a worker waking after it to put back. A note already past that check when the erase lands — a sync
or a probe running alongside the destroy — still writes, and leaves that one number on the emptied
profile, which nothing reads as a vault: the next vault made there starts its waits no earlier than
it, a reading this clock did take. Notes used to be taken by syncs of an unlocked vault alone,
and a vault locked for days kept a note as old as its last sync: set back past that note, the clock
brought the offer forward by those days, and the worker replaced a push whose computer still held
the record to finish it.

Exactly: a clock set back brings the offer forward by at most the smaller of how far it went back
and the time from the last note taken before it went back to the sighting that started the wait.
The wait starts no earlier than that note, and no earlier than the clock's reading at that sighting;
a reading below the note cannot move it, so time the clock spends set back before the copy is seen
counts in that second figure in full. While the browser runs, the housekeeping alarm keeps the last
note within its twelve hours and the note's one of the moment the clock went back, unless Chrome
fires the alarm late. A computer that was switched off or asleep, or a browser that was closed,
notes nothing meanwhile, and all of that time can come off the wait: a clock set back to a time
still later than any it noted is something nothing here can tell from time that passed. A clock set
forward can bring the offer early for the same reason.

The note is a reading of this computer's clock, not part of a vault, so an adoption over this vault
(§6.5.1) keeps it while it erases every other `vm.` key. It used to go with the rest. The next note
was then the reading at the next run, so a computer that took the synced vault over its own while
its clock was behind started its next wait at the backdated time, and the correction offered a push
another computer was still holding the record to finish a minute after this one first met it. A
destroy does remove the note, as it removes every `vm.` key, and a profile with no vault notes
nothing. So a vault made or joined on a profile that had none — a new install, or one after a
destroy — has no note from before it arrived: if the clock was already set back then, there is no
note from before the set-back to bound it, and the whole set-back can come off a wait started before
the clock is put right.

The note is never moved back, and that costs something on the other side. A reading taken while the
clock ran ahead — set forward by hand, or a bad time from the network — stays the note until the
clock passes it again, through any number of syncs, and every wait started on this computer before
then starts at it: a clock that ran a year ahead for one wake of the worker postpones the offer on
this computer for that year. Only a destroy, which removes every `vm.` key, clears it; an adoption
over this vault (§6.5.1) keeps it, as above. That is left so on purpose. A rule that lowered a note
found too far ahead of the clock is a rule a clock set back by more than that margin passes too, and
that large error is one that does happen — a computer whose clock battery has died starts years in
the past — which would then be offered the copy at once over a push its computer can still finish.
The postponing side deletes nothing: the copy stays waited on, every other computer keeps its own
wait by its own clock, and the computer whose push it is can still finish it.

The worker enforces it, never only the page. `REPLACE_REMOTE_VAULT` names the offer it confirms —
`offer: 'mismatch'` for §6.5.1's, `'waited-out'` for this one — because the two are made over
different copies and their confirmations say different things: one known for another vault's, whose
only synced copy goes, and one nobody could check, waited on for a day. The request used to say
neither, and the worker replaced a copy on either verdict, so a page still showing the day's offer
after another vault had taken the area deleted that vault (on Drive, its whole folder) without the
day's wait over it that the offer stood for, and the reverse. The
worker holds the engine, syncs once so that it judges the remote as it is now and not as the page
last drew it, and goes on only when that sync reached the verdict the offer was made for. For this
one, the record must also name the provider in force, be 24 hours old by this clock, and name the
copy a fresh look finds as the removal is about to start (on Drive a `peek()`, on Chrome sync the
area's hash again). Otherwise it removes nothing and answers with the status that sync reached. It
asks for the vault once more just before the removal: a lock that landed since — the idle deadline,
a panic lock, the focus lock — removes nothing, and the answer says the vault is locked. One that
lands after the removal leaves the copy gone and this vault to be pushed by the sync unlocking runs,
and is answered the same way, not with the verdict from before, which the page read as nothing having
been replaced. On Chrome sync what is removed is the area, as for a mismatch. On Drive it is the
vault file alone: the pictures and icons beside it are this vault's, sealed under its keys and read
by every computer, and nothing about them is unfinished.

Settings draws the offer from the status every sync tells open pages about, not only from the one it
was opened with. What the worker knows of the last verdict is held in memory, and a worker that has
just woken knows nothing until its next sync — the probe on waking, or *Sync now* — so a section
drawn once, at opening, showed neither the error nor the offer to anyone who opened it after the
worker had idled. The part that says what is wrong and what can be done is drawn again whenever what
it shows changes, and an outcome whose line went with it is said in the page's live region.

### 6.4 The merge algorithm

`merge(base, local, remote) → { merged, conflicts }` — a pure function over three item maps keyed by
`id`. For each id in `base ∪ local ∪ remote`:

| base | local | remote | Result |
| --- | --- | --- | --- |
| — | present | — | take local (added locally) |
| — | — | present | take remote (added remotely) |
| — | present | present, equal | take either |
| — | present | present, differ | **conflict** (concurrent add of the same id — only possible after an import; keep both is offered) |
| present | present, unchanged | present, unchanged | take base |
| present | changed | unchanged | take local |
| present | unchanged | changed | take remote |
| present | tombstone | unchanged | delete |
| present | unchanged | tombstone | delete |
| present | tombstone | tombstone | delete |
| present | changed | tombstone | **conflict** (edit vs delete — never silently discard an edit) |
| present | tombstone | changed | **conflict** |
| present | changed | changed, **disjoint fields** | field-wise merge |
| present | changed | changed, **same field differs** | **conflict** on that field |

Field-level rules for the "both changed" case:

- **Scalar fields** (`title`, `url`, `note`, `parentId`, `order`): if only one side differs from base,
  take that side. If both differ and they are unequal → conflict on that field.
- **`tags`**: set union of (local ∪ remote), minus tags removed on either side relative to base.
  Deliberately biased toward keeping data; documented, never a conflict.
- **`thumb`**: the side with the newer `at` wins; no conflict (a thumbnail is derived data).
- **`og`**: same rule as `thumb` — derived from a page rather than typed by a person, so the side
  that changed it wins and two changed sides are settled by canonical byte order. Never a conflict.
- **`openedAt` / `openCount`**: `max` / `max`; never a conflict. Opening a bookmark is deliberately
  **not** an edit: a device that opened an item while another deleted it must not produce a prompt.
- **`createdAt`**: `min`. An item cannot have been created twice; the later stamp belongs to whichever
  device learned about it second.
- **`updatedAt`**: `max` of the merged sides.
- **`rev`**: `max(local.rev, remote.rev)`.

Resulting `vaultRev = max(local.vaultRev, remote.vaultRev) + 1`.

> **`rev` was specified as "the new `vaultRev`" and had to change.** The new `vaultRev` is computed
> *on the device doing the merge, at the moment it merges*, and `rev` lives inside the ciphertext —
> so two devices merging the same pair of vaults minutes apart stamp different numbers, their bucket
> plaintexts differ, their tags differ, and each sees the other as changed forever. That directly
> contradicts the convergence property below. `max` of the two sides is symmetric, deterministic and
> says the same thing about when the item last moved. Found by the order-independence property test,
> not by reading.

**Three things the merge does that the table above does not spell out.**

*Restores.* The two edit-versus-delete rows are about a delete made **since** the base. When the base
is itself a tombstone, a side still holding that same tombstone is *unchanged*, and the other side
bringing the item back is the "unchanged | changed → take" row — not a conflict. That is an undo
that reached one device after the delete had reached both, or *keep mine* on an edit-versus-delete
arriving at the device that deleted (which §6.5 says is not prompted). The merge used to read both
as edit-versus-delete: it asked someone who had done nothing to choose, kept the item deleted on
their side until they did, and on the restoring device pushed the tombstone back over the restore.
A tombstone that has itself moved since the base — or a restore that changed the item's type — is
still a conflict.

*Purges.* An id present in the base and **absent** from a side was purged there — its tombstone aged
past the 90-day TTL and was dropped (D20). The purge propagates when the other side agrees the item is
gone, and is overruled when the other side has since changed it: a restore, or an edit from a device
that was offline for three months. A change outranks a purge.

*Reattachment.* Two independently legal edits can produce an illegal tree — a folder deleted here
while a bookmark was added to it there, or `A` moved into `B` on one device while `B` moved into `A`
on the other. Neither is a conflict, because nobody disagreed about anything, but both leave live
items that no folder listing can reach, and an item nobody can find is lost as surely as one that was
dropped. After merging, any live item whose parent chain does not end at the root is reattached to the
top level — the minimum number of links, so a placement the user *did* ask for is not discarded.

**Properties (property-tested in Phase 7, over 200 seeded random scenarios each):**

- *No loss*: every id present and non-tombstoned in `local` or `remote` appears in `merged` or in
  `conflicts`, unless it was in the base and the other side deleted or purged it. Nothing is dropped
  that somebody did not ask to drop.
- *No question nobody asked*: a conflict is raised only for an id **both** sides changed relative to
  the base — a change of type aside, which only an import reusing an id can produce. The random
  bases include tombstones and the sides include restores, so the undo path is searched too.
- *Idempotent*: `merge(m, m, m) = m`, changing nothing and therefore costing no bucket write.
- *Order-independent*: `merge(b, l, r)` and `merge(b, r, l)` produce the same conflict set with `mine`
  and `theirs` swapped, and agree on every item that is not conflicted. They deliberately **differ**
  on the conflicted items, because each run provisionally keeps its own side (§6.5) — and on those
  items' descendants, which are reattached differently when the two sides disagree about a folder.
- *Convergent*: after both devices sync twice with no further local edits, their **bucket tag tables**
  are identical. Not their ciphertext: every seal draws a fresh IV, so two devices holding the same
  bookmarks hold entirely different bytes. The tag is an HMAC over each bucket's canonical plaintext,
  so equal tags mean equal contents — and it is the same comparison the provider uses to decide
  whether a bucket needs writing at all.

**What makes it terminate.** A merge that ends in a push at a fresh revision would be seen by the
other device as a moved remote, merged, and pushed back at a fresher one, forever, without a single
bookmark changing. So after merging, the engine compares the item set it was about to send against the
one it just pulled; if they are the same, it adopts the remote's `vaultRev` verbatim and pushes
nothing. That comparison is the reason two peers ever agree they are done. The one thing it cannot see
is a password changed on this side only, which is pushed all the same (§6.3) — once, after which the
other side has it and the comparison holds again.

### 6.5 Conflicts

Conflicts are persisted to `vm.conflicts` (encrypted) and surfaced in a dedicated manager view. Until
a conflict is resolved:

- the merged vault (with the **local** side provisionally applied for conflicted fields) is fully
  usable
- a persistent, non-blocking banner shows the count
- **nothing is pushed** for the conflicted items — the rest of the vault continues to sync normally

**How "nothing is pushed for the conflicted items" is implemented.** Everything the engine sends is
the local vault put through `outboundView`: the item set with the **remote** side restored for every
unresolved conflict. The merge base is written from the same view. So a push cannot overwrite the
other device's answer, the base honestly records what the remote holds, and the rest of the vault
travels normally in the same push. Locally the item still shows this device's version, which is what
keeps the vault usable while the banner is up.

**A record follows the remote it protects.** The other device was never prompted, and goes on using
the bookmark — adds a note, moves it, merely opens it. A record that kept the version it took at
detection would put that old version back in every push, writing it over each such change for as
long as the banner is up, and two devices that disagree about the item would then trade pushes for
ever. So every merge re-measures the records already pending (`pendingAfter`): `theirs` becomes the
remote's current copy of the item, and `mine` the merged one, which is what *keep mine* keeps; what
the record is about (`fields`) and when it was found stay as they were. A disagreement that has gone
away on its own is dropped: both sides have deleted the item, or both are live and agree on every
field the record names. An edit-versus-delete whose deleted side has come back is **not** dropped —
that device's copy of the item it deleted never took the other side's edits, the merge reads the
older values as changes, and pushing them would undo an edit nobody chose to undo. Only sync records
are re-measured: an imported file's side is not on the remote and does not move (§11.1).

A record follows the remote also when the vault holds nothing under its id any more (below). Its
`mine` stays as it was, and `theirs` moves; left standing, it traded pushes with a device that had
merely opened the bookmark.

**A second disagreement inherits the first.** One found on an item whose record is still pending
replaces that record — its two sides are the current ones — but takes over what it was holding back
(`foldConflicts`): the older record's `fields` join the newer one's, and an edit-versus-delete stays
one. The merge that found the second cannot see the first. The base has held the other device's side
since then, so this device's provisional answer reads as a change only it made, and the new record
names only what disagrees on top of it. Replaced outright, as it used to be, the record was dropped
the moment the *second* disagreement went away, and the answer to the first — which nobody had chosen
— went out as an ordinary edit and was taken by the other device. An edit-versus-delete has no
fields to carry over: the restored copy is stale in ways a list of fields cannot name, tags among
them, which is why it is never dropped while both sides are live.

Resolution offers, per conflict: *keep mine*, *keep theirs*, *keep both* (duplicates the item with a
new id and a `(conflicted copy)` title suffix), plus batch versions of each. *Keep both* is withheld
when one side is a deletion — keeping both would mean keeping a deletion. Resolving builds the same
mutations the manager would build if a person had typed the answer, applies them, and drops the
record; the item then rejoins the outbound view and is pushed.

**This device's side is what the vault holds now, not what the record says.** Between two merges the
two part: the bookmark is deleted here while the question waits, a replace import (§11.1) takes it
out, its tombstone is purged, or an unlock leaves it out (§3.3). The question is shown and answered
from the vault. An item it does not hold is shown as deleted on this side, *keep both* is withheld
as for any deletion, and *keep mine* keeps it gone. *Keep theirs* restores a deleted one, and adds
one the vault does not hold: under the same id and title, so that the other device sees its own
bookmark and not a copy in its place, in the folder the other version is in if the vault has it and
at the top level if not, with its preview. An item the vault does hold is not moved to a folder it
does not. Answered from the record, it was an edit to an item that was not there, which is refused —
and with it every other answer in the same batch, so one such record kept *keep theirs* for all of
them from settling any. For the same reason each answer in a batch is worked out on the vault as the
ones before it leave it: one may delete the folder the next one's bookmark is in, or bring it back.

*Keep mine* changes no bookmark at all — the item already holds this device's version, and the only
thing that moved is the record that was keeping it out of the outbound view. The sync that follows a
resolution is therefore forced rather than conditional, or the engine would see an unchanged
`vaultRev`, conclude there was nothing to send, and leave the resolution on one device.

**A resolution has the engine to itself** (`holdSync`, as a migration does, §6.6): the records are
read, the mutations applied and the answered records dropped once the sync in flight is over, and a
sync asked for meanwhile waits. That run read the records before the answer. With a moved remote its
merge measured the answered item again, found the two sides still apart and wrote the record back,
so the conflict returned and *keep both* could add a second copy. With nothing to merge it pushed
the other side under the old record and recorded that in the base. The forced sync is asked for once
the hold is released: a run that starts first reads the records without the answered ones, and the
forced sync that joins it forces the re-run (§6.3).

**Only the device that discovered the divergence is prompted.** The other one sees its own version
still on the remote and has nothing to decide. Resolving on both sides is possible — if each device
edited the same bookmark again in the meantime — and simply raises the disagreement again rather than
silently overwriting one of them. Each round strictly reduces the disagreement, so it terminates.

### 6.5.1 Joining from a second device

A profile with no vault of its own but a vault in the sync area is a **second computer**, not a
first one, and it is offered the master password rather than the create form — in the popup and in
step 2 of the setup flow (§12.5), which is the one Chrome opens by itself. It is one form,
`src/ui/adopt-form.ts`, as there is one that creates a vault. Chrome can bring the synced copy after
setup has drawn the create form, and nothing announces it, so setup asks `GET_STATE` again before it
creates, and shows this form instead when the answer has changed.

Everything needed is already in the header the first device pushed: the KDF salt and the wrapped
DEK (§3.1). So the whole of the setup is the password the user already knows — nothing is exported,
copied, scanned or typed in beyond that. `session.state()` reports `adoptable` from a single
`peek()`, asked only when there is no local vault; `UNLOCK` then routes to adoption instead of a
local unlock, because from where the person is standing the two are the same act.

`repo.adopt(vault, password)` derives the KEK from the *pulled* header, unwraps the DEK and decrypts
every bucket **before writing anything**. A wrong password throws `WrongPasswordError` and leaves
the profile exactly as empty as it was; writing the header first and validating second would leave a
half-adopted vault behind every typo. `deviceId` is regenerated rather than inherited — it is the one
header field that describes the install rather than the vault, and two devices claiming to be the
same one would mislabel every side of every future conflict.

The merge base is written as the last step, from the adopted item set at the remote's `vaultRev`.
Without it the first sync after joining would find no base, read every item as a local add, and push
the whole vault straight back at the device it came from.

**Two vaults, one sync area.** Someone can decline to join and create a separate vault instead; the
create screen says plainly that it will not sync with the one already there. If they do, the next
sync pulls a vault whose ciphertext will not open under this device's key, and that is reported as
`VaultMismatch` rather than as corruption. Nothing is damaged and nothing is overwritten — the
mismatch is detected in `openEncrypted`, before anything is pushed — but the two cannot be merged.
*Nothing* in it opens, and that is what tells it apart from this vault caught half way through
another computer's push, where some buckets open and one does not (§6.3).

**A vault with nothing in it has no ciphertext to fail on**, so its header has to prove it instead.
An empty bucket is stored nowhere (§3.1), and its tag is the HMAC of `{"items":[]}` under the
vault's own `k_hmac` — one value per key, which another vault's empty header does not carry.
`openEncrypted` checks every such tag, and refuses a header with no bucket table at all. It used to
skip them, and a vault created beside a synced one and pushed before its first bookmark — a takeover
of the sync area, or a destroy that removed the synced copy and a create after it — opened on every
other device as *that* vault with everything deleted. The merge then deleted it: every bookmark not
edited since the last sync read as removed on the other side, and with no synced settings to tell the
two apart the device adopted the other vault's wrapped key too, so its own password stopped opening
it. It is a mismatch like any other, and asked about like any other.

**It is not evidence of a different password**, and the UI must not say that it is (it did, until
the second post-Phase-11 pass). A vault created a second time is a *new vault* whatever it was given
to open it: `create()` draws a fresh random DEK, so the wrapped key in the sync area was never
derivable from this profile's typing. The likeliest way to land here is therefore not two people and
two passwords, it is **one person whose `storage.local` went away** — a reinstall, a cleared profile,
an extension id that changed with a build variant — who typed the same password into a new vault and
cannot understand why sync refuses it.

**Saying so is not enough, and for a while that was all we did** (maintainer-reported after
Phase 11). The status line named the problem correctly and offered nothing to do about it — and
because the toolbar's sync status *is* the Sync-now button, the one thing on screen anybody could
click re-ran the merge that cannot work and appeared to do nothing at all. It is not a failure with
a cause to fix; it is a **question with two right answers**, and which one is right is not something
the extension can know. Settings → Sync carries both, neither preselected and neither on one press:

- **"Overwrite the synced copy with this vault"** (`REPLACE_REMOTE_VAULT`): delete the remote, drop
  `vm.baseMeta` — after a deletion the base is a lie, and a merge that believes it would read the
  next thing to appear there as a mass deletion — and push this vault with `force`. Gated on a
  second press, like destroying a vault is, because it discards another vault's only synced copy.
  The request says so (`offer: 'mismatch'`): the same request replaces a copy of this vault waited
  on for a day (§6.3), under a confirmation that says something else is lost, and each press is
  acted on as the offer it confirmed. The worker syncs first, with the engine held, and goes on only
  when that sync still finds a mismatch. Anything else is not what was offered, and is answered with
  the status that sync reached, nothing removed: a page drawn before another computer settled the
  mismatch, or before the copy turned out to be this vault's own waited on for a day, must not
  delete what is there now. The base is dropped once the deletion has happened, not before; a
  removal that failed leaves a remote the base still describes.
- **"Use the synced vault on this computer"** (`ADOPT_REMOTE_VAULT`, added in the same pass): pull
  it, and `VaultRepository.adoptOver` derives the KEK from the **pulled** header, unwraps the DEK and
  decrypts every bucket *before* `clearVault()` removes anything. A wrong password, a truncated pull
  or a tag that does not verify therefore costs nothing at all: the old DEK is still in
  `storage.session`, so the next read rebuilds the vault that is still on disk. It is refused while
  locked, and that is a gate rather than plumbing — knowing some *other* vault's password must not
  be a way to erase this one. The merge base is recorded exactly as an adoption from an empty
  profile records it, and the Drive record is put back minus its refresh token (that token is sealed
  under the departed vault's `k_items` and is noise now; a profile on the PKCE route signs in to
  Google again from Settings, which seals a new one — §13.2). The erase leaves the three keys
  that describe this computer and no vault. `vm.clockSeen` is a reading of its clock, which the day's
  wait on a copy nobody finishes is measured against (§6.3). `vm.onboarding` is the setup guide's
  progress here. `vm.settings` keeps every per-device field — the toolbar's look, the manager's
  columns, the local-preview opt-in, the quick menu's tab — and its backend is set to the one the
  vault was adopted from before the session starts. The adopted vault's record is then laid over it
  at that start, as at any unlock (§6.7): a preference the adopted vault stamped takes its value,
  and one it never stamped keeps this computer's, as on a second computer joining from empty, and
  is not stamped into the vault for it. The erase used to take all three: the toolbar went back to
  its default look at the next wake, every preference the adopted vault had no opinion on went back
  to its default, and the confirmation had said nothing would be lost but bookmarks.

  The session on the vault here ends once the password is proven, before anything is erased (§5.5),
  and the adoption has the sync engine to itself (§6.6) from before the erase until the base is
  recorded. A sync of the vault being replaced, still running — a push to Chrome sync while the vault
  adopted is in Drive — finishes first. It used to go on beside the adoption: the record of a push
  of it cut short (§6.3) was left on the adopted vault, and a base or conflicts it sealed under the
  old key could land after the adoption's own.

Neither is ever something the engine decides on its own, at any confidence.

**A mismatch read off a copy that is not whole has one answer, not two.** On Chrome sync another
vault's copy can be caught half way and still be known for another vault's — its header says so, and
a part it lists has not arrived, or never will (§6.3). The adoption cannot work on that copy: it pulls
first, and a pull missing a part is refused before anything here is touched, so the press ended in
"that could not be synced" and the status line sent the person back to the screen they had pressed it
on. The status says when a mismatch was read off such a copy (`incomplete`, on `SYNC_STATUS`), and
while it does Settings leaves *Use the synced vault on this computer* out and says why in its place:
the other vault's copy is not complete yet, and can be used here once it is. The next sync that reads
it whole draws the answer again. The overwrite works on such a copy as on any other — the area goes,
and this vault is pushed into it — and is offered as usual. A Drive copy is never read in part.

### 6.6 Provider migration

**chrome → drive**
1. Authorize (`drive.file`), create `/VaultaMark/`, upload the current light tier, set
   `appProperties.vmRev`. A folder that **already holds a vault** is adopted rather than overwritten
   when it opens under this device's key — that is a second computer reconnecting, and uploading
   over it would destroy what the first one had. One that does not open is reported as
   `VaultMismatch` and nothing is touched — unless something in it does open under this key, which
   makes it this vault torn, the judgement the engine makes (§6.3), made here in the engine's terms.
   On Chrome sync the move then fails as `unfinished`, and so it does when the pull cannot be read
   whole because a part the header lists is missing from the area — a push still arriving, or one
   cut short after it shrank a bucket: nothing is merged, nothing is written, the two answers to a
   mismatch are not offered — the first would delete a copy holding that push — and asking again
   once it is complete is the way on. That pull is judged as the engine judges it (§6.3): it is
   another vault's push, reported as `VaultMismatch` like any other vault, only when what of it can
   be read says so — an empty bucket under another key's tag — and `unfinished` otherwise, which
   leaves the copy alone under `replaceExisting` too. Judged on nothing in it being this vault's, a
   move with `replaceExisting` deleted this vault's own unfinished push from a vault with something in
   every bucket. On Drive, where an upload has no middle, a file that does not
   decode or does not open is `unreadable`, worded as `CORRUPT_REMOTE` is: the copy there cannot be
   read, so nothing was written to it, and the vault has not moved. So is a target whose header
   cannot be read at all, on either backend. A move used to report both as `unknown`, "that did not
   work". Neither offers an answer on the migration's screen: the day's wait and the replace of
   §6.3 belong to the backend in force, and the target is not in force yet. This holds for step 2's
   target as well.

   **Adopting is a merge** (`mergeRemote`, the engine's own): the merge is written locally first,
   conflicts next, and then pushed against the stamp read *before* the pull (§6.3) — or not pushed
   at all, at the folder's own revision, when the folder already holds it. It is never a push of
   this device's items. That is what this step did until it was found to lose data, and every check
   after it passed: the stamp was current, the read-back matched what had been sent, and the base
   recorded at the flip described that push. The first computer's next sync then measured it
   against *its* base, read whatever it had added since moving as purged and whatever it had edited
   as this device putting the old value back — and both were gone from both computers, with no
   conflict and no error. "The merge engine takes it from there", which this step used to say, was
   true of no merge that ever ran.

   **The base of that merge is not `vm.base`.** That one describes the backend being left, and on a
   second computer it holds what was pushed there *after* the first had gone: the first computer's
   migration empties Chrome sync, and the next sync of every other one simply publishes its own
   copy there again. None of that has ever been in the folder, so measured against it this device's
   own adds read as purged in the folder and its own edits as the folder putting the old value back.
   Nothing records where the two last agreed, and the merge is a first sync (§6.4, base `null`):
   what only one side has is kept, and an item both have and disagree about — an edit or a delete on
   either computer since they last shared a backend — is a conflict for the device connecting, with
   the folder's version held back until it is answered (§6.5). Asked rather than guessed, because
   the guess would be a coin toss between two people's work.

   **There is no exception for a copy this device wrote last**, though one was made for a while: a
   header carrying this device's own `deviceId`, read as "nobody has touched it since, so it is an
   ancestor of everything here". It is not. What a device pushes is the outbound view (§6.5), with
   the other side of every conflict it is holding back in place of its own, so that copy is an
   ancestor only together with those records — and a record can be gone by the time the device
   comes back, settled against another backend whose copy agreed with it (`pendingAfter`). Measured
   against the copy, this device's side then read as an edit made since, and it replaced the other
   computer's edit on every computer with no conflict anywhere. A failed attempt retried leads to
   the same place: the first one may have uploaded before it stopped. So a computer coming back to
   its own old copy is asked about what it changed while away, a delete included, like any other.

   That refusal has the same two answers §6.5 gives, reachable from the screen that reported it —
   and it needs its own wiring for both, because the migration refuses *before* flipping anything.
   `providerId` is still `chrome` at that point, so "overwrite the synced copy" would clear Chrome
   sync and never touch the Drive folder in question: taking the folder over is `CONNECT_DRIVE`
   again with `replaceExisting`, which deletes what is there and pushes against an empty backend
   (a compare-and-swap against the stamp of a file that has just been deleted would fail its own
   precondition), with the verification and the flip still attached. Joining the Drive vault
   instead is `ADOPT_REMOTE_VAULT` with `from: 'drive'` — named explicitly for the same reason.
   Without these, a Drive folder holding another vault was the one state a second computer could
   not get out of at all: adoption from an empty profile reads the backend out of `vm.settings`,
   which is `chrome` until a migration succeeds.
2. Verify: `peek()` returns the expected stamp; `pullLight()` round-trips to an identical item set —
   after an adoption, the merge as it was pushed, with the folder's side in every held conflict.
3. Flip `vm.settings.providerId = 'drive'` and rewrite `vm.baseMeta` — the spec said *reset*, and
   writing the base we have just verified is the same thing one round trip earlier: the next sync
   would otherwise read every item as a local add and push the whole vault straight back. The base
   is what was verified, at the revision it was pushed at. How the last sync ended goes with the
   flip, in either direction: its error is about the backend being left, and "storage is full" is
   what sends people here.
4. Offer to clear the `chrome.storage.sync` copy (default: yes, after a successful verify) so other
   devices do not keep two systems of record. Devices still on the old version will see the sync copy
   vanish; they are told to connect Drive. **This is why the flip is a deliberate, explained action,
   not a silent optimization.**
5. Start capturing thumbnails from the next add.

**drive → chrome**
1. Compute the light tier's projected `storage.sync` size. If it exceeds 95 % of quota, **refuse**
   with a message naming the number of bookmarks that would fit and offering to export first.
   Projected means sealed exactly as the push would seal it, not estimated: the estimate this used
   to be (a third of the plaintext, for compression) refused notes that compress well although they
   fitted, and let through notes that do not, for Chrome's own quota to refuse at the push — which
   reached the user as "that did not work" rather than as a number.
2. Push to `storage.sync`, verify, flip `providerId`, reset the base. A vault already there that
   opens under this key is adopted exactly as in step 1 above — it is another computer that never
   left Chrome sync. What is measured then is the **merge**, before any of it is written: this vault
   can fit on its own and the two together not, and the refusal says the count is of both. One that
   does not open is refused as `mismatch`, and the refusal names **Chrome sync** — the backend the
   other vault is in — and says the vault still syncs through Drive. Neither of §6.5's answers is
   offered on that screen: the two step 1 wires up both act on the Drive folder, which on the way
   back holds this vault's own copy. Offered there, "overwrite" connected Drive again and reported a
   replace that never touched Chrome sync, and "use the synced vault" erased this profile's vault for
   the Drive copy of itself, losing whatever had not reached Drive yet. That vault leaves Chrome sync
   from the computer that uses it.
3. Keep existing thumbnails in the local cache but stop syncing them; warn that other devices will
   lose access to previews.
4. Leave the Drive files untouched unless the user explicitly asks to delete them.

Rollback: if verification fails at any point, the original provider stays active and nothing is
flipped. Nor is the record of a push this computer left unfinished in the backend in force
(`vm.pushStarted`, §6.3): the move's own push into the target writes the same record before its
first byte and clears it once it has landed, so a move that does not happen puts back the one it
found — the backend in force is the one whose push it is to finish. An adoption's merge is already
written locally by then and stays: it only brings the target's vault into this one, and it travels
through the provider still in force. So open pages are told as soon as it is written, as after any
merge (§6.3), and a failure from then on — a write of its own refused here included — carries
`merged` in its result. The sentence that reports it says the vault has not moved and that what was
there was merged in all the same; every one of them used to end "so nothing was changed", over a
list that had just grown by the other computer's bookmarks.

**A migration has the engine to itself** (`holdSync`): it starts once the sync in flight is over,
and a sync asked for while it runs waits and then goes through whichever provider it left in force.
An adoption writes the vault, its conflicts and the base as a sync does, and a sync beside it — one
`storage.onChanged` starts whenever another computer writes to Chrome sync — runs against the
backend being left: conflicts it read before the adoption wrote its own went back over them, so the
flip happened with nothing holding the folder's side back, and the next sync pushed this device's
side over it. A base it recorded after the flip would describe the wrong backend.

### 6.7 Settings that travel

`vm.settings` is two halves. The per-device half stays in `storage.local` (§5.1); the rest is a
record inside bucket 0's payload (§3.2), and therefore inside the ciphertext, and therefore wherever
the vault is.

```ts
type SyncedSettings = { [field]?: { v: string | number | boolean; at: number } };
```

**Why encrypted, when a theme is not vault content.** Because `chrome.storage.sync` is replicated by
Google whatever it holds, and "which of our users leaves the vault unlocked forever" is not a fact
worth publishing in the clear when encrypting it is free.

**What travels:** `theme`, `idleTimeoutMinutes`, `lockOnBrowserBlur`, `stripTrackingParams`,
`reuseIncognitoWindow`, `clearHistoryOnLock`, `quickClose`, `sortBy`.
**What does not:** `sidebarWidth`, `detailWidth`, `providerId`, `popupView` — a screen, a
connection and a habit, not a vault.

**Merge rules.** Last writer wins **per field**, on the field's own `at`; never a conflict, and no
UI. Two devices disagreeing about a theme is not a disagreement worth interrupting anybody over, and
per-field means a device changing the sort order cannot silently revert another's idle timeout. A
tie — equal `at`, different values — is broken by comparing the *values*, because the merge runs on
whichever device noticed the divergence first and an order-dependent answer is exactly how two peers
trade revisions forever (the same trap §6.4 documents for `item.rev`).

**A field nobody has ever changed stays out of the record.** This is the part that is easy to get
wrong: stamping all eight fields on the first edit makes that device claim seven defaults it never
chose, at a timestamp that then beats another device's real change. An absent field defers to
whichever device has an opinion, which is what an untouched preference should do.

The record is written only while the vault is unlocked, so the vault is the authority and
`repo.adopt` carries it across — which is what makes a second computer arrive with its settings
rather than with the defaults. Adopting the synced vault over one this computer holds (§6.5.1) lays
it over this computer's settings in the same way, never over the defaults: what the adopted vault
has no opinion on stays this computer's, and out of the record.

**Settings arriving from another computer never lengthen the idle window already running.** A merge
that brings them across re-arms the auto-lock against them (§7.3), and that is not activity on this
computer: another one changing its sort order says nothing about whether anyone is at this one. So
the deadline becomes the earlier of the one the session had and a full window from now under the
arrived timeout. A shorter timeout takes effect at once, a longer one at the next real activity
here, and a switch to or from *Never* at once, because there is no earlier of the two to take. A
merge that leaves the deadline where it was writes nothing to the session record.

---

## 7. Service-worker lifecycle

MV3 service workers are terminated after ~30 seconds of inactivity (and on browser idle, and on
crash). Everything must survive that.

### 7.1 What survives, and how

| State | Survives SW death? | Mechanism |
| --- | --- | --- |
| Vault ciphertext | yes | `chrome.storage.local` |
| Unlocked DEK | **yes, until the idle timeout or browser exit** | `chrome.storage.session` (memory-only) |
| Decrypted item set | no | re-decrypted on demand; ~50 ms for 1,000 items |
| Search index | no | rebuilt lazily on first search after a wake |
| Auto-lock deadline | yes | `unlockedUntil` in `storage.session` + a `chrome.alarms` alarm |
| Sync state | yes | derived from `vm.baseMeta` + local buckets + a fresh `peek()` |
| In-flight sync | no | restartable by design (§6.3) |

**One decrypted vault per worker.** A cold worker often wakes to several messages at once — a list
and a preview, an open and the freshness probe — and every one of them that needs the vault waits
on the same rebuild rather than starting its own. A `VaultRepository` writes the header from its own
bucket table, so two of them are two writers on one header: the second puts back the tag of a bucket
the first has rewritten, and the vault no longer opens. A rebuild that finishes after an unlock has
opened the vault defers to that one for the same reason.

**Why not memory-only keys.** A memory-only DEK dies with the worker, i.e. roughly every 30 seconds
of inactivity, which means a password prompt every time the user opens the popup. That is not a
security posture, it is an abandoned product. `chrome.storage.session` is the platform's answer:
memory-backed, never written to disk, cleared on browser exit, and restricted to trusted contexts.
We combine it with a real idle timeout (default 10 min), an explicit lock command, lock-on-blur as an
option, and "require password after browser restart" (free — session storage clears anyway).

**Lock-on-blur is off by default**, and its name in the UI matters more than it looks. It locks when
the window the vault was unlocked in stops being the one in front — *every* switch to another
application, and every switch to another Chrome window. At 600,000 PBKDF2 iterations that is a
password prompt per alt-tab: a defensible posture to offer, a bad one to impose, and a worse one to
imply with a label like "lock when I leave Chrome". The UI says "lock when this window loses focus"
and spells out both consequences next to the toggle — including that opening a bookmark in incognito
(§9) puts a new window in front and therefore locks.

**The focus state is sampled, never awaited, because Chrome's focus event does not report what this
setting is about.** Measured 2026-08-22 on Windows 10 against the real `dist/`, with a listener
recording `chrome.windows.onFocusChanged` in the service worker:

| What the user did | What `onFocusChanged` said | What `getAll()` said |
| --- | --- | --- |
| Switched to another application | **nothing at all** | no window focused |
| Minimised the last window | **nothing at all** | no window focused |
| Opened the toolbar popup | the window's id, then `-1`, 1 ms apart | no window focused |
| Came back to Chrome | the window's id (sometimes then `-1`) | that window focused |

Two things follow. The event is not a signal — it is missing exactly when the user leaves, and it
arrives when they have not — so it is treated as nothing more than a reason to go and look. And an
open toolbar popup is *indistinguishable* from a browser nobody is in front of: Chrome's window model
has no entry for a popup, so "the quick menu is open" and "the user is in another program" are the
same state, which is why the 1.2.0 build locked the vault the moment its own quick menu opened.

So the policy asks two questions, from state rather than from events:

1. **Does one of our own pages hold the keyboard focus?** The popup and the manager each keep a
   `vm.focus` port open (`src/shared/focus-beacon.ts`) and report `document.hasFocus()` over it. A
   port rather than a message because the interesting event is the page *going away*, which
   `onDisconnect` reports for it. A focused page rebuilds the port when the worker is torn down under
   it; an unfocused one has no claim to restate and stays quiet. A connect that never opened at all
   is a third case, told apart by `runtime.lastError` and retried with a backoff rather than at once:
   reloading an unpacked build reloads the open extension pages a few milliseconds before the new
   worker has registered `onConnect`, and a page whose single connect failed is in no beacon set, so
   it can be neither heard nor asked. **A claim is never trusted at the
   moment a lock is decided — it is re-asked for.** Minimising a window fires no `blur` in the page
   inside it (measured the same day, which is how this was found: the vault stayed unlocked behind a
   minimised browser because the manager tab was still claiming a focus it had lost), so the worker
   drops every claim and pings each beacon, and the settle below is the window the answers arrive in.
2. **Is the focused window the one this session belongs to?** `SessionRecord.focusWindowId` is
   recorded when the vault is unlocked (from `getLastFocused()`, because the popup that unlocked it
   is covering every window at that moment), or when the setting is switched on during a session,
   and never moves afterwards — under this policy, the focus leaving that window ends the session, so
   there is nothing to move it to. Any other settings change keeps it: `updateSettings` rewrites the
   record and used to re-ask, which handed the session to whichever window a theme was changed from.

A "no" to both starts a **750 ms settle** and asks again. The settle is not a tolerance for switching
windows; it is there because the popup's claim and Chrome's focus event are two messages in flight at
once, and a sample taken between them reads "nobody has it" for a browser that is perfectly in use.

Three triggers lead to that sample: any focus event, any page reporting its own blur, and the
`vm.focuswatch` alarm — periodic at Chrome's 30-second floor, armed only while the vault is unlocked
and the setting is on. The alarm is what covers the case Chrome reports nothing at all for: leaving
the browser while an ordinary web page is on screen locks within half a minute of the switch, while
leaving with the popup or the manager in front locks within the settle, because those pages say so
themselves.

Three things were confirmed against the real `dist/` before this was called fixed: an open toolbar
popup does not lock, another Chrome window taking the focus locks within about a second, and a
browser sent to the background with an ordinary page in front locks at the alarm's 30 seconds.
**Note for anyone testing this in Playwright:** it emulates focus on the pages it drives, so any
extension page it can see — the onboarding tab included — reports `document.hasFocus() === true` for
ever and claims the focus for ever. Close every extension page before testing the window half of the
policy, or measure the page half by hand.

One case is genuinely indistinguishable: an incognito window opened while "Allow in Incognito" is
off. Chrome hides that window from the extension completely, so no window appears focused and nothing
contradicts it. VaultaMark refuses to open a vaulted link in that state (§9), so reaching it means the
user opened incognito by hand — and locking is the right reading of a window we are not permitted to
see.

### 7.2 Cold-start budget

The SW entry does only: register listeners, read `vm.settings` (small), and return. Key derivation,
decryption, index building, and provider init are all lazy and triggered by the first message that
needs them. Budget: **< 50 ms** from cold start to the first handled message. Enforced by a test with
a stubbed clock and by the Phase-12 budget script.

### 7.3 Alarms

`chrome.alarms` has a 30-second minimum period for unpacked extensions and 1 minute for packed ones
in some Chrome versions; we therefore never rely on alarm precision for security. The alarm is a
*convenience* that locks proactively; the *authority* is the `unlockedUntil` check performed on every
session rehydrate. An attacker who suppresses alarms still cannot use an expired session.

| Alarm | When | What it does |
| --- | --- | --- |
| `vm.autolock` | armed at `unlockedUntil`, floored at 30 s, cleared on lock, on destroy and for a "never" session | re-checks `unlockedUntil`: locks if it has passed, **re-arms if it has not** |
| `vm.housekeeping` | every 12 h, armed once per worker start if not already armed | purges tombstones past the 90-day TTL (D20), only while unlocked; notes the clock for the day's wait (§6.3) and deletes an expired replace-import undo (§11.1), locked or not |
| `vm.focuswatch` | every 30 s, armed while the vault is unlocked and *lock when this window loses focus* is on; cleared on lock, on destroy, when the setting goes off, and by a firing that finds it off | samples the focus (§7.1) |

`vm.autolock` re-arms rather than locking on an early fire, because Chrome clamping a short delay is
routine and locking a still-valid session would be a bug the user experiences as random logouts.
`vm.housekeeping` is checked before it is created: `chrome.alarms.create` with an existing name resets
the schedule, so recreating it on every worker start would produce a periodic alarm that never fires
on a profile the user touches often.

`vm.focuswatch` is cleared by a destroy as by a lock: a destroy ends the session too, and erases the
settings with the vault, so the watch had nothing left to watch and woke the worker every thirty
seconds until a vault was created again. It did so until 1.2.3, and a firing that finds the setting
off clears it, which is what puts such a profile right. A firing that finds the vault locked does not:
an unlock writes its session before it arms the watch, and clearing it in between would leave that
session with no watch at all.

### 7.4 The panic lock closes our pages

Every lock takes the open pages' dialogs down (§17.2), and with them what the pages drew from the
vault: the popup and the manager repaint as locked, and onboarding repaints the step it is on,
which puts its history list away (§12.5) — it does not say the vault is locked. The guided
incognito prompt draws nothing from the vault and stays as it was.

**The manager is taken down, not only blanked.** Nothing was left on screen, but everything behind it
stayed in the page's memory for as long as the tab was open: the list, the folders and tags, the
bookmark in the detail pane, the search. The manager's listeners held it, and after the next unlock
they went on reading the vault again, out of sight. A locked manager page never opens again by itself
— it is reloaded — so on `SESSION_LOCKED`, once the screen is blank, it lets go of all of it:

- **What it set up ends**: its listeners, for broadcasts, on the document and on every element it
  drew, its timers, the stored icons (§10.1) and every picture's object URL. All of it is set up
  through `src/manager/life.ts` or, on an element, through `h` and `on` in `src/ui/dom.ts`, which is
  what ends it.
- **What it drew is taken apart**: no text, no attribute and nothing typed is left in an element, and
  none is joined to another. Chrome keeps hold of elements by itself. The one clicked, right-clicked
  or dragged last is in its hands until there is a next one, with everything it was part of, also
  when a repaint took it off the page long before the lock (measured 2026-12-19 in heap snapshots,
  Chromium 160). A page cannot ask which they are, so the manager notes every element that leaves the
  page, weakly, and at the lock takes apart each one still in memory.
- **It asks for nothing more.** A request made after the lock is answered `VAULT_LOCKED` without being
  sent, no dialog is opened, and an answer that is part of the vault and comes after the lock is
  turned away.
- **The answer to something the user asked for is still said.** What became of a destroy (§5.1)
  arrives after the lock by design, and a save, an import, a sync, a settled conflict, a history
  clean-up, a change of password or a move to or from Drive that the lock caught half way still says
  how it ended. Nothing comes after that sentence: the screen that would open next is not opened, as
  its refusal would be said in the sentence's place. Nor is a *Sync now* from Settings that failed:
  one pressed during a destroy is answered after it, and an error stays until something else is
  said. This is why the page is not simply reloaded: the sentence would go with it. What waits for
  such an answer keeps the manager's variables alive until it comes — as long as Google's consent
  window is open, say — so the state is emptied at the lock as well: it is one object, put back to
  what it was before anything was read. Only the request itself, with what it was about, lasts until
  its answer.
- **The page's live region is left as it is.** What is said there never names anything of the vault:
  no title, no address, no tag.

ESLint refuses the usual ways round this in `src/manager/`, by the name of the method whatever it is
called on: a listener added by hand, a timer, an observer, a message sent directly. So a screen added
later is covered without having to know this section, but for one thing the rule cannot see: a module's
own variable that holds anything read from the vault has to be emptied at the lock (`onEnd` in
`life.ts`).

What was typed into the detail pane and not saved goes with the rest, the edits kept for a bookmark
that had left the list among it (ACCESSIBILITY §2.3): that text is in the page's memory and nowhere
else, and no unlock brings it back. What stays belongs to the page and not to the manager
(`manager.ts`): it follows the theme and reports its focus (§7.3). All of this is about what the page
holds on to; when Chrome overwrites the memory it lets go of is Chrome's business, as it is for a key
(§4.5).

The panic lock — the `panic-lock` shortcut, and `LOCK { panic: true }`, which is the same lock sent
as a message — promises more (PLAN Phase 4): **nothing of VaultaMark's is left on screen.** A tab
that says "The vault is locked." still says what is installed and what was being looked at a second
ago, to exactly the person that shortcut is pressed for. In order:

1. **The key first.** No flush and no history hook (§5.4.1, §12.2); `storage.session` is cleared
   before anything awaits a write, and `SESSION_LOCKED` is broadcast. This is the lock itself,
   unchanged, and nothing below may delay it: the tabs are closed by the caller *after* `lock()`
   has returned, never from inside it. A lock that throws still has its tabs closed — that is the
   case where the screen matters most.
2. **The popup closes itself** on that broadcast (`window.close()`). It is not a tab, and no API
   closes another context's popup: `chrome.runtime.getContexts` reports it as a `POPUP` context
   with `tabId` and `windowId` both `-1`.
3. **The worker closes every extension page that is in a tab** — the manager, onboarding, the
   guided incognito prompt, anything else at our origin. `chrome.runtime.getContexts({ contextTypes:
   ['TAB'] })` lists them — this extension's own contexts only, no permission, Chrome 116 and up,
   which is exactly the floor — and `chrome.tabs.remove` closes them. Only `frameId === 0`: a context
   in a frame of somebody else's tab is not ours to close. There is none today
   (`web_accessible_resources` is empty), and the filter is what keeps a future one from closing a
   web page. Our pages are never in an incognito window (`incognito: 'spanning'`, §9), so there is
   nothing to special-case there.
4. **The last tab of a window is replaced, not closed.** When every tab in a window is ours, a new
   tab is created in that window first — Chrome's own New Tab page, no address from us — and ours
   are removed after it. Removing the only tab of a window closes the window, and removing the only
   tab of the only window **quits the browser**: a shortcut pressed because someone walked up must
   not end the session, lose the user's windows, or look like a crash. If the replacement cannot be
   created, one of our tabs is left in that window, which the lock has already cleared of anything
   from the vault, rather than risking the browser.
5. **One tab failing does not stop the others.** Each is removed on its own and its failure
   ignored — the user closed it first, its window went away — and nothing here can throw out of the
   lock, which has already happened. A second press while the first is still closing joins it,
   rather than counting the same window's tabs again and opening a second new tab.

It runs whether or not the vault was open: the shortcut is about the screen, not only the key.
That includes onboarding before a vault exists, whose place is kept in `vm.onboarding` (§12.5);
the popup still offers to create the vault. Ordinary locks — the button, the idle deadline, the
focus lock — close nothing: each tab stays where its owner left it, cleared as every lock clears it
(above) — the manager saying the vault is locked, onboarding on its step, the guided prompt as it
was.

Measured 2026-12-07 on Windows 10 against the real `dist/`, from the service worker, in Playwright's
Chromium 159, headless and headed:

| What the worker did | What happened |
| --- | --- |
| `getContexts({ contextTypes: ['TAB'] })` with the manager and the onboarding tab open | one entry each: `tabId`, `windowId`, `frameId: 0`, `incognito: false`, `documentUrl` |
| Removed one of ours from a window that also holds a web page | that tab went; the window stayed |
| Removed the only tab of a window, another window open | the window closed |
| Removed the only tab of the only window | headless: no window left, the browser kept running. **Headed: the browser quit** |
| Created a tab in that window, then removed ours | the window stayed, holding the new tab, and the browser kept running — headed too |
| Created a tab in a `type: 'popup'` window holding one of ours | the new tab opened in a normal window instead; removing ours then closed the popup window, and the browser kept the normal one |
| `chrome.action.openPopup()`, then a panic lock | one `POPUP` context, `tabId: -1`, `windowId: -1`; gone after the broadcast |

Not measured, and designed around: whether the shortcut reaches `commands.onCommand` while the
toolbar popup holds the focus — Playwright cannot send an OS-level keystroke — and branded Chrome
rather than Chromium quitting on its last window. The popup closes itself on the broadcast however
the lock arrived, and the last tab of a window is replaced whatever the browser would have done.

---

## 8. Threat model

> **[docs/THREAT_MODEL.md](THREAT_MODEL.md) is the expanded version**, written in Phase 12: the
> assets in priority order, the same adversary and out-of-scope tables with their reasoning, and —
> the part that is not here — a security self-review checklist in which every claim is traced to
> the code or test that keeps it true. This section stays as the normative summary; where the two
> disagree, that file is newer.

### 8.1 In scope — what VaultaMark defends against

| Adversary / scenario | Defence |
| --- | --- |
| Someone using your unlocked computer, typing in the address bar | Vault items are never in `chrome.bookmarks` or `chrome.history`, so they cannot autocomplete. History cleanup closes the "you visited it once" path. |
| Someone browsing your Chrome profile directory or a backup of it | Everything but the header is AES-256-GCM ciphertext. |
| Someone reading your `chrome.storage.sync` data through another device on your Google account | Same — the synced blob is ciphertext. |
| Google, or anyone with access to your Drive | The Drive file is ciphertext; we never transmit the password or the key. |
| A stolen exported backup file | `.vmv` is independently encrypted with its own KDF header. |
| A shoulder-surfer seeing your open browser | Auto-lock, panic lock, lock-on-blur. A lock repaints the popup and the manager as locked, takes the history list off onboarding (§12.5), and takes down any dialog open in any of them (§17.2); the guided incognito prompt shows nothing from the vault. A panic lock closes them as well: the popup itself, every tab of ours from the worker (§7.4). |
| Casual inspection of what you opened | Incognito-only opening leaves no history or cache entry. |
| A network observer | No network traffic at all unless Drive sync is on; then only TLS to `googleapis.com`. |

### 8.2 Out of scope — what it does not defend against

| Scenario | Why not |
| --- | --- |
| Compromised OS, malware, or a keylogger | The password is typed into that machine. Nothing in a browser extension survives this. |
| An attacker at your unlocked, unlocked-vault machine | By definition they have what you have. Mitigate with a short idle timeout. |
| Another extension with `debugger` permission or devtools access to our pages | Chrome's extension model does not isolate us from that. |
| A weak master password + an attacker with your ciphertext | 600k PBKDF2 iterations raise the cost per guess but cannot rescue "password1". We show a strength meter and enforce a 10-char floor. |
| Traffic analysis of Drive API calls | Reveals *that* you use VaultaMark and roughly how much and how often you change it. Not the contents. |
| The existence of the vault | The plaintext header is detectable on the device. Plausible deniability is a non-goal (backlog B4 explores a hidden second vault). |
| Chrome's own URL-prediction service suggesting a URL you typed manually | Outside our reach, and not something we can switch off or verify. Stated in `docs/PRIVACY.md`; no longer claimed as a setup step (§12.4). |
| Memory forensics on a running browser with the vault unlocked | The DEK is in `storage.session` and in JS heap. JS cannot guarantee erasure. |

### 8.3 Accepted, documented leaks

1. **Plaintext header** — reveals that a vault exists, its creation/modification times, its revision
   count, and a coarse size signal (bucket count). Unavoidable: KDF parameters must be readable
   before the key exists.
2. **Ciphertext length** — mitigated by 256-byte padding, not eliminated.
3. **Drive file metadata** — name, size, timestamps, and the fact of syncing are visible to Google
   and to anyone with Drive access.
4. **Favicon cache** — `_favicon/` reads Chrome's local favicon cache, which is populated by normal
   browsing. It does not *create* an entry, so it does not leak; but a vaulted domain you have never
   visited simply shows a generic icon.
5. **The OG image fetch at add-time** — the page's own origin serves the image to the page's own
   context. No new party learns anything, but the origin sees one more request from a browser that
   was already loading the page.
6. **The number of stored favicons** (§10.1, Drive tier only) approximates the number of distinct
   domains in the vault. Sharper than the bucket count and strictly weaker than the thumbnails
   above, which are one file per *item*. The file names are HMACs under a key derived from the
   master password, so they cannot be matched against a list of guessed domains, and the bytes are
   sealed like everything else.
7. **A wrong password on a computer whose own password change was replaced** (§6.3) is answered with
   that fact, until a password is found right there: anyone typing at its lock screen learns that a
   change made there was replaced by one made on another computer. Nothing about what the vault
   holds, and on no other computer.

### 8.4 Non-negotiable invariants

Restated from [PLAN.md §4](../PLAN.md#4-hard-invariants) and enforced in CI: no remote code, strict
CSP, no absolute URLs outside the allowlist, zero network traffic when Drive is off, no
`chrome.bookmarks` for storage, no plaintext in any store, nothing left behind on lock, no telemetry,
no silent permission growth.

---

## 9. Incognito opening

Implemented in `src/background/incognito.ts`; `src/background/items.ts` supplies the settings and
records the open.

```ts
export async function openVaulted(url: string, options: OpenOptions = {}): Promise<OpenStatus> {
  if (await isAllowedIncognitoAccess()) {
    if (options.reuseWindow === true) {
      const existing = await findIncognitoWindow();          // windows.getAll, first incognito one
      if (existing !== undefined) {
        await chrome.tabs.create({ windowId: existing, url, active: true });
        await focusWindow(existing);                          // best-effort; the tab is open either way
        return 'incognito';
      }
    }
    await chrome.windows.create({ incognito: true, url, focused: true, ...(await sourceShape()) });
    return 'incognito';
  }
  if (options.force !== true) return 'needs-incognito-access';  // UI shows the guided prompt
  await chrome.windows.create({ url, focused: true, ...(await sourceShape()) });  // explicit fallback only
  return 'normal';
}
```

**A new window takes the shape of the one it was opened from.** `sourceShape()` reads
`windows.getLastFocused({ windowTypes: ['normal'] })` — the manager's window, or the browser window
the popup hangs off, since the popup is not a window in Chrome's model. A `maximized` or
`fullscreen` source is copied as that state alone (Chrome rejects a state combined with bounds); a
`normal` one as `left`/`top`/`width`/`height`; a `minimized` one, or none at all, as Chrome's
default. A reused incognito window keeps whatever shape it already has.

The open counter (`openedAt`, `openCount`) is bumped only when something actually opened, so the
guided prompt is not a click that silently edits the vault.

**The guided prompt.** There is no API to request incognito access, and the toggle behind it is a
checkbox on `chrome://extensions`. So the prompt:

1. explains in one sentence what "Allow in Incognito" does and why VaultaMark needs it
2. **opens `chrome://extensions/?id=<our id>` in a tab**, from a button (`chrome.tabs.create`)
3. illustrates the toggle's location in words plus a bundled screenshot asset (words only until the
   store assets land in Phase 13)
4. offers **Re-check** (calls `isAllowedIncognitoAccess()` again and updates live; once it is on, the
   steps and the button go)
5. offers the fallback: *Open in a normal window this once* — with a plain warning that the visit
   will be recorded in history, plus an opt-in checkbox to queue a history cleanup for that domain
   afterwards (Phase 9)

It lives on the **manager page** (`manager.html#incognito=<itemId>`, built by
`src/ui/incognito-prompt.ts`) rather than in the popup, because it sends the user to another tab and
waits for them to come back, and because the fallback below it — a warning, a history checkbox and a
button — is not a popup's worth of screen. The three steps are exported as `incognitoSteps()` and
rendered by onboarding's incognito step as well (§12.5): two screens asking for the same thing in two sets of
words is how one of them ends up out of date.

> **Corrected 2026-08-17, and it was not a detail.** Step 2 used to show the address with a **Copy**
> button and say "paste this into the address bar", because this document and `CLAUDE.md` had both
> asserted since Phase 5 that an extension cannot navigate to `chrome://extensions`
> programmatically. That is **false for `chrome.tabs.create`**. Measured in Chromium against the real
> `dist/`, from an extension page *and* from the service worker:
> `chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })` and
> `chrome.tabs.create({ url: 'chrome://extensions/?id=<our id>' })` both resolve and both leave a real
> tab at that address. What is genuinely refused is an `<a href="chrome://…">`; `window.open` is
> dropped **in silence**, which is how the wrong conclusion survived four phases. The *link* half of
> the old reasoning was right and the conclusion drawn from it was not. It came to light because a
> maintainer saw a published extension opening that page.
>
> Two things the correction does **not** change. `tabs.create` needs no permission for this, but the
> tab's URL still cannot be *read* back without one — so **Re-check** stays
> `isAllowedIncognitoAccess()`, an answer from the API rather than an observation of where the user
> got to. And nothing here can turn the toggle on: there is still no API for that, which is why steps
> 3–5 are unchanged.
>
> Applied in the same pass: this prompt, onboarding's incognito step, and Settings → *Keyboard shortcuts*
> (§2, under the generated manifest), which opens `chrome://extensions/shortcuts`. Each has an E2E
> that asserts a real tab appears at the real address, so a future Chrome closing the door shows up
> as a failing test rather than as a button nobody can explain. `src/ui/address.ts` survives for the
> Google Cloud console values, which genuinely cannot be opened by anything we ship.

The **history-cleanup queue** (`vm.historyQueue`) is kept twice, and neither copy reaches disk in
the clear: the host of a vaulted URL is vault content, and INV-6 says vault content does not.

- In `chrome.storage.session` — memory-backed, restricted to trusted contexts, and emptied by
  `session.lock()` along with the key. The copy that holds when the other could not be written.
- In `chrome.storage.local`, **sealed** under `k_items` with an AAD purpose of its own, `history`
  (§4.3, §5.1). The copy that keeps the promise past what the session area does not survive:
  Chrome closing, or the extension being updated or reloaded, before the vault locks. With the
  session copy alone, each of those dropped the queue without a word, under a checkbox that says
  "cleared the next time the vault locks" — and after the restart the vault *was* locked, and
  nothing had been cleared.

The open writes both, in that order, and only while no lock has begun since the open did (§5.5): an
open a lock overtook queues nothing, because nothing is left unlocked to queue it under and that
lock has had its turn. The sealed copy is written best-effort — `storage.local` can be full — and
then the session copy keeps the promise until the lock. A lock drains both and removes both
(§12.2). When a session ended without that drain — Chrome closed, an update, or a panic lock, which
skips it on purpose — the next unlock drains the sealed copy, deferred so the unlock's answer does
not wait on it, and removes it only if it still holds what was drained, so a host queued meanwhile
is not lost with it. Without the `history` permission that drain leaves it for the next lock,
which drops it, as a lock without the permission always has: "if you have allowed history access"
is part of the promise. The sealed copy never syncs, and a destroy or an adoption over this vault
erases it unread with everything else — an adopted vault's key could not open it anyway.

It needs **no `SCHEMA_VERSION` bump**: it is local-only and outside both the vault format and the
sync wire format, and a new AAD purpose leaves every existing seal valid. Its AAD carries `v` like
every sealed value's, so a release that does bump `SCHEMA_VERSION` must re-seal an undrained record
in its migration, or accept that the record is dropped across that update — read as empty, never as
an error.

`incognito: "spanning"` in the manifest means one shared service worker across normal and incognito
windows, so an unlocked vault stays unlocked when the incognito window opens. With `"split"` we would
get a second, independently-locked instance — worse in every way for this product.

The access result is cached in a service-worker module variable and invalidated on every explicit
re-check and on `lock()`. It is deliberately **not** invalidated on `chrome.management.onEnabled`:
that event needs the `management` permission, which would add an install-time warning for a checkbox
MV3 already re-reads for free every ~30 seconds when the worker restarts.

---

## 10. Favicons

```ts
export function faviconUrl(pageUrl: string, size = 32): string {
  const u = new URL(chrome.runtime.getURL('/_favicon/'));
  u.searchParams.set('pageUrl', pageUrl);
  u.searchParams.set('size', String(size));
  return u.toString();
}
```

Requires the `favicon` permission (which produces no user-facing permission warning). This reads
**Chrome's local favicon cache** — no network request, no third party. Using
`https://www.google.com/s2/favicons?domain=…` or any similar service would send every vaulted domain
to a third party on every render, which would defeat the product's entire premise. It is banned by
the URL allowlist scanner.

`size` is what we ask Chrome for, not what is rendered: the row is 16 px and the request is 32, so a
2× display gets a sharp icon.

Fallback when the cache has no entry (Chrome returns a generic globe): a letter avatar generated
from the first character of the host, coloured by a hash of it (FNV-1a → hue, fixed 55 %/38 % so
every hue clears 3:1 against the white letter — the bar for a graphic, WCAG 1.4.11; the site's name is
in the row as text). Purely local, deterministic, no network.

It is a **styled `<span>`**, not an inline `<svg>` and not a `data:` URL. `<svg>` would need
`createElementNS('http://www.w3.org/2000/svg', …)`, and a `data:` URI is a string shaped exactly like
what `verify-no-remote-code.mjs` exists to find — both would mean arguing with an invariant scanner
over a decoration. The colour goes on through CSSOM, which no CSP directive touches; `.vm-avatar` in
`ui/styles.css` owns the geometry, so the fallback and a real favicon are the same size by
construction.

### 10.1 Icons that travel with the vault (Phase 17)

Everything above is about one profile. The cost it documents — *a site this profile has never
visited shows a generic globe* — is paid all at once on a **second computer**: restore a vault
there and every row is a coloured initial, because that Chrome has browsed none of those sites yet.

So the bytes `_favicon/` hands us are kept, sealed, in the heavy tier, and come back with the vault.
One icon per **host**, not per item: fifty GitHub bookmarks share one file, which makes icons about
two orders of magnitude cheaper than thumbnails (§14), where every page has a different picture and
the file is therefore per item.

**Drive tier only.** `chrome.storage.sync` is 100 KB in total and the heavy tier never touches it
(INV-6, §5.2). On the default Chrome-sync tier nothing here happens at all — `_favicon/` plus the
letter avatar, exactly as §10 describes — and that is also the only tier where the problem is not
felt, because a vault that syncs through `chrome.storage.sync` is a vault on a profile Chrome is
already syncing history and favicons to.

#### The schema question, answered before the code was written

Issue #6 assumed this needed a `SCHEMA_VERSION` bump with a migration and a fixture. **It does
not**, and the difference matters more than the feature does: `Aad.v` *is* `SCHEMA_VERSION`
(`storage/codec.ts`, `bucketAad`), read from the constant rather than from the header, so a bump
re-seals **every bucket in the field** — a blob sealed at 2 fails to authenticate under 3,
indistinguishably from corruption — pushes the whole vault again, and locks out every device whose
Chrome has not yet taken the update (`repo.#readUnlockableHeader` throws `UnsupportedSchemaError`
for a vault newer than the build, and never writes to it).

Three things make it avoidable, all of them read out of the code rather than argued:

1. **Nothing about the decrypted payload changes.** `SCHEMA_VERSION`'s own contract is
   *"bumped whenever the decrypted payload shape changes"* (`vault/types.ts`). No item gains a
   field, no bucket payload gains a key, and the icon store is not in the vault format at all: it is
   a set of sealed blobs beside it, exactly as thumbnails are.
2. **`purpose` is a separate AAD field from `v`.** A new `AadPurpose` — `'icon'` — produces sealed
   values that no existing reader asks for and leaves every existing seal byte-for-byte valid.
3. **Phase 10's synced settings are the precedent**: an additive optional field, deliberately with
   no bump.

The one consequence worth writing down is a *future* bump's effect here: an icon sealed at v2 will
not open under v3's AAD. That is not data loss — the icon store is a cache of something Chrome
still holds locally, and a blob that will not open is treated as a miss and re-captured on the next
opportunistic upgrade (below). It is the reason this store can be that casual, and the reason it is
worth saying so out loud.

#### The stored name is an HMAC, never an unkeyed hash of the host

```
name = base64url( HMAC-SHA256(k_icons, host)[0..16] )      // 22 characters
```

`k_icons` is a fourth HKDF subkey off the DEK (§4.1), so no key is used for two purposes.

**The unkeyed version of this would be a serious leak, and it is the leak D28 refuses a third-party
favicon service over.** The set of hosts a vault could contain is *enumerable*: anyone holding the
Drive folder could hash the top million domains and read off which files are present, turning
*how many domains are in the vault* into *which domains are in the vault*. Under a key derived from
the master password, the file names are 22 characters of nothing to anyone who cannot already
decrypt the vault.

The host is the URL's `host` — lowercased by `URL`, with a leading `www.` dropped, port included if
there is one — the same string the row displays under the title. A URL that will not parse has no
icon and keeps its letter.

#### The bytes

Sealed under **`k_thumbs`**, through `repo.iconCipher()`, with AAD `{ v, purpose: 'icon', id: name }`
— so an icon cannot be served back as another host's icon, and neither can a bucket. The module that
stores them (`src/thumbs/favicons.ts`) never holds a key, exactly as `src/thumbs/store.ts` does not.

They are stored as Chrome returned them, at the size the row asks for (32 px). Nothing is decoded,
re-encoded or resized: these bytes came from Chrome's own cache, not from a page, so the
hostile-input pipeline thumbnails go through (§14.2) has no subject here. A response larger than
**64 KB** is refused anyway — a favicon is 1–3 KB, and a cache answering with something else is a
thing to decline rather than to store.

#### Detecting the placeholder

Chrome answers `_favicon/` for a site it knows nothing about with a **generic globe**, at HTTP 200,
and two never-visited hosts get byte-identical bytes. Storing those would fill a vault with hundreds
of copies of one picture, so the response is hashed and compared against the placeholder's hash
before anything is stored.

**The placeholder's hash is measured at runtime, not committed.** The globe is a Chrome asset: it
differs per requested size and is free to change with a Chrome version or a theme. So the worker
asks `_favicon/` for `about:blank` once per worker lifetime and hashes that — `about:blank` can
never have a favicon, so whatever comes back is this browser's "I have nothing" answer by
construction.

Measured against the real `dist/` in a real Chromium on 2026-08-21, in the throwaway spike shape
issue #6 used (not committed):

| `pageUrl` | size 16 | size 32 | size 64 |
| --- | --- | --- | --- |
| `about:blank` | 383 B, `23f0e422…` | 646 B, `be31fb35…` | 1,262 B, `e5c321f5…` |
| a never-visited `https://` host | identical | identical | identical |

Two further measurements from the same run, both of which changed a decision:

- A `chrome-extension://` page URL answers with **1,195 bytes** — our own icon, not the globe — so
  an extension URL cannot be the sentinel. `about:blank` can.
- **The automation profile's favicon database never answers with a real icon.** A page served from
  `127.0.0.1` with a valid, decodable 32 × 32 `<link rel="icon">`, visited, reloaded and waited on
  for twenty seconds, still reads back as the placeholder. So the E2E suite asserts *"the
  placeholder is never stored"* against the real browser, and the "there is a real icon" half is
  driven through the fetch seam — the same kind of harness limit `thumbs.spec.ts` documents for
  `activeTab`, recorded here so the next person does not spend the afternoon this cost.

#### Three moments, and no fourth

Reading `_favicon/` costs no network request — it is our own origin and a local cache read, INV-4 is
untouched, and the E2E route trap re-asserts it — but it is still work, and work at browse time is
what D27/§14 forbids for thumbnails. The same rule here, for the same reason:

1. **On add.** All four add gestures, not just the two that can inject: `_favicon/` needs no
   `activeTab` grant, so unlike a thumbnail an icon can be captured for a URL that arrived from a
   context menu. Only for a genuine add — a `duplicate` captures nothing, or the toolbar button
   becomes a hidden refresh button.
2. **On an opportunistic upgrade**, when we hold nothing for a host and Chrome's cache now has a
   real icon — that is, the user has since visited the site. Checked **only while that row was being
   rendered anyway**, at most once per host per page.
3. **On an explicit *Refresh preview and icon***, which is one button in both windows and reaches
   two different sources depending on which one it was pressed in. From the manager it re-reads
   `_favicon/`, which needs no page and no grant, and then opens the page. From the popup it rides
   §14.5's preview injection into the page the user is looking at — the only path that reaches the
   case this whole section is about: a bookmark opened only ever through the vault, in an incognito
   window, whose host the regular profile has therefore never seen. The worker is `spanning` (D29)
   so it sees that tab, and opening the popup is itself the gesture that grants `activeTab` on it —
   no new permission, and user-invoked, which is what every moment here has to be. It is the only
   moment that **replaces** a stored icon, and only ever with a real one — see *What a refresh may
   destroy* below, which has changed twice.

No timer, no startup sweep, no fetch for rows nobody is looking at, and nothing on import — a
thousand imported bookmarks get their icons the first time somebody looks at them, one host at a
time, rather than as a burst of uploads nobody asked for.

**A miss is remembered for as long as the vault is open in this worker, and no longer.** A host found
to have nothing stored is noted in the worker's memory (`background/icon-cache.ts`), so rendering a
list again does not ask the store again for every row on it. The note is a host, which is part of a
URL and readable as it is (INV-6). So a lock forgets every note, as it forgets every key: a host of
the vault must not outlive the lock in memory (INV-7), and the worker dying was the only thing that
used to forget them — rarely, with a manager open. A destroy and an adoption over the vault forget
them too, because under another vault a note is simply wrong: it hid that vault's stored icons until
the worker next died. A lookup still waiting on the store when the lock, the destroy or the adoption
runs notes nothing afterwards: it takes the session's lock check (§5.5) before it asks for the vault.
Taken any later, it could be handed the vault being replaced and take the check after the adoption's
password was proven — a check that stays open, under the adopted vault.

An upgrade never overwrites. A stored icon is replaced only by moment 3, because "Chrome's cache
changed" is not evidence that the site's icon did — that cache is evicted, re-populated and resized
by a browser with its own reasons.

**Incognito browsing populates no favicon database, and that has a sharper consequence here than
anywhere else in this product** (maintainer-reported, 2026-08-21). An incognito profile is
in-memory: a page visited there leaves no entry in the on-disk favicon database, and the service
worker is `spanning` (D29), so `_favicon/` answers it from the *regular* profile — which has never
seen the site. Adding a bookmark from an incognito window therefore stores no icon, correctly and
by construction.

The sharper consequence is that **VaultaMark's own way of opening a bookmark is an incognito
window** (§9). A site the user only ever reaches *through the vault* never populates the cache, so
moment 2 above — "the user has since visited the site" — only ever fires for a visit in an ordinary
window. For a vault whose whole point is that its sites are not browsed normally, that is a large
part of the second moment gone.

An **extension-origin** request for the site's icon is refused by INV-4 and stays refused: it would
send every vaulted domain to its host from the user's own address. But the shape thumbnails already
use is not that — fetch the icon **in the page's own context**, at add time, inside the existing
`activeTab` injection (§14.1) — and it **breaks no invariant and needs no new permission**. An
earlier draft of this section said it had "a different permission story", which was simply wrong:
`activeTab` and `scripting` are already required (D25) and already used for exactly this, and the
page's own origin already served that icon to draw the tab.

That is what **Phase 19** built, as **D37**, and issue **#27** is its specification. The rest of this
subsection is what was measured first, and what the shape turned out to be.

#### Page-declared icons (Phase 19, D37)

**`tab.favIconUrl` is a hint, and the page's own `<link rel="icon">` set is the list.** The first
draft of this section said the opposite — that Chrome had already done the resolution, so taking its
answer was a pile of parsing this codebase did not have to write — and shipping it found two holes
that the field cannot fill:

- **It is empty for exactly the site this feature is for.** A bookmark the user only ever opens
  through the vault opens in incognito, so the regular profile never resolves an icon for it and
  `favIconUrl` is simply absent. The old code read that as "do not ask", which meant the one case
  the phase existed for was the one case that got nothing.
- **It very often points at an SVG**, which the worker cannot decode — five of the eighteen icons
  measured below, about a quarter of the web. A site that publishes both an SVG and a PNG was being
  handed the half that loses.

So `content/og.ts` reads the page's whole declared set and orders it, in the page, where the DOM is:
Chrome's answer first when it is not a vector, then declared rasters nearest 32 px (downscaling
beats upscaling, so 180 px beats 16 px), then `/favicon.ico`, then anything vector-shaped. At most
`MAX_ICON_CANDIDATES` are tried, which bounds the work done inside somebody else's page. A 200 that
turns out not to be an image does not end the walk — `/favicon.ico` answering with an HTML error
page is routine, and stopping there would mean never reaching the icon the page actually declared.
`rel="mask-icon"` is skipped: Safari's pinned-tab icon is a silhouette meant to be tinted, and
rasterising one gives a black square.

**An SVG is rasterised in the page.** A document has an `<img>`, and an `<img>` renders SVG — no
script in it runs, no external reference in it resolves, and because the blob URL is minted in that
same document the canvas is not tainted, so `toBlob` answers with PNG bytes. The draw is bounded at
64 px, and a decode that has not finished in three seconds is abandoned. That is what closes the
quarter of the web this section used to write off; the worker still refuses SVG bytes, and now never
sees any.

`favIconUrl` is one of the sensitive `Tab` fields — with `url` and `title` — and they are gated
together on a host permission **for that tab**. `activeTab` is exactly that grant, which is why this
needs no new permission: `background/thumbs.ts` already holds the granted `Tab` at the moment it
injects, and already reads `tab.url` off it in `refresh()`. Measured against the real `dist/` on
2026-08-22: with no host permission `chrome.tabs.query` still lists every tab, but the objects it
returns **omit `url`, `title`, `favIconUrl` and `pendingUrl` from their keys entirely** — not
present-and-empty, absent. With a host permission all four are there.

#### The three things measured before the code (2026-08-22)

Chromium 151, Windows 10, in the real service worker of the real build. Each of these could have
shrunk the phase, and the second one did.

**1. `createImageBitmap` decodes ICO in a service worker — every form tried.** This was the
load-bearing unknown: `/favicon.ico` is what `favIconUrl` points at for a large share of the web.

| Blob type | Payload | Result |
| --- | --- | --- |
| `image/x-icon` | one 32 px PNG frame | 32 × 32 |
| `image/vnd.microsoft.icon` | one 32 px PNG frame | 32 × 32 |
| `image/ico` | one 32 px PNG frame | 32 × 32 |
| `image/x-icon` | **multi-size**, 16 + 32 + 48 | 48 × 48 — the **largest** frame |
| `image/x-icon` | classic 32 px BMP DIB | 32 × 32 |
| `''`, `image/png`, `text/html` | real ICO bytes | 32 × 32 |

The last row is the one with a consequence: **the decoder sniffs the bytes and ignores the Blob's
type**. So the content-type allowlist in §14.2 is a *policy* filter — what we are willing to accept
— and never a guard on what the decoder will attempt. It has to stay strict on its own account.

**2. `createImageBitmap` does not decode SVG in a worker.** `image/svg+xml` answers
`InvalidStateError: The source image could not be decoded.`, with or without a resize hint — SVG
decoding is document-bound in Blink. So the refusal `thumbs/validate.ts` carries stands, and the
worker will never store an SVG.

**"Document-bound" was read as "impossible" and it is not.** The phase shipped on that reading and a
quarter of the web got no icon. The capture already runs *in a document* — that is the whole of why
the fetch is legal (§14.1) — so the vector is drawn there, on the same visit, and what crosses back
to the worker is a PNG. `test/e2e/thumbs.spec.ts` measures both halves: the worker still refuses, and
a page still draws.

**3. A page-context fetch of the declared favicon essentially always succeeds — and SVG is the only
thing that then loses.** Twenty real sites, the whole pipeline (page fetch → worker decode → 32 px
→ WebP), 2026-08-22:

| Outcome | Sites |
| --- | --- |
| Stored an icon | **13** |
| Fetched, then refused — **all of them SVG** | 5 |
| Declared no `favIconUrl` at all | 1 |
| Would not load in the harness | 1 |

**Not one fetch was blocked**: 18 of 18 declared icons came back, three of them from a different
origin than the page (a CDN), because favicon hosts serve permissive CORS and no `connect-src`
objected. That is a different world from `og:image`, which is usually on a CDN that does not. Content
types seen: `image/png` 6, `image/svg+xml` 5, `image/vnd.microsoft.icon` 4, `image/x-icon` 3.
Decoded sizes ran 32 × 32 to 72 × 72; fetched bodies ran 315 B to 15 KB; and **every stored result
re-encoded to between 740 and 1,558 bytes**, which is why the byte cap below is never the binding
constraint.

#### What a page-sourced icon goes through, and what marks it

Unlike a `_favicon/` response, **these bytes came from a page**, so they take the pipeline §14.2
exists for rather than being stored as returned. `processIcon` sits beside `processThumb`: decode →
fit within 32 px, never upscaling → WebP (PNG where WebP is unavailable) → the same 64 KB ceiling
`_favicon/` responses are held to, with the 5 MB fetch ceiling on input. The content-type allowlist
is the icon's own, and it is **not** §14.2's: it adds `image/x-icon`, `image/vnd.microsoft.icon` and
`image/ico`, which are 7 of the 18 icons measured above and none of which a page would ever offer as
an `og:image`.

Re-encoding through a canvas strips metadata by construction, exactly as §14.3 describes, and it is
worth slightly more here than there: a favicon is a file a site serves to every visitor, and the
version that reaches the vault is a bitmap this browser drew.

**Provenance is one byte in the sealed plaintext.** A stored blob is framed
`0xF0 'V' 'M' <source>` ahead of the image bytes, and a blob with no such frame is read as
`chrome` — which is what every icon stored before Phase 19 is. So nothing already in a vault is
invalidated, nothing is re-uploaded on upgrade, and the two sources are distinguishable at read time
without a second read. It is in the plaintext rather than in the AAD because the AAD has to be built
*before* the blob opens, and a provenance field there would mean trying both values and seeing which
one authenticates.

#### What a refresh may destroy: nothing

Before Phase 19, *Refresh icon* re-read `_favicon/` and wrote down the answer including an absence:
Chrome returning the globe **dropped** the stored icon, deliberately — "this is what the icon is
now, including that it is nothing".

With page-sourced icons in the store that rule destroys data. A vault-only site is precisely one the
regular profile has never visited, so `_favicon/` will answer with the globe **for ever**, and a
refresh would delete a perfectly good icon every time it ran. Phase 19 therefore spared
page-sourced icons and went on clearing `chrome`-sourced ones, and that half was wrong for the same
reason. An icon `_favicon/` supplied came from the Chrome **of the computer that captured it**. On
any other computer — the one this whole section exists for — that Chrome has never seen the host
either, so `_favicon/` answers with the globe there too, and the manager's button, which can only
ever reach `_favicon/` (its own tab is never the bookmark's page), deleted the host's icon from
Drive for every computer at once. Nor is the globe good evidence on the computer that captured it:
that cache is evicted, re-populated and resized by a browser with its own reasons, which is why an
upgrade never overwrites. A globe is *no information*, not evidence of an absence — §14.5's rule
for previews — and so:

1. A refresh **tries the page first** when the active tab is on that bookmark's URL — the same
   `samePage` check §14.5's preview refresh already makes. A page-sourced hit is stored and returned.
2. Otherwise it reads `_favicon/`. A real answer is stored as before.
3. **Neither answers: what is stored stays**, whatever its source, on every computer, and the answer
   carries it — as a row's own question does. Only a page capture or a real `_favicon/` icon
   replaces a stored icon; nothing a refresh learns ever clears one.

The cost is a site that really did drop its icon, which keeps the old one until the page or Chrome
offers a new one, and loses it with its last bookmark (*Where they are kept, and how they leave*,
below). For a decoration that is the right way round. The source byte is still written and read —
the store keeps it — but no rule reads it any more.

#### One button, because it was always one request

The popup offered *Refresh preview* and *Use this page's icon* side by side, and they were the same
gesture: one script, injected into one page, whose two fetches already run concurrently (§14.1). The
second button meant a second injection for something the first was in a position to bring back
anyway — and on the vault-only site it existed for, the *icon* button's answer was a paragraph of
instructions telling the user to press it, which is not an answer.

So `REFRESH_THUMB` carries both halves and `ThumbResponse.icon` says what became of the icon
(`stored` / `none` / `unavailable`); `USE_PAGE_ICON` is gone. The refresh **replaces** the stored
icon, matching what `replace` already meant for the picture: the user is looking at the page and
saying that this is what it shows now. An add still only fills an absence.

The popup's notice is assembled from one finished sentence per half rather than one key per
combination — the halves fail independently, and enumerating them would be six strings in English
and more in languages with more plural forms. On a tier that keeps no icons the icon half
contributes nothing at all: telling somebody that a feature they have not turned on did not happen
is noise.

The manager's pane has one button for the same reason, and it now **acts before it explains**: it
re-reads `_favicon/` — which needs no page and no grant — and only then opens the page and says
where to finish. The old *Refresh icon* button's failure message named a different button; a button
whose entire answer is "press another button" is a defect, not a limitation.

**No "open it" on the already-saved notice.** That notice is only ever shown about the page in the
tab behind the popup, from both of its entry points, so the page is open by construction. The row
for it is in the list below, which is where opening anything belongs.

#### The honest ceiling

A page-sourced icon happens where **Drive tier ∧ added from a loaded tab ∧ capture enabled ∧ the
icon fetches and decodes** — or, later, wherever the user presses *Refresh preview and icon* with
the page in front of them. Of those conjuncts the third is the tier gate (§14.4) and the fourth is
measured above at 13 of 20 sites — of which SVG was 5, and SVG now rasterises, so on that sample the
reachable set is 18 of 20 and the remaining two are a page that declared nothing and a page the
harness could not load.

So the statement of coverage this section used to make — **"sites you have also browsed normally"**
— is no longer the whole of it, and is not deleted either. `_favicon/` still reaches all four add
gestures and still needs no injection; page-declared bytes reach the two gestures that act on a
loaded tab, plus the popup button. What the two together do *not* reach: a bookmark that arrived
from a context menu, on a site never browsed normally, whose owner never opens the popup on it.

#### Where they are kept, and how they leave

`vm.icons.<name>` in `storage.local` (base64url, like every sealed value there, §5.1) and
`VaultaMark/icons/f_<name>.vmi` on Drive (§13.3). Drive is the system of record and the local copy is
a cache, capped at **1 MB** and evicted least-recently-shown first — the same arrangement as the
thumbnail cache and a much smaller number, because an icon is 1–3 KB where a picture is up to 40.
Both caches are kept within the room the vault leaves them, the pictures giving way first (§5.1, *The
caches give way to the vault*). An icon Drive serves is shown whether or not this computer can keep
it, as a picture is (§14.6), and one a capture stores that Chrome refuses for room is written again
once the caches are within that room, as a captured picture is.

**Deletion happens at purge, not at delete**, through the housekeeping alarm that already sweeps
orphaned thumbnails (§14.6): the live hosts are keyed and compared against the stored names, and the
difference goes. Sweeping by comparison rather than by list is also what catches the orphans a
merge, an import or a rollback leaves behind — and a bookmark's *host* can stop being in the vault
without any delete running at all, which is not true of an item id. The keyed live hosts are
compared against the names in the `vm.iconsOnDrive.<name>` entries (§5.1) as well, and the entries
of hosts that have left go with them — those of icons the 1 MB cap evicted first included, which
have no bytes here for the sweep to find, as for the thumbnails (§14.6). Nothing is swept while
*Undo the import* is on offer, and a change to the vault ends a sweep under way: a host may have come
back (§14.6).

**A third way out, and the rarest: a repair with no room** (§5.4.2). A repair at unlock that Chrome
refuses for room, with Drive the provider, takes once as much of the two caches as it needs, and
tries again. It takes first every picture and icon Drive is on record as holding byte for byte — for
an icon, `vm.iconsOnDrive.<name>` (§5.1) holding the SHA-256 of the sealed bytes stored here, which
the Drive provider writes when Drive accepts their upload or serves their download — and then the
rest, pictures before icons, and the icons least recently shown first, as the 1 MB cap takes them,
an icon with no LRU entry before those. Nothing is taken when Chrome sync is the provider. An icon
removed this way is **restorable the way a second computer's are**: the row asks, `_favicon/`
answers with the globe, and `loadIcon` fetches it from Drive. If Chrome's cache has a real icon for
the host by then, the row shows that one and the opportunistic upgrade stores it — and pushes it
over the copy on Drive, a page-sourced one included — because the store here holds nothing. That is
exactly what already follows an eviction by the 1 MB cap, and it replaces an icon with a real one
rather than with nothing. An icon whose push failed or never ran — an add pushes last, and nothing
re-pushes (§14.1) — has no copy on Drive to come back from: as after the cap, its row shows what
`_favicon/` gives, or the letter, until *Refresh preview and icon* stores it again. A save of the
vault refused for room takes its room the same way, by the same order (§5.1).

#### What it leaks, and what it costs

The number of icon files approximates the number of distinct domains in the vault — a new entry in
§8.3. It is sharper than the bucket count and strictly weaker than the one-file-per-item thumbnails
already listed there; the names say nothing without the key, and the bytes stay encrypted.

Roughly 1–3 KB per domain. A 600-bookmark vault across 200 domains is about 400 KB on Drive, beside
a thumbnail budget measured in megabytes.

---

## 11. Portable file format

`.vmv` — the encrypted export/backup container. Self-describing so it can be decrypted by any future
version, and independent of the vault's own KDF parameters (the export password may differ).

```jsonc
{
  "magic": "VAULTAMARK-EXPORT",
  "formatVersion": 1,
  "schemaVersion": 2,                 // the vault schema inside
  "createdAt": 1750000000000,
  "createdBy": "VaultaMark 1.0.0",
  "kdf": { "alg": "PBKDF2-HMAC-SHA256", "iterations": 600000, "salt": "<b64url 32B>" },
  "wrappedKey": { "iv": "<b64url 12B>", "ct": "<b64url 48B>" },   // AES-256-GCM(KEK, exportKey)
  "includesThumbs": false,
  "payload": "<b64url of seal(k_items, gzip(pad(JSON)), aad{v:formatVersion,purpose:'export',id:''})>",
  "thumbs": { "<itemId>": "<b64url sealed>" }    // present only when includesThumbs
}
```

**`wrappedKey` mirrors the vault's own two-level hierarchy (§4.1), and it is what makes the two
failure modes distinguishable.** The container holds a random 32-byte export key wrapped under the
KEK derived from the export password; the payload is sealed under `HKDF(exportKey, 'items')`. A wrong
password therefore fails on 48 authenticated bytes and reports `WrongPasswordError`, while anything
that fails *after* the wrap has opened can only be damage and reports `CorruptVaultError`. Sealing
the payload directly under the KEK would collapse both into one indistinguishable GCM failure — and
"your password is wrong" and "this backup is damaged" send a user down entirely different roads, one
of which ends with a good backup being deleted. It costs 64 bytes.

**The AAD binds `formatVersion`, not `SCHEMA_VERSION`.** A payload sealed under the writing build's
vault schema would stop opening the day that schema moved on, in a format whose entire purpose is to
still open then. This is why `src/io/export-encrypted.ts` seals the payload itself rather than going
through `storage/codec.ts`'s `sealJson`, which binds the vault schema version by design.

The payload plaintext is `{ items: VaultItem[] }` — the complete item set including tombstones
younger than the purge window (so a merge-mode import does not resurrect deleted items).

`includesThumbs` is written as `false` by every build up to Phase 11, because nothing captures
thumbnails before then and there is no heavy tier to include. A reader that meets `true` opens the
light tier and ignores `thumbs`: a thumbnail is a cache of something re-derivable from the page, and
refusing an otherwise perfectly readable backup over one would be the wrong trade.

### 11.1 What the importer accepts

**Two file shapes, both `.vmv`.** The backup above is one; the other is the Drive sync container
(§13.3), which is `vaultamark-vault.vmv` in the user's own Drive — a vault header plus base64url
buckets, exactly as the engine pushes it. `src/io/vault-file.ts` recognises either and hands the same
`ItemMap` to the same two import modes.

This is not a convenience. §13.3 deliberately makes the Drive vault an ordinary, visible,
downloadable object rather than something hidden in `appdata`, and the disconnect flow tells the user
in so many words that leaving the file behind keeps a copy they can restore from. A file the product
hands you, names after itself, and promises you can restore from has to be restorable — and
downloading it is the only recovery path that survives the Google account it came from.

The container is opened from its **own header**: `deriveKek(password, header.kdf)` → `unwrapDek` →
HKDF subkeys → `openBucket` per bucket, verifying each bucket's HMAC tag. That is `repo.adopt()`'s
derivation without the adoption, and deriving from the file rather than from the running vault's keys
is what makes it work for a vault from another profile as well as for this one's own copy.

Recognition is **positive on the backup and structural on the container** — `magic` present means
backup, otherwise a `v`/`header`/`buckets` shape means container, and anything else is neither.
Deliberately not "whatever is left is a container": an unrelated JSON file has to fail as *not a
VaultaMark file*, not as a vault that needs recovering. The container path re-applies the two guards
`parseVmv` applies and `parseHeader` did not — a floor and a ceiling on the KDF iteration count here
(§4.2), and the KDF algorithm now checked in `parseHeader` itself, since `VaultHeader.kdf.alg` is a
literal type that a cast was asserting without anything having checked it.

**A refused file is reported as a damaged file, never as a damaged vault.** Everything in a file that
is not what VaultaMark writes — not JSON, not ours, cut short, altered, or holding an item refused
below — is a `CorruptVaultError` where it is read and `FILE_DAMAGED` on the wire: *This file is
damaged or was not made by VaultaMark.* It used to arrive as `CORRUPT_VAULT`, whose sentence is about
the vault on this computer and ends in advice to restore a backup, shown to someone whose vault was
fine and who was restoring one. The worker wraps the two calls that read the file and nothing else
(`DamagedFileError`, `background/io.ts`): a wrong password is still `WRONG_PASSWORD`, a file from a
newer build still `UNSUPPORTED_SCHEMA`, and damage met in the vault on this computer while a file is
being applied still `CORRUPT_VAULT`.

A container carries no `createdBy` and no creation date — it is the live vault, not a snapshot taken
at a moment — so the preview reports `header.updatedAt` as "last changed" and says which of the two
kinds of file it is holding. `includesThumbs` is false for a container as a fact rather than a
default: thumbnails are their own Drive files (§14.3), and none of them is in this one.

Import modes:

- **Merge** — runs the Phase-7 merge engine with an *empty base*, which by the table in §6.4 yields
  adds for new ids and conflicts for divergent same-id items. Nothing is ever destroyed. Note what
  this means for a backup of *this* vault taken before a deletion: the file says the bookmark is
  alive, the vault says it was deleted, and that is an `edit-delete` conflict for the user to settle
  — a merge import never silently undoes a deletion. Restoring is what **Replace** is for.
  Conflicts raised this way carry `origin: 'import'`, which changes nothing about how they are merged
  or shown and two things about what is pushed. First, `outboundView` (§6.5) withholds a conflicted
  item so a push cannot overwrite *the other device's* answer, and a file is not a device with an
  answer to protect. Substituting the file's version would propagate a backup's copy of a bookmark to
  every device — a version the user has not chosen — so imported conflicts are pushed as the merged
  vault holds them, which is this device's side, the one on screen.
  Second, **a file's record never takes the place of a sync record on the same bookmark**
  (`foldConflicts`). They are not two measurements of one disagreement but two different ones, and
  only the sync record keeps the other device's answer off the push. Folded newest-wins, as they used
  to be, a merge import of an older backup swapped the sync record out; this device's side went out
  over the other device's, which took it as an edit, and the version nobody had been asked to choose
  between was gone from both. The sync record stays, and the file's version of that one bookmark is
  not offered — it is still in the file, and importing again once the sync conflict is settled offers
  it. The other way round, a sync conflict found later replaces an import record and takes nothing
  from it: that record was protecting nothing (§6.5 is about one sync record replacing another).
- **Replace** — double confirmation (a typed `REPLACE MY VAULT`, then a second dialog that says how
  many bookmarks are about to go), plus a one-shot rollback snapshot of the previous vault in
  `storage.local` for 24 hours. The snapshot is **sealed** (`purpose: 'rollback'`) — it is a
  complete copy of the item set, and INV-6 has no exception for "temporarily". Beside it,
  `vm.rollbackMeta` holds two timestamps and deliberately nothing else, so "is there an undo, and
  until when?" is answerable without a key. Restoring consumes it, and any later import deletes it —
  a merge, or a copy from Chrome's bookmarks: the undo offers to put back the vault from before *the
  last* import, and restoring the replace's snapshot then would take that import away as well, with
  everything done since. A later replace takes a snapshot of its own. The snapshot holds items, not
  the previews and icons stored beside them, so while it is on offer this computer's housekeeping
  deletes none of those, here or on Drive, and the undo finds them where they were; §14.6 says what
  that does not cover, another computer's housekeeping above all. An expired one is deleted
  rather than merely hidden, so an unused snapshot does not become a second copy of the vault that
  nobody knows is there. The housekeeping alarm deletes it (§7.3), locked or not: waiting for the
  screen that offers the undo to ask would keep exactly the snapshots nobody went back for. While
  the browser runs, one outlives its 24 hours by twelve at most. A password change leaves it alone:
  the data key is the same, so the undo is too. An undo pressed after its snapshot is gone — an
  import in another tab gave it up, its day ended on a screen left open, or the sealed copy is
  missing beside its note, which only storage lost outside the extension leaves — changes nothing
  and answers `VAULT_STATE`, not `CORRUPT_VAULT`: the vault is not damaged, there is only no undo
  left, and *damaged, restore a backup* would send someone to the very replace the undo guards
  against. The page takes the offer down and says the import can no longer be undone. It seldom
  gets that far: while the screen is open it asks again on every `VAULT_CHANGED` — one read of the
  plaintext note, no walk of the vault — and once more when the offer's time is up, so an undo ended
  in another tab or by the clock comes down by itself. A copy from Chrome that finds everything
  already there changes nothing but the undo, so it broadcasts `VAULT_CHANGED` when there was one on
  offer to end, and asks for no sync.

**Either mode takes a file's bookmarks as the file holds them.** The rules §3.5 applies at the doors
— the scheme allowlist, the 2,048-character limit on an address — are not applied again: a `.vmv` is
a vault sealed under a password, not a page's say-so, and what it holds was saved through those
doors or before they existed. A restore that refused a bookmark the add button would refuse today
would lose it with nowhere to say so. It arrives as it was, and an edit may keep or shorten its
address but not lengthen it (§3.5). The same is true of a sync merge, for the same reason. A
`javascript:` or `data:` address is not such a bookmark: those doors were never open to one, in any
version, so it is one of the things below that refuse the file.

**What a file's items are checked for is that VaultaMark could have written them.** Opening the file
proves only that whoever made it knew its password, not that VaultaMark wrote it (§3.3). So every
item has to pass §3.3's check with nothing dropped, replaced or left out: an item that would be
tidied, or left out for an empty or `root` id or a `javascript:` or `data:` address, refuses the
whole file — either shape of it — before anything is written, with `CorruptVaultError` naming the
item's position in the file — never its title or address, which are what a diagnostic must not
carry. Refused here rather than tidied as at unlock: an unlock has no other copy to fall back on, an
import has not written anything yet, and a backup or sync file VaultaMark wrote passes, because it
writes what it read and reading has already tidied or left out everything this check refuses. One
that does not was built or edited by something else, or written by an earlier version from a vault
that had already taken in such a file. Each mode then keeps every item in sight: a merge brings an
item whose folder is missing, deleted, a bookmark, or inside the item itself back to the top level
(§6.4), and so does a replace — which is why an item that is its own parent is not refused.

**There is no plaintext export.** A Netscape bookmark-file export was specified here and built in
Phase 8 behind a typed `EXPORT UNENCRYPTED` gate; it was removed afterwards on the maintainer's call.
The gate was doing its job, but the feature it gated is the product running backwards — a file that
reveals every vaulted URL to anything that reads it, and that puts those URLs back into the omnibox
the moment a browser imports it. The `.vmv` backup is the way a vault leaves this extension. Anyone
who genuinely wants their bookmarks in Chrome has Chrome's own bookmark manager and a vault they can
read; nothing here needs to make that one click away from a backup.

The backup is delivered with `URL.createObjectURL` + a synthetic `<a download>` click, so the
`downloads` permission is never needed. The object URL is revoked in the same turn it is clicked: it
is a live handle to a decrypted copy of the vault, and one left alive keeps that copy readable from
the address bar for the lifetime of the page.

**Importing from Chrome's own bookmarks** (`src/import/native-bookmarks.ts`) is the one module that
may read `chrome.bookmarks` (INV-5), and it is split in two on purpose. Copying bookmarks into the
vault does *not* remove them from Chrome, so it does not remove them from the omnibox either —
deleting the native copies is what does, and that is a second, separately confirmed step with its own
button and its own summary. It is a separate message (`DELETE_NATIVE`) rather than a flag on the
import, because a flag would put "and delete the originals" one mis-click away from a copy, and
VaultaMark cannot undo a bookmark deletion.

The deletion names each ticked subtree once — `removeTree` takes a folder's contents with it — and
**never names the top level of the tree**. Those are Chrome's own folders (*Bookmarks bar*, *Other
bookmarks*, *Mobile bookmarks*), and Chrome refuses to remove any of them; a ticked one stands for its
contents, which go, while the folder itself stays. Naming the folder instead deletes nothing, and the
picker ticks a folder whenever everything in it is ticked, so that is what "delete my whole bar" used
to send. The confirmation counts what will be removed, which is never one of those folders.

**Nor does it ever take a bookmark an import skipped.** The screen offers the deletion right after
the import, and a bookmark the import left behind is in neither place once Chrome's copy is gone.
So `IMPORT_NATIVE` answers with the Chrome ids of everything it skipped that the vault has no copy
of (`skippedIds`: whatever `vaultableUrl` refused — a bookmarklet, a Chrome page, a local file, an
address over the limit — and the duplicates below), and the manager page keeps them while it is
open, across imports and visits to the screen. An id a later import is sent and does not name
again is let go of: that import took it — its address was fixed in Chrome, or the strip brought it
under the limit — and the vault holds it now. When the deletion is pressed, any of them still
ticked are unticked first, which unticks every folder that holds one, so `removeTree` is never
asked for a folder with one inside; the confirmation says in one sentence how many have no exact copy
in the vault and stay in Chrome, which is true of the refused and of the duplicates below alike, and
when nothing else is left ticked that sentence is all there is, with nothing to confirm.

A duplicate is among them when the vault holds its page under another address. `duplicateKeyOf`
keeps a route (`…/#/inbox` and `…/#/settings` are two pages, and both are imported) but drops any
other fragment (§3.5.1), and an app may route by one of those too — two mail labels, `…/#inbox`
and `…/#label/Receipts` — where the fragment is the page: the import keeps the first and counts
the second as a duplicate, with or without an earlier vault, and the vault then has no copy of the
second. So a duplicate is held back unless the vault holds its address as the import would store
it, fragment included, compared after the key's own normalization (query order, a bare origin's
slash; an empty `#` or an empty route is no fragment). A section of a page the vault holds
(`…/guide#install` beside `…/guide`) is held back too: the address differs, and keeping is the
side that loses nothing. A duplicate whose address the vault holds — the same address, or one that
differs only in a tracking parameter the strip took off — is not: taking the Chrome copy out of the
omnibox is what the step is for.

The line said after the copy draws the same line. Only a duplicate whose address the vault holds
is counted as already in the vault; a held-back one has a sentence of its own — it differs from a
saved bookmark only in its anchor and stays in Chrome — beside the one for addresses the vault
cannot save. Those two add up to what the deletion keeps back of the same selection. The manager
needs no count of its own from the worker for it: `skippedIds` names the refused and the
held-back alike, so the held-back are `skippedIds.length − skipped`, and `duplicates` counts them
among the rest.

The ids are Chrome's and name nothing of the vault. Reloading the manager forgets them, and the
deletion is then what it is for a bookmark that was never imported: what is ticked goes.

The permission is requested **from the page**, during the click: `chrome.permissions.request` needs a
user gesture and refuses to run in a service worker at all. Reading the tree is then the worker's
job. Imported URLs go through the same gate as every other way into the vault (`vaultableUrl` in
`background/add.ts`) — the scheme allowlist and the length limit alike (§3.5) — so an import cannot
store what the add button would refuse; what it skips is counted and reported rather than dropped in
silence. A Chrome bookmark is new to the vault, as a page's link is, and not something a vault
already held, as a `.vmv`'s contents are, so it is held to the limit where a restore is not.

An import commits as **one batch** — the `addMany` mutation (§3.4), which lays each parent's new
children out in a single pass using `ordersBetween`. Adding items one at a time is quadratic twice
over (`listChildren` per add, and a whole-map copy per add), which at the five thousand bookmarks a
real profile can hold is tens of millions of operations in a worker MV3 is entitled to kill halfway
through.

---

## 12. History hygiene

### 12.1 Registrable-domain extraction

**Decision:** ship the Public Suffix List (~10,200 rules, ~140 KB of text, ~43 KB gzipped) inside
the package, committed as a generated asset with a documented regeneration script.
**Amended 2026-08-24: it is a package *asset*, not a bundled string** — see the implementation note
below. A naive "last two labels"
heuristic is wrong for `co.uk`, `com.au`, `github.io`, and several hundred other common suffixes —
and being wrong here means either failing to clean a domain the user asked to clean, or cleaning a
*different* site's history. Both are unacceptable, so the bytes are worth it.

> **Amended in Phase 9.** This paragraph originally said "a *trimmed* list, ICANN section only". That
> was wrong, and the sentence above it says why: `github.io` — named in Phase 9's own test list — is
> a **PRIVATE**-section rule, and so is `*.blogspot.com` and a few thousand others. Dropping the
> section reduces `alice.github.io` to `github.io`, so a cleanup aimed at one person's pages would
> delete every GitHub Pages site in the profile's history. That is precisely the failure this
> section exists to prevent. Both sections are bundled. (The "~9,000 entries" figure in the original
> text already described the whole list rather than the ICANN section, which has 6,949.)

Implementation: `public/public-suffix-list.txt` (generated), `src/history/public-suffix.ts` (reads
and parses it), `src/history/domain.ts` (the algorithm, pure and handed its rules). Rules are
**punycoded at generation time**, because `URL.hostname` is always in its ASCII form and a rule kept
in Unicode could never match anything the extension sees. The file keeps publicsuffix.org's own
syntax — `*.` for wildcards, `!` for exceptions — so it can be diffed against the source it came
from, and the parser is the only thing that has to agree with `update-psl.mjs`.

> **It stopped being three bundled strings on 2026-08-24, and that was a budget decision.** The
> worker may not code-split (§2), so the list sat inside `background.js`: 144 KB of a 327.7 KB file
> parsed every time Chrome wakes the worker, against a 340 KB ceiling that 1.2.0 had left 12 KB of.
> Read as an asset instead, the worker is **178.8 KB** and the ceiling came down to 220 KB
> (`scripts/check-budgets.mjs`; raised to 225 KB on 2026-12-10, see PLAN §9 Phase 12). Nothing about the list's content or its authority changed.
>
> Three properties survive the move and are the reason it is safe:
>
> - **`fetch(chrome.runtime.getURL(…))` is an extension-origin read**, not network traffic. INV-3
>   and INV-4 are untouched, and browsing the vault still makes zero requests — nothing loads this
>   until someone asks to delete history.
> - **A failed read refuses.** There is no "last two labels" fallback, because that answer is wrong
>   in the direction that deletes a stranger's history. `PublicSuffixListError` propagates and the
>   operation does not happen. A parse that yields under 1,000 plain rules counts as failure.
> - **It is still off the cold-start path.** The module loads nothing at import; the first history
>   operation pays for the read and the parse, and the 50 ms cold-start budget (§7.2) never sees it.
>   The old lazy `Set` construction was measured at 0.06 ms and this replaces it, not the reverse.

The list is a static asset, read only from the installed package and never fetched from a network.
Regeneration is a manual `npm run update-psl` that writes a dated file and requires a reviewed diff
— no auto-updating from a URL (that would be remote data influencing a security-relevant decision).

An IP literal has no registrable domain in the PSL sense and is answered with **itself**, so a
bookmark on a NAS or a dev box can still be cleaned; equality is the right containment test for
those. A host that *is* a public suffix (`co.uk`), or has no dot at all (`localhost`), is answered
with `null`, and every caller treats that as "do not touch it".

### 12.2 Clear history for vaulted domains

1. Request the optional `history` permission in context (explain first, then call
   `chrome.permissions.request`).
2. Decrypt the vault locally, extract the distinct registrable domains. **This set never leaves the
   device.**
3. For each domain, `chrome.history.search({ text: domain, maxResults: 0, startTime: 0 })`, filter
   results whose registrable domain matches exactly (`search` does substring matching, which
   over-matches — `example.com` would match `notexample.community`), and count.
4. Show a dry run: "This will remove 143 entries across 27 domains. Review the list."
5. On confirm, `chrome.history.deleteUrl` for each matched URL.

Non-vaulted domains are never passed to `deleteUrl`, nor to `search`: asking is already a question
about somebody else's browsing. `test/unit/background/history.test.ts` asserts both call lists
exactly.

A refusal or a failure is said above the button it came from, never in its place: asking again has to
stay possible. In Settings two switches need the same permission — *clear on lock* below and
quick-close (§12.3) — and the panel and both show what Chrome last answered, whichever of them asked.
Chrome lets the permission be taken back, so a switch is shown on only while it is there; what was
set is kept, and shows again with it.

**One site at a time.** The review list carries a *Remove* beside each site, and the button under it
reads *Remove all*, because a review whose only answers are everything or nothing is not one — the
list exists so the user can disagree with part of it. `CLEAR_VAULTED_HISTORY` takes an optional
`domains`, and it **narrows and can never widen**: the worker intersects it with the vault's own
domains before anything is searched for, so a page naming a site the vault does not hold deletes
nothing and asks Chrome nothing. That is the same rule as the paragraph above, held at the one place
where a scope now crosses the wire. A per-site removal keeps the rest of the dry run on screen with
that site's count subtracted, rather than re-scanning between two clicks; the numbers are still the
ones that scan found, and *Remove all* re-scans as it always did.

`maxResults: 0` is Chrome's "no limit" — `QueryOptions::max_count` defaults to 0 meaning unbounded,
and the extension API only overrides it when `maxResults` is truthy. It reads like a bug and is not:
Chrome's 100-result default would produce an accurate-looking dry run that then left most of the
history it promised to remove.

The dry run and the run share one function (`scanHistory`), and the run **re-scans** rather than
trusting a URL list the page held onto: a preview can be minutes old and the worker can have been
torn down and rebuilt since. The two numbers therefore agree by construction rather than by
coincidence, and differ only when the history really has.

**On lock.** `clearHistoryOnLock` (off by default) runs the same cleanup on every lock, and the queue
of hosts left by the incognito fallback (`vm.historyQueue`, both copies, §9) is drained
**unconditionally** — that tick was a promise about specific pages, so it is kept whatever the
setting says. Both happen inside `session.lock()`, before the key is dropped, because the domain set
comes from the decrypted vault and the queue's sealed copy opens under its key; the worker is
rehydrated from `storage.session` first if this instance is cold, which it usually is. A panic-lock
skips both: immediacy is the point of that shortcut. The queue's sealed copy stays on disk through
it, and the next unlock drains it (§9) — the shortcut defers the promise rather than breaking it, as
does a session that ends with no lock at all. The hook is injected from `background/index.ts`
rather than imported, or `session.ts` and `items.ts` would cycle.

### 12.3 Quick-close

Optional, **off by default**, `Ctrl+Shift+X`: close the active tab and delete that tab's domain's
history entries. The settings copy states plainly that this deletes real browsing history for that
domain, not merely VaultaMark-related entries. It does not name the key: `Ctrl+Shift+X` is only the
suggested one — `Command+Shift+X` on macOS, unbound where something else holds it, and anyone can
change it — and the binding Chrome granted is listed under Settings → *Keyboard shortcuts* (§2).

Deliberately **not** limited to vaulted domains — a version that only cleaned pages already in the
vault would silently do nothing on exactly the page someone reached for it on. The history goes
before the tab does: Chrome writes the visit as the tab tears down, so closing first would leave the
entry the keystroke was aimed at. It needs no unlocked vault, and does not touch the idle window: it
is about the browser, not about the vault.

### 12.4 The URL-prediction reminder — removed

There used to be a card on onboarding step 5 about Chrome's "Autocomplete searches and URLs"
setting: an explanation, a copy-able `chrome://settings/?search=autocomplete` address, and an
instruction to switch it off. It is **gone** (maintainer-reported after Phase 11), along with
`onboardingPrediction*` and `AUTOCOMPLETE_SETTINGS_URL`.

The reasoning is written down rather than dropped, because a spec that simply forgets a decision
invites it back. The card had no control on it and could not have one: the setting is Chrome's, we
cannot read it, set it, or check afterwards whether the instruction was followed. So it was the one
step in a setup flow that nobody could complete *in the flow* — homework handed out at the end,
phrased as if it were part of the product's own configuration. The threat it describes is real and
belongs in `docs/PRIVACY.md`, which is where a statement that cannot be a control belongs.

One of the three reasons for the removal has since turned out to be wrong, and it changes nothing.
The card was removed because (a) it had no control, (b) we cannot read or set the setting, and (c) we
could not open that page either. **(c) is false** — `chrome.tabs.create` opens
`chrome://settings/?search=autocomplete` as readily as any other `chrome://` address (§9,
corrected 2026-08-17). (a) and (b) are untouched and are the load-bearing pair: a step that can open
a page, not operate it, and never learn whether anything happened is still homework handed out at the
end of a setup flow. Bringing the card back would be a product decision, not a consequence of the
correction, and it has not been made.

`src/ui/address.ts` outlived the card and the `chrome://` addresses both. Its remaining callers are
the Drive setup values in Settings — this build's extension id and the OAuth scope — which have to be
carried into the Google Cloud console, a place nothing we ship can open at all.

---

### 12.5 Onboarding

A five-step flow on `manager.html?onboarding=1`, opened once by `chrome.runtime.onInstalled` with
reason `install` — never on an *update*, because a browser that updated four extensions overnight
and greeted the user with four tabs is how a flow teaches people to close it unread. It lives on the
manager page rather than in the popup because the incognito step sends the user to a `chrome://` tab
and waits for them to come back, and a popup is gone the moment focus leaves it.

The five screens are: what VaultaMark is · create your master password · choose your sync tier · one
thing Chrome still does · allow in incognito. The gates are pure functions in
`src/manager/onboarding/steps.ts`, and there are exactly two:

- **The password step is gated on `vaultExists`**, not on "the form said so". Nothing can set that
  but a `CREATE_VAULT` that succeeded, and nothing can send one but a form whose typed no-recovery
  phrase matched (`src/ui/create-form.ts`) — or, on a second computer, the synced vault opened with
  the password it has (§6.5.1). There is no path from Next to the rest of the flow that does not go
  through a real vault. This is the Definition-of-done item.
- **The incognito step is gated on "allowed **or** explicitly skipped"**. Nobody may be swept past it
  without noticing, and nobody may be trapped on it either — there is no API that can turn the
  setting on. A skip is recorded in `vm.onboarding` and leaves a persistent banner in the manager,
  which clears itself the moment the toggle goes on. On the last screen a skip *finishes* the flow
  rather than advancing it, because there is nowhere left to advance to.

**Incognito is the last screen, and the order is what makes the flow survivable.** Ticking "Allow in
Incognito" reloads the extension, and Chrome closes every extension page it has open — the wizard's
own tab included (maintainer-reported 2026-08-23). Nothing in here can recover from that: the reload
fires neither `onInstalled` nor `onStartup`, so no event exists to reopen the tab from, and no code
of ours runs between the tick and the close. The only answer available is to put the screen that
kills the tab where there is nothing after it to lose, and to say so on the screen before it happens
— the alternative, which shipped until 2026-08-23, cost the user the two screens that followed. A
record left mid-flow by a tab that died there is therefore the *successful* path, and nothing nags
about one: the flow is opened by `onInstalled` and by "Replay the setup guide", which resets `step`
first.

Going *back* is always allowed, including out of a step whose gate is shut: rewinding to re-read the
introduction cannot un-create a vault, and a flow you can only go forwards through is one people
click through without reading.

Progress lives in `vm.onboarding` (`storage.local`, plaintext): a step number, two booleans and a
completion timestamp. It is contentless in the same way `vm.baseMeta` is, and it has to be readable
before a vault exists — the whole point of the flow is that it runs before a password does. The
completion timestamp is stamped by the **worker**, not sent by the page. `resumeStep` answers `null`
for a completed record, which is the whole of "it never appears again"; Settings → About →
"Replay the setup guide" clears the stamp first.

Every step re-reads the world rather than remembering it. Whether a vault exists and whether
incognito access is on are both facts a user can change in another window. The password step reads
again when a session opens or ends as well: the vault it asks for was made, or destroyed, elsewhere.

**A lock takes down what the flow drew from the vault.** Step 4's history-cleanup panel is the one
place it shows vault content: the dry run's review list names every vaulted site with history, and
it used to stay on screen after a lock, because the flow — unlike the manager and the popup — did not
listen for one. On `SESSION_LOCKED`, whatever the reason, the flow repaints the step it is on, which
puts that panel back to its first state, and the page closes any dialog the panel had open (§17.2).
Nothing else it draws is vault content: the step, the gates and the sync table are the same on every
profile. A panic lock then closes the tab altogether (§7.4); `vm.onboarding` keeps its place.

---

### 12.6 One bookmark at a time

§12.2 is a promise about *sites*, made on a settings screen. It answers the question someone asks
once, deliberately, when they think about their history. It does not answer the question the manager
raises every time it is opened: **is this bookmark, the one I am looking at, still in the address
bar's suggestions?** Vaulting a page is what people believe stops that, and it does not — the visit
is still in `chrome.history`, autocompleting on its own.

So the same fact is offered a second way, at the granularity of a bookmark:

- **A warning marker on the row**, beside the eye and drawn on the same terms — always in the row,
  always the same width, visible only when it has something to say. A `span` with a `title` and
  hidden from assistive technology, because a listbox may contain nothing but options (§5.1).
- **A sentence and a button in the detail pane**, which is where the row's marker can be acted on
  and what a screen reader reaches instead of it.

Both are drawn from `HISTORY_PRESENCE`, which is **one scan for the whole vault**: `scanHistory` over
the vault's registrable domains, exactly as the dry run does, and then one set lookup per bookmark.
A query per row would be a `history.search` IPC per row — five thousand of them on a large vault, to
draw an icon. The answer on the wire is a list of **ids and nothing else**: the page drew those rows,
so it already knows their titles and addresses, and the reply carries no vault content of its own.

It is asked when the manager opens, on `VAULT_CHANGED` (a bookmark that was just added is the
likeliest thing in the vault to be in history — it is usually the page the tab was sitting on), and
on the way back to the list from any other screen. Never on the path of a keystroke, a scroll or a
selection. Without the `history` permission the answer is `granted: false` and the manager draws no
warnings at all, which is indistinguishable from "nothing is in history" on purpose: a warning drawn
on a guess is worse than no warning.

**`FORGET_ITEM_HISTORY` is scoped to the page, not to the site**, and that is the whole difference
between it and §12.2. It is offered under one bookmark's title, in the pane showing that one
bookmark; deleting a domain's worth of unrelated history from there would be an ambush. The domain
search is only how the candidates are found — `search` over-matches, so every result is re-checked
first for the domain (`urlBelongsTo`) and then for the page (`isSamePage`).

Matching a stored URL to a history entry is `src/history/match.ts`, and the rule is one comparison,
made the same way from both sides:

1. Take the **tracking parameters** off both addresses — the list the add-time strip uses (§3.5,
   `isTrackingParam` in `vault/model.ts`). The caller hands the list in, so `match.ts` stays as
   dependency-free as `domain.ts`.
2. Compare origin, path, what is left of the query and a route **exactly**, all normalized: host
   lowercased, trailing slash and any other fragment dropped, parameters sorted by name, and every
   name and value taken
   as **the bytes it encodes** — `+` and `%20` are one space, `:` and `%3A` one colon, `%b1` and
   `%B1` one byte — and never as text decoded from them. A query is bytes, and not every site
   encodes them in UTF-8: one in ISO-8859-2 or windows-1250, common on older Polish sites, writes
   `ą` as `%B1` and `ę` as `%EA`, and decoded as UTF-8 both are U+FFFD, which made two searches
   one page and deleted both. Bytes also keep `x=1%26y=2` one parameter rather than the two of
   `x=1&y=2`.

Step 1 exists because `stripTrackingParams` is on by default, so the vault routinely holds
`example.com/post` for a page whose history entry is `example.com/post?utm_source=x` — and holds
`product.php?id=5` for a visit to `product.php?id=5&utm_source=newsletter`, which is the same strip
on a page whose address has a query of its own. With the setting off, a bookmark that kept its
`utm_source` matches a visit that carried none, for the same reason. Step 2 is exact because a query
is often the identity of the page: `youtube.com/watch?v=a` and `?v=b` are two videos, and
`index.php` and `index.php?topic=101` are a forum's front page and one of its topics.

**A route is part of the page here, as it is to the duplicate keys** (§3.5.1, from 2026-12-10).
`app.example/#/inbox` and `app.example/#/settings` are two bookmarks since that decision, and with
the fragment dropped they were one page here: the inbox was marked as in history when only the
settings had been opened, and *Delete this page from history* under the inbox's title deleted the
settings' visits and the app's front page too. So a fragment that starts `#/` or `#!` stays in the
comparison, as written; an empty route (`#/`, `#!`, `#!/`) is none, and a plain anchor is still
dropped. The route is compared exactly, its own query included, as the duplicate keys compare it: a
campaign parameter inside it (`#/inbox?utm_source=x`) is not taken off, and that visit is missed
here — the same direction as the accepted consequence below. `match.ts` cannot import
`duplicateKeyOf`, so a test holds the two to one answer about which fragment is a route.

**This replaced an asymmetric rule, and why is worth keeping.** Up to 1.2.3 it was the bookmark's
lack of a query that widened the match: a bookmark with no query accepted *any* entry on its path.
That was written for the tracking-parameter case and was wrong about it in both directions. A
bookmark with a query of its own whose visit carried a campaign parameter never matched, so it never
showed the warning. And a query-less bookmark stood for every page its path routes to — `index.php`
for every topic of a forum, `/` for every search on a site — so the row warned about a page that may
never have been opened, and *Delete this page from history* deleted pages its confirmation says are
not touched.

**Accepted consequence.** A decoration that is not on the tracking list — `?ref=x`, `?source=rss`, a
site's own campaign parameter — is a parameter like any other. A bookmark saved without it does not
match a visit that carried it, so that visit is neither warned about nor deleted from here; the
site-wide cleanup in §12.2 still reaches it. Missing a page is the recoverable direction of the two:
the other is somebody's browsing history, deleted with no undo under the title of a different page.
A decoration that turns out to be common, and is as safe to drop as the rest (§3.5), belongs on the
list — and adding it there changes the add-time strip in the same move, which is the point of there
being one list.

---

## 13. Drive integration

### 13.1 Scope choice

`https://www.googleapis.com/auth/drive.file` — "See, edit, create, and delete only the specific
Google Drive files you use with this app."

| | `drive.file` | `drive` (full) |
| --- | --- | --- |
| Sensitivity tier | **Non-sensitive** | **Restricted** |
| Verification | **Not required.** An app whose scopes are all non-sensitive is exempt from OAuth app verification | OAuth consent form + demo video, **plus an annual CASA Tier-2 security assessment** by an approved third-party assessor (paid, weeks of calendar time, annual renewal) |
| Access | only files this app created | the user's entire Drive |
| Fits our need? | **yes** | overkill |

We only ever create and manage our own vault file, so `drive.file` is both sufficient and a far better
privacy story to put in a Store listing. The cost: if the user manually recreates or moves the file
outside our flow, we lose visibility of it and recovery goes through Import. That tradeoff is
documented in the UI.

**`drive.file` is the only Drive scope in the non-sensitive tier, and that is most of why it is the
right one.** It is not merely cheaper than `drive` — it takes the entire verification process off the
critical path to a release: no demo video, no privacy-policy review, no "unverified app" interstitial
in front of the consent screen. Every other Drive scope, `drive.readonly` included, is Restricted.
This table said *Sensitive* until 2026-08-10 and priced a review into the release plan that Google
does not ask for; if a future edit widens the scope, the cost being restored is this whole paragraph,
not a tier label.

The one thing publication still requires is leaving **Testing** status — see RELEASE §5.2, and note
that the reason has nothing to do with verification.

`drive.appdata` (the hidden app folder) was considered and rejected: the requirement is that the vault
file be a **normal, user-visible file** the user can see, back up, and copy.

### 13.2 Authentication

Primary: `chrome.identity.getAuthToken({ interactive: true, scopes: [...] })`. No client secret ships
in the package; the OAuth client is bound to the extension ID. On a `401`, drop the cached token —
`chrome.identity.removeCachedAuthToken` as well — and retry once, without a consent screen: a sync
never opens one. When that retry fails too, the token cannot be had without the person, and sync
reports `AUTH_REQUIRED` (the way back is below).

Fallback for Chrome profiles not signed into Google: `chrome.identity.launchWebAuthFlow` with PKCE
(`code_challenge_method=S256`), a Web-application OAuth client, and the redirect URI
`https://<extension-id>.chromiumapp.org/` (from `chrome.identity.getRedirectURL()`, never built by
us). No client secret is required with PKCE, which is why this fallback is acceptable to ship in a
public package. Refresh tokens are stored in `chrome.storage.local` **encrypted with `k_items`**, so
an unlocked vault is required to refresh — and a refresh token that arrives while the vault is
locked is **dropped** rather than written down in the clear.

**A refresh token is thrown away only when Google says the grant is gone.** That is a `400` or a
`401` from the token endpoint carrying `invalid_grant`, `invalid_client` or `unauthorized_client`:
access withdrawn on the account page, a grant that aged out, a client that no longer exists. Then
the sealed token goes, and the status says Google Drive needs the user to sign in again. Every
other answer keeps it, and is a failed sync tried again at the next trigger with the same token: a
`5xx`, a `429` or a `408` is the endpoint busy or failing, `RateLimited` (honouring `Retry-After`)
as it is from the Drive API (§13.6); an answer that is not JSON — a proxy's or a captive portal's
page in Google's place — is `Offline`, like no network at all; any other refusal is
`UnexpectedResponse`. A `200` with no access token in it is still a refusal. The rule used to be "anything but a token back means
the grant is gone", so one bad minute at Google's end dropped a good token for good, and a profile
on this route needed a new consent screen to sync again.

**The way back from `AUTH_REQUIRED` is a button, not a reconnect.** A token that cannot be had
without the person — access withdrawn on the account page, a refresh token Google refused, the
optional `identity` permission taken back, or a vault adopted on the PKCE route (§6.5.1), whose
refresh token was sealed under the departed vault's key — leaves sync reporting `AUTH_REQUIRED`, and
for as long as it does, Settings → Sync shows **Sign in to Google again** in the Drive section. The
error's sentence is on the manager's toolbar too, where no such button is, so it names the place:
"Google Drive needs you to sign in again — open Settings → Sync", as a vault mismatch's does for its
two choices (§6.3). Only Drive raises `AUTH_REQUIRED`; the Chrome tier has no sign-in of its own. The
press asks for the optional permissions first, in the click, because Chrome grants them only to a
page during a gesture and they may have been taken back along with Google's grant. Then
`REAUTHORIZE_DRIVE`: with the vault unlocked and Drive the provider in force, the worker drops the
cached access token, asks for one interactively — `getAuthToken`, or on the PKCE route a refresh
and, failing that, the consent screen — and syncs. The cached token goes first because `token()`
hands back one that is still good without asking anybody, and an hour after an adoption that is
exactly what is cached: the consent would never run, no refresh token would be sealed, and the dead
end would come back on the hour. Nothing moves: the vault stays on Drive, and a refresh token that
arrives is sealed under this vault's `k_items`. Disconnecting and connecting again was the only way
out before, and a vault too large for Chrome sync cannot disconnect at all (§6.6).

**The vault has to be unlocked when Google answers, not only when the button is pressed.** The
window can stay up for minutes — an account picker, a password, a second factor — and nothing
touches the session from inside it, so a one-minute idle timeout runs out in that time. A refresh
token that comes back to a locked vault is dropped, as above, so the press is answered as on a
locked vault (`VAULT_LOCKED`) and not as a sign-in: once the vault is unlocked, sync still says it
needs one and the button is still there. The access token Google sent is not kept either, because
the lock emptied `storage.session` and INV-7 says it stays empty (§5.5). On the PKCE route the press
counts as a sign-in only once a refresh token is sealed: an access token alone is a sign-in that
ends with the hour, and saying otherwise brought the dead end back behind a success message. A
vault locked and unlocked again before Google answered is open when the answer arrives, so the
refresh token is sealed under its key, and the next sync fetches the access token that was not
kept.

This fallback is the only reason `https://oauth2.googleapis.com/` is on
`build/url-allowlist.json` (INV-3): the authorization-code exchange and the refresh both POST to the
OAuth token endpoint, which is a different host from the Drive API. The consent screen and the
revocation endpoint are on `accounts.google.com`, which was already there. The access token itself
lives in `chrome.storage.session` — memory-backed, cleared when the browser exits — never in
`storage.local`.

A build with no `VM_OAUTH_CLIENT_ID` emits **no `oauth2` block at all** rather than an empty one:
Chrome treats a malformed `oauth2` as a manifest error and refuses to load the extension, and a
source build with no Google project behind it should still install, run and sync through Chrome. It
simply cannot offer Drive, and the settings screen says so.

Manifest addition (Phase 10):

```jsonc
"oauth2": {
  "client_id": "<numeric>-<hash>.apps.googleusercontent.com",
  "scopes": ["https://www.googleapis.com/auth/drive.file"]
}
```

During development, an unpacked extension gets a new ID on every load, which breaks the OAuth client
binding. Fix: add a `"key"` field to the manifest (the base64 public key from a one-time
`chrome.exe --pack-extension` run) so the unpacked ID is stable. Instructions live in
[RELEASE.md §5](RELEASE.md#5-google-cloud--oauth-setup). The `key` field is stripped from production
builds — the Store assigns the real ID.

### 13.3 File layout

```
My Drive/
└─ VaultaMark/
   ├─ vaultamark-vault.vmv          appProperties: { vmRev: "137", vmSchema: "2" }
   ├─ thumbs/
   │  ├─ t_<itemId>.vmt             appProperties: { vmItem: "<id>", vmSha: "<sha256>" }
   │  └─ …
   └─ icons/
      ├─ f_<name>.vmi               one favicon per host; <name> is keyed, §10.1
      └─ …
```

The icons are in their own folder rather than beside the thumbnails, because the two are keyed by
different things — an item id and a host — and a folder whose names mean two things is a folder that
cannot be swept by comparison.

The folder and files are ordinary, user-visible Drive objects. Their *contents* are ciphertext.

What Drive holds under `thumbs/` and `icons/` is noted locally by the provider as it learns it, and
by nothing else: when Drive accepts an upload or serves a download, the SHA-256 of those exact bytes
goes into `vm.thumbsOnDrive.<itemId>` or `vm.iconsOnDrive.<name>`, one key per entry (§5.1); before
a file is deleted its entry goes; an entry whose item, or host, has left the vault goes at the
housekeeping sweep that finds it gone, whether or not its file is deleted then (§14.6); and every
entry of both goes when the Drive copy is deleted, the connection is forgotten, or the folder — or
the pictures' or the icons' folder — is found gone or in the bin (§13.6).

**A note is written only on the connection its request was made on.** Each heavy-tier request takes
a counter as it sets out, and every removal of the records or of `vm.drive` — a disconnect, deleting
the Drive copy, a destroy, an adoption over this vault, a folder found gone — moves it on; a note
that finds it moved, or finds no connection on record, is not written. The notes, the forgetting of entries and those
removals take turns in the worker, so none of them lands between another's read and its write. An
upload still in flight when Drive is disconnected therefore leaves no note behind it, even once
Drive is connected again — to another account, or after the Drive copy was deleted — where a note
would name a file that Drive does not have, and a repair short of room would take the only copy
first, as one Drive can give back (§5.4.2). The counter is the worker's, and so is every request it
guards: a worker that ends takes both with it.

A note that cannot be written is skipped — the push or the download it follows has already
succeeded. Forgetting an entry is the other way round: if it cannot be written, the file is not
deleted, and a record that still names a file Drive keeps is a true one. A note costs a SHA-256 of
the sealed bytes, one read of `storage.local` and, when the digest changed, one write of its own
entry — per heavy-tier request, which is itself a network round trip — and no request of its own.
Its readers are a repair at unlock and a save of the vault, both short of room, which take what the
records prove Drive holds before anything else they may take (§5.4.2, §5.1); they are kept from this
release on so that a later one can make more of them.

The vault file is JSON — `{ v, header, buckets: { "<i>": "<base64url>" } }` — which trades about a
third in size for a file a person can open and recognise. §13.3 makes a point of the vault being a
user-visible object rather than something hidden in `appdata`; a user-visible file that is an opaque
blob is only half of that promise. The encoding is not a security boundary and is not doing any
work: what is inside those base64url strings is the same sealed bucket that goes into
`chrome.storage.sync`. Drive's `md5Checksum` is computed over these bytes, which is what makes it a
usable cross-check against `appProperties.vmRev`.

A push is **one request**, so the "buckets before the header" ordering a Chrome-sync push keeps
(§6.3) has nothing to do here — the same reason `storage.local` writes both in one call (§5.4.1):
Drive replaces a file's contents atomically and a failed upload leaves the previous revision intact.
A file that arrives truncated anyway — a connection that dropped mid-upload, a tool that mangled it
— is rejected by the container reader as `CorruptRemote`, and the engine writes nothing over it: it
is finished by a computer whose own unfinished upload went over the file the unreadable one replaced.
It knows that by the revision in `appProperties` and by Drive's `version` being one change past the
file it uploaded over (§6.3) — which is usually the computer whose upload it was, and is also one
whose upload at that revision over that file never left: what is pushed over is then a file both had
merged, and the one whose upload was cut short merges its changes back in. Every other computer
reports `CORRUPT_REMOTE` — the synced copy cannot be read, so nothing was written to it — and not an
upload another computer has not finished: nothing here can be caught half way, so nothing else knows
there is such a computer at all. One that stays unreadable and unchanged for a day can be replaced
with a computer's own copy on request (§6.3), which deletes this file alone and leaves `thumbs/` and
`icons/` as they are. It used to be repaired by pushing the reader's own copy over it, unasked,
which undid, on every computer that had synced the revision before, whatever that revision had
brought.

### 13.4 Freshness check (metadata only)

```
GET https://www.googleapis.com/drive/v3/files/{fileId}
    ?fields=modifiedTime,version,md5Checksum,appProperties,trashed
```

~300 bytes of response, no payload download, no decryption. `appProperties.vmRev` is authoritative;
`md5Checksum` is the integrity cross-check. `pullLight()` (the actual download,
`?alt=media`) runs **only** when `vmRev` or `md5Checksum` differs from what we last saw.

Triggers: after any local list change (debounced 3 s), an unlock, service-worker wake, and
`chrome.idle` transition to `active` when that permission is granted. All coalesced to at most one
probe per 60 seconds, except the unlock's, which goes regardless.

**The unlock is the trigger that catches a browser closed for a week.** That was meant to be
`chrome.runtime.onStartup`, and the probe it ran never did anything: `storage.session` does not
survive a browser start (or an install, update or reload of the extension), so a start always finds
the vault locked, and a locked vault has nothing to sync with. Neither did any other trigger fire at
the moment the key arrived — so what another computer had changed while this one was locked, or
closed, arrived only after the next edit here, a wake, or a press of *Sync now*. The unlock now
probes as its last step, forced past the interval because it is the first moment there is a key, and
deferred rather than awaited, because the unlock's answer must not wait on Drive's round trip.

### 13.5 Concurrency

`pushLight` sends `If-Match: <etag>` where the API supports it, and always writes
`appProperties.vmRev` in the same request as the media update. A mismatch, or an observed `vmRev`
newer than `expect`, raises `PreconditionFailed(currentStamp)` and the engine re-enters MERGING. The
merge engine is idempotent, so a spurious retry is harmless.

### 13.6 Rate limits and errors

Exponential backoff with full jitter on `403 rateLimitExceeded`/`userRateLimitExceeded` and on all
`5xx`, honouring `Retry-After`. Base 1 s, cap 60 s, 6 attempts. `401` → one token refresh + retry.
`404` on the vault file → "no remote yet", and the next push creates one (below). There is no picker
to re-link another file: under `drive.file` the only files in scope are this extension's own, and the
search by name finds one wherever it is. Offline → queue locally; the UI says "offline — your changes
are saved on this device".
Any other refusal (a `400`, a `409`), and an answer that is not JSON — the page a proxy or a captive
portal puts in Drive's place — is `UnexpectedResponse`: a request that failed, reported as a failed
sync and tried again at the next trigger. A download is never JSON, so there the same page is told
apart by its type: Drive serves a file's bytes under the type the file was created with, which for
every file this extension creates is `application/octet-stream`, and a download that says it is
anything else — `text/html`, with a `200` — is `UnexpectedResponse` too. One with no type at all
claims nothing else, and goes to the container reader. It used to be `CorruptRemote`, which is a statement about
the synced copy rather than about a request — and which the engine then reported as another
computer's unfinished upload (§6.3), so a computer with no other computer at all was told one had not
finished sending its changes. Reported as an unreadable copy, which is what `CorruptRemote` now says
on Drive, it would be wrong the other way: the copy is fine, the request failed, and after a day the
copy would have been offered for replacing.

**Every request has a deadline.** A request gets a minute, from the moment it is sent to the last
byte of its answer, and each attempt of the backoff above gets its own. One that carries a file gets
a second more for every 64 KB it may carry — what a 512 kbit/s connection moves in that second: an
upload by its own size, and the vault file's download by the 50 MB the light tier may take on Drive,
because its size is not known before it arrives, which comes to about fourteen minutes. A picture
or an icon, at most 64 KB, keeps the minute when it is downloaded. The token endpoint's request and
the revocation's (§13.2) get the minute too. A request past its deadline is `Offline`, as a dropped
connection is: a failed sync, tried again at the next trigger. So is an answer whose body stops
arriving part way, for either reason, a refusal's included: its reason is in its body, and read by
its status alone a cut-off `403` would ask for a new sign-in, a cut-off `404` would be no remote and
a cut-off `5xx` would be backed off as congestion. An answer that arrives whole and is not JSON is
no lost connection: it is `UnexpectedResponse`, or for a refusal what its status says. Before this,
a request Drive was never going to answer held its sync for good, and with it everything that waits
for the sync in flight to end: a migration (§6.6), a conflict answer (§6.5), a destroy (§5.1) and an
adoption of the synced vault (§6.5.1).

**An absent remote is created again; an unreadable one is waited for.** What tells them apart is
whether there is a file at all. A vault file that is there and cannot be read — cut short in upload,
mangled by a tool — is `CorruptRemote`, and the engine writes nothing over it (§6.3). A vault file or
folder that is *not* there — deleted, or moved to the bin, by the user in Drive or on purpose by
another computer's *Also delete the copy in my Drive* or *Destroy this vault* — is no remote at all,
and this computer's next push creates it again, in a new folder if the folder went too. That is the
intended outcome, not a race lost: the other computer stopped using that copy, and this one did not.
Nothing is waited on, because there is nothing to wait for.

The folder's id is cached in `vm.drive`, so that a peek is one request, and the cache is checked only
when the vault file is not where it was — the cached file id answers `404` or names a file in the bin,
or the search inside the cached folder finds nothing. Then one metadata read asks whether the folder
itself is still there and not in the bin. Drive keeps a binned file readable, and writable, by id,
which is why `trashed` is part of every metadata read: a computer that went on syncing into a binned
folder while another had started a new one would fork the vault in silence. A folder found gone or
binned takes the cached ids of its subfolders with it, and the notes of what Drive holds under them
(§13.3), which describe files no longer there; and the vault file is searched for again by name
anywhere. A copy another computer created in a new folder is found that way — and when it is another
vault's, it is reported as `VAULT_MISMATCH` with that error's two answers (§6.3) rather than gone
past. Found nowhere, the next push makes a new folder.

**The pictures' and the icons' folders are checked the same way.** A picture or an icon is looked
for by name inside its cached subfolder, and only when that search finds nothing does one metadata
read ask whether the subfolder is still there and not in the bin — which Drive reports alike for a
subfolder binned on its own and for one inside a binned `VaultaMark` folder. Gone or binned, it is
answered as the folder is: the folder ids and the notes are forgotten, the file is searched for
again by name anywhere — another computer may have stored it in a subfolder it made afresh — and
the next create makes the subfolder again. The read costs one request, on a search that finds
nothing: a new picture's or icon's first upload, or the download of one Drive does not have. Without
it a subfolder in the bin was never noticed, because Drive takes a create into a binned folder, and
every new preview and icon went into the bin with it.

A create can still find its folder gone: deleted between that check and the upload. Drive refuses
a create into a folder that is not there with a `404`, and that is answered the same way, once: the
folder ids and the notes are forgotten and the create goes again, into a folder found or made
afresh. For the vault file the search by name anywhere comes first, as above, because whoever
deleted the folder may already have made a new one with its own vault file in it. A second file
created beside that one would fork the vault in silence — each computer keeps the id of its own file
and syncs only that — so a copy found there refuses the push with `PreconditionFailed` and that
copy's stamp, as a write that got there first; the next sync merges it, or reports it as another
vault's. Only when there is none is the file created. A picture or an icon uploaded after its folder
was found gone or binned, either way, leaves no note: the request that sent it set out before the
notes were forgotten (§13.3), and a missing note is the side to be wrong on. A second `404` is
reported.
Before this, nothing looked at a cached folder id again: a computer that had one created into a
deleted folder, and was refused, on every sync for good — "Syncing failed. It will be retried." —
and one whose folder was in the bin kept syncing into the bin.

---

## 14. Thumbnails

### 14.1 Pipeline

```
add-time, user gesture, activeTab granted
  │
  ├─ scripting.executeScript(files: ['og-capture.js'])   ← the ONLY injection, on demand
  │    publishes globalThis.__vmOgCapture, and reports nothing (see below)
  │
  ├─ scripting.executeScript(func: readCapture)          ← calls it, and returns the answer
  │    reads og:image:secure_url | og:image:url | og:image | twitter:image | twitter:image:src
  │    reads og:title (≤300 chars), og:description (≤600 chars)
  │    resolves relative URLs against document.baseURI
  │    fetch(imageUrl, { credentials: 'omit', mode: 'cors', signal: AbortSignal.timeout(8000) })
  │      ↳ IN PAGE CONTEXT: the page's origin already served this image to this page
  │      ↳ abort above 5 MB
  │    AND, when the worker asked for one, fetch the page's icon — CONCURRENTLY (§10.1, D37)
  │      ↳ candidates: tab.favIconUrl unless vector, <link rel=icon> nearest 32 px,
  │        /favicon.ico, then anything vector-shaped — at most 4 tried
  │      ↳ an SVG is drawn into a canvas HERE and leaves as PNG; a worker cannot decode one
  │      ↳ asked for only when the vault holds no icon for this host yet
  │    returns { image?, contentType?, declaredBytes?, ogTitle?, ogDescription?,
  │              icon?, iconContentType?, iconDeclaredBytes?, iconReason? }
  │
  ├─ SW: validate.ts   (§14.2)
  ├─ SW: process.ts    header size ≤ 10,000 px → createImageBitmap → OffscreenCanvas → ≤320 px
  │                    → WebP q0.75 → ≤40 KB
  ├─ SW: seal(k_thumbs, bytes, aad{v:2, purpose:'thumb', id:itemId})
  ├─ SW: store.ts      storage.local (LRU-capped) + provider.putThumb() when heavyTier
  │
  └─ the icon half, when there is one:
       SW: validate.ts  icon allowlist — §14.2's plus image/x-icon, image/vnd.microsoft.icon
       SW: process.ts   processIcon → ≤32 px → WebP → ≤64 KB
       SW: favicons.ts  framed 0xF0 'V' 'M' 'p', sealed, one file per HOST not per item (§10.1)
```

**Why two injections.** A `files:` injection reports the completion value of the *program*, and a
bundled program is one IIFE expression statement — `(function () { … })();` — whose value is
`undefined` whatever the module did. So the file publishes a function and a second, three-line
`func:` injection calls it; Chrome awaits a returned promise, which is what lets the fetch happen
inside the page. The bytes travel as **base64url text**, not as an `ArrayBuffer`: `executeScript`
serialises its result, and a transferable would arrive as `{}` with no error anywhere.

**Capture happens on one entry point.** Of the four add gestures (D25), only the toolbar popup and
the keyboard shortcut act on a page that is *loaded in the active tab*; "Add link to VaultaMark" on
a context menu points at a URL nobody has opened. So capture runs from `items.addActiveTab` and
nowhere else, and only for a genuine add — re-vaulting a page already in the vault is a `duplicate`,
and silently re-capturing on it would make the toolbar button a hidden refresh button.

**The capture goes back to the tab the add read, by id.** It runs after the add and the icon, and by
then the active tab may be another one — a keyboard-shortcut add followed by Ctrl+Tab, or a popup
closed by a click elsewhere. Asking for "the active tab" again injected into whatever was in front:
usually refused, which lost the preview, and on a tab still holding an `activeTab` grant from an
earlier gesture, a different page's preview stored on this bookmark. So the worker reads the added
tab with `tabs.get` and injects only while it still shows the added page (campaign parameters and
a plain anchor ignored, a route not: the same key duplicate detection uses, §3.5.1); a tab
that has navigated has also lost its grant, and is not asked.

**Drive is the last thing an add waits for.** The icon and the picture are sealed into
`storage.local`, the `thumb` record is written into the vault, and open pages are told — and only
then are `putIcon` / `putThumb` run. Pushing first put a network round trip, with §13.6's backoff
behind it, in front of the injection and in front of the record that makes the preview exist; a
worker torn down mid-push left the sealed bytes on disk and a bookmark with no preview. A failed push
is still swallowed, and nothing re-pushes it: on another device the row still offers a preview, and
opening it answers `remote` — the record names a picture and Drive has no such file, so the card
says the picture is not on this computer (§14.5) — until the page is re-captured there or here. A
push that has not run yet looks the same from there, and the next view after it lands shows the
picture: nothing remembers the miss. After a *refresh* whose push failed, Drive still has the
previous picture, which does not match the new record and answers `remote` too (§14.6). The
explicit refresh keeps the same order, record first.

**A record that cannot be written leaves the preview as it was.** The picture reaches the cache
before its record does, so a record refused after it — the vault locked during the capture — left
the cache holding a picture no record names, and the push then sent it to Drive over the picture the
record does name: a refresh that failed took the old preview with it on every computer. So a capture
reads the sealed value it is about to replace, puts it back — or removes its own, when there was
none — before it gives up, and pushes nothing. One more `storage.local` read per capture, inside the
window a view already holds back for (§14.6).

**Why the content script fetches, not the service worker.** A fetch from the service worker
originates from the extension and would be a genuine third-party request made by VaultaMark —
breaking INV-4 and creating a request the site's origin can attribute to "an extension", not "a page
load". Fetching in the page context uses the page's own cache and its own origin; no new party
learns anything. Cost: pages whose CSP blocks the fetch, or images without permissive CORS, yield no
thumbnail. That is an acceptable outcome — the favicon is always there. A setting
(**off by default**, explained in context) allows an extension-origin fetch for users who prefer
coverage.

**Never at browse time.** Rendering the vault performs zero network requests, ever. This is
INV-4 and is asserted by a Playwright route-interception test.

**Never a screenshot.** No `captureVisibleTab`, no `tabs.captureVisibleTab`, no offscreen rendering
of the page. If there is no OG/Twitter image, there is no thumbnail.

**The injection carries two images since Phase 19, and it is still one injection.** The favicon the
page declares rides in the same `executeScript` pair as the OG picture (D37, §10.1) — one extra
argument out, four extra fields back, no second injection and no new permission. It inherits the
tier gate wholesale, so §14.4's rule that **nothing is injected when nothing would be kept** is
untouched: on the Chrome tier with the opt-in off, nothing runs, and no icon is fetched either. The
practical intersection is the Drive tier, which is where stored icons live anyway, so the gate costs
nothing real.

Two things about it are deliberate. The worker asks for an icon **only when the vault holds none for
that host**, so `_favicon/` — which is free and reaches all four add gestures — always wins, and a
page-sourced icon is strictly an upgrade applied to an absence (§10.1's *an upgrade never
overwrites*). And the two fetches run **concurrently** inside the page rather than one after the
other: they are independent, and serialising them would put two 8-second timeouts end to end on the
last thing that happens during an add.

### 14.2 Validation — everything from the page is hostile

| Check | Rule |
| --- | --- |
| Scheme | `https:` only. `http:`, `data:`, `blob:`, `javascript:`, `file:` rejected. |
| Host | Must be a **public DNS name**. Written as an allowlist of shape rather than a denylist of ranges, because a denylist has to be complete to be worth anything — `0x7f.1`, `2130706433` and `[::ffff:127.0.0.1]` are all `127.0.0.1` before IPv6 zone identifiers are considered. So: every address literal is refused, public ones included; so are single-label hosts, `*.local`, `*.localhost`, `*.internal` and `*.home`. That covers `localhost` and every range the threat model names — `10/8`, `127/8`, `169.254/16`, `172.16/12`, `192.168/16`, `::1`, `fc00::/7`, `fe80::/10` — and the test table drives each of them individually. (SSRF hygiene: the fetch happens in the page, but the URL is also recorded and could be reused.) |
| Content type | An **allowlist**: `image/jpeg`, `image/png`, `image/webp`, `image/gif`, `image/avif`, `image/bmp`, `image/jxl`. JPEG XL is on the list for the Chromes that decode it; one that does not refuses the bytes at the decode step as `undecodable`. Same reasoning as `add.ts`'s scheme allowlist. **`image/svg+xml` is rejected with its own reason** — SVG is a script vector, and "SVG" is a better answer than "content type". |
| Declared size | `Content-Length` > 5 MB → reject before reading the body. |
| Actual size | Abort the stream past 5 MB. |
| Header dimensions | **Before the decode**, read the width and height the file's header declares — PNG, JPEG, GIF, WebP, BMP, AVIF, JPEG XL, recognised by their bytes and never by the content type — and reject > 10,000 px on either axis as `dimensions` without decoding (decompression bomb). A header it cannot read goes to the decode, as before. |
| Decodability | `createImageBitmap` must succeed. |
| Dimensions | Reject > 10,000 px on either axis of the decoded bitmap. This one is authoritative; the header check is an early refusal, not a replacement. |
| Aspect | Reject extreme ratios (> 20:1) as junk. |
| Redirects | A redirect to a non-`https` URL fails the fetch. |

Each rejection reason is recorded locally for the "no preview available" tooltip; nothing is reported
anywhere.

**Why the header is read first.** The dimensions check runs on a bitmap, so on its own it refuses a
bomb only after `createImageBitmap` has decoded it: a 48 KB PNG declaring 20,000² cost 0.68 s and
1.55 GB before the refusal (measured 2026-12-07). `thumbs/sniff.ts` reads the size from the header
first, by the bytes, because the decoder goes by the bytes too (§10.1). Measured 2026-12-10 in
Chromium 159 against real encoder output, every format above but JPEG XL (no encoder at hand; its
size header is read as ISO/IEC 18181-1 lays it out) at 640 × 480 and 300 × 700: the size the
header check reads is the size Chrome decoded. An AVIF image sequence has a second container size
besides its first frame's item in `meta`, and Chrome decodes a sequence from its track, at the size
in the track header (`moov` → `trak` → `tkhd`), never at the item's: a 4 KB libavif sequence whose
item was rewritten to 64² still decoded to 12,000² in 0.5 s, and one whose track header was
rewritten instead was refused. So the check reads both, and the larger counts. A box may give its
size in 64 bits, and the check reads that form too: no file under 5 MB needs it, but Chrome decodes
it, and a 2 KB still whose `meta` was rewritten into one decoded to 12,000² in 0.4 s. Two of the
bombs it now refuses unread were measured the same day: a 95-byte GIF declaring a 20,000² screen
around a 10 × 10 frame decoded to 20,000² in 0.5 s — Chrome sizes a GIF to the larger of its screen
and its first frame, and the check does the same — and a 64-byte run-length BMP decoded to 10,001².
What the check does **not** promise:

- **A header it cannot read is decoded as before**: an unrecognised format, a truncated header, a
  JPEG with no frame header. ICO is one of these on purpose: Chrome refused every ICO whose frame
  disagreed with its directory entry (a PNG frame and a BMP frame, measured), and a directory entry
  cannot say more than 256 px.
- **It reads headers, never a compressed stream.** AVIF states its size twice, in the container and
  again in the AV1 stream inside it, and the check reads the container. A 4 KB AVIF declaring
  100 × 100 around a 16,384² stream took 0.35 s — the time of decoding the stream at its own size —
  and arrived as 100 × 100, past both checks. A 20,000² stream was refused by Chrome in 1 ms, so for
  AVIF the bound is Chrome's, not ours. JPEG XL frames can carry sizes of their own too; not
  measured.
- **The accepted path is unchanged.** A legal 10,000² image still decodes, at about 1.2 GB of peak
  memory in the extension process (2026-12-07): the limit is a size policy, not a memory budget.

### 14.3 Processing

- Longest edge ≤ **320 px**, preserving aspect ratio, **never upscaling** a smaller source.
- `OffscreenCanvas.convertToBlob({ type: 'image/webp', quality: 0.75 })`, stepping quality down
  (0.75 → 0.6 → 0.45 → 0.3) until the result is ≤ **40 KB**; if still over, reduce the longest edge
  to 256 and repeat once; then give up and store nothing.
- JPEG fallback if WebP encoding is unavailable.
- Re-encoding through a canvas **strips all metadata by construction** — no EXIF, no GPS, no ICC
  profile beyond what the encoder writes. Tested with a GPS-tagged fixture.

### 14.4 Tier gating

| Active provider | Capture? | Storage | UI |
| --- | --- | --- | --- |
| `ChromeSyncProvider` | **No** (default) | — | favicon only |
| `ChromeSyncProvider` + "local-only thumbnails" opt-in | Yes | `storage.local` only | thumbnails on this device only, clearly labelled |
| `DriveSyncProvider` | Yes (default) | `storage.local` cache + Drive | full |

Not capturing by default on the Chrome tier is deliberate: capturing data that can never sync
produces a vault that looks different on every device for no reason the user asked for.

The opt-in is offered once, in context, **the first time a user saves a page from the popup** — not
"the first time they save one that has an OG image", which is what this section used to say. Knowing
whether a page has an image means injecting a script into it, and the gate is that *nothing is
injected*: a build that injected on every add to decide whether to ask is a materially different
product from one that does not, and it is what the phase's test asserts. The offer is marked as made
whichever way it is answered, including by dismissal — a question that returns because it was ignored
teaches people to ignore it — and the setting is in Settings → Browsing from then on. A lock is not a
dismissal: it takes the dialog down unanswered (§17.2), panic lock included, and the offer is still to
be made on the next save from the popup. The two
gestures with no window to ask in (the keyboard shortcut, the context menu) never offer: their only
channel is the toolbar badge, and a badge cannot carry a question.

**The extension-origin fetch (§14.1) is not built.** It is named there as a setting for users who
want coverage, and it would require a host permission broad enough to fetch from any origin — which
is not in the permission table (D26) and is not something to widen for a decoration (INV-9). Building
it is a decision for a later phase, and it starts with a PLAN change, not with a manifest edit.

### 14.5 UI

- **The card is the picture *and* the page's own words.** `og:title` (≤300 chars) and
  `og:description` (≤600 chars) have been captured since Phase 11 and, until they were wired up
  after Phase 12, were read by nothing at all — stored inside the ciphertext, synced, and never
  displayed. They render under the image as a `figure`/`figcaption`, which is the same pair of
  fields a chat client shows when a link is pasted into it. Two consequences worth stating:
  - **A page with words and no picture still has a card.** Most of the web publishes no `og:image`;
    a great deal of it says what it is about. `thumbs.get()` therefore does not return early on a
    missing `thumb` record, and the "there is no preview" line is suppressed when there are words to
    read — it would be contradicting the card it sits in. It is *kept* for `remote`, where "the
    picture is not on this computer" is information rather than an absence: there is a picture,
    and this is not where it is.
  - **This is the one place a page's own words reach the document**, and a page is hostile by
    assumption. They are text nodes built by `h`, never markup; the lengths were already capped at
    capture, and the CSS clamp (one line, then three) is about the shape of a floating card rather
    than about trusting the source.
- **Eye icon** on rows whose item has a card to show — a picture **or** those words; the flag is
  `hasPreview`, computed by `vault/types.ts` `hasPreview()` for both lists, and was `hasThumb` when
  only a picture counted → toggles a preview anchored to the row. **Both lists have one**, and they
  are deliberately not the same element:
  - **The manager's** is a `span`, not a `button`: a row is an `option` in a multi-selectable
    `listbox`, and a listbox may not contain interactive descendants (§ the same constraint that put
    every other per-row action in the toolbar). The keyboard equivalent is **`p`** on the list, which
    is not a convenience here — it is the only route a keyboard has. An empty, same-width `span` sits
    on rows with no preview, so the columns after it do not move as the list scrolls.
  - **The popup's** is a real `button`, immediately left of the delete button, and is **absent**
    rather than empty on a row with nothing to show. Both differences follow from the row: it is an
    `li` holding two buttons rather than an `option`, and the list is not windowed, so nothing moves
    when an eye is missing. Being a button is what gives the popup's preview a keyboard route without
    a second binding — Enter and Space pin the same card a hover opens. `ItemSummary.hasPreview`
    carries the flag; the card's contents still come from `GET_THUMB` when one is opened, for the
    reason the note is not on that wire either.

  The card is one card: `ui/thumb.ts` renders it and, since the popup grew an eye, `ui/styles.css`
  styles it — a preview that looked like one thing in one window and another in the other would be
  two products (the reasoning that moved `dialog.ts` in Phase 8). In the popup it is hosted on
  `.vm-vault`, the nearest ancestor of a row that does not scroll; hosting it on `.vm-list` would
  clip it at the first row it overhung.
- **The preview is a floating card, not an expanded row.** This section used to say "inline
  expansion", and the manager's list is windowed (`ui/virtual-list.ts`) with one fixed row height
  that the scroll arithmetic multiplies by: a row that grew to hold a picture would put every row
  below it at the wrong offset. Click-to-pin and hover therefore open the same card, positioned to
  stay inside the layout and never over the row it belongs to: a picture that fits on neither side of
  the row is drawn smaller, and no other is. In the popup a scroll of the list puts the card away,
  because its row has moved. The **detail pane**, which is not windowed, does show its preview inline
  — that is where the word applies.
- **Hover preview** after 200 ms, suppressed under `prefers-reduced-motion` and on touch/coarse
  pointers. The card is `pointer-events: none`: one that could take a `mouseleave` from the row
  underneath would flicker itself open and closed. **Pinning drops a hover still waiting out its
  delay** — a click on the eye inside the 200 ms, or `p` in the manager just after the pointer
  entered another row. Left running, it would open an unpinned card in place of the pinned one when
  it ran out, and the next `mouseleave` would put that away.
- **Refresh preview** is **two affordances, in two places, and only one of them can finish the job.**
  Re-capturing needs a script in the page; `chrome.scripting` needs either a host permission or an
  `activeTab` grant; and `activeTab` is only ever granted by a gesture *on that tab*. VaultaMark asks
  for no host permission at install (D25/INV-9), so:
  - **The popup** offers it when the page in front of it is already vaulted. Opening the popup *is*
    the gesture, so the capture runs there and then. This is the one arrangement in the whole
    extension where a refresh is possible. The notice appears **on open**, from
    `LOOKUP_ACTIVE_TAB` — a read of the active tab's URL against the vault, no injection and no
    write. It used to appear only after *Add this page* answered `duplicate`, which put an *add* in
    the middle of a *refresh*: two rounds of user reports treated that step as absent and concluded
    the button did nothing. Every reason the lookup has no answer — no tab, no grant, a `chrome://`
    page, an unvaultable scheme — collapses to `null` and shows nothing, because a popup opening is
    not a question anyone asked. The notice is about one bookmark and goes with it: that page's row
    is usually in the list right under it, and deleting the row takes the notice down — the popup
    ignores `VAULT_CHANGED`, so nothing else would — while the undo asks the lookup again and puts it
    back. The notice that the page has just been saved goes the same way.
  - **The manager's detail pane** states plainly that re-capturing means opening the page, and on
    click opens it — in an incognito window, through the ordinary open path — and names the two
    steps that finish the job there: the toolbar button, then *Refresh preview and icon* on the
    notice that says the page is already saved. It cannot do more, and pretending otherwise would
    mean a button that silently does nothing. The wording is load-bearing: an earlier version said
    only "use the toolbar button" while the popup offered a refresh only after an add reported a
    duplicate, so the instruction ran out one step early and the feature was reported as broken.

  **Neither is offered on a tier that captures nothing** (§14.4): Chrome sync with the "keep
  thumbnails on this device only" offer declined or never answered, which is the default. The worker
  turns such a refresh away before the page is touched, and its answer reads exactly like a page with
  no card — so the popup's button did nothing and then said "This page offered no preview picture",
  and the manager's sent people to that button. The popup's notice still says the page is saved; it
  carries no button. Both pages decide with `capturesPreviews` (`vault/types.ts`), which a test holds
  to the worker's own gate on every tier.

  **A refresh replaces; an add merely adds.** A re-capture writes down what the page publishes *now*,
  including that it publishes nothing: a page that no longer *declares* an `og:image` loses its
  stored picture — the record, the bytes here and the copy on Drive — and one that has lost its card
  loses `og` with it. The alternative was reported as "Refresh preview does nothing" — the notice
  said the page offered no preview picture while the previous page's card stayed on screen. The
  clearing is conditioned on the page having said so. A restricted page or a missing `activeTab`
  grant is *no information*, not evidence of an absence, and must not throw away a good preview —
  and neither is a page that still declares a picture this refresh could not get or could not keep:
  a fetch that failed in the page (a network error, a 503 or 429, the eight-second timeout, CORS, a
  redirect off `https:`), a picture past 5 MB, or one §14.2 refuses. In every such case the previous
  picture stays, record, bytes and Drive copy alike, and the card's words — which the page did
  publish — are written down as usual. Nothing is written when there was nothing to change, so the
  ordinary picture-less refresh still costs no revision and no sync push. A refresh that did write —
  a new picture, a picture cleared, or only the words — tells open pages (`VAULT_CHANGED`) and
  schedules a sync, as any other edit does; until it did, a row kept its eye after the card was gone,
  and the other devices heard of it only at the next unrelated sync.

  **The answer says what the capture came to** (`ThumbResponse.capture`), and the popup's sentence
  for the picture is chosen from it. There used to be one sentence for every outcome that was not a
  new picture — "This page offered no preview picture." — and it was false for most of them: after
  a failed fetch the page *had* offered one, and with Drive out of reach, or a page that would not
  take the injection, the page was never asked.

  | `capture` | What happened | What the popup says |
  | --- | --- | --- |
  | `stored` | The page's picture is the stored one now | Preview updated. |
  | `none` | The page declares no picture; any stored one is gone | This page offered no preview picture. |
  | `blocked` | It declares one and the fetch in the page failed; the old one stays | This page's preview picture could not be downloaded. |
  | `refused` | It declares one this vault will not keep, or that could not be stored; the old one stays | This page's preview picture could not be used. |
  | `unread` | The page could not be read — a restricted page, no grant, or a tab that has moved on; nothing written | This page could not be read, so nothing was changed. |
  | `offline` | Drive is the provider and could not be reached, so nothing was injected | Google Drive could not be reached, so nothing was changed. |
  | `off` | This tier keeps no pictures (§14.4) — a popup drawn before the setting changed | Preview pictures are not kept on this computer, so nothing was changed. |

  The icon's sentence (§10.1) follows only when the page was read — `stored`, `none`, `blocked`,
  `refused` — because with nothing read, "This page offered no icon this vault can keep" would be
  the same false sentence about the other half.

  **A refresh of a deleted bookmark is refused** with `ITEM_NOT_FOUND`, before the page is read —
  the answer `OPEN_ITEM` gives one. A tombstone is still in the item map, so it passes for a bookmark
  unless asked; passed, the page was read for an item nobody can see, its picture was sealed into the
  cache under that id while the vault refused the record that would point at it, and the answer
  blamed the page.

  Never automatic, never in the background, never on a timer. (The version this section described —
  the manager opening a window and injecting into it — is not implementable without a host permission
  for the page's origin. Recorded here rather than quietly dropped, so the idea does not come back
  without the permission question coming back with it.)
- **Graceful absence**: an item with `thumb` metadata whose bytes are unavailable (authored on a
  Drive machine, viewed on a Chrome-tier machine, captured on a Chrome-tier machine with local-only
  previews and viewed on any other, evicted from the cache, or — on Drive — not yet the picture the
  record names, §14.6, a first picture Drive has not received, §14.1, or a file there that will not
  open) renders favicon + title
  with a quiet "The preview picture is not on this computer." note. No spinner, no layout shift, no
  error toast. The stored `w`/`h` travel with the `remote` answer precisely so the box keeps its
  shape.

  **The note says where the picture is not, never where it is.** It said "Preview stored in Drive"
  until 2026-12, and that was false on most of the paths above: a local-only preview's record syncs
  through Chrome while its bytes never leave the computer that captured it (§14.4), so neither another
  computer nor this one after eviction has a Drive to point at; and on Drive a refreshed record can
  name a picture Drive does not hold yet, or never will after a push that failed (§14.1), while Drive
  still holds the one before it — and a first picture whose push failed or has not run leaves Drive
  no file for the item at all. That last one answered `none` until 2026-12, and a `none` card says
  nothing of a picture: it showed the page's own words alone — the common case, since a page with an
  `og:image` nearly always publishes an `og:title` and the capture keeps the words whatever becomes
  of the picture — or, on a page with no words, that there was no preview, beside the eye that said
  there was one. A record that names a picture is now answered `remote` when Drive has no file for
  it, and the note appears with the words or without them. So it is when Drive's file will not open —
  damaged, or sealed by another vault: the record still names a picture, and what Drive holds is not
  it, as when it holds the one before. Nothing is cached, so the next view asks again, and capturing
  the page again replaces the file. `none` is left for an item whose record names no picture.
  Telling the `remote` paths apart would take a provenance field in `ThumbMeta` — a vault format
  change for one sentence — so the page shows the one sentence that is true on all of them, whatever
  the provider.

### 14.6 Cache management

`storage.local` thumbnails are capped (default **8 MB** without `unlimitedStorage`; see §5.1) and
evicted least-recently-viewed first — and, with the icons, kept within the room the vault leaves
them, measured by the same pass after every write to either cache (§5.1, *The caches give way to the
vault*). Evicted thumbnails are re-fetched from Drive on demand when
`capabilities.heavyTier` is true; on the Chrome tier eviction is genuinely lossy, which is part of
what the opt-in in §14.4 is asking about. A thumbnail with no LRU entry sorts as never-viewed and
goes first — the only way to have bytes and no entry is a write interrupted between the two.

The favicon cache (§10.1) is swept by the same alarm and on the same rule, one step removed: it
compares the *hosts* of the live items against the stored names rather than the ids, because a host
leaves the vault whenever its last bookmark does and no delete ever mentions it.

`vm.thumbsLru` tracks last-viewed times and is **plaintext**, which is defensible for exactly one
reason: the item ids it holds are already visible beside it, because §5.1 stores each picture under
`vm.thumbs.<itemId>`. It leaks no id that enumerating the area would not, and it holds no title, URL
or host. It is local-only and never pushed to a provider.

**Thumbnails are dropped when the item is really gone, not when it is deleted.** A delete in this
codebase is a *tombstone* with an undo behind it (D20), and taking the picture at that moment would
make the undo lossy on a device that cannot re-fetch it. So the housekeeping alarm sweeps after
`purge()`, comparing the stored ids against the live item set and calling `provider.deleteThumb()`
for the difference. Sweeping by comparison rather than by list is also what catches the orphans a
merge, an import or a rollback leaves behind — none of which passes through the delete path at all.
A remote deletion that fails is swallowed: the alternative is refusing to delete a bookmark because
Drive is unreachable.

The same sweep forgets what `vm.thumbsOnDrive.<itemId>` (§5.1) says Drive holds for every item that
has left the vault — compared against the live item set too, not against the stored ids. A picture
the cap evicted before its item was purged has no bytes here for the sweep to find, and one whose
item went while Drive was out of reach has had its bytes here removed already; nothing else would
ever come back for their entries, which would stay until Drive was disconnected. Their files on
Drive are left as they always were: the sweep deletes on Drive only what it finds stored here.

**The same sweep removes a cached picture no record names.** An item still in the vault can have
no `thumb` record while this cache holds its bytes: another computer cleared the record — a refresh
of a page that no longer offers a picture, or an address edit (below) — and removed its own copy and
Drive's file, but the sync that carries the cleared record here does not reach this cache. Such
bytes are never shown (below), so the sweep removes them, with their LRU entry. This computer's copy
only: nothing on Drive is deleted. A tombstone keeps its record, so the undo behind a delete keeps
its picture. For this the sweep has the engine to itself (`holdSync`, §6.6) and reads the records
once the sync in flight is over: a sync can be writing a record that names these very bytes — the
same picture captured again on the other computer. And it removes nothing if a capture on this
computer started, finished or was still writing since it read the records (*A view that overlaps a
capture*, below): a capture's picture reaches the cache before its record does.

**While *Undo the import* is on offer, the sweeps delete nothing.** A replace import (§11.1) takes out
of the vault whatever its file does not hold, and may bring an item back without the picture its
record named; for up to 24 hours its undo puts all of that back. A sweep in between took the
pictures and icons of the first here and on Drive, and the pictures of the second here, and the undo
brought back bookmarks without them. So while `vm.rollbackMeta` is there both sweeps stand down
whole: the bytes here, their LRU entries, the notes of what Drive holds and Drive's files. `purge()`
still runs. The alarm deletes an expired snapshot before it sweeps, so the firing that ends the
offer is the one that sweeps. A sweep asks for the note after it has read the items, never before: a
replace keeps its snapshot before it changes them, so one that lands in the middle of a run is seen
as well.

That holds back the sweeps of this computer and nothing else. The caps still evict, and a repair or a
save short of room still takes from the caches (§5.1, §5.4.2). What is done to a bookmark after the
import is done: an address edit or a refresh drops or replaces its picture here and on Drive, and a
view of one whose record now names another picture drops the cached one (below), which on the Chrome
tier is the only copy. And **another computer does not know of the offer**. The replace reaches it at
its next sync, with the items the file does not hold simply gone — not tombstones, so there are no
90 days to wait — unless it had edited them since (§6.4, *Purges*); and its own next sweep deletes
the pictures and icons it has cached for them, there and on Drive. An undo after that brings the
bookmarks back on every computer, and their previews only where a cache still holds them: elsewhere
the card says the picture is not on this computer (§14.5) until the page is captured again, as
nothing uploads a cached picture a second time (§14.1). An icon comes back there from Chrome's own
cache, if it has one (§10.1).

**A lock ends a housekeeping run where it is.** The sweeps wait — on `storage.local`, on Drive for
each file they delete, and on a sync in flight — and a lock during a wait takes the keys and the
items they work with. So after every wait, and before the next step, a sweep asks whether the vault
is still open: from the lock on no host is named (§10.1), nothing is compared with the items, and no
picture, icon or note is deleted, here or on Drive. Only a deletion already asked for finishes. The
run stops there without an error, the icon sweep with it, and the alarm's next firing sweeps again.
For that one to find the rest, a sweep deletes an orphan at a time, Drive's file first and the copy
here after it: it deletes on Drive only what it finds stored here, so a run that had dropped every
copy here first and was cut short — by a lock, or by the end of the worker — would leave the files
it had not reached on Drive for good.

**What comes back into the vault while a sweep deletes is kept.** A sweep compares first and deletes
after, an orphan at a time with a round trip or two to Drive for each, and in the run after a
replace's undo has ended that can be hundreds. In that time a merge import or a sync can bring an
item back, and an add can need the very icon that is next: it finds it stored here, so it asks
neither Chrome nor the page for one (§10.1). So a sweep compares again in the tick it issues each
deletion, of Drive's file and of the copy here, and it forgets the notes of what Drive holds after
those, compared again as well. A picture is compared by its item's id. An icon would need every host
keyed again, so the icon sweep asks only whether the items are still the ones it read: any change to
them ends the run there, and the alarm's next firing compares afresh and finds the rest still stored
here. What cannot be taken back is a deletion Drive has already been asked for: the copy here is
kept, and Drive has none until the page is captured again, as nothing uploads a cached picture or
icon a second time (§14.1).

**They are also dropped when the bookmark stops pointing at the page they came from.** Editing a
bookmark's URL in the detail pane clears `thumb` and `og` in the same batch as the edit — one
revision, one thing for the merge to see — and drops the bytes afterwards. A preview is a statement
about a page, not a decoration of a row: keeping it would leave a card describing something the
bookmark no longer opens, and nothing in the manager can dislodge it, because the manager cannot
inject (§14.5). A save that leaves the address as it is stored clears nothing — a retitle or a
note through the same form, which sends the stored address back, is not an address edit, however
the tracking strip would rewrite that address today (§3.5).

**A cached picture is shown only while it is the picture the record names.** The record and the
bytes travel separately — the record inside the vault, the bytes through Drive into each computer's
cache — and nothing kept the two in step: after a refresh or an address edit on one computer, every
other computer that had looked at the old picture went on showing it from its cache, in the new
record's box, for as long as the cache kept it. `ThumbMeta.sha256` (§3.2) is the SHA-256 of exactly
the plaintext the cache holds, so a view compares the two. Cached bytes that do not match are
dropped and fetched again. Fetched bytes that do not match are **not** cached, and the answer is
`remote`: Drive can lag the record — the push comes after the record is written (§14.1), and a
push that failed is swallowed — so the next view asks again rather than settling on the wrong
picture. When two computers refresh the same item at once, the merge keeps the newer capture's
record (§6.4) while Drive keeps whichever upload landed last; where the two differ, the computer whose
picture lost answers `remote` until the page is captured again, where it used to show its own,
slightly older picture of the same page. On the Chrome tier a cached picture the record does not
name is dropped the same way, and the answer is `remote`, as for any picture authored elsewhere.
One hash over at most 40 KB per view, and no new data: every record ever written carries the
digest. Bytes whose record was cleared on another computer are never shown — there is no record to
show them against — and the housekeeping sweep removes them (above).

**A view that overlaps a capture on this computer drops nothing and caches nothing.** A capture
writes the picture first and its record second (§14.1); a view reads the record first and the cache
second, and between the two either can run. A view that read the record before a refresh and the
cache after its write took the new picture for one its record does not name and dropped it — on the
Chrome tier, the only copy there is — and one fetching from Drive put the picture before over it,
which was the only copy when the refresh's push had failed. So a capture counts itself as writing
from before its picture reaches the cache until its record is written, and a view notes where that
count stood in the same step as it reads the record. If any capture started, finished or was still
writing since then, the view drops nothing and caches nothing: it answers from what it read —
`remote` for a cached picture its record does not name, a fetched one its record names without
keeping it — and the next view decides against the record as it is then. The count is in the
worker's memory and covers captures of every item: a view and a capture run in the same worker, so a
worker torn down takes both with it, and a capture writes for milliseconds, so a view that holds
back for another item's capture only leaves its tidying to the next view.

**A picture Drive serves is shown whether or not it can be kept.** Fetched and matching its record,
the bytes are in hand and are the picture; the cache write after them is a convenience for the next
view. So a `storage.local` that refuses it — for room, or for anything else — costs the next view a
round trip, never this one its picture: the answer is `ready` with the bytes, and nothing is kept.
The view's LRU entry is written on the same terms, on a hit as on a miss, and the caches are brought
within their room (§5.1) after the attempt either way, which makes room for the next view's. A
capture is different: its write is the only copy of a picture there is until the push. Refused for
room, it is made once more after the caches are brought within their room (§5.1); refused again, or
for anything else, it fails the capture as before (§14.1).

**A third reason a cached picture leaves this computer: a repair with no room** (§5.4.2). A repair
at unlock that Chrome refuses for room, on the Drive tier, takes once as many cached pictures — and
icons, after them — as it needs to, and tries again. It takes them by this section's rule, least
recently viewed first and a picture with no LRU entry before those, with one thing put ahead of it:
every picture and icon Drive is on record as holding goes before any other. For a picture that is
`vm.thumbsOnDrive.<itemId>` (§5.1) holding the SHA-256 of exactly the sealed bytes this computer has
— written by the Drive provider when Drive accepted an upload of them or served a download of them,
removed before the item's file is deleted on Drive or by the sweep once the item has left the vault,
and dropped with every other entry when the Drive copy is deleted or the connection forgotten. Like
the cap it removes the local copy only, and like the cap it never touches Drive or the item. On the
Chrome tier it takes nothing: eviction there is genuinely lossy, and the repair answers
`VAULT_REPAIR_FAILED` instead. A picture removed this way comes back as an evicted one does: opened,
it is fetched from Drive and cached again, with its LRU entry; with Drive out of reach the card says
the picture is not on this computer (§14.5). One Drive never received — a push that failed (§14.1) —
is lost from this computer, as it is when the cap evicts it, and *Refresh preview* captures it again
from the page.

**A fourth: a save with no room** (§5.1, *The caches give way to the vault*). A save of the vault
that Chrome refuses for room takes its room exactly as a repair does — the same order, just enough
with the same margin, on the Drive tier only — and is made once more; landed, it brings the caches
within their room by this section's rule. What it removes comes back the same way.

---

## 15. Dependencies policy

**Target: zero runtime dependencies in the shipped bundle.** Every runtime dependency is executable
code we ship to users of a security tool, and every one is a supply-chain surface.

Everything we need is in the platform:

| Need | Platform API |
| --- | --- |
| Crypto | WebCrypto (`crypto.subtle`) |
| Compression | `CompressionStream` / `DecompressionStream` |
| Image decode/resize/encode | `createImageBitmap`, `OffscreenCanvas`, `convertToBlob` |
| UUIDs | `crypto.randomUUID()` |
| Deep clone | `structuredClone` |
| UI | `src/ui/dom.ts` (~150 LOC, in-repo) |
| Virtualized list | `src/ui/components/virtual-list.ts` (~120 LOC, in-repo) |

**Static data assets** (not code) that we do ship: the Public Suffix List (§12.1) and the
common-password list (§4.6). Both are generated by a committed script, reviewed as a diff, and never
fetched from a network. The password list is a module the worker bundles; the suffix list is a file
in the package the worker reads at first use, because it is 144 KB and the worker is parsed every
time Chrome wakes it (§12.1).

**Exception process.** Adding a runtime dependency requires: an issue stating what it does and why
the platform cannot; a bundle-size measurement; a look at its own dependency tree (transitive
dependencies count); a note in this section. Dev dependencies (Vite, Vitest, Playwright, ESLint,
TypeScript) are unrestricted — they never reach users.

### 15.1 Vendored source

**Not the same thing as a runtime dependency, and the difference is the supply chain.** A package in
`dependencies` is fetched by a resolver, at a version range, with its own transitive tree, on every
machine that installs — and the code that arrives can differ from the code that was reviewed.
Vendored source is a file in this repository: it is read once, reviewed as a diff, and changes only
when a commit changes it. So D4 holds with the list below non-empty.

The bar for vendoring is the same as for writing: *would we write this, and would ours be better?*

| What | Where | Licence | Size |
| --- | --- | --- | --- |
| `qrcode-generator` 2.0.4, Kazuhiko Arase — `dist/qrcode.mjs` | `src/vendor/qrcode-generator/qrcode.js` | MIT (2009) | 51.9 KB source · 20.6 KB in its own chunk · 7.3 KB gzipped |

**Why it is not written here.** A QR encoder is Galois-field arithmetic over GF(256), the
error-correction block tables from ISO/IEC 18004 Annex, eight mask patterns and a penalty score.
None of that is code worth owning: it is a fixed specification with no product decisions in it, and
the outcome is binary — a symbol either scans or it does not. There is nothing to get subtly right
in a way that is ours.

**Why it is unminified.** So it can be read. A project whose auditability is an argument it makes in
public does not ship somebody else's minified output and call it reviewed. It is also **byte-
identical to the published package**, sha256 in `src/vendor/qrcode-generator/README.md`, so the
review is a one-command diff rather than a reading.

Three consequences worth knowing, because each of them was a build failure first:

- **ESLint's house style is off for `src/vendor/**`** and the invariant bans are not. Reformatting a
  vendored file to our taste would throw away the diff-against-upstream property to satisfy a rule
  about how *we* write loops.
- **The copyright notice does not survive minification**, so the one that ships is
  `public/THIRD-PARTY-NOTICES.txt`, carrying the MIT text and the DENSO WAVE trademark line. MIT
  requires the notice in every copy, and `dist/` is a copy.
- **The file names an absolute URL** — `http://www.w3.org/2000/svg`, in an SVG builder we never
  call. It is an XML namespace, which is a name and not an address, and `build/url-allowlist.json`
  has a separate `constants` key for exactly that distinction: widening `allowed` means the
  extension may talk to one more host, and widening `constants` does not.


---

## 16. Toolbar appearance

Phase 14. The picture on the toolbar button and the tooltip on it are settings; **the extension's
name, its id and its Store listing are not, and cannot be.**

That sentence is the specification. `manifest.name` is `__MSG_extName__`, resolved by Chrome from
the packaged locale at install time, and there is no API that rewrites a manifest field of a running
extension — not `chrome.action`, not `chrome.management`, not anything reachable from a service
worker. So `chrome://extensions`, `chrome://apps`, the extension's own `chrome-extension://` origin
and its Web Store page all read VaultaMark whatever is chosen here, and every word this feature
shows a user has to be true given that. It is called **Toolbar appearance**; it is never called
disguise, camouflage, stealth or hide. THREAT_MODEL §4 records it as what it is.

The reasoning is the same one that refused the `intent://` trick in Phase 15: a feature that leaves
someone believing they are hidden when they are not is worse than no feature, because they will act
on the belief.

### 16.1 What is stored

Two fields in `vm.settings` (§5.1), per-device and deliberately **not** in `SYNCED_SETTING_KEYS`
(§6.7):

| Field | Values |
| --- | --- |
| `toolbarIcon` | `default` · `ribbon` · `folder` · `page` |
| `toolbarTitle` | a tooltip, or the empty string for the manifest's own |

Per-device for the same reason as `sidebarWidth` and `providerId`: it describes a *screen*. One
computer is at a desk in a shared office and another is at home, and that difference is the whole
reason anyone reaches for this — a synced answer would defeat it on the machine that needed it.

`toolbarTitle` is the only free-text field in a file that is stored in the clear, so it is
whitespace-collapsed and capped at `TOOLBAR_TITLE_MAX` (64) on the way in *and* on the way out
(`normalizeToolbarTitle`, `src/vault/types.ts`) — the same both-ways treatment a pane width gets, and
for the same reason: a stored value is only as trustworthy as the last thing that wrote it, and this
one ends up on a `chrome.action.setTitle` call.

### 16.2 The drawings

`scripts/gen-brand-assets.mjs` renders all four through Playwright's Chromium, at every size the
manifest declares (16, 32, 48, 128), committed as PNGs — a build step would make an icon change
because someone's toolchain moved, and a Node image library would be a dependency *and* would
rasterise differently from the browser that displays the result.

They obey the rule the mark already obeyed, in its general form: **interior detail thinner than
about 8 units of 128 is dropped at 16 and 32 rather than rendered as a smear.** That is the
keyhole's slot on `default` and the ruled lines on `page`; `ribbon` and `folder` have no such detail
and are one drawing at every size.

`ribbon` is the mark with the keyhole removed — the shape the extension is recognised by, without
the element that says what is behind it. `folder` and `page` are slate rather than the brand blue,
because a grey utility glyph is the most anonymous thing a Chrome toolbar holds.

### 16.3 Applying it

`src/background/appearance.ts`, from the service worker, through `chrome.action.setIcon` and
`chrome.action.setTitle`. Two call sites:

1. **`session.updateSettings`**, immediately — the toolbar is outside any window the settings page
   could repaint, and a worker does not receive its own `SETTINGS_CHANGED` broadcast, so a version
   that listened for one would look right and change nothing.
2. **The worker's top-level evaluation**, deferred by `APPEARANCE_DELAY_MS` (250 ms). Chrome keeps a
   runtime action icon for the browser session, and "the browser session" ends at a browser restart,
   an extension reload and an update — three events after which a chosen icon silently reverts to
   the manifest's. Re-applying on every wake costs one `storage.local` read and one idempotent call.

Deferred rather than awaited for the reason `scheduleProbe` is: the cold-start budget is measured to
the **first handled message** (§7.2), and a storage read plus two `chrome.action` calls in front of
it would be spending that budget on a picture.

The empty `toolbarTitle` is restored as `chrome.i18n.getMessage('actionTitle')` — the same string out
of the same `_locales` file the manifest names — not as a copy kept in the module, and not as
`setTitle('')`, which would leave the button with no tooltip at all.

**One refusal stands in for the chosen tooltip.** An address too long to save, refused from the
keyboard shortcut or the context menu, has no page to say why on (§3.5), so while its `!` shows
(`background/badge.ts`) the tooltip is `errorUrlTooLong`. No other badge has a sentence of its own.
The sentence is *held* in `appearance.ts` rather than written over the title, and both call sites
above put a held sentence on the button in place of the chosen tooltip: the wake's deferred apply
lands 250 ms into a cold start, and a refusal from a cold worker is usually quicker than that. The
sentence goes up after its glyph and comes down before it — the badge's timer, `clearBadge` at
browser start and a later badge of another kind all put the chosen tooltip back first, through the
same apply, so never as a stale copy or as `''` — and a teardown in between can leave a `!` without
its sentence, never the sentence without its `!`. Badge changes run one at a time, so a refusal that
lands while the badge is clearing cannot split the two either. The hold is module state and dies
with the worker, which is the same safe direction: the next wake re-applies the chosen tooltip, and
only the glyph can be left behind. Chrome keeps the title across a teardown, though, so a new worker
cannot know whether the last one left the sentence up: until this worker has put a title on the
button, a badge of another kind and `clearBadge` put the chosen tooltip back themselves rather than
leaving it to the wake's apply — which the gesture that woke the worker usually beats.

---

## 17. QR code for one address

Phase 15. **A QR code is a deliberate export of exactly one bookmark's URL, drawn on demand, and it
promises nothing about the device that reads it.** Those three clauses are the whole specification.

**The problem it replaces.** Getting a vaulted address onto a phone means retyping a URL nobody
retypes correctly, or mailing it to yourself — which takes the address out of the vault and leaves
it in an inbox, in a sent folder and on a mail server, for good.

### 17.1 What goes in it

The URL. Nothing else. A title and a note would push the symbol several versions higher and produce
a chessboard whose modules are too small for a camera at arm's length; a QR code that does not scan
is not a smaller feature than one that does.

Encoding is **byte mode over UTF-8**, so an internationalised host or a non-ASCII path survives. The
vendored encoder's byte mode takes the low byte of every character, so `src/ui/qr.ts` hands it the
UTF-8 bytes one per character (`toBinaryString`) rather than vendoring upstream's second file for
the purpose — `TextEncoder` is in the platform and is right about surrogate pairs.

Error correction is **level L (7 %)**, which is a choice and not a default. Error correction buys
tolerance of *damage*: creases, ink spread, a coffee ring. This symbol lives on a clean, self-lit
screen for a few seconds and is never printed. What a higher level would cost is real — a version or
two, and every version makes each module smaller inside a dialog of fixed width, which is what
actually decides whether a camera resolves it.

The **quiet zone is four modules** and is painted by us, into the canvas, rather than left to CSS. A
symbol with nothing around it is the commonest reason a phone sees no code at all. The symbol is
black on white **whatever `data-theme` says**: QR has a stated polarity, some readers cope with an
inverted one, and "some" is not a thing to hand a user who is holding up a phone.

### 17.2 When it is drawn

**Only when asked.** *Show QR code* sits beside *Open in incognito* in the manager's detail pane and
opens a dialog. A QR drawn into the pane as soon as a bookmark was selected would be that
bookmark's address on screen, in machine-readable form, for anyone who glanced at the monitor —
which is the case this product exists for. It is reachable only with the vault unlocked, because the
pane it lives on is not built otherwise.

**And it does not outlive the unlock.** The dialog is not in the pane: `showModal()` puts it in the
top layer, beside `#vm-root`, so the repaint a page does on `SESSION_LOCKED` never reached it and
the code stayed up — scannable — over "The vault is locked" until somebody pressed Close. Every page
that hears the lock now calls `closeDialogs()` (`src/ui/dialog.ts`), which takes each open dialog
down as a back-out: the manager page for whichever screen it is showing, the popup before it
repaints. That covers every lock reason, panic included, and every dialog rather than this one —
the move dialog's folder list and a confirmation naming its bookmark were the same leak. A panic
lock closes the page as well (§7.4), and the dialogs still go first, on the broadcast, rather than
waiting for the worker to reach the tab.
A back-out, not an answer, so no caller acts on a lock as if a button had been pressed; the one
question whose back-out *is* an answer, the preview-picture offer (§14.4), asks through
`offerDialog()` and hears a lock as no answer at all.

### 17.3 What it does not promise

**Nothing about what the phone does next**, and the copy under the code says so in as many words:
the scanned address opens in an ordinary tab and lands in that phone's history.

That is a limit, not an omission. Measured 2026-08-19: Chrome for Android has no scanner inside a
private tab (Lens is disabled there); iOS has no URL scheme for private browsing; and an
`intent://` URL carrying `EXTRA_OPEN_NEW_INCOGNITO_TAB` is undocumented, scanner-dependent, and
fails **silently into an ordinary tab** when it is not honoured. A feature that silently degrades
from private to not-private leaves someone believing they are private when they are not, and acting
on it. That is worse than promising nothing — the same reasoning that renamed B2 (§16, THREAT_MODEL
§4.7).

### 17.4 Where the encoder lives

`src/ui/qr.ts` reaches it with `import('../vendor/qrcode-generator/qrcode.js')` — a **relative
string literal**, the one dynamic-import shape `scripts/verify-no-remote-code.mjs` permits, and the
one Rolldown resolves at build time into a chunk of the package. So 20 KB of Galois-field arithmetic
is in neither the service worker's cold-start graph nor the manager's first paint, and is read from
disk the first time somebody opens the dialog.

That is asserted against the real `dist/`, not assumed: `scripts/check-budgets.mjs` finds the
encoder by a string it throws, works out which scripts a document or the manifest loads eagerly, and
fails the build if any of them carries it.

---

## 18. Localisation

Phase 18. Two locales ship — `en` and `pl` — and everything below exists because a second one
arrived, not because the first one needed it.

### 18.1 The shape of the message file

`chrome.i18n`, `public/_locales/<tag>/messages.json`, `default_locale: "en"`. **INV-10 has kept
every user-facing string in that file since Phase 12**, and `scripts/verify-strings.mjs` is what
keeps it there: an AST walk over `src/` that reports a key `msg()` names and the file lacks, a key
the file has and nothing names, and prose that reached the document without going through `msg`.

Two rules the file follows, and the second one changed in Phase 18:

- **Whole sentences, never a stem plus a suffix.** A sentence assembled at runtime out of fragments
  is one no translator can reorder, and word order is the first thing a language moves.
- **One count per sentence.** Two counts in one sentence means enumerating the combinations, which
  is six keys in English and sixteen in Polish and a different number in the next language. Where a
  sentence carried two — the import preview's "412 bookmarks in 19 folders", the native import's
  three totals — it is now two or three sentences with one count each. That is the only split that
  costs a translator nothing: each half is a whole sentence they can reorder inside.

### 18.2 Plurals: `Intl.PluralRules`, not key pairs

`chrome.i18n` has **no plural support whatsoever** — no ICU MessageFormat, no `plural` argument, no
`select`. It substitutes and stops.

Through Phase 17 that was survivable because English has two forms and a pair of keys expresses
both. **Polish has three that matter here** — 1 zakładka, 2 zakładki, 5 zakładek, with 22 taking the
second and 12 the third — so the pair is not a translation problem but a shape the file has to stop
having: hand it to a translator and there is nowhere for them to put the third form.

`src/ui/plural.ts` turns a count into a key suffix through `Intl.PluralRules`, which is in the
browser (Chrome 63, well under the floor of 116) and so leaves D4 — zero runtime dependencies —
intact:

```
plural('listCountBookmarks', 5)  →  msg('listCountBookmarks_many')   // pl
                                 →  msg('listCountBookmarks_other')  // en
```

A counted sentence is a family of keys, `_one` / `_few` / `_many` / `_other`. Which members a
locale has is that language's business and is never listed anywhere: `verify-strings.mjs` asks
`Intl.PluralRules` for the categories of each shipped locale and requires exactly those, so a new
language adds no rule.

**The locale the rules are asked about is not `chrome.i18n.getUILanguage()`.** It is the UI language
resolved against `SHIPPED_LOCALES`, mirroring Chrome's own resolution — exact tag, then the base
tag, then `default_locale`. A Russian-language browser, for which Chrome renders our English,
would otherwise ask `Intl.PluralRules('ru')` about 21, be told `one`, and print the English
"1 bookmark" over a list of twenty-one.

A category whose key is absent falls back to `_other` rather than rendering empty — see §18.3.

### 18.3 What a missing key does — measured, not assumed

**Chrome falls back to `default_locale` per message, not per file.** Measured 2026-08-21 in
Chromium against the real build, with a `pl` locale holding exactly one key: the translated key came
back in Polish, a key that file lacked came back in English, and a key no locale has came back as
the empty string. `test/e2e/locale-fallback.spec.ts` is that measurement, kept.

The consequence is a policy: **an unfinished translation renders as a partly English interface**,
which is imperfect, obvious, and reportable by whoever is reading it — so a partial outside
contribution is mergeable and can be finished later. Under the other reading it would have rendered
as blank labels, including the sentence saying a forgotten password cannot be recovered, and a blank
label is invisible to exactly the person who could report it.

It does not make the parity check optional. `verify-strings.mjs` fails on a key any shipped locale
is missing, on a key it has that `en` does not, and on a plural family missing a form that
language needs. Confirmed by deliberately breaking each of the three.

### 18.4 There is no in-app language picker, and there will not be one

This is the question an issue will ask, so the answer is here first.

`chrome.i18n` takes its language from **the browser's UI language** and offers no supported
override. There is no API to set it, and `chrome.i18n.getMessage` reads whichever `_locales`
directory Chrome picked when the extension loaded.

Building a picker therefore means abandoning `chrome.i18n` for a private message loader: read the
JSON ourselves, resolve substitutions ourselves, keep the chosen tag in `storage.local`, re-render
every open document when it changes. That is a real amount of code for a real loss — and it does not
even deliver the feature, because **the manifest's own strings would still follow the browser**.
`name` and `description` are resolved by Chrome, not by us, so `chrome://extensions`, the Web Store
listing and the toolbar tooltip would stay in the browser's language while the popup was in another.
A language picker that changes some of the product's words is worse than none: it looks broken in a
way that reads as a bug rather than a limitation.

Someone who wants VaultaMark in another language changes Chrome's language, which changes the whole
browser to match — which is, in almost every case, what they actually wanted.

### 18.5 Fitting a longer language

Chrome clamps a popup at 800 × 600 and will not scroll it beyond that. The popup's settings screen
holds its two bottom lines — the way through to the manager's settings, and the version number —
**by construction rather than by slack**: the sections scroll in a box of their own and take the
room the heading and those two lines leave. That box reserves its scrollbar gutter, so a scrollbar
appearing cannot narrow the column and rewrap the text above it, which is the cascade that made this
a Phase-18 item at all.

`test/e2e/locale-fit.spec.ts` measures it in a real Chromium in `en`, in `pl`, and in synthetic
locales 40 % and 200 % longer than English. The 200 % case fails against the pre-Phase-18 screen,
which is why the others are worth believing. The Polish run carries the axe pass as well: an
accessible name is a translated string like any other.

### 18.6 Each document says which language it is in

Both HTML files ship `<html lang="en">`, and Chrome leaves it alone: with the browser in Polish the
extension renders `_locales/pl` under a root that still says `en`, and nothing else in the tree
carries a `lang`. A screen reader then reads Polish with English rules (WCAG 3.1.1). So each
document's entry script — `popup.ts`, `manager.ts` — sets `document.documentElement.lang` to the
locale §18.2 resolves, before it draws anything. That is the catalogue Chrome is rendering, not the
browser's language: a German browser is reading our English, and a root that said `de` over it would
be the same defect the other way round. The `en` in the HTML stays as what a document says before
its script has run.

axe does not catch this. `html-has-lang` and `html-lang-valid` ask only whether a `lang` is there
and well-formed, so the Polish axe pass was green over a root that said `en`.
`test/e2e/locale-fit.spec.ts` reads the attribute itself, on the popup and the manager in Polish;
`test/unit/ui/document-language.test.ts` covers both entry scripts in browsers whose language we do
not ship, which Chrome renders in English.

---

## 19. The quick menu's folders

Added after 1.2.3, at the maintainer's request and from a choice between three mock-ups. **The popup
has two lists behind two tabs, and one filter over both.**

- **Recent** is the list the popup always had: every bookmark, newest first (`LIST_ITEMS`). It stays
  the default, so someone who keeps no folders meets no new step.
- **Folders** walks the manager's tree one folder at a time (`BROWSE_FOLDER`): subfolders first, then
  bookmarks, in the manager's sort order (`sortBy`, read by the worker — the popup has no sort
  control, and the same folder in two orders reads as two folders). Breadcrumbs above the list, with
  a way up. The popup *browses*; renaming, moving and deleting folders stay in the manager. A path
  deeper than four crumbs folds its middle into "…" — the top, the parent and the folder on screen
  stay, and the folded names are the "…"'s tooltip and its screen-reader text. Moving to another
  folder or tab starts the list at its top.

### 19.1 What is remembered, and where

| | Where | How long | Why there |
| --- | --- | --- | --- |
| Which tab | `vm.settings.popupView` (§5.1) | until changed | A habit. A tab that reset at every lock would be a click on every unlock. Per device, like the column widths (§6.7). |
| Which folder | `vm.popupFolder` in `storage.session` (§5.5) | until the vault locks | A place in the vault. `lock()`'s `clear()` takes it with the key, so a locked vault keeps no trace of where anyone was looking. |

The folder is written by the worker, never by the popup, and under the same guard as every write of
the session record (§7): the lock generation is read before the vault, and checked again in the
write's own tick, so a `BROWSE_FOLDER` that was answered across a lock cannot put the id back into an
area whose emptiness is INV-7. `BROWSE_FOLDER` with no id means "the remembered one". A folder that
is no longer a live folder — deleted in the manager or by a sync since the popup drew it, or an id
that was never a folder — is answered with the top level rather than an error: the popup asked for
somewhere to look, and the top level always is somewhere.

Choosing a tab writes a setting, and a setting change is broadcast to every open page — this popup
included — as `SETTINGS_CHANGED`. The popup shell repaints for that broadcast, which would throw away
the filter being typed into and the undo toast to draw the tab the screen had just switched to, so
the shell lets through a broadcast that differs from what it drew **only** in `popupView`.

A setting change also rewrites the session record (§7.3). With the blur lock on, that rewrite keeps
the window the session is bound to and re-asks Chrome which window is in front **only when the lock
is being switched on** — otherwise a tab clicked in the popup, or any other setting changed from a
second window, would hand the session to whichever window that was.

### 19.2 The filter searches the whole vault

Whichever tab is showing. The alternative — a search scoped to the folder on screen, as the
manager's is — was offered and declined: in a 26-rem popup, "I know it is in here somewhere" is the
common case and "somewhere in this folder" the rare one. So a result has to say where it is:
`LIST_ITEMS` rows carry the titles of the folders above them (`ItemSummary.folder`), drawn after the
address as `· 📁 Work › Projects`, and read to a screen reader as "in folder Work › Projects". The
walk is memoised per folder, not per row — the list is unbounded and most of a vault sits in a
handful of folders.

The answer also carries the query's folded terms (`ItemsResponse.terms`), and the popup marks them in
the titles with the manager's own `highlight()` (`ui/highlight.ts`), so a search reads the same in
both places.

### 19.3 "Add this page" saves into the folder on screen

**Only on the Folders tab**, and only into the folder its breadcrumbs name. On Recent, and from the
shortcut and the context menu, a page is saved at the top level as before. The button's tooltip
names the folder, and so does the notice after the save. A folder that went away while the popup was
open fails the add (`ITEM_NOT_FOUND` / `INVALID_MUTATION`) instead of saving somewhere else — a
bookmark saved anywhere but where the user pointed is one they will not find — and the list falls
back to the top level. The popup forgets the folder rather than asking for it again by id: with a
search in the filter the list would otherwise go straight to the results, and the breadcrumbs — and
the next add — would go on naming the folder that had just been reported gone.

### 19.4 Keyboard

The tabs are a WAI-ARIA tab list with automatic activation (← → Home End, unmodified only). Enter on
a folder goes in with the keyboard on its first row; Alt+← goes up from anywhere on the screen, onto
the folder that was left — except from a filter with text in it, where Option+← is macOS's "back one
word"; Backspace in an empty filter goes up and leaves the keyboard in the filter — but not on a held
key, which would otherwise keep climbing after clearing a long search. A move made with the mouse
puts focus on the panel rather than a row, because a focused row is drawn highlighted and after a
click that reads as the pointer resting somewhere it is not; going up by mouse scrolls the folder
that was left into view instead.

---

*See also: [PLAN.md](../PLAN.md) · [RELEASE.md](RELEASE.md)*
