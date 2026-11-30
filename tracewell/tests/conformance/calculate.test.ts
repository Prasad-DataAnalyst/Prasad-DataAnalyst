/**
 * Calculated columns (FR-PRC-04, SAD decision D-21) through the engine protocol on every engine:
 * the values, the units the rules give, the column's place and lineage, the steps that read it, and
 * every refusal.
 */
import { expect } from 'vitest';
import type { EngineClient } from '@tw/engine-api';
import type { Calculation, CellValue, StepInput, StepResult } from '@tw/model';
import { defineConformance, importFixture, newProject } from './harness';

async function refusal(engine: EngineClient, datasetId: string, s: unknown): Promise<unknown> {
  return engine.applyStep(datasetId, s as StepInput, 'Derived figures').then(
    async (h) =>
      engine.awaitJob(h).then(
        () => 'no refusal',
        (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
      ),
    (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
  );
}

async function apply(engine: EngineClient, datasetId: string, s: StepInput, reason = 'Derived figures') {
  return engine.awaitJob<StepResult>(await engine.applyStep(datasetId, s, reason));
}

async function column(engine: EngineClient, datasetId: string, id: string): Promise<CellValue[]> {
  const out: CellValue[] = [];
  for (let offset = 0; ; offset += 1000) {
    const w = await engine.getRows({ datasetId, stage: 'working', offset, limit: 1000, columns: [id] });
    out.push(...w.rows.map((r) => r.cells[0] as CellValue));
    if (offset + 1000 >= w.totalRows) return out;
  }
}

const col = (column: string): Calculation => ({ column });
const num = (value: number): Calculation => ({ value });
const op = (o: 'add' | 'subtract' | 'multiply' | 'divide', left: Calculation, right: Calculation): Calculation => ({
  op: o,
  left,
  right,
});

defineConformance('calculate: values, units, place and lineage of calculated columns', async (engine) => {
  await newProject(engine);
  const ds = await importFixture(engine, 'csv_well_daily_golden.csv');
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
  const gor: StepInput = {
    kind: 'calculate',
    name: ' GOR ',
    expression: op('divide', col(id('Gas')), col(id('Oil'))),
  };
  const preview = await engine.previewStep(ds.id, gor);
  expect(preview).toMatchObject({ ok: true, description: 'Calculate GOR = Gas ÷ Oil (no unit)' });
  expect(preview.sample).toHaveLength(20);
  const result = await apply(engine, ds.id, gor);
  expect(result.description).toBe('Calculate GOR = Gas ÷ Oil (no unit)');
  const working = await engine.getSchema(ds.id);
  const made = working.columns.find((c) => c.name === 'GOR');
  expect(made).toMatchObject({
    id: `${id('Gas')}~calc_GOR`,
    type: { value: 'number' },
    role: { value: 'measure' },
    unit: { value: null },
    quantity: null,
    derivedFrom: { column: id('Gas'), step: result.step.id },
  });
  // After the last column it reads.
  expect(working.columns.map((c) => c.name).slice(-3)).toEqual(['Gas', 'GOR', 'Water cut']);
  const [gas, oil, ratio] = await Promise.all([
    column(engine, ds.id, id('Gas')),
    column(engine, ds.id, id('Oil')),
    column(engine, ds.id, `${id('Gas')}~calc_GOR`),
  ]);
  expect(ratio).toEqual(gas.map((g, i) => (g as number) / (oil[i] as number)));
  expect(preview.sample[0]).toEqual({ rowId: 0, before: gas[0], after: ratio[0] });

  // Units: scaling keeps one, a difference of two readings is in the difference unit, and a
  // reading plus its difference is a reading again.
  const half = (c: string) => op('multiply', col(id(c)), num(0.5));
  const cases: [string, Calculation, string | null, string | null][] = [
    ['Oil plus', op('add', col(id('Oil')), num(100)), 'bbl/d', 'volume_rate'],
    ['Pressure drop', op('subtract', col(id('Pressure')), half('Pressure')), 'delta_psi', 'pressure_diff'],
    ['Temperature rise', op('subtract', col(id('Temperature')), half('Temperature')), 'delta_degF', 'temperature_diff'],
    [
      'Temperature again',
      op('add', col(id('Temperature')), op('subtract', col(id('Temperature')), half('Temperature'))),
      'degF',
      'temperature',
    ],
    ['Inverse oil', op('divide', num(1), col(id('Oil'))), null, null],
    ['Pressure ratio', op('divide', col(id('Pressure')), half('Pressure')), null, null],
  ];
  for (const [name, expression, unit, quantity] of cases) {
    await apply(engine, ds.id, { kind: 'calculate', name, expression });
    const c = (await engine.getSchema(ds.id)).columns.find((x) => x.name === name);
    expect([c?.unit.value, c?.quantity], name).toEqual([unit, quantity]);
  }
  // A fraction scales without changing the unit.
  await apply(engine, ds.id, {
    kind: 'convert_unit',
    columnId: id('Water cut'),
    toUnit: 'fraction',
    mode: 'add_column',
  });
  await apply(engine, ds.id, {
    kind: 'calculate',
    name: 'Water',
    expression: op('multiply', col(id('Oil')), col(`${id('Water cut')}~fraction`)),
  });
  expect((await engine.getSchema(ds.id)).columns.find((c) => c.name === 'Water')?.unit.value).toBe('bbl/d');

  // No value from a missing value or a division by zero.
  await apply(engine, ds.id, {
    kind: 'calculate',
    name: 'Nothing',
    expression: op('divide', col(id('Oil')), op('subtract', col(id('Oil')), col(id('Oil')))),
  });
  const nothing = (await engine.getSchema(ds.id)).columns.find((c) => c.name === 'Nothing')?.id ?? '';
  expect(new Set(await column(engine, ds.id, nothing))).toEqual(new Set([null]));

  // A filter reads the calculated column, and its lineage follows the first column it reads.
  await apply(engine, ds.id, {
    kind: 'filter',
    predicate: { column: `${id('Gas')}~calc_GOR`, op: 'gt', value: 1.2 },
  });
  const out = await engine.getRows({ datasetId: ds.id, stage: 'output', offset: 0, limit: 1000 });
  const at = out.columns.findIndex((c) => c.name === 'GOR');
  expect(out.rows.every((r) => (r.cells[at] as number) > 1.2)).toBe(true);
  const lineage = await engine.explainCell(ds.id, 0, `${id('Gas')}~calc_GOR`);
  expect(lineage.history.map((h) => h.action)).toEqual(['step.apply']);
  // Gas, the first column it reads, is the eighth field of each line.
  expect(lineage.source.locator).toBe('line 2, field 8');

  // Removing the step a calculated column reads is refused.
  const steps = (await engine.getProject()).datasets[0]?.steps ?? [];
  const fraction = steps.find((s) => s.kind === 'convert_unit');
  const water = steps.find((s) => s.kind === 'calculate' && s.name === 'Water');
  await expect(engine.removeStep(ds.id, fraction?.id ?? '', 'Not needed')).rejects.toMatchObject({
    message: `Removing step ${fraction?.id ?? ''} would break step ${water?.id ?? ''}, which uses a column it creates.`,
  });
});

defineConformance('calculate: every refusal, with its reason and fix', async (engine) => {
  await newProject(engine);
  const ds = await importFixture(engine, 'csv_physical_impossible.csv');
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => schema.columns.find((c) => c.name === name)?.id ?? '';
  const half = (c: string) => op('multiply', col(c), num(0.5));
  const calc = (expression: unknown, name: unknown = 'Result') => ({ kind: 'calculate', name, expression });
  await apply(engine, ds.id, { kind: 'convert_unit', columnId: id('Pressure'), toUnit: 'bar', mode: 'add_column' });
  await apply(engine, ds.id, { kind: 'convert_unit', columnId: id('Temperature'), toUnit: 'degF', mode: 'add_column' });
  await apply(engine, ds.id, calc(op('divide', col(id('Gas')), col(id('Oil'))), 'GOR (a)') as StepInput);
  const deep = Array.from({ length: 21 }).reduce<Calculation>((e) => op('add', e, num(1)), col(id('Oil')));
  const bar = `${id('Pressure')}~bar`;
  const degF = `${id('Temperature')}~degF`;
  const cases: [unknown, string, string][] = [
    [calc(col(id('Oil')), ' '), 'Name the calculated column.', 'Type a name for the new column.'],
    [calc(col(id('Oil')), 5), 'Name the calculated column.', 'Type a name for the new column.'],
    [calc(col(id('Oil')), 'Oil'), 'There is already a column named Oil.', 'Choose another name.'],
    [calc(col('c99')), 'There is no column c99 at this step.', 'Choose a listed column.'],
    [calc({ column: 7 }), 'There is no column 7 at this step.', 'Choose a listed column.'],
    [
      calc(col(id('well_id'))),
      'well_id holds string values, and a calculation reads numbers.',
      'Choose a number column.',
    ],
    [
      calc({ op: 'power', left: col(id('Oil')), right: num(2) }),
      'The operation "power" is not add, subtract, multiply or divide.',
      'Choose an operation.',
    ],
    [calc(op('add', col(id('Oil')), { value: '12' } as never)), '"12" is not a number.', 'Type a number.'],
    [calc(op('add', col(id('Oil')), { value: null } as never)), 'null is not a number.', 'Type a number.'],
    [
      calc([]),
      'A part of the calculation is not a column, a number or an operation on two parts.',
      'Build the calculation from columns, numbers and operations.',
    ],
    [
      calc({ op: 'add', left: col(id('Oil')) }),
      'A part of the calculation is not a column, a number or an operation on two parts.',
      'Build the calculation from columns, numbers and operations.',
    ],
    [
      calc(deep),
      'The calculation has more than 20 operations.',
      'Split it into calculated columns that build on each other.',
    ],
    [
      calc(op('add', num(1), num(2))),
      'A calculated column reads at least one column.',
      'Use a column in the calculation.',
    ],
    [
      calc(op('add', col(id('Pressure')), col(id('Oil')))),
      'Pressure measures absolute pressure and Oil measures volume flow rate: they cannot be added.',
      'Calculate with values of one quantity.',
    ],
    [
      calc(op('subtract', col(id('Pressure')), col(bar))),
      'Pressure is in psia and Pressure (bar) is in bar: they cannot be subtracted until one is converted.',
      "Convert one of them to the other's unit first.",
    ],
    [
      calc(op('subtract', col(id('Pressure')), col(id('WHP')))),
      'Pressure is in psia and WHP is in psig: absolute and gauge pressures differ by the atmospheric pressure, which the data does not give.',
      'Calculate with pressures of one kind.',
    ],
    [
      calc(op('subtract', col(bar), half(bar))),
      'A difference of two absolute pressure values in bar has no unit in the registry.',
      'Convert both to kPa or psia first.',
    ],
    [
      calc(op('add', col(id('Temperature')), op('subtract', col(degF), half(degF)))),
      'Temperature is in degC and (Temperature (degF) − (Temperature (degF) × 0.5)) is in delta_degF: the difference must match the unit of the temperature.',
      'Convert the difference to delta_degC first.',
    ],
    [
      calc(op('add', col(bar), op('subtract', col(id('Pressure')), half(id('Pressure'))))),
      'Pressure (bar) is in bar and (Pressure − (Pressure × 0.5)) is in delta_psi: the difference must match the unit of the absolute pressure.',
      'Convert the pressure to kPa or psia first.',
    ],
    [
      calc(op('subtract', op('subtract', col(id('WHP')), half(id('WHP'))), col(id('WHP')))),
      '(WHP − (WHP × 0.5)) measures pressure difference and WHP measures gauge pressure: a reading cannot be subtracted from a difference.',
      'Subtract the difference from the reading instead.',
    ],
    [
      calc(op('add', op('divide', col(id('Gas')), col(id('Oil'))), col(id('Oil')))),
      '(Gas ÷ Oil) has no unit and Oil is in bbl/d: they cannot be added.',
      'Set the unit of the column that has none first.',
    ],
    [
      calc(op('divide', col(id('Gas')), col(id('Oil'))), 'GOR [a]'),
      'GOR [a] would have the same column ID as GOR (a).',
      'Choose another name.',
    ],
  ];
  for (const [s, message, fix] of cases) {
    expect(await refusal(engine, ds.id, s), message).toMatchObject({ message, fix });
    expect(await engine.previewStep(ds.id, s as StepInput), message).toMatchObject({
      ok: false,
      error: { message, fix },
    });
  }
  // A gauge pressure less a gauge pressure is a pressure difference.
  await apply(engine, ds.id, calc(op('subtract', col(id('WHP')), half(id('WHP'))), 'WHP drop') as StepInput);
  expect((await engine.getSchema(ds.id)).columns.find((c) => c.name === 'WHP drop')?.unit.value).toBe('delta_psi');
});
