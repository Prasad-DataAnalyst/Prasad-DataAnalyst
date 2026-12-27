import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { LngLimit } from '@tw/model';
import { listGasComponents } from './list';
import { LNG_COMPONENTS, LngCalculator, LngVapourCalculator, type Lng } from './lng';
import { LNG_DATA, LNG_DATA_JSON, LNG_DATA_RELEASE, loadLngData } from './lng-data';
import { GasCalculator } from './properties';

type Fractions = Record<string, number>;

/** The LNG of a composition of mole fractions, which must be calculated. */
function lngOf(x: Fractions, combustion = 15): Lng {
  const row = new LngCalculator(Object.keys(x), combustion, 1).row(Object.values(x).map((v) => v * 100));
  if (row.kind !== 'calculated') throw new Error(`The composition is ${row.kind}.`);
  return row.lng;
}

/** The LNG of the GIIGNL handbook's appendices 10 and 11, at 112.38 K. */
const HANDBOOK = {
  methane: 0.89235,
  ethane: 0.08267,
  propane: 0.01313,
  isobutane: 0.00167,
  'n-butane': 0.00277,
  isopentane: 0.00011,
  nitrogen: 0.0073,
};
const HANDBOOK_K = 112.38;

/** The worked example of the report that published the method, at 105 K. */
const REPORT = {
  methane: 0.813,
  ethane: 0.0475,
  propane: 0.0487,
  'n-butane': 0.0242,
  isobutane: 0.0241,
  nitrogen: 0.0425,
};

describe('the density of LNG', () => {
  it('gives the example of the GIIGNL handbook, appendix 10', () => {
    const lng = lngOf(HANDBOOK);
    // Worked out apart from the engines from the same tables and the molar masses of ISO 6976:2016.
    expect(lng.density(HANDBOOK_K).toFixed(6)).toBe('457.123750');
    // The handbook has 457.129241: it adds up 17.851354 kg/kmol, as the molar masses of ISO
    // 6976:1995 do, and rounds every volume on the way, which leads to 0.039051 L/mol.
    expect(lng.molarMass.toFixed(6)).toBe('17.850769');
    expect((lng.molarMass / lng.density(HANDBOOK_K)).toFixed(8)).toBe('0.03905019');
    expect((17.851354 / 0.039051).toFixed(6)).toBe('457.129241');
    expect(lng.outside(HANDBOOK_K)).toBeNull();
  });

  it('gives the example of NBS Technical Note 1030, whose LNG is outside the limits', () => {
    const lng = lngOf(REPORT);
    // The report has 24.842 mol/L, from a molar volume rounded to 0.040255 L/mol.
    expect((lng.density(105) / lng.molarMass).toFixed(3)).toBe('24.841');
    expect(1 / 0.040255).toBeCloseTo(24.842, 3);
    expect(lng.outside(105)).toEqual({ limit: 'butanes', value: expect.closeTo(4.83, 10) as number });
  });

  it('takes the tables as they are at their own temperatures', () => {
    // Pure methane has its molar mass past 16 kg/kmol, where k1 is the table's a little further on.
    const lng = lngOf({ methane: 1 });
    for (const [i, t] of LNG_DATA.temperatures.entries()) {
      if (t >= LNG_DATA.limits.temperature.below) continue;
      const volume = LNG_DATA.molarVolumes[0]?.volumes[i] as number;
      expect(lng.density(t), String(t)).toBeCloseTo(lng.molarMass / volume, 1);
    }
  });

  it('agrees with the formula written another way, at any composition and temperature within its limits', () => {
    const share = (max: number) => fc.double({ min: 0, max, noNaN: true });
    const { molarVolumes, standIns, temperatures, correctionTemperatures, correctionMolarMasses } = LNG_DATA;
    const weights = (list: readonly number[], x: number): [number, number][] => {
      const i = Math.max(
        0,
        Math.min(
          list.length - 2,
          list.findIndex((v) => v > x) - 1 < 0 ? list.length - 2 : list.findIndex((v) => v > x) - 1,
        ),
      );
      const w = (x - (list[i] as number)) / ((list[i + 1] as number) - (list[i] as number));
      return [
        [i, 1 - w],
        [i + 1, w],
      ];
    };
    // The factors as a weighted mean of the four corners around the place, all at once.
    const factor = (table: readonly (readonly number[])[], t: number, m: number) =>
      weights(correctionTemperatures, t).reduce(
        (sum, [i, wt]) =>
          sum + weights(correctionMolarMasses, m).reduce((s, [j, wm]) => s + wt * wm * (table[i]?.[j] as number), 0),
        0,
      );
    let within = 0;
    fc.assert(
      fc.property(
        fc.record({
          ethane: share(12),
          propane: share(5),
          'n-butane': share(1.9),
          isobutane: share(1.9),
          'n-pentane': share(0.6),
          isopentane: share(0.6),
          neopentane: share(0.3),
          'n-hexane': share(0.3),
          nitrogen: share(2),
          'carbon-dioxide': share(0.5),
          argon: share(0.5),
          helium: share(0.5),
        }),
        fc.double({ min: 90, max: 114.999, noNaN: true }),
        (others, t) => {
          const rest = Object.values(others).reduce((a, b) => a + b, 0);
          const x: Fractions = { ...others, methane: 100 - rest };
          const lng = lngOf(Object.fromEntries(Object.entries(x).map(([id, v]) => [id, v / 100])));
          if (lng.outside(t) !== null) return;
          within++;
          const volumeOf = (id: string) => {
            const as = standIns.find((s) => s.id === id)?.for ?? id;
            const volumes = molarVolumes.find((c) => c.id === as)?.volumes as readonly number[];
            return weights(temperatures, t).reduce((sum, [i, w]) => sum + w * (volumes[i] as number), 0);
          };
          const ideal = Object.entries(x).reduce((sum, [id, v]) => sum + (v / 100) * volumeOf(id), 0);
          const [k1, k2] = [LNG_DATA.k1, LNG_DATA.k2].map((table) => factor(table, t, lng.molarMass) / 1000);
          const mixed = (k1 as number) + ((k2 as number) - (k1 as number)) * ((x['nitrogen'] as number) / 4.25);
          const volume = ideal - mixed * ((x['methane'] as number) / 100);
          expect(lng.density(t)).toBeCloseTo(lng.molarMass / volume, 8);
        },
      ),
      { numRuns: 300 },
    );
    expect(within).toBeGreaterThan(200);
  });

  it('falls as the LNG warms, and rises with a heavier composition', () => {
    const lng = lngOf(HANDBOOK);
    let before = Infinity;
    for (let t = 90; t < 115; t += 0.25) {
      const density = lng.density(t);
      expect(density).toBeLessThan(before);
      before = density;
    }
    expect(lngOf({ ...HANDBOOK, ethane: 0.09, methane: 0.88502 }).density(HANDBOOK_K)).toBeGreaterThan(
      lng.density(HANDBOOK_K),
    );
  });

  it('names the first limit that an LNG breaks, each at its edge', () => {
    const base = { methane: 0.9, ethane: 0.1 };
    const limitOf = (x: Fractions, t = 110): LngLimit | null => lngOf(x).outside(t)?.limit ?? null;
    expect(limitOf(base, 90)).toBeNull();
    expect(limitOf(base, 89.999)).toBe('temperature');
    expect(limitOf(base, 114.999)).toBeNull();
    expect(limitOf(base, 115)).toBe('temperature');
    expect(limitOf({ methane: 0.6, ethane: 0.4 })).toBe('methane');
    expect(limitOf({ methane: 0.601, ethane: 0.399 })).toBeNull();
    expect(limitOf({ methane: 0.96, 'n-butane': 0.02, isobutane: 0.02 })).toBe('butanes');
    expect(limitOf({ methane: 0.961, 'n-butane': 0.02, isobutane: 0.019 })).toBeNull();
    // Neopentane and hexane are counted with the pentanes, whose molar volume they take.
    const pentanes = { 'n-pentane': 0.005, isopentane: 0.005, neopentane: 0.005 };
    expect(limitOf({ methane: 0.98, ...pentanes, 'n-hexane': 0.005 })).toBe('pentanes');
    expect(limitOf({ methane: 0.981, ...pentanes, 'n-hexane': 0.004 })).toBeNull();
    // Carbon dioxide, argon and helium are counted with nitrogen.
    const inert = { nitrogen: 0.01, 'carbon-dioxide': 0.01, argon: 0.01 };
    expect(limitOf({ methane: 0.96, ...inert, helium: 0.01 })).toBe('nitrogen');
    expect(limitOf({ methane: 0.961, ...inert, helium: 0.009 })).toBeNull();
    // A molar mass below 16 kg/kmol, which only helium brings about, and one above 25.
    expect(limitOf({ methane: 0.97, helium: 0.03 })).toBe('molar_mass');
    expect(limitOf({ methane: 0.61, propane: 0.39 })).toBe('molar_mass');
    // A limit is of the shares scaled to 100 %, and the temperature comes first.
    expect(lngOf({ methane: 0.6, ethane: 0.395 }).outside(110)).toBeNull();
    expect(lngOf({ methane: 0.5, ethane: 0.5 }).outside(120)).toEqual({ limit: 'temperature', value: 120 });
  });

  it('counts a value at a limit as at it, whatever its doubles round to', () => {
    const at = (shares: number[], t: number) => {
      const row = new LngCalculator(['methane', 'ethane', 'propane', 'isobutane', 'n-butane', 'nitrogen'], 15, 1).row(
        shares,
      );
      return row.kind === 'calculated' ? row.lng.outside(t) : row.kind;
    };
    // 4 mol% of nitrogen, which the sum makes 3.9999999999999996.
    expect(at([88.4, 6, 1.2, 0.2, 0.2, 4], 110)).toEqual({ limit: 'nitrogen', value: 4 });
    expect(at([88.41, 6, 1.2, 0.2, 0.2, 3.99], 110)).toBeNull();
    // −158.15 °C and −183.15 °C.
    const sound = [92, 6, 1.2, 0.2, 0.2, 0.4];
    expect([-158.15 + 273.15, -183.15 + 273.15]).toEqual([114.99999999999997, 89.99999999999997]);
    expect(at(sound, 114.99999999999997)).toEqual({ limit: 'temperature', value: 115 });
    expect(at(sound, 89.99999999999997)).toBeNull();
    expect(at(sound, 89.99)).toEqual({ limit: 'temperature', value: 89.99 });
  });

  it('reads rows as the gas properties do: blanks as none, and no LNG without a whole composition', () => {
    const calculator = new LngCalculator(['methane', 'ethane', 'nitrogen'], 15, 0.5);
    expect(calculator.row([null, null, null])).toEqual({ kind: 'empty' });
    expect(calculator.row([101, -1, null])).toEqual({ kind: 'negative', total: 100 });
    expect(calculator.row([90, 9, null])).toEqual({ kind: 'outside', total: 99 });
    const row = calculator.row([90, 9.6, null]);
    expect(row).toMatchObject({ kind: 'calculated', blanks: 1, lng: { total: 99.6 } });
    // Two columns of one component are added.
    const twice = new LngCalculator(['methane', 'methane', 'ethane'], 15, 0.5).row([50, 40, 10]);
    const once = new LngCalculator(['methane', 'ethane'], 15, 0.5).row([90, 10]);
    if (twice.kind !== 'calculated' || once.kind !== 'calculated') throw new Error('Both add up to 100 %.');
    expect(twice.lng.density(110)).toBe(once.lng.density(110));
  });
});

describe('the calorific value and the displaced gas', () => {
  it('gives the calorific values of the GIIGNL handbook, appendix 11', () => {
    const lng = lngOf(HANDBOOK);
    expect(lng.grossMass.toFixed(6)).toBe('54.171526');
    // The gas above it, by the ratios of section 10. The handbook has 0.158297, 0.841314 and
    // 0.000389, from products rounded to six decimals, and 31.798463 MJ/m³ with the compression
    // factor 0.998369, for which it takes the summation factors of the standard's 1995 edition;
    // those of 2016 give 0.998385.
    const shares = lng.equilibrium();
    const total = shares.reduce((a, b) => a + b, 0);
    expect(LNG_DATA.vapourRatios.map((v) => v.id)).toEqual(['nitrogen', 'methane', 'ethane']);
    expect(shares.map((x) => (x / total).toFixed(6))).toEqual(['0.158297', '0.841313', '0.000390']);
    const vapour = new LngVapourCalculator('equilibrium', 15, 15);
    expect(vapour.calorificValue(lng).toFixed(6)).toBe('31.798150');
    expect(vapour.energy(1, 273.15 - 130, 110, vapour.calorificValue(lng)).toFixed(6)).toBe('69.487262');
  });

  it('gives the energy of the displaced gas of the handbook, section 12.1', () => {
    // At −140 °C and 1.150 bar with 36 MJ/m³(n): 83.82 MJ for each m³ of LNG.
    const vapour = new LngVapourCalculator('methane', 25, 0);
    expect(vapour.energy(1, 273.15 - 140, 115, 36).toFixed(2)).toBe('83.82');
    expect(vapour.energy(140_000, 273.15 - 140, 115, 36)).toBeCloseTo(140_000 * 83.8192, -2);
  });

  it('takes pure methane whatever the LNG is, and the metering temperature hardly matters', () => {
    const methane = (metering: number) => {
      const vapour = new LngVapourCalculator('methane', 15, metering);
      return vapour.energy(1, 140, 110, vapour.calorificValue(null));
    };
    // It is the calorific value by volume of the gas properties step.
    for (const [combustion, metering] of [
      [15, 15],
      [25, 0],
      [20, 20],
    ] as const) {
      const gas = new GasCalculator(['methane'], combustion, metering, 0).row([100]);
      if (gas.kind !== 'calculated') throw new Error('Pure methane adds up to 100 %.');
      const vapour = new LngVapourCalculator('methane', combustion, metering);
      expect(vapour.calorificValue(null)).toBe(gas.values.gross_volume);
      expect(vapour.calorificValue(lngOf(HANDBOOK))).toBe(gas.values.gross_volume);
    }
    // The reference volume cancels out but for the gas's compression factor there.
    for (const metering of [0, 15.55, 20]) expect(Math.abs(methane(metering) / methane(15) - 1)).toBeLessThan(0.0005);
    // A gas in equilibrium with LNG without nitrogen, methane or ethane has no calorific value.
    expect(new LngVapourCalculator('equilibrium', 15, 15).calorificValue(null)).toBeNaN();
  });
});

describe('the density data', () => {
  it('are listed with the components and their stand-ins', () => {
    const { lng, components } = listGasComponents();
    expect(lng).toMatchObject({ ...LNG_DATA_RELEASE, version: '2026.1', standard: 'ISO 6578:2017' });
    expect(lng.sources).toHaveLength(3);
    expect(lng.limits).toEqual(LNG_DATA.limits);
    expect(lng.components.map((c) => c.id)).toEqual(LNG_COMPONENTS.map((c) => c.id));
    expect(lng.components.filter((c) => c.as !== null)).toEqual([
      { id: 'neopentane', as: 'isopentane' },
      { id: 'n-hexane', as: 'isopentane' },
      { id: 'carbon-dioxide', as: 'nitrogen' },
      { id: 'argon', as: 'nitrogen' },
      { id: 'helium', as: 'nitrogen' },
    ]);
    const known = new Set(components.map((c) => c.id));
    expect(lng.components.every((c) => known.has(c.id))).toBe(true);
  });

  it('has the values of the report in the places they were compared at', () => {
    const volume = (id: string, t: number) =>
      LNG_DATA.molarVolumes.find((c) => c.id === id)?.volumes[LNG_DATA.temperatures.indexOf(t)];
    expect(volume('methane', 100)).toBe(0.036524);
    expect(volume('ethane', 112)).toBe(0.047845);
    expect(volume('nitrogen', 116)).toBe(0.049179);
    const factor = (table: readonly (readonly number[])[], t: number, m: number) =>
      table[LNG_DATA.correctionTemperatures.indexOf(t)]?.[LNG_DATA.correctionMolarMasses.indexOf(m)];
    // The one value the sources differ in: the report's table and the standard have 0.180.
    expect(factor(LNG_DATA.k1, 110, 17)).toBe(0.18);
    expect(factor(LNG_DATA.k1, 105, 21)).toBe(0.735);
    expect(factor(LNG_DATA.k2, 115, 25)).toBe(2);
  });

  it('refuses a file whose tables do not fit together', () => {
    // Each case puts one value of the file in place of another, by its path.
    const cases: [string, (string | number)[], unknown][] = [
      ['another format', ['format'], 'other'],
      ['not in ascending order', ['temperatures', 3], 90],
      ['the component helium', ['molarVolumes', 0, 'id'], 'helium'],
      ['the molar volumes of methane', ['molarVolumes', 0, 'volumes'], [0.035]],
      ['the component argon', ['standIns', 3, 'for'], 'krypton'],
      ['the ratios of the vapour', ['vapourRatios', 0, 'ratio'], 0],
      ['the correction factors', ['k2', 2], [0.1]],
      ['past its tables', ['limits', 'temperature', 'below'], 117],
    ];
    for (const [what, path, value] of cases) {
      const data = JSON.parse(LNG_DATA_JSON) as Record<string | number, unknown>;
      const at = path.slice(0, -1).reduce((o, k) => o[k] as Record<string | number, unknown>, data);
      const last = path.at(-1) as string | number;
      expect(at[last], what).toBeDefined();
      at[last] = value;
      expect(() => loadLngData(JSON.stringify(data)), what).toThrow(what);
    }
    expect(loadLngData(LNG_DATA_JSON)).toEqual(LNG_DATA);
  });
});
