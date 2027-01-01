import { readFileSync } from 'node:fs';
import type { QuantityKind } from '@tw/model';
import { describe, expect, it } from 'vitest';
import { allUnits, defaultTargetUnit, getUnit, physicalBounds } from './index';
import { loadQuantities } from './quantities';

const QUANTITIES: QuantityKind[] = [
  'length',
  'area',
  'volume',
  'std_volume',
  'mass',
  'mass_co2e',
  'time',
  'temperature',
  'temperature_diff',
  'pressure_abs',
  'pressure_gauge',
  'pressure_diff',
  'energy',
  'calorific_mass',
  'calorific_volume',
  'calorific_std_volume',
  'calorific_molar',
  'mass_per_energy',
  'co2e_per_energy',
  'power',
  'density',
  'std_density',
  'molar_mass',
  'mass_rate',
  'volume_rate',
  'std_volume_rate',
  'energy_rate',
  'fraction',
  'fraction_rate',
  'velocity',
  'dimensionless',
];

describe('physicalBounds', () => {
  it('temperature in degC has min -273.15', () => {
    expect(physicalBounds('temperature', 'degC')).toEqual({ min: -273.15, source: expect.stringContaining('0 K') });
    expect(physicalBounds('temperature', 'K')?.min).toBe(0);
    expect(physicalBounds('temperature', 'degF')?.min).toBe(-459.67);
  });

  it('pressure_abs has min 0', () => {
    for (const code of ['Pa', 'kPa', 'MPa', 'bar', 'psia', 'psi']) {
      expect(physicalBounds('pressure_abs', code), code).toEqual({ min: 0, source: expect.stringContaining('vacuum') });
    }
  });

  it('fraction in % gives [0, 100]', () => {
    expect(physicalBounds('fraction', '%')).toMatchObject({ min: 0, max: 100 });
    expect(physicalBounds('fraction', 'fraction')).toMatchObject({ min: 0, max: 1 });
    expect(physicalBounds('fraction', 'ppm')).toMatchObject({ min: 0, max: 1e6 });
  });

  it('amounts and flows cannot be negative', () => {
    for (const [q, code] of [
      ['volume', 'bbl'],
      ['std_volume', 'MMscf'],
      ['mass', 't'],
      ['energy', 'MMBtu'],
      ['density', 'kg/m3'],
      ['std_density', 'kg/Sm3'],
      ['molar_mass', 'kg/kmol'],
      ['calorific_mass', 'MMBtu/t'],
      ['calorific_volume', 'Btu/ft3'],
      ['calorific_std_volume', 'MJ/m3_20C'],
      ['calorific_molar', 'kJ/mol'],
      ['area', 'acre'],
      ['volume_rate', 'bbl/d'],
      ['std_volume_rate', 'Sm3/d'],
      ['mass_rate', 'kg/h'],
      ['energy_rate', 'MMBtu/d'],
    ] as const) {
      expect(physicalBounds(q, code), `${q} in ${code}`).toEqual({ min: 0, source: expect.any(String) });
    }
  });

  it('has no bounds where any value is possible', () => {
    expect(physicalBounds('length', 'm')).toBeNull();
    expect(physicalBounds('temperature_diff', 'delta_degC')).toBeNull();
    expect(physicalBounds('pressure_gauge', 'psig')).toBeNull();
    expect(physicalBounds('pressure_diff', 'inH2O')).toBeNull();
    expect(physicalBounds('power', 'kW')).toBeNull();
    expect(physicalBounds('velocity', 'm/s')).toBeNull();
    // A stock that grows has lost a negative share of itself.
    expect(physicalBounds('fraction_rate', '%/d')).toBeNull();
    // A credit, such as for carbon that a plant captured, counts as an emission below zero.
    expect(physicalBounds('mass_co2e', 'tCO2e')).toBeNull();
    expect(physicalBounds('co2e_per_energy', 'kgCO2e/MMBtu')).toBeNull();
    expect(physicalBounds('mass_per_energy', 'kg/MMBtu')).toBeNull();
  });

  it('accepts a unit of the same dimension, and nothing else', () => {
    expect(physicalBounds('energy_rate', 'kW')).toMatchObject({ min: 0 });
    expect(physicalBounds('temperature', 'delta_degC')).toBeNull();
    expect(physicalBounds('pressure_abs', 'psig')).toBeNull();
    expect(physicalBounds('temperature', 'kPa')).toBeNull();
    expect(physicalBounds('temperature', 'nope')).toBeNull();
    expect(physicalBounds('temperature', '°C')).toBeNull();
  });

  it('gives null, not a TypeError, for a quantity outside the model', () => {
    // Quantity kinds also arrive from persisted documents, where any string can appear.
    for (const q of ['foo', 'toString', '__proto__', 'constructor', 'hasOwnProperty']) {
      expect(physicalBounds(q as QuantityKind, 'kPa'), q).toBeNull();
    }
  });

  it('expresses every bound as the SI bound converted to the unit', () => {
    for (const u of allUnits()) {
      const bounds = physicalBounds(u.quantity, u.code);
      if (bounds?.min !== undefined) {
        const si = bounds.min * u.toSI.factor + u.toSI.offset;
        expect(Math.abs(si), u.code).toBeLessThan(1e-9);
      }
    }
  });
});

describe('defaultTargetUnit', () => {
  it('gives SI and Oilfield defaults', () => {
    expect(defaultTargetUnit('pressure_abs', 'SI')).toBe('kPa');
    expect(defaultTargetUnit('pressure_abs', 'Oilfield')).toBe('psia');
    expect(defaultTargetUnit('temperature', 'SI')).toBe('degC');
    expect(defaultTargetUnit('temperature', 'Oilfield')).toBe('degF');
    expect(defaultTargetUnit('std_volume_rate', 'Oilfield')).toBe('Mscf/d');
    expect(defaultTargetUnit('volume_rate', 'SI')).toBe('m3/d');
  });

  it('gives null where the unit system does not matter', () => {
    for (const q of [
      'time',
      'fraction',
      'fraction_rate',
      'mass_co2e',
      'mass_per_energy',
      'co2e_per_energy',
      'dimensionless',
    ] as const) {
      expect(defaultTargetUnit(q, 'SI')).toBeNull();
      expect(defaultTargetUnit(q, 'Oilfield')).toBeNull();
    }
  });

  it('gives null, not a TypeError or undefined, for a quantity or unit system outside the model', () => {
    for (const q of ['foo', 'toString', '__proto__', 'constructor']) {
      expect(defaultTargetUnit(q as QuantityKind, 'SI'), q).toBeNull();
    }
    for (const system of ['Metric', 'toString', '__proto__']) {
      expect(defaultTargetUnit('length', system as 'SI'), system).toBeNull();
    }
  });

  it('every default is a registry unit of exactly that quantity', () => {
    for (const q of QUANTITIES) {
      for (const system of ['SI', 'Oilfield'] as const) {
        const code = defaultTargetUnit(q, system);
        if (code !== null) expect(getUnit(code)?.quantity, `${q} ${system}`).toBe(q);
      }
    }
  });
});

describe('loadQuantities', () => {
  const text = readFileSync(new URL('./quantities-2027.1.json', import.meta.url), 'utf8');

  it.each([
    ['2026.1', new URL('./quantities-2026.1.json', import.meta.url)],
    ['2026.2', new URL('./quantities-2026.2.json', import.meta.url)],
    ['2026.3', new URL('./quantities-2026.3.json', import.meta.url)],
  ])('changes no quantity of release %s: a later release only adds (D-53)', (version, url) => {
    type Table = { version: string; source: string; quantities: Record<string, unknown> };
    const earlier = JSON.parse(readFileSync(url, 'utf8')) as Table;
    const current = JSON.parse(text) as Table;
    expect([earlier.version, current.version]).toEqual([version, '2027.1']);
    for (const [q, spec] of Object.entries(earlier.quantities)) expect(current.quantities[q], q).toEqual(spec);
  });

  it('reads the shipped table, which the native engine reads too', () => {
    const table = loadQuantities(text);
    expect(table.temperature.bounds?.min).toBe(0);
    expect(table.energy_rate.family).toBe('power');
  });

  it('refuses a table with a missing quantity or a damaged entry, naming the problem', () => {
    const json = JSON.parse(text) as { quantities: Record<string, Record<string, unknown>> };
    const { length: _length, ...withoutLength } = json.quantities;
    expect(() => loadQuantities(JSON.stringify({ quantities: withoutLength }))).toThrow(/exactly these quantities/);
    const damaged = { ...json.quantities, area: { ...json.quantities['area'], bounds: { min: 'zero' } } };
    expect(() => loadQuantities(JSON.stringify({ quantities: damaged }))).toThrow(/bounds of area/);
  });
});
