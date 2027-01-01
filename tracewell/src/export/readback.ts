/**
 * Read-back (SAD section 10.3): each data file is opened with the product readers, which are a
 * separate code path from the writers, re-typed from the manifest's column types, and compared
 * with the output view by row count, header, per-column digests and format-specific structure.
 */
import { tokenizeAll } from '@tw/formats-csv';
import { FGB_COLUMN, readFlatGeobuf, type FgbCrs, type FgbReadValue } from '@tw/formats-flatgeobuf';
import {
  GPKG_APPLICATION_ID,
  GPKG_USER_VERSION,
  envelopeOf,
  gpkgFeatures,
  gpkgTypeName,
  namedRows,
  readGeoPackage,
  readGpkgGeometry,
  type GpkgFile,
  type GpkgSrs,
  type SqlValue,
} from '@tw/formats-geopackage';
import { readGeoJsonAll } from '@tw/formats-geojson';
import { readKml } from '@tw/formats-kml';
import { PARQUET_TYPES, readParquet } from '@tw/formats-parquet';
import {
  PAGE_HEIGHT,
  PAGE_WIDTH,
  PDF_FONTS,
  pdfDate,
  readPdf,
  type PdfLayout,
  type PdfRead,
  type PdfReadText,
} from '@tw/formats-pdf';
import {
  numberFormatCode,
  openWorkbook,
  type XlsxCell,
  type XlsxColumnKind,
  type XlsxNumberFormat,
  type XlsxSheet,
  type XlsxWriteValue,
} from '@tw/formats-xlsx';
import { parseChecksumsFile, readZip, sha256Hex, type ZipReader } from '@tw/io';
import {
  canonicalJson,
  isDateCell,
  isDateTimeCell,
  schemas,
  type CellValue,
  type ColumnId,
  type ExportColumn,
  type ExportManifest,
  type Geometry,
  type JsonValue,
  type MethaneExportManifest,
  type RawField,
  type ValidationCheck,
} from '@tw/model';
import { columnDigest } from '@tw/table';
import { readBi, type BiParts, type BiReadOptions } from './bi-readback';
import { GPKG_TABLE, gpkgColumnType } from './geopackage';
import { parseHeader } from './profiles';
import type { ExpectedShape } from './shape';
import { SHAPE, geometryOfRecord } from './shapefile';
import { ShapefileFormatError, readDbf, readShp, readShx } from './shapefile-reader';
import { STATEMENT_CHECKSUMS } from './statement';
import { restoreFormula, retypeText } from './values';

type CheckId = ValidationCheck['id'];

function check(id: CheckId, ok: boolean, detail: string, file?: string): ValidationCheck {
  return file === undefined ? { id, ok, detail } : { id, ok, detail, file };
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Compares re-typed columns with the expected digests; undefined marks a value that did not re-type. */
function valuesCheck(columns: ExportColumn[], values: (CellValue | undefined)[][], file: string): ValidationCheck {
  const bad: string[] = [];
  columns.forEach((col, j) => {
    const vs = values[j] ?? [];
    if (vs.some((v) => v === undefined) || columnDigest(vs as CellValue[]) !== col.sha256) bad.push(col.header);
  });
  return bad.length === 0
    ? check('RB-VALUES', true, `All ${columns.length} columns match the output view exactly.`, file)
    : check('RB-VALUES', false, `These columns differ from the output view: ${bad.join(', ')}.`, file);
}

function headerCheck(expected: ExportColumn[], actual: string[], file: string): ValidationCheck {
  const want = expected.map((c) => c.header);
  const ok =
    actual.length === want.length &&
    actual.every((h, i) => {
      const a = parseHeader(h);
      const col = expected[i] as ExportColumn;
      return h === want[i] && a.name === col.name && a.unit === col.unit;
    });
  return ok
    ? check('RB-HEADER', true, 'One header row with the expected names, order and units.', file)
    : check('RB-HEADER', false, `The header reads ${JSON.stringify(actual)} instead of ${JSON.stringify(want)}.`, file);
}

function rowsCheck(actual: number, expected: number, file: string): ValidationCheck {
  return actual === expected
    ? check('RB-ROWS', true, `${actual} data rows, as in the output view.`, file)
    : check('RB-ROWS', false, `The file holds ${actual} data rows; the output view has ${expected}.`, file);
}

// ---------------------------------------------------------------------------------------------
// CSV

function readCsv(
  bytes: Uint8Array,
  expected: ExpectedShape,
  file: string,
  o: { neutralized?: boolean } = {},
): ValidationCheck[] {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (e) {
    return [check('RB-OPEN', false, `The file is not valid UTF-8: ${messageOf(e)}`, file)];
  }
  const checks: ValidationCheck[] = [];
  const hasBom = text.startsWith('﻿');
  let records;
  try {
    records = tokenizeAll(hasBom ? text.slice(1) : text, { delimiter: ',', quote: '"' });
  } catch (e) {
    return [check('RB-OPEN', false, `The file does not parse as CSV: ${messageOf(e)}`, file)];
  }
  checks.push(check('RB-OPEN', true, 'The file parses as RFC 4180 CSV.', file));
  const [head, ...data] = records;
  const width = head?.fields.length ?? 0;
  const ragged = data.filter((r) => r.fields.length !== width).length;
  checks.push(
    !hasBom && ragged === 0
      ? check(
          'RB-CSV-ENCODING',
          true,
          'UTF-8 without a byte-order mark; every row has the same number of fields.',
          file,
        )
      : check(
          'RB-CSV-ENCODING',
          false,
          [
            hasBom ? 'The file starts with a byte-order mark.' : '',
            ragged > 0 ? `${ragged} rows have a different number of fields.` : '',
          ]
            .filter((s) => s !== '')
            .join(' '),
          file,
        ),
  );
  checks.push(headerCheck(expected.columns, head?.fields ?? [], file));
  checks.push(rowsCheck(data.length, expected.rowCount, file));
  const restore = (text: string, col: ExportColumn) =>
    o.neutralized === true && col.type === 'string' ? restoreFormula(text) : text;
  const values = expected.columns.map((col, j) =>
    data.map((r) => retypeText(restore(r.fields[j] ?? '', col), col.type)),
  );
  checks.push(valuesCheck(expected.columns, values, file));
  return checks;
}

// ---------------------------------------------------------------------------------------------
// Parquet

/** Whether a value read from Parquet is a cell of the column's logical type. */
function fitsType(v: CellValue | undefined, type: ExportColumn['type']): boolean {
  if (v === null) return true;
  if (v === undefined) return false;
  switch (type) {
    case 'string':
      return typeof v === 'string';
    case 'number':
      return typeof v === 'number';
    case 'integer':
      return typeof v === 'number' && Number.isSafeInteger(v);
    case 'boolean':
      return typeof v === 'boolean';
    case 'date':
      return typeof v === 'object' && 'date' in v;
    case 'datetime':
      return typeof v === 'object' && 'datetime' in v;
    case 'geometry':
      return typeof v === 'object' && 'geometry' in v;
  }
}

async function readParquetFile(bytes: Uint8Array, expected: ExpectedShape, file: string): Promise<ValidationCheck[]> {
  let table;
  try {
    table = await readParquet(bytes);
  } catch (e) {
    return [check('RB-OPEN', false, `The file does not open as Apache Parquet: ${messageOf(e)}`, file)];
  }
  const checks: ValidationCheck[] = [check('RB-OPEN', true, 'The file opens as Apache Parquet.', file)];
  const wrong = expected.columns.flatMap((col, j) => {
    const got = table.columns[j];
    const want = PARQUET_TYPES[col.type];
    if (got === undefined || (got.physical === want.physical && want.annotations.includes(got.annotation))) return [];
    return [`${col.header} is ${got.physical}${got.annotation === null ? '' : ` ${got.annotation}`}`];
  });
  checks.push(
    wrong.length === 0
      ? check('RB-PARQUET-TYPES', true, 'Every column has the Parquet type of its logical type.', file)
      : check('RB-PARQUET-TYPES', false, `These columns have the wrong Parquet type: ${wrong.join('; ')}.`, file),
  );
  checks.push(
    headerCheck(
      expected.columns,
      table.columns.map((c) => c.name),
      file,
    ),
  );
  checks.push(rowsCheck(table.rowCount, expected.rowCount, file));
  const values = expected.columns.map((col, j) =>
    (table.values[j] ?? []).map((v) => (fitsType(v, col.type) ? v : undefined)),
  );
  checks.push(valuesCheck(expected.columns, values, file));
  return checks;
}

// ---------------------------------------------------------------------------------------------
// XLSX

function retypeXlsx(v: RawField, type: ExportColumn['type']): CellValue | undefined {
  if (v === null) return null;
  switch (type) {
    case 'integer':
    case 'number':
      return typeof v === 'number' ? v : undefined;
    case 'boolean':
      return typeof v === 'boolean' ? v : undefined;
    case 'date':
      return isDateCell(v)
        ? v
        : isDateTimeCell(v) && v.datetime.endsWith('T00:00:00.000Z')
          ? { date: v.datetime.slice(0, 10) }
          : undefined;
    case 'datetime':
      return isDateTimeCell(v) ? v : isDateCell(v) ? { datetime: `${v.date}T00:00:00.000Z` } : undefined;
    case 'string':
      return typeof v === 'string' ? v : undefined;
    case 'geometry':
      return typeof v === 'string' ? retypeText(v, 'geometry') : undefined;
  }
}

/** Data rows as dense arrays: rows without cells are omitted by the reader and come back empty. */
function denseRows(
  sheet: XlsxSheet,
  width: number,
): { rows: RawField[][]; cellTypes: (string | null)[][]; dates: boolean[][]; extra: number } {
  const last = sheet.rows.reduce((m, r) => Math.max(m, r.r), 0);
  const rows: RawField[][] = [];
  const cellTypes: (string | null)[][] = [];
  const dates: boolean[][] = [];
  for (let r = 1; r <= last; r++) {
    rows.push(new Array<RawField>(width).fill(null));
    cellTypes.push(new Array<string | null>(width).fill(null));
    dates.push(new Array<boolean>(width).fill(false));
  }
  let extra = 0;
  for (const row of sheet.rows) {
    if (row.r === 0) continue;
    for (const cell of row.cells) {
      if (cell.c >= width) {
        extra++;
        continue;
      }
      (rows[row.r - 1] as RawField[])[cell.c] = cell.v;
      (cellTypes[row.r - 1] as (string | null)[])[cell.c] = cell.t;
      (dates[row.r - 1] as boolean[])[cell.c] = cell.isDate;
    }
  }
  return { rows, cellTypes, dates, extra };
}

function readXlsx(
  bytes: Uint8Array,
  expected: ExpectedShape,
  file: string,
  o: { expectData: boolean; expectedLogRows: number },
): ValidationCheck[] {
  let book;
  try {
    book = openWorkbook(bytes);
  } catch (e) {
    return [check('RB-OPEN', false, `The workbook does not open: ${messageOf(e)}`, file)];
  }
  const checks: ValidationCheck[] = [check('RB-OPEN', true, 'The workbook opens.', file)];
  const names = book.sheets.map((s) => s.name);
  const required = [...(o.expectData ? ['Data'] : []), 'Report', 'Log'];
  const problems: string[] = required.filter((n) => !names.includes(n)).map((n) => `the ${n} sheet is missing`);

  if (names.includes('Log')) {
    const log = book.readSheet('Log');
    const logRows = log.rows.filter((r) => r.r > 0).length;
    if (logRows !== o.expectedLogRows)
      problems.push(`the Log sheet has ${logRows} entries instead of ${o.expectedLogRows}`);
  }

  if (o.expectData && names.includes('Data')) {
    const sheet = book.readSheet('Data');
    const width = expected.columns.length;
    if (sheet.frozen === null || sheet.frozen.r !== 1 || sheet.frozen.c !== 0)
      problems.push('the header is not frozen at A2');
    const f = sheet.autoFilter;
    if (f === null || f.s.r !== 0 || f.s.c !== 0 || f.e.c !== width - 1 || f.e.r !== expected.rowCount) {
      problems.push('the filter does not cover the header and every data row');
    }
    if (sheet.merges.length > 0) problems.push(`the Data sheet has ${sheet.merges.length} merged ranges`);

    const header =
      sheet.rows.find((r) => r.r === 0)?.cells.map((c) => (typeof c.v === 'string' ? c.v : String(c.v))) ?? [];
    checks.push(headerCheck(expected.columns, header, file));
    const dense = denseRows(sheet, width);
    const dataRows = Math.max(dense.rows.length, 0);
    checks.push(rowsCheck(dataRows <= expected.rowCount ? expected.rowCount : dataRows, expected.rowCount, file));
    if (dense.extra > 0) problems.push(`${dense.extra} cells lie outside the data columns`);

    const typeProblems: string[] = [];
    expected.columns.forEach((col, j) => {
      const numeric = col.type === 'number' || col.type === 'integer';
      const date = col.type === 'date' || col.type === 'datetime';
      dense.rows.forEach((row, i) => {
        const v = row[j];
        if (v === null || v === undefined) return;
        const t = dense.cellTypes[i]?.[j];
        if (numeric && (t !== 'n' || typeof v !== 'number')) typeProblems.push(`${col.header} row ${i + 2}`);
        if (date && dense.dates[i]?.[j] !== true) typeProblems.push(`${col.header} row ${i + 2}`);
      });
    });
    checks.push(
      typeProblems.length === 0
        ? check('RB-XLSX-TYPES', true, 'Numbers are stored as numbers and dates carry date formats.', file)
        : check(
            'RB-XLSX-TYPES',
            false,
            `Cells with the wrong storage type: ${typeProblems.slice(0, 5).join(', ')}${typeProblems.length > 5 ? ', …' : ''}.`,
            file,
          ),
    );
    const padded = Array.from(
      { length: expected.rowCount },
      (_, i) => dense.rows[i] ?? new Array<RawField>(width).fill(null),
    );
    const values = expected.columns.map((col, j) => padded.map((row) => retypeXlsx(row[j] ?? null, col.type)));
    checks.push(valuesCheck(expected.columns, values, file));
  }
  checks.push(
    problems.length === 0
      ? check(
          'RB-XLSX-STRUCTURE',
          true,
          `Sheets ${required.join(', ')} present${o.expectData ? '; header frozen at A2; filter over the data; no merged cells' : ''}.`,
          file,
        )
      : check('RB-XLSX-STRUCTURE', false, `Workbook structure problems: ${problems.join('; ')}.`, file),
  );
  return checks;
}

/** A sheet as it must read back: its columns and the values written in them. */
export interface ExpectedSheet {
  name: string;
  columns: readonly { header: string; kind: XlsxColumnKind; format?: XlsxNumberFormat | null }[];
  rows: readonly (readonly XlsxWriteValue[])[];
  /** The number formats of each row's cells, in place of the columns'. */
  rowFormats?: readonly (readonly (XlsxNumberFormat | null)[])[];
  /** Whether a filter covers its rows; one does unless this says not. */
  filtered?: boolean;
  /** The columns frozen beside its header; none without it. */
  page?: { frozenColumns: number };
}

/** Cells of one sheet that add up to a cell of another, by their 0-based rows and columns. */
export interface ExpectedAddition {
  sheet: string;
  column: number;
  from: number;
  to: number;
  total: { sheet: string; row: number; column: number };
}

/** A cell's A1 reference, from its 0-based row and column. */
function a1(r: number, c: number): string {
  let name = '';
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return `${name}${r + 1}`;
}

/** Whether a cell is stored as its column's kind is written: numbers, dates, booleans or text. */
function storedAs(kind: XlsxColumnKind, cell: XlsxCell): boolean {
  switch (kind) {
    case 'number':
    case 'integer':
      return cell.t === 'n' && !cell.isDate && typeof cell.v === 'number';
    case 'date':
    case 'datetime':
      return cell.t === 'n' && cell.isDate;
    case 'boolean':
      return cell.t === 'b';
    case 'string':
      return cell.t === 'inlineStr' || cell.t === 's' || cell.t === 'str';
  }
}

function sameValue(written: Exclude<XlsxWriteValue, null>, read: RawField): boolean {
  if (typeof written !== 'object') return read === written;
  if (isDateCell(written)) return isDateCell(read) && read.date === written.date;
  return isDateTimeCell(read) && read.datetime === written.datetime;
}

/**
 * How far the cells of a file, added up again, may be from their total, as a share of the sizes added
 * up: what adding the same doubles in another order may differ by, and far less than any figure shows.
 */
const ADDING = 1e-9;

/** Adds the file's own cells up again (decision D-52); `cells` are each sheet's, by row and column. */
function addedUp(
  additions: readonly ExpectedAddition[],
  cells: ReadonlyMap<string, ReadonlyMap<string, XlsxCell>>,
  file: string,
): ValidationCheck {
  const numberAt = (sheet: string, r: number, c: number) => {
    const v = cells.get(sheet)?.get(`${r}:${c}`)?.v;
    return typeof v === 'number' ? v : null;
  };
  const wrong: string[] = [];
  let added = 0;
  for (const { sheet, column, from, to, total } of additions) {
    let [n, sum, size] = [0, 0, 0];
    for (let r = from; r <= to; r++) {
      const v = numberAt(sheet, r, column);
      if (v === null) continue;
      n += 1;
      sum += v;
      size += Math.abs(v);
    }
    added += n;
    const stated = numberAt(total.sheet, total.row, total.column);
    const agrees = stated === null ? n === 0 : n > 0 && Math.abs(sum - stated) <= ADDING * size;
    if (!agrees) wrong.push(`${total.sheet}!${a1(total.row, total.column)}`);
  }
  if (additions.length === 0) return check('RB-REPORT-TOTALS', true, 'The report has no totals to add up again.', file);
  return wrong.length === 0
    ? check(
        'RB-REPORT-TOTALS',
        true,
        `The file's own cells add up again to its totals (sums: ${additions.length}, values added: ${added}).`,
        file,
      )
    : check(
        'RB-REPORT-TOTALS',
        false,
        `Totals that the file's own cells do not add up to: ${wrong.slice(0, 5).join(', ')}${wrong.length > 5 ? ', …' : ''}.`,
        file,
      );
}

/**
 * Reads back a workbook of typed sheets, each with its header frozen and a filter over its rows,
 * against the values written (an output of the methane reconciliation, decision D-40, or a daily or
 * monthly report, decision D-52): the sheets in order, every cell stored as its column's kind and
 * shown with its number format, every value as written, and with `additions` the cells added up again.
 */
function readWorkbookSheets(
  bytes: Uint8Array,
  file: string,
  sheets: readonly ExpectedSheet[],
  additions?: readonly ExpectedAddition[],
): ValidationCheck[] {
  let book;
  try {
    book = openWorkbook(bytes);
  } catch (e) {
    return [check('RB-OPEN', false, `The workbook does not open: ${messageOf(e)}`, file)];
  }
  const checks: ValidationCheck[] = [check('RB-OPEN', true, 'The workbook opens.', file)];
  const structure: string[] = [];
  const types: string[] = [];
  const values: string[] = [];
  const names = book.sheets.map((x) => x.name);
  const written = sheets.map((x) => x.name);
  if (names.length !== written.length || names.some((n, i) => n !== written[i])) {
    structure.push(`the sheets are ${names.join(', ')} where ${written.join(', ')} were written`);
  }
  let rows = 0;
  let cells = 0;
  const read = new Map<string, ReadonlyMap<string, XlsxCell>>();
  for (const s of sheets) {
    let sheet: XlsxSheet;
    try {
      sheet = book.readSheet(s.name);
    } catch (e) {
      structure.push(`the ${s.name} sheet cannot be read: ${messageOf(e)}`);
      continue;
    }
    const width = s.columns.length;
    const beside = s.page?.frozenColumns ?? 0;
    if (sheet.frozen === null || sheet.frozen.r !== 1 || sheet.frozen.c !== beside) {
      structure.push(`the header of the ${s.name} sheet is not frozen at ${a1(1, beside)}`);
    }
    const f = sheet.autoFilter;
    if (s.filtered === false) {
      if (f !== null) structure.push(`the ${s.name} sheet has a filter where none was written`);
    } else if (f === null || f.s.r !== 0 || f.s.c !== 0 || f.e.c !== width - 1 || f.e.r !== s.rows.length) {
      structure.push(`the filter of the ${s.name} sheet does not cover its header and rows`);
    }
    if (sheet.merges.length > 0) structure.push(`the ${s.name} sheet has ${sheet.merges.length} merged ranges`);
    const at = new Map<string, XlsxCell>();
    read.set(s.name, at);
    let stray = 0;
    for (const row of sheet.rows) {
      for (const cell of row.cells) {
        if (row.r > s.rows.length || cell.c >= width) stray++;
        else at.set(`${row.r}:${cell.c}`, cell);
      }
    }
    if (stray > 0) structure.push(`${stray} cells of the ${s.name} sheet lie outside its rows and columns`);
    const where = (r: number, c: number) => `${s.name}!${a1(r, c)}`;
    s.columns.forEach((col, c) => {
      const cell = at.get(`0:${c}`);
      if (cell === undefined || cell.v !== col.header) values.push(where(0, c));
    });
    s.rows.forEach((row, i) => {
      rows++;
      row.forEach((v, c) => {
        const cell = at.get(`${i + 1}:${c}`);
        if (v === null) {
          if (cell !== undefined && cell.v !== null) values.push(where(i + 1, c));
          return;
        }
        cells++;
        if (cell === undefined) {
          values.push(where(i + 1, c));
          return;
        }
        const col = s.columns[c];
        const format = s.rowFormats === undefined ? col?.format : s.rowFormats[i]?.[c];
        const shown = !format || cell.numFmt === numberFormatCode(format);
        if (!storedAs(col?.kind ?? 'string', cell) || !shown) types.push(where(i + 1, c));
        if (!sameValue(v, cell.v)) values.push(where(i + 1, c));
      });
    });
  }
  const listed = (refs: string[]) => `${refs.slice(0, 5).join(', ')}${refs.length > 5 ? ', …' : ''}`;
  const alike = sheets.every((s) => s.filtered !== false && (s.page?.frozenColumns ?? 0) === 0);
  checks.push(
    structure.length === 0
      ? check(
          'RB-XLSX-STRUCTURE',
          true,
          alike
            ? `Sheets ${written.join(', ')} in order, each with its header frozen at A2, a filter over its rows and no merged cells.`
            : `Sheets ${written.join(', ')} in order, with the frozen headers and columns and the filters they were given, and no merged cells.`,
          file,
        )
      : check('RB-XLSX-STRUCTURE', false, `Workbook structure problems: ${structure.join('; ')}.`, file),
  );
  checks.push(
    types.length === 0
      ? check('RB-XLSX-TYPES', true, 'Numbers are stored as numbers, dates carry date formats, and text is text.', file)
      : check('RB-XLSX-TYPES', false, `Cells with the wrong storage type: ${listed(types)}.`, file),
  );
  checks.push(
    values.length === 0
      ? check(
          'RB-XLSX-VALUES',
          true,
          `Every cell of the ${sheets.length} sheets reads back as written: ${rows} rows, ${cells} values.`,
          file,
        )
      : check('RB-XLSX-VALUES', false, `Cells that do not read back as written: ${listed(values)}.`, file),
  );
  if (additions !== undefined) checks.push(addedUp(additions, read, file));
  return checks;
}

// ---------------------------------------------------------------------------------------------
// GeoJSON

export interface GeoJsonReadOptions {
  geometryFrom: 'column' | 'latlon';
  /** The geometry column, when geometries come from one. */
  geometryColumn?: ColumnId;
  latHeader?: string;
  lonHeader?: string;
}

function retypeProperty(v: unknown, type: ExportColumn['type']): CellValue | undefined {
  if (v === null || v === undefined) return null;
  switch (type) {
    case 'integer':
    case 'number':
      return typeof v === 'number' ? v : undefined;
    case 'boolean':
      return typeof v === 'boolean' ? v : undefined;
    case 'string':
      return typeof v === 'string' ? v : undefined;
    default:
      return typeof v === 'string' ? retypeText(v, type) : undefined;
  }
}

function readGeoJson(
  bytes: Uint8Array,
  expected: ExpectedShape,
  file: string,
  o: GeoJsonReadOptions,
): ValidationCheck[] {
  let doc;
  let raw: unknown;
  try {
    doc = readGeoJsonAll(bytes);
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch (e) {
    return [check('RB-OPEN', false, `The file does not parse as GeoJSON: ${messageOf(e)}`, file)];
  }
  const checks: ValidationCheck[] = [check('RB-OPEN', true, 'The file parses as GeoJSON.', file)];
  const problems: string[] = [];
  const top = raw as { type?: unknown; crs?: unknown };
  if (top.type !== 'FeatureCollection') problems.push('the top level is not a FeatureCollection');
  if (top.crs !== undefined) problems.push('it has a crs member, which RFC 7946 removed');
  if (doc.features.length !== expected.rowCount)
    problems.push(`it has ${doc.features.length} features instead of ${expected.rowCount}`);

  const geometryCol = o.geometryFrom === 'column' ? expected.columns.find((c) => c.id === o.geometryColumn) : undefined;
  const props = expected.columns.filter((c) => c !== geometryCol);
  if (geometryCol !== undefined) {
    const geoms: CellValue[] = doc.features.map((f) =>
      f.geometry === null ? null : { geometry: f.geometry as never },
    );
    if (columnDigest(geoms) !== geometryCol.sha256)
      problems.push('the geometries or their coordinate order differ from the source');
  } else if (o.latHeader !== undefined && o.lonHeader !== undefined) {
    const lat = o.latHeader;
    const lon = o.lonHeader;
    const swapped = doc.features.filter((f) => {
      const y = f.properties[lat];
      const x = f.properties[lon];
      if (typeof x !== 'number' || typeof y !== 'number') return f.geometry !== null;
      const g = f.geometry as { type?: string; coordinates?: unknown } | null;
      const c = g?.coordinates as number[] | undefined;
      return g?.type !== 'Point' || c?.[0] !== x || c[1] !== y;
    }).length;
    if (swapped > 0) problems.push(`${swapped} points do not match their longitude/latitude columns in lon, lat order`);
  }
  checks.push(
    problems.length === 0
      ? check(
          'RB-GEOJSON-STRUCTURE',
          true,
          'An RFC 7946 FeatureCollection with one feature per row, no crs member and coordinates in the source order.',
          file,
        )
      : check('RB-GEOJSON-STRUCTURE', false, `GeoJSON structure problems: ${problems.join('; ')}.`, file),
  );

  const first = doc.features[0]?.properties ?? {};
  const keys = Object.keys(first);
  checks.push(
    doc.features.length === 0 ||
      headerSame(
        keys,
        props.map((c) => c.header),
      )
      ? check('RB-HEADER', true, 'Every property is present with the expected name and unit.', file)
      : check(
          'RB-HEADER',
          false,
          `The properties are ${JSON.stringify(keys)} instead of ${JSON.stringify(props.map((c) => c.header))}.`,
          file,
        ),
  );
  checks.push(rowsCheck(doc.features.length, expected.rowCount, file));
  const values = props.map((col) => doc.features.map((f) => retypeProperty(f.properties[col.header], col.type)));
  checks.push(valuesCheck(props, values, file));
  return checks;
}

function headerSame(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

// ---------------------------------------------------------------------------------------------
// KML

export interface KmlReadOptions {
  /** The name the Document must have: the dataset's. */
  documentName: string;
  /** The digest of the rows' geometries, in the form a reader takes back from KML. */
  geometrySha256: string;
}

const KML_NAMESPACE = 'http://www.opengis.net/kml/2.2';

function readKmlFile(bytes: Uint8Array, expected: ExpectedShape, file: string, o: KmlReadOptions): ValidationCheck[] {
  let doc;
  try {
    doc = readKml(bytes);
  } catch (e) {
    return [check('RB-OPEN', false, `The file does not parse as KML: ${messageOf(e)}.`, file)];
  }
  const checks: ValidationCheck[] = [check('RB-OPEN', true, 'The file parses as KML.', file)];
  const headers = expected.columns.map((c) => c.header);
  const problems: string[] = [];
  if (doc.root !== 'kml' || doc.namespace !== KML_NAMESPACE) problems.push('the root is not a KML 2.2 kml element');
  if (doc.documents !== 1) problems.push(`it has ${doc.documents} Document elements instead of one`);
  if (doc.name !== o.documentName) problems.push('the Document is not named after the dataset');
  if (doc.placemarks.length !== expected.rowCount) {
    problems.push(`it has ${doc.placemarks.length} placemarks instead of ${expected.rowCount}`);
  }
  const misnamed = doc.placemarks.filter(
    (p) =>
      !headerSame(
        p.data.map(([n]) => n),
        headers,
      ),
  ).length;
  if (misnamed > 0) problems.push(`${misnamed} placemarks do not hold the columns in order`);
  const doubled = doc.placemarks.filter((p) => p.geometries > 1).length;
  if (doubled > 0) problems.push(`${doubled} placemarks have more than one geometry`);
  checks.push(
    problems.length === 0
      ? check(
          'RB-KML-STRUCTURE',
          true,
          'A KML 2.2 document with one placemark per row, each holding the columns as extended data and at most one geometry.',
          file,
        )
      : check('RB-KML-STRUCTURE', false, `KML structure problems: ${problems.join('; ')}.`, file),
  );
  const keys = doc.placemarks[0]?.data.map(([n]) => n) ?? [];
  checks.push(
    doc.placemarks.length === 0 || headerSame(keys, headers)
      ? check('RB-HEADER', true, 'Every placemark holds the columns with the expected names and units, in order.', file)
      : check(
          'RB-HEADER',
          false,
          `The placemark data are ${JSON.stringify(keys)} instead of ${JSON.stringify(headers)}.`,
          file,
        ),
  );
  checks.push(rowsCheck(doc.placemarks.length, expected.rowCount, file));
  const values = expected.columns.map((col, j) =>
    doc.placemarks.map((p) => retypeText(p.data[j]?.[1] ?? '', col.type)),
  );
  checks.push(valuesCheck(expected.columns, values, file));
  const shapes: CellValue[] = doc.placemarks.map((p) => (p.geometry === null ? null : { geometry: p.geometry }));
  checks.push(
    columnDigest(shapes) === o.geometrySha256
      ? check('RB-KML-GEOMETRY', true, "Every placemark's geometry matches its row's, coordinate for coordinate.", file)
      : check('RB-KML-GEOMETRY', false, 'The placemark geometries differ from the geometries of the rows.', file),
  );
  return checks;
}

// ---------------------------------------------------------------------------------------------
// Shapefile

/** The files of a Shapefile, as the package names them; undefined for one that is missing. */
export interface ShapefileParts {
  shp: Uint8Array | undefined;
  shx: Uint8Array | undefined;
  dbf: Uint8Array | undefined;
  prj: Uint8Array | undefined;
  cpg: Uint8Array | undefined;
  fields: Uint8Array | undefined;
}

export interface ShapefileReadOptions {
  /** The .prj text the data's CRS has. */
  prj: string;
  /** The shape type of every record that has a shape. */
  shapeType: number;
  /** The digest of the rows' geometries, in the form a reader makes of the shapes. */
  geometrySha256: string;
}

function retypeDbf(text: string | null, type: ExportColumn['type']): CellValue | undefined {
  if (text === null) return null;
  switch (type) {
    case 'boolean':
      return /^[TtYy]$/.test(text) ? true : /^[FfNn]$/.test(text) ? false : text === '?' ? null : undefined;
    case 'date': {
      const m = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
      return m === null ? undefined : { date: `${m[1]}-${m[2]}-${m[3]}` };
    }
    default:
      return retypeText(text, type);
  }
}

/** The .dbf field type a column's values are written in. */
function dbfType(type: ExportColumn['type']): string {
  return type === 'integer' || type === 'number' ? 'N' : type === 'boolean' ? 'L' : type === 'date' ? 'D' : 'C';
}

function sameBox(a: readonly (number | null)[], b: readonly (number | null)[]): boolean {
  return a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
}

function readShapefile(parts: ShapefileParts, expected: ExpectedShape, o: ShapefileReadOptions): ValidationCheck[] {
  const file = 'data.shp';
  const missing = (['shp', 'shx', 'dbf', 'prj', 'cpg', 'fields'] as const).filter((k) => parts[k] === undefined);
  if (missing.length > 0) {
    const names = missing.map((k) => (k === 'fields' ? 'data.fields.csv' : `data.${k}`));
    return [check('RB-OPEN', false, `The Shapefile is incomplete: ${names.join(', ')} missing.`, file)];
  }
  const p = parts as Required<{ [K in keyof ShapefileParts]: Uint8Array }>;
  let shp;
  let shx;
  let dbf;
  let mapping: string[][];
  let where = 'data.shp';
  try {
    shp = readShp(p.shp);
    where = 'data.shx';
    shx = readShx(p.shx);
    where = 'data.dbf';
    dbf = readDbf(p.dbf);
    where = 'data.fields.csv';
    mapping = tokenizeAll(new TextDecoder('utf-8', { fatal: true }).decode(p.fields), {
      delimiter: ',',
      quote: '"',
    }).map((r) => r.fields);
  } catch (e) {
    const why = e instanceof ShapefileFormatError || e instanceof Error ? e.message : String(e);
    return [check('RB-OPEN', false, `The Shapefile does not parse: ${where}: ${why}.`, file)];
  }
  const checks: ValidationCheck[] = [check('RB-OPEN', true, 'The .shp, .shx, .dbf and field list parse.', file)];

  const problems: string[] = [];
  const type = (n: number) => `shape type ${n}`;
  if (shp.fileCode !== 9994 || shx.fileCode !== 9994) problems.push('a file code is not 9994');
  if (shp.version !== 1000) problems.push(`the version is ${shp.version}, not 1000`);
  if (shp.words * 2 !== p.shp.length) problems.push('the .shp length in its header is not its size');
  if (shx.words * 2 !== p.shx.length) problems.push('the .shx length in its header is not its size');
  if (shp.shapeType !== o.shapeType || shx.shapeType !== o.shapeType) {
    problems.push(`the files are of ${type(shp.shapeType)}, not ${type(o.shapeType)}`);
  }
  if (shx.entries.length !== shp.records.length) {
    problems.push(`the index has ${shx.entries.length} entries for ${shp.records.length} records`);
  }
  // Running bounds, folded as the writer folds them, so a large file needs no copy of its points.
  const bounds = (points: number[][], k: number): [number, number] => {
    let range: [number, number] = [Infinity, -Infinity];
    for (const q of points) range = [Math.min(range[0], q[k] as number), Math.max(range[1], q[k] as number)];
    return range;
  };
  let all: [number, number, number, number] | null = null;
  let heights: [number, number] | null = null;
  shp.records.forEach((r, i) => {
    if (r.number !== i + 1) problems.push(`record ${i + 1} is numbered ${r.number}`);
    const entry = shx.entries[i];
    if (entry !== undefined && (entry.offset !== r.offset || entry.words !== r.words)) {
      problems.push(`index entry ${i + 1} does not point at record ${i + 1}`);
    }
    if (r.shapeType !== SHAPE.null && r.shapeType !== o.shapeType) {
      problems.push(`record ${i + 1} is of ${type(r.shapeType)}`);
    }
    const own = r.record?.parts.flat() ?? [];
    if (own.length === 0) return;
    const [x0, x1] = bounds(own, 0);
    const [y0, y1] = bounds(own, 1);
    if (r.box !== null && !sameBox(r.box, [x0, y0, x1, y1])) {
      problems.push(`record ${i + 1} states a box that does not bound its points`);
    }
    all =
      all === null
        ? [x0, y0, x1, y1]
        : [Math.min(all[0], x0), Math.min(all[1], y0), Math.max(all[2], x1), Math.max(all[3], y1)];
    if (own[0]?.length === 3) {
      const [z0, z1] = bounds(own, 2);
      heights = heights === null ? [z0, z1] : [Math.min(heights[0], z0), Math.max(heights[1], z1)];
    }
  });
  if (!sameBox(shp.box, all ?? [0, 0, 0, 0])) problems.push('the header box does not bound the shapes');
  if (!sameBox(shp.zRange, heights ?? [0, 0])) problems.push('the header height range does not span the shapes');
  if (dbf.records !== shp.records.length) {
    problems.push(`the .dbf has ${dbf.records} records for ${shp.records.length} shapes`);
  }
  if (dbf.deleted > 0) problems.push(`${dbf.deleted} .dbf records are marked deleted`);
  if (!dbf.endMarker) problems.push('the .dbf does not end with 0x1A');
  const [head, ...rows] = mapping;
  if (head?.join(',') !== 'field,name,unit,type')
    problems.push('data.fields.csv does not start with field,name,unit,type');
  const names = dbf.fields.map((f) => f.name);
  if (rows.map((r) => r[0]).join('\u0000') !== names.join('\u0000')) {
    problems.push('the field names of data.fields.csv are not those of the .dbf');
  }
  expected.columns.forEach((col, j) => {
    const f = dbf.fields[j];
    if (f !== undefined && f.type !== dbfType(col.type)) problems.push(`field ${f.name} is of type ${f.type}`);
  });
  const prj = new TextDecoder().decode(p.prj);
  if (prj !== o.prj) problems.push('the .prj does not describe the coordinate reference system of the data');
  if (new TextDecoder().decode(p.cpg) !== 'UTF-8') problems.push('the .cpg does not declare UTF-8');
  checks.push(
    problems.length === 0
      ? check(
          'RB-SHP-STRUCTURE',
          true,
          `${shp.records.length} records of ${type(o.shapeType)} indexed by the .shx, as many .dbf records, boxes that bound the shapes, the .prj of the data's coordinate reference system and a UTF-8 .cpg.`,
          file,
        )
      : check('RB-SHP-STRUCTURE', false, `Shapefile structure problems: ${problems.slice(0, 5).join('; ')}.`, file),
  );
  const headers = rows.map((r) => ((r[2] ?? '') === '' ? (r[1] ?? '') : `${r[1] ?? ''} [${r[2] ?? ''}]`));
  checks.push(headerCheck(expected.columns, headers, 'data.fields.csv'));
  checks.push(rowsCheck(dbf.records, expected.rowCount, 'data.dbf'));
  const values = expected.columns.map((col, j) => dbf.rows.map((r) => retypeDbf(r[j] ?? null, col.type)));
  checks.push(valuesCheck(expected.columns, values, 'data.dbf'));
  const shapes: CellValue[] = shp.records.map((r) => {
    const g = geometryOfRecord(r.record, o.shapeType);
    return g === null ? null : { geometry: g };
  });
  checks.push(
    columnDigest(shapes) === o.geometrySha256 && shapes.length === expected.rowCount
      ? check('RB-SHP-GEOMETRY', true, "Every shape matches its row's geometry, coordinate for coordinate.", file)
      : check('RB-SHP-GEOMETRY', false, 'The shapes differ from the geometries of the rows.', file),
  );
  return checks;
}

// ---------------------------------------------------------------------------------------------
// FlatGeobuf

export interface FlatGeobufReadOptions {
  /** The name the header must have: the dataset's. */
  name: string;
  /** The geometry type the header must state: one every feature has, or Unknown for a mix. */
  geometryType: number;
  hasZ: boolean;
  crs: FgbCrs | null;
  /** The digest of the rows' geometries, in the form a reader takes back from FlatGeobuf. */
  geometrySha256: string;
}

const GEOMETRY_NAMES = [
  'Unknown',
  'Point',
  'LineString',
  'Polygon',
  'MultiPoint',
  'MultiLineString',
  'MultiPolygon',
  'GeometryCollection',
];

/** The FlatGeobuf column type a column's values are written in. */
function fgbType(type: ExportColumn['type']): number {
  switch (type) {
    case 'integer':
      return FGB_COLUMN.Long;
    case 'number':
      return FGB_COLUMN.Double;
    case 'boolean':
      return FGB_COLUMN.Bool;
    case 'date':
    case 'datetime':
      return FGB_COLUMN.DateTime;
    case 'geometry':
      return FGB_COLUMN.Json;
    case 'string':
      return FGB_COLUMN.String;
  }
}

function retypeFgb(v: FgbReadValue, type: ExportColumn['type']): CellValue | undefined {
  if (v === null) return null;
  switch (type) {
    case 'integer':
      return typeof v === 'number' && Number.isInteger(v) ? v : undefined;
    case 'number':
      return typeof v === 'number' ? v : undefined;
    case 'boolean':
      return typeof v === 'boolean' ? v : undefined;
    default:
      return typeof v === 'string' ? retypeText(v, type) : undefined;
  }
}

/** Every x and y of a geometry, as the envelope is folded. */
function eachXy(g: Geometry, visit: (x: number, y: number) => void): void {
  const walk = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === 'number') visit(c[0], c[1] as number);
    else for (const item of c) walk(item);
  };
  if (g.type === 'GeometryCollection') for (const m of g.geometries) eachXy(m, visit);
  else walk(g.coordinates);
}

function readFlatGeobufFile(
  bytes: Uint8Array,
  expected: ExpectedShape,
  file: string,
  o: FlatGeobufReadOptions,
): ValidationCheck[] {
  let doc;
  try {
    doc = readFlatGeobuf(bytes);
  } catch (e) {
    return [check('RB-OPEN', false, `The file does not parse as FlatGeobuf: ${messageOf(e)}.`, file)];
  }
  const checks: ValidationCheck[] = [check('RB-OPEN', true, 'The file parses as FlatGeobuf.', file)];
  const h = doc.header;
  const problems: string[] = [];
  const typeName = (n: number) => GEOMETRY_NAMES[n] ?? `type ${n}`;
  if (h.name !== o.name) problems.push('the header is not named after the dataset');
  if (h.featuresCount !== BigInt(doc.features.length)) {
    problems.push(`the header counts ${h.featuresCount} features and the file holds ${doc.features.length}`);
  }
  if (h.indexNodeSize !== 0) problems.push('the header declares a spatial index, which would reorder the rows');
  if (h.geometryType !== o.geometryType) {
    problems.push(`the header states ${typeName(h.geometryType)} geometries, not ${typeName(o.geometryType)}`);
  }
  if (h.hasZ !== o.hasZ) problems.push(o.hasZ ? 'the header does not declare heights' : 'the header declares heights');
  if (h.hasM || h.hasT || h.hasTM) problems.push('the header declares measures or times, which the data has none of');
  const crs = h.crs;
  if (o.crs === null ? crs !== null : crs?.org !== o.crs.org || crs.code !== o.crs.code || crs.name !== o.crs.name) {
    problems.push('the header does not record the coordinate reference system of the data by its EPSG code');
  }
  expected.columns.forEach((col, j) => {
    const c = h.columns[j];
    if (c !== undefined && c.type !== fgbType(col.type)) problems.push(`the column ${c.name} is of type ${c.type}`);
  });
  let box: number[] | null = null;
  let mistyped = 0;
  for (const f of doc.features) {
    if (f.geometry === null) continue;
    if (h.geometryType !== 0 && f.geometry.type !== typeName(h.geometryType)) mistyped++;
    eachXy(f.geometry, (x, y) => {
      box =
        box === null
          ? [x, y, x, y]
          : [
              Math.min(box[0] as number, x),
              Math.min(box[1] as number, y),
              Math.max(box[2] as number, x),
              Math.max(box[3] as number, y),
            ];
    });
  }
  if (mistyped > 0) problems.push(`${mistyped} features are not of the type the header states`);
  if (box === null ? h.envelope !== null : h.envelope === null || !sameBox(h.envelope, box)) {
    problems.push('the header envelope does not bound the geometries');
  }
  checks.push(
    problems.length === 0
      ? check(
          'RB-FGB-STRUCTURE',
          true,
          `A FlatGeobuf 3 file with ${doc.features.length} features in row order, no spatial index, typed columns, an envelope that bounds the geometries and the EPSG code of the data.`,
          file,
        )
      : check('RB-FGB-STRUCTURE', false, `FlatGeobuf structure problems: ${problems.slice(0, 5).join('; ')}.`, file),
  );
  checks.push(
    headerCheck(
      expected.columns,
      h.columns.map((c) => c.name),
      file,
    ),
  );
  checks.push(rowsCheck(doc.features.length, expected.rowCount, file));
  const values = expected.columns.map((col, j) =>
    doc.features.map((f) => retypeFgb(f.properties[j] ?? null, col.type)),
  );
  checks.push(valuesCheck(expected.columns, values, file));
  const shapes: CellValue[] = doc.features.map((f) => (f.geometry === null ? null : { geometry: f.geometry }));
  checks.push(
    columnDigest(shapes) === o.geometrySha256 && shapes.length === expected.rowCount
      ? check('RB-FGB-GEOMETRY', true, "Every feature's geometry matches its row's, coordinate for coordinate.", file)
      : check('RB-FGB-GEOMETRY', false, 'The feature geometries differ from the geometries of the rows.', file),
  );
  return checks;
}

// ---------------------------------------------------------------------------------------------
// Package

/** RB-PKG-CHECKSUMS: every entry is listed in CHECKSUMS.sha256 and matches its checksum. */
function checksumsCheck(reader: ZipReader): ValidationCheck {
  const problems: string[] = [];
  try {
    const sums = parseChecksumsFile(reader.readText('CHECKSUMS.sha256'));
    const listed = new Set(sums.map((s) => s.path));
    for (const s of sums) {
      if (!reader.has(s.path)) problems.push(`${s.path} is listed but missing`);
      else if (sha256Hex(reader.read(s.path)) !== s.sha256) problems.push(`${s.path} does not match its checksum`);
    }
    for (const p of reader.paths()) if (p !== 'CHECKSUMS.sha256' && !listed.has(p)) problems.push(`${p} is not listed`);
  } catch (e) {
    problems.push(`CHECKSUMS.sha256 cannot be read: ${messageOf(e)}`);
  }
  return problems.length === 0
    ? check('RB-PKG-CHECKSUMS', true, 'Every package entry matches CHECKSUMS.sha256 (sha256sum -c compatible).')
    : check('RB-PKG-CHECKSUMS', false, `Checksum problems: ${problems.join('; ')}.`);
}

function readPackage(zip: Uint8Array, manifest: ExportManifest): ValidationCheck[] {
  let reader;
  try {
    reader = readZip(zip);
  } catch (e) {
    return [check('RB-PKG-CHECKSUMS', false, `The package does not open: ${messageOf(e)}`)];
  }
  const checks: ValidationCheck[] = [checksumsCheck(reader)];

  const contents: string[] = [];
  try {
    const parsed = schemas.exportManifest.safeParse(JSON.parse(reader.readText('manifest.json')));
    if (!parsed.success)
      contents.push(`manifest.json does not validate (${parsed.error.issues[0]?.message ?? 'invalid'})`);
  } catch (e) {
    contents.push(`manifest.json cannot be read: ${messageOf(e)}`);
  }
  try {
    const readme = reader.readText('README.txt');
    for (const s of manifest.sources)
      if (!readme.includes(s.fileId)) contents.push(`the README does not list ${s.name} and its SHA-256`);
    for (const r of manifest.rulePacks)
      if (!readme.includes(`${r.id} ${r.version}`)) contents.push(`the README does not list the rule pack ${r.id}`);
    if (!readme.includes('OPEN WARNINGS')) contents.push('the README does not list the open warnings');
  } catch (e) {
    contents.push(`README.txt cannot be read: ${messageOf(e)}`);
  }
  for (const f of manifest.files) if (!reader.has(f.path)) contents.push(`${f.path} is missing`);
  checks.push(
    contents.length === 0
      ? check(
          'RB-PKG-CONTENTS',
          true,
          'The manifest validates and the README lists every source with its checksum, the rule packs and the open warnings.',
        )
      : check('RB-PKG-CONTENTS', false, `Package contents problems: ${contents.join('; ')}.`),
  );
  return checks;
}

// ---------------------------------------------------------------------------------------------
// JSON

/** The canonical JSON of a parsed value, or null for one canonical JSON cannot write. */
function canonicalOf(v: unknown): string | null {
  try {
    return canonicalJson(v as JsonValue);
  } catch {
    return null;
  }
}

/**
 * RB-JSON-CONTENT (SAD decision D-40): a JSON file of the verifier package parses as the canonical
 * JSON written, and its SHA-256 is the one the manifest gives.
 */
function readJsonFile(bytes: Uint8Array, file: string, o: { json: JsonValue; sha256: string }): ValidationCheck[] {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (e) {
    return [check('RB-JSON-CONTENT', false, `The file is not valid UTF-8: ${messageOf(e)}`, file)];
  }
  let read: unknown;
  try {
    read = JSON.parse(text);
  } catch (e) {
    return [check('RB-JSON-CONTENT', false, `The file does not parse as JSON: ${messageOf(e)}`, file)];
  }
  const written = canonicalJson(o.json);
  const problems: string[] = [];
  if (canonicalOf(read) !== written) problems.push('it does not hold the values written');
  else if (text !== written) problems.push('it is not written as canonical JSON');
  if (sha256Hex(bytes) !== o.sha256) problems.push('its SHA-256 is not the one the manifest gives');
  return [
    problems.length === 0
      ? check(
          'RB-JSON-CONTENT',
          true,
          'The file parses as the canonical JSON written, with the SHA-256 the manifest gives.',
          file,
        )
      : check('RB-JSON-CONTENT', false, `The file differs from the JSON written: ${problems.join('; ')}.`, file),
  ];
}

/**
 * Reads a methane output's package back (SAD decision D-40): its checksums, a manifest that
 * validates and is the one written, a README that names the reconciliation's SHA-256, every source
 * file's, every rule-pack and the open warnings, and every file the manifest lists; a source file
 * the verifier package holds must be the original byte for byte, its SHA-256 the name of its folder.
 */
function readMethanePackage(zip: Uint8Array, manifest: MethaneExportManifest): ValidationCheck[] {
  let reader;
  try {
    reader = readZip(zip);
  } catch (e) {
    return [check('RB-PKG-CHECKSUMS', false, `The package does not open: ${messageOf(e)}`)];
  }
  const checks: ValidationCheck[] = [checksumsCheck(reader)];
  const contents: string[] = [];
  try {
    const read: unknown = JSON.parse(reader.readText('manifest.json'));
    const parsed = schemas.methaneExportManifest.safeParse(read);
    if (!parsed.success) {
      contents.push(`manifest.json does not validate (${parsed.error.issues[0]?.message ?? 'invalid'})`);
    } else if (canonicalJson(read as JsonValue) !== canonicalJson(manifest as unknown as JsonValue)) {
      contents.push('manifest.json does not validate (it differs from the manifest written)');
    }
  } catch (e) {
    contents.push(`manifest.json cannot be read: ${messageOf(e)}`);
  }
  try {
    const readme = reader.readText('README.txt');
    if (!readme.includes(manifest.reconciliation.sha256)) {
      contents.push("the README does not give the reconciliation's SHA-256");
    }
    for (const d of manifest.datasets) {
      if (d.source !== null && !readme.includes(d.source.fileId)) {
        contents.push(`the README does not list ${d.source.name} and its SHA-256`);
      }
    }
    for (const r of manifest.rulePacks) {
      if (!readme.includes(`${r.id} ${r.version}`)) contents.push(`the README does not list the rule pack ${r.id}`);
    }
    if (!readme.includes('OPEN WARNINGS')) contents.push('the README does not list the open warnings');
  } catch (e) {
    contents.push(`README.txt cannot be read: ${messageOf(e)}`);
  }
  let originals = 0;
  for (const f of manifest.files) {
    if (!reader.has(f.path)) contents.push(`${f.path} is missing`);
    else if (f.role === 'original') {
      originals++;
      if (sha256Hex(reader.read(f.path)) !== f.path.split('/')[1]) {
        contents.push(`${f.path} is not byte for byte the source file its folder names`);
      }
    }
  }
  checks.push(
    contents.length === 0
      ? check(
          'RB-PKG-CONTENTS',
          true,
          originals === 0
            ? "The manifest validates and the README gives the reconciliation's SHA-256, every source file's, the rule packs and the open warnings."
            : "The manifest validates, the README gives the reconciliation's SHA-256, every source file's, the rule packs and the open warnings, and every source file is in the package byte for byte.",
        )
      : check('RB-PKG-CONTENTS', false, `Package contents problems: ${contents.join('; ')}.`),
  );
  return checks;
}

// ---------------------------------------------------------------------------------------------
// GeoPackage

export interface GeoPackageReadOptions {
  /** The name gpkg_contents must give the layer: the dataset's. */
  identifier: string;
  /** The time gpkg_contents must give as the layer's last change: the export's. */
  lastChange: string;
  /** The row gpkg_spatial_ref_sys must hold for the data. */
  srs: GpkgSrs | null;
  fid: string;
  geom: string;
  /** The type gpkg_geometry_columns must state, and every geometry have unless it is GEOMETRY. */
  geometryType: string;
  z: 0 | 1 | 2;
  /** The digest of the rows' geometries, in the form a reader takes back from a GeoPackage. */
  geometrySha256: string;
}

function retypeGpkg(v: SqlValue, type: ExportColumn['type']): CellValue | undefined {
  if (v === null) return null;
  switch (type) {
    case 'integer':
      return typeof v === 'bigint' && v >= -(2n ** 53n) + 1n && v <= 2n ** 53n - 1n ? Number(v) : undefined;
    case 'number':
      return typeof v === 'number' ? v : undefined;
    case 'boolean':
      return v === 0n ? false : v === 1n ? true : undefined;
    default:
      return typeof v === 'string' ? retypeText(v, type) : undefined;
  }
}

function readGeoPackageFile(
  bytes: Uint8Array,
  expected: ExpectedShape,
  file: string,
  o: GeoPackageReadOptions,
): ValidationCheck[] {
  let gpkg: GpkgFile;
  try {
    gpkg = readGeoPackage(bytes);
  } catch (e) {
    return [check('RB-OPEN', false, `The file does not open as a GeoPackage: ${messageOf(e)}.`, file)];
  }
  const checks: ValidationCheck[] = [check('RB-OPEN', true, 'The file opens as an SQLite database.', file)];
  const problems: string[] = [];
  if (gpkg.applicationId !== GPKG_APPLICATION_ID) problems.push('the database is not marked as a GeoPackage');
  if (gpkg.userVersion !== GPKG_USER_VERSION)
    problems.push(`the database states version ${gpkg.userVersion}, not 10200`);
  const systems = new Map(gpkg.srs.map((s) => [s.id, s]));
  for (const id of [-1, 0, 4326]) if (!systems.has(id)) problems.push(`gpkg_spatial_ref_sys has no row ${id}`);
  const srs = o.srs === null ? undefined : systems.get(o.srs.id);
  if (
    o.srs === null ||
    srs === undefined ||
    srs.organization !== 'EPSG' ||
    srs.code !== o.srs.code ||
    srs.definition !== o.srs.definition
  ) {
    problems.push('gpkg_spatial_ref_sys does not describe the coordinate reference system of the data');
  }
  const layer = gpkg.layers.length === 1 ? gpkg.layers[0] : undefined;
  if (layer === undefined) {
    problems.push(`gpkg_contents lists ${gpkg.layers.length} tables, not one`);
    return [
      ...checks,
      check('RB-GPKG-STRUCTURE', false, `GeoPackage structure problems: ${problems.join('; ')}.`, file),
    ];
  }
  const srsId = o.srs?.id ?? null;
  if (layer.table !== GPKG_TABLE || layer.dataType !== 'features')
    problems.push('gpkg_contents does not list the feature table');
  if (layer.identifier !== o.identifier) problems.push('the layer is not named after the dataset');
  if (layer.lastChange !== o.lastChange) problems.push('the last change of the layer is not the time of the export');
  if (layer.srsId !== srsId) problems.push('gpkg_contents does not give the layer the system of the data');
  const g = layer.geometry;
  if (g === null || g.column !== o.geom || g.type !== o.geometryType || g.srsId !== srsId || g.z !== o.z || g.m !== 0) {
    problems.push('gpkg_geometry_columns does not describe the geometry column as written');
  }
  const [fid, geom, ...fields] = layer.columns;
  if (fid === undefined || !fid.rowid || fid.name !== o.fid)
    problems.push(`the first column is not the feature ID "${o.fid}"`);
  if (geom === undefined || geom.name !== o.geom || geom.type !== o.geometryType) {
    problems.push(`the second column is not the geometry column "${o.geom}" of type ${o.geometryType}`);
  }
  expected.columns.forEach((col, j) => {
    const c = fields[j];
    if (c !== undefined && c.type !== gpkgColumnType(col.type))
      problems.push(`the field ${c.name} is declared ${c.type}`);
  });
  const values: (CellValue | undefined)[][] = expected.columns.map(() => []);
  const shapes: CellValue[] = [];
  let count = 0;
  let outOfOrder = 0;
  let otherSystem = 0;
  let mistyped = 0;
  let misboxed = 0;
  let box: number[] | null = null;
  try {
    for (const f of gpkgFeatures(gpkg, layer)) {
      count++;
      if (f.fid !== BigInt(count)) outOfOrder++;
      expected.columns.forEach((col, j) => values[j]?.push(retypeGpkg(f.values[j] ?? null, col.type)));
      if (f.blob === null) {
        shapes.push(null);
        continue;
      }
      const read = readGpkgGeometry(f.blob);
      if (read.srsId !== srsId) otherSystem++;
      if (o.geometryType !== 'GEOMETRY' && gpkgTypeName(read.geometry.type) !== o.geometryType) mistyped++;
      const env = envelopeOf(read.geometry);
      const fits =
        read.empty === (env === null) &&
        (read.envelope === null
          ? env === null || read.geometry.type === 'Point'
          : env !== null && sameBox(read.envelope, env));
      if (!fits) misboxed++;
      if (env !== null) {
        box =
          box === null
            ? [env[0], env[2], env[1], env[3]]
            : [
                Math.min(box[0] as number, env[0]),
                Math.min(box[1] as number, env[2]),
                Math.max(box[2] as number, env[1]),
                Math.max(box[3] as number, env[3]),
              ];
      }
      shapes.push({ geometry: read.geometry });
    }
  } catch (e) {
    problems.push(`the features do not read: ${messageOf(e)}`);
  }
  if (outOfOrder > 0) problems.push('the feature IDs are not 1, 2, 3… in row order');
  if (otherSystem > 0) problems.push(`${otherSystem} geometries name another system`);
  if (mistyped > 0) problems.push(`${mistyped} geometries are not of the type the layer states`);
  if (misboxed > 0) problems.push(`${misboxed} geometries carry an envelope or empty flag that does not fit them`);
  if (!sameBox(layer.extent, box ?? [null, null, null, null]))
    problems.push('the extent of the layer does not bound its geometries');
  const sequence = [...namedRows(gpkg, 'sqlite_sequence')];
  const counted =
    sequence.length === 1 && sequence[0]?.get('name') === GPKG_TABLE && sequence[0]?.get('seq') === BigInt(count);
  if (count > 0 ? !counted : sequence.length > 0) problems.push('sqlite_sequence does not hold the last feature ID');
  checks.push(
    problems.length === 0
      ? check(
          'RB-GPKG-STRUCTURE',
          true,
          `A GeoPackage 1.2 with one layer of ${count} features in row order, typed fields, the system of the data by its EPSG code and Well-Known Text, and an extent that bounds the geometries.`,
          file,
        )
      : check('RB-GPKG-STRUCTURE', false, `GeoPackage structure problems: ${problems.slice(0, 5).join('; ')}.`, file),
  );
  checks.push(
    headerCheck(
      expected.columns,
      fields.map((c) => c.name),
      file,
    ),
  );
  checks.push(rowsCheck(count, expected.rowCount, file));
  checks.push(valuesCheck(expected.columns, values, file));
  checks.push(
    columnDigest(shapes) === o.geometrySha256 && shapes.length === expected.rowCount
      ? check('RB-GPKG-GEOMETRY', true, "Every feature's geometry matches its row's, coordinate for coordinate.", file)
      : check('RB-GPKG-GEOMETRY', false, 'The feature geometries differ from the geometries of the rows.', file),
  );
  return checks;
}

export interface PdfReadOptions {
  /** The pages as laid out before they were written. */
  layout: PdfLayout;
  /** Checksums the report must name, each a line of its own: the data's, the sources', the rule packs' and the columns'. */
  checksums: string[];
  /** Whose checksums they are, as RB-PDF-CONTENT says when all are named; a dataset report's by default. */
  named?: string;
}

/** Whose checksums a dataset's report names (RB-PDF-CONTENT). */
export const DATASET_CHECKSUMS = "the data's, the sources', the rule packs' and the columns'";

/**
 * Reads report.pdf back (SAD decision D-25): it opens as a PDF with a sound cross-reference table
 * and page tree; its pages are A4 in the three standard fonts, with the document information laid
 * out; every line reads back as laid out, in its font, size and place; and it names every checksum.
 */
function readPdfFile(bytes: Uint8Array, file: string, o: PdfReadOptions): ValidationCheck[] {
  let read: PdfRead;
  try {
    read = readPdf(bytes);
  } catch (e) {
    return [check('RB-OPEN', false, `The file does not open as a PDF: ${messageOf(e)}`, file)];
  }
  const pages = o.layout.pages.length;
  const checks = [
    check('RB-OPEN', true, `The file opens as a PDF ${read.version} document of ${read.pages.length} pages.`, file),
  ];

  const problems: string[] = [];
  if (read.pages.length !== pages) problems.push(`it has ${read.pages.length} pages where ${pages} were laid out`);
  if (read.pages.some((p) => p.mediaBox.join(' ') !== `0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}`))
    problems.push('a page is not A4');
  const fonts = Object.fromEntries(
    PDF_FONTS.map((f) => [f.resource, { baseFont: f.baseFont, encoding: 'WinAnsiEncoding' }]),
  );
  if (read.pages.some((p) => JSON.stringify(p.fonts) !== JSON.stringify(fonts)))
    problems.push('a page does not use the three standard fonts in WinAnsiEncoding');
  const info = o.layout.info;
  const expectedInfo: [string, string][] = [
    ['Title', info.title],
    ['Author', info.author],
    ['Subject', info.subject],
    ['Creator', info.creator],
    ['CreationDate', pdfDate(info.created)],
  ];
  for (const [key, value] of expectedInfo) {
    if (read.info[key] !== value) problems.push(`its ${key} is not "${value}"`);
  }
  checks.push(
    check(
      'RB-PDF-STRUCTURE',
      problems.length === 0,
      problems.length === 0
        ? `${pages} A4 pages in the standard fonts, with the title "${info.title}".`
        : `The report's structure differs: ${problems.join('; ')}.`,
      file,
    ),
  );

  const base = Object.fromEntries(PDF_FONTS.map((f) => [f.font, f.baseFont]));
  const same = (a: PdfReadText | undefined, b: PdfReadText | undefined) =>
    a !== undefined &&
    b !== undefined &&
    a.font === b.font &&
    a.size === b.size &&
    a.x === b.x &&
    a.y === b.y &&
    a.text === b.text;
  let mismatch: string | null = null;
  let lines = 0;
  o.layout.pages.forEach((page, p) => {
    const expected = page.items.flatMap((i): PdfReadText[] =>
      i.kind === 'text' ? [{ font: base[i.font] ?? '', size: i.size, x: i.x, y: i.y, text: i.text }] : [],
    );
    const found = read.pages[p]?.texts ?? [];
    lines += expected.length;
    for (let k = 0; k < Math.max(expected.length, found.length) && mismatch === null; k++) {
      if (!same(expected[k], found[k])) {
        mismatch = `page ${p + 1}, line ${k + 1}: expected "${expected[k]?.text ?? '(nothing)'}", found "${found[k]?.text ?? '(nothing)'}"`;
      }
    }
  });
  checks.push(
    check(
      'RB-PDF-TEXT',
      mismatch === null,
      mismatch === null
        ? `All ${lines} lines read back as laid out, each in its font, size and place.`
        : `A line differs from the layout: ${mismatch}.`,
      file,
    ),
  );

  const shown = new Set(read.pages.flatMap((p) => p.texts.map((t) => t.text)));
  const missing = o.checksums.filter((c) => !shown.has(c));
  checks.push(
    check(
      'RB-PDF-CONTENT',
      missing.length === 0,
      missing.length === 0
        ? `The report names all ${o.checksums.length} checksums: ${o.named ?? DATASET_CHECKSUMS}.`
        : `${missing.length} of the ${o.checksums.length} checksums are missing from the report, the first ${missing[0] ?? ''}.`,
      file,
    ),
  );
  return checks;
}

/**
 * Reads the emissions statements back (SAD decision D-57), each as a report's PDF is. What holds for
 * them all is said once; a check that fails names the statement it failed for.
 */
function readStatements(
  statements: readonly { file: string; bytes: Uint8Array; layout: PdfLayout }[],
  checksums: string[],
): ValidationCheck[] {
  const read = statements.map((s) =>
    readPdfFile(s.bytes, s.file, { layout: s.layout, checksums, named: STATEMENT_CHECKSUMS }),
  );
  const [only] = read;
  if (only !== undefined && statements.length === 1) return only;
  const pages = statements.flatMap((s) => s.layout.pages);
  const lines = pages.reduce((n, p) => n + p.items.filter((i) => i.kind === 'text').length, 0);
  const passed = [
    ['RB-OPEN', `Every statement opens as a PDF document; they have ${pages.length} pages in all.`],
    ['RB-PDF-STRUCTURE', 'Each has A4 pages in the standard fonts and the title of its cargo.'],
    ['RB-PDF-TEXT', `All ${lines} lines read back as laid out, each in its font, size and place.`],
    ['RB-PDF-CONTENT', `Each names all ${checksums.length} checksums: ${STATEMENT_CHECKSUMS}.`],
  ] as const;
  const joined = passed.map(([id, detail]) => {
    const failed = read.flatMap((checks) => checks.filter((c) => c.id === id && !c.ok));
    const [first] = failed;
    return first === undefined
      ? check(id, true, detail, `${statements.length} statements`)
      : check(id, false, `${failed.length} of the statements failed, the first: ${first.detail}`, first.file ?? '');
  });
  // Nothing is said of the pages of statements when one of them has none that can be read.
  return joined[0]?.ok === false ? joined.slice(0, 1) : joined;
}

export const readBack: {
  csv(bytes: Uint8Array, expected: ExpectedShape, file: string, o?: { neutralized?: boolean }): ValidationCheck[];
  bi(parts: BiParts, expected: ExpectedShape, file: string, o: BiReadOptions): ValidationCheck[];
  parquet(bytes: Uint8Array, expected: ExpectedShape, file: string): Promise<ValidationCheck[]>;
  xlsx(
    bytes: Uint8Array,
    expected: ExpectedShape,
    file: string,
    o: { expectData: boolean; expectedLogRows: number },
  ): ValidationCheck[];
  geojson(bytes: Uint8Array, expected: ExpectedShape, file: string, o: GeoJsonReadOptions): ValidationCheck[];
  shapefile(parts: ShapefileParts, expected: ExpectedShape, o: ShapefileReadOptions): ValidationCheck[];
  kml(bytes: Uint8Array, expected: ExpectedShape, file: string, o: KmlReadOptions): ValidationCheck[];
  flatgeobuf(bytes: Uint8Array, expected: ExpectedShape, file: string, o: FlatGeobufReadOptions): ValidationCheck[];
  geopackage(bytes: Uint8Array, expected: ExpectedShape, file: string, o: GeoPackageReadOptions): ValidationCheck[];
  pdf(bytes: Uint8Array, file: string, o: PdfReadOptions): ValidationCheck[];
  statements(
    statements: readonly { file: string; bytes: Uint8Array; layout: PdfLayout }[],
    checksums: string[],
  ): ValidationCheck[];
  workbook(
    bytes: Uint8Array,
    file: string,
    sheets: readonly ExpectedSheet[],
    additions?: readonly ExpectedAddition[],
  ): ValidationCheck[];
  json(bytes: Uint8Array, file: string, o: { json: JsonValue; sha256: string }): ValidationCheck[];
  package(zip: Uint8Array, manifest: ExportManifest): ValidationCheck[];
  methanePackage(zip: Uint8Array, manifest: MethaneExportManifest): ValidationCheck[];
} = Object.freeze({
  csv: readCsv,
  bi: readBi,
  parquet: readParquetFile,
  xlsx: readXlsx,
  geojson: readGeoJson,
  shapefile: readShapefile,
  kml: readKmlFile,
  flatgeobuf: readFlatGeobufFile,
  geopackage: readGeoPackageFile,
  pdf: readPdfFile,
  statements: readStatements,
  workbook: readWorkbookSheets,
  json: readJsonFile,
  package: readPackage,
  methanePackage: readMethanePackage,
});
