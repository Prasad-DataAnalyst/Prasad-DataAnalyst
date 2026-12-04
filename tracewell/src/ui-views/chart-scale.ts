/**
 * The chart view's arithmetic (FR-MAP-01, SAD decision D-31): the columns a chart starts with,
 * round ticks for numbers and for dates and times in UTC, the text of a tick or a value, the lines
 * drawn through the engine's points, the range a drag or a zoom makes, and the filter step a range
 * becomes. Nothing here touches React or the page, so each piece is tested on its own.
 */
import type { ColumnId, ColumnSchema, Predicate, PredicateValue, SeriesWindow } from '@tw/model';
import { SERIES_MAX } from '@tw/model';
import { t } from '@tw/ui-shell';

export type XAxis = SeriesWindow['x'];
export type XType = XAxis['type'];
export type Range = [number, number];

export const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const SECOND_MS = 1000;
/** How many columns a new chart plots. */
const DEFAULT_SERIES = 3;

export function isTime(type: XType): boolean {
  return type === 'date' || type === 'datetime';
}

export function canBeX(c: ColumnSchema): boolean {
  const type = c.type.value;
  return type === 'date' || type === 'datetime' || type === 'integer' || type === 'number';
}

export function canBeY(c: ColumnSchema): boolean {
  return c.type.value === 'integer' || c.type.value === 'number';
}

/**
 * What a new chart shows: the time column along x (else the first date, date-time or number
 * column), and the first measurements, at most three, each in its own panel.
 */
export function defaultAxes(columns: readonly ColumnSchema[]): { x: ColumnId | null; y: ColumnId[] } {
  const time = (c: ColumnSchema) => c.type.value === 'date' || c.type.value === 'datetime';
  const x =
    columns.find((c) => time(c) && c.role.value === 'time') ??
    columns.find(time) ??
    columns.find((c) => canBeX(c) && c.role.value !== 'measure') ??
    columns.find(canBeX);
  const others = columns.filter((c) => canBeY(c) && c.id !== x?.id);
  const measures = others.filter((c) => c.role.value === 'measure');
  const y = [...measures, ...others.filter((c) => c.role.value !== 'measure')]
    .slice(0, Math.min(DEFAULT_SERIES, SERIES_MAX))
    .map((c) => c.id);
  return { x: x?.id ?? null, y };
}

// -------------------------------------------------------------------------------------------------
// Ticks

/** The decimals a step of this size needs, so 0.1 + 0.2 is written 0.3. */
function decimalsOf(step: number): number {
  if (!(step > 0) || !Number.isFinite(step)) return 0;
  return Math.min(20, Math.max(0, -Math.floor(Math.log10(step) + 1e-9)));
}

function clean(v: number, step: number): number {
  const n = Number(v.toFixed(decimalsOf(step)));
  return Object.is(n, -0) ? 0 : n;
}

/** A round step near `raw`: 1, 2 or 5 times a power of ten. */
function roundStep(raw: number): number {
  const power = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / power;
  return (unit < 1.5 ? 1 : unit < 3 ? 2 : unit < 7 ? 5 : 10) * power;
}

export interface NumberTicks {
  /** The axis's ends: the data's, widened to whole steps. */
  domain: Range;
  ticks: number[];
  step: number;
}

/**
 * About `count` round ticks for numbers from lo to hi, the ends widened to whole steps. Equal ends
 * are widened by one step around the value, so a flat line sits in the middle of its panel.
 */
export function numberTicks(lo: number, hi: number, count: number): NumberTicks {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { domain: [0, 1], ticks: [0, 1], step: 1 };
  if (hi < lo) [lo, hi] = [hi, lo];
  if (hi === lo) {
    const step = lo === 0 ? 1 : roundStep(Math.abs(lo) / 10);
    return { domain: [clean(lo - step, step), clean(lo + step, step)], ticks: [clean(lo, step)], step };
  }
  const step = roundStep((hi - lo) / Math.max(1, count));
  const from = Math.floor(lo / step + 1e-9) * step;
  const to = Math.ceil(hi / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let i = 0; i <= 1000; i++) {
    const v = from + i * step;
    if (v > to + step * 1e-6) break;
    ticks.push(clean(v, step));
  }
  return { domain: [clean(from, step), clean(to, step)], ticks, step };
}

export type TimeUnit = 'millisecond' | 'second' | 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year';

export interface TimeTicks {
  ticks: number[];
  unit: TimeUnit;
}

const FIXED: [TimeUnit, number][] = [
  ['second', SECOND_MS],
  ['second', 2 * SECOND_MS],
  ['second', 5 * SECOND_MS],
  ['second', 15 * SECOND_MS],
  ['second', 30 * SECOND_MS],
  ['minute', MINUTE_MS],
  ['minute', 2 * MINUTE_MS],
  ['minute', 5 * MINUTE_MS],
  ['minute', 15 * MINUTE_MS],
  ['minute', 30 * MINUTE_MS],
  ['hour', HOUR_MS],
  ['hour', 2 * HOUR_MS],
  ['hour', 3 * HOUR_MS],
  ['hour', 6 * HOUR_MS],
  ['hour', 12 * HOUR_MS],
  ['day', DAY_MS],
  ['day', 2 * DAY_MS],
  ['week', 7 * DAY_MS],
];
const MONTH_STEPS = [1, 2, 3, 6];
const MONTH_MS = 30.436875 * DAY_MS;
const YEAR_MS = 365.2425 * DAY_MS;
/** 1970-01-05, the first Monday: weeks are ticked on Mondays. */
const FIRST_MONDAY = 4 * DAY_MS;

/** Midnight UTC on the first of a month, for any year (Date.UTC reads years 0 to 99 as 1900s). */
function monthStart(year: number, month: number): number {
  const d = new Date(0);
  d.setUTCFullYear(year, month, 1);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
}

/** About `count` ticks for UTC milliseconds from lo to hi, on whole seconds, minutes, hours, days, Mondays, months or years. */
export function timeTicks(lo: number, hi: number, count: number): TimeTicks {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { ticks: [], unit: 'day' };
  if (hi < lo) [lo, hi] = [hi, lo];
  const target = (hi - lo) / Math.max(1, count);
  if (target < SECOND_MS) {
    return { ticks: numberTicks(lo, hi, count).ticks.filter((v) => v >= lo && v <= hi), unit: 'millisecond' };
  }
  for (const [unit, step] of FIXED) {
    if (step < target) continue;
    const origin = unit === 'week' ? FIRST_MONDAY : 0;
    const ticks: number[] = [];
    for (let v = Math.ceil((lo - origin) / step) * step + origin; v <= hi; v += step) ticks.push(v);
    return { ticks, unit };
  }
  const start = new Date(lo);
  if (target < 6.5 * MONTH_MS) {
    const months = MONTH_STEPS.find((m) => m * MONTH_MS >= target) ?? 6;
    const ticks: number[] = [];
    let year = start.getUTCFullYear();
    let month = Math.ceil(start.getUTCMonth() / months) * months;
    for (let i = 0; i < 1000; i++) {
      const v = monthStart(year, month);
      if (v > hi) break;
      if (v >= lo) ticks.push(v);
      month += months;
      if (month >= 12) {
        year += Math.floor(month / 12);
        month %= 12;
      }
    }
    return { ticks, unit: 'month' };
  }
  const years = Math.max(1, roundStep(target / YEAR_MS));
  const ticks: number[] = [];
  for (let year = Math.ceil(start.getUTCFullYear() / years) * years; ticks.length < 1000; year += years) {
    const v = monthStart(year, 0);
    if (v > hi) break;
    if (v >= lo) ticks.push(v);
  }
  return { ticks, unit: 'year' };
}

// -------------------------------------------------------------------------------------------------
// Text

const dateFormats = new Map<string, Intl.DateTimeFormat>();

function dateFormat(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let f = dateFormats.get(key);
  if (f === undefined) {
    f = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...options });
    dateFormats.set(key, f);
  }
  return f;
}

/**
 * A time tick's text in the locale's words, in UTC: the year, the month, the day, or the time. A
 * tick of minutes or hours says the day too when it is the first or starts a day, as `day`.
 */
export function timeTickText(
  ms: number,
  unit: TimeUnit,
  locale: string,
  first: boolean,
  years: boolean,
): { text: string; day: string | null } {
  switch (unit) {
    case 'year':
      return { text: dateFormat(locale, { year: 'numeric' }).format(ms), day: null };
    case 'month':
      return { text: dateFormat(locale, { month: 'short', year: 'numeric' }).format(ms), day: null };
    case 'day':
    case 'week':
      return {
        text: dateFormat(
          locale,
          years ? { day: 'numeric', month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' },
        ).format(ms),
        day: null,
      };
    default: {
      const seconds = unit === 'second' || unit === 'millisecond';
      const text = dateFormat(locale, {
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        ...(seconds ? { second: '2-digit' } : {}),
        ...(unit === 'millisecond' ? { fractionalSecondDigits: 3 } : {}),
      }).format(ms);
      const startsDay = ms % DAY_MS === 0;
      return {
        text,
        day:
          first || startsDay
            ? dateFormat(
                locale,
                years ? { day: 'numeric', month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' },
              ).format(ms)
            : null,
      };
    }
  }
}

const numberFormats = new Map<string, Intl.NumberFormat>();

/** A number tick's text: grouped as the locale writes numbers, with the decimals its step needs. */
export function numberTickText(v: number, step: number, locale: string): string {
  const digits = decimalsOf(step);
  const key = `${locale}|${digits}`;
  let f = numberFormats.get(key);
  if (f === undefined) {
    f = new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
    numberFormats.set(key, f);
  }
  return f.format(v);
}

/** An x value as the data grid shows it: an ISO date or UTC date-time, or the number. */
export function xText(v: number, type: XType): string {
  if (type === 'date') return new Date(v).toISOString().slice(0, 10);
  if (type === 'datetime') return new Date(v).toISOString().replace('.000Z', 'Z');
  return String(v);
}

/** A bound as the From and To fields show it. */
export function boundText(v: number, type: XType): string {
  return xText(v, type);
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?Z?$/i;

/**
 * A bound typed in the From or To field, in the x column's values: a date, a date and time in UTC,
 * or a number; null when the text is none of these. A plain date ends at its last millisecond
 * when it is the upper bound of date-times.
 */
export function parseBound(text: string, type: XType, upper: boolean): number | null {
  const s = text.trim();
  if (s === '') return null;
  if (!isTime(type)) {
    if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  const date = DATE.exec(s);
  if (date !== null) {
    const ms = monthStart(Number(date[1]), Number(date[2]) - 1) + (Number(date[3]) - 1) * DAY_MS;
    if (new Date(ms).toISOString().slice(0, 10) !== s) return null;
    return type === 'datetime' && upper ? ms + DAY_MS - 1 : ms;
  }
  const m = DATE_TIME.exec(s);
  if (m === null) return null;
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  const ms =
    monthStart(Number(m[1]), Number(m[2]) - 1) +
    (Number(m[3]) - 1) * DAY_MS +
    Number(m[4]) * HOUR_MS +
    Number(m[5]) * MINUTE_MS +
    Number(m[6] ?? 0) * SECOND_MS +
    Number((m[7] ?? '0').padEnd(3, '0'));
  if (
    new Date(ms).toISOString().slice(0, 10) !== day ||
    Number(m[4]) > 23 ||
    Number(m[5]) > 59 ||
    Number(m[6] ?? 0) > 59
  )
    return null;
  return ms;
}

// -------------------------------------------------------------------------------------------------
// Lines

export interface Lines {
  /** Path data of the line: one subpath per run of points between breaks. */
  line: string;
  /** Path data of the points drawn as dots: zero-length subpaths, which round caps draw as dots. */
  dots: string;
}

const px = (v: number) => Math.round(v * 10) / 10;

/**
 * What a panel draws of a column's points: a line through each run of points between breaks, and
 * a dot for a point standing alone. With `pointsOnly` (rows that share an x) every point is a dot.
 */
export function linesOf(
  xs: readonly number[],
  ys: readonly number[],
  breaks: readonly number[],
  sx: (v: number) => number,
  sy: (v: number) => number,
  pointsOnly: boolean,
): Lines {
  const broken = new Set(breaks);
  const line: string[] = [];
  const dots: string[] = [];
  const n = Math.min(xs.length, ys.length);
  for (let i = 0; i < n; i++) {
    const x = px(sx(xs[i] as number));
    const y = px(sy(ys[i] as number));
    const starts = i === 0 || broken.has(i);
    const ends = i === n - 1 || broken.has(i + 1);
    if (pointsOnly || (starts && ends)) {
      dots.push(`M${x} ${y}h0`);
      continue;
    }
    line.push(`${starts ? 'M' : 'L'}${x} ${y}`);
  }
  return { line: line.join(''), dots: dots.join('') };
}

/** The index of the point whose x is nearest to `x`, the first among equals; -1 when there is none. */
export function nearest(xs: readonly number[], x: number): number {
  if (xs.length === 0) return -1;
  let lo = 0;
  let hi = xs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((xs[mid] as number) < x) lo = mid + 1;
    else hi = mid;
  }
  // lo is the first point at or after x; the one before may be nearer.
  if (lo > 0) {
    const before = xs[lo - 1] as number;
    if (x - before <= (xs[lo] as number) - x) {
      let i = lo - 1;
      while (i > 0 && xs[i - 1] === before) i--;
      return i;
    }
  }
  return lo;
}

// -------------------------------------------------------------------------------------------------
// Ranges

/**
 * A range narrowed to the x column's values: whole days for dates, whole milliseconds for
 * date-times, whole numbers for a whole-number column, and for numbers to four significant
 * digits of its width. Null when nothing of the column's values lies in it.
 */
export function snapRange(range: Range, type: XType): Range | null {
  let [lo, hi] = range[0] <= range[1] ? range : [range[1], range[0]];
  if (type === 'date') {
    lo = Math.ceil(lo / DAY_MS) * DAY_MS;
    hi = Math.floor(hi / DAY_MS) * DAY_MS;
  } else if (type === 'datetime') {
    // The coarsest of a day, an hour, a minute, a second or a millisecond that is still finer
    // than a thousandth of the range: about a pixel, and round to read.
    const step = [DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS].find((u) => u <= (hi - lo) / 1000) ?? 1;
    lo = Math.ceil(lo / step) * step;
    hi = Math.floor(hi / step) * step;
  } else if (type === 'integer') {
    lo = Math.ceil(lo);
    hi = Math.floor(hi);
  } else if (hi > lo) {
    const step = 10 ** (Math.floor(Math.log10(hi - lo)) - 3);
    lo = clean(Math.ceil(lo / step - 1e-9) * step, step);
    hi = clean(Math.floor(hi / step + 1e-9) * step, step);
  }
  return Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi ? [lo, hi] : null;
}

/**
 * The range after zooming by `factor` (below 1 in, above 1 out) around `centre`, kept inside the
 * extent; null, the whole extent, when zooming out reaches it.
 */
export function zoomed(range: Range | null, extent: Range, centre: number, factor: number, type: XType): Range | null {
  const [lo, hi] = range ?? extent;
  const width = (hi - lo) * factor;
  if (width >= extent[1] - extent[0]) return null;
  const c = Math.min(Math.max(centre, lo), hi);
  let from = c - (c - lo) * factor;
  let to = from + width;
  if (from < extent[0]) [from, to] = [extent[0], extent[0] + width];
  if (to > extent[1]) [from, to] = [extent[1] - width, extent[1]];
  const snapped = snapRange([from, to], type);
  if (snapped === null || (snapped[0] === lo && snapped[1] === hi)) return range;
  return snapped;
}

/** The filter step a range becomes: the rows whose x is in it, both ends included. */
export function rangePredicate(
  x: XAxis,
  range: Range,
): { predicate: Predicate; from: string; to: string } | { reason: string } {
  const [lo, hi] = range;
  let low: PredicateValue;
  let high: PredicateValue;
  switch (x.type) {
    case 'date': {
      const from = Math.ceil(lo / DAY_MS) * DAY_MS;
      const to = Math.floor(hi / DAY_MS) * DAY_MS;
      if (from > to) return { reason: t('No whole day lies in this range.') };
      low = { date: xText(from, 'date') };
      high = { date: xText(to, 'date') };
      break;
    }
    case 'datetime': {
      const from = Math.ceil(lo);
      const to = Math.floor(hi);
      if (from > to) return { reason: t('No millisecond lies in this range.') };
      low = { datetime: new Date(from).toISOString() };
      high = { datetime: new Date(to).toISOString() };
      break;
    }
    case 'integer': {
      const from = Math.ceil(lo);
      const to = Math.floor(hi);
      if (from > to) return { reason: t('No whole number lies in this range.') };
      [low, high] = [from, to];
      break;
    }
    case 'number':
      [low, high] = [lo, hi];
      break;
  }
  const text = (v: PredicateValue) =>
    typeof v === 'object' ? ('date' in v ? v.date : v.datetime.replace('.000Z', 'Z')) : String(v);
  return { predicate: { column: x.columnId, op: 'between', low, high }, from: text(low), to: text(high) };
}
