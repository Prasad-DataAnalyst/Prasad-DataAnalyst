/**
 * The time a site's equipment ran, from run signals (SAD decision D-50): readings that say whether
 * a compressor, a pump or the site itself was running when they were taken. The native engine
 * (run_signals.rs) works it out by the same rules.
 *
 * - A series is the readings of one piece of equipment at a site, in every dataset that names it.
 *   Datasets that name no equipment give readings of the site itself: when their readings of a site
 *   follow one another in time, as months of one record do, they are one series, and otherwise one
 *   for each dataset, as records of two compressors would be.
 * - Of a series' readings at one time, the last holds, in the order of the datasets and their rows.
 * - A reading holds until the series' next one, as in a resample (decision D-45): the last holds for
 *   no time, as nothing says how long it lasted, and a date's holds for its own day at most.
 * - The site runs while any of its equipment runs, and is stopped while all of it is. The rest of the
 *   period is not known.
 *
 * Times are whole milliseconds, so every sum is exact, whatever the order it is made in.
 */
import type { CellValue, RunCondition } from '@tw/model';
import { nameOf } from './hierarchy';

export type RunState = 'running' | 'stopped' | 'unknown';

/** What became of a reading: the milliseconds of the period it held for, or why it counts for nothing. */
export type ReadingUse = { held: number } | { reason: 'same-time' | 'outside-period' };

/** The milliseconds of the period a site ran and was stopped; the rest of it is not known. */
export interface SiteRunTime {
  running: number;
  stopped: number;
}

const MS_PER_DAY = 86_400_000;

/** What a reading's value says under a condition; one with no value says nothing. */
export function runStateOf(c: RunCondition): (v: CellValue) => RunState {
  if (c.test === 'states') {
    const says = new Map<string, RunState>();
    for (const s of c.running) says.set(s, 'running');
    for (const s of c.stopped) says.set(s, 'stopped');
    return (v) => {
      const state = nameOf(v);
      return state === null ? 'unknown' : (says.get(state) ?? 'unknown');
    };
  }
  const { test, value } = c;
  return (v) => {
    if (typeof v !== 'number') return 'unknown';
    const runs =
      test === 'above' ? v > value : test === 'at-least' ? v >= value : test === 'below' ? v < value : v <= value;
    return runs ? 'running' : 'stopped';
  };
}

/** A series' readings, each with its place among all the readings added. */
interface Series {
  index: number[];
  at: number[];
  date: boolean[];
  state: RunState[];
}

interface SiteSeries {
  equipment: Map<string, Series>;
  /** The readings of the site itself, by dataset. */
  own: Map<number, Series>;
}

/** Time a series is known to run, or to be stopped. */
interface Span {
  state: 'running' | 'stopped';
  from: number;
  to: number;
}

const HELD = 0;
const SAME_TIME = 1;
const OUTSIDE = 2;

/**
 * The readings of a project's run signals, added in the order of its datasets and their rows, and
 * then weighed once.
 */
export class RunReadings {
  private count = 0;
  private readonly bySite = new Map<string, SiteSeries>();
  private held = new Float64Array(0);
  private why = new Uint8Array(0);
  /** Each site with a reading that counts, once weighed. */
  readonly sites = new Map<string, SiteRunTime>();

  /** The period: its first instant and the first after it, in milliseconds since 1970-01-01 UTC. */
  constructor(
    readonly from: number,
    readonly to: number,
  ) {}

  /** Adds a reading taken at an instant, or on a date when `date`, the instant being the day's first. */
  add(dataset: number, site: string, equipment: string | null, at: number, date: boolean, state: RunState): void {
    let s = this.bySite.get(site);
    if (s === undefined) {
      s = { equipment: new Map(), own: new Map() };
      this.bySite.set(site, s);
    }
    let series = equipment === null ? s.own.get(dataset) : s.equipment.get(equipment);
    if (series === undefined) {
      series = { index: [], at: [], date: [], state: [] };
      if (equipment === null) s.own.set(dataset, series);
      else s.equipment.set(equipment, series);
    }
    series.index.push(this.count++);
    series.at.push(at);
    series.date.push(date);
    series.state.push(state);
  }

  /** Works out the time each reading held for and the time each site ran, once every reading is added. */
  weigh(): void {
    this.held = new Float64Array(this.count);
    this.why = new Uint8Array(this.count);
    for (const [site, s] of this.bySite) {
      const known: Span[][] = [];
      for (const series of [...s.equipment.values(), ...ownSeries([...s.own.values()])]) {
        const spans = this.hold(series);
        if (spans !== null) known.push(spans);
      }
      if (known.length > 0) this.sites.set(site, runTime(known));
    }
    // The readings are weighed: only what became of each is asked for from now on.
    this.bySite.clear();
  }

  /** What became of the reading added `i`th, from 0. */
  use(i: number): ReadingUse {
    const why = this.why[i];
    return why === HELD ? { held: this.held[i] ?? 0 } : { reason: why === SAME_TIME ? 'same-time' : 'outside-period' };
  }

  /**
   * Works out how long each of a series' readings holds in the period, and gives the time it is known
   * to run or to be stopped, in time order; null when none of its readings counts.
   */
  private hold(s: Series): Span[] | null {
    const spans: Span[] = [];
    let counted = false;
    const order = inTimeOrder(s);
    for (let k = 0; k < order.length; k++) {
      const i = order[k] as number;
      const index = s.index[i] as number;
      const at = s.at[i] as number;
      const next = k + 1 < order.length ? (s.at[order[k + 1] as number] as number) : null;
      const until = s.date[i] === true ? Math.min(at + MS_PER_DAY, next ?? Infinity) : (next ?? at);
      const from = Math.max(at, this.from);
      const to = Math.min(until, this.to);
      if (to <= from && (at < this.from || at >= this.to)) {
        this.why[index] = OUTSIDE;
        continue;
      }
      if (next === at) {
        this.why[index] = SAME_TIME;
        continue;
      }
      counted = true;
      if (to <= from) continue;
      this.held[index] = to - from;
      const state = s.state[i] as RunState;
      if (state === 'unknown') continue;
      const last = spans[spans.length - 1];
      if (last !== undefined && last.state === state && last.to === from) last.to = to;
      else spans.push({ state, from, to });
    }
    return counted ? spans : null;
  }
}

/** A series' readings in time order, those at one time in the order they were added. */
function inTimeOrder(s: Series): number[] {
  const order = s.at.map((_, i) => i);
  const before = (a: number, b: number) =>
    (s.at[a] as number) - (s.at[b] as number) || (s.index[a] as number) - (s.index[b] as number);
  // A record is mostly in time order already.
  for (let i = 1; i < order.length; i++) if (before(i - 1, i) > 0) return order.sort(before);
  return order;
}

/**
 * The series of a site's own readings, given by dataset: one when each dataset's readings end by the
 * time the next one's start, and otherwise each dataset's.
 */
function ownSeries(byDataset: Series[]): Series[] {
  if (byDataset.length < 2) return byDataset;
  const ends = byDataset
    .map((s) => {
      let first = Infinity;
      let last = -Infinity;
      for (const at of s.at) {
        if (at < first) first = at;
        if (at > last) last = at;
      }
      return { first, last };
    })
    .sort((a, b) => a.first - b.first || a.last - b.last);
  for (let i = 1; i < ends.length; i++) {
    if ((ends[i]?.first ?? 0) < (ends[i - 1]?.last ?? 0)) return byDataset;
  }
  const one: Series = { index: [], at: [], date: [], state: [] };
  for (const s of byDataset) {
    for (let i = 0; i < s.at.length; i++) {
      one.index.push(s.index[i] as number);
      one.at.push(s.at[i] as number);
      one.date.push(s.date[i] as boolean);
      one.state.push(s.state[i] as RunState);
    }
  }
  return [one];
}

/** The time any of a site's series runs, and the time all of them are stopped. */
function runTime(series: readonly Span[][]): SiteRunTime {
  const edges: { at: number; running: number; stopped: number }[] = [];
  for (const spans of series) {
    for (const s of spans) {
      const [running, stopped] = s.state === 'running' ? [1, 0] : [0, 1];
      edges.push({ at: s.from, running, stopped }, { at: s.to, running: -running, stopped: -stopped });
    }
  }
  edges.sort((a, b) => a.at - b.at);
  const time = { running: 0, stopped: 0 };
  let [running, stopped, at] = [0, 0, 0];
  for (const e of edges) {
    if (running > 0) time.running += e.at - at;
    else if (stopped === series.length) time.stopped += e.at - at;
    running += e.running;
    stopped += e.stopped;
    at = e.at;
  }
  return time;
}
