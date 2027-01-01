/**
 * Emissions statements of LNG cargoes as an export (SAD decision D-57): when they are offered, the
 * names of their files, what each document says of settings the conformance cases do not use, and
 * that no package is offered with a statement that differs from what was worked out.
 */
import { describe, expect, it } from 'vitest';
import { readPdf, type PdfLayout } from '@tw/formats-pdf';
import { readZip, sha256Hex } from '@tw/io';
import {
  MARINE_FUELS,
  schemas,
  type CargoFigures,
  type CargoStatement,
  type EmissionFactorList,
  type EmissionSettings,
  type ExportManifest,
  type FuelFactors,
  type Step,
  type ValidationCheck,
} from '@tw/model';
import { CTX, datasetOf, inputOf, viewOf } from './__fixtures__/input';
import {
  DEFAULT_WRITERS,
  buildExport,
  planExport,
  profileStatuses,
  statementBaseName,
  type ExportInput,
  type ExportWriters,
  type StatementData,
} from './index';
import { safeBase, statementFileNames } from './names';

const VIEW = viewOf(datasetOf());

const EMISSIONS: EmissionSettings = {
  delivered: { energy: 'c3' },
  sources: [
    { place: 'laden', fuel: 'lng_otto_slow', from: { column: 'c4' }, data: 'primary' },
    { place: 'laden', fuel: 'lng_otto_slow', from: { value: 20, unit: 't' }, data: 'primary', slip: 2.3, co2: 2.7 },
    {
      place: 'ballast',
      fuel: 'lng_otto_slow',
      from: { column: 'c4' },
      data: 'secondary',
      note: 'Noon reports of 2026',
    },
    { place: 'liquefaction', gas: 'co2', from: { value: 1.5, unit: 'kt' }, data: 'secondary' },
  ],
  factors: 'eu-mrv-2023',
  potentials: { set: 'ar5-100' },
};

const STEP: Step = {
  id: 's1',
  seq: 3,
  kind: 'cargo_emissions',
  ...EMISSIONS,
  columns: [{ output: 'total_co2e', name: 'Emissions' }],
};

const FACTORS: FuelFactors = { co2: 2.75, ch4: 0, n2o: 0.00011, slip: 1.7 };

const REGISTER: EmissionFactorList = {
  version: '2027.1',
  sha256: sha256Hex('factors'),
  basis: 'What the factors are.',
  sources: ['Their source.'],
  fuels: MARINE_FUELS.map((id) => ({ id, name: `Fuel ${id}`, about: 'A note.', slips: id.startsWith('lng') })),
  tables: [
    {
      id: 'eu-mrv-2023',
      name: 'the regulation',
      note: 'A note.',
      source: 'Its annex.',
      factors: Object.fromEntries(MARINE_FUELS.map((f) => [f, FACTORS])) as EmissionFactorList['tables'][0]['factors'],
    },
  ],
  potentials: [
    { id: 'ar5-100', name: 'the fifth report', note: 'A note.', ch4: 28, n2o: 265, source: 'its chapter 8' },
  ],
};

/** The figures of a cargo that burned some LNG on both voyages. */
function figures(over: Partial<CargoFigures> = {}): CargoFigures {
  const source = { energy: null, co2: 100, ch4: 1, n2o: 0.01, co2e: 130.65, blank: false };
  return {
    energy: 1000,
    mass: null,
    loaded: null,
    gained: false,
    shrinkage: { transmission: null, liquefaction: null },
    co2e: 1891.95,
    intensity: 1891.95,
    ch4: 3,
    ch4Intensity: 3,
    ch4Share: null,
    secondary: 86.2,
    stages: [
      { stage: 'liquefaction', co2e: 1500, intensity: 1500, ch4: null, secondary: 100 },
      { stage: 'shipping', co2e: 391.95, intensity: 391.95, ch4: 3, secondary: 33.3 },
    ],
    sources: [
      { ...source, amount: 32 },
      { ...source, amount: 20 },
      { ...source, amount: 32 },
      { amount: 1500, energy: null, co2: 1500, ch4: null, n2o: null, co2e: 1500, blank: false },
    ],
    ...over,
  };
}

const cargo = (row: number, name: string, over: Partial<CargoFigures> = {}): CargoStatement => ({
  row,
  cargo: name,
  details: {},
  changes: [],
  figures: figures(over),
  gap: null,
});

function dataOf(cargoes: CargoStatement[], emissions: EmissionSettings = EMISSIONS): StatementData {
  const columns = new Map(VIEW.schema.columns.map((c) => [c.id, c]));
  return {
    statements: {
      datasetId: 'd1',
      name: 'well daily',
      settings: { step: 's1', reporter: 'Example Terminal Ltd', cargo: 'c0', details: {}, rows: null },
      emissions,
      factors: { version: REGISTER.version, sha256: REGISTER.sha256 },
      cargoes,
    },
    columns,
    steps: [0],
    register: REGISTER,
  };
}

const statedInput = (data: StatementData, over: Partial<ExportInput> = {}): ExportInput =>
  inputOf(VIEW, {
    profile: 'emissions-statement',
    baseName: statementBaseName(data.statements),
    steps: [STEP],
    stepDescriptions: ['Calculate Emissions'],
    statements: data,
    ...over,
  });

/** The checks that failed, before the files were packed and then on the package. */
const failing = (checks: ValidationCheck[]) => checks.filter((c) => !c.ok).map((c) => [c.id, c.file, c.detail]);
const twice = (id: string, file: string | undefined, detail: unknown) => [
  [id, file, detail],
  [id, `package:${file}`, detail],
];

/** The lines of a statement in a package, without the footer of each page. */
const linesIn = (bytes: Uint8Array | undefined, file: string): string[] =>
  readPdf(readZip(bytes as Uint8Array).read(file))
    .pages.flatMap((p) => p.texts.map((t) => t.text))
    .filter((t) => !/^(Page \d+ of \d+|Tracewell export \S+, cargo .*)$/.test(t));

const between = (lines: string[], from: string, to: string) => lines.slice(lines.indexOf(from) + 1, lines.indexOf(to));

describe('the emissions statement profile', () => {
  const statusOf = (steps?: Step[]) =>
    profileStatuses(VIEW, VIEW.schema.crs, steps).find((s) => s.profile.id === 'emissions-statement');

  it('needs the step that adds up the emissions, and rows that are still cargoes', () => {
    expect(statusOf([STEP])).toMatchObject({
      available: true,
      profile: { label: 'Emissions statement of each LNG cargo (PDF)', dataExtension: '.pdf' },
    });
    const noStep = {
      available: false,
      reason: 'An emissions statement needs a step that adds up what was emitted for each cargo.',
      fix: 'Add the step with Data › Emissions of LNG cargoes.',
    };
    expect(statusOf()).toMatchObject(noStep);
    const resample: Step = {
      id: 's2',
      seq: 4,
      kind: 'resample',
      time: 'c1',
      interval: 'month',
      by: [],
      aggregations: [],
      gaps: 'omit',
    };
    expect(statusOf([resample])).toMatchObject(noStep);
    expect(statusOf([STEP, resample])).toMatchObject({
      available: false,
      reason: 'The output is resampled, so its rows are no longer cargoes.',
      fix: 'Remove step s2 to state the emissions of the cargoes.',
    });
    expect(planExport(VIEW, 'emissions-statement', null, { steps: [STEP], file: 'one.pdf' }).dataFiles).toEqual([
      { path: 'one.pdf', kind: 'statements', columns: [] },
    ]);
  });

  it('is written from statements that were worked out, and only when every cargo has its figures', async () => {
    const open: CargoStatement = {
      row: 2,
      cargo: 'L-3',
      details: {},
      changes: [],
      figures: null,
      gap: { reason: 'missing', column: 'Choke' },
    };
    const inputs = [
      inputOf(VIEW, { profile: 'emissions-statement', steps: [STEP] }),
      statedInput(dataOf([])),
      statedInput(dataOf([cargo(0, 'L-1'), open])),
    ];
    for (const input of inputs) await expect(buildExport(input, CTX)).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('names each file by its cargo, and by its row too where names would be one file', () => {
    const names = (...cargoes: string[]) => statementFileNames(cargoes.map((c, i) => ({ cargo: c, row: i * 2 })));
    expect(names('L-101', 'L-102')).toEqual(['Emissions statement L-101.pdf', 'Emissions statement L-102.pdf']);
    for (const other of ['l-101', 'L-101', ' L-101 ']) {
      expect(names('L-101', other, 'X')).toEqual([
        'Emissions statement L-101 (row 1).pdf',
        `Emissions statement ${other.trim()} (row 3).pdf`,
        'Emissions statement X (row 5).pdf',
      ]);
    }
    // One letter with its accent, and the letter and the accent: one name on some file systems.
    expect(names('É1', 'E\u03011')[0]).toBe('Emissions statement É1 (row 1).pdf');
    expect(names('2026/11: "A"', '...')).toEqual([
      'Emissions statement 2026_11_ _A_.pdf',
      'Emissions statement export.pdf',
    ]);
    const base = (...cargoes: string[]) =>
      statementBaseName({ name: 'Cargoes 2026', cargoes: cargoes.map((c) => ({ cargo: c })) });
    expect(base('L-101')).toBe('Emissions statement L-101');
    expect(base('L-101', 'L-102')).toBe('Cargoes 2026 emissions statements');
    for (const long of [
      base('n'.repeat(200)),
      statementBaseName({ name: 'n'.repeat(200), cargoes: [{ cargo: 'a' }, { cargo: 'b' }] }),
    ]) {
      expect([long.length, safeBase(long)]).toEqual([80, long]);
    }
    // A file's name takes at most 255 bytes on many systems: a long name is cut, which may make two alike.
    const cut = names(`${'船'.repeat(80)}1`, `${'船'.repeat(80)}2`);
    expect(cut).toEqual([1, 3].map((row) => `Emissions statement ${'船'.repeat(60)} (row ${row}).pdf`));
    expect(new TextEncoder().encode(cut[0]).length).toBeLessThan(255);
  });

  it('gives one statement the checks of a report, and its package the name of the cargo', async () => {
    const input = statedInput(dataOf([cargo(1, 'L-2')]));
    const result = await buildExport(input, CTX);
    const file = 'Emissions statement L-2.pdf';
    expect(failing(result.validation.checks)).toEqual([]);
    expect(result.packageName).toBe('Emissions statement L-2-e_0000abcd.zip');
    expect(result.validation.checks.filter((c) => c.file === file).map((c) => c.id)).toEqual([
      'RB-OPEN',
      'RB-PDF-STRUCTURE',
      'RB-PDF-TEXT',
      'RB-PDF-CONTENT',
    ]);
    expect(result.validation.checks.find((c) => c.id === 'RB-PDF-CONTENT')?.detail).toBe(
      "The report names all 5 checksums: the source files', the emission factors', the units', the rule packs' and the data's.",
    );
    expect(result.manifest.files.find((f) => f.path === file)).toMatchObject({ role: 'data' });
    const { statement } = result.manifest;
    expect(statement?.cargoes).toEqual([{ file, row: 1, cargo: 'L-2', figures: figures() }]);

    const parses = (s: unknown) => schemas.exportManifest.safeParse({ ...result.manifest, statement: s }).success;
    const one = statement?.cargoes[0];
    expect(parses(statement)).toBe(true);
    for (const wrong of [
      { ...statement, cargoes: [] },
      { ...statement, extra: 1 },
      { ...statement, settings: { ...statement?.settings, details: { flag: 'c1' } } },
      { ...statement, settings: { ...statement?.settings, reporter: '' } },
      { ...statement, cargoes: [{ ...one, cargo: '' }] },
      { ...statement, cargoes: [{ ...one, figures: { ...one?.figures, co2e: -1 } }] },
      { ...statement, cargoes: [{ ...one, figures: null }] },
    ]) {
      expect(parses(wrong)).toBe(false);
    }
    // The same export is the same package.
    expect((await buildExport(input, CTX)).packageSha256).toBe(result.packageSha256);
  });

  it('says whose each factor is, and what was not given', async () => {
    const result = await buildExport(statedInput(dataOf([cargo(1, 'L-2')])), CTX);
    const lines = linesIn(result.bytes, 'Emissions statement L-2.pdf');
    // One fuel with the table's factors is one row, whatever it is a source of; its own figures make another.
    expect(between(lines, 'Emission factors and warming potentials', 'Not included').slice(-12).join(' ')).toBe(
      'Fuel lng_otto_slow 2.75 0 0.00011 1.7 ' +
        'Fuel lng_otto_slow 2.7 0 0.00011 2.3 the share unburned and the CO2 factor: own figure',
    );
    const text = lines.join(' ');
    expect(text).toContain(
      'The gases are carbon dioxide (CO2), methane (CH4) and nitrous oxide (N2O). ' +
        'A tonne of methane counts as 28 t of CO2 and a tonne of nitrous oxide as 265 t: the fifth report (its chapter 8).',
    );
    expect(text).toContain('The factors of the fuels are those of the regulation: Its annex. A factor counts for');
    const origins = between(lines, 'Where the figures come from', 'Emission factors and warming potentials').join(' ');
    expect(origins).toContain(
      'Energy delivered Pressure [psia] No. 1 Choke primary not named No. 2 20 t, typed primary',
    );
    expect(origins).toContain('No. 3 Choke secondary Noon reports of 2026 No. 4 1.5 kt, typed secondary not named');
    expect(between(lines, 'Not included', 'Values changed by hand')).toEqual([
      'Production and gathering: no figure was given.',
      'Transmission: no figure was given.',
      'Making and supplying the fuel that the ship burned: its factors count what leaves the ship.',
      'Regasification, distribution and use of the gas once the cargo was delivered.',
      'Offsets and credits: none were counted.',
    ]);
    // Every stage is listed, the ones without a figure too.
    expect(between(lines, 'By stage of the chain', 'What was burned and emitted').join(' ')).toContain(
      'Production and gathering not included Transmission not included Liquefaction, storage and loading 1500.0 1500.000 not given 100.0 %',
    );
    const at = (item: string) => lines[lines.indexOf(item) + 1];
    expect([at('LNG delivered'), at('Methane intensity'), at('Secondary data')]).toEqual([
      'not given',
      '3.0000 kg CH4 for each MMBtu delivered',
      '86.2 % of the total',
    ]);
    expect(text).toContain('Open issues of the dataset: errors 0, warnings 1, notes 0.');
    expect(text).toContain('The dataset was not signed off in Tracewell.');
  });

  it('says so when nothing was emitted, no fuel was burned and no pack has checked the data', async () => {
    const none = { co2e: 0, intensity: 0, ch4: null, secondary: null };
    const data = dataOf(
      [
        cargo(0, 'Empty', {
          ...none,
          ch4Intensity: null,
          stages: [{ stage: 'shipping', ...none }],
          sources: [{ amount: 0, energy: null, co2: null, ch4: null, n2o: null, co2e: 0, blank: true }],
        }),
      ],
      {
        delivered: { energy: 'c3' },
        sources: [{ place: 'voyage', gas: 'co2e', from: { column: 'c4' }, data: 'primary', blank: 'none' }],
      },
    );
    const result = await buildExport(statedInput(data, { rulePacks: [], issues: [] }), CTX);
    expect(failing(result.validation.checks)).toEqual([]);
    const lines = linesIn(result.bytes, 'Emissions statement Empty.pdf');
    const at = (item: string) => lines[lines.indexOf(item) + 1];
    expect([at('Total'), at('Methane'), at('Secondary data')]).toEqual([
      '0.0 t CO2e',
      'not given: a source leaves open how much there was',
      'nothing was emitted',
    ]);
    expect(lines).not.toContain('Methane intensity');
    expect(lines).toContain('none: the cell is empty');
    const text = lines.join(' ');
    expect(text).toContain('No fuel was counted.');
    expect(text).toContain(
      'No warming potential was needed: all that counts was given as carbon dioxide or CO2 equivalent.',
    );
    expect(text).toContain('Both voyages: how much of the CO2 equivalent is methane was not given.');
    expect(text).not.toContain('Making and supplying the fuel');
    expect(text).toContain('No rule pack has checked the dataset.');
  });

  describe('of several cargoes', () => {
    const several = statedInput(dataOf([cargo(0, 'L-1'), cargo(1, 'L-2'), cargo(3, 'L-3')]));
    const files = ['L-1', 'L-2', 'L-3'].map((c) => `Emissions statement ${c}.pdf`);

    it('is one document each, and one set of checks for them all', async () => {
      const result = await buildExport(several, CTX);
      expect(result.ok).toBe(true);
      expect(result.packageName).toBe('well daily emissions statements-e_0000abcd.zip');
      const pages = files.map((f) => readPdf(readZip(result.bytes as Uint8Array).read(f)).pages);
      const lines = pages.flat().reduce((n, p) => n + p.texts.length, 0);
      expect(result.validation.checks.filter((c) => c.file === '3 statements')).toEqual([
        {
          id: 'RB-OPEN',
          file: '3 statements',
          ok: true,
          detail: `Every statement opens as a PDF document; they have ${pages.flat().length} pages in all.`,
        },
        {
          id: 'RB-PDF-STRUCTURE',
          file: '3 statements',
          ok: true,
          detail: 'Each has A4 pages in the standard fonts and the title of its cargo.',
        },
        {
          id: 'RB-PDF-TEXT',
          file: '3 statements',
          ok: true,
          detail: `All ${lines} lines read back as laid out, each in its font, size and place.`,
        },
        {
          id: 'RB-PDF-CONTENT',
          file: '3 statements',
          ok: true,
          detail:
            "Each names all 5 checksums: the source files', the emission factors', the units', the rule packs' and the data's.",
        },
      ]);
      const manifest: ExportManifest = result.manifest;
      expect(manifest.files.filter((f) => f.role === 'data').map((f) => f.path)).toEqual(files);
    });

    /** Writers that change the layouts of the second and third documents, and keep what the first is. */
    const changing = (change: (layout: PdfLayout) => void): ExportWriters => {
      let written = 0;
      return {
        ...DEFAULT_WRITERS,
        pdf: (layout) => {
          const own = structuredClone(layout);
          if (++written > 1) change(own);
          return DEFAULT_WRITERS.pdf(own);
        },
      };
    };

    it('is not offered when a figure in one of them differs', async () => {
      const writers = changing((layout) => {
        for (const i of layout.pages[0]?.items ?? [])
          if (i.kind === 'text' && i.text === '1892.0 t CO2e') i.text = '1.0';
      });
      const result = await buildExport(several, CTX, writers);
      expect([result.ok, result.bytes]).toEqual([false, undefined]);
      expect(failing(result.validation.checks)).toEqual(
        twice(
          'RB-PDF-TEXT',
          files[1],
          expect.stringMatching(/^2 of the statements failed, the first: .* found "1\.0"\.$/),
        ),
      );
    });

    it('is not offered when a statement has the title of another, or cannot be opened', async () => {
      const titled = changing((layout) => {
        layout.info.title = 'Emissions statement: LNG cargo L-1';
      });
      expect(failing((await buildExport(several, CTX, titled)).validation.checks)).toEqual(
        twice('RB-PDF-STRUCTURE', files[1], expect.stringContaining('"Emissions statement: LNG cargo L-2"')),
      );
      let written = 0;
      const broken: ExportWriters = {
        ...DEFAULT_WRITERS,
        pdf: (layout) =>
          ++written === 3 ? new TextEncoder().encode('%PDF-1.7\nnot really') : DEFAULT_WRITERS.pdf(layout),
      };
      const { checks } = (await buildExport(several, CTX, broken)).validation;
      expect(failing(checks)).toEqual(
        twice('RB-OPEN', files[2], expect.stringMatching(/^1 of the statements failed, the first: /)),
      );
      expect(checks.map((c) => c.id)).not.toContain('RB-PDF-TEXT');
    });
  });
});
