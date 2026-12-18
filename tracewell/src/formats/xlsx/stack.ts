/**
 * Daily reports (SAD decision D-48): which tables of a workbook make one dataset, the date each
 * sheet's report is for, and whether a table's last row totals the rows above it.
 *
 *   - A data table has at least two columns and two rows of data. A sheet's default table is its
 *     data table with the most rows of data (the first of them on a tie), else its first table.
 *   - Sheets alike: the visible sheets holding a data table with the chosen table's columns (the
 *     same first and last sheet column and the same flattened header), in workbook order. The
 *     chosen sheet is always one of them, with its chosen table.
 *   - The report date: the first cell above the table, in reading order on the first sheet, that
 *     holds a date or date-time above the table on every sheet.
 *   - The totals row: a table's last row, when at least one row is above it, it holds a number, its
 *     text cells are all total labels (at least one), and each number equals the sum of its
 *     column's numbers above it to one part in a billion.
 */
import type { DateCell, DateTimeCell, RawField, RawRow } from '@tw/model';
import { isBlank, type SheetGrid } from './grid';
import { MAX_COLS } from './refs';
import type { TableBlock, XlsxSheet } from './types';

/** A sheet with its grid and the tables layout detection found in it. */
export interface SheetLayout {
  sheet: XlsxSheet;
  grid: SheetGrid;
  tables: TableBlock[];
}

/** The rows of a table that hold something, from its first data row to its last row. */
function dataRows(grid: SheetGrid, t: TableBlock): number {
  return grid.rowsIn(t.dataStartRow, t.range.e.r, t.range.s.c, t.range.e.c).length;
}

/** At least two columns and two rows of data. */
export function isDataTable(grid: SheetGrid, t: TableBlock): boolean {
  return t.range.e.c > t.range.s.c && dataRows(grid, t) >= 2;
}

/**
 * The data table with the most rows of data, the first of them on a tie, else the first table: a
 * report's title and sign-off blocks hold fewer rows than its table.
 */
export function defaultTableIndex(layout: SheetLayout): number {
  let best = 0;
  let most = 1;
  for (const [i, t] of layout.tables.entries()) {
    if (t.range.e.c <= t.range.s.c) continue;
    const rows = dataRows(layout.grid, t);
    if (rows > most) {
      best = i;
      most = rows;
    }
  }
  return best;
}

/** The columns of the table read: its first and last sheet column and its flattened header. */
export interface TableColumns {
  firstCol: number;
  lastCol: number;
  header: readonly string[];
}

function hasColumns(t: TableBlock, cols: TableColumns): boolean {
  return (
    t.range.s.c === cols.firstCol &&
    t.range.e.c === cols.lastCol &&
    t.flattenedHeader.length === cols.header.length &&
    t.flattenedHeader.every((name, i) => name === cols.header[i])
  );
}

/** The index of a sheet's first data table with the given columns, or -1. */
export function alikeTableIndex(layout: SheetLayout, cols: TableColumns): number {
  return layout.tables.findIndex((t) => hasColumns(t, cols) && isDataTable(layout.grid, t));
}

/**
 * The sheets read with the chosen one, in workbook order: the chosen sheet with its table, and each
 * other visible sheet with its first data table of the same columns.
 */
export function alikeSheets(
  layouts: readonly SheetLayout[],
  chosen: SheetLayout,
  cols: TableColumns,
): { layout: SheetLayout; tableIndex: number | null }[] {
  const out: { layout: SheetLayout; tableIndex: number | null }[] = [];
  for (const layout of layouts) {
    if (layout === chosen) {
      out.push({ layout, tableIndex: null });
      continue;
    }
    if (layout.sheet.state !== 'visible') continue;
    const i = alikeTableIndex(layout, cols);
    if (i >= 0) out.push({ layout, tableIndex: i });
  }
  return out;
}

/** The visible sheets other than those read that hold the same columns without two rows of data. */
export function emptyAlike(layouts: readonly SheetLayout[], read: ReadonlySet<string>, cols: TableColumns): string[] {
  return layouts
    .filter((l) => l.sheet.state === 'visible' && !read.has(l.sheet.name))
    .filter((l) => l.tables.some((t) => hasColumns(t, cols)))
    .map((l) => l.sheet.name);
}

export function isDateValue(v: RawField): v is DateCell | DateTimeCell {
  return typeof v === 'object' && v !== null && ('date' in v || 'datetime' in v);
}

/**
 * The cell that holds each sheet's date: the first, in reading order on the first sheet, that holds
 * a date or date-time above the table on every sheet. Null when there is none.
 */
export function reportDateCell(parts: readonly { grid: SheetGrid; headerRowStart: number }[]): {
  r: number;
  c: number;
} | null {
  const first = parts[0];
  if (first === undefined) return null;
  for (const r of first.grid.rowsIn(0, first.headerRowStart - 1, 0, MAX_COLS - 1)) {
    for (const cell of first.grid.rowValues(r, 0, MAX_COLS - 1)) {
      if (!isDateValue(cell.v)) continue;
      if (parts.every((p) => r < p.headerRowStart && isDateValue(p.grid.value(r, cell.c)))) return { r, c: cell.c };
    }
  }
  return null;
}

const TOTAL_WORDS: ReadonlySet<string> = new Set([
  'total',
  'totals',
  'sum',
  'grand',
  'field',
  'daily',
  'overall',
  'all',
  'wells',
  'production',
]);
const TOTAL_KEYS: ReadonlySet<string> = new Set(['total', 'totals', 'sum']);

/**
 * 'Total', 'Totals:', 'Grand total' or 'Field total (all wells)': at most four words, one of them
 * total or sum. Letters are compared in ASCII lower case, words split at spaces, tabs, line breaks
 * and no-break spaces, so both engines read a label alike.
 */
export function isTotalLabel(text: string): boolean {
  const words = text
    .replace(/[A-Z]/g, (ch) => ch.toLowerCase())
    .replace(/[():.]/g, ' ')
    .split(/[ \t\n\r\u00a0]+/)
    .filter((w) => w !== '');
  return (
    words.length > 0 &&
    words.length <= 4 &&
    words.every((w) => TOTAL_WORDS.has(w)) &&
    words.some((w) => TOTAL_KEYS.has(w))
  );
}

/** Each number of a totals row is the sum of its column above, to one part in a billion. */
function sumMatches(value: number, sum: number): boolean {
  return Math.abs(value - sum) <= 1e-9 * Math.max(1, Math.abs(sum));
}

/** The 1-based sheet row of a table's totals row, or null when its last row is not one. */
export function totalsRowOf(rows: Iterable<RawRow>): number | null {
  let above: number[] = [];
  let sums: number[] = [];
  let last: RawRow | undefined;
  let count = 0;
  for (const row of rows) {
    if (last !== undefined) {
      above = sums.slice();
      count += 1;
    }
    sums = row.fields.map((v, j) => (sums[j] ?? 0) + (typeof v === 'number' ? v : 0));
    last = row;
  }
  if (last === undefined || count === 0) return null;
  let numbers = 0;
  let labels = 0;
  for (let j = 0; j < last.fields.length; j++) {
    const v = last.fields[j] ?? null;
    if (isBlank(v)) continue;
    if (typeof v === 'number') {
      if (!sumMatches(v, above[j] ?? 0)) return null;
      numbers += 1;
    } else if (typeof v === 'string' && isTotalLabel(v)) {
      labels += 1;
    } else {
      return null;
    }
  }
  return numbers > 0 && labels > 0 ? last.srcLoc : null;
}
