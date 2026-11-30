/**
 * Joins (FR-PRC-04, SAD decision D-22) through the engine protocol on every engine: columns of a
 * well list added to daily production by well, as the list was when the join was recorded; rows
 * without a match; the steps that read joined columns; and every refusal.
 */
import { expect } from 'vitest';
import type { EngineClient } from '@tw/engine-api';
import type { CellValue, StepInput, StepResult } from '@tw/model';
import { defineConformance, importFixture, newProject } from './harness';

async function refusal(engine: EngineClient, datasetId: string, s: unknown): Promise<unknown> {
  return engine.applyStep(datasetId, s as StepInput, 'Well attributes').then(
    async (h) =>
      engine.awaitJob(h).then(
        () => 'no refusal',
        (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
      ),
    (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
  );
}

async function apply(engine: EngineClient, datasetId: string, s: StepInput, reason = 'Well attributes') {
  return engine.awaitJob<StepResult>(await engine.applyStep(datasetId, s, reason));
}

async function rows(engine: EngineClient, datasetId: string): Promise<CellValue[][]> {
  const out: CellValue[][] = [];
  for (let offset = 0; ; offset += 1000) {
    const w = await engine.getRows({ datasetId, stage: 'working', offset, limit: 1000 });
    out.push(...w.rows.map((r) => r.cells));
    if (offset + 1000 >= w.totalRows) return out;
  }
}

defineConformance('join: well attributes added to daily production, as the list was then', async (engine) => {
  await newProject(engine);
  const daily = await importFixture(engine, 'csv_well_daily_golden.csv');
  const wells = await importFixture(engine, 'gpkg_wells_points_wgs84.gpkg');
  const [d, w] = [await engine.getSchema(daily.id), await engine.getSchema(wells.id)];
  const here = (name: string) => d.columns.find((c) => c.name === name)?.id ?? '';
  const there = (name: string) => w.columns.find((c) => c.name === name)?.id ?? '';
  const join: StepInput = {
    kind: 'join',
    datasetId: wells.id,
    keys: [{ left: here('well_id'), right: there('well_id') }],
    columns: [
      { column: there('operator'), name: ' Operator ' },
      { column: there('tvd_m'), name: 'TVD' },
      { column: there('online'), name: 'Online' },
    ],
  };
  const preview = await engine.previewStep(daily.id, join);
  expect(preview).toMatchObject({
    ok: true,
    description: `Join ${w.name} on well_id: Operator, TVD, Online`,
    unmatched: 0,
  });
  expect(preview.sample[0]).toEqual({ rowId: 0, before: 'NS-A01', after: 'Forties Oil' });
  const result = await apply(engine, daily.id, join);
  const schema = await engine.getSchema(daily.id);
  expect(schema.columns.map((c) => c.name).slice(0, 5)).toEqual(['well_id', 'Operator', 'TVD', 'Online', 'date']);
  expect(schema.columns.find((c) => c.name === 'TVD')).toMatchObject({
    id: `${here('well_id')}~join_TVD`,
    type: { value: 'number' },
    unit: { value: 'm' },
    derivedFrom: { column: here('well_id'), step: result.step.id },
  });
  const got = await rows(engine, daily.id);
  const tvd = schema.columns.findIndex((c) => c.name === 'TVD');
  const byWell: Record<string, number> = { 'NS-A01': 125.5, 'NS-A02': 250, 'NS-B03': 1631.5 };
  for (const r of got) expect(r[tvd]).toBe(byWell[r[0] as string]);

  // The list changed afterwards: the join keeps it as it was when the step was recorded.
  await apply(
    engine,
    wells.id,
    { kind: 'filter', predicate: { column: there('well_id'), op: 'ne', value: 'NS-B03' } },
    'Shut in',
  );
  expect((await rows(engine, daily.id)).filter((r) => r[0] === 'NS-B03').every((r) => r[tvd] === 1631.5)).toBe(true);
  // A second join reads the list as it is now: NS-B03 finds nothing.
  const again = await engine.previewStep(daily.id, {
    ...join,
    columns: [{ column: there('slots'), name: 'Slots' }],
  });
  expect(again).toMatchObject({ ok: true, unmatched: 90 });
  await apply(engine, daily.id, { ...join, columns: [{ column: there('slots'), name: 'Slots' }] });
  const slots = (await engine.getSchema(daily.id)).columns.findIndex((c) => c.name === 'Slots');
  const after = await rows(engine, daily.id);
  expect(after.filter((r) => r[0] === 'NS-B03').every((r) => r[slots] === null)).toBe(true);
  expect(after.filter((r) => r[0] === 'NS-A01').every((r) => r[slots] === 1)).toBe(true);

  // Joined columns are columns like any other: filtered on, and kept by a recipe.
  await apply(engine, daily.id, {
    kind: 'filter',
    predicate: { column: `${here('well_id')}~join_Operator`, op: 'eq', value: 'Forties Oil' },
  });
  const out = await engine.getRows({ datasetId: daily.id, stage: 'output', offset: 0, limit: 1000 });
  expect(new Set(out.rows.map((r) => r.cells[0]))).toEqual(new Set(['NS-A01', 'NS-B03']));
  // Removing the join a later step reads is refused.
  await expect(engine.removeStep(daily.id, result.step.id, 'Not needed')).rejects.toMatchObject({
    code: 'INVALID_INPUT',
  });
});

defineConformance('join: every refusal, with its reason and fix', async (engine) => {
  await newProject(engine);
  const daily = await importFixture(engine, 'csv_well_daily_golden.csv');
  const wells = await importFixture(engine, 'gpkg_wells_points_wgs84.gpkg');
  const copy = await importFixture(engine, 'csv_well_daily_golden.csv');
  const [d, w] = [await engine.getSchema(daily.id), await engine.getSchema(wells.id)];
  const here = (name: string) => d.columns.find((c) => c.name === name)?.id ?? '';
  const there = (name: string) => w.columns.find((c) => c.name === name)?.id ?? '';
  const key = [{ left: here('well_id'), right: there('well_id') }];
  const add = [{ column: there('operator'), name: 'Operator' }];
  const join = (patch: Record<string, unknown>) => ({
    kind: 'join',
    datasetId: wells.id,
    keys: key,
    columns: add,
    ...patch,
  });
  const pairFix = 'Pair a column here with a column of the other dataset.';
  const cases: [unknown, string, string][] = [
    [join({ datasetId: 'd9' }), 'There is no dataset d9 in this project.', 'Choose a listed dataset.'],
    [join({ datasetId: 7 }), 'There is no dataset 7 in this project.', 'Choose a listed dataset.'],
    [join({ datasetId: daily.id }), 'A dataset cannot be joined to itself.', 'Choose another dataset.'],
    [join({ keys: [] }), 'Choose at least one pair of key columns.', pairFix],
    [join({ keys: 'well_id' }), 'Choose at least one pair of key columns.', pairFix],
    [
      join({ keys: [{ left: here('well_id') }] }),
      'A key pair is not a column here and a column of the other dataset.',
      pairFix,
    ],
    [
      join({ keys: [{ left: 'c99', right: there('well_id') }] }),
      'There is no column c99 at this step.',
      'Choose a listed column.',
    ],
    [
      join({ keys: [{ left: here('well_id'), right: 'c99' }] }),
      `${w.name} has no column c99 in its output.`,
      'Choose a listed column.',
    ],
    [
      join({ keys: [{ left: here('well_id'), right: there('geometry') }] }),
      `geometry of ${w.name} holds geometries, which cannot be matched.`,
      'Choose another key column.',
    ],
    [
      join({ keys: [{ left: here('well_id'), right: there('slots') }] }),
      `well_id holds string values and slots of ${w.name} holds integer values: they cannot be matched.`,
      'Change the type of one of them first.',
    ],
    [
      join({ keys: [...key, { left: here('well_id'), right: there('operator') }] }),
      'well_id is named twice as a key.',
      'Name each key column once.',
    ],
    [join({ columns: [] }), 'Choose at least one column to add.', 'Tick the columns to add.'],
    [
      join({ columns: [{ column: there('operator') }] }),
      'A column to add is not a column of the other dataset and a name.',
      'Tick the columns to add.',
    ],
    [
      join({ columns: [{ column: 'c99', name: 'X' }] }),
      `${w.name} has no column c99 in its output.`,
      'Choose a listed column.',
    ],
    [
      join({ columns: [{ column: there('geometry'), name: 'Where' }] }),
      `geometry of ${w.name} holds geometries, which a join does not add.`,
      'Add its coordinate columns instead.',
    ],
    [
      join({ columns: [...add, { column: there('operator'), name: 'Again' }] }),
      `operator of ${w.name} is added twice.`,
      'Add each column once.',
    ],
    [
      join({ columns: [{ column: there('operator'), name: ' ' }] }),
      'Name the column operator is added as.',
      'Type a name for it.',
    ],
    [
      join({ columns: [{ column: there('operator'), name: 'Oil' }] }),
      'There is already a column named Oil.',
      'Choose another name.',
    ],
    [
      join({
        columns: [
          { column: there('operator'), name: 'A b' },
          { column: there('remarks'), name: 'A-b' },
        ],
      }),
      'A-b would have the same column ID as another column it adds.',
      'Choose another name.',
    ],
    [
      join({ keys: [{ left: here('well_id'), right: there('operator') }] }),
      `${w.name} has more than one row with operator Forties Oil, so a row here could match several.`,
      `Choose key columns that name one row of ${w.name}, or filter it to one row per key first.`,
    ],
  ];
  for (const [s, message, fix] of cases) {
    expect(await refusal(engine, daily.id, s), message).toMatchObject({ message, fix });
    expect(await engine.previewStep(daily.id, s as StepInput), message).toMatchObject({
      ok: false,
      error: { message, fix },
    });
  }
  // Two keys: a well on one day. The copy holds NS-A02 on 15 January twice.
  const c = await engine.getSchema(copy.id);
  const two = {
    kind: 'join',
    datasetId: copy.id,
    keys: [
      { left: here('well_id'), right: c.columns.find((x) => x.name === 'well_id')?.id },
      { left: here('date'), right: c.columns.find((x) => x.name === 'date')?.id },
    ],
    columns: [{ column: c.columns.find((x) => x.name === 'Oil')?.id, name: 'Oil again' }],
  };
  expect(await refusal(engine, daily.id, two)).toMatchObject({
    message: `${c.name} has more than one row with well_id NS-A02, date 2026-01-15T06:00:00.000Z, so a row here could match several.`,
  });
});
