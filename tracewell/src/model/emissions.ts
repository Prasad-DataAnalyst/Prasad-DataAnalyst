/**
 * Emissions of LNG cargoes (SAD decision D-57): the settings of a step that adds up what each cargo's
 * chain and voyage emitted, what it may calculate for each row with the unit of each, and what it
 * says of the rows it read. What the ship burned is turned into gases by published factors; what
 * the stages before it emitted is stated by others and carried to the cargo. The native engine
 * (emissions.rs) follows the same rules.
 */
import type { ColumnId, RowId } from './ids';
import { members } from './literals';

/**
 * Where something was emitted, in the order of the chain. `before_loading` is everything up to the
 * loading as one figure, in place of the three stages before it. The ballast voyage is the one the
 * ship made empty to load this cargo, and `voyage` is that and the laden one in one figure.
 */
export type EmissionPlace =
  'production' | 'transmission' | 'liquefaction' | 'before_loading' | 'ballast' | 'laden' | 'voyage';

/** The places in the order of the chain, as a form and a statement list them. */
export const EMISSION_PLACES = members<EmissionPlace>()([
  'production',
  'transmission',
  'liquefaction',
  'before_loading',
  'ballast',
  'laden',
  'voyage',
]);

/** A stage of the chain: the places of the ship are one. */
export type EmissionStage = 'production' | 'transmission' | 'liquefaction' | 'before_loading' | 'shipping';

/** The stages in the order of the chain. */
export const EMISSION_STAGES = members<EmissionStage>()([
  'production',
  'transmission',
  'liquefaction',
  'before_loading',
  'shipping',
]);

export function emissionStage(place: EmissionPlace): EmissionStage {
  return place === 'ballast' || place === 'laden' || place === 'voyage' ? 'shipping' : place;
}

/** What a ship burned, and for LNG what it burned it in, which decides how much leaves unburned. */
export type MarineFuel =
  'hfo' | 'lfo' | 'mdo' | 'lng_otto_medium' | 'lng_otto_slow' | 'lng_diesel_slow' | 'lng_lean_burn' | 'lng_boiler';

export const MARINE_FUELS = members<MarineFuel>()([
  'hfo',
  'lfo',
  'mdo',
  'lng_otto_medium',
  'lng_otto_slow',
  'lng_diesel_slow',
  'lng_lean_burn',
  'lng_boiler',
]);

/**
 * What was emitted, as its source states it: a gas by its mass, or CO₂ equivalent, which its source
 * worked out with warming potentials of its own. `ch4_of_co2e` is the methane that the CO₂
 * equivalent stated for the same place already holds: it counts as methane and is not added again.
 */
export type EmissionGas = 'co2' | 'ch4' | 'n2o' | 'co2e' | 'ch4_of_co2e';

export const EMISSION_GASES = members<EmissionGas>()(['co2', 'ch4', 'n2o', 'co2e', 'ch4_of_co2e']);

/** An amount for each cargo: in a column, or typed for all of them in a unit of the registry. */
export type EmissionAmount = { column: ColumnId } | { value: number; unit: string };

/**
 * Primary data are measured in this cargo's own chain, and a default factor for a fuel that was
 * measured leaves them primary; secondary data stand for a whole industry, a region or a stage.
 */
export type EmissionData = 'primary' | 'secondary';

/** What a source says besides its amount, whatever it is. */
interface EmissionSourceParts {
  from: EmissionAmount;
  data: EmissionData;
  /** What an empty cell says: nothing was burned or emitted. Without this it says nothing, and the cargo has no total. */
  blank?: 'none';
  /** Where the figure comes from, such as a report and its year, as the statement names it. */
  note?: string;
}

/** The longest note of a source, in characters. */
export const MAX_EMISSION_NOTE = 200;

/** A fuel the ship burned: its mass, with the share that left unburned and the CO₂ factor where they were measured. */
export interface FuelBurned extends EmissionSourceParts {
  place: 'ballast' | 'laden' | 'voyage';
  fuel: MarineFuel;
  /** The share of the LNG that left unburned, % by mass, in place of the table's. */
  slip?: number;
  /** Tonnes of CO₂ from each tonne that burned, in place of the table's, as an analysis of boil-off gas gives it. */
  co2?: number;
}

/** The most CO₂ a tonne of any fuel gives, in tonnes: pure carbon gives 44/12. */
export const MOST_CO2_PER_FUEL = 3.67;

/**
 * What a place emitted, as its source states it: a mass, or a mass for each unit of energy. That
 * energy is what was delivered, or what left the stage, of which part was used up on the way.
 */
export interface GasEmitted extends EmissionSourceParts {
  place: EmissionPlace;
  gas: EmissionGas;
  /** For a mass for each unit of energy: which energy. */
  per?: 'leaving' | 'delivered';
}

export type EmissionSource = FuelBurned | GasEmitted;

/** The most sources one step adds up. */
export const MAX_EMISSION_SOURCES = 50;

/**
 * The energy that goes into a stage for each unit that leaves it, its shrinkage factor: 1 when the
 * stage uses none of the gas, and more when it does.
 */
export type ShrinkageFactor = { value: number } | { column: ColumnId };

/** The tables of emission factors: each is a regulation's as it stood, so a change of it is another table. */
export type EmissionTableId = 'eu-mrv-2023' | 'imo-lca-2024';

export const EMISSION_TABLES = members<EmissionTableId>()(['eu-mrv-2023', 'imo-lca-2024']);

/** The sets of global warming potentials that reports of the IPCC list and regulations use. */
export type WarmingPotentialSet = 'ar5-100' | 'ar6-100' | 'ar4-100' | 'ar5-20';

export const WARMING_POTENTIAL_SETS = members<WarmingPotentialSet>()(['ar5-100', 'ar6-100', 'ar4-100', 'ar5-20']);

/** What a tonne of methane and one of nitrous oxide warm in tonnes of CO₂: of a listed set, or typed. */
export type WarmingPotentials = { set: WarmingPotentialSet } | { ch4: number; n2o: number };

/** The settings of a step that adds up the emissions of each cargo. */
export interface EmissionSettings {
  /** The energy delivered by gross calorific value, and the mass, which only methane by mass needs. */
  delivered: { energy: ColumnId; mass?: ColumnId };
  /** The energy loaded: figures for each unit that left the plant need it. */
  loaded?: ColumnId;
  sources: EmissionSource[];
  /** The stages through which a figure for each unit that left an earlier one is carried. */
  shrinkage?: { transmission?: ShrinkageFactor; liquefaction?: ShrinkageFactor };
  /** Needed for a fuel. */
  factors?: EmissionTableId;
  /** Needed for a fuel, methane and nitrous oxide. */
  potentials?: WarmingPotentials;
}

/**
 * What the step may calculate for each cargo. In tonnes of CO₂ equivalent: each stage, each voyage,
 * the ship and everything; for each MMBtu delivered: before loading, the ship and everything. The
 * gases of the ship and the methane of everything, by mass; methane for each MMBtu and as a share of
 * the LNG delivered; and the share of it all that rests on secondary data.
 */
export type EmissionOutput =
  | 'total_co2e'
  | 'total_intensity'
  | 'before_loading_co2e'
  | 'before_loading_intensity'
  | 'shipping_co2e'
  | 'shipping_intensity'
  | 'production_co2e'
  | 'transmission_co2e'
  | 'liquefaction_co2e'
  | 'ballast_co2e'
  | 'laden_co2e'
  | 'shipping_co2'
  | 'shipping_ch4'
  | 'shipping_n2o'
  | 'total_ch4'
  | 'ch4_intensity'
  | 'ch4_share'
  | 'secondary_share';

/** Everything the step may calculate, in the order a form lists it. */
export const EMISSION_OUTPUTS = members<EmissionOutput>()([
  'total_co2e',
  'total_intensity',
  'before_loading_co2e',
  'before_loading_intensity',
  'shipping_co2e',
  'shipping_intensity',
  'production_co2e',
  'transmission_co2e',
  'liquefaction_co2e',
  'ballast_co2e',
  'laden_co2e',
  'shipping_co2',
  'shipping_ch4',
  'shipping_n2o',
  'total_ch4',
  'ch4_intensity',
  'ch4_share',
  'secondary_share',
]);

/** What the sources of a cargo add up to: a gas, or the CO₂ equivalent of all of them. */
export type EmissionSum = 'co2' | 'ch4' | 'n2o' | 'co2e';

/**
 * Whether a source is a part of a sum: a fuel gives every gas; a gas is itself and its CO₂ equivalent;
 * a CO₂ equivalent does not say which gases it holds; and the methane that one holds is counted there.
 */
export const emissionGives = (x: EmissionSource, of: EmissionSum): boolean =>
  'fuel' in x || x.gas === of || of === (x.gas === 'ch4_of_co2e' ? 'ch4' : 'co2e');

/** Whether sources say how much methane there was: one gives some, and every CO₂ equivalent how much it holds. */
export function emissionsStateMethane(sources: readonly EmissionSource[]): boolean {
  const held = (place: EmissionPlace) =>
    sources.some((x) => 'gas' in x && x.gas === 'ch4_of_co2e' && x.place === place);
  return (
    sources.some((x) => emissionGives(x, 'ch4')) &&
    sources.every((x) => !('gas' in x) || x.gas !== 'co2e' || held(x.place))
  );
}

/**
 * Whether a step of these settings calculates a value: a stage needs a source of its own, a voyage
 * figures that are not of both voyages together, and a gas a source that gives it, with no CO₂
 * equivalent that leaves open how much of it is that gas.
 */
export function emissionCalculates(output: EmissionOutput, s: EmissionSettings): boolean {
  const at = (...places: EmissionPlace[]) => s.sources.some((x) => places.includes(x.place));
  const ship = (place: EmissionPlace) => emissionStage(place) === 'shipping';
  const shipping = s.sources.filter((x) => ship(x.place));
  const apart = (gas: 'co2' | 'n2o') =>
    shipping.some((x) => emissionGives(x, gas)) && !shipping.some((x) => 'gas' in x && x.gas === 'co2e');
  switch (output) {
    case 'total_co2e':
    case 'total_intensity':
    case 'secondary_share':
      return true;
    case 'before_loading_co2e':
    case 'before_loading_intensity':
      return s.sources.some((x) => !ship(x.place));
    case 'shipping_co2e':
    case 'shipping_intensity':
      return shipping.length > 0;
    case 'production_co2e':
      return at('production');
    case 'transmission_co2e':
      return at('transmission');
    case 'liquefaction_co2e':
      return at('liquefaction');
    case 'ballast_co2e':
      return at('ballast') && !at('voyage');
    case 'laden_co2e':
      return at('laden') && !at('voyage');
    case 'shipping_co2':
      return apart('co2');
    case 'shipping_n2o':
      return apart('n2o');
    case 'shipping_ch4':
      return emissionsStateMethane(shipping);
    case 'total_ch4':
    case 'ch4_intensity':
      return emissionsStateMethane(s.sources);
    case 'ch4_share':
      return s.delivered.mass !== undefined && emissionsStateMethane(s.sources);
  }
}

/** The unit of a calculated value. */
export function emissionOutputUnit(output: EmissionOutput): string {
  switch (output) {
    case 'total_intensity':
    case 'before_loading_intensity':
    case 'shipping_intensity':
      return 'kgCO2e/MMBtu';
    case 'shipping_co2':
    case 'shipping_ch4':
    case 'shipping_n2o':
    case 'total_ch4':
      return 't';
    case 'ch4_intensity':
      return 'kg/MMBtu';
    case 'ch4_share':
    case 'secondary_share':
      return '%';
    default:
      return 'tCO2e';
  }
}

/** Why a cargo lacks a value its settings call for: a cell it needs is empty, or holds what cannot be. */
export type EmissionGapReason = 'missing' | 'impossible';

/** What keeps a cargo from a value: the reason, and the name of the column at fault with what cannot be its value there. */
export interface CargoGap {
  reason: EmissionGapReason;
  column: string;
  value?: number;
}

/** The cargoes that lack a value for one reason, and the first of them in row order. */
export interface EmissionGap {
  reason: EmissionGapReason;
  rows: number;
  /** The row, the name of the column at fault, and for what cannot be its value there, in the column's unit. */
  first: { row: RowId; column: string; value?: number };
}

/** What the step makes of the rows it reads (protocol 0.55, SAD decision D-57). */
export interface EmissionSummary {
  /** The rows read, and those with every value the settings call for. */
  rows: number;
  calculated: number;
  /** The other rows, by the first reason found in each, in the order of EmissionGapReason. */
  gaps: EmissionGap[];
  /**
   * Over the cargoes with every value: t of CO₂ equivalent, MMBtu delivered, the one for each of the
   * other in kg, and the share of it that rests on secondary data, %. Null when there are none.
   */
  total: { co2e: number | null; energy: number | null; intensity: number | null; secondary: number | null } | null;
  /** Of those cargoes the one with the least and the one with the most for each MMBtu delivered, kg of CO₂ equivalent. */
  lowest: { row: RowId; intensity: number } | null;
  highest: { row: RowId; intensity: number } | null;
  /** The empty cells that were read as none. */
  blanks: number;
  /** The cargoes that delivered more energy than was loaded, and the first of them, in MMBtu. */
  gained: { rows: number; first: { row: RowId; loaded: number; delivered: number } } | null;
}

/** A fuel as listEmissionFactors gives it (protocol 0.55). */
export interface MarineFuelInfo {
  id: MarineFuel;
  /** Such as heavy fuel oil. */
  name: string;
  /** Its grades, or what the engines are. */
  about: string;
  /** Whether a share of it leaves unburned, as of LNG. */
  slips: boolean;
}

/** Tonnes of each gas from a tonne of fuel that burned, and the share that did not, % by mass. */
export interface FuelFactors {
  co2: number;
  ch4: number;
  n2o: number;
  slip: number;
}

export interface EmissionTableInfo {
  id: EmissionTableId;
  name: string;
  note: string;
  source: string;
  factors: Record<MarineFuel, FuelFactors>;
}

export interface WarmingPotentialInfo {
  id: WarmingPotentialSet;
  name: string;
  note: string;
  source: string;
  ch4: number;
  n2o: number;
}

/** The factors and potentials a step may name, and where they come from (listEmissionFactors, protocol 0.55). */
export interface EmissionFactorList {
  /** The release of the data, and the SHA-256 of its file. */
  version: string;
  sha256: string;
  /** What the data are, and where they come from. */
  basis: string;
  sources: string[];
  fuels: MarineFuelInfo[];
  tables: EmissionTableInfo[];
  potentials: WarmingPotentialInfo[];
}
