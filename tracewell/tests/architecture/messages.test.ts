/**
 * The interface's messages (UI-09, SAD decision D-29): every message the code passes to t() or
 * msg(), every message the engines write with tx, every text of a built-in rule pack, every
 * quantity's name, every name and note of the methane technology library and every name of a gas
 * component, is in the message format and in the translators' template, every menu and command name
 * is marked for translation, and every translation keeps the placeholders of its English.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TEMPLATE, extractEngineMessages, extractMessages, templateText } from '../../scripts/i18n-messages.mjs';
import { BUILTIN_RELEASES, ruleText } from '../../src/rules';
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

  it('include the engines’ messages, written with tx in either engine, and not those of their tests', () => {
    const engines = extractEngineMessages(ROOT);
    expect(engines.size).toBeGreaterThan(500);
    // A refusal both engines write, numbered alike: "{}" in the native engine, "${…}" in the other.
    expect(engines.get('"{0}" is not a valid {1} value for {2}.')).toEqual(
      expect.arrayContaining(['src/engine/decisions.ts', 'crates/tracewell-engine/src/engine.rs']),
    );
    // A message held in a constant, and one with literal braces written {{ }} in Rust.
    expect(engines.has('Get the rule-pack file again from its publisher, made with the Tracewell signing tool.')).toBe(
      true,
    );
    expect([...engines.keys()].filter((m) => m === '' || m.startsWith('Write {a}'))).toEqual([]);
    for (const m of engines.keys()) expect(messages.has(m), m).toBe(true);
  });

  it('include the built-in rules’ texts, each message numbered as the engines number it', () => {
    const vars = { column: 'c', count: 2, unit: 'm', detail: 'd', min: 0, max: 1, from: 'f', to: 't' };
    const missing = BUILTIN_RELEASES.flatMap((r) => r.pack.rules)
      .flatMap((r) => [r.title, ruleText(r.message, vars).template, r.explanation, r.source])
      .filter((m) => !messages.has(m));
    expect(missing).toEqual([]);
    expect(messages.get('{0} rows have no value in {1}.')).toEqual([
      'src/rules/packs/generic-dq-0.1.0.json',
      'src/rules/packs/generic-dq-0.2.0.json',
      'src/rules/packs/generic-dq-0.3.0.json',
    ]);
  });

  it('include the quantities’ names, which the engines’ unit messages hold as parts', () => {
    const tables = readdirSync(`${ROOT}src/units`).filter((f) => /^quantities-.*\.json$/.test(f));
    expect(tables).toEqual([
      'quantities-2026.1.json',
      'quantities-2026.2.json',
      'quantities-2026.3.json',
      'quantities-2027.1.json',
    ]);
    for (const file of tables) {
      const table = JSON.parse(readFileSync(`${ROOT}src/units/${file}`, 'utf8')) as {
        quantities: Record<string, { label: string }>;
      };
      const labels = Object.values(table.quantities).map((q) => q.label);
      expect(labels.filter((l) => !messages.has(l))).toEqual([]);
    }
    expect(messages.get('standard volume flow rate')).toEqual(tables.map((f) => `src/units/${f}`));
    expect(messages.get('calorific value by mass')).toEqual(tables.slice(1).map((f) => `src/units/${f}`));
    expect(messages.get('fraction per unit of time')).toEqual(tables.slice(2).map((f) => `src/units/${f}`));
    expect(messages.get('mass of CO₂ equivalent')).toEqual(['src/units/quantities-2027.1.json']);
  });

  it('include the names and notes of the built-in methane technology library, which the dialog shows', () => {
    const files = readdirSync(`${ROOT}src/methane`).filter((f) => /^technologies-.*\.json$/.test(f));
    expect(files).toHaveLength(1);
    const library = JSON.parse(readFileSync(`${ROOT}src/methane/${files[0] ?? ''}`, 'utf8')) as {
      technologies: { name: string; note: string; references: string[] }[];
    };
    const texts = library.technologies.flatMap((t) => [t.name, t.note]);
    expect(texts.filter((m) => !messages.has(m))).toEqual([]);
    expect(messages.get('Aerial gas-mapping LiDAR')).toEqual([`src/methane/${files[0] ?? ''}`]);
    // References are citations, kept as published.
    expect(library.technologies.flatMap((t) => t.references).filter((r) => messages.has(r))).toEqual([]);
  });

  it('include the names of the gas components and what their data are, which the dialog shows', () => {
    const files = readdirSync(`${ROOT}src/gas`).filter((f) => /^components-.*\.json$/.test(f));
    expect(files).toEqual(['components-2026.1.json']);
    const data = JSON.parse(readFileSync(`${ROOT}src/gas/components-2026.1.json`, 'utf8')) as {
      basis: string;
      sources: string[];
      components: { name: string; formula: string; aliases: string[] }[];
    };
    const texts = [data.basis, ...data.components.map((c) => c.name)];
    expect(texts.filter((m) => !messages.has(m))).toEqual([]);
    expect(messages.get('Hydrogen sulfide')).toEqual(['src/gas/components-2026.1.json']);
    // Sources are citations, kept as published; formulas and the names headers use are not shown as text.
    expect(data.sources.filter((s) => messages.has(s))).toEqual([]);
  });

  it('include the names and notes of the emission factors, which the dialog and the engines show', () => {
    const files = readdirSync(`${ROOT}src/emissions`).filter((f) => /^factors-.*\.json$/.test(f));
    expect(files).toEqual(['factors-2027.1.json']);
    const data = JSON.parse(readFileSync(`${ROOT}src/emissions/factors-2027.1.json`, 'utf8')) as {
      basis: string;
      sources: string[];
      fuels: { name: string; about: string }[];
      tables: { name: string; note: string; source: string }[];
      potentials: { name: string; note: string; source: string }[];
    };
    const listed = [...data.tables, ...data.potentials];
    const texts = [data.basis, ...data.fuels.flatMap((f) => [f.name, f.about])];
    expect([...texts, ...listed.flatMap((x) => [x.name, x.note])].filter((t) => !messages.has(t))).toEqual([]);
    expect(messages.get('heavy fuel oil')).toEqual(['src/emissions/factors-2027.1.json']);
    // Sources are citations, kept as published.
    expect([...data.sources, ...listed.map((x) => x.source)].filter((s) => messages.has(s))).toEqual([]);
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
