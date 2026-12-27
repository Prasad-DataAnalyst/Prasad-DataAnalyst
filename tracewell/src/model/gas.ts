/**
 * Properties of a gas from its composition by ISO 6976:2016 (SAD decision D-53): the properties a
 * gas step may calculate, with the unit of each, the components a composition may name, and what
 * a step says of the rows it read. The data and the method are the gas module's (src/gas); the
 * native engine (gas.rs) follows the same rules.
 */
import type { RowId } from './ids';
import { members } from './literals';
import type { LngDataInfo } from './lng';

/**
 * What a gas step may calculate for each row: the total of its components, and by ISO 6976 the
 * molar mass, the compression factor, the calorific value by mole, by mass and by volume, the
 * density, the relative density and the Wobbe index. Gross values count the water formed as
 * condensed, net values as vapour.
 */
export type GasProperty =
  | 'total'
  | 'molar_mass'
  | 'compression_factor'
  | 'gross_molar'
  | 'net_molar'
  | 'gross_mass'
  | 'net_mass'
  | 'gross_volume'
  | 'net_volume'
  | 'density'
  | 'relative_density'
  | 'gross_wobbe'
  | 'net_wobbe';

/** Every property, in the order a form lists them. */
export const GAS_PROPERTIES = members<GasProperty>()([
  'gross_volume',
  'net_volume',
  'gross_mass',
  'net_mass',
  'gross_molar',
  'net_molar',
  'gross_wobbe',
  'net_wobbe',
  'density',
  'relative_density',
  'molar_mass',
  'compression_factor',
  'total',
]);

/** What component columns without a unit may be said to hold. */
export type GasShareUnit = '%' | 'fraction' | 'ppm';
export const GAS_SHARE_UNITS = members<GasShareUnit>()(['%', 'fraction', 'ppm']);

/** The most that a composition's total may be allowed to differ from 100 %, in mol%. */
export const MAX_GAS_TOLERANCE = 5;

/** The units of the values by volume at each metering temperature: at 60 °F those its contracts use. */
const BY_VOLUME: Readonly<Record<string, { calorific: string; density: string }>> = {
  '0': { calorific: 'MJ/Nm3', density: 'kg/Nm3' },
  '15': { calorific: 'MJ/Sm3', density: 'kg/Sm3' },
  '15.55': { calorific: 'Btu/scf', density: 'lb/scf' },
  '20': { calorific: 'MJ/m3_20C', density: 'kg/m3_20C' },
};

/**
 * The unit of a property's values, volumes metered at `metering` °C; null for one without a unit,
 * and for one by volume while the temperature is not chosen.
 */
export function gasPropertyUnit(property: GasProperty, metering: number | null): string | null {
  switch (property) {
    case 'total':
      return '%';
    case 'molar_mass':
      return 'kg/kmol';
    case 'gross_molar':
    case 'net_molar':
      return 'kJ/mol';
    case 'gross_mass':
    case 'net_mass':
      return 'MJ/kg';
    case 'gross_volume':
    case 'net_volume':
    case 'gross_wobbe':
    case 'net_wobbe':
      return BY_VOLUME[String(metering)]?.calorific ?? null;
    case 'density':
      return BY_VOLUME[String(metering)]?.density ?? null;
    case 'compression_factor':
    case 'relative_density':
      return null;
  }
}

/** What the fractions of a gas's components are of. */
export type FractionBasis = 'mole' | 'mass' | 'volume';

const MOLE_WORDS = new Set('mol mole moles molar mol% mole% %mol %mole mol/mol mole/mole molpct molfrac'.split(' '));
const MASS_WORDS = new Set(
  'mass mass% %mass masspct weight weight% %weight wt wt% %wt wtpct w% %w w/w %w/w wt/wt m/m g/g kg/kg mg/kg ppmw ppmm'.split(
    ' ',
  ),
);
const VOLUME_WORDS = new Set(
  'vol vol% %vol volpct volume volume% %volume v% %v v/v %v/v vol/vol l/l m3/m3 ppmv'.split(' '),
);

/**
 * What a text such as a header says a gas's fractions are of; null when it does not say. It is read
 * word by word, where letters, digits, % and / make a word, and a w, m or v alone counts after ppm
 * or %.
 */
export function statedBasis(text: string): FractionBasis | null {
  const words = text
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(/[^a-z0-9%/]/g, ' ')
    .split(' ')
    .filter((w) => w !== '');
  const after = (letters: string) =>
    words.some((w, i) => letters.includes(w) && (words[i - 1] === 'ppm' || words[i - 1] === '%'));
  if (words.some((w) => MOLE_WORDS.has(w))) return 'mole';
  if (words.some((w) => MASS_WORDS.has(w)) || after('wm')) return 'mass';
  if (words.some((w) => VOLUME_WORDS.has(w)) || after('v')) return 'volume';
  return null;
}

/** A component of a gas, as listGasComponents gives it (protocol 0.51). */
export interface GasComponentInfo {
  /** Such as n-butane. */
  id: string;
  /** Such as n-Butane. */
  name: string;
  /** Such as C4H10. */
  formula: string;
  /** Other names and short forms a header may use, such as nC4. */
  aliases: string[];
}

/** The components a gas step may name (listGasComponents, protocol 0.51, SAD decision D-53). */
export interface GasComponentList {
  /** The release of the component data, and the SHA-256 of its file. */
  version: string;
  sha256: string;
  /** The standard and its edition, such as ISO 6976:2016. */
  standard: string;
  /** What the data are and how far they were checked, and where they come from. */
  basis: string;
  sources: string[];
  components: GasComponentInfo[];
  /** The data of the density of LNG, which an LNG step may calculate (protocol 0.52, SAD decision D-54). */
  lng: LngDataInfo;
}

/** What a gas step makes of the rows it reads (protocol 0.51, SAD decision D-53). */
export interface GasSummary {
  /** The standard and its edition, and the release of the component data. */
  standard: string;
  dataVersion: string;
  /** The rows read, and those whose properties were calculated. */
  rows: number;
  calculated: number;
  /** The rows that get no properties: those with no component at all, those with a negative value, and those whose total is outside the tolerance. */
  empty: number;
  negative: number;
  outside: number;
  /** The first row, in row order, whose total is outside the tolerance, and that total in mol%. */
  firstOutside: { row: RowId; total: number } | null;
  /** The most that the total of a calculated row differs from 100 %, in mol%; null when none was calculated. */
  largest: number | null;
  /** The empty cells of calculated rows, each read as none of its component. */
  blanks: number;
  /** The calculated rows whose compression factor is 0.9 or less, where the method gives no value by volume. */
  compressed: number;
  /** The names of the columns whose headers state volume fractions, read as mole fractions. */
  byVolume: string[];
}
