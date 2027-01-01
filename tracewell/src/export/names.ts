/** The names of export packages: what a file system accepts, from the name the user gave. */

// Characters file systems refuse, plus control characters.
// eslint-disable-next-line no-control-regex
const UNSAFE_NAME = /[<>:"/\\|?*\u0000-\u001f]/g;

/** The most characters of a package's base name. */
const MAX_BASE = 80;

/**
 * The base name of a daily or monthly report's package: its dataset's, cut to leave room for what
 * the report is of, such as 'Alpha Field daily report 2026-12-05'.
 */
export function reportBaseName(report: { name: string; settings: { period: 'day' | 'month'; of: string } }): string {
  const { period, of } = report.settings;
  return namedBase('', report.name, ` ${period === 'day' ? 'daily' : 'monthly'} report ${of}`);
}

/** A name between two texts, cut to leave room for them in a package's base name. */
function namedBase(before: string, name: string, after: string): string {
  return `${before}${cut(safeBase(name), MAX_BASE - before.length - after.length)}${after}`;
}

/** What the statement of a cargo is called: a name of at most 200 bytes, which leaves room for the rest in a file's. */
const statementName = (cargo: string) => namedBase('Emissions statement ', cargo, '');

/** The base name of a package of emissions statements: of its one cargo, or of its dataset for several. */
export function statementBaseName(s: { name: string; cargoes: readonly { cargo: string }[] }): string {
  const [first, ...others] = s.cargoes;
  return first !== undefined && others.length === 0
    ? statementName(first.cargo)
    : namedBase('', s.name, ' emissions statements');
}

/**
 * The names of the statements' files in the package, by cargo. Where two would be alike, which some
 * file systems take for one file, each name holds its cargo's row.
 */
export function statementFileNames(cargoes: readonly { cargo: string; row: number }[]): string[] {
  const names = cargoes.map((c) => statementName(c.cargo));
  const alike = new Set(names.map((n) => n.normalize('NFC').toLowerCase())).size < names.length;
  return cargoes.map((c, i) => `${names[i] as string}${alike ? ` (row ${c.row + 1})` : ''}.pdf`);
}

/** At most `units` UTF-16 units of a text, and never half a character. */
function cut(text: string, units: number): string {
  const last = text.charCodeAt(units - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? units - 1 : units);
}

/** A package's base name, before its export ID: unsafe characters replaced, at most 80 characters. */
export function safeBase(name: string): string {
  const cleaned = name
    .replace(UNSAFE_NAME, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  return cleaned === '' ? 'export' : cut(cleaned, MAX_BASE);
}
