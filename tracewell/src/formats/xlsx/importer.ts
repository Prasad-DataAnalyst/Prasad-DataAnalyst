/**
 * The XLSX Importer used by ingest. A workbook is a ZIP whose central directory sits at its end, so
 * both sniff() and read() load the whole file (under the reader's size guard) rather than the
 * first MiB.
 *
 * sniff() lists every sheet with its tables, picks the first visible sheet that has a data table
 * (at least two columns and two rows of data) and that sheet's data table with the most rows of
 * data, falling back to the first visible sheet with any table and its first table, and returns the
 * table's flattened header as a single header row (detect then reads units from the brackets).
 * read() emits the data rows of the chosen table with their 1-based sheet row as source locator. A
 * value merged across several data cells is repeated in each of them, as the sheet shows it; fully
 * blank rows inside a table are skipped.
 *
 * Daily reports (SAD decision D-48): when other visible sheets hold a data table with the chosen
 * table's columns, sniff() reads them all as one dataset, in workbook order, adds a column naming
 * each row's report date (or its sheet) and leaves out each table's totals row (stack.ts).
 */
import {
  BATCH_ROWS,
  detection,
  SHEET_ROW_STRIDE,
  type ByteSource,
  type Detection,
  type FormatOptions,
  type ImportNote,
  type Importer,
  type JsonValue,
  type RawBatch,
  type RawField,
  type RawRow,
  type ReadContext,
  type SheetInfo,
  type SniffResult,
  type XlsxOptions,
  tx,
} from '@tw/model';
import { invalidArgument, throwIfAborted } from './errors';
import { isBlank, SheetGrid } from './grid';
import { blockFor, headerNotes, otherTableNote, tablesIn, type ChosenHeader } from './layout';
import { formatCellRef, formatRange, MAX_COLS, MAX_ROWS } from './refs';
import {
  alikeSheets,
  alikeTableIndex,
  defaultTableIndex,
  emptyAlike,
  isDataTable,
  reportDateCell,
  totalsRowOf,
  type SheetLayout,
  type TableColumns,
} from './stack';
import type { TableBlock, XlsxSheet, XlsxWorkbook } from './types';
import { openWorkbook } from './workbook';

/** Rows in a preview sample (SniffResult.sampleRows). */
const SAMPLE_ROWS = 1000;
/** Cells filled from merged data ranges; beyond this a merge keeps its value in its first cell only. */
const MAX_MERGE_FILL_CELLS = 5_000_000;
/** Sheet names an evidence text lists before it counts the rest. */
const NAMES_LISTED = 5;

async function allBytes(src: ByteSource): Promise<Uint8Array> {
  return src.slice(0, src.size);
}

function layoutOf(book: XlsxWorkbook, name: string): SheetLayout {
  const sheet = book.readSheet(name);
  const grid = new SheetGrid(sheet);
  return { sheet, grid, tables: tablesIn(grid) };
}

function sheetInfo(layout: SheetLayout): SheetInfo {
  return {
    name: layout.sheet.name,
    state: layout.sheet.state,
    dimension: layout.sheet.dimension,
    tables: layout.tables.map((t) => ({
      range: formatRange(t.range),
      headerRows: t.headerRows[1] - t.headerRows[0] + 1,
    })),
    defaultTable: defaultTableIndex(layout),
  };
}

function hasDataTable(l: SheetLayout): boolean {
  return l.tables.some((t) => isDataTable(l.grid, t));
}

/**
 * The first visible sheet with a data table, else the first visible sheet with a table, else the
 * first visible sheet with any value, else the first sheet.
 */
function defaultSheet(layouts: readonly SheetLayout[]): SheetLayout | undefined {
  const visible = layouts.filter((l) => l.sheet.state === 'visible');
  return (
    visible.find(hasDataTable) ??
    visible.find((l) => l.tables.length > 0) ??
    visible.find((l) => l.sheet.rows.length > 0) ??
    visible[0] ??
    layouts[0]
  );
}

/** Quoted sheet names, the first few, then how many more. */
function namesText(names: readonly string[]): string {
  const quoted = names.slice(0, NAMES_LISTED).map((n) => `"${n}"`);
  const more = names.length - quoted.length;
  return more > 0 ? `${quoted.join(', ')} and ${more} more` : quoted.join(', ');
}

// ---------------------------------------------------------------------------------------------
// Detections
//
// The keys follow the CSV importer where they mean the same thing: skipLines is the 0-based sheet
// row of the first header row and headerRows counts every header row, a units row included.

function sheetDetection(chosen: SheetLayout, layouts: readonly SheetLayout[]): Detection<JsonValue> {
  const name = chosen.sheet.name;
  if (layouts.length === 1) {
    return detection(name, 'high', 'only-sheet', `The workbook has one sheet, "${name}".`);
  }
  const others = layouts
    .filter((l) => l !== chosen)
    .map((l) => `"${l.sheet.name}"${l.sheet.state === 'visible' ? '' : ` (${l.sheet.state})`}`)
    .join(', ');
  if (chosen.tables.length === 0) {
    return detection(
      name,
      'low',
      'no-table',
      `No visible sheet holds a table; the workbook also has ${others}.`,
      'default',
    );
  }
  const rivals = layouts.filter((l) => l !== chosen && l.sheet.state === 'visible' && l.tables.length > 0);
  if (rivals.length === 0) {
    // Hidden sheets are left out on purpose: they usually hold settings or lookups, not the data.
    return detection(
      name,
      'high',
      'only-visible-sheet-with-table',
      `"${name}" is the only visible sheet that holds a table; the workbook also has ${others}.`,
    );
  }
  const position = layouts.indexOf(chosen);
  if (rivals.some((l) => layouts.indexOf(l) < position)) {
    return detection(
      name,
      'medium',
      'first-visible-sheet-with-data-table',
      `"${name}" is the first visible sheet with a table of at least two columns and two rows of data; the workbook also has ${others}.`,
    );
  }
  return detection(
    name,
    'medium',
    'first-visible-sheet-with-table',
    `"${name}" is the first of ${rivals.length + 1} visible sheets that hold a table; the workbook also has ${others}.`,
  );
}

function noTableDetections(name: string): Record<string, Detection<JsonValue>> {
  const evidence = `Sheet "${name}" holds no table.`;
  return {
    tableIndex: detection(0, 'low', 'no-table', evidence, 'default'),
    skipLines: detection(0, 'low', 'no-table', evidence, 'default'),
    headerRows: detection(0, 'low', 'no-table', evidence, 'default'),
  };
}

/**
 * The data table with the most rows of data is imported, else the first table. With several tables
 * the choice is not reported as an assumed detection: the TW-IMP-002 note on every other table
 * already asks the user to check it, and a second, generic TW-IMP-005 for the same fact would only
 * add noise.
 */
function tableIndexDetection(chosen: SheetLayout, index: number): Detection<JsonValue> {
  const name = chosen.sheet.name;
  const table = chosen.tables[index] as TableBlock;
  const range = formatRange(table.range);
  if (chosen.tables.length === 1) {
    return detection(0, 'high', 'only-table', `The table at ${range} is the only one in sheet "${name}".`);
  }
  const others = chosen.tables.filter((_, i) => i !== index).map((t) => formatRange(t.range));
  if (index === 0) {
    return detection(
      0,
      'high',
      'first-table',
      `Sheet "${name}" holds ${chosen.tables.length} tables; the first, at ${range}, is imported and ` +
        `TW-IMP-002 names the others (${others.join(', ')}).`,
    );
  }
  return detection(
    index,
    'high',
    'most-data-rows',
    `Sheet "${name}" holds ${chosen.tables.length} tables; the one with the most rows of data, at ${range}, ` +
      `is imported and TW-IMP-002 names the others (${others.join(', ')}).`,
  );
}

function tableEvidence(table: TableBlock): string {
  return `The table spans ${formatRange(table.range)}, bounded by blank rows and columns; its data starts on row ${table.dataStartRow + 1}.`;
}

function skipLinesDetection(grid: SheetGrid, table: TableBlock): Detection<JsonValue> {
  const top = table.headerRows[0];
  if (top === 0) return detection(0, 'high', 'table-block', 'The header is on the first row of the sheet.');
  const above = grid.rowsIn(0, top - 1, table.range.s.c, table.range.e.c).length;
  const what = above === 0 ? 'blank' : `blank or titles (${above} with text)`;
  return detection(top, 'high', 'table-block', `The header starts on row ${top + 1}; the rows above it are ${what}.`);
}

function headerRowsDetection(table: TableBlock): Detection<JsonValue> {
  const [first, last] = table.headerRows;
  const rows = last - first + 1;
  if (rows === 1) {
    return detection(1, 'high', 'single-header-row', `Row ${first + 1} holds the column names.`);
  }
  // Layout detection only extends a header on structural evidence (merged cells, sub-headers under
  // a group, or a row of units above numbers), so a multi-row header is as certain as a single one.
  return detection(
    rows,
    'high',
    'merged-or-units-header',
    `Rows ${first + 1} to ${last + 1} form the header (merged cells or a units row); they were joined into one row of names.`,
  );
}

function tableDetections(chosen: SheetLayout, index: number): Record<string, Detection<JsonValue>> {
  const table = chosen.tables[index];
  if (table === undefined) return noTableDetections(chosen.sheet.name);
  return {
    tableIndex: tableIndexDetection(chosen, index),
    tableRange: detection(formatRange(table.range), 'high', 'blank-row-column-blocks', tableEvidence(table)),
    skipLines: skipLinesDetection(chosen.grid, table),
    headerRows: headerRowsDetection(table),
  };
}

function date1904Detection(book: XlsxWorkbook): Detection<JsonValue> {
  const evidence = book.date1904
    ? 'The workbook uses the 1904 date system (workbookPr date1904).'
    : 'The workbook uses the 1900 date system.';
  return detection(book.date1904, 'high', 'workbook-property', evidence);
}

// ---------------------------------------------------------------------------------------------
// Rows

interface Fill {
  c1: number;
  c2: number;
  v: RawField;
}

/** Values of merged ranges that start in the data area, by data row, clipped to the table. */
function mergeFills(grid: SheetGrid, chosen: ChosenHeader): Map<number, Fill[]> {
  const fills = new Map<number, Fill[]>();
  let budget = MAX_MERGE_FILL_CELLS;
  for (const m of grid.sheet.merges) {
    if (m.s.r < chosen.dataStartRow || m.s.r > chosen.lastRow) continue;
    if (m.e.c < chosen.firstCol || m.s.c > chosen.lastCol) continue;
    const v = grid.value(m.s.r, m.s.c);
    const r2 = Math.min(m.e.r, chosen.lastRow);
    const fill = { c1: Math.max(m.s.c, chosen.firstCol), c2: Math.min(m.e.c, chosen.lastCol), v };
    budget -= (r2 - m.s.r + 1) * (fill.c2 - fill.c1 + 1);
    if (isBlank(v) || budget < 0) continue;
    for (let r = m.s.r; r <= r2; r++) fills.set(r, [...(fills.get(r) ?? []), fill]);
  }
  return fills;
}

function* tableRows(grid: SheetGrid, chosen: ChosenHeader): Generator<RawRow> {
  const width = chosen.lastCol - chosen.firstCol + 1;
  if (width <= 0) return;
  const fills = mergeFills(grid, chosen);
  for (const row of grid.sheet.rows) {
    if (row.r < chosen.dataStartRow || row.r > chosen.lastRow) continue;
    const fields: RawField[] = new Array<RawField>(width).fill(null);
    for (const cell of row.cells) {
      if (cell.c >= chosen.firstCol && cell.c <= chosen.lastCol) fields[cell.c - chosen.firstCol] = cell.v;
    }
    for (const fill of fills.get(row.r) ?? []) {
      for (let c = fill.c1; c <= fill.c2; c++) fields[c - chosen.firstCol] = fill.v;
    }
    if (!fields.every(isBlank)) yield { srcLoc: row.r + 1, fields };
  }
}

// ---------------------------------------------------------------------------------------------
// Options

function lastSheetRow(sheet: XlsxSheet): number {
  return sheet.rows[sheet.rows.length - 1]?.r ?? 0;
}

function chosenFromTable(table: TableBlock): ChosenHeader {
  return {
    headerRowStart: table.headerRows[0],
    headerRowEnd: table.headerRows[1],
    dataStartRow: table.dataStartRow,
    firstCol: table.range.s.c,
    lastCol: table.range.e.c,
    lastRow: table.range.e.r,
  };
}

/** Options for a sheet without tables: no columns, so no rows. */
function emptyChosen(): ChosenHeader {
  return { headerRowStart: 0, headerRowEnd: 0, dataStartRow: 1, firstCol: 0, lastCol: -1, lastRow: 0 };
}

function toOptions(
  sheet: string,
  tableIndex: number,
  chosen: ChosenHeader,
  sheets: readonly string[] | undefined,
  totals: XlsxOptions['totals'],
): XlsxOptions {
  const { headerRowStart, headerRowEnd, dataStartRow, firstCol, lastCol } = chosen;
  return {
    sheet,
    tableIndex,
    headerRowStart,
    headerRowEnd,
    dataStartRow,
    firstCol,
    lastCol,
    ...(sheets === undefined ? {} : { sheets: [...sheets] }),
    ...(totals === undefined ? {} : { totals }),
  };
}

function isWholeNumber(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

function optionsShape(opts: FormatOptions): XlsxOptions {
  if (opts.format !== 'xlsx') {
    throw invalidArgument(tx`The XLSX reader was given options for the format "${opts.format}".`, {
      format: opts.format,
    });
  }
  const o = opts.xlsx;
  const sheets = o.sheets;
  if (
    sheets !== undefined &&
    (!Array.isArray(sheets) ||
      sheets.length < 2 ||
      !sheets.every((s) => typeof s === 'string' && s !== '') ||
      new Set(sheets).size !== sheets.length ||
      !sheets.includes(o.sheet))
  ) {
    throw invalidArgument(
      tx`The XLSX option "sheets" must name at least two different sheets, the sheet "${o.sheet}" among them.`,
      { sheets: sheets === undefined ? null : (sheets as unknown as JsonValue) },
    );
  }
  if (o.totals !== undefined && o.totals !== 'leave-out') {
    throw invalidArgument(tx`The XLSX option "totals" must be "leave-out" when it is given.`, {
      totals: o.totals as unknown as JsonValue,
    });
  }
  return o;
}

function xlsxOptionsOf(opts: FormatOptions): XlsxOptions {
  const o = optionsShape(opts);
  const counts = [o.tableIndex, o.headerRowStart, o.headerRowEnd, o.dataStartRow, o.firstCol];
  // Rows and columns stay within Excel's grid, so a table is never wider or longer than a sheet.
  const valid =
    counts.every(isWholeNumber) &&
    Number.isSafeInteger(o.lastCol) &&
    o.lastCol >= o.firstCol - 1 &&
    o.lastCol < MAX_COLS &&
    o.headerRowEnd >= o.headerRowStart &&
    o.dataStartRow > o.headerRowEnd &&
    o.dataStartRow <= MAX_ROWS;
  if (!valid) {
    throw invalidArgument(
      tx`The XLSX options must give whole, 0-based rows and columns within the 1,048,576 rows and 16,384 columns of a sheet, with the header before the data and the last column not before the first.`,
      { ...o, sheets: o.sheets ?? null, totals: o.totals ?? null },
    );
  }
  return o;
}

/**
 * The rows and columns to read: the options' header, data start and columns, ending where the
 * chosen table ends (or at the sheet's last row when the sheet has no such table).
 */
function chosenFromOptions(o: XlsxOptions, layout: SheetLayout): ChosenHeader {
  const table = layout.tables[o.tableIndex];
  return {
    headerRowStart: o.headerRowStart,
    headerRowEnd: o.headerRowEnd,
    dataStartRow: o.dataStartRow,
    firstCol: o.firstCol,
    lastCol: o.lastCol,
    lastRow: table?.range.e.r ?? lastSheetRow(layout.sheet),
  };
}

/** TW-IMP-003 for the chosen header and TW-IMP-002 for each table that is not imported. */
function notesFor(layout: SheetLayout, chosen: ChosenHeader, tableIndex: number): ImportNote[] {
  if (chosen.lastCol < chosen.firstCol) return [];
  const name = layout.sheet.name;
  const block = blockFor(layout.grid, chosen);
  const imported = { ...block, notes: [] };
  const others = layout.tables.filter((_, i) => i !== tableIndex).map((t) => otherTableNote(name, t, imported));
  return [...headerNotes(name, block), ...others];
}

// ---------------------------------------------------------------------------------------------
// Sheets read as one (D-48)

/** One sheet's part of what is read: its layout and the rows and columns of its table. */
interface Part {
  layout: SheetLayout;
  chosen: ChosenHeader;
}

function columnsOf(layout: SheetLayout, chosen: ChosenHeader): TableColumns {
  return { firstCol: chosen.firstCol, lastCol: chosen.lastCol, header: blockFor(layout.grid, chosen).flattenedHeader };
}

/** The chosen sheet's part and those of the other visible sheets with a data table of its columns. */
function alikeParts(layouts: readonly SheetLayout[], chosen: Part): Part[] {
  if (chosen.chosen.lastCol < chosen.chosen.firstCol) return [chosen];
  const cols = columnsOf(chosen.layout, chosen.chosen);
  return alikeSheets(layouts, chosen.layout, cols).map(({ layout, tableIndex }) =>
    tableIndex === null ? chosen : { layout, chosen: chosenFromTable(layout.tables[tableIndex] as TableBlock) },
  );
}

/** The parts the options name, in their order, each other sheet with its first data table of the chosen columns. */
function partsOf(book: XlsxWorkbook, o: XlsxOptions, chosen: Part): Part[] {
  if (o.sheets === undefined) return [chosen];
  const cols = columnsOf(chosen.layout, chosen.chosen);
  return o.sheets.map((name) => {
    if (name === o.sheet) return chosen;
    const layout = layoutOf(book, name);
    const i = alikeTableIndex(layout, cols);
    if (i < 0) {
      throw invalidArgument(
        tx`Sheet "${name}" holds no table with the columns of the table read from sheet "${o.sheet}".`,
        { sheet: name },
      );
    }
    return { layout, chosen: chosenFromTable(layout.tables[i] as TableBlock) };
  });
}

/** The column added to the rows of sheets read as one: each sheet's report date, else its name. */
interface Added {
  name: string;
  values: RawField[];
  cell: string | null;
}

function addedColumn(parts: readonly Part[]): Added {
  const at = reportDateCell(parts.map((p) => ({ grid: p.layout.grid, headerRowStart: p.chosen.headerRowStart })));
  if (at === null) return { name: 'Sheet', values: parts.map((p) => p.layout.sheet.name), cell: null };
  return {
    name: 'Report date',
    values: parts.map((p) => p.layout.grid.value(at.r, at.c)),
    cell: formatCellRef(at.r, at.c),
  };
}

/** Each part's totals row, its 1-based sheet row, or null. */
function totalsRows(parts: readonly Part[]): (number | null)[] {
  return parts.map((p) => totalsRowOf(tableRows(p.layout.grid, p.chosen)));
}

/** The rows read from the parts: stacked rows are located by sheet and carry the added value. */
function* partRows(parts: readonly Part[], added: Added | null, skip: readonly (number | null)[]): Generator<RawRow> {
  for (const [k, part] of parts.entries()) {
    const leaveOut = skip[k] ?? null;
    for (const row of tableRows(part.layout.grid, part.chosen)) {
      if (row.srcLoc === leaveOut) continue;
      yield added === null
        ? row
        : { srcLoc: k * SHEET_ROW_STRIDE + row.srcLoc, fields: [...row.fields, added.values[k] ?? null] };
    }
  }
}

function sheetsDetection(parts: readonly Part[], empty: readonly string[], range: string): Detection<JsonValue> {
  const names = parts.map((p) => p.layout.sheet.name);
  const left =
    empty.length === 0
      ? ''
      : empty.length === 1
        ? ` ${namesText(empty)} holds the table without two rows of data and is not read.`
        : ` ${namesText(empty)} hold the table without two rows of data and are not read.`;
  return detection(
    names,
    'medium',
    'same-table',
    `${names.length} visible sheets hold a table with the columns of the table at ${range}: ${namesText(names)}; ` +
      `they are read as one dataset, in workbook order.${left}`,
  );
}

function reportDateDetection(parts: readonly Part[], added: Added): Detection<JsonValue> {
  if (added.cell === null) {
    return detection(
      null,
      'high',
      'sheet-name',
      'No cell above the table holds a date on every sheet; the column "Sheet" names the sheet of each row.',
    );
  }
  const shown = added.values.map((v) =>
    v !== null && typeof v === 'object' && 'date' in v ? v.date : JSON.stringify(v),
  );
  const range = shown.length > 1 ? `from ${shown[0]} to ${shown[shown.length - 1]}` : `${shown[0]}`;
  return detection(
    added.cell,
    'high',
    'date-above-table',
    `Cell ${added.cell} holds a date above the table on each of the ${parts.length} sheets, ${range}; ` +
      'it is read into the column "Report date".',
  );
}

function totalsDetection(parts: readonly Part[], rows: readonly (number | null)[]): Detection<JsonValue> {
  const found = rows.filter((r) => r !== null).length;
  if (parts.length === 1) {
    return detection(
      'leave-out',
      'high',
      'sums-rows-above',
      `The last row of the table, row ${rows[0]}, says it is a total and holds the sums of the rows above it; it is left out.`,
    );
  }
  return detection(
    'leave-out',
    'high',
    'sums-rows-above',
    `The last row of the table on ${found} of the ${parts.length} sheets says it is a total and holds the sums of ` +
      'the rows above it; those rows are left out.',
  );
}

/** A totals row found where the settings keep it: shown as set by the user, with what was found. */
function totalsKept(parts: readonly Part[], rows: readonly (number | null)[]): Detection<JsonValue> {
  const found = rows.filter((r) => r !== null).length;
  const evidence =
    parts.length === 1
      ? `The last row of the table, row ${rows[0]}, says it is a total and holds the sums of the rows above it; the settings keep it.`
      : `The last row of the table on ${found} of the ${parts.length} sheets says it is a total and holds the sums of ` +
        'the rows above it; the settings keep those rows.';
  return { value: 'keep', confidence: 'high', assumed: false, source: 'user', method: 'user-override', evidence };
}

function sample(rows: Iterable<RawRow>): RawRow[] {
  const out: RawRow[] = [];
  for (const row of rows) {
    if (out.length >= SAMPLE_ROWS) break;
    out.push(row);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------

async function sniff(src: ByteSource): Promise<SniffResult> {
  const book = openWorkbook(await allBytes(src));
  const layouts = book.sheets.map((s) => layoutOf(book, s.name));
  const chosen = defaultSheet(layouts);
  if (chosen === undefined) {
    throw invalidArgument(tx`The workbook has no sheets.`);
  }
  const tableIndex = defaultTableIndex(chosen);
  const table = chosen.tables[tableIndex];
  const rows = table === undefined ? emptyChosen() : chosenFromTable(table);
  const own: Part = { layout: chosen, chosen: rows };
  const alike = table === undefined ? [own] : alikeParts(layouts, own);
  const stacked = alike.length >= 2;
  const parts = stacked ? alike : [own];
  const totals = totalsRows(parts);
  const leaveOut = totals.some((r) => r !== null);
  const added = stacked ? addedColumn(parts) : null;
  const names = parts.map((p) => p.layout.sheet.name);
  const detections: Record<string, Detection<JsonValue>> = {
    sheet: sheetDetection(chosen, layouts),
    ...tableDetections(chosen, tableIndex),
    date1904: date1904Detection(book),
  };
  if (stacked && added !== null && table !== undefined) {
    const empty = emptyAlike(layouts, new Set(names), columnsOf(chosen, rows));
    detections['sheets'] = sheetsDetection(parts, empty, formatRange(table.range));
    detections['reportDate'] = reportDateDetection(parts, added);
  }
  if (leaveOut) detections['totals'] = totalsDetection(parts, totals);
  return {
    format: 'xlsx',
    options: {
      format: 'xlsx',
      xlsx: toOptions(
        chosen.sheet.name,
        tableIndex,
        rows,
        stacked ? names : undefined,
        leaveOut ? 'leave-out' : undefined,
      ),
    },
    detections,
    header:
      table === undefined ? [] : [added === null ? table.flattenedHeader : [...table.flattenedHeader, added.name]],
    sampleRows: sample(partRows(parts, added, leaveOut ? totals : [])),
    sheets: layouts.map(sheetInfo),
    ...(alike.length >= 2 ? { alikeSheets: alike.map((p) => p.layout.sheet.name) } : {}),
    notes: table === undefined ? [] : notesFor(chosen, rows, tableIndex),
  };
}

function chosenByUser(value: JsonValue): Detection<JsonValue> {
  return {
    value,
    confidence: 'high',
    assumed: false,
    source: 'user',
    method: 'user-override',
    evidence: 'Chosen by the user in the import settings.',
  };
}

/**
 * The preview of a workbook read with settings the user chose (`base` is its default preview).
 * Choosing another sheet or table reads that table as layout detection found it, its header rows
 * and columns included, so the choice needs no other setting; header rows and columns given for
 * the detected sheet and table are taken as given. A data start row of 0, which no table has, asks
 * for the chosen table as layout detection found it too: an override of the sheet or the table
 * sends it. The header is the flattened one the import's TW-IMP-003 note names.
 *
 * `sheets`, when given, asks for every visible sheet whose data table has the chosen table's
 * columns (D-48): they are found again for the table read, and `totals` is kept only when a totals
 * row is found.
 */
export async function sniffXlsxWith(src: ByteSource, options: FormatOptions, base: SniffResult): Promise<SniffResult> {
  const shape = optionsShape(options);
  const relayout = shape.dataStartRow === 0;
  const o = relayout ? shape : xlsxOptionsOf(options);
  const book = openWorkbook(await allBytes(src));
  const layout = layoutOf(book, o.sheet);
  const before = base.options.format === 'xlsx' ? base.options.xlsx : undefined;
  const sameSheet = before?.sheet === o.sheet;
  const sameTable = !relayout && sameSheet && before?.tableIndex === o.tableIndex;
  const table = layout.tables[o.tableIndex];
  const rows = sameTable ? chosenFromOptions(o, layout) : table === undefined ? emptyChosen() : chosenFromTable(table);
  const own: Part = { layout, chosen: rows };
  const hasColumns = rows.lastCol >= rows.firstCol;
  const layouts = hasColumns
    ? book.sheets.map((s) => (s.name === o.sheet ? layout : layoutOf(book, s.name)))
    : [layout];
  const alike = hasColumns ? alikeParts(layouts, own) : [own];
  const stacked = o.sheets !== undefined && alike.length >= 2;
  const parts = stacked ? alike : [own];
  const totals = totalsRows(parts);
  const found = totals.some((r) => r !== null);
  const leaveOut = found && o.totals === 'leave-out';
  const added = stacked ? addedColumn(parts) : null;
  const names = parts.map((p) => p.layout.sheet.name);
  let detections = base.detections;
  if (!sameTable) {
    const { tableIndex: _first, ...detected } = tableDetections(layout, o.tableIndex);
    const sheet = sameSheet ? base.detections['sheet'] : undefined;
    const date1904 = base.detections['date1904'];
    detections = {
      sheet: sheet ?? chosenByUser(o.sheet),
      tableIndex: chosenByUser(o.tableIndex),
      ...detected,
      ...(date1904 === undefined ? {} : { date1904 }),
    };
  }
  const { sheets: _sheets, reportDate: _reportDate, totals: _totals, ...kept } = detections;
  detections = kept;
  if (stacked && added !== null) {
    const same = before?.sheets !== undefined && before.sheets.join('\u0000') === names.join('\u0000');
    detections['sheets'] =
      same && base.detections['sheets'] !== undefined ? base.detections['sheets'] : chosenByUser(names);
    detections['reportDate'] = reportDateDetection(parts, added);
  }
  if (found) detections['totals'] = leaveOut ? totalsDetection(parts, totals) : totalsKept(parts, totals);
  const named = sameTable || table === undefined ? blockFor(layout.grid, rows) : table;
  const { alikeSheets: _alike, ...rest } = base;
  return {
    ...rest,
    format: 'xlsx',
    options: {
      format: 'xlsx',
      xlsx: toOptions(o.sheet, o.tableIndex, rows, stacked ? names : undefined, leaveOut ? 'leave-out' : undefined),
    },
    detections,
    header: hasColumns ? [added === null ? named.flattenedHeader : [...named.flattenedHeader, added.name]] : [],
    sampleRows: sample(partRows(parts, added, leaveOut ? totals : [])),
    ...(alike.length >= 2 ? { alikeSheets: alike.map((p) => p.layout.sheet.name) } : {}),
    notes: hasColumns ? notesFor(layout, rows, o.tableIndex) : [],
  };
}

async function* read(src: ByteSource, opts: FormatOptions, ctx: ReadContext): AsyncGenerator<RawBatch> {
  const o = xlsxOptionsOf(opts);
  throwIfAborted(ctx.signal);
  const bytes = await allBytes(src);
  ctx.onBytes(bytes.byteLength);
  throwIfAborted(ctx.signal);
  const book = openWorkbook(bytes);
  const layout = layoutOf(book, o.sheet);
  const chosen = chosenFromOptions(o, layout);
  for (const note of notesFor(layout, chosen, o.tableIndex)) ctx.note(note);
  const parts = partsOf(book, o, { layout, chosen });
  const added = o.sheets === undefined ? null : addedColumn(parts);
  const skip = o.totals === 'leave-out' ? totalsRows(parts) : [];
  let batch: RawRow[] = [];
  for (const row of partRows(parts, added, skip)) {
    batch.push(row);
    if (batch.length < BATCH_ROWS) continue;
    yield { rows: batch };
    batch = [];
    throwIfAborted(ctx.signal);
  }
  if (batch.length > 0) yield { rows: batch };
}

/** The XLSX Importer: formats ['xlsx']. */
export const xlsxImporter: Importer = {
  formats: ['xlsx'],
  sniff,
  read,
};
