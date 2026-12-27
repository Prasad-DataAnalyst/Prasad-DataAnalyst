/**
 * The density data of LNG (SAD decision D-54): the molar volumes of its components as saturated
 * liquids and the correction factors k1 and k2 of the revised Klosek-McKinley method, as ISO
 * 6578:2017 has them, with the limits of the method and the usual ratios of the components' shares
 * in the vapour above the liquid. The file is kept byte for byte and never edited once released:
 * its version and SHA-256 are recorded with each step, and a change is a new version. The native
 * engine reads the same file (lng.rs).
 */
import { sha256Hex } from '@tw/io';
import { deepFreeze, GAS_DATA } from './data';
import dataText from './lng-density-2026.1.json?raw';

export interface LngData {
  format: string;
  version: string;
  standard: string;
  method: string;
  basis: string;
  sources: readonly string[];
  /** Shares in mol%, the temperature in K, the molar mass in kg/kmol. */
  limits: {
    temperature: { from: number; below: number };
    methaneAbove: number;
    butanesBelow: number;
    pentanesBelow: number;
    nitrogenBelow: number;
    molarMass: { from: number; to: number };
  };
  /** The temperatures of the molar volumes, K, ascending. */
  temperatures: readonly number[];
  /** Molar volumes as saturated liquids at each temperature, L/mol, in the order the method adds them. */
  molarVolumes: readonly { id: string; volumes: readonly number[] }[];
  /** Components without a molar volume of their own, and the one whose volume they take. */
  standIns: readonly { id: string; for: string }[];
  /** The temperatures, K, and the molar masses, kg/kmol, of the correction factors, ascending. */
  correctionTemperatures: readonly number[];
  correctionMolarMasses: readonly number[];
  /** 10³ × the correction factors, L/mol: a row for each temperature. */
  k1: readonly (readonly number[])[];
  k2: readonly (readonly number[])[];
  /** The mole fraction of nitrogen at which k2 takes the place of k1. */
  nitrogenAtK2: number;
  /** The share of a component in the vapour above the liquid over its share in the liquid; 0 where none is given. */
  vapourRatios: readonly { id: string; ratio: number }[];
}

/** Reads the density data; throws when a list does not have a value for every place of its table. */
export function loadLngData(text: string): LngData {
  const data = JSON.parse(text) as LngData;
  const invalid = (what: string) => new Error(`The LNG density data is not valid: ${what}.`);
  if (data.format !== 'tracewell-lng-density') throw invalid('it has another format');
  const ascending = (values: readonly number[]) =>
    values.length > 1 && values.every((v, i) => i === 0 || v > (values[i - 1] as number));
  const { temperatures, correctionTemperatures, correctionMolarMasses } = data;
  if (![temperatures, correctionTemperatures, correctionMolarMasses].every(ascending)) {
    throw invalid('the places of a table are not in ascending order');
  }
  const each = (values: readonly number[], n: number) => values.length === n && values.every(Number.isFinite);
  const known = (id: string) => GAS_DATA.components.some((c) => c.id === id);
  const own = new Set<string>();
  for (const { id, volumes } of data.molarVolumes) {
    if (!known(id) || own.has(id)) throw invalid(`the component ${id}`);
    own.add(id);
    if (!each(volumes, temperatures.length) || !ascending(volumes)) throw invalid(`the molar volumes of ${id}`);
  }
  for (const s of data.standIns) {
    if (!known(s.id) || own.has(s.id) || !own.has(s.for)) throw invalid(`the component ${s.id}`);
  }
  if (!data.vapourRatios.every((v) => own.has(v.id) && v.ratio > 0)) throw invalid('the ratios of the vapour');
  for (const table of [data.k1, data.k2]) {
    if (table.length !== correctionTemperatures.length || !table.every((r) => each(r, correctionMolarMasses.length))) {
      throw invalid('the correction factors');
    }
  }
  const { temperature: t, molarMass: m } = data.limits;
  const spans = (values: readonly number[], from: number, to: number) =>
    (values[0] as number) <= from && (values.at(-1) as number) >= to;
  if (
    !spans(temperatures, t.from, t.below) ||
    !spans(correctionTemperatures, t.from, t.below) ||
    !spans(correctionMolarMasses, m.from, m.to)
  ) {
    throw invalid('its limits reach past its tables');
  }
  return deepFreeze(data);
}

/** Exact text of lng-density-2026.1.json. */
export const LNG_DATA_JSON: string = dataText;

export const LNG_DATA: LngData = loadLngData(dataText);

/** The release of the data and the SHA-256 of its file, as a step's entry records them. */
export const LNG_DATA_RELEASE: Readonly<{ version: string; sha256: string }> = Object.freeze({
  version: LNG_DATA.version,
  sha256: sha256Hex(dataText),
});
