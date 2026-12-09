/**
 * The methane module's vocabulary (R1, SAD decision D-34). A measurement technology describes how
 * a methane measurement was made: its detection threshold, how uncertain one quantified rate is,
 * whether it measures continuously or in snapshots, whether it resolves sources or whole sites,
 * and whether it counts as a site-level measurement method (FR-MET-01, FR-MET-13). A project holds
 * a library of them: the built-in library's, as the project edits them, and any it adds. Every
 * stated value names its reference. The native engine (methane.rs) validates technologies with the
 * same rules and the same messages.
 */
import { tx, type Msg } from './errors';
import type { Sha256Hex } from './ids';

export type TechnologyPlatform = 'fixed' | 'aircraft' | 'drone' | 'vehicle' | 'satellite' | 'handheld';
/** Whether a technology measures all the time or at moments: a snapshot needs operating data to be annualised. */
export type TemporalCoverage = 'continuous' | 'snapshot';
/** What one measurement quantifies: an emission source (equipment) or a whole site. */
export type SpatialScale = 'source' | 'site';

/** A detection threshold's range across conditions, in kg/h of methane at 90% probability of detection. */
export interface DetectionThreshold {
  low: number;
  high: number;
}

export interface MethaneTechnology {
  /** Lowercase letters, digits and hyphens; measurements name their technology by it. */
  id: string;
  name: string;
  platform: TechnologyPlatform;
  temporalCoverage: TemporalCoverage;
  scale: SpatialScale;
  /** Null when not known: a non-detect by the technology then has no stated threshold. */
  detectionThreshold: DetectionThreshold | null;
  /** The relative uncertainty of one quantified rate, plus or minus percent at 95% confidence; null when not known. */
  quantificationUncertainty: number | null;
  /** Whether its measurements count as site-level measurements in a reconciliation (FR-MET-13). */
  siteLevel: boolean;
  /** Where the stated values come from: published tests, regulatory approvals, the provider's test reports. */
  references: string[];
  note: string;
}

/**
 * The technology library a project uses (protocol 0.25): the built-in library, by version and the
 * SHA-256 of its file, and the project's technologies, which start as the built-in ones and change
 * through `set_technology` decisions.
 */
export interface MethaneSummary {
  library: { version: string; sha256: Sha256Hex; technologies: MethaneTechnology[] };
  technologies: MethaneTechnology[];
}

export const TECHNOLOGY_PLATFORMS: readonly TechnologyPlatform[] = Object.freeze([
  'fixed',
  'aircraft',
  'drone',
  'vehicle',
  'satellite',
  'handheld',
]);
export const TEMPORAL_COVERAGES: readonly TemporalCoverage[] = Object.freeze(['continuous', 'snapshot']);
export const SPATIAL_SCALES: readonly SpatialScale[] = Object.freeze(['source', 'site']);

/** The longest technology name, in UTF-16 code units. */
export const MAX_TECHNOLOGY_NAME = 80;
export const MAX_TECHNOLOGY_REFERENCES = 8;
export const MAX_TECHNOLOGY_REFERENCE = 400;
export const MAX_TECHNOLOGY_NOTE = 1000;
/** The most technologies a project's library holds. */
export const MAX_TECHNOLOGIES = 100;
/** The highest detection threshold, kg/h, and the highest quantification uncertainty, percent. */
export const MAX_DETECTION_THRESHOLD = 1_000_000;
export const MAX_QUANTIFICATION_UNCERTAINTY = 1000;

/** 1 to 40 lowercase letters, digits and hyphens, starting and ending with a letter or a digit. */
export const TECHNOLOGY_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

const KEYS = [
  'id',
  'name',
  'platform',
  'temporalCoverage',
  'scale',
  'detectionThreshold',
  'quantificationUncertainty',
  'siteLevel',
  'references',
  'note',
];
const THRESHOLD_KEYS = ['low', 'high'];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function sortedByCodeUnits(names: string[]): string[] {
  return [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function keysProblem(v: Record<string, unknown>, keys: string[], what: 'technology' | 'threshold'): Msg | null {
  const missing = keys.filter((k) => !(k in v));
  if (missing.length > 0) {
    const names = missing.join(', ');
    return what === 'technology'
      ? tx`the technology has no ${names}`
      : tx`the detection threshold has no ${names}`;
  }
  const extra = sortedByCodeUnits(Object.keys(v).filter((k) => !keys.includes(k)));
  if (extra.length > 0) {
    const names = extra.join(', ');
    return what === 'technology'
      ? tx`the technology has the unknown member ${names}`
      : tx`the detection threshold has the unknown member ${names}`;
  }
  return null;
}

function isNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function thresholdProblem(v: unknown): Msg | null {
  if (v === null) return null;
  if (!isRecord(v)) return tx`the detection threshold is not a low and a high value`;
  const keys = keysProblem(v, THRESHOLD_KEYS, 'threshold');
  if (keys !== null) return keys;
  const low = v['low'];
  const high = v['high'];
  if (!isNumber(low) || !isNumber(high) || low <= 0 || high <= 0) {
    return tx`the detection threshold's low and high values are not numbers greater than 0`;
  }
  if (low > high) return tx`the detection threshold's low value is greater than its high value`;
  if (high > MAX_DETECTION_THRESHOLD) return tx`the detection threshold is greater than 1000000 kg/h`;
  return null;
}

function referencesProblem(v: unknown): Msg | null {
  if (!Array.isArray(v)) return tx`the references are not a list of text`;
  if (v.length > MAX_TECHNOLOGY_REFERENCES) return tx`there are more than ${MAX_TECHNOLOGY_REFERENCES} references`;
  for (const r of v) {
    if (typeof r !== 'string' || r.trim() === '') return tx`a reference is empty or not text`;
    if (r.trim().length > MAX_TECHNOLOGY_REFERENCE) {
      return tx`a reference is longer than ${MAX_TECHNOLOGY_REFERENCE} characters`;
    }
  }
  return null;
}

/** Why a value is not a measurement technology, or null when it is one. */
export function technologyProblem(v: unknown): Msg | null {
  if (!isRecord(v)) return tx`the technology is not an object`;
  const keys = keysProblem(v, KEYS, 'technology');
  if (keys !== null) return keys;
  const id = v['id'];
  if (typeof id !== 'string') return tx`the ID is not text`;
  if (!TECHNOLOGY_ID.test(id)) {
    return tx`the ID ${id} is not 1 to 40 lowercase letters, digits and hyphens that start and end with a letter or a digit`;
  }
  const name = v['name'];
  if (typeof name !== 'string' || name.trim() === '') return tx`the technology has no name`;
  if (name.trim().length > MAX_TECHNOLOGY_NAME) return tx`the name is longer than ${MAX_TECHNOLOGY_NAME} characters`;
  if (!TECHNOLOGY_PLATFORMS.includes(v['platform'] as TechnologyPlatform)) {
    return tx`the platform is not one of fixed, aircraft, drone, vehicle, satellite and handheld`;
  }
  if (!TEMPORAL_COVERAGES.includes(v['temporalCoverage'] as TemporalCoverage)) {
    return tx`the temporal coverage is not continuous or snapshot`;
  }
  if (!SPATIAL_SCALES.includes(v['scale'] as SpatialScale)) return tx`the scale is not source or site`;
  const threshold = thresholdProblem(v['detectionThreshold']);
  if (threshold !== null) return threshold;
  const u = v['quantificationUncertainty'];
  if (u !== null && (!isNumber(u) || u <= 0 || u > MAX_QUANTIFICATION_UNCERTAINTY)) {
    return tx`the quantification uncertainty is not a percentage greater than 0 and at most 1000`;
  }
  if (typeof v['siteLevel'] !== 'boolean') return tx`the site-level setting is not true or false`;
  const references = referencesProblem(v['references']);
  if (references !== null) return references;
  if ((v['detectionThreshold'] !== null || u !== null) && (v['references'] as unknown[]).length === 0) {
    return tx`the technology states a detection threshold or a quantification uncertainty but names no reference for it`;
  }
  const note = v['note'];
  if (typeof note !== 'string') return tx`the note is not text`;
  if (note.trim().length > MAX_TECHNOLOGY_NOTE) return tx`the note is longer than ${MAX_TECHNOLOGY_NOTE} characters`;
  return null;
}

/**
 * A valid technology as a project records it: its members in their order, its texts trimmed. The
 * log holds members sorted (section 9.4); a project keeps them in this order.
 */
export function recordedTechnology(t: MethaneTechnology): MethaneTechnology {
  return {
    id: t.id,
    name: t.name.trim(),
    platform: t.platform,
    temporalCoverage: t.temporalCoverage,
    scale: t.scale,
    detectionThreshold:
      t.detectionThreshold === null ? null : { low: t.detectionThreshold.low, high: t.detectionThreshold.high },
    quantificationUncertainty: t.quantificationUncertainty,
    siteLevel: t.siteLevel,
    references: t.references.map((r) => r.trim()),
    note: t.note.trim(),
  };
}

/**
 * The project's technologies with `next` in place of technology `id`, or without it when `next` is
 * null: a built-in technology keeps its place in the library's order, and one the project added
 * comes after the built-in ones, in the order it was first added.
 */
export function putTechnology(
  current: readonly MethaneTechnology[],
  library: readonly MethaneTechnology[],
  id: string,
  next: MethaneTechnology | null,
): MethaneTechnology[] {
  const at = current.findIndex((t) => t.id === id);
  if (next === null) return current.filter((t) => t.id !== id);
  if (at >= 0) return current.map((t, i) => (i === at ? next : t));
  const rank = library.findIndex((t) => t.id === id);
  if (rank < 0) return [...current, next];
  // A built-in technology goes back before the first one that comes after it in the library, or
  // before the first added one.
  const before = current.findIndex((t) => {
    const r = library.findIndex((l) => l.id === t.id);
    return r < 0 || r > rank;
  });
  return before < 0 ? [...current, next] : [...current.slice(0, before), next, ...current.slice(before)];
}
