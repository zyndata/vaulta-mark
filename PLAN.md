# VaultaMark — Implementation Plan

> **Product:** VaultaMark — a privacy-first Chrome (MV3) extension that keeps bookmarks in an
> encrypted vault, entirely outside `chrome.bookmarks`, so vaulted URLs never surface in the
> omnibox. Unlocked with a master password, optionally synced through the user's **own Google
> Drive**, and always opened in an incognito window.
>
> **Repository:** <https://github.com/zyndata/vaulta-mark> · **Org:** zyndata · **Package:** `vaulta-mark`

**Status:** planning complete, implementation not started.
**This file is authoritative.** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) holds the deep technical
specs (crypto, vault format, sync/merge algorithm, threat model);
[docs/RELEASE.md](docs/RELEASE.md) holds the branching/CI/CD/Chrome-Web-Store runbook.

---

## 0. How to execute a phase in a fresh conversation

Each phase below is written to be executed by a *fresh* Claude conversation that has **no memory of
the planning session** — only this repository and the phase's own section.

**Paste this into the new conversation:**

```
Implement Phase <N> from PLAN.md.

Read, in this order:
  1. PLAN.md  — sections 1–8 (context), then the "Phase <N>" section in full
  2. docs/ARCHITECTURE.md — the sections that Phase <N> lists under "Specs to read"
  3. The existing repository state (previous phases are already merged into `dev`)

Rules:
  - Do only what Phase <N> scopes. Do not start later phases.
  - Work on `dev` with direct commits, one commit per logical unit. Never commit to `main`.
  - Write the tests named in the phase; all of them must pass before you call it done.
  - The phase is done only when every item in its "Definition of done" is true.
  - `npm run verify` (lint + type-check + test + build + invariant scan) must be green.
  - Update CHANGELOG.md under `## [Unreleased]`.
  - When done: push `dev`, confirm CI is green, then tag `phase-<N>-done` and push the tag.
```

**Rules that apply to every phase (the fresh conversation must honour these):**

| Rule | Detail |
| --- | --- |
| No remote code, ever | See [§4 Hard invariants](#4-hard-invariants). Every dependency is bundled by Vite. |
| No new runtime network calls | Only `https://www.googleapis.com/*` + Google OAuth, only when Drive sync is on. |
| No `chrome.bookmarks` for vault items | Only for *importing* native bookmarks (Phase 8), never for storage. |
| Strict TS | `strict: true`, `noUncheckedIndexedAccess: true`. No `any` without an inline justification comment. |
| Crypto changes are spec-first | If a phase changes crypto or the vault format, update `docs/ARCHITECTURE.md` **and** bump `SCHEMA_VERSION` with a migration. |
| Conventional Commits | `feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`, `ci:`. |
| Every phase ends green | `dev` is always installable, testable, and non-broken. |
| Dependency advisories | Run `npm audit` at the end of the phase. Patch and minor security bumps can be merged any time. **Never merge a Dependabot PR that bumps a major** — majors are batched into Phase 12 and several of them contradict a settled decision (§2.1 D2, D5, D6). See [R11](#risks). |

---

## 1. Goals & non-goals

### Goals

1. Bookmarks that **cannot leak through the omnibox**, because Chrome never learns they are bookmarks.
2. **Zero-knowledge at rest**: every title, URL, folder name, tag, note and thumbnail is encrypted
   with a key derived from a master password that is never stored or transmitted.
3. **Zero-config sync** out of the box (`chrome.storage.sync`), with an **optional upgrade to the
   user's own Google Drive** for bigger vaults and thumbnails.
4. **Incognito-only opening**, with a guided flow when the required permission is missing.
5. **Reviewable and publishable**: minimal permissions, all code in the package, MV3-clean.
6. **Auditable, and buildable as open source**: GPLv3, documented crypto, reproducible build,
   CI-enforced invariants. The repository is public (D36) — the code was written from the first
   commit to survive publication, and now has.

### Non-goals (explicitly out of scope for 1.0)

- Any first-party server, account system, telemetry, analytics, or crash reporting.
- Password recovery, key escrow, or account recovery of any kind.
- Firefox / Safari / Edge-specific ports (the code should not gratuitously block them, but no port is planned).
- Sharing vaults between users, multi-user vaults, or team features.
- Full-page archiving, screenshots, or read-later article extraction.
- Protecting against a compromised OS, a keylogger, or a malicious extension with debugger access
  (see [§7 Threat model](#7-threat-model-summary)).

---

## 2. Assumptions & Decisions

Every choice made on the user's behalf. Each is overridable — flag it before Phase 1 if you disagree.

### 2.1 Stack

| # | Decision | Reasoning |
| --- | --- | --- |
| D1 | **TypeScript 5.x, strict** | Non-negotiable for a crypto/sync codebase. |
| D2 | **Vite 8 + a small in-repo MV3 plugin**, *not* `@crxjs/vite-plugin` | `@crxjs/vite-plugin` v2 is still beta and has had maintenance gaps; a build tool going stale would block Store releases. Our needs are modest (multi-entry build, manifest emit, static asset copy, content-script IIFE bundle). We ship ~80 lines in `build/mv3-plugin.ts` that we own and can audit, plus a `scripts/dev-reload.mjs` watcher. **Deviation from the suggested stack — justified here.** *Was Vite 5 through Phase 11; taken to 8 in Phase 12 (§9) as one deliberate step with D5 and D6.* Vite 8 bundles with **Rolldown**, not Rollup, and three things followed: it ships no `esbuild`, so the minifier is `'oxc'`; it **ignores assignment to `bundle` in `generateBundle`** (honouring the delete), which is why the HTML flattening re-emits with `this.emitFile`; and it loads `vite.config.ts` through Node's own type stripping, so the config and the `build/` modules it reaches spell out `.ts` extensions and the `package.json` import attribute. |
| D3 | **Vanilla TS UI, no framework** | As requested. A tiny reactive helper (`src/ui/dom.ts`, ~150 LOC: `h()`, signal-ish store, list diffing) is written in-repo instead of pulling a runtime dependency. Keeps the popup under a 1-frame paint budget and keeps the reviewer's diff small. |
| D4 | **Zero runtime npm dependencies** in the shipped bundle (target) | Everything we need exists in the platform: WebCrypto, `CompressionStream`, `OffscreenCanvas`, `createImageBitmap`, `structuredClone`. Every added runtime dep is supply-chain risk in a security tool. Dev dependencies are unrestricted. Exception process: any proposed runtime dep needs a note in `docs/ARCHITECTURE.md` §Dependencies. **Vendored source is a separate thing and is allowed**: a file in this tree, reviewed as a diff and changed only by a commit, cannot be substituted by a resolver — see ARCHITECTURE §15.1, which lists what is vendored and why. |
| D5 | **Vitest 4** (unit/integration) + **Playwright** with a persistent-context Chromium extension harness (E2E) | As suggested. `@vitest/coverage-v8`, `fake-indexeddb` not needed; a hand-written `chrome.*` mock lives in `test/mocks/chrome.ts`. *Was Vitest 3 through Phase 11.* Two removals to know about: `coverage.all` is gone because everything matched by `coverage.include` is now reported whether or not a test imported it — which is what the flag used to buy — and a mock implementation is no longer silently made `new`-able, so a constructor must be mocked with a `function` or a `class`. |
| D6 | **ESLint 10 flat config + Prettier + `tsc --noEmit`** | Standard. Plus custom ESLint rules banning `eval`, `new Function`, `chrome.bookmarks` outside the import module, and remote URLs. *Was ESLint 9 through Phase 11.* |
| D7 | **npm** (not pnpm/yarn) | Widest CI/action support, lockfile v3, no corepack friction for contributors. |
| D8 | **Node 24 LTS** in CI, `.nvmrc` pinned to `24` | Node 20 reached end-of-life in **April 2026** — no further security patches. Pinning a dead runtime in a security-focused project is indefensible, however convenient. Node 24 is Active LTS until October 2026 and supported through April 2028, and satisfies Vite 8. CI reads the version from `.nvmrc` (`node-version-file`), so bumping the runtime is a one-line change in one file. |

### 2.2 Crypto

| # | Decision | Reasoning |
| --- | --- | --- |
| D9 | **PBKDF2-HMAC-SHA256, 600,000 iterations**, not Argon2id | Argon2id would need a WASM library, and MV3 WASM requires relaxing CSP with `'wasm-unsafe-eval'` — a strictly worse posture and a worse Store review story, for a threat model where the attacker is not a well-funded offline cracker. 600k SHA-256 iterations is the OWASP 2023+ floor and runs in ~350–700 ms on target hardware. **Revisit post-1.0** (backlog B7) if a vetted, small, audited Argon2id build appears; the KDF is already versioned in the vault header so migration is a param change, not a format break. |
| D10 | **Two-level key hierarchy**: password → `KEK` (PBKDF2) → unwraps a random 256-bit `DEK` (AES-GCM) → per-purpose subkeys via HKDF-SHA256 | Password change re-wraps one 32-byte key instead of re-encrypting the whole vault. Thumbnail keys and the bucket-integrity HMAC key are HKDF-separated from the DEK so no key is used for two purposes. |
| D11 | **AES-256-GCM**, 96-bit random IV per encryption, 128-bit tag, versioned AAD | WebCrypto-native, authenticated. AAD binds ciphertext to `{schemaVersion, purpose, bucketId}` so a bucket cannot be replayed into another slot. |
| D12 | **No password verifier blob.** Wrong password = `DEK` unwrap fails the GCM tag check. | One less oracle, one less thing to store. |
| D13 | **Plaintext is gzip-compressed (`CompressionStream`) then padded to a 256-byte boundary before encryption** | Compression roughly triples the practical `storage.sync` capacity; padding blunts the "how many bookmarks / how long is that URL" size side-channel. |
| D14 | **Unlocked `DEK` lives in `chrome.storage.session`** (memory-only, cleared on browser exit, not on disk, not reachable from content scripts) with an `unlockedUntil` stamp | MV3 service workers are killed after ~30 s idle; holding the key only in SW memory would force a password prompt every few minutes. `storage.session` is the platform-sanctioned answer. Tradeoff documented in the threat model and surfaced in Settings ("Keep vault unlocked across background restarts"). Setting **"Require password after every browser restart"** is on by default and is free — `storage.session` clears anyway. |

### 2.3 Storage & sync

| # | Decision | Reasoning |
| --- | --- | --- |
| D15 | **Bucketed sync layout**: items are sharded into `B` buckets by `SHA-256(itemId) % B` (B starts at 16), each bucket independently compressed+encrypted and written to one or more `chrome.storage.sync` items | A single blob would mean every edit rewrites every chunk (random IV ⇒ all ciphertext changes), burning the 120-writes/minute quota. Bucketing means one edit rewrites one bucket. |
| D16 | **Documented ceiling: ~600 bookmarks comfortable, ~1,000 hard** on `chrome.storage.sync` | Derived in [ARCHITECTURE §5.3](docs/ARCHITECTURE.md#53-capacity-math). Warn at 70 % of quota with a "connect Drive" CTA, and again at 95 % — a warning, not a block: adds go on, and a push that no longer fits is refused before it writes anything, with the sync status saying Chrome sync is full. |
| D17 | **`storage.local` is the working copy; `storage.sync` is the transport.** The app reads/writes `storage.local` and a debounced replicator pushes to the active provider | Keeps UI latency off the sync path and gives us a stable local snapshot for merges. |
| D18 | **3-way merge with a persisted merge base** (`vm.base`, encrypted, in `storage.local`) | True 3-way merge is impossible without a base. Per-item `updatedAt` + per-item `rev` + vault-level monotonic `rev` + `lastSyncedRev` makes resolution deterministic and provider-agnostic. |
| D19 | **Auto-merge rules**: disjoint field edits merge silently; `tags` merge as a set union with tombstoned removals; **same field diverged on both sides ⇒ conflict UI**, never a silent overwrite | Matches the requirement. Set-union tag merge is a deliberate, documented bias toward not losing data. |
| D20 | **Deletes are tombstones** (`deleted: true, deletedAt`), purged after 90 days | Without tombstones, a delete on device A is undone by a stale device B. |
| D21 | **Drive scope: `drive.file` only** | Full `drive`/`drive.readonly` are Restricted scopes requiring an annual CASA Tier-2 security assessment (real money, real calendar time) plus a much heavier OAuth verification. `drive.file` is the one Drive scope in the **non-sensitive** tier, which is exempt from OAuth app verification altogether, and the app can only touch files it created — which is also a genuinely better privacy story. Cost: we cannot adopt a vault file the user moved/recreated by hand outside our flow; recovery path is Import (Phase 8). |
| D22 | **Drive auth via `chrome.identity.getAuthToken`**, with `launchWebAuthFlow` as a documented fallback | `getAuthToken` is one call and needs no client secret in the package. It requires a Chrome profile signed into Google; profiles that are not get the `launchWebAuthFlow` path (PKCE, no secret). |
| D23 | **Drive freshness check is metadata-only**: `GET /files/{id}?fields=modifiedTime,version,md5Checksum,appProperties` with `appProperties.vmRev` as the authoritative revision | Costs ~1 KB and no decryption; full download only when `vmRev`/`md5Checksum` differs from local. |
| D24 | **Thumbnails are one Drive file per item** (`t_<itemId>.vmt`), not one archive | Lets a device fetch only the previews it is about to render, and makes deletes cheap. |

### 2.4 Permissions & privacy

| # | Decision | Reasoning |
| --- | --- | --- |
| D25 | **Required permissions: `storage`, `activeTab`, `scripting`, `contextMenus`, `alarms`, `favicon`.** No host permissions at install time. | `activeTab` is granted by *all four* of our entry points (toolbar click, context-menu click, keyboard command, popup action), so OG capture never needs `<all_urls>`. This is the single biggest Store-review win available to us. |
| D26 | **Optional permissions, requested in-context at first use:** `identity` + `https://www.googleapis.com/*` (Drive), `history` (history cleanup / quick-close), `bookmarks` (native import), `idle` (lock-on-idle) | Nobody should have to grant history access to use a bookmark manager. |
| D27 | **OG image bytes are fetched *by the content script*, in the page's own context, at add-time only** | The page's origin already served the user that image; no *new* party learns anything, and it uses the page's HTTP cache. This preserves the hard invariant that the *extension* makes no third-party requests. If the page's CSP/CORS blocks it, there is simply no thumbnail. An opt-in setting (**off by default**) allows an extension-origin fetch for users who prefer coverage over strictness. |
| D28 | **Favicons via `chrome-extension://<id>/_favicon/?pageUrl=…` + the `favicon` permission** | Local cache lookup, zero network. Documented caveat: a site never visited in this profile shows the generic globe. |
| D29 | **`"incognito": "spanning"`** | The service worker (and thus the unlocked session) is shared with incognito windows, which is what makes "open in incognito" work at all. `split` would need a second, separately-unlocked instance. |
| D30 | **No telemetry, no analytics, no error reporting, no update pings.** CI-enforced. | Non-negotiable for the product's premise. |

### 2.5 Project & process

| # | Decision | Reasoning |
| --- | --- | --- |
| D31 | **License: GPL-3.0-only** | (a) A security tool's users benefit from forks staying auditable; GPL prevents a closed, subtly-backdoored repackage of this exact code. (b) The prior art in this niche is largely GPLv3, so we can read it without contamination worry. (c) GPLv3 is fully compatible with Chrome Web Store distribution (the Store's Developer Agreement does not require sublicensing rights that GPLv3 withholds). **Cost:** no proprietary reuse of our modules, which is a non-goal anyway. **Override note:** if you want maximum adoption of the crypto/sync modules as a library, say so and I will switch to Apache-2.0 (which also grants an explicit patent licence). Default stands at GPL-3.0-only. |
| D32 | **Branching: all development on `dev`; `main` is release-only** | Solo repository, so **no PR requirement and no approval gates** — they add ceremony without adding a reviewer. Phases commit directly to `dev` and are marked complete with a `phase-N-done` tag, which gives clean revert/bisect points without PR overhead. `main` receives a `--no-ff` merge from `dev` only at a release; an annotated `vX.Y.Z` tag on `main` triggers the release workflow. Short-lived `feat/*` branches stay available for risky work (Phase 7 uses one) and PRs remain available for outside contributors once the repo is public. |
| D33 | **Coverage gates: 90 % lines / 85 % branches on `src/crypto/**`, `src/vault/**`, `src/sync/**`; 70 % lines global** | Pragmatic: near-total on the parts where a bug loses user data, moderate on UI glue. |
| D34 | **Store upload is gated behind `workflow_dispatch` input `publish: true`** | A tag push builds and creates a GitHub Release with the zip attached, but never publishes to the Store by itself. |
| D35 | **Versioning: SemVer**, `manifest.json` version generated from `package.json` at build time | Chrome versions must be `1.2.3` numeric-only; pre-release tags (`1.2.0-rc.1`) map to `1.2.0.1` via a documented rule in `build/version.ts`. |
| D36 | **Repository visibility: public, single maintainer.** Decided 2026-08-15; private from the first commit until then. | Licensing and publishing are different things, and for this product the gap between them was a real cost: GPL-3.0-only (D31) governs the terms under which the code is distributed, but a security tool nobody can read is one whose claims cannot be checked, which `SECURITY.md` said in as many words while the repository was private. Publishing settles that, and unblocks four GitHub features the docs had to work around — private vulnerability reporting, CodeQL upload, secret-scanning push protection, and GitHub Pages, which is where the Store's privacy-policy URL now comes from ([docs/RELEASE.md](docs/RELEASE.md) §8). Branch protection, which the Free plan refused outright on a private repository (measured 2026-08-14), becomes available with it and is applied — see [docs/BRANCH_PROTECTION.md](docs/BRANCH_PROTECTION.md). **Public is not the same as shared.** There is one maintainer, so D32 stands unchanged: no pull-request requirement, no approval gate, direct commits to `dev`. Issues, Discussions and pull requests are open; a pull request is judged on its merits, and none is solicited by a roadmap. **What was true while it was private stays true:** §8.1 is not relaxed by publication but *settled* by it — the history is readable in full now, so the rule about what may never enter it no longer has an undo. |
| D37 | **Page-declared favicon bytes are fetched by the content script, in the page’s own context, inside the existing add-time OG injection.** Decided 2026-08-22 (Phase 19); `tab.favIconUrl` is a hint and the page’s own `<link rel="icon">` set is the list, corrected 2026-08-23. | This is D27 applied to a second kind of image, and it needs saying separately because *what this extension injects into a page, and when* is the product’s central claim. The problem it solves is structural: VaultaMark opens every bookmark in an incognito window, an incognito profile writes no favicon entry, so a site reached only through the vault can never get an icon out of `_favicon/` — the source [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) §10.1 otherwise relies on. **It adds no permission and no second injection**: `activeTab` + `scripting` are already required (D25) and already used for exactly this, and `favIconUrl` is gated on the same per-tab host permission as `tab.url`, which `background/thumbs.ts` already reads. It rides inside the OG injection and inherits its tier gate, so §14.4’s rule that *nothing is injected when nothing would be kept* is untouched. An **extension-origin** fetch of an icon stays refused under INV-4 for the reason §10.1 gives, and so does capturing when VaultaMark itself opens a bookmark in incognito — `tabs.create` grants no `activeTab`, so that would need a host permission (D26, INV-9). **The first draft took `favIconUrl` alone and that was corrected on 2026-08-23**, before the phase was tagged: the field is *empty* for a site the regular profile has never resolved an icon for — precisely the site this decision exists for — and points at an SVG for about a quarter of the rest. So the content script reads the page’s declared set and orders it (Chrome’s answer first when it is not a vector, then rasters nearest 32 px, then `/favicon.ico`, then vectors), and **rasterises an SVG in the page**, where a canvas exists. Measured before the code, 2026-08-22: ICO decodes in a service worker and **SVG does not**, so §14.2’s refusal stands and the worker never sees one — what it is handed is a PNG the page drew. 18 of 18 page-context favicon fetches across 20 real sites succeeded; 13 reached a stored icon then, and the 5 that did not were all SVG and now do. |

---

## 3. Architecture overview

Full detail in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Summary:

### 3.1 Components

| Component | Path | Responsibility |
| --- | --- | --- |
| Service worker | `src/background/` | Message hub, session/lock lifecycle, alarms, context menus, commands, incognito opener, sync scheduler. The **only** component that touches keys. |
| Popup UI | `src/popup/` | Unlock, quick-add active tab, recent/search list, open-in-incognito. |
| Manager page | `src/manager/` | Full vault UI: folders, search, tags, notes, bulk ops, settings, conflict resolution, import/export, onboarding. |
| Crypto | `src/crypto/` | KDF, key hierarchy, envelope encrypt/decrypt, HKDF subkeys, secure wipe helpers. No storage knowledge. |
| Vault model | `src/vault/` | Item schema, schema versioning + migrations, tree/index operations, search index. Pure, side-effect free. |
| Storage | `src/storage/` | `storage.local` working copy, bucketing, codec, quota accounting, `storage.session` key custody. |
| Sync | `src/sync/` | `SyncProvider` interface, `ChromeSyncProvider`, `DriveSyncProvider`, the merge engine, revision/lineage bookkeeping. |
| Thumbnails | `src/thumbs/` | OG/Twitter extraction (content script), URL validation, downscale/recompress, encrypt, heavy-tier store. |
| Favicon | `src/ui/favicon.ts` | `_favicon/` URL builder + fallback. |
| Incognito | `src/background/incognito.ts` | Access detection, guided prompt, `windows.create`. |
| History | `src/background/history.ts` | Vaulted-domain history cleanup, quick-close. |
| Onboarding | `src/manager/onboarding/` | The three non-obvious facts + provider choice. |

### 3.2 Data flow

```
                    ┌──────────────────────────────────────────────┐
   master password  │            SERVICE WORKER (MV3)              │
        │           │                                              │
        ▼           │  crypto/  ──PBKDF2(600k)──►  KEK             │
  ┌──────────┐      │                               │ unwrap       │
  │ Unlock UI│─────►│                               ▼              │
  └──────────┘      │                        DEK (256-bit) ────────┼──► chrome.storage.session
                    │                          │                   │      { dek, unlockedUntil }
                    │            ┌─────────────┼──────────────┐    │      (memory only, alarm-wiped)
                    │            │ HKDF        │              │    │
                    │            ▼             ▼              ▼    │
                    │        k_items       k_thumbs       k_hmac   │
                    └────────────┼─────────────┼──────────────┼────┘
                                 │             │              │
   ┌─────────────────────────────┼─────────────┼──────────────┘
   │                             │             │
   │   ══ LIGHT TIER ══          │             │   ══ HEAVY TIER ══
   │   items: url,title,tags,    │             │   thumbnails (WebP ≤40 KB)
   │   note,folder,timestamps    │             │
   │                             ▼             ▼
   │                    ┌────────────────┐   ┌──────────────────────┐
   │                    │ storage.local  │   │ storage.local        │
   │                    │  vm.buckets.*  │   │  vm.thumbs.<id>      │  ← cache
   │                    │  vm.base       │   └──────────┬───────────┘
   │                    └───────┬────────┘              │
   │                            │ debounced replicate   │ (Drive only)
   │                ┌───────────┴───────────┐           │
   │                ▼                       ▼           ▼
   │   ┌────────────────────┐   ┌───────────────────────────────────┐
   │   │ ChromeSyncProvider │   │ DriveSyncProvider (opt-in)        │
   │   │ chrome.storage.sync│   │ drive.file scope                  │
   │   │  vm.s.meta         │   │  /VaultaMark/vaultamark-vault.vmv │
   │   │  vm.s.b0.0 …       │   │  /VaultaMark/thumbs/t_<id>.vmt    │
   │   │  LIGHT TIER ONLY   │   │  LIGHT + HEAVY                    │
   │   └────────────────────┘   └───────────────────────────────────┘
   │            ▲                            ▲
   │            └──────── merge engine ──────┘   3-way: local ⊕ base ⊕ remote
   │                       (src/sync/merge.ts)   → auto-merge or Conflict UI
   │
   └──► Popup / Manager UI  ──► open item ──► chrome.windows.create({incognito:true})
                                          └─► favicon via _favicon/ (local, no network)
```

**Add-a-bookmark flow (with thumbnail):**

```
user gesture (toolbar + / ctx-menu / Ctrl+Shift+S / popup)
  └─► activeTab granted for this tab
      └─► scripting.executeScript → content script
            reads og:image | twitter:image, og:title, og:description
            fetch(imageUrl) IN PAGE CONTEXT  ← the only third-party byte transfer, and the
                                                page's own origin already served it
            └─► ArrayBuffer → SW
                  ├─ validate: https, ≤5 MB, content-type image/*, decodable
                  ├─ createImageBitmap → OffscreenCanvas → ≤320 px → WebP q0.75 → ≤40 KB
                  ├─ AES-GCM with k_thumbs
                  └─ heavy tier (storage.local + Drive).  No Drive ⇒ discarded, favicon only.
```

### 3.3 Vault format (summary)

Full spec: [ARCHITECTURE §3–§5](docs/ARCHITECTURE.md#3-vault-format).

```jsonc
// vm.meta — PLAINTEXT header (storage.local, and mirrored to the provider)
{
  "magic": "VAULTAMARK",
  "schemaVersion": 2,
  "kdf": { "alg": "PBKDF2-HMAC-SHA256", "iterations": 600000, "salt": "<b64 32B>" },
  "wrappedDek": { "iv": "<b64 12B>", "ct": "<b64 48B>" },   // AES-256-GCM(KEK, DEK)
  "vaultRev": 137,                       // monotonic, bumped on every committed change
  "bucketCount": 16,
  "buckets": [ { "i": 0, "rev": 132, "parts": 1, "tag": "<b64 8B truncated HMAC>" }, … ],
  "createdAt": 1750000000000,
  "updatedAt": 1750000000000
}
```

```jsonc
// bucket plaintext, before gzip+pad+AES-GCM
{ "items": [ {
    "id": "b1f2…",  "type": "bookmark", "parentId": "root",
    "title": "…", "url": "https://…", "note": "…", "tags": ["a","b"],
    "createdAt": 0, "updatedAt": 0, "openedAt": 0, "openCount": 0,
    "order": "a0m",                                   // fractional index
    "og": { "title": "…", "description": "…" },
    "thumb": { "sha256": "…", "w": 320, "h": 168, "bytes": 21044, "src": "og", "at": 0 },
    "rev": 132
  } ] }
```

Header is plaintext by necessity (we must know the KDF params to derive the key). It leaks
*existence and approximate size* of a vault, nothing about contents. Stated in the threat model.

---

## 4. Hard invariants

These are enforced by CI (`npm run verify:invariants`), not just by convention. Each has a test.

| ID | Invariant | Enforced by |
| --- | --- | --- |
| **INV-1** | No remote code. Built `dist/` contains no `<script src="http…">`, no remote `import()`, no `eval(`, no `new Function(`, no `data:`/`blob:` script URLs. | `scripts/verify-no-remote-code.mjs` (AST + text scan of every emitted file) |
| **INV-2** | Manifest CSP is exactly `script-src 'self'; object-src 'self'; frame-ancestors 'none'` and contains no `unsafe-eval`/`unsafe-inline`/`wasm-unsafe-eval`/remote origins. | `scripts/verify-manifest.mjs` |
| **INV-3** | The only absolute URLs in the bundle are on an explicit allowlist (`googleapis.com`, `accounts.google.com`, plus documentation links that are never fetched). | `scripts/verify-no-remote-code.mjs` (allowlist in `build/url-allowlist.json`) |
| **INV-4** | No network request originates from the extension except Drive/OAuth, and none at all when Drive is off. | Playwright E2E: route-intercept every request from the extension context; the "browse the vault" scenario must record **zero** requests. |
| **INV-5** | `chrome.bookmarks` is never used to store vault items. | ESLint `no-restricted-properties` outside `src/import/native-bookmarks.ts` + unit test asserting no writes. |
| **INV-6** | No plaintext vault content ever reaches `storage.local`, `storage.sync`, or Drive. | Integration test: run a full add/edit/sync cycle against the chrome mock, then assert that no stored value contains any known plaintext token. |
| **INV-7** | Locked state holds no plaintext: after `lock()`, `storage.session` is empty and no SW-module-scope variable holds the DEK or decrypted items. | Unit test on the session module + a heap-shape assertion helper. |
| **INV-8** | No telemetry/analytics. Zero references to analytics SDKs, `navigator.sendBeacon`, or non-allowlisted `fetch`. | Same scan as INV-1/INV-3. |
| **INV-9** | Required permission set never grows without an explicit changelog entry. | `scripts/verify-manifest.mjs` diffs against `build/permissions.lock.json`. |
| **INV-10** | No user-facing string outside `_locales/en/messages.json`, no key named that does not exist, no key in the file that nothing names. | `scripts/verify-strings.mjs`, a TypeScript AST walk over `src/` — the only one of the three scanners that reads source rather than `dist/`, because what it checks is authorship and the bundler has thrown that seam away. Added in Phase 12; enforcement was always scoped there. |

---

## 5. Feature inventory — core vs. optional

| Feature | Tier | Phase |
| --- | --- | --- |
| Encrypted vault, master password, PBKDF2+AES-GCM | **Core** | 2 |
| Auto-lock (idle timeout, default 10 min) + manual lock shortcut | **Core** | 4 |
| Add active tab: popup button, toolbar `+`, context menu, keyboard shortcut | **Core** | 5 |
| Open in incognito + `isAllowedIncognitoAccess` detection & guided prompt + fallback | **Core** | 5 |
| Favicons via `_favicon/` | **Core** | 5 |
| Tags + notes on every bookmark | **Core** | 6 |
| Full-text search over title/URL/tags/note | **Core** | 6 |
| Nested folders, breadcrumbs, folder counts | **Core** | 6 |
| Sorting (added / alphabetical / recently opened) | **Core** | 6 |
| Bulk multi-select move & delete | **Core** | 6 |
| `ChromeSyncProvider` + quota guard + 3-way merge + conflict UI | **Core** | 7 |
| Encrypted export / import (`.vmv`) | **Core** | 8 |
| Import from Chrome native bookmarks + offer to delete natives | **Core** | 8 |
| Onboarding: incognito, no-recovery, sync-tier tradeoff | **Core** | 9 |
| Clear browsing history for vaulted domains (one click) | **Core** | 9 |
| Onboarding: URL-prediction reminder + deep link to `chrome://settings` | **Core** | 9 |
| `DriveSyncProvider` (opt-in), provider migration both ways | **Core** | 10 |
| OG-image thumbnails: capture, encrypt, eye-icon + hover, manual refresh, graceful absence | **Core** | 11 |
| Quick-close (close tab + wipe that domain's history) | Optional | 9 (behind a setting, off by default) |
| Auto-lock on browser blur | Optional | 9 (setting) |
| Panic-lock shortcut | **Core** | 4 (cheap; it's just `lock()` on a command) |
| Drag-and-drop reordering / re-parenting | Optional | 12 |
| QR code for a vaulted URL | Optional | 15 (B1) |
| Toolbar appearance: a choice of icon and tooltip. **Not** concealment — B2 was refused under that name | Optional | 14 |
| Argon2id KDF option | **Refused** | — (B7: needs `wasm-unsafe-eval` — INV-2, D3) |

**Post-1.0 backlog** — opened as GitHub issues at the end of Phase 13 (2026-08-14), labelled
`post-1.0`, each carrying the constraint that deferred it. **Triaged one at a time on 2026-08-19**,
and the decision column below is that triage: five items accepted, three refused, three deferred (B5
splits, so the counts are of halves rather than of rows). It is written down here rather than left in
a conversation because *a backlog that records "no" without recording "because" invites the same
conversation in a year* — and because a refusal that exists only in someone's memory is
indistinguishable from an oversight to whoever finds the issue next.

**Closed as refused**, with the reasoning on the issue: #21, #23, #24. **Left open** as deferred:
#20, #25, #26 — "not now" and "no" read differently to whoever arrives later, and closing the first
as the second throws that distinction away. #19 and #22 are closed by the phase that lands them.

| | | Constraint | Decision, 2026-08-19 |
| --- | --- | --- | --- |
| [#18](https://github.com/zyndata/vaulta-mark/issues/18) | B1 QR code for a vaulted URL | needs a bundled encoder — D4 | **Accepted — Phase 15.** It replaces mailing a vaulted URL to yourself, which leaves the address in an inbox forever. The encoder is *vendored source*, not an npm runtime dependency, so D4 holds. What it must never do is promise the phone opens it privately: measured, Chrome for Android has no scanner in private tabs, and an `intent://` carrying `EXTRA_OPEN_NEW_INCOGNITO_TAB` fails **silently** into an ordinary tab — the B2 failure mode again |
| [#19](https://github.com/zyndata/vaulta-mark/issues/19) | B2 disguise / panic camouflage | the manifest name cannot be hidden; decide what is being promised first | **Accepted — Phase 14, renamed and narrowed.** "Disguise" is a promise the platform cannot keep: `manifest.name` is resolved at install time and no API rewrites it on a running extension. What shipped is *Toolbar appearance* — the icon and the tooltip — with one sentence saying the name, the id and the Store listing do not change. A feature that leaves someone believing they are hidden when they are not is worse than no feature (THREAT_MODEL §4.7) |
| [#20](https://github.com/zyndata/vaulta-mark/issues/20) | B3 keyboard-driven command palette | mostly a second front end onto existing vocabulary | **Deferred, not refused.** Every command it would offer already exists in `organize.ts` and most are already on a key, so it is a front end rather than a capability. Worth building when the vocabulary is large enough to be hard to remember, which it is not yet |
| [#21](https://github.com/zyndata/vaulta-mark/issues/21) | B4 vault-in-vault | vault-format change; the plaintext header is the hard part | **Refused.** The header is plaintext by necessity — the KDF parameters must be readable before a key exists — so a second vault is either visible in it, which is not a hidden vault, or the header has to lie about how many there are, and then a wrong password becomes indistinguishable from a decoy. Plausible deniability is a stated non-goal (THREAT_MODEL §1); this is the feature that would quietly turn it into a promise |
| [#22](https://github.com/zyndata/vaulta-mark/issues/22) | B5 duplicate detection & dead-link check | the dead-link half is the first outbound traffic that is not Drive — INV-4 | **Split.** Duplicates **accepted — Phase 16**: pure, the normalisation already exists, and a vault grown by native import and by merge is full of them. Dead links **refused**: checking a link means requesting it, and "browsing the vault makes zero requests" (INV-4) is the sharpest claim this product makes. A link checker would send every vaulted URL to its host from the user's own address, which is the exact traffic the extension exists to avoid |
| [#23](https://github.com/zyndata/vaulta-mark/issues/23) | B6 per-folder auto-lock | "locked" means one thing today, and cryptography enforces it | **Refused.** "Locked" means no key exists anywhere, `storage.session` included (INV-7), and cryptography is what enforces it. Per-folder locking is a *second* meaning — the key is present and the interface declines to use it — and shipping both under one word makes the strong one unverifiable by anyone reading the screen. A genuine second password per folder is a different feature, and it is B4 |
| [#24](https://github.com/zyndata/vaulta-mark/issues/24) | B7 Argon2id | needs `wasm-unsafe-eval` — INV-2, D3 | **Refused.** It needs WASM, WASM needs `'wasm-unsafe-eval'` in the CSP, and INV-2 pins that CSP byte-for-byte. Widening the one directive that keeps arbitrary compiled code out of the package, to improve a KDF that is already 600,000 PBKDF2 iterations, is a bad trade for this threat model — D3, unchanged. Revisit if WebCrypto ever grows Argon2id, not before |
| [#25](https://github.com/zyndata/vaulta-mark/issues/25) | B8 Firefox port evaluation | an evaluation, not a commitment; `storage.session` and `_favicon/` decide it | **Deferred, not refused.** It is an evaluation and it costs about a week. `storage.session` and `_favicon/` are the two APIs that decide whether it is a port or a rewrite, and neither has moved |
| [#26](https://github.com/zyndata/vaulta-mark/issues/26) | B9 local-only WebDAV provider | a third `SyncProvider`; needs an optional host permission | **Deferred, not refused.** The `SyncProvider` seam is real and was paid for in Phase 7, so this is not architecturally hard — but it needs an optional host permission broad enough to reach an arbitrary server, which is a permissions decision (D26) rather than a sync one |

---

## 6. Sync, versioning & conflict model (summary)

Full algorithm and worked examples: [ARCHITECTURE §6](docs/ARCHITECTURE.md#6-sync-and-merge).

- Every item carries `updatedAt` (ms) and `rev` (the `vaultRev` at which it last changed).
- The vault carries `vaultRev`, incremented on every committed local change.
- `storage.local` holds `lastSyncedRev` and an encrypted **merge base** — the exact item set as of
  the last successful sync.
- On sync: fetch remote header. If `remote.vaultRev === lastSyncedRev` → push local (fast path).
  If local unchanged since base → pull (fast path). Otherwise **3-way merge**:
  - item present in one side only, absent from base → **add**
  - item deleted on one side, untouched on the other → **delete** (tombstone wins)
  - item changed on one side only → **take that side**
  - both changed, **disjoint fields** → merge field-wise
  - both changed, **same field, different values** → **conflict** → queue for the Conflict UI;
    nothing is discarded until the user chooses (both versions are retained in `vm.conflicts`)
  - `tags`: set union, minus tags tombstoned on either side
- The merged result gets `vaultRev = max(local, remote) + 1`, is written locally, pushed, and
  becomes the new base.
- **`SyncProvider` interface** (`src/sync/provider.ts`) — the merge engine and the app talk only to
  this; neither knows which backend is live:

```ts
export interface SyncProvider {
  readonly id: 'chrome' | 'drive';
  readonly capabilities: { heavyTier: boolean; maxLightBytes: number };
  init(): Promise<void>;
  /** Metadata-only freshness probe. Must not download the payload. */
  peek(): Promise<RemoteStamp | null>;          // { vaultRev, contentHash, modifiedAt }
  pullLight(): Promise<EncryptedVault | null>;
  pushLight(v: EncryptedVault, expect: RemoteStamp | null): Promise<RemoteStamp>; // CAS
  getThumb(itemId: string): Promise<Uint8Array | null>;   // heavyTier only
  putThumb(itemId: string, blob: Uint8Array): Promise<void>;
  deleteThumb(itemId: string): Promise<void>;
  usage(): Promise<{ usedBytes: number; quotaBytes: number }>;
  disconnect(): Promise<void>;
}
```

- **Migration** `chrome → drive`: push the current light tier to Drive, verify, mark Drive active,
  optionally clear the `storage.sync` copy, and start capturing thumbnails from the next add.
  **`drive → chrome`**: check the light tier fits the quota (block with a clear message if not),
  push, keep thumbnails in the local cache but stop syncing them, and warn that other devices will
  lose thumbnail access.

---

## 7. Threat model (summary)

Full version: [ARCHITECTURE §8](docs/ARCHITECTURE.md#8-threat-model).

**Protects against:** someone browsing your machine or your Chrome profile; omnibox/address-bar
autocomplete revealing vaulted URLs while you type; anyone reading `chrome.storage` on disk or in a
profile backup; Google or anyone with your Drive contents reading the vault; a stolen exported
backup file; other Chrome-profile sync consumers reading the synced blob.

**Does NOT protect against:** a compromised OS or user account while the vault is unlocked; a
keylogger; another extension with `debugger`/devtools access to our pages; a weak master password
(we show a strength meter and a hard floor of 10 chars, but cannot fix it); an attacker who already
has your unlocked machine; traffic analysis of Drive API calls (reveals *that* you sync, and the
approximate size/timing, not the contents); the fact that a vault *exists* on the device.

**Known accepted leaks (documented in the UI):** the plaintext vault header; ciphertext length
(mitigated by 256-byte padding); Drive file existence/name/timestamps; the sites you *visit* after
opening a bookmark (mitigated by incognito-only opening + history cleanup).

---

## 8. Repository layout (target, end of Phase 13)

```
vaulta-mark/
├─ .github/
│  ├─ workflows/ci.yml               # push gate: lint, type-check, test, build, invariants
│  ├─ workflows/release.yml          # tag-triggered: verify, zip, GitHub Release, gated CWS upload
│  ├─ workflows/codeql.yml
│  ├─ ISSUE_TEMPLATE/{bug_report.yml,feature_request.yml,security.md,config.yml}
│  ├─ PULL_REQUEST_TEMPLATE.md
│  └─ dependabot.yml
├─ build/                            # in-repo Vite MV3 plugin, manifest source, version mapping
├─ docs/{ARCHITECTURE,RELEASE,PRIVACY,STORE_LISTING,THREAT_MODEL,DEVELOPMENT,
│         ACCESSIBILITY,BRANCH_PROTECTION}.md + docs/store/   # listing assets, not shipped
├─ public/{icons/,_locales/en/messages.json}
├─ scripts/                          # verify-{manifest,no-remote-code,strings}, zip, check-budgets,
│                                    # release-notes, check-version-sync, dev-key, update-psl,
│                                    # gen-{common-passwords,brand-assets}, capture-store-screenshots
├─ src/
│  ├─ background/  crypto/  vault/  storage/  sync/  thumbs/  import/
│  ├─ popup/  manager/  ui/  shared/
│  └─ content/og-capture.ts
├─ test/{unit,integration,e2e,mocks,fixtures}
├─ CHANGELOG.md  CONTRIBUTING.md  LICENSE  README.md  SECURITY.md  CODE_OF_CONDUCT.md
├─ eslint.config.js  vite.config.ts  vitest.config.ts  playwright.config.ts
└─ package.json  tsconfig.json  .nvmrc
```

### 8.1 Files that are never committed

The repository is **public** (D36). Git history is published in full or not at all, and this one now
is: the rule was written for the moment of publication rather than for the day it was drafted, and
that moment has passed. Anything that must never be public must never enter the history in the first
place — there is no longer a version of that sentence with an escape in it. Assistant tooling is a
local development detail, not part of the product, and it stays out of the tree and out of the
history either way.

```gitignore
# assistant tooling — local only, never committed
CLAUDE.md
CLAUDE.local.md
.claude/
.mcp.json
```

**The rule is narrow and about *kind*, not authorship.** `PLAN.md`, `docs/**`, `README.md`,
`CHANGELOG.md`, `CONTRIBUTING.md`, and `SECURITY.md` are project deliverables and **are** committed,
regardless of how they were drafted. The distinction is *tooling configuration* vs. *project
documentation*.

Consequences every phase must respect:

- No committed file may link to `CLAUDE.md` or `.claude/` — contributors will not have them.
- Never `git add -A` or `git add .` without checking what was picked up.
- No assistant attribution or co-author trailers in commit messages in this repository.
- Alongside these: `node_modules/`, `dist/`, `release/`, `coverage/`, `playwright-report/`, `*.pem`
  (extension signing keys), `.env*` except `.env.example`, and any real vault fixture are also
  never committed.

---

# 9. The phased plan

Twenty-one phases, 0 → 20. Each ends on a green `dev`, tagged `phase-N-done`. One focused
conversation per phase. Phases 0–13 carried the product to 1.0.0; **14–19 ship together as 1.2.0**
(19 was folded into that release on 2026-08-22). **Phase 20 is suspended** — see the note at its
head; it is not started until the maintainer asks for it.

**Dependency graph:**

```
0 ─► 1 ─► 2 ─► 3 ─► 4 ─► 5 ─► 6 ─► 7 ─► 8 ─► 9 ─► 10 ─► 11 ─► 12 ─► 13
                          └────────────────► (9 needs only 5)
                                    7 ──────► 10 (merge engine reused)
                                   10 ──────► 11 (heavy tier needs Drive)
```

The spine above is 0 → 13. Phases 14–20 are independent of each other and declare their own
dependencies in place.

---

## Phase 0 — Repository foundation & governance

**Goal:** a public, well-governed, legally clear repository. No application code.

**Specs to read:** this file §2.5, §8; [docs/RELEASE.md](docs/RELEASE.md) §1–§2.

**In scope**
- `LICENSE` — GPL-3.0-only, full text, copyright line `Copyright (C) 2026 zyndata`.
- `README.md` — fill the outline in [§10](#10-readme-outline). Lead with the five differentiators.
- `CHANGELOG.md` — Keep a Changelog 1.1.0 format, `## [Unreleased]` section only.
- `CONTRIBUTING.md` — branching model (`dev` vs `main`), Conventional Commits, DCO-style sign-off
  statement, how to run the test suite, the "no runtime dependencies without a written case" rule,
  and an explicit "do not open PRs that touch `src/crypto/**` without a linked issue" note.
- `SECURITY.md` — supported versions, private reporting via GitHub Security Advisories (**not**
  public issues), 90-day coordinated disclosure, explicit **no-warranty** paragraph, and a plain
  statement that there is no password recovery and the maintainers cannot recover a vault.
- `CODE_OF_CONDUCT.md` — Contributor Covenant 2.1.
- `.github/PULL_REQUEST_TEMPLATE.md` — checkboxes for: phase number, tests added, invariants
  unaffected/re-verified, permissions unchanged, CHANGELOG updated, docs updated.
- `.github/ISSUE_TEMPLATE/` — `bug_report.yml`, `feature_request.yml`, `config.yml` routing security
  reports to the advisory form.
- `.github/dependabot.yml` — weekly npm + monthly github-actions, grouped minor/patch.
- `.gitignore`, `.gitattributes` (`* text=auto eol=lf`), `.editorconfig`, `.nvmrc` (`24`).
  The `.gitignore` **must** include `node_modules/`, `dist/`, `release/`, `coverage/`,
  `playwright-report/`, `*.pem`, `.env*` (except `.env.example`), **and the assistant-tooling block
  below** — see [§8.1](#81-files-that-are-never-committed).
- `docs/` placeholders: this repo already ships `ARCHITECTURE.md` and `RELEASE.md`; add
  `PRIVACY.md` (privacy-policy stub, hostable via GitHub Pages) and `STORE_LISTING.md`
  (asset checklist: 128×128 icon, 1280×800 or 640×400 screenshots ×5, small promo tile 440×280,
  short description ≤132 chars, detailed description, category `Productivity`, single-purpose
  statement, per-permission justification strings — drafted, not final).
- `docs/BRANCH_PROTECTION.md` — the exact settings a human must click (see below), since branch
  protection cannot be set from the repo contents.

**Already present** (written during planning, do not recreate): `PLAN.md`, `docs/ARCHITECTURE.md`,
`docs/RELEASE.md`, `README.md` (stub). Phase 0 fills the README stub and adds everything else listed
above. There is also an untracked `CLAUDE.md` — gitignored per [§8.1](#81-files-that-are-never-committed),
never staged; update its "Current state" line at the end of every phase.

**Out of scope:** any `package.json`, any TS, any workflow YAML (Phase 1).

**Branch-protection settings to document (human action).** This is a solo repository, so there are
**no PR or approval requirements** — those gate a reviewer who does not exist. The rules that remain
exist only to prevent accidents. For `main`: block force pushes, restrict deletions, require linear
history. For `dev`: block force pushes, restrict deletions. Nothing else.

Record the real tradeoff in `docs/BRANCH_PROTECTION.md`: GitHub can only *require* status checks on a
pull request, so with no PR requirement **CI runs but does not block a push**. The gate is therefore
local — `npm run verify` before every push — and CI is the backstop that catches what the local run
missed. If a collaborator ever joins, turn PR requirements on for `main` at that point.

**Tests:** none (no code). CI does not exist yet.

**Definition of done**
- [ ] Every file above exists and is internally consistent (no dead relative links — verify by eye).
- [ ] `LICENSE` is the verbatim GPL-3.0 text; `package.json` will later declare `"license": "GPL-3.0-only"`.
- [ ] `README.md` states the product name, repo URL, and the five differentiators.
- [ ] `docs/BRANCH_PROTECTION.md` is actionable without further research.

**Git:** direct commits on `dev`. When every Definition-of-done item is true, tag `phase-0-done` and
push.

> **Already done — do not redo.** The repository is initialized, `main` and `dev` both exist and are
> pushed to `origin`, and the planning docs are committed. `main` is at the initial planning commit
> and **must not be touched again until the v1.0.0 release**. Phase 0 adds the governance and
> licensing files listed above, on `dev`, like every other phase.

---

## Phase 1 — Toolchain, MV3 skeleton, CI gate, invariant scanners

**Goal:** `npm run build` produces a loadable, empty-but-working MV3 extension; `npm run verify` is
green; CI runs on every push to `dev`.

**Depends on:** Phase 0.
**Specs to read:** §2.1, §4 (all invariants), [ARCHITECTURE §2](docs/ARCHITECTURE.md#2-build-system).

**In scope**
- `package.json` — scripts: `dev`, `build`, `zip`, `test`, `test:watch`, `test:e2e`, `lint`,
  `format`, `type-check`, `verify:invariants`, `verify` (= lint && type-check && test && build &&
  verify:invariants). Zero runtime `dependencies`.
- `tsconfig.json` — `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  `noImplicitOverride`, `verbatimModuleSyntax`, `moduleResolution: "bundler"`, `types: ["chrome", "vitest/globals"]`.
- `vite.config.ts` + `build/mv3-plugin.ts` — multi-entry build (`background`, `popup`, `manager`,
  `content/og-capture` as a single-file IIFE), manifest emit from `build/manifest.ts`, asset copy,
  `oxc` minification, target `chrome116`, no code-splitting for the SW entry.
- `build/manifest.ts` — typed manifest source producing:
  - `manifest_version: 3`, name/description from `_locales`, version from `package.json`
  - `background: { service_worker: "background.js", type: "module" }`
  - `permissions: ["storage","activeTab","scripting","contextMenus","alarms","favicon"]`
  - `optional_permissions: ["identity","history","bookmarks","idle"]`
  - `optional_host_permissions: ["https://www.googleapis.com/*"]`
  - `content_security_policy.extension_pages: "script-src 'self'; object-src 'self'; frame-ancestors 'none'"`
  - `incognito: "spanning"`, `action`, `commands` (add / lock / open-manager), `options_page`
  - **no** `content_scripts` block (we inject via `scripting` + `activeTab` only)
- `build/permissions.lock.json` — the frozen permission set for INV-9.
- `build/url-allowlist.json` — `["https://www.googleapis.com/", "https://accounts.google.com/"]`.
- `scripts/verify-no-remote-code.mjs`, `scripts/verify-manifest.mjs`, `scripts/zip.mjs`.
- `eslint.config.js` — typescript-eslint strict-type-checked, plus custom `no-restricted-syntax`
  rules for `eval`, `new Function`, `Function(` , `chrome.bookmarks` (allowlist one path),
  `sendBeacon`, and literal `http(s)://` outside the allowlist file.
- `.prettierrc`, `vitest.config.ts` (coverage thresholds per D33, initially applied only to existing
  files — raise as modules land), `playwright.config.ts` (harness stub; no tests yet).
- `test/mocks/chrome.ts` — in-memory `chrome.storage.{local,sync,session}`, `runtime`, `alarms`,
  `windows`, `permissions`, `identity`, with quota + write-rate simulation for `sync`.
- Minimal runtime: a service worker that logs and responds to a `PING` message; a popup that renders
  "VaultaMark" and the build version; an empty manager page.
- `.github/workflows/ci.yml` — on `push` to `dev`/`main` **and** on `pull_request` (so outside
  contributions are still gated once the repo is public): Node from `.nvmrc`, `npm ci`, `npm run verify`,
  upload `dist/` and coverage as artifacts. Job name **`verify`**.
- `.github/workflows/codeql.yml` — JS/TS, on push to `dev` + PR + weekly.
- `docs/DEVELOPMENT.md` — load-unpacked instructions, dev watch loop, how to run each test tier.

**Out of scope:** crypto, storage, any vault behaviour.

**Tests**
- `test/unit/build/manifest.test.ts` — manifest shape: MV3, CSP exact string, permission set equals
  the lock file, no `content_scripts`, `incognito: "spanning"`.
- `test/unit/scripts/verify-no-remote-code.test.ts` — feed the scanner synthetic bundles containing
  `eval(`, a CDN `<script src>`, a remote `import()`, and a `blob:` worker; each must fail. A clean
  bundle must pass. Allowlisted googleapis URL must pass.
- `test/unit/mocks/chrome.test.ts` — the mock enforces `QUOTA_BYTES_PER_ITEM` and write-rate limits.
- Smoke: `npm run build` then run both verifiers against real `dist/`.

**Definition of done**
- [ ] `dist/` loads in `chrome://extensions` (Developer mode → Load unpacked) with no errors or warnings.
- [ ] `npm run verify` passes locally and in CI.
- [ ] `npm run zip` emits `release/vaulta-mark-<version>.zip` containing only build output.
- [ ] INV-1, INV-2, INV-3, INV-8, INV-9 are enforced by scripts and covered by tests.
- [ ] `dist/` contains zero absolute non-allowlisted URLs and zero runtime npm packages.
- [ ] CI is green on the pushed `dev` commit.

**Git:** direct commits on `dev`. When every Definition-of-done item is true, tag `phase-1-done` and
push. This is the phase that makes CI exist — confirm the `ci` workflow ran green on the pushed `dev`
commit before tagging.

---

## Phase 2 — Crypto core

**Goal:** a small, fully-tested, storage-agnostic crypto module. Nothing else may ever call WebCrypto.

**Depends on:** Phase 1.
**Specs to read:** [ARCHITECTURE §4 Cryptography](docs/ARCHITECTURE.md#4-cryptography) — implement it exactly.

**In scope** (`src/crypto/`)
- `kdf.ts` — `deriveKek(password: string, salt: Uint8Array, params: KdfParams): Promise<CryptoKey>`;
  PBKDF2-HMAC-SHA256, 600,000 iterations, 256-bit output, `["wrapKey","unwrapKey","encrypt","decrypt"]`.
  Params object is versioned and read from the vault header, never hard-coded at the call site.
- `keys.ts` — `generateDek()`, `wrapDek(kek, dek)`, `unwrapDek(kek, wrapped)` (a GCM tag failure
  throws `WrongPasswordError`, distinct from `CorruptVaultError`), and
  `subkey(dek, purpose: 'items'|'thumbs'|'hmac'): Promise<CryptoKey>` via HKDF-SHA256 with
  `info = "vaultamark/v2/" + purpose`.
- `envelope.ts` — `seal(key, plaintext: Uint8Array, aad: Aad): Promise<Uint8Array>` and
  `open(key, sealed, aad)`. Wire format: `[1B version][12B IV][ciphertext‖16B tag]`. AAD is the
  canonical JSON of `{ v, purpose, id }`.
- `codec.ts` — `gzip`/`gunzip` via `CompressionStream`/`DecompressionStream`; `pad`/`unpad` to a
  256-byte boundary with a 4-byte length prefix; base64url helpers.
- `hash.ts` — `sha256`, `hmacSha256` (used for bucket tags), constant-time `equalBytes`.
- `wipe.ts` — `zero(u8)`, plus a `Secret<T>` wrapper with an explicit `dispose()`; documented as
  best-effort (JS gives no guarantees — say so in the code and in SECURITY.md).
- `errors.ts` — `WrongPasswordError`, `CorruptVaultError`, `UnsupportedSchemaError`.
- `password.ts` — strength estimator (in-repo zxcvbn-lite-style heuristic: length, class variety,
  common-password list of ~2,000 entries bundled as a compressed asset, repeated/sequence
  detection). Hard minimum 10 characters; warn below "good".

**Out of scope:** anything that touches `chrome.storage`, the vault schema, or the UI.

**Tests** (`test/unit/crypto/`) — this module carries the 90 %/85 % gate.
- Known-answer tests: PBKDF2 vectors from RFC 6070 (SHA-1 variants for the algorithm sanity) plus
  pinned SHA-256 vectors committed in `test/fixtures/kdf-vectors.json`; HKDF vectors from RFC 5869;
  AES-GCM vectors from NIST CAVP (a trimmed set in `test/fixtures/gcm-vectors.json`).
- Round-trip property tests: random plaintexts 0–256 KiB survive `pad→gzip→seal→open→gunzip→unpad`.
- Tamper tests: flipping any single bit of a sealed blob (version byte, IV, ciphertext, tag) makes
  `open` throw; changing the AAD makes `open` throw.
- `unwrapDek` with a wrong password throws `WrongPasswordError` and never returns a key.
- Subkeys for different purposes are distinct and deterministic from the same DEK.
- Padding hides length: two plaintexts of 300 and 500 bytes seal to the same ciphertext length.
- Performance guard: `deriveKek` completes in < 3 s in CI (skipped when `process.env.CI_SLOW`).

**Definition of done**
- [ ] All KATs pass; coverage on `src/crypto/**` ≥ 90 % lines / 85 % branches.
- [ ] No module outside `src/crypto/` imports `crypto.subtle` (ESLint rule added and enforced).
- [ ] `docs/ARCHITECTURE.md` §4 matches the implementation byte-for-byte (wire format table updated
      if anything shifted).
- [ ] `npm run verify` green.

**Git:** direct commits on `dev`. When every Definition-of-done item is true, tag `phase-2-done` and push.

---

## Phase 3 — Vault model, schema versioning, local storage engine

**Goal:** a working encrypted vault on `storage.local` with a clean domain API. Still no UI.

**Depends on:** Phase 2.
**Specs to read:** [ARCHITECTURE §3 Vault format](docs/ARCHITECTURE.md#3-vault-format), [§5 Storage layout](docs/ARCHITECTURE.md#5-storage-layout).

**In scope**
- `src/vault/types.ts` — `VaultItem`, `Bookmark`, `Folder`, `Tombstone`, `VaultHeader`, `Bucket`,
  `SCHEMA_VERSION = 2`. (v2 from day one: v1 is reserved as "pre-tags/notes/thumbs" so the migration
  machinery is exercised by a real fixture rather than being dead code.)
- `src/vault/model.ts` — pure functions: `addItem`, `updateItem`, `deleteItem` (tombstone),
  `moveItem`, `listChildren`, `pathOf`, `countsByFolder`, `allTags`. No I/O.
- `src/vault/order.ts` — fractional indexing (`a0`, `a0V`, …) so reorders touch one item.
- `src/vault/migrate.ts` — `migrate(raw, from, to)` registry, `v1→v2` implemented, with a
  `test/fixtures/vault-v1.json` fixture. Unknown-higher schema → `UnsupportedSchemaError` with a
  user-facing "this vault was made by a newer VaultaMark" message.
- `src/vault/search.ts` — normalized token index over title, URL (host + path), tags, note;
  prefix + substring matching, tag filters (`tag:foo`), folder scoping. In-memory, rebuilt on unlock.
- `src/storage/buckets.ts` — `bucketOf(itemId, bucketCount)`, bucket assembly/disassembly,
  rebalance to a larger `bucketCount`.
- `src/storage/codec.ts` — bucket ⇄ sealed bytes (`pad → gzip → seal(k_items, aad{v,'bucket',i})`),
  bucket tag = `HMAC(k_hmac, plaintext)[0..8]`.
- `src/storage/local.ts` — the working copy: read/write `vm.meta`, `vm.buckets.<i>`, `vm.base`,
  `vm.settings` (non-sensitive, plaintext: theme, idle timeout, active provider id — never vault content).
- `src/storage/repo.ts` — `VaultRepository`: `create(password)`, `unlock(password)`, `lock()`,
  `getAll()`, `apply(mutations)` (bumps `vaultRev`, rewrites only affected buckets), `changePassword`,
  `destroy()`. Dirty-bucket tracking + a 300 ms write coalescer.
- `src/storage/quota.ts` — byte accounting and projected `storage.sync` fit (used by Phase 7).

**Out of scope:** `storage.sync`, `storage.session`, any provider, any UI.

**Tests** (`test/unit/vault/`, `test/unit/storage/`, `test/integration/vault-lifecycle.test.ts`)
- Create → add 500 items → lock → unlock → `getAll()` returns exactly what went in.
- Editing one item marks exactly one bucket dirty and writes exactly one bucket.
- Tombstones: deleted items are excluded from `getAll()` but survive round-trips; purge after 90 days.
- Migration: the v1 fixture loads, migrates, and re-serializes as v2 with tags/notes defaulted.
- Fractional ordering: 1,000 random reorders never collide and never require renumbering.
- Search: title/URL/tag/note hits, `tag:` filter, case/diacritic folding, no false negatives on
  substring queries.
- Rebalance 16 → 32 buckets preserves every item.
- **INV-6**: after a full lifecycle, no value in the mock `storage.local` contains any known
  plaintext token (assert over titles, URLs, tags, notes).

**Definition of done**
- [ ] Coverage on `src/vault/**` and `src/storage/**` ≥ 90 %/85 %.
- [ ] INV-6 test passes.
- [ ] A 500-item vault unlocks (excluding KDF time) in < 150 ms in the Node test env.
- [ ] `docs/ARCHITECTURE.md` §3/§5 match the code.

**Git:** direct commits on `dev`. When every Definition-of-done item is true, tag `phase-3-done` and push.

---

## Phase 4 — Service-worker lifecycle, session custody, lock/unlock

**Goal:** the extension can be created, unlocked, auto-locked, and panic-locked, with correct MV3
service-worker behaviour. First point at which a human can meaningfully click something.

**Depends on:** Phase 3.
**Specs to read:** [ARCHITECTURE §7 Service-worker lifecycle](docs/ARCHITECTURE.md#7-service-worker-lifecycle), §4.

**In scope**
- `src/background/index.ts` — SW entry: install/startup handlers, message router, alarm handlers.
  Top-level code must be cheap; all real work is lazy (SW cold-start budget: < 50 ms to first message
  handled).
- `src/shared/messages.ts` — a discriminated-union message contract with a typed
  `send<T>()`/`onMessage` pair. Every request/response type is declared here; no ad-hoc strings.
- `src/background/session.ts` — key custody:
  - `unlock(password)` → derive KEK → unwrap DEK → write `{ dek, unlockedUntil }` to
    `chrome.storage.session` → arm the `vm.autolock` alarm
  - on SW wake, rehydrate the DEK from `storage.session` if `unlockedUntil > now`, else lock
  - `lock()` → `chrome.storage.session.clear()`, zero in-memory buffers, clear alarms, broadcast
    `SESSION_LOCKED` so open UIs blank themselves immediately
  - `touch()` on every user action, re-arming the idle window
- `src/background/autolock.ts` — `chrome.alarms` at min(60 s, timeout) granularity; optional
  `chrome.idle` (optional permission) for true system idle; "lock on browser blur" wired to
  `chrome.windows.onFocusChanged === WINDOW_ID_NONE` behind a setting.
- `src/background/commands.ts` — keyboard commands: `add-current-tab` (Ctrl+Shift+S / ⌘+Shift+S),
  `panic-lock` (Ctrl+Shift+L), `open-manager` (Ctrl+Shift+B). Panic-lock also closes all extension
  UI pages/popups — the popup itself, every tab from the worker, the last tab of a window replaced by
  a new one so the browser never quits (ARCHITECTURE §7.4).
- `src/popup/` — real popup: **Create vault** (password + confirm + strength meter + a
  *typed confirmation* of the no-recovery warning), **Unlock**, **Locked/Unlocked** states,
  a lock button, and a link to the manager. Uses the `src/ui/dom.ts` helper.
- `src/ui/dom.ts`, `src/ui/styles.css` — the minimal UI kit + design tokens (light/dark via
  `prefers-color-scheme`).
- Settings surface (minimal, in the popup for now): idle timeout selector (1/5/**10**/30/60 min,
  Never), "lock on blur" toggle.

**Out of scope:** adding bookmarks, listing items, incognito, sync.

**Tests**
- `test/unit/background/session.test.ts` — unlock stores the DEK in the session mock; `lock()` leaves
  `storage.session` empty (**INV-7**); wrong password produces `WrongPasswordError` and leaves the
  session empty; expiry is enforced on rehydrate, not only by the alarm.
- Simulated SW termination: drop all module state, re-import, assert the session rehydrates and the
  vault is still readable; then advance the clock past `unlockedUntil` and assert it locks.
- Alarm re-arming on `touch()`; the alarm survives a simulated SW restart.
- `test/integration/lock-cycle.test.ts` — create → unlock → idle-expire → unlock again.
- Panic-lock clears the session and broadcasts within one tick.

**Definition of done**
- [ ] A human can install the unpacked build, create a vault, unlock it, watch it auto-lock, and
      panic-lock it with the shortcut.
- [ ] INV-7 passes.
- [ ] The no-recovery warning requires a typed confirmation (not just a checkbox) at vault creation.
- [ ] SW cold start to first handled message < 50 ms (measured in a test with a stubbed clock).

**Git:** direct commits on `dev`. When every Definition-of-done item is true, tag `phase-4-done` and push.

---

## Phase 5 — Popup MVP: add, list, open in incognito, favicons

**Goal:** the extension is genuinely useful end-to-end for one person on one device.

**Depends on:** Phase 4.
**Specs to read:** [ARCHITECTURE §9 Incognito](docs/ARCHITECTURE.md#9-incognito-opening), §10 Favicons.

**In scope**
- `src/background/add.ts` — `addActiveTab()`: read the active tab (title + URL under `activeTab`),
  normalize the URL, detect duplicates (same normalized URL → offer "already vaulted, open it?"),
  create the item, save. Rejects `chrome://`, `chrome-extension://`, `file://` (with a clear reason),
  and `about:` URLs.
- Four entry points, all gesture-based so `activeTab` is granted:
  toolbar action `+` (popup primary button), `chrome.contextMenus` on page/link/selection
  ("Add to VaultaMark" / "Add link to VaultaMark"), the `add-current-tab` command, and the popup.
- `src/background/incognito.ts` —
  - `chrome.extension.isAllowedIncognitoAccess()` checked at open time and cached per session
  - allowed → `chrome.windows.create({ incognito: true, url, focused: true })`; reuse an existing
    incognito window when the "reuse window" setting is on (default on)
  - **not allowed** → a guided modal in the manager page: what the setting does, why we need it,
    a copy-able `chrome://extensions/?id=<id>` deep link (Chrome forbids programmatic navigation to
    `chrome://` URLs — we copy to clipboard and instruct), a screenshot-style illustration, and a
    **Re-check** button
  - **fallback path** (explicit user choice, never silent): "Open in a normal window this once" with
    a one-line warning that the visit will enter history, plus a "and clear it from history
    afterwards" checkbox that queues a Phase-9 cleanup for that domain
- `src/ui/favicon.ts` — `faviconUrl(pageUrl, size)` → `chrome.runtime.getURL('/_favicon/?pageUrl=…&size=32')`;
  `onerror` → an inline SVG letter-avatar derived from the host (no network, no third party).
- Popup list UI: recent items (no row cap — favicons load lazily, so the list scrolls the whole
  vault instead of trimming it; `limit` stays in the protocol for Phase 6's virtualized list),
  instant filter box, per-row favicon + title + host,
  open (click / Enter), delete (with undo toast, 8 s), "Open manager" link.
- Empty, locked, error, and "no incognito access" states all designed, not left to chance.

**Out of scope:** folders, tags, notes editing, search over notes, sync, thumbnails.

**Tests**
- `test/unit/background/add.test.ts` — normalization (trailing slash, `#`-fragment retention policy,
  utm-stripping **on** by default with a setting), duplicate detection, scheme rejection.
- `test/unit/background/incognito.test.ts` — allowed → `windows.create` called with
  `{incognito:true}`; not allowed → no window created, `NEEDS_INCOGNITO_ACCESS` returned; reuse-window
  logic; explicit fallback creates a normal window **only** when the caller passes `force: true`.
- `test/unit/ui/favicon.test.ts` — the URL is extension-origin, never third-party (**INV-4**-adjacent).
- `test/integration/add-and-open.test.ts` — add active tab → appears in list → open → correct
  `windows.create` args.
- First Playwright E2E (`test/e2e/popup.spec.ts`): load the extension in a persistent context,
  create a vault, add a tab, see it listed. (Incognito windows are awkward in Playwright — assert the
  `windows.create` call via an injected spy rather than a real incognito window.)

**Definition of done**
- [ ] All four add entry points work in a real Chrome profile.
- [ ] With "Allow in Incognito" **off**, the guided prompt appears and nothing fails silently.
- [ ] With it **on**, bookmarks open in incognito.
- [ ] Favicons render, and the network tab shows **zero** requests while browsing the vault.
- [ ] E2E suite runs in CI (headless, `--headless=new`).

**Git:** direct commits on `dev`. When every Definition-of-done item is true, tag `phase-5-done` and push.

---

## Phase 6 — Manager page: folders, tags, notes, search, bulk ops, sorting

**Goal:** the full single-device bookmark manager. Feature-complete for the light tier.

**Depends on:** Phase 5.

**In scope**
- `src/manager/` — a full-tab page (`manager.html`), not a popup: sidebar (folder tree + tag cloud +
  saved filters), main list/grid, detail pane.
- Folders: create, rename, delete (with a "move children to parent" vs "delete recursively" choice),
  nested to any depth, breadcrumb navigation, per-folder counts (including descendants).
- Item editing: title, URL, note (multiline, ~4 KB soft cap with a counter), tags (chip input with
  autocomplete over existing tags, rename-tag-everywhere action).
- Search: the Phase-3 index wired to a debounced (120 ms) input; supports bare terms, `tag:x`,
  `folder:y`, `in:note`, `host:z`; results highlight matches; searches **only** the unlocked vault.
- Sorting: date added, date modified, alphabetical, recently opened, most opened. Persisted per view.
- Bulk operations: shift/ctrl multi-select, select-all-in-view, bulk move, bulk tag add/remove, bulk
  delete (single undo for the whole batch).
- Keyboard: `/` focus search, `j`/`k` navigate, `Enter` open, `e` edit, `Del` delete, `Esc` clear.
- Virtualized list (in-repo, ~120 LOC) so 5,000 items scroll at 60 fps.
- Settings page section (still local-only concerns): idle timeout, lock-on-blur, reuse-incognito-window,
  URL normalization options, theme, change master password, **destroy vault** (double confirmation +
  typed vault name).
- Accessibility pass: focus management, ARIA roles on the tree and list, visible focus rings,
  colour contrast ≥ 4.5:1, full keyboard operability.

**Out of scope:** sync, conflict UI, import/export, thumbnails, onboarding.

**Tests**
- Unit: folder tree operations (move into descendant must be rejected), counts including descendants,
  tag rename across items, bulk ops atomicity (all-or-nothing per batch), sort comparators.
- Search: a 2,000-item fixture; assert precision/recall on a table of ~30 query→expected-ids cases;
  query latency < 20 ms.
- `changePassword` re-wraps the DEK and leaves all ciphertext untouched (bucket tags unchanged).
- E2E: create folder → add item → tag it → search finds it → bulk-move → undo restores.
- A11y: `@axe-core/playwright` on the manager page, zero critical/serious violations.

**Definition of done**
- [ ] Every core light-tier feature in §5 marked Phase 6 works.
- [ ] 5,000-item fixture: initial render < 400 ms, scrolling stays at 60 fps.
- [ ] Zero critical/serious axe violations.
- [ ] Change-password does not rewrite buckets (asserted).

**Git:** direct commits on `dev`. When every Definition-of-done item is true, tag `phase-6-done` and push.

---

## Phase 7 — SyncProvider abstraction, ChromeSyncProvider, merge engine, conflict UI

**Goal:** the vault syncs across the user's Chrome devices with zero configuration, and divergence is
resolved without data loss. **This is the highest-risk phase — budget accordingly.**

**Depends on:** Phase 6.
**Specs to read:** [ARCHITECTURE §6 Sync and merge](docs/ARCHITECTURE.md#6-sync-and-merge) in full, plus §5.3 capacity math.

**In scope**
- `src/sync/provider.ts` — the `SyncProvider` interface exactly as in [§6](#6-sync-versioning--conflict-model-summary),
  plus `RemoteStamp`, `SyncResult`, and the error taxonomy (`QuotaExceeded`, `RateLimited`,
  `PreconditionFailed`, `Offline`, `AuthRequired`).
- `src/sync/chrome-provider.ts` — `ChromeSyncProvider`:
  - key layout `vm.s.meta`, `vm.s.b<i>.<part>`; parts sized to stay under 8,192 bytes **including**
    the key name and JSON quoting overhead (budget 7,600 chars of base64url)
  - writes only dirty buckets; a write-rate budget tracker (≤ 100 writes/min, ≤ 1,400/hour — under
    Chrome's 120/1,800) with an exponential-backoff queue
  - compare-and-swap on push: re-read `vm.s.meta` and fail with `PreconditionFailed` if `vaultRev`
    moved since `peek()`; the caller re-merges. (`storage.sync` has no real CAS — we do read-verify-write
    plus a short post-write verification read; documented as best-effort and backed by the merge
    engine, which is idempotent.)
  - `peek()` reads only `vm.s.meta`
  - quota: `getBytesInUse`, warn at 70 % with a "connect Drive" CTA and again at 95 %; nothing is
    blocked, and a push that no longer fits is refused before it writes anything (D16)
  - `capabilities = { heavyTier: false, maxLightBytes: 102_400 }`
- `src/sync/merge.ts` — the provider-agnostic 3-way merge engine (rules in §6). Deterministic:
  `merge(base, local, remote)` is a pure function returning `{ merged, conflicts }`.
- `src/sync/engine.ts` — the orchestrator: triggers (local change debounced 3 s; `storage.onChanged`
  from a remote device; `chrome.runtime.onStartup`; SW wake; manual "Sync now"), the state machine
  (`idle → peeking → pulling → merging → pushing → idle|conflict|error`), and a single-flight lock.
- `src/sync/base.ts` — merge-base persistence (`vm.base`, encrypted with `k_items`).
- Conflict UI (`src/manager/conflicts/`) — a dedicated view: per-item side-by-side diff (field-level),
  "keep mine" / "keep theirs" / "keep both (duplicate)" per conflict, plus batch actions. Conflicts
  block nothing else: the rest of the vault stays usable, with a persistent banner.
- Sync status UI: last-synced time, provider name, pending/queued state, quota bar, error surface with
  a plain-language explanation and a retry button.
- `docs/ARCHITECTURE.md` §6 filled in with the final algorithm and the worked examples.

**Out of scope:** Drive, thumbnails, provider migration UI (Phase 10 adds the second provider).

**Tests** — the deepest test set in the project.
- **Merge engine table tests** (≥ 30 cases): add/add same id, add/add different ids, edit/edit disjoint
  fields, edit/edit same field, edit/delete, delete/delete, move/rename, tag union with removals,
  folder deleted on one side with a child added on the other, tombstone vs resurrection.
- **Property tests**: `merge` is commutative in outcome (`merge(b,l,r)` and `merge(b,r,l)` differ only
  in conflict `side` labels), idempotent (`merge(m,m,m) === m`), and never loses an item that exists
  in `local` or `remote` and is not tombstoned.
- **Two-device simulation** (`test/integration/two-device-sync.test.ts`): two `VaultRepository`
  instances over one shared mock `storage.sync`; scripted interleavings including offline periods,
  simultaneous edits, and a mid-push crash. Assert convergence: both devices reach byte-identical
  bucket sets after a final sync.
- **Fuzz**: 200 randomized operation interleavings; assert convergence and no data loss.
- Quota: filling to 95 % reaches the second warning; exceeding a per-item cap splits into parts
  correctly; write-rate limiter never exceeds the budget under a burst of 500 rapid edits.
- Crash safety: kill the process between "push buckets" and "push meta" → next sync detects the
  inconsistency via bucket tags and recovers without loss.

**Definition of done**
- [ ] Two real Chrome profiles signed into the same Google account converge (manual verification
      written up in the commit message — there is no PR to record it in).
- [ ] Every merge table case and both property tests pass; fuzz run of 200 iterations is clean.
- [ ] Coverage on `src/sync/**` ≥ 90 %/85 %.
- [ ] The write-rate limiter is proven not to exceed Chrome's quotas under burst.
- [ ] The documented bookmark ceiling in README/ARCHITECTURE matches a measured fixture.

**Git:** this is the one phase worth isolating on a branch — `feat/phase-7-sync-chrome` off `dev`,
merged back with `--no-ff` — because it is the highest-risk work in the project and a clean revert
point is worth the ceremony. Commit `7a` (merge engine + tests) and `7b` (provider + engine + UI)
separately. Tag `phase-7-done` on `dev` after the merge.

---

## Phase 8 — Export, import, and native-bookmark import

**Goal:** the user can get data out and in — including off Chrome entirely. Also the disaster-recovery
story for a corrupted vault.

**Depends on:** Phase 7.

**In scope**
- `src/io/export-encrypted.ts` — `.vmv` file format (spec in
  [ARCHITECTURE §11](docs/ARCHITECTURE.md#11-portable-file-format)): a self-describing container with
  its own KDF header (the export password may differ from the vault password — default is "use my
  vault password", with an explicit "use a different password" option), the full light tier, and
  optionally the heavy tier. Downloaded via an object URL + `<a download>` (no `downloads` permission).
- `src/io/import-encrypted.ts` — password prompt, decrypt, validate, migrate schema if older, then a
  **preview** step (N bookmarks, M folders, date range) and a mode choice: **Merge** (uses the Phase-7
  merge engine with an empty base → adds and conflicts, never destroys) or **Replace** (double
  confirmation, keeps a one-shot local rollback snapshot for 24 h).
- `src/import/native-bookmarks.ts` — requests the optional `bookmarks` permission in context; renders
  the native tree with checkboxes; imports the selection into the vault preserving folder structure;
  then **offers** (never automatically) to delete the native copies, explaining that deleting them is
  precisely what removes those URLs from the omnibox. Deletion is a separate, explicit second step
  with its own confirmation and a summary of exactly what will be removed.
- Import/export progress UI for large vaults; all work chunked so the UI never blocks > 50 ms.

**Out of scope:** Drive.

**Tests**
- `.vmv` round-trip: export → import into a fresh vault → deep-equal item sets (modulo `rev`).
- Wrong export password → `WrongPasswordError`, no partial state written.
- Truncated/tampered `.vmv` → `CorruptVaultError`, vault untouched.
- Cross-schema: a v1-era `.vmv` fixture imports and migrates.
- Merge-mode import reuses the Phase-7 engine and produces conflicts, not overwrites.
- Native import: mocked `chrome.bookmarks` tree → correct vault structure; deletion step is a
  separate call that does nothing unless explicitly invoked (**INV-5**: `chrome.bookmarks` is only
  ever read here, plus the explicit delete).

**Definition of done**
- [ ] Export → wipe → import restores a vault bit-for-bit (contents, not ciphertext).
- [ ] A replace-mode import cannot be applied without the typed confirmation.
- [ ] Native import + optional native deletion verified manually against a real profile; the manual
      check is written up in the commit message.

**Git:** direct commits on `dev`. When every Definition-of-done item is true, tag `phase-8-done` and push.

---

## Phase 9 — Onboarding, settings, history hygiene

**Goal:** the two high-consequence facts are impossible to miss, and the omnibox-via-history leak is
closed.

**Depends on:** Phase 5 (functionally) / Phase 8 (ordering).

**In scope**
- `src/manager/onboarding/` — a 5-step first-run flow on `manager.html?onboarding=1`, opened on
  `chrome.runtime.onInstalled` (reason `install`):
  1. **What VaultaMark is** — one screen, the omnibox premise.
  2. **Create your master password** — strength meter, and a **typed** acknowledgement of
     "there is no recovery; if I lose this password my bookmarks are gone forever."
  3. **Allow in Incognito** — why it is needed, the copy-able `chrome://extensions/?id=<id>` link,
     a live status indicator with a Re-check button, and a "skip for now" that leaves a persistent
     nudge in the manager.
  4. **Choose your sync tier** — Chrome sync (default; zero config; ~600 bookmarks; **no
     thumbnails**) vs Google Drive (opt-in later; large vaults; **thumbnails**). Explicit tradeoff
     table. Drive is offered but deferred to Phase 10 in the code — until then the card is present
     and marked "coming in the next release" (**or**, if Phase 10 has landed, fully wired).
  5. **One thing Chrome still remembers** — typed URLs live in history and can autocomplete even
     when nothing is bookmarked → offer the history-cleanup tool.
     - **Amended after Phase 11** (maintainer-reported): this step originally had a second card
       about Chrome's URL-prediction service, with a copy-able `chrome://settings/?search=autocomplete`
       address and instructions to turn off "Autocomplete searches and URLs". It is **removed**. It
       was the only card in the flow with no control on it, and it could not have one — the setting
       is Chrome's, and we can neither set it nor check afterwards whether the instruction was
       followed. The threat is real and is stated in `docs/PRIVACY.md`, which is where a statement
       that cannot be a control belongs. See ARCHITECTURE §12.4.
  Re-runnable any time from Settings → "Replay onboarding".
- `src/background/history.ts` —
  - **Clear history for vaulted domains**: requests the optional `history` permission in context,
    computes the distinct registrable domains in the vault (locally, from the decrypted set — never
    transmitted), and calls `chrome.history.deleteUrl`/`search`-and-delete per domain. Shows a
    dry-run count first ("this will remove 143 history entries across 27 domains"), then executes.
    Never touches non-vaulted domains.
  - **Quick-close** (optional, **off** by default, own shortcut Ctrl+Shift+X): close the active tab
    and delete that domain's history entries in one keystroke. Requires `history`. A settings note
    explains that this deletes real history, not just vault-related entries.
  - A scheduled option: "clean vaulted domains from history on every lock" (off by default).
- Settings page completion: sync section (provider, status, quota), privacy section (history tools,
  URL-prediction reminder with the deep link), security section (idle timeout, lock on blur, require
  password after restart, change password, destroy vault), about section (version, license, links to
  SECURITY.md and PRIVACY.md).
  - **Amended during Phase 9, twice.** "Require password after restart" is *not* a setting and cannot
    be one: the unlocked key lives in `chrome.storage.session`, which is memory-backed and emptied
    when Chrome exits (D14), so the vault locks on restart whatever anyone ticks. A toggle that could
    only ever be on is a lie about how much control the user has, so the security section states the
    fact instead. And the About section carries **no links**: INV-3 forbids any absolute URL in the
    shipped package that is not on `build/url-allowlist.json`, and widening an invariant that exists
    to keep exfiltration paths out of the build in order to make an About box clickable is the wrong
    trade. The substance travels instead of the link — the policy in four sentences, the security
    posture in three, and the repository named rather than addressed.
  - **Amended again after Phase 9** (maintainer-reported): the URL-prediction reminder is on
    onboarding step 5 only, and no longer duplicated in the privacy section. It is a one-time
    instruction to change something in Chrome, not a control this extension owns — a permanent copy
    of it among the toggles is a section that can never be finished. **Amended once more after
    Phase 11**: by the same argument taken to its end, it is not in onboarding either. It is gone
    from the product. See ARCHITECTURE §12.4.
  - **Amended after Phase 11** (maintainer-reported), two things in the same report. **Destroy vault
    clears the sync backend too**, by default, with a checkbox to leave the copy for another
    computer: the old behaviour left the encrypted copy in `storage.sync`, so the profile was
    immediately offered the vault it had just destroyed, and a replacement made with the same
    password deadlocked against it on `VaultMismatch` forever. And **the sync section carries the way
    out of that mismatch** — "Overwrite the synced copy with this vault" — because the error was
    reported on the toolbar's sync status, which is itself the Sync-now button, so the only thing
    anyone could click retried the merge that cannot work. See ARCHITECTURE §5.1 and §6.5.1.
  - **Amended once more after Phase 11** (maintainer-reported, 2026-08-12): one way out is not
    enough, and on the Drive path there was none at all. A mismatch is a question with **two** right
    answers, and the one that was missing is the one the common case needs — keep the vault that is
    in sync, not the one that is here. It is the answer for a profile whose `storage.local` went away
    (a reinstall, an extension id that changed with a build variant) and made a new vault with the
    same password, which is a *new* vault and can never open the synced bytes. So the sync section
    now offers "Use the synced vault on this computer" (`ADOPT_REMOTE_VAULT`) beside the overwrite,
    a refused Drive connection offers both where it reports the refusal, and the message that
    reported it stopped claiming the other vault has "another master password" — it usually does not.
    That also closes a gap nothing had ever scoped: a second computer could not join a vault living
    in Drive, because adoption from an empty profile reads the backend out of `vm.settings`, which is
    `chrome` until a migration succeeds — and the migration is what the mismatch refuses. See
    ARCHITECTURE §6.5.1 and §6.6.
- `docs/PRIVACY.md` finalized (what we store, where, what we never send, the Drive exception, no
  telemetry) — this is the URL that goes in the Store listing.

**Out of scope:** Drive, thumbnails.

**Tests**
- Onboarding state machine: steps advance/rewind, the no-recovery step cannot be passed without the
  exact typed string, incognito status re-checks live, and completion is persisted so it does not
  re-run.
- History: domain extraction handles eTLD+1 correctly — the decision is already made in
  [ARCHITECTURE §12.1](docs/ARCHITECTURE.md#121-registrable-domain-extraction) (bundle the Public
  Suffix List, generated by a committed script, never fetched at runtime); test `co.uk`, `com.au`,
  `github.io`, and plain `.com`. Dry-run count matches the executed deletions; non-vaulted domains
  are never passed to `history.deleteUrl` (assert the exact call list).
  - **§12.1 amended during Phase 9**: it said "ICANN section only", and `github.io` — named right
    here — is a PRIVATE-section rule. Both sections are bundled; the reasoning is in §12.1.
- Optional permission flow: denial is handled gracefully and the feature stays disabled without errors.
- E2E: fresh profile → onboarding appears → complete it → it never appears again.

**Definition of done**
- [ ] A fresh install walks a user through incognito + no-recovery + sync-tier without them being able
      to skip the no-recovery acknowledgement.
- [ ] History cleanup shows an accurate dry-run and deletes only vaulted domains.
- [ ] `docs/PRIVACY.md` is publishable as-is.

**Git:** direct commits on `dev`. When every Definition-of-done item is true, tag `phase-9-done` and push.

---

## Phase 10 — DriveSyncProvider

**Goal:** opt-in sync through the user's own Google Drive, with metadata-only freshness checks and
clean two-way migration. Unlocks the heavy tier for Phase 11.

**Depends on:** Phase 7 (merge engine, interface), Phase 9 (settings surface).
**Specs to read:** [ARCHITECTURE §6](docs/ARCHITECTURE.md#6-sync-and-merge), [§13 Drive integration](docs/ARCHITECTURE.md#13-drive-integration).

**In scope**
- `src/sync/drive/auth.ts` — `chrome.identity.getAuthToken({ interactive })` with the `drive.file`
  scope only; `removeCachedAuthToken` + retry on 401; `launchWebAuthFlow` + PKCE fallback for
  profiles not signed into Chrome; token never persisted by us.
- `build/manifest.ts` gains `oauth2: { client_id, scopes: ["https://www.googleapis.com/auth/drive.file"] }`
  and a documented `key` field for a stable unpacked extension ID during development
  (instructions in [RELEASE §5](docs/RELEASE.md#5-google-cloud--oauth-setup)).
- `src/sync/drive/api.ts` — a thin Drive v3 client: `files.list` (find our folder/file by name within
  `drive.file` visibility), `files.create` (multipart, with `appProperties`), `files.update`
  (media upload + `appProperties`), `files.get` with `fields=` for metadata-only reads. Exponential
  backoff on 403 `rateLimitExceeded`/`userRateLimitExceeded` and 5xx; respects `Retry-After`.
- `src/sync/drive/provider.ts` — `DriveSyncProvider implements SyncProvider`:
  - layout `/VaultaMark/vaultamark-vault.vmv` (light tier) + `/VaultaMark/thumbs/t_<id>.vmt`
  - `peek()` = one metadata-only `files.get?fields=modifiedTime,version,md5Checksum,appProperties`
  - optimistic concurrency via `appProperties.vmRev` + `If-Match` on `etag` where supported;
    mismatch → `PreconditionFailed` → the engine re-merges
  - `capabilities = { heavyTier: true, maxLightBytes: 50 * 1024 * 1024 }`
  - `disconnect()` revokes the token, clears cached ids, and **leaves the user's Drive files intact**
    (with an explicit optional "also delete the Drive copy" action)
- Wake-event freshness checks: `chrome.runtime.onStartup`, SW wake, `chrome.idle` state change to
  `active` (when the permission is granted), and after any local list change — each triggers `peek()`,
  never a blind download. Coalesced to at most one probe per 60 s.
- `src/sync/migration.ts` — provider switching per D24/§6, with a progress UI, verification step, and
  a rollback if verification fails.
- Settings → Sync: connect/disconnect Drive, show the Drive account email, "Sync now", last error,
  a link to the file in Drive, and a clear statement that VaultaMark can only see files it created.
  - **Amended after Phase 11** (maintainer-reported, 2026-08-10): a build with no OAuth client id
    said only that Drive was unavailable, which is true and useless to the one person who can change
    it — the maintainer, who is the only one who ever sees that state. It now renders the setup
    steps, this installation's extension id and the permitted scope, each with a Copy button, and
    `npm run dev-key` (`scripts/dev-key.mjs`) replaces the pack-extension-plus-OpenSSL recipe that
    RELEASE §5.4 used to prescribe for pinning the id. The two values are on screen because they are
    properties of the *running build*, and reading the id off `chrome://extensions` is the step
    people get wrong. **No link to the console**, by INV-3 — the same call as the About section
    (§12.4), and the panel says so rather than looking like it forgot.
  - The Google Cloud half cannot be automated at all, and that is worth stating once so it is not
    re-proposed: creating a project needs an authenticated console session, and the API that could
    do it needs credentials that do not exist until the project does.
- Offline behaviour: queue and retry; the UI shows "offline, changes are saved locally".
- **Settings travel with the vault.** `vm.settings` is per-profile today, so a second Chrome profile
  on the same Google account joins the synced vault (Phase 7, `repo.adopt`) and then starts from the
  defaults: theme, idle timeout, lock-on-blur, the tracking strip and the manager's column widths all
  have to be set again by hand. Maintainer-reported, 2026-08-02. It lands here rather than earlier
  because the fix is a *synced* settings record and this is the phase that already has to reason
  about a settings payload crossing a provider.
  - The record goes **inside the ciphertext**, not beside it. INV-6 is about vault *content* and a
    theme is not content — but `chrome.storage.sync` is replicated by Google whatever it holds, and
    "which of our users leaves the vault unlocked forever" is not a fact worth publishing in the
    clear when encrypting it is free. It merges last-writer-wins per field on `updatedAt`; there is
    no conflict UI for a preference.
  - Two exclusions, and they are the reason this is a design item rather than a one-line move:
    `sidebarWidth`/`detailWidth` describe a *screen*, so a laptop must not inherit a desktop's
    column widths, and `providerId` describes *this profile's* connection, so syncing it would tell
    a profile with no Drive token to use Drive. Both stay in the local `vm.settings`, which
    therefore does not go away — it becomes the per-device half of a two-part record.
  - A profile that has not adopted a vault has nothing to sync settings with; the local file is the
    whole story there, exactly as now.

**Out of scope:** thumbnails (Phase 11) — but `putThumb`/`getThumb` are implemented and tested here
so Phase 11 only adds capture and UI.

**Tests**
- `test/unit/sync/drive/*` against a mocked `fetch`: auth retry on 401, backoff on 403/5xx,
  metadata-only `peek` (assert the request has a `fields` param and no media download), multipart
  create, `appProperties` round-trip, `PreconditionFailed` on `vmRev` mismatch.
- The Phase-7 merge and two-device tests are **re-run against `DriveSyncProvider`** using the mock —
  proving the abstraction holds (this is the real payoff of the interface).
- Migration: chrome → drive → chrome preserves every item; a drive vault too large for `storage.sync`
  blocks the reverse migration with an actionable message.
- **INV-4**: the only hosts contacted are `www.googleapis.com` and `accounts.google.com`; with Drive
  disconnected, zero requests are made (Playwright route interception).
- Manual verification against a real Drive account, written up in the commit message (a mocked-only
  Drive integration is not sufficient evidence).

**Definition of done**
- [ ] A real Google account connects, syncs, and converges across two profiles.
      **Maintainer's, and the reason this phase is not tagged.** Playwright cannot sign into Google
      and a mocked `fetch` proves the client is right without proving Google agrees. Procedure:
      [DEVELOPMENT §5.4](docs/DEVELOPMENT.md#54-drive-sync-by-hand).
- [x] `peek()` costs one request and no payload download when nothing changed.
      (`test/unit/sync/drive/provider.test.ts`, asserted against the mock's `fields=` projection —
      a probe that forgot it would come back with the payload and the test would see it.)
- [x] Migration both directions verified, against a mocked Drive
      (`test/integration/provider-migration.test.ts`): round trip preserves every item, a vault too
      large for `storage.sync` blocks the reverse with a count, and a failed verification flips
      nothing. Against a **real** account it is part of the manual pass above.
- [x] INV-4 test passes with Drive both on and off. Off: `popup.spec.ts` / `manager.spec.ts`
      route-intercept and assert zero requests. On: `test/unit/sync/drive/hosts.test.ts` runs the
      whole lifecycle and checks every host against `build/url-allowlist.json` itself.
- [x] Only `drive.file` is ever requested (asserted against the manifest in
      `test/unit/build/manifest.test.ts` and against the `getAuthToken` call in
      `test/unit/sync/drive/auth.test.ts`).
- [x] A second profile that adopts the vault inherits the synced settings, and keeps its own column
      widths and its own provider (`test/integration/adopt-synced-vault.test.ts`).

**Deviations, recorded rather than left in the code**

- **The Drive container is JSON**, `{ v, header, buckets: { "<i>": "<base64url>" } }`, which the spec
  did not pin down. It trades about a third in size for a file a person can open — §13.3 makes a
  point of the vault being user-visible, and a user-visible opaque blob is only half of that. Written
  up in [ARCHITECTURE §13.3](docs/ARCHITECTURE.md#133-file-layout).
- **`vm.baseMeta` is rewritten rather than reset** at the flip (§6.6 step 3). Resetting it means the
  next sync reads every item as a local add and pushes the whole vault back at the backend it just
  came from; writing the base we have *just verified* is the same end state, one round trip earlier.
- **`build/url-allowlist.json` gained `https://oauth2.googleapis.com/`** — the OAuth token endpoint,
  which is a different host from the Drive API and is reached only by the PKCE fallback. INV-3's
  prose already covers it (`googleapis.com`); the concrete prefix list did not.
- **A build with no `VM_OAUTH_CLIENT_ID` emits no `oauth2` block at all.** Chrome treats a malformed
  one as a manifest error and refuses to load the extension, so an empty client id would break every
  source build. The settings screen says Drive is unavailable instead.
- **`SCHEMA_VERSION` was not bumped for the synced settings record.** It is an additive optional
  field in bucket 0's payload that older builds ignore, there is no item shape for a migration to
  change, and an empty record is left out entirely so an untouched vault seals byte for byte what it
  sealed before. Reasoning in [ARCHITECTURE §3.2](docs/ARCHITECTURE.md#32-bucket-plaintext).

**Git:** direct commits on `dev`. When every Definition-of-done item is true, tag `phase-10-done` and push.

---

## Phase 11 — OG-image thumbnails (heavy tier)

**Goal:** Discord-style previews, captured once at add-time, encrypted, never re-fetched while
browsing, and gracefully absent everywhere they are unavailable.

**Depends on:** Phase 10.
**Specs to read:** [ARCHITECTURE §14 Thumbnails](docs/ARCHITECTURE.md#14-thumbnails).

**In scope**
- `src/content/og-capture.ts` — injected via `chrome.scripting.executeScript` under `activeTab` at
  add-time only. Reads, in order: `og:image:secure_url`, `og:image:url`, `og:image`,
  `twitter:image`, `twitter:image:src`; plus `og:title`, `og:description` (each truncated: title
  300 chars, description 600 chars). Resolves relative URLs against the document base. Then
  **fetches the image in page context** (`fetch(url, { credentials: 'omit', mode: 'cors' })`),
  aborting above 5 MB, and transfers the bytes to the SW. On any failure: returns metadata only, no
  thumbnail, no retry, no error surfaced beyond a subtle "no preview available" state.
- `src/thumbs/validate.ts` — treat everything from the page as hostile: require `https:`; reject
  `localhost`, `127.0.0.0/8`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `::1`, `fc00::/7`,
  and any non-DNS host literal; reject `data:`, `blob:`, `javascript:`; require a decodable image
  and a sane content type; cap declared and actual bytes at 5 MB; cap decoded dimensions at
  10,000×10,000 (decompression-bomb guard); reject SVG entirely (script vector).
- `src/thumbs/process.ts` — `createImageBitmap` → `OffscreenCanvas` → longest edge ≤ 320 px
  (never upscale) → `convertToBlob({ type: 'image/webp', quality: 0.75 })`, with a quality
  step-down loop until ≤ 40 KB; JPEG fallback if WebP encoding is unavailable. Re-encoding through
  the canvas strips all metadata (EXIF/GPS) by construction — state this in the docs.
- `src/thumbs/store.ts` — the heavy tier: seal with `k_thumbs` (AAD `{v, 'thumb', itemId}`), write to
  `storage.local` under `vm.thumbs.<itemId>` **and** push to the provider when
  `capabilities.heavyTier`. An LRU cap on the local cache (**8 MB** for 1.0 — we do not request
  `unlimitedStorage`; see [ARCHITECTURE §5.1](docs/ARCHITECTURE.md#51-chromestoragelocal--the-working-copy))
  with eviction by last-viewed; Drive is the system of record, so eviction costs a re-fetch, not
  data. Deleting an item deletes its thumbnail locally and remotely.
- **Tier gating:** with `ChromeSyncProvider` active, thumbnails are **not captured at all** (no
  wasted work, no local-only data that will never sync) — unless the user opts into
  "keep thumbnails on this device only", which is offered once, in context, with an explanation.
  With Drive active, capture is on by default.
  - **Deviation, recorded in ARCHITECTURE §14.4:** the offer is made on the first *save from the
    popup*, not on "the first bookmark that has an OG image". Knowing whether a page has one means
    injecting a script into it, and the gate is that nothing is injected — which is what the test
    below asserts. The two gestures with no window (keyboard shortcut, context menu) never offer.
- UI: an **eye** icon on rows that have a thumbnail → opens a preview anchored to the row; a hover
  preview (200 ms delay, respects `prefers-reduced-motion`, disabled on touch); a "Refresh preview"
  action that states plainly that it must open the page to re-capture, and does so only on that
  explicit click. **Never** automatic, never in the background.
  - **Deviation, recorded in ARCHITECTURE §14.5: the row preview is a floating card, not an inline
    expansion.** The manager's list is windowed with one fixed row height that the scroll arithmetic
    multiplies by; a row that grew to hold a picture would put every row below it at the wrong
    offset. The detail pane's preview *is* inline — it is not windowed.
  - **Deviation, recorded in ARCHITECTURE §14.5: only the popup can finish a refresh.** Re-capturing
    needs `chrome.scripting` in the page, which needs a host permission or an `activeTab` grant, and
    `activeTab` comes only from a gesture on that tab. So the popup offers "Refresh preview" when the
    page in front of it is already vaulted (that click is the gesture), and the manager's detail pane
    opens the page and says to use the toolbar button there. The originally specified version —
    manager opens an incognito window, injects, closes — is not implementable without adding a broad
    optional host permission, which D26 does not contain and INV-9 would not let in quietly.
- **Graceful absence:** a device that cannot reach the bytes shows favicon + title for items whose
  `thumb` metadata exists but whose bytes are unavailable, with a quiet note that the preview
  picture is not on this computer. No layout shift, no spinner that never resolves, no error toast.
  (Originally "preview stored in Drive", which a local-only preview on the Chrome tier made false —
  ARCHITECTURE §14.5.)
- Schema: `thumb` metadata already exists in v2 (Phase 3), so no schema bump — verify and record that.

**Out of scope:** screenshots of any kind, browse-time fetching of any kind, background re-capture.
Also **not built: the opt-in extension-origin fetch** named in ARCHITECTURE §14.1 and risk R5. It is
absent from this phase's in-scope list, and it needs a host permission broad enough to fetch from any
origin — which D26's permission table does not contain. Building it starts with a PLAN change.

**Tests**
- `validate.ts` table test: ≥ 25 hostile inputs (private IPs, SVG, `data:`, oversized declared
  length, wrong content type, redirect to http, 10 MB payload) each rejected with the right reason;
  valid https JPEG/PNG/WebP accepted. — `test/unit/thumbs/validate.test.ts`, 54 cases.
- `process.ts`: a 4000×3000 fixture downscales to ≤ 320 px longest edge, ≤ 40 KB, correct aspect
  ratio; a 100×80 fixture is **not** upscaled; the quality step-down loop terminates. —
  `test/unit/thumbs/process.test.ts` against the injected `ImageOps` seam (`createImageBitmap` and
  `OffscreenCanvas` do not exist in Node), and `test/e2e/thumbs.spec.ts` against a real 4000×3000
  JPEG in Chromium.
- Metadata stripping: a fixture with EXIF GPS produces output containing no EXIF marker. —
  `test/e2e/thumbs.spec.ts`; the source carries a planted sentinel inside a real APP1 segment, and
  the test asserts the sentinel is in the input and gone from the output.
- `store.ts`: thumbnails are encrypted at rest (**INV-6** extended — no image magic bytes appear in
  any stored value); LRU eviction respects the cap; item deletion removes both copies. —
  `test/unit/thumbs/store.test.ts`, against a real `VaultRepository` cipher.
- Tier gating: with `ChromeSyncProvider` and the opt-in off, capture is never invoked (assert the
  content script is not injected). — `test/unit/background/thumbs.test.ts`, asserting on
  `chrome.scripting.executeScript` itself, and again in `test/e2e/thumbs.spec.ts`.
- **INV-4 re-verified**: browsing a vault full of thumbnails issues zero network requests. —
  `test/e2e/thumbs.spec.ts` aborts and records every http(s) request in the context.
- E2E: add a page with an `og:image` → the eye icon appears → expanding shows the image → the bytes
  become unavailable → the row degrades to favicon without errors. — `test/e2e/thumbs.spec.ts`.
  The fixture server was not needed: the image never crosses the network in the product either (the
  page fetches it and hands the bytes over), so the harness hands them over at the same boundary,
  which also lets the whole test run under the INV-4 trap.

**Definition of done**
- [x] Thumbnails appear for real sites with OG images when Drive is connected. — the pipeline is
      proven end to end in Chromium (`test/e2e/thumbs.spec.ts`); **a real Google account with Drive
      connected is the maintainer's manual pass**, for the same reason Phase 10's is: Playwright
      cannot sign into Google. Procedure in DEVELOPMENT §5.5.
- [x] Zero network requests while browsing (measured, INV-4). — `test/e2e/thumbs.spec.ts`.
- [x] No plaintext image bytes anywhere in storage or on Drive (INV-6). —
      `test/unit/thumbs/store.test.ts`.
- [x] All hostile-input cases rejected. — `test/unit/thumbs/validate.test.ts`.
- [x] Degradation on a Drive-less device is visually clean. — `test/e2e/thumbs.spec.ts`.

**Git:** direct commits on `dev`. When every Definition-of-done item is true, tag `phase-11-done` and push.

---

## Phase 12 — Hardening: E2E suite, performance, accessibility, security review

**Goal:** turn a feature-complete build into a shippable one.

**Depends on:** Phase 11.

**In scope**
- Full Playwright E2E suite covering the user journeys end to end: first run → onboarding → create
  vault → add via all four entry points → search/tag/folder → open in incognito (spy-asserted) →
  lock/unlock → export/import → connect Drive (mocked API, real extension code path) → conflict
  resolution → thumbnails. Run in CI on every push to `dev`.
- Performance budgets, enforced in CI (`scripts/check-budgets.mjs`):
  popup first paint < 100 ms; SW cold start < 50 ms; unlock (excluding KDF) < 200 ms for 1,000 items;
  total zip < 400 KB; largest single JS chunk < 150 KB.
  **Amended during Phase 12: the last one is two numbers.** "Largest single JS chunk < 150 KB" was
  written before the code it would measure existed, and `background.js` is 307 KB. The measurement
  says why: 147 KB of it is one string literal (the bundled public-suffix list, §12.1) and 6 KB is
  another (the common-password list), leaving 161 KB of code for the entire feature set in a file
  that **may not be split** — ARCHITECTURE §2, a service worker that code-splits will eventually
  `import()` a chunk after being torn down. There is no arrangement of the same code that passes.
  The property the number was a proxy for is parse-and-evaluate cost at cold start, which is
  measured directly at 50 ms and is green (the PSL's own module-eval cost was measured at 0.06 ms —
  it is newline-joined strings that become sets lazily), and the download cost is the zip budget,
  which the package uses 156 KB of its 400 KB. So **150 KB is kept unchanged for a document's
  JavaScript** — what a page parses before it paints, which is what it was about, and where
  `manager.js` sits at 76 KB — and the worker takes a ceiling of its own at **340 KB**. If it ever
  needs to shrink, the PSL is the obvious 147 KB: it can ship as a package asset read with
  `fetch(chrome.runtime.getURL(…))` at first use, which is an extension-origin read and not network
  traffic (INV-4 is unaffected). Deliberately not done in this phase, which hardens rather than
  reworks proven Phase 9 code.
  **Done on 2026-08-24, after 1.2.0.** The paragraph above wrote the escape hatch and the release
  spent the room it was holding: 1.2.0 shipped the worker at 327.7 KB with 12 KB to spare, having
  cost 16 KB itself. The list moved to `public/public-suffix-list.txt`, the worker measures
  **178.8 KB**, and the ceiling is ratcheted to **220 KB** — the same ~40 KB of room 340 KB was
  drawn to leave. ARCHITECTURE §12.1 carries the three properties that make it safe.
  **Raised to 225 KB on 2026-12-10** (maintainer decision): the fixes from the review after 1.2.3
  took the worker to 214.3 KB with about 5 KB still to land, one of them the image-header check of
  §14.2. Five more KB was preferred to dropping that check.
- Bundle analysis committed as a report artifact; tree-shaking verified; dead code removed.
- Drag-and-drop reordering and re-parenting in the folder tree and list (the one optional feature
  promoted into 1.0 because the manager feels incomplete without it), with full keyboard equivalents.
  **Amended after 1.2.3** (maintainer decision, 2026-12-07): the tree is drawn A–Z and always was,
  so its reordering moved folders nowhere it could show. The tree keeps re-parenting (a drop onto a
  folder) and loses reordering; a folder's place among its siblings is set in the list
  (ARCHITECTURE §5.1).
- Accessibility: axe clean on every page, keyboard-only walkthrough documented, screen-reader labels
  for the tree/list/dialogs, `prefers-reduced-motion` respected everywhere.
- Error handling sweep: every `catch` produces a user-comprehensible message; no raw stack traces in
  the UI; a "copy diagnostics" button that produces a **redacted** report (no URLs, no titles, no
  tokens) for bug reports.
- Internationalization scaffolding: all user-facing strings moved to `_locales/en/messages.json`
  (English only for 1.0; the structure makes translation a PR).
- Security self-review against `docs/THREAT_MODEL.md`: a written checklist, each item ticked with a
  reference to the code or test that satisfies it. Run `/security-review` on the accumulated diff.
- `docs/THREAT_MODEL.md` finalized (expanded from ARCHITECTURE §8).
- **Dependency advisory sweep — do this first, before anything else in this phase.** Clear the whole
  Dependabot backlog in one deliberate change instead of merging bot PRs as they arrived (§0, R11).
  The **Vite, Vitest and ESLint majors are taken together**, because they are one interlocking
  toolchain: bump them, update **D2, D5 and D6** in §2.1 in the same commit, re-verify
  `build/mv3-plugin.ts` against the new Vite plugin API (`enforce`, `generateBundle`, lib-mode
  `fileName` and `build.modulePreload` have all moved between majors), and get the full suite green
  before touching the E2E work below. Record the result in `CHANGELOG.md`.
  Two triggers to **bring this forward** into an earlier phase: `npm audit` reporting a High on a
  path the build or CI actually executes, or any phase introducing a real dev server. Every
  advisory seen up to Phase 1 was dev-server-only and therefore inert here — `npm run dev` is
  `vite build --watch`, never `vite serve` — and that reasoning stops holding the moment a server
  exists.

**Out of scope:** new features.

**Tests:** the E2E suite is the deliverable. Plus budget checks and the a11y sweep.

**Definition of done**
- [x] Full E2E suite green in CI, < 10 min wall clock. — 27 tests across 10 specs, 2¼ minutes
      locally (~6½ on a runner). `journey.spec.ts` is the whole arc in one profile;
      `large-vault.spec.ts` was split out of `manager.spec.ts` because it passed alone and failed in
      sequence, which was a shared fixture rather than a product fault.
- [x] All performance budgets met and enforced. — `scripts/check-budgets.mjs` on every
      `npm run verify`; popup first paint in `test/e2e/budgets.spec.ts` (28 ms / 100 ms). The
      single-chunk budget became two numbers; the amendment and its reasoning are in "In scope".
- [x] Zero critical/serious axe violations on every page. — twelve *documents*, not two pages:
      `test/e2e/a11y.ts` called from `manager`, `popup` and `onboarding` specs.
- [x] Security checklist complete, with every item traced to code or a test. —
      `docs/THREAT_MODEL.md` §5, thirty-eight rows. `/security-review` over the phase's diff
      reported no HIGH or MEDIUM finding.
- [x] No user-facing string outside `_locales`. — INV-10, `scripts/verify-strings.mjs`.
- [x] `npm audit` reports no advisory, or each remaining one is recorded in the security checklist
      with a written reason for accepting it. No Dependabot PR is left open without a decision. —
      five advisories cleared to zero by the Vite 8 / Vitest 4 / ESLint 10 step.

**Git:** direct commits on `dev`. When every Definition-of-done item is true, tag `phase-12-done` and push.

---

## Phase 13 — Release engineering & 1.0.0

**Goal:** a tag on `main` produces a GitHub Release with a verified zip, and (behind an explicit gate)
a Chrome Web Store submission.

**Depends on:** Phase 12.
**Specs to read:** [docs/RELEASE.md](docs/RELEASE.md) in full — implement it.

**In scope**
- `.github/workflows/release.yml` — triggers on `push: tags: v*.*.*` **and** `workflow_dispatch`:
  1. verify tag is on `main` and matches `package.json` version (fail loudly otherwise)
  2. `npm ci` → `npm run verify` (lint, type-check, unit, integration, build, invariants)
  3. E2E suite
  4. `npm run zip` → `vaulta-mark-<version>.zip`
  5. compute and print SHA-256 of the zip; attach `SHA256SUMS`
  6. extract the matching `CHANGELOG.md` section for the release body
  7. create the GitHub Release with the zip + checksums attached
  8. **gated** Chrome Web Store upload: runs only when `workflow_dispatch` input `publish == 'true'`,
     using `chrome-webstore-upload-cli` with `EXTENSION_ID`, `CLIENT_ID`, `CLIENT_SECRET`,
     `REFRESH_TOKEN` from repository secrets; `--auto-publish` behind a second input
     `auto_publish` (default false → uploads a draft for manual submission)
- `scripts/release-notes.mjs` — extract a version's section from `CHANGELOG.md`.
- `scripts/check-version-sync.mjs` — `package.json` ⇄ tag ⇄ built manifest agreement.
- CHANGELOG finalized for `1.0.0`; `[Unreleased]` emptied.
- Store assets produced per `docs/STORE_LISTING.md`: 128×128 icon, five 1280×800 screenshots, a
  440×280 promo tile, short description (≤ 132 chars), full description leading with the five
  differentiators, single-purpose statement, and a per-permission justification string for each
  requested and optional permission (draft text lives in `docs/STORE_LISTING.md`).
- `docs/PRIVACY.md` published (GitHub Pages or a raw-file URL) and linked from the Store listing.
  **Done 2026-08-15**, by D36: the repository is public and Pages serves the document from
  `main`/`docs` at <https://zyndata.github.io/vaulta-mark/PRIVACY>. It had stood open since
  2026-08-14 by the maintainer's choice, blocking Store submission and nothing else, with the three
  ways out written up in RELEASE §8; publishing the repository took the first of them.
- README completed: badges (CI, release, license), install-from-Store link, build-from-source
  instructions, the reproducibility note (how to verify the published zip's hash against a local
  build), security policy link, and the differentiators up top.
- GitHub issues created for the post-1.0 backlog (B1–B9) — [#18–#26](https://github.com/zyndata/vaulta-mark/issues?q=label%3Apost-1.0), §5.
- Release `1.0.0`: `git checkout main && git merge --no-ff dev`, push, annotated tag `v1.0.0`, verify
  the GitHub Release, then the **manual first Store upload** (the API cannot create a new item);
  subsequent releases can use the gated automation.

**Tests**
- `scripts/*` unit tests (release-notes extraction, version-sync detection).
- A dry-run of the release workflow on a `v0.0.0-test` tag in a fork or with the publish gate off.

**Amendments made while building it**

1. **`check-version-sync.mjs` runs twice**, not once. The manifest leg needs a built `dist/`, and
   the tag-versus-`package.json` leg should fail in thirty seconds rather than after the suite. So
   the tag leg runs before the build and `--built` runs after it. Recorded in RELEASE §7.
2. **The `publish` job refuses a pre-release outright.** RELEASE §7 already said pre-releases are
   never uploaded — Chrome sorts `1.2.0.1` below `1.2.0`, so an uploaded rc makes the real release
   unpublishable — but nothing enforced it, and a `workflow_dispatch` form is exactly where that
   gets typed by mistake.
3. **RELEASE §7 no longer duplicates the workflow YAML.** §3's copy of `ci.yml` was a step out of
   date within one phase; the section keeps the normative part (what must be true, in what order,
   and the three gates) and points at the file for the mechanics.
4. **Screenshot 5 is the vault-creation screen, not the unlock screen.** Those are two screens: the
   unlock one is a password box, and the no-recovery warning — which is the stated reason for the
   shot — lives where the vault is created. Recorded in STORE_LISTING §1.
5. **`scripts/gen-brand-assets.mjs` and `scripts/capture-store-screenshots.mjs`** were not in the
   phase's file list, because "produce store assets" reads like a manual task. They are committed so
   that a retake is a command; the PNGs remain the deliverable, and neither script runs in `verify`.
6. **The privacy-policy hosting decision stood unresolved** at the close of the phase, by the
   maintainer's choice (2026-08-14). Everything that depended on a public repository was written and
   explicitly *cut* rather than left pointing at a 404: the Store's privacy-policy, support and
   homepage URLs, and the closing "open source" line of the detailed description. **Settled
   2026-08-15 by D36** — the repository is public, Pages serves the policy from `main`/`docs`, and
   all four are restored. STORE_LISTING §1 records the resolution.

**Definition of done**
- [x] A tag push produces a GitHub Release with the zip and checksums, without publishing to the
      Store. — built as `.github/workflows/release.yml`; every step that can be exercised without a
      tag on `main` is (`release-notes.mjs` against the real 1.0.0 section, `check-version-sync.mjs`
      both ways, `npm run zip` and its sha256). **The end-to-end proof is the release itself**, and
      so is the `v0.0.0-test` dry run the Tests list asks for: the job refuses any tag that is not
      an ancestor of `main`, and `main` is four phases behind `dev` until the release merge. A dry
      run that passed the ancestry check today would be building Phase-0 code.
- [x] `workflow_dispatch` with `publish: true` uploads a draft to the Store (verified once the item
      exists). — **verified 2026-08-18**, uploading `vaulta-mark-1.1.0.zip` as a draft against item
      `nfcfgnaefnkpmoiagnamdacpohifncpl`. It could not be verified before, because the API can only
      *update* an item and the item did not exist until it was uploaded by hand on 2026-08-15.
      The first dispatch **failed**, and usefully: the `publish` job had no `actions/checkout`, so
      `setup-node`'s `node-version-file: .nvmrc` found an empty workspace and the job died before
      the upload. It had never been runnable since this phase wrote it. That is the second finding
      of that exact shape in `release.yml` — the first was `softprops/action-gh-release` being
      refused at startup — and both say the same thing: **a release path is proven by dispatching
      it, never by a green build.** The human gate was observed working across both runs.
- [x] All four Store secrets documented end-to-end in `docs/RELEASE.md`, with screenshots-in-words
      for each Google Cloud step. — RELEASE §6.1–§6.5, including the two flags without which Google
      returns no refresh token and why a Testing-status consent screen expires one after 7 days.
- [x] `main` is protected exactly as `docs/BRANCH_PROTECTION.md` specifies. — **done 2026-08-15**,
      by the same decision that settled the privacy-policy URL. It genuinely could not be done
      before: measured 2026-08-14, both the rulesets API and the classic branch-protection API
      answered `403 Upgrade to GitHub Pro or make this repository public`, and the settings were not
      reachable from the UI either. Rulesets for `main`, `dev` and `release-tags` are applied with
      empty bypass lists. Applying them caught a Phase-0 error: "Require linear history" was
      documented ✅ and would have rejected the `--no-ff` release merge — a claim nobody could test
      while nobody could turn it on.
- [x] v1.0.0 tagged and released. — **done 2026-08-16.** `main` at `7ce1712`, annotated tag
      `v1.0.0`, `release.yml` green on its first real run, and a GitHub Release carrying
      `vaulta-mark-1.0.0.zip` (170,440 B) and `SHA256SUMS`. Published to the Chrome Web Store the
      same day. Four manual passes from earlier phases remain unrun (DEVELOPMENT §5.2–§5.5); they
      were never gates on the tag.

**Git:** direct commits on `dev`, tag `phase-13-done`. Then the release itself:
`git checkout main && git merge --no-ff dev -m "release: v1.0.0"`, push `main`, and push the
annotated tag `v1.0.0` — see [RELEASE §4](docs/RELEASE.md#4-cutting-a-release).

---

> **Phases 14–18 are post-1.0 work**, scoped by the backlog triage of 2026-08-19. Nine backlog
> issues and one maintainer proposal were reviewed one at a time; five items were accepted, three
> refused with their reasoning, three deferred without being refused. The phases below are the
> accepted five, ordered so that nothing is built twice. They ship together as **1.2.0**.

## Phase 14 — Backlog settlement and toolbar appearance

**Goal:** put the 2026-08-19 triage into the repository rather than leaving it in a conversation,
close what was refused with the reasoning attached, and land the smallest accepted item.

**Depends on:** nothing.
**Specs to read:** [THREAT_MODEL §4](docs/THREAT_MODEL.md) — one claim there stops being true in
this phase and is rewritten rather than deleted.

**In scope**

- **§5's post-1.0 table gains a decision column**, with the reason and not only the verdict. A
  backlog that records "no" without recording "because" invites the same conversation in a year.
  B1 accepted (Phase 15) · B2 accepted here · B3 deferred · **B4 refused** · B5 split, duplicates
  accepted (Phase 16) and dead links refused · **B6 refused** · **B7 refused** · B8 deferred ·
  B9 deferred.
- **Close #21, #23, #24** with the reasoning on them. Leave **#20, #25, #26** open — deferred is
  not refused, and an issue closed as "no" reads differently from one closed as "not now" to
  whoever finds it next. #22 stays open until Phase 16 closes it.
- **`src/css.d.ts`** containing `declare module '*.css';`. Harmless under TS 5.9 and it is the
  whole fix for the four `TS2882` errors measured under TS 7.0.2 on the side-effect CSS imports in
  `src/{manager/manager,popup/popup}.ts`. Deliberately **not** `vite/client` in tsconfig `types` —
  that list is scoped on purpose because `src/` ships to a browser. **PR #15 stays open**: the
  blocker is `typescript-eslint` refusing TS 7 outright, which takes `npm run lint` and therefore
  `npm run verify` with it, and that local run is the real gate (CI cannot block a push to `dev`).
  **Landed early** — the file went in with `bd69fc7` while chasing the bump, so this phase's job was
  to confirm it is the whole fix and to leave PR #15 parked, not to write it.
- **Toolbar appearance** (B2, #19) — a **manager** settings section, not the popup's. It is decided
  once, which is the line the 2026-08-17 pass drew when it moved *Opening and saving* out of a
  422-pixel column.
  - A choice of toolbar icon: **the current one as the default**, plus a small set of neutral
    alternatives. Rendered by `scripts/gen-brand-assets.mjs` through the same Playwright Chromium
    the real icons already use — a Node image library would rasterise differently from the browser
    that displays the result — at every size the manifest declares, and honouring that script's
    existing rule that 16/32 omit the keyhole slot.
  - Applied with `chrome.action.setIcon` / `setTitle` **from the worker, on startup, from
    `vm.settings`**. The worker dies every ~30 s; an icon set once is an icon lost.
  - The popup title is settable alongside it.
  - Both stay **local**, not synced — they describe a screen, the same reasoning that keeps
    `sidebarWidth` and `providerId` out of the synced record.
- **The name is "Toolbar appearance".** Not *disguise*, not *camouflage*, not *hide*. One sentence
  under the control says what does not change: the name in `chrome://extensions`, the extension id,
  and the Store listing. **The manifest cannot be rewritten at runtime**, so the honest version of
  this feature is a different icon and a different popup title, and it is described in exactly
  those words.
- **THREAT_MODEL §4** is rewritten where it says VaultaMark does not hide that a vault exists:
  icon and title are variable; name, id and listing are not, and cannot be.

**Out of scope:** anything touching `manifest.name`; any claim of concealment in UI, docs or the
Store listing; per-profile icons.

**Tests**
- Settings round-trip; the default is the current icon; a chosen icon survives a worker restart.
  — `test/unit/background/appearance.test.ts`, driving the restart through the chrome mock's
  `terminateWorker()`.
- E2E: choosing an alternative calls `chrome.action.setIcon` with the paths for every declared
  size. — `test/e2e/manager.spec.ts`.
- `verify:strings` green: new keys exist in `_locales`, none dead.

**Definition of done**
- [x] PLAN §5 records every decision with its reason; #21, #23, #24 closed; #20, #25, #26 open. —
      §5's backlog table has a decision column; the three refusals carry the reasoning on the issue
      as well as here, because an issue is where the next person looks.
- [x] `src/css.d.ts` exists; `npm run verify` green; PR #15 untouched and open. — the file landed
      early, in `bd69fc7`, staged ahead of the bump; this phase confirmed it is the whole fix and
      left the PR parked. The blocker is unchanged: `typescript-eslint` refuses TS 7 outright, which
      takes `npm run lint` and therefore `npm run verify` with it, and that local run is the real
      gate because CI cannot block a push to `dev`.
- [x] The icon can be changed from the manager and survives a worker restart. —
      `test/unit/background/appearance.test.ts` drives the restart through `terminateWorker()` plus
      a re-import over the same `storage.local`; `test/e2e/manager.spec.ts` asserts the real
      `chrome.action.setIcon` call, with a path for every size the manifest declares.
- [x] No user-facing text anywhere claims the extension can be hidden. — the section is called
      *Toolbar appearance*, `settingsToolbarUnchanged` says what does not change, and the E2E fails
      if that sentence leaves the screen. Nothing in `_locales`, the README or STORE_LISTING says
      disguise, camouflage, stealth or hide.
- [x] THREAT_MODEL §4 describes what is variable and what is not. — §4.7, plus a seventh accepted
      leak pointing at it and traced claim D5 in §5.6.

**What this phase learned, worth keeping.** The honest version of B2 is *smaller than what was
asked for*, and writing that down was most of the work: `manifest.name` is resolved by Chrome at
install time and no API rewrites a manifest field on a running extension, so "disguise" cannot be
delivered and the near-miss — a changed icon that a user reads as concealment — is worse than
nothing, because they act on the belief. That is the same shape as the `intent://` refusal in Phase
15, and it is why both are recorded rather than merely done.

Two smaller ones. `chrome.action`'s runtime icon lasts for the *browser session*, so a browser
restart, an extension reload and an update each revert it — the apply is therefore on the worker's
top-level evaluation, deferred past the cold-start budget, and not in `onStart()`. And the icons
are drawn by the *same* Playwright Chromium that draws the real ones and are committed as PNGs, so
regenerating them proved byte-identical output for `icon*.png` — the alternatives were added
without touching the four files the manifest already points at, or the Store assets.

**Git:** direct commits on `dev`. Tag `phase-14-done`.

---

## Phase 15 — QR code for a vaulted URL

**Goal:** move one address to a phone without typing it or mailing it to yourself — the usual
workaround, and the one that takes a vaulted URL out of the vault and leaves it in an inbox
forever.

**Depends on:** nothing.
**Specs to read:** [ARCHITECTURE §15](docs/ARCHITECTURE.md) (dependencies) — this phase adds the
first vendored third-party code in the tree; [THREAT_MODEL §4](docs/THREAT_MODEL.md).

**In scope**

- **A vendored encoder, not a hand-written one.** Kazuhiko Arase's `qrcode-generator` (MIT, 2009),
  **unminified**, with its copyright header intact, plus a hand-written `.d.ts`. It is source in
  the tree, not an npm runtime dependency, so **D4 holds**; ARCHITECTURE §15 gains an entry saying
  what it is, its licence, its measured size, and why it is not written here — Galois-field
  arithmetic and the error-correction block tables are not code worth owning, and a QR code either
  scans or it does not. MIT into GPL-3.0-only is compatible; the header stays.
  - A minified blob would be unauditable, in a project whose auditability is an argument it makes
    in public.
- **Loaded through `import('./…')` with a relative literal specifier.** The remote-code scanner
  permits exactly that shape and refuses computed or non-relative ones
  (`scripts/verify-no-remote-code.mjs`, rule `dynamic-import`), and Rolldown emits it as its own
  chunk — so the encoder is in neither the worker's cold-start graph nor the manager's first paint.
  Verify against the real `dist/`, do not assume.
- `src/ui/qr.ts` — modules to a `<canvas>`, with the quiet zone, sized to the dialog.
  Callback-injected like `incognito-prompt.ts` so it tests without a worker.
- The manager's detail pane gains **"Show QR code" beside *Open in incognito***, opening
  `openDialog`. **Deliberately not drawn until asked**: a permanently visible QR is a plaintext
  address on screen for anyone who glances at the monitor, which is the shoulder case the product
  exists for. Gated on an unlocked vault, like the address field itself.
- **The code carries the address and nothing else.** A title and a note would push it to version 40
  and produce a chessboard no phone reads reliably.
- One line under the code, in `_locales`: the scanned address opens on the phone in an ordinary tab
  and lands in that phone's history; copy it and paste it into a private tab if that matters.
- **No promise of incognito on the phone, anywhere.** Measured by the maintainer on 2026-08-19:
  Chrome for Android has no QR scanner in private tabs (Lens is disabled there), iOS has no URL
  scheme for private mode, and an `intent://` carrying `EXTRA_OPEN_NEW_INCOGNITO_TAB` is
  undocumented, scanner-dependent and **fails silently into an ordinary tab** — leaving the user
  believing they are private when they are not. That is worse than promising nothing, and it is the
  same failure mode B2 was refused a name over.
- **THREAT_MODEL §4** gains an accepted leak: a QR code is a deliberate export of one address out
  of the vault, and what the phone does with it is outside this product's boundary.

**Out of scope:** a QR for anything but one bookmark's URL; bulk QR; scanning a QR *into* the vault;
any attempt to influence what the phone does next.

**Tests**
- **Known-answer**, against published vectors — the standard `src/crypto/` holds for PBKDF2 and
  HKDF, and for the same reason: a wrong QR is not an error but a silent one, either unscannable or
  scanning to a truncated address. Cover a long URL with query parameters and a URL with non-ASCII
  (byte mode, UTF-8). — `test/unit/ui/qr.test.ts`.
- The encoder is **not** in an entry chunk, asserted against the real `dist/` through the machinery
  `scripts/check-budgets.mjs` already has for compressed entry sizes.
- E2E: unlock → open a bookmark → *Show QR code* → a canvas of the expected module count;
  a locked vault offers no such button. — `test/e2e/manager.spec.ts`.
- a11y: the dialog passes axe and the canvas carries an accessible name.
- `npm run verify:invariants` green — this phase contains the first deliberate `import(` in the
  codebase, so confirm the scanner accepts it rather than assuming it does.

**Definition of done**
- [x] A QR shown by the extension scans, on a real phone, to exactly the vaulted address. —
      **verified by the maintainer on 2026-08-20**, procedure in DEVELOPMENT §5.6. Nothing in the
      harness can point a camera at a screen, which is why this one item waited for a person. What
      *was* settled without one, and is what made the pass a confirmation rather than a discovery:
      `test/unit/ui/qr.test.ts` reads every symbol back with a decoder written from ISO/IEC 18004
      rather than from the encoder — anchored on the standard's own worked example — over a long URL
      with query parameters, a URL with a fragment and percent escapes, a Cyrillic one, and a CJK
      host with an accented query.
- [x] The encoder is vendored unminified, licensed correctly, and recorded in ARCHITECTURE §15. —
      `src/vendor/qrcode-generator/qrcode.js`, byte-identical to `qrcode-generator@2.0.4`'s
      `dist/qrcode.mjs` with both sha256 sums recorded beside it; §15.1 is new and says why it is
      vendored rather than depended on, and why it is not written here. The MIT notice ships as
      `public/THIRD-PARTY-NOTICES.txt`, because the minifier strips comments and `dist/` is a copy.
- [x] It is absent from the worker and manager entry chunks (measured against `dist/`). —
      `checkCodeSplitting` in `scripts/check-budgets.mjs` finds the encoder by a string it throws,
      reads the eagerly loaded scripts out of the built HTML and the built manifest, and fails the
      build if any of them carries it. **Verified by reintroducing the fault**: a static import
      folds it into `assets/manager-*.js` and the check goes red.
- [x] Nothing in the product or the Store listing implies control over the phone. — `qrOrdinaryTab`
      says the address opens in an ordinary tab and lands in that phone's history, and the E2E
      asserts that sentence is in the dialog. No `intent://`, no mobile-private claim, nothing
      added to STORE_LISTING.
- [x] THREAT_MODEL §4 records the leak. — accepted leak 8, plus traced claim D6 in §5.6 and P4 in
      §5.7 for the vendored source.

**What this phase learned, worth keeping.** Three of the four things that went wrong were found by
running the checks rather than by reading them, which is exactly why the phase's own test list said
to *confirm* the scanner accepts a dynamic import instead of assuming it.

**The minifier writes the split chunk's specifier as a template literal.** Rolldown rewrites
`import('../vendor/…/qrcode.js')` into a backtick literal naming the hashed chunk, and
`verify-no-remote-code` only knew about quotes — so a correctly split build failed its own
remote-code scan. The rule reads backticks now, and only substitution-free ones: the character class
refuses any `${`, and refuses a lone `$` with it, which fails closed.

**A vendored file names a URL that is not an address.** `http://www.w3.org/2000/svg` reaches `dist/`
from an SVG builder nothing calls, and INV-3 has one mechanism for URLs. Putting it in `allowed`
would have said the extension may contact w3.org, which is a different and much larger claim, so
`build/url-allowlist.json` gained a **`constants`** key: URIs that are names, which nothing
dereferences. The alternative — trimming the dead half of the vendored file — was rejected because
byte-identical to upstream is the strongest form of "you can check this yourself", and that is the
whole reason the file is unminified in the first place.

**The test decoder had its format-information bits mirrored, and the standard's worked example did
not catch it.** Reading a fifteen-bit field backwards still lands on a plausible error-correction
level and mask often enough to pass once. What caught it was a round trip at level **L** reporting
**M** — a second, independent property of the same read. A known-answer test with one assertion is
one coincidence away from being wrong.

Two smaller ones. **Error correction is level L on purpose**: it buys tolerance of *damage*, and a
symbol on a clean self-lit screen has none — what a higher level costs is a version or two, and
every version makes each module smaller inside a dialog of fixed width, which is what actually
decides whether a camera resolves it. And the encoder's byte mode takes the low byte of each
character, so the UTF-8 encoding is done with the platform's `TextEncoder` and handed in one
character per byte, rather than vendoring upstream's second file for the purpose.

**Git:** direct commits on `dev`. Tag `phase-15-done`.

---

## Phase 16 — Duplicate detection

**Goal:** a vault grown by native import and by merge can be cleaned of bookmarks that collapse to
the same address.

**Depends on:** nothing.

**Settled 2026-08-20 (maintainer): this is a cleanup, and only a cleanup.**

The question was whether duplicate detection is a **cleanup** — a review screen over the whole vault
— or a **prevention** — a notice at add time — or both. The answer is cleanup, for a reason that
only became visible once the code was read rather than remembered: **prevention already shipped in
Phase 5 and nobody had written it down.** `addUrl` computes `duplicateKeyOf`, `findDuplicate` walks
the live items, and the popup answers "you already have this page" with a button that opens it
(`src/background/add.ts`, `src/popup/vault.ts`). The native-bookmark import has counted duplicates
by the same key since Phase 8. So "both" would have meant building one half twice, and the half
people actually go looking for — the one that cleans years of accumulated copies — did not exist at
all. This phase builds that half and records the other as already done.

**One thing about the shipped prevention is left alone deliberately.** This section used to say
prevention "must not block the add; a second copy on purpose is a thing people do" — and the shipped
behaviour *does* block it: a duplicate is answered with `status: 'duplicate'` and nothing is saved.
Adding an *Add anyway* would change add behaviour that has been in every release since Phase 5, to
serve a case the cleanup screen now covers from the other end, and it would put a second bookmark in
the vault whose only purpose is to be found by the screen this phase is building. Refused, and
recorded here so it is not re-derived as an oversight. **#22 is closed by the cleanup alone.**

**In scope**

- `src/vault/duplicates.ts` — pure, no I/O, no `chrome.*`: group live items by a normal form. The
  normalisation already exists (`vaultableUrl`, plus the tracking-parameter stripper, on by default
  since Phase 8); this phase **chooses which one is shown and writes the choice down**.
  `example.com/a` and `example.com/a?utm_source=x` are one address; `watch?v=a` and `watch?v=b` are
  two videos.
- **Live items only.** A tombstone is not a duplicate — the same trap `previewOf`'s `known` count
  fell into in Phase 8, where a subset was counted against a superset and the preview contradicted
  itself.
- **A manager screen**, listing groups with the copies side by side — title, folder, tags, whether
  there is a note, when it was added — because copies differ in everything except the address and
  **which one to keep is the user's call, never an automatic one**. Nothing is pre-selected on the
  user's behalf; the screen proposes a grouping and the user disposes of it.
- **Reached from the sidebar**, beside *Untagged*, with a count of how many addresses are saved more
  than once. Both are whole-vault filters and this is where someone already goes to ask a question
  about the whole vault. The count is the point: it says there is something to clean without anyone
  having gone looking, which is the same reason `ui/tracking.ts` asks for a count before it offers.
- **Removal reuses `DELETE_ITEMS`.** The plan first said "composes one batch through
  `organize.ts`" — but the batch it described is `items.ts`'s `remove()`, which already sends the
  whole selection through one `repo.apply`, and which the manager already wraps in the 8-second undo
  toast. A second entry point beside it would be a second thing to keep atomic. So: one batch, one
  `vaultRev`, one tombstone, one undo — through the path that already had all four.
- **The normal form is the wide one, and it is written down** (ARCHITECTURE §3.5): tracking
  parameters stripped, then `duplicateKeyOf` — scheme, host, path, sorted query, fragment dropped.
  It is deliberately **wider than the add-time check**, which does not strip. The two differ because
  the moments differ: at add time a match *refuses a save*, so it must be conservative; here a match
  only *proposes a comparison*, and nothing is removed without the user pressing a button. That
  asymmetry is the whole reason both exist.
  **Amended after 1.2.3** (maintainer decision, 2026-12-10): a fragment that is a route — `#/…` or
  `#!…` — names a page of a single-page app and stays in both keys; a plain anchor is still
  dropped, and an empty route counts as none (ARCHITECTURE §3.5.1).
  - `withoutTrackingParams` therefore moves from `src/background/add.ts` down to `src/vault/model.ts`,
    beside `normalizeUrl` and `duplicateKeyOf`. It is pure URL arithmetic with no `chrome.*` and no
    I/O, and `src/vault/` may not import from `src/background/` — the layering, not a preference.

**Out of scope**

**Dead-link checking, refused 2026-08-19**, and recorded here rather than only in the closed issue.
Reaching a bookmark's target means requesting it, and **INV-4 says browsing the vault makes zero
requests** — an invariant with an end-to-end test (`test/e2e/journey.spec.ts`), a line in the Store
listing and a line in the privacy policy behind it. It would need a host permission broad enough to
reach any origin, which D26's table does not contain; a hundred bookmarks is a hundred requests from
the user's address to a hundred hosts in one second, which is the vault's table of contents exported
to anyone watching the network; and the answers are unreliable enough — 403 to `HEAD`, Cloudflare,
login walls — that a meaningful share of "dead" would be wrong, in a screen whose purpose is to
suggest deleting things. Close **#22** in this phase, recording the split.

**Tests**
- Table test over the normal form: which pairs collapse and which do not, including the
  tracking-parameter pair and the two-videos pair. — `test/unit/vault/duplicates.test.ts`.
- Tombstones are never grouped.
- Removal is **one** `repo.apply` — assert `vm.meta`'s `vaultRev` advances by exactly one when a
  group of *n* copies is removed — and is undoable. — `test/unit/background/organize.test.ts`.
- E2E over the duplicates screen: it finds the group, removes a copy, and the undo puts it back. —
  `test/e2e/manager.spec.ts`.

**Definition of done**
- [x] The cleanup/prevention question is answered in this file before the first commit.
- [x] Duplicates are found by a normal form that is documented, not implicit — ARCHITECTURE
      §3.5.1, which is also where the *two* keys and their asymmetry are written down.
- [x] Any removal is atomic and undoable — through `DELETE_ITEMS`, asserted as exactly one
      `vaultRev` for a group of *n* in `test/unit/background/organize.test.ts`.
- [x] #22 closed, recording that dead links were refused and why — and recording the accepted
      half too, so the issue reads as a decision rather than a deletion.

**Git:** direct commits on `dev`. Tag `phase-16-done`.

---

## Phase 17 — Favicon bytes in the heavy tier

**Goal:** a vault restored on a second computer shows real icons instead of a column of coloured
initials, because that profile has browsed none of those sites yet.

**Depends on:** Phase 10 (Drive).
**Specs to read:** [ARCHITECTURE §10](docs/ARCHITECTURE.md) (favicons), §14 (heavy tier), §8.3
(accepted leaks); issue #6, whose spike resolved both unknowns against a real Chromium.

**Settle before any code is written: does this need a `SCHEMA_VERSION` bump at all?** Issue #6
assumes it does. The code suggests it may not, and the difference is the difference between an
ordinary addition and the most expensive change this project can make — a bump re-seals **every
bucket in the field**, because `Aad.v` *is* `SCHEMA_VERSION` and a blob sealed at 2 fails to
authenticate under 3, indistinguishably from corruption; it forces the read path to stop using the
constant and start reading the number in the header; it pushes the whole vault again; and it locks
out any device Chrome has not yet updated, since a vault newer than the build throws
`UnsupportedSchemaError` and is never written.

Three reasons to think it is avoidable, all to be confirmed by reading `storage/codec.ts` and
`storage/repo.ts` rather than by argument:

1. The constant's own contract is *"bumped whenever the **decrypted payload shape** changes"*
   (`src/vault/types.ts`). A store keyed by host changes no item.
2. `AadPurpose` is a separate field from `v`; a **new purpose leaves every existing seal
   untouched**.
3. Phase 10's synced settings are the precedent — an additive optional field, in bucket 0's
   payload, deliberately with no bump.

Write the answer into ARCHITECTURE whichever way it falls. **If a bump is genuinely required, this
phase stops there** and the bump becomes a phase of its own, with its migration, its fixture, and
its own decision about when to make every other device wait for Chrome.

> **Answered 2026-08-21, before the first line of code: no bump.** All three reasons hold, and were
> checked by reading the code rather than by argument — `bucketAad` seals with the `SCHEMA_VERSION`
> constant, so the cost of a bump is exactly as described above; no item field and no bucket payload
> key changes, which is the contract the constant carries; and `'icon'` is a new `AadPurpose`, a
> field of its own, which leaves every existing seal valid. Written up in
> [ARCHITECTURE §10.1](docs/ARCHITECTURE.md), including what a *future* bump does to this store.
> Consequence for the release: 14–18 still ship as **1.2.0**, a minor bump, with no schema change.

**In scope**

- **Keyed by host, not by item.** One icon serves every bookmark on the host — fifty GitHub
  bookmarks, one file. Two orders of magnitude cheaper than thumbnails, which are per item because
  every page has a different picture.
- **The stored name is an HMAC under a vault key, never `sha256(host)`** (maintainer, 2026-08-19;
  this is not in the issue and reverses its effect if missed). The set of domains is **enumerable**:
  an unkeyed hash lets anyone holding the Drive folder hash the top million sites and read off which
  files are present, turning *how many domains* into *which domains* — precisely the leak D28
  refuses a third-party favicon service over.
- **Read from `_favicon/` only**, by `fetch` from the worker. Our own origin, a local cache read,
  **no network request**, no new permission — measured in the spike (200 OK, 646 bytes, readable
  `ArrayBuffer`). INV-4 untouched and re-asserted by test.
- **The placeholder is detected and not stored.** Two never-visited domains return byte-identical
  646-byte globes; hashing the response and comparing against the placeholder's hash is what stops
  the vault filling with hundreds of identical globes.
- **Capture at three moments only**, each one where the user has already caused the work: on add
  (already in the pipeline, under a gesture); on an opportunistic upgrade when we hold nothing for a
  host and the cache now has a real icon, **checked only while rendering that row anyway**; and an
  explicit *refresh icon*, mirroring §14.5's manual thumbnail refresh. **No timer, no startup sweep,
  no fetch for rows nobody is looking at** — that is the same rule D27/§14 imposes on thumbnails,
  for the same reason.
- Sealed under `k_thumbs` through `repo.thumbCipher()`, so this module never holds a key, exactly as
  `src/thumbs/**` does not.
- **Drive tier only.** `chrome.storage.sync` is 100 KB in total and the heavy tier never touches
  it — a hard invariant, not a preference. On the Chrome-sync tier nothing changes at all:
  `_favicon/` plus the letter avatar, as today. That is also the only tier where the problem is felt.
- **Deletion happens at purge, not at delete**, through the housekeeping alarm's existing
  `sweepOrphans` shape — comparing stored keys against the live host set, which is also what catches
  the orphans a merge, an import or a rollback leaves behind, none of which pass through the delete
  path.
- **§8.3 gains a leak:** the number of favicon files approximates the number of distinct domains in
  the vault. Sharper than the bucket count, strictly weaker than the one-file-per-item thumbnails
  already there, and the bytes stay encrypted.

**Out of scope:** fetching `https://<site>/favicon.ico` or parsing `<link rel="icon">` from the
extension origin — a third-party request and out of the question under INV-4. Any background or
scheduled refresh. Replacing the letter avatar, which stays the fallback for "no real icon known".
Anything on the Chrome-sync tier.

**Tests**
- N bookmarks on one host cost one stored icon. — `test/unit/thumbs/favicons.test.ts`.
- A response whose hash matches the placeholder is **not** stored and the row keeps its letter.
- **The stored name is not derivable from the host without the key** — assert that hashing the host
  by any unkeyed means does not produce the stored key.
- Bytes are encrypted at rest; the INV-6 assertion is extended to the favicon store.
- **Nothing is written to `chrome.storage.sync`.**
- INV-4: browsing a vault full of favicons issues zero network requests. — extend
  `test/e2e/thumbs.spec.ts`'s request trap.
- Capture happens on add, on the opportunistic upgrade, and on explicit refresh — **and at no other
  time**, asserted against the fetch seam itself rather than against stored state, because the claim
  is about what is *not* done.
- On the Chrome-sync tier, behaviour is byte-for-byte unchanged.

**Definition of done**
- [x] The schema question is answered in ARCHITECTURE before the first commit — §10.1, and
      the answer is *no bump*.
- [x] Every acceptance criterion in issue #6 is met; #6 closed — with the one it *asked for* and
      did not need, the `SCHEMA_VERSION` bump, recorded as answered rather than skipped.
- [x] Stored names are keyed, and a test proves an unkeyed guess cannot find one —
      `test/unit/thumbs/favicons.test.ts` checks the host, its SHA-256, its base64 and two
      truncations against the name on disk.
- [x] Restoring a vault on a second profile with Drive connected shows real icons — **the
      maintainer's manual pass**, for the same reason Phases 10 and 11 have one: Playwright cannot
      sign into Google. Procedure written up as DEVELOPMENT §5.5.1, nine steps. **Run on
      2026-08-24 across two computers: the icons arrive.** That is the claim the phase makes, and
      the last thing about it that no test could reach.
- [x] §8.3 records the leak — entry 6, with the reason the keyed names make it weaker than it
      sounds.

**Git:** direct commits on `dev`. Tag `phase-17-done`.

---

## Phase 18 — Localisation machinery and Polish

**Goal:** make the product translatable in fact rather than in principle, and ship the first
translation — Polish — in a state somebody can vouch for.

**Depends on:** Phases 14–17. **Every one of them adds strings**, and translating a moving target is
the avoidable half of this work. Phase 18 also rebuilds the popup's settings screen, which should be
done once the screens above have stopped changing.

**Specs to read:** the header of `scripts/verify-strings.mjs`, which anticipates this phase in so
many words; `src/popup/popup.css` lines 1–30 and 290–305, which are load-bearing measurements.

**Measured starting point** (2026-08-19): **572 keys, 5,060 words, 28,707 characters, 89 keys with
placeholders, 17 singular-form keys.** The groundwork is genuinely done — INV-10 has kept every
user-facing string in `_locales/en/messages.json` since Phase 12, and the Phase-12 decision to write
**whole sentences** rather than a stem plus a pluralised suffix pays off exactly here, because a
sentence assembled from fragments at runtime is one no translator can reorder.

**Four things must be fixed before a single word is translated.**

1. **Plurals.** `chrome.i18n` has **no plural support whatsoever** — no ICU MessageFormat, nothing.
   The 17 singular keys are pairs built for English's two forms. **Polish has three** (1 zakładka /
   2 zakładki / 5 zakładek, with 22 taking the second and 12 the third), so a pair cannot express
   it. The fix is `Intl.PluralRules` — **built into the browser, zero dependencies, D4 intact**:
   `new Intl.PluralRules(locale).select(n)` returns `one`/`few`/`many`/`other` and the key takes a
   suffix. Rework `countsLine`/`knownLine` in `src/manager/io.ts` and the other fifteen sites. This
   is a **structural change, not translation**, and it must come first — otherwise the translator is
   handed a file in which correct Polish cannot be written.
2. **The popup has eleven pixels of slack.** `popup.css` records it: the settings screen measured
   **589 px of the 600 Chrome allows**, in a fixed 26.4 rem × 37.5 rem (422 × 600 px) column.
   German runs 30–40 % longer than English. The cascade is already documented in this repository —
   overflow produces a scrollbar, the scrollbar narrows the column, the narrower column rewraps the
   hints, and the screen gets taller still. **Rebuild the popup's settings screen so it survives
   longer text**, and add an E2E that measures the rendered height per locale. Without this the
   first long-language translation is broken on the day it ships.
3. **`verify-strings.mjs` checks English only.** Add a fourth check: **key parity across locales**.
   A missing key is silent, which is the exact failure mode the first three checks exist to prevent.
4. **Measure the fallback, do not assume it.** `default_locale` is `en`. Whether Chrome falls back
   per *message* or only per *file* decides whether an unfinished translation renders as a partly
   English interface (acceptable) or as **blank labels** (not). Measure it in a real Chrome against
   the real `dist/` and write the answer down — this repository has been wrong before about what a
   browser does, and found out by measuring.

**In scope**

- The four items above.
- `public/_locales/pl/messages.json`, complete.
- **Store listing in Polish.** Five fields. The **short description has a hard 132-character limit
  that already refused a package once** (133 characters on the 1.0.0 upload — the Store *rejects*,
  it does not truncate), and Polish runs longer than English, which fitted at 129. That line is
  **written to the limit, not translated to it.** Screenshots stay English unless a full set of five
  per locale is judged worth it; record the decision either way in `docs/STORE_LISTING.md`.
- **Write down that there is no in-app language picker and why.** `chrome.i18n` takes its language
  from the browser UI and offers no supported override; building one means abandoning `chrome.i18n`
  for a private message loader, and the name and description in `chrome://extensions` would still
  follow the browser. This will be asked in an issue — have the answer in the repository first.

**Out of scope:** **German, French and Spanish.** Deferred to a separate decision after this phase,
by the maintainer's own call: quality can only be verified in Polish, and machine translation of
security copy is not a typo risk but a data-loss risk — *"There is no way to recover this password"*
rendered a shade softer produces a user who sets a weak password on a vault with no recovery. The
repository has been public since 2026-08-15 and translation is the most common form of outside
contribution to extensions; after this phase the machinery accepts one, with English as the
fallback. Polish also happens to be the hardest of the four — three plural forms, seven cases — so
machinery that carries Polish carries the rest.

**Tests**
- `Intl.PluralRules` selection for `en` and `pl` across 0, 1, 2, 4, 5, 12, 22, 25, 101 — the
  boundaries where the two languages disagree. — `test/unit/ui/plural.test.ts`.
- Every plural key referenced by the selector exists in **both** locales, checked against
  `messages.json` — the same shape as `test/unit/manager/io-text.test.ts`, which exists because a
  missing key renders as an empty string and an empty line reads as one that was never there.
- `verify-strings.mjs`'s fourth check fails a deliberately removed `pl` key. **Confirm it fails
  before believing it** — the Phase-8 scrollbar regression test passed with the bug reintroduced.
- E2E: the popup's settings screen fits within Chrome's 600 px in `en` and `pl`, measured in
  Chromium, and again with a synthetic long-string locale standing in for German.
- a11y: the axe pass runs against `pl` as well — an `aria-label` is a translated string too.

**Definition of done**
- [x] Plurals go through `Intl.PluralRules`; no key pair encodes English's two forms —
      `src/ui/plural.ts`, **46 families**. Wider than the 17 the phase counted: a count key with no
      English singular partner (`tagRenamed`, `dupesCopies`, `settingsIdleMinutes`) is the same
      problem in Polish, which needs three forms where English needed one.
- [x] The popup's settings screen fits in every shipped locale, measured, not reasoned about —
      `test/e2e/locale-fit.spec.ts`, in `en`, `pl` and synthetic locales ×1.4 and ×3. **The phase's
      premise did not survive the measurement**: the 589-px screen it budgeted eleven pixels for
      lost a section in Phase 16, and the screen took English at 2.5× before anything reached the
      fold. Rebuilt anyway, because "it happens to fit" is not a guarantee — the sections scroll in
      a box of their own now, and the ×3 case fails against the old screen.
- [x] `npm run verify` fails on a missing key in any locale — `verify-strings.mjs` check 4, which
      asks `Intl.PluralRules` for each locale's categories rather than listing them. **Confirmed
      failing** on a removed plain key, a removed `_few`, and an extra key.
- [x] The `default_locale` fallback behaviour is measured and recorded — **per message**, not per
      file. `test/e2e/locale-fallback.spec.ts`, ARCHITECTURE §18.3, DEVELOPMENT §5.7, with the date.
      So a partial outside translation is mergeable, which is the policy the answer decided.
- [x] Polish is complete and the Polish short description is ≤ 132 characters — 733 keys, and
      **130 characters**, measured by `verify-manifest.mjs`, which now reads every locale in the
      built package rather than only `en`.
- [x] `docs/STORE_LISTING.md` carries every Polish field; the screenshot decision is recorded —
      §11. The English screenshots are used, and §11.3 says what would change that.
- [x] The absence of a language picker is documented with its reason — ARCHITECTURE §18.4, with
      shorter versions in README and CONTRIBUTING, where the question will actually be asked.

**One thing the phase did not plan for, and it was the sharpest finding.** The E2E suite took its
browser language from the **operating system**, which was invisible while `en` was the only locale
in the package. Adding `_locales/pl` turned twelve of thirteen specs red on a Polish-language
machine while CI, which runs in English, stayed green — a failure with no signal on the branch that
ships. Pinned in `test/e2e/harness.ts` and `playwright.config.ts`.

**Git:** direct commits on `dev`. Tag `phase-18-done`.

---

### Releasing 14–19

These six land on `dev` and ship together as **1.2.0** — features, so a minor bump by RELEASE §4's
table. **Phase 17's first question is answered and the answer is no schema change** (§ Phase 17), so
1.2.0 is an ordinary minor release and no device is asked to wait for a Chrome update.

**Cut on 2026-08-24**: version bumped on `dev`, the CHANGELOG's `[Unreleased]` closed as
`[1.2.0]`, and `dev` merged into `main` with `--no-ff`. The tag, the GitHub Release and the Store
upload follow RELEASE §4 steps 6–9 and are each a deliberate act.

Two things to raise at the release itself:

- **The rewritten Store short descriptions are still unpublished** — the English one (129
  characters) and the Polish one (130). Both have been on `dev` since before 1.1.0, whose package
  went up only as a never-submitted draft, so 1.2.0 is the upload that publishes them. Only a
  package can: the short description is the manifest's `description`.
- **Check `gh run list` before the release merge.** 1.0.0 was tagged while CI on `dev` was red and
  the fix was sitting uncommitted in the working tree — a local `verify` that is green *because* of
  an unsaved file is green about nothing.

---

## Phase 19 — The icon of a site you only ever open through the vault

**Goal:** a bookmark whose site the user reaches *only* through VaultaMark gets a real icon, not a
coloured initial. Phase 17 stores what Chrome's favicon database holds; this phase covers the case
Chrome's database structurally cannot hold, because VaultaMark opens every bookmark in an incognito
window and an incognito profile writes no favicon entry (§10.1, maintainer-reported 2026-08-21).

**Depends on:** Phase 11 (the OG injection this rides inside), Phase 17 (the icon store it writes
to). **Ships *in* 1.2.0** — decided 2026-08-22 by the maintainer, reversing this section's original
"ships after". The release had not been cut yet, and folding the phase in costs one more item in a
release that is already five, against publishing 1.2.0 and then immediately owing a 1.2.1 for a
decoration. What does not change is that it must not *delay* the release: if this phase is not done
when 1.2.0 is otherwise ready, it comes out again and ships next.

**Specs to read:** [ARCHITECTURE §10.1](docs/ARCHITECTURE.md) in full, and its incognito paragraph
twice — it is the statement of the problem and already contains the shape of the answer; §14.1
(pipeline), §14.2 (hostile input), §14.4 (tier gating and the *nothing is injected* rule), §8.3
(accepted leaks). Issue **#27**, which is the specification this phase implements. D25, D26, D27.

> **The phase's own title is half wrong, and finding that out is the first task.** #27 asks for
> `<link rel="icon">` to be parsed in page context. It probably should not be. **`tab.favIconUrl`
> is already populated under an `activeTab` grant** — `activeTab` confers host permission for that
> tab, which is what unlocks the sensitive `Tab` fields — and `src/background/thumbs.ts` holds that
> exact `Tab` at the moment it injects. Chrome has already done the resolution: `rel="icon"` versus
> `rel="shortcut icon"`, `sizes=`, `media=`, `type=`, the `apple-touch-icon` fallbacks, and the
> implicit `/favicon.ico` when the page declares nothing at all.
>
> So the shape is **worker reads `tab.favIconUrl` → passes the URL into the existing injection →
> the page fetches it from its own origin → bytes return on the existing `CaptureResult`**. That is
> a pile of parsing this phase does not write, and it guarantees the stored icon is *the one Chrome
> is drawing in the tab strip*, which is the promise the feature is actually making. Confirm
> `favIconUrl` is present under `activeTab` against the real `dist/` before building on it; a
> `<link>` walk stays available as a fallback and is **not** built until something needs it.

**Three measurements before any code, each of which can shrink the phase.**

1. **Does `createImageBitmap` decode ICO in a service worker** — `image/x-icon`,
   `image/vnd.microsoft.icon`, and a multi-size `.ico`? #27 flags this as unmeasured and it is
   load-bearing: `/favicon.ico` is what `favIconUrl` points at for a large share of the web. If ICO
   does not decode, coverage drops sharply and that number belongs in this section, not in a
   retrospective.
2. **Does `createImageBitmap` decode SVG in a worker?** Decides the SVG question below outright. The
   expectation is *no* — SVG decoding is document-bound in Blink — in which case there is nothing to
   decide.
3. **How often does a page-context fetch of a same-origin favicon actually succeed?** Better odds
   than `og:image`, which is usually on a CDN, but `connect-src` still governs it. A handful of real
   sites, recorded as a dated table the way §10.1's `_favicon/` measurements are.

Write all three into ARCHITECTURE before the first commit, whichever way they fall — the same rule
Phase 17 applied to the schema question, for the same reason.

**In scope**

- **A new decision, D37**, written into §2 before the code: *page-declared favicon bytes are fetched
  by the content script, in the page's own context, inside the existing add-time OG injection.* It
  is D27 applied to a second kind of image, and it needs saying separately because *what this
  extension injects into a page, and when* is the product's central claim.
- **It rides inside the existing injection and inherits its gate.** One extra field on
  `CaptureResult`, no second injection, and §14.4's *nothing is injected when nothing would be kept*
  survives untouched — `test/unit/background/thumbs.test.ts` asserts it and must not be edited. The
  practical intersection is the Drive tier, which is where stored icons live anyway, so the gate
  costs nothing real.
- **`captureOnAdd` stays exactly where it is.** `_favicon/` is free and reaches all four add
  gestures; the injection reaches two. So the page-sourced bytes are an **upgrade applied only when
  `captureOnAdd` stored nothing**, which preserves §10.1's rule that an upgrade never overwrites.
- **A page-sourced icon goes through a `processIcon` beside `processThumb`**: decode → 32 px →
  WebP/PNG → the existing 64 KB cap, with the 5 MB fetch ceiling on input. This is the pipeline
  §14.2 exists for, because these bytes came from a page.
- **Provenance is recorded** — one byte in the sealed plaintext, or a field in the icon AAD — so the
  two sources are distinguishable at read time. The icon store is a cache and a blob that will not
  parse is a miss, so this costs nothing to introduce.
- **`refreshIcon`'s semantics change, and this is the defect this phase exists to avoid shipping.**
  It currently *drops* a stored icon when `_favicon/` answers with the globe, deliberately — "this
  is what the icon is now, including that it is nothing". With page-sourced icons in the store, a
  refresh on a vault-only site would **delete a perfectly good icon** because the regular profile has
  never seen the host. So: refresh tries the page first when the active tab is on that URL (the
  `samePage` check already exists for the preview refresh), and a Chrome miss never overwrites a
  page-sourced hit. **Write this into §10.1 in the same commit as the code.**
- **A third moment reaching the case the phase is named for:** the popup, open on a vaulted page in
  an incognito window. The worker is `spanning` (D29) so it sees that tab, and the popup's own
  gesture grants `activeTab` on it — no new permission, and it is user-invoked, which is what every
  moment in §10.1 has to be. Add-time capture alone still misses a bookmark that arrived from a
  context menu and was thereafter only ever opened through the vault.

  **This shipped as a separate *use this page's icon* button and that was wrong** — corrected
  2026-08-23, before the phase was tagged. The preview refresh and the icon capture are one script
  in one page with two concurrent fetches; two buttons meant two injections for one gesture, and on
  the vault-only site the icon button existed for, its whole answer was a paragraph telling the user
  to press it. `REFRESH_THUMB` now carries both halves and `USE_PAGE_ICON` is gone. The manager's
  pane likewise has one button, which re-reads `_favicon/` *before* it opens the page, so the click
  is an action rather than a note. §10.1 says so under *One button, because it was always one
  request*.
- **The honest ceiling, stated in ARCHITECTURE rather than discovered later:** this fires where
  *Drive tier ∧ added from a loaded tab ∧ capture enabled ∧ the icon fetches and decodes*. §10.1's
  closing sentence — "what this feature covers is sites you have also browsed normally" — gets
  rewritten, not deleted.

**Out of scope:** capturing when *VaultaMark itself* opens the bookmark in incognito — `tabs.create`
grants no `activeTab`, so injecting there needs a host permission (D26, INV-9); write the refusal
down so it stops being re-proposed. An extension-origin fetch of any icon, which stays refused under
INV-4 for the reason §10.1 gives. Anything on the Chrome-sync tier. Any background, scheduled or
browse-time capture — the rule D27/§14 imposes, unchanged.

**The `<link rel="icon">` walk was out of scope "unless something forces one", and something did**
— corrected 2026-08-23, before the phase was tagged. Two things, in fact: `tab.favIconUrl` is
**empty** for a site the regular profile has never resolved an icon for, which is precisely the site
this phase is named for; and it points at an SVG for about a quarter of the web. So the walk is
built, in the page, in `content/og.ts` — Chrome's answer first when it is not a vector, then the
declared rasters nearest 32 px, then `/favicon.ico`, then anything vector-shaped, at most four
attempts. `apple-touch-icon` is included as the last raster rather than preferred, and `mask-icon`
is skipped.

**The SVG question, and the shape of its answer.** `thumbs/validate.ts` refuses `image/svg+xml`
outright, with its own reason string, as a script vector. Measurement 2 said a worker cannot decode
SVG, and the phase took that as the end of it — **which was reading "document-bound" as
"impossible"**, corrected 2026-08-23 before the tag. The capture already runs *in a document*; that
is the whole reason the fetch is legal (§14.1). So the answer is the one this bullet always named as
the only acceptable one: **rasterise and never store the SVG.** An `<img>` from a blob URL minted in
that same page runs no script and resolves no external reference, the canvas it draws into is not
tainted, and what crosses back to the worker is a PNG. The worker's refusal stands and it now never
sees an SVG at all. Storing an SVG and rendering it was never on the table and still is not.

**Tests**
- A page-sourced icon is stored **only** when `captureOnAdd` stored nothing — table test over the
  four combinations of (Chrome has an icon) × (the page declares one).
- Refresh on a host with a page-sourced icon and no Chrome entry **keeps the icon**. This is the
  regression the phase is written around; write it before the code that makes it pass.
- Nothing is injected on the Chrome-sync tier with the opt-in off — the existing §14.4 assertion,
  re-run unchanged, and it must not need editing.
- A page-sourced icon goes through `processIcon`: hostile-input table over content type, declared
  size, actual size, dimensions and decodability, mirroring `test/unit/thumbs/validate.test.ts`.
- INV-4: the E2E route trap stays empty through an add, a browse and a refresh. The page's fetch is
  in the page, so a request appearing at the extension origin is the failure this asserts.
- **Capture happens at the three moments and no other**, asserted against the injection seam rather
  than against stored state — the claim is about what is not done. The seam now distinguishes the
  *ask* (`icon: true`) from the *hint* (`iconUrl`): an unusable `favIconUrl` suppresses the hint and
  must not suppress the ask.
- **The candidate ordering is a table test** over the shapes real pages have — an SVG hint beside a
  declared PNG, sizes above and below 32, `apple-touch-icon`, `mask-icon`, a `data:` href — and the
  rasteriser is injected, because jsdom has no canvas. That a document *can* draw an SVG and read
  the canvas back is measured in Chromium in `test/e2e/thumbs.spec.ts`, beside the worker's refusal
  to decode the same bytes.
- E2E: `thumbs.spec.ts`'s harness limit applies here too (the automation profile's favicon database
  never returns a real icon), so the page-sourced half is driven through the fetch seam and that is
  recorded, not worked around.

**Definition of done**
- [x] The three measurements are in ARCHITECTURE, dated, before the first commit — including a
      *no* that shrinks the phase.
- [x] `favIconUrl` under `activeTab` is confirmed against the real `dist/`, or the phase falls back
      to a `<link>` walk and says so.
- [x] D37 is in PLAN §2 and §14.1 describes the second image the injection now carries.
- [x] §10.1's refresh semantics are rewritten, and a test proves a page-sourced icon survives a
      refresh on a profile that has never visited the host.
- [x] The popup's *Refresh preview and icon* works from an incognito window on a vaulted page,
      **including on a site whose only icon is an SVG** — **maintainer's manual pass**, for the same
      reason Phases 10, 11 and 17 have one. Written up as DEVELOPMENT §5.5.2 and **run clean on
      2026-08-23**. Playwright can neither click the toolbar button that grants `activeTab` nor sign
      into Google, so both seams this rides on are outside the harness; everything downstream of
      them is covered by `test/unit/background/page-icon.test.ts`.
- [x] §10.1's coverage sentence tells the truth about the new ceiling.
- [x] Issue #27 closed against what was built, including the parts it asked for and this phase
      declined. **Closed 2026-08-23.** What it says: the `<link rel="icon">` walk it asked for **was** built, in the page,
      after `tab.favIconUrl` turned out to be empty for exactly the sites this is for and to point at
      an SVG for a quarter of the rest — it is a hint at the head of the list now, not the list. Its
      SVG question is answered by rasterising in the page: ICO decodes in a worker and SVG does not,
      but a document draws one, so nothing is written off. And capturing when VaultaMark itself opens
      a bookmark in incognito is refused for good — `tabs.create` grants no `activeTab`
      (D26, INV-9).

**Git:** direct commits on `dev`. Tag `phase-19-done`.

---

## Phase 20 — Pictures on Drive are a choice, not a consequence

> **Suspended on 2026-08-23, by the maintainer, before any of it was built.** Not cancelled and not
> superseded — the reasoning below still holds and the phase is written up well enough to pick up
> whole. It is simply not what this repository does next: 1.2.0 is cut first, and nothing in the
> release depends on this. Nothing is half-done, so there is no state to clean up; §14.4's
> tier-gating table stands as written and Phase 19's default keeps the meaning it shipped with.
> **The dependency note below — "if only one of the two gets built, build this one" — is spent**:
> Phase 19 shipped, so the awkward edit it warned about is the edit this phase now *is*, whenever it
> is taken up. Do not start it without the maintainer saying so.

**Goal:** connecting Drive should not, by itself, decide that a picture for every bookmark and an
icon for every domain get uploaded to the user's own Drive. One checkbox in Settings — visible only
while Drive is connected, **off by default** — governs the whole heavy tier.

**Depends on:** Phase 10 (Drive), Phase 11 (thumbnails), Phase 17 (icons). **Nothing in Phase 19**,
and if only one of the two gets built, build this one: it changes what Phase 19's default *means*,
and a gate fitted after the thing it gates has shipped is the more awkward edit.

**Specs to read:** [ARCHITECTURE §14.4](docs/ARCHITECTURE.md) — the tier-gating table, which this
phase rewrites; §10.1 (*Drive tier only*, which stops being the whole rule); §6.7 (settings that
travel, and why some deliberately do not); §8.3 (accepted leaks); §13.3 (Drive file layout).

**Why, and the third reason is the real one.**

1. **Quota and traffic in a folder the user pays for.** A 600-bookmark vault is measured in
   megabytes of thumbnails against a light tier measured in kilobytes.
2. **The leak §8.3 already records.** One file per item and one per domain means the Drive folder's
   file count approximates *how many bookmarks* and *how many distinct domains* the vault holds.
   A user who wants the smallest possible footprint in their own Drive should be able to keep a
   light-tier-only vault there — and today, connecting Drive decides otherwise on their behalf.
3. **Consent.** *"I connected Drive so my bookmarks reach my other computer"* is not the same
   statement as *"upload a picture of each of them"*, and this product does not get to treat the
   first as the second. That is the reason; the other two are the arithmetic.

**In scope**

- **One setting, working name `driveMedia`, governing icons and thumbnails together.** Not two
  checkboxes: they are the same question about the same folder, and a user who does not want
  pictures on Drive does not want half of them there either.
- **It travels.** `localThumbnails` is deliberately per-device because it is a statement about *this
  computer's disk* (§6.7). This one is a statement about *the vault's Drive folder*, which every
  device shares — so it belongs in `SYNCED_SETTING_KEYS`, and one device turning it off must stop
  another device uploading. Last-writer-wins per field, like the rest of §6.7; no new merge rule.
- **Visible only while `providerId === 'drive'`.** The value persists while the control is hidden
  and survives a disconnect and reconnect — a hidden setting that silently resets is a setting that
  answers a question the user did not get asked twice.
- **Default off on a fresh Drive connection.** *Settled: the maintainer's call, 2026-08-22.*
- **The upgrade question is a different question and the phase must settle it before any code.** A
  vault whose Drive folder already holds `t_*.vmt` and `f_*.vmi` belongs to somebody who has been
  living with the feature working. Two options, decided in ARCHITECTURE first:
  **(a)** off for everyone, one rule, and existing users silently lose pictures they had;
  **(b)** off for new connections, on for a vault whose Drive folder already holds heavy-tier files —
  a one-time read at migration. **Recommendation is (b):** the setting exists to prevent a surprise,
  and switching off something somebody already has is the same surprise pointed the other way.
- **Turning it off stops future uploads and deletes nothing by itself.** Deleting a user's Drive
  files on the strength of a checkbox is a hard-to-reverse action taken on an ambiguous gesture.
  What is offered instead is an explicit, separately-confirmed **remove pictures from Drive** action
  beside the checkbox, which reuses the sweep the housekeeping alarm already has (§14.6).
- **Two switches about pictures is one too many.** `localThumbnails` exists for the Chrome tier and
  `offersThumbnails` already asks a question about it (§14.4). Decide before the code whether the
  two collapse into one control with three states — *never* / *this device only* / *this device and
  Drive* — or stay separate, and write the answer into §14.4's table, which this phase rewrites
  either way.
- **The local cache is untouched.** `storage.local`'s 8 MB of thumbnails and 1 MB of icons are this
  computer's disk, not the user's Drive, and this checkbox says nothing about them.
- New strings in `en` **and** `pl`, complete — INV-10 and `verify-strings.mjs` check 4.

**Out of scope:** a per-item or per-folder choice, which is a different feature with a different UI.
Any quota display or size budget. Changing anything the Chrome-sync tier does — §14.4 settles that
and this phase does not reopen it. Changing what the **light** tier stores: items, titles, tags,
notes and folders always sync, and this checkbox never touches them. Making Drive itself opt-out.

**Tests**
- With Drive connected and the setting off, an add captures nothing and writes no heavy-tier file —
  asserted against the capture seam *and* against the provider, because "did not upload" and "did
  not capture" are two claims.
- Turning it off stops uploads and leaves the existing Drive files exactly where they are.
- The explicit removal action deletes every `t_*.vmt` and `f_*.vmi` and nothing else — the light
  tier's buckets and header survive it, asserted by name.
- The setting is in `SYNCED_SETTING_KEYS` and two devices converge on it, through the existing §6.7
  table tests rather than a new mechanism.
- The control is absent on the Chrome tier, and its value survives a disconnect and reconnect.
- Migration: a vault whose Drive folder already holds heavy-tier files arrives with the setting set
  the way the answer above decided, asserted against a fixture rather than against a live Drive.
- `npm run verify` green with `pl` complete.

**Definition of done**
- [ ] §14.4's table is rewritten and §10.1's "Drive tier only" sentence tells the truth about the
      new gate.
- [ ] The upgrade question is answered in ARCHITECTURE, dated, before the first commit.
- [ ] The `localThumbnails` overlap is resolved one way or the other, and the settings screen shows
      one comprehensible set of choices rather than two overlapping ones.
- [ ] Removing pictures from Drive is explicit, confirmed, and reversible only by re-capture — and
      says so in the confirmation.
- [ ] The setting travels, and a second computer arrives with the answer rather than the default.
- [ ] `en` and `pl` complete; the popup and manager settings screens still fit in both
      (`test/e2e/locale-fit.spec.ts`).

**Git:** direct commits on `dev`. Tag `phase-20-done`.

---

## 10. README outline

To be written in Phase 0 and completed in Phase 13.

```
# VaultaMark
> Encrypted bookmarks that never touch your omnibox. Synced through your own Google Drive.

[CI badge] [Release badge] [License: GPL-3.0 badge] [Chrome Web Store badge]

## Why VaultaMark
Five differentiators, one line each:
  · Encrypted vault synced through YOUR own Google Drive — nobody else does this
  · Stored entirely outside chrome.bookmarks → vaulted URLs never autocomplete in the address bar
  · Discord-style link previews, captured once when you save, encrypted, never re-fetched
  · Every vaulted link opens in an incognito window
  · One-click history cleanup for vaulted domains — closes the omnibox-via-history leak
  · Zero config by default (Chrome sync); connect Drive when you want more room and previews

## Screenshots            (Phase 13)
## Install                 Web Store link · build from source · verify the published zip's hash
## How it works            60-second version: password → PBKDF2 → AES-256-GCM → your storage
## What it protects (and what it doesn't)   → links to SECURITY.md + docs/THREAT_MODEL.md
## THE ONE WARNING         There is no password recovery. None. Not by us, not by anyone.
## Sync tiers              Chrome sync (default, ~600 bookmarks, no thumbnails) vs Drive (large, thumbnails)
## Permissions             Table: permission → why → required or optional
## Privacy                 No telemetry. No analytics. No network calls except your Drive.
## Development             Prereqs, npm scripts, load-unpacked, test tiers → docs/DEVELOPMENT.md
## Architecture            → docs/ARCHITECTURE.md
## Releases                → docs/RELEASE.md + CHANGELOG.md
## Contributing            → CONTRIBUTING.md
## Security                → SECURITY.md (private reporting via GitHub advisories)
## License                 GPL-3.0-only
```

---

## 11. Risks & open questions

### Risks

| # | Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- | --- |
| R1 | `chrome.storage.sync` quota is tighter in practice than the math suggests | Medium | High | Phase 7 measures a real fixture and updates the documented ceiling; the 70 %/95 % guards degrade rather than break; Drive is the escape hatch. |
| R2 | `storage.sync` has no true compare-and-swap, so a fast two-device race could interleave a push | Medium | Medium | Read-verify-write plus post-write verification, bucket HMAC tags to detect torn writes, and an idempotent merge engine that converges on the next sync. Fuzz-tested in Phase 7. |
| R3 | ~~OAuth verification for `drive.file` takes weeks~~ **Retired 2026-08-10 — the risk does not exist.** | — | — | `drive.file` is **non-sensitive**, and an app whose scopes are all non-sensitive is exempt from OAuth app verification entirely: no form, no demo video, no unverified-app interstitial, no 100-user cap. This row previously said *Sensitive* and budgeted weeks of review into the release schedule. What publication *does* require is moving the consent screen out of *Testing* status, whose 7-day refresh-token expiry would silently break the PKCE fallback path (RELEASE §5.2). |
| R4 | Store review flags the `history` or `bookmarks` permission | Medium | Medium | Both are **optional** and requested in context; the justification strings are drafted in Phase 0 and refined in Phase 13. |
| R5 | Content-script image fetch is blocked by page CSP/CORS on many sites, so thumbnail coverage is poor | High | Low | Accepted by design: no thumbnail is a fine outcome, favicons always work. The opt-in extension-origin fetch exists for users who want coverage. Measure real-world coverage during Phase 11 and put the number in the docs. |
| R6 | `storage.session` key custody is a weaker posture than pure in-memory | Certain | Low–Medium | Documented in the threat model and in Settings; memory-only, never on disk, cleared on browser exit; timeout default 10 min; "require password after restart" on by default. |
| R7 | Users lose their password and blame the extension | High | Low (product) / High (support) | Typed acknowledgement at creation, a repeat warning in onboarding, a README section, a Store-listing sentence, and the encrypted-export flow pushed as the backup story. |
| R8 | MV3 service-worker termination causes subtle sync bugs | Medium | Medium | Phase 4 tests simulate termination explicitly; Phase 7's engine is restartable and idempotent; every long operation is resumable. |
| R9 | Scope creep across 14 phases | High | Medium | Each phase's "out of scope" list is binding. A fresh conversation that wants to do more should open an issue instead. |
| R10 | `_favicon/` returns the generic globe for sites not in the profile's cache | Certain | Low | Documented; the letter-avatar fallback is designed, not an afterthought. |
| R11 | Dev-dependency advisories accumulate, and clearing them needs major upgrades that contradict settled decisions (Vite → D2, Vitest → D5, ESLint → D6) | Certain | Low | **Nothing from npm ships.** `dist/` carries zero runtime dependencies (D4), enforced by `verify:invariants`, so a toolchain advisory can never reach a user of the extension — the exposure is the maintainer's own machine. Reviewed with `npm audit` at the end of every phase (§0); majors are executed as **one deliberate change in Phase 12**. Brought forward if a High lands on a path the build or CI actually runs. |

### Resolved decisions (previously open; settled by the maintainer's delegation — do not relitigate)

All six questions below were delegated back to the plan author and are now **binding**. A phase
conversation that wants to change one must open an issue and get it changed here first.

1. **License — GPL-3.0-only.** Final. Copyleft keeps forks of a security tool auditable, matches the
   prior art in this niche, and is compatible with Chrome Web Store distribution. The cost (no
   proprietary reuse of the crypto/sync modules) is a non-goal.
2. **Short description (≤ 132 chars)** — the working draft, refined for length/clarity in Phase 13
   and **repositioned on 2026-08-18**:
   > *Bookmarks Chrome doesn't know about. No omnibox autocomplete, opens in incognito, encrypted,
   > optional sync via your Google Drive.* (129 chars, measured)

   The draft read *your **own** Google Drive* and was recorded here as 131 characters. It was 133,
   and the Store rejected the 1.0.0 upload for it — 132 is a hard limit, not a truncation point.
   `scripts/verify-manifest.mjs` measures the built locale now.

   The 2026-08-18 rewrite is a **reordering, not a new claim**: a competitive survey found the
   "encrypted bookmark vault" niche already held by free, open-source extensions with the same
   cryptography, so *password-encrypted* — the old opening — was the one thing the text had in
   common with its competition, spent in its scarcest characters. Every fact survives, "encrypted"
   included; only the order changed. Full reasoning in
   [STORE_LISTING §2](docs/STORE_LISTING.md#2-short-description--132-characters). **What is settled
   here is the length limit and the set of claims, not the word order** — a future rewrite that
   keeps both needs no change to this list.
3. **Google Cloud + Chrome Web Store accounts** — the maintainer creates both under `zyndata`, at the
   start of Phase 10 (Cloud project + OAuth consent screen; verification takes weeks, so it starts
   early) and before Phase 13 (Store developer account, $5). Phases 0–9 are unblocked. Every step is
   in [RELEASE §5–§6](docs/RELEASE.md#5-google-cloud--oauth-setup).
4. **Minimum Chrome version — 116.** Set in the manifest as `minimum_chrome_version: "116"`. Floor
   drivers: `chrome.storage.session` (102), `OffscreenCanvas.convertToBlob` WebP (94),
   `CompressionStream` (80), and MV3 service-worker stability. Chrome 116 shipped in 2023; anything
   older is not a market worth constraining the design for.
5. **Native-bookmark deletion — never automatic.** Importing into the vault and deleting the Chrome
   originals are two separate, separately-confirmed actions (Phase 8). No "do both" convenience
   button: the deletion is irreversible from our side and is exactly the step a user might regret.
6. **Thumbnails on the Chrome-sync tier — not captured.** With `ChromeSyncProvider` active, no OG
   capture happens at all, so no device accumulates data that can never sync. The first time a user
   adds a page that *has* an OG image, they are offered a one-time, in-context opt-in for
   local-only thumbnails, with the tradeoff stated. Connecting Drive turns capture on by default.

### Still genuinely open (decide when the phase arrives, not before)

- **Measured `storage.sync` ceiling** — the ~600/~980 figures in
  [ARCHITECTURE §5.3](docs/ARCHITECTURE.md#53-capacity-math) are derived, not measured. Phase 7 must
  measure a real fixture and correct the number in ARCHITECTURE, README, and the quota-warning copy.
- **Real-world thumbnail coverage** — how many sites survive the content-script fetch (page CSP and
  image CORS both have to cooperate). Phase 11 measures it across a sample and puts the number in
  the docs. If coverage is very low, revisit whether the off-by-default extension-origin fetch
  should be offered more prominently.
- **`auto_publish` in the release workflow** — stays `false` until several releases have gone
  through the pipeline cleanly ([RELEASE §10](docs/RELEASE.md#10-rollback)).

---

*Changes to this plan are made on `dev` with a `docs:` commit. Phases should be renumbered only if
absolutely necessary — the phase number is the contract with the executing conversation.*
