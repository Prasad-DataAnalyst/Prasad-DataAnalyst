/**
 * Time-series resampling (FR-PRC-03, SAD decision D-20): the output becomes one row per period of
 * each series, with the values the step asks for. Periods start at midnight UTC and a week on
 * Monday; empty periods between a series' first and last are listed with no values and marked, or
 * left out, and never filled in. The native engine (resample.rs) follows the same rules in the same
 * order: the same columns, the same values (sums added in row order) and the same messages.
 *
 * Production days (SAD decision D-44): a resample by the day or longer may count its days in a time
 * zone and start each at an hour of the local day, such as the 06:00 production day or the gas day.
 * A day is named by the local date it starts on, and the weeks, months, quarters and years are made
 * of those days. In a zone of the registry, a time outside the years it holds is refused when the
 * step is previewed or applied, and is left out, as a row without a time is, if an edit makes one
 * afterwards.
 *
 * Time-weighted values (SAD decision D-45): the time-weighted mean, the total over time of a rate and
 * the hours with a value weigh each reading of a series by the time it holds for. A date-time's
 * reading holds from its time to the next reading's, held there or in a straight line to it as the
 * step says; the last reading holds for no time, as nothing says how long it lasted, and a reading
 * with no value leaves its time without one. A date's reading holds for its own day: up to the next
 * reading when another comes the same day, as among readings at one time the last row's holds. The
 * time a reading holds for is split where periods meet, so a period's share is exact to the
 * millisecond, also where a day of a zone is 23 or 25 hours long.
 */
import {
  EngineError,
  MAX_RESAMPLE_ROWS,
  canonicalCell,
  canonicalJson,
  userDetection,
  type AggregationMethod,
  type AuditSeq,
  type CellValue,
  type ColumnId,
  type ColumnSchema,
  type LogicalType,
  type ResampleInterval,
  type StepId,
  type StepInput,
  type TableSchema,
  chainTexts,
  tx,
  typeWord,
  type Msg,
  type RowId,
} from '@tw/model';
import { Overlay, RowSet, TableBuilder, View } from '@tw/table';
import { dayStartInstant, findZone, localDay, rateParts, type TimeZone } from '@tw/units';
import { registryYears, zoneText } from './localtime';

export type ResampleStep = Extract<StepInput, { kind: 'resample' }>;

const INTERVALS: readonly ResampleInterval[] = ['hour', 'day', 'week', 'month', 'quarter', 'year'];
const METHODS: readonly AggregationMethod[] = [
  'sum',
  'mean',
  'min',
  'max',
  'first',
  'last',
  'count',
  'time_mean',
  'time_total',
  'time_covered',
];
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

function invalid(message: string | Msg, fix: string | Msg): EngineError {
  return new EngineError('INVALID_INPUT', message, fix);
}

function findColumn(schema: TableSchema, id: ColumnId): ColumnSchema {
  const c = schema.columns.find((x) => x.id === id);
  if (c === undefined) {
    throw new EngineError('NOT_FOUND', tx`There is no column ${id} at this step.`, tx`Choose a listed column.`);
  }
  return c;
}

const numeric = (t: LogicalType) => t === 'number' || t === 'integer';
const orderable = (t: LogicalType) => numeric(t) || t === 'date' || t === 'datetime';

/** True for a method that weighs each value by the time it holds for (SAD decision D-45). */
export function timeWeighted(method: AggregationMethod): boolean {
  return method === 'time_mean' || method === 'time_total' || method === 'time_covered';
}

/** How a time-weighted method's column is named: its words, in place of its code. */
const NAME_WORDS: Readonly<Partial<Record<AggregationMethod, string>>> = {
  time_mean: 'time-weighted mean',
  time_total: 'total over time',
  time_covered: 'hours with a value',
};

/** The name of an aggregated column: its source's name and the method. */
function aggregateName(source: ColumnSchema, method: AggregationMethod): string {
  return `${source.name} (${NAME_WORDS[method] ?? method})`;
}

/** Checks a resample against the output so far (validateStep). */
export function validateResample(s: ResampleStep, schema: TableSchema): void {
  const time = findColumn(schema, s.time);
  if (time.type.value !== 'date' && time.type.value !== 'datetime') {
    throw invalid(
      tx`${time.name} is not a date or date-time column, so it cannot be resampled.`,
      tx`Choose a date or date-time column.`,
    );
  }
  if (!INTERVALS.includes(s.interval)) {
    throw invalid(
      tx`The interval ${JSON.stringify(s.interval)} is not hour, day, week, month, quarter or year.`,
      tx`Choose an interval.`,
    );
  }
  if (s.interval === 'hour' && time.type.value === 'date') {
    throw invalid(
      tx`${time.name} holds dates without a time of day, which cannot be resampled by the hour.`,
      tx`Choose a day or a longer interval.`,
    );
  }
  if (s.zone !== undefined || s.dayStart !== undefined) {
    if (s.interval === 'hour') {
      throw invalid(
        tx`An hourly resample counts its hours in UTC, so it takes no time zone or day start.`,
        tx`Leave out the time zone and the day start, or choose a day or a longer interval.`,
      );
    }
    if (time.type.value === 'date') {
      throw invalid(
        tx`${time.name} holds dates without a time of day, so its days need no time zone or day start.`,
        tx`Leave out the time zone and the day start, or choose a date-time column.`,
      );
    }
  }
  if (s.zone !== undefined) zoneOf(s.zone);
  const start: unknown = s.dayStart;
  if (start !== undefined && !(typeof start === 'number' && Number.isInteger(start) && start >= 0 && start <= 23)) {
    throw invalid(
      tx`The day start ${JSON.stringify(start)} is not a whole hour from 0 to 23.`,
      tx`Choose the hour at which each day starts.`,
    );
  }
  if (!Array.isArray(s.by) || s.by.some((b) => typeof b !== 'string')) {
    throw invalid(
      tx`The series columns are not a list of column IDs.`,
      tx`Give the columns that tell series apart, or none.`,
    );
  }
  const by = new Set<ColumnId>();
  for (const id of s.by) {
    const c = findColumn(schema, id);
    if (c.id === time.id) {
      throw invalid(
        tx`${c.name} is the time column, so it cannot also tell series apart.`,
        tx`Choose other series columns.`,
      );
    }
    if (by.has(id)) throw invalid(tx`${c.name} is named twice as a series column.`, tx`Name each series column once.`);
    by.add(id);
  }
  if (!Array.isArray(s.aggregations)) {
    throw invalid(tx`The aggregations are not a list.`, tx`Give each value to aggregate as a column and a method.`);
  }
  if (s.aggregations.length === 0)
    throw invalid(tx`Choose at least one value to aggregate.`, tx`Add a column and a method.`);
  const chosen = new Set<string>();
  for (const a of s.aggregations as unknown[]) {
    const method = (a as { method?: unknown } | null)?.method;
    if (!(METHODS as readonly unknown[]).includes(method)) {
      throw invalid(
        tx`The method ${JSON.stringify(method)} is not sum, mean, min, max, first, last, count, time_mean, time_total or time_covered.`,
        tx`Choose a method.`,
      );
    }
    const m = method as AggregationMethod;
    const column = (a as { column?: unknown }).column;
    const c = findColumn(schema, typeof column === 'string' ? column : '');
    if ((m === 'sum' || m === 'mean' || timeWeighted(m)) && !numeric(c.type.value)) {
      throw invalid(
        tx`${c.name} is not a number column, so it has no ${METHOD_WORDS[m]}.`,
        tx`Choose min, max, first, last or count for it.`,
      );
    }
    if ((m === 'min' || m === 'max') && !orderable(c.type.value)) {
      throw invalid(
        tx`${c.name} holds ${typeWord(c.type.value)} values, which have no ${METHOD_WORDS[m]}.`,
        tx`Choose first, last or count for it.`,
      );
    }
    if (m === 'sum' && (c.quantity ?? '').endsWith('_rate')) {
      throw invalid(
        tx`${c.name} is a rate, and a sum of rates over time is not an amount.`,
        tx`Choose the total over time for the amount, or mean for the average rate.`,
      );
    }
    if (m === 'time_total' && totalUnit(c) === null) {
      if (!(c.quantity ?? '').endsWith('_rate')) {
        throw invalid(
          tx`${c.name} is not a rate, so it has no total over time.`,
          tx`Choose the time-weighted mean for it, or a column of a rate such as bbl/d.`,
        );
      }
      throw invalid(
        tx`${c.name} has no unit of the registry, so its total over time would have none.`,
        tx`Set the unit of ${c.name} first.`,
      );
    }
    const key = `${c.id}\u0000${m}`;
    if (chosen.has(key)) throw invalid(tx`${aggregateName(c, m)} is chosen twice.`, tx`Choose each value once.`);
    chosen.add(key);
  }
  const between: unknown = s.interpolation;
  if (between !== undefined && between !== 'step' && between !== 'linear') {
    throw invalid(tx`The interpolation ${JSON.stringify(between)} is not step or linear.`, tx`Choose step or linear.`);
  }
  if (!s.aggregations.some((a) => timeWeighted(a.method))) {
    if (between !== undefined) {
      throw invalid(
        tx`The interpolation says how values go between readings, which only a time-weighted value uses.`,
        tx`Leave out the interpolation, or choose a time-weighted mean, a total over time or the hours with a value.`,
      );
    }
  } else if (time.type.value === 'date') {
    if (between !== undefined) {
      throw invalid(
        tx`${time.name} holds dates, and each date's value holds for its whole day, so the resample takes no interpolation.`,
        tx`Leave out the interpolation.`,
      );
    }
  } else if (between === undefined) {
    throw invalid(
      tx`A time-weighted value needs to know how values go between readings of ${time.name}.`,
      tx`Choose step, which holds each value until the next reading, or linear, a straight line from each reading to the next.`,
    );
  }
  if (s.gaps !== 'mark' && s.gaps !== 'omit') {
    throw invalid(
      tx`The gaps ${JSON.stringify(s.gaps)} are not mark or omit.`,
      tx`Mark the empty periods, or leave them out.`,
    );
  }
  const names = [
    ...s.by.map((id) => findColumn(schema, id).name),
    'Period',
    ...s.aggregations.map((a) => aggregateName(findColumn(schema, a.column), a.method)),
    'Rows',
    ...(s.gaps === 'mark' ? ['Gap'] : []),
  ];
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice !== undefined) {
    throw invalid(
      tx`The resampled output would have two columns named ${twice}.`,
      tx`Rename one of the columns before resampling.`,
    );
  }
}

/**
 * The output's columns: the series columns, the period, each aggregation, the rows and the gap mark.
 * A made column's ID is its source's with an `~agg-` suffix, which no unit code has.
 */
export function resampleColumns(s: ResampleStep, schema: TableSchema, step: StepId, seq: AuditSeq): ColumnSchema[] {
  const time = findColumn(schema, s.time);
  const made = (
    id: ColumnId,
    name: string,
    type: LogicalType,
    role: ColumnSchema['role']['value'],
    unit: string | null,
    quantity: ColumnSchema['quantity'],
    from: ColumnSchema,
  ): ColumnSchema => ({
    id,
    name,
    sourceHeader: [],
    sourceIndex: from.sourceIndex,
    type: userDetection(type, seq),
    role: userDetection(role, seq),
    unit: userDetection(unit, seq),
    quantity,
    nullMarkers: userDetection<string[]>([], seq),
    derivedFrom: { column: from.id, step },
  });
  return [
    ...s.by.map((id) => findColumn(schema, id)),
    made(`${time.id}~agg-period`, 'Period', s.interval === 'hour' ? 'datetime' : 'date', 'time', null, null, time),
    ...s.aggregations.map((a) => {
      const c = findColumn(schema, a.column);
      const id = `${c.id}~agg-${a.method}`;
      const name = aggregateName(c, a.method);
      switch (a.method) {
        case 'count':
          return made(id, name, 'integer', 'measure', null, null, c);
        case 'sum':
        case 'mean':
        case 'time_mean':
          return made(id, name, 'number', 'measure', c.unit.value, c.quantity, c);
        case 'time_total': {
          const amount = totalUnit(c);
          return made(id, name, 'number', 'measure', amount?.code ?? null, amount?.quantity ?? null, c);
        }
        case 'time_covered':
          return made(id, name, 'number', 'measure', 'h', 'time', c);
        default:
          return made(id, name, c.type.value, c.role.value, c.unit.value, c.quantity, c);
      }
    }),
    made(`${time.id}~agg-rows`, 'Rows', 'integer', 'measure', null, null, time),
    ...(s.gaps === 'mark' ? [made(`${time.id}~agg-gap`, 'Gap', 'boolean', 'text', null, null, time)] : []),
  ];
}

/** An interval's name, and its plural, as a step's description has them, each kept for translation. */
const INTERVAL_WORDS: Readonly<Record<ResampleInterval, { one: Msg; many: Msg }>> = {
  hour: { one: tx`hour`, many: tx`hours` },
  day: { one: tx`day`, many: tx`days` },
  week: { one: tx`week`, many: tx`weeks` },
  month: { one: tx`month`, many: tx`months` },
  quarter: { one: tx`quarter`, many: tx`quarters` },
  year: { one: tx`year`, many: tx`years` },
};

/** A method's name as a step's description has it, kept for translation. */
const METHOD_WORDS: Readonly<Record<AggregationMethod, Msg>> = {
  sum: tx`sum`,
  mean: tx`mean`,
  min: tx`min`,
  max: tx`max`,
  first: tx`first`,
  last: tx`last`,
  count: tx`count`,
  time_mean: tx`time-weighted mean`,
  time_total: tx`total over time`,
  time_covered: tx`hours with a value`,
};

/** The unit and quantity of a rate's total over time: its amount's, such as bbl for bbl/d. */
function totalUnit(c: ColumnSchema): { code: string; quantity: NonNullable<ColumnSchema['quantity']> } | null {
  const parts = c.unit.value === null ? null : rateParts(c.unit.value);
  return parts === null ? null : { code: parts.amount.code, quantity: parts.amount.quantity };
}

/** The zone a resample names; throws when there is none by that name. */
function zoneOf(name: unknown): TimeZone {
  const zone = typeof name === 'string' ? findZone(name) : null;
  if (zone === null) {
    throw invalid(
      tx`There is no time zone ${String(name)}.`,
      tx`Choose a listed time zone, or a fixed offset from UTC such as UTC+05:30.`,
    );
  }
  return zone;
}

/** How a resample counts its days, as its description states them; null for days from midnight UTC. */
function daysText(s: ResampleStep): Msg | null {
  if (s.zone === undefined && s.dayStart === undefined) return null;
  const start = `${pad(s.dayStart ?? 0, 2)}:00`;
  if (s.zone === undefined) return tx`days start at ${start} UTC`;
  const zone = findZone(s.zone);
  return tx`days start at ${start} in ${zone === null ? s.zone : zoneText(zone)}`;
}

/** How a resample's time-weighted values go between readings, as its description states it. */
function betweenText(s: ResampleStep, schema: TableSchema): Msg | null {
  if (!s.aggregations.some((a) => timeWeighted(a.method))) return null;
  if (s.interpolation === 'step') return tx`values held from each reading to the next`;
  if (s.interpolation === 'linear') return tx`values in a straight line from each reading to the next`;
  const time = schema.columns.find((c) => c.id === s.time);
  return time?.type.value === 'date' ? tx`each date's value held for its day` : null;
}

/** A resample in plain language (describeStep). */
export function describeResample(s: ResampleStep, schema: TableSchema): Msg {
  const plain = describePeriods(s, schema);
  const days = daysText(s);
  const withDays = days === null ? plain : tx`${plain}; ${days}`;
  const between = betweenText(s, schema);
  return between === null ? withDays : tx`${withDays}; ${between}`;
}

function describePeriods(s: ResampleStep, schema: TableSchema): Msg {
  const name = (id: ColumnId) => schema.columns.find((c) => c.id === id)?.name ?? id;
  const values = chainTexts(
    s.aggregations.map((a) => tx`${name(a.column)} (${METHOD_WORDS[a.method]})`),
    ', ',
  );
  const { one, many } = INTERVAL_WORDS[s.interval];
  if (s.by.length === 0) {
    return s.gaps === 'mark'
      ? tx`Resample by ${one}: ${values}; empty ${many} marked`
      : tx`Resample by ${one}: ${values}; empty ${many} left out`;
  }
  const per = s.by.map(name).join(', ');
  return s.gaps === 'mark'
    ? tx`Resample by ${one} per ${per}: ${values}; empty ${many} marked`
    : tx`Resample by ${one} per ${per}: ${values}; empty ${many} left out`;
}

// Calendar arithmetic in UTC, as the native engine's time.rs does it (H. Hinnant's algorithms).

function daysFromCivil(y0: number, m: number, d: number): number {
  const y = m <= 2 ? y0 - 1 : y0;
  const era = Math.trunc((y >= 0 ? y : y - 399) / 400);
  const yoe = y - era * 400;
  const mp = (m + 9) % 12;
  const doy = Math.trunc((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.trunc(yoe / 4) - Math.trunc(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

function civilFromDays(z0: number): [number, number, number] {
  const z = z0 + 719_468;
  const era = Math.trunc((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.trunc((doe - Math.trunc(doe / 1460) + Math.trunc(doe / 36_524) - Math.trunc(doe / 146_096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.trunc(yoe / 4) - Math.trunc(yoe / 100));
  const mp = Math.trunc((5 * doy + 2) / 153);
  const d = doy - Math.trunc((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return [m <= 2 ? y + 1 : y, m, d];
}

const pad = (n: number, width: number) => String(n).padStart(width, '0');

function dateText(days: number): string {
  const [y, m, d] = civilFromDays(days);
  return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;
}

function isoFromMs(ms: number): string {
  const days = Math.floor(ms / MS_PER_DAY);
  const rest = ms - days * MS_PER_DAY;
  const h = Math.floor(rest / MS_PER_HOUR);
  const mi = Math.floor(rest / 60_000) % 60;
  const s = Math.floor(rest / 1000) % 60;
  return `${dateText(days)}T${pad(h, 2)}:${pad(mi, 2)}:${pad(s, 2)}.${pad(rest % 1000, 3)}Z`;
}

/** Milliseconds since the epoch of a date or date-time cell; null for any other value. */
export function timeMs(v: CellValue): number | null {
  if (v === null || typeof v !== 'object') return null;
  if ('date' in v) {
    const t = v.date;
    return daysFromCivil(Number(t.slice(0, 4)), Number(t.slice(5, 7)), Number(t.slice(8, 10))) * MS_PER_DAY;
  }
  if ('datetime' in v) {
    const t = v.datetime;
    const days = daysFromCivil(Number(t.slice(0, 4)), Number(t.slice(5, 7)), Number(t.slice(8, 10)));
    return (
      days * MS_PER_DAY +
      Number(t.slice(11, 13)) * MS_PER_HOUR +
      Number(t.slice(14, 16)) * 60_000 +
      Number(t.slice(17, 19)) * 1000 +
      Number(t.slice(20, 23))
    );
  }
  return null;
}

/** How a resample counts its days: in a zone, or in UTC, each from an hour of the local day. */
interface Days {
  zone: TimeZone | null;
  /** Milliseconds after local midnight at which each day starts. */
  start: number;
}

function daysOf(s: ResampleStep): Days {
  return { zone: s.zone === undefined ? null : zoneOf(s.zone), start: (s.dayStart ?? 0) * MS_PER_HOUR };
}

/**
 * The period an instant falls in, as a whole number of the interval's units; null when its day is
 * not known, outside the years the registry holds for the zone.
 */
function periodOf(interval: ResampleInterval, ms: number, rule: Days): number | null {
  if (interval === 'hour') return Math.floor(ms / MS_PER_HOUR);
  const days = rule.zone === null ? Math.floor((ms - rule.start) / MS_PER_DAY) : localDay(rule.zone, ms, rule.start);
  if (days === null) return null;
  switch (interval) {
    case 'day':
      return days;
    case 'week':
      // 1970-01-01 was a Thursday: day -3 is the Monday that starts week 0.
      return Math.floor((days + 3) / 7);
    case 'month': {
      const [y, m] = civilFromDays(days);
      return (y - 1970) * 12 + (m - 1);
    }
    case 'quarter': {
      const [y, m] = civilFromDays(days);
      return (y - 1970) * 4 + Math.floor((m - 1) / 3);
    }
    case 'year':
      return civilFromDays(days)[0] - 1970;
  }
}

/**
 * The first instant of period `p` (SAD decision D-45): where the period before it ends, as periodOf
 * counts the periods. Infinity when it starts after the last instant the zone's registry holds.
 */
function periodBegin(interval: ResampleInterval, p: number, rule: Days): number {
  if (interval === 'hour') return p * MS_PER_HOUR;
  const firstOfMonth = (months: number) =>
    daysFromCivil(1970 + Math.floor(months / 12), months - Math.floor(months / 12) * 12 + 1, 1);
  const day =
    interval === 'day'
      ? p
      : interval === 'week'
        ? p * 7 - 3
        : interval === 'month'
          ? firstOfMonth(p)
          : interval === 'quarter'
            ? firstOfMonth(p * 3)
            : daysFromCivil(1970 + p, 1, 1);
  if (rule.zone === null) return day * MS_PER_DAY + rule.start;
  return dayStartInstant(rule.zone, day, rule.start) ?? Infinity;
}

/** The cell a period starts at: a date-time for an hour, a date for longer periods. */
function periodStart(interval: ResampleInterval, p: number): CellValue {
  const monthly = (months: number) => {
    const y = 1970 + Math.floor(months / 12);
    return { date: `${pad(y, 4)}-${pad(months - Math.floor(months / 12) * 12 + 1, 2)}-01` };
  };
  switch (interval) {
    case 'hour':
      return { datetime: isoFromMs(p * MS_PER_HOUR) };
    case 'day':
      return { date: dateText(p) };
    case 'week':
      return { date: dateText(p * 7 - 3) };
    case 'month':
      return monthly(p);
    case 'quarter':
      return monthly(p * 3);
    case 'year':
      return { date: `${pad(1970 + p, 4)}-01-01` };
  }
}

/**
 * The length in milliseconds of each period a resample makes, by the cell its Period column holds: a
 * day of a zone is 23 or 25 hours long when its clocks change (SAD decision D-51). Null for a cell
 * that is no date or date-time, and past the last year the zone's registry holds.
 */
export function periodLengths(s: ResampleStep): (period: CellValue) => number | null {
  const rule = daysOf(s);
  return (period) => {
    const at = timeMs(period);
    // The Period column names a period by its first day, counted here from midnight UTC.
    const p = at === null ? null : periodOf(s.interval, at, { zone: null, start: 0 });
    if (p === null) return null;
    const length = periodBegin(s.interval, p + 1, rule) - periodBegin(s.interval, p, rule);
    return Number.isFinite(length) ? length : null;
  };
}

/**
 * The cell the Period column of a resample holds for a time of the output before it; null for a row
 * the resample leaves out: one with no time, or whose day the zone's registry does not hold.
 */
export function periodCells(s: ResampleStep): (time: CellValue) => CellValue {
  const rule = daysOf(s);
  return (time) => {
    const at = timeMs(time);
    const p = at === null ? null : periodOf(s.interval, at, rule);
    return p === null ? null : periodStart(s.interval, p);
  };
}

/** An interval's name, as in 'resampled by week', kept for translation. */
export function intervalWord(interval: ResampleInterval): Msg {
  return INTERVAL_WORDS[interval].one;
}

/**
 * The date `days` days after a date written YYYY-MM-DD, or before it for a negative number; null
 * outside the years 0000 to 9999, which a date can name.
 */
export function addDays(date: string, days: number): string | null {
  const day = daysFromCivil(Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10))) + days;
  const [year] = civilFromDays(day);
  return year < 0 || year > 9999 ? null : dateText(day);
}

/** What a period has seen of one aggregation. */
interface Tally {
  n: number;
  sum: number;
  best: CellValue;
  bestAt: number;
}

function compareOrdered(a: CellValue, b: CellValue): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const text = (v: CellValue) =>
    v !== null && typeof v === 'object' ? ('date' in v ? v.date : 'datetime' in v ? v.datetime : '') : '';
  const [x, y] = [text(a), text(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

function tally(t: Tally, method: AggregationMethod, v: CellValue, at: number): void {
  switch (method) {
    case 'time_mean':
    case 'time_total':
    case 'time_covered':
      // Weighed by the time each reading holds for, once a series' readings are all in (weigh).
      return;
    case 'sum':
    case 'mean':
      if (typeof v === 'number') {
        t.n += 1;
        t.sum += v;
      }
      return;
    case 'count':
      if (v !== null) t.n += 1;
      return;
    case 'min':
    case 'max':
      if (v === null) return;
      if (t.n === 0 || (method === 'min' ? compareOrdered(v, t.best) < 0 : compareOrdered(v, t.best) > 0)) t.best = v;
      t.n += 1;
      return;
    case 'first':
      // Rows come in row order, so an earlier row wins a tie in time.
      if (v === null) return;
      if (t.n === 0 || at < t.bestAt) {
        t.best = v;
        t.bestAt = at;
      }
      t.n += 1;
      return;
    case 'last':
      if (v === null) return;
      if (t.n === 0 || at >= t.bestAt) {
        t.best = v;
        t.bestAt = at;
      }
      t.n += 1;
  }
}

/** What a period has seen of one time-weighted aggregation: value × milliseconds, and milliseconds. */
interface Weight {
  area: number;
  span: number;
}

/** A row of a series as a time-weighted aggregation reads it: its time and its values, in the step's order. */
interface Reading {
  at: number;
  values: CellValue[];
}

/** A time-weighted value: the mean, the total of a rate over its time unit, or the hours with a value. */
function weighed(w: Weight | undefined, method: AggregationMethod, perMs: number): CellValue {
  const span = w?.span ?? 0;
  if (method === 'time_covered') return span / MS_PER_HOUR;
  if (w === undefined || span === 0) return null;
  const v = method === 'time_mean' ? w.area / span : w.area / perMs;
  return Number.isFinite(v) ? v : null;
}

function result(t: Tally | undefined, method: AggregationMethod): CellValue {
  if (method === 'count') return t?.n ?? 0;
  if (t === undefined || t.n === 0) return null;
  if (method === 'sum') return t.sum;
  if (method === 'mean') return t.sum / t.n;
  return t.best;
}

/**
 * The resampled rows of a view: each series in the order its first row comes, its periods in time
 * order, empty ones between its first and last marked or left out. Rows with no time are left out.
 */
export function resampleRows(view: View, s: ResampleStep): CellValue[][] {
  const rule = daysOf(s);
  const timed = s.aggregations.map((a) => timeWeighted(a.method));
  const weighing = timed.includes(true);
  const series = new Map<
    string,
    {
      key: CellValue[];
      periods: Map<number, { rows: number; tallies: Tally[] }>;
      readings: Reading[];
      weights: Map<number, Weight[]>;
    }
  >();
  for (const r of view.rows()) {
    const at = timeMs(view.value(r, s.time));
    if (at === null) continue;
    const p = periodOf(s.interval, at, rule);
    if (p === null) continue;
    const key = s.by.map((c) => view.value(r, c));
    const k = canonicalJson(key.map(canonicalCell));
    let one = series.get(k);
    if (one === undefined) {
      one = { key, periods: new Map(), readings: [], weights: new Map() };
      series.set(k, one);
    }
    let period = one.periods.get(p);
    if (period === undefined) {
      period = { rows: 0, tallies: s.aggregations.map(() => ({ n: 0, sum: 0, best: null, bestAt: 0 })) };
      one.periods.set(p, period);
    }
    period.rows += 1;
    s.aggregations.forEach((a, i) => tally(period.tallies[i] as Tally, a.method, view.value(r, a.column), at));
    if (weighing)
      one.readings.push({ at, values: s.aggregations.map((a, i) => (timed[i] ? view.value(r, a.column) : null)) });
  }
  let total = 0;
  for (const one of series.values()) {
    let [lo, hi] = [Infinity, -Infinity];
    for (const p of one.periods.keys()) [lo, hi] = [Math.min(lo, p), Math.max(hi, p)];
    total += s.gaps === 'mark' ? hi - lo + 1 : one.periods.size;
  }
  if (total > MAX_RESAMPLE_ROWS) {
    throw invalid(
      tx`The resample would make ${total} rows, more than the ${MAX_RESAMPLE_ROWS} it can make.`,
      tx`Choose a longer interval, or filter out times far from the others.`,
    );
  }
  if (weighing) {
    const dates = findColumn(view.schema, s.time).type.value === 'date';
    for (const one of series.values()) weigh(one, s, rule, dates, timed);
  }
  const perMs = s.aggregations.map((a) => {
    const unit = a.method === 'time_total' ? findColumn(view.schema, a.column).unit.value : null;
    return (unit === null ? null : rateParts(unit))?.perMs ?? 1;
  });
  const rows: CellValue[][] = [];
  for (const one of series.values()) {
    const keys = [...one.periods.keys()].sort((a, b) => a - b);
    const from = keys[0] as number;
    const to = keys[keys.length - 1] as number;
    const each = s.gaps === 'mark' ? Array.from({ length: to - from + 1 }, (_, i) => from + i) : keys;
    for (const p of each) {
      const period = one.periods.get(p);
      const weights = one.weights.get(p);
      rows.push([
        ...one.key,
        periodStart(s.interval, p),
        ...s.aggregations.map((a, i) =>
          timed[i] ? weighed(weights?.[i], a.method, perMs[i] as number) : result(period?.tallies[i], a.method),
        ),
        period?.rows ?? 0,
        ...(s.gaps === 'mark' ? [period === undefined] : []),
      ]);
    }
  }
  return rows;
}

/**
 * Weighs a series' readings by the time each holds for, split where its periods meet (SAD decision
 * D-45). The readings go in time order, readings at one time in row order. With empty periods left
 * out, the time between two readings is weighed only in the listed periods it touches: the first
 * and the last.
 */
function weigh(
  one: { periods: Map<number, unknown>; readings: Reading[]; weights: Map<number, Weight[]> },
  s: ResampleStep,
  rule: Days,
  dates: boolean,
  timed: readonly boolean[],
): void {
  // A stable sort: readings at one time keep their row order.
  const readings = one.readings.slice().sort((a, b) => a.at - b.at);
  const linear = s.interpolation === 'linear';
  const listed = (p: number) => s.gaps === 'mark' || one.periods.has(p);
  const add = (p: number, k: number, area: number, span: number) => {
    let weights = one.weights.get(p);
    if (weights === undefined) {
      weights = timed.map(() => ({ area: 0, span: 0 }));
      one.weights.set(p, weights);
    }
    const w = weights[k] as Weight;
    w.area += area;
    w.span += span;
  };
  for (let i = 0; i < readings.length; i++) {
    const r = readings[i] as Reading;
    const next = readings[i + 1];
    // A date-time's reading holds to the next reading; a date's for its day, or to a reading the same day.
    const end = dates ? Math.min(r.at + MS_PER_DAY, next?.at ?? Infinity) : next?.at;
    if (end === undefined || end <= r.at) continue;
    let u = r.at;
    while (u < end) {
      const p = periodOf(s.interval, u, rule);
      if (p === null) break;
      if (!listed(p)) {
        // Empty periods are left out: on to the period the reading's time ends in, if it is listed.
        const q = periodOf(s.interval, end - 1, rule);
        const from = q === null || q === p ? u : periodBegin(s.interval, q, rule);
        // A later period begins after this instant; were it not so, stopping beats looping on.
        if (!(from > u)) break;
        u = from;
        continue;
      }
      const w = Math.min(periodBegin(s.interval, p + 1, rule), end);
      if (!(w > u)) break;
      for (let k = 0; k < timed.length; k++) {
        if (!timed[k]) continue;
        const v0 = r.values[k];
        if (typeof v0 !== 'number') continue;
        if (!linear) {
          add(p, k, v0 * (w - u), w - u);
          continue;
        }
        const v1 = next?.values[k];
        if (next === undefined || typeof v1 !== 'number') continue;
        // The straight line from this reading to the next, at the ends of the share (a trapezoid).
        const [t0, t1] = [r.at, next.at];
        const line = (x: number) => (x === t0 ? v0 : x === t1 ? v1 : v0 + (v1 - v0) * ((x - t0) / (t1 - t0)));
        add(p, k, ((line(u) + line(w)) / 2) * (w - u), w - u);
      }
      u = w;
    }
  }
}

/**
 * Refuses a resample whose days are counted in a zone of the registry when the output before it
 * has times outside the years the registry holds for that zone (SAD decision D-44).
 */
export function requireResampleTimes(view: View, s: ResampleStep): void {
  if (s.zone === undefined || s.interval === 'hour') return;
  const rule = daysOf(s);
  if (rule.zone === null || rule.zone.fixed) return;
  let outside = 0;
  let first: { row: RowId; at: number } | null = null;
  for (const r of view.rows()) {
    const at = timeMs(view.value(r, s.time));
    if (at === null || periodOf(s.interval, at, rule) !== null) continue;
    outside++;
    first ??= { row: r, at };
  }
  if (first === null) return;
  const name = findColumn(view.schema, s.time).name;
  const [from, to] = registryYears();
  const instant = `${isoFromMs(first.at).slice(0, 19).replace('T', ' ')} UTC`;
  throw invalid(
    tx`${name} holds times outside the years the time-zone registry holds for ${zoneText(rule.zone)}, ${from} to ${to} in UTC: ${String(outside)} in all, the first ${instant} on row ${String(first.row + 1)}.`,
    tx`Choose a fixed offset such as UTC+01:00, which holds for any year, or exclude those rows.`,
  );
}

/** A resample is the last step: no step comes after it. */
export function requireNothingAfterResample(steps: readonly { kind: string; id: StepId }[]): void {
  const resample = steps.find((x) => x.kind === 'resample');
  if (resample !== undefined) {
    throw invalid(
      tx`The output is resampled by step ${resample.id}, which is the last step.`,
      tx`Remove step ${resample.id} first, then add this step and resample again.`,
    );
  }
}

/** The output view of a resample: a table of its rows, over the view of the output before it. */
export function resampledView(before: View, s: ResampleStep, step: StepId, seq: AuditSeq): View {
  const columns = resampleColumns(s, before.schema, step, seq);
  const rows = resampleRows(before, s);
  const builder = new TableBuilder(columns.map((c) => ({ id: c.id, type: c.type.value })));
  rows.forEach((cells, i) =>
    builder.pushRow(
      i + 1,
      cells.map((value) => ({ ok: true as const, value })),
    ),
  );
  const { rowCount: _rows, ...schema } = before.schema;
  const table = builder.finish({ ...schema, columns, crs: null, geometryColumn: null });
  return new View(table, {
    overlay: new Overlay(),
    excluded: new RowSet(rows.length),
    derived: [],
    hidden: [],
    rowFilter: null,
    columnOrder: null,
  });
}
