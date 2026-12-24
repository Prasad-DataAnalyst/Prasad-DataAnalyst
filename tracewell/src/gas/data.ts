/**
 * The component data of ISO 6976:2016 (SAD decision D-53): for each component of a gas its molar
 * mass, its hydrogen atoms, its summation factor at each metering temperature and its ideal gross
 * molar calorific value at each combustion temperature, with the constants the method needs. The
 * file is kept byte for byte and never edited once released: its version and SHA-256 are recorded
 * with each step, and a change is a new version. The native engine reads the same file (gas.rs).
 */
import { sha256Hex } from '@tw/io';
import {
  COMBUSTION_TEMPERATURES,
  METERING_TEMPERATURES,
  type GasComponentInfo,
  type GasComponentList,
} from '@tw/model';
import dataText from './components-2026.1.json?raw';

/** One component's data; the lists follow the file's metering and combustion temperatures. */
export interface GasComponent extends GasComponentInfo {
  /** kg/kmol. */
  molarMass: number;
  hydrogenAtoms: number;
  summationFactors: readonly number[];
  /** Ideal, by mole, kJ/mol. */
  grossCalorificValues: readonly number[];
}

export interface GasData {
  format: string;
  version: string;
  standard: string;
  basis: string;
  sources: readonly string[];
  /** The molar gas constant, J/(mol·K). */
  gasConstant: number;
  /** The reference pressure of combustion and metering, kPa. */
  pressure: number;
  combustionTemperatures: readonly number[];
  meteringTemperatures: readonly number[];
  /** The molar enthalpy of vaporisation of water at each combustion temperature, kJ/mol. */
  waterVaporisation: readonly number[];
  /** Dry air of the standard's composition: kg/kmol, and its compression factor at each metering temperature. */
  air: { molarMass: number; compressionFactors: readonly number[] };
  /** In the order the method adds them. */
  components: readonly GasComponent[];
}

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    for (const child of Object.values(v)) deepFreeze(child);
    Object.freeze(v);
  }
  return v;
}

const sorted = (ts: readonly number[]) => [...ts].sort((a, b) => a - b).join(' ');

/** Reads the component data; throws when a list does not have a value for every temperature. */
export function loadGasData(text: string): GasData {
  const data = JSON.parse(text) as GasData;
  const invalid = (what: string) => new Error(`The gas component data is not valid: ${what}.`);
  if (data.format !== 'tracewell-gas-components') throw invalid('it has another format');
  const { combustionTemperatures: burned, meteringTemperatures: metered } = data;
  if (sorted(burned) !== sorted(COMBUSTION_TEMPERATURES)) throw invalid('its combustion temperatures are others');
  if (sorted(metered) !== sorted(METERING_TEMPERATURES)) throw invalid('its metering temperatures are others');
  const each = (values: readonly number[], n: number) => values.length === n && values.every(Number.isFinite);
  if (!each(data.waterVaporisation, burned.length)) throw invalid('the vaporisation of water');
  if (!each(data.air.compressionFactors, metered.length)) throw invalid('the compression factors of air');
  const ids = new Set<string>();
  for (const c of data.components) {
    if (ids.has(c.id)) throw invalid(`it lists ${c.id} twice`);
    ids.add(c.id);
    if (!(c.molarMass > 0) || !(Number.isInteger(c.hydrogenAtoms) && c.hydrogenAtoms >= 0)) throw invalid(c.id);
    if (!each(c.summationFactors, metered.length)) throw invalid(`the summation factors of ${c.id}`);
    if (!each(c.grossCalorificValues, burned.length)) throw invalid(`the calorific values of ${c.id}`);
  }
  return deepFreeze(data);
}

/** Exact text of components-2026.1.json. */
export const GAS_DATA_JSON: string = dataText;

export const GAS_DATA: GasData = loadGasData(dataText);

/** The release of the data and the SHA-256 of its file, as a step's entry records them. */
export const GAS_DATA_RELEASE: Readonly<{ version: string; sha256: string }> = Object.freeze({
  version: GAS_DATA.version,
  sha256: sha256Hex(dataText),
});

/** The components a step may name, as listGasComponents gives them. */
export function listGasComponents(): GasComponentList {
  return {
    ...GAS_DATA_RELEASE,
    standard: GAS_DATA.standard,
    basis: GAS_DATA.basis,
    sources: [...GAS_DATA.sources],
    components: GAS_DATA.components.map(({ id, name, formula, aliases }) => ({
      id,
      name,
      formula,
      aliases: [...aliases],
    })),
  };
}
