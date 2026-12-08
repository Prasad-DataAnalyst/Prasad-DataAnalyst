/**
 * Translation (UI-09, SAD decision D-29). Every message the interface shows is written in English
 * in the code and passed through `t`, which shows it in the language chosen under View › Language….
 * The English text is the message's identity, as in gettext, so the code stays readable and the
 * English interface needs no catalog. A translation maps English messages to their translations;
 * a message it lacks shows in English.
 *
 * Messages use a small part of ICU MessageFormat: `{name}` (or `{0}`, as the engines write their
 * messages) puts in a value, and
 * `{count, plural, =0 {…} one {…} other {…}}` chooses by number, with `#` for the number itself.
 * Unlike full ICU, an apostrophe is an ordinary character, and a message has no literal braces.
 *
 * Two pseudo-locales check the interface without a real translation: one accents and lengthens
 * every message, so text that does not change was missed and text that is cut short shows; the
 * other is written right to left, so the whole frame is mirrored.
 */

import type { EngineErrorData, EngineText } from '@tw/model';

export type Direction = 'ltr' | 'rtl';

export interface LocaleInfo {
  /** A BCP 47 language tag. */
  id: string;
  /** The language's name, as the Language dialog lists it. */
  name: string;
  dir: Direction;
  /** The locale numbers and plural rules follow. */
  formats: string;
  /** Translations by English message. */
  messages?: Readonly<Record<string, string>>;
  /** A pseudo-locale transforms the English messages instead; it is for checking, not for use. */
  pseudo?: 'accents' | 'bidi';
}

export const LOCALES: readonly LocaleInfo[] = [
  { id: 'en', name: 'English', dir: 'ltr', formats: 'en-GB' },
  {
    id: 'en-XA',
    name: 'Pseudo-accented English (checks translation)',
    dir: 'ltr',
    formats: 'en-GB',
    pseudo: 'accents',
  },
  {
    id: 'ar-XB',
    name: 'Pseudo right-to-left English (checks mirroring)',
    dir: 'rtl',
    formats: 'en-GB',
    pseudo: 'bidi',
  },
];

export const DEFAULT_LOCALE = 'en';

export function localeInfo(id: string): LocaleInfo {
  return LOCALES.find((l) => l.id === id) ?? (LOCALES[0] as LocaleInfo);
}

export function isLocale(id: unknown): id is string {
  return typeof id === 'string' && LOCALES.some((l) => l.id === id);
}

export type Params = Readonly<Record<string, string | number>>;
export type Translate = (message: string, params?: Params) => string;

/**
 * Marks a message where it is written, so the template for translators lists it, when it is
 * translated where it is shown: a command's label is translated when the menu draws it.
 */
export function msg(message: string): string {
  return message;
}

// -------------------------------------------------------------------------------------------------
// Parsing

type Node = string | { hash: true } | { arg: string } | { arg: string; plural: Record<string, Node[]> };

export class MessageSyntaxError extends Error {}

const parsed = new Map<string, Node[]>();

function parseMessage(message: string): Node[] {
  const cached = parsed.get(message);
  if (cached !== undefined) return cached;
  let i = 0;
  const fail = (what: string): never => {
    throw new MessageSyntaxError(`${what} at character ${i + 1} of the message "${message}".`);
  };
  const nodes = (inPlural: boolean): Node[] => {
    const out: Node[] = [];
    let text = '';
    while (i < message.length) {
      const ch = message[i] as string;
      if (ch === '}') break;
      if (ch === '{') {
        if (text !== '') out.push(text);
        text = '';
        out.push(placeholder());
        continue;
      }
      if (ch === '#' && inPlural) {
        if (text !== '') out.push(text);
        text = '';
        out.push({ hash: true });
        i++;
        continue;
      }
      text += ch;
      i++;
    }
    if (text !== '') out.push(text);
    return out;
  };
  const name = (): string => {
    // A name, or a number for the engines' templates, whose values come in order (D-29).
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*|\d+)\s*/.exec(message.slice(i));
    if (m === null) return fail('A placeholder name is expected');
    i += m[0].length;
    return m[1] as string;
  };
  const placeholder = (): Node => {
    i++; // {
    const arg = name();
    if (message[i] === '}') {
      i++;
      return { arg };
    }
    if (message[i] !== ',') return fail('"}" or "," is expected');
    i++;
    const kind = name();
    if (kind !== 'plural') return fail(`"${kind}" is not a kind this format knows; only "plural" is`);
    if (message[i] !== ',') return fail('"," is expected');
    i++;
    const plural: Record<string, Node[]> = {};
    for (;;) {
      const m = /^\s*(=\d+|zero|one|two|few|many|other)\s*\{/.exec(message.slice(i));
      if (m === null) break;
      i += m[0].length;
      plural[m[1] as string] = nodes(true);
      if (message[i] !== '}') return fail('"}" is expected');
      i++;
    }
    if (plural['other'] === undefined) return fail('A plural needs an "other" case');
    while (message[i] === ' ') i++;
    if (message[i] !== '}') return fail('"}" is expected');
    i++;
    return { arg, plural };
  };
  const result = nodes(false);
  if (i < message.length) fail('An unmatched "}" was found');
  parsed.set(message, result);
  return result;
}

/** Why a message is not in the format, or null when it is; the extraction test checks every message. */
export function messageProblem(message: string): string | null {
  try {
    parseMessage(message);
    return null;
  } catch (e) {
    return e instanceof MessageSyntaxError ? e.message : String(e);
  }
}

/** The placeholder names a message uses, so a translation can be checked against its English. */
export function placeholdersOf(message: string): string[] {
  const names = new Set<string>();
  const walk = (list: Node[]) => {
    for (const n of list) {
      if (typeof n === 'string' || 'hash' in n) continue;
      names.add(n.arg);
      if ('plural' in n) for (const branch of Object.values(n.plural)) walk(branch);
    }
  };
  walk(parseMessage(message));
  return [...names].sort();
}

// -------------------------------------------------------------------------------------------------
// Formatting

const numberFormats = new Map<string, Intl.NumberFormat>();
const pluralRules = new Map<string, Intl.PluralRules>();

/** A number as the locale writes it: grouped, with up to 15 significant digits. */
export function formatNumberFor(locale: LocaleInfo, n: number): string {
  let f = numberFormats.get(locale.formats);
  if (f === undefined) {
    f = new Intl.NumberFormat(locale.formats, { maximumSignificantDigits: 15 });
    numberFormats.set(locale.formats, f);
  }
  return f.format(n);
}

function pluralOf(locale: LocaleInfo, n: number): string {
  let r = pluralRules.get(locale.formats);
  if (r === undefined) {
    r = new Intl.PluralRules(locale.formats);
    pluralRules.set(locale.formats, r);
  }
  return r.select(n);
}

const ACCENTS: Readonly<Record<string, string>> = {
  a: 'á',
  b: 'ƀ',
  c: 'ç',
  d: 'ð',
  e: 'é',
  f: 'ƒ',
  g: 'ĝ',
  h: 'ĥ',
  i: 'î',
  j: 'ĵ',
  k: 'ķ',
  l: 'ļ',
  m: 'ɱ',
  n: 'ñ',
  o: 'ö',
  p: 'þ',
  q: 'ǫ',
  r: 'ŕ',
  s: 'š',
  t: 'ţ',
  u: 'û',
  v: 'ṽ',
  w: 'ŵ',
  x: 'ẋ',
  y: 'ý',
  z: 'ž',
  A: 'Á',
  B: 'Ɓ',
  C: 'Ç',
  D: 'Ð',
  E: 'É',
  F: 'Ƒ',
  G: 'Ĝ',
  H: 'Ĥ',
  I: 'Î',
  J: 'Ĵ',
  K: 'Ķ',
  L: 'Ļ',
  M: 'Ṁ',
  N: 'Ñ',
  O: 'Ö',
  P: 'Þ',
  Q: 'Ǫ',
  R: 'Ŕ',
  S: 'Š',
  T: 'Ţ',
  U: 'Û',
  V: 'Ṽ',
  W: 'Ŵ',
  X: 'Ẋ',
  Y: 'Ý',
  Z: 'Ž',
};

/**
 * The pseudo-locales' text: accented with its vowels doubled (about 40% longer), or set right to
 * left between a right-to-left override and its end. The marks of a sentence's parts (`<b>`, `</b>`)
 * are left as they are, so they still work.
 */
function pseudoText(kind: 'accents' | 'bidi', text: string): string {
  if (kind === 'bidi') return text.trim() === '' ? text : `\u202e${text}\u202c`;
  let out = '';
  for (const part of text.split(/(<\/?[a-z]+>)/)) {
    if (/^<\/?[a-z]+>$/.test(part)) {
      out += part;
      continue;
    }
    for (const ch of part) {
      const accented = ACCENTS[ch] ?? ch;
      out += 'aeiouAEIOU'.includes(ch) ? accented + accented : accented;
    }
  }
  return out;
}

function render(locale: LocaleInfo, list: Node[], params: Params, hash: number | null): string {
  let out = '';
  for (const n of list) {
    if (typeof n === 'string') {
      out += locale.pseudo === undefined ? n : pseudoText(locale.pseudo, n);
    } else if ('hash' in n) {
      out += hash === null ? '#' : formatNumberFor(locale, hash);
    } else {
      const v = params[n.arg];
      if ('plural' in n) {
        const count = typeof v === 'number' ? v : Number(v);
        const branch = n.plural[`=${count}`] ?? n.plural[pluralOf(locale, count)] ?? n.plural['other'] ?? [];
        out += render(locale, branch, params, count);
      } else if (v === undefined) {
        out += `{${n.arg}}`;
      } else {
        out += typeof v === 'number' ? formatNumberFor(locale, v) : v;
      }
    }
  }
  return out;
}

/**
 * The message in the locale, its placeholders filled. A message the locale lacks, or leaves empty
 * (as the translators' template has them), shows in English.
 */
export function translate(locale: LocaleInfo, message: string, params: Params = {}): string {
  const translated = locale.messages?.[message];
  const source = translated === undefined || translated === '' ? message : translated;
  let list: Node[];
  try {
    list = parseMessage(source);
  } catch {
    // A message that cannot be read shows as written rather than taking the interface down.
    return source;
  }
  const text = render(locale, list, params, null);
  return locale.pseudo === 'accents' ? `[${text}]` : text;
}

const listFormats = new Map<string, Intl.ListFormat>();

/** Items joined as the locale writes a list: "a, b and c" in British English, "a, b y c" in Spanish. */
export function formatListFor(locale: LocaleInfo, items: readonly string[]): string {
  let f = listFormats.get(locale.formats);
  if (f === undefined) {
    f = new Intl.ListFormat(locale.formats, { type: 'conjunction', style: 'long' });
    listFormats.set(locale.formats, f);
  }
  return f.format(items);
}

export function translator(locale: string | LocaleInfo): Translate {
  const info = typeof locale === 'string' ? localeInfo(locale) : locale;
  return (message, params) => translate(info, message, params);
}

// -------------------------------------------------------------------------------------------------
// The language in use, for code that runs outside the components (commands, error messages).

let current: LocaleInfo = localeInfo(DEFAULT_LOCALE);

export function setCurrentLocale(id: string): LocaleInfo {
  current = localeInfo(id);
  return current;
}

export function currentLocale(): LocaleInfo {
  return current;
}

/** The message in the language in use. Components use `useT`, so they draw again when it changes. */
export const t: Translate = (message, params) => translate(current, message, params);

/** Items joined as a list in the language in use. */
export function formatList(items: readonly string[]): string {
  return formatListFor(current, items);
}

/**
 * A message an engine wrote, in the language in use: from its template and values when the engine
 * wrote it with `tx`, else as it was written (UI-09, D-29). A value that is a part written with
 * `tx` is translated first; if any template cannot be read, the whole message shows as written.
 */
export function engineText(plain: string, text: EngineText | undefined, tr: Translate = t): string {
  if (text === undefined) return plain;
  return filled(text, tr) ?? plain;
}

function filled(text: EngineText, tr: Translate): string | null {
  if (messageProblem(text.template) !== null) return null;
  const params: Record<string, string> = {};
  for (const [i, v] of text.values.entries()) {
    const value = typeof v === 'string' ? v : filled(v, tr);
    if (value === null) return null;
    params[String(i)] = value;
  }
  return tr(text.template, params);
}

/** An engine error's message and fix in the language in use. */
export function errorText(
  e: Pick<EngineErrorData, 'message' | 'fix' | 'messageText' | 'fixText'>,
  tr: Translate = t,
): { message: string; fix: string } {
  return { message: engineText(e.message, e.messageText, tr), fix: engineText(e.fix, e.fixText, tr) };
}
