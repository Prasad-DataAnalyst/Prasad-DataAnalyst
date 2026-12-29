/**
 * How the comparison view writes what it compared (SAD decisions D-51 and D-55): the values of one
 * table to the same decimals, which show the largest of them to six significant digits and never short
 * of its whole number; a difference with its sign; and a share of the right's value to the hundredth of
 * a percent, all as the language in use writes numbers. It also names the pairs compared.
 */
import type { CellValue, ColumnPair, ComparedValue, SplitTally, ValueTally } from '@tw/model';
import { currentLocale, formatCount, type Translate } from '@tw/ui-shell';

/** The two columns of a pair, named once when both sides name them alike. */
export function pairName(pair: ColumnPair, t: Translate): string {
  return pair.left === pair.right ? pair.left : t('{left} against {right}', { left: pair.left, right: pair.right });
}

/** A key column of both sides, as the summary names it. */
export const keyName = (key: ColumnPair): string => (key.left === key.right ? key.left : `${key.left} = ${key.right}`);

/** What a pair's figures are: totals or means, in the unit compared in. */
export function basisText(v: ComparedValue, t: Translate): string {
  const unit = v.unit;
  if (v.basis === 'total') return unit === null ? t('totals') : t('totals in {unit}', { unit });
  return unit === null ? t('means') : t('means in {unit}', { unit });
}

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

/** Whether a difference is what the last digits of two doubles differ by, next to the right's value. */
const isDust = (difference: number, of: number | null) => Math.abs(difference) <= 1e-9 * Math.abs(of ?? 0);

/** A difference with its sign. What the last digits of two doubles differ by is no difference. */
export function differenceFigure(difference: number | null, of: number | null, decimals: number): string {
  if (difference === null) return '—';
  return figure(isDust(difference, of) ? 0 : difference, decimals, 'exceptZero');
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
 * difference either way reaches the end. Null for one there is none of.
 */
export function differenceBars(percents: readonly (number | null)[]): (Bar | null)[] {
  const largest = Math.max(0, ...percents.map((x) => Math.abs(x ?? 0)));
  return percents.map((percent) => {
    if (percent === null) return null;
    const width = largest === 0 ? 0 : (Math.abs(percent) / largest) * 50;
    return { from: percent < 0 ? 50 - width : 50, width };
  });
}

/** What a split's difference is made of, in order: each factor's part, then the rest. */
export const partsAndRest = (s: SplitTally): SplitTally['parts'] => [...s.parts, s.rest];

/**
 * Which of partsAndRest is the largest, as the summary says it (compared-split.ts): the first of
 * equals, and -1 when there is none but what doubles are out by.
 */
export function largestPart(s: SplitTally): number {
  let [at, size] = [-1, 0];
  for (const [i, { difference }] of partsAndRest(s).entries()) {
    if (difference === null || isDust(difference, s.value.right) || Math.abs(difference) <= size) continue;
    [at, size] = [i, Math.abs(difference)];
  }
  return at;
}
