/**
 * Gas analyses and gas-properties steps (SAD decision D-53) that the conformance and the parity
 * suites both run: the compositions of the worked examples of ISO 6976:2016 and of the GIIGNL
 * handbook among rows that have no properties, and every step an engine refuses with its message.
 */
import { GAS_SHARE_UNITS, type GasShareUnit, type StepInput, type TableSchema } from '@tw/model';
import type { Draws } from './report-cases';

export type GasStep = Extract<StepInput, { kind: 'gas_properties' }>;

/** Mole percentages as a chromatograph's report has them, hydrogen sulfide in ppm by volume. */
export const GAS_LOG = [
  'Sample,Methane (mol%),Ethane (mol%),Propane (mol%),n-Butane (mol%),Isobutane (mol%),n-Pentane (mol%),Isopentane (mol%),Neopentane (mol%),C6 (mol%),C7+ (mol%),Nitrogen (mol%),Carbon dioxide (mol%),H2S (ppmv),Volume (Sm3)',
  'ISO 6976 example 1,93.3212,2.5656,1.5368,,,,,,,,1.035,1.5414,,1000',
  'ISO 6976 example 3,92.2393,2.5358,1.519,0.0523,0.1512,0.2846,0.2832,0.1015,0.2865,,1.023,1.5236,0,2500',
  'GIIGNL table A-29,89.235,8.267,1.313,0.277,0.167,0,0.011,,,,0.73,,,10',
  'Analyser restarted,,,,,,,,,,,,,,900',
  'Baseline drift,93,2.6,1.5,,,,,,,,1.1,-0.2,,900',
  'Scaled to 100,92.5,2.5,1.5,,,,,,,,1,1.5,12,900',
  'Ethane peak lost,92.5,,1.5,,,,,,,,1,1.5,,900',
  'Condensate flash,0,0,0,0,0,5,5,0,0,90,0,0,,900',
];

/** The component of each column of GAS_LOG. */
const COMPONENTS: [string, string][] = [
  ['Methane', 'methane'],
  ['Ethane', 'ethane'],
  ['Propane', 'propane'],
  ['n-Butane', 'n-butane'],
  ['Isobutane', 'isobutane'],
  ['n-Pentane', 'n-pentane'],
  ['Isopentane', 'isopentane'],
  ['Neopentane', 'neopentane'],
  ['C6', 'n-hexane'],
  ['C7+', 'n-octane'],
  ['Nitrogen', 'nitrogen'],
  ['Carbon dioxide', 'carbon-dioxide'],
  ['H2S', 'hydrogen-sulfide'],
];

/** The ID of the column of a name. */
export function idOf(schema: TableSchema, name: string): string {
  const c = schema.columns.find((x) => x.name === name);
  if (c === undefined) throw new Error(`No column ${name} among ${schema.columns.map((x) => x.name).join(', ')}.`);
  return c.id;
}

/** Every property of the gas in GAS_LOG, at the combustion and metering temperatures given. */
export function gasLogStep(schema: TableSchema, combustion = 15, metering = 15): GasStep {
  return {
    kind: 'gas_properties',
    components: COMPONENTS.map(([name, component]) => ({ component, column: idOf(schema, name) })),
    combustionTemperature: combustion,
    meteringTemperature: metering,
    tolerance: 1,
    columns: [
      { property: 'total', name: 'Total' },
      { property: 'molar_mass', name: 'Molar mass' },
      { property: 'compression_factor', name: 'Z' },
      { property: 'gross_molar', name: 'Gross by mole' },
      { property: 'net_molar', name: 'Net by mole' },
      { property: 'gross_mass', name: 'Gross by mass' },
      { property: 'net_mass', name: 'Net by mass' },
      { property: 'gross_volume', name: 'GCV' },
      { property: 'net_volume', name: 'NCV' },
      { property: 'density', name: 'Density' },
      { property: 'relative_density', name: 'Relative density' },
      { property: 'gross_wobbe', name: 'Wobbe index' },
      { property: 'net_wobbe', name: 'Net Wobbe index' },
    ],
  };
}

/** Columns of every kind a gas step must refuse or read with care. */
export const GAS_ODDITIES = [
  'Tag,C1,C2 (%),CO2 (wt%),N2 (ppm),He (vol%),Pressure (bara),H2 %,Mass C3 mol%,C3 mg/kg',
  'A,0.95,3,1,20000,0,70,0,0,0',
  'B,0.9,8,1,20000,0,71,0,0,0',
];

export interface RefusedGasStep {
  what: string;
  step: Record<string, unknown>;
  code: string;
  message: string;
  fix: string;
}

/** Steps on GAS_ODDITIES that an engine refuses, and how. */
export function refusedGasSteps(schema: TableSchema): RefusedGasStep[] {
  const id = (name: string) => idOf(schema, name);
  const base = {
    kind: 'gas_properties',
    components: [
      { component: 'methane', column: id('C1') },
      { component: 'ethane', column: id('C2') },
      { component: 'nitrogen', column: id('N2') },
    ],
    unit: 'fraction',
    combustionTemperature: 15,
    meteringTemperature: 15,
    tolerance: 1,
    columns: [{ property: 'gross_volume', name: 'GCV' }],
  };
  const refused = (
    what: string,
    change: Record<string, unknown>,
    message: string,
    fix: string,
    code = 'INVALID_INPUT',
  ): RefusedGasStep => ({ what, step: { ...base, ...change }, code, message, fix });
  const { unit: _unit, ...unstated } = base;
  const withUnits = [
    { component: 'ethane', column: id('C2') },
    { component: 'nitrogen', column: id('N2') },
  ];
  const component = (c: string, column: string) => ({ components: [...withUnits, { component: c, column }] });
  const LIST = 'Give each column of the composition its component.';
  const COLUMNS = 'Choose the properties to calculate, and name the column of each.';
  const named = (...columns: [string, string][]) => ({
    columns: columns.map(([property, name]) => ({ property, name })),
  });
  const REFERENCE = 'Choose a reference temperature that ISO 6976:2016 lists.';
  const TOLERANCE = 'The tolerance of the total is not a number from 0 to 5.';
  const TOLERANCE_FIX = 'Type how many mol% a total may differ from 100 %, such as 1.';
  return [
    refused('no list', { components: 'C1' }, 'The composition is not a list of columns and their components.', LIST),
    refused(
      'a component without a column',
      { components: [{ component: 'methane' }] },
      'The composition is not a list of columns and their components.',
      LIST,
    ),
    refused(
      'no component',
      { components: [] },
      'The step names no column of the composition.',
      'Give at least one column its component.',
    ),
    refused(
      'an unknown unit for the columns without one',
      { unit: 'kg' },
      'The unit of the columns without one is given as "kg", which is not %, fraction or ppm.',
      'Choose %, fraction or ppm.',
    ),
    refused(
      'an unknown component',
      component('unobtainium', id('C1')),
      'There is no component unobtainium in the data of ISO 6976:2016.',
      'Choose a listed component.',
    ),
    refused(
      'an unknown column',
      component('methane', 'c99'),
      'There is no column c99 at this step.',
      'Choose a listed column.',
      'NOT_FOUND',
    ),
    refused(
      'a text column',
      component('methane', id('Tag')),
      'Tag holds string values, and a composition is made of numbers.',
      'Choose a number column, or change the column type first.',
    ),
    refused(
      'a column twice',
      component('propane', id('C2')),
      'C2 is given a component twice.',
      'Give each column one component.',
    ),
    refused(
      'mass fractions by the header',
      component('carbon-dioxide', id('CO2')),
      'CO2 states mass fractions, and the properties are calculated from mole fractions.',
      'Choose columns of mole fractions. If the header is wrong, rename the column so that its name says mol%.',
    ),
    refused(
      'a unit of no fraction',
      component('methane', id('Pressure')),
      'Pressure is in bar, which is not a unit of mole fractions.',
      'Choose a column in %, fraction or ppm, or correct its unit first.',
    ),
    {
      what: 'a column without a unit that the step does not state',
      step: unstated,
      code: 'INVALID_INPUT',
      message: 'C1 has no unit, and the step does not say what the columns without one hold.',
      fix: 'Say whether they hold %, fraction or ppm, or set the column unit first.',
    },
    refused(
      'a unit no column needs',
      { components: withUnits },
      'Every column of the composition has a unit, so the step cannot give one for those without.',
      'Leave the unit out.',
    ),
    refused(
      'a combustion temperature the standard does not list',
      { combustionTemperature: 15.6 },
      'The combustion reference temperature 15.6 is not one of 25, 20, 15.55, 15, 0.',
      REFERENCE,
    ),
    refused(
      'a metering temperature of combustion only',
      { meteringTemperature: 25 },
      'The metering reference temperature 25 is not one of 20, 15.55, 15, 0.',
      REFERENCE,
    ),
    refused(
      'a temperature that is no number',
      { meteringTemperature: '15' },
      'The metering reference temperature "15" is not one of 20, 15.55, 15, 0.',
      REFERENCE,
    ),
    refused('a tolerance below 0', { tolerance: -1 }, TOLERANCE, TOLERANCE_FIX),
    refused('a tolerance above 5', { tolerance: 5.5 }, TOLERANCE, TOLERANCE_FIX),
    refused('no tolerance', { tolerance: null }, TOLERANCE, TOLERANCE_FIX),
    refused(
      'columns that are no list',
      { columns: { property: 'density', name: 'D' } },
      'The new columns are not a list of properties and names.',
      COLUMNS,
    ),
    refused(
      'a column without a name',
      { columns: [{ property: 'density' }] },
      'The new columns are not a list of properties and names.',
      COLUMNS,
    ),
    refused('no property', { columns: [] }, 'The step calculates no property.', 'Choose at least one property.'),
    refused(
      'an unknown property',
      named(['viscosity', 'Viscosity']),
      'There is no gas property viscosity.',
      'Choose a listed property.',
    ),
    refused(
      'a blank name',
      named(['density', '  ']),
      'One of the new columns has no name.',
      'Type a name for each new column.',
    ),
    refused(
      "a column's name",
      named(['density', 'Pressure']),
      'There is already a column named Pressure.',
      'Choose another name.',
    ),
    refused(
      'one name twice',
      named(['density', 'D'], ['total', ' D ']),
      'Two of the new columns are named D.',
      'Give each new column its own name.',
    ),
    refused(
      'one property twice',
      named(['density', 'D1'], ['density', 'D2']),
      'D1 and D2 would hold the same property.',
      'Calculate each property in one column.',
    ),
    {
      what: 'names that make one column ID',
      step: { ...unstated, components: withUnits, ...named(['density', 'D (1)'], ['total', 'D [1]']) },
      code: 'INVALID_INPUT',
      message: 'D [1] would have the same column ID as D (1).',
      fix: 'Choose another name.',
    },
    refused(
      'percentages read as fractions',
      { components: [{ component: 'methane', column: id('C1') }], unit: '%' },
      "No row's components add up to within 1 mol% of 100 %: row 1 adds up to 0.95 %.",
      'Check that every component has its column, and the unit of each column: fractions add up to 1, percentages to 100.',
    ),
  ];
}

const DRAWN_COMPONENTS = [
  'methane',
  'ethane',
  'propane',
  'n-butane',
  'isobutane',
  'isopentane',
  'n-hexane',
  'n-heptane',
  'n-decane',
  'benzene',
  'hydrogen',
  'water',
  'hydrogen-sulfide',
  'carbon-monoxide',
  'helium',
  'argon',
  'nitrogen',
  'oxygen',
  'carbon-dioxide',
] as const;

/** Compositions of up to twelve components in columns of every unit, with their blanks, slips and extremes. */
export interface DrawnGas {
  /** The CSV file: a column for each share, headed G1, G2 and so on. */
  text: string;
  rows: number;
  /** The component of each column, and the unit the step gives for the columns whose header has none. */
  components: string[];
  unit: GasShareUnit | null;
}

export function drawnGas(d: Draws): DrawnGas {
  const components = Array.from({ length: 1 + d.below(12) }, (_, i) =>
    i === 0 && d.chance(0.8) ? 'methane' : d.pick(DRAWN_COMPONENTS),
  );
  const units = components.map(() => d.pick(['%', '%', 'ppm', null]));
  const unit = units.includes(null) ? d.pick(GAS_SHARE_UNITS) : null;
  const factor = (i: number) => {
    const of = units[i] ?? unit;
    return of === '%' ? 1 : of === 'fraction' ? 0.01 : 10_000;
  };
  const rows = 4 + d.below(30);
  const lines = Array.from({ length: rows }, () => {
    if (d.chance(0.05)) return components.map(() => '').join(',');
    const weights = components.map((_, i) => d.next() * (i === 0 ? 40 : 1));
    const total = weights.reduce((a, b) => a + b, 0);
    const aim = d.pick([100, 100, 100, 99.2, 100.7, 98, 95.5, 104.9]);
    const places = d.pick([2, 4, 6, 12]);
    return weights
      .map((w, i) => {
        if (d.chance(0.04)) return '';
        if (d.chance(0.01)) return d.pick(['-0.01', '1e308', '0', '-0', '5e-324']);
        return ((w / total) * aim * factor(i)).toFixed(places);
      })
      .join(',');
  });
  const header = components.map((_, i) => `G${i + 1}${units[i] === null ? '' : ` (${units[i]})`}`).join(',');
  return { text: [`Row,${header}`, ...lines.map((l, i) => `${i},${l}`), ''].join('\n'), rows, components, unit };
}
