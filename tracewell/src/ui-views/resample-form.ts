/**
 * The resample dialog's form (FR-PRC-03, SAD decisions D-20, D-44 and D-45), turned into the step it
 * records. Pure, so the dialog and the tests share its rules: the methods offered for a column are
 * the ones the engine accepts for it, the form starts from the output's time and ID columns, its
 * days start at midnight UTC until another hour or other clocks are chosen, and time-weighted
 * values are held from each reading to the next until a straight line is chosen.
 */
import type {
  AggregationMethod,
  ColumnId,
  ColumnSchema,
  ResampleInterpolation,
  ResampleInterval,
  StepInput,
  TableSchema,
} from '@tw/model';
import { msg } from '@tw/ui-shell';

export interface ResampleValue {
  column: ColumnId;
  method: AggregationMethod;
}

export interface ResampleForm {
  time: ColumnId;
  interval: ResampleInterval;
  /** The hour of the day at which each day starts, from 0 to 23. */
  dayStart: number;
  /** The clocks the days are counted on: UTC's, a zone of the registry's, or a fixed offset's from UTC. */
  clock: 'utc' | 'zone' | 'fixed';
  /** The country whose zones are offered, or '' for every zone. */
  country: string;
  /** The zone chosen, or '' until one is. */
  zone: string;
  /** The fixed offset chosen, such as UTC+05:30. */
  offset: string;
  by: ColumnId[];
  values: ResampleValue[];
  /** How time-weighted values go between readings of a date-time column. */
  interpolation: ResampleInterpolation;
  gaps: 'mark' | 'omit';
}

export const INTERVAL_LABELS: Readonly<Record<ResampleInterval, string>> = {
  hour: msg('Hour'),
  day: msg('Day'),
  week: msg('Week (from Monday)'),
  month: msg('Month'),
  quarter: msg('Quarter'),
  year: msg('Year'),
};

export const METHOD_LABELS: Readonly<Record<AggregationMethod, string>> = {
  sum: msg('Sum'),
  mean: msg('Mean'),
  min: msg('Minimum'),
  max: msg('Maximum'),
  first: msg('First (earliest)'),
  last: msg('Last (latest)'),
  count: msg('Count of values'),
  time_mean: msg('Time-weighted mean'),
  time_total: msg('Total over time (amount)'),
  time_covered: msg('Hours with a value'),
};

const isTime = (c: ColumnSchema) => c.type.value === 'date' || c.type.value === 'datetime';

/** The date and date-time columns a resample can go by. */
export function timeColumns(schema: TableSchema): ColumnSchema[] {
  return schema.columns.filter(isTime);
}

/**
 * The methods a column can be aggregated with: for numbers, every one but the sum of a rate (a sum
 * of rates over time is not an amount) and the total over time of anything but a rate with a unit;
 * the earliest and latest for dates; first, last and count for anything else.
 */
export function methodsFor(c: Pick<ColumnSchema, 'type' | 'quantity' | 'unit'>): AggregationMethod[] {
  switch (c.type.value) {
    case 'number':
    case 'integer':
      if (!(c.quantity ?? '').endsWith('_rate')) {
        return ['sum', 'mean', 'time_mean', 'min', 'max', 'first', 'last', 'count', 'time_covered'];
      }
      return c.unit.value === null
        ? ['mean', 'time_mean', 'min', 'max', 'first', 'last', 'count', 'time_covered']
        : ['mean', 'time_mean', 'time_total', 'min', 'max', 'first', 'last', 'count', 'time_covered'];
    case 'date':
    case 'datetime':
      return ['min', 'max', 'first', 'last', 'count'];
    default:
      return ['first', 'last', 'count'];
  }
}

/** A value to aggregate for a column: the method kept when the column allows it, else its first. */
export function valueFor(c: ColumnSchema, method: AggregationMethod): ResampleValue {
  const allowed = methodsFor(c);
  return { column: c.id, method: allowed.includes(method) ? method : (allowed[0] as AggregationMethod) };
}

/**
 * Where the form starts: the time column (the one with the time role, else the first date), one
 * series per ID column, and the mean of the first measure. Null when the output has no date.
 */
export function initialResample(schema: TableSchema): ResampleForm | null {
  const times = timeColumns(schema);
  const time = times.find((c) => c.role.value === 'time') ?? times[0];
  if (time === undefined) return null;
  const by = schema.columns.filter((c) => c.id !== time.id && c.role.value === 'id').map((c) => c.id);
  const measure = schema.columns.find(
    (c) =>
      c.id !== time.id &&
      !by.includes(c.id) &&
      c.role.value === 'measure' &&
      (c.type.value === 'number' || c.type.value === 'integer'),
  );
  return {
    time: time.id,
    interval: 'month',
    dayStart: 0,
    clock: 'utc',
    country: '',
    zone: '',
    offset: 'UTC+00:00',
    by,
    values: measure === undefined ? [] : [valueFor(measure, 'mean')],
    interpolation: 'step',
    gaps: 'mark',
  };
}

/**
 * Whether the form's days can start at another hour or on other clocks: not when it counts hours,
 * which are UTC's, nor when its time column holds dates, which have no time of day.
 */
export function hasDays(f: Pick<ResampleForm, 'time' | 'interval'>, schema: TableSchema): boolean {
  return f.interval !== 'hour' && schema.columns.some((c) => c.id === f.time && c.type.value === 'datetime');
}

/** True for a method that weighs each value by the time it holds for (SAD decision D-45). */
export function isTimeWeighted(method: AggregationMethod): boolean {
  return method === 'time_mean' || method === 'time_total' || method === 'time_covered';
}

function weighsBy(f: Pick<ResampleForm, 'time' | 'values'>, schema: TableSchema, type: 'date' | 'datetime'): boolean {
  return (
    f.values.some((v) => isTimeWeighted(v.method)) &&
    schema.columns.some((c) => c.id === f.time && c.type.value === type)
  );
}

/**
 * Whether the form says how values go between readings: when it weighs a value by time and its
 * time column holds date-times. A date's value holds for its day, so dates need no such choice.
 */
export function hasInterpolation(f: Pick<ResampleForm, 'time' | 'values'>, schema: TableSchema): boolean {
  return weighsBy(f, schema, 'datetime');
}

/** Whether the form weighs a value by time over a date column, each date's value held for its day. */
export function weighsDates(f: Pick<ResampleForm, 'time' | 'values'>, schema: TableSchema): boolean {
  return weighsBy(f, schema, 'date');
}

/** The hours a day can start at, as the dialog shows them: 00:00 to 23:00. */
export const DAY_STARTS: readonly [number, string][] = Array.from({ length: 24 }, (_, h) => [
  h,
  `${String(h).padStart(2, '0')}:00`,
]);

/**
 * The step the form records; null until it names a value to aggregate and, on a zone's clocks, the
 * zone. The days are recorded only where the form has them, and as the engines' defaults leave
 * them out: no zone for UTC's clocks, no day start for midnight. How values go between readings is
 * recorded only where the form asks it.
 */
export function resampleStep(f: ResampleForm, schema: TableSchema): StepInput | null {
  if (f.values.length === 0) return null;
  const days = hasDays(f, schema);
  const zone = !days || f.clock === 'utc' ? null : f.clock === 'fixed' ? f.offset : f.zone;
  if (zone === '') return null;
  return {
    kind: 'resample',
    time: f.time,
    interval: f.interval,
    ...(zone === null ? {} : { zone }),
    ...(days && f.dayStart !== 0 ? { dayStart: f.dayStart } : {}),
    by: f.by.filter((id) => id !== f.time),
    aggregations: f.values.map((v) => ({ column: v.column, method: v.method })),
    ...(hasInterpolation(f, schema) ? { interpolation: f.interpolation } : {}),
    gaps: f.gaps,
  };
}
