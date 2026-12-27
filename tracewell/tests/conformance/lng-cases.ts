/**
 * LNG cargoes and LNG steps (SAD decision D-54) that the conformance and the parity suites both
 * run: a register of unloadings with the worked example of the GIIGNL handbook among cargoes that
 * have no energy, a statement whose density and calorific value are given, every step an engine
 * refuses with its message, and generated registers with a step for each.
 */
import {
  LNG_ENERGY_UNITS,
  LNG_OUTPUTS,
  LNG_TRANSFERS,
  LNG_VAPOUR_GASES,
  lngCalculates,
  type StepInput,
  type TableSchema,
} from '@tw/model';
import { idOf } from './gas-cases';
import type { Draws } from './report-cases';

export type LngStep = Extract<StepInput, { kind: 'lng_energy' }>;

/**
 * Unloadings as a terminal's register has them. The first is the LNG of the handbook's appendices 10
 * and 11 at 112.38 K, with the displaced gas at −130 °C.
 */
export const LNG_LOG = [
  'Cargo,Before (m3),After (m3),LNG temp (degC),Methane (mol%),Ethane (mol%),Propane (mol%),Isobutane (mol%),n-Butane (mol%),Isopentane (mol%),Nitrogen (mol%),Gas temp (degC),Gas pressure (mbar),Gas gauge (mbarg),Atmosphere (mbar),Engine room (MMBtu),Stated density (kg/m3),Stated GCV (MJ/kg),Stated energy (MMBtu)',
  'Handbook example,142000,2000,-160.77,89.235,8.267,1.313,0.167,0.277,0.011,0.73,-130,1100,80,1020,,457.129,54.172,3276700',
  'Lean cargo,135000.5,1800.25,-161.2,96.5,2.6,0.5,0.1,0.1,,0.2,-125.5,1085,70,1015,1200,429.1,55.21,2989000',
  'Rich cargo,160250,3100.75,-159.4,85.1,9.8,3.4,0.6,0.7,0.05,0.35,-128,1110,95,1015,850.5,470,54.4,3860000',
  'Gauge after not read,150000,,-160.5,92,6,1.2,0.2,0.2,,0.4,-129,1095,80,1015,900,441,54.8,3400000',
  'Loading in the wrong file,1500,146000,-160.5,92,6,1.2,0.2,0.2,,0.4,-129,1095,80,1015,900,441,54.8,3400000',
  'Ethane left out,150000,1900,-160.5,92,,1.2,0.2,0.2,,0.4,-129,1095,80,1015,900,441,54.8,3390000',
  'Probe in the vapour,150000,1900,-152,92,6,1.2,0.2,0.2,,0.4,-129,1095,80,1015,900,441,54.8,3390000',
  'Weathered,150000,1900,-160.5,88.4,6,1.2,0.2,0.2,,4,-129,1095,80,1015,900,441,54.8,3390000',
  'Baseline drift,150000,1900,-160.5,92.1,6,1.2,0.2,0.2,,-0.1,-129,1095,80,1015,900,441,54.8,3390000',
  'Certificate to follow,150000,1900,-160.5,,,,,,,,-129,1095,80,1015,900,,,',
  'Gas temperature not read,150000,1900,-160.5,92,6,1.2,0.2,0.2,,0.4,,1095,80,1015,900,441,54.8,3390000',
  'Engine room by sign,150000,1900,-160.5,92,6,1.2,0.2,0.2,,0.4,-129,1095,80,1015,-900,441,54.8,3390000',
  'Unloaded at 100.4 %,150000,1900,-160.5,92.4,6,1.2,0.2,0.2,,0.4,-129,1095,80,1015,900,441,54.8,3390000',
];

/** The component of each column of LNG_LOG. */
const COMPONENTS: [string, string][] = [
  ['Methane', 'methane'],
  ['Ethane', 'ethane'],
  ['Propane', 'propane'],
  ['Isobutane', 'isobutane'],
  ['n-Butane', 'n-butane'],
  ['Isopentane', 'isopentane'],
  ['Nitrogen', 'nitrogen'],
];

/** Every value of the cargoes in LNG_LOG, the displaced gas in equilibrium with the LNG at 15 °C and 15 °C. */
export function lngLogStep(schema: TableSchema): LngStep {
  const id = (name: string) => idOf(schema, name);
  return {
    kind: 'lng_energy',
    transfer: 'unloading',
    volume: { before: id('Before'), after: id('After') },
    quality: {
      components: COMPONENTS.map(([name, component]) => ({ component, column: id(name) })),
      tolerance: 1,
      temperature: id('LNG temp'),
    },
    combustionTemperature: 15,
    vapour: {
      temperature: id('Gas temp'),
      pressure: id('Gas pressure'),
      gas: 'equilibrium',
      meteringTemperature: 15,
    },
    engineRoom: id('Engine room'),
    stated: { density: id('Stated density'), grossMass: id('Stated GCV'), energy: id('Stated energy') },
    energyUnit: 'MMBtu',
    columns: [
      { output: 'volume', name: 'Volume' },
      { output: 'density', name: 'Density' },
      { output: 'gross_mass', name: 'GCV' },
      { output: 'mass', name: 'Mass' },
      { output: 'lng_energy', name: 'LNG energy' },
      { output: 'vapour_energy', name: 'Gas energy' },
      { output: 'delivered_energy', name: 'Energy' },
      { output: 'density_deviation', name: 'Density off by' },
      { output: 'gross_mass_deviation', name: 'GCV off by' },
      { output: 'energy_deviation', name: 'Energy off by' },
      { output: 'energy_difference', name: 'Difference' },
    ],
  };
}

/** Cargoes whose density and calorific value are stated: the examples of ISO 6578 and of the handbook's appendix 13. */
export const LNG_STATEMENTS = [
  'Cargo,Volume (m3),Density (kg/m3),GCV (MJ/kg),Gas energy (GJ),Engine room (MWh),Stated energy (MWh)',
  'ISO 6578 example,45550,468.3,54.216,3464.4,0,320283.6',
  'Handbook appendix 13,150000,450.3,54.804,,,1028260.05',
  'With engine room gas,150000,450.3,54.804,11000,325.5,1024900',
  'Density lost,150000,0,54.804,11000,325.5,1024900',
];

export function lngStatementStep(schema: TableSchema): LngStep {
  const id = (name: string) => idOf(schema, name);
  return {
    kind: 'lng_energy',
    transfer: 'loading',
    volume: { transferred: id('Volume') },
    quality: { density: id('Density'), grossMass: id('GCV') },
    combustionTemperature: 15,
    vapour: { energy: id('Gas energy') },
    engineRoom: id('Engine room'),
    stated: { energy: id('Stated energy') },
    energyUnit: 'MWh',
    columns: [
      { output: 'delivered_energy', name: 'Energy' },
      { output: 'mass', name: 'Mass' },
      { output: 'energy_deviation', name: 'Off by' },
    ],
  };
}

/** Columns of every kind an LNG step must refuse or read with care. */
export const LNG_ODDITIES = [
  'Cargo,Before (m3),After (m3),Net (m3),Gas (Sm3),Level,Opening (m3),Closing (m3),Drained (m3),T (degC),T warm (degC),T gas (degC),T cold (K),C1 (mol%),C2 (mol%),N2 (mol%),C3 (mol%),H2 (mol%),C1 rich (mol%),C3 rich (mol%),C2 mass (wt%),P (mbar),P gauge (mbarg),P atm (mbar),P vacuum (mbarg),D (kg/m3),H (MJ/kg),E gas (MMBtu),E room (MMBtu),E lost (MMBtu),E stated (MMBtu)',
  'A,142000,2000,140000,1000,12.5,142000,,-5,-160,-150,-130,0,90,8,1,1,0,61,39,14,1100,85,1015,-1015,455,54.4,10500,1500,-1,3270000',
  'B,152000,2000,150000,1000,12.5,,2000,-5,-160,-150,-130,0,90,8,1,1,0,61,39,14,1100,85,1015,-1015,455,54.4,10500,1500,-1,3270000',
];

export interface RefusedLngStep {
  what: string;
  step: Record<string, unknown>;
  code: string;
  message: string;
  fix: string;
}

/** Steps on LNG_ODDITIES that an engine refuses, and how. */
export function refusedLngSteps(schema: TableSchema): RefusedLngStep[] {
  const id = (name: string) => idOf(schema, name);
  const quality = {
    components: [
      { component: 'methane', column: id('C1') },
      { component: 'ethane', column: id('C2') },
      { component: 'nitrogen', column: id('N2') },
      { component: 'propane', column: id('C3') },
    ],
    tolerance: 1,
    temperature: id('T'),
  };
  const vapour = { temperature: id('T gas'), pressure: id('P'), gas: 'methane', meteringTemperature: 15 };
  const stated = { density: id('D'), grossMass: id('H') };
  const base = {
    kind: 'lng_energy',
    transfer: 'unloading',
    volume: { before: id('Before'), after: id('After') },
    quality,
    combustionTemperature: 15,
    vapour,
    engineRoom: id('E room'),
    stated: { energy: id('E stated') },
    energyUnit: 'MMBtu',
    columns: [{ output: 'delivered_energy', name: 'Energy' }],
  };
  const { vapour: _vapour, stated: _stated, ...bare } = base;
  const refused = (
    what: string,
    change: Record<string, unknown>,
    message: string,
    fix: string,
    code = 'INVALID_INPUT',
  ): RefusedLngStep => ({ what, step: { ...base, ...change }, code, message, fix });
  const composed = (changes: Record<string, string>, over: Record<string, unknown> = {}) => ({
    quality: {
      ...quality,
      components: quality.components.map((c) => ({ ...c, component: changes[c.component] ?? c.component })),
      ...over,
    },
  });
  const named = (...columns: [string, string][]) => ({ columns: columns.map(([output, name]) => ({ output, name })) });

  const VOLUME = [
    'The step does not say which columns hold the volume.',
    'Choose the column of the volume transferred, or those of the volumes before and after the transfer.',
  ] as const;
  const QUALITY = [
    'The step does not say where the density and the calorific value come from.',
    'Give the composition and the temperature of the LNG, or the columns that state both values.',
  ] as const;
  const VAPOUR = [
    'The step does not say where the energy of the displaced gas comes from.',
    'Choose the column of its energy, or those of its temperature and pressure and what the gas is taken as. Leave it out to deduct none.',
  ] as const;
  const ENGINE_ROOM = [
    'The step does not say which column holds the energy of the gas to the engine room.',
    'Choose a column, or leave it out.',
  ] as const;
  const STATED = [
    'The step does not say which columns hold the stated values.',
    'Choose a column of a density, a calorific value or an energy to compare with, or leave them out.',
  ] as const;
  const COLUMNS = [
    'The new columns are not a list of values and names.',
    'Choose the values to calculate, and name the column of each.',
  ] as const;
  const REFERENCE = 'Choose a reference temperature that ISO 6976:2016 lists.';
  const NUMBER_FIX = 'Choose a number column, or change the column type first.';
  const LIMITS_FIX = 'Check the columns of the temperature and the composition, and their units.';
  const IMPOSSIBLE_FIX = 'Check that each value is read from the column that holds it, and the unit of each column.';
  return [
    refused(
      'no transfer',
      { transfer: 'both' },
      'The step does not say whether the LNG was loaded or unloaded.',
      'Choose loading or unloading.',
    ),
    refused('no volume', { volume: null }, ...VOLUME),
    refused('the volume of one gauging', { volume: { before: id('Before') } }, ...VOLUME),
    refused(
      'a volume given in two ways',
      { volume: { transferred: id('Net'), before: id('Before'), after: id('After') } },
      ...VOLUME,
    ),
    refused('no quality', { quality: {} }, ...QUALITY),
    refused('a density without a calorific value', { quality: { density: id('D') } }, ...QUALITY),
    refused('a composition without a temperature', { quality: { components: [], tolerance: 1 } }, ...QUALITY),
    refused('a density given in two ways', { quality: { ...quality, density: id('D') } }, ...QUALITY),
    refused('no displaced gas', { vapour: null }, ...VAPOUR),
    refused('a gas that is not taken as anything', { vapour: { ...vapour, gas: 'air' } }, ...VAPOUR),
    refused('a gas without its pressure', { vapour: { temperature: id('T gas'), gas: 'methane' } }, ...VAPOUR),
    refused('a gas given in two ways', { vapour: { ...vapour, energy: id('E gas') } }, ...VAPOUR),
    refused('an atmosphere that is no column', { vapour: { ...vapour, atmosphere: 1013 } }, ...VAPOUR),
    refused('an engine room that is no column', { engineRoom: 0 }, ...ENGINE_ROOM),
    refused('no engine room', { engineRoom: null }, ...ENGINE_ROOM),
    refused('no stated value', { stated: {} }, ...STATED),
    refused('a stated value that is no column', { stated: { energy: 3270000 } }, ...STATED),
    refused('nothing stated', { stated: null }, ...STATED),
    refused(
      'another unit of energy',
      { energyUnit: 'therm' },
      'The unit of the energies is given as "therm", which is not one of MMBtu, GJ, kWh, MWh.',
      'Choose one of them.',
    ),
    refused(
      'an unknown column',
      { volume: { transferred: 'c99' } },
      'There is no column c99 at this step.',
      'Choose a listed column.',
      'NOT_FOUND',
    ),
    refused(
      'a text column',
      { volume: { transferred: id('Cargo') } },
      'Cargo holds string values, and the volume transferred is a number.',
      NUMBER_FIX,
    ),
    refused(
      'a column without a unit',
      { volume: { before: id('Before'), after: id('Level') } },
      'Level has no unit, and the volume after the transfer needs one.',
      'Set the column unit first, such as m3.',
    ),
    refused(
      'a volume of gas',
      { volume: { transferred: id('Gas') } },
      'Gas is in Sm3, which is not a unit of volume.',
      'Choose a column in m3, L, bbl, ft3, or correct its unit first.',
    ),
    refused(
      'one column twice',
      { volume: { before: id('Before'), after: id('Before') } },
      'Before is chosen for the volume before the transfer and for the volume after the transfer.',
      'Choose another column for one of them.',
    ),
    refused(
      'one temperature for both',
      { vapour: { ...vapour, temperature: id('T') } },
      'T is chosen for the temperature of the LNG and for the temperature of the displaced gas.',
      'Choose another column for one of them.',
    ),
    refused(
      'a composition that is no list',
      composed({}, { components: 'C1' }),
      'The composition is not a list of columns and their components.',
      'Give each column of the composition its component.',
    ),
    refused(
      'mass fractions by the header',
      composed({}, { components: [{ component: 'ethane', column: id('C2 mass') }] }),
      'C2 mass states mass fractions, and the properties are calculated from mole fractions.',
      'Choose columns of mole fractions. If the header is wrong, rename the column so that its name says mol%.',
    ),
    refused(
      'a component the density method does not have',
      composed({}, { components: [...quality.components, { component: 'hydrogen', column: id('H2') }] }),
      'The density method of ISO 6578:2017 has no molar volume for hydrogen, which H2 holds.',
      'Leave the column out if it holds none, or take the density and the calorific value from columns that state them.',
    ),
    refused(
      'a tolerance above 5',
      composed({}, { tolerance: 5.5 }),
      'The tolerance of the total is not a number from 0 to 5.',
      'Type how many mol% a total may differ from 100 %, such as 1.',
    ),
    refused(
      'a combustion temperature the standard does not list',
      { combustionTemperature: 60 },
      'The combustion reference temperature 60 is not one of 25, 20, 15.55, 15, 0.',
      REFERENCE,
    ),
    refused(
      'a metering temperature of combustion only',
      { vapour: { ...vapour, meteringTemperature: 25 } },
      'The metering reference temperature 25 is not one of 20, 15.55, 15, 0.',
      REFERENCE,
    ),
    refused(
      'a gauge pressure alone',
      { vapour: { ...vapour, pressure: id('P gauge') } },
      'P gauge is in mbarg, a gauge pressure, and the energy of the displaced gas needs an absolute one.',
      'Choose the column of the atmospheric pressure too, which is then added.',
    ),
    refused(
      'an absolute pressure with the atmosphere',
      { vapour: { ...vapour, atmosphere: id('P atm') } },
      'P is in mbar, an absolute pressure, so no atmospheric pressure is added to it.',
      'Leave the column of the atmospheric pressure out, or correct the unit of P first.',
    ),
    refused(
      'an atmospheric pressure in gauge terms',
      { vapour: { ...vapour, pressure: id('P gauge'), atmosphere: id('P vacuum') } },
      'P vacuum is in mbarg, which is not a unit of absolute pressure.',
      'Choose a column in Pa, kPa, MPa, bar, mbar, psia, psi, or correct its unit first.',
    ),
    refused(
      'a gas in equilibrium with an LNG of no composition',
      {
        quality: { density: id('D'), grossMass: id('H') },
        vapour: { ...vapour, gas: 'equilibrium' },
      },
      'A gas in equilibrium with the LNG follows from the composition of the LNG, which this step does not read.',
      'Take the gas as methane, or give the composition.',
    ),
    refused(
      'an engine room in cubic metres',
      { engineRoom: id('Gas') },
      'Gas is in Sm3, which is not a unit of energy.',
      'Choose a column in J, MJ, GJ, TJ, kWh, MWh, GWh, Btu, MMBtu, Gcal, or correct its unit first.',
    ),
    refused(
      'a density compared with itself',
      { quality: { density: id('D'), grossMass: id('H') }, stated },
      'The step reads the density and the calorific value from columns, so it has none to compare stated ones with.',
      'Leave the stated density and calorific value out.',
    ),
    refused('columns that are no list', { columns: { output: 'mass', name: 'M' } }, ...COLUMNS),
    refused('a column without a name', { columns: [{ output: 'mass' }] }, ...COLUMNS),
    refused('no value', { columns: [] }, 'The step calculates no value.', 'Choose at least one value.'),
    refused(
      'an unknown value',
      named(['emissions', 'CO2']),
      'An LNG step does not calculate emissions.',
      'Choose a listed value.',
    ),
    {
      what: 'the energy of a gas that is not deducted',
      step: { ...bare, ...named(['vapour_energy', 'Gas energy']) },
      code: 'INVALID_INPUT',
      message:
        'With these settings the step does not calculate vapour_energy: a column holds it already, or one that it needs is not chosen.',
      fix: 'Leave it out, or choose the columns it needs.',
    },
    refused(
      'a blank name',
      named(['mass', ' ']),
      'One of the new columns has no name.',
      'Type a name for each new column.',
    ),
    refused("a column's name", named(['mass', 'Net']), 'There is already a column named Net.', 'Choose another name.'),
    refused(
      'one value twice',
      named(['mass', 'M1'], ['mass', 'M2']),
      'M1 and M2 would hold the same values.',
      'Calculate each of them in one column.',
    ),
    refused(
      'names that make one column ID',
      named(['mass', 'M (t)'], ['lng_energy', 'M [t]']),
      'M [t] would have the same column ID as M (t).',
      'Choose another name.',
    ),
    refused(
      'a gauging missing in every row',
      { volume: { before: id('Opening'), after: id('Closing') } },
      'No row has an energy delivered: row 1 has no value in Closing.',
      'Check that each value is read from the column that holds it.',
    ),
    refused(
      'a volume below zero',
      { volume: { transferred: id('Drained') } },
      'No row has an energy delivered: row 1 has -5 in Drained, which cannot be.',
      IMPOSSIBLE_FIX,
    ),
    refused(
      'a temperature of absolute zero',
      composed({}, { temperature: id('T cold') }),
      'No row has an energy delivered: row 1 has 0 in T cold, which cannot be.',
      IMPOSSIBLE_FIX,
    ),
    refused(
      'a pressure below a vacuum',
      { vapour: { ...vapour, pressure: id('P vacuum'), atmosphere: id('P atm') } },
      'No row has an energy delivered: row 1 has -1015 in P vacuum, which cannot be.',
      IMPOSSIBLE_FIX,
    ),
    refused(
      'an energy below zero',
      { engineRoom: id('E lost') },
      'No row has an energy delivered: row 1 has -1 in E lost, which cannot be.',
      IMPOSSIBLE_FIX,
    ),
    refused(
      'an unloading that fills the ship',
      { volume: { before: id('After'), after: id('Before') } },
      'No row has an energy delivered: in row 1 the volume on board after the unloading is not less than before it.',
      'Check which column holds which volume, and whether the LNG was loaded or unloaded.',
    ),
    refused(
      'a loading that empties the ship',
      { transfer: 'loading' },
      'No row has an energy delivered: in row 1 the volume on board after the loading is not more than before it.',
      'Check which column holds which volume, and whether the LNG was loaded or unloaded.',
    ),
    refused(
      'a component left out',
      composed({}, { components: quality.components.slice(0, 1) }),
      'No row has an energy delivered: the components of row 1 add up to 90 %, not to within 1 mol% of 100 %.',
      'Check that every component has its column, and the unit of each column: fractions add up to 1, percentages to 100.',
    ),
    refused(
      'the temperature of the gas',
      composed({}, { temperature: id('T warm') }),
      'No row has an energy delivered: the density method takes LNG from 90 K to below 115 K, and row 1 is at 123.15 K.',
      LIMITS_FIX,
    ),
    refused(
      'too little methane',
      composed({ methane: 'ethane', ethane: 'methane' }),
      'No row has an energy delivered: the density method takes LNG with more than 60 mol% of methane, and row 1 has 8 mol%.',
      LIMITS_FIX,
    ),
    refused(
      'too much butane',
      composed({ ethane: 'n-butane' }),
      'No row has an energy delivered: the density method takes LNG with less than 4 mol% of butanes, and row 1 has 8 mol%.',
      LIMITS_FIX,
    ),
    refused(
      'too much hexane',
      composed({ ethane: 'n-hexane' }),
      'No row has an energy delivered: the density method takes LNG with less than 2 mol% of pentanes and hexane, and row 1 has 8 mol%.',
      LIMITS_FIX,
    ),
    refused(
      'too much carbon dioxide',
      composed({ ethane: 'carbon-dioxide' }),
      'No row has an energy delivered: the density method takes LNG with less than 4 mol% of nitrogen and other inert gases, and row 1 has 9 mol%.',
      LIMITS_FIX,
    ),
    refused(
      'an LNG too heavy',
      composed(
        {},
        {
          components: [
            { component: 'methane', column: id('C1 rich') },
            { component: 'propane', column: id('C3 rich') },
          ],
        },
      ),
      'No row has an energy delivered: the density method takes LNG with a molar mass from 16 to 25 kg/kmol, and row 1 has 26.9832 kg/kmol.',
      LIMITS_FIX,
    ),
  ];
}

const DRAWN_COMPONENTS = [
  'ethane',
  'propane',
  'n-butane',
  'isobutane',
  'n-pentane',
  'isopentane',
  'neopentane',
  'n-hexane',
  'nitrogen',
  'carbon-dioxide',
  'argon',
  'helium',
] as const;

/** A unit in a header, and what turns a value in the unit the draws are made in, the first of its kind, into one in it. */
type DrawnUnit = readonly [name: string, of: (x: number) => number];
const DRAWN_UNITS = {
  volume: [
    ['m3', (x) => x],
    ['bbl', (x) => x / 0.158987294928],
    ['ft3', (x) => x / 0.028316846592],
  ],
  celsius: [
    ['degC', (x) => x],
    ['K', (x) => x + 273.15],
    ['degF', (x) => x * 1.8 + 32],
  ],
  density: [
    ['kg/m3', (x) => x],
    ['t/m3', (x) => x / 1000],
    ['lb/ft3', (x) => x * 0.0624279606],
  ],
  quality: [
    ['MJ/kg', (x) => x],
    ['kWh/kg', (x) => x / 3.6],
    ['MMBtu/t', (x) => x / 1.05505585262],
    ['Btu/lb', (x) => x / 0.002326],
  ],
  energy: [
    ['MMBtu', (x) => x / 1055.05585262],
    ['GJ', (x) => x / 1000],
    ['MWh', (x) => x / 3600],
    ['Gcal', (x) => x / 4186.8],
  ],
  millibar: [
    ['mbar', (x) => x],
    ['kPa', (x) => x / 10],
    ['psia', (x) => x / 68.94757293168],
  ],
  gauge: [
    ['mbarg', (x) => x],
    ['kPag', (x) => x / 10],
    ['psig', (x) => x / 68.94757293168],
  ],
  share: [
    ['mol%', (x) => x],
    ['%', (x) => x],
    ['ppm', (x) => x * 10_000],
  ],
  fraction: [['', (x) => x / 100]],
} satisfies Record<string, readonly [DrawnUnit, ...DrawnUnit[]]>;

/** A generated register of cargoes, and a step that reads it. */
export interface DrawnLng {
  /** The CSV file. */
  text: string;
  /** The step, given the ID of each column by its name. */
  step(id: (name: string) => string): LngStep;
}

/**
 * Up to 33 cargoes and any combination of settings, in columns of every unit: volumes gauged before
 * and after or stated as transferred, compositions of up to eight components or a stated density
 * and calorific value, the gas as methane, in equilibrium, stated or left out; with blanks, slips
 * and extremes among them.
 */
export function drawnLng(d: Draws): DrawnLng {
  const header: string[] = [];
  const cells: (() => number)[] = [];
  /** A column whose values, in the first unit of the kind, are those of `value`. */
  const column = (name: string, kind: keyof typeof DRAWN_UNITS, value: () => number): void => {
    const [unit, of] = d.pick(DRAWN_UNITS[kind] as readonly [DrawnUnit, ...DrawnUnit[]]);
    header.push(unit === '' ? name : `${name} (${unit})`);
    cells.push(() => of(value()));
  };
  const around = (middle: number, width: number) => () => middle + (d.next() - 0.5) * 2 * width;

  const transfer = d.pick(LNG_TRANSFERS);
  const gauged = d.chance(0.6);
  if (gauged) {
    // Of a few cargoes no less is on board when the ship is said to be empty.
    let full = 0;
    column('Full', 'volume', () => (full = around(150_000, 20_000)()));
    column('Heel', 'volume', () => (d.chance(0.05) ? full + d.pick([0, 1, 5000]) : d.next() * 4000));
  } else column('Volume', 'volume', around(150_000, 20_000));

  const composed = d.chance(0.75);
  const components = ['methane', ...Array.from({ length: d.below(8) }, () => d.pick(DRAWN_COMPONENTS))];
  const unit = d.chance(0.2) ? ('fraction' as const) : undefined;
  if (composed) {
    // The methane is what the others leave of the cargo's total.
    let shares: number[] = [];
    const drawShares = () => {
      const rest = components.slice(1).map((c) => d.next() ** 3 * (c === 'ethane' ? 12 : c === 'propane' ? 5 : 2));
      const total = d.pick([100, 100, 100, 100, 99.4, 100.6, 98.2, 104.9]);
      shares = [total - rest.reduce((a, b) => a + b, 0), ...rest];
    };
    components.forEach((_, i) => {
      column(`X${i + 1}`, unit ?? 'share', () => {
        if (i === 0) drawShares();
        return shares[i] as number;
      });
    });
    // From 90 K to below 115 K, and a few at a limit or past it.
    const outside = [-158.15, -183.15, -150, -190] as const;
    column('T LNG', 'celsius', () => (d.chance(0.05) ? d.pick(outside) : around(-161, 2)()));
  } else {
    column('Density', 'density', around(450, 25));
    column('GCV', 'quality', around(54.5, 0.8));
  }

  const vapour = d.pick(['none', 'stated', 'state', 'state', 'state'] as const);
  const gas = composed ? d.pick(LNG_VAPOUR_GASES) : 'methane';
  const byGauge = d.chance(0.4);
  if (vapour === 'stated') column('Gas energy', 'energy', around(11_000_000, 2_000_000));
  if (vapour === 'state') {
    column('T gas', 'celsius', around(-130, 15));
    column('P gas', byGauge ? 'gauge' : 'millibar', byGauge ? around(80, 30) : around(1095, 30));
    if (byGauge) column('P air', 'millibar', around(1013, 15));
  }
  const engineRoom = d.chance(0.4);
  if (engineRoom) column('Engine room', 'energy', around(900_000, 900_000));
  const stated = {
    density: composed && d.chance(0.5),
    grossMass: composed && d.chance(0.5),
    energy: d.chance(0.6),
  };
  if (stated.density) column('Stated density', 'density', around(450, 25));
  if (stated.grossMass) column('Stated GCV', 'quality', around(54.5, 0.8));
  if (stated.energy) column('Stated energy', 'energy', around(3.65e9, 5e8));

  const combustionTemperature = d.pick([0, 15, 15.55, 20, 25]);
  const meteringTemperature = d.pick([0, 15, 15.55, 20]);
  const tolerance = d.pick([0.01, 0.6, 1, 1, 5]);
  const energyUnit = d.pick(LNG_ENERGY_UNITS);
  const chosen = LNG_OUTPUTS.filter(() => d.chance(0.8));

  const places = d.pick([3, 6, 12]);
  const lines = Array.from({ length: 4 + d.below(30) }, (_, i) => {
    const row = cells.map((value) => {
      const x = value();
      if (d.chance(0.015)) return '';
      return d.chance(0.004) ? d.pick(['-0.01', '1e308', '-1e308', '0', '-0', '5e-324']) : x.toFixed(places);
    });
    return [i, ...row].join(',');
  });
  return {
    text: [['Row', ...header].join(','), ...lines, ''].join('\n'),
    step: (id) => {
      const step = {
        kind: 'lng_energy' as const,
        transfer,
        volume: !gauged
          ? { transferred: id('Volume') }
          : transfer === 'loading'
            ? { before: id('Heel'), after: id('Full') }
            : { before: id('Full'), after: id('Heel') },
        quality: composed
          ? {
              components: components.map((component, i) => ({ component, column: id(`X${i + 1}`) })),
              ...(unit === undefined ? {} : { unit }),
              tolerance,
              temperature: id('T LNG'),
            }
          : { density: id('Density'), grossMass: id('GCV') },
        combustionTemperature,
        ...(vapour === 'stated' ? { vapour: { energy: id('Gas energy') } } : {}),
        ...(vapour === 'state'
          ? {
              vapour: {
                temperature: id('T gas'),
                pressure: id('P gas'),
                ...(byGauge ? { atmosphere: id('P air') } : {}),
                gas,
                meteringTemperature,
              },
            }
          : {}),
        ...(engineRoom ? { engineRoom: id('Engine room') } : {}),
        ...(stated.density || stated.grossMass || stated.energy
          ? {
              stated: {
                ...(stated.density ? { density: id('Stated density') } : {}),
                ...(stated.grossMass ? { grossMass: id('Stated GCV') } : {}),
                ...(stated.energy ? { energy: id('Stated energy') } : {}),
              },
            }
          : {}),
        energyUnit,
      };
      const calculated = chosen.filter((output) => lngCalculates(output, step));
      const outputs = calculated.length === 0 ? (['delivered_energy'] as const) : calculated;
      return { ...step, columns: outputs.map((output) => ({ output, name: `New ${output}` })) };
    },
  };
}
