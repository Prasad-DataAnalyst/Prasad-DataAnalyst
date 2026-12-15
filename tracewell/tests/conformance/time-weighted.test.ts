/**
 * Time-weighted resampling (SAD decision D-45) through the engine protocol on every engine: the
 * time-weighted mean, the total over time of a rate and the hours with a value, with each value held
 * until the next reading or in a straight line to it; the split where periods meet, also on a
 * production day of 25 hours; a date's value held for its day; what the audit log keeps; and every
 * refusal. The expected values are worked by hand from the readings below.
 */
import { expect } from 'vitest';
import type { EngineClient } from '@tw/engine-api';
import type { AuditEntry, CellValue, DatasetSummary, StepInput, StepResult } from '@tw/model';
import { defineConformance, newProject } from './harness';

async function importText(engine: EngineClient, lines: string[], name: string): Promise<DatasetSummary> {
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
  return engine.awaitJob<DatasetSummary>(await engine.importFile({ kind: 'bytes', bytes, name }));
}

async function refusal(engine: EngineClient, datasetId: string, s: unknown): Promise<unknown> {
  return engine.applyStep(datasetId, s as StepInput, 'Daily report').then(
    async (h) =>
      engine.awaitJob(h).then(
        () => 'no refusal',
        (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
      ),
    (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
  );
}

async function output(engine: EngineClient, datasetId: string): Promise<CellValue[][]> {
  const w = await engine.getRows({ datasetId, stage: 'output', offset: 0, limit: 1000 });
  return w.rows.map((r) => r.cells);
}

/**
 * Two wells read at irregular times. W-1 has no oil rate at 18:00 on 1 March and no pressure at
 * 12:00 on 2 March, and no reading on 3 March; W-2 was read twice at 12:00 on 1 March.
 */
const READINGS = [
  'Well,Time,Oil (bbl/d),WHP (psia)',
  'W-1,2026-03-01T00:00:00Z,1200,850',
  'W-1,2026-03-01T06:00:00Z,1000,860',
  'W-1,2026-03-01T18:00:00Z,,870',
  'W-1,2026-03-02T00:00:00Z,1100,880',
  'W-1,2026-03-02T12:00:00Z,1300,',
  'W-1,2026-03-04T12:00:00Z,900,900',
  'W-2,2026-03-01T12:00:00Z,600,500',
  'W-2,2026-03-01T12:00:00Z,640,510',
  'W-2,2026-03-02T04:00:00Z,480,530',
];

const date = (d: string) => ({ date: d });

defineConformance('time-weighted resampling: means, totals and hours, held or in a straight line', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, READINGS, 'wells.csv');
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
  const [well, time, oil, whp] = [id('Well'), id('Time'), id('Oil'), id('WHP')];
  const daily = (more: Record<string, unknown>): StepInput =>
    ({
      kind: 'resample',
      time,
      interval: 'day',
      by: [well],
      aggregations: [
        { column: oil, method: 'time_mean' },
        { column: oil, method: 'time_total' },
        { column: oil, method: 'time_covered' },
        { column: whp, method: 'time_mean' },
      ],
      gaps: 'mark',
      ...more,
    }) as StepInput;

  // Held from each reading to the next. W-1 on 1 March: 1,200 bbl/d for 6 hours and 1,000 for 12,
  // then no rate for 6 hours: 19,200 bbl/d·h over 18 hours, 800 bbl. The last reading holds for no
  // time; at 12:00 on 1 March W-2's second row is the one that holds.
  const held = daily({ interpolation: 'step' });
  const preview = await engine.previewStep(ds.id, held);
  expect(preview).toMatchObject({
    ok: true,
    description:
      'Resample by day per Well: Oil (time-weighted mean), Oil (total over time), Oil (hours with a value), WHP (time-weighted mean); empty days marked; values held from each reading to the next',
    descriptionText: {
      template: '{0}; {1}',
      values: [expect.anything(), { template: 'values held from each reading to the next', values: [] }],
    },
    resultingRows: 6,
  });
  const applied = await engine.awaitJob<StepResult>(await engine.applyStep(ds.id, held, 'Daily report'));
  const made = (await engine.getSchema(ds.id, 'output')).columns.map((c) => [
    c.name,
    c.type.value,
    c.unit.value,
    c.quantity,
  ]);
  expect(made).toEqual([
    ['Well', 'string', null, null],
    ['Period', 'date', null, null],
    ['Oil (time-weighted mean)', 'number', 'bbl/d', 'volume_rate'],
    ['Oil (total over time)', 'number', 'bbl', 'volume'],
    ['Oil (hours with a value)', 'number', 'h', 'time'],
    ['WHP (time-weighted mean)', 'number', 'psia', 'pressure_abs'],
    ['Rows', 'integer', null, null],
    ['Gap', 'boolean', null, null],
  ]);
  expect(await output(engine, ds.id)).toEqual([
    ['W-1', date('2026-03-01'), 3200 / 3, 800, 18, 860, 3, false],
    ['W-1', date('2026-03-02'), 1200, 1200, 24, 880, 2, false],
    ['W-1', date('2026-03-03'), 1300, 1300, 24, null, 0, true],
    ['W-1', date('2026-03-04'), 1300, 650, 12, null, 1, false],
    ['W-2', date('2026-03-01'), 640, 320, 12, 510, 2, false],
    ['W-2', date('2026-03-02'), 640, 320 / 3, 4, 510, 1, false],
  ]);
  // The entry keeps the step as given.
  const entry = (await engine.listAudit({ action: ['step.apply'], order: 'desc', limit: 1 })).items[0] as AuditEntry;
  expect(entry.new).toEqual(held);
  await engine.removeStep(ds.id, applied.step.id, 'Straight lines instead');

  // In a straight line from each reading to the next, where both have a value: W-1's rate falls
  // from 1,300 to 900 over the 48 hours from noon on 2 March, so it is 1,200 at midnight and 1,000
  // the next midnight.
  const straight = await engine.awaitJob<StepResult>(
    await engine.applyStep(ds.id, daily({ interpolation: 'linear' }), 'Lines'),
  );
  expect(await output(engine, ds.id)).toEqual([
    ['W-1', date('2026-03-01'), 1100, 275, 6, 865, 3, false],
    ['W-1', date('2026-03-02'), 1225, 1225, 24, null, 2, false],
    ['W-1', date('2026-03-03'), 1100, 1100, 24, null, 0, true],
    ['W-1', date('2026-03-04'), 950, 475, 12, null, 1, false],
    ['W-2', date('2026-03-01'), 580, 290, 12, 517.5, 2, false],
    ['W-2', date('2026-03-02'), 500, 250 / 3, 4, 527.5, 1, false],
  ]);
  const lines = (await engine.listAudit({ action: ['step.apply'], order: 'desc', limit: 1 })).items[0] as AuditEntry;
  expect(lines.payload).toMatchObject({
    description:
      'Resample by day per Well: Oil (time-weighted mean), Oil (total over time), Oil (hours with a value), WHP (time-weighted mean); empty days marked; values in a straight line from each reading to the next',
  });
  await engine.removeStep(ds.id, straight.step.id, 'Gaps left out');

  // With empty days left out, the days listed have the same values: 3 March's share is not listed.
  await engine.awaitJob<StepResult>(
    await engine.applyStep(ds.id, daily({ interpolation: 'step', gaps: 'omit' }), 'Listed days'),
  );
  expect(await output(engine, ds.id)).toEqual([
    ['W-1', date('2026-03-01'), 3200 / 3, 800, 18, 860, 3],
    ['W-1', date('2026-03-02'), 1200, 1200, 24, 880, 2],
    ['W-1', date('2026-03-04'), 1300, 650, 12, null, 1],
    ['W-2', date('2026-03-01'), 640, 320, 12, 510, 2],
    ['W-2', date('2026-03-02'), 640, 320 / 3, 4, 510, 1],
  ]);
});

defineConformance(
  'time-weighted resampling: production days, months of dates, and plain values beside',
  async (engine) => {
    await newProject(engine);
    // London's clocks went back at 01:00Z on 25 October 2026: the production day from 06:00 that
    // starts on 24 October runs from 05:00Z to 06:00Z the next morning, 25 hours.
    const flow = await importText(
      engine,
      [
        'Meter,Time,Gas (Nm3/h)',
        'M-1,2026-10-24T04:00:00Z,50',
        'M-1,2026-10-24T05:00:00Z,100',
        'M-1,2026-10-25T06:00:00Z,200',
        'M-1,2026-10-26T06:00:00Z,300',
      ],
      'flow.csv',
    );
    const fs = await engine.getSchema(flow.id);
    const fid = (name: string) => fs.columns.find((c) => c.name === name)?.id ?? '';
    const production: StepInput = {
      kind: 'resample',
      time: fid('Time'),
      interval: 'day',
      zone: 'Europe/London',
      dayStart: 6,
      by: [],
      aggregations: [
        { column: fid('Gas'), method: 'time_total' },
        { column: fid('Gas'), method: 'time_covered' },
        { column: fid('Gas'), method: 'mean' },
      ],
      interpolation: 'step',
      gaps: 'mark',
    };
    expect(await engine.previewStep(flow.id, production)).toMatchObject({
      ok: true,
      description:
        'Resample by day: Gas (total over time), Gas (hours with a value), Gas (mean); empty days marked; days start at 06:00 in Europe/London; values held from each reading to the next',
    });
    await engine.awaitJob<StepResult>(await engine.applyStep(flow.id, production, 'Production days'));
    expect((await engine.getSchema(flow.id, 'output')).columns.map((c) => [c.name, c.unit.value])).toEqual([
      ['Period', null],
      ['Gas (total over time)', 'Nm3'],
      ['Gas (hours with a value)', 'h'],
      ['Gas (mean)', 'Nm3/h'],
      ['Rows', null],
      ['Gap', null],
    ]);
    expect(await output(engine, flow.id)).toEqual([
      [date('2026-10-23'), 50, 1, 50, 1, false],
      [date('2026-10-24'), 2500, 25, 100, 1, false],
      [date('2026-10-25'), 4800, 24, 200, 1, false],
      [date('2026-10-26'), null, 0, 300, 1, false],
    ]);

    // A daily report: each date's rate holds for its day, the last row's where a date comes twice,
    // and a missing date has none. January: 1,000 and 1,100 bbl; February: 1,200 and 1,400 bbl.
    const report = await importText(
      engine,
      [
        'Day,Oil (bbl/d)',
        '2026-01-30,1000',
        '2026-01-31,1100',
        '2026-02-01,1200',
        '2026-02-03,1300',
        '2026-02-03,1400',
      ],
      'report.csv',
    );
    const rs = await engine.getSchema(report.id);
    const rid = (name: string) => rs.columns.find((c) => c.name === name)?.id ?? '';
    const monthly: StepInput = {
      kind: 'resample',
      time: rid('Day'),
      interval: 'month',
      by: [],
      aggregations: [
        { column: rid('Oil'), method: 'time_total' },
        { column: rid('Oil'), method: 'time_mean' },
        { column: rid('Oil'), method: 'time_covered' },
      ],
      gaps: 'mark',
    };
    expect(await engine.previewStep(report.id, monthly)).toMatchObject({
      ok: true,
      description:
        "Resample by month: Oil (total over time), Oil (time-weighted mean), Oil (hours with a value); empty months marked; each date's value held for its day",
    });
    await engine.awaitJob<StepResult>(await engine.applyStep(report.id, monthly, 'Monthly report'));
    expect(await output(engine, report.id)).toEqual([
      [date('2026-01-01'), 2100, 1050, 48, 2, false],
      [date('2026-02-01'), 2600, 1300, 48, 3, false],
    ]);
  },
);

defineConformance('time-weighted resampling: every refusal', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, READINGS, 'wells.csv');
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
  const base = {
    kind: 'resample',
    time: id('Time'),
    interval: 'day',
    by: [id('Well')],
    aggregations: [{ column: id('Oil'), method: 'time_total' }],
    interpolation: 'step',
    gaps: 'mark',
  };
  const lines =
    'Choose step, which holds each value until the next reading, or linear, a straight line from each reading to the next.';
  const cases: [unknown, string, string][] = [
    [
      { ...base, aggregations: [{ column: id('WHP'), method: 'time_total' }] },
      'WHP is not a rate, so it has no total over time.',
      'Choose the time-weighted mean for it, or a column of a rate such as bbl/d.',
    ],
    [
      { ...base, aggregations: [{ column: id('Well'), method: 'time_mean' }] },
      'Well is not a number column, so it has no time-weighted mean.',
      'Choose min, max, first, last or count for it.',
    ],
    [
      { ...base, aggregations: [{ column: id('Time'), method: 'time_covered' }] },
      'Time is not a number column, so it has no hours with a value.',
      'Choose min, max, first, last or count for it.',
    ],
    [
      { ...base, aggregations: [{ column: id('Oil'), method: 'sum' }], interpolation: undefined },
      'Oil is a rate, and a sum of rates over time is not an amount.',
      'Choose the total over time for the amount, or mean for the average rate.',
    ],
    [
      { ...base, aggregations: [{ column: id('Oil'), method: 'median' }] },
      'The method "median" is not sum, mean, min, max, first, last, count, time_mean, time_total or time_covered.',
      'Choose a method.',
    ],
    [
      { ...base, interpolation: undefined },
      'A time-weighted value needs to know how values go between readings of Time.',
      lines,
    ],
    [
      { ...base, interpolation: 'spline' },
      'The interpolation "spline" is not step or linear.',
      'Choose step or linear.',
    ],
    [{ ...base, interpolation: null }, 'The interpolation null is not step or linear.', 'Choose step or linear.'],
    [
      { ...base, aggregations: [{ column: id('Oil'), method: 'mean' }] },
      'The interpolation says how values go between readings, which only a time-weighted value uses.',
      'Leave out the interpolation, or choose a time-weighted mean, a total over time or the hours with a value.',
    ],
    [
      {
        ...base,
        aggregations: [
          { column: id('Oil'), method: 'time_total' },
          { column: id('Oil'), method: 'time_total' },
        ],
      },
      'Oil (total over time) is chosen twice.',
      'Choose each value once.',
    ],
  ];
  for (const [s, message, fix] of cases) {
    expect(await refusal(engine, ds.id, s), message).toEqual({ code: 'INVALID_INPUT', message, fix });
    expect(await engine.previewStep(ds.id, s as StepInput), message).toMatchObject({
      ok: false,
      error: { message, fix },
    });
  }
  // A date's value holds for its whole day, so dates take no interpolation.
  const days = await importText(engine, ['Day,Oil (bbl/d)', '2026-10-24,5', '2026-10-25,6'], 'days.csv');
  const daySchema = await engine.getSchema(days.id);
  const dayId = (name: string) => daySchema.columns.find((c) => c.name === name)?.id ?? '';
  expect(
    await refusal(engine, days.id, {
      ...base,
      time: dayId('Day'),
      by: [],
      aggregations: [{ column: dayId('Oil'), method: 'time_total' }],
    }),
  ).toEqual({
    code: 'INVALID_INPUT',
    message: "Day holds dates, and each date's value holds for its whole day, so the resample takes no interpolation.",
    fix: 'Leave out the interpolation.',
  });
});
