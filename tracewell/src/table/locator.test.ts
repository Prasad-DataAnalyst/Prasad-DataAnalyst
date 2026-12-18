import { describe, expect, it } from 'vitest';
import { SHEET_ROW_STRIDE, type TableSchema } from '@tw/model';
import { locator, locatorText } from './index';
import { columnLetters } from './locator';
import { columnSchema, tableSchema } from './__fixtures__/tables';

function schema(...args: Parameters<typeof tableSchema>): TableSchema {
  return { ...tableSchema(...args), rowCount: 0 };
}

describe('locator', () => {
  it('formats CSV and TSV lines and fields', () => {
    const csv = schema([], 'csv');
    expect(locator(csv, 1042)).toBe('line 1042');
    expect(locator(csv, 1042, columnSchema('c2', 'number', { sourceIndex: 2 }))).toBe('line 1042, field 3');
    expect(locator(schema([], 'tsv'), 7, columnSchema('c0', 'string'))).toBe('line 7, field 1');
  });

  it('formats XLSX cells with column letters', () => {
    const xlsx = schema([], 'xlsx', { source: { fileId: 'f', fileName: 'a.xlsx', format: 'xlsx', sheet: 'Sheet1' } });
    const at = (i: number): string => locator(xlsx, 17, columnSchema('c', 'string', { sourceIndex: i }));
    expect(at(0)).toBe('Sheet1!A17');
    expect(at(2)).toBe('Sheet1!C17');
    expect(at(25)).toBe('Sheet1!Z17');
    expect(at(26)).toBe('Sheet1!AA17');
    expect(at(51)).toBe('Sheet1!AZ17');
    expect(locator(xlsx, 17)).toBe('Sheet1 row 17');
    expect(columnLetters(701)).toBe('ZZ');
    expect(columnLetters(702)).toBe('AAA');
  });

  it('counts cell columns from the first column of the table, and finds the sheet of a stacked row (D-48)', () => {
    const shifted = schema([], 'xlsx', {
      source: { fileId: 'f', fileName: 'a.xlsx', format: 'xlsx', sheet: 'Sheet1', firstCol: 2 },
    });
    expect(locator(shifted, 9, columnSchema('c', 'string', { sourceIndex: 0 }))).toBe('Sheet1!C9');
    expect(locator(shifted, 9, columnSchema('c', 'string', { sourceIndex: 3 }))).toBe('Sheet1!F9');

    const stack = (cell?: string) =>
      schema([], 'xlsx', {
        source: {
          fileId: 'f',
          fileName: 'a.xlsx',
          format: 'xlsx',
          sheet: '01',
          firstCol: 1,
          stack: { sheets: ['01', '02', 'Day 3'], column: 4, ...(cell === undefined ? {} : { cell }) },
        },
      });
    const days = stack('C2');
    const row = 2 * SHEET_ROW_STRIDE + 7;
    expect(locator(days, 7)).toBe("'01' row 7");
    expect(locator(days, SHEET_ROW_STRIDE + 12)).toBe("'02' row 12");
    expect(locator(days, row, columnSchema('c', 'number', { sourceIndex: 2 }))).toBe("'Day 3'!D7");
    expect(locator(days, row, columnSchema('d', 'date', { sourceIndex: 4 }))).toBe("'Day 3'!C2");
    expect(locator(stack(), row, columnSchema('s', 'string', { sourceIndex: 4 }))).toBe("'Day 3'");
    expect(locatorText(days, row)).toMatchObject({ template: '{0} row {1}', values: ["'Day 3'", '7'] });
  });

  it('quotes sheet names that are not plain words', () => {
    const xlsx = schema([], 'xlsx', {
      source: { fileId: 'f', fileName: 'a.xlsx', format: 'xlsx', sheet: "Q1 Well's" },
    });
    expect(locator(xlsx, 3, columnSchema('c1', 'string', { sourceIndex: 1 }))).toBe("'Q1 Well''s'!B3");
  });

  it('formats GeoJSON features, properties and the geometry', () => {
    const geo = schema([], 'geojson', { geometryColumn: 'cg' });
    expect(locator(geo, 12)).toBe('feature 12');
    expect(locator(geo, 12, columnSchema('c1', 'number', { header: 'rate' }))).toBe('feature 12, property "rate"');
    expect(locator(geo, 12, columnSchema('cg', 'geometry'))).toBe('feature 12, geometry');
  });

  it('formats a GeoTIFF cell from its locator, and a band by number', () => {
    const tif = schema([], 'geotiff');
    expect(locator(tif, 4 * 65_536 + 7)).toBe('cell at row 4, column 7');
    expect(locator(tif, 4 * 65_536 + 7, columnSchema('c5', 'number', { header: 'band_12' }))).toBe(
      'cell at row 4, column 7, band 12',
    );
    expect(locator(tif, 2 ** 32 - 1, columnSchema('c2', 'number', { header: 'longitude' }))).toBe(
      'cell at row 65535, column 65535, longitude',
    );
  });

  it('gives each locator a template to translate, and a workbook cell as its own value', () => {
    const csv = schema([], 'csv');
    expect(locatorText(csv, 1042, columnSchema('c2', 'number', { sourceIndex: 2 }))).toEqual({
      text: 'line 1042, field 3',
      template: 'line {0}, field {1}',
      values: ['1042', '3'],
    });
    const geo = schema([], 'geojson', { geometryColumn: 'cg' });
    expect(locatorText(geo, 12, columnSchema('c1', 'number', { header: 'rate' }))).toMatchObject({
      template: 'feature {0}, property {1}',
      values: ['12', '"rate"'],
    });
    const xlsx = schema([], 'xlsx', { source: { fileId: 'f', fileName: 'a.xlsx', format: 'xlsx', sheet: 'Sheet1' } });
    expect(locatorText(xlsx, 17, columnSchema('c', 'string', { sourceIndex: 2 }))).toEqual({
      text: 'Sheet1!C17',
      template: '{0}',
      values: ['Sheet1!C17'],
    });
    expect(locatorText(xlsx, 17)).toMatchObject({ template: '{0} row {1}', values: ['Sheet1', '17'] });
  });
});
