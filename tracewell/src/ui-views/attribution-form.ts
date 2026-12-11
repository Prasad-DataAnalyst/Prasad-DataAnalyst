/**
 * The Methane › Attribution settings… form (FR-MET-03, SAD decision D-38): the fields as the
 * dialog holds them, what a project without settings starts from, and the settings the fields
 * make. The engines check the settings and say what is wrong.
 */
import type { AttributionSettings } from '@tw/model';

/** The dialog's fields, as text. */
export interface AttributionFields {
  radius: string;
  near: string;
  windTolerance: string;
}

/** The radius in metres at first: an aircraft's or a satellite's plume lies this near its source. */
export const DEFAULT_RADIUS = 200;
/** The near distance in metres at first: how far a plume's position may be from its source. */
export const DEFAULT_NEAR = 50;
/** The wind tolerance in degrees either side at first. */
export const DEFAULT_WIND_TOLERANCE = 45;

/** The fields of a project's settings, or of the usual ones for a project without settings. */
export function attributionFields(current: AttributionSettings | null): AttributionFields {
  const s = current ?? { radius: DEFAULT_RADIUS, near: DEFAULT_NEAR, windTolerance: DEFAULT_WIND_TOLERANCE };
  return { radius: String(s.radius), near: String(s.near), windTolerance: String(s.windTolerance) };
}

/**
 * A number as typed. What is not a finite number is sent as it was typed, so that the engine says
 * what is wrong with it: a number that is not finite cannot be sent to the desktop engine at all.
 */
function typedNumber(text: string): number {
  const n = Number(text.trim());
  return text.trim() !== '' && Number.isFinite(n) ? n : (text.trim() as unknown as number);
}

/** The settings the fields state, sent as they are for the engine to check. */
export function attributionFromFields(f: AttributionFields): AttributionSettings {
  return { radius: typedNumber(f.radius), near: typedNumber(f.near), windTolerance: typedNumber(f.windTolerance) };
}

/** Whether two settings are the same; none and some never are. */
export function sameAttribution(a: AttributionSettings, b: AttributionSettings | null): boolean {
  return b !== null && a.radius === b.radius && a.near === b.near && a.windTolerance === b.windTolerance;
}
