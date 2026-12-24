/**
 * Properties of a gas from its composition by ISO 6976:2016 (SAD decision D-53) through the
 * engine protocol on every engine: the worked examples of the standard to every digit printed,
 * the rows that have no properties, the columns and their units, what the audit log, a recipe and
 * a saved project keep, the conventions a step must follow, and every refusal.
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
import { GAS_LOG, GAS_ODDITIES, gasLogStep, idOf, refusedGasSteps, type GasStep } from './gas-cases';
import { defineConformance, newProject } from './harness';

type Refusal = { code: string; message: string; fix: string };

async function importText(engine: EngineClient, lines: string[], name = 'analyses.csv'): Promise<DatasetSummary> {
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
  return engine.awaitJob<DatasetSummary>(await engine.importFile({ kind: 'bytes', bytes, name }));
}

/** What a refused call says, whether it refuses at once or in its job. */
async function refusal(call: Promise<unknown>, engine: EngineClient): Promise<Refusal | 'no refusal'> {
  const said = (e: Refusal) => ({ code: e.code, message: e.message, fix: e.fix });
  try {
    const answer = await call;
    if (typeof answer === 'object' && answer !== null && 'jobId' in answer) await engine.awaitJob(answer as JobHandle);
    return 'no refusal';
  } catch (e) {
    return said(e as Refusal);
  }
}

async function apply(engine: EngineClient, datasetId: string, s: StepInput, reason = 'Calorific value for the ledger') {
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

defineConformance('gas properties: calorific value, density and Wobbe index by ISO 6976:2016', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, GAS_LOG);
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => idOf(schema, name);
  expect(schema.columns.slice(1, 14).map((c) => c.unit.value)).toEqual([...Array<string>(12).fill('%'), 'ppm']);

  // The components a step may name, with the data's release.
  const list = await engine.listGasComponents();
  expect(list).toMatchObject({ version: '2026.1', standard: 'ISO 6976:2016' });
  expect(list.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(list.components).toHaveLength(28);
  expect(list.components[0]).toMatchObject({ id: 'methane', name: 'Methane', formula: 'CH4' });

  const step = gasLogStep(schema);
  const description =
    'Calculate Total, Molar mass, Z, Gross by mole, Net by mole, Gross by mass, Net by mass, GCV, NCV, Density, Relative density, Wobbe index, Net Wobbe index by ISO 6976:2016 from the mole fractions in Methane, Ethane, Propane, n-Butane, Isobutane, n-Pentane, Isopentane, Neopentane, C6, C7+, Nitrogen, Carbon dioxide, H2S, with combustion at 15 °C and metering at 15 °C and 101.325 kPa, where they add up to within 1 mol% of 100 %';
  const summary = {
    standard: 'ISO 6976:2016',
    dataVersion: '2026.1',
    rows: 8,
    calculated: 5,
    empty: 1,
    negative: 1,
    outside: 1,
    firstOutside: { row: 6, total: 96.5 },
    compressed: 1,
    byVolume: ['H2S'],
  };
  const preview = await engine.previewStep(ds.id, step);
  expect(preview).toMatchObject({ ok: true, description, gas: summary, resultingRows: 8 });
  // The scaled row is the furthest from 100 % of those calculated: 99 and 0.0012 for the 12 ppm.
  expect(preview.gas?.largest).toBeCloseTo(0.9988, 12);
  // The empty cells of the five calculated rows: 8, 1, 5, 7 and 1.
  expect(preview.gas?.blanks).toBe(22);
  expect(preview.sample.slice(3, 5)).toEqual([
    { rowId: 3, before: null, after: null },
    { rowId: 4, before: 93, after: expect.closeTo(98, 10) as unknown },
  ]);

  const result = await apply(engine, ds.id, step);
  expect(result).toMatchObject({ description, gas: summary, outputRows: 8, step: { ...step, id: 's1' } });

  // The columns follow the last component's, in the order the step lists them, each in its unit.
  const after = await engine.getSchema(ds.id);
  expect(after.columns.slice(13).map((c) => [c.name, c.unit.value, c.quantity])).toEqual([
    ['H2S', 'ppm', 'fraction'],
    ['Total', '%', 'fraction'],
    ['Molar mass', 'kg/kmol', 'molar_mass'],
    ['Z', null, null],
    ['Gross by mole', 'kJ/mol', 'calorific_molar'],
    ['Net by mole', 'kJ/mol', 'calorific_molar'],
    ['Gross by mass', 'MJ/kg', 'calorific_mass'],
    ['Net by mass', 'MJ/kg', 'calorific_mass'],
    ['GCV', 'MJ/Sm3', 'calorific_std_volume'],
    ['NCV', 'MJ/Sm3', 'calorific_std_volume'],
    ['Density', 'kg/Sm3', 'std_density'],
    ['Relative density', null, null],
    ['Wobbe index', 'MJ/Sm3', 'calorific_std_volume'],
    ['Net Wobbe index', 'MJ/Sm3', 'calorific_std_volume'],
    ['Volume', 'Sm3', 'std_volume'],
  ]);
  expect(after.columns.find((c) => c.name === 'GCV')).toMatchObject({
    id: `${id('Methane')}~gas_GCV`,
    type: { value: 'number', source: 'user' },
    role: { value: 'measure' },
    derivedFrom: { column: id('Methane'), step: 's1' },
  });

  // The worked examples of the standard and of the GIIGNL handbook, to every digit they print.
  const found = await values(engine, ds.id, [
    'Molar mass',
    'Z',
    'Gross by mole',
    'Gross by mass',
    'GCV',
    'NCV',
    'Density',
    'Relative density',
    'Wobbe index',
    'Net Wobbe index',
    'Total',
  ]);
  const digits = (name: string, row: number, n: number) => (found[name]?.[row] as number).toFixed(n);
  expect(digits('Molar mass', 0, 7)).toBe('17.3884301');
  expect(digits('Z', 0, 8)).toBe('0.99776224');
  expect(digits('Gross by mole', 0, 7)).toBe('906.1799588');
  expect(digits('Gross by mass', 0, 6)).toBe('52.113961');
  expect(digits('GCV', 0, 6)).toBe('38.410611');
  expect(digits('GCV', 1, 5)).toBe('39.73351');
  expect(digits('NCV', 1, 5)).toBe('35.86811');
  expect(digits('Density', 1, 5)).toBe('0.76462');
  expect(digits('Relative density', 1, 5)).toBe('0.62391');
  expect(digits('Wobbe index', 1, 5)).toBe('50.30318');
  expect(digits('Net Wobbe index', 1, 5)).toBe('45.40954');
  expect(digits('Molar mass', 2, 6)).toBe('17.850769');
  expect(digits('Gross by mole', 2, 5)).toBe('967.00339');
  expect(digits('Gross by mass', 2, 6)).toBe('54.171526');
  // Rows without properties: the restart, the drift below zero and the lost peak; the last two have their total.
  expect(found['GCV']?.map((v) => v !== null)).toEqual([true, true, true, false, false, true, false, false]);
  expect(found['Total']?.slice(3).map((v) => (v === null ? null : Number((v as number).toFixed(6))))).toEqual([
    null,
    98,
    99.0012,
    96.5,
    100,
  ]);
  // The condensate has a mass, and no volume by this method.
  expect(found['Gross by mass']?.[7]).toBeCloseTo(48.3357263, 7);
  expect(found['Z']?.[7]).toBeNull();

  // The log keeps what the step made of the rows, and the release of the data.
  const { items } = await engine.listAudit({ action: ['step.apply'] });
  expect(items[0]).toMatchObject({
    target: { datasetId: ds.id, stepId: 's1' },
    new: step,
    payload: { description, gas: summary, gasData: { version: list.version, sha256: list.sha256 } },
  });

  // Later steps read the new columns: energy is a volume times a calorific value at its conditions.
  const energy: StepInput = {
    kind: 'calculate',
    name: 'Energy',
    expression: {
      op: 'multiply',
      left: { column: id('Volume') },
      right: { column: `${id('Methane')}~gas_GCV` },
    },
  };
  await apply(engine, ds.id, energy);
  const { Energy } = await values(engine, ds.id, ['Energy']);
  expect((Energy?.[0] as number).toFixed(2)).toBe('38410.61');

  // An edited cell is calculated again; the step cannot go while another reads its columns.
  await decide(engine, {
    kind: 'edit_cell',
    datasetId: ds.id,
    rowId: 6,
    columnId: id('Ethane'),
    value: { text: '2.5' },
    reason: 'Peak integrated by hand',
  });
  expect((await values(engine, ds.id, ['GCV']))['GCV']?.[6]).not.toBeNull();
  expect(await refusal(engine.removeStep(ds.id, 's1', 'Not needed'), engine)).toMatchObject({ code: 'INVALID_INPUT' });

  // Saved and opened again, the project has the same values.
  const before = await engine.getRows({ datasetId: ds.id, stage: 'output', offset: 0, limit: 100 });
  const saved = await engine.awaitJob<SaveResult>(await engine.saveProject({ kind: 'return-bytes' }));
  const bytes = saved.bytes as Uint8Array;
  await engine.awaitJob(await engine.openProject({ kind: 'bytes', bytes, name: 'gas.twp' }));
  expect(await engine.getRows({ datasetId: ds.id, stage: 'output', offset: 0, limit: 100 })).toEqual(before);
});

defineConformance('gas properties: other units, temperatures and conventions', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, GAS_LOG);
  const schema = await engine.getSchema(ds.id);
  // At 25 °C and 0 °C, the pair of most of continental Europe, per normal cubic metre.
  const cold: GasStep = {
    ...gasLogStep(schema, 25, 0),
    columns: [
      { property: 'gross_volume', name: 'GCV 25/0' },
      { property: 'gross_wobbe', name: 'WI 25/0' },
      { property: 'density', name: 'D 0' },
    ],
  };
  await apply(engine, ds.id, cold);
  // At 60 °F, in the units its contracts use.
  const imperial: GasStep = {
    ...gasLogStep(schema, 15.55, 15.55),
    columns: [
      { property: 'gross_volume', name: 'HHV' },
      { property: 'density', name: 'D 60F' },
    ],
  };
  expect((await apply(engine, ds.id, imperial)).description).toContain(
    'with combustion at 15.55 °C (60 °F) and metering at 15.55 °C (60 °F) and 101.325 kPa',
  );
  const units = (await engine.getSchema(ds.id)).columns.filter((c) => c.derivedFrom).map((c) => [c.name, c.unit.value]);
  // Each step's columns follow the last component's, so the later step's come first.
  expect(units).toEqual([
    ['HHV', 'Btu/scf'],
    ['D 60F', 'lb/scf'],
    ['GCV 25/0', 'MJ/Nm3'],
    ['WI 25/0', 'MJ/Nm3'],
    ['D 0', 'kg/Nm3'],
  ]);
  const found = await values(engine, ds.id, ['GCV 25/0', 'WI 25/0', 'D 0', 'HHV', 'D 60F']);
  expect((found['GCV 25/0']?.[1] as number).toFixed(5)).toBe('41.89360');
  expect((found['WI 25/0']?.[1] as number).toFixed(5)).toBe('53.02930');
  expect((found['D 0']?.[1] as number).toFixed(5)).toBe('0.80701');
  // Example 3 of the standard at 60 °F, worked out apart from the engines from the same data.
  expect((found['HHV']?.[1] as number).toFixed(9)).toBe('1064.286967112');
  expect((found['D 60F']?.[1] as number).toFixed(12)).toBe('0.047640752020');

  // Conventions that would contradict a recorded step are refused, and so is a step that contradicts them.
  const set = (c: Partial<Conventions>): Decision => ({
    kind: 'set_conventions',
    conventions: conventions(c),
    reason: 'Sales contract, clause 4',
  });
  expect(await refusal(decide(engine, set({ combustionTemperature: 15 })), engine)).toEqual({
    code: 'INVALID_INPUT',
    message:
      'Step s1 of dataset d1 calculates gas properties with combustion at 25 °C, and the dataset would then work to 15 °C.',
    fix: 'Remove step s1 first, then calculate the properties again at the new reference temperatures.',
  });
  await engine.removeStep(ds.id, 's2', 'One pair of temperatures only');
  await decide(engine, set({ combustionTemperature: 25, meteringTemperature: 0 }));
  const clash = await engine.previewStep(ds.id, imperial);
  expect(clash.error).toMatchObject({
    code: 'INVALID_INPUT',
    message: 'The dataset works to a combustion reference temperature of 25 °C, and this step has 15.55 °C (60 °F).',
    fix: 'Choose 25 °C, or change the conventions the dataset works to first.',
  });
  expect(await refusal(engine.applyStep(ds.id, { ...imperial, combustionTemperature: 25 }, 'Check'), engine)).toEqual({
    code: 'INVALID_INPUT',
    message: 'The dataset works to a metering reference temperature of 0 °C, and this step has 15.55 °C (60 °F).',
    fix: 'Choose 0 °C, or change the conventions the dataset works to first.',
  });

  // A contract's conventions count for the datasets under it.
  const contract = (name: string, c: Partial<Conventions>): Decision => ({
    kind: 'set_contract',
    name,
    conventions: conventions(c),
    reason: 'Signed 2026-03-01',
  });
  const under = (name: string | null): Decision => ({
    kind: 'assign_contract',
    datasetId: ds.id,
    contract: name,
    reason: 'Deliveries under this contract',
  });
  await decide(engine, contract('SPA 15/15', { combustionTemperature: 15, meteringTemperature: 15 }));
  await decide(engine, contract('SPA 25/0', { combustionTemperature: 25, meteringTemperature: 0 }));
  expect(await refusal(decide(engine, under('SPA 15/15')), engine)).toMatchObject({
    message:
      'Step s1 of dataset d1 calculates gas properties with combustion at 25 °C, and the dataset would then work to 15 °C.',
  });
  const [assigned] = await decide(engine, under('SPA 25/0'));
  expect(await refusal(decide(engine, contract('SPA 25/0', { meteringTemperature: 15 })), engine)).toMatchObject({
    message:
      'Step s1 of dataset d1 calculates gas properties with metering at 0 °C, and the dataset would then work to 15 °C.',
  });
  // The project's own conventions no longer count for it, until the contract is taken back.
  await decide(engine, set({ combustionTemperature: 15 }));
  expect(
    await refusal(decide(engine, { kind: 'revert', seq: assigned?.seq ?? 0, reason: 'Wrong contract' }), engine),
  ).toMatchObject({
    message:
      'Step s1 of dataset d1 calculates gas properties with combustion at 25 °C, and the dataset would then work to 15 °C.',
  });
});

defineConformance('gas properties: fractions, ppm, header bases, recipes and refusals', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, GAS_ODDITIES, 'oddities.csv');
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => idOf(schema, name);
  expect(schema.columns.map((c) => [c.name, c.unit.value])).toEqual([
    ['Tag', null],
    ['C1', null],
    ['C2', '%'],
    ['CO2', '%'],
    ['N2', 'ppm'],
    ['He', '%'],
    ['Pressure', 'bar'],
    ['H2', '%'],
    ['Mass C3', '%'],
    ['C3', 'ppm'],
  ]);
  for (const r of refusedGasSteps(schema)) {
    const said = { code: r.code, message: r.message, fix: r.fix };
    expect(await refusal(engine.applyStep(ds.id, r.step as StepInput, 'Refused'), engine), r.what).toEqual(said);
    expect((await engine.previewStep(ds.id, r.step as StepInput)).error, r.what).toMatchObject(said);
  }

  // Fractions, percentages and ppm in one composition; volume fractions are named in what the step says.
  const step: GasStep = {
    kind: 'gas_properties',
    components: [
      { component: 'methane', column: id('C1') },
      { component: 'ethane', column: id('C2') },
      { component: 'nitrogen', column: id('N2') },
      { component: 'helium', column: id('He') },
    ],
    unit: 'fraction',
    combustionTemperature: 15,
    meteringTemperature: 15,
    tolerance: 0,
    columns: [
      { property: 'total', name: 'Sum (mol%)' },
      { property: 'gross_mass', name: 'GCV' },
    ],
  };
  const result = await apply(engine, ds.id, step);
  expect(result.gas).toMatchObject({ calculated: 2, byVolume: ['He'], largest: 0, firstOutside: null });
  expect((await engine.getSchema(ds.id)).columns.map((c) => c.id)).toContain(`${id('C1')}~gas_Sum__mol__`);

  // A header that states mass by mistake is put right by the column's name.
  await decide(engine, {
    kind: 'override_detection',
    datasetId: ds.id,
    columnId: id('CO2'),
    property: 'name',
    value: 'CO2 mol%',
    reason: 'The analyser reports mole percent',
  });
  const corrected: GasStep = {
    ...step,
    components: [...step.components, { component: 'carbon-dioxide', column: id('CO2') }],
    tolerance: 1,
    columns: [{ property: 'density', name: 'Density' }],
  };
  expect(await engine.previewStep(ds.id, corrected)).toMatchObject({ ok: true, gas: { calculated: 2 } });

  // A recipe takes the step to the next month's file, and the plan says why it does not fit another.
  const recipe = await engine.saveRecipe({ datasetId: ds.id, name: 'Gas quality', export: null });
  const file = (r: SavedRecipe) => ({ kind: 'bytes' as const, bytes: r.bytes, name: r.fileName });
  const next = await importText(engine, [GAS_ODDITIES[0] as string, 'C,0.93,5,0,20000,0,70,0,0,0'], 'next.csv');
  await decide(engine, {
    kind: 'override_detection',
    datasetId: next.id,
    columnId: id('CO2'),
    property: 'name',
    value: 'CO2 mol%',
    reason: 'The analyser reports mole percent',
  });
  const plan = await engine.planRecipe(next.id, file(recipe));
  expect(plan).toMatchObject({ fits: true, problems: [], steps: [result.description] });
  const short = await importText(engine, [GAS_ODDITIES[0] as string, 'D,0.5,5,0,20000,0,70,0,0,0'], 'short.csv');
  expect((await engine.planRecipe(short.id, file(recipe))).problems).toEqual([
    "Step 1 cannot be applied: No row's components add up to within 0 mol% of 100 %: row 1 adds up to 57 %.",
  ]);
  await decide(engine, {
    kind: 'set_conventions',
    conventions: conventions({ meteringTemperature: 15 }),
    reason: 'Metering at 15 °C',
  });
  expect((await engine.planRecipe(next.id, file(recipe))).fits).toBe(true);
});
