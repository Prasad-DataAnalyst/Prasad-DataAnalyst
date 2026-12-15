/**
 * Local times (SAD decision D-43) through the engine protocol on every engine: times kept without
 * their offset from UTC read as the local times of a zone, the times the clocks repeated told
 * apart by the order of each series, the column of instants that replaces them, what the audit log
 * and a recipe keep, the registry the engine lists, and every refusal.
 */
import { expect } from 'vitest';
import type { EngineClient } from '@tw/engine-api';
import type { CellValue, DatasetSummary, DateTimeCell, StepInput, StepResult } from '@tw/model';
import { defineConformance, newProject, runChecks } from './harness';

async function importText(engine: EngineClient, lines: string[], name = 'log.csv'): Promise<DatasetSummary> {
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
  return engine.awaitJob<DatasetSummary>(await engine.importFile({ kind: 'bytes', bytes, name }));
}

async function refusal(engine: EngineClient, datasetId: string, s: unknown): Promise<unknown> {
  return engine.applyStep(datasetId, s as StepInput, 'Logged in local time').then(
    async (h) =>
      engine.awaitJob(h).then(
        () => 'no refusal',
        (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
      ),
    (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
  );
}

async function apply(engine: EngineClient, datasetId: string, s: StepInput, reason = 'Logged in local time') {
  return engine.awaitJob<StepResult>(await engine.applyStep(datasetId, s, reason));
}

async function column(engine: EngineClient, datasetId: string, id: string, stage: 'working' | 'output' = 'working') {
  const w = await engine.getRows({ datasetId, stage, offset: 0, limit: 1000, columns: [id] });
  return w.rows.map((r) => r.cells[0] as CellValue);
}

const at = (iso: string): DateTimeCell => ({ datetime: `${iso}.000Z` });

/**
 * A pressure log kept in London time through the night the clocks went back (25 October 2026, at
 * 02:00 BST to 01:00 GMT): two wells, each logged in time order, their rows mixed.
 */
const LOG = [
  'Well,Time,Pressure',
  'W-1,2026-10-25 00:30:00,101',
  'W-2,2026-10-25 01:00:00,201',
  'W-1,2026-10-25 01:30:00,102',
  'W-2,2026-10-25 01:30:00,202',
  'W-1,2026-10-25 01:00:00,103',
  'W-1,2026-10-25 01:30:00,104',
  'W-2,2026-10-25 01:00:00,203',
  'W-1,2026-10-25 02:00:00,105',
  'W-2,,204',
];

defineConformance('local time: times logged through a change of the clocks, read as instants', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, LOG);
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
  expect(schema.columns.find((c) => c.name === 'Time')?.timezone).toMatchObject({
    value: 'naive-assumed-utc',
    method: 'no-zone',
  });

  // The registry: every zone of the release, its other names, and the offsets each keeps now.
  const zones = await engine.listTimeZones();
  expect(zones).toMatchObject({ version: '2026e', from: '1970-01-01T00:00:00Z', to: '2038-01-01T00:00:00Z' });
  expect(zones.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect([zones.zones.length, zones.links.length, zones.countries.length]).toEqual([312, 206, 247]);
  expect(zones.zones.find((z) => z.id === 'Europe/London')).toEqual({
    id: 'Europe/London',
    countries: ['GB', 'GG', 'IM', 'JE'],
    comment: '',
    offsets: [
      [0, false, 'GMT'],
      [3600, true, 'BST'],
    ],
  });
  expect(zones.zones.find((z) => z.id === 'Asia/Kathmandu')?.offsets).toEqual([[20700, false, '+0545']]);
  expect(zones.links).toContainEqual(['US/Central', 'America/Chicago']);
  expect(zones.countries).toContainEqual(['NP', 'Nepal']);

  // Each well read in its own time order: the second 01:00 and 01:30 of W-1 are the later instants.
  const step: StepInput = { kind: 'local_time', columnId: id('Time'), zone: 'Europe/London', by: [id('Well')] };
  const description =
    'Read Time as local times in Europe/London, from the time zone database 2026e, each series of Well in time order';
  const summary = {
    zone: 'Europe/London',
    zoneId: 'Europe/London',
    registryVersion: '2026e',
    read: 8,
    repeated: 6,
    later: 3,
    changes: 1,
  };
  const preview = await engine.previewStep(ds.id, step);
  expect(preview).toMatchObject({ ok: true, description, localTime: summary, resultingRows: 9 });
  expect(preview.sample.slice(0, 3)).toEqual([
    { rowId: 0, before: at('2026-10-25T00:30:00'), after: at('2026-10-24T23:30:00') },
    { rowId: 1, before: at('2026-10-25T01:00:00'), after: at('2026-10-25T00:00:00') },
    { rowId: 2, before: at('2026-10-25T01:30:00'), after: at('2026-10-25T00:30:00') },
  ]);
  // The note that the times name no zone is resolved once they are read as instants.
  const notes = async () =>
    (await runChecks(engine, ds.id))
      .filter((i) => i.ruleId === 'TW-TIME-004')
      .map((i) => ({ columns: i.columns, status: i.status, fixed: i.counts.fixed }));
  expect(await notes()).toEqual([{ columns: [id('Time')], status: 'open', fixed: 0 }]);
  const result = await apply(engine, ds.id, step);
  expect(result).toMatchObject({ description, localTime: summary, outputRows: 9 });
  expect(await notes()).toEqual([{ columns: [id('Time')], status: 'resolved', fixed: 1 }]);

  // The column of instants replaces the times, in their place and under their name.
  const working = await engine.getSchema(ds.id);
  expect(working.columns.map((c) => c.id)).toEqual([id('Well'), `${id('Time')}~utc`, id('Pressure')]);
  expect(working.columns[1]).toMatchObject({
    name: 'Time',
    type: { value: 'datetime' },
    timezone: {
      value: 'utc',
      confidence: 'high',
      assumed: false,
      source: 'user',
      method: 'local-time',
      evidence: `Read as local times in Europe/London by step ${result.step.id}.`,
    },
    derivedFrom: { column: id('Time'), step: result.step.id },
  });
  expect(await column(engine, ds.id, `${id('Time')}~utc`)).toEqual([
    at('2026-10-24T23:30:00'),
    at('2026-10-25T00:00:00'),
    at('2026-10-25T00:30:00'),
    at('2026-10-25T00:30:00'),
    at('2026-10-25T01:00:00'),
    at('2026-10-25T01:30:00'),
    at('2026-10-25T01:00:00'),
    at('2026-10-25T02:00:00'),
    null,
  ]);

  // The audit log keeps what was found and the registry that was read.
  const [entry] = (await engine.listAudit({ action: ['step.apply'], order: 'desc', limit: 1 })).items;
  expect(entry?.target).toEqual({ datasetId: ds.id, stepId: result.step.id, columnId: id('Time') });
  expect(entry?.payload).toEqual({
    description,
    localTime: summary,
    zoneRegistry: { version: '2026e', sha256: zones.sha256 },
  });

  // Filters read the instants; a second reading of the same times is refused.
  await apply(engine, ds.id, {
    kind: 'filter',
    predicate: { column: `${id('Time')}~utc`, op: 'ge', value: at('2026-10-25T01:00:00') },
  });
  expect(await column(engine, ds.id, id('Pressure'), 'output')).toEqual([103, 104, 203, 105]);
  expect(
    await refusal(engine, ds.id, { ...step, columnId: `${id('Time')}~utc`, zone: 'Europe/Dublin', by: [] }),
  ).toEqual({
    code: 'INVALID_INPUT',
    message: `Time has already been read as local times by step ${result.step.id}.`,
    fix: 'Remove that step first to read the times in another zone.',
  });
  // Removing the reading a filter reads is refused.
  await expect(engine.removeStep(ds.id, result.step.id, 'Not needed')).rejects.toMatchObject({
    code: 'INVALID_INPUT',
  });

  // A recipe keeps the step by column names, and reads the next log the same way.
  const saved = await engine.saveRecipe({ datasetId: ds.id, name: 'Night log', export: null });
  expect(saved.recipe.steps[0]).toEqual(step);
  expect(saved.recipe.columns).toEqual([
    { key: id('Time'), name: 'Time', type: 'datetime', unit: null },
    { key: id('Well'), name: 'Well', type: 'string', unit: null },
  ]);
  const next = await importText(engine, LOG, 'next.csv');
  const file = { kind: 'bytes' as const, bytes: saved.bytes, name: saved.fileName };
  expect((await engine.planRecipe(next.id, file)).fits).toBe(true);
  await engine.awaitJob(await engine.applyRecipe(next.id, file, 'The next night'));
  const nextSchema = await engine.getSchema(next.id);
  const nextTime = nextSchema.columns.find((c) => c.name === 'Time')?.id ?? '';
  expect(await column(engine, next.id, nextTime)).toEqual(await column(engine, ds.id, `${id('Time')}~utc`));

  // A plan names the times the reading would refuse, before anything is applied.
  const spring = await importText(
    engine,
    ['Well,Time,Pressure', 'W-1,2026-03-29 00:30:00,101', 'W-1,2026-03-29 01:30:00,102'],
    'spring.csv',
  );
  const plan = await engine.planRecipe(spring.id, file);
  expect(plan).toMatchObject({
    fits: false,
    problems: [
      'Step 1 cannot be applied: Time holds times that never happened in Europe/London, whose clocks jumped forward over them: 1 in all, the first 2026-03-29 01:30:00 on row 2.',
    ],
  });
  await expect(
    engine.applyRecipe(spring.id, file, 'The spring night').then(async (h) => engine.awaitJob(h)),
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  expect((await engine.getProject()).datasets.find((d) => d.id === spring.id)?.steps).toEqual([]);
});

defineConformance('local time: one series, a log newest first, fixed offsets and other names', async (engine) => {
  await newProject(engine);
  // Newest first, as historians often export: read from the last row.
  const ds = await importText(engine, [
    'Time,Rate',
    '2026-10-25 02:15:00,5',
    '2026-10-25 01:45:00,4',
    '2026-10-25 01:15:00,3',
    '2026-10-25 01:45:00,2',
    '2026-10-25 01:15:00,1',
  ]);
  const time = (await engine.getSchema(ds.id)).columns[0]?.id ?? '';
  const one: StepInput = { kind: 'local_time', columnId: time, zone: 'Europe/Jersey', by: [] };
  const preview = await engine.previewStep(ds.id, one);
  expect(preview).toMatchObject({
    ok: true,
    description: 'Read Time as local times in Europe/Jersey (Europe/London), from the time zone database 2026e',
    localTime: { zone: 'Europe/Jersey', zoneId: 'Europe/London', read: 5, repeated: 4, later: 2, changes: 1 },
  });
  expect(preview.sample.map((s) => s.after)).toEqual([
    at('2026-10-25T02:15:00'),
    at('2026-10-25T01:45:00'),
    at('2026-10-25T01:15:00'),
    at('2026-10-25T00:45:00'),
    at('2026-10-25T00:15:00'),
  ]);
  // A fixed offset reads every time the same way, with nothing repeated.
  const fixed = await engine.previewStep(ds.id, { ...one, zone: 'UTC+05:45' });
  expect(fixed).toMatchObject({
    ok: true,
    description: 'Read Time as times at UTC+05:45',
    localTime: { zone: 'UTC+05:45', zoneId: 'UTC+05:45', read: 5, repeated: 0, later: 0, changes: 0 },
  });
  expect(fixed.sample[0]?.after).toEqual(at('2026-10-24T20:30:00'));
  const result = await apply(engine, ds.id, { ...one, zone: 'UTC-03:30' });
  expect(result.localTime).toMatchObject({ zone: 'UTC-03:30', read: 5 });
  expect(await column(engine, ds.id, `${time}~utc`)).toEqual([
    at('2026-10-25T05:45:00'),
    at('2026-10-25T05:15:00'),
    at('2026-10-25T04:45:00'),
    at('2026-10-25T05:15:00'),
    at('2026-10-25T04:45:00'),
  ]);
});

defineConformance('local time: every refusal, with its reason and fix', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, LOG);
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
  const step = (patch: Record<string, unknown>) => ({
    kind: 'local_time',
    columnId: id('Time'),
    zone: 'Europe/London',
    by: [],
    ...patch,
  });
  const zoneFix = 'Choose a listed time zone, or a fixed offset from UTC such as UTC+05:30.';
  const cases: [unknown, string, string, string?][] = [
    [step({ columnId: 'c99' }), 'There is no column c99 at this step.', 'Choose a listed column.', 'NOT_FOUND'],
    [
      step({ columnId: id('Pressure') }),
      'Pressure holds integer values; only date-time columns can be read as local times.',
      'Choose a date-time column, or change the column type first.',
    ],
    [step({ zone: 'Europe/Londres' }), 'There is no time zone Europe/Londres.', zoneFix],
    [step({ zone: 'europe/london' }), 'There is no time zone europe/london.', zoneFix],
    [step({ zone: 'GMT' }), 'There is no time zone GMT.', zoneFix],
    [step({ zone: 'UTC+5:30' }), 'There is no time zone UTC+5:30.', zoneFix],
    [step({ zone: 'UTC+14:15' }), 'There is no time zone UTC+14:15.', zoneFix],
    [step({ zone: 'UTC-00:00' }), 'There is no time zone UTC-00:00.', zoneFix],
    [step({ zone: 'UTC+05:20' }), 'There is no time zone UTC+05:20.', zoneFix],
    [step({ zone: 7 }), 'There is no time zone 7.', zoneFix],
    [
      step({ by: 'Well' }),
      'The series columns are not a list of column IDs.',
      'Give the columns that tell series apart, or none.',
    ],
    [step({ by: ['c99'] }), 'There is no column c99 at this step.', 'Choose a listed column.', 'NOT_FOUND'],
    [
      step({ by: [id('Time')] }),
      'Time is the time column, so it cannot also tell series apart.',
      'Choose other series columns.',
    ],
    [
      step({ by: [id('Well'), id('Well')] }),
      'Well is named twice as a series column.',
      'Name each series column once.',
    ],
  ];
  for (const [s, message, fix, code = 'INVALID_INPUT'] of cases) {
    expect(await refusal(engine, ds.id, s), message).toEqual({ code, message, fix });
    expect(await engine.previewStep(ds.id, s as StepInput), message).toMatchObject({
      ok: false,
      error: { code, message, fix },
    });
  }

  // Times the clocks skipped (29 March 2026, 01:00 to 01:59 in London), and times before 1970.
  const spring = await importText(engine, [
    'Time,Rate',
    '2026-03-29 00:30:00,1',
    '2026-03-29 01:00:00,2',
    '2026-03-29 01:59:59,3',
    '2026-03-29 02:00:00,4',
  ]);
  const springTime = (await engine.getSchema(spring.id)).columns[0]?.id ?? '';
  expect(await refusal(engine, spring.id, step({ columnId: springTime }))).toEqual({
    code: 'INVALID_INPUT',
    message:
      'Time holds times that never happened in Europe/London, whose clocks jumped forward over them: 2 in all, the first 2026-03-29 01:00:00 on row 2.',
    fix: 'Choose the zone the times were kept in, or a fixed offset such as UTC+01:00 if the clocks were never changed; or exclude those rows.',
  });
  // Excluded, the rows are not read.
  await engine.decide({ kind: 'exclude_rows', datasetId: spring.id, rows: [1, 2], reason: 'Clock not yet changed' });
  expect(await refusal(engine, spring.id, step({ columnId: springTime }))).toBe('no refusal');

  // Chicago keeps UTC-06:00 in winter and UTC-05:00 in summer: a local time is read only if it is
  // in the registry's years at both.
  const old = await importText(engine, ['Time,Rate', '1969-12-31 18:59:59,1', '1969-12-31 19:00:00,2']);
  const oldTime = (await engine.getSchema(old.id)).columns[0]?.id ?? '';
  expect(await refusal(engine, old.id, step({ columnId: oldTime, zone: 'America/Chicago' }))).toEqual({
    code: 'INVALID_INPUT',
    message:
      'Time holds times outside the years the time-zone registry holds for America/Chicago, 1970 to 2037 in UTC: 1 in all, the first 1969-12-31 18:59:59 on row 1.',
    fix: 'Choose a fixed offset such as UTC+01:00, which holds for any year, or exclude those rows.',
  });
  expect((await engine.previewStep(old.id, step({ columnId: oldTime, zone: 'UTC-06:00' }) as StepInput)).ok).toBe(true);

  // Times the user said were UTC.
  const set = await importText(engine, ['Time,Rate', '2026-10-25 01:30:00,1']);
  const setTime = (await engine.getSchema(set.id)).columns[0]?.id ?? '';
  const [override] = await engine.decide({
    kind: 'override_detection',
    datasetId: set.id,
    columnId: setTime,
    property: 'timezone',
    value: 'utc',
    reason: 'Logger runs on UTC',
  });
  expect(await refusal(engine, set.id, step({ columnId: setTime }))).toEqual({
    code: 'INVALID_INPUT',
    message: `The time zone of Time was set to utc in audit entry ${override?.seq}, so its times are already instants.`,
    fix: 'Set its time zone back to naive-assumed-utc first, then read its times as local times.',
  });

  // Times that already carry their offset, or a column that mixes both kinds.
  const zoned = await importText(engine, ['Time,Rate', '2026-10-25T01:30:00Z,1', '2026-10-25T01:30:00+01:00,2']);
  const zonedTime = (await engine.getSchema(zoned.id)).columns[0]?.id ?? '';
  expect(await refusal(engine, zoned.id, step({ columnId: zonedTime }))).toEqual({
    code: 'INVALID_INPUT',
    message: 'The times in Time carry their offset from UTC, so they are already instants.',
    fix: 'Choose a column whose times name no time zone.',
  });
  const mixed = await importText(engine, ['Time,Rate', '2026-10-25T01:30:00Z,1', '2026-10-25 01:30:00,2']);
  const mixedSchema = await engine.getSchema(mixed.id);
  expect(mixedSchema.columns[0]?.timezone).toMatchObject({ value: 'naive-assumed-utc', method: 'mixed-zones' });
  expect(await refusal(engine, mixed.id, step({ columnId: mixedSchema.columns[0]?.id }))).toEqual({
    code: 'INVALID_INPUT',
    message:
      'Some times in Time carry their offset from UTC and some do not, so they cannot all be read as local times.',
    fix: 'Correct the source so that its times all carry their offset or all name no zone, then import it again.',
  });
});
