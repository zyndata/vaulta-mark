/**
 * The settings screen: the local-only preferences, the master password, and destroying the vault.
 *
 * A screen rather than a dialog, for the same reason the conflict and import/export views are ones:
 * this is eight sections, several of them a paragraph before their control makes sense, and a
 * `<dialog>` gave them 28rem of width and 60vh of height to live in — so reading the second half of
 * it meant scrolling a box inside a page. Full window, one back button, and the sections laid out in
 * two columns when there is room for two.
 *
 * The popup has its own settings screen (`src/popup/settings.ts`) covering the subset that makes
 * sense where someone already is. Everything it offers is here too, plus the operations that need
 * more room than a popup has.
 *
 * **Destroying the vault is gated twice**, deliberately differently: a typed phrase, and then a
 * second press of the button. The typed phrase is there to make someone read (the same reasoning as
 * the no-recovery confirmation at vault creation — a checkbox is a reflex, a sentence is a
 * decision); the second press is there because the first one is the click that a mis-aimed cursor
 * makes. PLAN §9 asks for a typed *vault name*; vaults have no name, so the phrase is the sentence
 * that says what is about to happen.
 */

import { estimateStrength, MIN_PASSWORD_LENGTH, passwordLength } from '../crypto/password.js';
import { hasHistoryPermission } from '../history/cleanup.js';
import { DRIVE_SCOPE, requestDrivePermissions } from '../sync/drive/auth.js';
import { TOOLBAR_ICON_LABEL_KEYS, toolbarIconPaths } from '../shared/appearance.js';
import { copyableValue } from '../ui/address.js';
import { diagnosticsPanel } from '../ui/diagnostics.js';
import type {
  DriveStateResponse,
  MigrationProgressBroadcast,
  MigrationResponse,
  SyncStatusResponse,
} from '../shared/messages.js';
import { dialogField, dialogText, openDialog } from '../ui/dialog.js';
import { h, matchesPhrase, msg, on, render } from '../ui/dom.js';
import { plural } from '../ui/plural.js';
import { historyCleanupPanel } from '../ui/history-cleanup.js';
import { errorText, syncErrorText } from '../ui/strings.js';
import { offerTrackingCleanup } from '../ui/tracking.js';
import { historyDeps } from './history.js';
import { after, ended, onBroadcast, send } from './life.js';
import {
  IDLE_TIMEOUT_CHOICES,
  IDLE_TIMEOUT_NEVER,
  TOOLBAR_ICONS,
  TOOLBAR_TITLE_MAX,
  normalizeToolbarTitle,
  type ToolbarIconId,
  type VaultSettings,
} from '../vault/types.js';
import { relativeTime, syncQuotaBar } from './sync.js';

/**
 * Chrome's own page for rebinding an extension's keys.
 *
 * **`chrome.tabs.create` opens it.** Not an `<a href>` and not `window.open` — a link to a
 * `chrome://` address is refused from an extension page and `window.open` is dropped in silence —
 * but the tabs API is allowed to create a tab at one, which was measured in Chromium rather than
 * assumed. This project had believed the opposite since Phase 5 and shipped a copy-this-address
 * widget on the strength of it; see the note under §9 in ARCHITECTURE.
 *
 * INV-3 is not involved: that invariant is about absolute *http(s)* URLs leaving the package.
 */
const SHORTCUTS_URL = 'chrome://extensions/shortcuts';

/** How often a time said as "3 minutes ago" is written again. */
const AGO_MS = 60_000;

export interface SettingsDeps {
  readonly settings: VaultSettings;
  /** Store a change, answering with whether it was stored. A refusal puts its control back. */
  readonly patch: (patch: Partial<VaultSettings>) => Promise<boolean>;
  /**
   * The page's live region. Used for outcomes that outlive this screen, like a bulk clean-up or the
   * vault being destroyed. A `danger` one stays until something else is said.
   */
  readonly say: (text: string, kind?: 'info' | 'danger') => void;
  readonly onBack: () => void;
  /**
   * Build this screen again from scratch.
   *
   * Used after a provider migration, which changes what half of it says — the provider name, the
   * quota bar, the whole Drive section — and is much better rebuilt than patched in six places.
   */
  readonly reopen: () => void;
  /** Called after the vault has been erased, so the shell can repaint as "no vault". */
  readonly onDestroyed: () => void;
}

/**
 * Build the screen.
 *
 * Async because two answers have to be in hand before the first paint: a quota bar that appears a
 * moment after the page does is a quota bar that moves the destroy button under the cursor, and the
 * privacy section renders a different panel depending on whether `history` has been granted.
 */
export async function settingsScreen(deps: SettingsDeps): Promise<HTMLElement> {
  const status = await send({ type: 'GET_SYNC_STATUS' });
  const drive = await send({ type: 'GET_DRIVE_STATE' });
  const historyGranted = await hasHistoryPermission();
  // What the keys are actually bound to *now*, which is not what the manifest suggests: a suggested
  // key Chrome could not grant (another extension had it first) is silently left unbound, and the
  // only place that shows is here.
  const commands = await chrome.commands.getAll();

  return h(
    'section',
    { class: 'vm-settings-page', 'aria-label': msg('settingsHeading') },
    h(
      'div',
      { class: 'vm-settings-head' },
      h('h2', null, msg('settingsHeading')),
      h(
        'button',
        { type: 'button', class: 'vm-button vm-button--inline', onclick: deps.onBack },
        msg('settingsBackToBookmarks'),
      ),
    ),
    // Two explicit columns rather than auto-placement: the sections are wildly different heights, so
    // a grid that flows them would leave a row as tall as its tallest member, and the one section
    // that must not drift up beside something innocuous is the last one in the second column.
    h(
      'div',
      { class: 'vm-settings-columns' },
      h(
        'div',
        { class: 'vm-settings-col' },
        section('settingsSectionAppearance', [appearance(deps)]),
        section('settingsSectionToolbar', toolbar(deps)),
        section('settingsSectionLock', locking(deps)),
        section('settingsSectionBrowsing', browsing(deps)),
        section('settingsSectionShortcuts', shortcuts(commands)),
        section('settingsSectionPrivacy', privacy(deps, historyGranted)),
      ),
      h(
        'div',
        { class: 'vm-settings-col' },
        ...(status.type === 'ERROR'
          ? []
          : [section('syncSectionHeading', sync(status, drive.type === 'ERROR' ? null : drive, deps))]),
        section('settingsSectionPassword', [changePassword(deps)]),
        section('settingsSectionAbout', about()),
        section('settingsSectionDanger', [destroyVault(deps)], 'vm-settings-section--danger'),
      ),
    ),
  );
}

/* ------------------------------------------------------------------ privacy */

/**
 * The history tools: a panel and two switches, over one permission that any of the three may ask for
 * and none of them may be wrong about.
 *
 * Everything here is off until someone reads it: both controls delete real browsing history, not
 * merely "VaultaMark-related entries". Chrome's own URL prediction is explained during onboarding
 * (ARCHITECTURE §12.4) rather than repeated here — it is a one-time instruction to change a Chrome
 * setting, not something this screen can do or undo.
 */
function privacy(deps: SettingsDeps, historyGranted: boolean): HTMLElement[] {
  const history = historyDeps(deps.say);
  /** Whether Chrome allows it, as last heard. The panel asks for it exactly while it does not. */
  let granted = historyGranted;
  const stored = {
    clearHistoryOnLock: deps.settings.clearHistoryOnLock,
    quickClose: deps.settings.quickClose,
  };

  /**
   * One of the two switches: on when it is set *and* Chrome allows what it does. Chrome lets the
   * permission be taken back, and a switch that stood on while nothing was cleared on any lock is
   * the worst kind of privacy setting. What was set is kept, and shows again once it is allowed.
   */
  const historySwitch = (
    id: string,
    labelKey: string,
    hintKey: string,
    setting: keyof typeof stored,
  ): HTMLElement =>
    toggle(id, labelKey, hintKey, granted && stored[setting], async (checked) => {
      // The permission is asked for at the moment the switch goes on, from this click.
      if (checked && !(await ask())) return false;
      const kept = await deps.patch(
        setting === 'quickClose' ? { quickClose: checked } : { clearHistoryOnLock: checked },
      );
      if (kept) stored[setting] = checked;
      return kept;
    });
  const switches = {
    clearHistoryOnLock: historySwitch(
      'vm-set-clear-on-lock',
      'settingsClearHistoryOnLock',
      'settingsClearHistoryOnLockHint',
      'clearHistoryOnLock',
    ),
    quickClose: historySwitch(
      'vm-set-quick-close',
      'settingsQuickClose',
      'settingsQuickCloseHint',
      'quickClose',
    ),
  };

  /** Take note of what Chrome answered, and show the switches by it. */
  const learn = (now: boolean): void => {
    granted = now;
    for (const setting of ['clearHistoryOnLock', 'quickClose'] as const) {
      const box = switches[setting].querySelector('input');
      // One that is disabled is the one being pressed, and shows its own answer when it has it.
      if (box !== null && !box.disabled) box.checked = now && stored[setting];
    }
  };
  const panel = (): HTMLElement =>
    historyCleanupPanel({
      ...history,
      granted,
      request: async () => {
        const allowed = await history.request();
        learn(allowed);
        return allowed;
      },
      preview: async () => {
        const found = await history.preview();
        if (found !== null) learn(found.granted);
        return found;
      },
    });
  const slot = h('div', { class: 'vm-history' }, panel());

  /** For a switch. The panel is made again only for news: it may be showing what it found. */
  const ask = async (): Promise<boolean> => {
    const allowed = await history.request();
    if (allowed !== granted) {
      learn(allowed);
      render(slot, panel());
    }
    if (!allowed) deps.say(msg('historyRefused'));
    return allowed;
  };

  return [
    h('p', { class: 'vm-small vm-muted' }, msg('settingsHistoryIntro')),
    slot,
    switches.clearHistoryOnLock,
    switches.quickClose,
  ];
}

/* ------------------------------------------------------------------ shortcuts */

/**
 * What the four commands are bound to, and the address that changes them.
 *
 * The bindings themselves are Chrome's: an extension can declare a suggested key and read back what
 * was granted, and that is the whole of the API — there is no way to *set* one. Chrome's own page
 * is where that happens, and `chrome.tabs.create` opens it (see `SHORTCUTS_URL`), so this is a
 * button rather than an address to copy.
 *
 * Reading them back matters more than it looks: Chrome grants a suggested key only if nothing else
 * has claimed it, and a combination it could not grant is left silently unbound. "Not set" beside a
 * command is usually the explanation for a keystroke that appears to do nothing.
 */
function shortcuts(commands: readonly chrome.commands.Command[]): HTMLElement[] {
  const named = commands.filter((command) => (command.description ?? '') !== '');
  return [
    named.length === 0
      ? h('p', { class: 'vm-small vm-muted' }, msg('settingsShortcutUnset'))
      : h(
          'ul',
          { class: 'vm-shortcut-list' },
          ...named.map((command) =>
            h(
              'li',
              null,
              // Chrome's own string, out of the same `_locales` file as everything else here: the
              // descriptions in `build/manifest.ts` are `__MSG_` references.
              h('span', null, command.description ?? ''),
              (command.shortcut ?? '') === ''
                ? h('span', { class: 'vm-small vm-muted' }, msg('settingsShortcutUnset'))
                : h('kbd', null, command.shortcut ?? ''),
            ),
          ),
        ),
    h('p', { class: 'vm-hint vm-small vm-muted' }, msg('settingsShortcutsHint')),
    h(
      'button',
      {
        type: 'button',
        class: 'vm-button vm-button--quiet',
        onclick: () => {
          void chrome.tabs.create({ url: SHORTCUTS_URL });
        },
      },
      msg('settingsShortcutsOpen'),
    ),
  ];
}

/* ------------------------------------------------------------------ about */

/**
 * Version, licence, what the extension does with data, and the way back to the first-run flow.
 *
 * PLAN §9 asks for links to SECURITY.md and PRIVACY.md. They are not links, and cannot be: INV-3
 * forbids any absolute URL in the shipped package that is not on `build/url-allowlist.json`, and
 * putting `github.com` there to make an About box clickable would widen an invariant that exists to
 * keep exfiltration paths out of the build. So the substance travels instead of the link — the
 * policy in four sentences, and the repository named rather than addressed. The full documents ship
 * with the source and are what the Store listing points at.
 */
function about(): HTMLElement[] {
  return [
    h(
      'p',
      { class: 'vm-small vm-muted' },
      msg('settingsAboutVersion', [chrome.runtime.getManifest().version]),
    ),
    h('p', { class: 'vm-small vm-muted' }, msg('settingsAboutLicense')),
    h('p', null, msg('settingsAboutPrivacy')),
    h('p', { class: 'vm-small vm-muted' }, msg('settingsAboutSecurity')),
    h('p', { class: 'vm-small vm-muted' }, msg('settingsAboutProject')),
    h(
      'button',
      {
        type: 'button',
        class: 'vm-button vm-button--quiet',
        onclick: () => {
          void (async () => {
            // The stamp is cleared *before* navigating, or the page would open the flow, find a
            // completed record and fall straight through to the manager it came from.
            await send({ type: 'SET_ONBOARDING', patch: { completed: false, step: 0 } });
            location.href = chrome.runtime.getURL('manager.html?onboarding=1');
          })();
        },
      },
      msg('settingsReplayOnboarding'),
    ),
    h('p', { class: 'vm-hint vm-small vm-muted' }, msg('settingsReplayOnboardingHint')),
    diagnosticsPanel({
      collect: async () => {
        const response = await send({ type: 'GET_DIAGNOSTICS' });
        return response.type === 'DIAGNOSTICS' ? response.diagnostics : null;
      },
      copy: async (text) => {
        await navigator.clipboard.writeText(text);
      },
    }),
  ];
}

/**
 * What sync is doing, how much room is left, and which backend it is on.
 *
 * The provider is not a picker with two radio buttons, because switching is not setting a
 * preference — it is copying a vault across, verifying it and turning the old copy off (§6.6). It
 * is one button that does the whole thing and says where it got to.
 */
function sync(
  status: SyncStatusResponse,
  drive: DriveStateResponse | null,
  deps: SettingsDeps,
): HTMLElement[] {
  const provider = h('p', { class: 'vm-small vm-muted' });
  const line = h('p', { class: 'vm-small vm-muted' });
  const problem = h('div', { class: 'vm-sync-problem' });
  const quota = h('div', { class: 'vm-sync-quota' });
  /**
   * *Sign in to Google again*, for as long as sync says it needs that (§13.2). The Drive section
   * places it and this fills it, because what decides it is the status followed here.
   */
  const signIn = h('div', { class: 'vm-sync-problem' });
  let drawn: string | null = null;
  let lastSyncedAt = status.lastSyncedAt;
  const drawLine = (): void => {
    line.textContent =
      lastSyncedAt === null ? msg('syncNever') : msg('syncLastSynced', [relativeTime(lastSyncedAt)]);
  };
  /**
   * What follows a sync's status — the one this screen opened with, and every one after it: where
   * the vault syncs, when it last did, how full that is, and what is wrong and can be done about it.
   *
   * What the worker knows of the last verdict is held in memory, and one that has just woken knows
   * nothing until its next sync: the probe on waking, or *Sync now*. Drawn once, at opening, this
   * showed neither the error nor the day's offer to anyone who opened it after the worker had idled
   * (§6.3). What is wrong is drawn again only when it changes, so a first press armed on it survives
   * a sync that found the same.
   */
  const draw = (next: SyncStatusResponse): void => {
    provider.textContent = msg(
      next.providerId === 'drive' ? 'syncProviderDrive' : 'syncProviderChrome',
    );
    lastSyncedAt = next.lastSyncedAt;
    drawLine();
    // Drive reports no ceiling for a Workspace account with pooled storage, and a bar with no
    // maximum is a bar that means nothing.
    render(quota, next.quotaBytes === 0 ? null : syncQuotaBar(next));
    const shows = [next.providerId, next.error, next.waitedOut, next.incomplete].map(String).join(':');
    if (shows === drawn) return;
    drawn = shows;
    render(
      problem,
      // The last error, in its own line rather than only on the toolbar button: this is the screen
      // someone opens *because* something is not syncing.
      ...(next.error === null
        ? []
        : [h('p', { class: 'vm-notice' }, syncErrorText(next.error, next.providerId))]),
      ...(next.error === 'VAULT_MISMATCH'
        ? mismatchChoices(
            { from: next.providerId, keepLocal: replaceRemote, incomplete: next.incomplete },
            deps,
          )
        : []),
      ...(next.waitedOut ? waitedOutChoice(deps) : []),
    );
    render(
      signIn,
      ...(next.providerId === 'drive' && next.error === 'AUTH_REQUIRED' ? signInAgain(deps) : []),
    );
  };
  draw(status);

  // For as long as the screen is up. It is taken off the page rather than hidden when it closes, or
  // replaced when it is opened again, and the first broadcast after that ends this. A broadcast is a
  // task of its own, and the screen is put on the page in the task that builds it, so none can find
  // it not there yet.
  const stopFollowing = onBroadcast((message) => {
    if (!problem.isConnected) {
      stopFollowing();
      return;
    }
    if (message.type === 'SYNC_CHANGED') draw(message.status);
  });

  /** The line alone, every minute: nothing else here is out of date for having stood a while. */
  const keepLine = (): void => {
    after(AGO_MS, () => {
      if (!line.isConnected) return;
      drawLine();
      keepLine();
    });
  };
  keepLine();

  /**
   * Sync now — and, until this pass, the only button on this screen that answered a press with
   * nothing at all.
   *
   * A sync takes as long as a network round trip and the worker reports its outcome once, at the
   * end. Everything else here already says it is working (the migration narrates its phases, the
   * password button disables itself, destroy arms and reports), while this one sat still and then
   * silently rewrote a line four lines above it — which is invisible when the answer is the same
   * sentence it was already showing.
   *
   * So: the label says it is working, the button refuses a second press while it is, and the
   * outcome is said out loud whichever way it went. The line still updates, because "when" is worth
   * having after the confirmation has cleared.
   *
   * A failure is not said once the vault is locked. An error stays up until something else is said,
   * and a sync pressed while the vault is being destroyed is answered after the destroy: "you are
   * offline" would stand where what became of the vault stood.
   */
  const now = h('button', { type: 'button', class: 'vm-button vm-button--quiet' }, msg('syncNowButton'));
  on(now, 'click', () => {
    void (async () => {
      now.disabled = true;
      now.textContent = msg('syncBusy');
      let next;
      try {
        next = await send({ type: 'SYNC_NOW' });
      } finally {
        now.disabled = false;
        now.textContent = msg('syncNowButton');
      }

      const failed = (text: string): void => {
        if (!ended()) deps.say(text, 'danger');
      };
      if (next.type === 'ERROR') {
        failed(errorText(next.code));
        return;
      }
      draw(next);
      if (next.error === null) deps.say(msg('syncNowDone'));
      else failed(syncErrorText(next.error, next.providerId));
    })();
  });

  return [
    provider,
    line,
    problem,
    quota,
    now,
    ...(drive === null ? [] : driveSection(drive, deps, signIn)),
  ];
}

/**
 * The way out of "two vaults, one sync area" — both of the ways out.
 *
 * `VAULT_MISMATCH` is the one sync error with nothing behind it to retry: the bytes in the sync area
 * were written under a different key, no merge can reconcile that, and §6.5 has nothing to say about
 * it. It is not a failure with a cause to fix, it is a **question with two right answers**, and
 * which one is right is not something this code can know:
 *
 * - *Keep this vault.* Overwrite the synced copy and let the other computers ask for this vault's
 *   password from now on.
 * - *Keep the synced one.* Erase what is in this profile and join it — the answer for a profile that
 *   lost its vault (a reinstall, a new extension id) and typed the same password into a *new* one,
 *   which is a new random DEK and is why the merge can never work.
 *
 * Both are destructive to something, so neither is preselected and neither happens on one press:
 * the first is gated on a second press, the second on a dialog that says what this profile loses and
 * asks for the other vault's password. Deliberately **not** something the engine decides on its own,
 * at any confidence.
 */
/**
 * "Keep this vault" for a profile that already syncs where the other vault is.
 *
 * Says that it confirms the mismatch's offer: the same request replaces a copy of this vault waited
 * on for a day, under a confirmation that says something else is lost, and the worker acts on the
 * offer that was confirmed only (§6.5.1).
 */
async function replaceRemote(): Promise<string | null> {
  const next = await send({ type: 'REPLACE_REMOTE_VAULT', offer: 'mismatch' });
  if (next.type === 'ERROR') return errorText(next.code);
  return next.error === null ? null : syncErrorText(next.error, next.providerId);
}

/**
 * The same answer, for a Drive connection that was refused before it flipped anything.
 *
 * `REPLACE_REMOTE_VAULT` would be wrong here and quietly so: this profile is still on Chrome sync,
 * so it would clear *that* backend and never touch the Drive folder the refusal was about.
 * Connecting again with `replaceExisting` is the same operation the button already ran, with the
 * verification and the provider flip still attached to it.
 */
async function takeOverDrive(): Promise<string | null> {
  const response = await send({ type: 'CONNECT_DRIVE', replaceExisting: true });
  if (response.type === 'ERROR') return errorText(response.code);
  return response.ok ? null : migrationFailureText(response);
}

interface MismatchDeps {
  /** Which backend holds the *other* vault — the one an adoption pulls from. */
  readonly from: 'chrome' | 'drive';
  /**
   * "Keep this vault", which is a different operation on each of the two screens that offer it.
   *
   * From the sync section it is `REPLACE_REMOTE_VAULT`: this profile already syncs there, so the
   * copy goes and the next push puts this vault in its place. From a *refused Drive connection* it
   * is the connection again with `replaceExisting`, because `providerId` is still `chrome` at that
   * point — replacing "the synced copy" would clear Chrome sync and never touch Drive at all.
   *
   * Resolves with a message to show, or `null` when it worked.
   */
  readonly keepLocal: () => Promise<string | null>;
  /**
   * The other vault's copy was read off in part: caught half way, and known for another vault's by
   * its header (§6.3). Joining it cannot work until it is whole — the adoption pulls it first, and
   * that pull is refused for the part that has not arrived — so the answer is left out, and the
   * screen says why in its place (§6.5.1). Offered, it ended in "that could not be synced", and the
   * status line pointed straight back here.
   */
  readonly incomplete?: boolean;
}

function mismatchChoices(mismatch: MismatchDeps, deps: SettingsDeps): HTMLElement[] {
  const status = h('p', { class: 'vm-small', role: 'status' });

  const adopt = h(
    'button',
    { type: 'button', class: 'vm-button' },
    msg('syncMismatchKeepRemote'),
  );
  on(adopt, 'click', () => {
    void (async () => {
      if (!(await askAdoptRemote(mismatch.from))) return;
      // Everything on screen belongs to a vault that is no longer here. The worker has already
      // broadcast `VAULT_CHANGED`, which reloads the list behind this screen; `reopen` is what
      // rebuilds the screen itself, including whether this block should still be on it.
      deps.say(msg('syncMismatchAdopted'));
      deps.reopen();
    })();
  });

  const replace = h(
    'button',
    { type: 'button', class: 'vm-button vm-button--danger' },
    msg('syncMismatchReplace'),
  );

  let armed = false;
  on(replace, 'click', () => {
    if (!armed) {
      armed = true;
      status.classList.add('vm-danger');
      status.textContent = msg('syncMismatchReplaceConfirm');
      return;
    }
    void (async () => {
      replace.disabled = true;
      status.classList.remove('vm-danger');
      status.textContent = msg('syncMismatchReplaceWorking');
      const failure = await mismatch.keepLocal();
      replace.disabled = false;
      armed = false;

      if (failure !== null) {
        refuse(status, failure, deps);
        return;
      }
      // The mismatch is gone, which changes the section that is drawing this button — including
      // whether it should still be here at all.
      deps.say(msg('syncMismatchReplaced'));
      deps.reopen();
    })();
  });

  return [
    h('p', { class: 'vm-small vm-muted' }, msg('syncMismatchExplain')),
    ...(mismatch.incomplete === true
      ? [h('p', { class: 'vm-small vm-muted' }, msg('syncMismatchIncomplete'))]
      : [adopt, h('p', { class: 'vm-hint vm-small vm-muted' }, msg('syncMismatchKeepRemoteHint'))]),
    replace,
    h('p', { class: 'vm-hint vm-small vm-muted' }, msg('syncMismatchReplaceHint')),
    status,
  ];
}

/**
 * Say why a replace did not happen: in the line under its button, or — when the sync the request
 * ran has drawn the section again and taken the button and its line away — in the page's live
 * region, where it is not lost with them.
 */
function refuse(status: HTMLElement, text: string, deps: SettingsDeps): void {
  if (!status.isConnected) {
    deps.say(text, 'danger');
    return;
  }
  status.classList.add('vm-danger');
  status.textContent = text;
}

/**
 * The way out of a synced copy nobody is going to finish (§6.3).
 *
 * Shown only once the worker says the copy has stayed unfinished or unreadable, unchanged, for a
 * day; before that, waiting is the answer and there is nothing to press. The replace is the one the
 * mismatch has, sent as the same request naming this offer, and the worker judges the copy again
 * before it removes anything — this page may have been open since before another computer finished
 * or pushed, or before another vault took the area whole, which is the mismatch's offer and not
 * this one. So
 * an answer that is still one of the two waiting errors means nothing was replaced and the wait has
 * started again, and is said that way rather than as the error, which would read as the replace
 * having broken something.
 *
 * Behind a second press, like every other button here that discards something, and the sentence
 * that arms it says what goes: the synced copy, whichever vault it belongs to, with whatever the
 * unfinished upload carried and anything that is only in it. It says plainly that the copy may be
 * another vault's, because one that cannot be read as it stands cannot be checked against this one
 * (§6.3). That is a real loss on another computer, which is why nothing does this on its own.
 */
function waitedOutChoice(deps: SettingsDeps): HTMLElement[] {
  const status = h('p', { class: 'vm-small', role: 'status' });
  const replace = h(
    'button',
    { type: 'button', class: 'vm-button vm-button--danger' },
    msg('syncWaitedOutReplace'),
  );

  let armed = false;
  on(replace, 'click', () => {
    if (!armed) {
      armed = true;
      status.classList.add('vm-danger');
      status.textContent = msg('syncWaitedOutReplaceConfirm');
      return;
    }
    void (async () => {
      replace.disabled = true;
      status.classList.remove('vm-danger');
      status.textContent = msg('syncMismatchReplaceWorking');
      const next = await send({ type: 'REPLACE_REMOTE_VAULT', offer: 'waited-out' });
      replace.disabled = false;
      armed = false;

      let failure: string | null = null;
      if (next.type === 'ERROR') failure = errorText(next.code);
      else if (next.error === 'REMOTE_UNFINISHED' || next.error === 'CORRUPT_REMOTE') {
        failure = msg('syncWaitedOutRefused');
      } else if (next.error !== null) failure = syncErrorText(next.error, next.providerId);
      if (failure !== null) {
        refuse(status, failure, deps);
        return;
      }
      // Replaced, or found finished and synced: either way sync works again, and the section that
      // drew this button is out of date — including whether the button should be here at all.
      deps.say(msg('syncWaitedOutReplaced'));
      deps.reopen();
    })();
  });

  return [h('p', { class: 'vm-small vm-muted' }, msg('syncWaitedOutExplain')), replace, status];
}

/**
 * The synced vault's password, and what this profile gives up for it.
 *
 * The count is read rather than described: "this replaces your vault" means nothing to someone who
 * cannot remember whether this profile's vault has three bookmarks in it or three hundred, and the
 * two cases deserve different amounts of hesitation. It is the same number the replace-mode import
 * shows, from the same place.
 *
 * The request is sent from **inside** `onConfirm`, which is the post-Phase-8 rule for anything that
 * can answer "wrong password": the derivation takes a second and a half, and a dialog that closed
 * first would make someone reopen it and retype everything to fix a typo. While it is outstanding
 * the dialog disables its own buttons, so a 600,000-iteration derivation cannot be started twice.
 */
async function askAdoptRemote(from: 'chrome' | 'drive'): Promise<boolean> {
  const password = h('input', { type: 'password', autocomplete: 'current-password' });
  const tree = await send({ type: 'GET_TREE' });
  const local = tree.type === 'ERROR' ? 0 : tree.total;

  let refusal = msg('syncMismatchAdoptNeedsPassword');
  const answer = await openDialog<true>({
    heading: msg('syncMismatchAdoptHeading'),
    body: [
      dialogText('syncMismatchAdoptExplain'),
      // An empty vault is the common case here — a profile that lost its copy and made a new one to
      // find out why sync was refusing it — and it is not a warning at all, so it does not get a
      // warning's styling. "The 0 bookmarks … are erased" is what a stem and a count would have said.
      h(
        'p',
        { class: local === 0 ? 'vm-notice' : 'vm-notice vm-notice--danger' },
        local === 0
          ? msg('syncMismatchAdoptLosesNone')
          : plural('syncMismatchAdoptLoses', local, [String(local)]),
      ),
      ...(local === 0 ? [] : [dialogText('syncMismatchAdoptBackupFirst')]),
      dialogField('syncMismatchAdoptPassword', password),
    ],
    confirmLabel: msg('syncMismatchAdoptConfirm'),
    danger: true,
    focus: password,
    invalidMessage: () => refusal,
    onConfirm: async () => {
      if (password.value === '') {
        refusal = msg('syncMismatchAdoptNeedsPassword');
        return null;
      }
      const response = await send({
        type: 'ADOPT_REMOTE_VAULT',
        password: password.value,
        from,
      });
      if (response.type === 'ERROR') {
        refusal = errorText(response.code);
        return null;
      }
      // The vault is adopted by this point whatever the status says — an error here is the *next*
      // sync's, not the adoption's, and it belongs on the settings screen rather than in a dialog
      // that would look like it refused.
      return true;
    },
  });
  return answer === true;
}

/**
 * Connecting and disconnecting Drive.
 *
 * The scope sentence is not decoration. `drive.file` is the entire reason this feature could be
 * built without an annual security audit (§13.1), and "it can only see what it made" is the thing a
 * person weighing up whether to grant it needs to know — so it is on screen next to the button, not
 * in a privacy policy.
 */
function driveSection(
  drive: DriveStateResponse,
  deps: SettingsDeps,
  signIn: HTMLElement,
): HTMLElement[] {
  const status = h('p', { class: 'vm-small', role: 'status' });
  /**
   * Where the two answers go when a connection is refused because Drive holds another vault.
   *
   * A slot rather than a sentence, because that refusal is the one migration failure that is not a
   * problem to fix: nothing is broken, nothing was changed, and there are two legitimate things to
   * do next. It used to say only that it had not worked — on a screen whose only other control was
   * the button that had just been refused.
   */
  const escape = h('div', { class: 'vm-mismatch' });

  const say = (text: string, danger = false): void => {
    status.classList.toggle('vm-danger', danger);
    status.textContent = text;
  };

  const run = async (
    button: HTMLButtonElement,
    request: 'connect' | { readonly disconnect: true; readonly deleteRemote: boolean },
  ): Promise<void> => {
    button.disabled = true;
    render(escape);

    /*
     * `authorizing` is `to.init()`, whichever way the vault is going — so on a *disconnect* the
     * backend being prepared is Chrome sync and "Asking Google for permission…" names the party
     * being left. That sentence has been on the disconnect path since Drive landed; it is fixed
     * here rather than left because this is the commit that makes the line change at all.
     */
    const phaseText = (phase: Exclude<MigrationProgressBroadcast['phase'], 'done'>): string =>
      phase === 'authorizing' && request !== 'connect'
        ? msg('syncMigratePreparing')
        : msg(MIGRATION_PHASE_KEYS[phase]);

    say(phaseText('authorizing'));

    /*
     * The worker narrates the migration; this listens for the duration of one run and no longer.
     * Uploading an entire vault, reading it back to verify it and switching over take as long as
     * they take, and this line used to say "Asking Google for permission…" through all of it — the
     * one phase that is over in a second was the only one it ever named.
     *
     * `done` is deliberately not rendered: the sentence that replaces it is the outcome, a few
     * lines below, and a "finished" that is then overwritten reads as two different results.
     */
    const stopWatching = onBroadcast((message) => {
      if (message.type !== 'MIGRATION_PROGRESS' || message.phase === 'done') return;
      say(phaseText(message.phase));
    });

    let response;
    try {
      response =
        request === 'connect'
          ? await send({ type: 'CONNECT_DRIVE' })
          : await send({ type: 'DISCONNECT_DRIVE', deleteRemote: request.deleteRemote });
    } finally {
      stopWatching();
    }
    button.disabled = false;

    if (response.type === 'ERROR') {
      sayOutcome(status, deps, errorText(response.code), 'danger');
      return;
    }
    if (!response.ok) {
      // A refused move back to Chrome sync names it, and is offered no answer: the other vault is
      // in Chrome sync, and both answers below act on the Drive folder — this vault's own copy,
      // which the first would connect to again and the second would swap this vault for (§6.6).
      const mismatch = response.reason === 'mismatch';
      const back = mismatch && request !== 'connect';
      const text = back ? msg('syncMigrateFailedMismatchChrome') : migrationFailureText(response);
      sayOutcome(status, deps, text, 'danger');
      if (mismatch && !back) {
        render(escape, ...mismatchChoices({ from: 'drive', keepLocal: takeOverDrive }, deps));
      }
      return;
    }
    deps.say(msg(request === 'connect' ? 'syncDriveConnected' : 'syncDriveDisconnected'));
    deps.reopen();
  };

  if (!drive.configured) return driveSetup();

  if (drive.connected) {
    const disconnect = h(
      'button',
      { type: 'button', class: 'vm-button vm-button--quiet' },
      msg('syncDriveDisconnect'),
    );
    on(disconnect, 'click', () => {
      void (async () => {
        const answer = await askDisconnect();
        if (answer === null) return;
        await run(disconnect, { disconnect: true, deleteRemote: answer.deleteRemote });
      })();
    });

    return [
      h('h4', null, msg('syncDriveHeading')),
      ...(drive.email === null
        ? []
        : [h('p', { class: 'vm-small vm-muted' }, msg('syncDriveAccount', [drive.email]))]),
      signIn,
      h('p', { class: 'vm-small vm-muted' }, msg('syncDriveScope')),
      ...(drive.fileLink === null ? [] : [openInDrive(drive.fileLink)]),
      disconnect,
      status,
      escape,
    ];
  }

  const connect = h('button', { type: 'button', class: 'vm-button' }, msg('syncDriveConnect'));
  on(connect, 'click', () => {
    void (async () => {
      // The permission has to be asked for **here**: `chrome.permissions.request` works only from a
      // page during a user gesture, and a service worker cannot ask at all. The worker refuses the
      // migration rather than failing obscurely if this was skipped.
      if (!(await requestDrivePermissions())) {
        say(msg('syncMigrateFailedAuth'), true);
        return;
      }
      await run(connect, 'connect');
    })();
  });

  return [
    h('h4', null, msg('syncDriveHeading')),
    h('p', { class: 'vm-small vm-muted' }, msg('syncDriveExplain')),
    h('p', { class: 'vm-small vm-muted' }, msg('syncDriveScope')),
    h('p', { class: 'vm-hint vm-small vm-muted' }, msg('syncDriveChromeCopyGone')),
    connect,
    status,
    escape,
  ];
}

/**
 * *Sign in to Google again*: the way back from `AUTH_REQUIRED`, the vault left on Drive (§13.2).
 *
 * Until this existed the connected section offered only *Switch back to Chrome sync*, under a
 * status that said sync needed a sign-in: nothing after the connect ever asked Google
 * interactively, so the only way to sign in was to disconnect and connect again — which a vault too
 * big for Chrome sync is refused.
 *
 * The permission is asked for first and in the click, like the connect's: Chrome grants an optional
 * permission only to a page during a gesture, and it may have been taken back along with Google's
 * grant. The worker's sync afterwards redraws this slot through `SYNC_CHANGED` — taking the button
 * away once sync works — so the outcome is said in the page's live region, and a failure in the
 * line under the button while it is still there.
 */
function signInAgain(deps: SettingsDeps): HTMLElement[] {
  const status = h('p', { class: 'vm-small', role: 'status' });
  const button = h('button', { type: 'button', class: 'vm-button' }, msg('syncDriveSignIn'));
  on(button, 'click', () => {
    void (async () => {
      if (!(await requestDrivePermissions())) {
        refuse(status, msg('syncDriveSignInFailed'), deps);
        return;
      }
      button.disabled = true;
      status.classList.remove('vm-danger');
      status.textContent = msg('syncMigrateAuthorizing');
      const response = await send({ type: 'REAUTHORIZE_DRIVE' });
      button.disabled = false;
      if (response.type === 'ERROR') refuse(status, errorText(response.code), deps);
      else if (!response.ok) {
        const why = response.reason === 'offline' ? 'syncErrorOffline' : 'syncDriveSignInFailed';
        refuse(status, msg(why), deps);
      } else {
        status.textContent = '';
        deps.say(msg('syncDriveSignedIn'));
      }
    })();
  });
  return [button, status];
}

/**
 * "Switch back to Chrome sync" — and the one question that goes with it.
 *
 * The checkbox used to sit on the settings page above the button, permanently, which made it read as
 * a preference: a tick box about a Drive file with no visible connection to anything, offering to
 * delete something at some unstated later time. It is not a preference. It is a parameter of exactly
 * one action, it has no meaning until that action is taken, and the moment to ask is the moment the
 * action is asked for.
 *
 * The default is off, and stays off. Disconnecting is a reversible thing — reconnecting later finds
 * the vault where it was left — and deleting the remote copy is the one part of it that is not, so it
 * is not what happens to somebody who pressed a button and then Enter.
 */
async function askDisconnect(): Promise<{ readonly deleteRemote: boolean } | null> {
  const deleteRemote = h('input', { type: 'checkbox', id: 'vm-drive-delete' });
  const answer = await openDialog<{ deleteRemote: boolean }>({
    heading: msg('syncDriveDisconnect'),
    body: [
      dialogText('syncDriveDisconnectExplain'),
      h(
        'div',
        null,
        h(
          'div',
          { class: 'vm-checkbox' },
          deleteRemote,
          h('label', { for: 'vm-drive-delete' }, msg('syncDriveDeleteRemote')),
        ),
        h('p', { class: 'vm-hint vm-small vm-muted' }, msg('syncDriveDeleteRemoteHint')),
      ),
    ],
    confirmLabel: msg('syncDriveDisconnectConfirm'),
    onConfirm: () => ({ deleteRemote: deleteRemote.checked }),
  });
  return answer;
}

/**
 * What to do about a build with no Google project behind it (RELEASE §5).
 *
 * This is the state every build from a fresh clone starts in, and until now it said only that Drive
 * was unavailable — true, and useless to the one person who can change it. The steps live here
 * rather than only in the docs because the two values that have to be carried to the Google Cloud
 * console are *properties of the running build*: the extension id is this profile's, and reading it
 * off `chrome://extensions` or out of a build script is the step people get wrong.
 *
 * **There is no link to the console, and there cannot be.** INV-3 allows no absolute URL in `dist/`
 * outside `build/url-allowlist.json`, and widening that list so a settings screen can offer a
 * convenience link is the wrong trade — the same call as the About section in onboarding (§12.4).
 * So the console is named and not addressed, and the panel says why rather than leaving it looking
 * like an omission.
 *
 * Nothing here is actionable by a normal user, which is the point: a build from the Store has a
 * client id compiled in, `configured` is true, and this panel never renders. It is a maintainer's
 * screen that happens to live where the maintainer will be standing when they need it.
 */
function driveSetup(): HTMLElement[] {
  const step = (key: string, value?: HTMLElement): HTMLElement =>
    value === undefined ? h('li', null, msg(key)) : h('li', null, msg(key), ' ', value);

  return [
    h('h4', null, msg('syncDriveHeading')),
    h('p', { class: 'vm-notice' }, msg('syncDriveUnavailable')),
    h('p', { class: 'vm-small vm-muted' }, msg('syncDriveSetupIntro')),
    h(
      'ol',
      { class: 'vm-steps' },
      step('syncDriveSetupProject'),
      step('syncDriveSetupScope', copyableValue({ value: DRIVE_SCOPE })),
      step('syncDriveSetupPublish'),
      step('syncDriveSetupClient', copyableValue({ value: chrome.runtime.id })),
      step('syncDriveSetupEnv'),
    ),
    h('p', { class: 'vm-hint vm-small vm-muted' }, msg('syncDriveSetupIdNote')),
    h('p', { class: 'vm-hint vm-small vm-muted' }, msg('syncDriveSetupNoLink')),
  ];
}

/**
 * The Drive file, opened in a tab.
 *
 * The address comes from Drive's own `webViewLink` rather than being built here: INV-3 forbids
 * absolute URLs in the package, and the honest reason is the same one — we do not know where Drive
 * keeps a file, and guessing at a URL shape is how a link rots.
 */
function openInDrive(link: string): HTMLElement {
  return h(
    'button',
    {
      type: 'button',
      class: 'vm-button vm-button--quiet',
      onclick: () => {
        void chrome.tabs.create({ url: link });
      },
    },
    msg('syncDriveOpenFile'),
  );
}

/**
 * The running commentary, one sentence per step. Exhaustive over the broadcast's phases for the
 * same reason as the failure table below: a phase added to `sync/migration.ts` and forgotten here
 * would leave the status line stuck on the previous step rather than failing anywhere visible.
 *
 * `done` is in the type and not in this table — it is the end of the narration, not a line of it.
 */
const MIGRATION_PHASE_KEYS: Record<
  Exclude<MigrationProgressBroadcast['phase'], 'done'>,
  string
> = {
  authorizing: 'syncMigrateAuthorizing',
  uploading: 'syncMigrateUploading',
  verifying: 'syncMigrateVerifying',
  switching: 'syncMigrateSwitching',
  cleaning: 'syncMigrateCleaning',
};

/** Spelled out rather than derived, so a new failure reason breaks the build instead of the UI. */
const MIGRATION_FAILURE_KEYS: Record<
  NonNullable<MigrationResponse['reason']>,
  string
> = {
  locked: 'syncMigrateFailedLocked',
  auth: 'syncMigrateFailedAuth',
  offline: 'syncMigrateFailedOffline',
  'too-large': 'syncMigrateFailedTooLarge',
  mismatch: 'syncMigrateFailedMismatch',
  unfinished: 'syncMigrateFailedUnfinished',
  unreadable: 'syncMigrateFailedUnreadable',
  verify: 'syncMigrateFailedVerify',
  unknown: 'syncMigrateFailedUnknown',
};

export function migrationFailureText(response: MigrationResponse): string {
  const why = failureSentence(response);
  // A vault found in the target is merged in before the upload, and stays when what follows fails:
  // the list has grown, and the text has to say why rather than leave it unexplained.
  return response.merged === true ? `${why} ${msg('syncMigrateFailedMerged')}` : why;
}

function failureSentence(response: MigrationResponse): string {
  const reason = response.reason ?? 'unknown';
  if (reason !== 'too-large') return msg(MIGRATION_FAILURE_KEYS[reason]);
  // Named rather than read back out of the table above: `plural()` takes a family base, and a base
  // reached through a lookup is one `scripts/verify-strings.mjs` cannot see and so cannot check.
  const items = response.items ?? 0;
  const counts = [String(items), String(response.fits ?? 0)];
  // The count of a vault joined with the one in Chrome sync is not the count on this screen, and a
  // sentence claiming it was would read as a miscount.
  return response.joined === true
    ? plural('syncMigrateFailedTooLargeJoined', items, counts)
    : plural('syncMigrateFailedTooLarge', items, counts);
}

/**
 * Say how something ended beside the button that asked for it or, when that has left the page before
 * the answer came, in the page's live region: a lock takes the whole screen (ARCHITECTURE §7.4).
 */
function sayOutcome(
  line: HTMLElement,
  deps: SettingsDeps,
  text: string,
  kind: 'info' | 'danger' = 'info',
): void {
  line.classList.toggle('vm-danger', kind === 'danger');
  line.textContent = text;
  if (!line.isConnected) deps.say(text, kind);
}

function section(headingKey: string, children: HTMLElement[], extraClass?: string): HTMLElement {
  return h(
    'section',
    { class: `vm-settings-section${extraClass === undefined ? '' : ` ${extraClass}`}` },
    h('h3', null, msg(headingKey)),
    ...children,
  );
}

/* ------------------------------------------------------------------ preferences */

/** Spelled out rather than derived, so a new theme value breaks the build instead of the UI. */
const THEME_LABEL_KEYS: Record<VaultSettings['theme'], string> = {
  system: 'themeSystem',
  light: 'themeLight',
  dark: 'themeDark',
};

function appearance(deps: SettingsDeps): HTMLElement {
  const select = h(
    'select',
    {
      onchange: (event: Event) => {
        void deps.patch({
          theme: (event.currentTarget as HTMLSelectElement).value as VaultSettings['theme'],
        });
      },
    },
    ...(Object.entries(THEME_LABEL_KEYS) as [VaultSettings['theme'], string][]).map(
      ([theme, key]) =>
        h('option', { value: theme, selected: theme === deps.settings.theme }, msg(key)),
    ),
  );
  return dialogField('settingsTheme', select);
}

/* ------------------------------------------------------------------ toolbar appearance */

/**
 * Which picture and tooltip the toolbar button wears (PLAN §9 Phase 14, ARCHITECTURE §16).
 *
 * **Here rather than in the popup**, and that is the line the 2026-08-17 pass drew when it moved
 * *Opening and saving* out of a 422-pixel column: this is decided once, it wants four pictures side
 * by side, and it is not a thing anybody changes in the moment.
 *
 * **The screen has to say "toolbar" and mean it.** The extension's name, its id and its Store
 * listing do not change and cannot — `manifest.name` is fixed at build time — and somebody who
 * reads "toolbar appearance" as "rename it" and acts on that belief is worse off than somebody who
 * never found the setting. That used to be a paragraph of small print (`settingsToolbarUnchanged`),
 * dropped 2026-08-21 because the section heading, the field's label and its hint had all come to
 * say the same thing in fewer words: *what you see on the toolbar when you hover over the button*.
 * The obligation did not go with it. Whatever is added here says which surface it changes.
 */
function toolbar(deps: SettingsDeps): HTMLElement[] {
  const title = h('input', {
    type: 'text',
    id: 'vm-set-toolbar-title',
    value: deps.settings.toolbarTitle,
    maxlength: String(TOOLBAR_TITLE_MAX),
    // The shipped tooltip, shown the way a placeholder shows a default: an empty field is not an
    // empty tooltip, it is this one.
    placeholder: msg('actionTitle'),
    // On `change`, not on `input`: every keystroke would be a `storage.local` write and a
    // `chrome.action.setTitle` call, and the button would flicker through every prefix of the word
    // being typed.
    onchange: (event: Event) => {
      const field = event.currentTarget as HTMLInputElement;
      void (async () => {
        await deps.patch({ toolbarTitle: field.value });
        // Read back what was stored rather than leaving what was typed: the worker collapses
        // whitespace and caps the length, and a field still showing three spaces after they were
        // dropped is a field disagreeing with the tooltip it just set.
        field.value = normalizeToolbarTitle(field.value);
      })();
    },
  });

  return [
    h(
      'div',
      { class: 'vm-icon-choices', role: 'radiogroup', 'aria-label': msg('settingsToolbarIcon') },
      ...TOOLBAR_ICONS.map((id) => iconChoice(deps, id)),
    ),
    dialogField('settingsToolbarTitle', title, msg('settingsToolbarTitleHint')),
  ];
}

/**
 * One icon, as a radio nobody can see wrapped around a picture everybody can.
 *
 * A real `<input type="radio">` rather than a grid of buttons with `aria-checked`: arrow-key
 * navigation, the roving tab stop and the group semantics all come free and correctly, and this is
 * a set of mutually exclusive choices, which is the control radios exist for.
 *
 * The picture is `aria-hidden` and the name beside it is the label. An `alt` on the image would
 * make every choice announce itself twice, and "a folder" is not a better description of the option
 * than the word already under it.
 */
function iconChoice(deps: SettingsDeps, id: ToolbarIconId): HTMLElement {
  const input = h('input', {
    type: 'radio',
    name: 'vm-toolbar-icon',
    id: `vm-toolbar-icon-${id}`,
    value: id,
    checked: id === deps.settings.toolbarIcon,
    onchange: (event: Event) => {
      const radio = event.currentTarget as HTMLInputElement;
      if (!radio.checked) return;
      void deps.patch({ toolbarIcon: id });
    },
  });
  // 32, not 16: the small drawings drop their interior detail (`scripts/gen-brand-assets.mjs`), and
  // choosing between four pictures is not the moment to be shown the least of each of them.
  const preview = h('img', {
    class: 'vm-icon-choice-image',
    src: chrome.runtime.getURL(toolbarIconPaths(id)[32] ?? ''),
    width: '32',
    height: '32',
    'aria-hidden': 'true',
  });
  return h(
    'div',
    { class: 'vm-icon-choice' },
    input,
    h('label', { for: `vm-toolbar-icon-${id}` }, preview, h('span', null, msg(TOOLBAR_ICON_LABEL_KEYS[id]))),
  );
}

function locking(deps: SettingsDeps): HTMLElement[] {
  const idle = h(
    'select',
    {
      onchange: (event: Event) => {
        void deps.patch({
          idleTimeoutMinutes: Number((event.currentTarget as HTMLSelectElement).value),
        });
      },
    },
    ...IDLE_TIMEOUT_CHOICES.map((minutes) =>
      h(
        'option',
        { value: String(minutes), selected: minutes === deps.settings.idleTimeoutMinutes },
        minutes === IDLE_TIMEOUT_NEVER
          ? msg('settingsIdleNever')
          : plural('settingsIdleMinutes', minutes, [String(minutes)]),
      ),
    ),
  );
  return [
    dialogField('settingsIdleTimeout', idle),
    toggle('vm-set-blur', 'settingsLockOnBlur', 'settingsLockOnBlurHint', deps.settings.lockOnBrowserBlur, (checked) =>
      deps.patch({ lockOnBrowserBlur: checked }),
    ),
    // PLAN §9 lists "require password after restart" among the security settings. It is not a
    // setting and cannot be one: the unlocked key lives in `chrome.storage.session`, which is
    // memory-backed and emptied when Chrome exits (D14), so the vault locks on restart whatever
    // anyone would have ticked. A toggle that could only ever be on and could never be turned off
    // is a lie about how much control the user has, so this states the fact instead.
    h(
      'div',
      { class: 'vm-settings-note' },
      h('p', null, msg('settingsRestartLock')),
      h('p', { class: 'vm-hint vm-small vm-muted' }, msg('settingsRestartLockHint')),
    ),
  ];
}

function browsing(deps: SettingsDeps): HTMLElement[] {
  return [
    toggle(
      'vm-set-reuse',
      'settingsReuseWindow',
      'settingsReuseWindowHint',
      deps.settings.reuseIncognitoWindow,
      (checked) => deps.patch({ reuseIncognitoWindow: checked }),
    ),
    toggle(
      'vm-set-strip',
      'settingsStripTracking',
      'settingsStripTrackingHint',
      deps.settings.stripTrackingParams,
      async (checked) => {
        if (!(await deps.patch({ stripTrackingParams: checked }))) return false;
        // Only on the way on: switching it off cannot put back parameters that are already gone,
        // so there is nothing to offer.
        if (checked) await offerCleanup(deps);
        return true;
      },
    ),
    // Where the one-time offer in the popup ends up living, and the only way back once it has been
    // answered (§14.4). It has no effect while Drive is connected — the heavy tier captures either
    // way — which is what the hint says rather than what a disabled control would imply.
    toggle(
      'vm-set-thumbs',
      'settingsLocalThumbnails',
      'settingsLocalThumbnailsHint',
      deps.settings.localThumbnails,
      (checked) => deps.patch({ localThumbnails: checked, thumbnailsOffered: true }),
    ),
  ];
}

/**
 * Wire `ui/tracking.ts` to its two messages.
 *
 * The result is announced through the page's live region rather than inside this screen, because
 * the clean-up outlives it: it rewrites addresses across the whole vault, the list behind is what
 * shows it, and a confirmation that disappears with the screen is one nobody reads.
 */
async function offerCleanup(deps: SettingsDeps): Promise<void> {
  await offerTrackingCleanup({
    count: async () => {
      const response = await send({ type: 'COUNT_TRACKING_PARAMS' });
      // Nothing has changed if the count failed, and the offer comes back the next time the
      // setting is switched on. Not worth a dialog.
      return response.type === 'ERROR' ? 0 : response.count;
    },
    strip: async () => {
      const response = await send({ type: 'STRIP_TRACKING_PARAMS' });
      if (response.type === 'ERROR') {
        deps.say(errorText(response.code));
        return 0;
      }
      return response.count;
    },
    say: deps.say,
  });
}

/**
 * A switch, and the guarantee that it shows what actually happened.
 *
 * A checkbox flips itself the moment it is clicked, which reads as a setting that has been changed —
 * and two of the ones here are gated on an optional permission the user can refuse, while all of
 * them are stored by a message that can fail. Both left the box on and the setting off: the tick was
 * a claim about state that nothing had established.
 *
 * So the handler answers whether it stuck, and `false` puts the box back. The box is also
 * disabled while the answer is outstanding — `history` opens a browser-level prompt, and clicking
 * three more times behind it asks three more times.
 */
function toggle(
  id: string,
  labelKey: string,
  hintKey: string,
  checked: boolean,
  onChange: (checked: boolean) => Promise<boolean>,
): HTMLElement {
  const input = h('input', {
    type: 'checkbox',
    id,
    checked,
    onchange: (event: Event) => {
      const box = event.currentTarget as HTMLInputElement;
      const wanted = box.checked;
      void (async () => {
        box.disabled = true;
        let stored;
        try {
          stored = await onChange(wanted);
        } finally {
          box.disabled = false;
        }
        if (!stored) box.checked = !wanted;
      })();
    },
  });
  return h(
    'div',
    null,
    h('div', { class: 'vm-checkbox' }, input, h('label', { for: id }, msg(labelKey))),
    h('p', { class: 'vm-hint vm-small vm-muted' }, msg(hintKey)),
  );
}

/* ------------------------------------------------------------------ master password */

function changePassword(deps: SettingsDeps): HTMLElement {
  const current = h('input', { type: 'password', autocomplete: 'current-password' });
  const next = h('input', { type: 'password', autocomplete: 'new-password' });
  const confirm = h('input', { type: 'password', autocomplete: 'new-password' });
  const meter = h(
    'div',
    // No score, rather than the worst one, until there is a password to give one to.
    { class: 'vm-meter', 'data-score': '', 'aria-hidden': 'true' },
    ...Array.from({ length: 5 }, () => h('span')),
  );
  const status = h('p', { class: 'vm-small', role: 'status' });
  const submit = h('button', { class: 'vm-button', type: 'button' }, msg('settingsChangePassword'));

  let latest = 0;
  on(next, 'input', () => {
    const token = ++latest;
    const typed = next.value;
    if (typed === '') {
      meter.setAttribute('data-score', '');
      return;
    }
    void estimateStrength(typed).then((estimate) => {
      if (token === latest) meter.setAttribute('data-score', String(estimate.score));
    });
  });

  on(submit, 'click', () => {
    void (async () => {
      status.textContent = '';
      status.classList.remove('vm-danger', 'vm-ok');
      if (passwordLength(next.value) < MIN_PASSWORD_LENGTH) {
        status.classList.add('vm-danger');
        status.textContent = errorText('PASSWORD_TOO_SHORT');
        return;
      }
      if (next.value !== confirm.value) {
        status.classList.add('vm-danger');
        status.textContent = msg('createPasswordsDiffer');
        return;
      }

      submit.disabled = true;
      const response = await send({
        type: 'CHANGE_PASSWORD',
        currentPassword: current.value,
        newPassword: next.value,
      });
      submit.disabled = false;

      if (response.type === 'ERROR') {
        sayOutcome(status, deps, errorText(response.code), 'danger');
        return;
      }
      current.value = '';
      next.value = '';
      confirm.value = '';
      meter.setAttribute('data-score', '');
      status.classList.add('vm-ok');
      sayOutcome(status, deps, msg('settingsPasswordChanged'));
    })();
  });

  return h(
    'div',
    { class: 'vm-password-form' },
    dialogField('settingsCurrentPassword', current),
    dialogField('settingsNewPassword', next),
    meter,
    dialogField('settingsConfirmPassword', confirm),
    submit,
    status,
  );
}

/* ------------------------------------------------------------------ destroying it */

function destroyVault(deps: SettingsDeps): HTMLElement {
  const phrase = msg('settingsDestroyPhrase');
  const typed = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false' });
  const status = h('p', { class: 'vm-small', role: 'status' });
  // Ticked. "Destroy my vault" that erased the local copy and left the encrypted one in the sync
  // area was not a smaller version of the promise — the profile came back offering to adopt the
  // vault it had just destroyed, and a replacement made with the same password could never open
  // those bytes (a new vault is a new DEK), so the two deadlocked with no way out. Anyone who does
  // want the copy left for another computer unticks it and reads what that means.
  const alsoRemote = h('input', { type: 'checkbox', id: 'vm-destroy-remote', checked: true });
  const button = h(
    'button',
    { class: 'vm-button vm-button--danger', type: 'button', disabled: true },
    msg('settingsDestroyButton'),
  );

  /** Set once the user has been asked a second time. The second press is the one that erases. */
  let armed = false;

  on(typed, 'input', () => {
    button.disabled = !matchesPhrase(typed.value, phrase);
    if (button.disabled && armed) {
      armed = false;
      status.textContent = '';
    }
  });

  on(button, 'click', () => {
    if (!armed) {
      armed = true;
      status.classList.add('vm-danger');
      status.textContent = msg('settingsDestroyConfirm');
      return;
    }
    void (async () => {
      button.disabled = true;
      status.textContent = '';
      const response = await send({ type: 'DESTROY_VAULT', deleteRemote: alsoRemote.checked });
      // Locked before the destroy could start, which leaves everything as it was, the synced copy
      // included — and the lock that refused it repaints this screen away, before this answer or
      // just after it. So it is said where the outcomes are, and says that nothing happened: the
      // page's own "the vault is locked" reads like the end of a destroy that went through.
      if (response.type === 'ERROR' && response.code === 'VAULT_LOCKED') {
        deps.say(msg('settingsDestroyLocked'), 'danger');
        return;
      }
      if (response.type === 'ERROR') {
        status.textContent = errorText(response.code);
        button.disabled = false;
        return;
      }
      // Three different sentences, because they describe three different states of the world and a
      // single "your vault has been destroyed" would be a half-truth in two of them.
      //
      // Said on the page's live region rather than in `status`, which none of the three ever reached:
      // the destroy ends with a `SESSION_LOCKED`, the manager has repainted over this screen before
      // the answer arrives, and `onDestroyed` repaints it again. The one that asks for something to
      // be done stays up, the way a refusal does; the other two are confirmations.
      if (response.remoteRemoved === false) {
        deps.say(msg('settingsDestroyedRemoteFailed'), 'danger');
      } else {
        deps.say(
          msg(
            response.remoteRemoved === null ? 'settingsDestroyedRemoteKept' : 'settingsDestroyed',
          ),
        );
      }
      deps.onDestroyed();
    })();
  });

  const box = h('div', { class: 'vm-danger-zone' });
  render(
    box,
    h('p', { class: 'vm-notice vm-notice--danger' }, msg('settingsDestroyWarning')),
    dialogField('settingsDestroyLabel', typed, msg('settingsDestroyHint', [phrase])),
    h(
      'div',
      null,
      h(
        'div',
        { class: 'vm-checkbox' },
        alsoRemote,
        h('label', { for: 'vm-destroy-remote' }, msg('settingsDestroyRemote')),
      ),
      h('p', { class: 'vm-hint vm-small vm-muted' }, msg('settingsDestroyRemoteHint')),
    ),
    button,
    status,
  );
  return box;
}
