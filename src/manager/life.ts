/**
 * How long the manager lasts: until the vault is locked (ARCHITECTURE §7.4).
 *
 * A locked page has nothing on it and may stay open for hours, and whatever could still call the
 * manager back kept everything it had read in memory with it. So what outlives the call that set it
 * up — a listener outside the manager's own elements, a timer, a request — is set up here, and
 * {@link end} ends all of it at once. ESLint keeps the rest of `src/manager/` from going round this,
 * so a screen added later does not have to think of the lock.
 *
 * Module state, like the one view token in `state.ts`: there is one manager to a page. It has not
 * ended until a manager has been taken down, so a screen used without one — the history panel in
 * onboarding — works as usual.
 */

import {
  onBroadcast as listen,
  send as ask,
  type Broadcast,
  type ErrorResponse,
  type Request,
  type Response,
  type ResponseFor,
} from '../shared/messages.js';
import { h, render, unlisten } from '../ui/dom.js';

/** How long a confirmation sits in the live region before it clears itself. */
const STATUS_MS = 6_000;

let over = false;

/** How to undo each thing set up and still standing. */
const standing = new Set<() => void>();

/** Everything that has left the page and is not garbage yet, and what finds out that it has left. */
const gone = new Set<WeakRef<Node>>();
const collected = new FinalizationRegistry<WeakRef<Node>>((ref) => gone.delete(ref));
let leaving: MutationObserver | null = null;

/** A manager is being mounted. One left over from before it ends. */
export function begin(): void {
  end();
  over = false;
  leaving = new MutationObserver(note);
  leaving.observe(document.body, { childList: true, subtree: true });
}

/**
 * The vault is locked: nothing set up here happens from now on, and nothing the manager drew is left,
 * what left the page long before included.
 *
 * Chrome holds on to the element that was clicked, right-clicked or dragged last until there is a
 * next one, and with it all that it was part of, the listeners on that, and what those were written
 * over. A page cannot ask which element it is, so every one that is still there is taken apart.
 */
export function end(): void {
  over = true;
  note(leaving?.takeRecords() ?? []);
  leaving?.disconnect();
  for (const ref of gone) takeApart(ref.deref());
  gone.clear();

  const undos = [...standing];
  standing.clear();
  for (const undo of undos) undo();
}

function note(records: readonly MutationRecord[]): void {
  for (const { removedNodes } of records) {
    for (const node of removedNodes) {
      // Put back by the same repaint, as the sort control is by each one.
      if (node.isConnected) continue;
      const ref = new WeakRef(node);
      gone.add(ref);
      collected.register(node, ref);
    }
  }
}

/** Leave no text in a node or under it, no attribute or listener, nothing typed, and nothing joined. */
function takeApart(node: Node | undefined): void {
  if (node instanceof CharacterData) node.data = '';
  if (!(node instanceof Element)) return;
  unlisten(node);
  for (const child of [...node.childNodes]) takeApart(child);
  node.replaceChildren();
  if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) node.value = '';
  for (const name of node.getAttributeNames()) node.removeAttribute(name);
}

/** Whether the manager has ended. */
export function ended(): boolean {
  return over;
}

/**
 * Have `undo` called when the manager ends — at once, if it has. Answers with how to call it off,
 * for what is done with before that.
 */
export function onEnd(undo: () => void): () => void {
  if (over) undo();
  else standing.add(undo);
  return () => {
    standing.delete(undo);
  };
}

/** {@link listen}, until the manager ends or the function this answers with is called. */
export function onBroadcast(handler: (message: Broadcast) => void): () => void {
  const stop = listen(handler);
  const done = onEnd(stop);
  return () => {
    done();
    stop();
  };
}

/** Listen on the document, until the manager ends. */
export function onDocument<K extends keyof DocumentEventMap>(
  type: K,
  handler: (event: DocumentEventMap[K]) => void,
): void {
  document.addEventListener(type, handler);
  onEnd(() => {
    document.removeEventListener(type, handler);
  });
}

/** `setTimeout`, unless the manager ends first. Answers with how to cancel it. */
export function after(ms: number, run: () => void): () => void {
  const timer = setTimeout(() => {
    done();
    run();
  }, ms);
  const cancel = (): void => {
    clearTimeout(timer);
  };
  const done = onEnd(cancel);
  return () => {
    done();
    cancel();
  };
}

const LOCKED: ErrorResponse = { type: 'ERROR', code: 'VAULT_LOCKED' };

/** The answers that are part of the vault. Any other says what became of something. */
const PART_OF_THE_VAULT: ReadonlySet<Response['type']> = new Set<Response['type']>([
  'TREE',
  'VIEW',
  'ITEM',
  'ITEMS',
  'THUMB',
  'ICON',
  'DUPLICATES',
  'CONFLICTS',
  'HISTORY_PRESENCE',
  'HISTORY_PREVIEW',
]);

/**
 * Ask the worker, while there is a manager to ask for.
 *
 * Afterwards the answer is the one the worker would give, and it is not asked. An answer already on
 * its way is turned away if it is part of the vault; what became of a change still comes through,
 * because the person who made it is owed the sentence (`liveRegion`).
 */
export async function send<R extends Request>(request: R): Promise<ResponseFor<R>> {
  const response = over ? LOCKED : await ask(request);
  return over && PART_OF_THE_VAULT.has(response.type) ? LOCKED : response;
}

/**
 * The page's live region: what just happened, or what just failed.
 *
 * It lives outside every pane on purpose. A confirmation shown inside the detail pane is written
 * to an element that the reload triggered by the very action being confirmed has already
 * replaced — so it never appears. This one survives, because nothing else rebuilds it.
 *
 * A confirmation clears itself; an error does not. "Renamed on 12 bookmarks" is worth a moment
 * and then noise, while "that change was refused" should still be there when the user looks up
 * from the thing that failed.
 *
 * It outlives the manager too: what became of a destroy is said over a page that is already locked.
 * So its timer is its own — a function made here holds the element and nothing of the manager's —
 * and **what is said never names anything of the vault**: no title, no address, no tag. A lock
 * leaves it standing.
 */
export function liveRegion(status: HTMLElement): (text: string, kind?: 'info' | 'danger') => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (text, kind = 'info') => {
    clearTimeout(timer);
    render(
      status,
      h(
        'p',
        {
          class: `vm-notice${kind === 'danger' ? ' vm-notice--danger' : ''}`,
          role: kind === 'danger' ? 'alert' : 'status',
        },
        text,
      ),
    );
    if (kind === 'danger') return;
    timer = setTimeout(() => {
      render(status);
    }, STATUS_MS);
  };
}
