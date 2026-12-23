/**
 * The workbook of a daily or monthly report (FR-EXP-02, SAD decision D-52), made to be read, sent on
 * and worked with in a spreadsheet: a Summary over all the series, the day or the month of each
 * series, each day over all the series, for a month each series' values day by day, and the notes.
 * Every sheet has one header row with units, one kind of value to a column, no merged cells and no
 * formulas; its cells hold the full values and show them with a fixed number of decimals. Totals are
 * on the Summary alone, so a filter or a pivot table of another sheet never counts one twice.
 *
 * The report says which cells of a sheet add up to which cell of another, and the read-back adds the
 * file's own cells up again. The native engine writes the same sheets
 * (crates/tracewell-engine/src/report_workbook.rs).
 */
import type { XlsxNumberFormat, XlsxWriteBook, XlsxWriteColumn, XlsxWriteValue } from '@tw/formats-xlsx';
import {
  isGeometryCell,
  type AuditEntry,
  type CellValue,
  type IsoUtc,
  type ProductionReport,
  type ReportFigures,
  type ReportedValue,
} from '@tw/model';
import type { WorkbookSheet } from './methane-workbook';
import { withUnit } from './profiles';
import type { ReportData } from './report-data';
import { kindOf, logSheet, type ExportWriters } from './writers';

/** A sheet of the report, with how its numbers are shown and its first columns kept in view. */
export interface ReportSheet extends WorkbookSheet {
  columns: XlsxWriteColumn[];
  rowFormats?: (XlsxNumberFormat | null)[][];
  /** Whether a filter covers its rows. */
  filtered: boolean;
  /** Its layout for reading and printing; none for a sheet that is only looked things up in. */
  page?: { frozenColumns: number };
}

/** Cells of a column, from one row to another, that add up to a cell of another sheet; rows count from the header, 0. */
export interface Addition {
  sheet: string;
  column: number;
  from: number;
  to: number;
  total: { sheet: string; row: number; column: number };
}

type Row = XlsxWriteValue[];

/** The most series columns a sheet keeps in view beside its dates: more would leave no room to scroll. */
const FROZEN_SERIES = 3;
/** The width of a note beside a row's values, where it wraps, and on the sheet of its own. */
const [NOTE_BESIDE, NOTE_ALONE] = [50, 70];

/** The name of a report's workbook in the package, for its day or month. */
export function reportFileName(settings: { period: 'day' | 'month'; of: string }): string {
  return settings.period === 'day' ? `daily-report-${settings.of}.xlsx` : `monthly-report-${settings.of}.xlsx`;
}

/** What a report is of, in words: 'daily report, 2026-12-05'. */
export function reportWords(settings: { period: 'day' | 'month'; of: string }): string {
  return `${settings.period === 'day' ? 'daily' : 'monthly'} report, ${settings.of}`;
}

const text = (header: string): XlsxWriteColumn => ({ header, kind: 'string' });
const date = (header: string): XlsxWriteColumn => ({ header, kind: 'date' });
const count = (header: string): XlsxWriteColumn => ({ header, kind: 'integer' });
const note = (width: number): XlsxWriteColumn => ({ header: 'Note', kind: 'string', width });

const fixed = (decimals: number | null): XlsxNumberFormat | null => (decimals === null ? null : { decimals });
const signed = (decimals: number | null): XlsxNumberFormat | null =>
  decimals === null ? null : { decimals, signed: true };

/** A mean is shown with one decimal more than the values it is of. */
const ofMean = (decimals: number | null) => (decimals === null ? null : decimals + 1);
/** The decimals of what a value comes to over the series: their sum, or their mean. */
const overSeries = (v: ReportedValue) => (v.adds ? v.decimals : ofMean(v.decimals));

/** How a value adds up, in words: over the series and the days, as far as the report has either. */
export function basisText(v: ReportedValue, series: boolean, amount = false): string {
  if (amount)
    return `The rate over each day's hours, added up over ${series ? 'the series and the days' : 'the days'}.`;
  if (v.as === 'mean') return `The mean over ${series ? 'the series and the days' : 'the days'}.`;
  if (v.as === 'last') {
    if (!series) return "The last day's value.";
    return `${v.adds ? 'Added up' : 'The mean'} over the series; over the days, the last day's.`;
  }
  if (v.amountUnit !== null)
    return series ? 'Added up over the series; the mean over the days.' : 'The mean over the days.';
  return `Added up over ${series ? 'the series and the days' : 'the days'}.`;
}

/** A cell of a sheet: empty text is an empty cell, which is how a workbook holds none. */
const held = (v: XlsxWriteValue): XlsxWriteValue => (v === '' ? null : v);

function cell(v: CellValue): XlsxWriteValue {
  // A geometry cannot name a series.
  return v !== null && typeof v === 'object' && isGeometryCell(v) ? null : held(v);
}

const seriesColumns = (r: ProductionReport): XlsxWriteColumn[] =>
  r.seriesColumns.map((c) => ({ header: withUnit(c.name, c.unit), kind: kindOf(c.type) }));

const frozen = (dates: number, r: ProductionReport) => ({
  frozenColumns: dates + Math.min(r.seriesColumns.length, FROZEN_SERIES),
});

interface Built {
  sheets: ReportSheet[];
  additions: Addition[];
}

/** A row of the Summary: a value, or the amounts of a rate, with the place of its value. */
interface SummaryRow {
  value: number;
  amount: boolean;
}

function summaryRows(r: ProductionReport): SummaryRow[] {
  return r.values.flatMap((v, i) => [
    { value: i, amount: false },
    ...(v.amountUnit === null ? [] : [{ value: i, amount: true }]),
  ]);
}

/** What a daily report's sheets say of a value from the first of the month: its total or its mean. */
const toDate = (f: ReportFigures) => f.total ?? f.mean;

function dailySummary(r: ProductionReport): ReportSheet {
  const rows: Row[] = [];
  const formats: (XlsxNumberFormat | null)[][] = [];
  const series = r.seriesColumns.length > 0;
  for (const { value: i, amount } of summaryRows(r)) {
    const [v, f] = [r.values[i] as ReportedValue, r.all[i] as ProductionReport['all'][number]];
    const day = amount ? (f.amount as NonNullable<ReportFigures['amount']>) : f;
    const rate = v.amountUnit !== null && !amount;
    const month = rate ? f.mean : toDate(f);
    rows.push([
      { date: r.settings.of },
      v.name,
      amount ? v.amountUnit : v.unit,
      basisText(v, series, amount),
      day.day,
      day.before,
      day.change,
      month,
      f.reporting,
      r.seriesCount - f.reporting,
    ]);
    const decimals = amount ? v.amountDecimals : overSeries(v);
    const toMonth = amount || (v.as === 'total' && !rate) ? decimals : ofMean(v.decimals);
    formats.push([
      null,
      null,
      null,
      null,
      fixed(decimals),
      fixed(decimals),
      signed(decimals),
      fixed(toMonth),
      null,
      null,
    ]);
  }
  return {
    name: 'Summary',
    columns: [
      date('Date'),
      text('Value'),
      text('Unit'),
      text('How it adds up'),
      { header: 'Day', kind: 'number' },
      { header: 'Day before', kind: 'number' },
      { header: 'Change', kind: 'number' },
      { header: 'Month to date', kind: 'number' },
      count('Reporting'),
      count('Not reporting'),
    ],
    rows,
    rowFormats: formats,
    filtered: true,
    page: { frozenColumns: 0 },
  };
}

function monthlySummary(r: ProductionReport): ReportSheet {
  const rows: Row[] = [];
  const formats: (XlsxNumberFormat | null)[][] = [];
  const series = r.seriesColumns.length > 0;
  for (const { value: i, amount } of summaryRows(r)) {
    const [v, f] = [r.values[i] as ReportedValue, r.all[i] as ProductionReport['all'][number]];
    const rate = v.amountUnit !== null && !amount;
    rows.push([
      { date: r.from },
      { date: r.to },
      v.name,
      amount ? v.amountUnit : v.unit,
      basisText(v, series, amount),
      rate ? null : f.total,
      amount ? null : f.mean,
      amount ? (f.amount as NonNullable<ReportFigures['amount']>).day : f.day,
      f.reporting,
      r.seriesCount - f.reporting,
    ]);
    const decimals = fixed(amount ? v.amountDecimals : overSeries(v));
    formats.push([null, null, null, null, null, decimals, fixed(ofMean(v.decimals)), decimals, null, null]);
  }
  return {
    name: 'Summary',
    columns: [
      date('From'),
      date('To'),
      text('Value'),
      text('Unit'),
      text('How it adds up'),
      { header: 'Total', kind: 'number' },
      { header: 'Mean per day', kind: 'number' },
      { header: 'Last day', kind: 'number' },
      count('Reporting'),
      count('Not reporting'),
    ],
    rows,
    rowFormats: formats,
    filtered: true,
    page: { frozenColumns: 0 },
  };
}

/** Each day over all the series. */
function days(r: ProductionReport, name: string): ReportSheet {
  return {
    name,
    columns: [
      date('Date'),
      ...r.values.flatMap((v): XlsxWriteColumn[] => [
        { header: withUnit(v.name, v.unit), kind: 'number', format: fixed(overSeries(v)) },
        ...amountColumn(v),
      ]),
      count('Reporting'),
      count('Not reporting'),
      count('Values missing'),
    ],
    rows: r.days.map((d) => [
      { date: d.date },
      ...d.values.flatMap((x, i) => (r.values[i]?.amountUnit == null ? [x.value] : [x.value, x.amount])),
      d.reporting,
      d.notReporting,
      d.valuesMissing,
    ]),
    filtered: true,
    page: { frozenColumns: 1 },
  };
}

function amountColumn(v: ReportedValue): XlsxWriteColumn[] {
  if (v.amountUnit === null) return [];
  return [{ header: withUnit(`${v.name}, amount`, v.amountUnit), kind: 'number', format: fixed(v.amountDecimals) }];
}

/** A series' total of a value over the report's days, a rate's in the unit of its amounts. */
function totalColumn(v: ReportedValue, what: string): XlsxWriteColumn {
  return {
    header: withUnit(`${v.name}, ${what}`, v.amountUnit ?? v.unit),
    kind: 'number',
    format: fixed(v.amountUnit === null ? v.decimals : v.amountDecimals),
  };
}

function meanColumn(v: ReportedValue, what: string): XlsxWriteColumn {
  return { header: withUnit(`${v.name}, ${what}`, v.unit), kind: 'number', format: fixed(ofMean(v.decimals)) };
}

/** Each series on a daily report's day, with its month to date. */
function daySheet(d: ReportData): ReportSheet {
  const r = d.report;
  const last = d.dates.length - 1;
  return {
    name: 'Day',
    columns: [
      date('Date'),
      ...seriesColumns(r),
      ...r.values.flatMap((v): XlsxWriteColumn[] => [
        { header: withUnit(v.name, v.unit), kind: 'number', format: fixed(v.decimals) },
        {
          header: withUnit(`${v.name}, change from the day before`, v.unit),
          kind: 'number',
          format: signed(v.decimals),
        },
        ...(v.as === 'last'
          ? []
          : [v.as === 'mean' ? meanColumn(v, 'mean of the month to date') : totalColumn(v, 'month to date')]),
      ]),
      count('Days missing, month to date'),
      count('Values missing, month to date'),
      note(NOTE_BESIDE),
    ],
    rows: d.lines.map((l, s) => [
      { date: r.settings.of },
      ...l.series.map(cell),
      ...l.values.flatMap((f, i) => [f.day, f.change, ...(r.values[i]?.as === 'last' ? [] : [toDate(f)])]),
      l.daysMissing,
      l.valuesMissing,
      d.aboutDay(s, last),
    ]),
    filtered: true,
    page: frozen(1, r),
  };
}

/** Each series over a monthly report's month. */
function monthSheet(d: ReportData): ReportSheet {
  const r = d.report;
  return {
    name: 'Month',
    columns: [
      date('From'),
      date('To'),
      ...seriesColumns(r),
      ...r.values.flatMap((v): XlsxWriteColumn[] => {
        if (v.as === 'last') {
          return [{ header: withUnit(`${v.name}, last day`, v.unit), kind: 'number', format: fixed(v.decimals) }];
        }
        const mean = meanColumn(v, 'mean per day');
        return v.as === 'mean' ? [mean] : [totalColumn(v, 'total'), mean];
      }),
      count('Days missing'),
      count('Values missing'),
      count('Days in part'),
      count('Days changed by hand'),
    ],
    rows: d.lines.map((l) => [
      { date: r.from },
      { date: r.to },
      ...l.series.map(cell),
      ...l.values.flatMap((f, i) => {
        const as = r.values[i]?.as;
        return as === 'mean' ? [f.mean] : as === 'last' ? [f.day] : [f.total, f.mean];
      }),
      l.daysMissing,
      l.valuesMissing,
      l.daysInPart,
      l.daysChanged,
    ]),
    filtered: true,
    page: frozen(2, r),
  };
}

/** Each series' values day by day over a month, a row for every day. */
function dailyValues(d: ReportData): ReportSheet {
  const r = d.report;
  return {
    name: 'Daily values',
    columns: [
      date('Date'),
      ...seriesColumns(r),
      ...r.values.flatMap((v): XlsxWriteColumn[] => [
        { header: withUnit(v.name, v.unit), kind: 'number', format: fixed(v.decimals) },
        ...amountColumn(v),
      ]),
      note(NOTE_BESIDE),
    ],
    rows: d.lines.flatMap((l, s) => {
      const named = l.series.map(cell);
      return d.dates.map((on, day): Row => {
        const { values, amounts } = d.onDay(s, day);
        return [
          { date: on },
          ...named,
          ...values.flatMap((x, i) => (r.values[i]?.amountUnit == null ? [x] : [x, amounts[i] ?? null])),
          d.aboutDay(s, day),
        ];
      });
    }),
    filtered: true,
    page: frozen(1, r),
  };
}

function notes(d: ReportData): ReportSheet {
  const r = d.report;
  return {
    name: 'Notes',
    columns: [...seriesColumns(r), text('Value'), date('From'), date('To'), count('Days'), note(NOTE_ALONE)],
    rows: d.notes.map((n) => [
      ...(n.series === null ? r.seriesColumns.map(() => null) : n.series.map(cell)),
      n.column === '' ? null : n.column,
      { date: n.from },
      { date: n.to },
      n.days,
      n.note,
    ]),
    filtered: true,
    page: { frozenColumns: 0 },
  };
}

/** The place of a value's first column on a sheet that gives each value `width(v)` columns, after `before` others. */
function placeOf(r: ProductionReport, value: number, before: number, width: (v: ReportedValue) => number): number {
  return r.values.slice(0, value).reduce((n, v) => n + width(v), before);
}

const summaryAt = (r: ProductionReport, value: number, amount: boolean) =>
  1 + summaryRows(r).findIndex((x) => x.value === value && x.amount === amount);

function daily(d: ReportData): Built {
  const r = d.report;
  const [each, all] = [daySheet(d), days(r, 'Month to date')];
  const [names, lines, dates] = [r.seriesColumns.length, d.lines.length, d.dates.length];
  const additions = r.values.flatMap((v, i): Addition[] => {
    if (!v.adds) return [];
    const at = placeOf(r, i, 1 + names, (x) => (x.as === 'last' ? 2 : 3));
    const row = summaryAt(r, i, false);
    const day = { sheet: 'Day', column: at, from: 1, to: lines, total: { sheet: 'Summary', row, column: 4 } };
    if (v.as !== 'total') return [day];
    const rate = v.amountUnit !== null;
    const total = { sheet: 'Summary', row: summaryAt(r, i, rate), column: 7 };
    const onDays = placeOf(r, i, 1, (x) => (x.amountUnit === null ? 1 : 2)) + (rate ? 1 : 0);
    return [
      day,
      { sheet: 'Day', column: at + 2, from: 1, to: lines, total },
      { sheet: 'Month to date', column: onDays, from: 1, to: dates, total },
    ];
  });
  return { sheets: [dailySummary(r), each, all, notes(d)], additions };
}

function monthly(d: ReportData): Built {
  const r = d.report;
  const [month, all, each] = [monthSheet(d), days(r, 'Days'), dailyValues(d)];
  const [names, lines, dates] = [r.seriesColumns.length, d.lines.length, d.dates.length];
  const additions = r.values.flatMap((v, i): Addition[] => {
    if (v.as !== 'total') return [];
    const rate = v.amountUnit !== null;
    const at = placeOf(r, i, 2 + names, (x) => (x.as === 'total' ? 2 : 1));
    const total = { sheet: 'Summary', row: summaryAt(r, i, rate), column: 5 };
    const perDay = (before: number) => placeOf(r, i, before, (x) => (x.amountUnit === null ? 1 : 2)) + (rate ? 1 : 0);
    return [
      { sheet: 'Month', column: at, from: 1, to: lines, total },
      { sheet: 'Days', column: perDay(1), from: 1, to: dates, total },
      ...d.lines.map((_, s) => ({
        sheet: 'Daily values',
        column: perDay(1 + names),
        from: 1 + s * dates,
        to: (s + 1) * dates,
        total: { sheet: 'Month', row: 1 + s, column: at },
      })),
    ];
  });
  return { sheets: [monthlySummary(r), month, all, each, notes(d)], additions };
}

/** What the Report sheet says of the report itself, before the export's own facts. */
export function reportFacts(d: ReportData): [string, string][] {
  const r = d.report;
  const series = r.seriesColumns.length > 0;
  const left = r.noteCount - d.notes.length;
  return [
    ['Report', `${reportWords(r.settings)}: the days ${r.from} to ${r.to}`],
    ['Series', series ? `${r.seriesCount}, named by ${r.seriesColumns.map((c) => c.name).join(', ')}` : 'one'],
    ...r.values.flatMap((v): [string, string][] => [
      ['Value', `${withUnit(v.name, v.unit)}: ${basisText(v, series)}`],
      ...(v.amountUnit === null
        ? []
        : [
            ['Value', `${withUnit(`${v.name}, amount`, v.amountUnit)}: ${basisText(v, series, true)}`] as [
              string,
              string,
            ],
          ]),
    ]),
    ['Rows read', `${r.rows}, of the days with rows from ${r.firstDay} to ${r.lastDay}`],
    ['Rows without a date', r.undated === 0 ? '0' : `${r.undated}, left out`],
    ...(left > 0
      ? [['Notes', `${r.noteCount}, of which the Notes sheet lists the first ${d.notes.length}`] as [string, string]]
      : []),
  ];
}

/** The sheets of a report's workbook in order, with what adds up to what across them. */
export function reportWorkbookSheets(d: ReportData, facts: [string, string][], audit: readonly AuditEntry[]): Built {
  const { sheets, additions } = d.report.settings.period === 'day' ? daily(d) : monthly(d);
  const log = logSheet(audit);
  return {
    sheets: [
      ...sheets,
      {
        name: 'Report',
        columns: [
          { header: 'Item', kind: 'string', width: 28 },
          { header: 'Value', kind: 'string', width: 100 },
        ],
        rows: facts.map((row) => row.map(held)),
        filtered: false,
        page: { frozenColumns: 0 },
      },
      { name: log.name, columns: log.columns, rows: [...log.rows].map((row) => row.map(held)), filtered: true },
    ],
    additions,
  };
}

export function writeReportWorkbook(
  sheets: readonly ReportSheet[],
  book: { created: IsoUtc; creator: string; title: string },
  writers: ExportWriters,
): Uint8Array {
  const written: XlsxWriteBook = {
    ...book,
    sheets: sheets.map(({ filtered, ...s }) => ({ ...s, freezeHeader: true, autoFilter: filtered })),
  };
  return writers.xlsx(written);
}
