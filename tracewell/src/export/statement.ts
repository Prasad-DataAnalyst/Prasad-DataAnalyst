/**
 * The emissions statement of one LNG cargo (SAD decision D-57), a document that can be sent on by
 * itself: which cargo it is and who states it, what was emitted until it was delivered, by stage of
 * the chain and by source, where each figure comes from, the factors and warming potentials that were
 * followed, what is left out, the values changed by hand and the files it all rests on. It holds
 * nothing of the other cargoes. The native engine sets out the same document
 * (crates/tracewell-engine/src/statement.rs).
 */
import type { PdfReportDoc, PdfSection } from '@tw/formats-pdf';
import {
  CARGO_DETAILS,
  canonicalNumber,
  conventionsText,
  listedStages,
  signOffText,
  type CargoDetail,
  type CargoFigures,
  type CargoStatement,
  type ColumnId,
  type EmissionAmount,
  type EmissionGas,
  type EmissionPlace,
  type EmissionSource,
  type EmissionStage,
  type ExportedStatements,
  type FuelBurned,
  type ShrinkageFactor,
  type StatedSource,
} from '@tw/model';
import type { ExportInput } from './build';
import { decimalText } from './decimal';
import { checksum, column, itemTable, table } from './pdf-parts';
import { headerFor } from './profiles';
import type { StatementData } from './statement-data';

const DETAIL_NAMES: Readonly<Record<CargoDetail, string>> = {
  vessel: 'Vessel',
  imo_number: 'IMO number',
  load_port: 'Load port',
  loaded_on: 'Loaded on',
  discharge_port: 'Discharge port',
  delivered_on: 'Delivered on',
};

const STAGE_NAMES: Readonly<Record<EmissionStage, string>> = {
  production: 'Production and gathering',
  transmission: 'Transmission',
  liquefaction: 'Liquefaction, storage and loading',
  before_loading: 'Everything before the loading',
  shipping: 'Shipping',
};

const PLACE_NAMES: Readonly<Record<EmissionPlace, string>> = {
  ...STAGE_NAMES,
  ballast: 'Ballast voyage',
  laden: 'Laden voyage',
  voyage: 'Both voyages',
};

const GAS_NAMES: Readonly<Record<EmissionGas, string>> = {
  co2: 'CO2',
  ch4: 'Methane',
  n2o: 'Nitrous oxide',
  co2e: 'CO2 equivalent',
  ch4_of_co2e: 'Methane that the CO2 equivalent already holds',
};

/** Tonnes of CO₂ equivalent and of LNG, and shares in %, to the tenth; everything else here to three digits. */
const tenth = (x: number): string => decimalText(x, 1);
const three = (x: number): string => decimalText(x, 3);
const whole = (x: number): string => decimalText(x, 0);
const orBlank = (x: number | null, text: (x: number) => string): string => (x === null ? '' : text(x));

/** A name as it begins a cell. */
const begun = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1);

/** A fuel the ship burned with the factors that count for it: two sources of one fuel may differ in them. */
interface CountedFuel {
  name: string;
  co2: number;
  ch4: number;
  n2o: number;
  slip: number;
  /** What the step gives in place of the table's factors. */
  given: string;
}

function countedFuel(x: FuelBurned, data: StatementData): CountedFuel {
  const { fuels, tables } = data.register;
  const factors = tables.find((t) => t.id === data.statements.emissions.factors)?.factors[x.fuel];
  const given = [
    ...(x.slip === undefined ? [] : ['the share unburned']),
    ...(x.co2 === undefined ? [] : ['the CO2 factor']),
  ];
  return {
    name: begun(fuels.find((f) => f.id === x.fuel)?.name ?? x.fuel),
    co2: x.co2 ?? factors?.co2 ?? 0,
    ch4: factors?.ch4 ?? 0,
    n2o: factors?.n2o ?? 0,
    slip: x.slip ?? factors?.slip ?? 0,
    given: given.length === 0 ? '' : `${given.join(' and ')}: own figure`,
  };
}

/** The fuels of the sources, each set of factors once, in the order of the sources. */
function countedFuels(data: StatementData): CountedFuel[] {
  const seen = new Map<string, CountedFuel>();
  for (const x of data.statements.emissions.sources) {
    if (!('fuel' in x)) continue;
    const fuel = countedFuel(x, data);
    const key = [x.fuel, fuel.co2, fuel.slip, fuel.given].join(' ');
    if (!seen.has(key)) seen.set(key, fuel);
  }
  return [...seen.values()];
}

/** What a source is, as the document names it. */
function sourceName(x: EmissionSource, data: StatementData): string {
  return 'fuel' in x ? countedFuel(x, data).name : GAS_NAMES[x.gas];
}

/** A source's amount for the cargo, and the energy that a figure for each unit of energy is for. */
function amountText(x: EmissionSource, stated: StatedSource): string {
  const { amount, energy, blank } = stated;
  if (blank) return 'none: the cell is empty';
  if (energy === null) return `${three(amount)} t`;
  const what = 'gas' in x && x.gas === 'co2e' ? 'kg CO2e' : 'kg';
  const which = 'gas' in x && x.per === 'leaving' ? 'that left the stage' : 'delivered';
  return `${decimalText(amount, 4)} ${what}/MMBtu of the ${whole(energy)} MMBtu ${which}`;
}

function cargoRows(c: CargoStatement, f: CargoFigures, data: StatementData): string[][] {
  const { settings } = data.statements;
  return [
    ['Cargo', c.cargo],
    ...CARGO_DETAILS.filter((d) => settings.details[d] !== undefined).map((d) => [
      DETAIL_NAMES[d],
      c.details[d] ?? 'not given',
    ]),
    ['Energy delivered', `${whole(f.energy)} MMBtu by gross calorific value`],
    ...(f.mass === null
      ? [['LNG delivered', 'not given']]
      : [
          ['LNG delivered', `${tenth(f.mass)} t`],
          ['Gross calorific value', `${three(f.energy / f.mass)} MMBtu/t`],
        ]),
    ...(f.loaded === null ? [] : [['Energy loaded', `${whole(f.loaded)} MMBtu by gross calorific value`]]),
  ];
}

const secondaryText = (x: number | null): string =>
  x === null ? 'nothing was emitted' : x === 0 ? 'none' : `${tenth(x)} % of the total`;

function totalRows(f: CargoFigures): string[][] {
  const share = f.ch4Share === null ? '' : `, ${three(f.ch4Share)} % of the LNG delivered by mass`;
  return [
    ['Total', `${tenth(f.co2e)} t CO2e`],
    ['Intensity', `${three(f.intensity)} kg CO2e for each MMBtu delivered`],
    ...(f.ch4 === null
      ? [['Methane', 'not given: a source leaves open how much there was']]
      : [
          ['Methane', `${three(f.ch4)} t CH4, which the total holds`],
          [
            'Methane intensity',
            `${orBlank(f.ch4Intensity, (x) => decimalText(x, 4))} kg CH4 for each MMBtu delivered${share}`,
          ],
        ]),
    ['Secondary data', secondaryText(f.secondary)],
  ];
}

/** Every stage of the chain with what it emitted, those without a source too, and the total. */
function stageTable(f: CargoFigures, sources: readonly EmissionSource[]): PdfSection {
  const rows = listedStages(f, sources).map((stage) => {
    const x = f.stages.find((s) => s.stage === stage);
    const shrinkage = stage === 'transmission' || stage === 'liquefaction' ? f.shrinkage[stage] : null;
    return x === undefined
      ? [STAGE_NAMES[stage], 'not included', '', '', orBlank(shrinkage, (s) => decimalText(s, 4)), '']
      : [
          STAGE_NAMES[stage],
          tenth(x.co2e),
          three(x.intensity),
          x.ch4 === null ? 'not given' : three(x.ch4),
          orBlank(shrinkage, (s) => decimalText(s, 4)),
          orBlank(x.secondary, (s) => `${tenth(s)} %`),
        ];
  });
  const total = [
    'Total',
    tenth(f.co2e),
    three(f.intensity),
    f.ch4 === null ? 'not given' : three(f.ch4),
    '',
    orBlank(f.secondary, (s) => `${tenth(s)} %`),
  ];
  return table(
    'By stage of the chain',
    [
      column('Stage', 149_276),
      column('t CO2e', 70_000),
      column('kg CO2e for each MMBtu delivered', 90_000),
      column('t CH4', 60_000),
      column('Shrinkage factor', 60_000),
      column('Secondary data', 70_000),
    ],
    [...rows, total],
    '',
  );
}

function sourceTable(f: CargoFigures, data: StatementData): PdfSection {
  const { sources } = data.statements.emissions;
  return table(
    'What was burned and emitted',
    [
      column('No.', 22_000),
      column('Where', 90_000),
      column('What', 105_276),
      column('Amount', 104_000),
      column('t CO2', 46_000),
      column('t CH4', 42_000),
      column('t N2O', 40_000),
      column('t CO2e', 50_000),
    ],
    f.sources.map((s, i) => {
      const x = sources[i] as EmissionSource;
      return [
        String(i + 1),
        PLACE_NAMES[x.place],
        sourceName(x, data),
        amountText(x, s),
        orBlank(s.co2, tenth),
        orBlank(s.ch4, three),
        orBlank(s.n2o, three),
        s.co2e === null ? 'already counted' : tenth(s.co2e),
      ];
    }),
    '',
  );
}

/** What each figure is read from: a column with its unit, or what was typed for every cargo. */
function originTable(data: StatementData): PdfSection {
  const { delivered, loaded, sources, shrinkage } = data.statements.emissions;
  const header = (id: ColumnId): string => {
    const c = data.columns.get(id);
    return c === undefined ? id : headerFor(c);
  };
  const from = (x: EmissionAmount | ShrinkageFactor): string => {
    if ('column' in x) return header(x.column);
    return 'unit' in x ? `${canonicalNumber(x.value)} ${x.unit}, typed` : `${canonicalNumber(x.value)}, typed`;
  };
  const stage = (name: string, x: ShrinkageFactor | undefined) =>
    x === undefined ? [] : [[`Shrinkage, ${name}`, from(x), '', '']];
  return table(
    'Where the figures come from',
    [column('Figure', 100_000), column('Read from', 150_000), column('Data', 55_000), column('Source', 194_276)],
    [
      ['Energy delivered', header(delivered.energy), '', ''],
      ...(delivered.mass === undefined ? [] : [['LNG delivered', header(delivered.mass), '', '']]),
      ...(loaded === undefined ? [] : [['Energy loaded', header(loaded), '', '']]),
      ...stage('transmission', shrinkage?.transmission),
      ...stage('liquefaction', shrinkage?.liquefaction),
      ...sources.map((x, i) => [`No. ${i + 1}`, from(x.from), x.data, x.note ?? 'not named']),
    ],
    '',
    [
      "Primary data are of this cargo's own chain; a fuel that was measured stays primary with a default factor. " +
        'Secondary data stand for an industry, a region or a typical stage.',
    ],
  );
}

/** The warming potentials that turned methane and nitrous oxide into CO₂ equivalent, and whose they are. */
function potentialsText(data: StatementData): string {
  const { potentials } = data.statements.emissions;
  if (potentials === undefined) {
    return 'No warming potential was needed: all that counts was given as carbon dioxide or CO2 equivalent.';
  }
  const say = (ch4: number, n2o: number, whose: string) =>
    `A tonne of methane counts as ${canonicalNumber(ch4)} t of CO2 and a tonne of nitrous oxide as ${canonicalNumber(n2o)} t: ${whose}`;
  if (!('set' in potentials)) return say(potentials.ch4, potentials.n2o, 'figures typed in the step.');
  const set = data.register.potentials.find((p) => p.id === potentials.set);
  return say(set?.ch4 ?? 0, set?.n2o ?? 0, `${set?.name ?? potentials.set} (${set?.source ?? 'source not known'}).`);
}

function factorTable(data: StatementData): PdfSection {
  const { factors, sources } = data.statements.emissions;
  const named = data.register.tables.find((t) => t.id === factors);
  const foreign = sources.some((x) => 'gas' in x && x.gas === 'co2e');
  return table(
    'Emission factors and warming potentials',
    [
      column('Fuel', 145_276),
      column('t CO2 per t burned', 62_000),
      column('t CH4 per t burned', 62_000),
      column('t N2O per t burned', 62_000),
      column('Unburned, % by mass', 62_000),
      column('In place of the table', 106_000),
    ],
    countedFuels(data).map((f) => [f.name, ...[f.co2, f.ch4, f.n2o, f.slip].map((x) => canonicalNumber(x)), f.given]),
    'No fuel was counted.',
    [
      'The gases are carbon dioxide (CO2), methane (CH4) and nitrous oxide (N2O)' +
        (foreign ? ', and whatever else the sources stated in CO2 equivalent hold, by potentials of their own.' : '.'),
      potentialsText(data),
      ...(named === undefined
        ? []
        : [
            `The factors of the fuels are those of ${named.name}: ${named.source} ` +
              'A factor counts for the fuel that burned, and the share that leaves unburned counts as methane.',
          ]),
    ],
  );
}

/** What the statement does not count, so that no reader takes it for more than it is. */
function leftOut(sources: readonly EmissionSource[]): string[] {
  const places = new Set(sources.map((x) => x.place));
  const none = (place: EmissionPlace | EmissionStage, name: string) =>
    places.has(place as EmissionPlace) ? [] : [`${name}: no figure was given.`];
  const ship = (['ballast', 'laden', 'voyage'] as const).some((p) => places.has(p));
  const held = new Set(sources.flatMap((x) => ('gas' in x && x.gas === 'ch4_of_co2e' ? [x.place] : [])));
  const open = new Set(sources.flatMap((x) => ('gas' in x && x.gas === 'co2e' && !held.has(x.place) ? [x.place] : [])));
  return [
    ...(places.has('before_loading')
      ? []
      : (['production', 'transmission', 'liquefaction'] as const).flatMap((p) => none(p, STAGE_NAMES[p]))),
    ...(!ship
      ? [`${STAGE_NAMES.shipping}: no figure was given.`]
      : places.has('voyage')
        ? []
        : [...none('ballast', 'The ballast voyage to the load port'), ...none('laden', 'The laden voyage')]),
    ...[...open].map((p) => `${PLACE_NAMES[p]}: how much of the CO2 equivalent is methane was not given.`),
    ...(sources.some((x) => 'fuel' in x)
      ? ['Making and supplying the fuel that the ship burned: its factors count what leaves the ship.']
      : []),
    'Regasification, distribution and use of the gas once the cargo was delivered.',
    'Offsets and credits: none were counted.',
  ];
}

/** The checksums the statement must name, each on a line of its own (RB-PDF-CONTENT). */
export function statementChecksums(input: ExportInput, data: StatementData, viewDigest: string): string[] {
  return [
    ...input.sources.map((s) => s.fileId),
    data.register.sha256,
    input.unitRegistry.sha256,
    ...input.rulePacks.map((r) => r.sha256),
    viewDigest,
  ];
}

/** Whose checksums those are. */
export const STATEMENT_CHECKSUMS =
  "the source files', the emission factors', the units', the rule packs' and the data's";

/** The statement of a cargo that has all its values. */
export function statementDoc(
  input: ExportInput,
  data: StatementData,
  cargo: CargoStatement & { figures: CargoFigures },
  viewDigest: string,
): PdfReportDoc {
  const { statements } = data;
  const { sources } = statements.emissions;
  const { figures } = cargo;
  const open = { error: 0, warning: 0, note: 0 };
  for (const i of input.issues) if (i.status !== 'resolved') open[i.severity]++;
  const conventions = input.conventions === undefined ? null : conventionsText(input.conventions);
  const title = `Emissions statement: LNG cargo ${cargo.cargo}`;
  return {
    title,
    subtitle: [
      `Stated by ${statements.settings.reporter}`,
      `Project ${input.project.name} (${input.project.id}), dataset ${statements.name} (${statements.datasetId}), row ${cargo.row + 1}`,
      `Export ${input.exportId}, created ${input.at} by ${input.owner} with Tracewell ${input.appVersion}`,
    ],
    notes: [
      'This statement works out the emissions of the cargo from the figures it lists. No independent party has verified it.',
      ...(figures.gained ? ['By these figures more energy was delivered than was loaded.'] : []),
    ],
    exactText: 'manifest.json and audit.jsonl in the package',
    footer: `Tracewell export ${input.exportId}, cargo ${cargo.cargo}`,
    sections: [
      itemTable('Cargo', cargoRows(cargo, figures, data)),
      itemTable('Greenhouse gas emissions until delivery', totalRows(figures)),
      stageTable(figures, sources),
      sourceTable(figures, data),
      originTable(data),
      factorTable(data),
      { heading: 'Not included', paragraphs: leftOut(sources) },
      table(
        'Values changed by hand',
        [column('Column', 170_000), column('Log entry', 60_000), column('Reason', 269_276)],
        cargo.changes.map((c) => [c.column, String(c.seq), c.reason ?? '']),
        'No value behind this statement was changed by hand.',
      ),
      table(
        'Steps behind the figures',
        [column('No.', 30_000), column('Step', 469_276)],
        data.steps.map((i) => [String(i + 1), input.stepDescriptions[i] ?? '']),
        '',
      ),
      table(
        'Source files',
        [column('File', 173_276), column('Size (bytes)', 50_000), checksum('SHA-256')],
        input.sources.map((s) => [s.name, String(s.size), s.fileId]),
        'No source files.',
      ),
      table(
        'Record',
        [column('What', 153_276), column('Version', 70_000), checksum('SHA-256')],
        [
          ['Emission factors', data.register.version, data.register.sha256],
          ['Unit registry', input.unitRegistry.version, input.unitRegistry.sha256],
          ...input.rulePacks.map((r) => [`Rule pack ${r.id}`, r.version, r.sha256]),
          ["The dataset's output", '', viewDigest],
        ],
        '',
        [
          input.signOff === undefined
            ? 'The dataset was not signed off in Tracewell.'
            : `Sign-off of the dataset: ${signOffText(input.signOff)}.`,
          input.rulePacks.length === 0
            ? 'No rule pack has checked the dataset.'
            : `Open issues of the dataset: errors ${open.error}, warnings ${open.warning}, notes ${open.note}.`,
          ...(conventions === null ? [] : [`Conventions: ${conventions}.`]),
        ],
      ),
      {
        heading: 'About this statement',
        paragraphs: [
          ...(sources.some((x) => 'gas' in x && x.per === 'leaving')
            ? [
                'A figure for the energy that left a stage counts for the energy loaded, times the shrinkage factor of each stage after it: ' +
                  'the energy that goes into that stage for each unit that leaves it.',
              ]
            : []),
          'Every intensity is for the energy delivered, by gross calorific value, so those of the stages add up to the total.',
          'Figures are shown rounded, and totals are of the full values. The package that this statement was made in holds them in full in manifest.json, ' +
            "and the project's history in audit.jsonl, each entry linked to the one before it by its hash. Its CHECKSUMS.sha256 verifies this file.",
        ],
      },
    ],
    info: {
      title,
      author: statements.settings.reporter,
      subject: `Tracewell export ${input.exportId} of dataset ${statements.datasetId}, row ${cargo.row + 1}`,
      creator: `Tracewell Data Workbench ${input.appVersion}`,
      created: input.at,
    },
  };
}

/** What the README says of the statements: whose they are, and each cargo's file with its total. */
export function statementReadme(s: ExportedStatements): string[] {
  return [
    `EMISSIONS STATEMENTS (${s.cargoes.length})`,
    `  One PDF for each cargo, by step ${s.settings.step}, stated by ${s.settings.reporter}.`,
    '  Each can be sent on by itself and holds nothing of the other cargoes; this package holds them all.',
    `  Emission factors: ${s.factors.version}  SHA-256 ${s.factors.sha256}`,
    ...s.cargoes.map(
      ({ file, row, cargo, figures }) =>
        `  ${file}: ${cargo}, row ${row + 1}, ${tenth(figures.co2e)} t CO2e, ${three(figures.intensity)} kg CO2e/MMBtu`,
    ),
    '  No independent party has verified them. manifest.json holds their figures in full.',
    '',
  ];
}
