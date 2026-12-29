/**
 * Comparisons (FR-AUD-05, SAD decision D-19): two datasets, two stages of one dataset or two periods
 * side by side, with every difference counted and the first ones listed, each explained where the
 * project knows why (an edit and its reason, the output's filters, a period). Both engines compare
 * with the same rules and give the same answer, text included.
 *
 * Values compared within a tolerance (SAD decision D-51): number columns in pairs, whatever each side
 * names them, the left's converted to the right's unit, such as the volumes a historian's readings
 * make against those accounting reported. The answer then gives each pair's totals, how many rows
 * agree, and the same for each value of each key column, such as each day and each meter.
 *
 * A difference split by its factors (SAD decision D-55): where the difference of a value comes from
 * that is the product of others compared beside it, such as an LNG cargo's energy as the ship and the
 * terminal have it, by its volume, its density and its calorific value.
 */
import type { EngineText } from './errors';
import type { DatasetId, IsoUtc, RowId } from './ids';
import type { CellValue, LogicalType } from './values';

/** The most rows (or, for totals, rows read) a comparison reads from each side. */
export const MAX_COMPARE_ROWS = 500_000;
/** The most differences a comparison lists; it counts them all. */
export const MAX_DIFFERENCES = 1000;
/** The most values of one key column a comparison gives the figures of; it counts them all. */
export const MAX_COMPARED_GROUPS = 1000;
/** The column a totals comparison counts each group's rows in. */
export const ROW_COUNT_COLUMN = 'Row count';

export interface CompareSide {
  datasetId: DatasetId;
  stage: 'working' | 'output';
  /** Only rows whose time (the first date or date-time column with the time role) is in [from, to). */
  period?: { from: IsoUtc; to: IsoUtc };
}

/** A column of the left side and the column of the right side that goes with it, by their names. */
export interface ColumnPair {
  left: string;
  right: string;
}

/**
 * How far two values may differ and still agree: by an amount in the unit they are compared in, by a
 * percentage of the right's value, or, given both, by the larger of the two. At least one is given.
 */
export interface Tolerance {
  amount?: number;
  percent?: number;
}

/** A number column of each side whose values are compared, in the right's unit, within a tolerance. */
export interface ValuePair extends ColumnPair {
  tolerance: Tolerance;
}

/**
 * A value whose difference is split by the others it is the product of, each by its place in the
 * request's `values`: two to MAX_SPLIT_FACTORS factors, whose units multiply to the value's quantity.
 */
export interface DifferenceSplit {
  of: number;
  by: number[];
}

export interface CompareRequest {
  left: CompareSide;
  right: CompareSide;
  /**
   * The columns that identify a row: a name, for a column both sides name alike, or a pair of names
   * (protocol 0.49). Without one, rows of one dataset are matched as the same rows, and rows of two
   * datasets by position.
   */
  key: (string | ColumnPair)[];
  /**
   * Compares totals instead of rows: each side becomes one row per key group (one in all without a
   * key) holding its row count and the sum of each number column both sides have, or the sums of the
   * values compared when `values` names them.
   */
  totals?: boolean;
  /**
   * The values to compare within a tolerance, in place of every column both sides have cell by cell
   * (SAD decision D-51; protocol 0.49).
   */
  values?: ValuePair[];
  /** The value whose difference is split by its factors; of rows, never of totals. Protocol 0.53. */
  split?: DifferenceSplit;
}

export interface ComparisonSide {
  datasetId: DatasetId;
  name: string;
  stage: 'working' | 'output';
  period: { from: IsoUtc; to: IsoUtc } | null;
  /** The rows compared on this side (groups, for totals). */
  rows: number;
}

/** A compared column as one side has it. */
export interface ComparedSideColumn {
  name: string;
  type: LogicalType;
  unit: string | null;
}

export interface ComparedColumn {
  /** The left's name for it, or the right's for a column only there. */
  name: string;
  left: ComparedSideColumn | null;
  right: ComparedSideColumn | null;
  /**
   * Matched rows whose values in this column differ: for a pair of values, by more than the tolerance,
   * or with a value on one side only.
   */
  differing: number;
}

export interface ComparisonDifference {
  kind: 'changed' | 'only_left' | 'only_right';
  /** The key values of the row or group; empty when rows are matched as rows or by position. */
  key: CellValue[];
  /** Row IDs on each side; null for totals and on the side a row is missing from. */
  leftRow: RowId | null;
  rightRow: RowId | null;
  /**
   * The left's name of the column whose values differ. For a row on one side only it is null, except
   * for a pair of values, where the difference holds the value that side has.
   */
  column: string | null;
  /** The two values: the cells as they are, or for a pair of values both in the unit they are compared in. */
  left: CellValue;
  right: CellValue;
  /** The place in `values` of the pair that differs; null cell by cell. Protocol 0.49. */
  pair: number | null;
  /** For a pair with a value on both sides, the left's less the right's, and as a percentage of the right's. */
  difference: number | null;
  percent: number | null;
  /**
   * For the pair the request splits, with a value and all its factors on both sides: what each factor
   * makes of the difference, in the split's order, and the rest. Protocol 0.53.
   */
  split: { parts: (number | null)[]; rest: number | null } | null;
  /** Why, where the project knows: an edit and its reason, the output's filters, a period, its readings. */
  why: string[];
  whyText: EngineText[];
}

/**
 * What the rows of a pair of values say together (protocol 0.49). Left, right and their difference
 * are over the rows with a value on both sides, in the unit compared in: totals when the values are
 * amounts, such as volumes, and means otherwise (ComparedValue.basis).
 */
export interface ValueTally {
  /** The rows with a value on both sides, and of these the ones that agree within the tolerance. */
  compared: number;
  agree: number;
  /** Of the rows compared, those a side has a value for only part of the period of. */
  partial: number;
  /** Null when no row has a value on both sides. */
  left: number | null;
  right: number | null;
  /** The left's less the right's, and as a percentage of the right's (null when the right's is zero). */
  difference: number | null;
  percent: number | null;
  /** The rows, matched or not, with a value on one side only, and their total (null for means). */
  onlyLeft: { rows: number; total: number | null };
  onlyRight: { rows: number; total: number | null };
}

/** A figure of a split on each side, and what the two differ by: a percentage is of the right's value. */
export interface SplitFigure {
  left: number | null;
  right: number | null;
  difference: number | null;
  percent: number | null;
}

/**
 * Where a value's difference comes from (protocol 0.53), over the rows with the value and all its
 * factors on both sides: totals or means, in the unit compared in, as the value's own figures are, and
 * null when there is no such row. The product and the rest add up to the value, and the parts to what
 * the products differ by.
 */
export interface SplitTally {
  /** The rows split, and those with a value on both sides that are not, as a side lacks a factor. */
  rows: number;
  lacking: number;
  value: SplitFigure;
  /** The product of the factors. */
  product: SplitFigure;
  /** What each factor makes of the products' difference, in the split's order. */
  parts: Pick<SplitFigure, 'difference' | 'percent'>[];
  /** What the value has beyond the product, such as the gas deducted from an LNG cargo's energy. */
  rest: SplitFigure;
}

/** The split asked for, over all rows (SAD decision D-55). */
export interface ComparedSplit extends DifferenceSplit {
  all: SplitTally;
}

/** A pair of values as compared (SAD decision D-51). */
export interface ComparedValue {
  /** The two columns' names, and the units they are in; the values are compared in `unit`, the right's. */
  left: string;
  right: string;
  leftUnit: string | null;
  unit: string | null;
  tolerance: { amount: number | null; percent: number | null };
  basis: 'total' | 'mean';
  all: ValueTally;
  /**
   * How the rows agree with the left's days moved by one day, when they agree clearly better that way:
   * more of them, a larger share of those compared, and at less than half the mean difference. One
   * side may then name its days by the date they end on. Null when they do not, and when the key has
   * no date column, or more than one.
   */
  dayShift: { days: 1 | -1; compared: number; agree: number } | null;
}

/** The pairs of values by one key column (protocol 0.49), such as by day or by meter. */
export interface ComparedGroups {
  key: ColumnPair;
  /** How many different values the key column has over both sides. */
  count: number;
  /**
   * The first MAX_COMPARED_GROUPS of them: dates, times and numbers in order, with rows that have none
   * last, and texts as they first come.
   */
  groups: {
    value: CellValue;
    /** One tally per pair, in the order of the comparison's `values`. */
    values: ValueTally[];
    /** The split over the group's rows, when the request asks for one. Protocol 0.53. */
    split: SplitTally | null;
  }[];
}

export interface Comparison {
  left: ComparisonSide;
  right: ComparisonSide;
  key: ColumnPair[];
  totals: boolean;
  /** How rows were matched: by key, as the same rows of one dataset, by position, or one total each. */
  matchedBy: 'key' | 'row' | 'position' | 'total';
  columns: ComparedColumn[];
  matched: number;
  onlyLeft: number;
  onlyRight: number;
  /** Values that differ in matched rows, over every compared column or pair of values. */
  changedCells: number;
  /** The pairs of values compared, in the order asked for; empty when columns are compared cell by cell. */
  values: ComparedValue[];
  /** The pairs of values by each key column; empty cell by cell. */
  groups: ComparedGroups[];
  /** Where one value's difference comes from, when the request asks. Protocol 0.53. */
  split: ComparedSplit | null;
  /** The first MAX_DIFFERENCES differences: in left order, then the rows only on the right. */
  differences: ComparisonDifference[];
  /** How many differences there are, listed or not. */
  differenceCount: number;
  truncated: boolean;
  /** What the comparison found, in plain language. */
  summary: string[];
  summaryText: EngineText[];
}
