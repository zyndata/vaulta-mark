# Accessibility

What VaultaMark commits to, how it is checked, and the keyboard-only walkthrough PLAN §9 Phase 12
asks for. Written for two readers: someone deciding whether this extension is usable for them, and
whoever changes the UI next.

The short version: **every screen is operable with a keyboard alone, and there is no action that a
pointer can perform and a keyboard cannot.** Dragging is a shortcut throughout, never the only route.

---

## 1. What is enforced, and where

| Commitment | Enforced by |
| --- | --- |
| Zero critical or serious axe violations, on every document | `test/e2e/a11y.ts`, called from `manager.spec.ts`, `popup.spec.ts` and `onboarding.spec.ts` |
| 4.5:1 contrast in light **and** dark | The same run — `color-contrast` is in the WCAG 2 AA tag set and is deliberately not excluded. Example text in an empty field: `test/e2e/layout-popup.spec.ts` |
| Every user-facing string is translatable | `scripts/verify-strings.mjs` (INV-10) |
| Every document declares the language it is shown in | `test/unit/ui/document-language.test.ts`, for the popup and the manager in browsers we do and do not ship a language for; `test/e2e/locale-fit.spec.ts` reads both in a real Chromium in Polish — axe checks only that a `lang` is there (ARCHITECTURE §18.6) |
| `prefers-reduced-motion` is honoured everywhere | Every `transition` and `animation` in `src/**/*.css` has a `@media (prefers-reduced-motion: reduce)` rule; the hover preview checks it in script (`src/ui/thumb.ts`) |
| Focus rings are never clipped | `test/e2e/focus-ring.spec.ts`, which **measures** rather than reads the CSS |

**A "page" here means a document, not a URL.** VaultaMark ships two HTML files and about a dozen
documents: the popup alone is create, unlock, unlocked and settings; the manager is the list, a
selection, a modal, the QR dialog, settings, import/export, the conflict screen, the incognito
prompt and five onboarding steps. Each is a different tree to assistive technology, and testing "the page" would
reach only the first of each pair. The axe assertions are therefore spread through the specs, at the
point where each document is already on screen — see the note at the top of `test/e2e/a11y.ts`.

---

## 2. The keyboard-only walkthrough

Run this with the mouse unplugged, or with the pointer parked off-screen. It is the manual pass; the
automated suite covers the assertions but cannot tell you whether the *order* things happen in makes
sense.

### 2.1 First run

1. Install. The setup flow opens on its own.
2. **Tab** through step 1 and press **Enter** on *Next*. Every step's controls are in reading order,
   and the step counter is the first thing a screen reader reaches after the heading.
3. Step 2 is a form. Tab reaches password, repeat, the strength meter's description, and the typed
   confirmation. *Create vault* stays disabled until the phrase is typed — and pressing *Next*
   instead says why, in the live region, rather than doing nothing. On a second computer the form has
   one field, the password of the vault already synced here, and the keyboard starts in it.
4. Steps 3 and 4 are read-only and a permission button respectively.
5. Step 5 cannot be completed from here by anybody: the "Allow in Incognito" checkbox is on a Chrome
   page no extension can reach. **Open that page** is a button that really opens it, *Re-check* asks
   the API rather than the tab and keeps the keyboard until the setting is on — the button is gone
   then, and *Finish setup* has it — and *Skip for now* is a real answer that finishes setup and leaves a
   persistent nudge in the manager. **Enter** on *Finish setup* once the toggle is on — though
   turning it on reloads the extension and closes this tab first, which the screen says before it
   happens. It is the last step, so nothing is lost.

### 2.2 The popup

The popup is a single tab ring, top to bottom: the filter, the selected tab, the folder path when
there is one, each row, the row's delete button, then the three footer buttons. **Escape** closes
it, as it does any Chrome popup.

- The two tabs — **Recent** and **Folders** — are one tab stop. **←** and **→** (or **Home** and
  **End**) switch between them as they move.
- On **Folders**, **Enter** on a folder goes into it and puts the keyboard on its first row.
  **Alt+←** goes back up from anywhere in the popup, onto the folder you left; **Backspace** in the
  empty filter goes up too and leaves you in the filter. A folder row is announced with its count —
  "Recipes, 9 bookmarks" — and the path above the list is a navigation landmark, "Folder path".
- A search covers the whole vault from either tab. A result in a folder is read with it, after the
  address: "in folder Work › Projects".

- **Tab** to the filter and type. The list narrows as you type; the count below it is a live region,
  so a screen reader hears how many matched without moving.
- **Tab** to a row and press **Enter** to open it. If "Allow in Incognito" is off, this opens the
  guided prompt in a tab rather than opening the bookmark — which is the product working, not
  failing, and the prompt says so.
- After a delete, the undo offer is a button in the tab ring for the full eight seconds. The bar
  drawing the deadline is decoration; the button is the thing, and it is reachable.
- In the settings, changing the timeout or ticking a box leaves the keyboard on that control, though
  the screen is drawn again around it.

### 2.3 The manager

**`/`** focuses the search box from anywhere on the page that is not already a text field.

The window is four tab stops in order: the search box, the sidebar tree, the list, the detail pane.
The sidebar and the list are **one stop each**, not one per row — that is what a roving tabindex and
`aria-activedescendant` buy, and it is why Tab does not take forty presses to cross a vault. The very
first **Tab** shows *Skip to bookmarks*: **Enter** on it goes to the list, from any of the manager's
screens.

**A repaint does not move the keyboard.** The sidebar, the toolbar and the detail pane are drawn
again whenever what they show changes — your own navigation, or a change made elsewhere: a bookmark
added from the toolbar menu, a sync, an edit in another window. The control you were on is found
again in what was drawn, by what it is rather than where it was: **→** on a folder leaves you on that
folder, and the folder you are on is the tree's tab stop. A button that has nothing left to do once
pressed — *Clear selection*, with nothing selected — hands the keyboard to the list. What is typed
into the detail pane and not yet saved stays, caret and all, while the pane still shows that
bookmark; a field you have not touched shows the change made elsewhere.

**A change that takes the bookmark out of the list empties the pane** — made elsewhere or here: the
bookmark moved or deleted, or no longer in the search, tag or *Untagged* being shown. If you were
typing in the pane, the keyboard stays on it, not the list: there, keys typed for a note would run the
list's commands — Enter would open another bookmark. What was typed is kept for that bookmark: the
next time it is selected, wherever it is now, the text is back in its fields, still unsaved, and the
fields you had not touched show what the change made of them. The tags are one field: if you had
typed a tag there, one added from the toolbar is not shown beside it. The text is kept in this page
only, until the vault locks or the page closes. Leaving the bookmark yourself drops what was typed, as
it always did — selecting another row, opening a folder or a tag, a search — and so do saving it and
deleting it here, even if the delete is undone; a folder deleted around it does not.

**In the list** (a multi-selectable `listbox`; its `aria-description` says most of this out loud):

| Key | Does |
| --- | --- |
| **↓** / **j** | Move the cursor down |
| **↑** / **k** | Move the cursor up |
| **Home** / **End** | First / last row |
| **Shift+↑ / ↓** | Extend the selection, or take back the last row of it |
| **Ctrl/⌘+A** | Select everything in view |
| **Enter** | Open a bookmark in incognito; enter a folder |
| **e** | Jump to the detail pane's title field — the one place an item is edited |
| **p** | Show the preview picture, if there is one |
| **Delete** / **Backspace** | Delete the selection, with the undo offer |
| **Alt+↑ / Alt+↓** | **Move the selected items one place** (the equivalent of dragging) |
| **Escape** | Clear the selection |

**In the folder tree** (a real ARIA `tree`):

| Key | Does |
| --- | --- |
| **↑ / ↓** | Move between visible folders |
| **→** | Open a folder, or step into it if it is already open |
| **←** | Close a folder, or step out to its parent |
| **Home** / **End** | First / last visible folder |
| **Enter** / **Space** | Go to that folder |
| **F2** | Open that folder's panel — rename it, or delete it |
| **Delete** | Delete the folder, after asking — about its contents too, if it has any |

Opening and closing a folder is not going to it: the list, the search, the selection and what is
typed in the detail pane stay as they are.

**Reordering is the one place where a pointer gesture needed a deliberate equivalent**, and Alt+arrow
is it — not a lesser version but the same operation: repeated, it reaches every position, and it
needs no "pick up / put down" mode for a screen reader to narrate. Re-parenting has always had its
keyboard route in the toolbar's *Move to…*.

Reordering only applies where a position is visible: in the list, under the **My own order** sort,
inside a folder, with the search box empty. Pressing Alt+arrow in any other view of the list says so
in the status line rather than doing nothing silently. A folder lists its subfolders first whatever
the order, so a bookmark moves among the bookmarks and a folder among the folders: Alt+↑ on the first
bookmark stays where it is, as it does on the first row. The folder tree is always A–Z, so it offers
no reordering at all: a folder dragged onto another goes into it, and a folder's place among its
siblings is set in the list, inside its parent.

**Everywhere else**: dialogs are real `<dialog>` elements, so Escape closes them and focus is
trapped and restored by the browser. **Escape also leaves the three full-window screens** — Settings,
*Import & export* and the conflict screen — which is what their *Back to bookmarks* button does; with
a dialog open the key belongs to the dialog and closes only that. The two column splitters are
`role="separator"` with `aria-valuenow`, and arrow keys resize them.

### 2.4 Browser-level shortcuts

These are Chrome commands, changeable at `chrome://extensions/shortcuts`, and they work with no
VaultaMark window open. Settings → *Keyboard shortcuts* lists them with whatever they are **actually**
bound to — Chrome leaves a suggested combination unbound when another extension claimed it first —
and has a button that opens that page:

| Default | Does |
| --- | --- |
| **Ctrl/⌘+Shift+S** | Add the current page to the vault |
| **Ctrl/⌘+Shift+L** | Lock the vault now |
| **Ctrl/⌘+Shift+B** | Open the manager |
| **Ctrl/⌘+Shift+X** | Close this tab and forget the site (only when *Quick close* is on) |

Two of these have no window to report into, so they report on the **toolbar badge**. That is a
deliberate constraint rather than an oversight: `chrome.notifications` is a permission, and INV-9
says the permission set does not grow for a convenience. One refusal also says why in words: while
the badge shows `!` for an address too long to save, the button's tooltip is the sentence the add
form would have shown.

---

## 3. Known limits

- **The toolbar button cannot be reached by keyboard from a page.** That is Chrome's, not ours;
  `Ctrl/⌘+Shift+S` exists precisely because of it.
- **"Allow in Incognito" cannot be switched on by anything we ship**, keyboard or otherwise. It is a
  checkbox on `chrome://extensions` and there is no API for it. What the prompt *can* do — and now
  does, from a button that is a normal tab stop — is open that page for you; the toggle itself is
  yours to flip. (An `<a href="chrome://…">` would be refused, which is why it is a button and not a
  link: ARCHITECTURE §9.)
- **The row eye is not a tab stop and cannot be**: a `listbox` may not contain interactive
  descendants at all, so the eye on a row is a `span`. **p** is its equivalent.
- **The folder twisty and the folder pencil are not tab stops either**, for a different reason: a
  `treeitem` *may* hold a button, but the tree is deliberately one tab stop rather than one per
  folder, and a tabbable control on every row would undo that. **→ / ←** are the twisty's equivalent
  and **F2** is the pencil's. All three are the real operation, not a workaround.
- **A QR code cannot be read by a screen reader, and nothing here pretends otherwise.** The canvas
  is `role="img"` with a name saying what it is, not the address itself: reading a hundred
  characters of query string aloud is not an accessible name, and the address is in the detail
  pane's URL field behind the dialog, where it can be read, edited and copied. The feature's
  audience is a camera.
- **Screen readers have not been tested by a screen-reader user.** The automated pass proves the
  markup is right; it does not prove the experience is good. That remains open, and saying so is
  more honest than a claim the test suite does not support.
