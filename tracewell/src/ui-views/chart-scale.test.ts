import { describe, expect, it } from 'vitest';
import { detection, type ColumnSchema, type LogicalType, type ColumnRole } from '@tw/model';
import {
  DAY_MS,
  boundText,
  defaultAxes,
  linesOf,
  nearest,
  numberTickText,
  numberTicks,
  parseBound,
  rangePredicate,
  snapRange,
  timeTickText,
  timeTicks,
  xText,
  zoomed,
} from './chart-scale';

function column(id: string, type: LogicalType, role: ColumnRole): ColumnSchema {
  return {
    id,
    name: id,
    sourceHeader: [id],
    sourceIndex: 0,
    type: detection(type, 'high', 'test', 'test'),
    role: detection(role, 'high', 'test', 'test'),
    unit: detection<string | null>(null, 'high', 'test', 'test'),
    quantity: null,
    nullMarkers: detection<string[]>([], 'high', 'test', 'test'),
  };
}

const H = 3_600_000;
const JAN1 = Date.UTC(2026, 0, 1);

describe('defaultAxes', () => {
  it('puts the time column along x and the first measurements, at most three, in panels', () => {
    const cols = [
      column('id', 'string', 'id'),
      column('depth', 'number', 'text'),
      column('when', 'datetime', 'time'),
      column('a', 'number', 'measure'),
      column('b', 'integer', 'measure'),
      column('c', 'number', 'measure'),
      column('d', 'number', 'measure'),
    ];
    expect(defaultAxes(cols)).toEqual({ x: 'when', y: ['a', 'b', 'c'] });
  });

  it('falls back to any date, then a number that is not a measurement, then any number', () => {
    expect(defaultAxes([column('day', 'date', 'text'), column('v', 'number', 'measure')])).toEqual({
      x: 'day',
      y: ['v'],
    });
    expect(defaultAxes([column('v', 'number', 'measure'), column('depth', 'integer', 'text')])).toEqual({
      x: 'depth',
      y: ['v'],
    });
    expect(defaultAxes([column('v', 'number', 'measure'), column('w', 'number', 'measure')])).toEqual({
      x: 'v',
      y: ['w'],
    });
    expect(defaultAxes([column('name', 'string', 'text')])).toEqual({ x: null, y: [] });
  });
});

describe('numberTicks', () => {
  it('steps by 1, 2 or 5 times a power of ten and widens the ends to whole steps', () => {
    expect(numberTicks(0, 10, 5)).toEqual({ domain: [0, 10], ticks: [0, 2, 4, 6, 8, 10], step: 2 });
    expect(numberTicks(1627.7, 2104.2, 4)).toEqual({
      domain: [1600, 2200],
      ticks: [1600, 1700, 1800, 1900, 2000, 2100, 2200],
      step: 100,
    });
    expect(numberTicks(1627.7, 2104.2, 2).step).toBe(200);
    expect(numberTicks(0.1, 0.35, 5)).toEqual({
      domain: [0.1, 0.35],
      ticks: [0.1, 0.15, 0.2, 0.25, 0.3, 0.35],
      step: 0.05,
    });
    expect(numberTicks(-3, 3, 3).ticks).toEqual([-4, -2, 0, 2, 4]);
  });

  it('centres a flat line', () => {
    expect(numberTicks(5, 5, 4)).toEqual({ domain: [4.5, 5.5], ticks: [5], step: 0.5 });
    expect(numberTicks(0, 0, 4)).toEqual({ domain: [-1, 1], ticks: [0], step: 1 });
  });
});

describe('timeTicks', () => {
  it('ticks whole hours, days, Mondays, months and years in UTC', () => {
    expect(timeTicks(JAN1, JAN1 + 24 * H, 6)).toEqual({
      unit: 'hour',
      ticks: [0, 6, 12, 18, 24].map((h) => JAN1 + h * H),
    });
    expect(timeTicks(JAN1 + H, JAN1 + 9 * DAY_MS, 6).unit).toBe('day');
    expect(timeTicks(JAN1 + H, JAN1 + 9 * DAY_MS, 4).unit).toBe('week');
    // 1 January 2026 is a Thursday: weeks are ticked on Mondays, from 5 January.
    const weeks = timeTicks(JAN1, JAN1 + 40 * DAY_MS, 6);
    expect(weeks.unit).toBe('week');
    expect(weeks.ticks[0]).toBe(Date.UTC(2026, 0, 5));
    expect(new Date(weeks.ticks[1] as number).getUTCDay()).toBe(1);
    expect(timeTicks(JAN1, Date.UTC(2026, 11, 31), 4)).toEqual({
      unit: 'month',
      ticks: [0, 3, 6, 9].map((m) => Date.UTC(2026, m, 1)),
    });
    expect(timeTicks(Date.UTC(1999, 5, 1), Date.UTC(2031, 0, 1), 4)).toEqual({
      unit: 'year',
      ticks: [2000, 2010, 2020, 2030].map((y) => Date.UTC(y, 0, 1)),
    });
  });

  it('falls back to milliseconds within a second', () => {
    expect(timeTicks(JAN1, JAN1 + 500, 5)).toEqual({
      unit: 'millisecond',
      ticks: [0, 100, 200, 300, 400, 500].map((m) => JAN1 + m),
    });
  });
});

describe('tick and value text', () => {
  it('writes a time tick in the locale, the day beside the first time and each midnight', () => {
    expect(timeTickText(JAN1 + 6 * H, 'hour', 'en-GB', true, false)).toEqual({ text: '06:00', day: '1 Jan' });
    expect(timeTickText(JAN1 + 12 * H, 'hour', 'en-GB', false, false)).toEqual({ text: '12:00', day: null });
    expect(timeTickText(JAN1 + DAY_MS, 'hour', 'en-GB', false, false)).toEqual({ text: '00:00', day: '2 Jan' });
    expect(timeTickText(JAN1, 'day', 'en-GB', false, true).text).toBe('1 Jan 2026');
    expect(timeTickText(JAN1, 'month', 'en-GB', false, false).text).toBe('Jan 2026');
    expect(timeTickText(JAN1, 'year', 'en-GB', false, false).text).toBe('2026');
  });

  it('writes a number tick with the decimals its step needs', () => {
    expect(numberTickText(1234.5, 0.5, 'en-GB')).toBe('1,234.5');
    expect(numberTickText(2000, 200, 'en-GB')).toBe('2,000');
    expect(numberTickText(0.15, 0.05, 'en-GB')).toBe('0.15');
  });

  it('writes and reads x values as the grid writes them', () => {
    expect(xText(JAN1, 'date')).toBe('2026-01-01');
    expect(xText(JAN1 + 6 * H, 'datetime')).toBe('2026-01-01T06:00:00Z');
    expect(xText(12.5, 'number')).toBe('12.5');
    expect(boundText(JAN1 + 1, 'datetime')).toBe('2026-01-01T00:00:00.001Z');
    expect(parseBound('2026-01-01', 'date', false)).toBe(JAN1);
    expect(parseBound('2026-01-01', 'datetime', true)).toBe(JAN1 + DAY_MS - 1);
    expect(parseBound('2026-01-01T06:30', 'datetime', false)).toBe(JAN1 + 6.5 * H);
    expect(parseBound('2026-01-01 06:30:15.5Z', 'datetime', false)).toBe(JAN1 + 6.5 * H + 15_500);
    expect(parseBound('0099-03-01', 'date', false)).toBe(Date.parse('0099-03-01T00:00:00.000Z'));
    expect(parseBound(' -1.5e2 ', 'number', false)).toBe(-150);
    for (const bad of ['', '2026-02-30', '2026-01-01T24:00', '1,000', 'abc', '2026-1-1']) {
      expect(parseBound(bad, bad.includes('-') ? 'datetime' : 'number', false), bad).toBeNull();
    }
  });
});

describe('linesOf', () => {
  const same = (v: number) => v;
  it('breaks the line where the engine marked a break and draws lone points as dots', () => {
    expect(linesOf([0, 1, 2, 3, 4], [5, 6, 7, 8, 9], [2, 4], same, same, false)).toEqual({
      line: 'M0 5L1 6M2 7L3 8',
      dots: 'M4 9h0',
    });
    expect(linesOf([0], [1], [], same, same, false)).toEqual({ line: '', dots: 'M0 1h0' });
    expect(linesOf([0, 1], [1, 2], [], (v) => v * 10.04, same, true)).toEqual({ line: '', dots: 'M0 1h0M10 2h0' });
  });
});

describe('nearest', () => {
  it('finds the nearest point, the first of equal ones', () => {
    const xs = [0, 10, 10, 20];
    expect(nearest(xs, -5)).toBe(0);
    expect(nearest(xs, 4)).toBe(0);
    expect(nearest(xs, 6)).toBe(1);
    expect(nearest(xs, 15)).toBe(1);
    expect(nearest(xs, 16)).toBe(3);
    expect(nearest(xs, 99)).toBe(3);
    expect(nearest([], 1)).toBe(-1);
  });
});

describe('ranges', () => {
  it('narrows a range to the values of the x column', () => {
    expect(snapRange([JAN1 + H, JAN1 + 3 * DAY_MS + H], 'date')).toEqual([JAN1 + DAY_MS, JAN1 + 3 * DAY_MS]);
    expect(snapRange([JAN1 + H, JAN1 + 2 * H], 'date')).toBeNull();
    // Date-times to the coarsest round unit under a thousandth of the range.
    expect(snapRange([JAN1 + 0.4, JAN1 + 120_000.6], 'datetime')).toEqual([JAN1 + 1, JAN1 + 120_000]);
    expect(snapRange([JAN1 + 0.4, JAN1 + 9.6], 'datetime')).toEqual([JAN1 + 1, JAN1 + 9]);
    expect(snapRange([JAN1 + 400, JAN1 + 3 * H + 600], 'datetime')).toEqual([JAN1 + 1000, JAN1 + 3 * H]);
    expect(snapRange([JAN1 + 44_000, JAN1 + 4 * DAY_MS + 32_000], 'datetime')).toEqual([
      JAN1 + 60_000,
      JAN1 + 4 * DAY_MS,
    ]);
    expect(snapRange([JAN1 + 1, JAN1 + 365 * DAY_MS - 1], 'datetime')).toEqual([JAN1 + H, JAN1 + 365 * DAY_MS - H]);
    expect(snapRange([1.2, 7.9], 'integer')).toEqual([2, 7]);
    expect(snapRange([1.23456, 1.98765], 'number')).toEqual([1.2346, 1.9876]);
    expect(snapRange([9, 3], 'number')).toEqual([3, 9]);
  });

  it('zooms around a point inside the extent, and back out to all of it', () => {
    expect(zoomed(null, [0, 100], 50, 0.5, 'number')).toEqual([25, 75]);
    expect(zoomed(null, [0, 100], 10, 0.5, 'number')).toEqual([5, 55]);
    expect(zoomed(null, [0, 100], 0, 0.5, 'number')).toEqual([0, 50]);
    expect(zoomed([0, 50], [0, 100], 50, 0.5, 'number')).toEqual([25, 50]);
    expect(zoomed([25, 50], [0, 100], 40, 2, 'number')).toEqual([10, 60]);
    expect(zoomed([25, 75], [0, 100], 50, 2, 'number')).toBeNull();
    // Dates narrow to whole days, down to a single day, which then stays.
    expect(zoomed([JAN1, JAN1 + DAY_MS], [JAN1, JAN1 + 9 * DAY_MS], JAN1, 0.5, 'date')).toEqual([JAN1, JAN1]);
    expect(zoomed([JAN1, JAN1], [JAN1, JAN1 + 9 * DAY_MS], JAN1, 0.5, 'date')).toEqual([JAN1, JAN1]);
  });

  it('turns a range into a filter step that keeps both ends', () => {
    const x = (type: 'date' | 'datetime' | 'integer' | 'number') => ({ columnId: 'c1', name: 'x', type, unit: null });
    expect(rangePredicate(x('date'), [JAN1 + H, JAN1 + 2 * DAY_MS])).toEqual({
      predicate: { column: 'c1', op: 'between', low: { date: '2026-01-02' }, high: { date: '2026-01-03' } },
      from: '2026-01-02',
      to: '2026-01-03',
    });
    expect(rangePredicate(x('datetime'), [JAN1 + 0.5, JAN1 + H])).toEqual({
      predicate: {
        column: 'c1',
        op: 'between',
        low: { datetime: '2026-01-01T00:00:00.001Z' },
        high: { datetime: '2026-01-01T01:00:00.000Z' },
      },
      from: '2026-01-01T00:00:00.001Z',
      to: '2026-01-01T01:00:00Z',
    });
    expect(rangePredicate(x('integer'), [1.5, 4.5])).toMatchObject({
      predicate: { low: 2, high: 4 },
      from: '2',
      to: '4',
    });
    expect(rangePredicate(x('number'), [1.5, 4.5])).toMatchObject({ predicate: { low: 1.5, high: 4.5 } });
    expect(rangePredicate(x('date'), [JAN1 + H, JAN1 + 2 * H])).toEqual({ reason: 'No whole day lies in this range.' });
    expect(rangePredicate(x('integer'), [1.2, 1.8])).toEqual({ reason: 'No whole number lies in this range.' });
  });
});
