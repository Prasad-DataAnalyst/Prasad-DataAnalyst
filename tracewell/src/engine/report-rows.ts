/**
 * What a daily or monthly report reads (SAD decision D-52): its settings checked against the
 * dataset's output, the days it covers, and each series' value on each of them with what is behind
 * it. The output must have one row for each series and day; anything else is refused with the way to
 * get there. report.ts makes the figures of what is read here. The native engine (report_rows.rs)
 * reads the rows in the same order and refuses with the same texts.
 */
import {
  EngineError,
  MAX_REPORT_SERIES,
  MAX_REPORT_VALUES,
  isDateText,
  tx,
  type AuditSeq,
  type CellValue,
  type ColumnId,
  type ColumnSchema,
  type Msg,
  type ReportBasis,
  type ReportSettings,
  type Step,
} from '@tw/model';
import { addDays, buildOutputView, intervalWord, periodCells, timeWeighted } from '@tw/steps';
import type { View } from '@tw/table';
import { getUnit, rateParts } from '@tw/units';
import { cellText, keyOf } from './compare';
import { ADDABLE, finite, isPartial, readingsOf, type Readings } from './compared-values';
import type { JobContext } from './jobs';
import type { DatasetState } from './state';
import { requireVisibleColumn } from './windows';

const BASES: readonly ReportBasis[] = ['total', 'mean', 'last'];
const MS_PER_DAY = 86_400_000;

export function invalid(message: string | Msg, fix: string | Msg): EngineError {
  return new EngineError('INVALID_INPUT', message, fix);
}

// ---------------------------------------------------------------------------------------------
// The settings

/** The settings of a request, checked for their form. */
export function readSettings(raw: unknown): ReportSettings {
  const s = (raw ?? {}) as Partial<Record<keyof ReportSettings, unknown>>;
  const { period, of, date, series, values } = s;
  if (period !== 'day' && period !== 'month') {
    throw invalid(tx`The report's period is not a day or a month.`, tx`Choose a daily or a monthly report.`);
  }
  if (period === 'day' && of !== null && !(typeof of === 'string' && isDateText(of))) {
    throw invalid(
      tx`The day ${JSON.stringify(of) ?? String(of)} is not a date written YYYY-MM-DD.`,
      tx`Give the day of the report, or none for the last day with a row.`,
    );
  }
  if (period === 'month' && of !== null && !(typeof of === 'string' && isDateText(`${of}-01`))) {
    throw invalid(
      tx`The month ${JSON.stringify(of) ?? String(of)} is not a month written YYYY-MM.`,
      tx`Give the month of the report, or none for the last month with a row.`,
    );
  }
  if (!Array.isArray(series) || series.some((c) => typeof c !== 'string')) {
    throw invalid(
      tx`The series columns are not a list of column IDs.`,
      tx`Give the columns that tell series apart, or none.`,
    );
  }
  const malformed = () =>
    invalid(
      tx`The report's values are not a list of a number column and how it adds up each.`,
      tx`Give each value as a number column with total, mean or last.`,
    );
  if (!Array.isArray(values)) throw malformed();
  if (values.length === 0) throw invalid(tx`Choose at least one value to report.`, tx`Add a number column.`);
  const read = (values as unknown[]).map((v) => {
    const { column, as } = (v ?? {}) as { column?: unknown; as?: unknown };
    if (typeof column !== 'string' || !(BASES as readonly unknown[]).includes(as)) throw malformed();
    return { column, as: as as ReportBasis };
  });
  if (read.length > MAX_REPORT_VALUES) {
    throw invalid(
      tx`A report gives at most ${MAX_REPORT_VALUES} values of each series, and this one asks for ${read.length}.`,
      tx`Choose fewer values, or make a second report of the others.`,
    );
  }
  return {
    period,
    of: of as string | null,
    date: typeof date === 'string' ? date : '',
    series: series as ColumnId[],
    values: read,
  };
}

/** A value of the report with what its figures need. */
export interface Value {
  column: ColumnSchema;
  as: ReportBasis;
  adds: boolean;
  /** For a rate that is totalled: the unit of its amounts, and the milliseconds of its unit of time. */
  rate: { amount: string; perMs: number } | null;
}

function checkValue(column: ColumnSchema, as: ReportBasis): Value {
  const unit = column.unit.value;
  if (column.type.value !== 'number' && column.type.value !== 'integer') {
    throw invalid(tx`${column.name} is not a number column, so it cannot be reported.`, tx`Choose a number column.`);
  }
  const quantity = unit === null ? undefined : getUnit(unit)?.quantity;
  const parts = unit === null ? null : rateParts(unit);
  const amounts = quantity === undefined || ADDABLE.has(quantity);
  if (as === 'total' && !amounts && parts === null) {
    throw invalid(
      tx`${column.name} is in ${unit}, and values in ${unit} do not add up to a total.`,
      tx`Report the mean or the last value of ${column.name} instead.`,
    );
  }
  return {
    column,
    as,
    adds: as === 'total' || (as === 'last' && amounts),
    rate: as === 'total' && parts !== null ? { amount: parts.amount.code, perMs: parts.perMs } : null,
  };
}

/** The columns a report reads, checked against the output's. */
export interface Columns {
  date: ColumnSchema;
  series: ColumnSchema[];
  values: Value[];
}

export function checkColumns(ds: DatasetState, view: View, s: ReportSettings): Columns {
  const date = requireVisibleColumn(view, s.date);
  if (date.type.value !== 'date' && date.type.value !== 'datetime') {
    throw invalid(
      tx`${date.name} is not a date or date-time column, so it cannot say which day a row is of.`,
      tx`Choose a date or date-time column.`,
    );
  }
  const named = new Set<ColumnId>();
  const series = s.series.map((id) => {
    const c = requireVisibleColumn(view, id);
    if (c.id === date.id) {
      throw invalid(
        tx`${c.name} is the date column, so it cannot also name the series.`,
        tx`Choose other series columns.`,
      );
    }
    if (c.type.value === 'geometry') {
      throw invalid(
        tx`${c.name} holds geometries, which do not name a series.`,
        tx`Choose a column such as the well or the meter.`,
      );
    }
    if (named.has(id))
      throw invalid(tx`${c.name} is named twice as a series column.`, tx`Name each series column once.`);
    named.add(id);
    return c;
  });
  const reported = new Set<ColumnId>();
  const values = s.values.map((v) => {
    const c = requireVisibleColumn(view, v.column);
    if (named.has(c.id)) {
      throw invalid(
        tx`${c.name} names the series, so it cannot also be a value of the report.`,
        tx`Report it as a value or name the series by it, not both.`,
      );
    }
    if (reported.has(c.id)) throw invalid(tx`${c.name} is reported twice.`, tx`Report each value once.`);
    reported.add(c.id);
    return checkValue(c, v.as);
  });
  const resample = view.dataset === ds.dataset ? undefined : ds.steps.find((x) => x.kind === 'resample');
  if (resample?.kind === 'resample' && resample.interval !== 'day') {
    throw invalid(
      tx`The output is resampled by ${intervalWord(resample.interval)}, and a report needs one row for each day.`,
      tx`Remove step ${resample.id}, then resample by the day.`,
    );
  }
  return { date, series, values };
}

// ---------------------------------------------------------------------------------------------
// The days

/** The day a row is of, or null for a row without a date; a time that is not midnight is refused. */
export function dayOf(v: CellValue, column: ColumnSchema): string | null {
  if (v === null || typeof v !== 'object') return null;
  if ('date' in v) return v.date;
  if (!('datetime' in v)) return null;
  if (!v.datetime.endsWith('T00:00:00.000Z')) {
    throw invalid(
      tx`${column.name} holds times of the day, such as ${v.datetime}, and a report needs one row for each day.`,
      tx`Resample by the day first, with the hour and the time zone each day starts at.`,
    );
  }
  return v.datetime.slice(0, 10);
}

/** What a report covers. */
export interface Period {
  of: string;
  /** The days of the report, in order. */
  dates: string[];
  /** The days read: those, after the day before the report's when it lies in the month before. */
  read: string[];
  /** The place in `read` of the day the report is of, or its month's last, and of the day before a daily one's. */
  day: number;
  before: number | null;
}

function monthDays(month: string): string[] {
  const dates = [`${month}-01`];
  for (;;) {
    const next = addDays(dates[dates.length - 1] as string, 1);
    if (next === null || next.slice(0, 7) !== month) return dates;
    dates.push(next);
  }
}

export function periodOf(s: ReportSettings, last: string): Period {
  if (s.period === 'month') {
    const of = s.of ?? last.slice(0, 7);
    const dates = monthDays(of);
    return { of, dates, read: dates, day: dates.length - 1, before: null };
  }
  const of = s.of ?? last;
  const dates = monthDays(of.slice(0, 7)).filter((d) => d <= of);
  const outside = dates.length === 1 ? addDays(of, -1) : null;
  const read = outside === null ? dates : [outside, ...dates];
  return { of, dates, read, day: read.length - 1, before: read.length > 1 ? read.length - 2 : null };
}

// ---------------------------------------------------------------------------------------------
// The rows

/** What is known of one series: its rows, values and amounts on each day read, and what is behind them. */
export class Series {
  /** Whether it has a row on each day. */
  readonly rows: boolean[];
  /** Each day's values, one after another; NaN where there is none. */
  readonly values: Float64Array;
  /** The amounts of the rates that are totalled, in the same places. */
  readonly amounts: Float64Array;
  /** What the resampled output says of the readings behind the values that are not simply of a whole day. */
  readonly behind = new Map<number, Readings>();
  /** The entries that changed each column's cells by hand, by day and the column's place in a note. */
  readonly changed = new Map<number, AuditSeq[]>();

  constructor(
    readonly key: CellValue[],
    days: number,
    private readonly width: number,
    private readonly noted: number,
  ) {
    this.rows = Array.from({ length: days }, () => false);
    this.values = new Float64Array(days * width).fill(NaN);
    this.amounts = new Float64Array(days * width).fill(NaN);
  }

  at(day: number, value: number): number {
    return day * this.width + value;
  }

  value(day: number, value: number): number | null {
    const v = this.values[this.at(day, value)] as number;
    return Number.isNaN(v) ? null : v;
  }

  amount(day: number, value: number): number | null {
    const v = this.amounts[this.at(day, value)] as number;
    return Number.isNaN(v) ? null : v;
  }

  /** Whether it has at least one of the values on a day. */
  reports(day: number): boolean {
    for (let v = 0; v < this.width; v++) if (this.value(day, v) !== null) return true;
    return false;
  }

  /** Notes that `seq` changed a cell of the column at `place` on a day. */
  change(day: number, place: number, seq: AuditSeq): void {
    const at = day * this.noted + place;
    const seqs = this.changed.get(at);
    if (seqs === undefined) this.changed.set(at, [seq]);
    else if (!seqs.includes(seq)) seqs.push(seq);
  }

  changes(day: number, place: number): AuditSeq[] {
    return (this.changed.get(day * this.noted + place) ?? []).sort((a, b) => a - b);
  }
}

/** The dataset's cells that were changed by hand and are behind a column of the output. */
interface Sources {
  /** The column's place in a note: the date column, the series columns, then the values. */
  place: number;
  columns: ColumnId[];
}

export function readRows(
  ds: DatasetState,
  view: View,
  columns: Columns,
  period: Period,
  ctx: JobContext | undefined,
): { series: Series[]; rows: number } {
  const { date, values } = columns;
  const places = new Map(period.read.map((d, i) => [d, i]));
  const last = period.read[period.read.length - 1] as string;
  const all = new Map<string, Series>();
  const noted = 1 + columns.series.length + values.length;
  const resampled = view.dataset !== ds.dataset;
  const hours = hoursView(ds, view, values);
  const readings = values.map(({ column: c }) =>
    readingsOf(ds, view, { id: c.id, name: c.name, type: c.type.value, unit: c.unit.value }, hours),
  );
  const edited = new Set([...ds.overlay.entries()].map((e) => e.columnId));
  // The columns behind each one that have a cell changed by hand. A resampled output's rows are not
  // the dataset's: its edited readings are placed in the rows they are part of afterwards.
  const sources: Sources[] = resampled
    ? []
    : [date, ...columns.series, ...values.map((v) => v.column)]
        .map((c, place) => ({ place, columns: view.sources(c.id).filter((id) => edited.has(id)) }))
        .filter((x) => x.columns.length > 0);
  const step = edited.size === 0 ? null : resampleOf(ds, view);
  const made = new Map<string, { one: Series; day: number }>();
  let rows = 0;
  for (const r of view.rows()) {
    const on = dayOf(view.value(r, date.id), date);
    if (on === null || on > last) continue;
    const key = columns.series.map((c) => view.value(r, c.id));
    const k = keyOf(key);
    let one = all.get(k);
    if (one === undefined) {
      if (all.size === MAX_REPORT_SERIES) {
        throw invalid(
          tx`The rows are of more than ${MAX_REPORT_SERIES} series, the most a report has.`,
          tx`Name the series by columns such as the well or the meter, or filter the rows first.`,
        );
      }
      one = new Series(key, period.read.length, values.length, noted);
      all.set(k, one);
    }
    const day = places.get(on);
    if (day === undefined) continue;
    rows += 1;
    if (rows % 10_000 === 0) ctx?.checkCancelled();
    if (one.rows[day] === true) {
      const named = key.map(cellText).join(', ');
      const fix = tx`Name the series by more columns, exclude the rows that repeat, or resample by the day first.`;
      throw columns.series.length === 0
        ? invalid(tx`There is more than one row on ${on}, and a report needs one row for each day.`, fix)
        : invalid(tx`${named} has more than one row on ${on}, and a report needs one row for each day.`, fix);
    }
    one.rows[day] = true;
    values.forEach((v, i) => {
      const cell = view.value(r, v.column.id);
      const at = (one as Series).at(day, i);
      const behind = readings[i]?.(r) ?? null;
      if (behind !== null && (!behind.read || isPartial(behind))) (one as Series).behind.set(at, behind);
      if (typeof cell !== 'number') return;
      (one as Series).values[at] = finite(cell) ?? NaN;
      if (v.rate !== null) {
        // The time the rate holds for: the hours with a value when they are known, else the day's.
        const ms = behind?.covered ?? behind?.length ?? MS_PER_DAY;
        (one as Series).amounts[at] = finite(cell * (ms / v.rate.perMs)) ?? NaN;
      }
    });
    for (const s of sources) {
      for (const id of s.columns) {
        const edit = ds.overlay.get(r, id);
        if (edit !== undefined) one.change(day, s.place, edit.seq);
      }
    }
    if (step !== null) {
      made.set(keyOf([...step.by, `${step.time}~agg-period`].map((c) => view.value(r, c))), { one, day });
    }
  }
  if (step !== null) changedReadings(ds, step, columns, made);
  return { series: [...all.values()], rows };
}

type Resample = Extract<Step, { kind: 'resample' }>;

/** The step that made a resampled output; null when the output's rows are the dataset's. */
function resampleOf(ds: DatasetState, view: View): Resample | null {
  if (view.dataset === ds.dataset) return null;
  return ds.steps.find((x): x is Resample => x.kind === 'resample') ?? null;
}

/**
 * Where to read the hours with a value behind the report's values: the output, or, where its resample
 * weighed a column by time and did not give those hours, the same resample made for them alone, whose
 * rows are the same. So what a rate comes to does not hang on the columns the resample was asked for.
 */
function hoursView(ds: DatasetState, view: View, values: readonly Value[]): View {
  const step = resampleOf(ds, view);
  if (step === null) return view;
  const reported = new Set(values.map(({ column: { derivedFrom: d } }) => (d?.step === step.id ? d.column : null)));
  const weighed = step.aggregations.filter((a) => timeWeighted(a.method) && reported.has(a.column));
  const columns = [...new Set(weighed.map((a) => a.column))];
  const given = new Set(weighed.filter((a) => a.method === 'time_covered').map((a) => a.column));
  if (columns.every((c) => given.has(c))) return view;
  const hours = { ...step, aggregations: columns.map((column) => ({ column, method: 'time_covered' as const })) };
  return buildOutputView(ds.dataset, {
    overlay: ds.overlay,
    excluded: ds.excluded,
    steps: ds.steps.map((x) => (x === step ? hours : x)),
    joins: ds.joins,
  });
}

/**
 * Marks the rows of a resampled output that hold a reading changed by hand: each edited row of the
 * dataset is placed in its period and series as the resample places it. `made` has the output's rows
 * by their series and period.
 */
function changedReadings(
  ds: DatasetState,
  step: Resample,
  columns: Columns,
  made: ReadonlyMap<string, { one: Series; day: number }>,
): void {
  const before = buildOutputView(ds.dataset, {
    overlay: ds.overlay,
    excluded: ds.excluded,
    steps: ds.steps.filter((x) => x !== step),
    joins: ds.joins,
  });
  // A column the resample made comes from the one its schema names; a series column is as it was.
  const behind = (c: ColumnSchema) => (c.derivedFrom?.step === step.id ? c.derivedFrom.column : c.id);
  const sources = [columns.date, ...columns.series, ...columns.values.map((v) => v.column)].map(
    (c) => new Set(before.sources(behind(c))),
  );
  const cellOf = periodCells(step);
  for (const { rowId, columnId, seq } of ds.overlay.entries()) {
    if (before.indexOf(rowId) < 0) continue;
    const key = [...step.by.map((c) => before.value(rowId, c)), cellOf(before.value(rowId, step.time))];
    const row = made.get(keyOf(key));
    if (row === undefined) continue;
    sources.forEach((s, place) => {
      if (s.has(columnId)) row.one.change(row.day, place, seq);
    });
  }
}
