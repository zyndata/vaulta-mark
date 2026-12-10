/**
 * @vitest-environment jsdom
 *
 * Each document says which language it is in (ARCHITECTURE §18.6).
 *
 * Both HTML files ship `lang="en"`, and Chrome leaves it alone, so a Polish browser used to get the
 * Polish catalogue under a root that said English — and a screen reader reading it with English
 * rules. axe cannot see that (it asks only whether a `lang` is there), so this asks the entry
 * scripts directly, in the languages where the answer is not the browser's own: a regional tag, and
 * browsers Chrome renders our English for.
 *
 * The root starts with no `lang` at all, so an `en` below is one the script wrote.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { installChromeMock, uninstallChromeMock } from '../../mocks/chrome.js';

const ENTRIES = {
  popup: {
    body: '<header><div id="vm-header-action"></div></header><main id="vm-root"></main>',
    load: () => import('../../../src/popup/popup.js'),
  },
  manager: {
    body: '<div id="vm-root"></div><div id="vm-status"></div>',
    load: () => import('../../../src/manager/manager.js'),
  },
} as const;

/** Let the entry's first request be answered, so nothing is left running into the next case. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(async () => {
  await settle();
  document.body.replaceChildren();
  document.documentElement.removeAttribute('lang');
  uninstallChromeMock();
});

describe.each(Object.keys(ENTRIES) as (keyof typeof ENTRIES)[])('the %s document', (entry) => {
  it.each([
    ['pl', 'pl'],
    ['pl-PL', 'pl'],
    ['en-US', 'en'],
    // Chrome renders our English for these, so English is what the document is in.
    ['de', 'en'],
    ['ru', 'en'],
  ])('in a %s browser declares %s', async (uiLanguage, expected) => {
    const mock = installChromeMock({ uiLanguage });
    // Something to hold the focus beacon's port, as the worker does. Unheld, the page keeps
    // reconnecting on a timer that outlives this case and its mock.
    mock.chrome.runtime.onConnect.addListener(() => undefined);
    vi.resetModules();
    document.documentElement.removeAttribute('lang');
    document.body.innerHTML = ENTRIES[entry].body;

    await ENTRIES[entry].load();

    // Before the worker has answered anything: the first paint is already in the right language.
    expect(document.documentElement.lang).toBe(expected);
  });
});
