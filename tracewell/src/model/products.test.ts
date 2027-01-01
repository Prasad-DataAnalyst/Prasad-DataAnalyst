/** What quantities multiply to (SAD decision D-55). */
import { describe, expect, it } from 'vitest';
import type { QuantityKind } from './index';
import { MAX_SPLIT_FACTORS, isProduct } from './products';

describe('what quantities multiply to', () => {
  it('knows the products of LNG, of gas and of metering', () => {
    const products: [QuantityKind, QuantityKind[]][] = [
      ['energy', ['volume', 'density', 'calorific_mass']],
      ['mass', ['volume', 'density']],
      ['energy', ['mass', 'calorific_mass']],
      ['energy', ['volume', 'calorific_volume']],
      ['energy', ['std_volume', 'calorific_std_volume']],
      ['energy', ['std_volume', 'std_density', 'calorific_mass']],
      ['mass', ['std_volume', 'std_density']],
      ['volume', ['volume_rate', 'time']],
      ['std_volume', ['std_volume_rate', 'time']],
      ['mass', ['mass_rate', 'time']],
      ['energy', ['power', 'time']],
      ['energy', ['energy_rate', 'time']],
      ['energy', ['std_volume_rate', 'time', 'calorific_std_volume']],
      ['energy', ['volume_rate', 'time', 'density', 'calorific_mass']],
      ['volume_rate', ['area', 'velocity']],
      ['volume', ['area', 'length']],
      ['calorific_volume', ['density', 'calorific_mass']],
      ['calorific_std_volume', ['std_density', 'calorific_mass']],
      ['mass_co2e', ['energy', 'co2e_per_energy']],
      ['mass_co2e', ['mass', 'calorific_mass', 'co2e_per_energy']],
      ['mass', ['energy', 'mass_per_energy']],
    ];
    for (const [of, by] of products) {
      expect(isProduct(of, by), `${of} of ${by.join(' and ')}`).toBe(true);
      expect(isProduct(of, [...by].reverse())).toBe(true);
      expect(by.length).toBeLessThanOrEqual(MAX_SPLIT_FACTORS);
    }
  });

  it('refuses what gives another quantity, and a standard volume or CO₂ equivalent for a plain one', () => {
    expect(isProduct('energy', ['volume', 'density'])).toBe(false);
    expect(isProduct('energy', ['volume', 'calorific_mass'])).toBe(false);
    expect(isProduct('energy', ['volume', 'density', 'calorific_mass', 'time'])).toBe(false);
    expect(isProduct('energy', ['std_volume', 'density', 'calorific_mass'])).toBe(false);
    expect(isProduct('energy', ['volume', 'calorific_std_volume'])).toBe(false);
    expect(isProduct('volume', ['std_volume'])).toBe(false);
    expect(isProduct('mass', ['mass_co2e'])).toBe(false);
    expect(isProduct('mass', ['energy', 'co2e_per_energy'])).toBe(false);
    expect(isProduct('mass_co2e', ['energy', 'mass_per_energy'])).toBe(false);
  });

  it('takes no quantity that does not multiply: read from a zero of its own, a fraction or per mole', () => {
    for (const q of ['temperature', 'pressure_abs', 'pressure_gauge', 'fraction', 'dimensionless'] as const) {
      expect(isProduct('volume', ['volume', q])).toBe(false);
      expect(isProduct(q, [q, 'fraction'])).toBe(false);
    }
    expect(isProduct('calorific_molar', ['calorific_mass', 'molar_mass'])).toBe(false);
  });
});
