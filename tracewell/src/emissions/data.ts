/**
 * What a tonne of ships' fuel gives off and how much LNG leaves an engine unburned, as regulations
 * state them, and the global warming potentials that make one figure of the gases (SAD decision
 * D-57). The file is kept byte for byte and never edited once released: its version and SHA-256 are
 * recorded with each step, and a change is a new version. The native engine reads the same file
 * (emission_data.rs).
 */
import { sha256Hex } from '@tw/io';
import {
  EMISSION_TABLES,
  MARINE_FUELS,
  WARMING_POTENTIAL_SETS,
  type EmissionTableId,
  type EmissionTableInfo,
  type MarineFuel,
  type MarineFuelInfo,
  type WarmingPotentialInfo,
  type WarmingPotentialSet,
} from '@tw/model';
import dataText from './factors-2027.1.json?raw';

export interface EmissionFactorData {
  format: string;
  version: string;
  basis: string;
  sources: readonly string[];
  /** In the order a form lists them. */
  fuels: readonly MarineFuelInfo[];
  tables: readonly EmissionTableInfo[];
  potentials: readonly WarmingPotentialInfo[];
}

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    for (const child of Object.values(v)) deepFreeze(child);
    Object.freeze(v);
  }
  return v;
}

/** Reads the emission factors; throws when a table lacks a fuel, or a value is one that cannot be. */
export function loadEmissionFactors(text: string): EmissionFactorData {
  const data = JSON.parse(text) as EmissionFactorData;
  const invalid = (what: string) => new Error(`The emission factors are not valid: ${what}.`);
  if (data.format !== 'tracewell-emission-factors') throw invalid('they have another format');
  const same = (listed: readonly { id: string }[], ids: readonly string[]) =>
    listed.map((x) => x.id).join(' ') === ids.join(' ');
  if (!same(data.fuels, MARINE_FUELS)) throw invalid('the fuels are others');
  if (!same(data.tables, EMISSION_TABLES)) throw invalid('the tables are others');
  if (!same(data.potentials, WARMING_POTENTIAL_SETS)) throw invalid('the warming potentials are others');
  const amount = (x: number) => Number.isFinite(x) && x >= 0;
  for (const { id, factors } of data.tables) {
    if (Object.keys(factors).join(' ') !== MARINE_FUELS.join(' ')) throw invalid(`the fuels of ${id}`);
    for (const { id: fuel, slips } of data.fuels) {
      const { co2, ch4, n2o, slip } = factors[fuel];
      if (![co2, ch4, n2o, slip].every(amount) || slip > 100 || (slip > 0 && !slips)) {
        throw invalid(`${fuel} in ${id}`);
      }
    }
  }
  for (const { id, ch4, n2o } of data.potentials) if (!(amount(ch4) && amount(n2o))) throw invalid(id);
  return deepFreeze(data);
}

/** Exact text of factors-2027.1.json. */
export const EMISSION_FACTORS_JSON: string = dataText;

export const EMISSION_FACTORS: EmissionFactorData = loadEmissionFactors(dataText);

/** The release of the data and the SHA-256 of its file, as a step's entry records them. */
export const EMISSION_FACTORS_RELEASE: Readonly<{ version: string; sha256: string }> = Object.freeze({
  version: EMISSION_FACTORS.version,
  sha256: sha256Hex(dataText),
});

const found = <T extends { id: string }>(listed: readonly T[], id: string): T => {
  const one = listed.find((x) => x.id === id);
  if (one === undefined) throw new Error(`The emission factors do not list ${id}.`);
  return one;
};

export const marineFuel = (id: MarineFuel): MarineFuelInfo => found(EMISSION_FACTORS.fuels, id);
export const emissionTable = (id: EmissionTableId): EmissionTableInfo => found(EMISSION_FACTORS.tables, id);
export const potentialSet = (id: WarmingPotentialSet): WarmingPotentialInfo => found(EMISSION_FACTORS.potentials, id);
