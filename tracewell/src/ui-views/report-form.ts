/**
 * The report view's form (FR-EXP-02, SAD decision D-52): the day or the month, the date column, the
 * columns that name each series, and the values with how each adds up. Pure, so the view and the
 * tests share its rules: what it proposes for a dataset's output, how a column's values can add up,
 * and the settings it asks for. The engine has the last word on all of them.
 */
import {
  MAX_REPORT_VALUES,
  type AggregationMethod,
  type ColumnId,
  type ColumnSchema,
  type ProductionReport,
  type QuantityKind,
  type ReportBasis,
  type ReportSettings,
  type Step,
  type TableSchema,
} from '@tw/model';
import { timeColumns } from './resample-form';

export interface ReportForm {
  period: 'day' | 'month';
  /** The day and the month as typed; null until the analyst gives one, which asks for the last with a row. */
  day: string | null;
  month: string | null;
  date: ColumnId;
  series: ColumnId[];
  values: ReportSettings['values'];
}

type ResampleStep = Extract<Step, { kind: 'resample' }>;

const isNumber = (c: ColumnSchema) => c.type.value === 'number' || c.type.value === 'integer';
/** What a column measures, as its unit says it; null for one without a unit. */
const quantityOf = (c: ColumnSchema) => (c.unit.value === null ? null : c.quantity);
const isRate = (q: QuantityKind | null) => q?.endsWith('_rate') === true;

/** The quantities whose values are amounts, which add up over the series and the days. */
const AMOUNTS: ReadonlySet<QuantityKind> = new Set(['volume', 'std_volume', 'mass', 'energy', 'time']);
/** Lengths and areas can be added up too, when the analyst asks for it. */
const ADDABLE: ReadonlySet<QuantityKind> = new Set([...AMOUNTS, 'length', 'area']);

/** Names of what stands at a moment, such as a closing stock or a counter, rather than comes in over a day. */
const STANDING =
  /(^|[^a-z])(stocks?|inventor(y|ies)|closing|opening|cum|cumulative|counter|totali[sz]er|[miy]td)([^a-z]|$)/i;

/** Names of what production is reported by, such as a well, as a column of them is headed. */
const REPORTED_BY =
  /^(well|meter|tag|point|tank|separator|compressor|train|lease|battery|pad|platform|station|facility|site|field|asset)[\s_-]*(names?|no\.?|numbers?|tag)?$/i;

/** The ways a column's values can add up: to a total only when they are amounts, rates or of no known quantity. */
export function basesFor(c: ColumnSchema): ReportBasis[] {
  const q = quantityOf(c);
  return q === null || ADDABLE.has(q) || isRate(q) ? ['total', 'mean', 'last'] : ['mean', 'last'];
}

const isReportedBy = (c: ColumnSchema) => c.type.value === 'string' && REPORTED_BY.test(c.name);

const resampleOf = (steps: readonly Step[]) => steps.find((s): s is ResampleStep => s.kind === 'resample');

/** How a resample made a column of its output: null for a column it did not, or made for its own account. */
function methodOf(c: ColumnSchema, resample: ResampleStep | undefined): AggregationMethod | null {
  if (resample === undefined || c.derivedFrom?.step !== resample.id) return null;
  const made = resample.aggregations.find((a) => c.id === `${a.column}~agg-${a.method}`);
  return made?.method ?? null;
}

/**
 * How a column's values are first said to add up: an amount and a rate to a total, a stock or a
 * counter to its last value, and anything else to its mean. What a resample made goes by its method:
 * the day's sum, total, count or hours add up, and its least, greatest or first value does not.
 */
export function proposedBasis(c: ColumnSchema, steps: readonly Step[]): ReportBasis {
  const [q, method] = [quantityOf(c), methodOf(c, resampleOf(steps))];
  const total = basesFor(c).includes('total') ? 'total' : 'mean';
  switch (method) {
    case 'sum':
    case 'time_total':
    case 'count':
    case 'time_covered':
      return total;
    case 'min':
    case 'max':
    case 'first':
      return 'mean';
    case 'last':
      return 'last';
    case 'mean':
    case 'time_mean':
      return isRate(q) ? 'total' : 'mean';
    default:
      if (isRate(q)) return 'total';
      if (q === null || !AMOUNTS.has(q)) return 'mean';
      return STANDING.test(c.name) ? 'last' : 'total';
  }
}

/** The columns that can name a series beside the date column. */
export function seriesChoices(schema: TableSchema, date: ColumnId): ColumnSchema[] {
  return schema.columns.filter((c) => c.id !== date && c.type.value !== 'geometry');
}

/** The columns a report can give values of. */
export function valueChoices(schema: TableSchema): ColumnSchema[] {
  return schema.columns.filter(isNumber);
}

/**
 * The columns that name each series at first: those a resample was made by, or the ID columns. The
 * import takes a column for an ID when its values repeat, and a file of one day has each well once,
 * so without an ID column those headed as a well or a meter are.
 */
function initialSeries(schema: TableSchema, date: ColumnId, resample: ResampleStep | undefined): ColumnId[] {
  const choices = seriesChoices(schema, date);
  if (resample !== undefined) return choices.filter((c) => resample.by.includes(c.id)).map((c) => c.id);
  const ids = choices.filter((c) => c.role.value === 'id');
  return (ids.length > 0 ? ids : choices.filter(isReportedBy)).map((c) => c.id);
}

/**
 * Where the form starts: the day, the output's time column, a series for each well or meter, and
 * every measure up to the most a report gives. A resampled output's date is its periods. Null when
 * the output has no date.
 */
export function initialReport(schema: TableSchema, steps: readonly Step[]): ReportForm | null {
  const resample = resampleOf(steps);
  const times = timeColumns(schema);
  const date =
    times.find((c) => (resample === undefined ? c.role.value === 'time' : c.id === `${resample.time}~agg-period`)) ??
    times[0];
  if (date === undefined) return null;
  const series = initialSeries(schema, date.id, resample);
  const values = valueChoices(schema)
    .filter((c) => c.role.value === 'measure' && c.id !== date.id && !series.includes(c.id))
    // The rows behind each period are the resample's own account, not a value of the data.
    .filter((c) => resample === undefined || c.derivedFrom?.step !== resample.id || methodOf(c, resample) !== null)
    .slice(0, MAX_REPORT_VALUES)
    .map((c) => ({ column: c.id, as: proposedBasis(c, steps) }));
  return { period: 'day', day: null, month: null, date: date.id, series, values };
}

/** The analyst's form on the output as it is now: a change of the steps may have taken its columns away. */
export function formOn(form: ReportForm, schema: TableSchema, proposed: ReportForm): ReportForm {
  const ids = new Set(schema.columns.map((c) => c.id));
  const values = form.values.filter((v) => ids.has(v.column));
  return {
    ...form,
    date: ids.has(form.date) ? form.date : proposed.date,
    series: form.series.filter((c) => ids.has(c)),
    values: values.length > 0 ? values : proposed.values,
  };
}

/** The next column to name the series by: an ID first, then one headed as a well or a meter, then text. */
export function nextSeries(schema: TableSchema, form: ReportForm): ColumnId | null {
  const used = new Set([...form.series, ...form.values.map((v) => v.column)]);
  const free = seriesChoices(schema, form.date).filter((c) => !used.has(c.id));
  const isText = (c: ColumnSchema) => c.type.value === 'string';
  const next = free.find((c) => c.role.value === 'id') ?? free.find(isReportedBy) ?? free.find(isText) ?? free[0];
  return next?.id ?? null;
}

/** The next value to add, a measure first; null when every number column is used or the report is full. */
export function nextValue(
  schema: TableSchema,
  form: ReportForm,
  steps: readonly Step[],
): ReportSettings['values'][number] | null {
  if (form.values.length >= MAX_REPORT_VALUES) return null;
  const used = new Set([...form.series, ...form.values.map((v) => v.column)]);
  const free = valueChoices(schema).filter((c) => !used.has(c.id));
  const next = free.find((c) => c.role.value === 'measure') ?? free[0];
  return next === undefined ? null : { column: next.id, as: proposedBasis(next, steps) };
}

const monthOf = (day: string | null) => (day === null || day === '' ? null : day.slice(0, 7));
/** What the analyst gave for the period: a month not given is that of the day given. */
const givenOf = (f: ReportForm) => (f.period === 'day' ? f.day : (f.month ?? monthOf(f.day)));

/** The day or the month the form's field shows: the one given, else the last with a row, once a report has found it. */
export function shownOf(f: ReportForm, lastDay: string | null): string {
  return givenOf(f) ?? (f.period === 'day' ? lastDay : monthOf(lastDay)) ?? '';
}

/** The settings the form asks for: no day or month for the last one with a row. */
export function reportSettings(f: ReportForm): ReportSettings {
  const of = givenOf(f);
  return { period: f.period, of: of === '' ? null : of, date: f.date, series: f.series, values: f.values };
}

/** Whether a report is the one the form asks for now. */
export function isAsked(f: ReportForm, made: { asked: ReportSettings; report: ProductionReport }): boolean {
  const [{ of, ...now }, { of: asked, ...then }] = [reportSettings(f), made.asked];
  return (of === asked || of === made.report.settings.of) && JSON.stringify(now) === JSON.stringify(then);
}
