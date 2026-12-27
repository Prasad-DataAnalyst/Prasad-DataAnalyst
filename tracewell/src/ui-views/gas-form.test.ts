/** The gas-properties dialog's form (SAD decision D-53): what headers propose, the names of the new columns and the step. */
import { describe, expect, it } from 'vitest';
import {
  GAS_PROPERTIES,
  NO_CONVENTIONS,
  detection,
  type ColumnSchema,
  type GasComponentInfo,
  type GasComponentList,
  type GasSummary,
  type LogicalType,
  type TableSchema,
} from '@tw/model';
import {
  GAS_PROPERTY_LABELS,
  componentNamed,
  gasColumnName,
  gasNotes,
  gasStep,
  initialGas,
  lacksUnit,
  nameOf,
  proposedComponents,
  shareColumns,
  type GasForm,
} from './gas-form';

const component = (id: string, name: string, formula: string, ...aliases: string[]): GasComponentInfo => ({
  id,
  name,
  formula,
  aliases,
});

/** Components as the engines list them, with the other names of each: those that these tests need. */
const LIST: Omit<GasComponentList, 'lng'> = {
  version: '2026.1',
  sha256: '0'.repeat(64),
  standard: 'ISO 6976:2016',
  basis: 'Some components of ISO 6976:2016.',
  sources: [],
  components: [
    component('methane', 'Methane', 'CH4', 'C1', 'CH4'),
    component('ethane', 'Ethane', 'C2H6', 'C2', 'C2H6'),
    component('propane', 'Propane', 'C3H8', 'C3', 'C3H8'),
    component('n-butane', 'n-Butane', 'C4H10', 'nC4', 'nC4H10', 'normal butane', 'butane, n-'),
    component('isobutane', 'Isobutane', 'C4H10', 'iC4', 'iC4H10', 'iso-C4', 'i-butane', 'butane, i-'),
    component('n-pentane', 'n-Pentane', 'C5H12', 'nC5', 'nC5H12', 'normal pentane', 'pentane, n-'),
    component('isopentane', 'Isopentane', 'C5H12', 'iC5', 'iC5H12', 'iso-C5', 'i-pentane', 'pentane, i-'),
    component('n-hexane', 'n-Hexane', 'C6H14', 'nC6', 'nC6H14', 'normal hexane', 'hexane', 'C6'),
    component('2-methylpentane', '2-Methylpentane', 'C6H14', 'isohexane'),
    component('n-heptane', 'n-Heptane', 'C7H16', 'nC7', 'nC7H16', 'normal heptane', 'heptane', 'C7', 'C7H16'),
    component('hydrogen', 'Hydrogen', 'H2', 'H2'),
    component('hydrogen-sulfide', 'Hydrogen sulfide', 'H2S', 'H2S', 'hydrogen sulphide'),
    component('carbon-monoxide', 'Carbon monoxide', 'CO', 'CO'),
    component('helium', 'Helium', 'He', 'He'),
    component('argon', 'Argon', 'Ar', 'Ar'),
    component('nitrogen', 'Nitrogen', 'N2', 'N2'),
    component('oxygen', 'Oxygen', 'O2', 'O2'),
    component('carbon-dioxide', 'Carbon dioxide', 'CO2', 'CO2'),
  ],
};

/** A column as the reader leaves it: the header `Methane (mol%)` gives the name Methane and the unit %. */
function col(id: string, name: string, unit: string | null, header = name, type: LogicalType = 'number'): ColumnSchema {
  return {
    id,
    name,
    sourceHeader: [header],
    sourceIndex: Number(id.slice(1)),
    type: detection(type, 'high', 'test', 'test'),
    role: detection<ColumnSchema['role']['value']>('measure', 'high', 'test', 'test'),
    unit: detection<string | null>(unit, 'high', 'test', 'test'),
    quantity: null,
    nullMarkers: detection<string[]>([], 'high', 'test', 'test'),
  };
}

function table(...columns: ColumnSchema[]): TableSchema {
  return {
    datasetId: 'd1',
    name: 'chromatograph',
    source: { fileId: 'f', fileName: 'chromatograph.csv', format: 'csv' },
    rowCount: 3,
    columns,
    crs: null,
    geometryColumn: null,
    partial: false,
  };
}

const ANALYSIS = table(
  col('c0', 'Sample', null, 'Sample', 'string'),
  col('c1', 'Methane', '%', 'Methane (mol%)'),
  col('c2', 'Ethane', '%', 'Ethane (mol%)'),
  col('c3', 'C6+', '%', 'C6+ (mol%)'),
  col('c4', 'Nitrogen', '%', 'Nitrogen (mol%)', 'integer'),
  col('c5', 'H2S', 'ppm', 'H2S (ppmv)'),
  col('c6', 'Pressure', 'bar', 'Pressure (barg)'),
);

describe('the component a header names', () => {
  it.each([
    ['Methane', 'methane'],
    ['C1', 'methane'],
    ['CH4 mol%', 'methane'],
    ['x(CH4)', 'methane'],
    ['CH4_mole_fraction', 'methane'],
    ['Nitrogen N2', 'nitrogen'],
    ['Nitrogen content, % mol', 'nitrogen'],
    ['n-Butane (nC4)', 'n-butane'],
    ['Butane, n-', 'n-butane'],
    ['NC4', 'n-butane'],
    ['i-C4', 'isobutane'],
    ['iso-Butane', 'isobutane'],
    ['2-Methylpentane', '2-methylpentane'],
    ['Hexane', 'n-hexane'],
    ['Hydrogen', 'hydrogen'],
    ['Hydrogen sulphide [ppmv]', 'hydrogen-sulfide'],
    ['CO', 'carbon-monoxide'],
    ['CO2 (norm %)', 'carbon-dioxide'],
    ['Gas composition: Helium', 'helium'],
  ])('is found in "%s"', (header, component) => {
    expect(componentNamed(header, LIST)).toBe(component);
  });

  it.each([
    // Several components in one: what stands for them is the user's choice.
    'C6+',
    'C7+ fraction',
    'O2/Ar',
    'O2+Ar',
    'Nitrogen + helium',
    'n-Butane and i-Butane',
    // Which of the isomers is not said.
    'C4',
    'C5',
    'Butane',
    'C4H10',
    'Pentanes',
    // Not a share of the gas, or not only that.
    'CO2 emissions',
    'Methane rate',
    'Gas',
    'mol%',
    '',
  ])('is not found in "%s"', (header) => {
    expect(componentNamed(header, LIST)).toBeNull();
  });
});

describe('the columns of a composition', () => {
  it('are numbers in %, fraction or ppm, or without a unit', () => {
    expect(shareColumns(ANALYSIS).map((c) => c.id)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
    const bare = table(col('c0', 'C1', null), col('c1', 'C2', 'fraction'), col('c2', 'Flow', 'MJ/kg'));
    expect(shareColumns(bare).map((c) => c.id)).toEqual(['c0', 'c1']);
  });

  it('are proposed by their names, C6+ left to the user', () => {
    expect(proposedComponents(ANALYSIS, LIST)).toEqual({
      c1: 'methane',
      c2: 'ethane',
      c4: 'nitrogen',
      c5: 'hydrogen-sulfide',
    });
    // A column renamed to a component's name is read as it.
    expect(proposedComponents(table(col('c0', 'Methane', '%', 'Peak 1')), LIST)).toEqual({ c0: 'methane' });
    expect(proposedComponents(table(col('c0', 'Peak 1', '%', 'Methane')), LIST)).toEqual({ c0: 'methane' });
  });

  it('are one for each component: mole fractions before others, never those by mass', () => {
    const both = table(
      col('c0', 'C1 vol', '%', 'C1 (vol%)'),
      col('c1', 'C1', '%'),
      col('c2', 'C1 mol', '%', 'C1 (mol%)'),
      col('c3', 'C1 again', '%', 'C1 (mol%)'),
      col('c4', 'C2 wt', '%', 'C2 (wt%)'),
      col('c5', 'C3', '%', 'C3 (vol%)'),
      col('c6', 'N2', '%'),
      col('c7', 'Nitrogen', '%'),
    );
    expect(proposedComponents(both, LIST)).toEqual({ c2: 'methane', c5: 'propane', c6: 'nitrogen' });
  });
});

describe('the names of the new columns', () => {
  it('state the reference temperatures the values depend on, combustion before metering', () => {
    const names = (combustion: number | null, metering: number | null) =>
      GAS_PROPERTIES.map((p) => gasColumnName(p, combustion, metering));
    expect(names(25, 0)).toEqual([
      'GCV 25/0 °C',
      'NCV 25/0 °C',
      'GCV by mass 25 °C',
      'NCV by mass 25 °C',
      'GCV by mole 25 °C',
      'NCV by mole 25 °C',
      'Wobbe index 25/0 °C',
      'Net Wobbe index 25/0 °C',
      'Density 0 °C',
      'Relative density 0 °C',
      'Molar mass',
      'Compression factor 0 °C',
      'Component total',
    ]);
    // 60 °F as its contracts write it, alone and beside the other scale.
    expect(names(15.55, 15.55).slice(0, 3)).toEqual(['GCV 60/60 °F', 'NCV 60/60 °F', 'GCV by mass 60 °F']);
    expect(gasColumnName('gross_volume', 15.55, 15)).toBe('GCV 60 °F/15 °C');
    expect(gasColumnName('gross_volume', 25, null)).toBe('GCV');
    for (const at of [names(25, 0), names(15.55, 15.55), names(null, null)]) expect(new Set(at).size).toBe(at.length);
  });

  it('follow the temperatures until one is typed', () => {
    const form: GasForm = {
      ...initialGas(ANALYSIS, LIST, NO_CONVENTIONS),
      combustion: 15,
      metering: 15,
      names: { density: 'Density at base' },
    };
    expect(nameOf(form, 'gross_volume')).toBe('GCV 15/15 °C');
    expect(nameOf({ ...form, metering: 0 }, 'gross_volume')).toBe('GCV 15/0 °C');
    expect(nameOf({ ...form, metering: 0 }, 'density')).toBe('Density at base');
  });

  it('have a label for each property', () => {
    expect(new Set(GAS_PROPERTIES.map((p) => GAS_PROPERTY_LABELS[p])).size).toBe(GAS_PROPERTIES.length);
  });
});

describe('the step', () => {
  const start = initialGas(ANALYSIS, LIST, NO_CONVENTIONS);
  const form: GasForm = { ...start, combustion: 25, metering: 0 };

  it('assumes no reference temperature, and starts with those of the conventions', () => {
    expect([start.combustion, start.metering]).toEqual([null, null]);
    const contract = { ...NO_CONVENTIONS, combustionTemperature: 15, meteringTemperature: 15.55 };
    const set = initialGas(ANALYSIS, LIST, contract);
    expect([set.combustion, set.metering]).toEqual([15, 15.55]);
  });

  it('names the columns in the table’s order and the properties in the form’s', () => {
    const chosen: GasForm = {
      ...form,
      components: { c5: 'hydrogen-sulfide', c3: 'n-heptane', c1: 'methane' },
      properties: ['total', 'gross_volume'],
      names: { gross_volume: 'Gross' },
      tolerance: ' 0.5 ',
    };
    expect(gasStep(chosen, ANALYSIS)).toEqual({
      ok: true,
      step: {
        kind: 'gas_properties',
        components: [
          { component: 'methane', column: 'c1' },
          { component: 'n-heptane', column: 'c3' },
          { component: 'hydrogen-sulfide', column: 'c5' },
        ],
        combustionTemperature: 25,
        meteringTemperature: 0,
        tolerance: 0.5,
        columns: [
          { property: 'gross_volume', name: 'Gross' },
          { property: 'total', name: 'Component total' },
        ],
      },
    });
    // What is not a number goes to the engine as typed, which says what is wrong with it.
    expect(gasStep({ ...form, tolerance: 'one' }, ANALYSIS)).toMatchObject({ ok: true, step: { tolerance: 'one' } });
  });

  it('says what the columns without a unit hold, only when one is in the composition', () => {
    const bare = table(col('c0', 'C1', null), col('c1', 'C2', '%'), col('c2', 'Rate', null));
    const first: GasForm = { ...initialGas(bare, LIST, NO_CONVENTIONS), combustion: 15, metering: 15 };
    expect(lacksUnit(first, bare)).toBe(true);
    expect(gasStep(first, bare)).toEqual({ ok: false, message: 'Choose what the columns without a unit hold.' });
    expect(gasStep({ ...first, unit: 'fraction' }, bare)).toMatchObject({ ok: true, step: { unit: 'fraction' } });
    // The column is taken out of the composition again: the answer no longer belongs in the step.
    const without = gasStep({ ...first, unit: 'fraction', components: { c1: 'ethane' } }, bare);
    expect(without.ok && 'unit' in without.step).toBe(false);
  });

  it('asks for what is still to choose, one thing at a time', () => {
    const missing = (f: GasForm) => {
      const r = gasStep(f, ANALYSIS);
      return r.ok ? null : r.message;
    };
    expect(missing({ ...form, components: {} })).toBe('Give each column of the composition its component.');
    expect(missing(start)).toBe('Choose the reference temperatures of combustion and metering.');
    expect(missing({ ...form, metering: null })).toBe('Choose the reference temperatures of combustion and metering.');
    expect(missing({ ...form, properties: [] })).toBe('Choose at least one property.');
    expect(missing(form)).toBeNull();
  });
});

describe('what the preview says of the rows', () => {
  const summary: GasSummary = {
    standard: 'ISO 6976:2016',
    dataVersion: '2026.1',
    rows: 1,
    calculated: 1,
    empty: 0,
    negative: 0,
    outside: 0,
    firstOutside: null,
    largest: 0,
    blanks: 0,
    compressed: 0,
    byVolume: [],
  };

  it('is one sentence for each thing to know', () => {
    expect(gasNotes(summary, 1)).toEqual([
      'Properties for 1 of 1 row.',
      'Their totals differ from 100 % by at most 0 mol%.',
    ]);
    const mixed: GasSummary = {
      ...summary,
      rows: 1200,
      calculated: 1000,
      empty: 1,
      negative: 2,
      outside: 197,
      // Sums of doubles: neither the last digits of one nor a total just out of range is hidden.
      firstOutside: { row: 1203, total: 97.99999999999999 },
      largest: 0.9000000000000057,
      blanks: 31,
      compressed: 1,
      byVolume: ['C1', 'C2'],
    };
    expect(gasNotes(mixed, 1)).toEqual([
      'Properties for 1,000 of 1,200 rows.',
      'Their totals differ from 100 % by at most 0.9 mol%.',
      '197 rows do not add up to within 1 mol% of 100 % and so have no properties: the first, row 1,204, adds up to 98 %.',
      '2 rows have a negative share and so no properties.',
      '1 row has no share at all and so no properties.',
      '31 empty cells are read as none of the component.',
      '1 row has a compression factor of 0.9 or less, where ISO 6976:2016 gives no value by volume.',
      'C1 and C2: volume fractions, read as mole fractions. For an ideal gas they are the same, and for a real gas nearly.',
    ]);
  });

  it('writes a total just out of range in full, and one beyond reason briefly', () => {
    const one = (total: number) =>
      gasNotes({ ...summary, calculated: 0, largest: null, outside: 1, firstOutside: { row: 0, total } }, 1);
    expect(one(101.00001)).toEqual([
      'Properties for 0 of 1 row.',
      '1 row does not add up to within 1 mol% of 100 % and so has no properties: the first, row 1, adds up to 101.00001 %.',
    ]);
    expect(one(2.5e300)[1]).toContain('adds up to 2.50000e+300 %.');
  });
});
