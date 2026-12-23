/**
 * A daily or monthly report as its workbook is written from it (SAD decision D-52): the report's
 * figures with every series, and each series' values and notes day by day. The engine works it out
 * (src/engine/report.ts); report-workbook.ts makes its sheets.
 */
import type { ProductionReport, ReportLine, ReportNote } from '@tw/model';

/** What a series came to on one day: each value, and a totalled rate's amount; null where it has none. */
export interface SeriesDay {
  values: (number | null)[];
  amounts: (number | null)[];
}

export interface ReportData {
  /** The report as the screen shows it, its series and notes the first of many. */
  report: ProductionReport;
  /** The report's days, in order; `report.days` holds what they come to over all the series. */
  dates: string[];
  /** Every series. */
  lines: ReportLine[];
  /** The notes the workbook lists: at most MAX_REPORT_NOTES of `report.noteCount`. */
  notes: ReportNote[];
  /** A series' values on one of `dates`, both by their place. */
  onDay(series: number, day: number): SeriesDay;
  /** What a reader should know of a series' values on that day, in words; null for nothing. */
  aboutDay(series: number, day: number): string | null;
}
