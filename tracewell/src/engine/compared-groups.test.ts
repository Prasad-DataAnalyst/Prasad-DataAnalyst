/** What a comparison's values say by each value of a key column (SAD decisions D-51 and D-55). */
import { describe, expect, it } from 'vitest';
import { GroupTallies } from './compared-groups';

describe('the figures by a key column', () => {
  it('gives a key column its values in order, texts as they first come, and counts them all', () => {
    const days = new GroupTallies(
      [{ date: '2026-03-28' }, null, { date: '2026-03-27' }, { date: '2026-03-28' }],
      true,
      1,
      null,
      2,
    );
    days.add({ date: '2026-03-27' }, 0, 1, 2, false, false);
    days.add(null, 0, 5, 5, true, false);
    const byDay = days.result({ left: 'Period', right: 'gas_day' }, ['total'], 'total');
    expect(byDay).toMatchObject({ key: { left: 'Period', right: 'gas_day' }, count: 3 });
    expect(byDay.groups.map((g) => [g.value, g.values[0]?.compared, g.split])).toEqual([
      [{ date: '2026-03-27' }, 1, null],
      [{ date: '2026-03-28' }, 0, null],
    ]);
    const orderOf = (values: (number | string | null)[], sorted: boolean) =>
      new GroupTallies(values, sorted, 1, null, 10)
        .result({ left: 'x', right: 'x' }, ['mean'], 'mean')
        .groups.map((g) => g.value);
    expect(orderOf([10, 9, null, 100], true)).toEqual([9, 10, 100, null]);
    expect(orderOf(['FT-2', 'FT-1', 'FT-2'], false)).toEqual(['FT-2', 'FT-1']);
  });

  it('adds the split rows of each value apart, and none beyond the most it gives', () => {
    const ships = new GroupTallies(['Fulmar', 'Gannet', 'Skua'], false, 3, 2, 2);
    const row = (left: number, right: number) => ({
      value: { left, right },
      product: { left, right },
      parts: [left - right, 0],
    });
    ships.addSplit('Gannet', row(12, 10));
    ships.addSplit('Gannet', row(11, 10));
    ships.addSplit('Gannet', null);
    ships.addSplit('Skua', row(5, 1));
    const { groups, count } = ships.result({ left: 'Ship', right: 'Ship' }, ['total', 'mean', 'total'], 'total');
    expect(count).toBe(3);
    expect(groups.map((g) => [g.value, g.split?.rows, g.split?.lacking, g.split?.value.difference])).toEqual([
      ['Fulmar', 0, 0, null],
      ['Gannet', 2, 1, 3],
    ]);
    expect(groups[1]?.split?.parts).toEqual([
      { difference: 3, percent: 15 },
      { difference: 0, percent: 0 },
    ]);
  });
});
