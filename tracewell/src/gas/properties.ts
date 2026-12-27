/**
 * The properties of a gas from its composition by ISO 6976:2016 (SAD decision D-53). With the
 * shares x of the components by mole, scaled to a total of 1:
 *
 *   M = Σ x·M                      molar mass
 *   Z = 1 − (Σ x·s)²               compression factor at 101.325 kPa, s at the metering temperature
 *   Hg = Σ x·H                     gross calorific value by mole, H at the combustion temperature
 *   Hn = Hg − (Σ x·b) ÷ 2 × L      net: b hydrogen atoms, L the enthalpy of vaporisation of water
 *   V = Z·R·T ÷ p                  real molar volume at the metering temperature
 *
 * by mass H ÷ M, by volume H ÷ V, density M ÷ V, relative density G = M ÷ M(air) × Z(air) ÷ Z and
 * Wobbe index H ÷ V ÷ √G. Each sum runs over the components in the data's order, and every result
 * is computed with + − × ÷ and √ in the order written here, so both engines (gas.rs) give the same
 * bits.
 */
import type { GasProperty } from '@tw/model';
import { GAS_DATA, type GasComponent } from './data';

/** The compression factor above which the method gives the properties by volume. */
export const LEAST_COMPRESSION_FACTOR = 0.9;

/** A cubic foot in m³, an international table Btu in MJ and a pound in kg, all exact. */
const FT3 = 0.028316846592;
const BTU = 0.00105505585262;
const LB = 0.45359237;

/**
 * What the total of a row's shares may be out by as doubles add it, in mol%: 92.51, 2.55, 1.28, 0.12
 * and 3.54 add up to 100.00000000000001, and count as 100. It comes on top of a tolerance.
 */
export const TOTAL_ROUNDING = 1e-10;

/** A metering temperature in K; 15.55 °C stands for 60 °F, 15 5/9 °C. */
export function meteringKelvin(temperature: number): number {
  return 273.15 + (temperature === 15.55 ? 140 / 9 : temperature);
}

/** What one row's composition gives: nothing, a total only, or every property. */
export type GasRow =
  | { kind: 'empty' }
  /** `total` in mol%. */
  | { kind: 'negative' | 'outside'; total: number }
  | {
      kind: 'calculated';
      total: number;
      /** The columns with no value, each read as none of its component. */
      blanks: number;
      /** Null for the properties by volume when the compression factor is too low for the method. */
      values: Readonly<Record<Exclude<GasProperty, 'total'>, number | null>>;
    };

/** Calculates the properties of compositions given column by column, at one pair of temperatures. */
export class GasCalculator {
  /** The position in the data of each column's component, and the positions that occur, ascending. */
  private readonly at: readonly number[];
  private readonly used: readonly number[];
  private readonly amounts: Float64Array;
  private readonly burned: number;
  private readonly metered: number;
  /** The metering temperature in K. */
  private readonly kelvin: number;
  private readonly imperial: boolean;

  /**
   * `components` names the component of each column; every one is in the data. `tolerance` is the
   * most that a total may differ from 100, as doubles add it.
   */
  constructor(
    components: readonly string[],
    combustionTemperature: number,
    meteringTemperature: number,
    private readonly tolerance: number,
  ) {
    this.at = components.map((id) => GAS_DATA.components.findIndex((c) => c.id === id));
    this.used = [...new Set(this.at)].sort((a, b) => a - b);
    this.amounts = new Float64Array(GAS_DATA.components.length);
    this.burned = GAS_DATA.combustionTemperatures.indexOf(combustionTemperature);
    this.metered = GAS_DATA.meteringTemperatures.indexOf(meteringTemperature);
    this.imperial = meteringTemperature === 15.55;
    this.kelvin = meteringKelvin(meteringTemperature);
  }

  /** The properties of one composition: the share of each column in mol%, or null for none. */
  row(shares: readonly (number | null)[]): GasRow {
    this.amounts.fill(0);
    let blanks = 0;
    let negative = false;
    shares.forEach((share, i) => {
      if (share === null) {
        blanks++;
        return;
      }
      if (share < 0) negative = true;
      const at = this.at[i] as number;
      this.amounts[at] = (this.amounts[at] as number) + share;
    });
    if (blanks === shares.length) return { kind: 'empty' };
    let total = 0;
    let mass = 0;
    let summation = 0;
    let calorific = 0;
    let hydrogen = 0;
    for (const at of this.used) {
      const x = this.amounts[at] as number;
      const c = GAS_DATA.components[at] as GasComponent;
      total += x;
      mass += x * c.molarMass;
      summation += x * (c.summationFactors[this.metered] as number);
      calorific += x * (c.grossCalorificValues[this.burned] as number);
      hydrogen += x * c.hydrogenAtoms;
    }
    if (negative) return { kind: 'negative', total };
    if (!(Math.abs(total - 100) <= this.tolerance)) return { kind: 'outside', total };
    const molarMass = mass / total;
    const factor = summation / total;
    const z = 1 - factor * factor;
    const gross = calorific / total;
    const net = gross - (hydrogen / total / 2) * (GAS_DATA.waterVaporisation[this.burned] as number);
    const molar = {
      molar_mass: molarMass,
      gross_molar: gross,
      net_molar: net,
      gross_mass: gross / molarMass,
      net_mass: net / molarMass,
    };
    if (!(z > LEAST_COMPRESSION_FACTOR))
      return { kind: 'calculated', total, blanks, values: { ...molar, ...NO_VOLUME } };
    const volume = (z * GAS_DATA.gasConstant * this.kelvin) / GAS_DATA.pressure;
    const airFactor = GAS_DATA.air.compressionFactors[this.metered] as number;
    const relative = ((molarMass / GAS_DATA.air.molarMass) * airFactor) / z;
    const root = Math.sqrt(relative);
    const byVolume = (h: number) => (this.imperial ? ((h / volume) * FT3) / BTU : h / volume);
    const grossVolume = byVolume(gross);
    const netVolume = byVolume(net);
    const density = molarMass / volume;
    return {
      kind: 'calculated',
      total,
      blanks,
      values: {
        ...molar,
        compression_factor: z,
        gross_volume: grossVolume,
        net_volume: netVolume,
        density: this.imperial ? (density * FT3) / LB : density,
        relative_density: relative,
        gross_wobbe: grossVolume / root,
        net_wobbe: netVolume / root,
      },
    };
  }
}

/** The properties by volume of a gas whose compression factor is too low for the method. */
const NO_VOLUME = {
  compression_factor: null,
  gross_volume: null,
  net_volume: null,
  density: null,
  relative_density: null,
  gross_wobbe: null,
  net_wobbe: null,
} as const;
