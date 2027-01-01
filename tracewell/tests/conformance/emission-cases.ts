/**
 * LNG cargoes and emissions steps (SAD decision D-57) that the conformance and the parity suites both
 * run: six cargoes of a plant with the slips such tables have, what a ship's operator reports of whole
 * voyages, every step an engine refuses with its message, and generated cargoes with a step for each.
 */
import {
  EMISSION_OUTPUTS,
  EMISSION_TABLES,
  MARINE_FUELS,
  WARMING_POTENTIAL_SETS,
  emissionCalculates,
  type EmissionPlace,
  type EmissionSource,
  type RowId,
  type StepInput,
  type TableSchema,
} from '@tw/model';
import { idOf } from './gas-cases';
import type { Draws } from './report-cases';

export type EmissionStep = Extract<StepInput, { kind: 'cargo_emissions' }>;

/**
 * Six cargoes of a plant, each with its figures before the loading and the fuel of its ship, a carrier
 * of 174,000 m³ with slow-speed Otto engines. Two gave no pilot oil and one vented nothing that it
 * says; the fuel of a laden voyage is missing; the plant factor of L-104 is the share that is left, and
 * not what goes in for each unit that leaves; L-105 delivered more than was loaded, which the digits of
 * a figure exchanged would do; and the gas of a ballast voyage is a correction below zero.
 */
export const EMISSION_CARGOES = [
  'Cargo,Delivered (MMBtu),LNG (t),Loaded (MMBtu),Field (kgCO2e/MMBtu),Field methane (g/MMBtu),Pipeline factor,Plant factor,Plant (tCO2e),Plant methane (kg),Pilot oil (t),Gas in ballast (t),Gas laden (t),Generators (t),Mast (kg)',
  'L-101,3640000,70000,3710000,2.4,18,1.02,1.09,21500,30500,45,1150,1380,210,1200',
  'L-102,3604000,69350,3668000,2.4,18,1.02,1.09,21260,30150,,1205,1290,195,',
  'L-103,3655000,70300,3725000,2.6,20,1.02,1.09,21590,30600,38,1170,,205,800',
  'L-104,3598000,69200,3665000,2.6,20,1.02,0.92,21240,30100,41,1220,1310,200,0',
  'L-105,3725000,71650,3655000,2.5,19,1.02,1.09,21180,30050,40,1190,1330,190,950',
  'L-106,3611000,69450,3678000,2.5,19,1.02,1.09,21310,30200,44,-12,1345,205,1100',
];

/** Every value of EMISSION_CARGOES: three stages before the loading, and the fuels of both voyages. */
export function cargoStep(schema: TableSchema): EmissionStep {
  const of = (name: string) => ({ column: idOf(schema, name) });
  const inventory = { data: 'secondary', note: 'National inventory of 2025' } as const;
  const primary = { data: 'primary' } as const;
  return {
    kind: 'cargo_emissions',
    delivered: { energy: idOf(schema, 'Delivered'), mass: idOf(schema, 'LNG') },
    loaded: idOf(schema, 'Loaded'),
    sources: [
      { place: 'production', gas: 'co2e', per: 'leaving', from: of('Field'), ...inventory },
      { place: 'production', gas: 'ch4_of_co2e', per: 'leaving', from: of('Field methane'), ...inventory },
      {
        place: 'transmission',
        gas: 'co2e',
        per: 'leaving',
        from: { value: 0.9, unit: 'kgCO2e/MMBtu' },
        data: 'secondary',
      },
      {
        place: 'transmission',
        gas: 'ch4_of_co2e',
        per: 'leaving',
        from: { value: 12, unit: 'g/MMBtu' },
        data: 'secondary',
      },
      { place: 'liquefaction', gas: 'co2e', from: of('Plant'), ...primary },
      { place: 'liquefaction', gas: 'ch4_of_co2e', from: of('Plant methane'), ...primary },
      { place: 'ballast', fuel: 'mdo', from: of('Pilot oil'), ...primary, blank: 'none' },
      { place: 'ballast', fuel: 'lng_otto_slow', from: of('Gas in ballast'), ...primary },
      { place: 'laden', fuel: 'lng_otto_slow', from: of('Gas laden'), ...primary },
      {
        place: 'laden',
        fuel: 'lng_otto_medium',
        slip: 7.9,
        co2: 2.74,
        from: of('Generators'),
        ...primary,
        note: 'Slip measured on the ship',
      },
      { place: 'laden', gas: 'ch4', from: of('Mast'), ...primary, blank: 'none' },
    ],
    shrinkage: { transmission: of('Pipeline factor'), liquefaction: of('Plant factor') },
    factors: 'eu-mrv-2023',
    potentials: { set: 'ar5-100' },
    columns: EMISSION_OUTPUTS.map((output) => ({ output, name: `= ${output}` })),
  };
}

/** What a ship's operator reports of whole voyages, by gas, and one figure for everything before the loading. */
export const VOYAGE_REPORTS = [
  'Voyage,Delivered (MWh),CO2 emitted (t),CH4 emitted (kg),N2O emitted (kg),Before loading (gCO2e/MJ)',
  '031,1066760,7420,95100,310,9.1',
  '032,1056200,7180,91800,298,8.7',
  '033,1071200,6950,,301,9.4',
];

/** The voyages of VOYAGE_REPORTS with warming potentials typed as the sixth assessment report has them. */
export function voyageStep(schema: TableSchema): EmissionStep {
  const of = (name: string) => ({ column: idOf(schema, name) });
  return {
    kind: 'cargo_emissions',
    delivered: { energy: idOf(schema, 'Delivered') },
    sources: [
      { place: 'before_loading', gas: 'co2e', per: 'delivered', from: of('Before loading'), data: 'secondary' },
      { place: 'voyage', gas: 'co2', from: of('CO2 emitted'), data: 'primary' },
      { place: 'voyage', gas: 'ch4', from: of('CH4 emitted'), data: 'primary' },
      { place: 'voyage', gas: 'n2o', from: of('N2O emitted'), data: 'primary' },
    ],
    potentials: { ch4: 29.8, n2o: 273 },
    columns: [
      { output: 'total_intensity', name: 'Emissions (kgCO2e/MMBtu)' },
      { output: 'total_co2e', name: 'Emissions' },
      { output: 'shipping_co2', name: 'Ship CO2' },
      { output: 'shipping_ch4', name: 'Ship CH4' },
      { output: 'shipping_n2o', name: 'Ship N2O' },
      { output: 'secondary_share', name: 'Secondary' },
    ],
  };
}

/** Columns of every kind an emissions step must refuse or read with care, for two cargoes. */
export const EMISSION_ODDITIES = [
  'Cargo,Delivered (MMBtu),Loaded (MMBtu),LNG (t),Oil (t),Gas (t),Stage (kgCO2e/MMBtu),Plant (tCO2e),Factor,Volume (m3),Sailed,First only (t),Second only (t),Below (t),Share left',
  'L-1,3000000,3200000,60000,100,2000,5,21000,1.08,140000,2026-03-01T12:00:00Z,7,,-5,0.92',
  'L-2,3000000,3200000,60000,110,2100,5,21500,1.08,140000,2026-04-02T12:00:00Z,,8,-6.5,0.92',
];

export interface RefusedEmissionStep {
  what: string;
  step: Record<string, unknown>;
  code: string;
  message: string;
  fix: string;
}

/** A step that an engine takes on EMISSION_ODDITIES: a fuel of the laden voyage, and a figure of the plant. */
export function soundEmissionStep(schema: TableSchema): EmissionStep {
  const id = (name: string) => idOf(schema, name);
  return {
    kind: 'cargo_emissions',
    delivered: { energy: id('Delivered') },
    loaded: id('Loaded'),
    sources: [
      { place: 'laden', fuel: 'hfo', from: { column: id('Oil') }, data: 'primary' },
      { place: 'liquefaction', gas: 'co2e', per: 'leaving', from: { column: id('Stage') }, data: 'secondary' },
    ],
    factors: 'eu-mrv-2023',
    potentials: { set: 'ar5-100' },
    columns: [{ output: 'total_co2e', name: 'Emissions' }],
  };
}

/** Steps on EMISSION_ODDITIES that an engine refuses, and how. */
export function refusedEmissionSteps(schema: TableSchema): RefusedEmissionStep[] {
  const id = (name: string) => idOf(schema, name);
  const sound = soundEmissionStep(schema);
  const [oil, stage] = sound.sources as [EmissionSource, EmissionSource];
  /** The step with other settings; one that is undefined is left out. */
  const refused = (
    what: string,
    change: Record<string, unknown>,
    message: string,
    fix: string,
    code = 'INVALID_INPUT',
  ): RefusedEmissionStep => ({
    what,
    step: JSON.parse(JSON.stringify({ ...sound, ...change })) as Record<string, unknown>,
    code,
    message,
    fix,
  });
  /** The settings with the first source changed, or with the second. */
  const first = (change: Record<string, unknown>) => ({ sources: [{ ...oil, ...change }, stage] });
  const second = (change: Record<string, unknown>) => ({ sources: [oil, { ...stage, ...change }] });
  const methane = (change: Record<string, unknown> = {}) =>
    first({ fuel: undefined, gas: 'ch4', ...change, factors: undefined });
  const named = (...columns: [string, string][]) => ({ columns: columns.map(([output, name]) => ({ output, name })) });
  const factors = (of: Record<string, unknown>, place = 'production') => ({ ...second({ place }), shrinkage: of });

  const LEAVE_OUT = 'Choose a column, or leave it out.';
  const NUMBER_FIX = 'Choose a number column, or change the column type first.';
  const ANOTHER = 'Choose another column for one of them.';
  const PLANT = 'liquefaction, storage and loading';
  const ENERGY_UNITS = 'Choose a column in J, MJ, GJ, TJ, kWh, MWh, GWh, Btu, MMBtu, Gcal, or correct its unit first.';
  const NOTHING_NAMED = ['Source 1 does not say what was burned or emitted.', 'Choose a listed fuel or gas.'] as const;
  const HOW_MUCH = [
    'Source 1 does not say how much it was.',
    'Choose a column, or type an amount and its unit.',
  ] as const;
  const NO_SOURCE = [
    'The step names nothing that was burned or emitted.',
    'Give at least one source: a fuel the ship burned, or what a stage emitted.',
  ] as const;
  const NOTE = ['The note of source 1 is not a text of 1 to 200 characters.', 'Shorten it, or leave it out.'] as const;
  const BLANK = [
    'Source 1 says of an empty cell something other than that it means none, or has no column.',
    'Leave it out, or say that an empty cell of its column means none.',
  ] as const;
  const TABLE = [
    'The step names a fuel, and no listed table of emission factors.',
    'Choose the table whose factors the statement is to follow.',
  ] as const;
  const WARMING = [
    'The step does not say how much methane and nitrous oxide warm compared with CO₂.',
    'Choose a listed set of warming potentials, or type both.',
  ] as const;
  const WARMING_FIX = 'Type how many tonnes of CO₂ warm as much as a tonne of the gas does.';
  const FACTOR_FIX =
    'Type the energy that goes into the stage for each unit that leaves it, such as 1.08, or choose its column.';
  const NEEDED_FIX =
    'Give the shrinkage factor of that stage: the energy that goes into it for each unit that leaves it, 1 when it uses none.';
  const COLUMNS = [
    'The new columns are not a list of values and names.',
    'Choose the values to calculate, and name the column of each.',
  ] as const;
  const NONE = 'No cargo has all the values the step needs: ';
  return [
    refused(
      'no energy delivered',
      { delivered: {} },
      'The step does not say which column holds the energy delivered.',
      'Choose the column of the energy delivered by gross calorific value.',
    ),
    refused(
      'a mass that is no column',
      { delivered: { energy: id('Delivered'), mass: 4 } },
      'The step does not say which column holds the LNG delivered.',
      LEAVE_OUT,
    ),
    refused(
      'an energy loaded that is no column',
      { loaded: 3_200_000 },
      'The step does not say which column holds the energy loaded.',
      LEAVE_OUT,
    ),
    refused('no source', { sources: [] }, ...NO_SOURCE),
    refused('sources that are no list', { sources: { ...oil } }, ...NO_SOURCE),
    refused(
      'fifty-one sources',
      { sources: Array.from({ length: 51 }, () => oil) },
      'The step names 51 sources, more than 50.',
      'Add some of them up first, such as in a calculated column.',
    ),
    refused(
      'an unknown place',
      first({ place: 'regasification' }),
      'Source 1 does not say where it was burned or emitted.',
      'Choose a stage of the chain or a voyage.',
    ),
    refused('a source of nothing', first({ fuel: undefined }), ...NOTHING_NAMED),
    refused('a fuel and a gas', first({ gas: 'co2' }), ...NOTHING_NAMED),
    refused('an unknown fuel', first({ fuel: 'ammonia' }), ...NOTHING_NAMED),
    refused('an unknown gas', first({ fuel: undefined, gas: 'sf6' }), ...NOTHING_NAMED),
    refused(
      'a fuel of a stage',
      first({ place: 'liquefaction' }),
      `Source 1 is heavy fuel oil, which is counted for a voyage and not for ${PLANT}.`,
      'Give what the stage emitted, or choose a voyage.',
    ),
    refused(
      'a fuel for a unit of energy',
      first({ per: 'delivered' }),
      'Source 1 is heavy fuel oil, which is given by its mass and not for a unit of energy.',
      'Leave the energy out.',
    ),
    refused(
      'oil that leaves unburned',
      first({ slip: 1 }),
      'Source 1 gives the share of heavy fuel oil that leaves unburned, which is counted only for LNG.',
      'Leave the share out.',
    ),
    refused(
      'more gas unburned than there was',
      first({ fuel: 'lng_diesel_slow', slip: 100.5 }),
      'The share of source 1 that leaves unburned is given as 100.5, which is not a number from 0 to 100.',
      'Type it in % of the mass of the fuel.',
    ),
    refused(
      'a CO₂ factor for each gigajoule',
      first({ co2: 77.4 }),
      'The CO₂ of source 1 is given as 77.4 t for each tonne of fuel, which is not a number above 0 and up to 3.67, what pure carbon gives.',
      'Type the tonnes of CO₂ that a tonne of the fuel gives when it burns.',
    ),
    refused(
      'a gas with a slip',
      methane({ slip: 3.1 }),
      'Source 1 is methane and not a fuel, so it has no share that leaves unburned and no CO₂ factor.',
      'Leave both out.',
    ),
    refused(
      'a figure for an unknown energy',
      second({ per: 'loaded' }),
      'Source 2 does not say for which energy it is.',
      'Choose the energy that left the stage or the energy delivered.',
    ),
    refused(
      'a voyage by the energy that left it',
      second({ place: 'laden' }),
      'Source 2 is for the energy that left a stage, and the laden voyage is counted by the energy delivered.',
      'Give the figure for the energy delivered.',
    ),
    refused('no amount', first({ from: {} }), ...HOW_MUCH),
    refused('an amount given twice', first({ from: { column: id('Oil'), value: 1, unit: 't' } }), ...HOW_MUCH),
    refused('an amount without its unit', first({ from: { value: 100 } }), ...HOW_MUCH),
    refused(
      'an offset',
      second({ gas: 'co2e', per: undefined, from: { value: -5000, unit: 'tCO2e' } }),
      'Source 2 is given as -5000, which is not a number of zero or more.',
      'Type what was burned or emitted. Credits and offsets are not a part of it.',
    ),
    refused(
      'data of neither kind',
      first({ data: undefined }),
      'Source 1 does not say whether its data are primary or secondary.',
      'Choose primary for data of the chain of these cargoes, and secondary for those of an industry, a region or a typical stage.',
    ),
    refused('empty cells of another meaning', first({ blank: 'zero' }), ...BLANK),
    refused('empty cells of a typed amount', first({ blank: 'none', from: { value: 4, unit: 't' } }), ...BLANK),
    refused('a blank note', first({ note: ' ' }), ...NOTE),
    refused('a long note', first({ note: 'x'.repeat(201) }), ...NOTE),
    refused(
      'a stage counted twice',
      { sources: [oil, stage, { ...stage, place: 'before_loading' }] },
      `The step gives everything before the loading as one figure and ${PLANT} by itself, which would count it twice.`,
      'Leave one of the two out.',
    ),
    refused(
      'methane of a figure that is not given',
      second({ gas: 'ch4_of_co2e' }),
      `Source 2 is methane that a CO₂ equivalent already holds, and the step gives no CO₂ equivalent for ${PLANT}.`,
      'Give the CO₂ equivalent of the same place, or choose methane that is added.',
    ),
    refused(
      'one shrinkage factor',
      { shrinkage: 1.08 },
      'The shrinkage factors are not given stage by stage.',
      'Give those of the transmission and the liquefaction, or leave them out.',
    ),
    refused(
      'a shrinkage factor that is needed',
      factors({ liquefaction: { value: 1.09 } }),
      'Source 2 is for the energy that left production and gathering, and the step does not say how much of it transmission used up.',
      NEEDED_FIX,
    ),
    refused(
      'both shrinkage factors missing',
      second({ place: 'transmission' }),
      `Source 2 is for the energy that left transmission, and the step does not say how much of it ${PLANT} used up.`,
      NEEDED_FIX,
    ),
    refused(
      'the share that is left as a shrinkage factor',
      factors({ liquefaction: { value: 0.92 } }, 'transmission'),
      `The shrinkage factor of ${PLANT} is given as 0.92, which is not a number of 1 or more.`,
      FACTOR_FIX,
    ),
    refused(
      'a shrinkage factor of nothing',
      factors({ transmission: {} }),
      'The shrinkage factor of transmission is given as undefined, which is not a number of 1 or more.',
      FACTOR_FIX,
    ),
    refused(
      'a shrinkage factor that none needs',
      { shrinkage: { liquefaction: { value: 1.09 } } },
      `The step gives the shrinkage factor of ${PLANT}, and no source is for the energy that left a stage before it.`,
      'Leave the factor out.',
    ),
    refused(
      'no energy loaded',
      { loaded: undefined },
      `Source 2 is for the energy that left ${PLANT}, and the step does not say how much energy was loaded.`,
      'Choose the column of the energy loaded, or give the figure for the energy delivered.',
    ),
    refused('no table of factors', { factors: undefined }, ...TABLE),
    refused('an unknown table of factors', { factors: 'eu-mrv-2016' }, ...TABLE),
    refused(
      'a table of factors that none needs',
      { sources: [stage] },
      'The step names a table of emission factors, and no fuel that it would be used for.',
      'Leave the table out.',
    ),
    refused(
      'warming potentials that none needs',
      { sources: [stage], factors: undefined },
      'The step gives warming potentials, and no fuel, methane or nitrous oxide that they would be used for.',
      'Leave them out.',
    ),
    refused('no warming potentials', { potentials: undefined }, ...WARMING),
    refused('unknown warming potentials', { potentials: { set: 'ar3-100' } }, ...WARMING),
    refused('warming potentials given twice', { potentials: { set: 'ar5-100', ch4: 28, n2o: 265 } }, ...WARMING),
    refused(
      'methane that does not warm',
      { potentials: { ch4: 0, n2o: 265 } },
      'The warming potential of methane is given as 0, which is not a number above zero.',
      WARMING_FIX,
    ),
    refused(
      'one warming potential',
      { potentials: { ch4: 28 } },
      'The warming potential of nitrous oxide is given as undefined, which is not a number above zero.',
      WARMING_FIX,
    ),
    refused(
      'an unknown column',
      first({ from: { column: 'c99' } }),
      'There is no column c99 at this step.',
      'Choose a listed column.',
      'NOT_FOUND',
    ),
    refused(
      'an energy that is text',
      { delivered: { energy: id('Cargo') } },
      'Cargo holds string values, and the energy delivered is a number.',
      NUMBER_FIX,
    ),
    refused(
      'an energy without a unit',
      { delivered: { energy: id('Factor') } },
      'Factor has no unit, and the energy delivered needs one.',
      'Set the column unit first, such as MMBtu.',
    ),
    refused(
      'a mass for an energy',
      { delivered: { energy: id('LNG') } },
      'LNG is in t, which is not a unit of energy.',
      ENERGY_UNITS,
    ),
    refused(
      'an energy for a mass',
      { delivered: { energy: id('Delivered'), mass: id('Loaded') } },
      'Loaded is in MMBtu, which is not a unit of mass.',
      'Choose a column in kg, t, lb, or correct its unit first.',
    ),
    refused(
      'one energy for both',
      { loaded: id('Delivered') },
      'Delivered is chosen for the energy delivered and for the energy loaded.',
      ANOTHER,
    ),
    refused(
      'an amount that is a time',
      first({ from: { column: id('Sailed') } }),
      'Sailed holds datetime values, and the amount of source 1 is a number.',
      NUMBER_FIX,
    ),
    refused(
      'an amount without a unit',
      first({ from: { column: id('Factor') } }),
      'Factor has no unit, and the amount of source 1 needs one.',
      'Set the column unit first, such as t.',
    ),
    refused(
      'one amount for two fuels',
      second({ place: 'ballast', gas: undefined, fuel: 'mdo', per: undefined, from: { column: id('Oil') } }),
      'Oil is chosen for the amount of source 1 and for the amount of source 2.',
      ANOTHER,
    ),
    refused(
      'a fuel by volume',
      first({ from: { column: id('Volume') } }),
      'Source 1 is in m3, which is not a unit of mass.',
      'Give it in kg, t, lb, or correct its unit first.',
    ),
    refused(
      'a CO₂ equivalent by volume',
      second({ per: undefined, from: { column: id('Volume') } }),
      'Source 2 is in m3, which is not a unit of mass of CO₂ equivalent or mass or CO₂ equivalent per unit of energy or mass per unit of energy.',
      'Give it in tCO2e, kgCO2e, kg, t, lb, kgCO2e/MMBtu, tCO2e/MMBtu, lbCO2e/MMBtu, gCO2e/MJ, kgCO2e/GJ, tCO2e/TJ, gCO2e/kWh, kgCO2e/MWh, kg/MMBtu, t/MMBtu, g/MMBtu, lb/MMBtu, g/MJ, kg/GJ, kg/TJ, t/TJ, g/kWh, kg/MWh, or correct its unit first.',
    ),
    refused(
      'methane as a CO₂ equivalent',
      second({ gas: 'ch4' }),
      'Source 2 is in kgCO2e/MMBtu, which is not a unit of mass or mass per unit of energy.',
      'Give it in kg, t, lb, kg/MMBtu, t/MMBtu, g/MMBtu, lb/MMBtu, g/MJ, kg/GJ, kg/TJ, t/TJ, g/kWh, kg/MWh, or correct its unit first.',
    ),
    refused(
      'an unknown unit',
      first({ from: { value: 4, unit: 'barrels' } }),
      'There is no unit barrels in the unit registry.',
      'Choose a listed unit.',
    ),
    refused(
      'a figure for no energy',
      second({ per: undefined }),
      'Source 2 is in kgCO2e/MMBtu, for each unit of energy, and does not say for which energy.',
      'Say whether it is for the energy that left the stage or for the energy delivered.',
    ),
    refused(
      'an amount for an energy',
      second({ from: { column: id('Plant') } }),
      'Source 2 is in tCO2e, an amount for each cargo, and says for which energy it is.',
      'Leave the energy out, or give a figure for each unit of energy.',
    ),
    refused(
      'a shrinkage factor in tonnes',
      factors({ liquefaction: { column: id('LNG') } }, 'transmission'),
      `LNG is in t, and the shrinkage factor of ${PLANT} is a ratio without a unit.`,
      'Choose a column without a unit, or correct its unit first.',
    ),
    refused(
      'one shrinkage factor for two stages',
      factors({ transmission: { column: id('Factor') }, liquefaction: { column: id('Factor') } }),
      `Factor is chosen for the shrinkage factor of transmission and for the shrinkage factor of ${PLANT}.`,
      ANOTHER,
    ),
    refused('columns that are no list', { columns: { output: 'total_co2e', name: 'Emissions' } }, ...COLUMNS),
    refused('a column without a name', { columns: [{ output: 'total_co2e' }] }, ...COLUMNS),
    refused('no value', { columns: [] }, 'The step calculates no value.', 'Choose at least one value.'),
    refused(
      'an unknown value',
      named(['sox', 'SOx']),
      'An emissions step does not calculate sox.',
      'Choose a listed value.',
    ),
    refused(
      'methane that a source leaves open',
      named(['total_co2e', 'Emissions'], ['total_ch4', 'Methane']),
      'With these settings the step does not calculate total_ch4: no source gives it, or one leaves open how much of its CO₂ equivalent is methane.',
      'Leave it out, or give the sources it needs.',
    ),
    refused(
      'a voyage that no source is of',
      named(['ballast_co2e', 'Ballast']),
      'With these settings the step does not calculate ballast_co2e: no source gives it, or one leaves open how much of its CO₂ equivalent is methane.',
      'Leave it out, or give the sources it needs.',
    ),
    refused(
      'a blank name',
      named(['total_co2e', ' ']),
      'One of the new columns has no name.',
      'Type a name for each new column.',
    ),
    refused(
      "a column's name",
      named(['total_co2e', 'Plant']),
      'There is already a column named Plant.',
      'Choose another name.',
    ),
    refused(
      'one value twice',
      named(['total_co2e', 'E1'], ['total_co2e', 'E2']),
      'E1 and E2 would hold the same values.',
      'Calculate each of them in one column.',
    ),
    refused(
      'names that make one column ID',
      named(['total_co2e', 'CO2e (t)'], ['total_intensity', 'CO2e [t]']),
      'CO2e [t] would have the same column ID as CO2e (t).',
      'Choose another name.',
    ),
    refused(
      'no cargo with every amount',
      {
        sources: [
          { ...oil, from: { column: id('Second only') } },
          { ...oil, place: 'ballast', from: { column: id('First only') } },
        ],
      },
      `${NONE}row 1 has no value in Second only.`,
      'Check that each value is read from the column that holds it, or say that an empty cell means none.',
    ),
    refused(
      'amounts below zero',
      first({ from: { column: id('Below') } }),
      `${NONE}row 1 has -5 in Below, which cannot be.`,
      'Check that each value is read from the column that holds it, and the unit of each column.',
    ),
    refused(
      'a column of the share that is left',
      factors({ liquefaction: { column: id('Share left') } }, 'transmission'),
      `${NONE}row 1 has 0.92 in Share left, which cannot be.`,
      'Check that each value is read from the column that holds it, and the unit of each column.',
    ),
  ];
}

/** A unit in a header, and what turns a value in the unit the draws are made in, the first of its kind, into one in it. */
type DrawnUnit = readonly [name: string, of: (x: number) => number];
const BTU = 1055.05585262;
const LB = 0.45359237;
const DRAWN_UNITS = {
  mass: [
    ['t', (x) => x],
    ['kg', (x) => x * 1000],
    ['lb', (x) => (x * 1000) / LB],
  ],
  co2e: [
    ['tCO2e', (x) => x],
    ['kgCO2e', (x) => x * 1000],
    ['t', (x) => x],
  ],
  energy: [
    ['MMBtu', (x) => x],
    ['GJ', (x) => (x * BTU) / 1000],
    ['TJ', (x) => (x * BTU) / 1e6],
    ['MWh', (x) => (x * BTU) / 3600],
    ['kWh', (x) => (x * BTU) / 3.6],
    ['Gcal', (x) => (x * BTU) / 4186.8],
  ],
  mass_per: [
    ['kg/MMBtu', (x) => x],
    ['g/MMBtu', (x) => x * 1000],
    ['t/MMBtu', (x) => x / 1000],
    ['lb/MMBtu', (x) => x / LB],
    ['g/MJ', (x) => (x * 1000) / BTU],
    ['kg/GJ', (x) => (x * 1000) / BTU],
    ['kg/TJ', (x) => (x * 1e6) / BTU],
    ['t/TJ', (x) => (x * 1000) / BTU],
    ['g/kWh', (x) => (x * 3600) / BTU],
    ['kg/MWh', (x) => (x * 3600) / BTU],
  ],
  co2e_per: [
    ['kgCO2e/MMBtu', (x) => x],
    ['tCO2e/MMBtu', (x) => x / 1000],
    ['lbCO2e/MMBtu', (x) => x / LB],
    ['gCO2e/MJ', (x) => (x * 1000) / BTU],
    ['kgCO2e/GJ', (x) => (x * 1000) / BTU],
    ['tCO2e/TJ', (x) => (x * 1000) / BTU],
    ['gCO2e/kWh', (x) => (x * 3600) / BTU],
    ['kgCO2e/MWh', (x) => (x * 3600) / BTU],
    ['kg/MMBtu', (x) => x],
  ],
  ratio: [
    ['', (x) => x],
    ['fraction', (x) => x],
    ['%', (x) => x * 100],
  ],
} satisfies Record<string, readonly [DrawnUnit, ...DrawnUnit[]]>;
type DrawnKind = keyof typeof DRAWN_UNITS;

/** Generated cargoes, and a step that reads them. */
export interface DrawnEmissions {
  /** The CSV file. */
  text: string;
  /** Rows to exclude before the step is applied. */
  excluded: RowId[];
  /** The step, given the ID of each column by its name. */
  step(id: (name: string) => string): EmissionStep;
}

/**
 * Up to 40 cargoes, in energies and masses of every unit, and up to twelve sources: one figure for
 * everything before the loading or some of its stages, and any of the voyages, by fuels of every kind
 * or by gas, each as an amount or for a unit of energy, from a column or typed, with slips and CO₂
 * factors of the ship's own; blanks, slips of the pen and extremes among the cells, and rows excluded.
 */
export function drawnEmissions(d: Draws): DrawnEmissions {
  const header: string[] = [];
  const cells: ((row: number) => string)[] = [];
  const places = d.pick([1, 3, 6, 12]);
  /** A column of numbers whose values, in the first unit of the kind, are those of `value`; null is an empty cell. */
  const numbers = (name: string, kind: DrawnKind, value: (row: number) => number | null): void => {
    const [unit, of] = d.pick(DRAWN_UNITS[kind] as readonly [DrawnUnit, ...DrawnUnit[]]);
    header.push(unit === '' ? name : `${name} (${unit})`);
    cells.push((row) => {
      const x = value(row);
      if (x === null || d.chance(0.008)) return '';
      if (d.chance(0.004)) return d.pick(['-0.01', '1e308', '-1e308', '0', '-0', '5e-324']);
      // A ratio keeps the digits that tell it from one.
      return of(x).toFixed(kind === 'ratio' ? Math.max(places, 4) : places);
    });
  };
  const count = 4 + d.below(37);
  const cargoes = Array.from({ length: count }, () => {
    const delivered = 2_500_000 + d.below(1_500_000);
    return { delivered, loaded: delivered * (0.995 + d.next() * 0.05) };
  });
  const cargo = (r: number) => cargoes[r] as (typeof cargoes)[number];
  header.push('Cargo');
  cells.push((r) => `L-${100 + r}`);
  numbers('Delivered', 'energy', (r) => cargo(r).delivered);
  const mass = d.chance(0.5);
  if (mass) numbers('LNG', 'mass', (r) => cargo(r).delivered / 52);

  // Before the loading: nothing, one figure, or some of the stages.
  const stages = (['production', 'transmission', 'liquefaction'] as const).filter(() => d.chance(0.6));
  const before: EmissionPlace[] = d.chance(0.25) ? [] : d.chance(0.3) ? ['before_loading'] : stages;
  const voyages = (['ballast', 'laden', 'voyage'] as const).filter((p) => d.chance(p === 'voyage' ? 0.25 : 0.7));
  const at: EmissionPlace[] = [...before, ...voyages];
  if (at.length === 0) at.push('voyage');

  type From = (id: (name: string) => string) => EmissionSource['from'];
  /** An amount as a column or typed, with what of an empty cell a step says. */
  const amount = (kind: DrawnKind, usual: number): { from: From; blank?: 'none' } => {
    const name = `Source ${header.length}`;
    if (d.chance(0.25)) {
      const [unit, of] = d.pick(DRAWN_UNITS[kind] as readonly [DrawnUnit, ...DrawnUnit[]]);
      const value = d.chance(0.05) ? 0 : of(usual * d.next());
      return { from: () => ({ value, unit }) };
    }
    const none = d.chance(0.4);
    numbers(name, kind, () => (none && d.chance(0.3) ? null : usual * d.next()));
    return { from: (id) => ({ column: id(name) }), ...(none ? { blank: 'none' as const } : {}) };
  };
  type Drawn = { of: Record<string, unknown>; from: From };
  const sources: Drawn[] = [];
  for (const place of at) {
    const ship = place === 'ballast' || place === 'laden' || place === 'voyage';
    for (let n = 1 + d.below(3); n > 0 && sources.length < 12; n--) {
      const about = {
        data: d.pick(['primary', 'primary', 'secondary']),
        ...(d.chance(0.2) ? { note: d.pick(['Noon reports', 'Inventory of 2025', 'Gemessen: 7,9 %']) } : {}),
      };
      if (ship && d.chance(0.7)) {
        const fuel = d.pick(MARINE_FUELS);
        const { from, ...blank } = amount('mass', 2000);
        sources.push({
          of: {
            place,
            fuel,
            ...(fuel.startsWith('lng') && d.chance(0.3) ? { slip: d.pick([0, 0.2, 1.9, 7.9, 100]) } : {}),
            ...(d.chance(0.2) ? { co2: d.pick([2.74, 2.755, 3.19, 3.67]) } : {}),
            ...about,
            ...blank,
          },
          from,
        });
        continue;
      }
      const gas = d.pick(['co2', 'ch4', 'n2o', 'co2e', 'co2e'] as const);
      const given = (of: typeof gas | 'ch4_of_co2e') => {
        const per = d.pick([undefined, 'leaving', 'delivered'] as const);
        const for_ = ship && per === 'leaving' ? undefined : per;
        const usual = { co2: 9000, ch4: 90, n2o: 0.4, co2e: 20_000, ch4_of_co2e: 60 }[of];
        const kinds = of === 'co2e' ? (['co2e', 'co2e_per'] as const) : (['mass', 'mass_per'] as const);
        const { from, ...blank } = amount(kinds[for_ === undefined ? 0 : 1], for_ === undefined ? usual : usual / 3500);
        sources.push({
          of: { place, gas: of, ...(for_ === undefined ? {} : { per: for_ }), ...about, ...blank },
          from,
        });
      };
      given(gas);
      if (gas === 'co2e' && d.chance(0.5)) given('ch4_of_co2e');
    }
  }
  const leaves = (...of: string[]) =>
    sources.some((s) => s.of['per'] === 'leaving' && of.includes(s.of['place'] as string));
  const loaded = leaves(...at) || d.chance(0.4);
  if (loaded) numbers('Loaded', 'energy', (r) => cargo(r).loaded);
  const factor = (name: string, needed: boolean): ((id: (name: string) => string) => object) | null => {
    if (!needed) return null;
    const value = d.pick([1, 1.02, 1.08, 1.12]);
    if (d.chance(0.4)) return () => ({ value });
    numbers(name, 'ratio', () => value + d.next() * 0.02);
    return (id) => ({ column: id(name) });
  };
  const transmission = factor('Pipeline', leaves('production'));
  const liquefaction = factor('Plant', leaves('production', 'transmission'));
  const fuel = sources.some((s) => 'fuel' in s.of);
  const warms = fuel || sources.some((s) => s.of['gas'] === 'ch4' || s.of['gas'] === 'n2o');
  const table = d.pick(EMISSION_TABLES);
  const potentials = d.chance(0.7) ? { set: d.pick(WARMING_POTENTIAL_SETS) } : { ch4: 82.5, n2o: 273 };
  const wanted = EMISSION_OUTPUTS.filter(() => d.chance(0.75));

  const filled = cells.map((cell) => cargoes.map((_, r) => cell(r)));
  // A column of no value at all would be read as text.
  for (const of of filled) if (!of.some((v) => v !== '')) of[0] = '1';
  const lines = cargoes.map((_, r) => filled.map((of) => of[r]).join(','));
  return {
    text: [header.join(','), ...lines, ''].join('\n'),
    excluded: d.chance(0.3) ? cargoes.map((_, r) => r).filter(() => d.chance(0.1)) : [],
    step: (id) => {
      const settings = {
        delivered: { energy: id('Delivered'), ...(mass ? { mass: id('LNG') } : {}) },
        ...(loaded ? { loaded: id('Loaded') } : {}),
        sources: sources.map(({ of, from }) => ({ ...of, from: from(id) })),
        ...(transmission === null && liquefaction === null
          ? {}
          : {
              shrinkage: {
                ...(transmission === null ? {} : { transmission: transmission(id) }),
                ...(liquefaction === null ? {} : { liquefaction: liquefaction(id) }),
              },
            }),
        ...(fuel ? { factors: table } : {}),
        ...(warms ? { potentials } : {}),
      } as Omit<EmissionStep, 'kind' | 'columns'>;
      const calculated = wanted.filter((output) => emissionCalculates(output, settings));
      const outputs = calculated.length === 0 ? (['total_co2e'] as const) : calculated;
      return {
        kind: 'cargo_emissions',
        ...settings,
        columns: outputs.map((output) => ({ output, name: `New ${output}` })),
      };
    },
  };
}
