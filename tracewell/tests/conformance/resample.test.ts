/**
 * Time-series resampling (FR-PRC-03, SAD decision D-20) through the engine protocol on every
 * engine: monthly values per well, empty days marked or left out, the refusals, the step's place
 * as the last one, and the resampled output's rows, export and comparison.
 */
import { expect } from 'vitest';
import type { EngineClient } from '@tw/engine-api';
import { readZip } from '@tw/io';
import type { CellValue, Comparison, ExportResult, StepInput, StepResult } from '@tw/model';
import { defineConformance, importFixture, newProject } from './harness';

async function refusal(engine: EngineClient, datasetId: string, s: unknown): Promise<unknown> {
  return engine.applyStep(datasetId, s as StepInput, 'Monthly report').then(
    async (h) =>
      engine.awaitJob(h).then(
        () => 'no refusal',
        (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
      ),
    (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
  );
}

async function allRows(engine: EngineClient, datasetId: string, stage: 'working' | 'output'): Promise<CellValue[][]> {
  const out: CellValue[][] = [];
  for (let offset = 0; ; offset += 1000) {
    const w = await engine.getRows({ datasetId, stage, offset, limit: 1000 });
    out.push(...w.rows.map((r) => r.cells));
    if (offset + 1000 >= w.totalRows) return out;
  }
}

defineConformance('resample: monthly values per well, with every period and value as the rules say', async (engine) => {
  await newProject(engine);
  const ds = await importFixture(engine, 'csv_well_daily_golden.csv');
  const schema = await engine.getSchema(ds.id);
  const col = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
  const monthly: StepInput = {
    kind: 'resample',
    time: col('date'),
    interval: 'month',
    by: [col('well_id')],
    aggregations: [
      { column: col('Oil'), method: 'mean' },
      { column: col('Oil'), method: 'max' },
      { column: col('Pressure'), method: 'first' },
      { column: col('Pressure'), method: 'last' },
      { column: col('Water cut'), method: 'count' },
    ],
    gaps: 'mark',
  };
  const preview = await engine.previewStep(ds.id, monthly);
  expect(preview).toMatchObject({
    ok: true,
    description:
      'Resample by month per well_id: Oil (mean), Oil (max), Pressure (first), Pressure (last), Water cut (count); empty months marked',
    sample: [],
  });
  const result = await engine.awaitJob<StepResult>(await engine.applyStep(ds.id, monthly, 'Monthly report'));
  expect(result.outputRows).toBe(preview.resultingRows);

  const output = await engine.getSchema(ds.id, 'output');
  expect(output.columns.map((c) => [c.name, c.type.value, c.unit.value])).toEqual([
    ['well_id', 'string', null],
    ['Period', 'date', null],
    ['Oil (mean)', 'number', 'bbl/d'],
    ['Oil (max)', 'number', 'bbl/d'],
    ['Pressure (first)', 'number', 'psia'],
    ['Pressure (last)', 'number', 'psia'],
    ['Water cut (count)', 'integer', null],
    ['Rows', 'integer', null],
    ['Gap', 'boolean', null],
  ]);

  // Every value, worked out again here from the working rows.
  const working = await allRows(engine, ds.id, 'working');
  const at = (name: string) => schema.columns.findIndex((c) => c.name === name);
  const groups = new Map<string, CellValue[][]>();
  for (const r of working) {
    const month = (r[at('date')] as { datetime: string }).datetime.slice(0, 7);
    const k = `${r[at('well_id')] as string}|${month}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const rows = await allRows(engine, ds.id, 'output');
  expect(rows.length).toBe(groups.size);
  for (const row of rows) {
    const [well, period, mean, max, first, last, count, n, gap] = row;
    const members = groups.get(`${well as string}|${(period as { date: string }).date.slice(0, 7)}`) ?? [];
    const oil = members.map((r) => r[at('Oil')]).filter((v): v is number => typeof v === 'number');
    expect(n).toBe(members.length);
    expect(gap).toBe(false);
    expect(mean).toBe(oil.reduce((a, b) => a + b, 0) / oil.length);
    expect(max).toBe(Math.max(...oil));
    const pressures = members.filter((r) => r[at('Pressure')] !== null);
    expect(first).toBe(pressures[0]?.[at('Pressure')]);
    expect(last).toBe(pressures[pressures.length - 1]?.[at('Pressure')]);
    expect(count).toBe(members.filter((r) => r[at('Water cut')] !== null).length);
  }
  const window = await engine.getRows({ datasetId: ds.id, stage: 'output', offset: 0, limit: 2 });
  expect(window.rows.map((r) => [r.locator, r.edited.some(Boolean), r.issue.some((i) => i !== null)])).toEqual([
    ['row 1 of the resample', false, false],
    ['row 2 of the resample', false, false],
  ]);

  // A resample is the last step.
  expect(
    await refusal(engine, ds.id, { kind: 'filter', predicate: { column: col('well_id'), op: 'eq', value: 'NS-A01' } }),
  ).toEqual({
    code: 'INVALID_INPUT',
    message: `The output is resampled by step ${result.step.id}, which is the last step.`,
    fix: `Remove step ${result.step.id} first, then add this step and resample again.`,
  });

  // The export takes the periods; the comparison matches them as a table of their own.
  const csv = await engine.awaitJob<ExportResult>(await engine.exportData({ datasetId: ds.id, profile: 'csv' }));
  expect(
    readZip(csv.bytes as Uint8Array)
      .readText('data.csv')
      .split(/\r?\n/)[0],
  ).toBe(
    'well_id,Period,Oil (mean) [bbl/d],Oil (max) [bbl/d],Pressure (first) [psia],Pressure (last) [psia],Water cut (count),Rows,Gap',
  );
  const compared = await engine.awaitJob<Comparison>(
    await engine.compareDatasets({
      left: { datasetId: ds.id, stage: 'working' },
      right: { datasetId: ds.id, stage: 'output' },
      key: [],
    }),
  );
  expect(compared.matchedBy).toBe('position');

  await engine.removeStep(ds.id, result.step.id, 'Daily again');
  expect((await engine.getSchema(ds.id, 'output')).columns.map((c) => c.name)).toContain('Water cut');
});

defineConformance('resample: empty days marked or left out, and every refusal', async (engine) => {
  await newProject(engine);
  const ds = await importFixture(engine, 'csv_well_daily_golden.csv');
  const schema = await engine.getSchema(ds.id);
  const col = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
  // Leave out ten days, so each well's series has a hole.
  await engine.awaitJob<StepResult>(
    await engine.applyStep(
      ds.id,
      {
        kind: 'filter',
        predicate: {
          not: {
            column: col('date'),
            op: 'between',
            low: { datetime: '2025-12-10T00:00:00.000Z' },
            high: { datetime: '2025-12-19T23:59:59.999Z' },
          },
        },
      },
      'Logger offline',
    ),
  );
  const daily = (gaps: 'mark' | 'omit'): StepInput => ({
    kind: 'resample',
    time: col('date'),
    interval: 'day',
    by: [col('well_id')],
    aggregations: [{ column: col('Gas'), method: 'mean' }],
    gaps,
  });
  const marked = await engine.previewStep(ds.id, daily('mark'));
  const omitted = await engine.previewStep(ds.id, daily('omit'));
  expect((marked.resultingRows ?? 0) - (omitted.resultingRows ?? 0)).toBe(30);
  const result = await engine.awaitJob<StepResult>(await engine.applyStep(ds.id, daily('mark'), 'Daily means'));
  const rows = await allRows(engine, ds.id, 'output');
  const holes = rows.filter((r) => r[4] === true);
  expect(holes.length).toBe(30);
  expect(holes[0]?.slice(1)).toEqual([{ date: '2025-12-10' }, null, 0, true]);
  await engine.removeStep(ds.id, result.step.id, 'Not daily');

  const weekly = { ...(daily('omit') as Extract<StepInput, { kind: 'resample' }>), interval: 'week' as const };
  expect((await engine.previewStep(ds.id, weekly)).ok).toBe(true);
  const base = daily('mark') as Extract<StepInput, { kind: 'resample' }>;
  const cases: [unknown, string][] = [
    [{ ...base, time: col('well_id') }, 'well_id is not a date or date-time column, so it cannot be resampled.'],
    [{ ...base, interval: 'fortnight' }, 'The interval "fortnight" is not hour, day, week, month, quarter or year.'],
    [{ ...base, by: 'well_id' }, 'The series columns are not a list of column IDs.'],
    [{ ...base, by: [col('date')] }, 'date is the time column, so it cannot also tell series apart.'],
    [{ ...base, by: [col('well_id'), col('well_id')] }, 'well_id is named twice as a series column.'],
    [{ ...base, aggregations: [] }, 'Choose at least one value to aggregate.'],
    [
      { ...base, aggregations: [{ column: col('Gas'), method: 'median' }] },
      'The method "median" is not sum, mean, min, max, first, last, count, time_mean, time_total or time_covered.',
    ],
    [
      { ...base, aggregations: [{ column: col('well_id'), method: 'mean' }] },
      'well_id is not a number column, so it has no mean.',
    ],
    [
      { ...base, aggregations: [{ column: col('well_id'), method: 'max' }] },
      'well_id holds string values, which have no max.',
    ],
    [
      { ...base, aggregations: [{ column: col('Oil'), method: 'sum' }] },
      'Oil is a rate, and a sum of rates over time is not an amount.',
    ],
    [
      {
        ...base,
        aggregations: [
          { column: col('Gas'), method: 'mean' },
          { column: col('Gas'), method: 'mean' },
        ],
      },
      'Gas (mean) is chosen twice.',
    ],
    [{ ...base, gaps: 'fill' }, 'The gaps "fill" are not mark or omit.'],
    [{ ...base, aggregations: [{ column: 'c99', method: 'count' }] }, 'There is no column c99 at this step.'],
  ];
  for (const [s, message] of cases) {
    expect(await refusal(engine, ds.id, s), message).toMatchObject({ message });
    expect(await engine.previewStep(ds.id, s as StepInput), message).toMatchObject({ ok: false, error: { message } });
  }
  const dated = await importFixture(engine, 'csv_null_markers.csv');
  const date = (await engine.getSchema(dated.id)).columns.find((c) => c.name === 'date')?.id ?? '';
  expect(
    await refusal(engine, dated.id, {
      ...base,
      time: date,
      by: [],
      interval: 'hour',
      aggregations: [{ column: date, method: 'count' }],
    }),
  ).toMatchObject({ message: 'date holds dates without a time of day, which cannot be resampled by the hour.' });
});
