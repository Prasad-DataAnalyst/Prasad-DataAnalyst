import { describe, expect, it } from 'vitest';
import type { TableSchema } from '@tw/model';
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
