/**
 * The offer to undo a replace, pressed after the undo it offers is gone (ARCHITECTURE §11.1).
 *
 * The screen asks again on every `VAULT_CHANGED` and when the offer's time is up
 * (`io-undo-live.test.ts`), but an offer can still be pressed after its undo is gone: a copy from
 * Chrome that adds nothing gives the undo up with no `VAULT_CHANGED` to repaint on, and a press can
 * race the repaint. The worker answers such a press with `VAULT_STATE`
 * (`test/unit/background/io.test.ts` proves that over the real router); this is the page's half. It
 * used to put `errorText` on whatever came back — which, when the worker still answered
 * `CORRUPT_VAULT`, was "The vault data on this device is damaged. Restore a backup to recover it."
 * — and left the offer up to be pressed again.
 *
 * The worker is stood in for by a listener, so the offer and the answer can be exactly what each
 * case needs.
 */

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { onRequest, type Response, type RollbackResponse } from '../../../src/shared/messages.js';
import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';

const HOUR = 60 * 60 * 1000;

/** What `GET_ROLLBACK` answers. */
let offer: RollbackResponse;
/** What `ROLLBACK_IMPORT` answers. */
let undo: Response;
let undoAsked: number;
/** Everything the screen announced, as `say` received it. */
let said: { text: string; kind: string | undefined }[];
let reloaded: number;

const OFFERED: RollbackResponse = {
  type: 'ROLLBACK',
  available: true,
  createdAt: Date.now() - HOUR,
  expiresAt: Date.now() + 23 * HOUR,
};
const GONE: RollbackResponse = {
  type: 'ROLLBACK',
  available: false,
  createdAt: null,
  expiresAt: null,
};

/** jsdom's `<dialog>` is inert. Enough of one to open it and close it — see `dialog.test.ts`. */
function shimDialog(): void {
  const proto = window.HTMLDialogElement.prototype as unknown as {
    showModal: () => void;
    close: () => void;
  };
  proto.showModal = function showModal(this: HTMLDialogElement): void {
    this.open = true;
  };
  proto.close = function close(this: HTMLDialogElement): void {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
}

beforeEach(() => {
  installChromeMock();
  shimDialog();
  document.body.replaceChildren();
  offer = OFFERED;
  undo = { type: 'COUNT', count: 3 };
  undoAsked = 0;
  said = [];
  reloaded = 0;

  onRequest(async (request) => {
    await Promise.resolve();
    switch (request.type) {
      case 'GET_ROLLBACK':
        return offer;
      case 'ROLLBACK_IMPORT':
        undoAsked += 1;
        return undo;
      case 'NATIVE_TREE':
        return { type: 'NATIVE_TREE_STATE', granted: false, nodes: [] };
      default:
        return { type: 'ERROR', code: 'UNKNOWN' };
    }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  uninstallChromeMock();
});

/** The screen, once the offer has painted. */
async function screen(): Promise<HTMLElement> {
  const { ioScreen } = await import('../../../src/manager/io.js');
  const root = ioScreen({
    say: (text, kind) => said.push({ text, kind }),
    onBack: () => undefined,
    onVaultChanged: () => {
      reloaded += 1;
    },
    onConflicts: () => undefined,
  });
  document.body.append(root);
  await vi.waitFor(() => {
    expect(undoButton(root)).toBeDefined();
  });
  return root;
}

function undoButton(root: HTMLElement): HTMLButtonElement | undefined {
  return [...root.querySelectorAll('button')].find(
    (button) => button.textContent === 'ioUndoButton',
  );
}

/** Press *Undo the import*, confirm, and wait for what the screen says. */
async function pressUndo(root: HTMLElement): Promise<void> {
  undoButton(root)?.click();
  await vi.waitFor(() => {
    expect(document.querySelector('dialog')?.open).toBe(true);
  });
  document.querySelector('dialog form')?.dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => {
    expect(said).not.toHaveLength(0);
  });
}

describe('an undo pressed after it is gone', () => {
  it('says the import can no longer be undone, and takes the offer down', async () => {
    const root = await screen();
    // Another tab merges a backup: the undo this screen still offers is given up.
    offer = GONE;
    undo = { type: 'ERROR', code: 'VAULT_STATE' };

    await pressUndo(root);

    expect(undoAsked).toBe(1);
    expect(said).toEqual([{ text: 'ioUndoGone', kind: 'danger' }]);
    await vi.waitFor(() => {
      expect(undoButton(root)).toBeUndefined();
    });
    // Nothing changed, so nothing is reloaded.
    expect(reloaded).toBe(0);
  });

  it('keeps an offer that is still there when the undo fails for another reason', async () => {
    // A failed write leaves the undo available (`restoreRollback`), so the way back stays on screen.
    const root = await screen();
    undo = { type: 'ERROR', code: 'UNKNOWN' };

    await pressUndo(root);

    expect(said).toEqual([{ text: 'errorUnknown', kind: 'danger' }]);
    expect(undoButton(root)).toBeDefined();
  });
});

describe('an undo pressed while it is there', () => {
  it('restores, reloads and takes the spent offer down', async () => {
    const root = await screen();
    undo = { type: 'COUNT', count: 3 };
    offer = GONE;

    await pressUndo(root);

    expect(said).toEqual([{ text: 'ioUndoDone', kind: undefined }]);
    expect(reloaded).toBe(1);
    expect(undoButton(root)).toBeUndefined();
  });
});
