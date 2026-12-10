/**
 * The sentence the duplicates screen states its matching rule in, against the rule itself
 * (ARCHITECTURE §3.5.1).
 *
 * The screen shows it whether or not there are groups, so it is the one place a person learns why
 * two bookmarks were or were not put side by side. It said "the part after #" is ignored, which was
 * true until a route (`#/…`, `#!…`) became part of a page: two screens of one web app are now never
 * grouped, and a sentence promising they would be is wrong in a way no rendering test sees. So the
 * copy is read in every shipped locale and held to what `duplicateKey` does.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { duplicateKey } from '../../../src/vault/duplicates.js';

const LOCALES = ['en', 'pl'] as const;

function rule(locale: (typeof LOCALES)[number]): string {
  const messages = JSON.parse(
    readFileSync(resolve(`public/_locales/${locale}/messages.json`), 'utf8'),
  ) as Record<string, { message: string } | undefined>;
  return messages['dupesRule']?.message ?? '';
}

describe('the duplicates screen’s rule', () => {
  it('cannot say the whole part after # is ignored, because a route is not', () => {
    expect(duplicateKey('https://app.example.com/#/inbox')).not.toBe(
      duplicateKey('https://app.example.com/#/settings'),
    );
    expect(rule('en')).not.toMatch(/part after #/u);
    expect(rule('pl')).not.toMatch(/część po #/u);
  });

  it.each(LOCALES)('names, in %s, an anchor the screen really does ignore', (locale) => {
    const example = /#\w+/u.exec(rule(locale))?.[0];
    expect(example).toBeDefined();
    expect(duplicateKey(`https://example.com/guide${example ?? ''}`)).toBe(
      duplicateKey('https://example.com/guide'),
    );
  });
});
