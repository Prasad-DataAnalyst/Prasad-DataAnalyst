import { describe, expect, it } from 'vitest';
import type { ValueTally } from '@tw/model';
import { t } from '@tw/ui-shell';
import {
  agreeText,
  cellText,
  decimalsOf,
  decimalsOfTallies,
  differenceBars,
  differenceFigure,
  oneSided,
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

  it('names a cell', () => {
    expect(cellText({ date: '2026-03-28' })).toBe('2026-03-28');
    expect(cellText({ datetime: '2026-03-28T05:00:00.000Z' })).toBe('2026-03-28 05:00:00 UTC');
    expect(cellText(null)).toBe('');
    expect(cellText(12.5)).toBe('12.5');
  });
});

describe('the bars of the differences', () => {
  it('start in the middle, either way, and the largest reaches the end', () => {
    const bars = differenceBars([-20, 10, 0, null].map((percent) => tally({ percent })));
    expect(bars).toEqual([{ from: 0, width: 50 }, { from: 50, width: 25 }, { from: 50, width: 0 }, null]);
    expect(differenceBars([tally({ percent: 0 })])).toEqual([{ from: 50, width: 0 }]);
    expect(differenceBars([])).toEqual([]);
  });
});
