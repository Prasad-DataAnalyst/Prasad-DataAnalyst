/**
 * The read-back of a workbook of typed sheets (SAD decision D-40): every sheet in order, each
 * header frozen with a filter over the rows, every cell stored as its column's kind and holding the
 * value written. A changed value, a number written as text, a missing sheet or an unfrozen header
 * each fails its check.
 */
import { describe, expect, it } from 'vitest';
import { writeXlsx, type XlsxWriteBook } from '@tw/formats-xlsx';
import { readBack, type ExpectedSheet } from './readback';

const SHEETS: ExpectedSheet[] = [
  {
    name: 'Summary',
    columns: [
      { header: 'Item', kind: 'string' },
      { header: 'Value', kind: 'number' },
    ],
    rows: [
      ['Sites', 4],
      ['Seed', 3],
      ['Note', null],
    ],
  },
  {
    name: 'Visits',
    columns: [
      { header: 'Site', kind: 'string' },
      { header: 'Day', kind: 'date' },
      { header: 'Rate [kg/h]', kind: 'number' },
      { header: 'Rows', kind: 'integer' },
      { header: 'Site-level', kind: 'boolean' },
      { header: 'Time', kind: 'datetime' },
    ],
    rows: [
      ['North', { date: '2026-03-02' }, 8.000000000000002, 2, true, { datetime: '2026-03-02T10:00:00.123Z' }],
      [' Pad 9\n', { date: '2026-06-11' }, 1e-7, 1, false, null],
    ],
  },
];

function book(sheets: readonly ExpectedSheet[], freezeHeader = true): XlsxWriteBook {
  return {
    sheets: sheets.map((s) => ({
      name: s.name,
      columns: [...s.columns],
      rows: s.rows.map((r) => [...r]),
      freezeHeader,
      autoFilter: true,
    })),
    created: '2026-12-14T09:30:00.000Z',
    creator: 'Tess',
  };
}

const failed = (bytes: Uint8Array, sheets: readonly ExpectedSheet[] = SHEETS) =>
  readBack
    .workbook(bytes, 'w.xlsx', sheets)
    .filter((c) => !c.ok)
    .map((c) => [c.id, c.detail]);

describe('reading back a workbook of typed sheets', () => {
  it('finds every cell as written', () => {
    const checks = readBack.workbook(writeXlsx(book(SHEETS)), 'w.xlsx', SHEETS);
    expect(checks.map((c) => [c.id, c.ok, c.detail, c.file])).toEqual([
      ['RB-OPEN', true, 'The workbook opens.', 'w.xlsx'],
      [
        'RB-XLSX-STRUCTURE',
        true,
        'Sheets Summary, Visits in order, each with its header frozen at A2, a filter over its rows and no merged cells.',
        'w.xlsx',
      ],
      ['RB-XLSX-TYPES', true, 'Numbers are stored as numbers, dates carry date formats, and text is text.', 'w.xlsx'],
      ['RB-XLSX-VALUES', true, 'Every cell of the 2 sheets reads back as written: 5 rows, 16 values.', 'w.xlsx'],
    ]);
  });

  it('finds a value that changed', () => {
    const changed = SHEETS.map((s) =>
      s.name === 'Visits' ? { ...s, rows: [s.rows[0]?.map((v, c) => (c === 2 ? 8 : v)) ?? [], s.rows[1] ?? []] } : s,
    );
    expect(failed(writeXlsx(book(changed)))).toEqual([
      ['RB-XLSX-VALUES', 'Cells that do not read back as written: Visits!C2.'],
    ]);
  });

  it('finds numbers written as text', () => {
    const asText: ExpectedSheet[] = [
      {
        name: 'Summary',
        columns: [
          { header: 'Item', kind: 'string' },
          { header: 'Value', kind: 'string' },
        ],
        rows: [
          ['Sites', '4'],
          ['Seed', '3'],
          ['Note', null],
        ],
      },
      SHEETS[1] as ExpectedSheet,
    ];
    expect(failed(writeXlsx(book(asText)))).toEqual([
      ['RB-XLSX-TYPES', 'Cells with the wrong storage type: Summary!B2, Summary!B3.'],
      ['RB-XLSX-VALUES', 'Cells that do not read back as written: Summary!B2, Summary!B3.'],
    ]);
  });

  it('finds a sheet missing and a header not frozen', () => {
    const one = writeXlsx(book(SHEETS.slice(0, 1)));
    expect(failed(one).map(([id]) => id)).toEqual(['RB-XLSX-STRUCTURE']);
    expect(failed(one)[0]?.[1]).toMatch(
      /^Workbook structure problems: the sheets are Summary where Summary, Visits were written; the Visits sheet cannot be read: /,
    );
    expect(failed(writeXlsx(book(SHEETS, false)))).toEqual([
      [
        'RB-XLSX-STRUCTURE',
        'Workbook structure problems: the header of the Summary sheet is not frozen at A2; ' +
          'the header of the Visits sheet is not frozen at A2.',
      ],
    ]);
  });

  it('stops at a file that is not a workbook', () => {
    const checks = readBack.workbook(new Uint8Array([1, 2, 3]), 'w.xlsx', SHEETS);
    expect(checks.map((c) => [c.id, c.ok])).toEqual([['RB-OPEN', false]]);
  });
});
