/**
 * Where a difference comes from (SAD decision D-55) through the engine protocol on every engine: the
 * energies of LNG cargoes as a ship and a terminal have them, split by the volume, the density and the
 * calorific value, any other product, the reference temperatures two sides must share, and every
 * refusal. The figures were worked out apart from the engines, in exact fractions, as the average over
 * every order in which the factors may change.
 */
import { expect } from 'vitest';
import type { EngineClient } from '@tw/engine-api';
import {
  NO_CONVENTIONS,
  type Comparison,
  type CompareRequest,
  type CompareSide,
  type Conventions,
  type DatasetSummary,
  type Decision,
  type JobHandle,
  type StepInput,
  type StepResult,
  type ValuePair,
} from '@tw/model';
import { idOf } from './gas-cases';
import { defineConformance, newProject } from './harness';
import { draws } from './report-cases';
import {
  CARGO_SPLIT,
  SHIP_CARGOES,
  SHORE_CARGOES,
  SPLIT_ODDITIES,
  cargoRequest,
  drawnSplit,
  meterLines,
  meterRequest,
  refusedSplits,
} from './split-cases';

type Refusal = { code: string; message: string; fix: string };

async function importText(engine: EngineClient, name: string, lines: string[] | string): Promise<DatasetSummary> {
  const bytes = new TextEncoder().encode(typeof lines === 'string' ? lines : `${lines.join('\n')}\n`);
  return engine.awaitJob<DatasetSummary>(await engine.importFile({ kind: 'bytes', bytes, name }));
}

const working = (ds: DatasetSummary): CompareSide => ({ datasetId: ds.id, stage: 'working' });

async function compare(engine: EngineClient, req: CompareRequest): Promise<Comparison> {
  return engine.awaitJob<Comparison>(await engine.compareDatasets(req));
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

/** A figure on both sides, and what they differ by. */
const figure = (left: number, right: number, difference: number, percent: number) => ({
  left: expect.closeTo(left, 3),
  right: expect.closeTo(right, 3),
  difference: expect.closeTo(difference, 3),
  percent: expect.closeTo(percent, 6),
});
const part = (difference: number, percent: number) => ({
  difference: expect.closeTo(difference, 3),
  percent: expect.closeTo(percent, 6),
});

defineConformance('split: the energy of cargoes by volume, density and calorific value', async (engine) => {
  await newProject(engine);
  const ship = await importText(engine, 'ship.csv', SHIP_CARGOES);
  const shore = await importText(engine, 'shore.csv', SHORE_CARGOES);
  const request = cargoRequest(working(ship), working(shore));
  const r = await compare(engine, request);
  expect(r).toMatchObject({ matchedBy: 'key', matched: 6, onlyLeft: 1, onlyRight: 1 });

  const all = {
    rows: 3,
    lacking: 2,
    value: figure(10360244, 10375250, -15006, -0.144633),
    product: figure(10388312.518612, 10391029.022207, -2716.503595, -0.026183),
    parts: [part(-16189.679366, -0.156041), part(13473.175771, 0.129859), part(0, 0)],
    rest: figure(-28068.518612, -15779.022207, -12289.496405, -0.11845),
  };
  expect(r.split).toEqual({ ...CARGO_SPLIT, all });
  expect(r.groups.map((g) => [g.key.left, g.count])).toEqual([
    ['Cargo', 8],
    ['Ship', 2],
  ]);
  expect(r.groups[1]?.groups.map((g) => [g.value, g.split])).toEqual([
    [
      'Columbia',
      {
        rows: 2,
        lacking: 0,
        value: figure(6958184, 6960300, -2116, -0.030401),
        product: figure(6973010.092954, 6976079.977406, -3069.884452, -0.044106),
        parts: [part(-16543.060224, -0.237677), part(13473.175771, 0.193572), part(0, 0)],
        rest: figure(-14826.092954, -15779.977406, 953.884452, 0.013705),
      },
    ],
    [
      'Meridian',
      {
        rows: 1,
        lacking: 2,
        value: figure(3402060, 3414950, -12890, -0.377458),
        product: figure(3415302.425658, 3414949.044801, 353.380857, 0.010348),
        parts: [part(353.380857, 0.010348), part(0, 0), part(0, 0)],
        rest: figure(-13242.425658, 0.955199, -13243.380857, -0.387806),
      },
    ],
  ]);
  const none = { left: null, right: null, difference: null, percent: null };
  const nothing = { difference: null, percent: null };
  const byCargo = new Map(r.groups[0]?.groups.map((g) => [g.value, g.split]));
  expect(byCargo.get('C-4')).toEqual({
    rows: 0,
    lacking: 1,
    value: none,
    product: none,
    parts: [nothing, nothing, nothing],
    rest: none,
  });
  // The ship states no energy for C-5 and the terminal has no C-7, so neither has a difference to split.
  for (const cargo of ['C-5', 'C-7', 'C-8']) expect(byCargo.get(cargo)).toMatchObject({ rows: 0, lacking: 0 });

  // The energies that differ are listed with what each factor makes of them; no other value is split.
  const near = (v: number) => expect.closeTo(v, 3);
  expect(r.differences.filter((d) => d.split !== null).map((d) => [d.key[0], d.column, d.split])).toEqual([
    ['C-1', 'Energy', { parts: [near(-3069.760402), 0, 0], rest: near(-6.239598) }],
    ['C-3', 'Energy', { parts: [near(353.380857), 0, 0], rest: near(-13243.380857) }],
  ]);
  expect(r.differences.filter((d) => d.split === null).map((d) => [d.key[0], d.column, d.kind])).toEqual([
    ['C-2', 'Volume', 'changed'],
    ['C-2', 'Density', 'changed'],
    ['C-4', 'Density', 'changed'],
    ['C-5', 'Energy', 'changed'],
    ['C-6', 'Density', 'changed'],
    ['C-6', 'GCV', 'changed'],
    ['C-6', 'Energy', 'changed'],
    ['C-7', 'Volume', 'only_left'],
    ['C-7', 'Density', 'only_left'],
    ['C-7', 'GCV', 'only_left'],
    ['C-7', 'Energy', 'only_left'],
    ['C-8', 'Volume', 'only_right'],
    ['C-8', 'Density', 'only_right'],
    ['C-8', 'GCV', 'only_right'],
    ['C-8', 'Energy', 'only_right'],
  ]);

  const NOT_STATED =
    'neither side states the combustion reference temperature; 15 °C instead of 25 °C alone gives about 0.1% more.';
  expect(r.summary).toEqual([
    'Rows matched by Cargo = Cargo number, Ship = Vessel.',
    '6 matched, 1 only on the left, 1 only on the right.',
    "Volume against Received: 5 of 6 agree within 0.2% of the right's value.",
    'Volume against Received: 1 have a value only on the left, and 1 only on the right.',
    "Density: 3 of 4 agree within 0.1% of the right's value.",
    'Density is converted from kg/m3 to g/cm3.',
    'Density: 2 have a value only on the left, and 2 only on the right.',
    "GCV: 5 of 5 agree within 0.1% of the right's value.",
    'GCV: 1 have a value only on the left, and 2 only on the right.',
    `GCV: ${NOT_STATED}`,
    "Energy against Energy received: 2 of 5 agree within 0.1% of the right's value.",
    'Energy is converted from TJ to GJ.',
    'Energy against Energy received: 1 have a value only on the left, and 2 only on the right.',
    `Energy against Energy received: ${NOT_STATED}`,
    'Energy against Energy received: the difference is split by the factors Volume × Density × GCV on 3 rows; 2 more lack one of them on a side.',
    'Energy against Energy received: the largest part of the difference comes from Volume.',
  ]);

  // The sides exchanged, every part changes its sign and nothing else; the order of the factors is any.
  const back = await compare(engine, {
    left: request.right,
    right: request.left,
    key: [
      { left: 'Vessel', right: 'Ship' },
      { left: 'Cargo number', right: 'Cargo' },
    ],
    values: (request.values as ValuePair[]).map((v) => ({ ...v, left: v.right, right: v.left })).reverse(),
    split: { of: 0, by: [1, 3, 2] },
  });
  const inTJ = (v: number) => expect.closeTo(-v / 1000, 6);
  expect(back.split?.all.parts.map((p) => p.difference)).toEqual([0, inTJ(-16189.679366), inTJ(13473.175771)]);
  expect(back.split?.all.rest.difference).toEqual(inTJ(-12289.496405));
});

defineConformance('split: any value by what it is the product of, on every drawn comparison', async (engine) => {
  await newProject(engine);
  // Rates against rates: a mass flow is no amount, so its figures are means.
  const [a, b] = [await importText(engine, 'a.csv', meterLines(2)), await importText(engine, 'b.csv', meterLines(0))];
  const flows = await compare(engine, meterRequest(working(a), working(b)));
  // 102 × 802 against 100 × 800 and 298 × 902 against 300 × 900: by flow 1602 and −1802, by density 202 and 598.
  expect(flows.split).toEqual({
    of: 0,
    by: [1, 2],
    all: {
      rows: 2,
      lacking: 0,
      value: figure(175000, 175000, 0, 0),
      product: figure(175300, 175000, 300, 0.3 / 1.75),
      parts: [part(-100, -0.1 / 1.75), part(400, 0.4 / 1.75)],
      rest: figure(-300, 0, -300, -0.3 / 1.75),
    },
  });
  // Both sides have one mass flow, and nothing of it differs: the parts and the rest cancel.
  expect(flows.summary.slice(-2)).toEqual([
    'Mass flow: the difference is split by the factors Flow × Density.',
    'Mass flow: the values add up to the same on both sides, as the parts cancel.',
  ]);

  // Drawn comparisons: every split adds up, in all and in every group, whatever the units and the order.
  const d = draws(550);
  const units = await engine.listUnits();
  let split = 0;
  for (let n = 0; n < 12; n += 1) {
    const drawn = drawnSplit(d, units);
    const sides = [
      await importText(engine, `left ${n}.csv`, drawn.left),
      await importText(engine, `right ${n}.csv`, drawn.right),
    ].map(working) as [CompareSide, CompareSide];
    const r = await engine
      .compareDatasets(drawn.request(...sides))
      .then((h) => engine.awaitJob<Comparison>(h))
      .catch((e: Refusal) => e.message);
    if (typeof r === 'string') {
      expect(r).toMatch(/standard conditions|cannot be compared/);
      continue;
    }
    for (const t of [r.split?.all, ...r.groups.flatMap((g) => g.groups.map((x) => x.split))]) {
      if (t === null || t === undefined || t.rows === 0) continue;
      const [value, product, rest] = [t.value, t.product, t.rest].map((f) => f.difference ?? Number.NaN) as [
        number,
        number,
        number,
      ];
      const parts = t.parts.map((p) => p.difference ?? Number.NaN);
      const size = Math.max(
        ...[t.value.left, t.value.right, t.product.left, t.product.right].map((v) => Math.abs(v ?? 0)),
      );
      if (![value, product, rest, ...parts].every(Number.isFinite)) continue;
      split += 1;
      expect(Math.abs(parts.reduce((x, y) => x + y, 0) - product)).toBeLessThanOrEqual(1e-9 * size);
      expect(Math.abs(product + rest - value)).toBeLessThanOrEqual(1e-9 * size);
    }
  }
  expect(split).toBeGreaterThan(20);
});

defineConformance('split: refusals', async (engine) => {
  await newProject(engine);
  const ship = await importText(engine, 'ship.csv', SHIP_CARGOES);
  const shore = await importText(engine, 'shore.csv', SHORE_CARGOES);
  const odd = await importText(engine, 'odd.csv', SPLIT_ODDITIES);
  for (const r of refusedSplits(cargoRequest(working(ship), working(shore)), working(odd))) {
    expect(await refusal(engine.compareDatasets(r.request as CompareRequest), engine), r.what).toEqual({
      code: 'INVALID_INPUT',
      message: r.message,
      fix: r.fix,
    });
  }
});

defineConformance('compare: energies and calorific values at one combustion reference temperature', async (engine) => {
  await newProject(engine);
  const decide = (d: Decision) => engine.decide(d);
  const conventions = (over: Partial<Conventions>): Conventions => ({ ...NO_CONVENTIONS, ...over });
  const analyses = (methane: number) => [
    'Day,Methane (mol%),Ethane (mol%),Gas (Sm3),Energy (GJ)',
    `2026-06-01,${methane},${100 - methane},1000,38.2`,
    `2026-06-02,${methane - 1},${101 - methane},1000,38.4`,
  ];
  const [mine, theirs] = [
    await importText(engine, 'mine.csv', analyses(95)),
    await importText(engine, 'theirs.csv', analyses(94.9)),
  ];
  const apply = async (ds: DatasetSummary, step: StepInput) =>
    engine.awaitJob<StepResult>(await engine.applyStep(ds.id, step, 'Checked against the other party'));
  const gas = async (ds: DatasetSummary, combustionTemperature: number) => {
    const schema = await engine.getSchema(ds.id);
    return apply(ds, {
      kind: 'gas_properties',
      components: [
        { component: 'methane', column: idOf(schema, 'Methane') },
        { component: 'ethane', column: idOf(schema, 'Ethane') },
      ],
      tolerance: 0.5,
      combustionTemperature,
      meteringTemperature: 15,
      columns: [{ property: 'gross_volume', name: 'GCV' }],
    });
  };
  const lines = async (left: CompareSide, right: CompareSide, ...names: string[]) => {
    const r = await compare(engine, {
      left,
      right,
      key: [],
      values: names.map((n) => {
        const [l = n, x = n] = n.split(' = ');
        return { left: l, right: x, tolerance: { percent: 1 } };
      }),
    });
    return r.summary.filter((s) => s.includes('combustion'));
  };
  const ALONE = '15 °C instead of 25 °C alone gives about 0.1% more.';

  // Energies alone may be electricity: nothing is said of them until a gas is compared.
  expect(await lines(working(mine), working(theirs), 'Energy', 'Gas')).toEqual([]);

  // A calculated value is at its step's temperature, whatever else is known.
  await gas(mine, 25);
  expect(await lines(working(mine), working(mine), 'Energy', 'GCV')).toEqual([
    `Energy: neither side states the combustion reference temperature; ${ALONE}`,
    'GCV: the combustion reference temperature is 25 °C on both sides.',
  ]);
  await gas(theirs, 15);
  const sides = {
    left: working(mine),
    right: working(theirs),
    key: [],
    values: ['Gas', 'GCV'].map((n) => ({ left: n, right: n, tolerance: { percent: 1 } })),
  };
  const APART = {
    code: 'INVALID_INPUT',
    fix: "Calculate one side's from the composition at the other's temperature, and compare those, or leave this value out.",
  };
  expect(await refusal(engine.compareDatasets(sides), engine)).toEqual({
    ...APART,
    message:
      'GCV is at a combustion reference temperature of 25 °C on the left and of 15 °C on the right, so the values cannot be compared.',
  });

  // A converted column and a resampled one hold the values of the step, whatever they are named.
  const made = async (ds: DatasetSummary, name: string) => idOf(await engine.getSchema(ds.id), name);
  await apply(mine, { kind: 'convert_unit', columnId: await made(mine, 'GCV'), toUnit: 'kWh/Sm3', mode: 'add_column' });
  const converted = { left: 'GCV (kWh/Sm3)', right: 'GCV', tolerance: { percent: 1 } };
  expect(await refusal(engine.compareDatasets({ ...sides, values: [converted] }), engine)).toEqual({
    ...APART,
    message:
      'GCV (kWh/Sm3) against GCV is at a combustion reference temperature of 25 °C on the left and of 15 °C on the right, so the values cannot be compared.',
  });
  await apply(mine, {
    kind: 'resample',
    time: await made(mine, 'Day'),
    interval: 'month',
    by: [],
    aggregations: [
      { column: await made(mine, 'GCV (kWh/Sm3)'), method: 'mean' },
      { column: await made(mine, 'Energy'), method: 'sum' },
    ],
    gaps: 'mark',
  });
  const monthly: CompareSide = { datasetId: mine.id, stage: 'output' };
  const byMonth = [
    { left: 'Energy (sum)', right: 'Energy', tolerance: { percent: 200 } },
    { left: 'GCV (kWh/Sm3) (mean)', right: 'GCV', tolerance: { percent: 1 } },
  ];
  expect(await refusal(engine.compareDatasets({ ...sides, left: monthly, values: byMonth }), engine)).toMatchObject({
    message: expect.stringMatching(/^GCV \(kWh\/Sm3\) \(mean\) against GCV is at .* 25 °C on the left and of 15 °C/),
  });

  // What the dataset works to counts for the values its file states: the contract's before the project's.
  await decide({
    kind: 'set_contract',
    name: 'Sales, 25 °C',
    conventions: conventions({ combustionTemperature: 25 }),
    reason: 'Signed 2026-03-01',
  });
  await decide({ kind: 'assign_contract', datasetId: mine.id, contract: 'Sales, 25 °C', reason: 'Its gas' });
  expect(await lines(working(mine), working(theirs), 'Energy')).toEqual([]);
  expect(await lines(monthly, working(mine), 'Energy (sum) = Energy', 'GCV (kWh/Sm3) (mean) = GCV')).toEqual([
    'Energy (sum) against Energy: the combustion reference temperature is 25 °C on both sides.',
    'GCV (kWh/Sm3) (mean) against GCV: the combustion reference temperature is 25 °C on both sides.',
  ]);
  const stated = await importText(engine, 'stated.csv', [
    'Day,Delivered (MWh),Heat (kWh/Sm3)',
    '2026-06-01,10.6,10.7',
    '2026-06-02,10.6,10.7',
  ]);
  expect(await lines(working(mine), working(stated), 'Energy = Delivered', 'GCV = Heat')).toEqual([
    `Energy against Delivered: the combustion reference temperature is 25 °C on the left and not stated on the right; ${ALONE}`,
    `GCV against Heat: the combustion reference temperature is 25 °C on the left and not stated on the right; ${ALONE}`,
  ]);
  expect(await lines(working(stated), working(mine), 'Heat = GCV')).toEqual([
    `Heat against GCV: the combustion reference temperature is 25 °C on the right and not stated on the left; ${ALONE}`,
  ]);
  await decide({
    kind: 'set_conventions',
    conventions: conventions({ combustionTemperature: 15 }),
    reason: 'What the terminal works to',
  });
  expect(
    await refusal(
      engine.compareDatasets({
        ...sides,
        right: working(stated),
        values: [{ left: 'Energy', right: 'Delivered', tolerance: { percent: 1 } }],
      }),
      engine,
    ),
  ).toEqual({
    ...APART,
    message:
      'Energy against Delivered is at a combustion reference temperature of 25 °C on the left and of 15 °C on the right, so the values cannot be compared.',
  });

  // A joined column is another dataset's, whose conventions the project may not know.
  const schema = await engine.getSchema(stated.id);
  await apply(stated, {
    kind: 'join',
    datasetId: theirs.id,
    keys: [{ left: idOf(schema, 'Day'), right: await made(theirs, 'Day') }],
    columns: [{ column: await made(theirs, 'GCV'), name: 'Their GCV' }],
  });
  expect(await lines(working(stated), working(stated), 'Heat', 'Their GCV')).toEqual([
    'Heat: the combustion reference temperature is 15 °C on both sides.',
    `Their GCV: neither side states the combustion reference temperature; ${ALONE}`,
  ]);
});
