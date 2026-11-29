import { describe, expect, it } from 'vitest';
import { detection, type ColumnSchema, type LogicalType, type QuantityKind, type TableSchema } from '@tw/model';
import { initialResample, methodsFor, resampleStep, timeColumns, valueFor } from './resample-form';

function col(
  id: string,
  name: string,
  type: LogicalType,
  role: ColumnSchema['role']['value'] = 'measure',
  quantity: QuantityKind | null = null,
): ColumnSchema {
  return {
    id,
    name,
    sourceHeader: [name],
    sourceIndex: Number(id.slice(1)),
    type: detection(type, 'high', 'test', 'test'),
    role: detection(role, 'high', 'test', 'test'),
    unit: detection<string | null>(null, 'high', 'test', 'test'),
    quantity,
    nullMarkers: detection<string[]>([], 'high', 'test', 'test'),
  };
}

function schema(columns: ColumnSchema[]): TableSchema {
  return {
    datasetId: 'd1',
    name: 'wells',
    source: { fileId: 'f', fileName: 'wells.csv', format: 'csv' },
    rowCount: 10,
    columns,
    crs: null,
    geometryColumn: null,
    partial: false,
  };
}

const WELLS = schema([
  col('c0', 'well_id', 'string', 'id'),
  col('c1', 'logged', 'date', 'text'),
  col('c2', 'date', 'datetime', 'time'),
  col('c3', 'Oil', 'number', 'measure', 'volume_rate'),
  col('c4', 'Pressure', 'number', 'measure', 'pressure_abs'),
]);

describe('methodsFor', () => {
  it('offers every method for numbers, but no sum of a rate', () => {
    expect(methodsFor(col('c4', 'Pressure', 'number', 'measure', 'pressure_abs'))).toContain('sum');
    expect(methodsFor(col('c3', 'Oil', 'number', 'measure', 'volume_rate'))).toEqual([
      'mean',
      'min',
      'max',
      'first',
      'last',
      'count',
    ]);
  });

  it('offers the earliest and latest for dates, and first, last and count for anything else', () => {
    expect(methodsFor(col('c2', 'date', 'datetime'))).toEqual(['min', 'max', 'first', 'last', 'count']);
    expect(methodsFor(col('c0', 'well_id', 'string'))).toEqual(['first', 'last', 'count']);
    expect(methodsFor(col('c9', 'Open', 'boolean'))).toEqual(['first', 'last', 'count']);
  });
});

describe('valueFor', () => {
  it('keeps a method the column allows and otherwise takes its first', () => {
    expect(valueFor(col('c4', 'Pressure', 'number'), 'max')).toEqual({ column: 'c4', method: 'max' });
    expect(valueFor(col('c0', 'well_id', 'string'), 'mean')).toEqual({ column: 'c0', method: 'first' });
  });
});

describe('initialResample', () => {
  it('starts from the time column, one series per ID and the mean of the first measure', () => {
    expect(timeColumns(WELLS).map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(initialResample(WELLS)).toEqual({
      time: 'c2',
      interval: 'month',
      by: ['c0'],
      values: [{ column: 'c3', method: 'mean' }],
      gaps: 'mark',
    });
  });

  it('takes the first date when no column has the time role, and has nothing without a date', () => {
    const plain = schema([col('c0', 'day', 'date', 'text'), col('c1', 'Count', 'integer')]);
    expect(initialResample(plain)).toMatchObject({ time: 'c0', by: [], values: [{ column: 'c1', method: 'mean' }] });
    expect(initialResample(schema([col('c0', 'Count', 'integer')]))).toBeNull();
  });
});

describe('resampleStep', () => {
  it('records the step, never with the time column as a series column, and waits for a value', () => {
    const form = { time: 'c2', interval: 'week' as const, by: ['c0', 'c2'], values: [], gaps: 'omit' as const };
    expect(resampleStep(form)).toBeNull();
    expect(resampleStep({ ...form, values: [{ column: 'c4', method: 'sum' }] })).toEqual({
      kind: 'resample',
      time: 'c2',
      interval: 'week',
      by: ['c0'],
      aggregations: [{ column: 'c4', method: 'sum' }],
      gaps: 'omit',
    });
  });
});
