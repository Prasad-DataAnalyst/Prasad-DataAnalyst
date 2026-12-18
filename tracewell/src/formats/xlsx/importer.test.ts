import { describe, expect, it } from 'vitest';
import { bytesSource } from '@tw/io';
import { BATCH_ROWS, EngineError, SHEET_ROW_STRIDE, type FormatOptions, type XlsxOptions } from '@tw/model';
import { fixtureExpectation, fixtureSource, handWorkbook, oneSheet, readAll } from './__fixtures__';
import { sniffXlsxWith, writeXlsx, xlsxImporter } from './index';

function xlsxOptions(o: FormatOptions): XlsxOptions {
  if (o.format !== 'xlsx') throw new Error('not xlsx options');
  return o.xlsx;
}

async function rejection(promise: Promise<unknown>): Promise<EngineError> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof EngineError) return e;
    throw e;
  }
  throw new Error('expected a rejection');
}

describe('xlsxImporter.sniff', () => {
  it('offers the flattened header as one header row, with sheets, detections and a sample', async () => {
    const expected = fixtureExpectation<{ flattenedHeader: string[]; rowCount: number }>(
      'xlsx_merged_two_row_header_units.xlsx',
    );
    const sniff = await xlsxImporter.sniff(fixtureSource('xlsx_merged_two_row_header_units.xlsx'));
    expect(sniff.format).toBe('xlsx');
    expect(xlsxImporter.formats).toEqual(['xlsx']);
    expect(sniff.header).toEqual([expected.flattenedHeader]);
    expect(xlsxOptions(sniff.options)).toEqual({
      sheet: 'Well tests',
      tableIndex: 0,
      headerRowStart: 1,
      headerRowEnd: 3,
      dataStartRow: 4,
      firstCol: 0,
      lastCol: 5,
    });
    expect(sniff.sampleRows).toHaveLength(expected.rowCount);
    expect(sniff.sampleRows[0]).toEqual({
      srcLoc: 5,
      fields: ['A-01', { date: '2026-01-05' }, 2510.5, 2380, 182.5, 170],
    });
    expect(sniff.sheets).toEqual([
      {
        name: 'Well tests',
        state: 'visible',
        dimension: 'A1:F9',
        tables: [{ range: 'A2:F9', headerRows: 3 }],
        defaultTable: 0,
      },
    ]);
    expect(sniff.notes.map((n) => n.code)).toEqual(['TW-IMP-003']);
    expect(sniff.detections['headerRows']).toMatchObject({
      value: 3,
      confidence: 'high',
      method: 'merged-or-units-header',
    });
    expect(sniff.detections['skipLines']).toMatchObject({ value: 1, confidence: 'high', assumed: false });
    expect(sniff.detections['sheet']).toMatchObject({ value: 'Well tests', confidence: 'high', assumed: false });
    expect(sniff.detections['date1904']).toMatchObject({ value: false, confidence: 'high' });
  });

  it('imports the first table and names the others in TW-IMP-002 rather than in an assumed detection', async () => {
    const sniff = await xlsxImporter.sniff(fixtureSource('xlsx_two_tables_one_sheet.xlsx'));
    expect(sniff.detections['tableIndex']).toMatchObject({ value: 0, assumed: false, method: 'first-table' });
    expect(sniff.detections['tableIndex']?.evidence).toContain('A12:C15');
    expect(sniff.detections['tableRange']).toMatchObject({ value: 'A3:D8' });
    expect(sniff.detections['skipLines']).toMatchObject({ value: 2, assumed: false });
    expect(sniff.notes.map((n) => [n.code, n.detail])).toEqual([['TW-IMP-002', { sheet: 'Report', range: 'A12:C15' }]]);
  });

  it('records the 1904 date system', async () => {
    const sniff = await xlsxImporter.sniff(fixtureSource('xlsx_date1904.xlsx'));
    expect(sniff.detections['date1904']?.value).toBe(true);
    expect(sniff.sampleRows[0]?.fields).toEqual([{ date: '2026-01-31' }, 10.5]);
  });

  it('falls back to a visible sheet without tables, and then to the first sheet', async () => {
    const noTables = handWorkbook({
      sheets: [
        {
          name: 'Hidden',
          state: 'hidden',
          xml: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="2"><c r="A2"><v>2</v></c></row></sheetData>',
        },
        {
          name: 'Note',
          xml: '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Just a note</t></is></c></row></sheetData>',
        },
      ],
    });
    const sniff = await xlsxImporter.sniff(bytesSource(noTables, 'notes.xlsx'));
    expect(xlsxOptions(sniff.options)).toMatchObject({ sheet: 'Note', firstCol: 0, lastCol: -1 });
    expect(sniff.header).toEqual([]);
    expect(sniff.sampleRows).toEqual([]);
    expect(sniff.detections['tableIndex']).toMatchObject({ assumed: true, source: 'default' });
    expect(sniff.detections['skipLines']).toMatchObject({ assumed: true, source: 'default' });
    expect(sniff.detections['sheet']).toMatchObject({ value: 'Note', confidence: 'low', source: 'default' });

    const allHidden = handWorkbook({ sheets: [{ name: 'Only', state: 'hidden', xml: '<sheetData/>' }] });
    const fallback = await xlsxImporter.sniff(bytesSource(allHidden, 'hidden.xlsx'));
    expect(xlsxOptions(fallback.options).sheet).toBe('Only');
  });

  it('assumes the first sheet when several visible sheets hold a table', async () => {
    const table = (name: string) => ({
      name,
      columns: [
        { header: 'Well', kind: 'string' as const },
        { header: 'Oil [bbl/d]', kind: 'number' as const },
      ],
      rows: [
        ['A-01', 1],
        ['A-02', 2],
      ],
      freezeHeader: true,
      autoFilter: false,
    });
    const bytes = writeXlsx({
      sheets: [table('North'), table('South')],
      created: '2026-01-01T00:00:00.000Z',
      creator: 'Prasad (Prasad-DataAnalyst)',
    });
    const sniff = await xlsxImporter.sniff(bytesSource(bytes, 'two-sheets.xlsx'));
    expect(sniff.detections['sheet']).toMatchObject({
      value: 'North',
      confidence: 'medium',
      assumed: true,
      method: 'first-visible-sheet-with-table',
    });
    expect(sniff.detections['skipLines']).toMatchObject({ value: 0, confidence: 'high' });
    expect(sniff.sheets?.map((s) => s.tables)).toEqual([
      [{ range: 'A1:B3', headerRows: 1 }],
      [{ range: 'A1:B3', headerRows: 1 }],
    ]);
  });
});

describe('sniffXlsxWith', () => {
  const withOptions = async (name: string, change: Partial<XlsxOptions>) => {
    const src = fixtureSource(name as Parameters<typeof fixtureSource>[0]);
    const base = await xlsxImporter.sniff(src);
    const options: FormatOptions = { format: 'xlsx', xlsx: { ...xlsxOptions(base.options), ...change } };
    return { base, sniff: await sniffXlsxWith(src, options, base) };
  };

  it('previews the table chosen in the settings with its own header rows, columns and notes', async () => {
    const { base, sniff } = await withOptions('xlsx_two_tables_one_sheet.xlsx', { tableIndex: 1 });
    const tables = await xlsxImporter.sniff(fixtureSource('xlsx_two_tables_one_sheet.xlsx'));
    expect(tables.sheets?.[0]?.tables.map((t) => t.range)).toEqual(['A3:D8', 'A12:C15']);
    expect(xlsxOptions(sniff.options)).toMatchObject({ tableIndex: 1, headerRowStart: 11, firstCol: 0, lastCol: 2 });
    expect(sniff.header[0]).toHaveLength(3);
    expect(sniff.header).not.toEqual(base.header);
    expect(sniff.sampleRows[0]?.srcLoc).toBe(13);
    expect(sniff.detections['tableIndex']).toMatchObject({ value: 1, source: 'user', assumed: false });
    expect(sniff.detections['tableRange']).toMatchObject({ value: 'A12:C15' });
    expect(sniff.detections['sheet']).toEqual(base.detections['sheet']);
    expect(sniff.notes.map((n) => [n.code, n.detail])).toEqual([['TW-IMP-002', { sheet: 'Report', range: 'A3:D8' }]]);
    expect(Object.keys(sniff.detections)).toEqual(Object.keys(base.detections));
  });

  it('previews another sheet with its own table, and a sheet without a table as having no columns', async () => {
    const table = (name: string, header: string) => ({
      name,
      columns: [
        { header: 'Well', kind: 'string' as const },
        { header, kind: 'number' as const },
      ],
      rows: [
        ['A-01', 1],
        ['A-02', 2],
      ],
      freezeHeader: false,
      autoFilter: false,
    });
    const bytes = writeXlsx({
      sheets: [table('North', 'Oil [bbl/d]'), table('South', 'Gas [MMscf/d]')],
      created: '2026-01-01T00:00:00.000Z',
      creator: 'Prasad (Prasad-DataAnalyst)',
    });
    const src = bytesSource(bytes, 'two-sheets.xlsx');
    const base = await xlsxImporter.sniff(src);
    const south = await sniffXlsxWith(
      src,
      { format: 'xlsx', xlsx: { ...xlsxOptions(base.options), sheet: 'South' } },
      base,
    );
    expect(south.header).toEqual([['Well', 'Gas [MMscf/d]']]);
    expect(south.detections['sheet']).toMatchObject({ value: 'South', source: 'user' });
    expect(south.detections['tableIndex']).toMatchObject({ value: 0, source: 'user' });

    const notes = handWorkbook({
      sheets: [
        { name: 'Data', xml: oneTable },
        {
          name: 'Note',
          xml: '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>A note</t></is></c></row></sheetData>',
        },
      ],
    });
    const noteSrc = bytesSource(notes, 'notes.xlsx');
    const noteBase = await xlsxImporter.sniff(noteSrc);
    const note = await sniffXlsxWith(
      noteSrc,
      { format: 'xlsx', xlsx: { ...xlsxOptions(noteBase.options), sheet: 'Note' } },
      noteBase,
    );
    expect(note.header).toEqual([]);
    expect(note.sampleRows).toEqual([]);
    expect(note.notes).toEqual([]);
    expect(xlsxOptions(note.options)).toMatchObject({ sheet: 'Note', lastCol: -1 });
    expect(note.detections['skipLines']).toMatchObject({ method: 'no-table', source: 'default' });
  });

  it('takes header rows and columns given for the detected table as given', async () => {
    const { base, sniff } = await withOptions('xlsx_merged_two_row_header_units.xlsx', {
      headerRowStart: 2,
      headerRowEnd: 3,
      dataStartRow: 5,
      firstCol: 2,
      lastCol: 3,
    });
    expect(sniff.header).toEqual([['Max [psi]', 'Min [psi]']]);
    expect(sniff.sampleRows.map((r) => r.fields)).toEqual([
      [2475, 2301.25],
      [2602, 2444],
      [1990, 1850.5],
      [2050.75, 1902],
    ]);
    expect(sniff.detections).toEqual(base.detections);
  });

  it('refuses a sheet the workbook does not have, and impossible rows', async () => {
    await expect(withOptions('xlsx_two_tables_one_sheet.xlsx', { sheet: 'Nope' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(withOptions('xlsx_two_tables_one_sheet.xlsx', { dataStartRow: 2 })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('lays the chosen table out again when the data start row is 0, as an override of the sheet asks', async () => {
    const { base, sniff } = await withOptions('xlsx_merged_two_row_header_units.xlsx', {
      headerRowStart: 2,
      headerRowEnd: 3,
      dataStartRow: 0,
      firstCol: 2,
      lastCol: 3,
    });
    expect(sniff.options).toEqual(base.options);
    expect(sniff.header).toEqual(base.header);
    expect(sniff.sampleRows).toEqual(base.sampleRows);
    expect(sniff.detections['sheet']).toEqual(base.detections['sheet']);
    expect(sniff.detections['tableIndex']).toMatchObject({ value: 0, source: 'user' });
    expect(sniff.detections['headerRows']).toEqual(base.detections['headerRows']);
  });
});

const oneTable =
  '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Well</t></is></c><c r="B1" t="inlineStr"><is><t>Rate</t></is></c></row>' +
  '<row r="2"><c r="A2" t="inlineStr"><is><t>A-01</t></is></c><c r="B2"><v>1</v></c></row>' +
  '<row r="3"><c r="A3" t="inlineStr"><is><t>A-02</t></is></c><c r="B3"><v>2</v></c></row></sheetData>';

describe('xlsxImporter.read', () => {
  it('reads the data rows of the sniffed table with sheet-row locators and notes', async () => {
    const src = fixtureSource('xlsx_merged_two_row_header_units.xlsx');
    const sniff = await xlsxImporter.sniff(src);
    const out = await readAll(src, sniff.options);
    const rows = out.batches.flatMap((b) => b.rows);
    expect(rows.map((r) => r.srcLoc)).toEqual([5, 6, 7, 8, 9]);
    expect(rows[4]?.fields).toEqual(['B-02', { date: '2026-01-09' }, 2050.75, 1902, 163.5, 155.25]);
    expect(out.notes.map((n) => n.code)).toEqual(['TW-IMP-003']);
    expect(out.bytes).toBe(src.size);
  });

  it('reads the second table when it is chosen, listing the first as not imported', async () => {
    const src = fixtureSource('xlsx_two_tables_one_sheet.xlsx');
    const options: FormatOptions = {
      format: 'xlsx',
      xlsx: {
        sheet: 'Report',
        tableIndex: 1,
        headerRowStart: 11,
        headerRowEnd: 11,
        dataStartRow: 12,
        firstCol: 0,
        lastCol: 2,
      },
    };
    const out = await readAll(src, options);
    const rows = out.batches.flatMap((b) => b.rows);
    expect(rows.map((r) => r.fields[0])).toEqual(['A-01', 'A-02', 'B-01']);
    expect(rows.map((r) => r.srcLoc)).toEqual([13, 14, 15]);
    expect(out.notes).toHaveLength(1);
    expect(out.notes[0]).toMatchObject({ code: 'TW-IMP-002', detail: { sheet: 'Report', range: 'A3:D8' } });
    expect(out.notes[0]?.message).toContain('A12:C15 was imported');
  });

  it('reads formula results, booleans and error cells as raw fields', async () => {
    const src = fixtureSource('xlsx_hidden_sheets_formulas.xlsx');
    const out = await readAll(src, (await xlsxImporter.sniff(src)).options);
    const rows = out.batches.flatMap((b) => b.rows);
    expect(rows).toHaveLength(4);
    expect(rows[2]?.fields).toEqual(['A-03', 50, 0, 0, { error: '#DIV/0!' }, 'A-03-ok', false]);
  });

  it('repeats merged data values, skips blank rows and stops at the end of the table', async () => {
    const bytes = oneSheet(
      '<sheetData>' +
        '<row r="1"><c r="A1" t="inlineStr"><is><t>Well</t></is></c><c r="B1" t="inlineStr"><is><t>Oil</t></is></c></row>' +
        '<row r="2"><c r="A2" t="inlineStr"><is><t>A</t></is></c><c r="B2"><v>1</v></c></row>' +
        '<row r="3"><c r="B3"><v>2</v></c></row>' +
        '<row r="4"><c r="A4" t="inlineStr"><is><t> </t></is></c></row>' +
        '<row r="5"><c r="A5" t="inlineStr"><is><t>B</t></is></c><c r="B5"><v>3</v></c></row>' +
        '<row r="9"><c r="A9" t="inlineStr"><is><t>Notes</t></is></c><c r="B9" t="inlineStr"><is><t>Other</t></is></c></row>' +
        '<row r="10"><c r="A10" t="inlineStr"><is><t>x</t></is></c><c r="B10" t="inlineStr"><is><t>y</t></is></c></row>' +
        '</sheetData><mergeCells count="1"><mergeCell ref="A2:A3"/></mergeCells>',
    );
    const src = bytesSource(bytes, 'merged.xlsx');
    const sniff = await xlsxImporter.sniff(src);
    const rows = (await readAll(src, sniff.options)).batches.flatMap((b) => b.rows);
    expect(rows).toEqual([
      { srcLoc: 2, fields: ['A', 1] },
      { srcLoc: 3, fields: ['A', 2] },
      { srcLoc: 5, fields: ['B', 3] },
    ]);
  });

  it('hands out rows in batches of BATCH_ROWS', async () => {
    const rows = Array.from({ length: BATCH_ROWS + 5 }, (_, i) => [i]);
    const bytes = writeXlsx({
      sheets: [
        { name: 'Big', columns: [{ header: 'n', kind: 'integer' }], rows, freezeHeader: true, autoFilter: true },
      ],
      created: '2026-10-21T00:00:00.000Z',
      creator: 'Prasad (Prasad-DataAnalyst)',
    });
    const src = bytesSource(bytes, 'big.xlsx');
    const out = await readAll(src, (await xlsxImporter.sniff(src)).options);
    expect(out.batches.map((b) => b.rows.length)).toEqual([BATCH_ROWS, 5]);
    expect(out.batches[1]?.rows[4]).toEqual({ srcLoc: BATCH_ROWS + 6, fields: [BATCH_ROWS + 4] });
  });

  it('stops with CANCELLED when the signal is aborted', async () => {
    const src = fixtureSource('xlsx_numbers_as_text.xlsx');
    const sniff = await xlsxImporter.sniff(src);
    const controller = new AbortController();
    controller.abort();
    const e = await rejection(readAll(src, sniff.options, controller.signal));
    expect(e.code).toBe('CANCELLED');
  });

  it('refuses options of another format or with impossible rows and columns', async () => {
    const src = fixtureSource('xlsx_numbers_as_text.xlsx');
    const csv = { format: 'csv', csv: {} } as unknown as FormatOptions;
    expect((await rejection(readAll(src, csv))).code).toBe('INVALID_INPUT');
    const bad: FormatOptions = {
      format: 'xlsx',
      xlsx: {
        sheet: 'IDs',
        tableIndex: 0,
        headerRowStart: 2,
        headerRowEnd: 1,
        dataStartRow: 3,
        firstCol: 0,
        lastCol: 2,
      },
    };
    expect((await rejection(readAll(src, bad))).code).toBe('INVALID_INPUT');
    // Rows and columns past the edge of a sheet are refused before anything is read.
    const base = { sheet: 'IDs', tableIndex: 0, headerRowStart: 0, headerRowEnd: 0, firstCol: 0 };
    for (const beyond of [
      { ...base, dataStartRow: 1, lastCol: 16_384 },
      { ...base, dataStartRow: 1_048_577, lastCol: 2 },
    ]) {
      const refusal = await rejection(readAll(src, { format: 'xlsx', xlsx: beyond }));
      expect([refusal.code, refusal.message]).toEqual(['INVALID_INPUT', expect.stringContaining('16,384 columns')]);
    }
    const missing: FormatOptions = {
      format: 'xlsx',
      xlsx: {
        sheet: 'Nope',
        tableIndex: 0,
        headerRowStart: 0,
        headerRowEnd: 0,
        dataStartRow: 1,
        firstCol: 0,
        lastCol: 2,
      },
    };
    expect((await rejection(readAll(src, missing))).code).toBe('NOT_FOUND');
  });

  it('honours a header chosen by the user, including a units row', async () => {
    const src = fixtureSource('xlsx_merged_two_row_header_units.xlsx');
    const options: FormatOptions = {
      format: 'xlsx',
      xlsx: {
        sheet: 'Well tests',
        tableIndex: 0,
        headerRowStart: 2,
        headerRowEnd: 3,
        dataStartRow: 5,
        firstCol: 2,
        lastCol: 3,
      },
    };
    const out = await readAll(src, options);
    expect(out.batches.flatMap((b) => b.rows).map((r) => r.fields)).toEqual([
      [2475, 2301.25],
      [2602, 2444],
      [1990, 1850.5],
      [2050.75, 1902],
    ]);
    expect(out.notes[0]?.detail).toMatchObject({ columns: ['Max [psi]', 'Min [psi]'] });
  });
});

// ---------------------------------------------------------------------------------------------
// Daily reports (D-48)

type Cell = string | number | { date: string } | undefined;

const DATE_STYLES =
  '<numFmts count="1"><numFmt numFmtId="164" formatCode="dd-mmm-yyyy"/></numFmts>' +
  '<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs>';

function serialOf(iso: string): number {
  return (Date.parse(`${iso}T00:00:00Z`) - Date.parse('1899-12-30T00:00:00Z')) / 86_400_000;
}

function cellXml(ref: string, v: Exclude<Cell, undefined>): string {
  if (typeof v === 'number') return `<c r="${ref}"><v>${v}</v></c>`;
  if (typeof v === 'string') return `<c r="${ref}" t="inlineStr"><is><t>${v}</t></is></c>`;
  return `<c r="${ref}" s="1"><v>${serialOf(v.date)}</v></c>`;
}

/** A sheet's rows from row 1 and column A (or `firstCol`); undefined leaves a cell empty. */
function sheetXml(rows: Cell[][], firstCol = 0): string {
  const body = rows
    .map((cells, i) => {
      const xml = cells
        .map((v, c) => (v === undefined ? '' : cellXml(`${String.fromCharCode(65 + firstCol + c)}${i + 1}`, v)))
        .join('');
      return xml === '' ? '' : `<row r="${i + 1}">${xml}</row>`;
    })
    .join('');
  return `<sheetData>${body}</sheetData>`;
}

type Well = [string, string, number, number];

/**
 * A daily production report: a title, the report date in C2, the wells under a header on row 4 (or
 * lower), their totals and a remarks block.
 */
function report(
  date: string | null,
  wells: Well[],
  o: { prepared?: boolean; total?: number[] | null; firstCol?: number } = {},
): string {
  const sums = [wells.reduce((s, w) => s + w[2], 0), wells.reduce((s, w) => s + w[3], 0)];
  const total = o.total === undefined ? sums : o.total;
  return sheetXml(
    [
      ['Daily production report'],
      ['Report date', undefined, date === null ? undefined : { date }],
      ...(o.prepared === true ? [['Prepared by: night shift']] : []),
      [],
      ['Well', 'Status', 'Oil [bbl]', 'Gas [Mscf]'],
      ...wells,
      ...(total === null ? [] : [['Total', undefined, ...total]]),
      [],
      ['Remarks'],
      ['Nothing to report'],
    ],
    o.firstCol,
  );
}

const DAY1: Well[] = [
  ['A-01', 'Flowing', 100, 200],
  ['A-02', 'Flowing', 50.5, 80],
];
const DAY2: Well[] = [
  ['A-01', 'Flowing', 110, 210],
  ['A-02', 'Shut in', 0, 0],
  ['A-03', 'Flowing', 20, 30],
];
const DAY3: Well[] = [
  ['A-01', 'Flowing', 105, 205],
  ['A-02', 'Flowing', 48.25, 79],
];

const SUMMARY = sheetXml([
  ['Well', 'Oil [bbl]', 'Gas [Mscf]'],
  ['A-01', 315, 615],
  ['A-02', 98.75, 159],
  ['A-03', 20, 30],
]);

/** Three daily reports, one a row lower, a template without wells, a summary and a hidden copy. */
function month(o: { summaryFirst?: boolean; date3?: string | null } = {}): Uint8Array {
  const reports = [
    { name: '01', xml: report('2026-12-01', DAY1) },
    { name: '02', xml: report('2026-12-02', DAY2, { prepared: true }) },
    { name: '03', xml: report(o.date3 === undefined ? '2026-12-03' : o.date3, DAY3) },
    { name: '04', xml: report('2026-12-04', []) },
  ];
  const summary = { name: 'Summary', xml: SUMMARY };
  const hidden = { name: 'Lists', state: 'hidden' as const, xml: report('2026-12-09', DAY1) };
  return handWorkbook({
    sheets: o.summaryFirst === true ? [summary, ...reports, hidden] : [...reports, summary, hidden],
    styles: DATE_STYLES,
  });
}

const DAILY_HEADER = ['Well', 'Status', 'Oil [bbl]', 'Gas [Mscf]'];

describe('daily reports (D-48)', () => {
  it('reads the sheets of one report layout as one dataset, with their report dates and without totals', async () => {
    const src = bytesSource(month(), 'month.xlsx');
    const sniff = await xlsxImporter.sniff(src);
    const x = xlsxOptions(sniff.options);
    expect(x).toMatchObject({ sheet: '01', sheets: ['01', '02', '03'], totals: 'leave-out', firstCol: 0, lastCol: 3 });
    expect(sniff.alikeSheets).toEqual(['01', '02', '03']);
    expect(sniff.header).toEqual([[...DAILY_HEADER, 'Report date']]);
    const S = SHEET_ROW_STRIDE;
    expect(sniff.sampleRows.map((r) => r.srcLoc)).toEqual([5, 6, S + 6, S + 7, S + 8, 2 * S + 5, 2 * S + 6]);
    expect(sniff.sampleRows[0]?.fields).toEqual(['A-01', 'Flowing', 100, 200, { date: '2026-12-01' }]);
    expect(sniff.sampleRows[4]?.fields).toEqual(['A-03', 'Flowing', 20, 30, { date: '2026-12-02' }]);
    expect(sniff.sampleRows.map((r) => r.fields[0])).not.toContain('Total');
    expect(sniff.detections['sheets']).toMatchObject({
      value: ['01', '02', '03'],
      confidence: 'medium',
      assumed: true,
      method: 'same-table',
    });
    expect(sniff.detections['sheets']?.evidence).toBe(
      '3 visible sheets hold a table with the columns of the table at A4:D7: "01", "02", "03"; they are read as one ' +
        'dataset, in workbook order. "04" holds the table without two rows of data and is not read.',
    );
    expect(sniff.detections['reportDate']).toMatchObject({
      value: 'C2',
      confidence: 'high',
      assumed: false,
      method: 'date-above-table',
    });
    expect(sniff.detections['reportDate']?.evidence).toContain('from 2026-12-01 to 2026-12-03');
    expect(sniff.detections['totals']).toMatchObject({
      value: 'leave-out',
      confidence: 'high',
      method: 'sums-rows-above',
    });
    expect(sniff.detections['totals']?.evidence).toContain('on 3 of the 3 sheets');
    // Notes name the chosen sheet's other tables only.
    expect(new Set(sniff.notes.map((n) => (n.detail as { sheet: string }).sheet))).toEqual(new Set(['01']));
    expect(sniff.sheets?.map((s) => [s.name, s.defaultTable])).toEqual([
      ['01', 1],
      ['02', 1],
      ['03', 1],
      ['04', 0],
      ['Summary', 0],
      ['Lists', 1],
    ]);

    const out = await readAll(src, sniff.options);
    const rows = out.batches.flatMap((b) => b.rows);
    expect(rows).toEqual(sniff.sampleRows);
    expect(out.notes).toEqual(sniff.notes);
  });

  it("names each row's sheet when no cell above the tables holds a date on every sheet", async () => {
    const sniff = await xlsxImporter.sniff(bytesSource(month({ date3: null }), 'month.xlsx'));
    expect(sniff.header).toEqual([[...DAILY_HEADER, 'Sheet']]);
    expect(sniff.sampleRows.map((r) => r.fields[4])).toEqual(['01', '01', '02', '02', '02', '03', '03']);
    expect(sniff.detections['reportDate']).toMatchObject({ value: null, method: 'sheet-name', assumed: false });
  });

  it('leaves out the totals row of a single report, and keeps a last row that does not add up', async () => {
    const one = await xlsxImporter.sniff(
      bytesSource(
        handWorkbook({ sheets: [{ name: 'Report', xml: report('2026-12-01', DAY2) }], styles: DATE_STYLES }),
        'one.xlsx',
      ),
    );
    expect(xlsxOptions(one.options)).toMatchObject({ sheet: 'Report', totals: 'leave-out' });
    expect(xlsxOptions(one.options).sheets).toBeUndefined();
    expect(one.header).toEqual([DAILY_HEADER]);
    expect(one.sampleRows.map((r) => r.srcLoc)).toEqual([5, 6, 7]);
    expect(one.detections['totals']?.evidence).toBe(
      'The last row of the table, row 8, says it is a total and holds the sums of the rows above it; it is left out.',
    );
    expect(one.detections['sheets']).toBeUndefined();
    expect(one.alikeSheets).toBeUndefined();

    const off = await xlsxImporter.sniff(
      bytesSource(
        handWorkbook({
          sheets: [{ name: 'Report', xml: report('2026-12-01', DAY2, { total: [130, 999] }) }],
          styles: DATE_STYLES,
        }),
        'off.xlsx',
      ),
    );
    expect(xlsxOptions(off.options).totals).toBeUndefined();
    expect(off.detections['totals']).toBeUndefined();
    expect(off.sampleRows.map((r) => r.fields[0])).toEqual(['A-01', 'A-02', 'A-03', 'Total']);
  });

  it('reads one sheet, or keeps the totals, when the settings say so', async () => {
    const src = bytesSource(month(), 'month.xlsx');
    const base = await xlsxImporter.sniff(src);
    const { sheets: _sheets, totals: _totals, ...single } = xlsxOptions(base.options);
    const one = await sniffXlsxWith(src, { format: 'xlsx', xlsx: single }, base);
    expect(one.header).toEqual([DAILY_HEADER]);
    expect(one.alikeSheets).toEqual(['01', '02', '03']);
    expect(xlsxOptions(one.options)).toEqual(single);
    expect(one.sampleRows.map((r) => r.srcLoc)).toEqual([5, 6, 7]);
    expect(one.detections['sheets']).toBeUndefined();
    expect(one.detections['reportDate']).toBeUndefined();
    expect(one.detections['totals']).toMatchObject({ value: 'keep', source: 'user', assumed: false });
    expect(one.detections['totals']?.evidence).toContain('row 7');

    const same = await sniffXlsxWith(src, base.options, base);
    expect(same.detections).toEqual(base.detections);
    expect(same.sampleRows).toEqual(base.sampleRows);
  });

  it('defaults to a summary sheet before the reports, and stacks the reports when another one is chosen', async () => {
    const src = bytesSource(month({ summaryFirst: true }), 'month.xlsx');
    const base = await xlsxImporter.sniff(src);
    expect(xlsxOptions(base.options)).toMatchObject({ sheet: 'Summary', tableIndex: 0 });
    expect(xlsxOptions(base.options).sheets).toBeUndefined();
    expect(base.alikeSheets).toBeUndefined();
    expect(base.detections['sheet']).toMatchObject({ value: 'Summary', method: 'first-visible-sheet-with-table' });

    // The import preview's sheet choice: the report's own table, laid out again, its sheets read as one.
    const options: FormatOptions = {
      format: 'xlsx',
      xlsx: {
        ...xlsxOptions(base.options),
        sheet: '02',
        tableIndex: 1,
        dataStartRow: 0,
        sheets: ['02', 'Summary'],
        totals: 'leave-out',
      },
    };
    const stacked = await sniffXlsxWith(src, options, base);
    expect(xlsxOptions(stacked.options)).toMatchObject({
      sheet: '02',
      tableIndex: 1,
      headerRowStart: 4,
      dataStartRow: 5,
      sheets: ['01', '02', '03'],
      totals: 'leave-out',
    });
    expect(stacked.detections['sheets']).toMatchObject({ value: ['01', '02', '03'], source: 'user' });
    expect(stacked.detections['sheet']).toMatchObject({ value: '02', source: 'user' });
    expect(stacked.header).toEqual([[...DAILY_HEADER, 'Report date']]);
    expect(stacked.sampleRows).toHaveLength(7);

    // Without `sheets` the chosen report is read alone, and its sheets are offered.
    const { sheets: _s, ...alone } = xlsxOptions(options);
    const single = await sniffXlsxWith(src, { format: 'xlsx', xlsx: alone }, base);
    expect(single.alikeSheets).toEqual(['01', '02', '03']);
    expect(single.sampleRows.map((r) => r.srcLoc)).toEqual([6, 7, 8]);
  });

  it('refuses sheets that are not two different ones with the chosen sheet, or that lack the table', async () => {
    const src = bytesSource(month(), 'month.xlsx');
    const base = xlsxOptions((await xlsxImporter.sniff(src)).options);
    for (const sheets of [['01'], ['01', '01'], ['02', '03'], ['01', '']]) {
      const e = await rejection(readAll(src, { format: 'xlsx', xlsx: { ...base, sheets } }));
      expect([e.code, e.message]).toEqual(['INVALID_INPUT', expect.stringContaining('"sheets"')]);
    }
    const totals = { ...base, totals: 'drop' } as unknown as XlsxOptions;
    expect((await rejection(readAll(src, { format: 'xlsx', xlsx: totals }))).code).toBe('INVALID_INPUT');
    const e = await rejection(readAll(src, { format: 'xlsx', xlsx: { ...base, sheets: ['01', 'Summary'] } }));
    expect([e.code, e.message]).toEqual([
      'INVALID_INPUT',
      'Sheet "Summary" holds no table with the columns of the table read from sheet "01".',
    ]);
  });

  it('records where a table that does not start in column A begins', async () => {
    const bytes = handWorkbook({
      sheets: [
        { name: 'One', xml: report('2026-12-01', DAY1, { firstCol: 1 }) },
        { name: 'Two', xml: report('2026-12-02', DAY3, { firstCol: 1 }) },
      ],
      styles: DATE_STYLES,
    });
    const sniff = await xlsxImporter.sniff(bytesSource(bytes, 'shifted.xlsx'));
    expect(xlsxOptions(sniff.options)).toMatchObject({ firstCol: 1, lastCol: 4, sheets: ['One', 'Two'] });
    expect(sniff.detections['reportDate']).toMatchObject({ value: 'D2' });
  });
});
