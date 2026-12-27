/**
 * The energy of LNG cargoes (SAD decision D-54): the settings of an LNG step, what it may
 * calculate for each cargo with the unit of each, and what it says of the rows it read. The
 * density follows the revised Klosek-McKinley method of ISO 6578 and the calorific value ISO
 * 6976:2016, both in the gas module (src/gas); the energy is that of the general formula of the
 * GIIGNL handbook. The native engine (lng_step.rs) follows the same rules.
 */
import type { GasShareUnit } from './gas';
import type { ColumnId, RowId } from './ids';
import { members } from './literals';

/** Whether the ship took the LNG on board or gave it off. */
export type LngTransfer = 'loading' | 'unloading';
export const LNG_TRANSFERS = members<LngTransfer>()(['loading', 'unloading']);

/** The columns of the volume transferred: one of it, or those of the volumes on board before and after. */
export type LngVolume = { transferred: ColumnId } | { before: ColumnId; after: ColumnId };

/**
 * What the density and the calorific value come from: the composition by mole and the temperature
 * of the LNG, or the columns that state both.
 */
export type LngQuality =
  | {
      /** The number columns of the composition, as mole fractions, and the component of each. */
      components: { component: string; column: ColumnId }[];
      /** What the component columns without a unit hold; named when one has none. */
      unit?: GasShareUnit;
      /** The most that a row's total may differ from 100 %, in mol%: 0 to MAX_GAS_TOLERANCE. */
      tolerance: number;
      temperature: ColumnId;
    }
  | { density: ColumnId; grossMass: ColumnId };

/**
 * What the gas that takes the place of the LNG is taken as: pure methane, or a gas in equilibrium
 * with the LNG, whose nitrogen, methane and ethane follow from the LNG's by fixed ratios.
 */
export type LngVapourGas = 'methane' | 'equilibrium';
export const LNG_VAPOUR_GASES = members<LngVapourGas>()(['methane', 'equilibrium']);

/** Where the energy of the displaced gas comes from: a column that states it, or its mean temperature and pressure. */
export type LngVapour =
  | { energy: ColumnId }
  | {
      temperature: ColumnId;
      /** An absolute pressure, or a gauge pressure with the atmospheric pressure in `atmosphere`. */
      pressure: ColumnId;
      atmosphere?: ColumnId;
      gas: LngVapourGas;
      /** The metering reference temperature of its volume, °C: one that ISO 6976 lists. */
      meteringTemperature: number;
    };

/** The columns of stated values that the calculated ones are compared with. */
export interface LngStated {
  density?: ColumnId;
  grossMass?: ColumnId;
  energy?: ColumnId;
}

export type LngEnergyUnit = 'MMBtu' | 'GJ' | 'kWh' | 'MWh';
export const LNG_ENERGY_UNITS = members<LngEnergyUnit>()(['MMBtu', 'GJ', 'kWh', 'MWh']);

/**
 * What an LNG step may calculate for each cargo: the volume transferred, the density, the gross
 * calorific value by mass, the mass, the energy of the LNG and that of the displaced gas, the
 * energy delivered, by how much the stated density, calorific value and energy differ from the
 * calculated ones, in %, and the difference of the energies.
 */
export type LngOutput =
  | 'volume'
  | 'density'
  | 'gross_mass'
  | 'mass'
  | 'lng_energy'
  | 'vapour_energy'
  | 'delivered_energy'
  | 'density_deviation'
  | 'gross_mass_deviation'
  | 'energy_deviation'
  | 'energy_difference';

/** Everything an LNG step may calculate, in the order a form lists it. */
export const LNG_OUTPUTS = members<LngOutput>()([
  'delivered_energy',
  'energy_deviation',
  'energy_difference',
  'density',
  'density_deviation',
  'gross_mass',
  'gross_mass_deviation',
  'volume',
  'mass',
  'lng_energy',
  'vapour_energy',
]);

/** The settings of an LNG step that decide what it can calculate. */
export interface LngSettings {
  volume: LngVolume;
  quality: LngQuality;
  vapour?: LngVapour;
  stated?: LngStated;
}

/** Whether a step of these settings calculates a value: one that a column already holds is not calculated again. */
export function lngCalculates(output: LngOutput, s: LngSettings): boolean {
  switch (output) {
    case 'mass':
    case 'lng_energy':
    case 'delivered_energy':
      return true;
    case 'volume':
      return 'before' in s.volume;
    case 'density':
    case 'gross_mass':
      return 'components' in s.quality;
    case 'vapour_energy':
      return s.vapour !== undefined && 'temperature' in s.vapour;
    case 'density_deviation':
      return s.stated?.density !== undefined;
    case 'gross_mass_deviation':
      return s.stated?.grossMass !== undefined;
    case 'energy_deviation':
    case 'energy_difference':
      return s.stated?.energy !== undefined;
  }
}

/** The unit of a calculated value, for a step that gives energies in `energy`. */
export function lngOutputUnit(output: LngOutput, energy: LngEnergyUnit): string {
  switch (output) {
    case 'volume':
      return 'm3';
    case 'density':
      return 'kg/m3';
    case 'gross_mass':
      return 'MJ/kg';
    case 'mass':
      return 't';
    case 'lng_energy':
    case 'vapour_energy':
    case 'delivered_energy':
    case 'energy_difference':
      return energy;
    case 'density_deviation':
    case 'gross_mass_deviation':
    case 'energy_deviation':
      return '%';
  }
}

/** The limits of the density method: of the temperature in K, of shares in mol%, and of the molar mass in kg/kmol. */
export type LngLimit = 'temperature' | 'methane' | 'butanes' | 'pentanes' | 'nitrogen' | 'molar_mass';

/** The limits of the density method, as its data give them. */
export interface LngLimits {
  temperature: { from: number; below: number };
  methaneAbove: number;
  butanesBelow: number;
  pentanesBelow: number;
  nitrogenBelow: number;
  molarMass: { from: number; to: number };
}

/**
 * Why a row has no energy delivered: a value it needs is missing or cannot be, the volume does not
 * change the way of the transfer, the components do not add up to 100 %, or the LNG is outside the
 * limits of the density method.
 */
export type LngGapReason = 'missing' | 'impossible' | 'direction' | 'outside' | 'limits';

/** The rows without an energy for one reason, and the first of them in row order. */
export interface LngGap {
  reason: LngGapReason;
  rows: number;
  first: {
    row: RowId;
    /** For a value that is missing or cannot be: the name of its column. */
    column?: string;
    /** For LNG outside the limits: which one. */
    limit?: LngLimit;
    /**
     * The value that cannot be, in its column's unit; the change of the volume on board, in m³; the
     * total of the components, in mol%; or the value outside the limit, in its unit.
     */
    value?: number;
  };
}

/** What an LNG step makes of the rows it reads (protocol 0.52, SAD decision D-54). */
export interface LngSummary {
  /** The standard and the data release of the calorific values calculated; null when none is. */
  calorific: { standard: string; version: string } | null;
  /** The same of the density; null when columns state it. */
  density: { standard: string; version: string } | null;
  /** The unit of the energies. */
  energyUnit: LngEnergyUnit;
  /** The rows read, and those with an energy delivered. */
  rows: number;
  calculated: number;
  /** The sum of the energies delivered; null when there is none. */
  total: number | null;
  /** The rows without an energy, by the first reason found in each, in the order of LngGapReason. */
  gaps: LngGap[];
  /** The empty cells of the composition in calculated rows, each read as none of its component. */
  blanks: number;
  /** The calculated rows that state no gas to the engine room, read as none. */
  noEngineRoom: number;
  /**
   * With a column of the stated energy: the calculated rows that state one, the sums of their stated
   * and calculated energies, and the largest deviation, in %, with its row.
   */
  stated: {
    rows: number;
    stated: number | null;
    calculated: number | null;
    largest: { row: RowId; deviation: number } | null;
  } | null;
  /** The names of the columns whose headers state volume fractions, read as mole fractions. */
  byVolume: string[];
}

/** The data of the density method, as listGasComponents gives them (protocol 0.52). */
export interface LngDataInfo {
  /** The release of the data, and the SHA-256 of its file. */
  version: string;
  sha256: string;
  /** The standard and its edition, such as ISO 6578:2017, and the name of its method. */
  standard: string;
  method: string;
  /** What the data are and how far they were checked, and where they come from. */
  basis: string;
  sources: string[];
  /** The components it takes; `as` names the one whose molar volume stands for its own. */
  components: { id: string; as: string | null }[];
  limits: LngLimits;
}
