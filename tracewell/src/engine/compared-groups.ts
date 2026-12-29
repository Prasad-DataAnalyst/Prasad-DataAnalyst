/**
 * What a comparison's values say by each value of a key column (SAD decision D-51), such as of each day
 * or each meter, and where the difference of one comes from there (D-55). The native engine
 * (compared_groups.rs) adds the same rows in the same order.
 */
import { canonicalCell, type CellValue, type ColumnPair, type ComparedGroups } from '@tw/model';
import { SplitOf, type SplitRow } from './compared-split';
import { TallyOf } from './compared-values';

/** The order a key column's values are given in: numbers by value, dates and times by their text; rows without one last. */
function inOrder(a: CellValue, b: CellValue): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const [x, y] = [canonicalCell(a), canonicalCell(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

interface Group {
  value: CellValue;
  tallies: TallyOf[];
  split: SplitOf | null;
}

/** The tallies of a key column's values, such as of each day or each meter. */
export class GroupTallies {
  private readonly count: number;
  private readonly places = new Map<string, number>();
  private readonly groups: Group[] = [];

  /**
   * `values` are the column's on every row, `sorted` when they are dates, times or numbers; `factors`
   * is how many the split has, or null without one.
   */
  constructor(values: Iterable<CellValue>, sorted: boolean, pairs: number, factors: number | null, most: number) {
    const distinct = new Map<string, CellValue>();
    for (const v of values) {
      const text = canonicalCell(v);
      if (!distinct.has(text)) distinct.set(text, v);
    }
    this.count = distinct.size;
    const found = [...distinct];
    if (sorted) found.sort(([, a], [, b]) => inOrder(a, b));
    for (const [text, value] of found.slice(0, most)) {
      this.places.set(text, this.groups.length);
      this.groups.push({
        value,
        tallies: Array.from({ length: pairs }, () => new TallyOf()),
        split: factors === null ? null : new SplitOf(factors),
      });
    }
  }

  private groupOf(value: CellValue): Group | undefined {
    const at = this.places.get(canonicalCell(value));
    return at === undefined ? undefined : this.groups[at];
  }

  add(
    value: CellValue,
    pair: number,
    left: number | null,
    right: number | null,
    agree: boolean,
    partial: boolean,
  ): void {
    this.groupOf(value)?.tallies[pair]?.add(left, right, agree, partial);
  }

  addSplit(value: CellValue, row: SplitRow | null): void {
    this.groupOf(value)?.split?.add(row);
  }

  /** The figures, each pair's and the split's by its basis: totals or means. */
  result(key: ColumnPair, bases: readonly ('total' | 'mean')[], split: 'total' | 'mean'): ComparedGroups {
    return {
      key,
      count: this.count,
      groups: this.groups.map((g) => ({
        value: g.value,
        values: g.tallies.map((t, i) => t.result(bases[i] ?? 'mean')),
        split: g.split?.result(split) ?? null,
      })),
    };
  }
}
