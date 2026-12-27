import { Overlay, RowSet, TableBuilder, type Dataset } from '@tw/table';
import { getUnit } from '@tw/units';
import {
  LNG_ENERGY_UNITS,
  LNG_OUTPUTS,
  NO_CONVENTIONS,
  detection,
  lngCalculates,
  lngOutputUnit,
  type ColumnSchema,
  type Conventions,
  type Step,
} from '@tw/model';
import { describe, expect, it } from 'vitest';
import {
  buildWorkingView,
  conventionClash,
  lngColumns,
  lngOf,
  mapLngColumns,
  validateStep,
  type GasStep,
  type LngStep,
  type StepState,
} from './index';

/** Rows of numbers in the columns c0, c1 and so on, of the names and units given. */
function cargoes(columns: [string, string][], rows: (number | null)[][]): Dataset {
  const det = <T>(v: T) => detection(v, 'high', 'test', 'test fixture');
  const schemas = columns.map(([name, unit], i): ColumnSchema => ({
    id: `c${i}`,
    name,
    sourceHeader: [name],
    sourceIndex: i,
    type: det('number'),
    role: det('measure'),
    unit: det<string | null>(unit),
    quantity: getUnit(unit)?.quantity ?? null,
    nullMarkers: det<string[]>([]),
  }));
  const b = new TableBuilder(schemas.map((c) => ({ id: c.id, type: c.type.value })));
  rows.forEach((cells, i) =>
    b.pushRow(
      i + 2,
      cells.map((value) => ({ ok: true as const, value })),
    ),
  );
  return b.finish({
    datasetId: 'd1',
    name: 'cargoes',
    source: { fileId: 'c'.repeat(64), fileName: 'cargoes.csv', format: 'csv' },
    columns: schemas,
    crs: null,
    geometryColumn: null,
    partial: false,
  });
}

/** The settings with every column an LNG step may read, each named by what it is read for. */
const everything: LngStep = {
  kind: 'lng_energy',
  transfer: 'loading',
  volume: { before: 'before', after: 'after' },
  quality: {
    components: [
      { component: 'methane', column: 'c1' },
      { component: 'nitrogen', column: 'n2' },
    ],
    unit: '%',
    tolerance: 0.5,
    temperature: 'temperature',
  },
  combustionTemperature: 25,
  vapour: {
    temperature: 'gas temperature',
    pressure: 'gas pressure',
    atmosphere: 'atmosphere',
    gas: 'equilibrium',
    meteringTemperature: 0,
  },
  engineRoom: 'engine room',
  stated: { density: 'stated density', grossMass: 'stated GCV', energy: 'stated energy' },
  energyUnit: 'MWh',
  columns: [{ output: 'delivered_energy', name: 'Energy' }],
};

const stated: LngStep = {
  kind: 'lng_energy',
  transfer: 'unloading',
  volume: { transferred: 'c0' },
  quality: { density: 'c3', grossMass: 'c1' },
  combustionTemperature: 15,
  energyUnit: 'GJ',
  columns: [
    { output: 'delivered_energy', name: 'Energy' },
    { output: 'mass', name: 'Mass' },
  ],
};

const state = (ds: Dataset, steps: Step[]): StepState => ({
  overlay: new Overlay(),
  excluded: new RowSet(ds.rowCount),
  steps,
});

describe('the columns of an LNG step', () => {
  it('are read volume first, and each is taken to another by the same settings', () => {
    expect(lngColumns(everything)).toEqual([
      'before',
      'after',
      'c1',
      'n2',
      'temperature',
      'gas temperature',
      'gas pressure',
      'atmosphere',
      'engine room',
      'stated density',
      'stated GCV',
      'stated energy',
    ]);
    const energies: LngStep = {
      ...stated,
      vapour: { energy: 'gas energy' },
      stated: { energy: 'stated energy' },
    };
    expect(lngColumns(energies)).toEqual(['c0', 'c3', 'c1', 'gas energy', 'stated energy']);
    for (const step of [everything, energies, stated]) {
      expect(mapLngColumns(step, (c) => c)).toEqual(step);
      const mapped = mapLngColumns(step, (c) => `new ${c}`);
      expect(lngColumns(mapped)).toEqual(lngColumns(step).map((c) => `new ${c}`));
      expect({ ...mapped, volume: 0, quality: 0, vapour: 0, engineRoom: 0, stated: 0 }).toEqual({
        ...step,
        volume: 0,
        quality: 0,
        vapour: 0,
        engineRoom: 0,
        stated: 0,
      });
    }
  });

  it('come after the last column it reads, and are made from the first', () => {
    const ds = cargoes(
      [
        ['Volume', 'm3'],
        ['GCV', 'MJ/kg'],
        ['Remark no.', 'm3'],
        ['Density', 'kg/m3'],
        ['Next', 'm3'],
      ],
      [
        [150_000, 54.804, 1, 450.3, 2],
        [150_000, null, 1, 450.3, 2],
      ],
    );
    const view = buildWorkingView(ds, state(ds, [{ ...stated, id: 's1', seq: 5 }]));
    const ids = ['c0', 'c1', 'c2', 'c3', 'c0~lng_Energy', 'c0~lng_Mass', 'c4'];
    expect(view.schema.columns.map((c) => c.id)).toEqual(ids);
    expect(view.schema.columns[4]).toMatchObject({ sourceIndex: 0, derivedFrom: { column: 'c0', step: 's1' } });
    // The GIIGNL handbook, appendix 13: 150 000 m³ × 450.30 kg/m³ × 54.804 MJ/kg.
    expect(view.value(0, 'c0~lng_Energy')).toBeCloseTo(3_701_736.18, 6);
    expect([view.value(1, 'c0~lng_Energy'), view.value(1, 'c0~lng_Mass')]).toEqual([null, 67_545]);
  });

  it('are empty where a value is past the largest number in the unit it is calculated in, which names its column', () => {
    const ds = cargoes(
      [
        ['Volume', 'm3'],
        ['GCV', 'MJ/kg'],
        ['Engine room', 'MMBtu'],
        ['Density', 'kg/m3'],
      ],
      [
        [150_000, 54.804, 1500, 450.3],
        [150_000, 54.804, 1e308, 450.3],
        [150_000, 54.804, 1500, 1e308],
        [1e308, 54.804, 1500, 450.3],
      ],
    );
    const step: LngStep = { ...stated, engineRoom: 'c2' };
    const { calculated, gaps } = lngOf(ds, state(ds, []), step);
    expect(calculated).toBe(1);
    expect(gaps).toEqual([{ reason: 'impossible', rows: 3, first: { row: 1, column: 'Engine room', value: 1e308 } }]);
    const energies = buildWorkingView(ds, state(ds, [{ ...step, id: 's1', seq: 5 }]));
    expect([0, 1, 2, 3].map((r) => energies.value(r, 'c0~lng_Energy') !== null)).toEqual([true, false, false, false]);
  });

  it('have a unit of the registry, and only those that the settings leave to calculate', () => {
    for (const energy of LNG_ENERGY_UNITS) {
      for (const output of LNG_OUTPUTS) expect(getUnit(lngOutputUnit(output, energy)), output).toBeDefined();
      expect(getUnit(energy)?.quantity).toBe('energy');
    }
    expect(LNG_OUTPUTS.filter((o) => lngCalculates(o, everything))).toEqual(LNG_OUTPUTS);
    expect(LNG_OUTPUTS.filter((o) => lngCalculates(o, stated))).toEqual(['delivered_energy', 'mass', 'lng_energy']);
  });
});

describe('the conventions of an LNG step', () => {
  const clash = (step: LngStep | GasStep, over: Partial<Conventions>) =>
    conventionClash(step, { ...NO_CONVENTIONS, ...over });

  it('are both reference temperatures and the unit of its energies, in that order', () => {
    expect(clash(everything, {})).toBeNull();
    expect(clash(everything, { combustionTemperature: 25, meteringTemperature: 0, energyUnit: 'kWh' })).toBeNull();
    expect(clash(everything, { combustionTemperature: 15.55, meteringTemperature: 15, energyUnit: 'GJ' })).toEqual({
      what: 'combustion',
      step: '25 °C',
      convention: '15.55 °C (60 °F)',
    });
    expect(clash(everything, { meteringTemperature: 15, energyUnit: 'GJ' })).toEqual({
      what: 'metering',
      step: '0 °C',
      convention: '15 °C',
    });
    expect(clash(everything, { energyUnit: 'GJ' })).toEqual({ what: 'energy', step: 'MWh', convention: 'GJ' });
    // Neither the standard conditions of gas volumes nor a tonne's energy is one of them.
    expect(
      clash(everything, {
        standardConditions: 'std-15C-101.325kPa',
        tonneToEnergy: { factor: 51.7, unit: 'MMBtu/t', source: 'Contract' },
      }),
    ).toBeNull();
  });

  it('do not count a metering temperature where no gas is metered', () => {
    expect(clash(stated, { meteringTemperature: 0 })).toBeNull();
    expect(clash({ ...stated, vapour: { energy: 'c9' } }, { meteringTemperature: 0 })).toBeNull();
  });

  it('are the reference temperatures alone for a gas, which has no energies', () => {
    const gas: GasStep = {
      kind: 'gas_properties',
      components: [{ component: 'methane', column: 'c0' }],
      combustionTemperature: 25,
      meteringTemperature: 0,
      tolerance: 1,
      columns: [{ property: 'density', name: 'Density' }],
    };
    expect(clash(gas, { combustionTemperature: 25, meteringTemperature: 0, energyUnit: 'GJ' })).toBeNull();
    expect(clash(gas, { combustionTemperature: 15, meteringTemperature: 15 })).toMatchObject({ what: 'combustion' });
    expect(clash(gas, { meteringTemperature: 15 })).toMatchObject({ what: 'metering', step: '0 °C' });
    // Other steps work by none of them.
    const filter = { kind: 'filter', predicate: { column: 'c0', op: 'not_null' } } as const;
    expect(conventionClash(filter, { ...NO_CONVENTIONS, combustionTemperature: 15 })).toBeNull();
  });

  it('are checked with a new step', () => {
    const { schema } = cargoes(
      [
        ['Volume', 'm3'],
        ['GCV', 'MJ/kg'],
        ['Remark no.', 'm3'],
        ['Density', 'kg/m3'],
      ],
      [],
    );
    expect(validateStep(stated, schema, { conventions: { ...NO_CONVENTIONS, energyUnit: 'GJ' } })).toEqual({
      ok: true,
    });
    expect(validateStep(stated, schema, { conventions: { ...NO_CONVENTIONS, energyUnit: 'MMBtu' } })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
  });
});
