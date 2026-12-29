import { describe, expect, it } from 'vitest';
import type { ComparedValue, SplitTally, ValueTally } from '@tw/model';
import { t } from '@tw/ui-shell';
import {
  agreeText,
  basisText,
  cellText,
  decimalsOf,
  decimalsOfTallies,
  differenceBars,
  differenceFigure,
  keyName,
  largestPart,
  oneSided,
  pairName,
  partsAndRest,
  percentFigure,
  valueFigure,
} from './compare-format';

const tally = (o: Partial<ValueTally>): ValueTally => ({
  compared: 0,
  agree: 0,
  partial: 0,
  left: null,
  right: null,
  difference: null,
  percent: null,
  onlyLeft: { rows: 0, total: null },
  onlyRight: { rows: 0, total: null },
  ...o,
});

describe('the figures of a comparison', () => {
  it.each([
    [60195.395833, '60,195.4'],
    [701092.118056, '701,092'],
    [1234567.89, '1,234,568'],
    [0.158987294928, '0.158987'],
    [0.000012345678, '0.0000123457'],
    [-42618.25, '-42,618.3'],
    [7, '7'],
  ])('writes %s to six digits, and never short of its whole number', (v, text) => {
    expect(valueFigure(v, decimalsOf([v]))).toBe(text);
  });

  it('writes the values of a table to the same decimals, those of the largest', () => {
    const column = [5050.888889, null, 61939, 47001.291667, 0];
    const decimals = decimalsOf(column);
    expect(column.map((v) => valueFigure(v, decimals))).toEqual(['5,050.9', '—', '61,939.0', '47,001.3', '0.0']);
    expect(decimalsOf([12, 350, null])).toBe(0);
    expect(decimalsOf([])).toBe(0);
    // What is not zero never reads as zero.
    expect(valueFigure(0.0123, 1)).toBe('0.012');
    expect(valueFigure(-0.3, 0)).toBe('-0.3');
    expect(decimalsOfTallies([tally({ left: 1.5, right: 2 }), tally({ onlyRight: { rows: 1, total: 12345.5 } })])).toBe(
      1,
    );
  });

  it('writes a difference with its sign, and what doubles are out by as none', () => {
    expect(differenceFigure(-14937.708333, 61939, 1)).toBe('-14,937.7');
    expect(differenceFigure(50.395833, 60145, 1)).toBe('+50.4');
    expect(differenceFigure(0.04, 60145, 1)).toBe('+0.04');
    expect(differenceFigure(7.3e-12, 60145, 1)).toBe('0.0');
    expect(differenceFigure(0, 5, 0)).toBe('0');
    expect(differenceFigure(2.5, 0, 1)).toBe('+2.5');
    expect(differenceFigure(null, 5, 1)).toBe('—');
  });

  it('writes a share of the right to the hundredth of a percent', () => {
    expect(percentFigure(-24.116806)).toBe('-24.12%');
    expect(percentFigure(8.470567)).toBe('+8.47%');
    expect(percentFigure(0.2)).toBe('+0.20%');
    expect(percentFigure(0)).toBe('0.00%');
    expect(percentFigure(null)).toBe('—');
  });

  it('says how many agree, and what is on one side only', () => {
    expect(agreeText(tally({ compared: 15, agree: 11 }), t)).toBe('11 of 15');
    expect(agreeText(tally({}), t)).toBe('—');
    expect(oneSided({ rows: 3, total: 68007.652778 }, 1, t)).toBe('3 rows, 68,007.7');
    expect(oneSided({ rows: 1, total: null }, 1, t)).toBe('1 row');
    expect(oneSided({ rows: 0, total: null }, 1, t)).toBe('—');
  });

  it('names a pair, a key and what the figures are', () => {
    expect(pairName({ left: 'Flow', right: 'Volume' }, t)).toBe('Flow against Volume');
    expect(pairName({ left: 'GCV', right: 'GCV' }, t)).toBe('GCV');
    expect(keyName({ left: 'Cargo', right: 'Cargo number' })).toBe('Cargo = Cargo number');
    expect(keyName({ left: 'Meter', right: 'Meter' })).toBe('Meter');
    const of = (basis: ComparedValue['basis'], unit: string | null) => basisText({ basis, unit } as ComparedValue, t);
    expect([of('total', 'MWh'), of('mean', 'kg/m3'), of('total', null), of('mean', null)]).toEqual([
      'totals in MWh',
      'means in kg/m3',
      'totals',
      'means',
    ]);
  });

  it('names a cell', () => {
    expect(cellText({ date: '2026-03-28' })).toBe('2026-03-28');
    expect(cellText({ datetime: '2026-03-28T05:00:00.000Z' })).toBe('2026-03-28 05:00:00 UTC');
    expect(cellText(null)).toBe('');
    expect(cellText(12.5)).toBe('12.5');
  });
});

describe('the bars of the differences', () => {
  it('start in the middle, either way, and the largest reaches the end', () => {
    const bars = differenceBars([-20, 10, 0, null]);
    expect(bars).toEqual([{ from: 0, width: 50 }, { from: 50, width: 25 }, { from: 50, width: 0 }, null]);
    expect(differenceBars([0])).toEqual([{ from: 50, width: 0 }]);
    expect(differenceBars([])).toEqual([]);
  });
});

describe('what a split difference is made of', () => {
  const figure = (difference: number | null) => ({ left: null, right: null, difference, percent: null });
  const split = (right: number, parts: (number | null)[], rest: number | null): SplitTally => ({
    rows: 1,
    lacking: 0,
    value: { ...figure(0), right },
    product: figure(0),
    parts: parts.map(figure),
    rest: figure(rest),
  });

  it('is its largest part, or what lies beyond the factors, whichever way each goes', () => {
    expect(partsAndRest(split(1, [2, -3], 1)).map((p) => p.difference)).toEqual([2, -3, 1]);
    expect(largestPart(split(1000, [2, -3], 1))).toBe(1);
    expect(largestPart(split(1000, [2, -3], 4))).toBe(2);
    expect(largestPart(split(1000, [-2, 2], 0))).toBe(0);
  });

  it('is nothing where the parts are what doubles are out by, or could not be added up', () => {
    expect(largestPart(split(1000, [1e-7, 0], -1e-9))).toBe(-1);
    expect(largestPart(split(1000, [null, null], null))).toBe(-1);
    expect(largestPart(split(0, [0, 1e-12], 0))).toBe(1);
  });
});
