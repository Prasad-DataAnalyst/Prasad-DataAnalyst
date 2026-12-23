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
  const what = ` ${period === 'day' ? 'daily' : 'monthly'} report ${of}`;
  return `${cut(safeBase(report.name), MAX_BASE - what.length)}${what}`;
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
