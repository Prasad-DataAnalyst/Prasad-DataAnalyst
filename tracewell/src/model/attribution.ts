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
import { tx, type Msg } from './errors';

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
