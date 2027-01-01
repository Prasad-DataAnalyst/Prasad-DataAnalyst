/**
 * The emissions of LNG cargoes (SAD decision D-57) through the engine protocol on every engine: the
 * cargoes of a plant by stage, by fuel and by gas, whole voyages as their operator reports them, every
 * fuel by every table of factors, the cargoes that lack a value and why, the columns and their units,
 * what the audit log, a recipe and a saved project keep, and every refusal. The expected values were
 * worked out apart from the engines, in exact fractions from the formulas of the regulation.
 */
import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import type { EngineClient } from '@tw/engine-api';
import { sha256Hex } from '@tw/io';
import type {
  CellValue,
  DatasetSummary,
  Decision,
  JobHandle,
  MarineFuel,
  SavedRecipe,
  SaveResult,
  StepInput,
  StepResult,
} from '@tw/model';
import {
  EMISSION_CARGOES,
  EMISSION_ODDITIES,
  VOYAGE_REPORTS,
  cargoStep,
  refusedEmissionSteps,
  soundEmissionStep,
  voyageStep,
  type EmissionStep,
} from './emission-cases';
import { idOf } from './gas-cases';
import { defineConformance, newProject } from './harness';

/** The released register of emission factors, as its file holds it. */
const FACTORS = readFileSync(new URL('../../src/emissions/factors-2027.1.json', import.meta.url), 'utf8');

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

async function apply(engine: EngineClient, datasetId: string, s: StepInput, reason = 'For the emissions statement') {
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

/** Numbers to a number of digits, and an empty cell as a dot. */
const fixed = (of: CellValue[] | undefined, digits: number) =>
  of?.map((v) => (typeof v === 'number' ? v.toFixed(digits) : v === null ? '.' : v)).join(' ');
const near = (x: number, digits = 9) => expect.closeTo(x, digits) as number;

/** Each value of the cargoes, to so many digits: as the plant sent them, and with their slips put right. */
const AS_SENT: [string, number, string, string][] = [
  [
    'total_co2e',
    4,
    '44335.1563 43578.0929 . . 44070.2043 .',
    '44335.1563 43578.0929 45064.3310 44631.6420 44070.2043 44494.0444',
  ],
  [
    'total_intensity',
    6,
    '12.179988 12.091591 . . 11.830927 .',
    '12.179988 12.091591 12.329502 12.404570 11.830927 12.321807',
  ],
  [
    'before_loading_co2e',
    4,
    '35038.9772 34645.7058 36012.0080 . 34924.6275 35141.1190',
    '35038.9772 34645.7058 36012.0080 35429.7072 34924.6275 35141.1190',
  ],
  [
    'before_loading_intensity',
    6,
    '9.626093 9.613126 9.852807 . 9.375739 9.731686',
    '9.626093 9.613126 9.852807 9.847056 9.375739 9.731686',
  ],
  [
    'shipping_co2e',
    4,
    '9296.1791 8932.3871 . 9201.9348 9145.5768 .',
    '9296.1791 8932.3871 9052.3230 9201.9348 9145.5768 9352.9254',
  ],
  [
    'shipping_intensity',
    6,
    '2.553895 2.478465 . 2.557514 2.455188 .',
    '2.553895 2.478465 2.476696 2.557514 2.455188 2.590121',
  ],
  [
    'production_co2e',
    4,
    '9899.4672 9787.3978 10767.7830 . 10159.0725 10223.0010',
    '9899.4672 9787.3978 10767.7830 10594.3422 10159.0725 10223.0010',
  ],
  [
    'transmission_co2e',
    4,
    '3639.5100 3598.3080 3654.2250 . 3585.5550 3608.1180',
    '3639.5100 3598.3080 3654.2250 3595.3650 3585.5550 3608.1180',
  ],
  ['liquefaction_co2e', 0, '21500 21260 21590 21240 21180 21310', '21500 21260 21590 21240 21180 21310'],
  [
    'ballast_co2e',
    4,
    '3835.5696 3865.5249 3876.9420 4047.1025 3947.6103 .',
    '3835.5696 3865.5249 3876.9420 4047.1025 3947.6103 4031.2046',
  ],
  [
    'laden_co2e',
    4,
    '5460.6094 5066.8622 . 5154.8323 5197.9665 5321.7209',
    '5460.6094 5066.8622 5175.3810 5154.8323 5197.9665 5321.7209',
  ],
  [
    'shipping_co2',
    5,
    '7513.43590 7236.69905 . 7475.37650 7419.90260 .',
    '7513.43590 7236.69905 7321.58770 7475.37650 7419.90260 7570.59995',
  ],
  [
    'shipping_ch4',
    6,
    '60.802250 57.820000 . 58.812050 58.802000 .',
    '60.802250 57.820000 59.020900 58.812050 58.802000 60.766200',
  ],
  [
    'shipping_n2o',
    7,
    '0.3029440 0.2895398 . 0.3012109 0.2989365 .',
    '0.3029440 0.2895398 0.2949059 0.3012109 0.2989365 0.3051770',
  ],
  [
    'total_ch4',
    6,
    '214.075054 209.352923 . . 213.868351 .',
    '214.075054 209.352923 221.173000 218.345190 213.868351 216.769248',
  ],
  ['ch4_intensity', 6, '0.058812 0.058089 . . 0.057414 .', '0.058812 0.058089 0.060512 0.060685 0.057414 0.060030'],
  ['ch4_share', 6, '0.305822 0.301879 . . 0.298490 .', '0.305822 0.301879 0.314613 0.315528 0.298490 0.312123'],
  [
    'secondary_share',
    6,
    '30.537791 30.716594 . . 31.188028 .',
    '30.537791 30.716594 32.003156 31.792931 31.188028 31.085327',
  ],
];

defineConformance('emissions: the cargoes of a plant by stage, by fuel and by gas', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, EMISSION_CARGOES, 'cargoes.csv');
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => idOf(schema, name);
  const step = cargoStep(schema);
  const names = step.columns.map((c) => c.name);
  const description =
    `Calculate ${names.join(', ')} for the cargo in each row, by the energy delivered in Delivered: ` +
    'production and gathering: CO₂ equivalent in Field for the energy that left it, secondary data; ' +
    'production and gathering: methane that the CO₂ equivalent already holds in Field methane for the energy that left it, secondary data; ' +
    'transmission: CO₂ equivalent of 0.9 kgCO2e/MMBtu for the energy that left it, secondary data; ' +
    'transmission: methane that the CO₂ equivalent already holds of 12 g/MMBtu for the energy that left it, secondary data; ' +
    'liquefaction, storage and loading: CO₂ equivalent in Plant; ' +
    'liquefaction, storage and loading: methane that the CO₂ equivalent already holds in Plant methane; ' +
    'the ballast voyage: marine diesel or gas oil in Pilot oil, an empty cell as none; ' +
    'the ballast voyage: LNG in slow-speed Otto engines in Gas in ballast; ' +
    'the laden voyage: LNG in slow-speed Otto engines in Gas laden; ' +
    'the laden voyage: LNG in medium-speed Otto engines in Generators, 7.9 % of it unburned, 2.74 t of CO₂ for each tonne that burned; ' +
    'the laden voyage: methane in Mast, an empty cell as none; ' +
    'the shrinkage factor of transmission from Pipeline factor; ' +
    'the shrinkage factor of liquefaction, storage and loading from Plant factor; ' +
    'the energy loaded from Loaded; ' +
    'the emission factors of Regulation (EU) 2015/757 (EU MRV) as amended in 2023; ' +
    'the warming potentials of the IPCC fifth assessment report, over 100 years';
  const summary = {
    rows: 6,
    calculated: 3,
    gaps: [
      { reason: 'missing', rows: 1, first: { row: 2, column: 'Gas laden' } },
      { reason: 'impossible', rows: 2, first: { row: 3, column: 'Plant factor', value: 0.92 } },
    ],
    // Of the three cargoes that have every value.
    total: {
      co2e: near(131_983.4533895, 6),
      energy: 10_969_000,
      intensity: near(12.032405268),
      secondary: near(30.813946306),
    },
    lowest: { row: 4, intensity: near(11.830927321) },
    highest: { row: 0, intensity: near(12.179987984) },
    blanks: 2,
    gained: { rows: 1, first: { row: 4, loaded: 3_655_000, delivered: 3_725_000 } },
  };
  const preview = await engine.previewStep(ds.id, step);
  expect(preview).toMatchObject({ ok: true, description, resultingRows: 6 });
  expect(preview.emissions).toEqual(summary);
  // The first column it reads, and the first it adds.
  expect(preview.sample.slice(0, 3)).toEqual([
    { rowId: 0, before: 3_640_000, after: near(44_335.15626, 6) },
    { rowId: 1, before: 3_604_000, after: near(43_578.092857, 6) },
    { rowId: 2, before: 3_655_000, after: null },
  ]);
  const result = await apply(engine, ds.id, step);
  expect(result).toMatchObject({ description, outputRows: 6, step: { ...step, id: 's1' } });
  expect(result.emissions).toEqual(summary);

  // The columns follow the last one it reads, in the order the step lists them, each in its unit.
  const after = await engine.getSchema(ds.id);
  const units = { tCO2e: 'mass_co2e', 'kgCO2e/MMBtu': 'co2e_per_energy', t: 'mass', 'kg/MMBtu': 'mass_per_energy' };
  const of = (unit: keyof typeof units | '%') => [unit, unit === '%' ? 'fraction' : units[unit]];
  expect(after.columns.slice(15).map((c) => [c.name, c.type.value, c.unit.value, c.quantity])).toEqual(
    (
      [
        ['total_co2e', 'tCO2e'],
        ['total_intensity', 'kgCO2e/MMBtu'],
        ['before_loading_co2e', 'tCO2e'],
        ['before_loading_intensity', 'kgCO2e/MMBtu'],
        ['shipping_co2e', 'tCO2e'],
        ['shipping_intensity', 'kgCO2e/MMBtu'],
        ['production_co2e', 'tCO2e'],
        ['transmission_co2e', 'tCO2e'],
        ['liquefaction_co2e', 'tCO2e'],
        ['ballast_co2e', 'tCO2e'],
        ['laden_co2e', 'tCO2e'],
        ['shipping_co2', 't'],
        ['shipping_ch4', 't'],
        ['shipping_n2o', 't'],
        ['total_ch4', 't'],
        ['ch4_intensity', 'kg/MMBtu'],
        ['ch4_share', '%'],
        ['secondary_share', '%'],
      ] as const
    ).map(([output, unit]) => [`= ${output}`, 'number', ...of(unit)]),
  );
  expect(after.columns.find((c) => c.name === '= total_co2e')).toMatchObject({
    id: `${id('Delivered')}~emissions___total_co2e`,
    type: { source: 'user' },
    role: { value: 'measure' },
    derivedFrom: { column: id('Delivered'), step: 's1' },
  });

  const sent = await values(engine, ds.id, names);
  for (const [output, digits, expected] of AS_SENT) expect(fixed(sent[`= ${output}`], digits), output).toBe(expected);

  // The log keeps what the step made of the rows, and the release of the factors behind it.
  const { items } = await engine.listAudit({ action: ['step.apply'] });
  expect(items[0]).toMatchObject({ target: { datasetId: ds.id, stepId: 's1' }, new: step });
  expect(items[0]?.payload).toEqual({
    description,
    emissions: summary,
    emissionFactors: { version: '2027.1', sha256: sha256Hex(FACTORS) },
  });

  // With the slips put right every cargo has every value.
  const edit = (rowId: number, name: string, text: string): Decision => ({
    kind: 'edit_cell',
    datasetId: ds.id,
    rowId,
    columnId: id(name),
    value: { text },
    reason: 'Read from the papers of the cargo',
  });
  await engine.decide(edit(2, 'Gas laden', '1302'));
  await engine.decide(edit(3, 'Plant factor', '1.09'));
  await engine.decide(edit(5, 'Gas in ballast', '1212'));
  const right = await values(engine, ds.id, names);
  for (const [output, digits, , expected] of AS_SENT)
    expect(fixed(right[`= ${output}`], digits), output).toBe(expected);
  const again = (): Promise<unknown> =>
    engine
      .previewStep(ds.id, { ...step, columns: [{ output: 'total_co2e', name: 'Again' }] })
      .then((p) => p.emissions ?? p.error);
  expect(await again()).toMatchObject({
    calculated: 6,
    gaps: [],
    total: {
      co2e: near(266_173.47078855, 6),
      energy: 21_833_000,
      intensity: near(12.191337461),
      secondary: near(31.22480404),
    },
    lowest: { row: 4 },
    highest: { row: 3, intensity: near(12.404569758) },
  });

  // An excluded cargo is not counted, and a filter after the step reads what it calculates.
  await engine.decide({ kind: 'exclude_rows', datasetId: ds.id, rows: [4], reason: 'Loaded figure in dispute' });
  expect(await again()).toMatchObject({ rows: 5, calculated: 5, lowest: { row: 1 }, gained: null });
  await apply(engine, ds.id, {
    kind: 'filter',
    predicate: { column: `${id('Delivered')}~emissions___total_intensity`, op: 'lt', value: 12.33 },
  });
  expect((await values(engine, ds.id, ['Cargo'], 'output'))['Cargo']).toEqual(['L-101', 'L-102', 'L-103', 'L-106']);
  expect(await refusal(engine.removeStep(ds.id, 's1', 'Not needed'), engine)).toMatchObject({ code: 'INVALID_INPUT' });

  // Saved and opened again, the project has the same values.
  const before = await engine.getRows({ datasetId: ds.id, stage: 'working', offset: 0, limit: 100 });
  const saved = await engine.awaitJob<SaveResult>(await engine.saveProject({ kind: 'return-bytes' }));
  const bytes = saved.bytes as Uint8Array;
  await engine.awaitJob(await engine.openProject({ kind: 'bytes', bytes, name: 'emissions.twp' }));
  expect(await engine.getRows({ datasetId: ds.id, stage: 'working', offset: 0, limit: 100 })).toEqual(before);
});

defineConformance('emissions: whole voyages by gas, and every fuel by every table of factors', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, VOYAGE_REPORTS, 'voyages.csv');
  const schema = await engine.getSchema(ds.id);
  const step = voyageStep(schema);
  const result = await apply(engine, ds.id, step);
  expect(result.description).toBe(
    'Calculate Emissions (kgCO2e/MMBtu), Emissions, Ship CO2, Ship CH4, Ship N2O, Secondary for the cargo in each row, by the energy delivered in Delivered: ' +
      'everything before the loading: CO₂ equivalent in Before loading for the energy delivered, secondary data; ' +
      'both voyages: CO₂ in CO2 emitted; both voyages: methane in CH4 emitted; both voyages: nitrous oxide in N2O emitted; ' +
      'warming potentials of 29.8 for methane and 273 for nitrous oxide',
  );
  expect(result.emissions).toEqual({
    rows: 3,
    calculated: 2,
    gaps: [{ reason: 'missing', rows: 1, first: { row: 2, column: 'CH4 emitted' } }],
    total: {
      co2e: near(88_362.8456, 6),
      energy: near(7_243_840.201465296, 5),
      intensity: near(12.198342749),
      secondary: near(76.986250429),
    },
    lowest: { row: 1, intensity: near(11.952920523) },
    highest: { row: 0, intensity: near(12.441335508) },
    blanks: 0,
    gained: null,
  });
  const found = await values(
    engine,
    ds.id,
    step.columns.map((c) => c.name),
  );
  expect(Object.values(found).map((v, i) => fixed(v, [6, 4, 0, 4, 3, 6][i] ?? 0))).toEqual([
    '12.441336 11.952921 .',
    '45285.6676 43077.1780 .',
    '7420 7180 6950',
    '95.1000 91.8000 .',
    '0.310 0.298 0.301',
    '77.170238 76.792830 .',
  ]);
  // Typed potentials come from no list, so the log names none.
  const { items } = await engine.listAudit({ action: ['step.apply'] });
  expect(Object.keys(items[0]?.payload ?? {})).toEqual(['description', 'emissions']);

  // Kilograms of CO₂ equivalent from a tonne of each fuel, by the EU's factors and by the IMO's, each
  // with the potentials of the fifth, the sixth and the fourth report over 100 years and the fifth over 20.
  const perTonne: [MarineFuel, number[], number[]][] = [
    ['hfo', [3163.1, 3164.63, 3168.89, 3165.72], [3163.1, 3164.63, 3168.89, 3165.72]],
    ['lfo', [3200.1, 3201.63, 3205.89, 3202.72], [3200.1, 3201.63, 3205.89, 3202.72]],
    ['mdo', [3255.1, 3256.63, 3260.89, 3257.72], [3255.1, 3256.63, 3260.89, 3257.72]],
    [
      'lng_otto_medium',
      [3560.99635, 3617.64907, 3471.51382, 5296.88976],
      [3661.87975, 3725.72895, 3560.3827, 5621.7736],
    ],
    [
      'lng_otto_slow',
      [3207.90445, 3239.36949, 3160.47274, 4159.79632],
      [3207.90445, 3239.36949, 3160.47274, 4159.79632],
    ],
    [
      'lng_diesel_slow',
      [2829.5917, 2834.06994, 2827.21444, 2941.48192],
      [2816.98128, 2820.55996, 2816.10583, 2900.87144],
    ],
    ['lng_lean_burn', [3434.8921, 3482.54922, 3360.42772, 4890.78496], [3434.8921, 3482.54922, 3360.42772, 4890.78496]],
    ['lng_boiler', [2779.15, 2780.03, 2782.78, 2779.04], [2781.67209, 2782.732, 2785.00172, 2787.1621]],
  ];
  const one = await importText(engine, ['Delivered (MMBtu)', '1'], 'one.csv');
  const energy = idOf(await engine.getSchema(one.id), 'Delivered');
  for (const [fuel, eu, imo] of perTonne) {
    for (const [table, expected] of [
      ['eu-mrv-2023', eu],
      ['imo-lca-2024', imo],
    ] as const) {
      for (const [i, set] of (['ar5-100', 'ar6-100', 'ar4-100', 'ar5-20'] as const).entries()) {
        const tonne: EmissionStep = {
          kind: 'cargo_emissions',
          delivered: { energy },
          sources: [{ place: 'laden', fuel, from: { value: 1, unit: 't' }, data: 'primary' }],
          factors: table,
          potentials: { set },
          columns: [{ output: 'total_co2e', name: 'Emissions' }],
        };
        const { emissions } = await engine.previewStep(one.id, tonne);
        expect((emissions?.total?.co2e as number) * 1000, `${fuel} ${table} ${set}`).toBeCloseTo(
          expected[i] as number,
          5,
        );
      }
    }
  }
});

defineConformance('emissions: the lists, recipes and refusals', async (engine) => {
  const list = await engine.listEmissionFactors();
  const { format: _format, ...register } = JSON.parse(FACTORS) as Record<string, unknown>;
  expect(list).toEqual({ ...register, sha256: sha256Hex(FACTORS) });
  expect(Object.keys(list)).toEqual(['version', 'sha256', 'basis', 'sources', 'fuels', 'tables', 'potentials']);

  await newProject(engine);
  const ds = await importText(engine, EMISSION_ODDITIES, 'oddities.csv');
  const schema = await engine.getSchema(ds.id);
  for (const r of refusedEmissionSteps(schema)) {
    const said = { code: r.code, message: r.message, fix: r.fix };
    expect(await refusal(engine.applyStep(ds.id, r.step as StepInput, 'Refused'), engine), r.what).toEqual(said);
    expect((await engine.previewStep(ds.id, r.step as StepInput)).error, r.what).toMatchObject(said);
  }

  // The settings themselves are sound: 100 t of heavy fuel oil, and 5 kg for each of 3.2 million MMBtu loaded.
  const result = await apply(engine, ds.id, soundEmissionStep(schema));
  expect(result.emissions).toMatchObject({ rows: 2, calculated: 2, gaps: [], gained: null });
  const found = (await values(engine, ds.id, ['Emissions']))['Emissions'];
  expect(found).toEqual([near(316.31 + 16_000, 6), near(347.941 + 16_000, 6)]);

  // A recipe takes the step to the next month's cargoes, and the plan says why it does not fit another file.
  const recipe = await engine.saveRecipe({ datasetId: ds.id, name: 'Emissions', export: null });
  const file = (r: SavedRecipe) => ({ kind: 'bytes' as const, bytes: r.bytes, name: r.fileName });
  const next = await importText(
    engine,
    EMISSION_ODDITIES.map((l) => l.replace('L-1,3000000', 'L-3,3050000').replace('L-2,', 'L-4,')),
    'next.csv',
  );
  expect(await engine.planRecipe(next.id, file(recipe))).toMatchObject({
    fits: true,
    problems: [],
    steps: [result.description],
  });
  const corrected = await importText(
    engine,
    EMISSION_ODDITIES.map((l) => l.replace(',100,2000,', ',-100,2000,').replace(',110,2100,', ',-110,2100,')),
    'corrected.csv',
  );
  expect((await engine.planRecipe(corrected.id, file(recipe))).problems).toEqual([
    'Step 1 cannot be applied: No cargo has all the values the step needs: row 1 has -100 in Oil, which cannot be.',
  ]);
});
