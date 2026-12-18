import { describe, expect, it } from 'vitest';
import type { RawField, RawRow } from '@tw/model';
import { sheetOf } from './__fixtures__';
import { SheetGrid } from './grid';
import { tablesIn } from './layout';
import { formatRange } from './refs';
import { defaultTableIndex, isDataTable, isTotalLabel, reportDateCell, totalsRowOf, type SheetLayout } from './stack';

function layoutOf(grid: (RawField | undefined)[][]): SheetLayout {
  const sheet = sheetOf(grid);
  const g = new SheetGrid(sheet);
  return { sheet, grid: g, tables: tablesIn(g) };
}

function rows(...fields: RawField[][]): RawRow[] {
  return fields.map((f, i) => ({ srcLoc: i + 6, fields: f }));
}

describe('isTotalLabel', () => {
  it('reads the labels of a totals row', () => {
    for (const label of [
      'Total',
      'TOTAL',
      'Totals:',
      'Sum',
      'Grand total',
      'Field total (all wells)',
      'Daily total.',
      'Total\u00a0production',
      ' total ',
    ]) {
      expect(isTotalLabel(label), label).toBe(true);
    }
  });

  it('refuses a well, another word, a subtotal and more than four words', () => {
    for (const label of [
      '',
      'A-01',
      'Total oil',
      'Subtotal',
      'Average',
      'Wells',
      'Grand total of all wells production',
    ]) {
      expect(isTotalLabel(label), label).toBe(false);
    }
  });
});

describe('totalsRowOf', () => {
  it('finds a last row that says it is a total and sums the rows above it', () => {
    expect(totalsRowOf(rows(['A-01', 'Flowing', 1, 2.5], ['A-02', 'Flowing', 3, 4], ['Total', null, 4, 6.5]))).toBe(8);
    // Sums are compared to one part in a billion, so a total the spreadsheet added up its own way is still one.
    expect(totalsRowOf(rows(['A', 0.1], ['B', 0.2], ['Total', 0.3]))).toBe(8);
    // A column left blank on the totals row, such as a pressure, is not summed.
    expect(totalsRowOf(rows(['A', 1, 40], ['B', 2, 41], ['Total', 3, null]))).toBe(8);
    expect(totalsRowOf(rows(['A', 1, 40], ['B', 2, 41], ['Total', 3, '']))).toBe(8);
  });

  it('leaves a last row that is not a total', () => {
    expect(totalsRowOf(rows(['A', 1], ['B', 2], ['Total', 4]))).toBeNull();
    expect(totalsRowOf(rows(['A', 1], ['B', 2], ['C', 3]))).toBeNull();
    expect(totalsRowOf(rows(['A', 1], ['B', 2], [null, 3]))).toBeNull();
    expect(totalsRowOf(rows(['A', 1], ['B', 2], ['Total', null]))).toBeNull();
    expect(totalsRowOf(rows(['A', 1], ['B', 2], ['Total', 3, 'checked']))).toBeNull();
    expect(totalsRowOf(rows(['A', 1], ['B', 2], ['Total', 3, { date: '2026-12-01' }]))).toBeNull();
    expect(totalsRowOf(rows(['Total', 3]))).toBeNull();
    expect(totalsRowOf([])).toBeNull();
  });
});

describe('reportDateCell', () => {
  const report = (date: RawField, other: RawField = null): (RawField | undefined)[][] => [
    ['Daily production report', undefined, other],
    ['Report date', undefined, date],
    [],
    ['Well', 'Oil'],
    ['A-01', 1],
    ['A-02', 2],
  ];
  const part = (grid: (RawField | undefined)[][]) => ({ grid: new SheetGrid(sheetOf(grid)), headerRowStart: 3 });

  it('finds the first cell above the table that holds a date on every sheet', () => {
    const one = part(report({ date: '2026-12-01' }));
    const two = part(report({ date: '2026-12-02' }, { date: '2026-12-03' }));
    expect(reportDateCell([one, two])).toEqual({ r: 1, c: 2 });
    // A date on the first sheet that the others do not repeat is passed over.
    expect(reportDateCell([two, one])).toEqual({ r: 1, c: 2 });
    expect(reportDateCell([part(report({ datetime: '2026-12-01T06:00:00' }))])).toEqual({ r: 1, c: 2 });
  });

  it('finds none when a sheet has no date there, or the table starts higher', () => {
    expect(reportDateCell([part(report({ date: '2026-12-01' })), part(report('01-Dec-2026'))])).toBeNull();
    expect(
      reportDateCell([
        part(report({ date: '2026-12-01' })),
        { ...part(report({ date: '2026-12-02' })), headerRowStart: 1 },
      ]),
    ).toBeNull();
    expect(reportDateCell([])).toBeNull();
  });
});

describe('data tables', () => {
  it('prefers the table with the most rows of data to title and sign-off blocks', () => {
    const layout = layoutOf([
      ['Field', 'Alpha'],
      ['Prepared by', 'Night shift'],
      ['Checked by', 'Day shift'],
      [],
      ['Well', 'Oil', 'Gas'],
      ['A-01', 1, 2],
      ['A-02', 3, 4],
      ['A-03', 5, 6],
      [],
      ['Remarks'],
      ['None'],
      ['Still none'],
    ]);
    expect(layout.tables.map((t) => formatRange(t.range))).toEqual(['A1:B3', 'A5:C8', 'A10:A12']);
    expect(layout.tables.map((t) => isDataTable(layout.grid, t))).toEqual([true, true, false]);
    expect(defaultTableIndex(layout)).toBe(1);
  });

  it('keeps the first of tables with as many rows, and the first table when none holds data', () => {
    const tie = layoutOf([['Well', 'Oil'], ['A-01', 1], ['A-02', 2], [], ['Well', 'Gas'], ['A-01', 3], ['A-02', 4]]);
    expect(defaultTableIndex(tie)).toBe(0);
    const none = layoutOf([['Title', 'x'], ['Only', 1], [], ['Notes'], ['a'], ['b']]);
    expect(none.tables.map((t) => isDataTable(none.grid, t))).toEqual([false, false]);
    expect(defaultTableIndex(none)).toBe(0);
  });
});
