/**
 * Units written in header text and in cells. Header units are detections: the confidence says how
 * explicit the header was, so a guess is always shown to the user as assumed.
 *   - brackets or parentheses, 'Pressure (psia)': high;
 *   - after ' / ' (a units row joined by detect, or quantity / unit notation), 'Pressure / psia': high;
 *   - a suffix after a space, '_' or ',', 'Depth ft' or 'rate_kg_h': medium;
 *   - a unit-like word elsewhere, 'WHP psig avg': low.
 * A unit written as a single letter is one confidence step lower outside brackets, and never read
 * from a word in the middle of a header. A low-confidence guess keeps the whole header as the column
 * name, so rejecting the guess loses nothing. A unit that leaves something unstated (psi: gauge or
 * absolute?), that the header's words contradict ('Gauge pressure (kPa)', 'Delta T (°C)'), or that
 * conflicts with another bracket is never high confidence.
 */
import { detection, type Confidence, type Detection, type UnitDef, type UnitNames } from '@tw/model';
import { normalizeUnitText } from './names';
import { referenceNote } from './reference';
import { findUnit } from './registry';

export interface HeaderUnit {
  name: string;
  unit: Detection<string> | null;
}

/**
 * Unit names that headers mostly use as ordinary words or abbreviations, so they are read as units
 * only inside brackets: 'min' (minimum), 'in' (the preposition), 'HP' (high pressure), 'MW'
 * (molecular weight), 'meter' (a metering device), 'second' (the ordinal), and 'day', 'hour' and
 * 'minute' (date and time parts).
 */
const WORDS_NOT_UNITS: ReadonlySet<string> = new Set([
  'min',
  'in',
  'hp',
  'mw',
  'meter',
  'meters',
  'second',
  'day',
  'hour',
  'minute',
]);

/** ASCII brackets and their full-width forms, which spreadsheets in East Asian locales use. */
const OPENING = '([{\uff08\uff3b\uff5b';
const CLOSING = ')]}\uff09\uff3d\uff5d';

/**
 * Longest text that is tried as a unit. Every registry name is far shorter; the bound keeps parsing
 * linear, so a header of any length cannot stall the import preview.
 */
const MAX_UNIT_TEXT = 64;

/** Splits a header into the tokens a unit suffix can start at. */
const SUFFIX_TOKEN = /[^\s_,;]+/gu;

/** Words for the low-confidence pass; brackets are separators here, so '(psia,' yields 'psia'. */
const WORD = /[^\s_,;()[\]{}\uff08\uff09\uff3b\uff3d\uff5b\uff5d]+/gu;

/** One separator that may be left at the end of a name once its unit is removed: 'Pressure, '. */
const SEPARATOR = /[\s_,;:/|\u2013\u2014-]/u;

interface Group {
  start: number;
  end: number;
  content: string;
}

/** Top-level bracket groups, in order. Nested brackets stay inside their group: 'kPa(g)'. */
function bracketGroups(text: string): Group[] {
  const groups: Group[] = [];
  const open: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (OPENING.includes(ch)) open.push(i);
    if (!CLOSING.includes(ch)) continue;
    const start = open.pop();
    if (start !== undefined && open.length === 0) groups.push({ start, end: i + 1, content: text.slice(start + 1, i) });
  }
  return groups;
}

/** Removes trailing separators. A loop rather than a regex, which would be quadratic on long runs. */
function stripTrailing(text: string): string {
  let end = text.length;
  while (end > 0 && SEPARATOR.test(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

/** 'Shut in' names a shut-in well or pressure; its 'in' does not introduce the unit. */
const SHUT = /(?:^|[^\p{L}])shut$/iu;

/** 'Depth in' → 'Depth': the preposition that introduced a suffix unit, as in 'Depth in ft'. */
function dropDanglingIn(text: string): string {
  if (!/\sin$/iu.test(text.slice(-3))) return text;
  const before = stripTrailing(text.slice(0, -2));
  return SHUT.test(before.slice(-5)) ? text : before;
}

/** 'Pressure, ' → 'Pressure'. With `beforeSuffix`, also 'Time in ' → 'Time' ('Time in hours'). */
function cleanName(text: string, beforeSuffix = false): string {
  const stripped = stripTrailing(text);
  return (beforeSuffix ? dropDanglingIn(stripped) : stripped).trim();
}

function isSingleLetter(raw: string): boolean {
  return /^\p{L}$/u.test(normalizeUnitText(raw));
}

function isWordNotUnit(raw: string): boolean {
  return WORDS_NOT_UNITS.has(normalizeUnitText(raw).toLowerCase());
}

/** How evidence names the unit: '"psia"', or '"°F" (degF)' when the text differs from the code. */
function quoted(raw: string, unit: UnitDef): string {
  return raw === unit.code ? `"${raw}"` : `"${raw}" (${unit.code})`;
}

/** A unit read from `header`, written there as `raw`. */
interface Finding {
  header: string;
  /** The release whose unit names the header was read by. */
  names: UnitNames | undefined;
  raw: string;
  name: string;
  unit: UnitDef;
  confidence: Confidence;
  method: string;
  evidence: string;
}

/** A unit whose reference the header leaves in doubt is at most medium confidence, and says why. */
function found(f: Finding): HeaderUnit {
  const { doubt, note } = referenceNote(f.header, f.raw, f.unit, f.names);
  const confidence = doubt && f.confidence === 'high' ? 'medium' : f.confidence;
  return { name: f.name, unit: detection(f.unit.code, confidence, f.method, f.evidence + note) };
}

/** A unit-sized text that names a registry unit, or undefined. */
function unitText(raw: string, names: UnitNames | undefined): UnitDef | undefined {
  return raw.length > MAX_UNIT_TEXT ? undefined : findUnit(raw, names);
}

interface BracketUnit {
  group: Group;
  raw: string;
  unit: UnitDef;
}

function bracketUnits(text: string, names: UnitNames | undefined): BracketUnit[] {
  const units: BracketUnit[] = [];
  for (const group of bracketGroups(text)) {
    const raw = group.content.trim();
    const unit = unitText(raw, names);
    if (unit !== undefined) units.push({ group, raw, unit });
  }
  return units;
}

/** The header without the group: 'Pressure (psia) avg' → 'Pressure avg', 'P (psia), avg' → 'P, avg'. */
function withoutGroup(text: string, group: Group): string {
  const after = text.slice(group.end).trim();
  const glue = /^[,;:.]/u.test(after) ? '' : ' ';
  return cleanName(`${cleanName(text.slice(0, group.start))}${glue}${after}`);
}

/** The last bracketed unit wins; another bracket naming a different unit makes it a guess. */
function fromBrackets(text: string, names: UnitNames | undefined): HeaderUnit | null {
  const units = bracketUnits(text, names);
  const last = units.at(-1);
  if (last === undefined) return null;
  const { group, raw, unit } = last;
  const name = withoutGroup(text, group) || text;
  const others = [...new Set(units.map((u) => u.unit.code))].filter((code) => code !== unit.code);
  const evidence = `The header "${text}" gives the unit ${quoted(raw, unit)} in brackets.`;
  const finding = { header: text, names, raw, name, unit, method: 'header-brackets' };
  if (others.length === 0) return found({ ...finding, confidence: 'high', evidence });
  const conflict = ` Another bracket also names ${others.join(', ')}, so the last one is taken as a guess.`;
  return found({ ...finding, confidence: 'medium', evidence: evidence + conflict });
}

/** The unit a header suffix names; 'kg_h' is also tried as 'kg/h'. */
function suffixUnit(raw: string, names: UnitNames | undefined): UnitDef | undefined {
  if (isWordNotUnit(raw)) return undefined;
  return findUnit(raw, names) ?? (raw.includes('_') ? findUnit(raw.replace(/_/gu, '/'), names) : undefined);
}

function suffixDetection(
  { header: text, names, raw, name, unit }: Omit<Finding, 'confidence' | 'method' | 'evidence'>,
  unitRow: boolean,
): HeaderUnit {
  const single = isSingleLetter(raw);
  const guess = single ? ' A single letter is often not a unit, so this is a guess.' : '';
  const finding = { header: text, names, raw, unit };
  if (unitRow) {
    const evidence = `The header "${text}" gives the unit ${quoted(raw, unit)} after " / ", as a units row does.${guess}`;
    return found({ ...finding, name, confidence: single ? 'medium' : 'high', method: 'header-unit-row', evidence });
  }
  const evidence = `The header "${text}" ends with ${quoted(raw, unit)}, read as its unit.${guess}`;
  const suffix = { ...finding, method: 'header-suffix', evidence };
  return single
    ? found({ ...suffix, name: text, confidence: 'low' })
    : found({ ...suffix, name, confidence: 'medium' });
}

/** The longest suffix that is a unit wins, so 'rate_kg_h' gives kg/h rather than h. */
function fromSuffix(text: string, names: UnitNames | undefined): HeaderUnit | null {
  const tokens = [...text.matchAll(SUFFIX_TOKEN)];
  for (let i = 1; i < tokens.length; i++) {
    const start = tokens[i]?.index ?? 0;
    if (text.length - start > MAX_UNIT_TEXT) continue;
    const raw = text.slice(start).trim();
    const unit = suffixUnit(raw, names);
    if (unit === undefined) continue;
    const name = cleanName(text.slice(0, start), true);
    if (name === '') continue;
    return suffixDetection({ header: text, names, raw, name, unit }, tokens[i - 1]?.[0] === '/');
  }
  return null;
}

function fromWord(text: string, names: UnitNames | undefined): HeaderUnit | null {
  const words = [...text.matchAll(WORD)].map((m) => m[0]).reverse();
  for (const word of words) {
    if (word.length > MAX_UNIT_TEXT || isSingleLetter(word) || isWordNotUnit(word)) continue;
    const unit = findUnit(word, names);
    if (unit === undefined) continue;
    const evidence = `The header "${text}" contains the word ${quoted(word, unit)}, which may be its unit.`;
    return found({
      header: text,
      names,
      raw: word,
      name: text,
      unit,
      confidence: 'low',
      method: 'header-word',
      evidence,
    });
  }
  return null;
}

/**
 * Splits a header into the column name and the unit it names, if any. The detection's value is a
 * registry unit code. A header that is only a unit keeps its text as the name. With `names`, the
 * header is read by the unit names of that release of the registry.
 */
export function parseHeaderUnit(header: string, names?: UnitNames): HeaderUnit {
  const text = header.trim();
  return fromBrackets(text, names) ?? fromSuffix(text, names) ?? fromWord(text, names) ?? { name: text, unit: null };
}

/**
 * A number followed by a unit: an optional sign, digits with any grouping or decimal separators,
 * an optional exponent, then the unit text. The value text is returned as written, because its
 * separators are interpreted later with the column's decimal settings.
 */
const VALUE_THEN_UNIT = /^([-+\u2212]?(?:\d|[.,]\d)(?:[\d.,'\u00a0\u202f ]*\d)?(?:[eE][+-]?\d+)?)\s*(\D.*)$/su;

/**
 * Splits '12.5 psi' into '12.5' and the psi unit; null unless the text is a number then a unit known
 * by `names`, the current release's names when left out.
 */
export function splitValueUnit(text: string, names?: UnitNames): { value: string; unit: UnitDef } | null {
  const match = VALUE_THEN_UNIT.exec(text.trim());
  const value = match?.[1];
  const unit = match?.[2] === undefined ? undefined : findUnit(match[2], names);
  return value === undefined || unit === undefined ? null : { value, unit };
}
