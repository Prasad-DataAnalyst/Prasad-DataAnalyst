// @ts-check
/**
 * The interface's messages for translators (UI-09, SAD decision D-29): every message written as a
 * literal in a call to t() or msg() in the interface's code, every message the engines write with
 * tx (the TypeScript engine's tx`…` and the native engine's tx!(…)), the texts of the built-in
 * rule packs' rules, which the engines give with every issue, the quantities' names, which the
 * engines' unit messages hold as parts, the names and notes of the built-in methane technology
 * library, which the interface shows until a project changes them, the names of the gas components
 * with what their data are, and the names and notes of the emission factors.
 * `node scripts/i18n-messages.mjs --write`
 * (npm run i18n:template) writes them, sorted, to src/ui-shell/locales/template.json, from which a
 * translation starts; a unit test fails when the template is not current.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isEntryScript } from './is-entry.mjs';

export const SOURCE_ROOTS = ['src/ui-shell', 'src/ui-views', 'src/app'];
/** The engines' code: the TypeScript engine and its modules, and the native engine (D-29). */
export const ENGINE_ROOT = 'src';
export const RUST_ROOT = 'crates/tracewell-engine/src';
/** The built-in rule packs, which both engines read. */
export const PACK_ROOT = 'src/rules/packs';
/** The unit registry's folder, whose quantity table (quantities-<version>.json) both engines read. */
export const UNITS_ROOT = 'src/units';
/** The methane module's folder, whose technology library (technologies-<version>.json) both engines read. */
export const METHANE_ROOT = 'src/methane';
/** The gas module's folder, whose component data (components-<version>.json) both engines read. */
export const GAS_ROOT = 'src/gas';
/** The emissions module's folder, whose emission factors (factors-<version>.json) both engines read. */
export const EMISSIONS_ROOT = 'src/emissions';
/** The TypeScript engine's folder, whose register of calculation methods (methods-<version>.json) both engines read. */
export const METHODS_ROOT = 'src/engine';
export const TEMPLATE = 'src/ui-shell/locales/template.json';

const SKIP = /\.test\.tsx?$|[/\\]i18n\.ts$/;
// t('…'), t("…"), t(`…`) or msg(…), not part of a longer name or a property.
const CALL = /(?<![\w.$])(?:t|msg)\(\s*('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\$]|\\.)*`)\s*[,)]/g;

/** @param {string} literal a string literal as written, quotes and all */
function unescape(literal) {
  const body = literal.slice(1, -1);
  return body.replace(
    /\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g,
    (/** @type {string} */ _, /** @type {string} */ e) => {
      if (e.startsWith('u{')) return String.fromCodePoint(parseInt(e.slice(2, -1), 16));
      if (e.startsWith('u') && e.length === 5) return String.fromCharCode(parseInt(e.slice(1), 16));
      if (e.startsWith('x') && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
      /** @type {Record<string, string>} */
      const named = { n: '\n', t: '\t', r: '\r', 0: '\0' };
      return named[e] ?? e;
    },
  );
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function sourceFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (/\.tsx?$/.test(entry.name) && !SKIP.test(path)) out.push(path);
  }
  return out.sort();
}

/**
 * The templates of tx`…` in a TypeScript file, numbered as tx numbers them: "Row ${n} of ${m}"
 * gives "Row {0} of {1}".
 * @param {string} file
 * @returns {string[]}
 */
function engineTemplatesTs(file) {
  const src = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  /** @type {string[]} */
  const out = [];
  /** @param {import('typescript').Node} n */
  const visit = (n) => {
    if (ts.isTaggedTemplateExpression(n) && ts.isIdentifier(n.tag) && n.tag.text === 'tx') {
      const tpl = n.template;
      if (ts.isNoSubstitutionTemplateLiteral(tpl)) out.push(tpl.text);
      else out.push(tpl.head.text + tpl.templateSpans.map((span, i) => `{${i}}${span.literal.text}`).join(''));
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return out;
}

/**
 * A Rust string literal's text: its escapes read, and a backslash at a line's end joined to the
 * next line without its leading space.
 * @param {string} body the literal without its quotes
 */
function rustText(body) {
  return body.replace(
    /\\(?:\r?\n\s*|u\{([0-9a-fA-F]+)\}|(.))/g,
    (_, /** @type {string} */ hex, /** @type {string} */ c) => {
      if (hex !== undefined) return String.fromCodePoint(parseInt(hex, 16));
      if (c === undefined) return '';
      /** @type {Record<string, string>} */
      const named = { n: '\n', t: '\t', r: '\r', 0: '\0' };
      return named[c] ?? c;
    },
  );
}

/**
 * The templates of tx!(…) in a Rust file, numbered as Text::numbered numbers them; tx!(NAME) is
 * the text of the constant NAME in the same file.
 * @param {string} file
 * @returns {string[]}
 */
function engineTemplatesRust(file) {
  // A module's tests, at its end, are not messages the engine writes.
  const text = readFileSync(file, 'utf8').split('#[cfg(test)]')[0] ?? '';
  /** @type {string[]} */
  const out = [];
  /** @param {string} fmt */
  const number = (fmt) => {
    let i = 0;
    return fmt.replace(/\{\{|\}\}|\{\}/g, (m) => (m === '{{' ? '{' : m === '}}' ? '}' : `{${i++}}`));
  };
  for (const m of text.matchAll(/tx!\(\s*"((?:\\.|[^"\\])*)"/gs)) out.push(number(rustText(m[1] ?? '')));
  for (const m of text.matchAll(/tx!\(\s*([A-Z][A-Z0-9_]*)\s*\)/g)) {
    const def = new RegExp(`const ${m[1]}: &str =\\s*"((?:\\\\.|[^"\\\\])*)"`, 's').exec(text);
    if (def !== null) out.push(rustText(def[1] ?? ''));
  }
  return out;
}

/**
 * A rule's message as the engines give its template (ruleText): each placeholder numbered in the
 * order it first appears, so "{count} rows have no value in {column}." gives "{0} rows have no
 * value in {1}."
 * @param {string} message
 */
export function numberedRuleMessage(message) {
  /** @type {string[]} */
  const order = [];
  return message.replace(/\{(\w+)\}/g, (_, /** @type {string} */ name) => {
    let i = order.indexOf(name);
    if (i < 0) i = order.push(name) - 1;
    return `{${i}}`;
  });
}

/**
 * The quantities' names in the quantity table, as the engines' unit messages hold them as parts
 * (quantityText, quantity_text).
 * @param {string} file
 * @returns {string[]}
 */
function quantityTexts(file) {
  /** @type {{ quantities: Record<string, { label: string }> }} */
  const table = JSON.parse(readFileSync(file, 'utf8'));
  return Object.values(table.quantities).map((q) => q.label);
}

/**
 * The names and notes of the built-in methane technology library's technologies.
 * @param {string} file
 * @returns {string[]}
 */
function technologyTexts(file) {
  /** @type {{ technologies: { name: string; note: string }[] }} */
  const library = JSON.parse(readFileSync(file, 'utf8'));
  return library.technologies.flatMap((t) => [t.name, t.note]);
}

/**
 * The names of the components a gas may have, and what the data are and how far they were checked.
 * Sources are citations, shown as written.
 * @param {string} file
 * @returns {string[]}
 */
function componentTexts(file) {
  /** @type {{ basis: string; components: { name: string }[] }} */
  const data = JSON.parse(readFileSync(file, 'utf8'));
  return [data.basis, ...data.components.map((c) => c.name)];
}

/**
 * The texts of the data of the LNG density method the interface shows translated: what the method is
 * called and what its data are. Its standard and its sources are citations, shown as written.
 * @param {string} file
 * @returns {string[]}
 */
function densityTexts(file) {
  /** @type {{ method: string; basis: string }} */
  const data = JSON.parse(readFileSync(file, 'utf8'));
  return [data.method, data.basis];
}

/**
 * The texts of the emission factors that the interface shows translated and the engines' messages hold
 * as parts: what the data are, and the names and notes of the fuels, the tables and the warming
 * potentials. Sources are citations, shown as written.
 * @param {string} file
 * @returns {string[]}
 */
function factorTexts(file) {
  /**
   * @type {{ basis: string; fuels: { name: string; about: string }[];
   *   tables: { name: string; note: string }[]; potentials: { name: string; note: string }[] }}
   */
  const data = JSON.parse(readFileSync(file, 'utf8'));
  return [
    data.basis,
    ...data.fuels.flatMap((f) => [f.name, f.about]),
    ...[...data.tables, ...data.potentials].flatMap((x) => [x.name, x.note]),
  ];
}

/**
 * The texts of the register of calculation methods the interface shows translated: its basis, each
 * method's name, description, formula, range and uses, and its cases' titles. Sources are
 * citations, shown as written.
 * @param {string} file
 * @returns {string[]}
 */
function methodTexts(file) {
  /**
   * @type {{ basis: string; methods: { name: string; description: string; formula: string;
   *   applicability: string; usedBy: string[]; cases: { title: string }[] }[] }}
   */
  const register = JSON.parse(readFileSync(file, 'utf8'));
  return [
    register.basis,
    ...register.methods.flatMap((m) => [
      m.name,
      m.description,
      m.formula,
      m.applicability,
      ...m.usedBy,
      ...m.cases.map((c) => c.title),
    ]),
  ];
}

/**
 * The texts of a built-in rule pack's rules, as the engines give them with an issue: each rule's
 * title, message, explanation and source.
 * @param {string} file
 * @returns {string[]}
 */
function packTexts(file) {
  /** @type {{ rules: { title: string; message: string; explanation: string; source: string }[] }} */
  const pack = JSON.parse(readFileSync(file, 'utf8'));
  return pack.rules.flatMap((r) => [r.title, numberedRuleMessage(r.message), r.explanation, r.source]);
}

/**
 * The engines' messages, written with tx or held in a built-in rule pack, the quantity table, the
 * methane technology library, the gas component data, the emission factors or the register of
 * calculation methods, and the files that hold them.
 * @param {string} root
 * @returns {Map<string, string[]>}
 */
export function extractEngineMessages(root) {
  /** @type {Map<string, string[]>} */
  const found = new Map();
  /**
   * @param {string} message
   * @param {string} file
   */
  const add = (message, file) => {
    // An empty text, such as an error used only to stop a scan, has nothing to translate.
    if (message === '') return;
    const where = relative(root, file).replaceAll('\\', '/');
    const list = found.get(message) ?? [];
    if (!list.includes(where)) list.push(where);
    found.set(message, list);
  };
  for (const file of sourceFiles(join(root, ENGINE_ROOT))) {
    if (SOURCE_ROOTS.some((r) => file.startsWith(join(root, r)))) continue;
    for (const m of engineTemplatesTs(file)) add(m, file);
  }
  const rust = join(root, RUST_ROOT);
  if (existsSync(rust)) {
    for (const entry of readdirSync(rust).sort()) {
      if (entry.endsWith('.rs')) for (const m of engineTemplatesRust(join(rust, entry))) add(m, join(rust, entry));
    }
  }
  const packs = join(root, PACK_ROOT);
  if (existsSync(packs)) {
    for (const entry of readdirSync(packs).sort()) {
      if (entry.endsWith('.json')) for (const m of packTexts(join(packs, entry))) add(m, join(packs, entry));
    }
  }
  const methane = join(root, METHANE_ROOT);
  if (existsSync(methane)) {
    for (const entry of readdirSync(methane).sort()) {
      if (/^technologies-.*\.json$/.test(entry)) {
        for (const m of technologyTexts(join(methane, entry))) add(m, join(methane, entry));
      }
    }
  }
  const gas = join(root, GAS_ROOT);
  if (existsSync(gas)) {
    for (const entry of readdirSync(gas).sort()) {
      if (/^components-.*\.json$/.test(entry)) {
        for (const m of componentTexts(join(gas, entry))) add(m, join(gas, entry));
      } else if (/^lng-density-.*\.json$/.test(entry)) {
        for (const m of densityTexts(join(gas, entry))) add(m, join(gas, entry));
      }
    }
  }
  const emissions = join(root, EMISSIONS_ROOT);
  if (existsSync(emissions)) {
    for (const entry of readdirSync(emissions).sort()) {
      if (/^factors-.*\.json$/.test(entry)) {
        for (const m of factorTexts(join(emissions, entry))) add(m, join(emissions, entry));
      }
    }
  }
  const methods = join(root, METHODS_ROOT);
  if (existsSync(methods)) {
    for (const entry of readdirSync(methods).sort()) {
      if (/^methods-.*\.json$/.test(entry)) {
        for (const m of methodTexts(join(methods, entry))) add(m, join(methods, entry));
      }
    }
  }
  const units = join(root, UNITS_ROOT);
  if (existsSync(units)) {
    for (const entry of readdirSync(units).sort()) {
      if (/^quantities-.*\.json$/.test(entry)) {
        for (const m of quantityTexts(join(units, entry))) add(m, join(units, entry));
      }
    }
  }
  return found;
}

/**
 * Each message and the files that use it, from the code under `root`.
 * @param {string} root
 * @returns {Map<string, string[]>}
 */
export function extractMessages(root) {
  /** @type {Map<string, string[]>} */
  const found = new Map();
  for (const dir of SOURCE_ROOTS) {
    for (const file of sourceFiles(join(root, dir))) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(CALL)) {
        const message = unescape(/** @type {string} */ (m[1]));
        const where = relative(root, file).replaceAll('\\', '/');
        const list = found.get(message) ?? [];
        if (!list.includes(where)) list.push(where);
        found.set(message, list);
      }
    }
  }
  for (const [message, where] of extractEngineMessages(root)) {
    const list = found.get(message) ?? [];
    for (const f of where) if (!list.includes(f)) list.push(f);
    found.set(message, list);
  }
  return new Map([...found.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * The template's text: every message, sorted, with an empty translation.
 * @param {Map<string, string[]>} messages
 */
export function templateText(messages) {
  const entries = Object.fromEntries([...messages.keys()].map((m) => [m, '']));
  return `${JSON.stringify(entries, null, 2)}\n`;
}

if (isEntryScript(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const messages = extractMessages(root);
  if (process.argv.includes('--write')) {
    writeFileSync(join(root, TEMPLATE), templateText(messages));
    console.log(`i18n: ${messages.size} messages written to ${TEMPLATE}.`);
  } else {
    console.log(`i18n: ${messages.size} messages; add --write to write ${TEMPLATE}.`);
  }
}
