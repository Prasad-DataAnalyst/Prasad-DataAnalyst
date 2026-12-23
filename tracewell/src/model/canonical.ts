/**
 * Canonical encodings (SAD section 9.4, normative). Audit hashes, column and view digests, export
 * read-back and `.twp` replay all compare these strings, and the Python oracle
 * (tests/oracle/canonical.py) reimplements them, so any change here is a format change.
 */
import { EngineError, tx, type Msg } from './errors';
import type { JsonValue } from './ids';
import { isPlainObject, MAX_JSON_DEPTH } from './json';
import { isDateCell, isDateText, isDateTimeCell, isDateTimeText, isGeometryCell, type CellValue } from './values';

/** The canonical null cell: a NUL character then 'N', which no string cell can produce. */
const NULL_CELL = '\u0000N';

const encoder = new TextEncoder();

const ENCODABLE_FIX = tx`Only finite numbers, strings, booleans, null, arrays and plain objects can be encoded; correct the value first.`;
const CELL_FORM_FIX = tx`Write date cells as YYYY-MM-DD and datetime cells as YYYY-MM-DDTHH:mm:ss.sssZ in UTC, naming a day and time that exist, where the value is created.`;
const DEPTH_FIX = tx`Keep arrays and objects nested at most ${MAX_JSON_DEPTH} levels deep.`;

function invalid(message: string | Msg, detail?: JsonValue, fix: string | Msg = ENCODABLE_FIX): EngineError {
  return new EngineError('INVALID_INPUT', message, fix, detail);
}

/**
 * ECMAScript Number.prototype.toString for finite numbers, with -0 written as '0'.
 * Throws INVALID_INPUT for NaN and the infinities, which have no canonical form.
 */
export function canonicalNumber(n: number): string {
  if (!Number.isFinite(n)) throw invalid(tx`The number ${String(n)} has no canonical form.`);
  // String(-0) is already '0'; the explicit test documents the rule rather than relying on it.
  return Object.is(n, -0) ? '0' : String(n);
}

/**
 * A number as native builds before protocol 0.50 wrote it: where it is as near to two shortest
 * numbers, the greater, and otherwise as canonicalNumber does. ECMAScript rounds so too when it is
 * given the number of digits.
 */
function earlierNumber(n: number): string {
  const text = canonicalNumber(n);
  const [digits = '', exponent] = text.split('e');
  const decimals = digits.split('.')[1]?.length;
  if (decimals === undefined) return text;
  const greater = exponent === undefined ? n.toFixed(decimals) : n.toExponential(decimals);
  // Beside a power of two the nearest number may read back as another double.
  return Number(greater) === n ? greater : text;
}

type NumberText = typeof canonicalNumber;

/**
 * JSON with object keys sorted by UTF-16 code unit, no whitespace and canonical numbers; strings
 * are escaped exactly as JSON.stringify escapes them. Object members whose value is undefined are
 * left out, as JSON.stringify does, so an entry hashes the same before and after a JSON round trip.
 * Arrays and objects nested more than 256 levels deep are refused with INVALID_INPUT, the same
 * limit the schemas apply, so every document they accept can be hashed.
 */
export function canonicalJson(v: JsonValue): string {
  return encodeJson(v, canonicalNumber, new Set<object>());
}

/**
 * canonicalJson as native builds before protocol 0.50 wrote it. Nothing is written so any more; the
 * hashes that those builds saved are still recognised by it (SAD section 9.4).
 */
export function earlierJson(v: JsonValue): string {
  return encodeJson(v, earlierNumber, new Set<object>());
}

function encodeJson(v: unknown, number: NumberText, ancestors: Set<object>): string {
  switch (typeof v) {
    case 'string':
      return JSON.stringify(v);
    case 'number':
      return number(v);
    case 'boolean':
      return v ? 'true' : 'false';
    case 'object':
      if (v === null) return 'null';
      return encodeContainer(v, number, ancestors);
    default:
      throw invalid(tx`A value of type ${typeof v} cannot be encoded as JSON.`);
  }
}

function encodeContainer(v: object, number: NumberText, ancestors: Set<object>): string {
  if (ancestors.has(v)) throw invalid(tx`The value contains a reference cycle and cannot be encoded as JSON.`);
  // The open containers are exactly the ancestors, so their count is the nesting depth.
  if (ancestors.size >= MAX_JSON_DEPTH) {
    const message = tx`The value nests arrays and objects more than ${MAX_JSON_DEPTH} levels deep.`;
    throw invalid(message, { maxDepth: MAX_JSON_DEPTH }, DEPTH_FIX);
  }
  ancestors.add(v);
  try {
    if (Array.isArray(v)) return encodeArray(v, number, ancestors);
    if (isPlainObject(v)) return encodeObject(v, number, ancestors);
    throw invalid(tx`A ${v.constructor?.name ?? 'non-plain'} object cannot be encoded as JSON.`);
  } finally {
    ancestors.delete(v);
  }
}

function encodeArray(items: readonly unknown[], number: NumberText, ancestors: Set<object>): string {
  const parts: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const item: unknown = items[i];
    if (item === undefined) throw invalid(tx`Array element ${i} is undefined, which JSON cannot represent.`);
    parts.push(encodeJson(item, number, ancestors));
  }
  return `[${parts.join(',')}]`;
}

function encodeObject(obj: Record<string, unknown>, number: NumberText, ancestors: Set<object>): string {
  // The default sort compares UTF-16 code units, which is the normative key order.
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const value = obj[key];
    if (value === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${encodeJson(value, number, ancestors)}`);
  }
  return `{${parts.join(',')}}`;
}

/**
 * The canonical cell string used by column digests:
 * null '\u0000N', string 's:' + text (no Unicode normalisation), number 'n:' + canonical number,
 * boolean 'b:1' | 'b:0', date 'd:' + YYYY-MM-DD, datetime 't:' + ISO UTC, geometry 'g:' + canonical JSON.
 *
 * Date and datetime text must already be in that form and name a day and time that exist. Encoding
 * another spelling of the same day or instant, or a day such as 30 February, would give a digest
 * that no other engine reproduces, so it is refused instead.
 */
export function canonicalCell(v: CellValue): string {
  return encodeCell(v, canonicalNumber);
}

/** canonicalCell as native builds before protocol 0.50 wrote it, by which their digests are recognised. */
export function earlierCell(v: CellValue): string {
  return encodeCell(v, earlierNumber);
}

function encodeCell(v: CellValue, number: NumberText): string {
  if (v === null) return NULL_CELL;
  switch (typeof v) {
    case 'string':
      return `s:${v}`;
    case 'number':
      return `n:${number(v)}`;
    case 'boolean':
      return v ? 'b:1' : 'b:0';
  }
  if (isDateCell(v)) return `d:${inForm(v.date, isDateText, 'YYYY-MM-DD')}`;
  if (isDateTimeCell(v)) return `t:${inForm(v.datetime, isDateTimeText, 'YYYY-MM-DDTHH:mm:ss.sssZ')}`;
  if (isGeometryCell(v)) return `g:${encodeJson(v.geometry, number, new Set<object>())}`;
  throw invalid(tx`The value is not a cell value (null, string, number, boolean, date, datetime or geometry).`);
}

function inForm(text: string, isCanonical: (s: string) => boolean, pattern: string): string {
  if (isCanonical(text)) return text;
  throw invalid(
    tx`The cell text "${text}" is not a real day or time written as ${pattern}.`,
    { text, expected: pattern },
    CELL_FORM_FIX,
  );
}

/** UTF-8 bytes of a string. Lone surrogates become U+FFFD, as with every TextEncoder. */
export function utf8(s: string): Uint8Array {
  return encoder.encode(s);
}
