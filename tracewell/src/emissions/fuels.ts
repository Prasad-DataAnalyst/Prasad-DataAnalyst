/**
 * What burning a fuel gives off (SAD decision D-57), by the formulas of Regulation (EU) 2015/757,
 * Annex I, and of the IMO's 2024 LCA guidelines, which agree: the factors count for the fuel that
 * burns, and the share that leaves unburned is methane. The native engine (emission_data.rs)
 * calculates in the same order.
 */
import type { FuelFactors } from '@tw/model';

/** Masses of the three gases, in the unit of the mass of fuel. */
export interface GasMasses {
  co2: number;
  ch4: number;
  n2o: number;
}

/** What a tonne of methane and one of nitrous oxide warm in tonnes of CO₂. */
export interface Potentials {
  ch4: number;
  n2o: number;
}

/** What a mass of fuel gives off. */
export function gasesOfFuel(mass: number, { co2, ch4, n2o, slip }: FuelFactors): GasMasses {
  const unburned = (mass * slip) / 100;
  const burned = mass - unburned;
  return { co2: burned * co2, ch4: burned * ch4 + unburned, n2o: burned * n2o };
}

/** The mass of CO₂ that warms as much as the three gases do. */
export function co2Equivalent({ co2, ch4, n2o }: GasMasses, potentials: Potentials): number {
  return co2 + ch4 * potentials.ch4 + n2o * potentials.n2o;
}
