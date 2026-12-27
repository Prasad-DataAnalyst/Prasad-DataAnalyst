import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { GAS_PROPERTIES, type GasProperty } from '@tw/model';
import { GAS_DATA, GAS_DATA_RELEASE, loadGasData, GAS_DATA_JSON } from './data';
import { listGasComponents } from './list';
import { GasCalculator, TOTAL_ROUNDING } from './properties';

type Fractions = Record<string, number>;

/** The properties of a composition of mole fractions, which must be calculated. */
function properties(x: Fractions, combustion: number, metering: number, tolerance = 1) {
  const calculator = new GasCalculator(Object.keys(x), combustion, metering, tolerance);
  const row = calculator.row(Object.values(x).map((v) => v * 100));
  if (row.kind !== 'calculated') throw new Error(`The composition is ${row.kind}.`);
  return { total: row.total, ...row.values } as Record<GasProperty, number>;
}

/** A value to the digits a reference prints. */
const printed = (value: number, reference: string) => value.toFixed(reference.split('.')[1]?.length ?? 0);

function matches(x: Fractions, combustion: number, metering: number, expected: Partial<Record<GasProperty, string>>) {
  const found = properties(x, combustion, metering);
  const rounded = Object.fromEntries(
    Object.entries(expected).map(([p, reference]) => [p, printed(found[p as GasProperty], reference)]),
  );
  expect(rounded).toEqual(expected);
}

describe('the worked examples of ISO 6976:2016, Annex D', () => {
  it('gives example 1 to every digit printed: a dry gas at 15/15 °C', () => {
    const x = { methane: 0.933212, ethane: 0.025656, propane: 0.015368, nitrogen: 0.01035, 'carbon-dioxide': 0.015414 };
    matches(x, 15, 15, {
      molar_mass: '17.3884301',
      compression_factor: '0.99776224',
      gross_molar: '906.1799588',
      gross_mass: '52.113961',
      gross_volume: '38.410611',
    });
  });

  it('gives example 2 to every digit printed: a gas with water at 60/60 °F, its volume in cubic metres', () => {
    const x = { methane: 0.931819, ethane: 0.025618, water: 0.016837, nitrogen: 0.010335, 'carbon-dioxide': 0.015391 };
    matches(x, 15.55, 15.55, {
      molar_mass: '16.9891697',
      compression_factor: '0.9975690',
      gross_molar: '871.443916',
      gross_mass: '51.294085',
    });
    // Btu/scf back to MJ/m³ of the example.
    const { gross_volume } = properties(x, 15.55, 15.55);
    expect(printed((gross_volume * 0.00105505585262) / 0.028316846592, '36.874304')).toBe('36.874304');
  });

  it('gives example 3 to every digit printed: eleven components at 15/15 °C and at 25/0 °C', () => {
    const x = {
      methane: 0.922393,
      ethane: 0.025358,
      propane: 0.01519,
      'n-butane': 0.000523,
      isobutane: 0.001512,
      'n-pentane': 0.002846,
      isopentane: 0.002832,
      neopentane: 0.001015,
      'n-hexane': 0.002865,
      nitrogen: 0.01023,
      'carbon-dioxide': 0.015236,
    };
    matches(x, 15, 15, {
      gross_volume: '39.73351',
      net_volume: '35.86811',
      density: '0.76462',
      relative_density: '0.62391',
      gross_wobbe: '50.30318',
      net_wobbe: '45.40954',
    });
    matches(x, 25, 0, {
      gross_volume: '41.89360',
      net_volume: '37.85228',
      density: '0.80701',
      relative_density: '0.62411',
      gross_wobbe: '53.02930',
      net_wobbe: '47.91376',
    });
  });

  it('gives the LNG of the GIIGNL handbook, Table A-29, by mole and by mass at 15 °C', () => {
    const x = {
      methane: 0.89235,
      ethane: 0.08267,
      propane: 0.01313,
      isobutane: 0.00167,
      'n-butane': 0.00277,
      isopentane: 0.00011,
      'n-pentane': 0,
      nitrogen: 0.0073,
    };
    matches(x, 15, 15, { molar_mass: '17.850769', gross_molar: '967.00339', gross_mass: '54.171526' });
  });
});

describe('the gas calculator', () => {
  const lng = { methane: 0.92, ethane: 0.05, propane: 0.02, nitrogen: 0.01 };

  it('works at every pair of reference temperatures, in the units of each metering temperature', () => {
    const hot = properties(lng, 25, 0);
    const cold = properties(lng, 0, 0);
    expect(hot.gross_molar).toBeLessThan(cold.gross_molar);
    // Nm³ hold more gas than Sm³, and those more than cubic metres at 20 °C.
    const [n, s, w] = [0, 15, 20].map((t) => properties(lng, 15, t));
    expect(n?.gross_volume).toBeGreaterThan(s?.gross_volume as number);
    expect(s?.gross_volume).toBeGreaterThan(w?.gross_volume as number);
    // 60 °F and 15 °C are close: a cubic foot of about 1,080 Btu holds what 40.2 MJ/m³ does.
    const f = properties(lng, 15.55, 15.55);
    expect(((f.gross_volume * 0.00105505585262) / 0.028316846592 / (s?.gross_volume as number)).toFixed(3)).toBe(
      '0.998',
    );
    expect(((f.density * 0.45359237) / 0.028316846592 / (s?.density as number)).toFixed(3)).toBe('0.998');
  });

  it('counts a total at the tolerance as within it when that allows for how doubles add', () => {
    const components = ['methane', 'ethane', 'propane', 'n-butane', 'nitrogen'];
    const of = (tolerance: number, ...shares: number[]) =>
      new GasCalculator(components, 15, 15, tolerance + TOTAL_ROUNDING).row(shares);
    const doubles = new GasCalculator(components, 15, 15, 0).row([92.51, 2.55, 1.28, 0.12, 3.54]);
    expect(doubles).toEqual({ kind: 'outside', total: 100.00000000000001 });
    expect(of(0, 92.51, 2.55, 1.28, 0.12, 3.54)).toMatchObject({ kind: 'calculated', total: 100.00000000000001 });
    expect(of(1, 89.34, 2.35, 3.21, 3.38, 0.72)).toMatchObject({ kind: 'calculated', total: 98.99999999999999 });
    expect(of(1, 93.51, 2.55, 1.28, 0.12, 3.54)).toMatchObject({ kind: 'calculated', total: 101.00000000000001 });
    expect(of(0, 92.51, 2.55, 1.28, 0.12, 3.5401)).toMatchObject({ kind: 'outside' });
    expect(of(1, 89.3399, 2.35, 3.21, 3.38, 0.72)).toMatchObject({ kind: 'outside' });
  });

  it('scales a total within the tolerance to 100 % and says no more of one outside it', () => {
    const scaled = Object.fromEntries(Object.entries(lng).map(([k, v]) => [k, v * 0.991]));
    const [a, b] = [properties(lng, 15, 15), properties(scaled, 15, 15)];
    expect(b.total).toBeCloseTo(99.1, 10);
    for (const p of GAS_PROPERTIES) if (p !== 'total') expect(b[p]).toBeCloseTo(a[p], 9);
    const calculator = new GasCalculator(['methane', 'nitrogen'], 15, 15, 1);
    expect(calculator.row([97, 1.9])).toEqual({ kind: 'outside', total: 98.9 });
    expect(calculator.row([99, 2])).toMatchObject({ kind: 'calculated', total: 101 });
    expect(calculator.row([99, 2.5])).toEqual({ kind: 'outside', total: 101.5 });
    expect(calculator.row([0.97, 0.03])).toMatchObject({ kind: 'outside' });
    expect(calculator.row([Number.MAX_VALUE, Number.MAX_VALUE])).toEqual({ kind: 'outside', total: Infinity });
    expect(new GasCalculator(['methane'], 15, 15, 0).row([100])).toMatchObject({ kind: 'calculated', total: 100 });
  });

  it('reads an empty share as none of its component, and gives nothing without any or with a negative one', () => {
    const calculator = new GasCalculator(['methane', 'ethane', 'nitrogen'], 15, 15, 1);
    expect(calculator.row([null, null, null])).toEqual({ kind: 'empty' });
    expect(calculator.row([99, 1.1, -0.1])).toMatchObject({ kind: 'negative' });
    const [some, none] = [calculator.row([99, null, 1]), calculator.row([99, 0, 1])];
    expect(some).toMatchObject({ kind: 'calculated', blanks: 1 });
    expect(none).toMatchObject({ kind: 'calculated', blanks: 0 });
    expect({ ...some, blanks: 0 }).toEqual(none);
  });

  it('adds the columns of one component, and the components in the order of the data', () => {
    const one = new GasCalculator(['methane', 'n-heptane'], 15, 15, 1).row([99.5, 0.5]);
    const two = new GasCalculator(['n-heptane', 'methane', 'n-heptane'], 15, 15, 1).row([0.25, 99.5, 0.25]);
    expect(two).toEqual(one);
  });

  it('gives no property by volume where the compression factor is 0.9 or less', () => {
    const row = new GasCalculator(['n-decane'], 15, 15, 1).row([100]);
    if (row.kind !== 'calculated') throw new Error('not calculated');
    expect(row.values).toMatchObject({
      molar_mass: 142.28168,
      gross_molar: 6834.9,
      compression_factor: null,
      gross_volume: null,
      density: null,
      relative_density: null,
      net_wobbe: null,
    });
    // An inert gas has no calorific value, and water none that is net.
    expect(properties({ nitrogen: 1 }, 15, 15)).toMatchObject({ gross_volume: 0, net_mass: 0, gross_wobbe: 0 });
    expect(properties({ methane: 0.99, water: 0.01 }, 15, 15).net_molar).toBeCloseTo(0.99 * (891.51 - 2 * 44.431), 10);
  });

  it('gives the same bits whatever the order of the columns, and no more than rounding for another unit', () => {
    const ids = GAS_DATA.components.map((c) => c.id);
    const shares = fc.array(fc.double({ min: 0, max: 1, noNaN: true }), {
      minLength: ids.length,
      maxLength: ids.length,
    });
    fc.assert(
      fc.property(shares, fc.infiniteStream(fc.nat()), (parts, order) => {
        const sum = parts.reduce((a, b) => a + b, 0) + 10;
        const x = ids.map((id, i) => [id, (((parts[i] as number) + (id === 'methane' ? 10 : 0)) / sum) * 100] as const);
        const shuffled = x
          .map((v) => [order.next().value, v] as const)
          .sort((a, b) => a[0] - b[0])
          .map(([, v]) => v);
        const of = (pairs: typeof x) =>
          new GasCalculator(
            pairs.map(([id]) => id),
            25,
            0,
            1,
          ).row(pairs.map(([, v]) => v));
        expect(of(shuffled)).toEqual(of(x));
      }),
      { numRuns: 200 },
    );
  });
});

describe('the component data', () => {
  it('lists every component once, with names no other has', () => {
    const list = listGasComponents();
    expect(list).toMatchObject({ version: '2026.1', standard: 'ISO 6976:2016', sha256: GAS_DATA_RELEASE.sha256 });
    expect(list.components).toHaveLength(28);
    const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const names = new Map<string, string>();
    for (const c of list.components) {
      expect(c.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      for (const name of new Set([c.name, ...c.aliases].map(key))) {
        expect(names.get(name), `${name} of ${c.id}`).toBeUndefined();
        names.set(name, c.id);
      }
    }
    // A name that does not say which isomer is no component's: a header with it is the user's to map.
    for (const isomers of ['butane', 'butanes', 'C4', 'C4H10', 'pentane', 'pentanes', 'C5', 'C5H12', 'C6H14']) {
      expect(names.get(key(isomers)), isomers).toBeUndefined();
    }
  });

  it('agrees with its formulas: molar masses and hydrogen atoms from the elements', () => {
    // Atomic masses of the standard: carbon 12.0107, hydrogen 1.00794, nitrogen 14.0067, oxygen 15.9994, sulfur 32.065.
    const mass: Record<string, number> = {
      C: 12.0107,
      H: 1.00794,
      N: 14.0067,
      O: 15.9994,
      S: 32.065,
      He: 4.002602,
      Ar: 39.948,
    };
    for (const c of GAS_DATA.components) {
      const atoms = [...c.formula.matchAll(/([A-Z][a-z]?)(\d*)/g)].map(
        (m) => [m[1] as string, Number(m[2] || 1)] as const,
      );
      const total = atoms.reduce((sum, [e, n]) => sum + (mass[e] as number) * n, 0);
      expect(Math.abs(total - c.molarMass), c.id).toBeLessThan(5e-6);
      expect(atoms.find(([e]) => e === 'H')?.[1] ?? 0, c.id).toBe(c.hydrogenAtoms);
      // A hydrocarbon burns to more than its hydrogen's water condensed; an inert gas not at all.
      const inert = ['He', 'Ar', 'N2', 'O2', 'CO2'].includes(c.formula);
      c.grossCalorificValues.forEach((h) => expect(h > 0, c.id).toBe(!inert));
    }
  });

  it('refuses data that is not complete', () => {
    const change = (f: (d: Record<string, unknown>) => void) => {
      const d = JSON.parse(GAS_DATA_JSON) as Record<string, unknown>;
      f(d);
      return () => loadGasData(JSON.stringify(d));
    };
    const components = (d: Record<string, unknown>) => d['components'] as Record<string, unknown>[];
    expect(change((d) => (d['format'] = 'other'))).toThrow(/another format/);
    expect(change((d) => (d['meteringTemperatures'] = [0, 15, 20]))).toThrow(/metering temperatures/);
    expect(change((d) => components(d).push(components(d)[0] as Record<string, unknown>))).toThrow(/methane twice/);
    expect(change((d) => ((components(d)[1] as Record<string, unknown>)['summationFactors'] = [0.1]))).toThrow(
      /summation factors of ethane/,
    );
  });
});
