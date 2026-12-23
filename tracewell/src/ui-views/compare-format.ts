/**
 * How the comparison view writes what it compared (SAD decision D-51): the values of one table to the
 * same decimals, which show the largest of them to six significant digits and never short of its
 * whole number; a difference with its sign; and a share of the right's value to the hundredth of a
 * percent, all as the language in use writes numbers.
 */
import type { CellValue, ValueTally } from '@tw/model';
import { currentLocale, formatCount, type Translate } from '@tw/ui-shell';

/** The decimals that show the largest of some values to six significant digits; none for a whole number of six. */
export function decimalsOf(values: readonly (number | null)[]): number {
  const largest = Math.max(0, ...values.map((v) => Math.abs(v ?? 0)));
  // Whole numbers alone need no decimals, however small.
  if (values.every((v) => v === null || Number.isInteger(v))) return 0;
  return Math.min(15, Math.max(0, 5 - Math.floor(Math.log10(largest))));
}

/** The decimals of a pair's figures: its values, and what is on one side only. */
export function decimalsOfTallies(tallies: readonly ValueTally[]): number {
  return decimalsOf(tallies.flatMap((x) => [x.left, x.right, x.onlyLeft.total, x.onlyRight.total]));
}

/** A number to a table's decimals; one that would read as zero there and is not is written to two digits. */
function figure(v: number, decimals: number, signDisplay: 'auto' | 'exceptZero'): string {
  const lost = v !== 0 && Math.abs(v) < 0.5 * 10 ** -decimals;
  return new Intl.NumberFormat(currentLocale().formats, {
    signDisplay,
    ...(lost ? { maximumSignificantDigits: 2 } : { minimumFractionDigits: decimals, maximumFractionDigits: decimals }),
  }).format(v);
}

export function valueFigure(v: number | null, decimals: number): string {
  return v === null ? '—' : figure(v, decimals, 'auto');
}

/** A difference with its sign. What the last digits of two doubles differ by is no difference. */
export function differenceFigure(difference: number | null, of: number | null, decimals: number): string {
  if (difference === null) return '—';
  const dust = Math.abs(difference) <= 1e-9 * Math.abs(of ?? 0);
  return figure(dust ? 0 : difference, decimals, 'exceptZero');
}

export function percentFigure(percent: number | null): string {
  if (percent === null) return '—';
  return new Intl.NumberFormat(currentLocale().formats, {
    style: 'percent',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    signDisplay: 'exceptZero',
  }).format(percent / 100);
}

/** A cell as the view names it: a key's value, or a cell compared as it is. */
export function cellText(v: CellValue): string {
  if (v === null) return '';
  if (typeof v === 'object') {
    if ('date' in v) return v.date;
    if ('datetime' in v) return v.datetime.replace('T', ' ').replace('.000Z', ' UTC');
    return 'geometry';
  }
  return String(v);
}

/** How many of the rows compared agree. */
export function agreeText(tally: ValueTally, t: Translate): string {
  if (tally.compared === 0) return '—';
  return t('{agree} of {count}', { agree: formatCount(tally.agree), count: formatCount(tally.compared) });
}

/** The rows with a value on one side only: how many, and for amounts what they add up to. */
export function oneSided(only: ValueTally['onlyLeft'], decimals: number, t: Translate): string {
  if (only.rows === 0) return '—';
  const rows = t('{count, plural, one {# row} other {# rows}}', { count: only.rows });
  return only.total === null ? rows : t('{rows}, {total}', { rows, total: valueFigure(only.total, decimals) });
}

/** A bar from the scale's middle, in percent of its width: where it starts and how long it is. */
export interface Bar {
  from: number;
  width: number;
}

/**
 * The bars of a table's differences in percent, on one scale: zero is in the middle and the largest
 * difference either way reaches the end. Null for a row without one.
 */
export function differenceBars(tallies: readonly ValueTally[]): (Bar | null)[] {
  const largest = Math.max(0, ...tallies.map((x) => Math.abs(x.percent ?? 0)));
  return tallies.map((x) => {
    if (x.percent === null) return null;
    const width = largest === 0 ? 0 : (Math.abs(x.percent) / largest) * 50;
    return { from: x.percent < 0 ? 50 - width : 50, width };
  });
}
