/**
 * The points a chart draws (getSeries, FR-MAP-01, SAD decision D-31): number columns of a stage
 * against a date, date-time or number column. The matched rows are ordered by x, then row ID. A
 * column with at most four numbers per span of the x range keeps them all; a longer one keeps, in
 * each span, its first, last, least and greatest number, the first in that order among equals,
 * which draws the same line at one span per pixel column. A line breaks wherever a matched row in
 * between has no number. The native engine gives the same answer (engine.rs, get_series).
 */
import {
  SERIES_BUCKETS_DEFAULT,
  SERIES_BUCKETS_MAX,
  SERIES_MAX,
  tx,
  typeWord,
  type CellValue,
  type ColumnSchema,
  type SeriesLine,
  type SeriesRequest,
  type SeriesWindow,
} from '@tw/model';
import type { View } from '@tw/table';
import type { DatasetState } from './state';
import { viewFor } from './views';
import { invalid, requireStage, requireVisibleColumn } from './windows';

type XType = SeriesWindow['x']['type'];

/** A request's value as the refusals quote it: JSON, or `undefined` when the member is missing. */
function quoted(v: unknown): string {
  return JSON.stringify(v) ?? String(v);
}

function xColumn(view: View, id: unknown): ColumnSchema & { type: { value: XType } } {
  if (typeof id !== 'string') {
    throw invalid(
      tx`The x axis needs a column ID; it was ${quoted(id)}.`,
      tx`Choose a date, date-time or number column for the x axis.`,
    );
  }
  const c = requireVisibleColumn(view, id);
  const type = c.type.value;
  if (type !== 'date' && type !== 'datetime' && type !== 'integer' && type !== 'number') {
    throw invalid(
      tx`The column ${c.name} is of type ${typeWord(type)}; the x axis needs a date, date-time or number column.`,
      tx`Choose a date, date-time or number column for the x axis.`,
    );
  }
  return c as ColumnSchema & { type: { value: XType } };
}

function yColumns(view: View, ids: unknown): ColumnSchema[] {
  if (
    !Array.isArray(ids) ||
    ids.length < 1 ||
    ids.length > SERIES_MAX ||
    !ids.every((id): id is string => typeof id === 'string')
  ) {
    throw invalid(
      tx`A chart plots 1 to ${SERIES_MAX} columns, named by their IDs; it was asked for ${quoted(ids)}.`,
      tx`Choose 1 to ${SERIES_MAX} number columns to plot.`,
    );
  }
  const seen = new Set<string>();
  return ids.map((id) => {
    const c = requireVisibleColumn(view, id);
    if (c.type.value !== 'integer' && c.type.value !== 'number') {
      throw invalid(
        tx`The column ${c.name} is of type ${typeWord(c.type.value)}; only whole-number and number columns can be plotted.`,
        tx`Choose number columns to plot.`,
      );
    }
    if (seen.has(id)) throw invalid(tx`The column ${c.name} is plotted twice.`, tx`Plot each column once.`);
    seen.add(id);
    return c;
  });
}

function requireBuckets(v: unknown): number {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= SERIES_BUCKETS_MAX) return v;
  throw invalid(
    tx`buckets must be a whole number from 1 to ${SERIES_BUCKETS_MAX}; it was ${typeof v === 'string' ? v : quoted(v)}.`,
    tx`Pass a number of buckets from 1 to ${SERIES_BUCKETS_MAX}.`,
  );
}

function requireRange(v: unknown): [number, number] {
  const ok =
    Array.isArray(v) &&
    v.length === 2 &&
    v.every((x) => typeof x === 'number' && Number.isFinite(x)) &&
    (v[0] as number) <= (v[1] as number);
  if (!ok) {
    throw invalid(
      tx`The range must be two finite numbers [from, to] with from ≤ to; it was ${quoted(v)}.`,
      tx`Pass the range in the x column's values: numbers, or milliseconds since 1970 for dates and date-times.`,
    );
  }
  return v as [number, number];
}

/** A cell's x: the number, or milliseconds since 1970 for a date or a date-time; NaN for no value. */
function xValue(v: CellValue): number {
  if (typeof v === 'number') return v;
  if (v === null || typeof v !== 'object') return NaN;
  if ('date' in v) return Date.parse(`${v.date}T00:00:00.000Z`);
  if ('datetime' in v) return Date.parse(v.datetime);
  return NaN;
}

/** The span of `buckets` equal spans of [lo, lo + span] that holds v; the last holds the upper end. */
export function bucketOf(v: number, lo: number, span: number, buckets: number): number {
  const f = ((v - lo) / span) * buckets;
  if (!(f >= 0)) return 0;
  if (f >= buckets - 1) return buckets - 1;
  return Math.floor(f);
}

/** Positions (in x order) of the numbers a column keeps: all, or each span's first, least, greatest and last. */
function kept(
  ys: Float64Array,
  xs: Float64Array,
  order: Uint32Array,
  present: number,
  buckets: number,
  domain: [number, number],
): number[] {
  const keep: number[] = [];
  if (present <= 4 * buckets) {
    for (let p = 0; p < order.length; p++) if (!Number.isNaN(ys[order[p] as number])) keep.push(p);
    return keep;
  }
  const [lo, hi] = domain;
  const span = hi - lo;
  let bucket = -1;
  let first = 0;
  let last = 0;
  let least = 0;
  let most = 0;
  const flush = () => {
    if (bucket < 0) return;
    const picked = [...new Set([first, least, most, last])].sort((a, b) => a - b);
    keep.push(...picked);
  };
  for (let p = 0; p < order.length; p++) {
    const i = order[p] as number;
    const v = ys[i] as number;
    if (Number.isNaN(v)) continue;
    const b = bucketOf(xs[i] as number, lo, span, buckets);
    if (b !== bucket) {
      flush();
      bucket = b;
      first = last = least = most = p;
      continue;
    }
    last = p;
    if (v < (ys[order[least] as number] as number)) least = p;
    if (v > (ys[order[most] as number] as number)) most = p;
  }
  flush();
  return keep;
}

function line(
  c: ColumnSchema,
  ys: Float64Array,
  xs: Float64Array,
  rowIds: Float64Array,
  order: Uint32Array,
  buckets: number,
  domain: [number, number] | null,
): SeriesLine {
  let missing = 0;
  for (const i of order) if (Number.isNaN(ys[i])) missing++;
  const present = order.length - missing;
  const keep = domain === null ? [] : kept(ys, xs, order, present, buckets, domain);
  // A break before a kept point when a matched row with no number lies between it and the one before.
  const breaks: number[] = [];
  let nulls = 0;
  let before = 0;
  for (let p = 0, k = 0; p < order.length && k < keep.length; p++) {
    if (p === keep[k]) {
      if (k > 0 && nulls > before) breaks.push(k);
      before = nulls;
      k++;
    }
    if (Number.isNaN(ys[order[p] as number])) nulls++;
  }
  const at = (a: Float64Array) => keep.map((p) => a[order[p] as number] as number);
  return {
    columnId: c.id,
    name: c.name,
    unit: c.unit.value,
    missing,
    x: at(xs),
    y: at(ys),
    rowIds: at(rowIds),
    breaks,
  };
}

export function seriesWindow(ds: DatasetState, q: SeriesRequest): SeriesWindow {
  const stage = requireStage(q.stage);
  const view = viewFor(ds, stage);
  const xc = xColumn(view, q.x);
  const ycs = yColumns(view, q.y);
  const buckets = q.buckets === undefined ? SERIES_BUCKETS_DEFAULT : requireBuckets(q.buckets);
  const range = q.range === undefined ? null : requireRange(q.range);

  // The matched rows in row order: x, row ID and each column's number, NaN for none.
  const n = view.rowCount;
  const xs = new Float64Array(n);
  const rowIds = new Float64Array(n);
  const ys = ycs.map(() => new Float64Array(n));
  let placed = 0;
  let matched = 0;
  let least = Infinity;
  let greatest = -Infinity;
  for (const r of view.rows()) {
    const x = xValue(view.value(r, xc.id));
    if (!Number.isFinite(x)) continue;
    placed++;
    if (x < least) least = x;
    if (x > greatest) greatest = x;
    if (range !== null && (x < range[0] || x > range[1])) continue;
    xs[matched] = x;
    rowIds[matched] = r;
    ycs.forEach((c, j) => {
      const v = view.value(r, c.id);
      (ys[j] as Float64Array)[matched] = typeof v === 'number' && Number.isFinite(v) ? v : NaN;
    });
    matched++;
  }

  // Ordered by x, then row ID: rows come in row-ID order, so ties keep their places.
  const order = new Uint32Array(matched);
  let sorted = true;
  for (let i = 0; i < matched; i++) {
    order[i] = i;
    if (i > 0 && (xs[i] as number) < (xs[i - 1] as number)) sorted = false;
  }
  if (!sorted) order.sort((a, b) => (xs[a] as number) - (xs[b] as number) || a - b);
  let repeats = false;
  for (let p = 1; p < matched && !repeats; p++) repeats = xs[order[p] as number] === xs[order[p - 1] as number];
  // Every placed row's x, in the range or not, so a chart knows how far it can zoom out.
  const extent: [number, number] | null = placed === 0 ? null : [least, greatest];
  const domain = range ?? extent;

  const series = ycs.map((c, j) => line(c, ys[j] as Float64Array, xs, rowIds, order, buckets, domain));
  return {
    datasetId: ds.id,
    stage,
    x: { columnId: xc.id, name: xc.name, type: xc.type.value, unit: xc.unit.value },
    rows: n,
    placed,
    matched,
    extent,
    buckets,
    decimated: series.some((s) => s.x.length < matched - s.missing),
    repeats,
    series,
  };
}
