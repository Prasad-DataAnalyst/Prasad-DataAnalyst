/**
 * Data transfer objects of the engine protocol: windows, statistics, lineage, previews and jobs.
 * Everything here is structured-clone safe.
 */
import type { AuditAction, AuditEntry } from './audit';
import type { Assumption, Detection } from './detection';
import type { EngineErrorData } from './errors';
import type { FormatOptions, SniffResult } from './formats';
import type { AuditSeq, ColumnId, DatasetId, FileId, IsoUtc, JobId, JsonValue, RowId } from './ids';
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
  unplaced: { reason: string; fix: string } | null;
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
  unplaced: { reason: string; fix: string } | null;
  rows: number;
  placed: number;
  /** Placed rows whose point is in the box; all placed rows when no box was asked for. */
  counted: number;
  /** [west, south, east, north] of the counted points, or null when there are none. */
  bounds: [number, number, number, number] | null;
  /** The cells holding at least one counted row, by grid row (y) and then column (x). */
  cells: { x: number; y: number; count: number }[];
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
  /** `cells`, `edited` and `issue` are parallel to `columns`; `issue` is the worst open severity. */
  rows: { rowId: RowId; locator: string; cells: CellValue[]; edited: boolean[]; issue: (Severity | null)[] }[];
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
  source: { fileId: FileId; fileName: string; locator: string; rawText: string | null };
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

export interface StepPreview {
  ok: boolean;
  error?: EngineErrorData;
  method?: ConversionMethod;
  description: string;
  sample: { rowId: RowId; before: CellValue; after: CellValue }[];
  resultingRows?: number;
  /** For a join: the rows here whose keys find no row of the other dataset (protocol 0.16). */
  unmatched?: number;
}

export interface StepResult {
  step: Step;
  audit: AuditEntry;
  description: string;
  method?: ConversionMethod;
  converted?: number;
  nullsSkipped?: number;
  outputRows: number;
}

export interface JobHandle {
  jobId: JobId;
  kind: 'import' | 'check' | 'step' | 'export' | 'save' | 'open' | 'recipe' | 'compare';
}

export interface JobProgress {
  phase: string;
  done: number;
  total?: number;
  unit: 'bytes' | 'rows' | 'items';
}

export type JobOutcome<T> =
  | { state: 'running'; progress: JobProgress | null }
  | { state: 'done'; result: T }
  | { state: 'failed'; error: EngineErrorData }
  | { state: 'cancelled' };
