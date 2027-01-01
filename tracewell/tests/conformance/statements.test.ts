/**
 * Emissions statements of LNG cargoes (SAD decision D-57) through the engine protocol on every
 * engine: each cargo's figures by stage and by source against exact fractions worked out apart from
 * the engines, a published chain, what later steps, edits and exclusions make of them, the document
 * of each cargo and its package, and every refusal.
 */
import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import type { EngineClient } from '@tw/engine-api';
import { readPdf } from '@tw/formats-pdf';
import { readZip, sha256Hex } from '@tw/io';
import type {
  Calculation,
  CargoFigures,
  CargoStatement,
  DatasetSummary,
  EmissionStatements,
  ExportManifest,
  ExportResult,
  JobHandle,
  StatementSettings,
  StepInput,
  StepResult,
} from '@tw/model';
import { VOYAGE_REPORTS, cargoStep, voyageStep, type EmissionStep } from './emission-cases';
import { idOf } from './gas-cases';
import { PROFILE, defineConformance, newProject } from './harness';
import { STATED_CARGOES, refusedStatements, statementOf } from './statement-cases';

/** The released register of emission factors, as its file holds it. */
const FACTORS = readFileSync(new URL('../../src/emissions/factors-2027.1.json', import.meta.url), 'utf8');

type Refusal = { code: string; message: string; fix: string };

const refusal = (e: unknown): Refusal => {
  const { code, message, fix } = e as Refusal;
  return { code, message, fix };
};

async function importText(engine: EngineClient, lines: readonly string[], name: string): Promise<DatasetSummary> {
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
  return engine.awaitJob<DatasetSummary>(await engine.importFile({ kind: 'bytes', bytes, name }));
}

const apply = async (engine: EngineClient, datasetId: string, s: StepInput, reason = 'For the emissions statement') =>
  engine.awaitJob<StepResult>(await engine.applyStep(datasetId, s, reason));

const stated = async (engine: EngineClient, datasetId: string, settings: unknown) =>
  engine.awaitJob<EmissionStatements>(
    await engine.emissionStatements({ datasetId, settings: settings as StatementSettings }),
  );

const exported = async (engine: EngineClient, datasetId: string, statement: unknown) =>
  engine.awaitJob<ExportResult>(
    await engine.exportData({ datasetId, profile: 'emissions-statement', statement: statement as StatementSettings }),
  );

/** What a refused call says, whether it refuses at once or in its job. */
async function refused(engine: EngineClient, call: Promise<JobHandle>): Promise<unknown> {
  return call.then((h) => engine.awaitJob(h)).then(() => 'no refusal', refusal);
}

const near = (x: number | null | undefined, digits = 9): unknown =>
  x === null || x === undefined ? null : expect.closeTo(x, digits);

const figuresOf = (c: CargoStatement | undefined): CargoFigures => {
  if (c?.figures == null) throw new Error(`no figures of ${c?.cargo}: ${JSON.stringify(c?.gap)}`);
  return c.figures;
};

/** The lines of each page of a PDF, its pages one after another. */
const linesOf = (bytes: Uint8Array): string[] => readPdf(bytes).pages.flatMap((p) => p.texts.map((t) => t.text));

/** The cargoes of a plant, with their emissions added up by step s1. */
async function plant(engine: EngineClient) {
  await newProject(engine);
  const ds = await importText(engine, STATED_CARGOES, 'cargoes.csv');
  const schema = await engine.getSchema(ds.id);
  const step = cargoStep(schema);
  await apply(engine, ds.id, step);
  return { ds, schema, step, id: (name: string) => idOf(schema, name) };
}

defineConformance('statements: what each cargo emitted, by stage and by source', async (engine) => {
  const { ds, schema, step, id } = await plant(engine);
  const edit = (rowId: number, column: string, text: string, reason: string) =>
    engine.decide({ kind: 'edit_cell', datasetId: ds.id, rowId, columnId: id(column), value: { text }, reason });
  await edit(2, 'Vessel', 'Example Ship Two', 'Named so in the bill of lading');
  await edit(2, 'Gas laden', '1302', 'Read from the noon reports');
  const head = (await engine.getProject()).auditHead;
  const settings = statementOf(schema, { reporter: '  Example Terminal Ltd\n' });
  const all = await stated(engine, ds.id, settings);
  const { columns: _columns, kind: _kind, ...emissions } = step;
  expect(all).toMatchObject({
    datasetId: ds.id,
    name: 'cargoes',
    settings: { ...settings, reporter: 'Example Terminal Ltd' },
    emissions,
    factors: { version: '2027.1', sha256: sha256Hex(FACTORS) },
  });
  expect(Object.keys(all.settings.details)).toEqual([
    'vessel',
    'imo_number',
    'load_port',
    'loaded_on',
    'discharge_port',
    'delivered_on',
  ]);
  // Nothing was recorded.
  expect((await engine.getProject()).auditHead).toEqual(head);

  expect(all.cargoes.map((c) => [c.row, c.cargo, c.gap])).toEqual([
    [0, 'L-101', null],
    [1, 'L-102', null],
    [2, 'L-103', null],
    [3, 'L-104', { reason: 'impossible', column: 'Plant factor', value: 0.92 }],
    [4, 'L-105', null],
    [5, 'L-106', { reason: 'impossible', column: 'Gas in ballast', value: -12 }],
  ]);
  const [first, second, third, fourth, fifth] = all.cargoes;
  expect(first?.details).toEqual({
    vessel: 'Example Ship One',
    imo_number: '9000001',
    load_port: 'North Terminal',
    loaded_on: '2026-11-02',
    discharge_port: 'West Harbour',
    delivered_on: '2026-11-16 05:40:00 UTC',
  });
  expect([second?.details.vessel, fourth?.details.delivered_on]).toEqual([null, null]);

  const gas = (...x: (number | null)[]) => ({ co2: near(x[0]), ch4: near(x[1]), n2o: near(x[2]), co2e: near(x[3], 6) });
  const of = (amount: number, energy: number | null, ...x: (number | null)[]) => ({
    amount: near(amount),
    energy: near(energy, 6),
    ...gas(...x),
    blank: false,
  });
  const stage = (name: string, co2e: number, intensity: number, ch4: number, secondary: number) => ({
    stage: name,
    co2e: near(co2e, 4),
    intensity: near(intensity, 6),
    ch4: near(ch4, 6),
    secondary,
  });
  expect(figuresOf(first)).toEqual({
    energy: 3_640_000,
    mass: 70_000,
    loaded: 3_710_000,
    gained: false,
    shrinkage: { transmission: 1.02, liquefaction: 1.09 },
    co2e: near(44_335.15626, 6),
    intensity: near(12.179987984),
    ch4: near(214.075054),
    ch4Intensity: near(0.0588118, 7),
    ch4Share: near(0.305822, 6),
    secondary: near(30.537791, 6),
    stages: [
      stage('production', 9_899.4672, 2.719634, 74.246004, 100),
      stage('transmission', 3_639.51, 0.999865, 48.5268, 100),
      stage('liquefaction', 21_500, 5.906593, 30.5, 0),
      stage('shipping', 9_296.17906, 2.553895, 60.80225, 0),
    ],
    sources: [
      of(2.4, 4_124_778, null, null, null, 9_899.4672),
      of(0.018, 4_124_778, null, 74.246004, null, null),
      of(0.9, 4_043_900, null, null, null, 3_639.51),
      of(0.012, 4_043_900, null, 48.5268, null, null),
      of(21_500, null, null, null, null, 21_500),
      of(30.5, null, null, 30.5, null, null),
      of(45, null, 144.27, 0.00225, 0.0081, 146.4795),
      of(1_150, null, 3_108.7375, 19.55, 0.1243495, 3_689.0901175),
      of(1_380, null, 3_730.485, 23.46, 0.1492194, 4_426.908141),
      of(210, null, 529.9434, 16.59, 0.0212751, 1_000.1013015),
      of(1.2, null, null, 1.2, null, 33.6),
    ],
  });
  // An empty cell that the step reads as none is said to be one.
  const { sources } = figuresOf(second);
  expect(sources.map((s) => s.blank)).toEqual(Array.from({ length: 11 }, (_, i) => i === 6 || i === 10));
  expect(sources[6]).toEqual({ amount: 0, energy: null, co2: 0, ch4: 0, n2o: 0, co2e: 0, blank: true });
  expect(figuresOf(third)).toMatchObject({
    co2e: near(45_064.330964, 4),
    intensity: near(12.329502, 6),
    ch4: near(221.173, 6),
    secondary: near(32.003156, 6),
  });
  // This one delivered more than was loaded.
  expect(all.cargoes.map((c) => c.figures?.gained)).toEqual([false, false, false, undefined, true, undefined]);
  expect(figuresOf(fifth).energy).toBeGreaterThan(figuresOf(fifth).loaded as number);

  // What was changed by hand behind a statement, in the order of the log.
  expect(all.cargoes.map((c) => c.changes.length)).toEqual([0, 0, 2, 0, 0, 0]);
  const seqs = third?.changes.map((c) => c.seq) ?? [];
  expect(third?.changes).toEqual([
    { column: 'Vessel', seq: seqs[0], reason: 'Named so in the bill of lading' },
    { column: 'Gas laden', seq: seqs[1], reason: 'Read from the noon reports' },
  ]);
  const { items } = await engine.listAudit({ action: ['cell.edit'] });
  expect(new Map(items.map((e) => [e.seq, e.reason]))).toEqual(new Map(third?.changes.map((c) => [c.seq, c.reason])));

  // Without the details, only the figures are behind a statement; an edit of a name is not.
  const plain = await stated(engine, ds.id, statementOf(schema, { details: {}, rows: [4, 2] }));
  expect(plain.settings.rows).toEqual([4, 2]);
  expect(plain.cargoes.map((c) => [c.cargo, c.details, c.changes.map((x) => x.column)])).toEqual([
    ['L-103', {}, ['Gas laden']],
    ['L-105', {}, []],
  ]);
  expect(plain.cargoes[0]?.figures).toEqual(third?.figures);
});

defineConformance('statements: the figures are those of the step, whatever later steps do', async (engine) => {
  const { ds, schema, id } = await plant(engine);
  const before = await stated(engine, ds.id, statementOf(schema));
  await apply(engine, ds.id, { kind: 'convert_unit', columnId: id('Delivered'), toUnit: 'GJ', mode: 'replace' });
  await apply(engine, ds.id, { kind: 'convert_unit', columnId: id('Gas laden'), toUnit: 'kg', mode: 'replace' });
  const intensity = `${id('Delivered')}~emissions___total_intensity`;
  await apply(engine, ds.id, { kind: 'filter', predicate: { column: intensity, op: 'lt', value: 12.15 } });
  await engine.decide({ kind: 'exclude_rows', datasetId: ds.id, rows: [4], reason: 'Loaded figure in dispute' });
  const after = await stated(engine, ds.id, statementOf(schema));
  expect(after.cargoes).toEqual([before.cargoes[1]]);

  // A column that an earlier step made is read as that step made it, with the edits behind it.
  const other = await importText(
    engine,
    [
      'Name,Energy (GJ),Loss (%),Fuel (t),Nr',
      'A,3800000,2,1500,7',
      'B/1,3750000,2.5,1600,8',
      'b?1,3900000,2,1400,9.5',
      ',3900000,2,1400,10',
    ],
    'made.csv',
  );
  const columns = await engine.getSchema(other.id);
  const [name, energy, loss, fuel, nr] = ['Name', 'Energy', 'Loss', 'Fuel', 'Nr'].map((n) => idOf(columns, n));
  const calculate = (name: string, expression: Calculation): StepInput => ({ kind: 'calculate', name, expression });
  await apply(
    engine,
    other.id,
    calculate('Delivered', { op: 'multiply', left: { column: energy as string }, right: { value: 0.98 } }),
  );
  await apply(engine, other.id, { kind: 'convert_unit', columnId: loss as string, toUnit: 'ppm', mode: 'replace' });
  const delivered = idOf(await engine.getSchema(other.id), 'Delivered');
  const { step: emitted } = await apply(engine, other.id, {
    kind: 'cargo_emissions',
    delivered: { energy: delivered },
    sources: [
      { place: 'laden', fuel: 'lng_diesel_slow', from: { column: fuel as string }, data: 'primary' },
      {
        place: 'liquefaction',
        gas: 'co2e',
        per: 'delivered',
        from: { value: 5.5, unit: 'gCO2e/MJ' },
        data: 'secondary',
      },
    ],
    factors: 'imo-lca-2024',
    potentials: { set: 'ar6-100' },
    columns: [{ output: 'total_intensity', name: 'Intensity' }],
  });
  await engine.decide({
    kind: 'edit_cell',
    datasetId: other.id,
    rowId: 1,
    columnId: energy as string,
    value: { text: '3760000' },
    reason: 'Certificate of quantity',
  });
  const made = await stated(engine, other.id, {
    step: emitted?.id,
    reporter: 'Seller',
    cargo: name,
    details: { imo_number: nr },
    rows: null,
  });
  const btu = 1.055_055_852_62;
  expect(made.cargoes.map((c) => [c.cargo, c.details, c.gap])).toEqual([
    ['A', { imo_number: '7' }, null],
    ['B/1', { imo_number: '8' }, null],
    ['b?1', { imo_number: '9.5' }, null],
    ['', { imo_number: '10' }, { reason: 'missing', column: 'Name' }],
  ]);
  expect(made.cargoes[1]?.changes).toMatchObject([{ column: 'Energy', reason: 'Certificate of quantity' }]);
  const figures = figuresOf(made.cargoes[1]);
  expect(figures).toMatchObject({
    energy: near((3_760_000 * 0.98) / btu, 4),
    mass: null,
    loaded: null,
    gained: false,
    shrinkage: { transmission: null, liquefaction: null },
    // The plant's figure leaves open how much of it is methane.
    ch4: null,
    ch4Intensity: null,
    ch4Share: null,
  });
  // 1,600 t of LNG of which 0.15 % slips, with the potentials of the sixth report; 5.5 g for each MJ.
  const burned = 1600 * 0.9985;
  const ship = burned * 2.75 + 2.4 * 29.8 + burned * 0.000_11 * 273;
  const chain = 3_760_000 * 0.98 * 5.5e-3;
  expect(figures.stages).toEqual([
    {
      stage: 'liquefaction',
      co2e: near(chain, 6),
      intensity: near(5.5 * btu, 9),
      ch4: null,
      secondary: 100,
    },
    {
      stage: 'shipping',
      co2e: near(ship, 6),
      intensity: near((ship / figures.energy) * 1000, 9),
      ch4: near(2.4),
      secondary: 0,
    },
  ]);

  // The document names the steps behind the figures, and not the one that is not.
  const result = await exported(engine, other.id, { ...made.settings, rows: [2, 1] });
  expect(result.ok).toBe(true);
  expect(result.packageName).toMatch(/^made emissions statements-e_[0-9a-f]{8}\.zip$/);
  // B/1 and b?1 would be one file for some file systems.
  const files = ['Emissions statement B_1 (row 2).pdf', 'Emissions statement b_1 (row 3).pdf'];
  expect(result.manifest.files.filter((f) => f.role === 'data').map((f) => f.path)).toEqual(files);
  const lines = linesOf(readZip(result.bytes as Uint8Array).read(files[0] as string));
  const steps = lines.slice(lines.indexOf('Steps behind the figures'), lines.indexOf('Source files')).join(' ');
  expect(steps).toMatch(/^Steps behind the figures No\. Step 1 Calculate Delivered .* 3 Calculate Intensity for/);
  expect(steps).not.toContain('ppm');
  expect(
    await refused(
      engine,
      engine.exportData({ datasetId: other.id, profile: 'emissions-statement', statement: made.settings }),
    ),
  ).toEqual({
    code: 'INVALID_INPUT',
    message: 'Row 4 has no value in Name, so there is no statement of it.',
    fix: 'Put the value right, or leave the cargo out of the statements.',
  });
});

defineConformance('statements: a published chain, and whole voyages', async (engine) => {
  await newProject(engine);
  // The worked example of the SGE Methodology, sections 2.6 and 10.4: 2.0 MMBtu delivered of 2.2 loaded, and
  // what each stage emitted for each unit that left it. Added up as they are the intensities would give 8.71.
  const chain = await importText(
    engine,
    [
      'Cargo,Delivered (MMBtu),Loaded (MMBtu),Production (kgCO2e/MMBtu),Pipeline (kgCO2e/MMBtu),Plant (kgCO2e/MMBtu),Ship (kgCO2e/MMBtu),In pipe,Out of pipe,In plant,Out of plant',
      `Example,2.0,2.2,2,${2 / 2.8},5,1,3,2.8,2.8,2.5`,
    ],
    'sge.csv',
  );
  const schema = await engine.getSchema(chain.id);
  const id = (n: string) => idOf(schema, n);
  const ratio = async (name: string, left: string, right: string): Promise<string> => {
    const expression: Calculation = { op: 'divide', left: { column: id(left) }, right: { column: id(right) } };
    await apply(engine, chain.id, { kind: 'calculate', name, expression });
    return idOf(await engine.getSchema(chain.id), name);
  };
  const pipe = await ratio('Pipeline shrinkage', 'In pipe', 'Out of pipe');
  const plantFactor = await ratio('Plant shrinkage', 'In plant', 'Out of plant');
  const stage = (place: string, column: string, per: string) => ({
    place,
    gas: 'co2e',
    per,
    from: { column: id(column) },
    data: 'secondary',
  });
  await apply(engine, chain.id, {
    kind: 'cargo_emissions',
    delivered: { energy: id('Delivered') },
    loaded: id('Loaded'),
    sources: [
      stage('production', 'Production', 'leaving'),
      stage('transmission', 'Pipeline', 'leaving'),
      stage('liquefaction', 'Plant', 'leaving'),
      stage('voyage', 'Ship', 'delivered'),
    ],
    shrinkage: { transmission: { column: pipe }, liquefaction: { column: plantFactor } },
    columns: [{ output: 'total_intensity', name: 'Intensity' }],
  } as EmissionStep);
  const { cargoes } = await stated(engine, chain.id, {
    step: 's3',
    reporter: 'Example',
    cargo: id('Cargo'),
    details: {},
    rows: null,
  });
  const f = figuresOf(cargoes[0]);
  expect(f.stages.map((s) => [s.stage, s.intensity.toFixed(2)])).toEqual([
    ['production', '2.64'],
    ['transmission', '0.88'],
    ['liquefaction', '5.50'],
    ['shipping', '1.00'],
  ]);
  expect([(f.co2e * 1000).toFixed(2), f.intensity.toFixed(2), f.secondary]).toEqual(['20.04', '10.02', 100]);
  const shrinkage = [f.shrinkage.transmission, f.shrinkage.liquefaction].map((x) => x?.toFixed(2));
  expect(shrinkage).toEqual(['1.07', '1.12']);

  // Whole voyages by gas, and one figure for everything before the loading.
  const voyages = await importText(engine, VOYAGE_REPORTS, 'voyages.csv');
  const reported = await engine.getSchema(voyages.id);
  const { step: counted } = await apply(engine, voyages.id, voyageStep(reported));
  const settings = { step: counted?.id, reporter: 'Operator', cargo: idOf(reported, 'Voyage'), details: {}, rows: [1] };
  const result = await exported(engine, voyages.id, settings);
  expect(result.ok).toBe(true);
  expect(result.packageName).toMatch(/^Emissions statement 032-e_[0-9a-f]{8}\.zip$/);
  const lines = linesOf(readZip(result.bytes as Uint8Array).read('Emissions statement 032.pdf'));
  const text = lines.join('\n');
  const between = (from: string, to: string) => lines.slice(lines.indexOf(from) + 1, lines.indexOf(to));
  expect(between('By stage of the chain', 'What was burned and emitted').slice(-15)).toEqual([
    ...['Everything before the loading', '33080.2', '9.179', 'not given', '100.0 %'],
    ...['Shipping', '9997.0', '2.774', '91.800', '0.0 %'],
    ...['Total', '43077.2', '11.953', 'not given', '76.8 %'],
  ]);
  expect(between('Not included', 'Values changed by hand')).toEqual([
    'Everything before the loading: how much of the CO2 equivalent is methane was not given.',
    'Regasification, distribution and use of the gas once the cargo was delivered.',
    'Offsets and credits: none were counted.',
  ]);
  expect(text).toContain(
    'A tonne of methane counts as 29.8 t of CO2 and a tonne of nitrous oxide as 273 t: figures typed in the step.',
  );
  expect(text).toContain('No fuel was counted.');
  expect(text).toContain('not given: a source leaves open how much there was');
});

defineConformance('statements: a document for each cargo, and the record of them all', async (engine) => {
  const { ds, schema } = await plant(engine);
  await engine.awaitJob(await engine.runChecks(ds.id));
  await engine.setProfile({ id: 'u_rev', name: 'Reviewer', role: 'Reviewer' });
  await engine.decide({
    kind: 'sign_off',
    datasetId: ds.id,
    status: 'approved',
    reason: 'Checked against the papers of each cargo',
  });
  await engine.setProfile({ ...PROFILE });
  const settings = statementOf(schema, { rows: [4, 0, 1] });
  const result = await exported(engine, ds.id, settings);
  expect(result.validation.checks.filter((c) => !c.ok)).toEqual([]);
  expect(result.packageName).toMatch(/^cargoes emissions statements-e_[0-9a-f]{8}\.zip$/);
  const zip = readZip(result.bytes as Uint8Array);
  const files = ['L-101', 'L-102', 'L-105'].map((c) => `Emissions statement ${c}.pdf`);
  expect(zip.paths().sort()).toEqual(
    ['CHECKSUMS.sha256', ...files, 'README.txt', 'audit.jsonl', 'issues.csv', 'manifest.json'].sort(),
  );
  const manifest = JSON.parse(new TextDecoder().decode(zip.read('manifest.json'))) as ExportManifest;
  const { cargoes, factors } = await stated(engine, ds.id, settings);
  expect(manifest.profile).toBe('emissions-statement');
  expect(manifest.statement).toEqual({
    settings,
    factors,
    cargoes: cargoes.map((c, i) => ({ file: files[i], row: c.row, cargo: c.cargo, figures: c.figures })),
  });
  // One set of checks for all three documents, before and after they are packed.
  const named = ['RB-OPEN', 'RB-PDF-STRUCTURE', 'RB-PDF-TEXT', 'RB-PDF-CONTENT'];
  expect(manifest.validation.checks.map((c) => [c.id, c.file])).toEqual(named.map((c) => [c, '3 statements']));
  expect(manifest.validation.checks[0]?.detail).toBe(
    'Every statement opens as a PDF document; they have 9 pages in all.',
  );
  const readme = new TextDecoder().decode(zip.read('README.txt'));
  expect(readme).toContain(
    [
      'EMISSIONS STATEMENTS (3)',
      '  One PDF for each cargo, by step s1, stated by Example Terminal Ltd.',
      '  Each can be sent on by itself and holds nothing of the other cargoes; this package holds them all.',
      `  Emission factors: 2027.1  SHA-256 ${factors.sha256}`,
      '  Emissions statement L-101.pdf: L-101, row 1, 44335.2 t CO2e, 12.180 kg CO2e/MMBtu',
      '  Emissions statement L-102.pdf: L-102, row 2, 43578.1 t CO2e, 12.092 kg CO2e/MMBtu',
      '  Emissions statement L-105.pdf: L-105, row 5, 44070.2 t CO2e, 11.831 kg CO2e/MMBtu',
      '  No independent party has verified them. manifest.json holds their figures in full.',
    ].join('\n'),
  );

  const pdf = zip.read(files[1] as string);
  expect(readPdf(pdf).info).toMatchObject({
    Title: 'Emissions statement: LNG cargo L-102',
    Author: 'Example Terminal Ltd',
    Subject: `Tracewell export ${result.exportId} of dataset ${ds.id}, row 2`,
  });
  const lines = linesOf(pdf);
  const at = (item: string) => lines[lines.indexOf(item) + 1];
  expect(lines.slice(0, 2)).toEqual(['Emissions statement: LNG cargo L-102', 'Stated by Example Terminal Ltd']);
  expect([at('Vessel'), at('IMO number'), at('Delivered on')]).toEqual([
    'not given',
    '9000002',
    '2026-11-21 22:15:30 UTC',
  ]);
  expect([at('Energy delivered'), at('LNG delivered'), at('Gross calorific value')]).toEqual([
    '3604000 MMBtu by gross calorific value',
    '69350.0 t',
    '51.968 MMBtu/t',
  ]);
  expect([at('Intensity'), at('Methane intensity')]).toEqual([
    '12.092 kg CO2e for each MMBtu delivered',
    '0.0581 kg CH4 for each MMBtu delivered, 0.302 % of the LNG delivered by mass',
  ]);
  // Its pilot oil and its mast have empty cells.
  expect(lines.filter((l) => l === 'none: the cell is empty')).toHaveLength(2);
  const text = lines.join(' ');
  expect(text).toContain('Sign-off of the dataset: approved by Reviewer (Reviewer)');
  expect(text).toContain('No value behind this statement was changed by hand.');
  for (const sha of [factors.sha256, manifest.unitRegistry.sha256, manifest.dataset.viewDigest, ds.source.fileId]) {
    expect(lines).toContain(sha);
  }
  // Nothing of the other cargoes, whose statements go to other buyers.
  for (const other of ['L-101', 'L-103', 'L-104', 'L-105', 'L-106', 'Example Ship', '44335', '9000001']) {
    expect(text, other).not.toContain(other);
  }
  expect(linesOf(zip.read(files[2] as string))).toContain(
    'By these figures more energy was delivered than was loaded.',
  );
  expect(text).not.toContain('more energy was delivered');

  // The export is recorded; what it stated is in its manifest.
  const { items } = await engine.listAudit({ action: ['export.create'] });
  expect(items).toHaveLength(1);
  expect((await engine.getProject()).exports.at(-1)).toMatchObject({
    profile: 'emissions-statement',
    datasetId: ds.id,
  });
});

defineConformance('statements: what is refused', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, STATED_CARGOES, 'cargoes.csv');
  const schema = await engine.getSchema(ds.id);
  const settings = statementOf(schema);
  const status = async () =>
    (await engine.listExportProfiles(ds.id)).find((s) => s.profile.id === 'emissions-statement');
  const noStep = {
    reason: 'An emissions statement needs a step that adds up what was emitted for each cargo.',
    fix: 'Add the step with Data › Emissions of LNG cargoes.',
  };
  expect(await status()).toMatchObject({ available: false, ...noStep });
  expect(
    await refused(engine, engine.exportData({ datasetId: ds.id, profile: 'emissions-statement', statement: settings })),
  ).toEqual({ code: 'EXPORT_REFUSED', message: noStep.reason, fix: noStep.fix });

  await apply(engine, ds.id, cargoStep(schema));
  await apply(engine, ds.id, {
    kind: 'filter',
    predicate: { column: idOf(schema, 'Cargo'), op: 'ne', value: 'L-104' },
  } as StepInput);
  expect(await status()).toMatchObject({ available: true, substitutions: [] });
  for (const r of refusedStatements(schema)) {
    const said = { code: r.code ?? 'INVALID_INPUT', message: r.message, fix: r.fix };
    const asked = { ...settings, ...r.settings } as StatementSettings;
    expect(await refused(engine, engine.emissionStatements({ datasetId: ds.id, settings: asked })), r.what).toEqual(
      said,
    );
    expect(
      await refused(engine, engine.exportData({ datasetId: ds.id, profile: 'emissions-statement', statement: asked })),
      r.what,
    ).toEqual(said);
  }
  expect(await refused(engine, engine.emissionStatements({ datasetId: 'd9', settings }))).toEqual({
    code: 'NOT_FOUND',
    message: 'There is no dataset d9 in this project.',
    fix: 'Choose a listed dataset.',
  });
  expect(await refused(engine, engine.exportData({ datasetId: ds.id, profile: 'emissions-statement' }))).toEqual({
    code: 'INVALID_INPUT',
    message: 'An emissions statement needs the step it follows, who states it and the column that names each cargo.',
    fix: 'Make the statements with Reports › Emissions statements of LNG cargoes, and export them there.',
  });
  // A cargo that lacks a value has no statement, and is not left out without a word.
  expect(
    await refused(engine, engine.exportData({ datasetId: ds.id, profile: 'emissions-statement', statement: settings })),
  ).toEqual({
    code: 'INVALID_INPUT',
    message: 'The cargo L-103 in row 3 has no value in Gas laden, so there is no statement of it.',
    fix: 'Put the value right, or leave the cargo out of the statements.',
  });
  expect(
    await refused(
      engine,
      engine.exportData({ datasetId: ds.id, profile: 'emissions-statement', statement: { ...settings, rows: [5] } }),
    ),
  ).toEqual({
    code: 'INVALID_INPUT',
    message: 'The cargo L-106 in row 6 has -12 in Gas in ballast, which cannot be, so there is no statement of it.',
    fix: 'Put the value right, or leave the cargo out of the statements.',
  });

  // A reviewer may look at the statements, and only an analyst exports them.
  await engine.setProfile({ id: 'u_rev', name: 'Reviewer', role: 'Reviewer' });
  expect((await stated(engine, ds.id, settings)).cargoes).toHaveLength(5);
  expect(
    await refused(engine, engine.exportData({ datasetId: ds.id, profile: 'emissions-statement', statement: settings })),
  ).toMatchObject({ code: 'ROLE_NOT_ALLOWED' });
  await engine.setProfile({ ...PROFILE });

  // Rows that are weeks are no cargoes.
  await apply(engine, ds.id, {
    kind: 'resample',
    time: idOf(schema, 'Loaded on'),
    interval: 'month',
    by: [],
    aggregations: [{ column: idOf(schema, 'Delivered'), method: 'sum' }],
    gaps: 'omit',
  });
  const resampled = {
    message: 'The output is resampled, so its rows are no longer cargoes.',
    fix: 'Remove step s3 to state the emissions of the cargoes.',
  };
  expect(await refused(engine, engine.emissionStatements({ datasetId: ds.id, settings }))).toEqual({
    code: 'INVALID_INPUT',
    ...resampled,
  });
  expect(await status()).toMatchObject({ available: false, reason: resampled.message, fix: resampled.fix });
  await engine.removeStep(ds.id, 's3', 'Not needed');
  await apply(engine, ds.id, {
    kind: 'filter',
    predicate: { column: idOf(schema, 'Cargo'), op: 'eq', value: 'L-999' },
  } as StepInput);
  expect(await refused(engine, engine.emissionStatements({ datasetId: ds.id, settings }))).toEqual({
    code: 'INVALID_INPUT',
    message: 'The output has no rows, so there is no cargo to state.',
    fix: 'Look at the filters and the excluded rows.',
  });

  // A geometry says nothing of a cargo.
  const feature = (cargo: string, x: number) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [x, 52] },
    properties: { Cargo: cargo, 'Delivered (MMBtu)': 3_000_000, 'Oil (t)': 100 },
  });
  const bytes = new TextEncoder().encode(
    JSON.stringify({ type: 'FeatureCollection', features: [feature('A', 1.5), feature('B', 2.5)] }),
  );
  const mapped = await engine.awaitJob<DatasetSummary>(
    await engine.importFile({ kind: 'bytes', bytes, name: 'mapped.geojson' }),
  );
  const shape = await engine.getSchema(mapped.id);
  const { step: burned } = await apply(engine, mapped.id, {
    kind: 'cargo_emissions',
    delivered: { energy: idOf(shape, 'Delivered') },
    sources: [{ place: 'laden', fuel: 'hfo', from: { column: idOf(shape, 'Oil') }, data: 'primary' }],
    factors: 'imo-lca-2024',
    potentials: { set: 'ar5-100' },
    columns: [{ output: 'total_co2e', name: 'Emissions' }],
  });
  const geometry = shape.geometryColumn as string;
  const name = shape.columns.find((c) => c.id === geometry)?.name;
  const ofMapped = (details: StatementSettings['details']) =>
    ({ step: burned?.id, reporter: 'Seller', cargo: idOf(shape, 'Cargo'), details, rows: null }) as StatementSettings;
  expect((await stated(engine, mapped.id, ofMapped({}))).cargoes.map((c) => c.cargo)).toEqual(['A', 'B']);
  expect(
    await refused(
      engine,
      engine.emissionStatements({ datasetId: mapped.id, settings: ofMapped({ load_port: geometry }) }),
    ),
  ).toEqual({
    code: 'INVALID_INPUT',
    message: `${name} holds geometries, which say nothing of a cargo in a statement.`,
    fix: 'Choose another column.',
  });
});
