/** The LNG dialog's form (SAD decision D-54): what headers propose, what is asked for, the step and what is said of its rows. */
import { describe, expect, it } from 'vitest';
import {
  LNG_OUTPUTS,
  NO_CONVENTIONS,
  detection,
  type ColumnSchema,
  type GasComponentList,
  type LngGap,
  type LngLimits,
  type LngSummary,
  type LogicalType,
  type QuantityKind,
  type TableSchema,
} from '@tw/model';
import {
  LNG_OUTPUT_LABELS,
  LNG_USES,
  calculable,
  columnsFor,
  gasesFor,
  initialLng,
  isGauge,
  lngColumnName,
  lngComponents,
  lngNameOf,
  lngNotes,
  lngStep,
  proposedColumns,
  type LngForm,
  type LngUse,
} from './lng-form';

const LIMITS: LngLimits = {
  temperature: { from: 90, below: 115 },
  methaneAbove: 60,
  butanesBelow: 4,
  pentanesBelow: 2,
  nitrogenBelow: 4,
  molarMass: { from: 16, to: 25 },
};

/** Components as the engines list them; the density method takes all of these but hydrogen. */
const LIST: GasComponentList = {
  version: '2026.1',
  sha256: '0'.repeat(64),
  standard: 'ISO 6976:2016',
  basis: '',
  sources: [],
  components: [
    { id: 'methane', name: 'Methane', formula: 'CH4', aliases: ['C1'] },
    { id: 'ethane', name: 'Ethane', formula: 'C2H6', aliases: ['C2'] },
    { id: 'hydrogen', name: 'Hydrogen', formula: 'H2', aliases: ['H2'] },
    { id: 'nitrogen', name: 'Nitrogen', formula: 'N2', aliases: ['N2'] },
  ],
  lng: {
    version: '2026.1',
    sha256: '0'.repeat(64),
    standard: 'ISO 6578:2017',
    method: 'revised Klosek-McKinley method',
    basis: '',
    sources: [],
    components: ['methane', 'ethane', 'nitrogen'].map((id) => ({ id, as: null })),
    limits: LIMITS,
  },
};

/** The quantity of each unit these tests use. */
const QUANTITIES: Readonly<Record<string, QuantityKind>> = {
  m3: 'volume',
  degC: 'temperature',
  mbar: 'pressure_abs',
  mbarg: 'pressure_gauge',
  'kg/m3': 'density',
  'MJ/kg': 'calorific_mass',
  MMBtu: 'energy',
  '%': 'fraction',
};

/** A table of headers such as `Vapour pressure (mbar)`: number columns c0, c1… in the units they name. */
function table(...headers: string[]): TableSchema {
  const columns = headers.map((header, i): ColumnSchema => {
    const [, name = header, unit = null] = /^(.*) \((.*)\)$/.exec(header) ?? [];
    return {
      id: `c${i}`,
      name,
      sourceHeader: [header],
      sourceIndex: i,
      type: detection<LogicalType>(name === 'Cargo' ? 'string' : 'number', 'high', 'test', 'test'),
      role: detection<ColumnSchema['role']['value']>('measure', 'high', 'test', 'test'),
      unit: detection<string | null>(unit, 'high', 'test', 'test'),
      quantity: unit === null ? null : (QUANTITIES[unit] ?? null),
      nullMarkers: detection<string[]>([], 'high', 'test', 'test'),
    };
  });
  return {
    datasetId: 'd1',
    name: 'cargoes',
    source: { fileId: 'f', fileName: 'cargoes.csv', format: 'csv' },
    rowCount: 3,
    columns,
    crs: null,
    geometryColumn: null,
    partial: false,
  };
}

/** A register with a column for each thing the step reads. */
const REGISTER = table(
  'Cargo', // c0
  'Before unloading (m3)',
  'After unloading (m3)',
  'LNG temperature (degC)',
  'Vapour temperature (degC)',
  'Vapour pressure (mbar)', // c5
  'Methane (%)',
  'Ethane (%)',
  'Hydrogen (%)',
  'Gas to engine room (MMBtu)',
  'Density (kg/m3)', // c10
  'GCV (MJ/kg)',
  'Energy delivered (MMBtu)',
);

/** The headers that `proposedColumns` proposes for each use. */
function proposed(...headers: string[]): Partial<Record<LngUse, string>> {
  const schema = table(...headers);
  const found = Object.entries(proposedColumns(schema));
  return Object.fromEntries(found.map(([use, id]) => [use, headers[Number(id.slice(1))]]));
}

const start = initialLng(REGISTER, LIST, NO_CONVENTIONS);
/** The register's form with everything chosen. */
const form: LngForm = {
  ...start,
  transfer: 'unloading',
  combustion: 15,
  gas: 'methane',
  metering: 15,
  energyUnit: 'MMBtu',
};

describe('the columns the form proposes', () => {
  it('are those whose headers name what is read, in a unit of its kind', () => {
    expect(start.columns).toEqual({
      before: 'c1',
      after: 'c2',
      temperature: 'c3',
      vapourTemperature: 'c4',
      vapourPressure: 'c5',
      engineRoom: 'c9',
      statedEnergy: 'c12',
      density: 'c10',
      grossMass: 'c11',
      // The density and the calorific value are read as stated, or to compare: never both.
      statedDensity: 'c10',
      statedGrossMass: 'c11',
    });
    expect(columnsFor('vapourPressure', REGISTER).map((c) => c.id)).toEqual(['c5']);
    expect(columnsFor('temperature', REGISTER).map((c) => c.id)).toEqual(['c3', 'c4']);
    // A number without a unit, or in one of another kind, is none of them.
    expect(proposed('Volume before', 'Volume after (%)', 'Density (degC)')).toEqual({});
  });

  it('follow the words of certificates and of other registers', () => {
    expect(proposed('Volume on arrival (m3)', 'Volume on departure (m3)', 'Volume loaded (m3)')).toEqual({
      before: 'Volume on arrival (m3)',
      after: 'Volume on departure (m3)',
      transferred: 'Volume loaded (m3)',
    });
    expect(proposed('Net volume (m3)', 'Liquid temp (degC)', 'Tank pressure (mbarg)', 'Barometer (mbar)')).toEqual({
      transferred: 'Net volume (m3)',
      temperature: 'Liquid temp (degC)',
      atmosphere: 'Barometer (mbar)',
      vapourPressure: 'Tank pressure (mbarg)',
    });
    expect(
      proposed('Quantity (MMBtu)', 'Vapour returned (MMBtu)', 'Gas consumed by engines (MMBtu)', 'Gas energy (MMBtu)'),
    ).toEqual({
      statedEnergy: 'Quantity (MMBtu)',
      vapourEnergy: 'Vapour returned (MMBtu)',
      engineRoom: 'Gas consumed by engines (MMBtu)',
    });
    // A terminal's register has what it received.
    expect(proposed('Volume received (m3)', 'Energy received (MMBtu)')).toEqual({
      transferred: 'Volume received (m3)',
      statedEnergy: 'Energy received (MMBtu)',
    });
    // Only the LNG's own temperature: which one a plain "Temperature" is, the user says.
    expect(proposed('Temperature (degC)', 'Energy (MMBtu)')).toEqual({ statedEnergy: 'Energy (MMBtu)' });
  });

  it('decide how the volume, the quality and the displaced gas are read at first', () => {
    const [volume, quality, vapour] = [start.volume, start.quality, start.vapour];
    expect([volume, quality, vapour]).toEqual(['gauged', 'composition', 'state']);
    expect(start.components).toEqual({ c6: 'methane', c7: 'ethane' });
    expect(lngComponents(LIST).map((c) => c.id)).toEqual(['methane', 'ethane', 'nitrogen']);
    const stated = initialLng(
      table('Volume (m3)', 'Density (kg/m3)', 'GHV (MJ/kg)', 'Vapour (MMBtu)'),
      LIST,
      NO_CONVENTIONS,
    );
    expect([stated.volume, stated.quality, stated.vapour]).toEqual(['transferred', 'stated', 'stated']);
    const bare = initialLng(table('Cargo'), LIST, NO_CONVENTIONS);
    expect([bare.volume, bare.quality, bare.vapour]).toEqual(['transferred', 'composition', '']);
  });

  it('come without what a contract agrees, unless the conventions set it', () => {
    expect([start.transfer, start.combustion, start.metering, start.gas, start.energyUnit]).toEqual([
      '',
      null,
      null,
      '',
      '',
    ]);
    const contract = {
      ...NO_CONVENTIONS,
      combustionTemperature: 25,
      meteringTemperature: 0,
      energyUnit: 'kWh' as const,
    };
    const set = initialLng(REGISTER, LIST, contract);
    expect([set.transfer, set.combustion, set.metering, set.gas, set.energyUnit]).toEqual(['', 25, 0, '', 'kWh']);
  });
});

describe('the step', () => {
  const step = (f: LngForm, schema = REGISTER) => {
    const r = lngStep(f, schema);
    return r.ok ? r.step : r.message;
  };

  it('reads the columns chosen and calculates what the form lists, in its order', () => {
    expect(step({ ...form, names: { delivered_energy: 'Energy again' } })).toEqual({
      kind: 'lng_energy',
      transfer: 'unloading',
      volume: { before: 'c1', after: 'c2' },
      quality: {
        components: [
          { component: 'methane', column: 'c6' },
          { component: 'ethane', column: 'c7' },
        ],
        tolerance: 1,
        temperature: 'c3',
      },
      combustionTemperature: 15,
      vapour: { temperature: 'c4', pressure: 'c5', gas: 'methane', meteringTemperature: 15 },
      engineRoom: 'c9',
      stated: { density: 'c10', grossMass: 'c11', energy: 'c12' },
      energyUnit: 'MMBtu',
      columns: [
        { output: 'delivered_energy', name: 'Energy again' },
        { output: 'energy_deviation', name: 'Energy deviation' },
        { output: 'energy_difference', name: 'Energy difference' },
        { output: 'density', name: 'Calculated density' },
        { output: 'density_deviation', name: 'Density deviation' },
        { output: 'gross_mass', name: 'Calculated GCV by mass 15 °C' },
        { output: 'gross_mass_deviation', name: 'GCV deviation' },
        { output: 'vapour_energy', name: 'Calculated gas energy' },
      ],
    });
  });

  it('leaves out what the other choices do not read, though it stays chosen in the form', () => {
    // The stated density and calorific value are read, so they are neither calculated nor compared.
    const stated = step({ ...form, quality: 'stated', vapour: 'none', columns: { ...form.columns, engineRoom: 'c9' } });
    expect(stated).toMatchObject({
      quality: { density: 'c10', grossMass: 'c11' },
      stated: { energy: 'c12' },
      columns: ['delivered_energy', 'energy_deviation', 'energy_difference'].map((output) => ({ output })),
    });
    expect(stated).not.toHaveProperty('vapour');
    const { statedDensity: _1, statedGrossMass: _2, statedEnergy: _3, engineRoom: _4, ...read } = form.columns;
    const alone = step({ ...form, volume: 'transferred', columns: { ...read, transferred: 'c1' } });
    expect(alone).toMatchObject({ volume: { transferred: 'c1' } });
    expect(alone).not.toHaveProperty('stated');
    expect(alone).not.toHaveProperty('engineRoom');
  });

  it('adds the atmospheric pressure to a gauge pressure, and to no other', () => {
    const gauge = table(
      'Volume (m3)',
      'Vapour temp (degC)',
      'Vapour pressure (mbarg)',
      'Ambient (mbar)',
      'D (kg/m3)',
      'H (MJ/kg)',
    );
    const first: LngForm = {
      ...initialLng(gauge, LIST, NO_CONVENTIONS),
      ...{ transfer: 'loading', combustion: 15, gas: 'methane', metering: 15, energyUnit: 'GJ' },
    };
    expect(isGauge(first, gauge)).toBe(true);
    expect(step(first, gauge)).toMatchObject({ vapour: { pressure: 'c2', atmosphere: 'c3' } });
    const { atmosphere: _none, ...without } = first.columns;
    expect(step({ ...first, columns: without }, gauge)).toBe(
      'Choose the column of the atmospheric pressure, which is added to a gauge pressure.',
    );
    expect(isGauge(form, REGISTER)).toBe(false);
    expect(step({ ...form, columns: { ...form.columns, atmosphere: 'c5' } })).not.toHaveProperty('vapour.atmosphere');
  });

  it('takes the displaced gas in equilibrium only with a composition to work it out from', () => {
    expect(gasesFor(form)).toEqual(['methane', 'equilibrium']);
    expect(gasesFor({ ...form, quality: 'stated' })).toEqual(['methane']);
    expect(step({ ...form, gas: 'equilibrium' })).toMatchObject({ vapour: { gas: 'equilibrium' } });
    expect(step({ ...form, gas: 'equilibrium', quality: 'stated' })).toBe('Choose what the displaced gas is taken as.');
  });

  it('asks for what is still to choose, one thing at a time and in the order of the form', () => {
    const none: LngForm = { ...start, columns: {}, components: {}, vapour: '', outputs: [] };
    const asked: [Partial<LngForm>, string][] = [
      [{ transfer: 'loading' }, 'Choose whether the LNG was loaded or unloaded.'],
      [{ columns: { before: 'c1', after: 'c2' } }, 'Choose the columns of the volumes on board before and after.'],
      [{ components: { c6: 'methane' } }, 'Give each column of the composition its component.'],
      [
        { columns: { before: 'c1', after: 'c2', temperature: 'c3' } },
        'Choose the column of the temperature of the LNG.',
      ],
      [{ combustion: 15 }, 'Choose the reference temperature of combustion.'],
      [{ vapour: 'state' }, 'Choose where the energy of the displaced gas comes from.'],
      [
        { columns: { before: 'c1', after: 'c2', temperature: 'c3', vapourTemperature: 'c4', vapourPressure: 'c5' } },
        'Choose the columns of the temperature and the pressure of the displaced gas.',
      ],
      [{ gas: 'methane' }, 'Choose what the displaced gas is taken as.'],
      [{ metering: 15 }, 'Choose the reference temperature of metering.'],
      [{ energyUnit: 'GJ' }, 'Choose the unit of the energies.'],
      [{ outputs: ['mass'] }, 'Choose at least one value.'],
    ];
    let f = none;
    for (const [answer, question] of asked) {
      expect(step(f)).toBe(question);
      f = { ...f, ...answer };
    }
    expect(step(f)).toMatchObject({ kind: 'lng_energy', columns: [{ output: 'mass', name: 'Calculated mass' }] });
    // The other ways of the same form.
    expect(step({ ...f, volume: 'transferred' })).toBe('Choose the column of the volume transferred.');
    expect(step({ ...f, quality: 'stated' })).toBe('Choose the columns of the density and the calorific value.');
    expect(step({ ...f, vapour: 'stated' })).toBe('Choose the column of the energy of the displaced gas.');
  });
});

describe('the values the form lists', () => {
  it('are those that its choices leave to calculate', () => {
    expect(calculable(form, REGISTER)).toEqual(LNG_OUTPUTS);
    const least: LngForm = { ...form, volume: 'transferred', quality: 'stated', vapour: 'stated', columns: {} };
    expect(calculable(least, REGISTER)).toEqual(['delivered_energy', 'mass', 'lng_energy']);
  });

  it('have a label and a name each, a calorific value with its reference temperature', () => {
    const names = LNG_OUTPUTS.map((o) => lngColumnName(o, 25));
    expect(new Set(names).size).toBe(LNG_OUTPUTS.length);
    expect(new Set(LNG_OUTPUTS.map((o) => LNG_OUTPUT_LABELS[o])).size).toBe(LNG_OUTPUTS.length);
    expect(lngNameOf(form, 'gross_mass')).toBe('Calculated GCV by mass 15 °C');
    expect(lngNameOf({ ...form, combustion: 15.55 }, 'gross_mass')).toBe('Calculated GCV by mass 60 °F');
    expect(lngNameOf({ ...form, names: { gross_mass: 'Hm' } }, 'gross_mass')).toBe('Hm');
    expect(Object.values(LNG_USES).every((u) => u.quantities.includes(QUANTITIES[u.unit] ?? 'time'))).toBe(true);
  });
});

describe('what the preview says of the rows', () => {
  const summary: LngSummary = {
    calorific: null,
    density: null,
    energyUnit: 'MMBtu',
    rows: 1,
    calculated: 1,
    total: 3276702.867412,
    gaps: [],
    blanks: 0,
    noEngineRoom: 0,
    stated: null,
    byVolume: [],
  };
  const read = { transfer: 'unloading' as const, quality: { components: [], tolerance: 0.5, temperature: 'c3' } };
  const gap = (reason: LngGap['reason'], rows: number, first: Partial<LngGap['first']>): LngGap => ({
    reason,
    rows,
    first: { row: 8, ...first },
  });

  it('is the energy they come to, against the stated one where there is one', () => {
    expect(lngNotes(summary, read, LIMITS)).toEqual(['An energy for 1 of 1 row, 3,276,702.87 MMBtu together.']);
    expect(lngNotes({ ...summary, rows: 3, calculated: 0, total: null }, read, LIMITS)).toEqual([
      'An energy for 0 of 3 rows.',
    ]);
    const one = { rows: 1, stated: 3280000, calculated: 3276702.867412, largest: { row: 0, deviation: 0.100623 } };
    expect(lngNotes({ ...summary, stated: one }, read, LIMITS)[1]).toBe(
      '1 row states its energy: 3,280,000 MMBtu together, against 3,276,702.87 MMBtu calculated for the same, a deviation of 0.101 %.',
    );
    const more = { rows: 12, stated: 41853574, calculated: 44510934.42, largest: { row: 14, deviation: -70.692906 } };
    expect(lngNotes({ ...summary, rows: 16, calculated: 12, total: 44510934.42, stated: more }, read, LIMITS)).toEqual([
      'An energy for 12 of 16 rows, 44,510,934.4 MMBtu together.',
      '12 rows state their energy: 41,853,574 MMBtu together, against 44,510,934.4 MMBtu calculated for the same, a deviation of -5.97 %.',
      'The largest deviation is -70.7 %, in row 15.',
    ]);
    const none = { rows: 0, stated: null, calculated: null, largest: null };
    expect(lngNotes({ ...summary, stated: none }, read, LIMITS)).toHaveLength(1);
  });

  it('is why rows have none, with the first of them', () => {
    const notes = (transfer: 'loading' | 'unloading', ...gaps: LngGap[]) =>
      lngNotes({ ...summary, gaps }, { ...read, transfer }, LIMITS).slice(1);
    expect(
      notes(
        'unloading',
        gap('missing', 2, { column: 'After unloading' }),
        gap('impossible', 1, { column: 'Density', value: -457.1 }),
        gap('direction', 1, { value: 142276.30000000002 }),
        gap('outside', 3, { value: 103.60000000000001 }),
      ),
    ).toEqual([
      '2 rows lack a value the energy needs: the first, row 9, has none in After unloading.',
      '1 row has a value that cannot be: the first, row 9, has -457.1 in Density.',
      'In 1 row the volume on board does not fall, though the LNG was unloaded: in the first, row 9, it changes by 142,276.3 m³.',
      '3 rows do not add up to within 0.5 mol% of 100 %: the first, row 9, adds up to 103.6 %.',
    ]);
    expect(notes('loading', gap('direction', 2, { value: 0 }))).toEqual([
      'In 2 rows the volume on board does not rise, though the LNG was loaded: in the first, row 9, it changes by 0 m³.',
    ]);
  });

  it('is which limit of the density method the LNG is outside, and what the method takes', () => {
    const [temperature, ...others] = (
      [
        ['temperature', 115.25],
        ['methane', 59.96],
        ['butanes', 4.830000000000001],
        ['pentanes', 2],
        ['nitrogen', 4.25],
        ['molar_mass', 26.98321],
      ] as const
    ).map(([limit, value]) => lngNotes({ ...summary, gaps: [gap('limits', 1, { limit, value })] }, read, LIMITS)[1]);
    expect(temperature).toBe(
      '1 row is outside the density method: the first, row 9, is at 115.25 K (-157.9 °C), and the method takes LNG from 90 K to below 115 K (-158.15 °C).',
    );
    expect(others.map((x) => x?.split('row 9, ')[1])).toEqual([
      'has 59.96 mol% of methane, and the method takes LNG with more than 60 mol%.',
      'has 4.83 mol% of butanes, and the method takes LNG with less than 4 mol%.',
      'has 2 mol% of pentanes and hexane, and the method takes LNG with less than 2 mol%.',
      'has 4.25 mol% of nitrogen and other inert gases, and the method takes LNG with less than 4 mol%.',
      'has a molar mass of 26.9832 kg/kmol, and the method takes LNG from 16 to 25 kg/kmol.',
    ]);
  });

  it('is what empty cells and volume fractions are read as', () => {
    expect(lngNotes({ ...summary, blanks: 7, noEngineRoom: 4, byVolume: ['C1'] }, read, LIMITS).slice(1)).toEqual([
      '7 empty cells are read as none of the component.',
      '4 rows state no gas to the engine room, which is read as none.',
      'C1: volume fractions, read as mole fractions. For an ideal gas they are the same, and for a real gas nearly.',
    ]);
  });
});
