/**
 * The Power BI and Tableau profile (SAD decision D-41): data.csv in the forms both tools read
 * without mistyping, fields.csv with each column's type in each tool, and data.pq, a Power Query
 * script that loads data.csv with those types. The native engine's bi.rs writes the same bytes.
 * Read-back (bi-readback.ts) reads the three files with readers of its own.
 */
import {
  canonicalNumber,
  tx,
  type CellValue,
  type ColumnId,
  type ColumnSchema,
  type LogicalType,
  type Msg,
} from '@tw/model';
import type { View } from '@tw/table';
import { exportable, textOf } from './values';

/** What each logical type is in Power BI, in Tableau, and in a Power Query (M) type step. */
export const BI_TYPES: Readonly<Record<LogicalType, { powerBi: string; tableau: string; m: string }>> = Object.freeze({
  string: { powerBi: 'Text', tableau: 'String', m: 'type text' },
  integer: { powerBi: 'Whole number', tableau: 'Number (whole)', m: 'Int64.Type' },
  number: { powerBi: 'Decimal number', tableau: 'Number (decimal)', m: 'type number' },
  boolean: { powerBi: 'True/false', tableau: 'Boolean', m: 'type logical' },
  date: { powerBi: 'Date', tableau: 'Date', m: 'type date' },
  datetime: { powerBi: 'Date/time', tableau: 'Date & Time', m: 'type datetime' },
  // A geometry is its GeoJSON text, which neither tool reads as a shape.
  geometry: { powerBi: 'Text', tableau: 'String', m: 'type text' },
});

/** The columns of fields.csv. */
export const BI_FIELDS_HEADER: readonly string[] = Object.freeze([
  'Column',
  'Name',
  'Unit',
  'Type',
  'Power BI type',
  'Tableau type',
  'Geographic role',
]);

/** Where the script looks for data.csv until the user sets the folder they extracted it to. */
export const BI_FOLDER = 'C:\\Tracewell\\export\\';

/** A column as the profile writes it: its header in data.csv and what fields.csv says of it. */
export interface BiColumn {
  header: string;
  name: string;
  unit: string | null;
  type: LogicalType;
  /** The role Power BI (data category) and Tableau (geographic role) give a coordinate column. */
  role: '' | 'Latitude' | 'Longitude';
}

/**
 * 'Rate (m3/d)': the unit in parentheses, since a square bracket must be doubled wherever a DAX
 * or Tableau formula names the column. A date-time's header says its values are in UTC, which
 * neither tool records, unless the name says so already.
 */
export function biHeader(col: { name: string; unit: string | null; type: LogicalType }): string {
  if (col.unit !== null) return `${col.name} (${col.unit})`;
  if (col.type === 'datetime' && !/utc\)?$/i.test(col.name)) return `${col.name} (UTC)`;
  return col.name;
}

export function biColumns(schemas: readonly ColumnSchema[]): BiColumn[] {
  return schemas.map((s) => ({
    header: biHeader({ name: s.name, unit: s.unit.value, type: s.type.value }),
    name: s.name,
    unit: s.unit.value,
    type: s.type.value,
    role: s.role.value === 'latitude' ? 'Latitude' : s.role.value === 'longitude' ? 'Longitude' : '',
  }));
}

/**
 * Two headers Power BI would take for one column: it does not tell upper from lower case in the
 * names of a table's columns.
 */
export function biHeaderProblem(columns: readonly BiColumn[]): { reason: Msg; fix: Msg } | null {
  const seen = new Map<string, BiColumn>();
  for (const c of columns) {
    const key = c.header.toLowerCase();
    const other = seen.get(key);
    if (other !== undefined) {
      return {
        reason: tx`The columns ${other.name} and ${c.name} would both be headed ${c.header} in Power BI, which does not tell upper from lower case in column names.`,
        fix: tx`Rename one of the two columns, or export as CSV.`,
      };
    }
    seen.set(key, c);
  }
  return null;
}

/** A number's shortest round-trip digits in positional form, never in exponent form: 1e-7 is 0.0000001. */
export function positional(n: number): string {
  const text = canonicalNumber(n);
  const e = text.indexOf('e');
  if (e < 0) return text;
  const sign = text.startsWith('-') ? '-' : '';
  const mantissa = text.slice(sign.length, e);
  const point = mantissa.indexOf('.');
  const digits = point < 0 ? mantissa : mantissa.slice(0, point) + mantissa.slice(point + 1);
  // `whole` digits lie before the decimal point.
  const whole = (point < 0 ? mantissa.length : point) + Number(text.slice(e + 1));
  if (whole <= 0) return `${sign}0.${'0'.repeat(-whole)}${digits}`;
  if (whole >= digits.length) return `${sign}${digits}${'0'.repeat(whole - digits.length)}`;
  return `${sign}${digits.slice(0, whole)}.${digits.slice(whole)}`;
}

/**
 * A decimal number with a decimal point, 12 as 12.0, so neither tool takes a column for whole
 * numbers from its first rows and rounds the decimals that come later.
 */
export function biDecimal(n: number): string {
  const p = positional(n);
  return p.includes('.') ? p : `${p}.0`;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A UTC date-time without its offset, which neither tool keeps: '2026-03-02 14:00:00', milliseconds when there are any. */
export function biDateTime(iso: string): string {
  if (!ISO.test(iso)) return iso;
  const ms = iso.slice(19, 23);
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}${ms === '.000' ? '' : ms}`;
}

/** The text data.csv holds for a value of a column of this type. */
export function biText(v: CellValue, type: LogicalType): string {
  const e = exportable(v);
  if (e === null) return '';
  if (typeof e === 'number') return type === 'number' ? biDecimal(e) : positional(e);
  if (typeof e === 'object' && 'datetime' in e) return biDateTime(e.datetime);
  return textOf(e);
}

/** The rows of data.csv. Text is never changed: neither tool runs formulas. */
export function* biRows(view: View, cols: readonly ColumnId[]): IterableIterator<string[]> {
  const types = cols.map((c) => view.columnSchema(c).type.value);
  for (const r of view.rows()) yield cols.map((c, j) => biText(view.value(r, c), types[j] as LogicalType));
}

/** The rows of fields.csv, one per column of data.csv, in its order. */
export function biFieldRows(columns: readonly BiColumn[]): string[][] {
  return columns.map((c) => [
    c.header,
    c.name,
    c.unit ?? '',
    c.type,
    BI_TYPES[c.type].powerBi,
    BI_TYPES[c.type].tableau,
    c.role,
  ]);
}

/**
 * A text literal of the Power Query M language: a quote is doubled, '#(' is written '#(#)(' so it
 * starts no escape, and control characters and line separators are escapes, so the literal stays
 * on its line.
 */
export function mText(s: string): string {
  let out = '"';
  const chars = Array.from(s);
  chars.forEach((ch, i) => {
    const cp = ch.codePointAt(0) as number;
    if (ch === '"') out += '""';
    else if (ch === '#' && chars[i + 1] === '(') out += '#(#)';
    else if (ch === '\r') out += '#(cr)';
    else if (ch === '\n') out += '#(lf)';
    else if (ch === '\t') out += '#(tab)';
    else if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029)
      out += `#(${cp.toString(16).toUpperCase().padStart(4, '0')})`;
    else out += ch;
  });
  return `${out}"`;
}

/**
 * The Power Query script: it reads data.csv as UTF-8 CSV and gives every column its type, parsed
 * as en-US writes numbers and dates, whatever the computer's own settings. It names no column of
 * the user's in a comment, so no name can end a comment early.
 */
export function powerQuery(columns: readonly BiColumn[]): string {
  const lines = [
    '// Power Query (M) script written by Tracewell: it loads data.csv with the type of every column.',
    '// Power BI Desktop: Get data > Blank query > Advanced editor. Excel: Data > Get Data >',
    '// From Other Sources > Blank Query > Advanced Editor. Paste this script there, set Folder to',
    '// the folder that holds data.csv, ending in a backslash, and choose Done.',
    'let',
    `    Folder = ${mText(BI_FOLDER)},`,
    `    Source = Csv.Document(File.Contents(Folder & "data.csv"), [Delimiter = ",", Columns = ${columns.length}, Encoding = 65001, QuoteStyle = QuoteStyle.Csv]),`,
    '    Headers = Table.PromoteHeaders(Source, [PromoteAllScalars = true]),',
    '    Typed = Table.TransformColumnTypes(',
    '        Headers,',
    '        {',
    ...columns.map(
      (c, i) => `            {${mText(c.header)}, ${BI_TYPES[c.type].m}}${i < columns.length - 1 ? ',' : ''}`,
    ),
    '        },',
    '        "en-US"',
    '    )',
    'in',
    '    Typed',
    '',
  ];
  return lines.join('\r\n');
}
