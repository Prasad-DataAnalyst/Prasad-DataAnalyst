/**
 * Comparisons (FR-AUD-05, SAD decision D-19) through the engine protocol on every engine: two
 * datasets by position, by key and as totals, two stages of one dataset, two periods, and every
 * refusal.
 */
import { expect } from 'vitest';
import type { Comparison, CompareRequest, DatasetSummary, StepResult } from '@tw/model';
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
      why: [`Edited on the right in entry ${edit?.seq} by Prasad: "Gauge re-read on site".`],
    },
  ]);
  expect(byPosition.summary).toEqual([
    'Rows matched by position.',
    `${a.rowCount} matched, 0 only on the left, 0 only on the right.`,
    '1 values differ: Pressure (1).',
  ]);
  expect(byPosition.columns.find((c) => c.name === 'Pressure')).toEqual({
    name: 'Pressure',
    left: { type: 'number', unit: 'psia' },
    right: { type: 'number', unit: 'psia' },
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
    [{ left: working, right: working, key: ['well_id', 'well_id'] }, 'The key names well_id more than once.'],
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
