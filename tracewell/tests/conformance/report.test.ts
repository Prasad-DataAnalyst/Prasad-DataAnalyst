/**
 * Daily and monthly reports (FR-EXP-02, SAD decision D-52) through the engine protocol on every
 * engine: a month of daily reports against the totals its own Summary sheet states, gas days made
 * from a historian's readings, rates, stocks and means against figures worked by hand, what a
 * reader is told of missing, partial and changed values, the workbook, and every refusal.
 */
import { expect } from 'vitest';
import { openWorkbook, type XlsxSheet } from '@tw/formats-xlsx';
import { readZip } from '@tw/io';
import type {
  DatasetSummary,
  ExportManifest,
  ExportResult,
  ProductionReport,
  ReportBasis,
  ReportFigures,
  ReportSettings,
  StepInput,
} from '@tw/model';
import type { EngineClient } from '@tw/engine-api';
import { fixtureBytes } from '@tw/fixtures';
import { defineConformance, importFixture, newProject } from './harness';
import { refusedOfTanks, TANKS } from './report-cases';

type Refusal = { code: string; message: string; fix: string };

const refusal = (e: unknown): Refusal => {
  const { code, message, fix } = e as Refusal;
  return { code, message, fix };
};

async function reported(engine: EngineClient, datasetId: string, settings: ReportSettings): Promise<ProductionReport> {
  return engine.awaitJob<ProductionReport>(await engine.productionReport({ datasetId, settings }));
}

async function refused(engine: EngineClient, datasetId: string, settings: unknown): Promise<unknown> {
  return reported(engine, datasetId, settings as ReportSettings).then(() => 'no refusal', refusal);
}

async function exported(engine: EngineClient, datasetId: string, settings: ReportSettings): Promise<ExportResult> {
  return engine.awaitJob<ExportResult>(
    await engine.exportData({ datasetId, profile: 'production-report', report: settings }),
  );
}

async function fromText(engine: EngineClient, name: string, lines: readonly string[]): Promise<DatasetSummary> {
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
  return engine.awaitJob<DatasetSummary>(await engine.importFile({ kind: 'bytes', bytes, name }));
}

/** The IDs of the output's columns by name. */
async function columnsOf(engine: EngineClient, datasetId: string): Promise<(name: string) => string> {
  const { columns } = await engine.getSchema(datasetId, 'output');
  return (name) => {
    const found = columns.find((c) => c.name === name);
    if (found === undefined) throw new Error(`no column ${name} in ${columns.map((c) => c.name).join(', ')}`);
    return found.id;
  };
}

const step = async (engine: EngineClient, datasetId: string, s: StepInput) =>
  engine.awaitJob(await engine.applyStep(datasetId, s, 'For the report'));

/** The values of a sheet's row, by its place; an empty cell is null. */
function row(sheet: XlsxSheet, r: number): unknown[] {
  const cells = sheet.rows.find((x) => x.r === r)?.cells ?? [];
  const width = Math.max(...sheet.rows.map((x) => Math.max(...x.cells.map((c) => c.c)))) + 1;
  return Array.from({ length: width }, (_, c) => cells.find((x) => x.c === c)?.v ?? null);
}

const day = (date: string) => ({ date });
const near = (v: number | null): unknown => (v === null ? null : expect.closeTo(v, 9));
const figures = (f: Partial<ReportFigures>): ReportFigures => ({
  day: null,
  before: null,
  change: null,
  amount: null,
  total: null,
  mean: null,
  ...f,
});

/** A month of daily reports, its repeated row left out, with the settings the report view proposes. */
async function dailyReports(engine: EngineClient) {
  await newProject(engine);
  const ds = await importFixture(engine, 'xlsx_daily_reports_month.xlsx');
  const id = await columnsOf(engine, ds.id);
  const amounts = ['Hours on', 'Oil', 'Gas', 'Water'].map((name) => ({ column: id(name), as: 'total' as ReportBasis }));
  const settings: ReportSettings = {
    period: 'day',
    of: null,
    date: id('Report date'),
    series: [id('Well')],
    values: [...amounts, { column: id('THP'), as: 'mean' }],
  };
  return { ds, id, settings };
}

defineConformance('report: a day of a month of daily reports, with its month to date', async (engine) => {
  const { ds, id, settings } = await dailyReports(engine);
  expect(await refused(engine, ds.id, settings)).toEqual({
    code: 'INVALID_INPUT',
    message: 'A-03 has more than one row on 2026-12-05, and a report needs one row for each day.',
    fix: 'Name the series by more columns, exclude the rows that repeat, or resample by the day first.',
  });
  // Another day can be reported all the same: only the rows it reads have to be in order.
  expect((await reported(engine, ds.id, { ...settings, of: '2026-12-04' })).all[1]).toMatchObject({ day: 4044 });
  await engine.decide({ kind: 'exclude_rows', datasetId: ds.id, rows: [27], reason: 'The same row twice' });

  const before = (await engine.getProject()).auditHead;
  const r = await reported(engine, ds.id, settings);
  expect((await engine.getProject()).auditHead).toEqual(before);
  expect(r).toMatchObject({
    datasetId: ds.id,
    name: 'xlsx_daily_reports_month',
    settings: { ...settings, of: '2026-12-05' },
    from: '2026-12-01',
    to: '2026-12-05',
    firstDay: '2026-12-01',
    lastDay: '2026-12-05',
    rows: 30,
    undated: 0,
    seriesColumns: [{ column: id('Well'), name: 'Well', type: 'string', unit: null }],
    seriesCount: 6,
    noteCount: 1,
  });
  expect(r.values.map((v) => [v.name, v.unit, v.as, v.adds, v.amountUnit, v.decimals, v.amountDecimals])).toEqual([
    ['Hours on', 'h', 'total', true, null, 1, null],
    ['Oil', 'bbl', 'total', true, null, 0, null],
    ['Gas', 'Mscf', 'total', true, null, 0, null],
    ['Water', 'bbl', 'total', true, null, 0, null],
    ['THP', 'barg', 'mean', false, null, 1, null],
  ]);

  // The source adds up the month to date itself, on a Summary sheet the import leaves out.
  const own = openWorkbook(fixtureBytes('xlsx_daily_reports_month.xlsx')).readSheet('Summary');
  const wells = own.rows.map((x) => x.cells.map((c) => c.v)).filter((x) => typeof x[1] === 'number');
  expect(wells.map((w) => w[0])).toEqual(['A-01', 'A-02', 'A-03', 'A-04', 'A-05', 'A-06']);
  const line = (well: unknown) => r.lines.find((l) => l.series[0] === well)?.values ?? [];
  for (const [well, daysOn, oil, gas, water] of wells) {
    expect(
      [1, 2, 3].map((v) => line(well)[v]?.total),
      String(well),
    ).toEqual([oil, gas, water]);
    // It rounds the days on stream to two decimals.
    expect((line(well)[0]?.total ?? NaN) / 24).toBeCloseTo(daysOn as number, 2);
  }

  // A-04 ran 14.3 h, stood for a day and ran 18.5 h on the 5th.
  expect(r.lines.map((l) => l.series)).toEqual([['A-01'], ['A-02'], ['A-03'], ['A-04'], ['A-05'], ['A-06']]);
  expect(line('A-04').slice(0, 2)).toEqual([
    figures({ day: 18.5, before: 0, change: 18.5, total: 24 + 24 + 14.3 + 0 + 18.5, mean: 80.8 / 5 }),
    figures({ day: 540, before: 0, change: 540, total: 2361, mean: 472.2 }),
  ]);
  // All the wells: 4570 bbl on the 5th, where the source's own total of 6100 counts A-03 twice.
  expect(r.all[1]).toEqual({
    ...figures({ day: 4570, before: 4044, change: 526, total: 22643, mean: 22643 / 5 }),
    reporting: 6,
  });
  // A pressure is averaged: over the wells on the day, and over every value of the month.
  const pressures = r.lines.map((l) => l.values[4]?.day ?? NaN);
  expect(r.all[4]?.day).toBeCloseTo(pressures.reduce((a, b) => a + b, 0) / 6, 12);
  expect(r.all[4]).toMatchObject({ total: null, reporting: 6 });
  expect(r.days.map((d) => [d.date, d.values[1]?.value, d.reporting, d.notReporting, d.valuesMissing])).toEqual([
    ['2026-12-01', 4786, 6, 0, 0],
    ['2026-12-02', 4769, 6, 0, 0],
    ['2026-12-03', 4474, 6, 0, 1],
    ['2026-12-04', 4044, 6, 0, 0],
    ['2026-12-05', 4570, 6, 0, 0],
  ]);
  expect(r.lines[1]).toMatchObject({ daysMissing: 0, valuesMissing: 1, daysInPart: 0, daysChanged: 0 });
  expect(r.notes).toEqual([
    {
      kind: 'no-value',
      series: ['A-02'],
      column: 'THP',
      from: '2026-12-03',
      to: '2026-12-03',
      days: 1,
      note: 'There is no value.',
      noteText: { template: 'There is no value.', values: [] },
    },
  ]);
});

defineConformance('report: a month in progress, with its missing days and values changed by hand', async (engine) => {
  const { ds, id, settings } = await dailyReports(engine);
  await engine.decide({ kind: 'exclude_rows', datasetId: ds.id, rows: [27], reason: 'The same row twice' });
  const edit = async (rowId: number, name: string, text: string) => {
    const [entry] = await engine.decide({
      kind: 'edit_cell',
      datasetId: ds.id,
      rowId,
      columnId: id(name),
      value: { text },
      reason: 'As metered',
    });
    return entry?.seq as number;
  };
  // A-02's row of the 4th and of the 5th: the oil on both, and the gas on the 5th twice.
  const seqs = [await edit(19, 'Oil', '850'), await edit(25, 'Oil', '847'), await edit(25, 'Gas', '1400')];
  const again = await edit(25, 'Gas', '1430');
  const r = await reported(engine, ds.id, { ...settings, period: 'month' });
  expect(r).toMatchObject({ settings: { of: '2026-12' }, from: '2026-12-01', to: '2026-12-31', rows: 30 });
  expect(r.days).toHaveLength(31);
  expect(r.days[5]).toEqual({
    date: '2026-12-06',
    values: [0, 1, 2, 3, 4].map(() => ({ value: null, amount: null })),
    reporting: 0,
    notReporting: 6,
    valuesMissing: 0,
  });
  // The mean per day is over the days with a value, never over the days still to come.
  expect(r.all[1]).toEqual({ ...figures({ total: 22641, mean: 22641 / 5 }), reporting: 6 });
  expect(r.lines[1]).toMatchObject({
    series: ['A-02'],
    daysMissing: 26,
    valuesMissing: 1,
    daysInPart: 0,
    daysChanged: 2,
  });
  expect(r.lines[1]?.values[1]).toEqual(figures({ total: 4272, mean: 4272 / 5 }));
  expect(r.notes.map((n) => [n.kind, n.series, n.column, n.from, n.to, n.days, n.note])).toEqual([
    ['no-rows', null, null, '2026-12-06', '2026-12-31', 26, 'No series has a row.'],
    ['no-value', ['A-02'], 'THP', '2026-12-03', '2026-12-03', 1, 'There is no value.'],
    ['changed', ['A-02'], 'Oil', '2026-12-04', '2026-12-04', 1, `Changed by hand in entry ${seqs[0]} of the log.`],
    ['changed', ['A-02'], 'Oil', '2026-12-05', '2026-12-05', 1, `Changed by hand in entry ${seqs[1]} of the log.`],
    ['changed', ['A-02'], 'Gas', '2026-12-05', '2026-12-05', 1, `Changed by hand in entry ${again} of the log.`],
  ]);
  expect(r.noteCount).toBe(5);

  // Without the THP, the row of the 3rd lacks nothing; without A-02, no note is left but the month's.
  const wells = await reported(engine, ds.id, {
    ...settings,
    period: 'month',
    values: settings.values.slice(0, 1),
  });
  expect(wells.notes.map((n) => n.kind)).toEqual(['no-rows']);
});

defineConformance('report: gas days made from the readings of a historian', async (engine) => {
  await newProject(engine);
  const ds = await importFixture(engine, 'csv_historian_gas_meters.csv');
  const own = await columnsOf(engine, ds.id);
  // FT-101 at 15:17 UTC on 26 March: the first reading of the gas day of the 26th is at 14:00 UTC.
  const [changed] = await engine.decide({
    kind: 'edit_cell',
    datasetId: ds.id,
    rowId: 5,
    columnId: own('Flow'),
    value: { text: '59.90' },
    reason: 'As metered',
  });
  const readings = {
    period: 'day' as const,
    of: null,
    date: own('Timestamp'),
    series: [own('Meter')],
    values: [{ column: own('Flow'), as: 'total' as const }],
  };
  expect(await refused(engine, ds.id, readings)).toEqual({
    code: 'INVALID_INPUT',
    message:
      'Timestamp holds times of the day, such as 2026-03-26T03:01:00.000Z, and a report needs one row for each day.',
    fix: 'Resample by the day first, with the hour and the time zone each day starts at.',
  });
  const resample = (interval: 'day' | 'hour' | 'month'): StepInput => ({
    kind: 'resample',
    time: own('Timestamp'),
    interval,
    by: [own('Meter')],
    ...(interval === 'day' ? { zone: 'America/Chicago', dayStart: 9 } : {}),
    interpolation: 'step',
    gaps: 'mark',
    aggregations: [
      { column: own('Flow'), method: 'time_mean' },
      { column: own('Flow'), method: 'time_total' },
      { column: own('Flow'), method: 'time_covered' },
    ],
  });
  await step(engine, ds.id, resample('month'));
  const out = await columnsOf(engine, ds.id);
  const settings: ReportSettings = {
    period: 'day',
    of: '2026-04-01',
    date: out('Period'),
    series: [own('Meter')],
    values: ['Flow (time-weighted mean)', 'Flow (total over time)', 'Flow (hours with a value)'].map((n) => ({
      column: out(n),
      as: 'total' as const,
    })),
  };
  expect(await refused(engine, ds.id, settings)).toEqual({
    code: 'INVALID_INPUT',
    message: 'The output is resampled by month, and a report needs one row for each day.',
    fix: 'Remove step s1, then resample by the day.',
  });
  await engine.removeStep(ds.id, 's1', 'By the day instead');
  await step(engine, ds.id, resample('day'));

  // The last gas day ends with the readings: its hours are the hours covered, not a whole day's.
  const last = await reported(engine, ds.id, settings);
  expect(last).toMatchObject({ from: '2026-04-01', to: '2026-04-01', rows: 4, seriesCount: 2 });
  const [mean, total, hours] = [0, 1, 2].map((v) => last.all[v] as ReportFigures) as [
    ReportFigures,
    ReportFigures,
    ReportFigures,
  ];
  expect(last.values[0]).toMatchObject({ unit: 'MMscf/d', amountUnit: 'MMscf' });
  expect(mean.amount?.day).toBeCloseTo(total.day as number, 10);
  expect(mean.total).toBeCloseTo(total.total as number, 10);
  expect(hours.day).toBeCloseTo(38.7, 10);
  // The day before lies in March: read for the change, and in no total.
  expect(mean.before).toBeCloseTo(108.892347, 6);
  expect(mean.amount?.before).toBeCloseTo(108.892347, 6);
  expect(total.total).toBe(total.day);
  expect(last.notes.map((n) => [n.series, n.column, n.from, n.note])).toEqual(
    ['FT-101', 'FT-102'].flatMap((meter) =>
      settings.values.map((_, v) => [
        [meter],
        last.values[v]?.name,
        '2026-04-01',
        `${meter === 'FT-101' ? '20.06' : '18.63'} of the 24 hours have a value.`,
      ]),
    ),
  );
  expect(last.lines.map((l) => l.daysInPart)).toEqual([1, 1]);

  // The reading changed by hand is behind the day it falls in: of all three values, and of no other day.
  const month = await reported(engine, ds.id, { ...settings, period: 'month', of: '2026-03' });
  const edits = month.notes.filter((n) => n.kind === 'changed');
  expect(edits.map((n) => [n.series, n.column, n.from, n.to, n.note])).toEqual(
    settings.values.map((_, v) => [
      ['FT-101'],
      month.values[v]?.name,
      '2026-03-26',
      '2026-03-26',
      `Changed by hand in entry ${changed?.seq} of the log.`,
    ]),
  );
  expect(month.lines.map((l) => l.daysChanged)).toEqual([1, 0]);

  // An excluded reading is behind nothing, whoever changed it.
  await engine.decide({ kind: 'exclude_rows', datasetId: ds.id, rows: [5], reason: 'Not needed' });
  const without = await reported(engine, ds.id, { ...settings, period: 'month', of: '2026-03' });
  expect(without.notes.filter((n) => n.kind === 'changed')).toEqual([]);
});

defineConformance('report: the hours with a value count whether or not the resample gave them', async (engine) => {
  await newProject(engine);
  // A meter read at 0:00, 6:00 and 18:00: on the 1st its last reading has no value, on the 2nd no row is of
  // the day and the value before it holds on, and the 4th has the last reading, which holds for no time.
  const ds = await fromText(engine, 'meter.csv', [
    'time,flow (MMscf/d),press (barg)',
    '2026-03-01T00:00:00Z,24,60',
    '2026-03-01T06:00:00Z,12,62',
    '2026-03-01T18:00:00Z,,64',
    '2026-03-01T23:00:00Z,10,64',
    '2026-03-03T12:00:00Z,20,61',
    '2026-03-04T00:00:00Z,20,61',
  ]);
  const own = await columnsOf(engine, ds.id);
  const resampled = async (given: boolean) => {
    await step(engine, ds.id, {
      kind: 'resample',
      time: own('time'),
      interval: 'day',
      by: [],
      interpolation: 'step',
      gaps: 'mark',
      aggregations: [
        { column: own('flow'), method: 'time_mean' },
        { column: own('flow'), method: 'mean' },
        { column: own('press'), method: 'mean' },
        ...(given ? [{ column: own('flow'), method: 'time_covered' as const }] : []),
      ],
    });
    const out = await columnsOf(engine, ds.id);
    return reported(engine, ds.id, {
      period: 'day',
      of: '2026-03-04',
      date: out('Period'),
      series: [],
      values: [
        { column: out('flow (time-weighted mean)'), as: 'total' },
        { column: out('flow (mean)'), as: 'total' },
        { column: out('press (mean)'), as: 'mean' },
      ],
    });
  };
  const worked = await resampled(false);
  // (24 × 6 + 12 × 12 + 10 × 1) ÷ 19 MMscf/d for 19 hours, then 10 for 24, 10 for 12 and 20 for 12.
  const [weighted, plain, pressure] = [0, 1, 2].map((v) => worked.all[v] as ReportFigures);
  expect(worked.days.map((d) => d.values[0]?.amount)).toEqual([298 / 24, 10, 15, null].map(near));
  expect(weighted).toMatchObject({ total: near(298 / 24 + 25), mean: near((298 / 19 + 10 + 15) / 3) });
  // Its plain mean is of the same readings, so it makes an amount in the same hours; a day without a row has none.
  expect(worked.days.map((d) => d.values[1]?.amount)).toEqual([near((46 / 3) * (19 / 24)), null, near(20), near(0)]);
  expect(plain?.mean).toEqual(near((46 / 3 + 20 + 20) / 3));
  expect(pressure?.mean).toEqual(near((62.5 + 61 + 61) / 3));
  expect(worked.notes.map((n) => [n.kind, n.column, n.from, n.note])).toEqual([
    ['part', 'flow (time-weighted mean)', '2026-03-01', '19 of the 24 hours have a value.'],
    ['part', 'flow (mean)', '2026-03-01', '19 of the 24 hours have a value.'],
    [
      'held',
      'flow (time-weighted mean)',
      '2026-03-02',
      'There is no reading on the day; the value comes from those around it.',
    ],
    ['no-value', 'flow (mean)', '2026-03-02', 'There is no value.'],
    ['no-value', 'press (mean)', '2026-03-02', 'There is no value.'],
    ['no-value', 'flow (time-weighted mean)', '2026-03-04', 'There is no value.'],
    ['part', 'flow (mean)', '2026-03-04', '0 of the 24 hours have a value.'],
  ]);
  expect(worked.lines[0]).toMatchObject({ daysInPart: 3, valuesMissing: 3, daysMissing: 0 });

  // The same with the hours among the output's columns, which the report does not give.
  await engine.removeStep(ds.id, 's1', 'With the hours');
  const given = await resampled(true);
  expect(given).toEqual({ ...worked, settings: given.settings });
});

defineConformance('report: a rate on the short day a clock goes forward', async (engine) => {
  await newProject(engine);
  // A steady 24 MMscf/d by the hour: the gas day that starts at 09:00 on 7 March 2026 in Chicago has 23 hours.
  const lines = ['time,flow (MMscf/d)'];
  for (let h = 0; h <= 72; h++) lines.push(`${new Date(Date.UTC(2026, 2, 6, 15 + h)).toISOString()},24`);
  const ds = await fromText(engine, 'steady.csv', lines);
  const own = await columnsOf(engine, ds.id);
  await step(engine, ds.id, {
    kind: 'resample',
    time: own('time'),
    interval: 'day',
    by: [],
    zone: 'America/Chicago',
    dayStart: 9,
    interpolation: 'step',
    gaps: 'mark',
    aggregations: [
      { column: own('flow'), method: 'time_mean' },
      { column: own('flow'), method: 'mean' },
    ],
  });
  const out = await columnsOf(engine, ds.id);
  const r = await reported(engine, ds.id, {
    period: 'day',
    of: '2026-03-07',
    date: out('Period'),
    series: [],
    values: [
      { column: out('flow (time-weighted mean)'), as: 'total' },
      { column: out('flow (mean)'), as: 'total' },
    ],
  });
  for (const f of r.all) {
    expect(f).toMatchObject({ day: 24, before: 24, change: 0, mean: 24, total: 47 });
    expect(f.amount).toEqual({ day: 23, before: 24, change: -1 });
  }
  expect(r).toMatchObject({ seriesColumns: [], seriesCount: 1, lines: [{ series: [], daysInPart: 0 }] });
  // The readings begin with the gas day of the 6th; a day of 23 hours with a value for all of them is a whole one.
  expect(r.notes.map((n) => [n.kind, n.from, n.to, n.days, n.note])).toEqual([
    ['no-rows', '2026-03-01', '2026-03-05', 5, 'There is no row.'],
  ]);
});

defineConformance('report: rates, stocks, counters and means over the turn of a month', async (engine) => {
  await newProject(engine);
  const ds = await fromText(engine, 'tanks.csv', TANKS);
  const id = await columnsOf(engine, ds.id);
  const settings: ReportSettings = {
    period: 'day',
    of: '2026-03-01',
    date: id('date'),
    series: [id('tank')],
    values: [
      { column: id('stock'), as: 'last' },
      { column: id('counter'), as: 'last' },
      { column: id('temp'), as: 'last' },
      { column: id('temp'), as: 'mean' },
      { column: id('flow'), as: 'total' },
    ].filter((_, i) => i !== 2) as ReportSettings['values'],
  };
  // The first of the month: the day before is the last of February, and in no figure of the month.
  const first = await reported(engine, ds.id, settings);
  expect(first).toMatchObject({ from: '2026-03-01', to: '2026-03-01', rows: 4, undated: 1, seriesCount: 2 });
  expect(first.values.map((v) => [v.name, v.adds, v.amountUnit, v.decimals, v.amountDecimals])).toEqual([
    ['stock', true, null, 0, null],
    ['counter', true, null, 0, null],
    ['temp', false, null, 0, null],
    ['flow', true, 'm3', 1, 0],
  ]);
  expect(first.all).toEqual([
    { ...figures({ day: 300, before: 300, change: 0 }), reporting: 2 },
    { ...figures({ day: 33, before: 30, change: 3 }), reporting: 2 },
    { ...figures({ day: 26, before: 25, change: 1, mean: 26 }), reporting: 2 },
    {
      ...figures({ day: 4, before: 3, change: 1, total: 96, mean: 4 }),
      amount: { day: 96, before: 72, change: 24 },
      reporting: 2,
    },
  ]);

  // The third: nothing on the second, T1 has no temperature, and T2's row has none of the values.
  const third = await reported(engine, ds.id, { ...settings, of: '2026-03-03' });
  expect(third.all).toEqual([
    { ...figures({ day: 130 }), reporting: 1 },
    { ...figures({ day: 13 }), reporting: 1 },
    { ...figures({ mean: 26 }), reporting: 0 },
    // 1.5 + 2.5 on the first and 1.25 on the third, for 24 hours each; the mean is over the two days.
    {
      ...figures({ day: 1.25, total: 126, mean: 5.25 / 2 }),
      amount: { day: 30, before: null, change: null },
      reporting: 1,
    },
  ]);
  expect(third.days.map((d) => [d.date, d.reporting, d.notReporting, d.valuesMissing])).toEqual([
    ['2026-03-01', 2, 0, 0],
    ['2026-03-02', 0, 2, 0],
    ['2026-03-03', 1, 1, 1],
  ]);
  expect(third.notes.map((n) => [n.kind, n.series, n.column, n.from, n.note])).toEqual([
    ['no-rows', null, null, '2026-03-02', 'No series has a row.'],
    ['no-value', ['T1'], 'temp', '2026-03-03', 'There is no value.'],
    ['no-value', ['T2'], null, '2026-03-03', 'The row has none of the values.'],
  ]);
  expect(third.lines.map((l) => [l.daysMissing, l.valuesMissing])).toEqual([
    [1, 1],
    [2, 0],
  ]);

  // February: its last day is the 28th, and a month gives no day before.
  const february = await reported(engine, ds.id, { ...settings, period: 'month', of: '2026-02' });
  expect(february).toMatchObject({ from: '2026-02-01', to: '2026-02-28', rows: 2, seriesCount: 2 });
  expect(february.all[0]).toEqual({ ...figures({ day: 300 }), reporting: 2 });
  expect(february.all[3]).toMatchObject({ day: 3, before: null, total: 72, mean: 3 });

  // Without the series column, a dataset of one series; a rate can also be averaged.
  await step(engine, ds.id, { kind: 'filter', predicate: { op: 'eq', column: id('tank'), value: 'T1' } });
  const one = await reported(engine, ds.id, {
    ...settings,
    of: null,
    series: [],
    values: [{ column: id('flow'), as: 'mean' }],
  });
  expect(one).toMatchObject({ settings: { of: '2026-03-03' }, seriesCount: 1, seriesColumns: [], undated: 1 });
  expect(one.all[0]).toEqual({ ...figures({ day: 1.25, mean: 1.375 }), reporting: 1 });
  expect(one.notes.map((n) => [n.kind, n.series, n.note])).toEqual([['no-rows', null, 'There is no row.']]);
});

defineConformance('report: every request it cannot take, and what to do instead', async (engine) => {
  await newProject(engine);
  const ds = await fromText(engine, 'tanks.csv', TANKS);
  const id = await columnsOf(engine, ds.id);
  const good = {
    period: 'day',
    of: null,
    date: id('date'),
    series: [id('tank')],
    values: [{ column: id('stock'), as: 'last' }],
  };
  const fixes = new Set<string>();
  for (const [what, settings, message] of refusedOfTanks(id)) {
    const r = (await refused(engine, ds.id, settings)) as Refusal;
    expect([r.code, r.message], what).toEqual(['INVALID_INPUT', message]);
    expect(r.fix.length, what).toBeGreaterThan(10);
    fixes.add(r.fix);
  }
  expect([...fixes]).toContain('The rows are of days from 2026-02-28 to 2026-03-03; choose one with rows.');
  for (const unknown of [{ date: 'c99' }, { series: ['c99'] }, { values: [{ column: 'c99', as: 'last' }] }]) {
    expect(await refused(engine, ds.id, { ...good, ...unknown })).toMatchObject({
      code: 'NOT_FOUND',
      message: `Dataset ${ds.id} has no column c99 at this stage.`,
    });
  }
  expect(await refused(engine, 'd99', good)).toMatchObject({ code: 'NOT_FOUND' });

  await step(engine, ds.id, { kind: 'filter', predicate: { op: 'eq', column: id('note'), value: 'no date' } });
  expect(await refused(engine, ds.id, good)).toEqual({
    code: 'INVALID_INPUT',
    message: 'No row of the output has a date in date.',
    fix: 'Choose the column that says which day each row is of, or look at the filters.',
  });

  // The export refuses as the report does, uses up no export ID and records nothing; without
  // settings it is refused at once.
  const before = (await engine.getProject()).auditHead;
  await expect(engine.exportData({ datasetId: ds.id, profile: 'production-report' })).rejects.toMatchObject({
    code: 'INVALID_INPUT',
    message: 'A daily or monthly report needs its day or month, its date and series columns and its values.',
    fix: 'Make the report with Reports › Daily or monthly report, and export it there.',
  });
  expect(await exported(engine, ds.id, good as ReportSettings).then(() => 'no refusal', refusal)).toMatchObject({
    message: 'No row of the output has a date in date.',
  });
  expect((await engine.getProject()).auditHead).toEqual(before);
});

defineConformance('report: the workbook of a day, read back and added up again', async (engine) => {
  const { ds, settings } = await dailyReports(engine);
  await engine.decide({ kind: 'exclude_rows', datasetId: ds.id, rows: [27], reason: 'The same row twice' });
  const result = await exported(engine, ds.id, settings);
  expect(result.ok).toBe(true);
  expect(result.packageName).toBe(`xlsx_daily_reports_month daily report 2026-12-05-${result.exportId}.zip`);
  const checks = result.validation.checks.filter((c) => c.file === 'daily-report-2026-12-05.xlsx');
  expect(checks.map((c) => [c.id, c.ok])).toEqual([
    ['RB-OPEN', true],
    ['RB-XLSX-STRUCTURE', true],
    ['RB-XLSX-TYPES', true],
    ['RB-XLSX-VALUES', true],
    ['RB-REPORT-TOTALS', true],
  ]);
  // Four values that add up, each on the day, to date by well and to date by day.
  expect(checks[4]?.detail).toBe("The file's own cells add up again to its totals (sums: 12, values added: 68).");

  const zip = readZip(result.bytes as Uint8Array);
  const manifest = JSON.parse(zip.readText('manifest.json')) as ExportManifest;
  expect(manifest.report).toEqual({
    settings: { ...settings, of: '2026-12-05' },
    from: '2026-12-01',
    to: '2026-12-05',
    series: 6,
    rows: 30,
    undated: 0,
    notes: 1,
  });
  expect(manifest.files.map((f) => [f.path, f.role])).toEqual([
    ['daily-report-2026-12-05.xlsx', 'data'],
    ['README.txt', 'readme'],
    ['audit.jsonl', 'audit'],
    ['issues.csv', 'issues'],
  ]);
  const readme = zip.readText('README.txt');
  expect(readme).toContain(
    'DAILY REPORT, 2026-12-05\n  The days 2026-12-01 to 2026-12-05. Series: 6. Rows read: 30.\n',
  );
  const [file] = manifest.files;
  expect(readme).toContain(`DATA FILES\n  ${file?.path}  ${file?.size} bytes  SHA-256 ${file?.sha256}\n`);

  const book = openWorkbook(zip.read('daily-report-2026-12-05.xlsx'));
  expect(book.sheets.map((s) => s.name)).toEqual(['Summary', 'Day', 'Month to date', 'Notes', 'Report', 'Log']);
  const [summary, each, days, notes, about] = book.sheets.map((s) => book.readSheet(s.name)) as [
    XlsxSheet,
    XlsxSheet,
    XlsxSheet,
    XlsxSheet,
    XlsxSheet,
  ];
  expect(row(summary, 0)).toEqual([
    'Date',
    'Value',
    'Unit',
    'How it adds up',
    'Day',
    'Day before',
    'Change',
    'Month to date',
    'Reporting',
    'Not reporting',
  ]);
  const adds = 'Added up over the series and the days.';
  expect(row(summary, 2)).toEqual([day('2026-12-05'), 'Oil', 'bbl', adds, 4570, 4044, 526, 22643, 6, 0]);
  expect(row(summary, 5).slice(1, 4)).toEqual(['THP', 'barg', 'The mean over the series and the days.']);
  expect(row(each, 0).slice(0, 8)).toEqual([
    'Date',
    'Well',
    'Hours on [h]',
    'Hours on, change from the day before [h]',
    'Hours on, month to date [h]',
    'Oil [bbl]',
    'Oil, change from the day before [bbl]',
    'Oil, month to date [bbl]',
  ]);
  expect(row(each, 0).slice(-6)).toEqual([
    'THP [barg]',
    'THP, change from the day before [barg]',
    'THP, mean of the month to date [barg]',
    'Days missing, month to date',
    'Values missing, month to date',
    'Note',
  ]);
  expect(row(each, 4).slice(0, 8)).toEqual([day('2026-12-05'), 'A-04', 18.5, 18.5, 80.8, 540, 540, 2361]);
  expect(each.rows).toHaveLength(7);
  expect(days.rows).toHaveLength(6);
  expect(row(days, 3)).toEqual([day('2026-12-03'), 110.3, 4474, 7512, 2229, expect.closeTo(45.48, 10), 6, 0, 1]);
  expect(row(notes, 1)).toEqual(['A-02', 'THP', day('2026-12-03'), day('2026-12-03'), 1, 'There is no value.']);
  expect(row(about, 1)).toEqual(['Report', 'daily report, 2026-12-05: the days 2026-12-01 to 2026-12-05']);
  // Its numbers are shown as the source has them, a change with its sign and a mean with a decimal more.
  const formats = (sheet: XlsxSheet) => sheet.rows[1]?.cells.map((c) => c.numFmt) ?? [];
  expect(formats(each).slice(2, 8)).toEqual([
    '#,##0.0',
    '+#,##0.0;-#,##0.0;#,##0.0',
    '#,##0.0',
    '#,##0',
    '+#,##0;-#,##0;#,##0',
    '#,##0',
  ]);
  expect(each.frozen).toEqual({ r: 1, c: 2 });
  expect(book.sheets.every((s) => book.readSheet(s.name).merges.length === 0)).toBe(true);
  expect(each.rows.every((r) => r.cells.every((c) => !c.formula))).toBe(true);
});

defineConformance('report: the workbook of a month, a row for every series and day', async (engine) => {
  await newProject(engine);
  const ds = await fromText(engine, 'tanks.csv', TANKS);
  const id = await columnsOf(engine, ds.id);
  const settings: ReportSettings = {
    period: 'month',
    of: '2026-03',
    date: id('date'),
    series: [id('tank')],
    values: [
      { column: id('flow'), as: 'total' },
      { column: id('stock'), as: 'last' },
      { column: id('temp'), as: 'mean' },
    ],
  };
  const result = await exported(engine, ds.id, settings);
  expect(result.ok).toBe(true);
  const zip = readZip(result.bytes as Uint8Array);
  const book = openWorkbook(zip.read('monthly-report-2026-03.xlsx'));
  expect(book.sheets.map((s) => s.name)).toEqual([
    'Summary',
    'Month',
    'Days',
    'Daily values',
    'Notes',
    'Report',
    'Log',
  ]);
  const summary = book.readSheet('Summary');
  const march = [day('2026-03-01'), day('2026-03-31')];
  const rows = [1, 2, 3, 4].map((r) => row(summary, r));
  expect(rows).toEqual([
    [...march, 'flow', 'm3/h', 'Added up over the series; the mean over the days.', null, 2.625, null, 2, 0],
    [
      ...march,
      'flow',
      'm3',
      "The rate over each day's hours, added up over the series and the days.",
      126,
      null,
      null,
      2,
      0,
    ],
    [...march, 'stock', 'bbl', "Added up over the series; over the days, the last day's.", null, null, null, 2, 0],
    [...march, 'temp', 'degC', 'The mean over the series and the days.', null, 26, null, 2, 0],
  ]);
  const month = book.readSheet('Month');
  expect(row(month, 0)).toEqual([
    'From',
    'To',
    'tank',
    'flow, total [m3]',
    'flow, mean per day [m3/h]',
    'stock, last day [bbl]',
    'temp, mean per day [degC]',
    'Days missing',
    'Values missing',
    'Days in part',
    'Days changed by hand',
  ]);
  expect(row(month, 1)).toEqual([...march, 'T1', 66, 1.375, null, 21, 29, 1, 0, 0]);
  expect(row(month, 2)).toEqual([...march, 'T2', 60, 2.5, null, 31, 30, 0, 0, 0]);
  const daily = book.readSheet('Daily values');
  expect(daily.rows).toHaveLength(1 + 2 * 31);
  expect(row(daily, 0)).toEqual([
    'Date',
    'tank',
    'flow [m3/h]',
    'flow, amount [m3]',
    'stock [bbl]',
    'temp [degC]',
    'Note',
  ]);
  expect(row(daily, 3)).toEqual([day('2026-03-03'), 'T1', 1.25, 30, 130, null, 'temp: There is no value.']);
  expect(row(daily, 34)).toEqual([day('2026-03-03'), 'T2', null, null, null, null, 'The row has none of the values.']);
  expect(row(daily, 35)).toEqual([day('2026-03-04'), 'T2', null, null, null, null, 'There is no row.']);
  const totals = result.validation.checks.find((c) => c.id === 'RB-REPORT-TOTALS');
  // The total by tank and by day, and each tank's from its own days: 3 days of flow, twice over, and the 2 totals.
  expect(totals?.detail).toBe("The file's own cells add up again to its totals (sums: 4, values added: 7).");

  // Without a total there is nothing to add up again.
  const means = await exported(engine, ds.id, { ...settings, values: [{ column: id('temp'), as: 'mean' }] });
  expect(means.validation.checks.find((c) => c.id === 'RB-REPORT-TOTALS')).toMatchObject({
    ok: true,
    detail: 'The report has no totals to add up again.',
  });
});
