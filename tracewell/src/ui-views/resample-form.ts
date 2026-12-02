/**
 * The resample dialog's form (FR-PRC-03, SAD decision D-20), turned into the step it records. Pure,
 * so the dialog and the tests share its rules: the methods offered for a column are the ones the
 * engine accepts for it, and the form starts from the output's time and ID columns.
 */
import type { AggregationMethod, ColumnId, ColumnSchema, ResampleInterval, StepInput, TableSchema } from '@tw/model';
import { msg } from '@tw/ui-shell';

export interface ResampleValue {
  column: ColumnId;
  method: AggregationMethod;
}

export interface ResampleForm {
  time: ColumnId;
  interval: ResampleInterval;
  by: ColumnId[];
  values: ResampleValue[];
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
};

const isTime = (c: ColumnSchema) => c.type.value === 'date' || c.type.value === 'datetime';

/** The date and date-time columns a resample can go by. */
export function timeColumns(schema: TableSchema): ColumnSchema[] {
  return schema.columns.filter(isTime);
}

/**
 * The methods a column can be aggregated with: every one for numbers, but no sum of a rate (a sum
 * of rates over time is not an amount); the earliest and latest for dates; first, last and count
 * for anything else.
 */
export function methodsFor(c: Pick<ColumnSchema, 'type' | 'quantity'>): AggregationMethod[] {
  switch (c.type.value) {
    case 'number':
    case 'integer':
      return (c.quantity ?? '').endsWith('_rate')
        ? ['mean', 'min', 'max', 'first', 'last', 'count']
        : ['sum', 'mean', 'min', 'max', 'first', 'last', 'count'];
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
    by,
    values: measure === undefined ? [] : [valueFor(measure, 'mean')],
    gaps: 'mark',
  };
}

/** The step the form records; null until it names a value to aggregate. */
export function resampleStep(f: ResampleForm): StepInput | null {
  if (f.values.length === 0) return null;
  return {
    kind: 'resample',
    time: f.time,
    interval: f.interval,
    by: f.by.filter((id) => id !== f.time),
    aggregations: f.values.map((v) => ({ column: v.column, method: v.method })),
    gaps: f.gaps,
  };
}
