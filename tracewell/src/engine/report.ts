/**
 * Daily and monthly reports (FR-EXP-02, SAD decision D-52): the figures of each series of a
 * dataset's output on a day with its month to date, or over a month, and what a reader should know
 * of them. report-rows.ts reads the rows. The native engine (production_report.rs) adds in the same
 * order, so both give the same doubles, texts and notes.
 *
 * Totals are of the values as they are, and only what is shown is rounded, as a regulator has
 * volumes totalled before the total is rounded (AER Directive 017, September 2026, section 6.3.2).
 * The figures are those its section 4.3.6 has a daily and a monthly report of a meter give: the
 * day's flow and the flow accumulated, the hours, and a flag on every value estimated or changed.
 */
import type { ReportData, SeriesDay } from '@tw/export';
import {
  MAX_REPORT_LISTED,
  MAX_REPORT_NOTES,
  canonicalNumber,
  textOf,
  tx,
  type AuditSeq,
  type CellValue,
  type Msg,
  type ReportDay,
  type ReportFigures,
  type ReportLine,
  type ReportNote,
  type ReportRequest,
  type ReportedValue,
} from '@tw/model';
import { finite, hoursText } from './compared-values';
import { datasetOf } from './decisions';
import type { JobContext } from './jobs';
import {
  checkColumns,
  dayOf,
  invalid,
  periodOf,
  readRows,
  readSettings,
  type Period,
  type Series,
  type Value,
} from './report-rows';
import type { ProjectState } from './state';
import { outputView } from './views';

/** The entries a note names one by one; it gives the first and the last of more. */
const NAMED_ENTRIES = 10;

// ---------------------------------------------------------------------------------------------
// The figures

/** Values added up in order; those that are missing are left out. */
class Sum {
  n = 0;
  private of = 0;

  add(v: number | null): void {
    if (v === null) return;
    this.n += 1;
    this.of += v;
  }

  /** Takes up another sum, as one number of as many values. */
  take(other: Sum): void {
    this.n += other.n;
    this.of += other.of;
  }

  total(): number | null {
    return this.n === 0 ? null : finite(this.of);
  }

  over(n: number): number | null {
    return this.n === 0 || n === 0 ? null : finite(this.of / n);
  }
}

const less = (a: number | null, b: number | null) => (a === null || b === null ? null : finite(a - b));

/** A value's figures on the report's day and the day before, from the values on each day read. */
function dayFigures(
  value: Value,
  period: Period,
  on: (day: number) => { value: number | null; amount: number | null },
): Pick<ReportFigures, 'day' | 'before' | 'change' | 'amount'> {
  const day = on(period.day);
  const before = period.before === null ? { value: null, amount: null } : on(period.before);
  return {
    day: day.value,
    before: before.value,
    change: less(day.value, before.value),
    amount:
      value.rate === null ? null : { day: day.amount, before: before.amount, change: less(day.amount, before.amount) },
  };
}

/** What adding and converting doubles may leave over of a number, as a share of it: no digit of its own. */
const LEFT_OVER = 1e-12;

/**
 * The decimals numbers are shown with: the fewest, up to three, that show every one as it is, and for
 * numbers that need more, as many as give the largest six significant digits. Null when no fixed
 * number of decimals suits them, as they are very large or very small.
 */
export function decimalsFor(values: Iterable<number>): number | null {
  const scales = [1, 10, 100, 1000];
  let [need, largest] = [0, 0];
  for (const v of values) {
    const x = Math.abs(v);
    largest = Math.max(largest, x);
    while (need < scales.length) {
      const scaled = x * (scales[need] as number);
      if (Math.abs(scaled - Math.floor(scaled + 0.5)) <= LEFT_OVER * Math.max(1, scaled)) break;
      need += 1;
    }
  }
  if (largest === 0) return 0;
  const magnitude = magnitudeOf(largest);
  if (magnitude < -5) return null;
  if (need < scales.length) return need;
  return magnitude > 14 ? null : Math.max(0, 5 - magnitude);
}

/** The power of ten of a number's first digit: 2 for 123.4 and -3 for 0.0012. */
function magnitudeOf(v: number): number {
  const [digits, power] = canonicalNumber(v).split('e') as [string, string | undefined];
  const [whole, part = ''] = digits.split('.') as [string, string | undefined];
  const first = whole === '0' ? -1 - part.search(/[1-9]/) : whole.length - 1;
  return first + Number(power ?? 0);
}

// ---------------------------------------------------------------------------------------------
// The notes

/** Something to know of a series on one day: of the column at `place` in a note, or of the row. */
interface Remark {
  kind: ReportNote['kind'];
  place: number | null;
  text: Msg;
}

function changedText(seqs: readonly AuditSeq[]): Msg {
  if (seqs.length === 1) return tx`Changed by hand in entry ${seqs[0] as number} of the log.`;
  if (seqs.length <= NAMED_ENTRIES) return tx`Changed by hand in entries ${seqs.join(', ')} of the log.`;
  const [first, last] = [seqs[0] as number, seqs[seqs.length - 1] as number];
  return tx`Changed by hand in ${seqs.length} entries of the log, from ${first} to ${last}.`;
}

/** What a reader should know of a series' figures on one day read, in the order its columns are listed. */
function remarksOf(one: Series, day: number, seriesColumns: number, values: number): Remark[] {
  if (one.rows[day] !== true) return [{ kind: 'no-row', place: null, text: tx`There is no row.` }];
  const out: Remark[] = [];
  const reports = one.reports(day);
  if (!reports) {
    let unread = false;
    for (let v = 0; v < values; v++) unread ||= one.behind.get(one.at(day, v))?.read === false;
    const text = unread ? tx`There is no reading on the day.` : tx`The row has none of the values.`;
    out.push({ kind: 'no-value', place: null, text });
  }
  const changed = (place: number) => {
    const seqs = one.changes(day, place);
    if (seqs.length > 0) out.push({ kind: 'changed', place, text: changedText(seqs) });
  };
  const first = 1 + seriesColumns;
  for (let place = 0; place < first; place++) changed(place);
  for (let v = 0; v < values; v++) {
    const place = first + v;
    const behind = one.behind.get(one.at(day, v));
    if (reports && one.value(day, v) === null) {
      out.push({ kind: 'no-value', place, text: tx`There is no value.` });
    } else if (reports && behind !== undefined && !behind.read) {
      out.push({
        kind: 'held',
        place,
        text: tx`There is no reading on the day; the value comes from those around it.`,
      });
    } else if (reports && behind !== undefined) {
      const [covered, length] = [hoursText(behind.covered as number), hoursText(behind.length as number)];
      out.push({ kind: 'part', place, text: tx`${covered} of the ${length} hours have a value.` });
    }
    changed(place);
  }
  return out;
}

/** Notes in order, those that say the same of days in a row made one. */
class Notes {
  readonly listed: ReportNote[] = [];
  count = 0;

  constructor(
    private readonly dates: readonly string[],
    private readonly names: readonly string[],
  ) {}

  /** Adds what there is to know of a series, or of all of them, on each day read. */
  add(series: CellValue[] | null, remarks: (day: number) => Remark[]): void {
    const open = new Map<string, { note: ReportNote; day: number }>();
    this.dates.forEach((date, day) => {
      for (const { kind, place, text } of remarks(day)) {
        const key = `${kind} ${String(place)} ${text.text}`;
        const run = open.get(key);
        if (run?.day === day - 1) {
          run.day = day;
          run.note.to = date;
          run.note.days += 1;
          continue;
        }
        const column = place === null ? null : (this.names[place] as string);
        const note = { kind, series, column, from: date, to: date, days: 1, note: text.text, noteText: textOf(text) };
        open.set(key, { note, day });
        this.count += 1;
        if (this.listed.length < MAX_REPORT_NOTES) this.listed.push(note);
      }
    });
  }
}

// ---------------------------------------------------------------------------------------------
// The report

/** Works out a report: what the screen shows of it, and what its workbook is written from. */
export function workOutReport(state: ProjectState, req: ReportRequest, ctx?: JobContext): ReportData {
  const ds = datasetOf(state, typeof req?.datasetId === 'string' ? req.datasetId : '');
  const settings = readSettings(req.settings);
  const view = outputView(ds);
  const columns = checkColumns(ds, view, settings);
  const { date, values } = columns;

  let [firstDay, lastDay, undated] = ['', '', 0];
  for (const r of view.rows()) {
    const on = dayOf(view.value(r, date.id), date);
    if (on === null) undated += 1;
    else {
      if (firstDay === '' || on < firstDay) firstDay = on;
      if (on > lastDay) lastDay = on;
    }
  }
  if (firstDay === '') {
    throw invalid(
      tx`No row of the output has a date in ${date.name}.`,
      tx`Choose the column that says which day each row is of, or look at the filters.`,
    );
  }
  ctx?.checkCancelled();
  const period = periodOf(settings, lastDay);
  const { series, rows } = readRows(ds, view, columns, period, ctx);
  const offset = period.read.length - period.dates.length;
  const first = settings.period === 'day' ? period.day : offset;
  const days = period.dates.map((_, i) => i + offset);
  if (!series.some((x) => x.rows.some((has, d) => has && d >= first))) {
    const spans = tx`The rows are of days from ${firstDay} to ${lastDay}; choose one with rows.`;
    throw settings.period === 'day'
      ? invalid(tx`There is no row on ${period.of}.`, spans)
      : invalid(tx`There is no row in ${period.of}.`, spans);
  }
  ctx?.checkCancelled();

  // Each value over the series on each day read, the series in order.
  const over = period.read.map((_, d) =>
    values.map((_v, v) => {
      const [value, amount] = [new Sum(), new Sum()];
      for (const one of series) {
        value.add(one.value(d, v));
        amount.add(one.amount(d, v));
      }
      return { value, amount };
    }),
  );
  const onDay = (d: number, v: number) => {
    const { value, amount } = (over[d] as (typeof over)[number])[v] as { value: Sum; amount: Sum };
    return {
      value: (values[v] as Value).adds ? value.total() : value.over(value.n),
      amount: values[v]?.rate == null ? null : amount.total(),
    };
  };

  const remarks = (one: Series, d: number) => remarksOf(one, d, columns.series.length, values.length);
  const all = values.map(() => ({ value: new Sum(), total: new Sum(), reporting: 0 }));
  const lines = series.map((one): ReportLine => {
    const figures = values.map((value, v): ReportFigures => {
      const [sum, amounts] = [new Sum(), new Sum()];
      for (const d of days) {
        sum.add(one.value(d, v));
        amounts.add(one.amount(d, v));
      }
      const totalled = value.rate === null ? sum : amounts;
      const together = all[v] as (typeof all)[number];
      together.value.take(sum);
      if (value.as === 'total') together.total.add(totalled.total());
      if (settings.period === 'day' ? one.value(period.day, v) !== null : sum.n > 0) together.reporting += 1;
      return {
        ...dayFigures(value, period, (d) => ({ value: one.value(d, v), amount: one.amount(d, v) })),
        total: value.as === 'total' ? totalled.total() : null,
        mean: value.as === 'last' ? null : sum.over(sum.n),
      };
    });
    const line = { series: one.key, values: figures, daysMissing: 0, valuesMissing: 0, daysInPart: 0, daysChanged: 0 };
    for (const d of days) {
      if (one.reports(d)) line.valuesMissing += values.filter((_, v) => one.value(d, v) === null).length;
      else line.daysMissing += 1;
      const said = new Set(remarks(one, d).map((x) => x.kind));
      if (said.has('part') || said.has('held')) line.daysInPart += 1;
      if (said.has('changed')) line.daysChanged += 1;
    }
    return line;
  });
  ctx?.checkCancelled();

  const together = values.map((value, v): ReportFigures & { reporting: number } => {
    const { value: sum, total, reporting } = all[v] as (typeof all)[number];
    // A total's mean is per day: over the days on which any series has a value.
    const n = value.as === 'total' ? days.filter((d) => (over[d]?.[v]?.value.n ?? 0) > 0).length : sum.n;
    return {
      ...dayFigures(value, period, (d) => onDay(d, v)),
      total: value.as === 'total' ? total.total() : null,
      mean: value.as === 'last' ? null : sum.over(n),
      reporting,
    };
  });
  const perDay = days.map((d, i): ReportDay => {
    const reporting = series.filter((one) => one.reports(d));
    return {
      date: period.dates[i] as string,
      values: values.map((_, v) => onDay(d, v)),
      reporting: reporting.length,
      notReporting: series.length - reporting.length,
      valuesMissing: reporting.reduce((n, one) => n + values.filter((_, v) => one.value(d, v) === null).length, 0),
    };
  });

  const names = [date.name, ...columns.series.map((c) => c.name), ...values.map((v) => v.column.name)];
  const notes = new Notes(period.read, names);
  const empty = period.read.map((_, d) => !series.some((one) => one.rows[d] === true));
  const none = columns.series.length === 0 ? tx`There is no row.` : tx`No series has a row.`;
  notes.add(null, (d) => (empty[d] === true ? [{ kind: 'no-rows', place: null, text: none }] : []));
  for (const one of series) notes.add(one.key, (d) => (empty[d] === true ? [] : remarks(one, d)));
  ctx?.checkCancelled();

  const shown = function* (of: 'values' | 'amounts', v: number) {
    for (const one of series) {
      for (let d = 0; d < period.read.length; d++) {
        const x = one[of][one.at(d, v)] as number;
        if (!Number.isNaN(x)) yield x;
      }
    }
  };
  const reported = values.map((value, v): ReportedValue => ({
    column: value.column.id,
    name: value.column.name,
    unit: value.column.unit.value,
    as: value.as,
    adds: value.adds,
    amountUnit: value.rate?.amount ?? null,
    decimals: decimalsFor(shown('values', v)),
    amountDecimals: value.rate === null ? null : decimalsFor(shown('amounts', v)),
  }));
  return {
    report: {
      datasetId: ds.id,
      name: ds.dataset.schema.name,
      settings: { ...settings, of: period.of },
      from: period.dates[0] as string,
      to: period.dates[period.dates.length - 1] as string,
      firstDay,
      lastDay,
      rows,
      undated,
      seriesColumns: columns.series.map((c) => ({
        column: c.id,
        name: c.name,
        type: c.type.value,
        unit: c.unit.value,
      })),
      values: reported,
      seriesCount: series.length,
      all: together,
      lines: lines.slice(0, MAX_REPORT_LISTED),
      days: perDay,
      notes: notes.listed.slice(0, MAX_REPORT_LISTED),
      noteCount: notes.count,
    },
    dates: period.dates,
    lines,
    notes: notes.listed,
    onDay: (s, d): SeriesDay => {
      const one = series[s] as Series;
      return {
        values: values.map((_, v) => one.value(d + offset, v)),
        amounts: values.map((_, v) => one.amount(d + offset, v)),
      };
    },
    aboutDay: (s, d) => {
      const said = remarks(series[s] as Series, d + offset).map(({ place, text }) =>
        place === null ? text.text : `${names[place] as string}: ${text.text}`,
      );
      return said.length === 0 ? null : said.join(' ');
    },
  };
}
