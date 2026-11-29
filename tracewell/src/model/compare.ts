/**
 * Comparisons (FR-AUD-05, SAD decision D-19): two datasets, two stages of one dataset or two periods
 * side by side, with every difference counted and the first ones listed, each explained where the
 * project knows why (an edit and its reason, the output's filters, a period). Both engines compare
 * with the same rules and give the same answer, text included.
 */
import type { DatasetId, IsoUtc, RowId } from './ids';
import type { CellValue, LogicalType } from './values';

/** The most rows (or, for totals, rows read) a comparison reads from each side. */
export const MAX_COMPARE_ROWS = 500_000;
/** The most differences a comparison lists; it counts them all. */
export const MAX_DIFFERENCES = 1000;
/** The column a totals comparison counts each group's rows in. */
export const ROW_COUNT_COLUMN = 'Row count';

export interface CompareSide {
  datasetId: DatasetId;
  stage: 'working' | 'output';
  /** Only rows whose time (the first date or date-time column with the time role) is in [from, to). */
  period?: { from: IsoUtc; to: IsoUtc };
}

export interface CompareRequest {
  left: CompareSide;
  right: CompareSide;
  /**
   * Names of columns both sides have that identify a row. Without one, rows of one dataset are
   * matched as the same rows, and rows of two datasets by position.
   */
  key: string[];
  /**
   * Compares totals instead of rows: each side becomes one row per key group (one in all without a
   * key) holding its row count and the sum of each number column both sides have.
   */
  totals?: boolean;
}

export interface ComparisonSide {
  datasetId: DatasetId;
  name: string;
  stage: 'working' | 'output';
  period: { from: IsoUtc; to: IsoUtc } | null;
  /** The rows compared on this side (groups, for totals). */
  rows: number;
}

export interface ComparedColumn {
  name: string;
  left: { type: LogicalType; unit: string | null } | null;
  right: { type: LogicalType; unit: string | null } | null;
  /** Matched rows whose values in this column differ. */
  differing: number;
}

export interface ComparisonDifference {
  kind: 'changed' | 'only_left' | 'only_right';
  /** The key values of the row or group; empty when rows are matched as rows or by position. */
  key: CellValue[];
  /** Row IDs on each side; null for totals and on the side a row is missing from. */
  leftRow: RowId | null;
  rightRow: RowId | null;
  /** The column whose values differ (changed only). */
  column: string | null;
  left: CellValue;
  right: CellValue;
  /** Why, where the project knows: an edit and its reason, the output's filters, a period. */
  why: string[];
}

export interface Comparison {
  left: ComparisonSide;
  right: ComparisonSide;
  key: string[];
  totals: boolean;
  /** How rows were matched: by key, as the same rows of one dataset, by position, or one total each. */
  matchedBy: 'key' | 'row' | 'position' | 'total';
  columns: ComparedColumn[];
  matched: number;
  onlyLeft: number;
  onlyRight: number;
  /** Values that differ in matched rows, over every compared column. */
  changedCells: number;
  /** The first MAX_DIFFERENCES differences: in left order, then the rows only on the right. */
  differences: ComparisonDifference[];
  truncated: boolean;
  /** What the comparison found, in plain language. */
  summary: string[];
}
