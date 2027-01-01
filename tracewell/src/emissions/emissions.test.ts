import { EMISSION_TABLES, MARINE_FUELS, WARMING_POTENTIAL_SETS, type MarineFuel } from '@tw/model';
import { describe, expect, it } from 'vitest';
import { EMISSION_FACTORS, EMISSION_FACTORS_JSON, EMISSION_FACTORS_RELEASE, loadEmissionFactors } from './data';
import { co2Equivalent, emissionTable, gasesOfFuel, listEmissionFactors, marineFuel, potentialSet } from './index';

/** The energy of a gram of fuel, MJ, as Regulation (EU) 2023/1805, Annex II, states it. */
const MJ_PER_GRAM: Record<MarineFuel, number> = {
  hfo: 0.0405,
  lfo: 0.041,
  mdo: 0.0427,
  lng_otto_medium: 0.0491,
  lng_otto_slow: 0.0491,
  lng_diesel_slow: 0.0491,
  lng_lean_burn: 0.0491,
  lng_boiler: 0.0491,
};
const EU = emissionTable('eu-mrv-2023').factors;
const IMO = emissionTable('imo-lca-2024').factors;
const warmed = (fuel: MarineFuel, mass: number, potentials: { ch4: number; n2o: number }, table = EU) =>
  co2Equivalent(gasesOfFuel(mass, table[fuel]), potentials);

describe('the gases of a fuel', () => {
  // FuelEU calculation methodologies, working draft of May 2025, table 3: g of CO₂ equivalent per MJ
  // from the tank to the wake, with the warming potentials of FuelEU, 25 and 298.
  const FUELEU = potentialSet('ar4-100');
  it.each([
    ['hfo', 78.2442],
    ['lfo', 78.19244],
    ['mdo', 76.36745],
    ['lng_otto_medium', 70.70293],
    ['lng_otto_slow', 64.36808],
    ['lng_diesel_slow', 57.58074],
    ['lng_lean_burn', 68.44048],
  ] as const)('of %s are what the published table states for its energy', (fuel, published) => {
    expect(warmed(fuel, 1, FUELEU) / MJ_PER_GRAM[fuel]).toBeCloseTo(published, 5);
  });

  it('add up over a year of three fuels to the published mean', () => {
    // Example 2 of the same draft: 8,998 t of LNG in slow-speed and 900 t in medium-speed Otto
    // engines and 1,400 t of marine diesel oil, 545,771,800 MJ in all.
    const used = [
      ['lng_otto_slow', 8998],
      ['lng_otto_medium', 900],
      ['mdo', 1400],
    ] as const;
    const energy = used.reduce((sum, [fuel, t]) => sum + t * 1e6 * MJ_PER_GRAM[fuel], 0);
    const grams = used.reduce((sum, [fuel, t]) => sum + warmed(fuel, t, FUELEU) * 1e6, 0);
    expect(energy).toBeCloseTo(545_771_800, 3);
    expect(grams / energy).toBeCloseTo(66.19533, 5);
  });

  it('count the factors only for what burns, and all that does not as methane', () => {
    // 1,000 t in a slow-speed Otto engine: 17 t leave unburned, and 983 t burn.
    const gases = gasesOfFuel(1000, EU.lng_otto_slow);
    expect(gases.co2).toBeCloseTo(983 * 2.75, 9);
    expect(gases.ch4).toBeCloseTo(17, 12);
    expect(gases.n2o).toBeCloseTo(983 * 0.00011, 12);
    expect(gasesOfFuel(1000, { ...EU.lng_otto_slow, slip: 100 })).toEqual({ co2: 0, ch4: 1000, n2o: 0 });
    expect(gasesOfFuel(0, EU.hfo)).toEqual({ co2: 0, ch4: 0, n2o: 0 });
    // Oils have a factor for methane, and none of them leaves unburned.
    const oil = gasesOfFuel(1000, EU.hfo);
    expect([oil.co2, oil.ch4]).toEqual([3114, 0.05]);
    expect(oil.n2o).toBeCloseTo(0.18, 12);
  });
});

describe('the register of emission factors', () => {
  it('lists every fuel, table and set of warming potentials, each with its source', () => {
    expect(EMISSION_FACTORS.fuels.map((f) => f.id)).toEqual(MARINE_FUELS);
    expect(EMISSION_FACTORS.tables.map((t) => t.id)).toEqual(EMISSION_TABLES);
    expect(EMISSION_FACTORS.potentials.map((p) => p.id)).toEqual(WARMING_POTENTIAL_SETS);
    for (const x of [...EMISSION_FACTORS.tables, ...EMISSION_FACTORS.potentials]) {
      expect(x.source.length, x.id).toBeGreaterThan(20);
      expect(x.note.length, x.id).toBeGreaterThan(20);
    }
    expect(EMISSION_FACTORS_RELEASE.version).toBe('2027.1');
    expect(EMISSION_FACTORS_RELEASE.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('has the same factors in both tables for what burns, and other shares that do not', () => {
    for (const fuel of MARINE_FUELS) {
      const { slip: _eu, ...burnsEu } = EU[fuel];
      const { slip: _imo, ...burnsImo } = IMO[fuel];
      expect(burnsEu, fuel).toEqual(burnsImo);
    }
    const slips = (t: typeof EU) => MARINE_FUELS.filter((f) => marineFuel(f).slips).map((f) => t[f].slip);
    expect(slips(EU)).toEqual([3.1, 1.7, 0.2, 2.6, 0]);
    expect(slips(IMO)).toEqual([3.5, 1.7, 0.15, 2.6, 0.01]);
  });

  it('states the warming potentials of each report', () => {
    const stated = EMISSION_FACTORS.potentials.map(({ id, ch4, n2o }) => [id, ch4, n2o]);
    expect(stated).toEqual([
      ['ar5-100', 28, 265],
      ['ar6-100', 29.8, 273],
      ['ar4-100', 25, 298],
      ['ar5-20', 84, 264],
    ]);
  });

  it('is given as a copy, so no reader changes it', () => {
    const list = listEmissionFactors();
    expect(list).toMatchObject({ ...EMISSION_FACTORS_RELEASE, basis: EMISSION_FACTORS.basis });
    (list.tables[0] as { factors: typeof EU }).factors.hfo.co2 = 0;
    (list.potentials[0] as { ch4: number }).ch4 = 0;
    list.sources.length = 0;
    expect(listEmissionFactors()).toMatchObject({
      tables: [{ factors: { hfo: { co2: 3.114 } } }, {}],
      potentials: [{ ch4: 28 }, {}, {}, {}],
    });
    expect(Object.isFrozen(EU.hfo)).toBe(true);
  });

  it('is refused when it lacks something, or has what cannot be', () => {
    type Loose = Record<string, { id: string; factors: Record<string, Record<string, number>>; ch4: number }[]>;
    const changed = (change: (d: Loose) => void) => {
      const data = JSON.parse(EMISSION_FACTORS_JSON) as Loose;
      change(data);
      return () => loadEmissionFactors(JSON.stringify(data));
    };
    const first = (d: Loose, list: string) => d[list]?.[0] as Loose[string][number];
    expect(changed((d) => Object.assign(d, { format: 'other' }))).toThrow('another format');
    expect(changed((d) => d['fuels']?.pop())).toThrow('the fuels are others');
    expect(changed((d) => d['tables']?.reverse())).toThrow('the tables are others');
    expect(changed((d) => d['potentials']?.pop())).toThrow('the warming potentials are others');
    expect(changed((d) => delete first(d, 'tables').factors['mdo'])).toThrow('the fuels of eu-mrv-2023');
    const factor = (fuel: string, key: string, value: number) =>
      changed((d) => Object.assign(first(d, 'tables').factors[fuel] as object, { [key]: value }));
    expect(factor('lng_boiler', 'slip', 101)).toThrow('lng_boiler in eu-mrv-2023');
    expect(factor('hfo', 'slip', 1)).toThrow('hfo in eu-mrv-2023');
    expect(factor('hfo', 'co2', -1)).toThrow('hfo in eu-mrv-2023');
    expect(changed((d) => Object.assign(first(d, 'potentials'), { ch4: null }))).toThrow('ar5-100');
  });
});
