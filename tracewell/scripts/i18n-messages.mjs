// @ts-check
/**
 * The interface's messages for translators (UI-09, SAD decision D-29): every message written as a
 * literal in a call to t() or msg() in the interface's code. `node scripts/i18n-messages.mjs --write`
 * (npm run i18n:template) writes them, sorted, to src/ui-shell/locales/template.json, from which a
 * translation starts; a unit test fails when the template is not current.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryScript } from './is-entry.mjs';

export const SOURCE_ROOTS = ['src/ui-shell', 'src/ui-views', 'src/app'];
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
