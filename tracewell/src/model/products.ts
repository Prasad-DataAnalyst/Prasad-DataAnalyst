/**
 * What quantities multiply to (SAD decision D-55): a volume times a density is a mass, and a mass
 * times a calorific value by mass an energy. A standard volume counts as a dimension of its own, as
 * it says how much gas there is only with its reference conditions, and so does a mass of CO₂
 * equivalent, which needs its global warming potentials; that two values are at the same conditions
 * is for their units to say.
 */
import type { QuantityKind } from './schema';

/** The powers of length, mass, time, standard volume and CO₂ equivalent in a quantity. */
type Powers = readonly [number, number, number, number, number];

/**
 * The quantities a product is made of. A temperature or a pressure read from a zero of its own does
 * not multiply, a fraction leaves any product the quantity it was, and nothing is measured per mole.
 */
const POWERS: Readonly<Partial<Record<QuantityKind, Powers>>> = {
  length: [1, 0, 0, 0, 0],
  area: [2, 0, 0, 0, 0],
  volume: [3, 0, 0, 0, 0],
  std_volume: [0, 0, 0, 1, 0],
  mass: [0, 1, 0, 0, 0],
  mass_co2e: [0, 0, 0, 0, 1],
  time: [0, 0, 1, 0, 0],
  energy: [2, 1, -2, 0, 0],
  calorific_mass: [2, 0, -2, 0, 0],
  calorific_volume: [-1, 1, -2, 0, 0],
  calorific_std_volume: [2, 1, -2, -1, 0],
  mass_per_energy: [-2, 0, 2, 0, 0],
  co2e_per_energy: [-2, -1, 2, 0, 1],
  power: [2, 1, -3, 0, 0],
  density: [-3, 1, 0, 0, 0],
  std_density: [0, 1, 0, -1, 0],
  mass_rate: [0, 1, -1, 0, 0],
  volume_rate: [3, 0, -1, 0, 0],
  std_volume_rate: [0, 0, -1, 1, 0],
  energy_rate: [2, 1, -3, 0, 0],
  velocity: [1, 0, -1, 0, 0],
};

/** The most factors a difference is split by (protocol 0.53). */
export const MAX_SPLIT_FACTORS = 4;

/** Whether values of the quantities `by` multiply to one of the quantity `of`. */
export function isProduct(of: QuantityKind, by: readonly QuantityKind[]): boolean {
  const powers = by.map((q) => POWERS[q]);
  return POWERS[of]?.every((power, i) => powers.reduce((sum, p) => sum + (p?.[i] ?? NaN), 0) === power) === true;
}
