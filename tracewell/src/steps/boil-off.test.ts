import {
  BOIL_OFF_OUTPUTS,
  boilOffCalculates,
  boilOffOutputUnit,
  detection,
  textOf,
  type BoilOffOutput,
  type BoilOffSummary,
  type CellValue,
  type ColumnSchema,
  type LogicalType,
  type Step,
  type TimezoneMode,
} from '@tw/model';
import { Overlay, RowSet, TableBuilder, type Dataset } from '@tw/table';
import { getUnit } from '@tw/units';
import { describe, expect, it } from 'vitest';
import {
  boilOffColumns,
  boilOffOf,
  buildOutputView,
  buildWorkingView,
  describeStep,
  mapBoilOffColumns,
  previewStep,
  validateStep,
  type BoilOffStep,
  type StepState,
} from './index';

interface Column {
  type?: LogicalType;
  unit?: string;
  zone?: TimezoneMode;
}
type Cell = string | number | null;

/**
 * Rows of columns whose IDs and names are the keys given: numbers unless a type is named. Dates and
 * times are written as 2026-03-01 and 2026-03-01T12:00.
 */
function table(columns: Record<string, Column>, rows: Cell[][]): Dataset {
  const det = <T>(v: T) => detection(v, 'high', 'test', 'test fixture');
  const schemas = Object.entries(columns).map(([name, c], i): ColumnSchema => ({
    id: name,
    name,
    sourceHeader: [name],
    sourceIndex: i,
    type: det(c.type ?? 'number'),
    role: det('measure'),
    unit: det<string | null>(c.unit ?? null),
    quantity: getUnit(c.unit ?? '')?.quantity ?? null,
    nullMarkers: det<string[]>([]),
    ...(c.type === 'datetime' ? { timezone: det(c.zone ?? 'utc') } : {}),
  }));
  const cell = (v: Cell, type: LogicalType): CellValue => {
    if (typeof v !== 'string') return v;
    return type === 'date' ? { date: v } : type === 'datetime' ? { datetime: `${v}:00.000Z` } : v;
  };
  const b = new TableBuilder(schemas.map((c) => ({ id: c.id, type: c.type.value })));
  rows.forEach((cells, r) =>
    b.pushRow(
      r + 2,
      cells.map((v, i) => ({ ok: true as const, value: cell(v, (schemas[i] as ColumnSchema).type.value) })),
    ),
  );
  return b.finish({
    datasetId: 'd1',
    name: 'boil-off',
    source: { fileId: 'd'.repeat(64), fileName: 'boil-off.csv', format: 'csv' },
    columns: schemas,
    crs: null,
    geometryColumn: null,
    partial: false,
  });
}

const state = (ds: Dataset, over: Partial<StepState> = {}): StepState => ({
  overlay: new Overlay(),
  excluded: new RowSet(ds.rowCount),
  steps: [],
  ...over,
});

type Settings = Omit<BoilOffStep, 'kind' | 'columns'>;

/** A step of these settings with every value it calculates, each named by what it is. */
function whole(settings: Settings): BoilOffStep {
  const outputs = BOIL_OFF_OUTPUTS.filter((o) => boilOffCalculates(o, settings));
  return { kind: 'boil_off', ...settings, columns: outputs.map((output) => ({ output, name: `= ${output}` })) };
}

/** What each output holds, row by row, with a step of these settings applied. */
function calculated(ds: Dataset, settings: Settings, st = state(ds)): Partial<Record<BoilOffOutput, CellValue[]>> {
  const step = whole(settings);
  const view = buildWorkingView(ds, { ...st, steps: [...st.steps, { ...step, id: 's9', seq: 9 }] });
  return Object.fromEntries(
    step.columns.map(({ output, name }) => {
      const id = (view.schema.columns.find((c) => c.name === name) as ColumnSchema).id;
      return [output, [...view.rows()].map((r) => view.value(r, id))];
    }),
  );
}

const found = (ds: Dataset, settings: Settings, st = state(ds)): BoilOffSummary => boilOffOf(ds, st, whole(settings));

function refusal(ds: Dataset, step: BoilOffStep): string {
  const p = previewStep(ds, state(ds), step);
  return p.ok ? 'accepted' : `${p.error?.message ?? ''} ${p.error?.fix ?? ''}`;
}

/** Passages of a ship of 138,249.5 m³, as the charter party of the Golar Winter guarantees them. */
const CAPACITY = 138_249.5;
const passages = table(
  {
    before: { unit: 'm3' },
    after: { unit: 'm3' },
    left: { type: 'datetime' },
    arrived: { type: 'datetime' },
    'off-hire': { unit: 'h' },
    capacity: { unit: 'm3' },
    guaranteed: { unit: '%/d' },
  },
  [
    // Ten days laden: 2,500 m³ gone, where 0.15 % of the capacity per day is 207.37425 m³.
    [136_000, 133_500, '2026-03-01T06:00', '2026-03-11T06:00', null, CAPACITY, 0.15],
    // The same with two days off hire.
    [136_000, 133_500, '2026-03-01T06:00', '2026-03-11T06:00', 48, CAPACITY, 0.15],
    // Eight days in ballast with a heel, where 0.125 % of it is 172.811875 m³.
    [3_000, 1_800, '2026-03-13T00:00', '2026-03-21T00:00', 0, CAPACITY, 0.125],
  ],
);
const TIMES = { start: 'left', end: 'arrived' };
const PASSAGES: Settings['readings'] = { before: 'before', after: 'after', ...TIMES };

describe('the boil-off over a passage', () => {
  it('is per day and per day of the capacity, against a guaranteed share of it', () => {
    const v = calculated(passages, {
      readings: PASSAGES,
      base: { column: 'capacity' },
      guarantee: { limit: { column: 'guaranteed' }, uncounted: 'off-hire' },
    });
    expect(v.boil_off).toEqual([2500, 2500, 1200]);
    expect(v.days).toEqual([10, 10, 8]);
    expect(v.per_day).toEqual([250, 250, 150]);
    expect(v.rate).toEqual([25_000 / CAPACITY, 25_000 / CAPACITY, 15_000 / CAPACITY]);
    // 207.37425 × 10; the same with 8 of the 10 days counted; 172.811875 × 8.
    expect(v.guaranteed).toEqual([2073.7425, 1658.994, 1382.495]);
    // 2,500 − 2,073.7425, 8/10 of it, and a saving of 1,382.495 − 1,200.
    const excess = v.excess as number[];
    [426.2575, 341.006, -182.495].forEach((x, i) => expect(excess[i]).toBeCloseTo(x, 9));
    expect(v.total_boil_off).toBeUndefined();
  });

  it('reads the published daily figures from the capacity and the guaranteed share', () => {
    const v = calculated(
      table({ before: { unit: 'm3' }, after: { unit: 'm3' }, took: { unit: 'd' } }, [[1000, 1000, 1]]),
      {
        readings: { before: 'before', after: 'after' },
        duration: 'took',
        base: { value: CAPACITY },
        guarantee: { limit: { share: 0.15 } },
      },
    );
    expect(v.guaranteed).toEqual([207.37425]);
    // CE Delft's tank of 10,000 m³ at 0.15 % per day loses 15 m³, whatever it holds.
    const tank = table({ before: { unit: 'm3' }, after: { unit: 'm3' }, took: { unit: 'd' } }, [[4000, 3985, 1]]);
    const settings: Settings = {
      readings: { before: 'before', after: 'after' },
      duration: 'took',
      base: { value: 10_000 },
      guarantee: { limit: { share: 0.15 } },
    };
    expect(calculated(tank, settings)).toMatchObject({ per_day: [15], rate: [0.15], guaranteed: [15], excess: [0] });
    expect(found(tank, settings).guarantee).toEqual({ rows: 1, above: 0, guaranteed: 15, excess: 0, most: null });
  });

  it('counts an excess in proportion to the time that counts, against an amount per day', () => {
    const ds = table({ before: { unit: 'm3' }, after: { unit: 'm3' }, took: { unit: 'd' }, off: { unit: 'd' } }, [
      [140_000, 137_500, 10, 2],
      [140_000, 137_500, 10, 10],
      [140_000, 137_500, 10, null],
    ]);
    const v = calculated(ds, {
      readings: { before: 'before', after: 'after' },
      duration: 'took',
      guarantee: { limit: { amount: 200 }, uncounted: 'off' },
    });
    // 200 × 8 days; 2,500 − 200 × 10 = 500, of which 8/10. Nothing counts when no day does.
    expect(v.guaranteed).toEqual([1600, 0, 2000]);
    expect(v.excess).toEqual([400, 0, 500]);
    expect(v.rate).toBeUndefined();
  });

  it('says what the rows add up to, with the savings taken off the excesses', () => {
    expect(
      found(passages, {
        readings: PASSAGES,
        base: { column: 'capacity' },
        guarantee: { limit: { column: 'guaranteed' }, uncounted: 'off-hire' },
      }),
    ).toEqual({
      unit: 'm3',
      clock: 'instants',
      rows: 3,
      calculated: 3,
      series: null,
      total: { boilOff: 6200, days: 28 },
      gaps: [],
      noTotals: 0,
      rises: null,
      highest: { row: 0, perDay: 250, rate: 25_000 / CAPACITY },
      statedTime: null,
      guarantee: {
        rows: 3,
        above: 2,
        guaranteed: 2073.7425 + 1658.994 + 1382.495,
        excess: expect.closeTo(426.2575 + 341.006 - 182.495, 9) as number,
        most: { row: 0, excess: expect.closeTo(426.2575, 9) as number },
      },
    });
  });

  it('names the first thing that keeps each row from its values', () => {
    const ds = table(
      {
        before: { unit: 'm3' },
        after: { unit: 'm3' },
        left: { type: 'datetime' },
        arrived: { type: 'datetime' },
        off: { unit: 'h' },
        limit: { unit: 'm3/d' },
      },
      [
        [null, 90, '2026-03-01T00:00', '2026-03-02T00:00', 0, 10],
        [100, -1, '2026-03-01T00:00', '2026-03-02T00:00', 0, 10],
        [100, 90, '2026-03-02T00:00', '2026-03-01T00:00', 0, 10],
        [100, 90, '2026-03-01T00:00', '2026-03-02T00:00', 30, 10],
        [100, 90, '2026-03-01T00:00', '2026-03-01T00:00', 0, 10],
        [100, 90, '2026-03-01T00:00', null, 0, 10],
        [100, 90, '2026-03-01T00:00', '2026-03-02T00:00', 0, null],
        [100, 90, '2026-03-01T00:00', '2026-03-02T00:00', -5, 10],
        [100, 90, '2026-03-01T00:00', '2026-03-02T00:00', 24, 10],
      ],
    );
    const settings: Settings = {
      readings: PASSAGES,
      guarantee: { limit: { column: 'limit' }, uncounted: 'off' },
    };
    const summary = found(ds, settings);
    expect(summary.gaps).toEqual([
      { reason: 'missing', rows: 3, first: { row: 0, column: 'before' } },
      { reason: 'impossible', rows: 2, first: { row: 1, column: 'after', value: -1 } },
      { reason: 'backwards', rows: 1, first: { row: 2 } },
      { reason: 'uncounted', rows: 1, first: { row: 3, column: 'off', value: 1.25 } },
      { reason: 'no_time', rows: 1, first: { row: 4 } },
    ]);
    expect(summary.calculated).toBe(1);
    const v = calculated(ds, settings);
    // Every value that can be known is given, and no other.
    expect(v.boil_off).toEqual([null, null, 10, 10, 10, 10, 10, 10, 10]);
    expect(v.days).toEqual([1, 1, null, 1, 0, null, 1, 1, 1]);
    expect(v.per_day).toEqual([null, null, null, 10, null, null, 10, 10, 10]);
    expect(v.guaranteed).toEqual([10, 10, null, null, 0, null, null, null, 0]);
    expect(v.excess).toEqual([null, null, null, null, 10, null, null, null, 0]);
  });
});

/** Noon reports of two voyages, the second's first report between those of the first. */
const LOG = {
  voyage: { type: 'string' },
  at: { type: 'datetime' },
  aboard: { unit: 'm3' },
  loaded: { unit: 'm3' },
  discharged: { unit: 'm3' },
  hours: { unit: 'h' },
} as const satisfies Record<string, Column>;
const BY_VOYAGE: Settings['readings'] = { quantity: 'aboard', time: 'at', by: ['voyage'] };

describe('the boil-off between readings', () => {
  it('follows each series in the order of its times, whatever the order of the rows', () => {
    const ds = table(LOG, [
      ['12L', '2026-03-03T12:00', 9_540, null, null, 24],
      ['12L', '2026-03-01T12:00', 10_000, null, null, null],
      ['13L', '2026-03-02T00:00', 5_000, null, null, null],
      ['12L', '2026-03-02T12:00', 9_760, null, null, 24],
      ['13L', '2026-03-04T00:00', 4_900, null, null, 48],
    ]);
    const v = calculated(ds, { readings: BY_VOYAGE, base: { reading: 'first' } });
    expect(v).toEqual({
      boil_off: [220, null, null, 240, 100],
      days: [1, null, null, 1, 2],
      per_day: [220, null, null, 240, 50],
      rate: [2.2, null, null, 2.4, 1],
      total_boil_off: [460, null, null, 240, 100],
      total_days: [2, null, null, 1, 2],
      mean_per_day: [230, null, null, 240, 50],
      mean_rate: [2.3, null, null, 2.4, 1],
      last_reading: [true, false, false, false, true],
    });
    expect(found(ds, { readings: BY_VOYAGE, base: { reading: 'first' } })).toEqual({
      unit: 'm3',
      clock: 'instants',
      rows: 5,
      calculated: 3,
      series: 2,
      total: { boilOff: 560, days: 4 },
      gaps: [],
      noTotals: 0,
      rises: null,
      highest: { row: 3, perDay: 240, rate: 2.4 },
      statedTime: null,
      guarantee: null,
    });
  });

  it('leaves out what was put in and taken out, also in a row that is no reading', () => {
    const ds = table(LOG, [
      ['12L', '2026-03-01T12:00', 100_000, 90_000, null, null],
      // 30,000 discharged at the first port, and 150 boiled off.
      ['12L', '2026-03-02T12:00', 69_850, null, 30_000, 24],
      // No figure of the tanks; 500 put back at the terminal.
      ['12L', '2026-03-03T12:00', null, 500, 40, 24],
      ['12L', '2026-03-04T12:00', 70_000, null, 0, 24],
    ]);
    const settings: Settings = { readings: BY_VOYAGE, added: 'loaded', removed: 'discharged', duration: 'hours' };
    const v = calculated(ds, settings);
    // What was loaded up to the first reading is in it already.
    expect(v.boil_off).toEqual([null, 150, null, 310]);
    expect(v.days).toEqual([null, 1, null, 2]);
    expect(v.per_day).toEqual([null, 150, null, 155]);
    expect(v.total_boil_off).toEqual([null, 150, null, 460]);
    expect(v.total_days).toEqual([null, 1, null, 3]);
    expect(v.last_reading).toEqual([false, false, false, true]);
    const summary = found(ds, settings);
    expect(summary).toMatchObject({
      rows: 4,
      calculated: 2,
      series: 1,
      clock: 'stated',
      noTotals: 0,
      statedTime: null,
    });
    expect(summary.gaps).toEqual([{ reason: 'missing', rows: 1, first: { row: 2, column: 'aboard' } }]);
  });

  it('gives no value that a cell in between keeps from being known, nor a total after it', () => {
    const ds = table(LOG, [
      ['12L', '2026-03-01T12:00', 1_000, null, null, 24],
      ['12L', '2026-03-02T12:00', null, -5, null, 24],
      ['12L', '2026-03-03T12:00', 980, null, null, 24],
      ['12L', '2026-03-04T12:00', 970, null, null, null],
      ['12L', '2026-03-05T12:00', 960, null, null, 24],
    ]);
    const settings: Settings = { readings: BY_VOYAGE, added: 'loaded', duration: 'hours' };
    const v = calculated(ds, settings);
    expect(v.boil_off).toEqual([null, null, null, 10, 10]);
    expect(v.days).toEqual([null, null, 2, null, 1]);
    expect(v.per_day).toEqual([null, null, null, null, 10]);
    expect(v.total_boil_off).toEqual([null, null, null, null, null]);
    expect(v.total_days).toEqual([null, null, 2, null, null]);
    const summary = found(ds, settings);
    // The gap of a reading names the row of the cell at fault.
    expect(summary.gaps).toEqual([
      { reason: 'missing', rows: 2, first: { row: 1, column: 'aboard' } },
      { reason: 'impossible', rows: 1, first: { row: 1, column: 'loaded', value: -5 } },
    ]);
    expect(summary).toMatchObject({ rows: 5, series: 1, calculated: 1, noTotals: 3 });
    expect(summary.total).toEqual({ boilOff: 10, days: 1 });
  });

  it('keeps two readings of one time, whose boil-off has no time to be spread over', () => {
    const ds = table({ day: { type: 'date' }, tank: { unit: 't' } }, [
      ['2026-03-01', 500],
      ['2026-03-03', 480],
      ['2026-03-03', 470],
      ['2026-03-04', 465],
    ]);
    const settings: Settings = {
      readings: { quantity: 'tank', time: 'day', by: [] },
      guarantee: { limit: { amount: 8 } },
    };
    const v = calculated(ds, settings);
    expect(v.boil_off).toEqual([null, 20, 10, 5]);
    expect(v.days).toEqual([null, 2, 0, 1]);
    expect(v.per_day).toEqual([null, 10, null, 5]);
    expect(v.excess).toEqual([null, 4, 10, -3]);
    expect(v.total_excess).toEqual([null, 4, 14, 11]);
    expect(v.total_guaranteed).toEqual([null, 16, 16, 24]);
    const summary = found(ds, settings);
    expect(summary).toMatchObject({ unit: 't', clock: 'dates', noTotals: 0, total: { boilOff: 35, days: 3 } });
    expect(summary.gaps).toEqual([{ reason: 'no_time', rows: 1, first: { row: 2 } }]);
    expect(summary.guarantee).toEqual({
      rows: 3,
      above: 2,
      guaranteed: 24,
      excess: 11,
      most: { row: 2, excess: 10 },
    });
  });

  it('names a quantity that grew by more than was put in, and leaves its value as it is', () => {
    const ds = table(LOG, [
      ['12L', '2026-03-01T12:00', 1_000, null, null, null],
      // 984 with its digits swapped.
      ['12L', '2026-03-02T12:00', 948, null, null, null],
      ['12L', '2026-03-03T12:00', 968, null, null, null],
      ['12L', '2026-03-04T12:00', 952, null, null, null],
    ]);
    const summary = found(ds, { readings: BY_VOYAGE });
    expect(calculated(ds, { readings: BY_VOYAGE }).boil_off).toEqual([null, 52, -20, 16]);
    expect(summary.rises).toEqual({ rows: 1, first: { row: 2, boilOff: -20 } });
    expect(summary.highest).toEqual({ row: 1, perDay: 52, rate: null });
  });

  it('takes no rise and no excess from what doubles are out by', () => {
    const ds = table({ before: { unit: 'm3' }, after: { unit: 'm3' }, out: { unit: 'm3' }, took: { unit: 'd' } }, [
      // 100.3 − 50.1 is 50.199999999999996 as doubles take it.
      [100.3, 50.1, 50.2, 1],
      [50.2, 50.1, null, 1],
    ]);
    const settings: Settings = {
      readings: { before: 'before', after: 'after' },
      duration: 'took',
      removed: 'out',
      guarantee: { limit: { amount: 0 } },
    };
    expect(calculated(ds, settings).boil_off?.[0]).toBeLessThan(0);
    const summary = found(ds, settings);
    expect(summary.rises).toBeNull();
    expect(summary.guarantee).toMatchObject({ rows: 2, above: 1 });
  });

  it('says where a stated time is furthest from the times of the readings, as with a report missing', () => {
    const ds = table(LOG, [
      ['12L', '2026-03-01T12:00', 1_000, null, null, 24],
      // The ship's clocks went forward one hour.
      ['12L', '2026-03-02T12:00', 990, null, null, 23],
      // The report of 3 March is missing.
      ['12L', '2026-03-04T12:00', 970, null, null, 24],
    ]);
    expect(found(ds, { readings: BY_VOYAGE, duration: 'hours' }).statedTime).toEqual({
      row: 2,
      stated: 1,
      between: 2,
    });
  });

  it('says what the time is counted from', () => {
    const rows: Cell[][] = [
      ['12L', '2026-03-01T12:00', 1_000, null, null, null],
      ['12L', '2026-03-02T12:00', 990, null, null, 24],
    ];
    const clock = (zone: TimezoneMode) =>
      found(table({ ...LOG, at: { type: 'datetime', zone } }, rows), { readings: BY_VOYAGE }).clock;
    expect([clock('utc'), clock('offset'), clock('naive-assumed-utc')]).toEqual(['instants', 'instants', 'local']);
  });

  it('leaves out excluded rows and rows without a time', () => {
    const ds = table(LOG, [
      ['12L', '2026-03-01T12:00', 1_000, null, null, null],
      ['12L', '2026-03-02T12:00', 9_900, null, null, null],
      ['12L', null, 985, null, null, null],
      ['12L', '2026-03-03T12:00', 980, null, null, null],
    ]);
    const excluded = new RowSet(ds.rowCount);
    excluded.add(1);
    const st = state(ds, { excluded });
    expect(calculated(ds, { readings: BY_VOYAGE }, st)).toMatchObject({
      boil_off: [null, null, 20],
      per_day: [null, null, 10],
      last_reading: [false, false, true],
    });
    expect(found(ds, { readings: BY_VOYAGE }, st)).toMatchObject({
      rows: 3,
      series: 1,
      calculated: 1,
      gaps: [{ reason: 'missing', rows: 1, first: { row: 2, column: 'at' } }],
    });
  });

  it('is empty where it is past the largest number, which names the quantity', () => {
    const ds = table({ before: { unit: 'm3' }, after: { unit: 'm3' }, in: { unit: 'm3' }, took: { unit: 'd' } }, [
      [1.7e308, 0, 1.7e308, 1],
      [3, 1, 0, 1],
    ]);
    const settings: Settings = { readings: { before: 'before', after: 'after' }, duration: 'took', added: 'in' };
    expect(calculated(ds, settings).boil_off).toEqual([null, 2]);
    expect(found(ds, settings).gaps).toEqual([
      { reason: 'impossible', rows: 1, first: { row: 0, column: 'before', value: 1.7e308 } },
    ]);
  });

  it('has no time where the stated times add up past the largest number', () => {
    const ds = table({ ...LOG, hours: { unit: 'd' } }, [
      ['12L', '2026-03-01T12:00', 1_000, null, null, null],
      ['12L', '2026-03-02T12:00', null, null, null, 1.7e308],
      ['12L', '2026-03-03T12:00', 990, null, null, 1.7e308],
      ['12L', '2026-03-04T12:00', 980, null, null, 1],
    ]);
    const settings: Settings = { readings: BY_VOYAGE, duration: 'hours' };
    expect(calculated(ds, settings)).toMatchObject({
      boil_off: [null, null, 10, 10],
      days: [null, null, null, 1],
      per_day: [null, null, null, 10],
      total_days: [null, null, null, null],
      mean_per_day: [null, null, null, null],
    });
    expect(found(ds, settings)).toMatchObject({ calculated: 1, noTotals: 2, total: { boilOff: 10, days: 1 } });
    // Nor does a time that does not count: it is longer than any there was.
    const off: Settings = { readings: BY_VOYAGE, guarantee: { limit: { amount: 5 }, uncounted: 'hours' } };
    expect(calculated(ds, off).excess).toEqual([null, null, null, 0]);
    expect(found(ds, off).gaps).toEqual([
      { reason: 'missing', rows: 1, first: { row: 1, column: 'aboard' } },
      { reason: 'uncounted', rows: 1, first: { row: 2, column: 'hours', value: Number.MAX_VALUE } },
    ]);
  });
});

describe('the units of a boil-off step', () => {
  it('are those of its columns, taken to m³ or t and to days', () => {
    const ds = table(
      { a: { unit: 'kg' }, b: { unit: 't' }, in: { unit: 'kg' }, took: { unit: 'h' }, per: { unit: 'kg/h' } },
      [[500_000, 480, 4_000, 48, 250]],
    );
    const settings: Settings = {
      readings: { before: 'a', after: 'b' },
      added: 'in',
      duration: 'took',
      guarantee: { limit: { column: 'per' } },
    };
    // 250 kg/h is 6 t a day.
    expect(calculated(ds, settings)).toMatchObject({
      boil_off: [24],
      days: [2],
      per_day: [12],
      guaranteed: [expect.closeTo(12, 12)],
    });
    const view = buildWorkingView(ds, state(ds, { steps: [{ ...whole(settings), id: 's1', seq: 5 } as Step] }));
    expect(Object.fromEntries(view.schema.columns.slice(5).map((c) => [c.name, c.unit.value]))).toEqual({
      '= boil_off': 't',
      '= days': 'd',
      '= per_day': 't/d',
      '= guaranteed': 't',
      '= excess': 't',
    });
  });

  it('are each a unit of the registry', () => {
    for (const output of BOIL_OFF_OUTPUTS) {
      for (const unit of ['m3', 't'] as const) {
        const code = boilOffOutputUnit(output, unit);
        if (output === 'last_reading') expect(code).toBeNull();
        else expect(getUnit(code ?? '')?.code, `${output} ${unit}`).toBe(code);
      }
    }
  });
});

describe('the columns of a boil-off step', () => {
  const everything: BoilOffStep = {
    kind: 'boil_off',
    readings: { quantity: 'q', time: 't', by: ['s1', 's2'] },
    duration: 'd',
    added: 'a',
    removed: 'r',
    base: { column: 'b' },
    guarantee: { limit: { column: 'l' }, uncounted: 'u' },
    columns: [{ output: 'per_day', name: 'Boil-off per day' }],
  };

  it('are read the first quantity first, and each is taken to another by the same settings', () => {
    expect(boilOffColumns(everything)).toEqual(['q', 't', 's1', 's2', 'd', 'a', 'r', 'b', 'l', 'u']);
    const mapped = mapBoilOffColumns(everything, (c) => c.toUpperCase());
    expect(boilOffColumns(mapped)).toEqual(['Q', 'T', 'S1', 'S2', 'D', 'A', 'R', 'B', 'L', 'U']);
    expect(mapBoilOffColumns(mapped, (c) => c.toLowerCase())).toEqual(everything);
    const { duration: _, ...rest } = everything;
    const passage: BoilOffStep = { ...rest, readings: { before: 'x', after: 'y', start: 'v', end: 'w' } };
    expect(boilOffColumns(passage)).toEqual(['x', 'y', 'v', 'w', 'a', 'r', 'b', 'l', 'u']);
    expect(
      mapBoilOffColumns(
        mapBoilOffColumns(passage, (c) => c.toUpperCase()),
        (c) => c.toLowerCase(),
      ),
    ).toEqual(passage);
    const typed: BoilOffStep = {
      ...rest,
      readings: { before: 'x', after: 'y', start: 'v', end: 'w' },
      base: { reading: 'first' },
      guarantee: { limit: { share: 0.1 } },
    };
    expect(boilOffColumns(typed)).toEqual(['x', 'y', 'v', 'w', 'a', 'r']);
    expect(mapBoilOffColumns(typed, (c) => c)).toEqual(typed);
  });

  it('come after the last column it reads, and are made from the first quantity', () => {
    const ds = table(LOG, [
      ['12L', '2026-03-01T12:00', 1_000, null, null, null],
      ['12L', '2026-03-02T12:00', 990, null, null, 24],
    ]);
    const step: Step = {
      kind: 'boil_off',
      readings: BY_VOYAGE,
      columns: [
        { output: 'per_day', name: ' Boil-off / day ' },
        { output: 'last_reading', name: 'Last' },
      ],
      id: 's4',
      seq: 12,
    };
    const { columns } = buildWorkingView(ds, state(ds, { steps: [step] })).schema;
    expect(columns.map((c) => c.id)).toEqual([
      'voyage',
      'at',
      'aboard',
      'aboard~boil_Boil_off___day',
      'aboard~boil_Last',
      'loaded',
      'discharged',
      'hours',
    ]);
    expect(columns[3]).toMatchObject({
      name: 'Boil-off / day',
      sourceIndex: 2,
      type: { value: 'number', overriddenBy: 12 },
      role: { value: 'measure' },
      unit: { value: 'm3/d' },
      quantity: 'volume_rate',
      derivedFrom: { column: 'aboard', step: 's4' },
    });
    expect(columns[4]).toMatchObject({ type: { value: 'boolean' }, role: { value: 'text' }, unit: { value: null } });
  });

  it('are worked out before every filter, so the last reading of each series keeps its totals', () => {
    const ds = table(LOG, [
      ['12L', '2026-03-01T12:00', 1_000, null, null, null],
      ['12L', '2026-03-02T12:00', 990, null, null, 24],
      ['13L', '2026-03-05T12:00', 800, null, null, null],
      ['13L', '2026-03-07T12:00', 760, null, null, 48],
    ]);
    const step = whole({ readings: BY_VOYAGE });
    const last = 'aboard~boil___last_reading';
    const steps = [
      { ...step, id: 's1', seq: 2 },
      { kind: 'filter', predicate: { column: last, op: 'eq', value: true }, id: 's2', seq: 3 },
    ] as Step[];
    const view = buildOutputView(ds, state(ds, { steps }));
    const total = 'aboard~boil___total_boil_off';
    expect([...view.rows()].map((r) => [view.value(r, 'voyage'), view.value(r, total)])).toEqual([
      ['12L', 10],
      ['13L', 40],
    ]);
  });
});

describe('a boil-off step in plain language', () => {
  const ds = table(
    {
      voyage: { type: 'string' },
      at: { type: 'datetime' },
      aboard: { unit: 'm3' },
      took: { unit: 'h' },
      x: { unit: 'm3' },
    },
    [],
  );
  const text = (s: Omit<BoilOffStep, 'kind' | 'columns'>) =>
    describeStep({ kind: 'boil_off', ...s, columns: [{ output: 'per_day', name: 'Per day' }] }, ds.schema).text;

  it('says what it reads, what it counts and what it compares with', () => {
    expect(text({ readings: BY_VOYAGE })).toBe(
      'Calculate Per day from the readings of aboard at the times in at: each series of voyage in time order',
    );
    expect(
      text({
        readings: { quantity: 'aboard', time: 'at', by: [] },
        duration: 'took',
        added: 'x',
        removed: 'x',
        base: { value: 138_249.5 },
        guarantee: { limit: { share: 0.15 }, uncounted: 'took' },
      }),
    ).toBe(
      'Calculate Per day from the readings of aboard at the times in at: all rows as one series in time order; ' +
        'the time as took states it; plus what was put in, in x; less what was taken out, in x; ' +
        'the rate as a share of 138249.5 m3; against a guaranteed 0.15 % of it per day; the time in took not counted',
    );
    expect(
      text({
        readings: { before: 'aboard', after: 'x', start: 'at', end: 'at' },
        base: { reading: 'first' },
        guarantee: { limit: { amount: 200 } },
      }),
    ).toBe(
      'Calculate Per day for the passage in each row, from aboard before it to x after it: the time from at to at; ' +
        'the rate as a share of aboard; against a guaranteed 200 m3 per day',
    );
    const template = textOf(
      describeStep(
        { kind: 'boil_off', readings: BY_VOYAGE, columns: [{ output: 'per_day', name: 'Per day' }] },
        ds.schema,
      ),
    ).template;
    expect(template).toBe('Calculate {0} from the readings of {1} at the times in {2}: {3}');
  });
});

describe('a boil-off step is refused', () => {
  const ds = table(
    {
      voyage: { type: 'string' },
      at: { type: 'datetime' },
      day: { type: 'date' },
      local: { type: 'datetime', zone: 'naive-assumed-utc' },
      aboard: { unit: 'm3' },
      after: { unit: 'm3' },
      tonnes: { unit: 't' },
      bare: {},
      hours: { unit: 'h' },
      share: { unit: '%/d' },
      gasRate: { unit: 'Sm3/d' },
    },
    [
      ['12L', '2026-03-01T12:00', '2026-03-01', '2026-03-01T12:00', 1_000, 990, 450, 1, 24, 0.1, 5],
      ['12L', '2026-03-02T12:00', '2026-03-02', '2026-03-02T12:00', 990, 980, 445, 1, 24, 0.1, 5],
    ],
  );
  const step = (over: Record<string, unknown>): BoilOffStep =>
    ({
      kind: 'boil_off',
      readings: BY_VOYAGE,
      columns: [{ output: 'per_day', name: 'Per day' }],
      ...over,
    }) as unknown as BoilOffStep;
  const said = (over: Record<string, unknown>) => refusal(ds, step(over));

  it('when its settings do not say what they should', () => {
    expect(refusal(ds, step({}))).toBe('accepted');
    for (const readings of [
      undefined,
      {},
      { quantity: 'aboard' },
      { quantity: 'aboard', time: 'at', by: [], after: 'x' },
    ]) {
      expect(said({ readings })).toMatch(/^The step does not say which columns hold the readings\. Choose the columns/);
    }
    expect(said({ readings: { quantity: 'aboard', time: 'at' } })).toBe(
      'The series columns are not a list of column IDs. Give the columns that tell series apart, or none.',
    );
    expect(said({ readings: { before: 'aboard', after: 'after' } })).toBe(
      'The step does not say how long each passage took. Choose the columns of its start and its end, or the one that states the time it took.',
    );
    expect(said({ readings: { before: 'aboard', after: 'after', start: 'at', end: 'local' }, duration: 'hours' })).toBe(
      'The step takes the time of each passage both from a column that states it and from its start and end. Leave one of the two out.',
    );
    expect(said({ added: 7 })).toBe(
      'The step does not say which column holds what was put in. Choose a column, or leave it out.',
    );
    for (const base of [7, {}, { value: 1, column: 'after' }, { column: 3 }, { reading: 'last' }]) {
      expect(said({ base })).toMatch(/^The step does not say what the boil-off rate is a share of\. Give an amount/);
    }
    for (const value of [0, -1, '5', null]) {
      expect(said({ base: { value } })).toBe(
        `The amount the rate is a share of is given as ${JSON.stringify(value)}, which is not a number above zero. Type the capacity of the tanks, or the amount that the contract names.`,
      );
    }
    for (const guarantee of [3, {}, { limit: {} }, { limit: { share: 1, amount: 2 } }, { limit: { column: 1 } }]) {
      expect(said({ guarantee })).toMatch(/^The step does not say what boil-off is guaranteed\. Give a share per day/);
    }
    expect(said({ guarantee: { limit: { amount: -2 } } })).toBe(
      'The guaranteed boil-off is given as -2, which is not a number of zero or more. Type the share or the amount per day that the contract names.',
    );
    expect(said({ guarantee: { limit: { amount: 2 }, uncounted: 4 } })).toBe(
      'The step does not say which column holds the time that does not count. Choose a column, or leave it out.',
    );
    const nothing =
      'The guaranteed boil-off is a share per day, and the step does not say of what. Say what the boil-off rate is a share of.';
    expect(said({ guarantee: { limit: { share: 0.1 } } })).toBe(nothing);
    expect(said({ guarantee: { limit: { column: 'share' } } })).toBe(nothing);
  });

  it('when a column is not what it is chosen for', () => {
    expect(said({ readings: { quantity: 'voyage', time: 'at', by: [] } })).toBe(
      'voyage holds string values, and the quantity in the tanks is a number. Choose a number column, or change the column type first.',
    );
    expect(said({ readings: { quantity: 'bare', time: 'at', by: [] } })).toBe(
      'bare has no unit, and the quantity in the tanks needs one. Set the column unit first, such as m3.',
    );
    expect(said({ readings: { quantity: 'hours', time: 'at', by: [] } })).toBe(
      'hours is in h, which is neither a unit of volume nor one of mass. Choose a column of volumes, such as in m3, or of masses, such as in t, or correct its unit first.',
    );
    expect(said({ readings: { quantity: 'aboard', time: 'voyage', by: [] } })).toBe(
      'voyage holds string values, and the time of the reading is a date or a date and time. Choose a date or date-time column, or change the column type first.',
    );
    expect(said({ readings: { quantity: 'aboard', time: 'at', by: ['voyage', 'voyage'] } })).toBe(
      'voyage is named twice as a series column. Name each series column once.',
    );
    expect(said({ readings: { quantity: 'aboard', time: 'at', by: ['at'] } })).toBe(
      'at is chosen for the time of the reading and for telling series apart. Choose another column for one of them.',
    );
    expect(said({ readings: { quantity: 'aboard', time: 'at', by: ['gone'] } })).toBe(
      'There is no column gone at this step. Choose a listed column.',
    );
    expect(said({ removed: 'tonnes' })).toBe(
      'tonnes is in t, which is not a unit of volume. Choose a column in m3, L, bbl, ft3, or correct its unit first.',
    );
    expect(said({ added: 'aboard' })).toBe(
      'aboard is chosen for the quantity in the tanks and for what was put in. Choose another column for one of them.',
    );
    expect(said({ duration: 'share' })).toBe(
      'share is in %/d, which is not a unit of time. Choose a column in s, min, h, d, or correct its unit first.',
    );
    expect(said({ guarantee: { limit: { column: 'gasRate' } } })).toBe(
      'gasRate is in Sm3/d, which is neither a share per day nor a unit of volume flow rate. Choose a column in m3/s, m3/h, m3/d, bbl/d, %/d, or correct its unit first.',
    );
  });

  it('when no time can be counted between the start and the end of a passage', () => {
    const passage = (start: string, end: string) =>
      said({ readings: { before: 'aboard', after: 'after', start, end } });
    expect(passage('at', 'day')).toBe(
      'at holds datetime values and day holds date values, so the time between them cannot be counted. Choose two columns of dates, or two of dates and times.',
    );
    const zones =
      'The times in at are instants and those in local name no time zone, so the time between them cannot be counted. Read the times in local as local times first, or choose the column that states the time each passage took.';
    expect(passage('at', 'local')).toBe(zones);
    expect(passage('local', 'at')).toBe(zones);
  });

  it('when a value it is to give is not one, or its settings do not lead to it', () => {
    expect(said({ columns: [{ output: 'per_day' }] })).toMatch(/^The new columns are not a list of values and names\./);
    expect(said({ columns: [] })).toBe('The step calculates no value. Choose at least one value.');
    expect(said({ columns: [{ output: 'loss', name: 'Loss' }] })).toBe(
      'A boil-off step does not calculate loss. Choose a listed value.',
    );
    expect(said({ columns: [{ output: 'rate', name: 'Rate' }] })).toBe(
      'With these settings the step does not calculate rate: it needs a setting that is not given. Leave it out, or give the settings it needs.',
    );
    expect(
      said({
        readings: { before: 'aboard', after: 'after' },
        duration: 'hours',
        columns: [{ output: 'last_reading', name: 'Last' }],
      }),
    ).toMatch(/^With these settings the step does not calculate last_reading/);
    expect(said({ columns: [{ output: 'per_day', name: 'aboard' }] })).toBe(
      'There is already a column named aboard. Choose another name.',
    );
    // Validation alone finds the same.
    const v = validateStep(step({ columns: [] }), ds.schema);
    expect(v.ok ? null : v.error.message).toBe('The step calculates no value.');
  });

  it('when it would give no row all its values, by the reason of the most rows', () => {
    const NONE = 'No row has all the values the step calculates: ';
    const one = (rows: Cell[][], settings: Partial<Settings> = {}) =>
      refusal(table(LOG, rows), { ...whole({ readings: BY_VOYAGE, ...settings }) });
    expect(
      one([
        ['1', '2026-03-01T12:00', 10, null, null, null],
        ['2', '2026-03-02T12:00', 9, null, null, null],
      ]),
    ).toBe(
      'No reading has one before it to be compared with: every series has only one. Tell series apart only by columns whose values stay the same from one reading to the next, such as the voyage.',
    );
    expect(
      one([
        ['1', '2026-03-01T12:00', null, null, null, null],
        ['1', '2026-03-02T12:00', 9, null, null, null],
      ]),
    ).toBe(`${NONE}row 1 has no value in aboard. Check that each value is read from the column that holds it.`);
    // Two of three series have two readings, so what is wrong is the time they do not state.
    expect(
      one(
        [
          ['1', '2026-03-01T12:00', 10, null, null, null],
          ['1', '2026-03-02T12:00', 9, null, null, null],
          ['2', '2026-03-01T12:00', 10, null, null, null],
          ['2', '2026-03-02T12:00', 9, null, null, null],
          ['3', '2026-03-02T12:00', 9, null, null, null],
        ],
        { duration: 'hours' },
      ),
    ).toBe(`${NONE}row 2 has no value in hours. Check that each value is read from the column that holds it.`);
    expect(
      one([
        ['1', '2026-03-01T12:00', -10, null, null, null],
        ['1', '2026-03-02T12:00', -9, null, null, null],
      ]),
    ).toBe(
      `${NONE}row 1 has -10 in aboard, which cannot be. Check that each value is read from the column that holds it, and the unit of each column.`,
    );
    expect(
      one([
        ['1', '2026-03-01T12:00', 10, null, null, null],
        ['1', '2026-03-01T12:00', 9, null, null, null],
      ]),
    ).toBe(
      `${NONE}no time passed between the reading in row 2 and the one before it. Check which column holds which time.`,
    );
    expect(
      one(
        [
          ['1', '2026-03-01T12:00', 10, null, null, null],
          ['1', '2026-03-02T12:00', 9, null, null, 31],
        ],
        { guarantee: { limit: { amount: 1 }, uncounted: 'hours' } },
      ),
    ).toBe(
      `${NONE}up to row 2, 1.2917 days in hours do not count, which is longer than the time there was. Check which column holds the time that does not count, and its unit.`,
    );
    const backwards = table({ a: { unit: 'm3' }, b: { unit: 'm3' }, s: { type: 'date' }, e: { type: 'date' } }, [
      [10, 9, '2026-03-02', '2026-03-01'],
    ]);
    expect(refusal(backwards, whole({ readings: { before: 'a', after: 'b', start: 's', end: 'e' } }))).toBe(
      `${NONE}the passage in row 1 ends before it starts. Check which column holds the start and which the end.`,
    );
    const still = table({ a: { unit: 'm3' }, b: { unit: 'm3' }, took: { unit: 'h' } }, [[10, 9, 0]]);
    expect(refusal(still, whole({ readings: { before: 'a', after: 'b' }, duration: 'took' }))).toBe(
      `${NONE}the passage in row 1 took no time. Check which column holds which time.`,
    );
    // A dataset without rows gives none, and is not refused.
    expect(one([])).toBe('accepted');
  });
});
