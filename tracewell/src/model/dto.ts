/**
 * Data transfer objects of the engine protocol: windows, statistics, lineage, previews and jobs.
 * Everything here is structured-clone safe.
 */
import type { AuditAction, AuditEntry } from './audit';
import type { Assumption, Detection } from './detection';
import type { EngineErrorData, EngineText } from './errors';
import type { FormatOptions, SniffResult } from './formats';
import type { GasSummary } from './gas';
import type { AuditSeq, ColumnId, DatasetId, FileId, IsoUtc, JobId, JsonValue, RowId } from './ids';
import type { BoilOffSummary } from './boil-off';
import type { EmissionSummary } from './emissions';
import type { LngSummary } from './lng';
import type { RulePackRef, Severity } from './rules';
import type { ColumnPlan, ColumnRole, CrsRef, DateFormat, TimezoneMode } from './schema';
import type { Step } from './steps';
import type { TemplateApplied, TemplateId } from './templates';
import type { ConversionMethod } from './units';
import type { CellValue, Geometry, LogicalType } from './values';

export interface PageRequest {
  offset: number;
  limit: number;
}

export interface Page<T> {
  items: T[];
  total: number;
  offset: number;
}

export interface RowWindowRequest {
  datasetId: DatasetId;
  stage: 'working' | 'output';
  offset: number;
  /** At most ROW_WINDOW_MAX. */
  limit: number;
  columns?: ColumnId[];
}

/** A request for where a dataset's rows are, for the map (getPlaces, FR-MAP-01). */
export interface PlacesRequest {
  datasetId: DatasetId;
  stage: 'working' | 'output';
  /** At most this many features, the first in row order; at most PLACES_MAX, PLACES_DEFAULT if left out. */
  limit?: number;
  /**
   * Only rows whose WGS 84 bounding box meets this box, [west, south, east, north] in degrees
   * with west ≤ east and south ≤ north, edges included (protocol 0.9).
   */
  bbox?: [number, number, number, number];
}

/**
 * Why a stage's rows cannot be placed on the map, and what to do about it, each with its template
 * and values beside it for the interface to translate (protocol 0.21).
 */
export interface Unplaced {
  reason: string;
  reasonText?: EngineText;
  fix: string;
  fixText?: EngineText;
}
/**
 * Where the rows of a dataset's stage are, as WGS 84 longitude and latitude: each row's geometry,
 * or the point of its coordinate columns, transformed from the data's CRS when it is another.
 */
export interface PlacesWindow {
  datasetId: DatasetId;
  stage: 'working' | 'output';
  /** The CRS of the data at this stage, or null when it is not known. */
  crs: string | null;
  /** What the positions are read from: the geometry column, or the x (longitude or easting) and y columns. */
  source: { geometry: ColumnId } | { x: ColumnId; y: ColumnId } | null;
  /** True when the positions were transformed to WGS 84; false when the data is in it already. */
  transformed: boolean;
  /** Why no row can be placed, and what to do about it; null when the rows can be. */
  unplaced: Unplaced | null;
  /** Rows at this stage. */
  rows: number;
  /** Rows with a position: a geometry of a valid shape, or two numbers, inside what the CRS holds. */
  placed: number;
  /** Placed rows that meet the box asked for; all placed rows when no box was asked for. */
  matched: number;
  /** The first matching rows, in row order. */
  features: { rowId: RowId; geometry: Geometry }[];
  /** True when more rows match than features given. */
  truncated: boolean;
}

/**
 * A request for how many of a stage's placed rows fall in each cell of the Web Mercator tile grid
 * of a level, for the map's density view (getDensity, FR-MAP-03).
 */
export interface DensityRequest {
  datasetId: DatasetId;
  stage: 'working' | 'output';
  /** The grid: 2^level by 2^level cells over the Web Mercator square; 0 to DENSITY_LEVEL_MAX. */
  level: number;
  /** Only rows whose point is in this box, [west, south, east, north], edges included. */
  bbox?: [number, number, number, number];
}

/**
 * How many placed rows each cell holds. A row is counted at its point: a point's position, or the
 * centre of the bounding box of another geometry, in WGS 84 longitude and latitude.
 */
export interface DensityGrid {
  datasetId: DatasetId;
  stage: 'working' | 'output';
  level: number;
  crs: string | null;
  transformed: boolean;
  unplaced: Unplaced | null;
  rows: number;
  placed: number;
  /** Placed rows whose point is in the box; all placed rows when no box was asked for. */
  counted: number;
  /** [west, south, east, north] of the counted points, or null when there are none. */
  bounds: [number, number, number, number] | null;
  /** The cells holding at least one counted row, by grid row (y) and then column (x). */
  cells: { x: number; y: number; count: number }[];
}

/**
 * A request for the points a chart draws of a stage's rows (getSeries, FR-MAP-01, SAD decision
 * D-31): number columns against a date, date-time or number column. Protocol 0.20.
 */
export interface SeriesRequest {
  datasetId: DatasetId;
  stage: 'working' | 'output';
  /** The column along the x axis: a date, date-time, whole-number or number column. */
  x: ColumnId;
  /** The columns plotted, each in a panel of its own: 1 to SERIES_MAX whole-number or number columns. */
  y: ColumnId[];
  /** How many equal spans the x range is divided into: 1 to SERIES_BUCKETS_MAX, SERIES_BUCKETS_DEFAULT if left out. */
  buckets?: number;
  /**
   * Only rows whose x is in [from, to], ends included, in the x column's values: numbers, or
   * milliseconds since 1970-01-01T00:00:00Z for dates and date-times.
   */
  range?: [number, number];
}

/** One plotted column: the points kept, as parallel arrays in x order and then row order. */
export interface SeriesLine {
  columnId: ColumnId;
  name: string;
  unit: string | null;
  /** Matched rows with no number in this column: empty, a null marker, or text such as '<0.5'. */
  missing: number;
  x: number[];
  y: number[];
  rowIds: RowId[];
  /** Positions in the points before which a matched row has no number: the line breaks there. */
  breaks: number[];
}

/**
 * What a chart draws. The matched rows are ordered by x, then row ID. A column with at most four
 * numbers per span keeps them all; a longer one keeps, in each span, its first, last, least and
 * greatest number (the first in that order among equals), which draws the same line at one span
 * per pixel column.
 */
export interface SeriesWindow {
  datasetId: DatasetId;
  stage: 'working' | 'output';
  x: { columnId: ColumnId; name: string; type: 'date' | 'datetime' | 'integer' | 'number'; unit: string | null };
  /** Rows at this stage. */
  rows: number;
  /** Rows with an x value; the others cannot be placed on the chart. */
  placed: number;
  /** Placed rows with an x in the range asked for; all placed rows when none was asked for. */
  matched: number;
  /** The least and the greatest x of the placed rows, in the range or not, or null when none is placed. */
  extent: [number, number] | null;
  /** The spans the range asked for, or else the extent, was divided into. */
  buckets: number;
  /** True when at least one column kept fewer points than it has numbers. */
  decimated: boolean;
  /** True when two matched rows share an x value, so a line joining the points would double back. */
  repeats: boolean;
  series: SeriesLine[];
}

export interface RowWindowColumn {
  id: ColumnId;
  name: string;
  unit: string | null;
  type: LogicalType;
  assumed: boolean;
  derived: boolean;
}

export interface RowWindow {
  datasetId: DatasetId;
  stage: 'working' | 'output';
  offset: number;
  totalRows: number;
  columns: RowWindowColumn[];
  /**
   * `cells`, `edited` and `issue` are parallel to `columns`; `issue` is the worst open severity.
   * `locatorText` is the locator's template and values (protocol 0.21).
   */
  rows: {
    rowId: RowId;
    locator: string;
    locatorText?: EngineText;
    cells: CellValue[];
    edited: boolean[];
    issue: (Severity | null)[];
  }[];
}

export interface ColumnStats {
  columnId: ColumnId;
  count: number;
  nulls: number;
  /** Values whose raw text did not parse into the column type. */
  rawRejected: number;
  distinct: number;
  distinctCapped: boolean;
  min: CellValue;
  max: CellValue;
  mean: number | null;
  topValues: { value: CellValue; count: number }[];
}

/** The answer to "where did this value come from?" (SAD section 9.3). */
/** A coordinate reference system the engine transforms coordinates between (listCrs, FR-PRC-02). */
export interface CrsInfo {
  /** For example `EPSG:27700`. */
  code: string;
  name: string;
  kind: 'geographic' | 'projected';
}

export interface CellLineage {
  datasetId: DatasetId;
  rowId: RowId;
  columnId: ColumnId;
  source: { fileId: FileId; fileName: string; locator: string; locatorText?: EngineText; rawText: string | null };
  parse: { type: LogicalType; method: string; nullMarker: string | null; ok: boolean };
  history: {
    seq: AuditSeq;
    at: IsoUtc;
    actor: string;
    action: AuditAction;
    /** Absent for an entry with no old value, such as a step. */
    old?: JsonValue;
    new: JsonValue | undefined;
    reason: string | undefined;
    method?: ConversionMethod;
  }[];
  current: CellValue;
}

export interface ColumnOverride {
  columnId: ColumnId;
  name?: string;
  type?: LogicalType;
  unit?: string | null;
  role?: ColumnRole;
  nullMarkers?: string[];
  dateFormat?: DateFormat;
  timezone?: TimezoneMode;
}

export interface ImportPreview {
  previewId: string;
  fileName: string;
  size: number;
  sniff: SniffResult;
  columns: ColumnPlan[];
  /** At most 200 parsed rows. */
  rows: CellValue[][];
  crs: Detection<CrsRef> | null;
  assumptions: Assumption[];
  estimatedRows: number | null;
  exceedsBudget: boolean;
  /**
   * The mapping template applied to `columns` (protocol 0.4), or null when none was. Its
   * overrides are already in `columns`; importing records them in the template's name.
   */
  template?: TemplateApplied | null;
}

export interface ImportRequestOptions {
  name?: string;
  options?: FormatOptions;
  columnOverrides?: ColumnOverride[];
  overrideReason?: string;
  /**
   * The preview the user reviewed (protocol 0.2). Both engines plan the import again from the
   * file and get the same result, since detection is deterministic; the native engine imported
   * exactly this plan until it gained its own detection (decision D-12, revised).
   */
  preview?: ImportPreview;
  /**
   * The mapping template to apply (protocol 0.4): its ID, or null for none. Left out, the engine
   * applies the template that matches the file, as the preview did. `columnOverrides` are the
   * user's own changes on top of it.
   */
  template?: TemplateId | null;
}

export interface CheckSummary {
  datasetId: DatasetId;
  packs: RulePackRef[];
  issues: number;
  bySeverity: Record<Severity, number>;
  byRule: Record<string, number>;
  durationMs: number;
}

/** What a local-time step makes of the times it reads (protocol 0.41, SAD decision D-43). */
export interface LocalTimeSummary {
  /** The zone the step names, and the registry's zone it leads to (a fixed offset leads to itself). */
  zone: string;
  zoneId: string;
  /** The release of the IANA Time Zone Database read, such as 2026e. */
  registryVersion: string;
  /** The times read: every one that is not empty. */
  read: number;
  /** The times the zone's clocks showed twice, and how many of them were read as the later instant. */
  repeated: number;
  later: number;
  /** The changes of the zone's clocks from the earliest instant read to the latest. */
  changes: number;
}

export interface StepPreview {
  ok: boolean;
  error?: EngineErrorData;
  method?: ConversionMethod;
  description: string;
  /** The description's template and values, for the interface to translate (protocol 0.23). */
  descriptionText?: EngineText;
  sample: { rowId: RowId; before: CellValue; after: CellValue }[];
  resultingRows?: number;
  /** For a join: the rows here whose keys find no row of the other dataset (protocol 0.16). */
  unmatched?: number;
  /** For a local-time step (protocol 0.41). */
  localTime?: LocalTimeSummary;
  /** For a gas-properties step (protocol 0.51). */
  gas?: GasSummary;
  /** For an LNG step (protocol 0.52). */
  lng?: LngSummary;
  /** For a boil-off step (protocol 0.54). */
  boilOff?: BoilOffSummary;
  /** For a step that adds up the emissions of cargoes (protocol 0.55). */
  emissions?: EmissionSummary;
}

export interface StepResult {
  step: Step;
  audit: AuditEntry;
  description: string;
  /** The description's template and values, for the interface to translate (protocol 0.23). */
  descriptionText?: EngineText;
  method?: ConversionMethod;
  converted?: number;
  nullsSkipped?: number;
  /** For a local-time step (protocol 0.41). */
  localTime?: LocalTimeSummary;
  /** For a gas-properties step (protocol 0.51). */
  gas?: GasSummary;
  /** For an LNG step (protocol 0.52). */
  lng?: LngSummary;
  /** For a boil-off step (protocol 0.54). */
  boilOff?: BoilOffSummary;
  /** For a step that adds up the emissions of cargoes (protocol 0.55). */
  emissions?: EmissionSummary;
  outputRows: number;
}

export interface JobHandle {
  jobId: JobId;
  kind:
    | 'import'
    | 'check'
    | 'step'
    | 'export'
    | 'save'
    | 'open'
    | 'recipe'
    | 'compare'
    | 'report'
    | 'reconcile'
    | 'attribute';
}

export interface JobProgress {
  phase: string;
  /** The phase's template and values, for the interface to translate (protocol 0.21). */
  phaseText?: EngineText;
  done: number;
  total?: number;
  unit: 'bytes' | 'rows' | 'items';
}

export type JobOutcome<T> =
  | { state: 'running'; progress: JobProgress | null }
  /** Stopped at a pause point until resumed or cancelled, keeping its last progress (protocol 0.24). */
  | { state: 'paused'; progress: JobProgress | null }
  | { state: 'done'; result: T }
  | { state: 'failed'; error: EngineErrorData }
  | { state: 'cancelled' };
