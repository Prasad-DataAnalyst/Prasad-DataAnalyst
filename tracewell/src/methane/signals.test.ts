import { describe, expect, it } from 'vitest';
import type { CellValue, RunCondition } from '@tw/model';
import { RunReadings, runStateOf, type ReadingUse, type RunState } from './signals';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A period of ten days from day 0. */
const PERIOD: [number, number] = [0, 10 * DAY];

/** A reading: its dataset, site, equipment, hour, whether it is a date's, and what it says. */
type R = [dataset: number, site: string, equipment: string | null, hour: number, state: RunState, date?: boolean];

function weigh(readings: R[], [from, to] = PERIOD) {
  const all = new RunReadings(from, to);
  for (const [dataset, site, equipment, hour, state, date] of readings) {
    all.add(dataset, site, equipment, hour * HOUR, date ?? false, state);
  }
  all.weigh();
  const use = (u: ReadingUse) => ('held' in u ? u.held / HOUR : u.reason);
  return {
    uses: readings.map((_, i) => use(all.use(i))),
    hours: Object.fromEntries(
      [...all.sites].map(([site, t]) => [site, [t.running / HOUR, t.stopped / HOUR] as [number, number]]),
    ),
  };
}

describe('the time a site ran, from run signals', () => {
  it('holds each reading until the next one of its equipment, and the last for no time', () => {
    const r = weigh([
      [0, 'North', 'K-101', 0, 'running'],
      [0, 'North', 'K-101', 5, 'stopped'],
      [0, 'North', 'K-101', 12, 'unknown'],
      [0, 'North', 'K-101', 20, 'running'],
      [0, 'North', 'K-101', 100, 'running'],
    ]);
    expect(r.uses).toEqual([5, 7, 8, 80, 0]);
    expect(r.hours).toEqual({ North: [85, 7] });
  });

  it('counts a site as running while any of its equipment runs, and as stopped only while all of it is', () => {
    const r = weigh([
      [0, 'North', 'K-101', 0, 'running'],
      [0, 'North', 'K-101', 10, 'stopped'],
      [0, 'North', 'K-101', 30, 'stopped'],
      [0, 'North', 'K-102', 5, 'running'],
      [0, 'North', 'K-102', 20, 'stopped'],
      [0, 'North', 'K-102', 25, 'stopped'],
      // Another site's equipment of the same name is its own.
      [0, 'South', 'K-101', 0, 'stopped'],
      [0, 'South', 'K-101', 3, 'stopped'],
    ]);
    // North runs from 0 to 20: 10 hours of K-101 and 15 of K-102, 5 of them together. It is known to
    // be stopped from 20 to 25 only: after that nothing says how long K-102's last reading held.
    expect(r.hours).toEqual({ North: [20, 5], South: [0, 3] });
  });

  it('takes the last of the readings at one time, in the order they are given', () => {
    const r = weigh([
      [0, 'North', 'K-101', 0, 'stopped'],
      [0, 'North', 'K-101', 0, 'running'],
      [0, 'North', 'K-101', 4, 'stopped'],
      [1, 'North', 'K-101', 4, 'running'],
      [1, 'North', 'K-101', 6, 'running'],
    ]);
    expect(r.uses).toEqual(['same-time', 4, 'same-time', 2, 0]);
    expect(r.hours).toEqual({ North: [6, 0] });
  });

  it('reads readings in any order by their times', () => {
    const inOrder: R[] = [
      [0, 'North', 'K-101', 0, 'running'],
      [0, 'North', 'K-101', 6, 'stopped'],
      [0, 'North', 'K-101', 9, 'running'],
      [0, 'North', 'K-101', 11, 'stopped'],
    ];
    const r = weigh([inOrder[2], inOrder[0], inOrder[3], inOrder[1]] as R[]);
    expect(r.uses).toEqual([2, 6, 0, 3]);
    expect(r.hours).toEqual(weigh(inOrder).hours);
  });

  it('counts the part of a hold in the period, and leaves out the readings that do not reach it', () => {
    const readings: R[] = [
      [0, 'North', 'K-101', -100, 'running'],
      [0, 'North', 'K-101', -50, 'running'],
      [0, 'North', 'K-101', 10, 'stopped'],
      [0, 'North', 'K-101', 230, 'running'],
      [0, 'North', 'K-101', 300, 'stopped'],
      // Read twice before the period: the one that holds into it is the later row.
      [0, 'North', 'K-102', -1, 'stopped'],
      [0, 'North', 'K-102', -1, 'running'],
      [0, 'North', 'K-102', 2, 'stopped'],
      [0, 'North', 'K-102', 240, 'running'],
      // A site with no reading that reaches the period has no run time.
      [0, 'West', 'K-1', -20, 'running'],
      [0, 'West', 'K-1', 0, 'running'],
      [0, 'East', 'K-1', -20, 'running'],
      [0, 'East', 'K-1', -10, 'running'],
    ];
    const r = weigh(readings);
    expect(r.uses).toEqual([
      'outside-period',
      10,
      220,
      10,
      'outside-period',
      'outside-period',
      2,
      238,
      'outside-period',
      'outside-period',
      0,
      'outside-period',
      'outside-period',
    ]);
    expect(r.hours).toEqual({ North: [20, 220], West: [0, 0] });
  });

  it('holds a date for its day, or until a later reading that day', () => {
    const r = weigh([
      [0, 'North', null, 0, 'running', true],
      [0, 'North', null, 24, 'stopped', true],
      // No row for the third day: it is not known.
      [0, 'North', null, 72, 'running', true],
    ]);
    expect(r.uses).toEqual([24, 24, 24]);
    expect(r.hours).toEqual({ North: [48, 24] });
    const mixed = weigh([
      [0, 'North', 'K-101', 0, 'running', true],
      [1, 'North', 'K-101', 6, 'stopped'],
      [1, 'North', 'K-101', 8, 'stopped'],
    ]);
    expect(mixed.uses).toEqual([6, 2, 0]);
    expect(mixed.hours).toEqual({ North: [6, 2] });
  });

  it("reads the same equipment's readings in several datasets as one record", () => {
    const r = weigh([
      [0, 'North', 'K-101', 0, 'running'],
      [0, 'North', 'K-101', 10, 'running'],
      [1, 'North', 'K-101', 12, 'stopped'],
      [1, 'North', 'K-101', 20, 'stopped'],
    ]);
    expect(r.uses).toEqual([10, 2, 8, 0]);
    expect(r.hours).toEqual({ North: [12, 8] });
  });

  it("reads a site's own readings as one record when its datasets follow one another, and apart when they overlap", () => {
    // Two months of one record, the second dataset first, both with the reading where they meet.
    const months = weigh([
      [0, 'North', null, 10, 'running'],
      [0, 'North', null, 20, 'stopped'],
      [0, 'North', null, 30, 'stopped'],
      [1, 'North', null, 0, 'stopped'],
      [1, 'North', null, 10, 'stopped'],
    ]);
    // Of the two at hour 10, the later dataset's holds.
    expect(months.uses).toEqual(['same-time', 10, 0, 10, 10]);
    expect(months.hours).toEqual({ North: [0, 30] });
    // Two compressors' records at once are two pieces of equipment, though neither is named.
    const both = weigh([
      [0, 'North', null, 0, 'running'],
      [0, 'North', null, 10, 'stopped'],
      [0, 'North', null, 20, 'stopped'],
      [1, 'North', null, 5, 'stopped'],
      [1, 'North', null, 15, 'running'],
      [1, 'North', null, 25, 'stopped'],
    ]);
    expect(both.uses).toEqual([10, 10, 0, 10, 10, 0]);
    // 0 to 10 and 15 to 25 running, 10 to 15 both stopped.
    expect(both.hours).toEqual({ North: [20, 5] });
    // A record that names its equipment is apart from the site's own.
    const named = weigh([
      [0, 'North', null, 0, 'stopped'],
      [0, 'North', null, 8, 'stopped'],
      [1, 'North', 'K-101', 8, 'running'],
      [1, 'North', 'K-101', 9, 'stopped'],
    ]);
    expect(named.hours).toEqual({ North: [1, 0] });
  });

  it('gives the time a count of every hour does, for records of every shape', () => {
    // A generator of its own, so the records are the same on every run.
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
    const states: RunState[] = ['running', 'stopped', 'unknown'];
    for (let round = 0; round < 60; round++) {
      const units = 1 + next(4);
      const readings: R[] = [];
      for (let i = 0; i < 5 + next(60); i++) {
        const date = round % 3 === 0;
        const hour = date ? 24 * (next(14) - 2) : next(300) - 30;
        readings.push([next(2), 'North', `K-${next(units)}`, hour, states[next(3)] as RunState, date]);
      }
      // Hour by hour: each piece of equipment is as its last reading by then says, if that still holds.
      let [running, stopped] = [0, 0];
      const names = [...new Set(readings.map((r) => r[2]))];
      const inPeriod = names.map((name) => {
        const mine = readings.filter((r) => r[2] === name);
        return { mine, last: Math.max(...mine.map((r) => r[3])) };
      });
      const stateAt = ({ mine, last }: (typeof inPeriod)[number], hour: number): RunState => {
        let best: R | null = null;
        for (const r of mine) if (r[3] <= hour && (best === null || r[3] >= best[3])) best = r;
        if (best === null) return 'unknown';
        if (best[5] === true) return hour < best[3] + 24 ? best[4] : 'unknown';
        return hour < last ? best[4] : 'unknown';
      };
      const counts = inPeriod.filter(({ mine, last }) =>
        mine.some((r) => (r[3] >= 0 && r[3] < 240) || (r[3] < 0 && (r[5] === true ? r[3] + 24 > 0 : last > 0))),
      );
      for (let hour = 0; hour < 240; hour++) {
        const now = counts.map((u) => stateAt(u, hour));
        if (now.includes('running')) running++;
        else if (now.length > 0 && now.every((s) => s === 'stopped')) stopped++;
      }
      const r = weigh(readings);
      expect(r.hours, `round ${round}`).toEqual(counts.length === 0 ? {} : { North: [running, stopped] });
    }
  });
});

describe('what a reading says', () => {
  const says = (c: RunCondition, values: CellValue[]) => values.map(runStateOf(c));

  it('matches a status by its exact text, a whole number by its digits and true or false by name', () => {
    const c: RunCondition = { test: 'states', running: ['Running', '1', 'true'], stopped: ['Stopped', '0', 'false'] };
    expect(says(c, ['Running', ' Running ', 'running', 'Stopped', 'Tripped', '', '  ', null])).toEqual([
      'running',
      'running',
      'unknown',
      'stopped',
      'unknown',
      'unknown',
      'unknown',
      'unknown',
    ]);
    expect(says(c, [1, 0, 2, true, false])).toEqual(['running', 'stopped', 'unknown', 'running', 'stopped']);
  });

  it('compares a number with its threshold, and reads no value as neither', () => {
    const at = (test: 'above' | 'at-least' | 'below' | 'at-most') =>
      says({ test, value: 500, unit: 'rpm' }, [499.9, 500, 500.1, null, '600']);
    expect(at('above')).toEqual(['stopped', 'stopped', 'running', 'unknown', 'unknown']);
    expect(at('at-least')).toEqual(['stopped', 'running', 'running', 'unknown', 'unknown']);
    expect(at('below')).toEqual(['running', 'stopped', 'stopped', 'unknown', 'unknown']);
    expect(at('at-most')).toEqual(['running', 'running', 'stopped', 'unknown', 'unknown']);
  });
});
