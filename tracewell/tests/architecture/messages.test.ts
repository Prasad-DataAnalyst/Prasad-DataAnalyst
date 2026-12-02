/**
 * The interface's messages (UI-09, SAD decision D-29): every message the code passes to t() or
 * msg() is in the message format and in the translators' template, every menu and command name is
 * marked for translation, and every translation keeps the placeholders of its English.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TEMPLATE, extractMessages, templateText } from '../../scripts/i18n-messages.mjs';
import { LOCALES, messageProblem, placeholdersOf } from '../../src/ui-shell/i18n';
import { MENUS } from '../../src/ui-shell/MenuBar';
import { defaultCommands } from '../../src/ui-views/commands';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const messages = extractMessages(ROOT);

describe('the interface messages', () => {
  it('are found in the code, each in the message format', () => {
    expect(messages.size).toBeGreaterThan(150);
    const bad = [...messages.keys()].flatMap((m) => {
      const problem = messageProblem(m);
      return problem === null ? [] : [problem];
    });
    expect(bad).toEqual([]);
  });

  it('are all in the translators’ template, which lists nothing else (npm run i18n:template)', () => {
    expect(readFileSync(`${ROOT}${TEMPLATE}`, 'utf8')).toBe(templateText(messages));
  });

  it('include every menu and command name, translated where the menus and the palette show them', () => {
    const names = [...MENUS.map((m) => m.label), ...defaultCommands().map((c) => c.label)];
    expect(names.filter((n) => !messages.has(n))).toEqual([]);
  });

  it('keep, in each translation, the placeholders of their English, for messages the code still has', () => {
    for (const locale of LOCALES) {
      for (const [english, translated] of Object.entries(locale.messages ?? {})) {
        expect(messages.has(english), `${locale.id}: "${english}" is no longer in the code`).toBe(true);
        // An empty translation shows the English, as the template has it.
        if (translated === '') continue;
        expect(messageProblem(translated), `${locale.id}: "${translated}"`).toBeNull();
        expect(placeholdersOf(translated), `${locale.id}: "${english}"`).toEqual(placeholdersOf(english));
      }
    }
  });
});
