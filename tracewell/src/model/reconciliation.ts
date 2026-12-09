/**
 * How a methane reconciliation is run (R1, FR-MET-04 to FR-MET-07, SAD decision D-36): the period
 * it covers, the uncertainty of an inventory rate whose row states none, and the Monte Carlo draws
 * that give every result its range. A project holds one set of settings, set and changed by
 * `set_reconciliation` decisions. The native engine (reconcile.rs) checks them with the same rules
 * and the same messages.
 */
import { tx, type Msg } from './errors';
import { isDateText } from './values';

export interface ReconciliationSettings {
  /** The first day of the period, as YYYY-MM-DD: the period starts at midnight UTC that day. */
  from: string;
  /** The last day of the period, included: the period ends at midnight UTC after it. */
  to: string;
  /**
   * The relative uncertainty of an inventory rate whose row states none, plus or minus percent at
   * 95% confidence.
   */
  inventoryUncertainty: number;
  /** How many Monte Carlo draws give the ranges. */
  iterations: number;
  /** The seed of the draws: the same settings and data give the same ranges, in either engine. */
  seed: number;
}

/** The longest period a reconciliation covers, in days: ten years. */
export const MAX_RECONCILIATION_DAYS = 3660;
export const MIN_ITERATIONS = 100;
export const MAX_ITERATIONS = 100_000;
/** The largest relative uncertainty a setting states, plus or minus percent. */
export const MAX_RECONCILIATION_UNCERTAINTY = 1000;
export const MAX_SEED = 4_294_967_295;

const KEYS = ['from', 'to', 'inventoryUncertainty', 'iterations', 'seed'];

/**
 * Days since 1970-01-01 of a proleptic Gregorian date (H. Hinnant's algorithm), as the native
 * engine's time.rs counts them; Date.UTC would read the years 0 to 99 as 1900 to 1999.
 */
function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.trunc((y >= 0 ? y : y - 399) / 400);
  const yoe = y - era * 400;
  const mp = (month + 9) % 12;
  const doy = Math.trunc((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.trunc(yoe / 4) - Math.trunc(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

/** Days since 1970-01-01 of a date's canonical text, or null when it names no day. */
export function dayNumber(text: unknown): number | null {
  if (typeof text !== 'string' || !isDateText(text)) return null;
  return daysFromCivil(Number(text.slice(0, 4)), Number(text.slice(5, 7)), Number(text.slice(8, 10)));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isWhole(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

/** Why a value is not a reconciliation's settings, or null when it is. */
export function reconciliationProblem(v: unknown): Msg | null {
  if (!isRecord(v)) return tx`the settings are not an object`;
  const missing = KEYS.filter((k) => !(k in v));
  if (missing.length > 0) return tx`the settings have no ${missing.join(', ')}`;
  const extra = Object.keys(v)
    .filter((k) => !KEYS.includes(k))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (extra.length > 0) return tx`the settings have the unknown member ${extra.join(', ')}`;
  const from = dayNumber(v['from']);
  if (from === null) return tx`the first day of the period is not a date as YYYY-MM-DD`;
  const to = dayNumber(v['to']);
  if (to === null) return tx`the last day of the period is not a date as YYYY-MM-DD`;
  if (to < from) return tx`the period ends before it starts`;
  if (to - from + 1 > MAX_RECONCILIATION_DAYS) {
    return tx`the period is longer than ${MAX_RECONCILIATION_DAYS} days`;
  }
  const u = v['inventoryUncertainty'];
  if (typeof u !== 'number' || !Number.isFinite(u) || u <= 0 || u > MAX_RECONCILIATION_UNCERTAINTY) {
    return tx`the inventory's uncertainty is not a number greater than 0 and at most ${MAX_RECONCILIATION_UNCERTAINTY}`;
  }
  if (!isWhole(v['iterations'], MIN_ITERATIONS, MAX_ITERATIONS)) {
    return tx`the number of draws is not a whole number from ${MIN_ITERATIONS} to ${MAX_ITERATIONS}`;
  }
  if (!isWhole(v['seed'], 0, MAX_SEED)) return tx`the seed is not a whole number from 0 to ${MAX_SEED}`;
  return null;
}

/** Valid settings as a project records them, their members in their order. */
export function recordedReconciliation(s: ReconciliationSettings): ReconciliationSettings {
  return {
    from: s.from,
    to: s.to,
    inventoryUncertainty: s.inventoryUncertainty,
    iterations: s.iterations,
    seed: s.seed,
  };
}

/** The hours in a reconciliation's period: whole days of 24 hours, UTC having no daylight saving. */
export function periodHours(s: Pick<ReconciliationSettings, 'from' | 'to'>): number {
  return ((dayNumber(s.to) ?? 0) - (dayNumber(s.from) ?? 0) + 1) * 24;
}
