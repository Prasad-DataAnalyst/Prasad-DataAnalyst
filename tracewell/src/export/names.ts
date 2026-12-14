/** The names of export packages: what a file system accepts, from the name the user gave. */

// Characters file systems refuse, plus control characters.
// eslint-disable-next-line no-control-regex
const UNSAFE_NAME = /[<>:"/\\|?*\u0000-\u001f]/g;

/** A package's base name, before its export ID: unsafe characters replaced, at most 80 characters. */
export function safeBase(name: string): string {
  const cleaned = name
    .replace(UNSAFE_NAME, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  return cleaned === '' ? 'export' : cleaned.slice(0, 80);
}
