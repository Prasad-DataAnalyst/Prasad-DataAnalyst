import { describe, expect, it } from 'vitest';
import { detection, type ColumnSchema, type LogicalType, type QuantityKind, type TableSchema } from '@tw/model';
import {
  DAY_STARTS,
  hasDays,
  initialResample,
  methodsFor,
  resampleStep,
  timeColumns,
  valueFor,
  type ResampleForm,
} from './resample-form';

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
      dayStart: 0,
      clock: 'utc',
      country: '',
      zone: '',
      offset: 'UTC+00:00',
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
  const form: ResampleForm = {
    time: 'c2',
    interval: 'week',
    dayStart: 0,
    clock: 'utc',
    country: '',
    zone: '',
    offset: 'UTC+00:00',
    by: ['c0', 'c2'],
    values: [],
    gaps: 'omit',
  };
  const sum = { ...form, values: [{ column: 'c4', method: 'sum' as const }] };

  it('records the step, never with the time column as a series column, and waits for a value', () => {
    expect(resampleStep(form, WELLS)).toBeNull();
    expect(resampleStep(sum, WELLS)).toEqual({
      kind: 'resample',
      time: 'c2',
      interval: 'week',
      by: ['c0'],
      aggregations: [{ column: 'c4', method: 'sum' }],
      gaps: 'omit',
    });
  });

  it("records the hour the days start at and the clocks they are counted on, in the engines' order", () => {
    const step = resampleStep({ ...sum, dayStart: 6, clock: 'zone', zone: 'Europe/London' }, WELLS);
    expect(step).toEqual({
      kind: 'resample',
      time: 'c2',
      interval: 'week',
      zone: 'Europe/London',
      dayStart: 6,
      by: ['c0'],
      aggregations: [{ column: 'c4', method: 'sum' }],
      gaps: 'omit',
    });
    expect(Object.keys(step ?? {})).toEqual([
      'kind',
      'time',
      'interval',
      'zone',
      'dayStart',
      'by',
      'aggregations',
      'gaps',
    ]);
    expect(resampleStep({ ...sum, clock: 'fixed', offset: 'UTC+05:30', zone: 'Europe/London' }, WELLS)).toMatchObject({
      zone: 'UTC+05:30',
    });
    // UTC's clocks and midnight are the engines' defaults, so neither is recorded.
    const utc = resampleStep({ ...sum, dayStart: 0, clock: 'utc', zone: 'Europe/London' }, WELLS);
    expect(utc).not.toHaveProperty('zone');
    expect(utc).not.toHaveProperty('dayStart');
    expect(resampleStep({ ...sum, dayStart: 9 }, WELLS)).toMatchObject({ dayStart: 9 });
  });

  it("waits for a zone on a zone's clocks", () => {
    expect(resampleStep({ ...sum, clock: 'zone' }, WELLS)).toBeNull();
  });

  it("records no days for hours, which are UTC's, nor for dates, which have no time of day", () => {
    const local = { ...sum, dayStart: 6, clock: 'zone' as const, zone: 'Europe/London' };
    expect(hasDays(local, WELLS)).toBe(true);
    expect(hasDays({ ...local, interval: 'hour' }, WELLS)).toBe(false);
    expect(hasDays({ ...local, time: 'c1' }, WELLS)).toBe(false);
    for (const f of [
      { ...local, interval: 'hour' as const },
      { ...local, time: 'c1' },
    ]) {
      const step = resampleStep(f, WELLS);
      expect(step).not.toHaveProperty('zone');
      expect(step).not.toHaveProperty('dayStart');
    }
    // Nor does a zone's clocks without a zone wait for one there.
    expect(resampleStep({ ...sum, clock: 'zone', interval: 'hour' }, WELLS)).not.toBeNull();
  });

  it('offers every whole hour of the day', () => {
    expect(DAY_STARTS).toHaveLength(24);
    expect(DAY_STARTS[0]).toEqual([0, '00:00']);
    expect(DAY_STARTS[6]).toEqual([6, '06:00']);
    expect(DAY_STARTS[23]).toEqual([23, '23:00']);
  });
});
