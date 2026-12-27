/**
 * The energy of LNG cargoes (SAD decision D-54) through the engine protocol on every engine: the
 * worked examples of the GIIGNL handbook and of ISO 6578, the cargoes that have no energy and why,
 * the columns and their units, what the audit log, a recipe and a saved project keep, the
 * conventions a step must follow, and every refusal. Values without a published counterpart were
 * worked out apart from the engines, in exact fractions from the same data.
 */
import { expect } from 'vitest';
import type { EngineClient } from '@tw/engine-api';
import {
  NO_CONVENTIONS,
  type CellValue,
  type Conventions,
  type DatasetSummary,
  type Decision,
  type JobHandle,
  type SavedRecipe,
  type SaveResult,
  type StepInput,
  type StepResult,
} from '@tw/model';
import { idOf } from './gas-cases';
import { defineConformance, newProject } from './harness';
import {
  LNG_LOG,
  LNG_ODDITIES,
  LNG_STATEMENTS,
  lngLogStep,
  lngStatementStep,
  refusedLngSteps,
  type LngStep,
} from './lng-cases';

type Refusal = { code: string; message: string; fix: string };

async function importText(engine: EngineClient, lines: string[], name = 'cargoes.csv'): Promise<DatasetSummary> {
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

async function apply(engine: EngineClient, datasetId: string, s: StepInput, reason = 'Recalculated for the invoice') {
  return engine.awaitJob<StepResult>(await engine.applyStep(datasetId, s, reason));
}

/** The values of the columns of the given names, a list for each. */
async function values(engine: EngineClient, datasetId: string, names: string[]): Promise<Record<string, CellValue[]>> {
  const schema = await engine.getSchema(datasetId);
  const columns = names.map((n) => idOf(schema, n));
  const w = await engine.getRows({ datasetId, stage: 'working', offset: 0, limit: 1000, columns });
  return Object.fromEntries(names.map((n, i) => [n, w.rows.map((r) => r.cells[i] as CellValue)]));
}

const decide = (engine: EngineClient, d: Decision) => engine.decide(d);
const conventions = (over: Partial<Conventions>): Conventions => ({ ...NO_CONVENTIONS, ...over });
const fixed = (v: CellValue | undefined, digits: number) => (typeof v === 'number' ? v.toFixed(digits) : v);

defineConformance(
  'LNG energy: density by ISO 6578, energy by the GIIGNL handbook, and the stated values',
  async (engine) => {
    await newProject(engine);
    const ds = await importText(engine, LNG_LOG);
    const schema = await engine.getSchema(ds.id);
    const id = (name: string) => idOf(schema, name);

    // The components an LNG step may name, with the release of the density method's data.
    const list = await engine.listGasComponents();
    expect(list.lng).toMatchObject({
      version: '2026.1',
      standard: 'ISO 6578:2017',
      method: 'revised Klosek-McKinley method',
      limits: { temperature: { from: 90, below: 115 }, methaneAbove: 60, molarMass: { from: 16, to: 25 } },
    });
    expect(list.lng.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(list.lng.components).toHaveLength(13);
    expect(list.lng.components.find((c) => c.id === 'n-hexane')).toEqual({ id: 'n-hexane', as: 'isopentane' });

    const step = lngLogStep(schema);
    const description =
      'Calculate Volume, Density, GCV, Mass, LNG energy, Gas energy, Energy, Density off by, GCV off by, Energy off by, Difference for LNG unloaded, energies in MMBtu: the volume from Before and After; the density by ISO 6578:2017 at the temperature in LNG temp and the calorific value by ISO 6976:2016 with combustion at 15 °C, both from the mole fractions in Methane, Ethane, Propane, Isobutane, n-Butane, Isopentane, Nitrogen where they add up to within 1 mol% of 100 %; less the displaced gas, in equilibrium with the LNG, at the temperature in Gas temp and the pressure in Gas pressure, metered at 15 °C; less the gas to the engine room in Engine room; compared with Stated density, Stated GCV, Stated energy';
    const summary = {
      calorific: { standard: 'ISO 6976:2016', version: '2026.1' },
      density: { standard: 'ISO 6578:2017', version: '2026.1' },
      energyUnit: 'MMBtu',
      rows: 13,
      calculated: 4,
      total: expect.closeTo(13519157.029753, 5) as number,
      gaps: [
        { reason: 'missing', rows: 3, first: { row: 3, column: 'After' } },
        { reason: 'impossible', rows: 2, first: { row: 8, column: 'Nitrogen', value: -0.1 } },
        { reason: 'direction', rows: 1, first: { row: 4, value: 144500 } },
        { reason: 'outside', rows: 1, first: { row: 5, value: expect.closeTo(94, 9) as number } },
        {
          reason: 'limits',
          rows: 2,
          first: { row: 6, limit: 'temperature', value: expect.closeTo(121.15, 9) as number },
        },
      ],
      // One empty cell in each of the lean cargo and the one at 100.4 %: both have no isopentane.
      blanks: 2,
      noEngineRoom: 1,
      stated: {
        rows: 4,
        stated: 13515700,
        calculated: expect.closeTo(13519157.029753, 5) as number,
        largest: { row: 2, deviation: expect.closeTo(1.4624291, 6) as number },
      },
      byVolume: [],
    };
    const preview = await engine.previewStep(ds.id, step);
    expect(preview).toMatchObject({ ok: true, description, lng: summary, resultingRows: 13 });
    // The first column it reads, and the first it adds.
    expect(preview.sample.slice(1, 4)).toEqual([
      { rowId: 1, before: 135000.5, after: 133200.25 },
      { rowId: 2, before: 160250, after: 157149.25 },
      { rowId: 3, before: 150000, after: null },
    ]);
    const result = await apply(engine, ds.id, step);
    expect(result).toMatchObject({ description, lng: summary, outputRows: 13, step: { ...step, id: 's1' } });

    // The columns follow the last one it reads, in the order the step lists them, each in its unit.
    const after = await engine.getSchema(ds.id);
    expect(after.columns.slice(18).map((c) => [c.name, c.unit.value, c.quantity])).toEqual([
      ['Stated energy', 'MMBtu', 'energy'],
      ['Volume', 'm3', 'volume'],
      ['Density', 'kg/m3', 'density'],
      ['GCV', 'MJ/kg', 'calorific_mass'],
      ['Mass', 't', 'mass'],
      ['LNG energy', 'MMBtu', 'energy'],
      ['Gas energy', 'MMBtu', 'energy'],
      ['Energy', 'MMBtu', 'energy'],
      ['Density off by', '%', 'fraction'],
      ['GCV off by', '%', 'fraction'],
      ['Energy off by', '%', 'fraction'],
      ['Difference', 'MMBtu', 'energy'],
    ]);
    expect(after.columns.find((c) => c.name === 'Energy')).toMatchObject({
      id: `${id('Before')}~lng_Energy`,
      type: { value: 'number', source: 'user' },
      role: { value: 'measure' },
      derivedFrom: { column: id('Before'), step: 's1' },
    });

    const names = step.columns.map((c) => c.name);
    const found = await values(engine, ds.id, names);
    const row = (r: number, digits: number[]) => names.map((n, i) => fixed(found[n]?.[r], digits[i] as number));
    // The handbook has 457.129 kg/m³ and 54.171526 MJ/kg for this LNG.
    expect(row(0, [0, 6, 6, 4, 4, 5, 4, 6, 6, 7, 4])).toEqual([
      '140000',
      '457.123750',
      '54.171526',
      '63997.3251',
      '3285923.4377',
      '9220.57028',
      '3276702.8674',
      '0.001148',
      '0.000875',
      '-0.0000875',
      '-2.8674',
    ]);
    expect(row(1, [2, 6, 6, 4, 4, 5, 4, 6, 6, 7, 4])).toEqual([
      '133200.25',
      '434.455185',
      '55.103577',
      '57869.5392',
      '3022416.8649',
      '9513.81719',
      '3011703.0477',
      '-1.232621',
      '0.193133',
      '-0.7538276',
      '-22703.0477',
    ]);
    expect(row(2, [2, 6, 6, 4, 4, 5, 4, 6, 6, 7, 4])).toEqual([
      '157149.25',
      '473.983838',
      '54.057158',
      '74486.2046',
      '3816397.5246',
      '11183.14716',
      '3804363.8775',
      '-0.840501',
      '0.634221',
      '1.4624291',
      '55636.1225',
    ]);
    // A total of 100.4 % is scaled to 100 %.
    expect(fixed(found['Density']?.[12], 6)).toBe('448.497967');
    expect(fixed(found['Energy']?.[12], 4)).toBe('3426387.2371');

    // Each value is given where its own inputs suffice: which rows have which.
    const has = (n: string) => found[n]?.map((v) => (v === null ? '.' : 'x')).join('');
    expect(has('Volume')).toBe('xxx..xxxxxxxx');
    expect(has('Density')).toBe('xxxxx.....xxx');
    expect(has('GCV')).toBe('xxxxx.xx..xxx');
    expect(has('LNG energy')).toBe('xxx.......xxx');
    expect(has('Gas energy')).toBe('xxx...xx...xx');
    expect(has('Energy')).toBe('xxx.........x');
    expect(has('Energy off by')).toBe('xxx.........x');

    // The log keeps what the step made of the rows, and the releases of both sets of data.
    const { items } = await engine.listAudit({ action: ['step.apply'] });
    expect(items[0]).toMatchObject({
      target: { datasetId: ds.id, stepId: 's1' },
      new: step,
      payload: {
        description,
        lng: summary,
        gasData: { version: list.version, sha256: list.sha256 },
        lngData: { version: list.lng.version, sha256: list.lng.sha256 },
      },
    });

    // An edited cell is calculated again; the step cannot go while another reads its columns.
    await decide(engine, {
      kind: 'edit_cell',
      datasetId: ds.id,
      rowId: 5,
      columnId: id('Ethane'),
      value: { text: '6' },
      reason: 'Read from the certificate',
    });
    expect((await values(engine, ds.id, ['Energy']))['Energy']?.[5]).not.toBeNull();
    await apply(engine, ds.id, {
      kind: 'convert_unit',
      columnId: `${id('Before')}~lng_Energy`,
      toUnit: 'GJ',
      mode: 'add_column',
    });
    const { 'Energy (GJ)': gigajoules } = await values(engine, ds.id, ['Energy (GJ)']);
    expect(fixed(gigajoules?.[0], 2)).toBe('3457104.54');
    expect(await refusal(engine.removeStep(ds.id, 's1', 'Not needed'), engine)).toMatchObject({
      code: 'INVALID_INPUT',
    });

    // Saved and opened again, the project has the same values.
    const before = await engine.getRows({ datasetId: ds.id, stage: 'output', offset: 0, limit: 100 });
    const saved = await engine.awaitJob<SaveResult>(await engine.saveProject({ kind: 'return-bytes' }));
    const bytes = saved.bytes as Uint8Array;
    await engine.awaitJob(await engine.openProject({ kind: 'bytes', bytes, name: 'lng.twp' }));
    expect(await engine.getRows({ datasetId: ds.id, stage: 'output', offset: 0, limit: 100 })).toEqual(before);
  },
);

defineConformance('LNG energy: stated quality, gauge pressures, units and conventions', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, LNG_STATEMENTS, 'statements.csv');
  const schema = await engine.getSchema(ds.id);
  const step = lngStatementStep(schema);
  const result = await apply(engine, ds.id, step);
  expect(result).toMatchObject({
    description:
      'Calculate Energy, Mass, Off by for LNG loaded, energies in MWh: the volume from Volume; the density from Density and the calorific value with combustion at 15 °C from GCV; less the displaced gas in Gas energy; plus the gas to the engine room in Engine room; compared with Stated energy',
    lng: {
      calorific: null,
      density: null,
      energyUnit: 'MWh',
      calculated: 2,
      gaps: [
        { reason: 'missing', rows: 1, first: { row: 1, column: 'Gas energy' } },
        { reason: 'impossible', rows: 1, first: { row: 3, column: 'Density', value: 0 } },
      ],
      noEngineRoom: 0,
      stated: { rows: 2 },
    },
  });
  const found = await values(engine, ds.id, ['Energy', 'Mass', 'Off by']);
  // ISO 6578:1991 has 1 153.0 × 10⁶ MJ for the first, which is 320 283.5 MWh.
  expect(found['Energy']?.map((v) => fixed(v, 4))).toEqual(['320283.5056', null, '1025529.9944', null]);
  expect(found['Mass']?.map((v) => fixed(v, 3))).toEqual(['21331.065', '67545.000', '67545.000', null]);
  expect(found['Off by']?.map((v) => fixed(v, 6))).toEqual(['0.000029', null, '-0.061431', null]);
  // Nothing was calculated from either set of data, so the log names none.
  const { items } = await engine.listAudit({ action: ['step.apply'] });
  expect(Object.keys(items[0]?.payload as object).sort()).toEqual(['description', 'lng']);

  // The energy of the LNG alone: the handbook's appendix 13, 150 000 × 450.30 × 54.804 MJ.
  const { vapour: _vapour, engineRoom: _engineRoom, stated: _stated, ...alone } = step;
  const bare: LngStep = {
    ...alone,
    transfer: 'unloading',
    energyUnit: 'GJ',
    columns: [{ output: 'delivered_energy', name: 'LNG alone' }],
  };
  const liquid = await apply(engine, ds.id, bare);
  expect(liquid.description).toBe(
    'Calculate LNG alone for LNG unloaded, energies in GJ: the volume from Volume; the density from Density and the calorific value with combustion at 15 °C from GCV; the displaced gas not deducted',
  );
  expect(liquid.lng).toMatchObject({ calculated: 3, stated: null });
  expect(fixed((await values(engine, ds.id, ['LNG alone']))['LNG alone']?.[1], 2)).toBe('3701736.18');

  // A gauge pressure with the atmospheric one added is the absolute pressure of the first cargo.
  const log = await importText(engine, LNG_LOG);
  const cargoes = await engine.getSchema(log.id);
  const whole = lngLogStep(cargoes);
  const gauge = (atmosphere: string): LngStep => ({
    ...whole,
    vapour: {
      temperature: idOf(cargoes, 'Gas temp'),
      pressure: idOf(cargoes, 'Gas gauge'),
      atmosphere: idOf(cargoes, atmosphere),
      gas: 'methane',
      meteringTemperature: 15,
    },
    columns: [{ output: 'vapour_energy', name: 'Gas by gauge' }],
  });
  const byGauge = await apply(engine, log.id, gauge('Atmosphere'));
  expect(byGauge.description).toContain(
    'less the displaced gas, taken as methane, at the temperature in Gas temp and the pressure in Gas gauge with Atmosphere added, metered at 15 °C',
  );
  expect(fixed((await values(engine, log.id, ['Gas by gauge']))['Gas by gauge']?.[0], 5)).toBe('10954.87982');

  // Conventions that would contradict a recorded step are refused, and so is a step that contradicts them.
  const set = (c: Partial<Conventions>): Decision => ({
    kind: 'set_conventions',
    conventions: conventions(c),
    reason: 'Sales contract, clause 4',
  });
  const REMOVE = 'Remove step s1 first, then calculate the energy again by the new conventions.';
  expect(await refusal(decide(engine, set({ combustionTemperature: 25 })), engine)).toEqual({
    code: 'INVALID_INPUT',
    message:
      'Step s1 of dataset d1 calculates LNG energy with combustion at 15 °C, and the dataset would then work to 25 °C.',
    fix: REMOVE,
  });
  expect(await refusal(decide(engine, set({ energyUnit: 'MMBtu' })), engine)).toEqual({
    code: 'INVALID_INPUT',
    message: 'Step s1 of dataset d1 calculates LNG energy in MWh, and the dataset would then work to MMBtu.',
    fix: REMOVE,
  });
  // A step that takes the gas's energy from a column meters no gas, so only the third has a temperature of it.
  expect(await refusal(decide(engine, set({ meteringTemperature: 0 })), engine)).toMatchObject({
    message:
      'Step s3 of dataset d2 calculates LNG energy with metering at 15 °C, and the dataset would then work to 0 °C.',
  });
  await engine.removeStep(ds.id, 's2', 'One unit only');
  await engine.removeStep(log.id, 's3', 'One unit only');
  // Cargoes stated in MWh are of the convention of kWh.
  await decide(engine, set({ energyUnit: 'kWh', combustionTemperature: 15, meteringTemperature: 0 }));
  const clash = async (over: Partial<LngStep>) =>
    (await engine.previewStep(log.id, { ...whole, ...over } as LngStep)).error;
  const CHOOSE = (c: string) => `Choose ${c}, or change the conventions the dataset works to first.`;
  expect(await clash({})).toMatchObject({
    code: 'INVALID_INPUT',
    message: 'The dataset works to a metering reference temperature of 0 °C, and this step has 15 °C.',
    fix: CHOOSE('0 °C'),
  });
  expect(await clash({ combustionTemperature: 20 })).toMatchObject({
    message: 'The dataset works to a combustion reference temperature of 15 °C, and this step has 20 °C.',
    fix: CHOOSE('15 °C'),
  });
  const metered = { ...(whole.vapour as object), meteringTemperature: 0 } as NonNullable<LngStep['vapour']>;
  expect(await clash({ vapour: metered })).toMatchObject({
    message: 'The dataset works to energies in kWh, and this step gives them in MMBtu.',
    fix: CHOOSE('kWh'),
  });
  for (const energyUnit of ['kWh', 'MWh'] as const) {
    expect(await engine.previewStep(log.id, { ...whole, vapour: metered, energyUnit })).toMatchObject({ ok: true });
  }

  // A contract's conventions count for the datasets under it.
  await decide(engine, {
    kind: 'set_contract',
    name: 'SPA MMBtu',
    conventions: conventions({ energyUnit: 'MMBtu' }),
    reason: 'Signed 2026-03-01',
  });
  const under: Decision = { kind: 'assign_contract', datasetId: ds.id, contract: 'SPA MMBtu', reason: 'Its cargoes' };
  expect(await refusal(decide(engine, under), engine)).toMatchObject({
    message: 'Step s1 of dataset d1 calculates LNG energy in MWh, and the dataset would then work to MMBtu.',
  });
});

defineConformance('LNG energy: recipes and refusals', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, LNG_ODDITIES, 'oddities.csv');
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => idOf(schema, name);
  for (const r of refusedLngSteps(schema)) {
    const said = { code: r.code, message: r.message, fix: r.fix };
    expect(await refusal(engine.applyStep(ds.id, r.step as StepInput, 'Refused'), engine), r.what).toEqual(said);
    expect((await engine.previewStep(ds.id, r.step as StepInput)).error, r.what).toMatchObject(said);
  }

  // The step itself is sound; its energies are in kWh, the unit of a European terminal.
  const step: LngStep = {
    kind: 'lng_energy',
    transfer: 'unloading',
    volume: { transferred: id('Net') },
    quality: {
      components: [
        { component: 'methane', column: id('C1') },
        { component: 'ethane', column: id('C2') },
        { component: 'nitrogen', column: id('N2') },
        { component: 'propane', column: id('C3') },
      ],
      tolerance: 0,
      temperature: id('T'),
    },
    combustionTemperature: 25,
    energyUnit: 'kWh',
    columns: [{ output: 'delivered_energy', name: 'Energy (kWh)' }],
  };
  const result = await apply(engine, ds.id, step);
  expect(result.lng).toMatchObject({ rows: 2, calculated: 2, gaps: [], blanks: 0, noEngineRoom: 0, stated: null });
  expect((await engine.getSchema(ds.id)).columns.map((c) => c.id)).toContain(`${id('Net')}~lng_Energy__kWh_`);

  // A recipe takes the step to the next month's register, and the plan says why it does not fit another.
  const recipe = await engine.saveRecipe({ datasetId: ds.id, name: 'LNG energy', export: null });
  const file = (r: SavedRecipe) => ({ kind: 'bytes' as const, bytes: r.bytes, name: r.fileName });
  const [header, first] = LNG_ODDITIES as [string, string];
  const next = await importText(engine, [header, first.replace('A,142000', 'C,141000')], 'next.csv');
  expect(await engine.planRecipe(next.id, file(recipe))).toMatchObject({
    fits: true,
    problems: [],
    steps: [result.description],
  });
  const warm = await importText(engine, [header, first.replace(',-160,', ',-140,')], 'warm.csv');
  expect((await engine.planRecipe(warm.id, file(recipe))).problems).toEqual([
    'Step 1 cannot be applied: No row has an energy delivered: the density method takes LNG from 90 K to below 115 K, and row 1 is at 133.15 K.',
  ]);
});
