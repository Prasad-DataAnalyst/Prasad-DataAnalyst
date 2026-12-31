/**
 * Boil-off (SAD decision D-56): the settings of a boil-off step, what it may calculate for each row
 * with the unit of each, and what it says of the rows it read. The boil-off is the difference of two
 * measured quantities, corrected for what was put in and taken out between them, as time charters of
 * LNG carriers define it. The native engine (boil_off.rs) follows the same rules.
 */
import type { ColumnId, RowId } from './ids';
import { members } from './literals';

/**
 * What the rows are. Readings: each row states the quantity in the tanks at a time, and the rows
 * with the same values in the series columns follow one another, such as the noon reports of a
 * voyage. Or passages: each row states the quantity before and after one, and the times of both
 * unless a column states how long it took.
 */
export type BoilOffReadings =
  | { quantity: ColumnId; time: ColumnId; by: ColumnId[] }
  | { before: ColumnId; after: ColumnId; start?: ColumnId; end?: ColumnId };

/**
 * What a boil-off rate is a share of: an amount in the step's unit, such as the capacity of the
 * tanks, the amount in a column, or the first reading of the series (the quantity before a passage).
 */
export type BoilOffBase = { value: number } | { column: ColumnId } | { reading: 'first' };

/** A guaranteed boil-off per day: a share of the base in %, an amount in the step's unit, or a column of either. */
export type BoilOffLimit = { share: number } | { amount: number } | { column: ColumnId };

/** The boil-off that is guaranteed, and the column of the time that does not count, such as off-hire. */
export interface BoilOffGuarantee {
  limit: BoilOffLimit;
  uncounted?: ColumnId;
}

/** The unit of the amounts a step gives: m³ from volumes, t from masses. */
export type BoilOffUnit = 'm3' | 't';

/**
 * What a boil-off step may calculate for each row. Since the reading before, or over the passage:
 * the boil-off, the days, the boil-off per day and as a share of the base per day, the guaranteed
 * boil-off and by how much the boil-off exceeds it. For readings also the same since the first one
 * of the series, and whether the reading is the last of its series.
 */
export type BoilOffOutput =
  | 'boil_off'
  | 'days'
  | 'per_day'
  | 'rate'
  | 'guaranteed'
  | 'excess'
  | 'total_boil_off'
  | 'total_days'
  | 'mean_per_day'
  | 'mean_rate'
  | 'total_guaranteed'
  | 'total_excess'
  | 'last_reading';

/** Everything a boil-off step may calculate, in the order a form lists it. */
export const BOIL_OFF_OUTPUTS = members<BoilOffOutput>()([
  'boil_off',
  'days',
  'per_day',
  'rate',
  'guaranteed',
  'excess',
  'total_boil_off',
  'total_days',
  'mean_per_day',
  'mean_rate',
  'total_guaranteed',
  'total_excess',
  'last_reading',
]);

/** The settings of a boil-off step that decide what it can calculate. */
export interface BoilOffSettings {
  readings: BoilOffReadings;
  base?: BoilOffBase;
  guarantee?: BoilOffGuarantee;
}

/** Whether a step of these settings calculates a value: totals need a series, a rate its base and an excess a guarantee. */
export function boilOffCalculates(output: BoilOffOutput, s: BoilOffSettings): boolean {
  const series = 'quantity' in s.readings;
  switch (output) {
    case 'boil_off':
    case 'days':
    case 'per_day':
      return true;
    case 'rate':
      return s.base !== undefined;
    case 'guaranteed':
    case 'excess':
      return s.guarantee !== undefined;
    case 'total_boil_off':
    case 'total_days':
    case 'mean_per_day':
    case 'last_reading':
      return series;
    case 'mean_rate':
      return series && s.base !== undefined;
    case 'total_guaranteed':
    case 'total_excess':
      return series && s.guarantee !== undefined;
  }
}

/** The unit of a calculated value, for a step whose amounts are in `unit`; null for the one that is true or false. */
export function boilOffOutputUnit(output: BoilOffOutput, unit: BoilOffUnit): string | null {
  switch (output) {
    case 'boil_off':
    case 'guaranteed':
    case 'excess':
    case 'total_boil_off':
    case 'total_guaranteed':
    case 'total_excess':
      return unit;
    case 'days':
    case 'total_days':
      return 'd';
    case 'per_day':
    case 'mean_per_day':
      return `${unit}/d`;
    case 'rate':
    case 'mean_rate':
      return '%/d';
    case 'last_reading':
      return null;
  }
}

/**
 * Why a row lacks a value its settings call for: a cell it needs is empty or cannot be, a passage
 * ends before it starts, the time that does not count is longer than the time there was, or there
 * was no time at all, which leaves a boil-off but none per day.
 */
export type BoilOffGapReason = 'missing' | 'impossible' | 'backwards' | 'uncounted' | 'no_time';

/** The rows that lack a value for one reason, and the first of them in row order. */
export interface BoilOffGap {
  reason: BoilOffGapReason;
  rows: number;
  first: {
    /** The row of the cell at fault: the row itself, or an earlier one that its values need. */
    row: RowId;
    /** For a cell that is empty or cannot be, and for the time that does not count: the name of its column. */
    column?: string;
    /** For a value that cannot be: the value, in its column's unit. For the time that does not count: that time, in days. */
    value?: number;
  };
}

/**
 * What the time between two readings is counted from: a column that states it, instants, date-times
 * that name no time zone, whose clocks may have been moved between the two, or whole dates.
 */
export type BoilOffClock = 'stated' | 'instants' | 'local' | 'dates';

/** What a boil-off step makes of the rows it reads (protocol 0.54, SAD decision D-56). */
export interface BoilOffSummary {
  unit: BoilOffUnit;
  clock: BoilOffClock;
  /** The rows read, and those with every value the settings call for. */
  rows: number;
  calculated: number;
  /** The series with a reading, whose first has none before it to be compared with; null for passages. */
  series: number | null;
  /** Over the rows that have both: the boil-off and the days, each added up. Null when no row has both. */
  total: { boilOff: number | null; days: number | null } | null;
  /** The other rows, by the first reason found in each, in the order of BoilOffGapReason. */
  gaps: BoilOffGap[];
  /** The readings after the first whose totals cannot be known, as something since the first is not. */
  noTotals: number;
  /** The rows whose quantity grew by more than was put in, and the first of them. */
  rises: { rows: number; first: { row: RowId; boilOff: number } } | null;
  /** The row with the highest boil-off per day. */
  highest: { row: RowId; perDay: number; rate: number | null } | null;
  /**
   * For readings with a column that states the time: the row whose stated time is furthest from the
   * time between the two readings, both in days, as when a report in between is missing. Null when
   * no two differ.
   */
  statedTime: { row: RowId; stated: number; between: number } | null;
  /**
   * With a guarantee: the rows compared with it, those above it, the sums of what was guaranteed and
   * of the excesses with the savings taken off, and the row with the largest excess.
   */
  guarantee: {
    rows: number;
    above: number;
    guaranteed: number | null;
    excess: number | null;
    most: { row: RowId; excess: number } | null;
  } | null;
}
