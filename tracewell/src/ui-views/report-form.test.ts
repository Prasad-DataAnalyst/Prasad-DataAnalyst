import { describe, expect, it } from 'vitest';
import {
  MAX_REPORT_VALUES,
  type ColumnRole,
  type ColumnSchema,
  type LogicalType,
  type ProductionReport,
  type QuantityKind,
  type Step,
  type TableSchema,
} from '@tw/model';
import {
  basesFor,
  formOn,
  initialReport,
  isAsked,
  nextSeries,
  nextValue,
  proposedBasis,
  reportSettings,
  seriesChoices,
  shownOf,
  valueChoices,
  type ReportForm,
} from './report-form';

type Spec = [name: string, type: LogicalType, role: ColumnRole, unit?: string, quantity?: QuantityKind];

const column = ([name, type, role, unit, quantity]: Spec, more: Partial<ColumnSchema> = {}): ColumnSchema =>
  ({
    id: name,
    name,
    type: { value: type },
    role: { value: role },
    unit: { value: unit ?? null },
    quantity: quantity ?? null,
    ...more,
  }) as ColumnSchema;

const table = (...columns: ColumnSchema[]) => ({ datasetId: 'd1', name: 'wells', columns }) as unknown as TableSchema;

/** The daily production report of a field: a row for each well and day. */
const wells = table(
  column(['Well', 'string', 'id']),
  column(['Status', 'string', 'text']),
  column(['Hours on', 'number', 'measure', 'h', 'time']),
  column(['Oil', 'integer', 'measure', 'bbl', 'volume']),
  column(['THP', 'number', 'measure', 'barg', 'pressure_gauge']),
  column(['Report date', 'date', 'time']),
);

/** A meter's flow resampled by the day, with the columns the resample makes. */
const resample = {
  id: 's2',
  kind: 'resample',
  time: 'Timestamp',
  interval: 'day',
  by: ['Meter'],
  aggregations: [
    { column: 'Flow', method: 'time_mean' },
    { column: 'Flow', method: 'time_total' },
    { column: 'Flow', method: 'time_covered' },
    { column: 'Flow', method: 'max' },
    { column: 'Tank', method: 'last' },
    { column: 'Trips', method: 'count' },
    { column: 'THP', method: 'time_mean' },
  ],
  gaps: 'mark',
} as unknown as Step;
const made = (spec: Spec, id: string, from: string) =>
  column(spec, { id, derivedFrom: { column: from, step: 's2' } } as Partial<ColumnSchema>);
const days = table(
  column(['Meter', 'string', 'id']),
  made(['Timestamp (day)', 'date', 'time'], 'Timestamp~agg-period', 'Timestamp'),
  made(['Rows', 'integer', 'measure'], 'Timestamp~agg-rows', 'Timestamp'),
  made(['Flow (time-weighted mean)', 'number', 'measure', 'MMscf/d', 'std_volume_rate'], 'Flow~agg-time_mean', 'Flow'),
  made(['Flow (total over time)', 'number', 'measure', 'MMscf', 'std_volume'], 'Flow~agg-time_total', 'Flow'),
  made(['Flow (hours with a value)', 'number', 'measure', 'h', 'time'], 'Flow~agg-time_covered', 'Flow'),
  made(['Flow (maximum)', 'number', 'measure', 'MMscf/d', 'std_volume_rate'], 'Flow~agg-max', 'Flow'),
  made(['Tank (last)', 'number', 'measure', 'bbl', 'volume'], 'Tank~agg-last', 'Tank'),
  made(['Trips (count of values)', 'integer', 'measure'], 'Trips~agg-count', 'Trips'),
  made(['THP (time-weighted mean)', 'number', 'measure', 'barg', 'pressure_gauge'], 'THP~agg-time_mean', 'THP'),
);

const form = (more: Partial<ReportForm> = {}): ReportForm => ({
  period: 'day',
  day: null,
  month: null,
  date: 'Report date',
  series: ['Well'],
  values: [{ column: 'Oil', as: 'total' }],
  ...more,
});

describe('how a value can add up, and how it is first said to', () => {
  it.each<[Spec, string, string]>([
    [['Oil', 'integer', 'measure', 'bbl', 'volume'], 'total', 'total mean last'],
    [['Gas', 'number', 'measure', 'Mscf', 'std_volume'], 'total', 'total mean last'],
    [['Gas rate', 'number', 'measure', 'MMscf/d', 'std_volume_rate'], 'total', 'total mean last'],
    [['Hours on', 'number', 'measure', 'h', 'time'], 'total', 'total mean last'],
    [['THP', 'number', 'measure', 'barg', 'pressure_gauge'], 'mean', 'mean last'],
    [['Flowline temperature', 'number', 'measure', 'degC', 'temperature'], 'mean', 'mean last'],
    // Without a unit, or with one the registry does not know, only the analyst can say it adds up.
    [['Choke', 'number', 'measure'], 'mean', 'total mean last'],
    [['Injected', 'number', 'measure', 'drums'], 'mean', 'total mean last'],
    [['Spill width', 'number', 'measure', 'm', 'length'], 'mean', 'total mean last'],
    // What stands at a moment is an amount too, and never the sum of its days.
    [['Closing stock', 'number', 'measure', 'bbl', 'volume'], 'last', 'total mean last'],
    [['Tank inventory', 'number', 'measure', 'bbl', 'volume'], 'last', 'total mean last'],
    [['Oil MTD', 'number', 'measure', 'bbl', 'volume'], 'last', 'total mean last'],
    [['Gas_cum', 'number', 'measure', 'Mscf', 'std_volume'], 'last', 'total mean last'],
    [['Water totaliser', 'number', 'measure', 'bbl', 'volume'], 'last', 'total mean last'],
    // Those words inside another word say nothing.
    [['Stockton oil', 'number', 'measure', 'bbl', 'volume'], 'total', 'total mean last'],
    [['Documented oil', 'number', 'measure', 'bbl', 'volume'], 'total', 'total mean last'],
  ])('%s', (spec, proposed, bases) => {
    const c = column(spec);
    expect(basesFor(c).join(' ')).toBe(bases);
    expect(proposedBasis(c, [])).toBe(proposed);
  });

  it('goes by the method of a resample that made the column', () => {
    const of = (id: string) => proposedBasis(days.columns.find((c) => c.id === id) as ColumnSchema, [resample]);
    expect(of('Flow~agg-time_mean')).toBe('total');
    expect(of('Flow~agg-time_total')).toBe('total');
    expect(of('Flow~agg-time_covered')).toBe('total');
    expect(of('Trips~agg-count')).toBe('total');
    // The greatest flows of the days are not a flow of the month, and a pressure never adds up.
    expect(of('Flow~agg-max')).toBe('mean');
    expect(of('THP~agg-time_mean')).toBe('mean');
    expect(of('Tank~agg-last')).toBe('last');
  });
});

describe('the report first proposed', () => {
  it('takes the date, a series for each value of the ID columns, and every measure', () => {
    expect(initialReport(wells, [])).toEqual({
      period: 'day',
      day: null,
      month: null,
      date: 'Report date',
      series: ['Well'],
      values: [
        { column: 'Hours on', as: 'total' },
        { column: 'Oil', as: 'total' },
        { column: 'THP', as: 'mean' },
      ],
    });
  });

  it('takes the periods and the columns a resample was made by, without the rows it counts', () => {
    const f = initialReport(days, [resample]);
    expect(f?.date).toBe('Timestamp~agg-period');
    expect(f?.series).toEqual(['Meter']);
    expect(f?.values.map((v) => v.column)).toEqual(
      days.columns.map((c) => c.id).filter((id) => id.includes('~agg-') && !/period|rows/.test(id)),
    );
  });

  it('takes the column headed as a well or a meter when no value repeats, as in a file of one day', () => {
    const day = (...names: string[]) =>
      table(
        column(['Day', 'date', 'time']),
        ...names.map((n) => column([n, 'string', 'text'])),
        column(['Oil', 'integer', 'measure', 'bbl', 'volume']),
      );
    const series = (...names: string[]) => initialReport(day(...names), [])?.series;
    expect(series('Remarks', 'Well')).toEqual(['Well']);
    expect(series('Lease', 'WellName', 'Status')).toEqual(['Lease', 'WellName']);
    expect(series('TANK_NO', 'Meter No.')).toEqual(['TANK_NO', 'Meter No.']);
    // A word more says something else, and a remark names no series.
    expect(series('Well type', 'Site condition', 'Remarks')).toEqual([]);
    expect(nextSeries(day('Remarks', 'Tank'), form({ series: [], date: 'Day' }))).toBe('Tank');
    // An ID column, where there is one, says it alone.
    const both = table(...wells.columns, column(['Field', 'string', 'text']));
    expect(initialReport(both, [])?.series).toEqual(['Well']);
  });

  it('prefers the time column to another date, takes any date without one, and needs one', () => {
    const dates = [column(['Installed', 'date', 'text']), column(['Oil', 'integer', 'measure', 'bbl', 'volume'])];
    expect(initialReport(table(...dates, column(['Day', 'date', 'time'])), [])?.date).toBe('Day');
    expect(initialReport(table(...dates), [])?.date).toBe('Installed');
    expect(initialReport(table(dates[1] as ColumnSchema), [])).toBeNull();
  });

  it('gives no more values than a report has, and none where there is no measure', () => {
    const many = Array.from({ length: MAX_REPORT_VALUES + 3 }, (_, i) =>
      column([`V${i}`, 'number', 'measure', 'bbl', 'volume']),
    );
    const full = initialReport(table(column(['Day', 'date', 'time']), ...many), []) as ReportForm;
    expect(full.values).toHaveLength(MAX_REPORT_VALUES);
    expect(nextValue(table(...many), full, [])).toBeNull();
    expect(initialReport(table(column(['Day', 'date', 'time']), column(['Well', 'string', 'id'])), [])?.values).toEqual(
      [],
    );
  });
});

describe("the form's columns", () => {
  it('offers every column but the date and a shape to name a series, and the numbers to report', () => {
    const shaped = table(...wells.columns, column(['Shape', 'geometry', 'geometry']));
    expect(seriesChoices(shaped, 'Report date').map((c) => c.id)).toEqual(['Well', 'Status', 'Hours on', 'Oil', 'THP']);
    expect(valueChoices(shaped).map((c) => c.id)).toEqual(['Hours on', 'Oil', 'THP']);
  });

  it('adds an ID before text to the series, and a measure not used yet to the values', () => {
    expect(nextSeries(wells, form({ series: [] }))).toBe('Well');
    expect(nextSeries(wells, form())).toBe('Status');
    const all = form({ series: ['Well', 'Status', 'Hours on', 'THP'] });
    expect(nextSeries(wells, all)).toBeNull();
    expect(nextValue(wells, form(), [])).toEqual({ column: 'Hours on', as: 'total' });
    expect(nextValue(wells, all, [])).toBeNull();
  });

  it('keeps what a change of the steps has left, and proposes the rest again', () => {
    const proposed = initialReport(wells, []) as ReportForm;
    const mine = form({ day: '2026-12-04', series: ['Well', 'Gone'], values: [{ column: 'Oil', as: 'mean' }] });
    expect(formOn(mine, wells, proposed)).toEqual({ ...mine, series: ['Well'] });
    const gone = form({ date: 'Old date', values: [{ column: 'Gone', as: 'total' }] });
    expect(formOn(gone, wells, proposed)).toMatchObject({ date: 'Report date', values: proposed.values });
  });
});

describe('the day or the month asked for', () => {
  it('is the last with a row until one is given, and the field then shows the one the report found', () => {
    expect(reportSettings(form()).of).toBeNull();
    expect(shownOf(form(), null)).toBe('');
    expect(shownOf(form(), '2026-12-05')).toBe('2026-12-05');
    expect(shownOf(form({ period: 'month' }), '2026-12-05')).toBe('2026-12');
    // Emptied, the field stays empty while it is typed in.
    expect(shownOf(form({ day: '' }), '2026-12-05')).toBe('');
    expect(reportSettings(form({ day: '' })).of).toBeNull();
  });

  it('takes the month of the day given until a month is, and leaves the day as it was', () => {
    const day = form({ day: '2026-11-07' });
    expect(reportSettings(day).of).toBe('2026-11-07');
    expect(reportSettings({ ...day, period: 'month' }).of).toBe('2026-11');
    expect(shownOf({ ...day, period: 'month' }, '2026-12-05')).toBe('2026-11');
    const month = form({ period: 'month', day: '2026-11-07', month: '2026-10' });
    expect(reportSettings(month).of).toBe('2026-10');
    expect(reportSettings({ ...month, period: 'day' }).of).toBe('2026-11-07');
    expect(reportSettings(form({ period: 'month', month: '' })).of).toBeNull();
  });

  it('is of the report made when that is of the same day, however it was asked for', () => {
    const asked = reportSettings(form());
    const report = { settings: { ...asked, of: '2026-12-05' } } as ProductionReport;
    expect(isAsked(form(), { asked, report })).toBe(true);
    expect(isAsked(form({ day: '' }), { asked, report })).toBe(true);
    expect(isAsked(form({ day: '2026-12-05' }), { asked, report })).toBe(true);
    expect(isAsked(form({ day: '2026-12-04' }), { asked, report })).toBe(false);
    expect(isAsked(form({ period: 'month' }), { asked, report })).toBe(false);
    expect(isAsked(form({ series: [] }), { asked, report })).toBe(false);
    expect(isAsked(form({ values: [{ column: 'Oil', as: 'mean' }] }), { asked, report })).toBe(false);
  });
});
