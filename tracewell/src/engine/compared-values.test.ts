/**
 * Values compared within a tolerance (SAD decision D-51): the arithmetic against figures worked by
 * hand and the ones AER Directive 017 publishes, the checks of a request's pairs, and what a
 * resampled side says of the readings behind a value.
 */
import { describe, expect, it } from 'vitest';
import type { EngineError, LogicalType, ValuePair } from '@tw/model';
import { addDays, periodLengths } from '@tw/steps';
import {
  GroupTallies,
  TallyOf,
  agrees,
  checkPair,
  isPartial,
  pairText,
  percentOf,
  readValues,
  readingReasons,
  together,
  toleranceText,
  type SideColumn,
} from './compared-values';

const within = (o: { amount?: number; percent?: number }) => ({
  amount: o.amount ?? null,
  percent: o.percent ?? null,
});

function refusalOf(run: () => unknown): { code: string; message: string; fix: string } {
  try {
    run();
  } catch (e) {
    const { code, message, fix } = e as EngineError;
    return { code, message, fix };
  }
  throw new Error('Nothing was refused.');
}

describe('two values within a tolerance', () => {
  it('takes the difference as a percentage of the right value, whatever its sign', () => {
    expect(percentOf(33.126 - 32.002, 32.002)).toBeCloseTo(3.5123, 4);
    expect(percentOf(-5, 100)).toBe(-5);
    expect(percentOf(5, -100)).toBe(5);
    expect(percentOf(5, 0)).toBeNull();
    expect(percentOf(0, 100)).toBe(0);
  });

  it('agrees within an amount, a percentage, or the larger of the two', () => {
    expect(agrees(105, 100, within({ percent: 5 }))).toBe(true);
    expect(agrees(95, 100, within({ percent: 5 }))).toBe(true);
    expect(agrees(105.01, 100, within({ percent: 5 }))).toBe(false);
    expect(agrees(103, 100, within({ amount: 3 }))).toBe(true);
    expect(agrees(103.01, 100, within({ amount: 3 }))).toBe(false);
    // A small volume may be out by the amount, and a large one by the percentage.
    expect(agrees(12, 10, within({ amount: 3, percent: 1 }))).toBe(true);
    expect(agrees(1009, 1000, within({ amount: 3, percent: 1 }))).toBe(true);
    expect(agrees(1011, 1000, within({ amount: 3, percent: 1 }))).toBe(false);
  });

  it('agrees exactly at a limit that doubles only round to', () => {
    expect(1.1 - 1 > 0.1).toBe(true);
    expect(agrees(1.1, 1, within({ amount: 0.1 }))).toBe(true);
    expect(agrees(1.1, 1, within({ percent: 10 }))).toBe(true);
    expect(agrees(1.1000001, 1, within({ amount: 0.1 }))).toBe(false);
  });

  it('agrees on nothing but the same value within zero, and never by a percentage of zero', () => {
    expect(agrees(2, 2, within({ amount: 0 }))).toBe(true);
    expect(agrees(2.001, 2, within({ amount: 0 }))).toBe(false);
    expect(agrees(0, 0, within({ percent: 1 }))).toBe(true);
    expect(agrees(0.001, 0, within({ percent: 1 }))).toBe(false);
    expect(agrees(0.001, 0, within({ percent: 1, amount: 0.01 }))).toBe(true);
  });
});

describe('the figures of the rows together', () => {
  const rows = (): TallyOf => {
    const t = new TallyOf();
    t.add(101, 100, true, false);
    t.add(210, 200, false, true);
    t.add(50, null, false, false);
    t.add(null, 40, false, false);
    t.add(null, 2, false, false);
    t.add(null, null, false, false);
    return t;
  };

  it('totals amounts over the rows with a value on both sides, and those on one side apart', () => {
    expect(rows().result('total')).toEqual({
      compared: 2,
      agree: 1,
      partial: 1,
      left: 311,
      right: 300,
      difference: 11,
      percent: (11 * 100) / 300,
      onlyLeft: { rows: 1, total: 50 },
      onlyRight: { rows: 2, total: 42 },
    });
  });

  it('takes the mean of any other value, with the same percentage', () => {
    expect(rows().result('mean')).toEqual({
      compared: 2,
      agree: 1,
      partial: 1,
      left: 155.5,
      right: 150,
      difference: 5.5,
      percent: (11 * 100) / 300,
      onlyLeft: { rows: 1, total: null },
      onlyRight: { rows: 2, total: null },
    });
  });

  it('has no figures when no row has a value on both sides', () => {
    const t = new TallyOf();
    t.add(5, null, false, false);
    expect(t.result('total')).toEqual({
      compared: 0,
      agree: 0,
      partial: 0,
      left: null,
      right: null,
      difference: null,
      percent: null,
      onlyLeft: { rows: 1, total: 5 },
      onlyRight: { rows: 0, total: null },
    });
  });

  it('sees a day shift only when more rows agree and they lie at less than half the difference', () => {
    const tally = (pairs: [number, number][], limit: number) => {
      const t = new TallyOf();
      for (const [a, b] of pairs) t.add(a, b, agrees(a, b, within({ amount: limit })), false);
      return t;
    };
    // The left names a day by its start and the right by its end: 10, 20, 30 against 20, 30, 40.
    const now = tally([[20, 10], [30, 20], [40, 30]], 1); // prettier-ignore
    const later = tally([[10, 10], [20, 20], [30, 30]], 1); // prettier-ignore
    expect(later.clearlyBetterThan(now)).toBe(true);
    expect(now.clearlyBetterThan(later)).toBe(false);
    // One more row agrees by chance, at a difference that is not half as large.
    const steady = tally([[10, 12], [20, 22], [30, 33]], 1); // prettier-ignore
    const chance = tally([[10, 11], [20, 22], [30, 33]], 1); // prettier-ignore
    expect(chance.clearlyBetterThan(steady)).toBe(false);
    // Every row agrees as they are, so one more within reach explains nothing.
    const near = tally([[10, 11], [20, 21]], 1); // prettier-ignore
    expect(tally([[10, 10], [20, 20], [30, 30]], 1).clearlyBetterThan(near)).toBe(false); // prettier-ignore
    // Nothing was matched as the rows are, and everything agrees when they are moved.
    expect(later.clearlyBetterThan(new TallyOf())).toBe(true);
  });

  it('gives a key column its values in order, texts as they first come, and counts them all', () => {
    const days = new GroupTallies(
      [{ date: '2026-03-28' }, null, { date: '2026-03-27' }, { date: '2026-03-28' }],
      true,
      1,
      2,
    );
    days.add({ date: '2026-03-27' }, 0, 1, 2, false, false);
    days.add(null, 0, 5, 5, true, false);
    const byDay = days.result({ left: 'Period', right: 'gas_day' }, ['total']);
    expect(byDay).toMatchObject({ key: { left: 'Period', right: 'gas_day' }, count: 3 });
    expect(byDay.groups.map((g) => [g.value, g.values[0]?.compared])).toEqual([
      [{ date: '2026-03-27' }, 1],
      [{ date: '2026-03-28' }, 0],
    ]);
    const wells = new GroupTallies([10, 9, null, 100], true, 1, 10).result({ left: 'w', right: 'w' }, ['mean']);
    expect(wells.groups.map((g) => g.value)).toEqual([9, 10, 100, null]);
    const meters = new GroupTallies(['FT-2', 'FT-1', 'FT-2'], false, 1, 10).result({ left: 'm', right: 'm' }, ['mean']);
    expect(meters.groups.map((g) => g.value)).toEqual(['FT-2', 'FT-1']);
  });
});

describe('the pairs of values a request names', () => {
  it('reads names and limits, and leaves out what was not given', () => {
    expect(readValues(undefined)).toBeNull();
    expect(
      readValues([
        { left: 'a', right: 'b', tolerance: { percent: 1 } },
        { left: 'a', right: 'c', tolerance: { amount: 0, percent: 2 } },
      ]),
    ).toEqual([
      { left: 'a', right: 'b', tolerance: { percent: 1 } },
      { left: 'a', right: 'c', tolerance: { amount: 0, percent: 2 } },
    ]);
  });

  it('refuses a list it cannot read, no pair, a pair twice and a tolerance that is none', () => {
    const list = 'The values to compare are not a list of a left column, a right column and a tolerance each.';
    for (const raw of [null, 'a', {}, ['a'], [{ left: 'a' }], [{ left: 'a', right: 1, tolerance: { percent: 1 } }]]) {
      expect(refusalOf(() => readValues(raw)).message).toBe(list);
    }
    expect(refusalOf(() => readValues([])).message).toBe('Choose at least one value to compare.');
    const pair = { left: 'a', right: 'b', tolerance: { percent: 1 } };
    expect(refusalOf(() => readValues([pair, { ...pair, tolerance: { amount: 2 } }])).message).toBe(
      'a against b is compared twice.',
    );
    for (const tolerance of [
      undefined,
      {},
      { percent: -1 },
      { amount: '1' },
      { amount: Number.NaN },
      { percent: 1, amount: null },
    ]) {
      expect(refusalOf(() => readValues([{ left: 'a', right: 'a', tolerance }])).message).toBe(
        'The tolerance of a is not an amount, a percentage or both, each zero or more.',
      );
    }
  });
});

describe('a pair of columns', () => {
  const column = (name: string, unit: string | null, type: LogicalType = 'number'): SideColumn => ({
    id: name,
    name,
    type,
    unit,
  });
  const check = (left: SideColumn, right: SideColumn, totals = false) => {
    const pair: ValuePair = { left: left.name, right: right.name, tolerance: { percent: 1 } };
    return checkPair(pair, totals, (side, name) => [side === 'left' ? left : right].find((c) => c.name === name));
  };

  it("brings the left's values to the right's unit", () => {
    expect(check(column('Flow', 'MMscf'), column('Gas', 'Mscf')).convert(12.5)).toBe(12500);
    expect(check(column('Flow', 'Mscf'), column('Gas', 'Mscf')).convert(12.5)).toBe(12.5);
    expect(check(column('n', null), column('n', null)).convert(3)).toBe(3);
    expect(check(column('T', 'degF'), column('T', 'degC')).convert(212)).toBeCloseTo(100, 9);
    expect(check(column('n', null), column('n', null)).convert(Infinity)).toBeNull();
  });

  it('totals amounts and takes the mean of anything else, unless totals are asked for', () => {
    expect(check(column('V', 'Mscf'), column('V', 'Mscf')).basis).toBe('total');
    expect(check(column('E', 'GJ'), column('E', 'MMBtu')).basis).toBe('total');
    expect(check(column('Q', 'Mscf/d'), column('Q', 'Mscf/d')).basis).toBe('mean');
    expect(check(column('P', 'psia'), column('P', 'psia')).basis).toBe('mean');
    expect(check(column('n', null), column('n', null)).basis).toBe('mean');
    expect(check(column('n', null), column('n', null), true).basis).toBe('total');
    expect(check(column('V', 'bbl'), column('V', 'm3'), true).basis).toBe('total');
  });

  it('refuses columns that are missing or hold no numbers', () => {
    const pair: ValuePair = { left: 'x', right: 'y', tolerance: { percent: 1 } };
    expect(refusalOf(() => checkPair(pair, false, () => undefined))).toEqual({
      code: 'INVALID_INPUT',
      message: 'The column x is not on the left side.',
      fix: 'Choose a listed number column of each side.',
    });
    expect(refusalOf(() => check(column('Flow', null), column('State', null, 'string')))).toMatchObject({
      message: 'State on the right does not hold numbers, so it has no difference.',
    });
  });

  it('refuses units that cannot be compared, and says what to do about each', () => {
    expect(refusalOf(() => check(column('Flow', null), column('Gas', 'Mscf')))).toEqual({
      code: 'INVALID_INPUT',
      message: 'Flow has no unit on the left and Gas is in Mscf on the right, so their values cannot be compared.',
      fix: 'Set the unit of Flow first.',
    });
    expect(refusalOf(() => check(column('Flow', 'Mscf'), column('Gas', null)))).toEqual({
      code: 'INVALID_INPUT',
      message: 'Flow is in Mscf on the left and Gas has no unit on the right, so their values cannot be compared.',
      fix: 'Set the unit of Gas first.',
    });
    expect(refusalOf(() => check(column('Flow', 'MMscf/d'), column('Gas', 'Mscf')))).toEqual({
      code: 'UNIT_DIMENSION',
      message:
        'Flow is a rate in MMscf/d on the left and Gas an amount in Mscf on the right, so their values cannot be compared.',
      fix: 'Resample the left with the total over time of Flow, and compare the total.',
    });
    expect(refusalOf(() => check(column('Gas', 'Mscf'), column('Flow', 'MMscf/d')))).toEqual({
      code: 'UNIT_DIMENSION',
      message:
        'Gas is an amount in Mscf on the left and Flow a rate in MMscf/d on the right, so their values cannot be compared.',
      fix: 'Resample the right with the total over time of Flow, and compare the total.',
    });
    // Two reference conditions are never mixed (FR-CNV-03): the registry's reason is a part of the message.
    expect(refusalOf(() => check(column('Gas', 'Sm3'), column('Gas', 'scf')))).toMatchObject({
      code: 'UNIT_CONVENTION',
      message: expect.stringMatching(/^Gas cannot be compared with Gas: Sm3 is a /),
      fix: 'Choose two columns of one quantity, at the same reference conditions.',
    });
    expect(refusalOf(() => check(column('P', 'psig'), column('P', 'psia')))).toMatchObject({
      code: 'UNIT_GAUGE_ABSOLUTE',
    });
  });

  it('refuses totals of values that do not add up', () => {
    for (const unit of ['Mscf/d', 'psia', 'degC', '%', 'kg/m3', 'kW', 'm/s']) {
      expect(refusalOf(() => check(column('x', unit), column('x', unit), true))).toEqual({
        code: 'INVALID_INPUT',
        message: `x is in ${unit}, and values in ${unit} do not add up to a total.`,
        fix: 'Compare its rows instead of totals, or compare an amount.',
      });
    }
  });
});

describe('the words', () => {
  it('names a pair once when both sides name it alike', () => {
    expect(pairText({ left: 'Gas', right: 'Gas' })).toBe('Gas');
    expect(pairText({ left: 'Flow', right: 'Gas' })).toMatchObject({ text: 'Flow against Gas' });
  });

  it('says a tolerance with its unit', () => {
    expect(toleranceText(within({ percent: 1.5 }), 'Mscf').text).toBe("1.5% of the right's value");
    expect(toleranceText(within({ amount: 5 }), 'Mscf').text).toBe('5 Mscf');
    expect(toleranceText(within({ amount: 5 }), null).text).toBe('5');
    expect(toleranceText(within({ amount: 5, percent: 1 }), 'Mscf').text).toBe(
      "1% of the right's value or 5 Mscf, whichever is larger",
    );
  });
});

describe('the readings behind a value of a resampled side', () => {
  const HOUR = 3_600_000;
  const texts = (r: Parameters<typeof readingReasons>[1]) => readingReasons('left', r).map((m) => m.text);

  it('says when a time has no reading, and for how many of its hours there is a value', () => {
    expect(texts(null)).toEqual([]);
    expect(texts({ read: true, covered: 24 * HOUR, length: 24 * HOUR })).toEqual([]);
    expect(texts({ read: true, covered: 17.5 * HOUR, length: 23 * HOUR })).toEqual([
      'On the left, 17.5 of the 23 hours have a value.',
    ]);
    // A value held across a time without readings of its own covers it all the same.
    expect(texts({ read: false, covered: 24 * HOUR, length: 24 * HOUR })).toEqual([
      'On the left, there is no reading in this time.',
    ]);
    expect(texts({ read: false, covered: 0, length: 24 * HOUR })).toEqual([
      'On the left, there is no reading in this time.',
    ]);
    // A second short of the day never reads as the whole day.
    expect(texts({ read: true, covered: 24 * HOUR - 1000, length: 24 * HOUR })).toEqual([
      'On the left, 23.99 of the 24 hours have a value.',
    ]);
    expect(isPartial({ read: true, covered: null, length: 24 * HOUR })).toBe(false);
  });

  it('adds up the readings of the periods of a total', () => {
    const day = { read: true, covered: 24 * HOUR, length: 24 * HOUR };
    const none = { read: false, covered: 0, length: 23 * HOUR };
    expect(together(null, day)).toEqual(day);
    expect(together(day, none)).toEqual({ read: true, covered: 24 * HOUR, length: 47 * HOUR });
    expect(together(day, { read: false, covered: null, length: null })).toEqual({
      read: true,
      covered: null,
      length: null,
    });
  });

  it('knows how long each period is, also when the clocks change', () => {
    const step = (o: object) =>
      periodLengths({
        kind: 'resample',
        id: 's',
        seq: 1,
        time: 't',
        by: [],
        aggregations: [],
        gaps: 'mark',
        ...o,
      } as never);
    const gasDay = step({ interval: 'day', zone: 'Europe/London', dayStart: 6 });
    // The clocks of Great Britain went forward at 01:00 UTC on 29 March 2026 and back on 25 October.
    expect(gasDay({ date: '2026-03-27' })).toBe(24 * HOUR);
    expect(gasDay({ date: '2026-03-28' })).toBe(23 * HOUR);
    expect(gasDay({ date: '2026-03-29' })).toBe(24 * HOUR);
    expect(gasDay({ date: '2026-10-24' })).toBe(25 * HOUR);
    expect(step({ interval: 'day' })({ date: '2026-03-28' })).toBe(24 * HOUR);
    expect(step({ interval: 'hour' })({ datetime: '2026-03-28T05:00:00.000Z' })).toBe(HOUR);
    expect(step({ interval: 'week', zone: 'Europe/London' })({ date: '2026-03-23' })).toBe(7 * 24 * HOUR - HOUR);
    expect(step({ interval: 'month' })({ date: '2026-02-01' })).toBe(28 * 24 * HOUR);
    expect(step({ interval: 'quarter' })({ date: '2026-01-01' })).toBe(90 * 24 * HOUR);
    expect(step({ interval: 'year' })({ date: '2024-01-01' })).toBe(366 * 24 * HOUR);
    expect(gasDay(null)).toBeNull();
  });

  it('moves a date by a day, within the years a date can name', () => {
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDays('9999-12-31', 1)).toBeNull();
    expect(addDays('0000-01-01', -1)).toBeNull();
  });
});
