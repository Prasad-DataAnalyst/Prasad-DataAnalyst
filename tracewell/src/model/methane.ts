/**
 * The methane module's vocabulary (R1, SAD decision D-34). A measurement technology describes how
 * a methane measurement was made: its detection threshold, how uncertain one quantified rate is,
 * whether it measures continuously or in snapshots, whether it resolves sources or whole sites,
 * and whether it counts as a site-level measurement method (FR-MET-01, FR-MET-13). A project holds
 * a library of them: the built-in library's, as the project edits them, and any it adds. Every
 * stated value names its reference. The native engine (methane.rs) validates technologies with the
 * same rules and the same messages.
 *
 * A dataset can also have a methane role (FR-MET-02, SAD decision D-35): an inventory of emission
 * sources, the locations of sites, assets and sources, or measurements from one technology, with
 * the columns that name each row's site, asset and source. The datasets with a role make up the
 * project's hierarchy of sites, assets and sources, in which conflicts between them are flagged.
 */
import { tx, type Msg } from './errors';
import type { ColumnId, DatasetId, RowId, Sha256Hex } from './ids';
import type { AttributionSettings } from './attribution';
import type { Investigation, ReconciliationSettings } from './reconciliation';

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
  /** How the reconciliation is run, as the last project.reconciliation entry set it; null until set (protocol 0.28). */
  reconciliation: ReconciliationSettings | null;
  /** The investigations recorded, one per site, in the order of the sites' UTF-16 code units (protocol 0.31). */
  investigations: Investigation[];
  /** How measurements are attributed to equipment, as the last project.attribution entry set it; null until set (protocol 0.32). */
  attribution: AttributionSettings | null;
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

type Keyed = 'technology' | 'threshold' | 'role' | 'signal' | 'condition';

function missingText(what: Keyed, names: string): Msg {
  switch (what) {
    case 'technology':
      return tx`the technology has no ${names}`;
    case 'threshold':
      return tx`the detection threshold has no ${names}`;
    case 'role':
      return tx`the role has no ${names}`;
    case 'signal':
      return tx`the run signal has no ${names}`;
    case 'condition':
      return tx`the run condition has no ${names}`;
  }
}

function unknownText(what: Keyed, names: string): Msg {
  switch (what) {
    case 'technology':
      return tx`the technology has the unknown member ${names}`;
    case 'threshold':
      return tx`the detection threshold has the unknown member ${names}`;
    case 'role':
      return tx`the role has the unknown member ${names}`;
    case 'signal':
      return tx`the run signal has the unknown member ${names}`;
    case 'condition':
      return tx`the run condition has the unknown member ${names}`;
  }
}

function keysProblem(v: Record<string, unknown>, keys: string[], what: Keyed): Msg | null {
  const missing = keys.filter((k) => !(k in v));
  if (missing.length > 0) return missingText(what, missing.join(', '));
  const extra = sortedByCodeUnits(Object.keys(v).filter((k) => !keys.includes(k)));
  return extra.length > 0 ? unknownText(what, extra.join(', ')) : null;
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

// ---------------------------------------------------------------------------------------------
// Dataset roles and the hierarchy of sites, assets and sources (FR-MET-02, SAD decision D-35)

/**
 * What a dataset is to a methane reconciliation: a source-level inventory, the locations of sites,
 * assets and sources, measurements (a campaign's results, a monitor's readings, satellite
 * detections), or operating data (the hours each site operated).
 */
export type MethaneRoleKind = 'inventory' | 'locations' | 'measurements' | 'operations';

export const METHANE_ROLE_KINDS: readonly MethaneRoleKind[] = Object.freeze([
  'inventory',
  'locations',
  'measurements',
  'operations',
]);

/**
 * When a reading of a run signal says its equipment runs (SAD decision D-50).
 *
 * - `states`, for a run status: its text, without the spaces around it, is one of `running`. One of
 *   `stopped` says it does not run, and any other state says neither. Letter case matters. A whole
 *   number is read as its digits, and a true or false value as `true` or `false`.
 * - A threshold, for a number such as a speed: the reading is above, at least, below or at most
 *   `value`, in the unit the column had when the role was given.
 *
 * A reading with no value says neither.
 */
export type RunCondition =
  { test: 'states'; running: string[]; stopped: string[] } | { test: RunThreshold; value: number; unit: string | null };

export type RunThreshold = 'above' | 'at-least' | 'below' | 'at-most';

export const RUN_THRESHOLDS: readonly RunThreshold[] = Object.freeze(['above', 'at-least', 'below', 'at-most']);

/** The most states a run condition names, and getColumnStates lists. */
export const MAX_RUN_STATES = 200;
/** The longest state, in UTF-16 code units: a longer text is no run status. */
export const MAX_STATE_LENGTH = 200;

/** Readings that say when a site's equipment ran (SAD decision D-50; protocol 0.48). */
export interface RunSignal {
  /** The readings: run statuses, or numbers such as a speed or a power. */
  column: ColumnId;
  /** The column that names the equipment each reading is of; null when the readings are of the site itself. */
  equipment: ColumnId | null;
  condition: RunCondition;
}

/** A column's different values as states, for choosing the ones that mean running (getColumnStates; protocol 0.48). */
export interface ColumnStates {
  /**
   * Each value's text, without the spaces around it, and its rows: the most rows first, then in
   * UTF-16 code unit order. At most MAX_RUN_STATES, and none longer than MAX_STATE_LENGTH.
   */
  states: { state: string; rows: number }[];
  /** How many different values the column holds, listed or not, counted up to 10,000. */
  count: number;
  /** The rows with no value. */
  empty: number;
}

/**
 * A dataset's methane role and the columns, read from its file or made by its steps, that each part
 * of it reads. An inventory names a site and a source on every row, and may give each source's
 * emission rate and its uncertainty; locations name a site; measurements come from one technology of
 * the project's library, may name any of the three levels, and may give each measurement's rate,
 * uncertainty, time and the direction the wind blew from; operating data name a site and give its
 * operating hours, and may say the day they are for, or in place of hours the readings that say when
 * its equipment ran.
 * An asset is always at a site, and a source is known by its site and its name.
 */
export interface MethaneRole {
  kind: MethaneRoleKind;
  site: ColumnId | null;
  asset: ColumnId | null;
  source: ColumnId | null;
  /**
   * The emission rate: a mass per unit of time (kg/h, t/d…), or for an inventory also a mass, the
   * emission over the reconciliation's period. Inventories and measurements only.
   */
  rate: ColumnId | null;
  /** The uncertainty of each rate, plus or minus percent at 95% confidence; only with a rate. */
  uncertainty: ColumnId | null;
  /** When each measurement was made, a run signal was read, or the day operating hours are for: dates or date-times. */
  time: ColumnId | null;
  /** Operating data: the hours each row says a site operated (in hours when the column has no unit). */
  hours: ColumnId | null;
  /**
   * Measurements: the direction the wind blew from at each one, in degrees clockwise from true
   * north, a number with no unit (protocol 0.32). It rules out candidates downwind of a plume.
   */
  wind: ColumnId | null;
  /** The technology the measurements come from; null for every other role. */
  technology: string | null;
  /**
   * Operating data, in place of hours: the readings that say when the site's equipment ran
   * (protocol 0.48). A role with none leaves it out, so one recorded before reads as it did.
   */
  signal?: RunSignal;
}

/** The columns of a role's parts, in the order the engines check them; its run signal's come after them. */
export const METHANE_ROLE_COLUMNS = Object.freeze([
  'site',
  'asset',
  'source',
  'rate',
  'uncertainty',
  'time',
  'hours',
  'wind',
] as const);

export type MethaneRoleColumn = (typeof METHANE_ROLE_COLUMNS)[number];

const ROLE_KEYS = ['kind', ...METHANE_ROLE_COLUMNS, 'technology'];
const SIGNAL_KEYS = ['column', 'equipment', 'condition'];

/** Every column a role names, in the order the engines check them: its parts' and then its run signal's. */
export function roleColumnIds(r: MethaneRole): ColumnId[] {
  return [...METHANE_ROLE_COLUMNS.map((part) => r[part]), r.signal?.column ?? null, r.signal?.equipment ?? null].filter(
    (c): c is ColumnId => c !== null,
  );
}

const isStates = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Why a value is not a run condition, or null when it is one. */
function runConditionProblem(v: unknown): Msg | null {
  if (!isRecord(v)) return tx`the run condition is not an object`;
  if (v['test'] !== 'states' && !RUN_THRESHOLDS.includes(v['test'] as RunThreshold)) {
    return tx`the run condition is not states, above, at-least, below or at-most`;
  }
  const keys = v['test'] === 'states' ? ['test', 'running', 'stopped'] : ['test', 'value', 'unit'];
  const found = keysProblem(v, keys, 'condition');
  if (found !== null) return found;
  if (v['test'] !== 'states') {
    if (typeof v['value'] !== 'number' || !Number.isFinite(v['value'])) return tx`the threshold is not a finite number`;
    const unit = v['unit'];
    return unit === null || (typeof unit === 'string' && unit !== '')
      ? null
      : tx`the threshold's unit is not a unit or null`;
  }
  const { running, stopped } = v;
  if (!isStates(running)) return tx`the running states are not a list of texts`;
  if (!isStates(stopped)) return tx`the stopped states are not a list of texts`;
  const states = [...running, ...stopped];
  if (states.length === 0) return tx`the run condition names no state`;
  if (states.length > MAX_RUN_STATES) return tx`the run condition names more than ${MAX_RUN_STATES} states`;
  const seen = new Set<string>();
  for (const state of states) {
    if (state === '' || state !== state.trim()) return tx`a state is empty or has spaces around it`;
    if (state.length > MAX_STATE_LENGTH) return tx`a state is longer than ${MAX_STATE_LENGTH} characters`;
    if (seen.has(state)) return tx`the state ${state} is named twice`;
    seen.add(state);
  }
  return null;
}

/** Why a value is not a run signal in its shape, or null when it is one. */
function runSignalProblem(v: unknown): Msg | null {
  if (!isRecord(v)) return tx`the run signal is not an object`;
  const keys = keysProblem(v, SIGNAL_KEYS, 'signal');
  if (keys !== null) return keys;
  if (typeof v['column'] !== 'string' || v['column'] === '') return tx`the run signal's column is not a column ID`;
  const equipment = v['equipment'];
  if (equipment !== null && (typeof equipment !== 'string' || equipment === '')) {
    return tx`the equipment column is not a column ID or null`;
  }
  return runConditionProblem(v['condition']);
}

/** A valid run signal as a project records it: its members in their order, its states in UTF-16 code unit order. */
function recordedSignal(s: RunSignal): RunSignal {
  const c = s.condition;
  return {
    column: s.column,
    equipment: s.equipment,
    condition:
      c.test === 'states'
        ? { test: 'states', running: sortedByCodeUnits(c.running), stopped: sortedByCodeUnits(c.stopped) }
        : { test: c.test, value: c.value === 0 ? 0 : c.value, unit: c.unit },
  };
}

/**
 * Why a value is not a methane role in its shape, or null when it is one. Whether the dataset has
 * the columns, and the library the technology, is for the engines to check.
 */
export function methaneRoleProblem(v: unknown): Msg | null {
  if (!isRecord(v)) return tx`the role is not an object`;
  // Only a role with a run signal has the member.
  const keys = keysProblem(v, 'signal' in v ? [...ROLE_KEYS, 'signal'] : ROLE_KEYS, 'role');
  if (keys !== null) return keys;
  if (!METHANE_ROLE_KINDS.includes(v['kind'] as MethaneRoleKind)) {
    return tx`the kind is not inventory, locations, measurements or operations`;
  }
  const isColumn = (c: unknown) => c === null || (typeof c === 'string' && c !== '');
  if (!isColumn(v['site'])) return tx`the site column is not a column ID or null`;
  if (!isColumn(v['asset'])) return tx`the asset column is not a column ID or null`;
  if (!isColumn(v['source'])) return tx`the source column is not a column ID or null`;
  if (!isColumn(v['rate'])) return tx`the rate column is not a column ID or null`;
  if (!isColumn(v['uncertainty'])) return tx`the uncertainty column is not a column ID or null`;
  if (!isColumn(v['time'])) return tx`the time column is not a column ID or null`;
  if (!isColumn(v['hours'])) return tx`the hours column is not a column ID or null`;
  if (!isColumn(v['wind'])) return tx`the wind direction column is not a column ID or null`;
  const t = v['technology'];
  if (t !== null && (typeof t !== 'string' || !TECHNOLOGY_ID.test(t))) {
    return tx`the technology is not a technology ID or null`;
  }
  return v['signal'] === undefined ? null : runSignalProblem(v['signal']);
}

/** A valid role as a project records it, its members in their order, a run signal only when it has one. */
export function recordedRole(r: MethaneRole): MethaneRole {
  return {
    kind: r.kind,
    site: r.site,
    asset: r.asset,
    source: r.source,
    rate: r.rate,
    uncertainty: r.uncertainty,
    time: r.time,
    hours: r.hours,
    wind: r.wind,
    technology: r.technology,
    ...(r.signal === undefined ? {} : { signal: recordedSignal(r.signal) }),
  };
}

/**
 * The role a `dataset.methane` entry recorded, or null for none. Entries of protocol 0.26 have no
 * rate, uncertainty, time or hours columns, and entries before 0.32 no wind direction column, so
 * those read as null; an entry has a run signal only when its role does.
 */
export function roleOfEntry(v: unknown): MethaneRole | null {
  if (!isRecord(v)) return null;
  const column = (k: string): ColumnId | null => {
    const c = v[k];
    return typeof c === 'string' ? c : null;
  };
  const technology = v['technology'];
  return {
    kind: v['kind'] as MethaneRoleKind,
    site: column('site'),
    asset: column('asset'),
    source: column('source'),
    rate: column('rate'),
    uncertainty: column('uncertainty'),
    time: column('time'),
    hours: column('hours'),
    wind: column('wind'),
    technology: typeof technology === 'string' ? technology : null,
    ...(runSignalProblem(v['signal']) === null ? { signal: recordedSignal(v['signal'] as RunSignal) } : {}),
  };
}

/** A level of the hierarchy. */
export type HierarchyLevel = 'site' | 'asset' | 'source';

/** The rows of one dataset, in its working stage, that name a site, an asset or a source. */
export interface HierarchyUse {
  datasetId: DatasetId;
  rows: number;
}

export interface HierarchySource {
  name: string;
  in: HierarchyUse[];
}

export interface HierarchyAsset {
  name: string;
  in: HierarchyUse[];
  /** The sources whose rows put them under this asset, and under no other. */
  sources: HierarchySource[];
}

export interface HierarchySite {
  name: string;
  in: HierarchyUse[];
  assets: HierarchyAsset[];
  /** The sources at the site itself: those under no asset, and those whose rows give two or more. */
  sources: HierarchySource[];
}

/**
 * How datasets disagree about the hierarchy, in the order they are listed:
 * - `missing-name`: rows that leave empty a name their role needs (an inventory's site and source,
 *   the site of locations and of operating data), or that name an asset or a source without its site;
 * - `two-assets`: a source whose rows put it under two or more assets of its site;
 * - `similar-names`: names at one level, and at one site, that differ only in letter case or spacing;
 * - `not-in-inventory`: a site, or an asset or a source of an inventory's site, that locations,
 *   measurements or operating data name and no inventory does (when the project has an inventory);
 * - `not-located`: a site, asset or source of an inventory that no locations dataset names (when
 *   the project has locations that name that level).
 */
export type HierarchyConflictKind =
  'missing-name' | 'two-assets' | 'similar-names' | 'not-in-inventory' | 'not-located';

export const HIERARCHY_CONFLICT_KINDS: readonly HierarchyConflictKind[] = Object.freeze([
  'missing-name',
  'two-assets',
  'similar-names',
  'not-in-inventory',
  'not-located',
]);

/** The rows of one dataset behind a conflict: how many, and the first of them in row order. */
export interface HierarchyRows {
  datasetId: DatasetId;
  count: number;
  rowIds: RowId[];
}

export interface HierarchyConflict {
  kind: HierarchyConflictKind;
  level: HierarchyLevel;
  /** The site of the assets or sources in conflict; null for sites, and for rows that leave names empty. */
  site: string | null;
  /** The name in conflict, or the similar names; none for rows that leave names empty. */
  names: string[];
  /** The assets a source's rows give it (`two-assets`); empty for the other kinds. */
  assets: string[];
  /** The rows behind the conflict, by dataset in the project's order. */
  rows: HierarchyRows[];
}

/** A dataset with a methane role, as the hierarchy read it. */
export interface HierarchyDataset {
  datasetId: DatasetId;
  name: string;
  role: MethaneRole;
  /** The rows of its working stage, which the hierarchy reads. */
  rows: number;
}

/**
 * The project's sites, assets and sources, as its datasets with a methane role name them, and the
 * conflicts between them (protocol 0.26). Names are compared exactly, after trimming; lists are in
 * UTF-16 code unit order and datasets in the project's.
 */
export interface MethaneHierarchy {
  datasets: HierarchyDataset[];
  sites: HierarchySite[];
  /** More names than MAX_HIERARCHY_NAMES: the lists stop there, in their order. */
  truncated: boolean;
  /** At most MAX_HIERARCHY_CONFLICTS of them, in the order of their kinds. */
  conflicts: HierarchyConflict[];
  /** Every conflict found. */
  conflictCount: number;
}

/** The most sites, assets and sources a hierarchy lists, together. */
export const MAX_HIERARCHY_NAMES = 20_000;
/** The most conflicts a hierarchy lists; it counts them all. */
export const MAX_HIERARCHY_CONFLICTS = 500;
/** The most row IDs a conflict gives for each dataset; it counts them all. */
export const MAX_CONFLICT_ROWS = 10;
