/**
 * Read-back of the Power BI and Tableau profile (SAD decision D-41), with readers apart from the
 * writers: the CSV tokenizer for data.csv and fields.csv, re-typing the forms the profile writes,
 * and a reader of the Power Query M language for data.pq, which takes its text literals, names
 * and punctuation apart and checks the script step by step.
 */
import { tokenizeAll } from '@tw/formats-csv';
import type { CellValue, ExportColumn, LogicalType, ValidationCheck } from '@tw/model';
import { columnDigest } from '@tw/table';
import { BI_FIELDS_HEADER, BI_TYPES, type BiColumn } from './bi';
import type { ExpectedShape } from './shape';
import { retypeText } from './values';

export interface BiParts {
  csv: Uint8Array | undefined;
  fields: Uint8Array | undefined;
  script: Uint8Array | undefined;
}

export interface BiReadOptions {
  /** The columns as the profile writes them, in the order of data.csv. */
  columns: readonly BiColumn[];
}

type CheckId = ValidationCheck['id'];

function check(id: CheckId, ok: boolean, detail: string, file: string): ValidationCheck {
  return { id, ok, detail, file };
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The file's text after its byte-order mark, whether it has one, or why it is not UTF-8. */
function bomText(bytes: Uint8Array): { text: string; bom: boolean } | { error: string } {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.startsWith('\uFEFF') ? { text: text.slice(1), bom: true } : { text, bom: false };
  } catch (e) {
    return { error: messageOf(e) };
  }
}

const DECIMAL = /^-?(?:0|[1-9]\d*)\.\d+$/;
const WHOLE = /^-?(?:0|[1-9]\d*)$/;
const DATETIME = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d{3})?$/;

/** Re-types a field of data.csv by the column's type; undefined when it is not in the profile's form. */
export function retypeBi(text: string, type: LogicalType): CellValue | undefined {
  if (text === '') return null;
  switch (type) {
    case 'number':
      return DECIMAL.test(text) ? Number(text) : undefined;
    case 'integer':
      return WHOLE.test(text) ? Number(text) : undefined;
    case 'datetime': {
      const m = DATETIME.exec(text);
      return m === null ? undefined : { datetime: `${m[1] as string}T${m[2] as string}${m[3] ?? '.000'}Z` };
    }
    default:
      return retypeText(text, type);
  }
}

function readData(bytes: Uint8Array, expected: ExpectedShape, file: string, o: BiReadOptions): ValidationCheck[] {
  const decoded = bomText(bytes);
  if ('error' in decoded) return [check('RB-OPEN', false, `The file is not valid UTF-8: ${decoded.error}`, file)];
  let records;
  try {
    records = tokenizeAll(decoded.text, { delimiter: ',', quote: '"' });
  } catch (e) {
    return [check('RB-OPEN', false, `The file does not parse as CSV: ${messageOf(e)}`, file)];
  }
  const checks = [check('RB-OPEN', true, 'The file parses as RFC 4180 CSV.', file)];
  const [head, ...data] = records;
  const width = head?.fields.length ?? 0;
  const ragged = data.filter((r) => r.fields.length !== width).length;
  checks.push(
    decoded.bom && ragged === 0
      ? check('RB-CSV-ENCODING', true, 'UTF-8 with a byte-order mark; every row has the same number of fields.', file)
      : check(
          'RB-CSV-ENCODING',
          false,
          [
            decoded.bom ? '' : 'The file has no byte-order mark.',
            ragged > 0 ? `${ragged} rows have a different number of fields.` : '',
          ]
            .filter((s) => s !== '')
            .join(' '),
          file,
        ),
  );
  const actual = head?.fields ?? [];
  const want = o.columns.map((c) => c.header);
  checks.push(
    actual.length === want.length && actual.every((h, i) => h === want[i])
      ? check('RB-HEADER', true, 'One header row with the expected names and units, as "Name (unit)".', file)
      : check(
          'RB-HEADER',
          false,
          `The header reads ${JSON.stringify(actual)} instead of ${JSON.stringify(want)}.`,
          file,
        ),
  );
  checks.push(
    data.length === expected.rowCount
      ? check('RB-ROWS', true, `${data.length} data rows, as in the output view.`, file)
      : check(
          'RB-ROWS',
          false,
          `The file holds ${data.length} data rows; the output view has ${expected.rowCount}.`,
          file,
        ),
  );
  const bad: string[] = [];
  expected.columns.forEach((col: ExportColumn, j) => {
    const values = data.map((r) => retypeBi(r.fields[j] ?? '', col.type));
    if (values.some((v) => v === undefined) || columnDigest(values as CellValue[]) !== col.sha256) bad.push(col.header);
  });
  checks.push(
    bad.length === 0
      ? check('RB-VALUES', true, `All ${expected.columns.length} columns match the output view exactly.`, file)
      : check('RB-VALUES', false, `These columns differ from the output view: ${bad.join(', ')}.`, file),
  );
  return checks;
}

function readFields(bytes: Uint8Array | undefined, file: string, o: BiReadOptions): ValidationCheck {
  const fail = (detail: string) => check('RB-BI-FIELDS', false, detail, file);
  if (bytes === undefined) return fail('The package has no field list.');
  const decoded = bomText(bytes);
  if ('error' in decoded) return fail('The field list is not valid UTF-8.');
  if (!decoded.bom) return fail('The field list has no byte-order mark.');
  let records;
  try {
    records = tokenizeAll(decoded.text, { delimiter: ',', quote: '"' });
  } catch {
    return fail('The field list does not parse as CSV.');
  }
  const [head, ...rows] = records.map((r) => r.fields);
  if (JSON.stringify(head) !== JSON.stringify(BI_FIELDS_HEADER))
    return fail(`The field list's header reads ${JSON.stringify(head ?? [])}.`);
  if (rows.length !== o.columns.length)
    return fail(`The field list has ${rows.length} rows; data.csv has ${o.columns.length} columns.`);
  for (const [i, c] of o.columns.entries()) {
    const want = [c.header, c.name, c.unit ?? '', c.type, BI_TYPES[c.type].powerBi, BI_TYPES[c.type].tableau, c.role];
    const got = rows[i] as string[];
    if (JSON.stringify(got) !== JSON.stringify(want))
      return fail(`Row ${i + 1} of the field list reads ${JSON.stringify(got)} instead of ${JSON.stringify(want)}.`);
  }
  return check(
    'RB-BI-FIELDS',
    true,
    `The field list gives the ${o.columns.length} columns of data.csv in order, each with its name, unit, type, its types in Power BI and Tableau and its geographic role.`,
    file,
  );
}

// ---------------------------------------------------------------------------------------------
// The Power Query M language: tokens of the script (Power Query M language specification, lexical
// structure), as far as the script needs them.

interface MToken {
  kind: 'text' | 'name' | 'number' | 'punct';
  value: string;
}

const NAME = /[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/y;
const NUMBER = /[0-9]+/y;
const HEX = /^[0-9A-Fa-f]{4}$|^[0-9A-Fa-f]{8}$/;
const CONTROL: Readonly<Record<string, string>> = { cr: '\r', lf: '\n', tab: '\t', '#': '#' };
/** Whitespace as the language has it: the space separators, tabs, form feed and the line ends. */
const SPACE = /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/;
/** What ends a comment that runs to the end of its line. */
const LINE_END = /[\r\n\u0085\u2028\u2029]/;
const KIND: Readonly<Record<MToken['kind'], string>> = {
  text: 'a text literal',
  name: 'a name',
  number: 'a number',
  punct: 'punctuation',
};

/** The value of a text literal's escape sequence: the list between '#(' and ')'. */
function escapeValue(list: string): string {
  return list
    .split(',')
    .map((e) => {
      const c = CONTROL[e];
      if (c !== undefined) return c;
      const cp = HEX.test(e) ? parseInt(e, 16) : -1;
      if (cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff))
        throw new Error(`the escape #(${list}) is not one the language defines`);
      return String.fromCodePoint(cp);
    })
    .join('');
}

function mTokens(src: string): MToken[] {
  const out: MToken[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = String.fromCodePoint(src.codePointAt(i) as number);
    if (SPACE.test(ch)) {
      i++;
    } else if (src.startsWith('//', i)) {
      const end = src.slice(i).search(LINE_END);
      i = end < 0 ? src.length : i + end;
    } else if (src.startsWith('/*', i)) {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) throw new Error('a comment is not closed');
      i = end + 2;
    } else if (ch === '"') {
      let value = '';
      i++;
      for (;;) {
        if (i >= src.length) throw new Error('a text literal is not closed');
        if (src[i] === '"') {
          if (src[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (src.startsWith('#(', i)) {
          const end = src.indexOf(')', i + 2);
          if (end < 0) throw new Error('an escape sequence is not closed');
          value += escapeValue(src.slice(i + 2, end));
          i = end + 1;
          continue;
        }
        const cp = src.codePointAt(i) as number;
        value += String.fromCodePoint(cp);
        i += cp > 0xffff ? 2 : 1;
      }
      out.push({ kind: 'text', value });
    } else if ('=,[]{}()&'.includes(ch)) {
      out.push({ kind: 'punct', value: ch });
      i++;
    } else {
      NAME.lastIndex = i;
      NUMBER.lastIndex = i;
      const name = NAME.exec(src);
      const number = name === null ? NUMBER.exec(src) : null;
      if (name !== null) out.push({ kind: 'name', value: name[0] });
      else if (number !== null) out.push({ kind: 'number', value: number[0] });
      else throw new Error(`the character ${JSON.stringify(ch)} does not belong in the script`);
      i += (name ?? number)?.[0].length ?? 1;
    }
  }
  return out;
}

/** What the script does, as its reader finds it. */
interface ScriptRead {
  file: string;
  delimiter: string;
  columns: number;
  encoding: number;
  types: { name: string; type: string }[];
  culture: string;
}

/** Reads the script's steps in their order; throws, saying where, when the script is not that script. */
function readScript(src: string): ScriptRead {
  const tokens = mTokens(src);
  let k = 0;
  const where = () => `token ${k + 1} of ${tokens.length}`;
  const next = (): MToken => {
    const t = tokens[k++];
    if (t === undefined) throw new Error('the script ends early');
    return t;
  };
  const expect = (kind: MToken['kind'], value?: string): string => {
    const t = next();
    if (t.kind !== kind || (value !== undefined && t.value !== value)) {
      k--;
      throw new Error(`${where()} is ${JSON.stringify(t.value)} where ${value ?? KIND[kind]} was expected`);
    }
    return t.value;
  };
  const words = (...values: string[]) => {
    for (const v of values) expect(/^[A-Za-z_]/.test(v) ? 'name' : 'punct', v);
  };
  words('let', 'Folder', '=');
  expect('text');
  words(',', 'Source', '=', 'Csv.Document', '(', 'File.Contents', '(', 'Folder', '&');
  const file = expect('text');
  words(')', ',', '[', 'Delimiter', '=');
  const delimiter = expect('text');
  words(',', 'Columns', '=');
  const columns = Number(expect('number'));
  words(',', 'Encoding', '=');
  const encoding = Number(expect('number'));
  words(',', 'QuoteStyle', '=', 'QuoteStyle.Csv', ']', ')', ',');
  words(
    'Headers',
    '=',
    'Table.PromoteHeaders',
    '(',
    'Source',
    ',',
    '[',
    'PromoteAllScalars',
    '=',
    'true',
    ']',
    ')',
    ',',
  );
  words('Typed', '=', 'Table.TransformColumnTypes', '(', 'Headers', ',', '{');
  const types: { name: string; type: string }[] = [];
  if (tokens[k]?.value !== '}') {
    for (;;) {
      expect('punct', '{');
      const name = expect('text');
      expect('punct', ',');
      const head = expect('name');
      const type = head === 'type' ? `type ${expect('name')}` : head;
      expect('punct', '}');
      types.push({ name, type });
      if (tokens[k]?.value !== ',') break;
      k++;
    }
  }
  words('}', ',');
  const culture = expect('text');
  words(')', 'in', 'Typed');
  if (k !== tokens.length) throw new Error(`${where()} follows the end of the script`);
  return { file, delimiter, columns, encoding, types, culture };
}

function readScriptFile(bytes: Uint8Array | undefined, file: string, o: BiReadOptions): ValidationCheck {
  const fail = (detail: string) => check('RB-BI-SCRIPT', false, detail, file);
  if (bytes === undefined) return fail('The package has no Power Query script.');
  const decoded = bomText(bytes);
  if ('error' in decoded) return fail('The script is not valid UTF-8.');
  if (!decoded.bom) return fail('The script has no byte-order mark.');
  let read: ScriptRead;
  try {
    read = readScript(decoded.text);
  } catch (e) {
    return fail(`The script does not read as the Power Query script of the profile: ${messageOf(e)}.`);
  }
  if (read.file !== 'data.csv' || read.delimiter !== ',' || read.encoding !== 65001)
    return fail(
      `The script reads ${JSON.stringify(read.file)} with the delimiter ${JSON.stringify(read.delimiter)} and the code page ${read.encoding}, not data.csv, "," and UTF-8 (65001).`,
    );
  if (read.columns !== o.columns.length || read.types.length !== o.columns.length)
    return fail(
      `The script reads ${read.columns} columns and types ${read.types.length}; data.csv has ${o.columns.length}.`,
    );
  for (const [i, c] of o.columns.entries()) {
    const got = read.types[i] as { name: string; type: string };
    const type = BI_TYPES[c.type].m;
    if (got.name !== c.header || got.type !== type)
      return fail(
        `The script gives ${JSON.stringify(got.name)} the type ${got.type}, where column ${i + 1} of data.csv is ${JSON.stringify(c.header)} of the type ${type}.`,
      );
  }
  if (read.culture !== 'en-US') return fail(`The script reads values as ${read.culture} writes them, not en-US.`);
  return check(
    'RB-BI-SCRIPT',
    true,
    `The Power Query script reads data.csv as UTF-8 CSV and gives each of its ${o.columns.length} columns its type, in order, reading values as en-US writes them.`,
    file,
  );
}

/** Reads the profile's three files back: data.csv, fields.csv and data.pq. */
export function readBi(parts: BiParts, expected: ExpectedShape, file: string, o: BiReadOptions): ValidationCheck[] {
  const prefix = file.slice(0, file.length - 'data.csv'.length);
  const data =
    parts.csv === undefined
      ? [check('RB-OPEN', false, 'The package has no data.csv.', file)]
      : readData(parts.csv, expected, file, o);
  return [
    ...data,
    readFields(parts.fields, `${prefix}fields.csv`, o),
    readScriptFile(parts.script, `${prefix}data.pq`, o),
  ];
}
