/**
 * The density of LNG and the energy of a cargo (SAD decision D-54). The density of LNG of a
 * composition x (mole fractions, scaled to a total of 1) at a temperature T follows the revised
 * Klosek-McKinley method of ISO 6578:
 *
 *   V = Σ x·v(T) − (k1 + (k2 − k1) × x(N2) ÷ 0.0425) × x(CH4)     molar volume, L/mol
 *   D = M ÷ V                                                     density, kg/m³
 *
 * where the molar volumes v and the factors k1 and k2 are interpolated linearly in their tables,
 * the factors in the temperature and then in the molar mass M, which is that of ISO 6976, as is
 * the gross calorific value by mass. The energy of the gas that takes the place of a volume V of
 * LNG, at its temperature Tv and absolute pressure p, is that of the GIIGNL handbook:
 *
 *   E = V × Ts ÷ Tv × p ÷ ps × H
 *
 * with ps = 101.325 kPa, the metering temperature Ts, and the gas's real gross calorific value H by
 * volume there. Each sum runs over the components in the data's order, and every result is computed
 * with + − × ÷ in the order written here, so both engines (lng.rs) give the same bits.
 */
import type { LngLimit, LngVapourGas } from '@tw/model';
import { GAS_DATA } from './data';
import { LNG_DATA } from './lng-data';
import { GasCalculator, meteringKelvin, TOTAL_ROUNDING, type GasRow } from './properties';

/** A component the density method takes: its molar volumes, or those of the one that stands for it. */
interface LngComponent {
  id: string;
  /** The component whose molar volumes it takes when it has none of its own. */
  as: string | null;
  volumes: readonly number[];
}

const own = LNG_DATA.molarVolumes;

/** Every component the method takes, in the order it adds them. */
export const LNG_COMPONENTS: readonly LngComponent[] = Object.freeze([
  ...own.map(({ id, volumes }) => ({ id, as: null, volumes })),
  ...LNG_DATA.standIns.map((s) => ({
    id: s.id,
    as: s.for,
    volumes: own.find((c) => c.id === s.for)?.volumes ?? [],
  })),
]);

/** The place in LNG_COMPONENTS of those a limit counts: a component and the ones that take its volume. */
const placesOf = (...ids: string[]): readonly number[] =>
  LNG_COMPONENTS.flatMap((c, i) => (ids.includes(c.as ?? c.id) ? [i] : []));

const METHANE = LNG_COMPONENTS.findIndex((c) => c.id === 'methane');
const NITROGEN = LNG_COMPONENTS.findIndex((c) => c.id === 'nitrogen');
const BUTANES = placesOf('n-butane', 'isobutane');
const PENTANES = placesOf('n-pentane', 'isopentane');
const INERT = placesOf('nitrogen');

/** The place of the interval of an ascending list that holds x; the last one for x at its end. */
function intervalOf(list: readonly number[], x: number): number {
  let i = 0;
  while (i < list.length - 2 && x >= (list[i + 1] as number)) i++;
  return i;
}

/** The value at x on the line through (x0, y0) and (x1, y1). */
function between(x: number, x0: number, x1: number, y0: number, y1: number): number {
  return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
}

/** A correction factor, 10³ × L/mol, interpolated in the temperature and then in the molar mass. */
function factorAt(table: readonly (readonly number[])[], temperature: number, molarMass: number): number {
  const [ts, ms] = [LNG_DATA.correctionTemperatures, LNG_DATA.correctionMolarMasses];
  const [i, j] = [intervalOf(ts, temperature), intervalOf(ms, molarMass)];
  const at = (mass: number) =>
    between(
      temperature,
      ts[i] as number,
      ts[i + 1] as number,
      table[i]?.[mass] as number,
      table[i + 1]?.[mass] as number,
    );
  return between(molarMass, ms[j] as number, ms[j + 1] as number, at(j), at(j + 1));
}

/** What a share, a temperature or a molar mass may itself be out by as doubles hold it, as a share of a limit. */
const ROUNDING = 1e-12;

/**
 * A value, or the limit that it is at but for its rounding: −158.15 °C is 114.99999999999997 K as
 * doubles add it, and counts as 115 K.
 */
function settled(x: number, ...limits: number[]): number {
  return limits.find((limit) => Math.abs(x - limit) <= ROUNDING * limit) ?? x;
}

/** LNG outside the limits of the density method: which limit, and the value in its unit. */
export interface LngOutside {
  limit: LngLimit;
  value: number;
}

/** The LNG of one composition. */
export class Lng {
  /**
   * `amounts` are its shares in mol%, in the order of LNG_COMPONENTS, and `total` what they add up
   * to; the molar mass in kg/kmol and the gross calorific value in MJ/kg are those of ISO 6976.
   */
  constructor(
    private readonly amounts: readonly number[],
    readonly total: number,
    readonly molarMass: number,
    readonly grossMass: number,
  ) {}

  /** The share of those components together, in mol% of a total scaled to 100. */
  private share(places: readonly number[]): number {
    let sum = 0;
    for (const at of places) sum += this.amounts[at] as number;
    return (sum / this.total) * 100;
  }

  /** The first limit of the density method that it breaks at a temperature in K, or null. */
  outside(temperature: number): LngOutside | null {
    const { temperature: t, molarMass: m, ...shares } = LNG_DATA.limits;
    const checks: [LngLimit, number, (x: number) => boolean][] = [
      ['temperature', settled(temperature, t.from, t.below), (x) => x >= t.from && x < t.below],
      ['methane', settled(this.share([METHANE]), shares.methaneAbove), (x) => x > shares.methaneAbove],
      ['butanes', settled(this.share(BUTANES), shares.butanesBelow), (x) => x < shares.butanesBelow],
      ['pentanes', settled(this.share(PENTANES), shares.pentanesBelow), (x) => x < shares.pentanesBelow],
      ['nitrogen', settled(this.share(INERT), shares.nitrogenBelow), (x) => x < shares.nitrogenBelow],
      ['molar_mass', settled(this.molarMass, m.from, m.to), (x) => x >= m.from && x <= m.to],
    ];
    const broken = checks.find(([, value, holds]) => !holds(value));
    return broken === undefined ? null : { limit: broken[0], value: broken[1] };
  }

  /** The density in kg/m³ at a temperature in K. */
  density(temperature: number): number {
    const ts = LNG_DATA.temperatures;
    const i = intervalOf(ts, temperature);
    let sum = 0;
    LNG_COMPONENTS.forEach((c, at) => {
      const volume = between(
        temperature,
        ts[i] as number,
        ts[i + 1] as number,
        c.volumes[i] as number,
        c.volumes[i + 1] as number,
      );
      sum += (this.amounts[at] as number) * volume;
    });
    const k1 = factorAt(LNG_DATA.k1, temperature, this.molarMass);
    const k2 = factorAt(LNG_DATA.k2, temperature, this.molarMass);
    const nitrogen = (this.amounts[NITROGEN] as number) / this.total;
    const methane = (this.amounts[METHANE] as number) / this.total;
    const k = (k1 + ((k2 - k1) * nitrogen) / LNG_DATA.nitrogenAtK2) / 1000;
    return this.molarMass / (sum / this.total - k * methane);
  }

  /** The shares of the gas in equilibrium with it, not scaled to a total, in the order of the data's ratios. */
  equilibrium(): number[] {
    return RATIOS.map(({ at, ratio }) => (this.amounts[at] as number) * ratio);
  }
}

const RATIOS = LNG_DATA.vapourRatios.map(({ id, ratio }) => ({
  at: LNG_COMPONENTS.findIndex((c) => c.id === id),
  ratio,
}));

/** What one row's composition gives: as for a gas (GasRow), with the LNG in place of the properties. */
export type LngRow =
  | Exclude<GasRow, { kind: 'calculated' }>
  | {
      kind: 'calculated';
      /** The columns with no value, each read as none of its component. */ blanks: number;
      lng: Lng;
    };

/** Reads compositions of LNG given column by column, at one combustion temperature. */
export class LngCalculator {
  private readonly gas: GasCalculator;
  /** The place in LNG_COMPONENTS of each column's component. */
  private readonly at: readonly number[];

  /** `components` names the component of each column; every one is in LNG_COMPONENTS. */
  constructor(components: readonly string[], combustionTemperature: number, tolerance: number) {
    // The metering temperature changes neither the molar mass nor the calorific value by mass.
    this.gas = new GasCalculator(components, combustionTemperature, 15, tolerance + TOTAL_ROUNDING);
    this.at = components.map((id) => LNG_COMPONENTS.findIndex((c) => c.id === id));
  }

  /** The LNG of one composition: the share of each column in mol%, or null for none. */
  row(shares: readonly (number | null)[]): LngRow {
    const row = this.gas.row(shares);
    if (row.kind !== 'calculated') return row;
    const amounts = LNG_COMPONENTS.map(() => 0);
    shares.forEach((share, i) => {
      const at = this.at[i] as number;
      if (share !== null) amounts[at] = (amounts[at] as number) + share;
    });
    const { molar_mass: molarMass, gross_mass: grossMass } = row.values;
    return {
      kind: 'calculated',
      blanks: row.blanks,
      lng: new Lng(amounts, row.total, molarMass as number, grossMass as number),
    };
  }
}

/** Calculates the energy of the gas that takes the place of LNG, at one pair of reference temperatures. */
export class LngVapourCalculator {
  private readonly gas: GasCalculator;
  /** The metering temperature in K. */
  private readonly kelvin: number;

  constructor(
    private readonly of: LngVapourGas,
    combustionTemperature: number,
    meteringTemperature: number,
  ) {
    const components = of === 'methane' ? ['methane'] : LNG_DATA.vapourRatios.map((v) => v.id);
    // The shares are scaled to 100 %, whatever they add up to.
    this.gas = new GasCalculator(components, combustionTemperature, meteringTemperature, Infinity);
    this.kelvin = meteringKelvin(meteringTemperature);
  }

  /**
   * The gas's real gross calorific value, in MJ per m³ at the metering conditions, above LNG, which
   * only a gas in equilibrium with it depends on.
   */
  calorificValue(lng: Lng | null): number {
    const row = this.gas.row(this.of === 'methane' ? [100] : (lng?.equilibrium() ?? [null, null, null]));
    if (row.kind !== 'calculated') return NaN;
    const { gross_molar: molar, compression_factor: z } = row.values;
    return (molar as number) / (((z as number) * GAS_DATA.gasConstant * this.kelvin) / GAS_DATA.pressure);
  }

  /** The energy in MJ of the gas in a volume in m³, at its temperature in K and absolute pressure in kPa. */
  energy(volume: number, temperature: number, pressure: number, calorificValue: number): number {
    return volume * (this.kelvin / temperature) * (pressure / GAS_DATA.pressure) * calorificValue;
  }
}
