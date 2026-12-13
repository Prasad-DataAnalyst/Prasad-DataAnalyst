/**
 * How measurements are attributed to the equipment that emitted them (R1, FR-MET-03, SAD decision
 * D-38). A measurement that names no site, such as a plume an aircraft or a satellite detected, is
 * placed by its position: the sites, assets and sources that locations datasets place within a
 * distance of it are its candidates, those the wind could not have carried it from are ruled out,
 * and it is attributed only when the candidates left belong to one site. Candidates at two or more
 * sites make it ambiguous, which is flagged and never resolved by guessing. A project holds one set
 * of settings, set and changed by `set_attribution` decisions. The native engine (attribution.rs)
 * checks them with the same rules and the same messages.
 */
import { tx, type EngineText, type Msg } from './errors';
import type { DatasetId, RowId } from './ids';

export interface AttributionSettings {
  /** The farthest, in metres, a site, asset or source may be from a measurement to be a candidate for it. */
  radius: number;
  /**
   * Within this distance, in metres, a candidate counts whatever the wind: how far a measurement's
   * position may be from its source.
   */
  near: number;
  /**
   * How far, in degrees either side of the direction the wind blew from, a candidate beyond the
   * near distance may lie: the source of a plume is upwind of where it was measured.
   */
  windTolerance: number;
}

/** The longest radius, in metres: a satellite's plume can be kilometres from its source. */
export const MAX_ATTRIBUTION_RADIUS = 50_000;
/** The widest wind tolerance, in degrees either side: beyond it a candidate would be crosswind. */
export const MAX_WIND_TOLERANCE = 90;

const KEYS = ['radius', 'near', 'windTolerance'];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Why a value is not an attribution's settings, or null when it is. */
export function attributionProblem(v: unknown): Msg | null {
  if (!isRecord(v)) return tx`the settings are not an object`;
  const missing = KEYS.filter((k) => !(k in v));
  if (missing.length > 0) return tx`the settings have no ${missing.join(', ')}`;
  const extra = Object.keys(v)
    .filter((k) => !KEYS.includes(k))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (extra.length > 0) return tx`the settings have the unknown member ${extra.join(', ')}`;
  const radius = v['radius'];
  if (!isNumber(radius) || radius <= 0 || radius > MAX_ATTRIBUTION_RADIUS) {
    return tx`the radius is not a distance in metres greater than 0 and at most ${MAX_ATTRIBUTION_RADIUS}`;
  }
  const near = v['near'];
  if (!isNumber(near) || near < 0 || near > MAX_ATTRIBUTION_RADIUS) {
    return tx`the near distance is not a distance in metres from 0 to ${MAX_ATTRIBUTION_RADIUS}`;
  }
  if (near > radius) return tx`the near distance is greater than the radius`;
  const tolerance = v['windTolerance'];
  if (!isNumber(tolerance) || tolerance <= 0 || tolerance > MAX_WIND_TOLERANCE) {
    return tx`the wind tolerance is not an angle in degrees greater than 0 and at most ${MAX_WIND_TOLERANCE}`;
  }
  return null;
}

/** Valid settings as a project records them, their members in their order. */
export function recordedAttribution(s: AttributionSettings): AttributionSettings {
  return { radius: s.radius, near: s.near, windTolerance: s.windTolerance };
}

/** The most measurement rows an attribution lists; it counts them all. */
export const MAX_ATTRIBUTED_ROWS = 10_000;
/** The most candidates a measurement row lists, the nearest first; it counts them all. */
export const MAX_ROW_CANDIDATES = 10;

/**
 * What became of a measurement that names no site: attributed to one site (and to an asset or a
 * source of it when every candidate that counts shares them), ambiguous between two or more sites,
 * unattributed when no candidate counts, or not placed when the row has no position.
 */
export type AttributionStatus = 'attributed' | 'ambiguous' | 'unattributed' | 'not-placed';

/**
 * Why a candidate counts or not: within the near distance; upwind, within the wind tolerance of the
 * direction the wind blew from; the measurement gives no wind, so every candidate within the radius
 * counts; or not upwind, so it is ruled out.
 */
export type CandidateWind = 'near' | 'upwind' | 'no-wind' | 'not-upwind';

/** A site, asset or source within the radius of a measurement (protocol 0.33). */
export interface AttributionCandidate {
  site: string;
  /** The asset the locations row names, or null. */
  asset: string | null;
  /** The source the locations row names, or null: a candidate is a source, an asset or a site. */
  source: string | null;
  /** The locations row whose geometry is nearest, of those that place it. */
  datasetId: DatasetId;
  rowId: RowId;
  /** Metres from the measurement's point to the nearest point of the row's geometry; 0 inside an area. */
  distance: number;
  /** Degrees clockwise from true north, from the measurement's point to that nearest point; null at 0 m. */
  bearing: number | null;
  /** Degrees, 0 to 180, between the bearing and the direction the wind blew from; null without both. */
  offWind: number | null;
  wind: CandidateWind;
  counted: boolean;
  /** The nearest point, as WGS 84 longitude and latitude. */
  to: [number, number];
}

/** A measurement row that names no site, and what became of it (protocol 0.33). */
export interface AttributedRow {
  datasetId: DatasetId;
  rowId: RowId;
  status: AttributionStatus;
  /** The site it is attributed to; null unless attributed. */
  site: string | null;
  /** The asset and the source every counted candidate shares, or null. */
  asset: string | null;
  source: string | null;
  /** The direction the wind blew from, in degrees, as the row gives it; null for none or one out of range. */
  windFrom: number | null;
  /** The measurement's point, as WGS 84 longitude and latitude; null when the row is not placed. */
  at: [number, number] | null;
  /** The nearest MAX_ROW_CANDIDATES candidates, by distance, then site, asset and source. */
  candidates: AttributionCandidate[];
  /** The candidates within the radius, and how many of them count. */
  candidateCount: number;
  countedCount: number;
}

/** What an attribution read from one dataset with a locations or a measurements role (protocol 0.33). */
export interface AttributionDataset {
  datasetId: DatasetId;
  name: string;
  kind: 'locations' | 'measurements';
  /** The rows of its working stage. */
  rows: number;
  /** Locations: the rows that place a site, an asset or a source. */
  places: number;
  /** Locations: the rows that name no site. */
  noName: number;
  /** Locations: rows that name a site but have no position. Measurements: rows that name no site and have none. */
  noPosition: number;
  /** Measurements: the rows that name a site, which are not attributed. */
  named: number;
  /** Measurements: the rows that name no site, by what became of them. */
  attributed: number;
  ambiguous: number;
  unattributed: number;
  /** Measurements: rows that name no site whose wind direction is not a number from 0 to 360, read as none. */
  invalidWind: number;
  /** Why it was not read, or why its rows have no position, with its template for the interface to translate. */
  problem: string | null;
  problemText?: EngineText;
}

/** The project's measurements that name no site, attributed by position and wind (FR-MET-03; decision D-38). Protocol 0.33. */
export interface Attribution {
  settings: AttributionSettings;
  /** The distinct sites, assets and sources the locations datasets place. */
  places: number;
  /** The datasets with a locations or measurements role, in the project's order. */
  datasets: AttributionDataset[];
  /** Over every measurement row that names no site. */
  counts: { rows: number; attributed: number; ambiguous: number; unattributed: number; notPlaced: number };
  /** The first MAX_ATTRIBUTED_ROWS of those rows, by dataset in the project's order, then in row order. */
  rows: AttributedRow[];
  truncated: boolean;
}
