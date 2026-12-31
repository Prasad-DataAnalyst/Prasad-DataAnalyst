/**
 * The boil-off of LNG (SAD decision D-56) through the engine protocol on every engine: the noon
 * reports of two voyages against a charter party's guarantee, passages with time off hire, a storage
 * tank by mass, the rows that lack a value and why, the columns and their units, what the audit log, a
 * recipe and a saved project keep, and every refusal. The expected values were worked out apart from
 * the engines, in exact fractions from the rules as the charter party writes them.
 */
import { expect } from 'vitest';
import type { EngineClient } from '@tw/engine-api';
import { fixtureBytes } from '@tw/fixtures';
import type {
  CellValue,
  DatasetSummary,
  Decision,
  JobHandle,
  SavedRecipe,
  SaveResult,
  StepInput,
  StepResult,
} from '@tw/model';
import {
  BOIL_OFF_ODDITIES,
  NOON_REPORTS,
  PASSAGES,
  TANK_BY_MASS,
  noonLogStep,
  noonReportStep,
  passageStep,
  refusedBoilOffSteps,
  statedHoursStep,
  tankStep,
  type BoilOffStep,
} from './boil-off-cases';
import { idOf } from './gas-cases';
import { defineConformance, newProject } from './harness';

type Refusal = { code: string; message: string; fix: string };

async function importText(engine: EngineClient, lines: string[], name: string): Promise<DatasetSummary> {
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
  return engine.awaitJob<DatasetSummary>(await engine.importFile({ kind: 'bytes', bytes, name }));
}

/** What a refused call says, whether it refuses at once or in its job. */
async function refusal(call: Promise<unknown>, engine: EngineClient): Promise<Refusal | 'no refusal'> {
  try {
    const answer = await call;
    if (typeof answer === 'object' && answer !== null && 'jobId' in answer) await engine.awaitJob(answer as JobHandle);
    return 'no refusal';
  } catch (e) {
    const { code, message, fix } = e as Refusal;
    return { code, message, fix };
  }
}

async function apply(engine: EngineClient, datasetId: string, s: StepInput, reason = 'For the charter account') {
  return engine.awaitJob<StepResult>(await engine.applyStep(datasetId, s, reason));
}

/** The values of the columns of the given names, a list for each. */
async function values(
  engine: EngineClient,
  datasetId: string,
  names: string[],
  stage: 'working' | 'output' = 'working',
): Promise<Record<string, CellValue[]>> {
  const schema = await engine.getSchema(datasetId);
  const columns = names.map((n) => idOf(schema, n));
  const w = await engine.getRows({ datasetId, stage, offset: 0, limit: 1000, columns });
  return Object.fromEntries(names.map((n, i) => [n, w.rows.map((r) => r.cells[i] as CellValue)]));
}

const decide = (engine: EngineClient, d: Decision) => engine.decide(d);
/** Numbers to a number of digits, and an empty cell as a dot. */
const fixed = (of: CellValue[] | undefined, digits: number) =>
  of?.map((v) => (typeof v === 'number' ? v.toFixed(digits) : v === null ? '.' : v)).join(' ');
const near = (x: number, digits = 9) => expect.closeTo(x, digits) as number;

defineConformance('boil-off: noon reports of two voyages against the guarantee of a charter party', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, NOON_REPORTS, 'noon.csv');
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => idOf(schema, name);
  const step = noonReportStep(schema);
  const description =
    'Calculate Boil-off, Days, Per day, Rate, Allowed, Excess, Total, Total days, Mean per day, Mean rate, Total allowed, Total excess, Last from the readings of On board at the times in Reported: each series of Voyage in time order; plus what was put in, in Loaded; less what was taken out, in Discharged; the rate as a share of Capacity; against the guaranteed boil-off in Guaranteed; the time in Off-hire not counted';
  const summary = {
    unit: 'm3',
    clock: 'instants',
    rows: 13,
    calculated: 8,
    series: 2,
    total: { boilOff: 1980, days: near(10.208333333) },
    gaps: [
      { reason: 'missing', rows: 2, first: { row: 7, column: 'On board' } },
      { reason: 'impossible', rows: 1, first: { row: 11, column: 'Discharged', value: -160 } },
    ],
    // From the reading after which something was taken out that cannot be.
    noTotals: 1,
    rises: { rows: 1, first: { row: 9, boilOff: -20 } },
    highest: { row: 10, perDay: 340, rate: near(0.245932173) },
    statedTime: null,
    guarantee: {
      rows: 8,
      above: 5,
      guaranteed: near(1961.41478125, 7),
      excess: near(-33.91478125, 7),
      most: { row: 10, excess: near(167.188125) },
    },
  };
  const preview = await engine.previewStep(ds.id, step);
  expect(preview).toMatchObject({ ok: true, description, resultingRows: 13 });
  expect(preview.boilOff).toEqual(summary);
  // The first column it reads, and the first it adds.
  expect(preview.sample.slice(0, 4)).toEqual([
    { rowId: 0, before: 136000, after: null },
    { rowId: 1, before: 135800, after: 200 },
    { rowId: 2, before: 135590, after: 210 },
    { rowId: 3, before: 2950, after: 150 },
  ]);
  const result = await apply(engine, ds.id, step);
  expect(result).toMatchObject({ description, outputRows: 13, step: { ...step, id: 's1' } });
  expect(result.boilOff).toEqual(summary);

  // The columns follow the last one it reads, in the order the step lists them, each in its unit.
  const after = await engine.getSchema(ds.id);
  expect(after.columns.slice(9).map((c) => [c.name, c.type.value, c.unit.value, c.quantity])).toEqual([
    ['Boil-off', 'number', 'm3', 'volume'],
    ['Days', 'number', 'd', 'time'],
    ['Per day', 'number', 'm3/d', 'volume_rate'],
    ['Rate', 'number', '%/d', 'fraction_rate'],
    ['Allowed', 'number', 'm3', 'volume'],
    ['Excess', 'number', 'm3', 'volume'],
    ['Total', 'number', 'm3', 'volume'],
    ['Total days', 'number', 'd', 'time'],
    ['Mean per day', 'number', 'm3/d', 'volume_rate'],
    ['Mean rate', 'number', '%/d', 'fraction_rate'],
    ['Total allowed', 'number', 'm3', 'volume'],
    ['Total excess', 'number', 'm3', 'volume'],
    ['Last', 'boolean', null, null],
  ]);
  expect(after.columns.find((c) => c.name === 'Per day')).toMatchObject({
    id: `${id('On board')}~boil_Per_day`,
    type: { source: 'user' },
    role: { value: 'measure' },
    derivedFrom: { column: id('On board'), step: 's1' },
  });

  const names = step.columns.map((c) => c.name);
  const found = await values(engine, ds.id, names);
  const written = (name: string, digits: number) => fixed(found[name], digits);
  // 0.15 % of the capacity a day is 207.37425 m³, of which three quarters count on the day partly off hire.
  expect(written('Boil-off', 0)).toBe('. 200 210 150 420 270 410 . . -20 340 . .');
  expect(written('Days', 6)).toBe(
    '. 0.958333 1.000000 1.000000 2.000000 1.250000 2.000000 . . 1.000000 1.000000 1.000000 .',
  );
  expect(written('Per day', 4)).toBe(
    '. 208.6957 210.0000 150.0000 210.0000 216.0000 205.0000 . . -20.0000 340.0000 . .',
  );
  expect(written('Rate', 6)).toBe('. 0.150956 0.151899 0.108499 0.151899 0.156239 0.148283 . . -0.014467 0.245932 . .');
  expect(written('Allowed', 4)).toBe(
    '. 198.7337 155.5307 172.8119 414.7485 259.2178 414.7485 . . 172.8119 172.8119 172.8119 .',
  );
  expect(written('Excess', 4)).toBe('. 1.2663 1.9693 -22.8119 5.2515 10.7822 -4.7485 . . -192.8119 167.1881 . .');
  expect(written('Total', 0)).toBe('. 200 410 150 830 1100 1510 . . 130 470 . .');
  expect(written('Total days', 6)).toBe(
    '. 0.958333 1.958333 1.000000 3.958333 5.208333 7.208333 . . 2.000000 3.000000 4.000000 .',
  );
  expect(written('Mean per day', 4)).toBe(
    '. 208.6957 209.3617 150.0000 209.6842 211.2000 209.4798 . . 65.0000 156.6667 . .',
  );
  expect(written('Mean rate', 6)).toBe(
    '. 0.150956 0.151438 0.108499 0.151671 0.152767 0.151523 . . 0.047016 0.113322 . .',
  );
  expect(written('Total allowed', 6)).toBe(
    '. 198.733656 354.264344 172.811875 769.012844 1028.230656 1442.979156 . . 345.623750 518.435625 691.247500 .',
  );
  expect(written('Total excess', 6)).toBe(
    '. 1.266344 3.235656 -22.811875 8.487156 19.269344 14.520844 . . -215.623750 -48.435625 . .',
  );
  expect(found['Last']?.map((v, r) => (v === true ? r : null)).filter((r) => r !== null)).toEqual([6, 11]);

  // The log keeps what the step made of the rows; the step was worked out from no set of data.
  const { items } = await engine.listAudit({ action: ['step.apply'] });
  expect(items[0]).toMatchObject({ target: { datasetId: ds.id, stepId: 's1' }, new: step });
  expect(items[0]?.payload).toEqual({ description, boilOff: summary });

  // The hours that the reports state are short where the report of 4 March is missing.
  const byHours = await apply(engine, ds.id, statedHoursStep(schema));
  expect(byHours.description).toBe(
    'Calculate Stated days, Share of the first, Over 200 m3 a day from the readings of On board at the times in Reported: each series of Voyage in time order; the time as Since last states it; plus what was put in, in Loaded; less what was taken out, in Discharged; the rate as a share of the first reading of each series; against a guaranteed 200 m3 per day; the time in Off-hire not counted',
  );
  expect(byHours.boilOff).toMatchObject({
    clock: 'stated',
    calculated: 8,
    total: { boilOff: 1980, days: near(9.208333333) },
    highest: { row: 4, perDay: 420 },
    statedTime: { row: 4, stated: 1, between: 2 },
    guarantee: { rows: 8, above: 6, guaranteed: near(1791.666666667, 7), excess: near(135.833333333, 7) },
  });
  const stated = await values(engine, ds.id, ['Stated days', 'Share of the first', 'Over 200 m3 a day']);
  expect(fixed(stated['Stated days'], 6)).toBe(
    '. 0.958333 1.000000 1.000000 1.000000 1.250000 2.000000 . . 1.000000 1.000000 1.000000 .',
  );
  expect(fixed(stated['Share of the first'], 6)).toBe(
    '. 0.153453 0.154412 4.838710 0.308824 0.158824 0.150735 . . -0.645161 10.967742 . .',
  );
  expect(fixed(stated['Over 200 m3 a day'], 4)).toBe(
    '. 8.3333 15.8333 -50.0000 235.8333 255.8333 265.8333 . . -270.0000 -130.0000 . .',
  );
  await engine.removeStep(ds.id, 's2', 'The times of the reports count');

  // With the swapped digits put right no quantity rises, and the rows after it are calculated again.
  const edit = (rowId: number, name: string, text: string): Decision => ({
    kind: 'edit_cell',
    datasetId: ds.id,
    rowId,
    columnId: id(name),
    value: { text },
    reason: 'Read from the ship’s log',
  });
  await decide(engine, edit(9, 'On board', '2790'));
  await decide(engine, edit(11, 'Discharged', ''));
  const right = await values(engine, ds.id, ['Boil-off', 'Total', 'Total excess']);
  expect(fixed(right['Boil-off'], 0)).toBe('. 200 210 150 420 270 410 . . 160 160 160 .');
  expect(fixed(right['Total'], 0)).toBe('. 200 410 150 830 1100 1510 . . 310 470 630 .');

  // An excluded reading is not read: the next one is compared with the one before it.
  await decide(engine, { kind: 'exclude_rows', datasetId: ds.id, rows: [2], reason: 'Report sent twice' });
  const without = await values(engine, ds.id, ['Boil-off', 'Days']);
  expect(fixed(without['Boil-off'], 0)).toBe('. 200 150 630 270 410 . . 160 160 160 .');
  expect(fixed(without['Days'], 0)).toBe('. 1 1 3 1 2 . . 1 1 1 .');

  // The last reading of each voyage has its totals; the step cannot go while another reads its columns.
  await apply(engine, ds.id, {
    kind: 'filter',
    predicate: { column: `${id('On board')}~boil_Last`, op: 'eq', value: true },
  });
  const voyages = await values(engine, ds.id, ['Voyage', 'Total', 'Total days', 'Total excess'], 'output');
  expect(voyages['Voyage']).toEqual(['12L', '12B']);
  expect([fixed(voyages['Total'], 0), fixed(voyages['Total days'], 4)]).toEqual(['1510 630', '7.2083 4.0000']);
  expect(await refusal(engine.removeStep(ds.id, 's1', 'Not needed'), engine)).toMatchObject({
    code: 'INVALID_INPUT',
  });

  // Saved and opened again, the project has the same values.
  const before = await engine.getRows({ datasetId: ds.id, stage: 'working', offset: 0, limit: 100 });
  const saved = await engine.awaitJob<SaveResult>(await engine.saveProject({ kind: 'return-bytes' }));
  const bytes = saved.bytes as Uint8Array;
  await engine.awaitJob(await engine.openProject({ kind: 'bytes', bytes, name: 'boil-off.twp' }));
  expect(await engine.getRows({ datasetId: ds.id, stage: 'working', offset: 0, limit: 100 })).toEqual(before);
});

defineConformance('boil-off: a charterer’s log as the ship sent it, and with its slips put right', async (engine) => {
  await newProject(engine);
  const name = 'csv_lng_noon_reports.csv';
  const file = { kind: 'bytes' as const, bytes: fixtureBytes(name), name };
  const ds = await engine.awaitJob<DatasetSummary>(await engine.importFile(file));
  const schema = await engine.getSchema(ds.id);
  const id = (column: string) => idOf(schema, column);
  const utc = noonLogStep(schema, 'utc');
  const asSent = await apply(engine, ds.id, utc);
  expect(asSent.description).toBe(
    'Calculate Days (utc), Rate (utc), Total (utc), Total days (utc), Mean rate (utc), Total excess (utc), Last (utc) from the readings of LNG on board at the times in UTC: each series of Voyage, Leg in time order; less what was taken out, in LNG discharged; the rate as a share of 174000 m3; against the guaranteed boil-off in Guaranteed; the time in Off-hire not counted',
  );
  // The report sent twice counts its 96,240 m³ twice, and two digits exchanged make a rise and then a loss.
  expect(asSent.boilOff).toEqual({
    unit: 'm3',
    clock: 'instants',
    rows: 39,
    calculated: 34,
    series: 3,
    total: { boilOff: -91_365, days: near(34.875) },
    gaps: [
      { reason: 'missing', rows: 1, first: { row: 7, column: 'LNG on board' } },
      { reason: 'no_time', rows: 1, first: { row: 16 } },
    ],
    noTotals: 0,
    rises: { rows: 2, first: { row: 10, boilOff: -100 } },
    highest: { row: 11, perDay: near(516.52173913, 8), rate: near(0.296851574) },
    statedTime: null,
    guarantee: {
      rows: 35,
      above: 5,
      guaranteed: near(4995.25, 7),
      excess: near(-96_429.083333333, 7),
      most: { row: 11, excess: near(328.25) },
    },
  });

  // By the hours of the reports, the one sent twice states 38 hours where no time passed.
  const byHours = noonLogStep(schema, 'stated');
  const stated = await apply(engine, ds.id, byHours);
  expect(stated.boilOff).toMatchObject({
    clock: 'stated',
    statedTime: { row: 16, stated: near(1.583333333), between: 0 },
  });

  const put = 'Two digits exchanged: the ship’s log has 168,699';
  await decide(engine, {
    kind: 'edit_cell',
    datasetId: ds.id,
    rowId: 10,
    columnId: id('LNG on board'),
    value: { text: '168699' },
    reason: put,
  });
  await decide(engine, { kind: 'exclude_rows', datasetId: ds.id, rows: [16], reason: 'Report sent twice' });
  const again = (step: BoilOffStep) =>
    engine.previewStep(ds.id, { ...step, columns: step.columns.map((c) => ({ ...c, name: `${c.name} again` })) });
  expect((await again(utc)).boilOff).toMatchObject({
    rows: 38,
    calculated: 34,
    total: { boilOff: 4875, days: near(34.875) },
    gaps: [{ reason: 'missing', rows: 1, first: { row: 7, column: 'LNG on board' } }],
    rises: null,
    highest: { row: 11, perDay: near(234.782608696, 8), rate: near(0.134932534) },
    guarantee: { rows: 34, above: 5, guaranteed: near(4995.25, 7), excess: near(-189.083333333, 7) },
  });
  // Without it the hours say where a report is missing: 24 are stated, and 49 are between the two.
  expect((await again(byHours)).boilOff).toMatchObject({
    statedTime: { row: 25, stated: 1, between: near(2.041666667) },
  });

  // One row for each leg, at its last reading. A day in the ship's own hours is one of 23 or 25.
  await apply(engine, ds.id, {
    kind: 'filter',
    predicate: { column: `${id('LNG on board')}~boil_Last__utc_`, op: 'eq', value: true },
  });
  const of = async (clock: string) => {
    const names = ['Total', 'Total days', 'Mean rate', 'Total excess'].map((n) => `${n} (${clock})`);
    const found = await values(engine, ds.id, ['Voyage', 'Leg', ...names], 'output');
    return Object.values(found).map((v, i) => fixed(v, [0, 0, 0, 6, 6, 4][i] ?? 0));
  };
  expect(await of('utc')).toEqual([
    '031 031 032',
    'Laden Ballast Laden',
    '2829 1379 667',
    '16.333333 14.541667 4.000000',
    '0.099543 0.054501 0.095833',
    '-13.0000 -147.0833 -29.0000',
  ]);
  // The missing report's hours are missing too, so by the stated hours the ballast leg was a day shorter.
  expect((await of('stated')).slice(2)).toEqual([
    '2829 1379 667',
    '16.333333 13.500000 4.000000',
    '0.099543 0.058706 0.095833',
    '-13.0000 -38.3333 -29.0000',
  ]);
});

defineConformance('boil-off: passages with time off hire, and a storage tank by mass', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, PASSAGES, 'passages.csv');
  const step = passageStep(await engine.getSchema(ds.id));
  const result = await apply(engine, ds.id, step);
  expect(result.description).toBe(
    'Calculate Boil-off, Days, Per day, Rate, Guaranteed, Excess for the passage in each row, from Before before it to After after it: the time from Left to Arrived; the rate as a share of Loaded; against the guaranteed boil-off in Allowed; the time in Off-hire not counted',
  );
  expect(result.boilOff).toEqual({
    unit: 'm3',
    clock: 'instants',
    rows: 7,
    calculated: 3,
    series: null,
    total: { boilOff: 13_700, days: 48 },
    gaps: [
      { reason: 'missing', rows: 1, first: { row: 3, column: 'Loaded' } },
      { reason: 'backwards', rows: 1, first: { row: 4 } },
      { reason: 'uncounted', rows: 1, first: { row: 5, column: 'Off-hire', value: near(10.416666667) } },
      { reason: 'no_time', rows: 1, first: { row: 6 } },
    ],
    noTotals: 0,
    rises: null,
    highest: { row: 0, perDay: 250, rate: near(0.178571429) },
    statedTime: null,
    guarantee: { rows: 5, above: 3, guaranteed: 4960, excess: 3240, most: { row: 6, excess: 2500 } },
  });
  const names = step.columns.map((c) => c.name);
  const found = await values(engine, ds.id, names);
  // 200 m³ a day is 2,000 m³ in ten days, 1,600 m³ with two of them off hire: 500 m³ too much, and 8/10 of it.
  expect(names.map((n) => fixed(found[n], n === 'Rate' ? 6 : 0))).toEqual([
    '2500 2500 2500 1200 2500 2500 2500',
    '10 10 10 8 . 10 0',
    '250 250 250 150 . 250 .',
    '0.178571 0.178571 0.178571 . . 0.178571 .',
    '2000 1600 0 1360 . . 0',
    '500 400 0 -160 . . 2500',
  ]);

  const tank = await importText(engine, TANK_BY_MASS, 'tank.csv');
  const byMass = tankStep(await engine.getSchema(tank.id));
  const weighed = await apply(engine, tank.id, byMass);
  expect(weighed.description).toBe(
    'Calculate Lost, Lost per day, Above 0.05 %, Mean rate, Total above from the readings of Tank at the times in Day: all rows as one series in time order; plus what was put in, in Brought; less what was taken out, in Pumped out; the rate as a share of 72000 t; against a guaranteed 0.05 % of it per day',
  );
  expect(weighed.boilOff).toMatchObject({
    unit: 't',
    clock: 'dates',
    calculated: 3,
    series: 1,
    total: { boilOff: 144.5, days: 4 },
    gaps: [{ reason: 'no_time', rows: 1, first: { row: 3 } }],
    guarantee: { rows: 4, above: 1, guaranteed: 144, excess: 0.5, most: { row: 3, excess: 4 } },
  });
  // 0.05 % of 72,000 t is 36 t a day; the second reading of 4 March has no day of its own.
  const lost = await values(
    engine,
    tank.id,
    byMass.columns.map((c) => c.name),
  );
  expect(byMass.columns.map((c) => fixed(lost[c.name], c.output === 'mean_rate' ? 6 : 1))).toEqual([
    '. 35.0 71.0 4.0 34.5',
    '. 35.0 35.5 . 34.5',
    '. -1.0 -1.0 4.0 -1.5',
    '. 0.048611 0.049074 0.050926 0.050174',
    '. -1.0 -2.0 2.0 0.5',
  ]);
  expect((await engine.getSchema(tank.id)).columns.slice(4).map((c) => c.unit.value)).toEqual([
    't',
    't/d',
    't',
    '%/d',
    't',
  ]);
});

defineConformance('boil-off: recipes and refusals', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, BOIL_OFF_ODDITIES, 'oddities.csv');
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => idOf(schema, name);
  for (const r of refusedBoilOffSteps(schema)) {
    const said = { code: r.code, message: r.message, fix: r.fix };
    expect(await refusal(engine.applyStep(ds.id, r.step as StepInput, 'Refused'), engine), r.what).toEqual(said);
    expect((await engine.previewStep(ds.id, r.step as StepInput)).error, r.what).toMatchObject(said);
  }

  // The settings themselves are sound, with the time in the clock of the ship.
  const step: BoilOffStep = {
    kind: 'boil_off',
    readings: { quantity: id('On board'), time: id('Ship time'), by: [id('Voyage')] },
    base: { value: 1000 },
    guarantee: { limit: { column: id('Rate') } },
    columns: [{ output: 'rate', name: 'Boil-off (%/day)' }],
  };
  const result = await apply(engine, ds.id, step);
  expect(result.boilOff).toMatchObject({ clock: 'local', rows: 2, calculated: 1, series: 1, gaps: [] });
  expect((await values(engine, ds.id, ['Boil-off (%/day)']))['Boil-off (%/day)']).toEqual([null, 1]);
  expect((await engine.getSchema(ds.id)).columns.map((c) => c.id)).toContain(`${id('On board')}~boil_Boil_off____day_`);

  // A recipe takes the step to the next voyage's reports, and the plan says why it does not fit another file.
  const recipe = await engine.saveRecipe({ datasetId: ds.id, name: 'Boil-off', export: null });
  const file = (r: SavedRecipe) => ({ kind: 'bytes' as const, bytes: r.bytes, name: r.fileName });
  const next = await importText(
    engine,
    BOIL_OFF_ODDITIES.map((l) => l.replace('12L,', '13L,').replace(',990,980,', ',985,975,')),
    'next.csv',
  );
  expect(await engine.planRecipe(next.id, file(recipe))).toMatchObject({
    fits: true,
    problems: [],
    steps: [result.description],
  });
  const single = await importText(engine, BOIL_OFF_ODDITIES.slice(0, 2), 'single.csv');
  expect((await engine.planRecipe(single.id, file(recipe))).problems).toEqual([
    'Step 1 cannot be applied: No reading has one before it to be compared with: every series has only one.',
  ]);
});
