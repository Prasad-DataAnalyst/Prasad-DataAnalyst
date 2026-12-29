/**
 * A difference split by its factors (SAD decision D-55): the parts against the examples of the U.S.
 * Census Bureau's manual and against the average over every order, one LNG cargo as the ship and the
 * shore measured it, and what is refused.
 */
import { describe, expect, it } from 'vitest';
import type { DifferenceSplit, EngineError } from '@tw/model';
import {
  SplitOf,
  checkSplit,
  partsOf,
  readSplit,
  restOf,
  splitRow,
  splitSummary,
  type CheckedSplit,
  type SplitRow,
} from './compared-split';
import { checkPair, type CheckedPair } from './compared-values';

function refusalOf(run: () => unknown): { code: string; message: string; fix: string } {
  try {
    run();
  } catch (e) {
    const { code, message, fix } = e as EngineError;
    return { code, message, fix };
  }
  throw new Error('Nothing was refused.');
}

/** Pairs of columns named alike on both sides, each in a unit. */
function pairsIn(...columns: [name: string, unit: string | null][]): CheckedPair[] {
  return columns.map(([name, unit]) =>
    checkPair({ left: name, right: name, tolerance: { percent: 1 } }, false, () => ({
      id: name,
      name,
      type: 'number',
      unit,
    })),
  );
}

const LNG = pairsIn(['Volume', 'm3'], ['Density', 'kg/m3'], ['GCV', 'MJ/kg'], ['Energy', 'TJ']);
const BY_THREE: DifferenceSplit = { of: 3, by: [0, 1, 2] };

/** What each factor makes of the difference in one order of change, averaged over them all. */
function overOrders(left: number[], right: number[]): number[] {
  const orders = (left: number[]): number[][] =>
    left.length === 0 ? [[]] : left.flatMap((k) => orders(left.filter((x) => x !== k)).map((rest) => [k, ...rest]));
  const all = orders(left.map((_, i) => i));
  const sums = left.map(() => 0);
  for (const order of all) {
    const now = [...right];
    const product = () => now.reduce((p, v) => p * v, 1);
    for (const k of order) {
      const before = product();
      now[k] = left[k] as number;
      sums[k] = (sums[k] as number) + product() - before;
    }
  }
  return sums.map((s) => s / all.length);
}

describe('the parts of a difference', () => {
  it("gives the effects of the Census Bureau's examples of two, three and four factors", () => {
    // P23-186, tables 2.1 and 2.2: mean earnings by earnings of those who earn and their share.
    const [earned, share] = partsOf([16591, 0.825974], [10930, 0.717892]);
    expect(earned).toBeCloseTo(4369.91, 2);
    expect(share).toBeCloseTo(1487.26, 2);
    // Tables 2.3 and 2.4: crude birth rates of Chile and Austria.
    const births = partsOf([84.90502, 0.75756, 0.51065], [51.76746, 0.45919, 0.52638]);
    [10.44, 10.559, -0.667].forEach((effect, i) => {
      expect(births[i]).toBeCloseTo(effect, 3);
    });
    // Tables 2.5 and 2.6: four factors, printed to three decimals from data of three figures.
    const four = partsOf([32.7, 0.29, 0.473, 0.986], [25.3, 0.214, 0.279, 0.949]);
    [0.689, 0.812, 1.383, 0.105].forEach((effect, i) => {
      expect(Math.abs((four[i] as number) - effect)).toBeLessThan(0.001);
    });
  });

  it('is the average over every order the factors may change in, and adds up to the difference', () => {
    const [left, right] = [
      [3, 5, 0.7, 11],
      [2, 7, 0.9, -4],
    ];
    for (const n of [2, 3, 4]) {
      const [l, r] = [left.slice(0, n), right.slice(0, n)];
      const parts = partsOf(l, r);
      overOrders(l, r).forEach((p, i) => {
        expect(parts[i]).toBeCloseTo(p, 10);
      });
      const product = (v: number[]) => v.reduce((a, b) => a * b, 1);
      expect(parts.reduce((a, b) => a + b, 0)).toBeCloseTo(product(l) - product(r), 10);
      // The sides changed, only the signs change.
      expect(partsOf(r, l).map((p) => p + 0)).toEqual(parts.map((p) => -p + 0));
    }
  });

  it('gives nothing to a factor both sides have alike', () => {
    const [volume, density, value] = partsOf([113878.8, 474.246, 53.407], [114000, 474.246, 53.407]);
    expect([density, value]).toEqual([0, 0]);
    expect(volume).toBeCloseTo(-121.2 * 474.246 * 53.407, 4);
  });
});

describe('a cargo measured on the ship and in the shore tanks', () => {
  // NBSIR 85-3028, LNG Measurement: A User's Manual for Custody Transfer, tables 3.2.11 and 3.4.6.
  const split = checkSplit(BY_THREE, LNG, false);
  const cargo = splitRow(split, [113878.8, 474.246, 53.407, 2884.324], [114000, 474.246, 53.407, 2887.4]) as SplitRow;

  it('splits its energy in the unit the energy is in', () => {
    expect(split).toEqual({ of: 3, by: [0, 1, 2], scale: 1e-6 });
    expect(cargo.product.left).toBeCloseTo(2884.3286, 4);
    expect(cargo.product.right).toBeCloseTo(2887.3984, 4);
    expect(cargo.parts[0]).toBeCloseTo(-3.0698, 4);
    expect(cargo.parts.slice(1)).toEqual([0, 0]);
    // What the printed energies are rounded by.
    expect(restOf(cargo)).toBeCloseTo(-0.0062, 4);
  });

  it('adds rows up to figures that add up, and counts the rows that lack a factor', () => {
    const all = new SplitOf(3);
    all.add(cargo);
    all.add(null);
    const t = all.result('total');
    expect(t).toMatchObject({ rows: 1, lacking: 1, value: { left: 2884.324, right: 2887.4 } });
    expect(t.value.difference).toBeCloseTo(-3.076, 9);
    expect(t.value.percent).toBeCloseTo(-0.10653, 5);
    const parts = t.parts.map((p) => p.difference as number);
    expect(parts.reduce((a, b) => a + b, 0)).toBeCloseTo(t.product.difference as number, 9);
    expect((t.product.difference as number) + (t.rest.difference as number)).toBeCloseTo(
      t.value.difference as number,
      9,
    );
    expect(t.rest.left).toBeCloseTo(-0.0046, 4);
    expect(t.rest.right).toBeCloseTo(0.0016, 4);
    const percents = [...t.parts, t.rest].map((p) => p.percent as number);
    expect(percents.reduce((a, b) => a + b, 0)).toBeCloseTo(t.value.percent as number, 9);
  });

  it('takes means where the value is no amount, with the same percentages', () => {
    const [two, one] = [new SplitOf(3), new SplitOf(3)];
    two.add(cargo);
    two.add(cargo);
    one.add(cargo);
    const [mean, single] = [two.result('mean'), one.result('total')];
    expect(mean).toEqual({ ...single, rows: 2 });
  });

  it('has no figures without a row that has them all', () => {
    const none = { left: null, right: null, difference: null, percent: null };
    expect(new SplitOf(2).result('total')).toEqual({
      rows: 0,
      lacking: 0,
      value: none,
      product: none,
      parts: [
        { difference: null, percent: null },
        { difference: null, percent: null },
      ],
      rest: none,
    });
  });

  it('splits no row without the value, and tells one that lacks a factor', () => {
    expect(splitRow(split, [1, 2, 3, null], [1, 2, 3, 4])).toBeUndefined();
    expect(splitRow(split, [1, 2, 3, 4], [1, 2, 3, null])).toBeUndefined();
    expect(splitRow(split, [1, null, 3, 4], [1, 2, 3, 4])).toBeNull();
    expect(splitRow(split, [1, 2, 3, 4], [1, 2, null, 4])).toBeNull();
    expect(splitRow(split, [0, 2, 3, 4], [1, 2, 3, 4])).not.toBeNull();
  });
});

describe('the split a request names', () => {
  it('reads the places of the value and of its factors', () => {
    expect(readSplit(undefined, 4)).toBeNull();
    expect(readSplit({ of: 3, by: [0, 1, 2] }, 4)).toEqual(BY_THREE);
    expect(readSplit({ of: 0, by: [2, 1] }, 3)).toEqual({ of: 0, by: [2, 1] });
  });

  it('refuses places it cannot read, one twice, one factor or more than four', () => {
    const wrong = [
      null,
      'energy',
      {},
      { of: 3 },
      { by: [0, 1] },
      { of: 3, by: 'all' },
      { of: 3, by: [0] },
      { of: 3, by: [0, 3] },
      { of: 3, by: [0, 0, 1] },
      { of: 3, by: [0, 1, 4] },
      { of: -1, by: [0, 1] },
      { of: 3, by: [0, 0.5] },
      { of: 5, by: [0, 1, 2, 3, 4] },
    ];
    for (const raw of wrong) {
      expect(refusalOf(() => readSplit(raw, raw === wrong.at(-1) ? 6 : 4))).toEqual({
        code: 'INVALID_INPUT',
        message:
          'The split does not name one of the values compared and the two to 4 others it is the product of, each by its place among them.',
        fix: 'Choose the value whose difference to split, and compare its factors too.',
      });
    }
    // Without values there is no place to name.
    expect(refusalOf(() => readSplit(BY_THREE, 0)).code).toBe('INVALID_INPUT');
  });

  it('refuses factors that do not multiply to the value, have no unit or are at two conditions', () => {
    expect(refusalOf(() => checkSplit(BY_THREE, LNG, true))).toMatchObject({
      message: 'A difference is split row by row, so totals cannot be split.',
      fix: 'Compare rows instead of totals, or leave the split out.',
    });
    expect(refusalOf(() => checkSplit({ of: 3, by: [0, 1] }, LNG, false))).toEqual({
      code: 'INVALID_INPUT',
      message: 'Volume × Density does not give energy, so it does not split Energy.',
      fix: 'Choose the values that multiply to it, such as the volume, the density and the calorific value by mass for an energy.',
    });
    const bare = pairsIn(['Volume', 'm3'], ['Density', null], ['Mass', 't']);
    expect(refusalOf(() => checkSplit({ of: 2, by: [0, 1] }, bare, false))).toMatchObject({
      message: 'Density has no unit, so nothing says what the factors multiply to.',
      fix: 'Set the unit of Density first.',
    });
    const gas = pairsIn(['Gas', 'Nm3'], ['GCV', 'MJ/Sm3'], ['Energy', 'GJ']);
    expect(refusalOf(() => checkSplit({ of: 2, by: [0, 1] }, gas, false))).toMatchObject({
      message: expect.stringMatching(
        /^Gas is at 0 °C and 101\.325 kPa and GCV at 15 °C and 101\.325 kPa: one calculation cannot mix standard conditions\.$/,
      ),
      fix: 'Calculate with values at one set of conditions.',
    });
  });

  it('brings the product to the unit of the value', () => {
    const scaleOf = (by: number[], of: number, ...columns: [string, string][]): CheckedSplit['scale'] =>
      checkSplit({ of, by }, pairsIn(...columns), false).scale;
    expect(scaleOf([0, 1], 2, ['Rate', 'm3/d'], ['Hours', 'h'], ['Volume', 'm3'])).toBeCloseTo(1 / 24, 15);
    expect(scaleOf([0, 1], 2, ['Gas', 'MMscf'], ['GCV', 'Btu/scf'], ['Energy', 'MMBtu'])).toBeCloseTo(1, 12);
    expect(scaleOf([1, 2, 3], 0, ['E', 'kWh'], ['V', 'm3'], ['D', 'kg/m3'], ['H', 'MJ/kg'])).toBeCloseTo(1 / 3.6, 15);
  });
});

describe('what a split says', () => {
  const values = ['Volume', 'Density', 'GCV', 'Energy'].map(
    (name) => ({ left: name, right: name === 'Energy' ? 'Energy received' : name }) as never,
  );
  const said = (rows: (SplitRow | null)[]): string[] => {
    const all = new SplitOf(3);
    for (const row of rows) all.add(row);
    return splitSummary(BY_THREE, all.result('total'), values).map((m) => m.text);
  };
  const row = (parts: number[], rest = 0): SplitRow => ({
    value: { left: 100 + parts.reduce((a, b) => a + b, 0) + rest, right: 100 },
    product: { left: 100 + parts.reduce((a, b) => a + b, 0), right: 100 },
    parts,
  });
  const [pair, factors] = ['Energy against Energy received', 'Volume × Density × GCV'];

  it('names the factors, the largest part and the rows left out', () => {
    expect(said([row([1, -2, 0.5])])).toEqual([
      `${pair}: the difference is split by the factors ${factors}.`,
      `${pair}: the largest part of the difference comes from Density.`,
    ]);
    expect(said([row([1, 0, 0], -3), null])).toEqual([
      `${pair}: the difference is split by the factors ${factors} on 1 rows; 1 more lack one of them on a side.`,
      `${pair}: the largest part of the difference lies beyond these factors.`,
    ]);
  });

  it('says that the parts cancel where the two sides come to the same', () => {
    const same = `${pair}: the values add up to the same on both sides, as the parts cancel.`;
    expect(said([row([1, -1, 0])]).slice(1)).toEqual([same]);
    expect(said([row([3, 0, 0], -3 + 1e-9), row([0, -2, 0], 2)]).slice(1)).toEqual([same]);
  });

  it('says so when no row is split, and nothing of a difference that is none', () => {
    expect(said([])).toEqual([]);
    expect(said([null])).toEqual([
      `${pair}: the difference is not split, as every row lacks one of the factors ${factors} on a side.`,
    ]);
    expect(said([row([0, 0, 0], 1e-9)])).toEqual([`${pair}: the difference is split by the factors ${factors}.`]);
  });
});
