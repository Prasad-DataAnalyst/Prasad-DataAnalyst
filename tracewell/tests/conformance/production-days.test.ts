/**
 * Production days (SAD decision D-44) through the engine protocol on every engine: a resample by
 * the day or longer whose days start at an hour of the local day in a time zone, such as the 06:00
 * production day, named by the date each starts on; the months made of those days; what the audit
 * log keeps; times an edit puts outside the registry; and every refusal.
 */
import { expect } from 'vitest';
import type { EngineClient } from '@tw/engine-api';
import type { AuditEntry, CellValue, DatasetSummary, StepInput, StepResult } from '@tw/model';
import { defineConformance, newProject } from './harness';

async function importText(engine: EngineClient, lines: string[], name = 'meters.csv'): Promise<DatasetSummary> {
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
 * Two gas meters read in UTC through the night London's clocks went back (25 October 2026, at
 * 01:00Z from 02:00 BST to 01:00 GMT): the production day from 06:00 that starts on 24 October
 * runs from 05:00Z to 06:00Z the next morning, 25 hours.
 */
const METERS = [
  'Meter,Time,Gas',
  'M-1,2026-10-24T04:59:59Z,1',
  'M-1,2026-10-24T05:00:00Z,2',
  'M-2,2026-10-24T05:30:00Z,20',
  'M-1,2026-10-25T00:30:00Z,4',
  'M-1,2026-10-25T01:30:00Z,8',
  'M-1,2026-10-25T05:59:00Z,16',
  'M-2,2026-10-25T05:59:00Z,40',
  'M-1,2026-10-25T06:00:00Z,32',
  'M-1,2026-10-27T07:00:00Z,64',
  'M-1,2026-11-01T05:30:00Z,128',
];

const date = (d: string) => ({ date: d });

defineConformance('production days: days from an hour of the local day in a time zone', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, METERS);
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
  const [meter, time, gas] = [id('Meter'), id('Time'), id('Gas')];
  const daily = (more: Record<string, unknown> = {}): StepInput =>
    ({
      kind: 'resample',
      time,
      interval: 'day',
      ...more,
      by: [meter],
      aggregations: [{ column: gas, method: 'sum' }],
      gaps: 'mark',
    }) as StepInput;

  // In UTC from midnight, as before: the calendar dates of the instants.
  const plain = await engine.awaitJob<StepResult>(await engine.applyStep(ds.id, daily(), 'Daily report'));
  expect(await output(engine, ds.id)).toEqual([
    ['M-1', date('2026-10-24'), 3, 2, false],
    ['M-1', date('2026-10-25'), 60, 4, false],
    ['M-1', date('2026-10-26'), null, 0, true],
    ['M-1', date('2026-10-27'), 64, 1, false],
    ['M-1', date('2026-10-28'), null, 0, true],
    ['M-1', date('2026-10-29'), null, 0, true],
    ['M-1', date('2026-10-30'), null, 0, true],
    ['M-1', date('2026-10-31'), null, 0, true],
    ['M-1', date('2026-11-01'), 128, 1, false],
    ['M-2', date('2026-10-24'), 20, 1, false],
    ['M-2', date('2026-10-25'), 40, 1, false],
  ]);
  await engine.removeStep(ds.id, plain.step.id, 'Production days instead');

  // Production days from 06:00 in London: the day from 24 October has 25 hours.
  const production = daily({ zone: 'Europe/London', dayStart: 6 });
  const preview = await engine.previewStep(ds.id, production);
  expect(preview).toMatchObject({
    ok: true,
    description: 'Resample by day per Meter: Gas (sum); empty days marked; days start at 06:00 in Europe/London',
    descriptionText: {
      template: '{0}; {1}',
      values: [
        {
          template: 'Resample by {0} per {1}: {2}; empty {3} marked',
          values: [{ template: 'day', values: [] }, 'Meter', expect.anything(), { template: 'days', values: [] }],
        },
        { template: 'days start at {0} in {1}', values: ['06:00', 'Europe/London'] },
      ],
    },
    resultingRows: 10,
  });
  const applied = await engine.awaitJob<StepResult>(await engine.applyStep(ds.id, production, 'Daily report'));
  expect(await output(engine, ds.id)).toEqual([
    ['M-1', date('2026-10-23'), 1, 1, false],
    ['M-1', date('2026-10-24'), 30, 4, false],
    ['M-1', date('2026-10-25'), 32, 1, false],
    ['M-1', date('2026-10-26'), null, 0, true],
    ['M-1', date('2026-10-27'), 64, 1, false],
    ['M-1', date('2026-10-28'), null, 0, true],
    ['M-1', date('2026-10-29'), null, 0, true],
    ['M-1', date('2026-10-30'), null, 0, true],
    ['M-1', date('2026-10-31'), 128, 1, false],
    ['M-2', date('2026-10-24'), 60, 2, false],
  ]);
  // The entry keeps the step as given, and the time-zone registry it counted the days by.
  const entry = (await engine.listAudit({ action: ['step.apply'], order: 'desc', limit: 1 })).items[0] as AuditEntry;
  expect(entry.new).toEqual(production);
  expect(entry.payload).toEqual({
    description: 'Resample by day per Meter: Gas (sum); empty days marked; days start at 06:00 in Europe/London',
    zoneRegistry: { version: '2026e', sha256: (await engine.listTimeZones()).sha256 },
  });

  // A time an edit puts outside the years the registry holds is left out, as a time that is not there.
  await engine.decide({
    kind: 'edit_cell',
    datasetId: ds.id,
    rowId: 9,
    columnId: time,
    value: { text: '1969-12-31T23:00:00Z' },
    reason: 'Meter record',
  });
  expect(
    (await output(engine, ds.id)).filter((r) => r[0] === 'M-1').map((r) => (r[1] as { date: string }).date),
  ).toEqual(['2026-10-23', '2026-10-24', '2026-10-25', '2026-10-26', '2026-10-27']);
  await engine.removeStep(ds.id, applied.step.id, 'Months next');

  // Refused now that a time is outside them; at a fixed offset, any year will do.
  expect(await refusal(engine, ds.id, production)).toEqual({
    code: 'INVALID_INPUT',
    message:
      'Time holds times outside the years the time-zone registry holds for Europe/London, 1970 to 2037 in UTC: 1 in all, the first 1969-12-31 23:00:00 UTC on row 10.',
    fix: 'Choose a fixed offset such as UTC+01:00, which holds for any year, or exclude those rows.',
  });
  const fixed = await engine.previewStep(ds.id, daily({ zone: 'UTC+01:00', dayStart: 6 }));
  expect(fixed).toMatchObject({ ok: true });
  await engine.decide({
    kind: 'edit_cell',
    datasetId: ds.id,
    rowId: 9,
    columnId: time,
    value: { text: '2026-11-01T05:30:00Z' },
    reason: 'Meter record',
  });

  // Months of production days: 05:30 GMT on 1 November is still the production day of 31 October.
  const monthly = { ...(production as Extract<StepInput, { kind: 'resample' }>), interval: 'month' as const };
  expect(await engine.previewStep(ds.id, monthly)).toMatchObject({
    ok: true,
    description: 'Resample by month per Meter: Gas (sum); empty months marked; days start at 06:00 in Europe/London',
  });
  const months = await engine.awaitJob<StepResult>(await engine.applyStep(ds.id, monthly, 'Monthly report'));
  expect(await output(engine, ds.id)).toEqual([
    ['M-1', date('2026-10-01'), 255, 8, false],
    ['M-2', date('2026-10-01'), 60, 2, false],
  ]);
  await engine.removeStep(ds.id, months.step.id, 'Other days');

  // Another name of a zone, a day start in UTC, and a zone from midnight.
  const descriptions: [Record<string, unknown>, string][] = [
    [{ zone: 'Europe/Jersey', dayStart: 5 }, 'days start at 05:00 in Europe/Jersey (Europe/London)'],
    [{ dayStart: 6 }, 'days start at 06:00 UTC'],
    [{ zone: 'America/Chicago' }, 'days start at 00:00 in America/Chicago'],
    [{ zone: 'UTC+05:30', dayStart: 0 }, 'days start at 00:00 in UTC+05:30'],
  ];
  for (const [more, days] of descriptions) {
    expect(await engine.previewStep(ds.id, daily(more)), days).toMatchObject({
      ok: true,
      description: `Resample by day per Meter: Gas (sum); empty days marked; ${days}`,
    });
  }
  // The gas day from 09:00 Central time: 14:00Z while Chicago keeps daylight saving time.
  await engine.awaitJob<StepResult>(
    await engine.applyStep(ds.id, daily({ zone: 'America/Chicago', dayStart: 9 }), 'Gas days'),
  );
  expect((await output(engine, ds.id)).map((r) => [r[0], (r[1] as { date: string }).date, r[2]])).toEqual([
    ['M-1', '2026-10-23', 3],
    ['M-1', '2026-10-24', 60],
    ['M-1', '2026-10-25', null],
    ['M-1', '2026-10-26', 64],
    ['M-1', '2026-10-27', null],
    ['M-1', '2026-10-28', null],
    ['M-1', '2026-10-29', null],
    ['M-1', '2026-10-30', null],
    ['M-1', '2026-10-31', 128],
    ['M-2', '2026-10-23', 20],
    ['M-2', '2026-10-24', 40],
  ]);
});

defineConformance('production days: every refusal', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, METERS);
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
  const base = {
    kind: 'resample',
    time: id('Time'),
    interval: 'day',
    zone: 'Europe/London',
    dayStart: 6,
    by: [id('Meter')],
    aggregations: [{ column: id('Gas'), method: 'sum' }],
    gaps: 'mark',
  };
  const choose = 'Choose a listed time zone, or a fixed offset from UTC such as UTC+05:30.';
  const hour = 'Choose the hour at which each day starts.';
  const cases: [unknown, string, string][] = [
    [
      { ...base, interval: 'hour' },
      'An hourly resample counts its hours in UTC, so it takes no time zone or day start.',
      'Leave out the time zone and the day start, or choose a day or a longer interval.',
    ],
    [
      { ...base, interval: 'hour', zone: undefined },
      'An hourly resample counts its hours in UTC, so it takes no time zone or day start.',
      'Leave out the time zone and the day start, or choose a day or a longer interval.',
    ],
    [{ ...base, zone: 'Europe/Londres' }, 'There is no time zone Europe/Londres.', choose],
    [{ ...base, zone: 'UTC+5:30' }, 'There is no time zone UTC+5:30.', choose],
    [{ ...base, zone: 5 }, 'There is no time zone 5.', choose],
    [{ ...base, zone: null }, 'There is no time zone null.', choose],
    [{ ...base, dayStart: 24 }, 'The day start 24 is not a whole hour from 0 to 23.', hour],
    [{ ...base, dayStart: -1 }, 'The day start -1 is not a whole hour from 0 to 23.', hour],
    [{ ...base, dayStart: 6.5 }, 'The day start 6.5 is not a whole hour from 0 to 23.', hour],
    [{ ...base, dayStart: '6' }, 'The day start "6" is not a whole hour from 0 to 23.', hour],
    [{ ...base, dayStart: null }, 'The day start null is not a whole hour from 0 to 23.', hour],
  ];
  for (const [s, message, fix] of cases) {
    expect(await refusal(engine, ds.id, s), message).toEqual({ code: 'INVALID_INPUT', message, fix });
    expect(await engine.previewStep(ds.id, s as StepInput), message).toMatchObject({
      ok: false,
      error: { message, fix },
    });
  }
  // Dates have no time of day, so their days need no zone or start.
  const days = await importText(engine, ['Day,Gas', '2026-10-24,5', '2026-10-25,6'], 'days.csv');
  const daySchema = await engine.getSchema(days.id);
  const dayId = (name: string) => daySchema.columns.find((c) => c.name === name)?.id ?? '';
  expect(
    await refusal(engine, days.id, {
      ...base,
      time: dayId('Day'),
      by: [],
      aggregations: [{ column: dayId('Gas'), method: 'sum' }],
    }),
  ).toEqual({
    code: 'INVALID_INPUT',
    message: 'Day holds dates without a time of day, so its days need no time zone or day start.',
    fix: 'Leave out the time zone and the day start, or choose a date-time column.',
  });
  // Times outside the registry's years are refused at once, with how many and the first.
  const old = await importText(
    engine,
    ['Meter,Time,Gas', 'M-1,1969-12-31T23:00:00Z,1', 'M-1,1969-12-31T23:30:00Z,2'],
    'old.csv',
  );
  const oldSchema = await engine.getSchema(old.id);
  const oldId = (name: string) => oldSchema.columns.find((c) => c.name === name)?.id ?? '';
  expect(
    await refusal(engine, old.id, {
      ...base,
      time: oldId('Time'),
      by: [],
      aggregations: [{ column: oldId('Gas'), method: 'sum' }],
    }),
  ).toMatchObject({
    message:
      'Time holds times outside the years the time-zone registry holds for Europe/London, 1970 to 2037 in UTC: 2 in all, the first 1969-12-31 23:00:00 UTC on row 1.',
  });
});
