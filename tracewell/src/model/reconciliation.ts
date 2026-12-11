/**
 * How a methane reconciliation is run (R1, FR-MET-04 to FR-MET-07, SAD decision D-36): the period
 * it covers, the uncertainty of an inventory rate whose row states none, and the Monte Carlo draws
 * that give every result its range. A project holds one set of settings, set and changed by
 * `set_reconciliation` decisions. The native engine (reconcile.rs) checks them with the same rules
 * and the same messages.
 */
import { tx, type EngineText, type Msg } from './errors';
import type { DatasetId, RowId } from './ids';
import type { MethaneRoleKind } from './methane';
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

/** The canonical text, YYYY-MM-DD, of a day counted as dayNumber counts it (time.rs date_text). */
export function dayText(days: number): string {
  const z = days + 719_468;
  const era = Math.trunc((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.trunc((doe - Math.trunc(doe / 1460) + Math.trunc(doe / 36_524) - Math.trunc(doe / 146_096)) / 365);
  const doy = doe - (365 * yoe + Math.trunc(yoe / 4) - Math.trunc(yoe / 100));
  const mp = Math.trunc((5 * doy + 2) / 153);
  const d = doy - Math.trunc((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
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

/** The most rates a reconciliation draws: its rows times its draws (decision D-36). */
export const MAX_DRAWS = 50_000_000;
/**
 * The highest rate a row may give, in kg/h: a thousand times any release yet measured, so a larger
 * one is a mistake in the data, and the sums of the draws stay finite.
 */
export const MAX_RATE = 1_000_000_000;

/** A result: its expected value and its 95% range, in kg/h, or a ratio for a ratio. */
export interface Estimate {
  value: number;
  low: number;
  high: number;
}

/**
 * What a reconciliation can say about a site: its inventory compared with site-level measurements,
 * an inventory not measured, measurements of a site the inventory lacks, or only detections that
 * are not site-level measurements (FR-MET-13).
 */
export type SiteStatus = 'compared' | 'not-measured' | 'not-in-inventory' | 'screening-only';

/** Whether the gap's 95% range includes zero, or lies above or below it. */
export type Agreement = 'agree' | 'higher' | 'lower';

/** The measured value under other assumptions (FR-MET-05). */
export interface Sensitivity {
  /** Non-detects at zero, in place of half the detection threshold. */
  nonDetectsAtZero: number;
  /** Non-detects at the detection threshold. */
  nonDetectsAtThreshold: number;
  /** Operating throughout the period, where operating data say otherwise; null without them. */
  operatingAllPeriod: number | null;
}

export interface ReconciliationSite {
  site: string;
  status: SiteStatus;
  inventory: Estimate | null;
  measured: Estimate | null;
  /** Measured minus inventory. */
  gap: Estimate | null;
  /** Measured divided by inventory, when the inventory is above zero. */
  ratio: Estimate | null;
  agreement: Agreement | null;
  /** The inventory's rows counted. */
  sources: number;
  /** The visits counted: each dataset's site-level measurements of the site on one UTC day. */
  visits: number;
  /** The site-level measurement rows counted, non-detects included. */
  measurements: number;
  nonDetects: number;
  /** The operating hours in the period, or null when no operating data name the site. */
  operatingHours: number | null;
  /** The share of the period the site operated, applied to its measurements: 1 when unknown. */
  operatingFraction: number;
  sensitivity: Sensitivity | null;
  /** Detections in the period from technologies that are not site-level measurements. */
  screening: number;
}

export interface ReconciliationTotals {
  /** The sites compared, which the totals add up. */
  sites: number;
  inventory: Estimate;
  measured: Estimate;
  gap: Estimate;
  ratio: Estimate | null;
  agreement: Agreement;
  sensitivity: Sensitivity;
}

/** Why rows were left out of a reconciliation. */
export type SkipReason =
  | 'no-site'
  | 'no-time'
  | 'outside-period'
  | 'no-rate'
  | 'rate-out-of-range'
  | 'no-threshold'
  | 'no-hours'
  | 'hours-out-of-range';

/** Rows counted with an assumption. */
export type RowNote = 'default-uncertainty' | 'invalid-uncertainty' | 'no-uncertainty';

/** What a reconciliation made of a dataset with a methane role, locations aside. */
export interface ReconciliationDataset {
  datasetId: DatasetId;
  name: string;
  kind: MethaneRoleKind;
  /** How its rows were used; 'unused' when its role no longer fits it. */
  use: 'inventory' | 'measurements' | 'screening' | 'operations' | 'unused';
  /** The rows of its working stage. */
  rows: number;
  counted: number;
  skipped: { reason: SkipReason; rows: number }[];
  notes: { note: RowNote; rows: number }[];
  /** Why it was not used, with its template for the interface to translate. */
  problem: string | null;
  problemText?: EngineText;
}

/** A methane reconciliation (FR-MET-04 to FR-MET-07; decision D-36). Protocol 0.29. */
export interface Reconciliation {
  settings: ReconciliationSettings;
  periodHours: number;
  /** The rates drawn: the rows counted times the number of draws. */
  draws: number;
  /** In UTF-16 code unit order of their names. */
  sites: ReconciliationSite[];
  /** Over the sites compared; null when none is. */
  totals: ReconciliationTotals | null;
  datasets: ReconciliationDataset[];
}

/** The most sources, visits or detections a site's rows list; the counts say how many there are. */
export const MAX_SITE_ITEMS = 1000;
/** The most row IDs a site's rows give for a group of rows: the first, in row order. */
export const MAX_SITE_ROW_IDS = 10;

/** An inventory row counted for a site. */
export interface SiteSource {
  datasetId: DatasetId;
  rowId: RowId;
  /** The source the row names, without the spaces around it; null when it names none. */
  source: string | null;
  /** In kg/h: a mass over the period is divided by its hours. */
  rate: number;
  /** Plus or minus percent at 95% confidence, as drawn. */
  uncertainty: number;
  /** Why the uncertainty is the settings' and not the row's: the row states none, or one it cannot be. */
  note: 'default-uncertainty' | 'invalid-uncertainty' | null;
}

/** A visit's rows that give one rate: a source's, or all of a whole-site technology's. */
export interface SiteVisitGroup {
  /**
   * The source a source-level technology's rows name; null for a whole-site technology's rows, and
   * for a row that names none, which is a group of its own.
   */
  source: string | null;
  /** In kg/h: the mean of its rows' rates, each non-detect at half its technology's threshold. */
  rate: number;
  rows: number;
  nonDetects: number;
  /** Its first rows, at most MAX_SITE_ROW_IDS. */
  rowIds: RowId[];
}

/** One dataset's site-level measurements of a site on one UTC day. */
export interface SiteVisit {
  datasetId: DatasetId;
  technology: string;
  /** YYYY-MM-DD. */
  day: string;
  /** In kg/h: the sum of its groups' rates. */
  rate: number;
  rows: number;
  nonDetects: number;
  /** In the order of their first rows. */
  groups: SiteVisitGroup[];
}

/** A detection by a technology that is not a site-level measurement (FR-MET-13). */
export interface SiteDetection {
  datasetId: DatasetId;
  technology: string;
  rowId: RowId;
  /** YYYY-MM-DD. */
  day: string;
  /** In kg/h. */
  rate: number;
}

/** One dataset's operating hours of a site in the period. */
export interface SiteOperations {
  datasetId: DatasetId;
  hours: number;
  rows: number;
  /** Its first rows, at most MAX_SITE_ROW_IDS. */
  rowIds: RowId[];
}

/** One dataset's rows of a site left out for one reason. */
export interface SiteSkipped {
  datasetId: DatasetId;
  reason: Exclude<SkipReason, 'no-site'>;
  rows: number;
  /** Its first rows, at most MAX_SITE_ROW_IDS. */
  rowIds: RowId[];
}

/**
 * The rows behind one site of a reconciliation (FR-MET-08; decision D-36), read by the same rules
 * and in the same order as the reconciliation reads them: what each dataset gave the site, and the
 * rows that name it but were left out, and why. Protocol 0.30.
 */
export interface ReconciliationSiteRows {
  site: string;
  /** The inventory rows counted, by dataset in the project's order and then by row: the first MAX_SITE_ITEMS. */
  sources: SiteSource[];
  sourceCount: number;
  /** By dataset in the project's order and then by day: the first MAX_SITE_ITEMS. */
  visits: SiteVisit[];
  visitCount: number;
  /** In the project's order of datasets, then of rows: the first MAX_SITE_ITEMS. */
  detections: SiteDetection[];
  detectionCount: number;
  /** By dataset in the project's order. */
  operations: SiteOperations[];
  /** By dataset in the project's order, then by reason in the order of a dataset's reasons. */
  skipped: SiteSkipped[];
}
