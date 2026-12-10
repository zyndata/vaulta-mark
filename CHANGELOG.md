# Changelog

All notable changes to VaultaMark are documented in this file.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This file is maintained **by hand**, in the same commit as the change it describes. It is written for
users; commit subjects are written for whoever reads the history. See
[docs/RELEASE.md §1](docs/RELEASE.md#1-branching-model) for how commit types map to the sections
below.

## [Unreleased]

### Added

- **Folders in the toolbar menu.** The menu now has two tabs: **Recent**, the list it always showed,
  and **Folders**, which walks your folders one at a time, with a path above the list and a way back
  up. "Add this page" saves into the folder you are looking at, and says so. The menu opens on the
  tab you used last, and in the folder you were in until the vault locks. Rename, move and delete
  folders in the manager, as before.
- **The toolbar menu's search marks what it found, and says where it is.** Matching words are
  highlighted in the titles, as in the manager, and a bookmark that is in a folder shows the folder
  after its address — the search covers the whole vault from either tab.
- **A synced copy that stays unfinished or unreadable for a day can be replaced.** When the computer
  that was sending changes was reset or is no longer used, or the copy in Google Drive was damaged,
  sync waited for good. Once the synced copy has stayed so, unchanged, for a day, Settings → Sync
  offers to replace it with this computer's copy, after a second press that says what is lost:
  whatever the unfinished upload carried, and anything that is only in the synced copy. It also says
  plainly that a copy that cannot be read cannot be checked against your vault, so it may belong to
  another vault, and that replacing it deletes it whichever vault it belongs to.

### Security

- **The panic shortcut closes VaultaMark's pages, as it always said it would.**
  <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd> locked the vault at once, but VaultaMark's tabs
  stayed open on screen: the manager saying that the vault had just been locked, the setup guide on
  the step it was on. Now every VaultaMark tab closes, after the vault has locked. A window that held
  nothing else gets a new tab instead of closing, so the shortcut never closes Chrome. Locking any
  other way leaves the tabs where they were: the manager shows that the vault is locked, the setup
  guide stays on its step (see the next entry), and the guided prompt for opening in incognito,
  which shows nothing from your vault, stays as it is.
- **Locking takes your vaulted sites off the setup guide.** After its history check, the setup
  guide lists the sites in your vault that Chrome's history still holds, and that list stayed on
  screen when the vault locked. Any lock now puts the history step back to where it starts, and
  closes the question it was asking.
- **A lock closes any dialog that was open.** Locking after the idle timeout, with the panic
  shortcut, with *Lock now* or on switching away left an open dialog on screen over the locked page:
  a bookmark's QR code that anyone could scan, the list of your folders, or a confirmation naming a
  bookmark. Dialogs in the manager and the toolbar menu now close with the lock, as if you had
  cancelled them. The one-time question about preview pictures goes away too, and is asked again
  next time rather than counted as a "no".
- **Locking while the vault is being destroyed no longer leaves it half destroyed.** If the vault
  locked while its synced copy was being removed, the synced copy was deleted but the vault on this
  computer was kept, and the manager said only that the vault was locked. The destroy now finishes;
  one that arrives after the vault has already locked changes nothing and says so.
- **Destroying the vault while a change is being saved or a sync is running erases everything.**
  A bookmark being saved at that moment, or a sync still sending, could write part of the vault
  back after the destroy: on this computer, a damaged vault that would neither unlock nor let a new
  one be created; in Chrome sync, the copy the destroy had just removed, so this computer offered to
  bring back the vault it had just destroyed. The destroy now lets both finish first, then removes
  what they wrote — also when the panic shortcut is pressed while it runs, which locks without
  waiting for the save. A preview picture or a site icon being stored at that moment, just captured
  from the page or still arriving from Google Drive, was written back too, encrypted, onto a
  computer just told it held no vault; it is now dropped.
- **Locking forgets which of your sites have no stored icon.** VaultaMark keeps in memory the sites
  it found no stored icon for, so that drawing a list again does not look them up again. The list
  lasted until Chrome next stopped VaultaMark in the background, which an open VaultaMark page puts
  off, so the names of sites in your vault could stay in memory after the vault had locked. A lock
  now empties it. So do destroying the vault and "Use the synced vault on this computer", after
  which the icons the next vault had stored for those sites stayed hidden. A site still being looked
  up when the vault locks or is replaced is not added to the list afterwards.
- **A new master password stays changed on every computer.** If another computer synced before this
  one had sent the change, or had made more edits offline, sync put the old password back: the new
  one was refused as wrong, and the old one — perhaps the reason for changing it — opened the vault
  again everywhere, the synced copy included. Moving the vault between Chrome sync and Google Drive
  could do the same with the copy left behind. The change is now kept, and it goes to your other
  computers right away instead of waiting for the next edit.
- **A computer whose password change lost to another one's says so.** When the master password is
  changed on two computers before either has synced, the change that reaches the synced copy first
  is the one kept everywhere. The other computer's own new password then stopped working with
  nothing but "That password is not right." Now, whenever a wrong password is typed on that
  computer — to unlock, to change the password, or to export — it says that the master password
  was changed on another computer and to use the new password, until a right password is typed. Your other computers never say it, and nothing about it
  is synced.
- **Locking is not undone by anything that happens while the lock is still running.** A lock
  clears the key last, after cleaning vaulted sites from history and saving pending changes —
  which can take seconds. Anything that arrived in that time, such as an open manager asking for
  an icon, could reopen the vault in memory, and a settings change or a keep-alive could write the
  key back. Nothing reads the session as open while a lock is under way now. Nor does the check for
  changes from your other computers leave its timestamp behind after a lock that landed while it ran,
  nor a bookmark opened in a normal window leave its site behind in memory, to be cleared from
  history, when the vault locked while the window was opening. A sync that was still running when
  the vault locked no longer puts a Google Drive access token, or its count of Chrome sync writes,
  back into memory after the lock has cleared it — nor does a bookmark being added when the vault
  locked, as its icon and preview go up to Google Drive.
- **A lock that arrives while the vault is being unlocked holds.** Pressing the panic shortcut, or
  any other lock, while VaultaMark was still checking the password left the vault open once the
  check finished, although every open page already showed it locked. The unlock now gives way, and
  the vault stays locked.
- **A page can no longer stop Chrome sync through the title of a link you save from it.** *Add link
  to VaultaMark* names the bookmark after the text selected on the page, and the page decides what
  that is: it could select a huge amount of text and hide the highlight, and the bookmark came out
  too big for Chrome sync, which then failed on that computer until the bookmark was found and
  renamed. The selected text is now cleaned of invisible characters and line breaks, and when it is
  longer than 300 characters it is not used: the bookmark is named after the site instead, as for a
  page without a title. Titles you type, and titles in an import, are never shortened.
- **Addresses longer than 2,048 characters are not saved.** A page decides how long the address of
  a link on it is, and one long enough could fill Chrome sync with a single bookmark, so that sync
  failed on that computer until the bookmark was found and edited. Such an address is now refused.
  The toolbar menu, the manager's add form and a bookmark's address box say it is too long and
  suggest saving the site's shorter link, if it has one; the right-click menu and the keyboard
  shortcut show the toolbar's red `!`, and while it shows, the button's tooltip says the address is
  too long. A bookmark you already have with a longer address keeps it, can still be edited, and
  its address can be shortened but not lengthened; on its page, the toolbar menu still knows it is
  saved and still offers to refresh its preview. Restoring a backup brings its addresses back as
  they were. An import from Chrome's bookmarks skips a longer one and counts it with the others it
  skipped.
- **A crafted backup can no longer keep your vault from unlocking.** A file can say how hard its
  password is to check, and nothing set an upper limit: a file made to ask for billions of rounds
  kept VaultaMark checking for minutes or hours, and until that ended the vault could not be
  unlocked, backed up or given a new password. A file asking for more than ten million rounds is
  now refused as damaged at once, without checking its password. Every version of VaultaMark has
  used 600,000, so no vault or backup it made is affected.
- **A crafted bookmark that an earlier import let in no longer breaks your vault.** A file could
  carry a bookmark whose tags or other details were not in the form VaultaMark writes them. On every
  computer that had it, the tag list and search stopped working, adding at the top level could
  fail, and sync failed on whichever computer had to combine it, even after it was deleted. Such
  details are now left out when the vault is read, so everything works again by itself. A crafted
  bookmark or folder with no usable identity is left out whole: deleting one could delete
  everything at the top level.
- **Restoring refuses a file whose bookmarks are not in the form VaultaMark writes them.** Such a
  file is reported as damaged before anything in your vault changes. Backups and sync files
  VaultaMark made restore as before, unless an earlier version made one from a vault that an earlier
  import had already let such a bookmark into. And a replace no longer hides bookmarks the file put
  in a folder it does not have: they arrive at the top level, as a merge already did.
- **The undo of a replace no longer keeps your old vault after its 24 hours.** The encrypted copy
  kept for *Undo the import* was deleted only when the Import/Export screen was opened again, so
  one nobody went back for stayed on this computer for good. It is now deleted within twelve hours
  of expiring while Chrome runs, whether the vault is locked or not.
- **A page's picture that claims to be huge is refused before it is opened.** A file of a few bytes
  can claim to be tens of thousands of pixels wide, and VaultaMark refused it only after Chrome had
  unpacked it, at a cost of up to a second and over a gigabyte of memory. The size a preview picture
  or site icon claims is now checked first.

### Fixed

- **A change made on one computer while another is syncing is kept.** If the other computer was in
  the middle of combining the two vaults when the change was sent, it could send its own copy over
  it without having seen it, and the next sync dropped the change on both: a new bookmark was
  deleted, an edit was undone or a deleted bookmark came back, with no conflict and no error. That
  computer now sees it has been overtaken, says "Another device wrote first" and syncs again.
- **Unlocking brings in what your other computers changed.** Nothing checked for their changes at
  the moment the vault opened — the check meant to run when the browser starts always found the
  vault still locked — so they arrived only with the next edit here, or after pressing *Sync now*.
  Unlocking now syncs straight away.
- **Changing a setting on another computer no longer keeps this one unlocked for longer.** Every
  setting that arrived by sync — even a new sort order — restarted this computer's idle timer, so a
  vault left unlocked here stayed open for another full timeout each time something was changed
  elsewhere. A shorter timeout chosen on another computer still applies here at once.
- **"Clear this site from my history afterwards" is kept when Chrome closes before the vault
  locks.** The list of sites waiting to be cleared lived in memory only, so closing Chrome, an
  extension update, or a panic lock lost it without a word, and the site stayed in your history.
  The list is now also kept on this computer, encrypted like your bookmarks and never synced, and
  whatever the vault did not get to clear at a lock is cleared just after the next unlock. The note
  under the checkbox says when each of those happens, the "Lock the vault now" shortcut included.
- **Changes another computer has not finished sending are waited for, not overwritten.** Chrome
  sync delivers a computer's changes piece by piece, and while only part of them had arrived — or
  for good, if that computer was closed half way through — this one called the synced copy a
  different vault; on Google Drive, a copy cut short in upload was replaced with this computer's
  own, which undid the other computer's last changes everywhere. Sync now says another device has
  not finished sending its changes — on Google Drive, where a copy cannot be caught half way, that
  the synced copy cannot be read — writes nothing, and picks them up once they are complete; the
  computer that was interrupted finishes sending on its next sync. Nor does a computer send its own
  changes on top of the unfinished copy any more, which on Chrome sync left the two unable to sync
  with each other until a bookmark in the unfinished part happened to be edited again. Moving the
  vault between Chrome sync and Google Drive while such a copy is there called it a different vault
  too, and offered to replace it with this computer's, or said only that the move did not work; the
  move now says another device has not finished sending its changes — or, on Google Drive, that the
  copy there cannot be read — and leaves that copy alone. A different vault's copy caught half way
  on Chrome sync, which this computer used to send its own copy over, is left alone as well: called
  a different vault when what has arrived of it shows that, and otherwise waited for like any
  unfinished copy, by sync and by a move alike. Until the rest of it arrives, Settings offers only to
  overwrite it, and says why using it on this computer is not offered yet.
- **Overwriting the synced copy with this vault checks it first.** The choice offered when the
  synced copy turns out to be a different vault acted on what the page had shown, however long ago,
  so a copy sorted out on another computer since was deleted all the same. It now syncs first, and
  deletes nothing if the copy is no longer a different vault.
- **Settings → Sync shows what sync finds while it is open.** The sync error, and the choices that
  go with it, were drawn only as Settings opened — and once the extension had been asleep, not even
  then — so they could be missing until Settings was opened again after a sync, *Sync now*
  included. They now appear, and go away, as each sync finds them.
- **A request Google Drive turns down no longer gets the copy in Drive replaced.** When Drive
  refused to send the vault file, or something on the network answered in its place, the answer was
  taken for a damaged copy and this computer's own was uploaded over it, undoing what your other
  computers had sent since this one last synced. Sync now says it failed, writes nothing, and tries
  again.
- **A hiccup at Google no longer signs Google Drive out.** Where Chrome itself is not signed in to
  Google, Drive sync keeps a sign-in of its own, and any answer from Google other than a fresh one —
  a server error for a minute, a request to slow down, or a Wi-Fi sign-in page answering in Google's
  place — threw that sign-in away: sync said it needed you to sign in again, and nothing would make
  it work short of disconnecting Drive. Now only Google saying the access is gone does that. Anything
  else is a failed sync, tried again with the same sign-in.
- **"Sync needs you to sign in again" can be answered.** Once Google Drive was connected, nothing
  asked Google for access again, so after access was withdrawn from your Google account, refused by
  Google, or lost by using another computer's vault on this one, sync said it needed a sign-in and
  offered no way to do it: the only way out was to switch back to Chrome sync and connect Drive
  again, and a vault too big for Chrome sync could not switch back at all. Settings → Sync now shows
  **Sign in to Google again** in the Google Drive part while sync needs it; your vault stays on
  Drive. Keep the vault unlocked until Google's window closes: if it locks before then, the sign-in
  does not count, and once you unlock, the button is still there to try again. The message, which
  the manager's toolbar shows too, now says where the button is: "Google Drive needs you to sign in
  again — open Settings → Sync."
- **Switching back to Chrome sync when it holds a different vault says so.** The refusal said the
  different vault was in your Drive folder, and offered the two choices meant for that case. But on
  the way back the other vault is in Chrome sync, and both choices acted on Drive, where the copy is
  your own vault's: one connected Drive again and said the synced copy had been replaced, the other
  swapped the vault on this computer for its own copy in Drive, losing anything that had not reached
  Drive yet. It now says the different vault is in Chrome sync, that your vault still syncs through
  Google Drive and that nothing was changed, and offers neither choice.
- **Connecting Google Drive on a second computer keeps what the first one did there.** The second
  computer uploaded its own copy over the vault it found in Drive, so bookmarks added or changed on
  the first computer after it moved to Drive disappeared from both. The two are now merged, and a
  bookmark the two computers changed differently is shown as a conflict for you to settle — also for
  a computer coming back to Drive after a spell on Chrome sync, and when another computer syncs
  during the move. Moving back to Chrome sync while another computer still uses it is fixed the same
  way.
- **A move between Chrome sync and Drive that cannot finish says what happened.** Moving back to
  Chrome sync when the two vaults together are too big for it now changes nothing and gives the
  numbers, instead of "That did not work" after bringing in the other computer's bookmarks anyway;
  the size check is exact now, so a vault with long notes that compress well is no longer refused
  when it would fit. A move that fails after merging no longer says that nothing changed.
- **A new, empty vault on another computer can no longer wipe this one through sync.** If another
  computer replaced the synced copy with a vault of its own before adding anything to it, this
  computer read that as its own vault emptied: it deleted every bookmark not changed since the last
  sync, and could stop accepting its own password. It now reports two different vaults and offers
  the usual two choices. Connecting Google Drive turns down such a folder the same way.
- **Undoing a delete no longer asks your other computers about an edit nobody made.** If the undo
  reached a computer after the delete already had, sync showed an "edited on one device, deleted on
  the other" conflict there and kept the bookmark deleted until someone answered. Now the bookmark
  simply comes back everywhere.
- **A sync conflict no longer erases changes your other computer makes while it waits.** While a
  conflict on a bookmark waited for your answer, every sync sent the other computer's version as it
  was when the conflict was found, undoing any note, move or rename made there since, and "Keep
  theirs" offered that old version. The conflict now follows the other computer's changes, and it
  closes on its own once the two agree on everything they disagreed about.
- **Merging in a backup no longer replaces a sync conflict on the same bookmark.** The import's own
  question took the conflict's place, and this computer's version was then sent over the other's
  without anyone choosing. The sync conflict now stays until you answer it; import the file again
  afterwards to see its version of that bookmark.
- **Answering a sync conflict during a sync sticks.** If this computer was syncing at that moment,
  the conflict could come back, *Keep both* could then add a second copy, and *Keep this device's*
  could stay here until something else changed. The answer now waits for that sync to finish.
- **Changes made as the extension wakes up are kept, and the vault still opens afterwards.** Chrome
  puts the extension to sleep after half a minute without use, and two requests that woke it at once
  — opening a bookmark while the manager loaded previews — could each open their own copy of the
  vault. A change saved through one of them could be lost, or leave the vault describing its own
  storage wrongly, so that the next unlock refused it as damaged.
- **Closing Chrome while a change is being saved can no longer make the vault impossible to open.**
  A change was saved in two steps, and stopping between them made every later unlock refuse the
  vault as damaged, with no way to restore or remove it from inside the extension. It is saved in
  one step now: either the change is kept, or the vault is exactly as it was.
- **A vault that such an interrupted save already made impossible to open is repaired when you
  unlock it.** Unlocking with your password now rebuilds the vault from what was saved, after
  keeping a copy of the damaged parts on this computer, and then syncs it like any other change. The
  toolbar menu says so, and says when some bookmarks or folders may be missing — at the next unlock
  if the vault was locked, or Chrome closed, before the repairing unlock could. Nothing is repaired
  on a wrong password, and a vault damaged in a way that cannot be repaired is left exactly as it
  was, with a message that says what still works. If Chrome's storage for VaultaMark is too full for
  the repair and the vault syncs through Google Drive, it makes room by removing preview pictures
  and site icons kept on this computer — first those this computer has seen saved in your Drive,
  then the rest; in each, every preview before any icon, and the ones viewed longest ago first —
  only as many as the repair needs, with a little to spare, and tries once more. Nothing else is
  removed for it, and the toolbar menu says, beside the repair, that some were removed. What is
  saved in your Drive is downloaded again when it is next shown. A vault damaged by an earlier
  version has no record of what was saved there, so a preview or icon that version had not yet
  uploaded can be lost: *Refresh preview and icon* on that page captures it again. On Chrome sync
  nothing is removed, and the unlock says the repair could not be saved.
- **A large vault on Google Drive keeps saving when Chrome's storage for VaultaMark is full.**
  Preview pictures and site icons kept on this computer could take 9 of its 10 MB, and past a few
  thousand bookmarks every change failed to save and was lost when the vault locked. They now keep
  less as the vault grows, and a change that still finds no room removes enough of them to be
  saved and to leave room for what follows it, syncing first. Those in your Drive come back when
  next shown. On Chrome sync nothing is removed to save a change.
- **Syncing with Google Drive no longer fails again and again when Chrome's storage for VaultaMark
  is nearly full.** A sync now makes its room the way saving a change does.
- **A page you add keeps its preview and site icon when Chrome's storage for VaultaMark is nearly
  full.** They were not kept, nor saved to your Drive. Older ones kept on this computer now make
  room for them.
- **A preview or site icon from Google Drive is shown even when Chrome's storage for VaultaMark is
  full.** It was downloaded and then not shown at all, because this computer could not keep a copy.
- **Opening the toolbar menu on a page you have already saved says so straight away.** "This page is
  already in your vault", with *Refresh preview and icon* beside it, was meant to appear as soon as
  the menu opened, and only ever showed up after *Add this page*. Deleting that page from the list
  underneath takes the message down, and *Undo* brings it back. The refresh is offered only where
  previews are kept: on Chrome sync without pictures kept on this computer it could not do anything.
- **Connecting or disconnecting Google Drive shows each step as it happens.** The status line stayed
  on "Asking Google for permission…" for the whole copy and check of your vault, and on "Getting
  ready…" when disconnecting.
- **Destroying the vault says what happened to its synced copy.** The message saying whether the
  copy in sync was deleted, kept as you asked, or could not be reached never appeared. It now shows
  at the bottom of the manager, and "could not be reached" stays on screen until something else
  replaces it.
- **"Delete the originals from Chrome" empties a ticked Bookmarks bar or Other bookmarks.** Ticking
  one of Chrome's own folders, or every bookmark in it, deleted nothing and reported one failure, so
  those addresses kept appearing as suggestions while you typed. Everything inside the folder is
  removed now, the folder itself stays, and the confirmation counts only what will be deleted.
- **"Delete the originals from Chrome" keeps what the import skipped.** A bookmark the import could
  not copy — a bookmarklet, a Chrome page, a local file, an address too long to save — was deleted
  with the rest when you ticked it or its folder, and was then in neither Chrome nor the vault.
  Pressing the button now unticks such bookmarks, and the folders holding them, and the
  confirmation says how many stay in Chrome. The same goes for a bookmark counted as a duplicate
  whose address differs from the saved one after the `#`, such as a second mail label or another
  page of the same web app. The manager remembers what an import skipped only while it stays open:
  once it is reloaded or opened again, it deletes what is ticked, so import again before deleting.
- **A bookmark added while the vault is syncing or importing is kept and synced.** An add that
  landed while sync was installing a merged vault was saved on this device but not sent to the
  others until something else changed; one that landed during an import could disappear
  altogether, although it had been reported as added. An import that replaces the vault now also
  puts such a bookmark into its undo.
- **Changing the master password while the vault is busy cannot make it impossible to open.** A
  change saved during the few seconds the new password is being processed could leave the vault
  describing its own storage wrongly, and the next unlock would refuse it as damaged.
- **"Refresh preview and icon" works on pages saved with tracking parameters.** A page saved from
  an address carrying `utm_…` parameters is stored without them, and the refresh then decided the
  page in front of it was a different one and quietly changed nothing.
- **Refreshing an icon on another computer no longer deletes it from every computer.** With Google
  Drive connected, *Refresh preview and icon* in the manager, on a computer whose Chrome had never
  visited the site, removed the site's icon from Drive, so every computer lost it. A refresh now
  only replaces an icon with a real one — the page's own, or the one Chrome has — and keeps the
  icon it has when neither offers one.
- **Refreshing a preview says what actually happened.** *Refresh preview and icon* in the toolbar
  menu answered "This page offered no preview picture." whenever no new picture came of it — also
  when the page did offer one and it could not be downloaded or used, when Google Drive could not
  be reached, and when Chrome did not let VaultaMark read the page at all. It now says which, and
  says nothing about the icon of a page it could not read.
- **A preview refresh that cannot fetch the picture keeps the one you had.** When the page's
  preview picture could not be downloaded — a slow or busy server, a network error — or was one
  VaultaMark does not keep, *Refresh preview and icon* deleted the stored preview, on this computer
  and, with Google Drive, on every other. The old preview now stays; only a page that no longer has
  a preview picture at all loses it.
- **A refresh that removes a preview, or changes only its words, shows up at once.** The manager
  kept showing the eye of a preview the toolbar menu had just removed, and your other computers
  heard of the change only with the next unrelated one. Such a refresh now updates open pages and
  syncs, as any other edit does.
- **Your other computers show a refreshed preview, not the one they saw before.** After a preview
  was refreshed, or a bookmark's address changed and its new page captured, every other computer
  that had already shown the old preview kept showing it, for as long as it stayed in that
  computer's storage. A preview is now shown only while it is the picture the bookmark records;
  otherwise the new one is fetched from Google Drive, and while Drive does not have it yet the
  preview says the picture is not on this computer.
- **A preview that is not on this computer no longer says it is in Google Drive.** With Chrome
  sync, a preview picture kept on one computer only showed "Preview stored in Drive." on your other
  computers, and on that one once its storage had let the picture go, though it was in Drive
  nowhere. It now says "The preview picture is not on this computer.", which is also what it says
  with Google Drive after a refresh whose new picture has not reached Drive yet.
- **A preview whose picture has not reached Google Drive says the picture is not on this
  computer.** When a new bookmark's preview picture had not been uploaded to Drive yet, or its
  upload had failed, its preview on your other computers said nothing about the picture: it showed
  only the page's title and summary, or "No preview available." for a page with neither. It now
  says "The preview picture is not on this computer.", and shows the picture once it is on Drive.
- **A preview pinned with a quick click stays open.** Clicking a bookmark's eye within a moment of
  pointing at it opened the preview, swapped it for one that was not pinned, and closed that when
  the pointer moved away. In the manager, <kbd>P</kbd> pressed just after the pointer crossed
  another bookmark showed that bookmark's preview instead, until the pointer moved on. A preview
  pinned either way now stays.
- **A preview refreshed while it was being opened keeps the new picture.** With Google Drive, a
  preview opened from Drive — a hover, or the manager's details — at the moment it was refreshed on
  the same computer could put the picture before back over the new one, which this computer then
  went on showing. A preview opened during a refresh now leaves the stored pictures as they are.
- **A preview removed on another computer no longer takes space on this one.** Its picture, once
  shown here, could not be shown again, yet stayed in this computer's storage until the room was
  needed. The tidy-up VaultaMark runs every twelve hours with the vault unlocked now deletes it
  here; nothing is deleted from Google Drive.
- **"Delete this page from history" deletes that page and no other.** For a bookmark whose address
  ends without a `?…` part, such as a forum's front page or a site's home page, the warning that the
  page is still in history and the button beside it counted every visit to an address behind it
  that had one — each topic of the forum, each search on the site — and the button deleted them
  all. The other way round, a page named by its `?…` part, such as `product.php?id=5`, was never
  found in history after a visit from a link with tracking parameters on it. And on a site that
  writes its addresses in an older regional encoding instead of UTF-8, as some older Polish shops
  and forums do, two different searches or products were taken for one page, and the button
  deleted both. Both sides are now compared without their tracking parameters, and otherwise
  exactly. A visit whose address carried some other addition, such as `?ref=…`, now counts as a
  different page there; removing the site's history in Settings → Privacy still reaches it.
- **Removing tracking parameters leaves the rest of an address as it was.** With *Remove tracking
  parameters when saving* on, every page saved had all of its other parameters rewritten too: `:`
  became `%3A` and `?edit` became `?edit=`, a forum that separates its parameters with `;` got a
  link that no longer opened the same page, and a search on an older site that uses a regional
  encoding instead of UTF-8 lost its search words. Only the tracking parameters are removed now, so
  an address that has none is saved exactly as it was. The offer to clean the addresses you had
  already saved no longer counts bookmarks that carry no tracking parameter, and the clean-up takes
  out the tracking parameters and nothing else.
- **"Clear this site's history" works for addresses with a port**, such as a NAS at
  `192.168.1.10:5000` or a development server. The port made the site's name one that no history
  entry could match, so those visits stayed in history.
- **"Lock when this window loses focus" stays with the window you unlocked in.** Changing any
  setting — the theme, the idle timeout, the toolbar menu's tab — from another Chrome window used to
  move the vault to that window, so going back to the first one locked it. Only switching the
  setting on picks the window now.
- **Adding a page when the vault locks during the add no longer reports a failure.** The page was
  saved, but the toolbar showed the lock badge, and with Drive sync the page's icon was never sent
  to your other devices.
- **Unlocking is no longer undone by VaultaMark's own background work.** If the periodic upkeep, a
  sync, a request from an open page or the auto-lock timer arrived in the moment between your
  password being accepted and the vault being opened, the vault was closed again and the unlock
  failed saying the vault was locked, although nothing had locked it. That moment is left alone
  now. A lock that really arrives in it still wins, and the vault stays locked.
- **A bookmark can be moved to the top of the bookmarks in a folder that has subfolders.** In *My
  own order* a folder lists its subfolders first, and moving a bookmark into the first place below
  them — with <kbd>Alt</kbd>+<kbd>↑</kbd> or by dragging — sent it to the bottom instead, or left it
  where it was while saying it had moved. It now lands where it was put. A bookmark is no longer
  offered a place among the subfolders, nor a folder a place among the bookmarks, since neither
  could ever be shown there.
- **Dropping something where it already is no longer says it moved.** Dragging a bookmark into the
  folder it was already last in, or back onto its own place in the list, changed nothing, and the
  manager confirmed it all the same: "Moved 0 items.", or "Moved." once a bookmark beside it had
  been deleted or a subfolder made among the bookmarks, when it was also saved and synced as a
  change. It now says nothing and saves nothing, and a move with the keyboard counts what actually
  moved rather than what was selected.
- **"Use the synced vault on this computer" keeps this computer's own settings.** It put the
  toolbar button's look and name, the manager's column widths, the toolbar menu's tab, "Keep preview
  pictures on this device only" and the setup guide's progress back to how they start, along with
  every preference the synced vault had no value of its own for, such as the idle timeout. They now
  stay as they were, and the synced vault's own preferences are laid over them, as when another
  computer joins it.
- **"Use the synced vault on this computer" can no longer leave a vault that will not open.** While
  it ran, an open VaultaMark page, the vault's own upkeep or a sync still under way could write part
  of the vault being replaced back over the synced one, or put that vault's key back in place of the
  synced vault's: the vault on this computer then would not open, or VaultaMark reported errors
  until it was locked. The vault being replaced is now closed before anything is erased, and a sync
  or a save still under way finishes first — a save too when the panic shortcut was pressed
  meanwhile, which locks without waiting for it. One that fails once the password is accepted — a
  full disk, say — leaves VaultaMark locked, as a lock does, rather than with the synced vault open
  and every open page still showing the bookmarks it replaced.
- **Destroying the vault stops the focus check.** With "Lock when this window loses focus" on,
  destroying the vault left that check running, waking VaultaMark every 30 seconds on a computer
  with no vault left, until a new vault was created. It now stops with the destroy, and a computer
  it was left running on stops it the next time it runs.
- **At 95 % Settings no longer says Chrome sync is full.** The red notice under the sync storage
  bar said storage was full and new bookmarks stayed on this device, but they still synced. It now
  says storage is almost full, and suggests deleting some bookmarks or connecting Google Drive.
- **A screen reader reads the Polish interface as Polish.** The quick menu and the manager told it
  they were in English whatever language they were shown in, so Polish was read out with English
  pronunciation. They now name the language they are shown in.
- **Quick-close in Settings no longer names a key it may not have.** The switch said Ctrl+Shift+X,
  which is wrong on a Mac, after the shortcut was changed, or when another extension holds it. Its
  key is the one listed under *Keyboard shortcuts*.
- **The history check no longer says "None of the 1 sites".** When it finds nothing, a vault with
  one site is now told that site has nothing in Chrome's history, and an empty vault that it has no
  sites to check. In Polish too.
- **Saving a note or a title no longer changes the address or drops the preview.** With "Remove
  tracking parameters when saving" switched on after a bookmark was saved, and the offer to clean
  saved bookmarks declined, any save in the bookmark's details took the tracking parameters off its
  address anyway — and, the address having changed, threw away its preview. An address you did not
  edit is now left exactly as it was. The same save also no longer fails for a restored or synced
  bookmark whose address VaultaMark would not save today.
- **The keyboard stays where it was in the manager.** After →, ← or Enter on a folder, the next
  arrow key did nothing: the folder list was drawn again and the keyboard was dropped. *Select all*,
  the folder path and the sort order did the same, and so did any change arriving meanwhile, such
  as a sync. The keyboard now stays on the folder or button you were on, and moves to the list when
  that button has nothing left to do.
- **An unsaved edit in a bookmark's details is no longer lost.** Any change to the vault while you
  were typing — a bookmark added from the toolbar menu, a sync, an edit in another window — refilled
  the details from the vault, so a half-written note was gone, and *Save* then stored the old one.
  What you type now stays, with the cursor where it was, while the bookmark is still in the list; a
  field you have not touched shows the change made elsewhere. If the change takes the bookmark out
  of the list, the keyboard stays on the details, so the next keys do nothing to another bookmark.
- **Sync with Google Drive no longer stops for good when the VaultaMark folder is deleted or
  binned.** When the folder was deleted, by you or by another computer's *Also delete the copy in my
  Drive* or *Destroy this vault*, the computer that had created it said "Syncing failed. It will be
  retried." at every sync. With the folder in the bin, computers that knew it kept syncing into the
  bin, apart from any computer that had started a new folder. Now the folder is made again, and a
  copy another computer made in its place is merged — or, if it is another vault, reported as one.
  Previews and site icons are saved again too when only their own folder in Drive was deleted, and
  no longer go into the bin when only their own folder was put there.
- **Sync no longer waits for good on a Google Drive request that is never answered.** A request now
  gives up after a minute, or longer while it moves the vault, and sync tries again as it does when
  the connection drops. Until then, moving between Chrome sync and Drive, answering a conflict,
  destroying the vault and using the synced vault on this computer all waited behind it.
- **A connection lost while Google Drive refuses a request no longer asks you to sign in again.**
  Sync now treats it as offline and tries again.
- ***Undo the import* undoes only the last import.** After a restore that replaced the vault, a
  later merge or a copy from Chrome's bookmarks left the replace's undo on offer, and using it took
  that later import away too, with everything done since. Any later import now ends the undo, and
  the two places that offer a replace say so: "for 24 hours or until the next import", where they
  promised 24 hours.
- ***Undo the import* no longer says the vault is damaged when the undo has ended.** Pressed on a
  screen still offering it after its 24 hours, after an import in another tab ended it, or after its
  saved copy was lost from Chrome's storage, it said "The vault data on this device is damaged.
  Restore a backup to recover it." Nothing was damaged. It now says the import can no longer be
  undone, and the offer goes away. Mostly it goes before anyone presses it: an open Import/Export
  screen now takes the offer down by itself when an import in another tab or the end of its 24 hours
  ends the undo.
- **The message after an import counts bookmarks.** A merge counted the backup's folders and
  deleted bookmarks as imported bookmarks, more than the preview said the file held, and restoring
  the vault's own backup said "Imported 0 bookmarks." A merge now says how many bookmarks it added,
  and a replace how many it restored.
- **Copying from Chrome's bookmarks counts what it did not copy by reason.** The message after the
  copy said "N were skipped as duplicates or unsupported addresses", one number for several things,
  while *Delete the originals from Chrome* then counted only the bookmarks kept back in Chrome, so
  the two numbers could differ. It now says, each only when there are some, how many were already in
  the vault, how many differ from a saved bookmark only in the anchor (as `guide#install` beside
  `guide`) and stay in Chrome, and how many addresses cannot be saved. The last two are the ones
  the deletion keeps.

### Changed

- **Folders and tags in the manager's sidebar are named by what they show.** A screen reader now
  hears "Kitchen, 2 bookmarks" rather than "Kitchen (2)", and a tag reads as its name and count
  — "dinner, 1 bookmark" — with "Show bookmarks tagged dinner" as its description. Voice control
  can reach both by the words on screen.
- **Folders are no longer rearranged in the manager's sidebar, where they never visibly moved.**
  The sidebar lists folders A to Z. <kbd>Alt</kbd>+<kbd>↑</kbd> or <kbd>Alt</kbd>+<kbd>↓</kbd> on a
  folder there, or dropping a folder just above or below another, changed the folder's place in *My
  own order* while the sidebar stayed exactly as it was: the change showed up only in the list,
  where nobody had asked for it. A folder dropped on another folder in the sidebar now goes into it,
  wherever on the row it lands, and <kbd>Alt</kbd>+<kbd>↑</kbd>/<kbd>↓</kbd> there moves between
  folders as the arrows alone do. To arrange folders, open the folder they are in and use *My own
  order*.
- **Two pages of one web app can both be saved.** When the part after `#` starts with `/` or `!`,
  as in `app.example/#/inbox` and `app.example/#/settings`, it names a page of the app. The second
  is no longer refused as already saved, the duplicates screen no longer offers one for removal, and
  an import from Chrome's bookmarks brings in both. *Delete this page from history* on one of them
  no longer deletes the other's visits or the app's front page. A plain anchor, as in
  `guide#install` and `guide#usage`, is still one page, and the duplicates screen's note on what it
  ignores now says anchors like `#top` instead of everything after `#`.

## [1.2.3] - 2026-11-26

### Fixed

- **A page's preview is kept when you move on right after adding it.** The preview was taken from
  whichever tab was in front once the add had finished, so pressing the shortcut and switching tabs,
  or closing the toolbar menu by clicking another tab, usually lost it — and could store another
  page's preview instead. It is now taken from the tab you added, and only while it still shows
  that page.
- **With Google Drive sync, a preview appears as soon as the page is added.** The picture was
  uploaded to Drive before the bookmark was told it had one, so the preview showed up only after
  the upload — and not at all if the upload was cut short. The bookmark is updated first now, and
  the upload follows.
- **An edit made while the vault was being saved is synced with the next sync.** Such an edit could
  leave the vault's revision number unchanged, and sync then concluded there was nothing new to send
  until something else changed.

## [1.2.2] - 2026-10-13

### Security

- **A panic-lock can no longer be undone by a write that was already under way.** Extending the
  session and remembering which window holds it both read the session record, wait, and write it
  back. A lock that landed in that gap cleared the key and the write put it back, so the vault
  could sit unlocked in memory after it reported itself locked. Those writes now stand down when
  a lock has happened since they started.

### Fixed

- **A preview picture served as JPEG XL is kept.** A page whose `og:image` arrived as `image/jxl`
  was answered with "This page offered no preview picture.", although the browser had fetched
  and could draw it. The format is now on the list of ones the vault accepts; a Chrome that cannot
  decode JPEG XL still shows no preview for such a page.

## [1.2.1] - 2026-09-25

### Changed

- **A link opens in a window the size of the one you opened it from.** Chrome used to give the new
  incognito window a default size of its own, so a bookmark opened from a maximised browser landed
  in a smaller window beside it. It now copies the window you clicked in — maximised, full screen,
  or the same position and size. A reused incognito window is left as it is.

- **One sentence about coercion is gone from the privacy policy, the README and the Store listing.**
  Forgetting the master password still makes the vault permanently unreadable, and that is still the
  design rather than a limitation — but "it is the reason nobody can be compelled to hand over your
  bookmarks" claimed more than the design can carry. Encryption protects the vault from someone who
  has the file; it does not protect you from someone who can make you type the password. The
  sentence that survives says what is true and stops there.
- **VaultaMark wakes up faster, and has room to grow again.** Chrome shuts the extension's
  background worker down every half minute and rebuilds it on the next thing you do, reading the
  whole of it each time — and 144 KB of that was a list of the world's domain suffixes, which is
  only ever needed if you ask to clean your browsing history. It now sits beside the code as a file
  and is read the once, if and when something needs it. The worker is 45 % smaller. Nothing is
  fetched from anywhere: the file is part of the download you already installed.

- **The privacy policy no longer says the source is unpublished.** It has been public since
  2026-08-15 and the policy had not caught up. It still says plainly that there has been no
  third-party security audit, because there has not been one.

## [1.2.0] - 2026-08-24

### Added

- **A site you only ever open through VaultaMark can finally have its own icon.** Until now the
  icon beside a bookmark came from Chrome's own store of them, which Chrome fills in while you
  browse. Opening a bookmark from VaultaMark opens it in an incognito window, and incognito windows
  deliberately remember nothing — so for a site you *only* reach through the vault, that store stays
  empty for ever and the row kept showing a coloured letter no matter how often you visited.
  VaultaMark now takes the icon the page itself declares, at the moment you save the page, and keeps
  it with the bookmark like every other icon.
  - **Nothing new is asked of you, and nothing new is sent anywhere.** The icon is fetched **by the
    page, from the page's own address** — the same address that just served it to draw your tab —
    on the same visit that already looks for a preview picture. No new permission, no second visit
    to the page, and no request that VaultaMark itself makes. Browsing the vault still makes zero
    requests.
  - **It only fills a gap, never overwrites.** If Chrome already has an icon for that site, that one
    is kept and the page is not asked at all.
  - **Icons drawn as SVG work too** — about a quarter of the web, and until now the whole of what
    this feature missed. Chrome will not decode a vector picture in the background, so VaultaMark
    draws it on the page itself and keeps the result. Nothing is fetched twice to do it.
  - **A site whose icon Chrome has never seen at all is no longer a dead end.** VaultaMark reads
    what the page declares about itself and picks the one nearest the size a row shows, so a
    right-clicked bookmark on a site you have never opened normally still gets its icon the first
    time you refresh it from the page.
  - **One button, not two: *Refresh preview and icon*.** For a bookmark saved from a right-click,
    or saved before this arrived: open the page, open VaultaMark from the toolbar, and press it.
    The preview picture and the icon are read on the same visit, because they always were — there
    is no reason to ask twice, and the second button used to answer with instructions to press the
    first one. The same button in the bookmark manager now refreshes the icon before it opens the
    page, so pressing it always does something.
  - Requires Google Drive sync, like every other picture the vault stores.

- **Four pieces of settings copy say the same thing in fewer words.** The QR-code caveat dropped a
  sentence about what the extension *cannot* do on another device — nobody was assuming it could.
  The tooltip field now says what it is ("what you see on the toolbar when you hover over the
  button") instead of what happens if you leave it blank, and the paragraph of small print under it
  is gone: the section is headed *Toolbar appearance* and the field is labelled *Tooltip*, which
  already said it. And the warning behind *Also delete the synced copy* is a third shorter, without
  losing the part that matters — a vault created here again is a new vault, even with the same
  password.

- **VaultaMark speaks Polish.** Every screen, every button, every warning and every accessible
  label — all of it, not the easy half. VaultaMark follows Chrome's own language, so a browser set
  to Polish gets a Polish VaultaMark and nothing has to be switched on.
  - **A language Chrome is in and VaultaMark is not falls back to English, one sentence at a time.**
    Measured in a real browser rather than assumed, because the alternative — falling back a whole
    file at a time — would have rendered the missing sentences as *blank*, including the one that
    says a forgotten password cannot be recovered.
  - **There is no language picker in the extension, on purpose.** Chrome decides, and there is no
    supported way for an extension to override it; a picker that changed the popup's words but not
    the name Chrome shows on the extensions page would look broken rather than limited. Changing
    Chrome's language changes VaultaMark's.
  - **Translations into other languages are welcome**, and the machinery now accepts a partial one:
    the gaps read as English rather than as nothing. German, French and Spanish are deliberately
    *not* included here — machine-translating a sentence like "there is no way to recover this
    password" a shade softer is not a typo, it is a lost vault, and Polish is the one language whose
    wording could actually be checked.

- **Site icons now travel with the vault, so a second computer shows them.** Until now a bookmark's
  icon came only from Chrome's own cache on the machine you were looking at — which is exactly right
  for privacy, and means a vault restored on a new computer showed a column of coloured initials,
  because that browser has visited none of those sites. With **Google Drive connected**, VaultaMark
  now keeps an encrypted copy of the icon Chrome already has, and the other computer gets the real
  thing.
  - **Nothing new is downloaded, from anyone.** The icons are read out of Chrome's own local cache,
    the same source as before. VaultaMark never asks a site — or a favicon service — for an icon;
    that would hand every domain in your vault to somebody else, which is the thing this extension
    exists not to do.
  - **One icon per site, not per bookmark.** Fifty bookmarks on one site keep one small file, so a
    600-bookmark vault costs a few hundred kilobytes of your Drive.
  - **The file names give nothing away.** Each icon is filed under a name derived from your master
    password, so the list of files in your Drive folder cannot be matched against a list of guessed
    domains.
  - Icons are picked up at three moments and no others: when you save a page, when a row you are
    looking at turns out to have gained an icon since — because you have since visited the site in
    an **ordinary window** — and when you press **Refresh icon** in the detail pane. There is no
    background task, nothing on a timer, and nothing happens for rows you are not looking at.
  - **An incognito visit leaves Chrome no icon to copy**, so a site you have only ever opened in
    incognito — including through VaultaMark, which opens every bookmark that way — keeps the
    generic globe until you open it once in an ordinary window. The icons come from Chrome's cache
    and nowhere else, and incognito deliberately does not fill that cache.
  - **On Chrome sync — the default — nothing changes.** That 100 KB of storage has no room for
    pictures, and it is a browser profile Chrome is already syncing favicons to.
  - *Copy diagnostics* now reports **stored icons**: how many sites this device holds an icon for.
    A count, never a name.

- **A screen that finds the same page saved twice, and lets you pick which copy to keep.**
  *Duplicates* in the sidebar, beside *Untagged*, counts the addresses your vault holds more than
  once; opening it lists the copies side by side with their title, folder, tags, note and the date
  they were saved. **Nothing is ticked for you** — copies differ in everything except the address,
  and which one matters is not something the extension can know — but *Tick all but the oldest* is
  one press per group when there is nothing to choose between them. Removing is one operation
  however many groups it spans, with the same eight-second undo as any other bulk delete.
  - It matters most for a vault built by importing this browser's bookmarks, or grown on two
    computers, which is where copies accumulate without anyone adding them twice on purpose.
  - Two bookmarks count as the same page when the addresses match apart from **campaign parameters**
    (`?utm_source=`, `?fbclid=` and the like), the part after `#`, and the order of the query. So
    the same article saved from two mailings is one address, and two videos that differ only in
    `?v=` are two. This is deliberately a wider net than the check made when you *save* a page,
    where a wrong guess would cost you a bookmark you asked for; here it only puts two rows next to
    each other and waits.
  - **Dead-link checking was considered and refused.** Finding out whether a bookmark still works
    means requesting it, and browsing your vault makes no requests at all — that is the sharpest
    promise this extension makes. A hundred bookmarks would be a hundred requests to a hundred
    hosts from your own address, which is the vault's table of contents handed to anyone watching
    the network.

- **A bookmark's address as a QR code, for getting it onto a phone.** Select a bookmark in the
  manager and press *Show QR code*, beside *Open in incognito*. It beats retyping a long URL, and it
  beats the usual workaround of mailing the address to yourself — which takes it out of the vault
  and leaves it in an inbox for good. The code is drawn only when you ask for it, never left sitting
  in the pane where anyone walking past could photograph it, and it carries the address and nothing
  else. **It cannot make the phone open the link privately**, and the line under it says so: no
  phone browser offers a way to do that, so the page opens in an ordinary tab and stays in that
  phone's history. Copy the address and paste it into a private tab yourself if that matters.

- **The toolbar button can wear a different picture, and say something else.** Settings → *Toolbar
  appearance* offers four icons — the usual one, a plain bookmark, a grey folder, a grey sheet of
  paper — and a tooltip you can type yourself. Both are per-computer: the machine in a shared office
  can look one way while the one at home keeps the mark. **It is not a way to hide VaultaMark, and
  the screen says so.** The extension is still called VaultaMark on the extensions page, in its
  address and in the Chrome Web Store, and nothing an extension can do at runtime changes that —
  that name is fixed when the package is built.

### Fixed

- **Setup lost its last two screens to the very step it asked you to complete.** Turning on *Allow
  in Incognito* restarts VaultaMark, and Chrome closes every VaultaMark page that is open — the
  setup tab included. So doing the thing the screen asked for ended setup two screens early. That
  screen is now the **last** one, and it says the tab is about to close before you go and do it, so
  there is nothing left to lose when it does. Skipping it from there finishes setup instead of
  leaving you on a dead page.

- **"All settings" flashed the bookmark list on the way to the settings screen.** Opening settings
  from the quick menu showed the whole vault for a moment first, while the settings screen was still
  asking about sync. The manager now goes straight there.

- **A duplicate-menu error in the console on some browser starts.** When Chrome started up on a
  VaultaMark that had been updated while the browser was closed, two separate events each rebuilt
  the right-click menu at the same time, and one of them lost the race —
  `Cannot create item with duplicate id`. The rebuilds now queue behind each other. The menu
  entries themselves always worked; the error was noise, but it was real.

- **"Refresh icon" could delete a good icon and leave nothing behind.** It re-read Chrome's store
  and wrote down the answer, including an empty one — which was right when that store was the only
  source. For a site you only open through VaultaMark that store is empty **permanently**, so the
  button would have thrown away the page's own icon every time it was pressed. It now asks the page
  first when you are looking at it, and never replaces a page's own icon with nothing.

- **Two lines of on-screen advice described a limitation that no longer exists.** "Open the site
  once in an ordinary window and try again" was the only remedy there used to be; it is not any
  more, and the text now says what actually works. The explanation above the button said no page is
  ever opened and nothing is downloaded, which stopped being true in the same release.

- **Lock-on-focus-loss locked when it should not have, and did not lock when it should.** Opening
  the quick menu locked the vault behind it — and leaving Chrome with the quick menu open, or with
  the manager on screen, did not lock at all. Both come from the same thing, measured in a real
  browser: Chrome tells an extension **nothing** when you switch to another application, and when
  you open the quick menu it says the same thing it says when you have walked away — that no window
  is in front. So the extension stopped believing the event. It now looks at where the focus
  actually is, and the quick menu and the manager say for themselves when they are the ones holding
  it. Leaving with either of them in front locks within a second; leaving with an ordinary page in
  front locks within half a minute, which is as often as Chrome will wake an extension to look.

- **Destroying the vault said it had failed, when it had worked.** *Destroy vault* really did erase
  everything, but the screen then reported "Something went wrong.", re-enabled the button and left
  the old page up — because the reply's name was missing from the list the extension checks replies
  against. Nothing was lost and nothing was left behind; the message was simply wrong about it. Found
  by a new check that puts every service-worker reply through the same parsing the real screens use.

### Changed

- **The screen that takes on a synced vault now says what taking it on brings with it.** It said
  this computer "joins" the vault "the way a second computer does" — which is not what the common
  case is: most people reading it have just reinstalled. It now says plainly that everything in the
  synced vault is imported here — every bookmark, folder, tag and note, and the settings it carries
  — and that its master password comes with it and is the one that opens the vault from then on.
  The screen offering the same thing on a fresh install no longer claims there is a second computer
  either.

- **Four more sentences say the same thing in fewer words**, including the one an earlier entry
  already promised. The warning behind *Also delete the synced copy* is the third shorter it was
  described as being — that edit had been written down and not made. Onboarding now says Drive holds
  a **folder**, not "one file", which is what is actually there; and the page about Chrome's history
  says plainly that visited pages land in it and the vault cannot reach them, instead of explaining
  at length why saying so is better than not.

- **"Lock when I switch to another app" is now "Lock when this window loses focus", and means it.**
  It used to promise that moving between Chrome windows would not lock, which was a promise about a
  detail nobody asked for and one the code could not keep reliably. It now locks whenever the window
  you unlocked in stops being the one in front, whatever took its place — another program or another
  Chrome window. **Opening a bookmark in incognito is another window**, so with this setting on you
  will be asked for your password when you come back; the toggle's own explanation says so. The
  quick menu is not another window and does not lock. The setting remains off by default.

- **Counted sentences now agree with their numbers in any language, not only in English.** Every
  line that says how many of something there are — "3 bookmarks", "12 entries", "5 minutes" — used
  to come from a pair of sentences, one for one and one for everything else. That is exactly the two
  forms English has and it is wrong nearly everywhere else: Polish needs three (1 zakładka,
  2 zakładki, 5 zakładek, with 22 taking the second and 12 the third), so a pair could not have been
  translated correctly no matter what anyone wrote in it. The forms now come from the browser's own
  `Intl.PluralRules`, which knows every language's rules and costs nothing to ask.
  - **Two sentences that each counted two things were split in half.** The import preview said
    "412 bookmarks in 19 folders" from a key that enumerated every combination of English's two
    forms — six of them. In Polish that is sixteen, and in the next language a different number
    again. It now reads as two sentences with one count each, which a translator can write correctly
    in any language and reorder within.
  - Nothing here changes what the English reads, apart from a handful of lines that gained a proper
    singular they had been going without.

- **The popup's settings screen now fits whatever language it is read in, by construction.** Chrome
  will not show a popup taller than 600 pixels, and every screen in it was laid out against English —
  the shortest of the languages this could ship in. The screen held its bottom two lines — the way
  back to the rest of the settings, and the version number — in whatever space the sections above
  happened to leave, which works exactly as long as the words are short. The sections scroll on
  their own now, so those two lines are at the bottom of the popup at any length. Measured in a real
  browser at English's length, at 40 % longer (German's own figure) and at three times longer.

- **The post-1.0 backlog now records why, not only whether.** Three requests were closed as
  refused with the reasoning attached — a second hidden vault under a different password, per-folder
  auto-lock, and Argon2id — and three more were left open as deferred rather than closed, because
  "not now" and "no" are different answers. The reasoning is in
  [PLAN.md §5](PLAN.md#5-feature-inventory--core-vs-optional) as well as on each issue.

## [1.1.0] - 2026-08-18

### Added

- **VaultaMark is in the Chrome Web Store.** 1.0.0 was published there on 2026-08-16, so installing
  no longer means building from source and loading an unpacked folder:
  <https://chromewebstore.google.com/detail/nfcfgnaefnkpmoiagnamdacpohifncpl>. Building it yourself
  still works and is still how the checksum in each release is meant to be checked — what changed is
  that it is no longer the only way in.
- **The manager warns when a vaulted page is still in Chrome's history.** A bookmark whose page you
  visited before you vaulted it is still in the address bar's suggestions — vaulting it never
  removed the visit. Rows for those pages now carry a warning marker beside the preview eye, and
  selecting one offers *Delete this page from history* in the detail pane. That button is about the
  **one page**, unlike Settings → Privacy, which works site by site; both need the optional history
  permission, and without it nothing is shown, because nothing can be known.
- **The history cleanup can now remove one site at a time.** *Review the list* in the setup guide and
  in Settings → Privacy gives every site its own *Remove*, and the button underneath reads *Remove
  all* rather than *Remove them* — the list is there so you can disagree with part of it, and until
  now the only answers were everything or nothing. Removing one site leaves the rest of the review on
  screen, and sites that are not in your vault stay untouchable either way.
- **The incognito setup step opens the page it talks about.** Turning on *Allow in Incognito* used to
  mean copying `chrome://extensions/?id=…` out of VaultaMark and pasting it into the address bar,
  because the extension believed it was not allowed to open that page. It is: the guided prompt and
  the setup flow now have an *Open that page* button. The toggle is still yours to flip — no
  extension can set it — and *Re-check* still asks Chrome rather than assuming.
- **Settings now lists the keyboard shortcuts and what they are bound to.** Chrome, not VaultaMark,
  owns those bindings — and it silently leaves a suggested combination unbound when another extension
  claimed it first, which is usually the explanation for a shortcut that appears to do nothing. The
  new *Keyboard shortcuts* section shows each command with its current combination, or *Not set*, and
  has a button that opens Chrome's own page for changing them.
- **A folder in the sidebar now has the same pencil a tag has.** It opens a panel that renames the
  folder or deletes it — the delete asks what happens to the contents, exactly as it always has.
  Renaming a folder previously meant finding it as a row in the main list first.
- **The tag panel can now delete a tag.** *Delete the tag* sits beside *Rename*, and asks once more,
  naming how many bookmarks it comes off. It deletes the tag and nothing else: every bookmark that
  carried it stays where it is, with its other tags intact.
- **Ticking a folder in *Import from this browser* now ticks what is inside it.** Importing a folder
  has always brought its contents along — the picker simply never showed it, so the only way to find
  out what a tick meant was to import it and count. Half-ticked folders show as mixed.
- **Releases now carry a provenance attestation** beside the checksum. The checksum says your
  download matches what was published; the attestation says the file came out of this repository's
  release workflow, from a named commit, rather than being uploaded by hand. Check it with
  `gh attestation verify --owner zyndata vaulta-mark-<version>.zip`.

### Changed

- **The Store listing no longer opens by calling itself encrypted.** The extension's description —
  the line under its name in the Chrome Web Store and on `chrome://extensions` — now reads
  *Bookmarks Chrome doesn't know about. No omnibox autocomplete, opens in incognito, encrypted,
  optional sync via your Google Drive.* Every claim the old wording made is still there, encryption
  included; what changed is which one comes first. Encrypted bookmark storage is what several other
  extensions also offer, and it was taking the opening words away from the three things that are
  particular to this one: nothing reaches the address bar, every link opens in incognito, and sync
  goes to your own Google Drive rather than to anybody's server.
- **The popup's settings screen is now the quick ones, with a door to the rest.** It keeps auto-lock —
  the setting people change in the moment, on their way past — and a new *All settings in the
  manager* button at the bottom opens the manager on its settings screen, where the other seven
  sections already lived. *Opening and saving* (reuse the incognito window, strip tracking
  parameters) moved out of the popup for the same reason it was worth moving: both are decided once,
  and switching tracking-parameter stripping on offers to rewrite every bookmark you have, which is
  not a question to answer in a 422-pixel column. Nothing was removed from the product; both switches
  are in the manager, worded exactly as before.
- **The incognito fallback no longer promises a cleanup "in a later version".** Ticking *Clear this
  site from my history afterwards* has actually cleared it, when the vault locks, since the history
  tools landed — the sentence under the checkbox simply never caught up.
- **Escape leaves Settings, *Import & export* and the conflict screen**, exactly as their *Back to
  bookmarks* button does. With a dialog open the key still belongs to the dialog and closes only
  that.
- **Buttons that take a moment now say so.** *Sync now* (in Settings and in the toolbar) reports that
  it is working and then that it finished, rather than doing nothing visible for a network round trip
  and silently rewriting a line elsewhere on the screen. The history dry run and the history deletion
  do the same. A privacy switch that was refused a permission — or whose setting could not be
  stored — now goes back to where it was instead of showing a setting the vault does not have.
- **The destroy-vault button stands clear of the text above it**, like the button in every other
  settings section.
- **A build can now be given its own OAuth client id for development** (`VM_OAUTH_CLIENT_ID_DEV`),
  used only when the manifest pins an unpacked extension id. A Google OAuth client for an extension
  authorises exactly one extension id, so publishing to the Store created a second id that needed a
  second client. Nothing about the published extension changes, and a build with the variable unset —
  which is every source build and every CI run — behaves exactly as before.

### Fixed

- **The bookmark list no longer comes back half-empty.** Returning from *Import & export* — or from
  anywhere else that replaces the list — could leave a handful of rows on screen above a scrollbar
  that knew there were more, until you scrolled and the rest appeared. The list measures the room it
  has whenever that room changes, which also fixes the same gap after resizing the window.
- **The Store description is one sentence shorter**, because the old one was one character too long
  for Chrome to accept: 133 against a hard limit of 132. It reads "…Optional sync via your Google
  Drive" now rather than "your **own** Google Drive". Nothing about the extension changed; the
  package simply could not be uploaded. `npm run verify` measures both the name and the description
  against the Store's limits from now on, so the next one is caught before the upload rather than by
  it.

### Security

- **The release pipeline no longer trusts a mutable name.** Every GitHub Action the three workflows
  use is pinned to a full commit hash rather than a version tag, the Chrome Web Store upload tool is
  installed at an exact version with install hooks disabled, and the tag typed into the release form
  reaches the shell as data rather than as script. The workflow token is no longer left in the
  checkout for later steps to read. None of this changes the extension you install; it narrows what
  would have to go wrong elsewhere for a release to be built from something other than the tagged
  source.

## [1.0.0] - 2026-08-15

The first release. Everything below is new, because there was nothing before it.

### Added

- **The source is public, under GPL-3.0-only.** VaultaMark asks you to trust it with a password
  nobody can recover, so the code that does the encrypting is readable, forkable, and checkable
  against the extension you installed. Every release is built from a tag by a GitHub Actions
  workflow and its SHA-256 is published in the release notes — you can now build the same tag
  yourself and compare. The cryptography has still not had a formal third-party audit, and
  `SECURITY.md` says so; publishing makes the claims checkable rather than proven.
- **The privacy policy has a permanent address:** <https://zyndata.github.io/vaulta-mark/PRIVACY>.
  It is the same document that has shipped in the repository since Phase 9, served from the released
  branch, so it always describes the version you can actually install.

- **Releases are published with a checksum.** Every GitHub Release carries the packaged extension
  and a `SHA256SUMS` file beside it, so a downloaded package can be checked against what was built
  from the tag. The `README` says plainly how far that goes: the zip container is byte-for-byte
  reproducible by construction, the bundle inside it is not promised to be, and a matching hash
  therefore proves a great deal while a differing one proves nothing on its own.

- **Page previews.** When you save a page, VaultaMark now keeps the preview picture the page
  publishes for social media — the one you see when a link is pasted into a chat — and shows it
  beside the bookmark. An eye on a row opens it; hovering a row opens it after a moment; the item's
  detail pane shows it inline. Press **p** on the list for the same thing from the keyboard.
  - **The toolbar popup has the eye too**, just left of the delete button, on the rows that have
    something to show and on no others. Hover it for the preview, or press it — it is a button, so
    Enter and Space work as well.
  - **The picture is read once, when you save the page, and never again.** Browsing your vault makes
    no network requests of any kind, exactly as before. There is no re-fetching, no background
    refresh and no timer; refreshing a preview is a button you press, on a page you have open.
  - **It is fetched by the page, not by VaultaMark.** The picture is pulled using the page's own
    connection, for an image that page had already loaded, so no new party learns anything about
    what you save. The cost is honest: some sites forbid it, and those bookmarks simply have no
    preview. The favicon is always there.
  - **Everything about it is encrypted**, with a key of its own derived from your master password —
    the picture is as unreadable to Google Drive, or to anyone with your disk, as the bookmark is.
  - Pictures are re-encoded to at most 320 pixels and 40 KB before they are stored. That is also
    what removes any camera metadata — location included — that the original carried: what is kept
    is a new image, not the site's file.
  - **Screenshots are never taken.** If a page publishes no preview picture, there is no preview.
  - With Google Drive connected, previews sync to your other computers and are kept there; this
    computer holds up to 8 MB of them as a cache and re-fetches what it drops. On Chrome sync, which
    has nowhere to keep pictures, previews are **off** — VaultaMark offers once, in context, to keep
    them on this computer only, and the setting is in Settings → Browsing afterwards.
  - A bookmark whose preview lives on another computer shows its favicon and title with a quiet
    note, not a spinner and not an error.
- **Google Drive sync.** Settings → Sync now offers to connect your own Google Drive and move the
  vault there. It holds thousands of bookmarks instead of hundreds, and it is where page previews
  will live. Chrome sync stays the default and needs nothing from you; Drive is opt-in, and the
  permission is asked for at the moment you press the button.
  - **VaultaMark can only see the files it creates in your Drive.** That is the whole of the access
    it asks for — the `drive.file` scope — and it cannot read anything else there. What it does
    store is encrypted with your master password before it leaves your computer, so Google cannot
    read it either. The file is an ordinary, visible file in a folder called `VaultaMark`: you can
    find it, copy it, back it up.
  - **Switching either way is a copy, a check, and only then a switch.** If the copy does not read
    back as exactly what was sent, nothing is changed and you stay where you were. Moving *back* to
    Chrome sync is refused when the vault has outgrown it, with the numbers — "this holds 2,400
    bookmarks and about 600 would fit" — rather than a half-migration.
  - **Disconnecting leaves your Drive file alone**, because it is your file. Deleting it is a
    separate checkbox. Moving *to* Drive does clear the copy in Chrome sync, because two systems of
    record is how a merge loses an edit — your other computers will ask you to connect Drive too.
  - Nothing is polled. VaultaMark checks whether anything changed when the browser starts, when it
    wakes up, and when you come back to the computer — at most once a minute, and each check is a
    few hundred bytes rather than a download.
  - A build made from source with no Google project behind it now **says what to do about it**.
    Settings → Sync shows the setup steps together with the two values that have to be carried to
    the Google Cloud console — this installation's extension ID and the one permitted scope — each
    with a Copy button. It replaces a single line stating that Drive was unavailable. Nobody
    installing VaultaMark from the Chrome Web Store ever sees this panel: those builds arrive
    configured. There is deliberately no link to the console, and the panel says why.
- **Your preferences now follow your vault.** A second computer that joins your vault arrives with
  your theme, your auto-lock timeout, your sort order and your privacy toggles already set, instead
  of the defaults. They are stored inside the encrypted vault like everything else.
  - The two things that stay per-computer are the manager's column widths and which sync backend
    that computer uses — a laptop should not inherit a desktop's columns, and a profile with no
    Drive connection should not be told to use Drive.
  - If two computers change the same preference, the more recent one wins and nothing asks you about
    it. A theme is not worth a dialog.

### Fixed

- Settings → Sync said "The copy in Chrome sync **has been** removed" while Chrome sync was still
  the only place the vault was kept. It sat above the *Connect Google Drive* button and described,
  in the past tense, something that happens when you press it. It now says what moving to Drive
  will do.

- **Enter now confirms in a dialog that asks a yes-or-no question.** Pressing Delete on a bookmark
  or a folder raises "are you sure?", and Enter did nothing there but close it the same way Escape
  does — because the button that had the keyboard was *Cancel*. Enter answers the question and
  Escape backs out, in every dialog that has one thing to confirm. The question about what to do
  with a folder's contents is unchanged: it offers two real answers and preselects neither.

- **"Refresh preview" left the old preview in place.** A page that had stopped publishing a preview —
  or a bookmark you had pointed at a different address — kept the picture and the words of the page
  that used to be there, under a notice saying the page offered no preview picture. Refreshing now
  writes down what the page shows *now*, including that it shows nothing: the stale picture and its
  words are removed. A refresh that could not read the page at all — a restricted page, or one you
  did not open VaultaMark on — still changes nothing, because it learned nothing.

- **Changing a bookmark's address now clears the preview that came with the old one.** The picture
  and the summary described the page that used to be there; keeping them beside a different address
  was simply wrong, and nothing in the manager could remove them. Saving the same address back — a
  retitle, say — leaves the preview alone.

- **Refreshing a preview is now two clicks, not three.** Opening VaultaMark on a page you have
  already saved says so straight away, with **Open it** and **Refresh preview** beside the notice.
  Until now that notice appeared only after you pressed *Add this page* — an add in the middle of a
  refresh, which is not what anyone reads when they are trying to refresh something. The manager's
  button, which can only open the page (re-capturing needs the page in front of you), now says
  exactly where to press next.

- **A bookmark could be lost if two of them were saved at the same instant.** Chrome hands the
  extension its next instruction without waiting for the previous one to finish, so saving from the
  keyboard shortcut while the popup was also saving — or two manager windows at once — could commit
  both changes under one revision number. The bookmark itself survived on the computer it was made
  on; what was lost was the record that anything had happened, so your other computers would never
  have been told about it. Writes are now serialised.

- **"There is already a different vault there" is now a question with two answers, not a dead end.**
  Connecting Google Drive to a folder that already holds another vault used to report the refusal and
  stop there — on a screen whose only other control was the button that had just been refused. The
  same message also told you the other vault had "another master password", which is often simply not
  true and sent people hunting for a password problem that did not exist: **a vault created a second
  time is a new vault whatever password you give it**, so a computer that lost its copy — a reinstall,
  a cleared profile — and made a new one with the same password lands here too, which is the most
  common way to see this at all.

  Both answers are now offered wherever the mismatch is reported, in Settings → Sync and under the
  Drive connection, and neither happens on a single press:

  - **Use the synced vault on this computer.** This is the one you want when the copy in sync is the
    one with your bookmarks in it. You type the master password that opens *it*, this computer's own
    vault is erased, and this computer joins the synced one exactly as a second computer does — its
    bookmarks, folders, tags and notes appear here and the two keep each other up to date. The dialog
    says how many bookmarks this computer would lose before you confirm, and points you at a backup
    first if there are any. Nothing is erased until the password has been proven and the whole vault
    decrypted, so a typo costs a second and a half and nothing else. It is refused while the vault is
    locked: knowing some other vault's password must never be a way to delete yours.
  - **Overwrite the synced copy with this vault.** What existed before, now reachable from the Drive
    connection too, where "the synced copy" had meant the wrong thing entirely.

  This is also the door a second computer needed and did not have: joining a vault that lives in
  Google Drive was impossible unless the vault had reached that Drive from this computer.

- **The vault file from your Google Drive can now be restored from.** Downloading
  `vaultamark-vault.vmv` out of your own Drive and opening it under Import & export → *Restore from a
  backup* used to be refused as "not a VaultaMark export" — it is a VaultaMark vault, just the synced
  one rather than a backup, and the two shared a file extension and nothing else. Both are accepted
  now, with the same master password, and the confirmation says which of the two you opened and when
  it was last changed. This matters most in the case nobody plans for: a Drive account you have lost
  access to, and a file you had saved.

- **Sizes in Settings → Sync are readable.** A connected Drive reported `6010430 kB of 15728640 kB
  used`. It now says `5.7 GB of 15 GB used`, and a Chrome sync vault still says `42 kB of 100 kB`.

- **Folders in the sidebar can be dragged and deleted like anything else.** A folder can be dragged
  onto another folder — or onto *All bookmarks* to bring it back to the top level — and pressing
  **Delete** with a folder selected in the tree asks the same question the detail pane asks, rather
  than doing nothing at all. Dropping bookmarks *into* the sidebar already worked; dragging the
  folders themselves did not.

- **"Also delete the copy in my Drive" is asked at the moment it applies.** It was a checkbox sitting
  permanently on the settings page, above the disconnect button, which read like a preference about
  some future deletion. It is a question about one action, so it is now asked when you press *Switch
  back to Chrome sync* — still off by default, still explaining what leaving the file costs.

- **"Destroy my vault" now really destroys it, sync included.** It used to erase only this computer's
  copy and leave the encrypted one in sync — so the extension came straight back offering to restore
  the vault you had just destroyed, and if you made a new one instead, even with the same master
  password, the two could never sync with each other: a new vault gets a new key, and nothing can
  open the old copy with it. The result was a permanent *"The synced copy belongs to a different
  vault"* that nothing on screen could clear. Destroying now removes the synced copy as well, and
  says which of the two things it managed. There is a checkbox to leave the synced copy behind, for
  the one case that is really for — another computer is still using the vault — and it explains what
  unticking it costs.
- **A vault mismatch has a way out.** When two vaults end up sharing one sync area, Settings → Sync
  now offers *"Overwrite the synced copy with this vault"*, and explains the alternative: move this
  vault to Google Drive and leave the other where it is. Before, the message named the problem and
  the only thing you could click was the sync status itself — which retried the merge that cannot
  work and looked like it did nothing.

- **Building with Google Drive configured now actually works.** `VM_OAUTH_CLIENT_ID` and
  `VM_MANIFEST_KEY` were documented as living in a gitignored `.env.local`, but nothing read that
  file: Vite does not load env files into `process.env`, so the build saw neither value and produced
  a package with no Drive support, which then correctly reported itself as having no Google project.
  `vite.config.ts` now loads them properly, an environment variable still works for CI, and
  `.env.example` is there to copy. Affects people building from source only — the published package
  is unchanged.

- **Pinning a development build's extension ID is one command**, `npm run dev-key`. It replaces a
  two-tool recipe that needed Chrome and OpenSSL on the path, produced a `.crx` only to discard it,
  and left the ID to be read off `chrome://extensions` afterwards. The new script prints the ID it
  produces and refuses to overwrite an existing key without `--force`, because a new key is a new ID
  and would silently unbind an OAuth client already registered against the old one. Build tooling
  only; nothing in the extension changed.

- **`drive.file` needs no OAuth verification, and the docs said it did.** RELEASE, ARCHITECTURE and
  PLAN all described the scope as *Sensitive* and budgeted a consent-screen review with a demo video
  into the release schedule; it is **non-sensitive**, the only Drive scope that is, and apps using
  only non-sensitive scopes are exempt from verification altogether. What publication does require
  is moving the consent screen out of Testing status — whose seven-day refresh-token lifetime would
  otherwise break Drive weekly, and only for users not signed into Chrome. Documentation only.

### Removed

- **The setup guide no longer has a screen section about Chrome's own address suggestions.** It asked
  you to open a Chrome settings page and switch something off there. VaultaMark cannot open that
  page, cannot change the setting, and cannot check afterwards whether it was changed — so it was the
  one part of setup nobody could actually finish in the guide. The point it made is real and is in
  `docs/PRIVACY.md`, which is where something we cannot do anything about belongs.

### Added

- **Previews now show what the page says about itself, not just its picture.** A preview card
  carries the page's own headline and one-line summary underneath the image — the same two things
  you see when a link is pasted into a chat app. VaultaMark has been reading and encrypting them
  since previews arrived; they simply had nowhere to appear until now.
  - **Pages with no picture get a card too.** Most of the web publishes no preview image, and a
    good deal of it still says what it is about in a sentence. Those bookmarks used to show
    nothing at all; now the eye appears on the row and opens their words.
  - Nothing new is fetched, stored or asked for. This is text that was already in your vault.

- **You can now put your bookmarks in your own order.** The sort menu has a sixth entry, *My own
  order*, and under it you can drag a bookmark between two others to place it exactly where you
  want — a line shows where it will land, which is how you can tell it apart from dropping it
  *into* a folder. Folders in the sidebar can be dragged between their neighbours the same way,
  which also moves them into or out of nesting.
  - **The keyboard does all of it**: **Alt+↑** and **Alt+↓** move whatever is selected one place,
    in the list and in the folder tree alike. Hold a multiple selection and it travels together.
  - Reordering is offered only where a position is a thing you can see: under *My own order*,
    inside a folder, with the search box empty. Everywhere else — a search, a tag, *Untagged*, or
    any of the five orders VaultaMark works out for you — the gesture is simply not offered, rather
    than accepted and then quietly ignored. Pressing the shortcut there says so.

- **A "create a diagnostic report" button**, in Settings → About. Reporting a problem with an
  encrypted bookmark manager is awkward: "sync stopped working" is not enough to act on, and the
  obvious way to say more is the one thing this extension exists to prevent. So the button produces
  a short report of counts and settings — how many bookmarks, which sync backend, what the last
  sync error was, which permissions you have granted — and **no addresses, titles, folder or tag
  names, notes, account details or tokens of any kind**. It is shown to you in full before anything
  is copied, so you can read what you are about to paste; and if Chrome refuses the clipboard, the
  report stays on screen to copy by hand.

### Changed

- **A real icon.** The blue square with a bookmark on it was a placeholder from the first week. The
  icon is now a bookmark with a keyhole cut through it — the two things this extension is, in the
  order you read them. The 16- and 32-pixel versions are drawn separately rather than shrunk, since
  the keyhole's slot is smaller than a pixel at that size and turned into a smudge.

- **Connecting or disconnecting Google Drive now says which step it is on.** It used to say "Asking
  Google for permission…" and then nothing else — through the authorization, the copy of your whole
  vault, the read-back that checks the copy arrived intact, and the switch. On a slow connection
  that is a screen that looks frozen for a minute. Disconnecting no longer claims to be asking
  Google for anything, either, which was never true in that direction.
- **Every screen is now checked for accessibility, not just the main one.** VaultaMark has two HTML
  files and about a dozen screens, and each is a different thing to a screen reader — the setup
  flow's five steps, the popup's four, the manager's list, dialogs, settings, import and export, and
  the incognito prompt. All of them are now audited automatically on every change, for labelling,
  structure and 4.5:1 contrast in both light and dark. `docs/ACCESSIBILITY.md` is new and lists
  every keyboard shortcut in the product, along with the three things a keyboard genuinely cannot
  do and why.
- **A screen reader is told more of what is on screen.** The unlocked popup now has a name of its
  own instead of answering "where am I" with the product name, exactly as the locked one does; the
  bookmark list says which keys do what, which a sighted user reads off the toolbar; and the
  expand arrows beside folders are no longer read out as part of the folder's name, while gaining
  a tooltip for the mouse.

- **Size and speed are now measured on every build and refused when they slip.** The package is
  156 KB zipped against a 400 KB ceiling; the popup paints in under 30 ms against a 100 ms one.
  Nothing about this is visible, which is the point — a bundle grows one import at a time and the
  day it crosses a line is not a day anybody notices.

- **The build toolchain was taken to Vite 8, Vitest 4 and ESLint 10 in one deliberate step**, which
  clears every outstanding dependency advisory: `npm audit` now reports none at all, where it had
  been reporting five. Nothing about this reaches an installed extension — VaultaMark ships zero
  runtime dependencies, and the package is byte-for-byte the same shape as before — but a
  development toolchain nobody has updated is a supply-chain problem in a security tool, and this
  is where the project had scheduled paying it off.
  - Vite 8 bundles with Rolldown rather than Rollup. Three consequences were real enough to be
    worth recording: the minifier is now `oxc` (Vite 8 ships no esbuild), the build plugin has to
    re-emit the two HTML documents rather than move them inside the bundle (Rolldown ignores that
    assignment, which had silently produced a package containing no HTML at all), and the Vite
    config is loaded by Node's own type stripping, so its imports name their extensions.

- **The setup guide no longer says Google Drive is "coming in the next release".** It is here; the
  comparison table marks it *Optional*, and Settings → Sync connects it whenever you want.
- `build/url-allowlist.json` gained `https://oauth2.googleapis.com/` — the OAuth token endpoint,
  reached only by the sign-in fallback for Chrome profiles that are not signed into Google. No new
  permission: `identity` and the Google APIs origin have been declared optional since the first
  release, and both are still requested only when you connect Drive.

- **Installing VaultaMark now opens a five-screen setup guide**, once, on first install and never on
  an update. It covers what the extension is for, creating your master password, allowing the
  extension in incognito, which sync tier you are on, and — last — the two things Chrome still does
  that a vault cannot reach.
  - **The no-recovery warning cannot be skipped.** There is no password recovery of any kind, and the
    only way past that screen is to create a vault, which means typing the confirmation sentence. No
    button, no keyboard shortcut and no reload gets around it.
  - **Allowing incognito can be postponed but not ignored.** It is a Chrome checkbox no extension is
    allowed to reach, so the screen explains it, hands you the address to paste, and re-checks on
    demand. Choosing *Skip for now* is a real answer — and leaves a reminder in the manager that
    clears itself the moment you turn the setting on.
  - The sync screen puts Chrome sync and Google Drive side by side with what each actually gives you,
    including the ways Chrome sync is smaller. Drive is marked as arriving in a later release rather
    than hidden, so nobody chooses in the dark.
  - You can run the guide again at any time from **Settings → About**. It changes nothing — your
    vault, password and settings are untouched.
- **Vaulted pages can be cleared out of Chrome's history.** Saving a page to the vault never put it
  in Chrome's bookmarks, but a page you *visited* before you saved it is still in your history,
  still autocompleting in the address bar. Settings → Privacy now finds those entries and removes
  them.
  - **It shows you the count and the list before it deletes anything**, and asks once more after
    that. "This will remove 143 entries across 27 sites" — with the sites, so you can disagree.
  - **It only ever touches sites that are in your vault.** Chrome's history search matches on
    substrings, so asking it about `example.com` also returns `notexample.community` and a blog post
    that merely mentions the name. Every result is re-checked against the real site name before
    anything is deleted, using a bundled copy of the Public Suffix List — which is what makes
    `bbc.co.uk`, `example.com.au` and one person's `alice.github.io` come out right instead of
    taking every British site, every Australian site, or everybody's GitHub Pages with them.
  - The permission to read and delete history is asked for **at that moment**, with the reason on
    screen, and never at install. You can hand it straight back.
  - Two optional extras, both off by default and both plainly labelled as deleting real browsing
    history: **clear vaulted sites on every lock**, and **quick-close** (Ctrl+Shift+X) — close the
    current tab and delete that site's history in one keystroke.
- **Settings gained a Privacy section and an About section.** Privacy holds the history tools. About
  holds the version, the licence, what the extension does and does not do with your data, and the
  button that replays the setup guide.
- **You can get your bookmarks out, and back in again.** *Import & export* in the manager saves an
  encrypted `.vmv` file holding every bookmark, folder, tag and note — locked with your vault
  password or with one of its own, whichever you choose. It is a file you can keep anywhere: on a
  drive, in a backup, in a cloud folder, all of which can read it exactly as well as they can read
  your vault, which is to say not at all. It is also the answer to the question the rest of
  VaultaMark cannot answer on its own: what happens when the computer is gone.
- **Opening a backup shows you what is in it before anything changes** — how many bookmarks, how
  many folders, when it was made, and how much of it this vault already has. Then you choose:
  **merge** it into what you have, or **replace** everything with it.
  - Merge never destroys anything. New bookmarks are added; where the file and your vault disagree
    about the same bookmark, both versions are kept and you settle it afterwards, on the same screen
    that settles disagreements between two computers. That includes a bookmark you deleted after the
    backup was taken: the file says it is alive and your vault says it went, and a merge asks rather
    than quietly undoing your deletion.
  - Replace asks twice — a typed phrase, then a second confirmation naming the number of bookmarks
    about to go — and keeps a copy of your old vault for **24 hours**, so the wrong file is one
    button away from being undone rather than a disaster.
- **A wrong password and a damaged file say different things.** "That password does not open this
  backup" sends you to look for the password; "this file is damaged" sends you to your other copy.
  Getting those two the wrong way round is how a good backup ends up deleted, so the file is built
  to tell them apart.
- **Import the bookmarks already in this browser.** VaultaMark asks for permission to read them only
  when you use this, shows the tree with checkboxes, and copies what you tick into the vault with
  the folder structure intact. You can hand the permission straight back afterwards.
- **Deleting the browser's copies is a separate step, and it is the one that matters.** Copying a
  bookmark into the vault does not take it out of the address bar's suggestions — deleting Chrome's
  own copy does. So it has its own button, its own confirmation and its own summary of exactly what
  will go. Nothing is ever deleted from Chrome as a side effect of an import.
- Long imports and exports show a progress bar rather than a window that has stopped responding.
- **Your bookmarks are on your other computers now**, with nothing to set up. Every Chrome signed
  into the same Google account gets the same vault, still encrypted — Google replicates a blob it
  cannot read, and VaultaMark makes no network request of its own to make that happen. There is a
  line in the toolbar saying when it last synced; clicking it syncs now.
- **Setting up your second computer is just your master password.** Install VaultaMark on another
  Chrome profile signed into the same account and it says *there is already a vault on your other
  computer* — type the password and this machine joins it, with every folder, tag and note. There is
  nothing to export, copy across or scan, because everything needed to open the vault is already in
  the encrypted copy Chrome synced over. If you would rather keep a separate vault on that computer,
  you can, and it says up front that the two will not sync with each other.
- **A vault edited in two places at once is merged, not overwritten.** Rename a bookmark on the
  laptop and add a note to it on the desktop, and you end up with both. Tags added on either machine
  are kept, tags you removed stay removed, and a bookmark deleted on one machine does not come back
  from the other.
- **When two devices genuinely disagree, you are asked.** Change the same field on both, or edit
  something on one machine that you deleted on the other, and nothing is thrown away: a banner
  appears, and a page shows both versions side by side with the fields that differ marked. Keep this
  device's, keep the other one's, or keep both. Until you decide, the disputed bookmark shows this
  device's version and everything *else* in your vault keeps syncing normally — a disagreement about
  one bookmark does not hold up the rest.
- **Settings shows how full Chrome sync is**, with a bar that changes colour at 70 % and again at
  95 %. Chrome's storage is small — around a thousand bookmarks, fewer if you write long notes — and
  the warning arrives early enough to be a decision rather than a rescue. Google Drive, which holds
  far more, arrives in a later version.
- **There is a manager now** — a full page rather than a popup, and the place the vault actually
  lives. Folders down the left with the count of everything inside them, your bookmarks in the
  middle, and whatever you have selected on the right, ready to edit.
- **Folders, nested as deep as you like.** Deleting one asks what should happen to what is inside:
  keep it, one level up, or delete it too. There is no default and no preselected answer, because
  one of those two loses a subtree and the other rearranges your tree.
- **Tags and notes on any bookmark.** Tags are chips rather than a comma-separated box, so what you
  see is what gets stored. Renaming a tag renames it on every bookmark that carries it, from the
  sidebar. Notes hold about four thousand characters, with a counter, and are truncated rather than
  refused — nobody should lose what they typed to a limit they could not see coming.
- **Search that understands what you are asking.** Bare words match titles, addresses, tags and
  notes; `tag:`, `folder:`, `host:` and `in:note` narrow it. Matches are highlighted in the results,
  so it is clear *why* something matched. It searches the whole vault, or just the folder you are
  standing in.
- **Sorting** by date added, date modified, title, recently opened or most opened, and it is
  remembered. A search with real words in it is ordered by best match instead — a result that is
  third because it happens to be older is a search that failed — and the control says so rather than
  sitting there doing nothing.
- **Select many and act on them at once.** Click, ctrl-click, shift-click for a range, or select
  everything in view; then move, tag, untag or delete the lot. A bulk delete is one **Undo**, not
  one per bookmark. If any part of a bulk action is impossible, none of it happens — you are told,
  rather than left with half of it done.
- **The keyboard works.** `/` jumps to search, `j`/`k` walk the list, Enter opens, `e` edits, Delete
  removes, Escape clears. The folder tree takes arrow keys the way a tree should.
- **Five thousand bookmarks scroll smoothly**, because only the rows on screen exist. Screen readers
  are still told the real size of the list, not the size of the window onto it.
- **Settings moved somewhere they fit**, and gained two things the popup had no room for: changing
  your master password — which re-wraps a 32-byte key and leaves every bookmark exactly where it
  was, so it is instant however large your vault — and destroying the vault, behind a typed phrase
  and then a second confirmation.
- An accessibility pass over the whole manager: it is one tab stop per region rather than one per
  row, every control has a name, selection is marked with a bar as well as a colour, and automated
  checks find no critical or serious problems.
- **Drag bookmarks into folders** — onto a folder in the list, onto one in the sidebar, or onto
  **All bookmarks** to bring them back out. Dragging one of several selected bookmarks takes all of
  them. A folder cannot be dropped inside itself, so the gesture refuses instead of failing. Nothing
  about a bookmark travels on the drag itself: what leaves the page is a list of internal ids, never
  a title or an address, because a drag can end in any other application on your computer.
- **The columns can be resized.** Drag the divider beside the sidebar or the detail pane, or focus
  it and use the arrow keys; double-click restores the default. The widths are remembered, and both
  panes now start wider than they did.
- Dialogs say *why* they will not close. Renaming a tag to nothing, or opening the bulk-tag box and
  filling in neither field, used to look like a broken button.

- **You can put bookmarks in the vault now, and open them.** Four ways to save the page you are
  looking at: the **Add this page** button in the popup, **Add to VaultaMark** in the right-click
  menu, **Add link to VaultaMark** on a link you have not opened, and
  <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd>. The keyboard shortcut and the right-click menu have
  no window to answer in, so they report on the toolbar button itself — a tick, or a reason.
- **The popup is the vault**: every bookmark you have, newest first, in a list that scrolls — no
  "showing 20 of 143" between you and your own collection. A filter box that searches the whole
  vault rather than just what is on screen, a favicon and a host on every row, and one click to open.
  Deleting shows an **Undo** for eight seconds, and undo brings back the same bookmark rather than
  making a second copy of it — which matters once your other computers are involved.
- **Bookmarks open in an incognito window**, which is the point of the whole thing: the address never
  reaches your history or the address bar's suggestions. Chrome only lets an extension do that once
  you switch on "Allow in Incognito" by hand, and there is no way for us to ask you in a dialog — so
  until you have, nothing opens and you get a page that explains it, hands you the address to paste,
  and re-checks when you come back. If you would rather open something in a normal window this once,
  there is a button that says exactly that, and what it costs. By default every bookmark opens in the
  incognito window you already have, rather than piling up a window each.
- **Favicons come from Chrome's own cache** and nothing else. A favicon service would hand every site
  in your vault to a third party every time the list drew itself, which would undo the point of
  vaulting them. Sites this browser has never visited get a coloured initial instead.
- Adding a page you already have says so, and offers to open it, instead of quietly making a
  duplicate. Pages the browser will not let us reopen later — its own settings pages, files on your
  computer — are refused when you save them, with the reason, rather than becoming an entry that
  does nothing when clicked.
- Two new settings, both in the popup: **reuse the incognito window I already have open** (on), and
  **remove tracking parameters when saving** (off — a few sites need parameters that look like
  tracking, and rewriting what you saved is not something to do quietly).
- **The extension does something now.** Click the toolbar button and you can create a vault, unlock
  it, lock it, and choose when it locks itself. There is still nothing to *put* in it from the
  interface — adding bookmarks arrives in the next phase — but the vault underneath is the real one.
- Creating a vault asks you to **type a phrase to confirm** you have understood that there is no
  password recovery. Not a checkbox: a checkbox is a reflex, and this is the one mistake nobody can
  undo for you. The phrase is matched loosely — capitalisation and stray spaces do not count — since
  the point is that you read it, not that you can copy a string. The strength meter is live as you
  type, and a password weaker than "good" asks a second time before it is accepted — it is never
  refused. Fewer than 10 characters is refused, and the create button says which requirement it is
  still waiting on rather than sitting there greyed out.
- **The vault stays unlocked while you work, and locks itself when you stop.** Default 10 minutes of
  inactivity, selectable between 1 minute and an hour, or *Never*. Chrome shuts our background
  process down every 30 seconds or so of idle; the vault survives that without asking for your
  password again, and locks on the deadline regardless of whether Chrome remembered to wake us. Even
  on *Never*, the vault locks when you close Chrome — the key is never written to disk.
- Optional **lock when you switch to another app** (off by default). It locks the moment Chrome loses
  focus, so you re-enter your password on every switch back — worth it for some people, and not the
  sort of thing to turn on for you. Moving between Chrome windows does not lock, so opening a
  bookmark never locks the vault behind it. Also a **panic lock** on
  <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd> that drops the key immediately and closes the
  extension's own windows. A lock you asked for finishes saving first; a panic lock does not wait.
- <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd> opens the manager page. All shortcuts are rebindable
  at `chrome://extensions/shortcuts`.
- Old deleted bookmarks are cleared out on a background schedule once their 90 days are up, rather
  than only when something else happens to touch the vault.
- **The vault itself** (`src/vault/`, `src/storage/`). There is a real, working, encrypted bookmark
  vault now: it can be created with a master password, unlocked, filled with bookmarks and folders,
  searched, locked, and reopened. There is still no interface to any of it — the popup and the
  manager page arrive in the next phase — but everything underneath them is in place and tested.
- Bookmarks live in a tree of folders, with tags, notes and free ordering. Deleting something leaves
  a tombstone rather than a hole, so a delete on one computer is not quietly undone by another
  computer that was switched off at the time; tombstones are cleaned up after 90 days.
- Search over titles, addresses, tags and notes, built fresh each time the vault is unlocked and
  discarded when it locks. It is never written to disk — a search index is your bookmarks
  rearranged, and storing one would undo the encryption. Accents fold, so `beyonce` finds `Beyoncé`,
  and partial words match: `github` finds `https://github.com/…` without your having to type the
  address.
- Your vault is stored in **sixteen separately-encrypted buckets** rather than one blob. Editing one
  bookmark rewrites one bucket, not the whole collection. That is what will make syncing through
  Chrome's small storage quota practical in a later phase, and it means a burst of edits costs one
  write instead of one per keystroke.
- **Changing your master password re-encrypts 32 bytes and nothing else.** No re-encryption of the
  vault, no long conversion, no window in which half your bookmarks are readable with the old
  password and half with the new one. Your bookmarks themselves are never touched.
- The vault format is versioned, with a migration path that runs against a committed test fixture
  rather than existing only in theory. A vault written by a *newer* VaultaMark refuses to open and
  says so, rather than silently discarding whatever the newer version added.
- A test asserts the promise this product is built on: after adding, editing, deleting and reopening
  a vault, no title, address, tag, note or folder name can be found anywhere in the extension's
  storage — not in plain text, and not merely encoded. The only thing readable is the header, which
  holds the key-derivation settings it must hold, plus how many buckets exist and how many times the
  vault has changed.
- The cryptography that the vault will be built on (`src/crypto/`). Nothing is stored or encrypted
  yet — no UI reaches it — but the primitives are complete, specified and tested: PBKDF2-HMAC-SHA256
  at 600,000 iterations turns your master password into a key-encryption key; that unwraps a random
  256-bit data key; and HKDF splits the data key into separate keys for bookmarks, thumbnails and
  integrity tags, so no key is ever used for two jobs. Bookmark data is gzipped, padded to a
  256-byte boundary so its size gives little away, and sealed with AES-256-GCM.
- **There is still no password recovery, by design.** A wrong password is detected because the data
  key fails to decrypt, and nothing distinguishes "wrong password" from "no vault for you" — there
  is no verifier stored anywhere and no back door to add one to.
- A master-password strength meter that runs entirely on your machine: length, character variety,
  keyboard walks, repeats and sequences, plus a bundled list of ~2,000 common passwords that is
  checked after undoing leetspeak, so `P@ssw0rd!!` is recognised for what it is. Passwords must be
  at least 10 characters; below "good" you are warned, never blocked. The list ships with the
  extension and is never looked up over the network.
- Known-answer tests against published vectors — RFC 6070 and pinned PBKDF2-SHA256 vectors for the
  key derivation, RFC 5869 for HKDF, the NIST-referenced GCM vectors for the cipher — plus a pinned
  sample of VaultaMark's own sealed format, so an accidental change to the on-disk layout fails a
  test instead of silently making existing vaults unreadable. Every single-bit change to a sealed
  blob is tested to be rejected.
- `crypto.subtle` is now confined to `src/crypto/` by an ESLint rule, and that directory carries a
  90 % line / 85 % branch coverage gate.
- The extension now builds and loads: `npm run build` produces a Manifest V3 package in `dist/`
  that Chrome accepts via **Load unpacked**. It does nothing yet — a placeholder popup that reports
  the build version and whether the background service is running, an empty manager page, and a
  service worker that answers a heartbeat. The vault, the UI and sync arrive in later phases.
- Toolchain: TypeScript (strict, with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`),
  Vite 5 with an in-repo MV3 build plugin, ESLint 9 with type-aware rules, Prettier, Vitest with
  coverage gates, and a Playwright harness. **Zero runtime dependencies**, as designed.
- `manifest.json` is generated from a typed source (`build/manifest.ts`): the six required
  permissions and no host permissions at install time, optional `identity`/`history`/`bookmarks`/
  `idle`, `incognito: "spanning"`, the strict CSP, the three keyboard shortcuts, no content scripts,
  and nothing exposed to web pages.
- Invariant scanners that run against the real build output, not the source: `verify-manifest.mjs`
  (Manifest V3, exact CSP, permission set diffed against `build/permissions.lock.json`) and
  `verify-no-remote-code.mjs` (`eval`, the `Function` constructor, remote or computed `import()`,
  `importScripts`, WASM, `sendBeacon`, `XMLHttpRequest`, `blob:`/`data:` script URLs, and any
  absolute URL outside `build/url-allowlist.json`). Both run in `npm run verify` and in CI, and the
  same bans are enforced at the source level by ESLint.
- `npm run zip` packages `dist/` into `release/vaulta-mark-<version>.zip` — deterministic, so a
  published zip can be hash-compared against a local build — excluding source maps, and printing
  the archive's SHA-256.
- A `chrome.*` test mock that enforces `chrome.storage.sync`'s real limits: per-item and total byte
  quotas, item count, and both write-rate ceilings, against an injectable clock.
- `.github/workflows/ci.yml` — lint, type-check, test with coverage, build, and the invariant
  scanners on every push to `dev`/`main` and on every pull request.
- `.github/workflows/codeql.yml` — CodeQL for JavaScript/TypeScript. Code scanning generally needs
  GitHub Advanced Security on a private repository, so this may not run until the repository is
  public (see `docs/BRANCH_PROTECTION.md` §5).
- `docs/DEVELOPMENT.md` — how to build, load the extension in Chrome, run each test tier, and what
  the invariant scanners check.
- `LICENSE` — GPL-3.0-only, the verbatim license text.
- `CONTRIBUTING.md` — branching model, Conventional Commits, DCO sign-off, how to run the test
  suite, the zero-runtime-dependencies rule, and the crypto-changes-need-an-issue-first rule.
- `SECURITY.md` — private reporting via GitHub Security Advisories, 90-day coordinated disclosure,
  what is in and out of scope, the no-warranty statement, and the no-password-recovery statement.
- `CODE_OF_CONDUCT.md` — Contributor Covenant 2.1.
- Issue templates for bug reports and feature requests, a pull-request checklist, and an issue-chooser
  that routes security reports to the private advisory form instead of a public issue.
- `.github/dependabot.yml` — weekly npm and monthly GitHub Actions updates, minor and patch bumps
  grouped into one pull request per ecosystem.
- `docs/PRIVACY.md` — privacy policy: nothing is collected, no server exists, and the only network
  traffic is to the user's own Google Drive once they connect it.
- `docs/STORE_LISTING.md` — Chrome Web Store drafts: descriptions, single-purpose statement,
  per-permission justifications, data-usage answers, and the asset checklist.
- `docs/BRANCH_PROTECTION.md` — the branch, tag, and repository settings a maintainer applies by
  hand, and the reason CI cannot block a direct push.

### Changed

- **The manager's settings are a full screen instead of a small dialog.** They had grown to eight
  sections read through a box a third of the window wide, which meant scrolling twice — once inside
  the dialog and once past it. They now take the whole window, like *Import & export*, and lay out in
  two columns when the window is wide enough, so most of the settings are visible at once.
- **The reminder about Chrome's own address suggestions is in the setup guide only.** It was in
  Settings → Privacy as well, and it is a one-time instruction to change something in Chrome rather
  than anything VaultaMark controls — a permanent copy of it sat among the toggles as a section that
  could never be finished. *Settings → About → Replay the setup guide* is the way back to it.
- **The vault-creation screen is one screen now, not two.** The popup and the setup guide were about
  to have their own versions of the same question, and a no-recovery warning that is a typed sentence
  in one window and something weaker in the other is two products. Both use the same form.
- **The security settings say the vault always locks when Chrome restarts**, rather than offering it
  as a switch. It has always been true — the unlocked key is held in memory only and goes when Chrome
  exits — and a toggle that can only ever be on is a claim about control that does not exist.
- The extension declares a fourth keyboard shortcut, **Ctrl+Shift+X** for quick-close. It does
  nothing at all until you switch quick-close on in Settings; it is declared from the start so it is
  visible on Chrome's shortcuts page, where you can move it off a combination you already use.
- **There is no unencrypted export.** One was built — a plain bookmarks file any browser can
  import, behind a typed `EXPORT UNENCRYPTED` and a warning written into the file itself — and then
  removed, because the gate was the only good thing about it. Importing such a file into a browser
  puts every address back into the suggestions VaultaMark exists to keep them out of, which is the
  product running backwards. The encrypted `.vmv` backup is how a vault leaves VaultaMark.
- **The backup dialog only asks you to repeat a password when there is a new one to repeat.**
  Choosing *use a different password* brings the second field out; using your vault password does
  not show a box you are not allowed to fill in.
- A password that turns out to be wrong is now answered **in the dialog you typed it into**, with
  the file you picked still selected — rather than closing it and leaving a red line on the page
  behind, which cost you the file as well as the password.
- The **Choose file** button now looks like the other buttons around it rather than like a piece of
  the browser that wandered in.
- **Deleting a bookmark asks first**, in the popup and in the manager alike, in the same words and
  the same dialog. **Undo** is still there afterwards — it is the safety net for the delete you
  meant, while the question is for the "×" your pointer found on its way to the row, and for the
  Delete key pressed at a list you had not noticed was focused.
- **The undo offer shows how long is left**, as a shaded band that fills across the message and
  reaches the far edge exactly as the offer expires — rather than a number in the dialog before it.
  How long you have to change your mind matters after the delete, not a second before it.
- **Tracking parameters are removed by default** when you save a page. They are campaign tags —
  `utm_*`, `fbclid`, `gclid` — that no site needs to find the page, and leaving them made the same
  article saved from two newsletters look like two bookmarks. Turning the setting on offers, once
  and only if you have any, to clean the addresses already in your vault; nothing is rewritten
  without you pressing the button that says so, and nothing is ever deleted.
- **The popup's settings are a screen of their own**, reached from the row of buttons along the
  bottom — **Lock now**, **Open the manager**, **Settings**, spread across the width so each keeps
  its own place — instead of an expander that pushed the list around when it opened. The version
  number lives on that screen now, which gave the bookmark list back the line it was using in the
  corner: that corner is **Add this page**.
- **The popup is one size, whatever it is showing.** It used to grow when you opened the settings
  and shrink when you came back, moving the buttons under your pointer. It is now as tall as Chrome
  will allow a popup to be and a tenth wider than before, so the bookmark list gets every row that
  fits, and titles and addresses get about six more characters before they are cut off.
- The popup keeps its settings, and they are now also in the manager, where there is room to explain
  them.
- The popup is a real interface rather than a build-version placeholder, and both extension pages now
  share one set of design tokens with light and dark themes.
- Every button in both pages now responds to the pointer, from one set of hover rules rather than a
  per-component decision — a button that does nothing when you hover it reads as a button that is
  switched off.

### Fixed

- Work that has to happen at the moment the vault locks — clearing history for vaulted sites — would
  have been skipped most of the time. The service worker is shut down every thirty seconds or so, and
  the lock that matters is usually the one that wakes it back up: an idle timer, or a click on a
  popup that has just started. It now reopens the vault for that last piece of work rather than
  finding nothing there and moving on.
- The manager's three-column layout stayed on screen underneath the conflict screen — invisible only
  in the sense that something else was drawn over it, and still taking the clicks meant for what was
  on top.
- **An import preview could claim more bookmarks were already here than the file contained** —
  "38 of them are already in this vault" under a line reading "28 bookmarks in 1 folders". It was
  counting deleted bookmarks the file still carries, which the two numbers above it do not. A count
  larger than the thing it is a subset of is not a preview, it is a reason to distrust the screen.
- The import preview's counts now agree with themselves: "1 bookmark in 1 folder", "One of them is
  already in this vault", and a backup with no folders in it says so rather than reading "in 0
  folders".
- **A merge import that finds disagreements now takes you straight to the screen that settles
  them**, instead of announcing a number on a page that cannot act on it.
- **Long operations say they are working.** Opening a backup, sealing one, and applying an import
  each spend over a second deriving a key from your password before there is anything to count —
  during which the dialog or the page used to sit there looking like it had swallowed the press.
- The **Confirm password** field in the backup dialog stayed on screen when *use my vault password*
  was selected, despite being marked hidden.
- Focus outlines were cut off on every full-width box in the popup — the master password, its
  repeat, the typed confirmation and the bookmark filter — by the box that scrolls them. The
  bookmark filter lost the top of its outline as well, being the first thing in that box, and the
  bookmark list's scrollbar sat in the same column as the outline's right edge, crowding it.
- **Long lists of conflicts could not be scrolled.** The conflict screen and the import/export
  screen were both taller than the window with nothing to scroll them, so anything past the fold was
  simply gone — with nine disagreements to settle and four of them reachable, and no scrollbar
  anywhere to say the rest existed. Both screens scroll now.
- **Two screens could be on the page at once.** Opening import/export from the conflict screen left
  both, one under the other; and settling the last conflict while looking at import/export brought
  the bookmark list back on top of it. The manager now shows exactly one of its three screens at a
  time.
- **Importing this browser's bookmarks twice made a second copy of every folder.** The bookmarks
  inside were correctly recognised as ones the vault already had, so what it left behind was a set
  of empty duplicate folders beside the real ones. A folder is now matched to the one already in the
  same place under the same name, and importing the same selection again adds nothing.
- The focus outline on a password field in a dialog was sliced off at both edges by the box around
  it.
- The "Allow reading bookmarks" button sat hard against the paragraph above it while every other
  button on that screen was spaced away from its own.
- Nothing was lost to a browser that closed mid-sync. A sync that is interrupted after writing part
  of the vault leaves a copy that does not add up; the next device to look at it notices, and repairs
  it from its own copy rather than reading half a vault.
- The popup's **Undo** disappeared after about three seconds instead of the eight it offers. Deleting
  a bookmark schedules a sync; the sync settled a moment later, and the popup rebuilt itself on the
  news — taking the undo with it. It now lasts as long as it says.
- Double-clicking a folder in the manager's list selected it twice and opened nothing. It opens the
  folder now, the way double-clicking a folder does everywhere else.
- Folder names in the sidebar sat adrift in the middle of their row while the tags underneath
  started at the left edge — two lists in one column, indented differently for no visible reason.
  Both start at the left now.
- The sidebar had a horizontal scrollbar along the bottom at every width, because the folder rows
  were three pixels wider than the column they were in. Long tag names now shorten with an ellipsis
  instead of pushing the rename button out of view.
- Clicking a bookmark in the manager did not give the list the keyboard, so the arrow keys scrolled
  past the row you had just selected instead of moving to it, and Delete did nothing at all. Both
  work now, on the row you clicked.
- Picking a tag in the sidebar and then **Untagged** kept showing the tagged bookmarks, with both
  entries lit up as if they were somehow both true. Going somewhere clears the filter that got you
  there, and a tag now filters your whole vault rather than quietly only the folder you were
  standing in.

- Opening a bookmark recorded that you had opened it 300 milliseconds later, which Chrome was free to
  never get around to — the count and the timestamp could be lost. They are written immediately now,
  which matters because you can sort by them.
- Two bookmarks saved in the same millisecond could swap places between one look at the list and the
  next. The order is now fully determined, so a list that has not changed does not rearrange itself
  under you.
- The 10-character minimum master password is now enforced where the vault is written, not only in
  the interface — so no future code path can create a permanently weak vault by forgetting to check.
  Length is counted in characters as a person counts them, so ten emoji are ten characters.
- Documentation now states that the repository is **private for now** and that publishing the source
  is a later decision — including what that blocks (GitHub Pages for the privacy-policy URL, private
  vulnerability reporting, the Store listing's repository link) and a checklist for the day it
  changes.
- `README.md` — filled in: the five differentiators, how the encryption works, what the vault does
  and does not protect against, the two sync tiers, the permission table, and the no-recovery
  warning. Screenshots and install instructions follow the first release. The Development section
  now points at `docs/DEVELOPMENT.md` and describes a toolchain that exists.

<!-- Sections are added as they are needed: Added · Changed · Deprecated · Removed · Fixed · Security -->

[Unreleased]: https://github.com/zyndata/vaulta-mark/compare/v1.2.3...dev
[1.2.3]: https://github.com/zyndata/vaulta-mark/releases/tag/v1.2.3
[1.2.2]: https://github.com/zyndata/vaulta-mark/releases/tag/v1.2.2
[1.2.1]: https://github.com/zyndata/vaulta-mark/releases/tag/v1.2.1
[1.2.0]: https://github.com/zyndata/vaulta-mark/releases/tag/v1.2.0
[1.1.0]: https://github.com/zyndata/vaulta-mark/releases/tag/v1.1.0
[1.0.0]: https://github.com/zyndata/vaulta-mark/releases/tag/v1.0.0
