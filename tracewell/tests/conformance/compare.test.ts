/**
 * Comparisons (FR-AUD-05, SAD decision D-19) through the engine protocol on every engine: two
 * datasets by position, by key and as totals, two stages of one dataset, two periods, pairs of
 * values within a tolerance (decision D-51), and every refusal.
 */
import { expect } from 'vitest';
import type {
  Comparison,
  CompareRequest,
  DatasetSummary,
  StepInput,
  StepResult,
  ValuePair,
  ValueTally,
} from '@tw/model';
import type { EngineClient } from '@tw/engine-api';
import { defineConformance, importFixture, newProject } from './harness';

async function compare(engine: EngineClient, req: CompareRequest): Promise<Comparison> {
  return engine.awaitJob<Comparison>(await engine.compareDatasets(req));
}

async function refusal(engine: EngineClient, req: unknown): Promise<unknown> {
  return engine.compareDatasets(req as CompareRequest).then(
    async (h) =>
      engine.awaitJob(h).then(
        () => 'no refusal',
        (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
      ),
    (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
  );
}

async function column(engine: EngineClient, ds: DatasetSummary, name: string): Promise<string> {
  return (await engine.getSchema(ds.id)).columns.find((c) => c.name === name)?.id ?? '';
}

defineConformance('compare: two imports of one file, by position, by key and as totals per well', async (engine) => {
  await newProject(engine);
  const a = await importFixture(engine, 'csv_well_daily_golden.csv');
  const b = await importFixture(engine, 'csv_well_daily_golden.csv');
  const [edit] = await engine.decide({
    kind: 'edit_cell',
    datasetId: b.id,
    rowId: 0,
    columnId: await column(engine, b, 'Pressure'),
    value: { text: '1860.5' },
    reason: 'Gauge re-read on site',
  });
  const sides = {
    left: { datasetId: a.id, stage: 'working' as const },
    right: { datasetId: b.id, stage: 'working' as const },
  };

  const byPosition = await compare(engine, { ...sides, key: [] });
  expect(byPosition).toMatchObject({
    matchedBy: 'position',
    matched: a.rowCount,
    onlyLeft: 0,
    onlyRight: 0,
    changedCells: 1,
    truncated: false,
  });
  expect(byPosition.differences).toEqual([
    {
      kind: 'changed',
      key: [],
      leftRow: 0,
      rightRow: 0,
      column: 'Pressure',
      left: 1860,
      right: 1860.5,
      pair: null,
      difference: null,
      percent: null,
      split: null,
      why: [`Edited on the right in entry ${edit?.seq} by Prasad: "Gauge re-read on site".`],
      whyText: [
        {
          template: 'Edited on the {0} in entry {1} by {2}: {3}.',
          values: [{ template: 'right', values: [] }, String(edit?.seq), 'Prasad', '"Gauge re-read on site"'],
        },
      ],
    },
  ]);
  expect(byPosition).toMatchObject({ differenceCount: 1, values: [], groups: [], split: null });
  expect(byPosition.summaryText).toEqual([
    { template: 'Rows matched by position.', values: [] },
    {
      template: '{0} matched, {1} only on the left, {2} only on the right.',
      values: [String(a.rowCount), '0', '0'],
    },
    { template: '{0} values differ: {1}.', values: ['1', 'Pressure (1)'] },
  ]);
  expect(byPosition.summary).toEqual([
    'Rows matched by position.',
    `${a.rowCount} matched, 0 only on the left, 0 only on the right.`,
    '1 values differ: Pressure (1).',
  ]);
  expect(byPosition.columns.find((c) => c.name === 'Pressure')).toEqual({
    name: 'Pressure',
    left: { name: 'Pressure', type: 'number', unit: 'psia' },
    right: { name: 'Pressure', type: 'number', unit: 'psia' },
    differing: 1,
  });

  // The golden file repeats a well and day on purpose (TW-DQ-003), so that key matches no single row.
  expect(await refusal(engine, { ...sides, key: ['well_id', 'date'] })).toMatchObject({
    code: 'INVALID_INPUT',
    message: expect.stringMatching(
      /^The key well_id, date does not identify each row on the left side: well_id NS-\S+, date \S+ is on more than one row\.$/,
    ),
    fix: 'Choose key columns that identify each row, or compare totals.',
  });

  const totals = await compare(engine, { ...sides, key: ['well_id'], totals: true });
  expect(totals).toMatchObject({
    matchedBy: 'key',
    totals: true,
    matched: 3,
    onlyLeft: 0,
    onlyRight: 0,
    changedCells: 1,
  });
  expect(totals.columns.map((c) => c.name)).toEqual([
    'well_id',
    'Row count',
    'latitude',
    'longitude',
    'Pressure',
    'Temperature',
    'Oil',
    'Gas',
    'Water cut',
  ]);
  const [changed] = totals.differences;
  expect(changed).toMatchObject({
    kind: 'changed',
    key: ['NS-A01'],
    leftRow: null,
    rightRow: null,
    column: 'Pressure',
    why: [],
  });
  expect((changed?.right as number) - (changed?.left as number)).toBeCloseTo(0.5, 6);
  expect(totals.summary[0]).toBe('Totals per well_id.');
});

defineConformance('compare: the working stage against the output, and two periods of one dataset', async (engine) => {
  await newProject(engine);
  const ds = await importFixture(engine, 'csv_well_daily_golden.csv');
  const well = await column(engine, ds, 'well_id');
  await engine.awaitJob<StepResult>(
    await engine.applyStep(
      ds.id,
      { kind: 'filter', predicate: { column: well, op: 'eq', value: 'NS-A01' } },
      'One well',
    ),
  );
  const keep = (await engine.getSchema(ds.id)).columns.filter((c) => c.name !== 'Water cut').map((c) => c.id);
  await engine.awaitJob<StepResult>(
    await engine.applyStep(ds.id, { kind: 'select_columns', columnIds: keep }, 'No water cut'),
  );

  const stages = await compare(engine, {
    left: { datasetId: ds.id, stage: 'working' },
    right: { datasetId: ds.id, stage: 'output' },
    key: [],
  });
  expect(stages.matchedBy).toBe('row');
  expect(stages.changedCells).toBe(0);
  expect(stages.onlyRight).toBe(0);
  expect(stages.onlyLeft).toBe(stages.left.rows - stages.right.rows);
  expect(stages.differences[0]).toMatchObject({
    kind: 'only_left',
    rightRow: null,
    why: ['Left out of the output by its filters.'],
  });
  expect(stages.summary).toContain('Only on the left: Water cut.');
  expect(stages.summary[0]).toBe(`Rows matched as the same rows of ${ds.name}.`);

  const december = { from: '2025-12-01T00:00:00.000Z', to: '2026-01-01T00:00:00.000Z' };
  const january = { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' };
  const periods = await compare(engine, {
    left: { datasetId: ds.id, stage: 'working', period: december },
    right: { datasetId: ds.id, stage: 'working', period: january },
    key: ['well_id'],
    totals: true,
  });
  expect(periods.left.period).toEqual(december);
  expect(periods.matched).toBe(3);
  expect(periods.columns.find((c) => c.name === 'Row count')?.differing).toBeGreaterThanOrEqual(0);
  const months = await compare(engine, {
    left: { datasetId: ds.id, stage: 'working', period: december },
    right: { datasetId: ds.id, stage: 'working', period: january },
    key: [],
  });
  expect(months.matchedBy).toBe('row');
  expect(months.matched).toBe(0);
  expect(months.differences[0]?.why).toEqual(['Outside the right period.']);

  // Refusals, in the order the comparison checks.
  const working = { datasetId: ds.id, stage: 'working' };
  const cases: [unknown, string][] = [
    [{ left: working, right: working, key: 'well_id' }, 'The key is not a list of column names.'],
    [{ left: working, right: working, key: [{ left: 'well_id' }] }, 'The key is not a list of column names.'],
    [{ left: working, right: working, key: ['well_id', 'well_id'] }, 'The key names well_id more than once.'],
    [
      { left: working, right: working, key: ['date', { left: 'well_id', right: 'date' }] },
      'The key names date more than once.',
    ],
    [{ left: working, right: working, key: [], totals: 'yes' }, 'The totals option is not true or false.'],
    [
      { left: { datasetId: 'd9', stage: 'working' }, right: working, key: [] },
      'There is no dataset d9 in this project.',
    ],
    [
      { left: { datasetId: ds.id, stage: 'raw' }, right: working, key: [] },
      'The left side\'s stage is not "working" or "output".',
    ],
    [
      { left: working, right: { ...working, period: { from: '2026-01-01', to: '2026-02-01' } }, key: [] },
      'The right period is not two UTC instants (YYYY-MM-DDTHH:mm:ss.sssZ).',
    ],
    [
      { left: working, right: { ...working, period: { from: january.to, to: january.from } }, key: [] },
      'The right period does not end after it starts.',
    ],
    [{ left: working, right: working, key: ['Choke'] }, 'The key column Choke is not on the left side.'],
    [
      { left: working, right: working, key: [{ left: 'well_id', right: 'Choke' }] },
      'The key column Choke is not on the right side.',
    ],
    [
      { left: working, right: working, key: [{ left: 'date', right: 'well_id' }] },
      'The key column date holds datetime values on the left and well_id string values on the right, so no row would match.',
    ],
  ];
  for (const [req, message] of cases) {
    expect(await refusal(engine, req), message).toMatchObject({ code: expect.any(String), message });
  }
  const dated = await importFixture(engine, 'csv_null_markers.csv');
  const date = await column(engine, dated, 'date');
  await engine.decide({
    kind: 'override_detection',
    datasetId: dated.id,
    columnId: date,
    property: 'role',
    value: 'text',
    reason: 'Not a time',
  });
  expect(
    await refusal(engine, {
      left: { datasetId: dated.id, stage: 'working', period: january },
      right: working,
      key: [],
    }),
  ).toMatchObject({
    message: `${dated.name} has no date or date-time column with the time role, so it has no periods.`,
  });
});

async function importText(engine: EngineClient, name: string, lines: string[]): Promise<DatasetSummary> {
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
  return engine.awaitJob<DatasetSummary>(await engine.importFile({ kind: 'bytes', bytes, name }));
}

/** The two gas meters' files, the historian's resampled to volumes per gas day of Great Britain. */
async function gasMeters(engine: EngineClient): Promise<{ historian: DatasetSummary; accounting: DatasetSummary }> {
  await newProject(engine);
  const historian = await importFixture(engine, 'csv_historian_gas_meters.csv');
  const accounting = await importFixture(engine, 'csv_accounting_gas_days.csv');
  const flow = await column(engine, historian, 'Flow');
  const byGasDay: StepInput = {
    kind: 'resample',
    time: await column(engine, historian, 'Timestamp'),
    interval: 'day',
    zone: 'Europe/London',
    dayStart: 5,
    by: [await column(engine, historian, 'Meter')],
    aggregations: [
      { column: flow, method: 'time_total' },
      { column: flow, method: 'time_covered' },
    ],
    interpolation: 'step',
    gaps: 'mark',
  };
  await engine.awaitJob<StepResult>(await engine.applyStep(historian.id, byGasDay, 'Volumes per gas day'));
  return { historian, accounting };
}

/**
 * The volumes in Mscf per gas day, worked out from the two files alone and apart from Tracewell:
 * each reading held to the next in exact fractions, and the gas days from the operating system's
 * time zone database. The historian's, accounting's, and the hours with a flow of the day's hours.
 */
const GAS_DAYS: [day: string, meter: string, left: number | null, right: number | null, hours?: [number, number]][] = [
  ['2026-03-24', 'FT-101', null, 64014],
  ['2026-03-24', 'FT-102', null, 46445],
  ['2026-03-25', 'FT-101', 5050.888889, 63428, [1.98, 24]],
  ['2026-03-25', 'FT-102', 6098.993056, 44933, [3.38, 24]],
  ['2026-03-26', 'FT-101', 60195.395833, 60145],
  ['2026-03-26', 'FT-102', 44341.472222, 44444],
  ['2026-03-27', 'FT-101', 62593.902778, 62569],
  ['2026-03-27', 'FT-102', 46635.791667, 46537],
  ['2026-03-28', 'FT-101', 47001.291667, 61939, [17.5, 23]],
  ['2026-03-28', 'FT-102', 42190.909722, 42310],
  ['2026-03-29', 'FT-101', 61258.118056, 61422],
  ['2026-03-29', 'FT-102', 45176.680556, 45183],
  ['2026-03-30', 'FT-101', 60799.25, 60641],
  ['2026-03-30', 'FT-102', 46227.986111, 42618],
  ['2026-03-31', 'FT-101', 64396.284722, 64268],
  ['2026-03-31', 'FT-102', 43673.819444, null],
  ['2026-04-01', 'FT-101', 62944.423611, 62799],
  ['2026-04-01', 'FT-102', 46180.729167, 46156],
  ['2026-04-02', 'FT-101', 15289.111111, null, [6.06, 24]],
  ['2026-04-02', 'FT-102', 9044.722222, null, [4.63, 24]],
];

/** The figures of some of those days: exact to the microscf, which the readings' two decimals give. */
function tallyOf(days: typeof GAS_DAYS): unknown {
  const sum = (v: (number | null)[]) => v.reduce<number>((s, x) => s + (x ?? 0), 0);
  const both = days.filter(([, , l, r]) => l !== null && r !== null);
  const [left, right] = [sum(both.map((d) => d[2])), sum(both.map((d) => d[3]))];
  const near = (v: number) => expect.closeTo(v, 4);
  const one = (side: 2 | 3) => {
    const only = days.filter((d) => d[side] !== null && d[side === 2 ? 3 : 2] === null);
    return { rows: only.length, total: only.length === 0 ? null : near(sum(only.map((d) => d[side]))) };
  };
  const some = both.length > 0;
  return {
    compared: both.length,
    agree: both.filter(([, , l, r]) => Math.abs((l ?? 0) - (r ?? 0)) <= 0.01 * (r ?? 0)).length,
    partial: both.filter((d) => d[4] !== undefined).length,
    left: some ? near(left) : null,
    right: some ? near(right) : null,
    difference: some ? near(left - right) : null,
    percent: some ? expect.closeTo(((left - right) * 100) / right, 6) : null,
    onlyLeft: one(2),
    onlyRight: one(3),
  };
}

defineConformance('compare: volumes a historian makes against the ones accounting reported', async (engine) => {
  const { historian, accounting } = await gasMeters(engine);
  const flow: ValuePair = { left: 'Flow (total over time)', right: 'Volume', tolerance: { percent: 1 } };
  const r = await compare(engine, {
    left: { datasetId: historian.id, stage: 'output' },
    right: { datasetId: accounting.id, stage: 'working' },
    key: ['Meter', { left: 'Period', right: 'Gas day' }],
    values: [flow],
  });

  expect(r).toMatchObject({
    matchedBy: 'key',
    totals: false,
    key: [
      { left: 'Meter', right: 'Meter' },
      { left: 'Period', right: 'Gas day' },
    ],
    matched: 15,
    onlyLeft: 3,
    onlyRight: 2,
    changedCells: 4,
    differenceCount: 9,
    truncated: false,
  });
  expect(r.columns).toEqual([
    {
      name: 'Meter',
      left: { name: 'Meter', type: 'string', unit: null },
      right: { name: 'Meter', type: 'string', unit: null },
      differing: 0,
    },
    {
      name: 'Period',
      left: { name: 'Period', type: 'date', unit: null },
      right: { name: 'Gas day', type: 'date', unit: null },
      differing: 0,
    },
    {
      name: 'Flow (total over time)',
      left: { name: 'Flow (total over time)', type: 'number', unit: 'MMscf' },
      right: { name: 'Volume', type: 'integer', unit: 'Mscf' },
      differing: 4,
    },
  ]);
  expect(r.values).toEqual([
    {
      left: 'Flow (total over time)',
      right: 'Volume',
      leftUnit: 'MMscf',
      unit: 'Mscf',
      tolerance: { amount: null, percent: 1 },
      basis: 'total',
      all: tallyOf(GAS_DAYS),
      dayShift: null,
    },
  ]);
  const days = [...new Set(GAS_DAYS.map((d) => d[0]))];
  expect(r.groups).toEqual([
    {
      key: { left: 'Meter', right: 'Meter' },
      count: 2,
      groups: ['FT-101', 'FT-102'].map((m) => ({
        value: m,
        values: [tallyOf(GAS_DAYS.filter((d) => d[1] === m))],
        split: null,
      })),
    },
    {
      key: { left: 'Period', right: 'Gas day' },
      count: 10,
      groups: days.map((date) => ({
        value: { date },
        values: [tallyOf(GAS_DAYS.filter((d) => d[0] === date))],
        split: null,
      })),
    },
  ]);

  // Every difference, in the historian's order, then the days only accounting has.
  const hours = (d: (typeof GAS_DAYS)[number]) =>
    d[4] === undefined ? [] : [`On the left, ${d[4][0]} of the ${d[4][1]} hours have a value.`];
  const beyond = GAS_DAYS.filter(
    ([, , l, right]) => l === null || right === null || Math.abs(l - right) > 0.01 * right,
  );
  const inOrder = [
    ...beyond.filter((d) => d[2] !== null && d[1] === 'FT-101'),
    ...beyond.filter((d) => d[2] !== null && d[1] === 'FT-102'),
    ...beyond.filter((d) => d[2] === null),
  ];
  expect(
    r.differences.map((d) => ({
      key: d.key,
      kind: d.kind,
      pair: d.pair,
      column: d.column,
      left: d.left,
      right: d.right,
      difference: d.difference,
      percent: d.percent,
      why: d.why,
    })),
  ).toEqual(
    inOrder.map((d) => {
      const [day, meter, left, right] = d;
      const both = left !== null && right !== null;
      return {
        key: [meter, { date: day }],
        kind: both ? 'changed' : left === null ? 'only_right' : 'only_left',
        pair: 0,
        column: 'Flow (total over time)',
        left: left === null ? null : expect.closeTo(left, 5),
        right,
        difference: both ? expect.closeTo(left - right, 5) : null,
        percent: both ? expect.closeTo(((left - right) * 100) / right, 6) : null,
        why: both ? hours(d) : [],
      };
    }),
  );
  // The figure with two digits exchanged is the only one beyond the tolerance that no lost reading explains.
  expect(r.differences.filter((d) => d.kind === 'changed' && d.why.length === 0).map((d) => d.right)).toEqual([42618]);
  expect(r.summary).toEqual([
    'Rows matched by Meter, Period = Gas day.',
    '15 matched, 3 only on the left, 2 only on the right.',
    "Flow (total over time) against Volume: 11 of 15 agree within 1% of the right's value.",
    'Flow (total over time) is converted from MMscf to Mscf.',
    'Flow (total over time) against Volume: 3 have a value only on the left, and 2 only on the right.',
    'Flow (total over time) against Volume: 3 of the 15 have values for only part of their time.',
  ]);
  expect(r.summaryText[2]).toEqual({
    template: '{0}: {1} of {2} agree within {3}.',
    values: [
      { template: '{0} against {1}', values: ['Flow (total over time)', 'Volume'] },
      '11',
      '15',
      { template: "{0}% of the right's value", values: ['1'] },
    ],
  });

  // The whole gas days of the historian's readings alone, and as totals per meter.
  const whole = { from: '2026-03-26T00:00:00.000Z', to: '2026-04-02T00:00:00.000Z' };
  const week = GAS_DAYS.filter((d) => d[0] >= '2026-03-26' && d[0] < '2026-04-02');
  const totals = await compare(engine, {
    left: { datasetId: historian.id, stage: 'output', period: whole },
    right: { datasetId: accounting.id, stage: 'working', period: whole },
    key: ['Meter'],
    totals: true,
    values: [{ ...flow, tolerance: { percent: 5, amount: 20 } }],
  });
  const per = ['FT-101', 'FT-102'].map((m) => {
    const of = (side: 2 | 3) => week.filter((d) => d[1] === m).reduce((s, d) => s + (d[side] ?? 0), 0);
    return { meter: m, left: of(2), right: of(3) };
  });
  expect(totals).toMatchObject({ matchedBy: 'key', totals: true, matched: 2, left: { rows: 2 }, right: { rows: 2 } });
  expect(totals.columns.map((c) => c.name)).toEqual(['Meter', 'Flow (total over time)']);
  // FT-101 is 3.4 % short over the week for its lost hours; FT-102 is over for the day accounting left out.
  expect(totals.differences).toEqual([
    {
      kind: 'changed',
      key: ['FT-102'],
      leftRow: null,
      rightRow: null,
      column: 'Flow (total over time)',
      left: expect.closeTo(per[1]?.left ?? 0, 4),
      right: per[1]?.right,
      pair: 0,
      difference: expect.closeTo((per[1]?.left ?? 0) - (per[1]?.right ?? 0), 4),
      percent: expect.closeTo((((per[1]?.left ?? 0) - (per[1]?.right ?? 0)) * 100) / (per[1]?.right ?? 1), 6),
      split: null,
      why: [],
      whyText: [],
    },
  ]);
  expect(totals.values[0]?.all).toMatchObject({ compared: 2, agree: 1, partial: 1 } satisfies Partial<ValueTally>);
  expect(totals.summary).toEqual([
    'Totals per Meter.',
    '2 matched, 0 only on the left, 0 only on the right.',
    "Flow (total over time) against Volume: 1 of 2 agree within 5% of the right's value or 20 Mscf, whichever is larger.",
    'Flow (total over time) is converted from MMscf to Mscf.',
    'Flow (total over time) against Volume: 1 of the 2 have values for only part of their time.',
  ]);

  // Without the hours, a gas day still says that it has no reading of its own; a rate is no amount.
  const rate = {
    left: { datasetId: historian.id, stage: 'working' },
    right: { datasetId: accounting.id, stage: 'working' },
    key: ['Meter', { left: 'Timestamp', right: 'Gas day' }],
    values: [{ left: 'Flow', right: 'Volume', tolerance: { percent: 1 } }],
  };
  expect(await refusal(engine, rate)).toEqual({
    code: 'UNIT_DIMENSION',
    message:
      'Flow is a rate in MMscf/d on the left and Volume an amount in Mscf on the right, so their values cannot be compared.',
    fix: 'Resample the left with the total over time of Flow, and compare the total.',
  });
});

defineConformance('compare: days one side names by their end, dates against times, and means', async (engine) => {
  await newProject(engine);
  const volumes = [10, 12, 9, 14, 11, 13];
  const day = (n: number) => `2026-05-${String(n).padStart(2, '0')}`;
  const starts = await importText(engine, 'starts.csv', [
    'Day,Volume (Mscf),Pressure (barg)',
    ...volumes.map((v, i) => `${day(i + 1)},${v},${50 + i}`),
  ]);
  const ends = await importText(engine, 'ends.csv', [
    'Gas day,Reported (Mscf),Pressure (barg)',
    ...volumes.map((v, i) => `${day(i + 2)},${v},${50 + i}`),
  ]);
  const sides = {
    left: { datasetId: starts.id, stage: 'working' as const },
    right: { datasetId: ends.id, stage: 'working' as const },
    key: [{ left: 'Day', right: 'Gas day' }],
  };
  const values: ValuePair[] = [{ left: 'Volume', right: 'Reported', tolerance: { amount: 0 } }];
  const shifted = await compare(engine, { ...sides, values });
  expect(shifted.values[0]).toMatchObject({
    all: { compared: 5, agree: 0 },
    dayShift: { days: 1, compared: 6, agree: 6 },
  });
  expect(shifted.summary.at(-1)).toBe(
    "Volume against Reported: with the left's days moved one day later, 6 of 6 agree. One side may name a day by the date it ends on.",
  );
  const back = await compare(engine, {
    left: sides.right,
    right: sides.left,
    key: [{ left: 'Gas day', right: 'Day' }],
    values: [{ left: 'Reported', right: 'Volume', tolerance: { amount: 0 } }],
  });
  expect(back.values[0]?.dayShift).toEqual({ days: -1, compared: 6, agree: 6 });

  // Pressures have means; within 1 barg every row agrees as it is, so no shift is suspected.
  const means = await compare(engine, {
    ...sides,
    values: [{ left: 'Pressure', right: 'Pressure', tolerance: { amount: 1 } }],
  });
  expect(means.values[0]).toEqual({
    left: 'Pressure',
    right: 'Pressure',
    leftUnit: 'barg',
    unit: 'barg',
    tolerance: { amount: 1, percent: null },
    basis: 'mean',
    all: {
      compared: 5,
      agree: 5,
      partial: 0,
      left: 53,
      right: 52,
      difference: 1,
      percent: 100 / 52,
      onlyLeft: { rows: 1, total: null },
      onlyRight: { rows: 1, total: null },
    },
    dayShift: null,
  });

  // A date matches a date-time at its midnight UTC.
  const stamped = await importText(engine, 'stamped.csv', [
    'Stamp,Volume (Mscf)',
    ...volumes.map((v, i) => `${day(i + 1)}T00:00:00Z,${v + 1}`),
  ]);
  const instants = await compare(engine, {
    left: sides.left,
    right: { datasetId: stamped.id, stage: 'working' },
    key: [{ left: 'Day', right: 'Stamp' }],
    values: [{ left: 'Volume', right: 'Volume', tolerance: { amount: 0, percent: 8 } }],
  });
  expect(instants).toMatchObject({ matched: 6, onlyLeft: 0, onlyRight: 0, values: [{ all: { agree: 3 } }] });
  expect(instants.groups[0]?.groups[0]?.value).toEqual({ datetime: '2026-05-01T00:00:00.000Z' });
  expect(instants.differences[0]).toMatchObject({
    key: [{ datetime: '2026-05-01T00:00:00.000Z' }],
    left: 10,
    right: 11,
    difference: -1,
    percent: -100 / 11,
  });

  // Two columns of one dataset, matched as the same rows, one of them edited; an empty value is a difference.
  const meters = await importText(engine, 'meters.csv', [
    'Batch,Metered (m3),Allocated (bbl)',
    'A,100,629',
    'B,200,1258.5',
    'C,,630',
    'D,,',
    'E,300,',
  ]);
  const [edit] = await engine.decide({
    kind: 'edit_cell',
    datasetId: meters.id,
    rowId: 1,
    columnId: await column(engine, meters, 'Allocated'),
    value: { text: '1200' },
    reason: 'Ticket 7731',
  });
  const own = await compare(engine, {
    left: { datasetId: meters.id, stage: 'working' },
    right: { datasetId: meters.id, stage: 'working' },
    key: [],
    values: [{ left: 'Metered', right: 'Allocated', tolerance: { percent: 0.5 } }],
  });
  expect(own).toMatchObject({ matchedBy: 'row', matched: 5, changedCells: 3, groups: [], differenceCount: 3 });
  // 1 bbl is 0.158987294928 m³, so 200 m³ are 1257.96 bbl.
  expect(own.differences.map((d) => [d.leftRow, d.left, d.right, d.percent, d.why])).toEqual([
    [
      1,
      expect.closeTo(200 / 0.158987294928, 6),
      1200,
      expect.closeTo((200 / 0.158987294928 / 1200 - 1) * 100, 6),
      [`Edited on the right in entry ${edit?.seq} by Prasad: "Ticket 7731".`],
    ],
    [2, null, 630, null, []],
    [4, expect.closeTo(300 / 0.158987294928, 6), null, null, []],
  ]);

  // Refusals of the values, after those of the sides and the key.
  const pair = values[0] as ValuePair;
  const cases: [unknown, string][] = [
    [
      { ...sides, values: 'Volume' },
      'The values to compare are not a list of a left column, a right column and a tolerance each.',
    ],
    [{ ...sides, values: [] }, 'Choose at least one value to compare.'],
    [{ ...sides, values: [pair, pair] }, 'Volume against Reported is compared twice.'],
    [
      { ...sides, values: [{ ...pair, tolerance: { percent: -1 } }] },
      'The tolerance of Volume against Reported is not an amount, a percentage or both, each zero or more.',
    ],
    [{ ...sides, values: [{ ...pair, right: 'Volume' }] }, 'The column Volume is not on the right side.'],
    [
      { ...sides, values: [{ ...pair, left: 'Day' }] },
      'Day on the left does not hold numbers, so it has no difference.',
    ],
    [
      { ...sides, values: [{ ...pair, right: 'Pressure' }] },
      'Volume cannot be compared with Pressure: Mscf measures standard volume and barg measures gauge pressure, so one cannot be converted to the other.',
    ],
    [
      { ...sides, totals: true, values: [{ ...pair, left: 'Pressure', right: 'Pressure' }] },
      'Pressure is in barg, and values in barg do not add up to a total.',
    ],
  ];
  for (const [req, message] of cases) {
    expect(await refusal(engine, req), message).toMatchObject({ code: expect.any(String), message });
  }
});
