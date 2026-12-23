/**
 * Daily and monthly reports (FR-EXP-02, SAD decision D-52): what each series of a dataset, such as
 * each well or meter, came to on a day with the month to date, or over a month. A report reads the
 * dataset's output, one row for each series and day, and says how each value adds up. It never fills
 * anything in: a day without a row, a value for only part of its day and a value changed by hand are
 * noted. Both engines give the same figures, texts and workbook.
 */
import type { EngineText } from './errors';
import type { ColumnId, DatasetId } from './ids';
import type { CellValue, LogicalType } from './values';

/** The most series, such as wells, a report has. */
export const MAX_REPORT_SERIES = 10_000;
/** The most values, such as oil, gas and water, a report gives of each series. */
export const MAX_REPORT_VALUES = 30;
/** The most series, and the most notes, a report lists on the screen; it counts them all. */
export const MAX_REPORT_LISTED = 500;
/** The most notes a report's workbook lists; it counts them all. */
export const MAX_REPORT_NOTES = 100_000;

/**
 * How a value adds up. `total`: over the series and over the days, for amounts such as volumes and
 * hours; a rate adds up over the series, and over the days as its amount, such as MMscf for MMscf/d.
 * `mean`: the mean over the series and over the days, for a pressure or a temperature. `last`: over
 * the days the last day's value, for a stock or a counter.
 */
export type ReportBasis = 'total' | 'mean' | 'last';

export interface ReportSettings {
  /** A day with its month to date, or a month. */
  period: 'day' | 'month';
  /** The day, YYYY-MM-DD, or the month, YYYY-MM; null for the last one with a row. */
  of: string | null;
  /** The date column that says which day a row is of. */
  date: ColumnId;
  /** The columns that name each series, such as the well; none when the dataset holds one series. */
  series: ColumnId[];
  /** The number columns reported, in order. */
  values: { column: ColumnId; as: ReportBasis }[];
}

export interface ReportRequest {
  datasetId: DatasetId;
  settings: ReportSettings;
}

/** A column that names the report's series. */
export interface ReportSeriesColumn {
  column: ColumnId;
  name: string;
  type: LogicalType;
  unit: string | null;
}

/** A value of a report: its column, how it adds up and the units its figures are in. */
export interface ReportedValue {
  column: ColumnId;
  name: string;
  unit: string | null;
  as: ReportBasis;
  /** Whether its values add up over the series on a day; otherwise their mean is taken. */
  adds: boolean;
  /** For a rate that is totalled, the unit of its amounts, such as MMscf for MMscf/d; null for any other value. */
  amountUnit: string | null;
  /** The decimals its values and its amounts are shown with; null when no fixed number of them suits. */
  decimals: number | null;
  amountDecimals: number | null;
}

/** What a value comes to, of one series or of all of them; null where there is no value to say it by. */
export interface ReportFigures {
  /** On the report's day, or on the last day of its month. */
  day: number | null;
  /** On the day before, and the day's less the day before's; null in a monthly report. */
  before: number | null;
  change: number | null;
  /** A rate's amounts on the same days; null for any other value. */
  amount: { day: number | null; before: number | null; change: number | null } | null;
  /** Over the report's days: the sum, of a rate's amounts for a rate; null for a mean and a last value. */
  total: number | null;
  /** Over the report's days: the mean of the days that have a value; null for a last value. */
  mean: number | null;
}

/** The report of one series. */
export interface ReportLine {
  /** The values of the columns that name it. */
  series: CellValue[];
  values: ReportFigures[];
  /** The report's days on which it has none of the values. */
  daysMissing: number;
  /** The values missing on the days on which it has others. */
  valuesMissing: number;
  /** The days with a value for only part of the day, or with one and no reading of their own. */
  daysInPart: number;
  /** The days with a value changed by hand. */
  daysChanged: number;
}

/** One of the report's days, over all the series. */
export interface ReportDay {
  /** YYYY-MM-DD. */
  date: string;
  /** Each value over the series that have one, and for a rate that is totalled its amount. */
  values: { value: number | null; amount: number | null }[];
  /** The series with at least one of the values, and those with none. */
  reporting: number;
  notReporting: number;
  /** The values missing of the series that report. */
  valuesMissing: number;
}

/** Something a reader of the figures should know of, on one day or on several in a row. */
export interface ReportNote {
  /**
   * `no-rows`: no series has a row. `no-row`: this one has none. `no-value`: the row has no value.
   * `part`: there is a value for only part of the day. `held`: the day has no reading of its own.
   * `changed`: a value was changed by hand.
   */
  kind: 'no-rows' | 'no-row' | 'no-value' | 'part' | 'held' | 'changed';
  /** The series; null for a note on all of them. */
  series: CellValue[] | null;
  /** The name of the column it is about; null for a note on the row. */
  column: string | null;
  /** YYYY-MM-DD. */
  from: string;
  to: string;
  days: number;
  note: string;
  noteText: EngineText;
}

export interface ProductionReport {
  datasetId: DatasetId;
  name: string;
  /** The settings it was made with, its day or month named. */
  settings: ReportSettings & { of: string };
  /** The days it covers: the month's up to the report's day, or all of the month's. */
  from: string;
  to: string;
  /** The first and the last day the dataset has a row on. */
  firstDay: string;
  lastDay: string;
  /** The rows read: those of the report's days and of the day before. */
  rows: number;
  /** The rows without a date, which are left out. */
  undated: number;
  seriesColumns: ReportSeriesColumn[];
  values: ReportedValue[];
  /** The series with a row on or before the report's last day. */
  seriesCount: number;
  /** All the series together; `reporting` of them have the value on the report's day, or in its month. */
  all: (ReportFigures & { reporting: number })[];
  /** The first MAX_REPORT_LISTED series, in the order their first rows come. */
  lines: ReportLine[];
  days: ReportDay[];
  /** The first MAX_REPORT_LISTED notes. */
  notes: ReportNote[];
  noteCount: number;
}

/** A report as an export's manifest records it. */
export interface ExportedReport {
  settings: ReportSettings & { of: string };
  from: string;
  to: string;
  series: number;
  rows: number;
  undated: number;
  notes: number;
}
