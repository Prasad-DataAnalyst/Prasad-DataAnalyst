/**
 * A difference split by the factors of its value (SAD decision D-55): that of an LNG cargo's energy
 * by its volume, its density and its calorific value, or that of a day's volume by its rate and its
 * hours. compare.ts matches the rows; this file checks what is asked, does the arithmetic and adds it
 * up. The native engine (compared_split.rs) does the same in the same order, to the same doubles.
 *
 * Each factor's part is what the product changes by when that factor goes from the right's value to
 * the left's, averaged over every order in which the factors could go. The parts then add up to the
 * whole of the products' difference, whichever factor is named first, and changing sides changes
 * their signs alone (Das Gupta, Standardization and Decomposition of Rates: A User's Manual, U.S.
 * Bureau of the Census, Current Population Reports P23-186, 1993, chapter 2).
 */
import {
  EngineError,
  MAX_SPLIT_FACTORS,
  isProduct,
  standardConditionsText,
  tx,
  type ComparedValue,
  type DifferenceSplit,
  type Msg,
  type SplitFigure,
  type SplitTally,
  type StandardConditions,
  type UnitDef,
} from '@tw/model';
import { getUnit, quantityText } from '@tw/units';
import { finite, pairText, percentOf, type CheckedPair } from './compared-values';

/** A split, checked: the places of its value and its factors, and the product's unit in the value's. */
export interface CheckedSplit extends DifferenceSplit {
  scale: number;
}

/** A row split: the value and the product of its factors on each side, and what each factor makes of it. */
export interface SplitRow {
  value: { left: number; right: number };
  product: { left: number; right: number };
  parts: number[];
}

function invalid(message: Msg, fix: Msg): EngineError {
  return new EngineError('INVALID_INPUT', message, fix);
}

/** The split a request names, checked for its form; null when it names none. */
export function readSplit(raw: unknown, values: number): DifferenceSplit | null {
  if (raw === undefined) return null;
  const { of, by } = (raw ?? {}) as { of?: unknown; by?: unknown };
  const places = Array.isArray(by) ? [of, ...(by as unknown[])] : [];
  const isPlace = (p: unknown) => typeof p === 'number' && Number.isInteger(p) && p >= 0 && p < values;
  const [least, most] = [3, MAX_SPLIT_FACTORS + 1];
  if (
    places.length < least ||
    places.length > most ||
    !places.every(isPlace) ||
    new Set(places).size !== places.length
  ) {
    throw invalid(
      tx`The split does not name one of the values compared and the two to ${MAX_SPLIT_FACTORS} others it is the product of, each by its place among them.`,
      tx`Choose the value whose difference to split, and compare its factors too.`,
    );
  }
  return { of: of as number, by: [...(by as number[])] };
}

/** The factors as a message names them, by the left's names. */
export function factorsText(split: DifferenceSplit, values: readonly Pick<ComparedValue, 'left'>[]): string {
  return split.by.map((i) => values[i]?.left ?? '').join(' × ');
}

/** Checks that the factors multiply to the value, in units that say so. */
export function checkSplit(split: DifferenceSplit, pairs: readonly CheckedPair[], totals: boolean): CheckedSplit {
  if (totals) {
    throw invalid(
      tx`A difference is split row by row, so totals cannot be split.`,
      tx`Compare rows instead of totals, or leave the split out.`,
    );
  }
  const places = [split.of, ...split.by];
  const units = places.map((i): UnitDef => {
    const { left, right } = pairs[i] as CheckedPair;
    const unit = right.unit === null ? undefined : getUnit(right.unit);
    if (unit === undefined) {
      const name = pairText({ left: left.name, right: right.name });
      throw invalid(
        tx`${name} has no unit, so nothing says what the factors multiply to.`,
        tx`Set the unit of ${name} first.`,
      );
    }
    return unit;
  });
  const [whole, ...factors] = units as [UnitDef, ...UnitDef[]];
  const named = pairs.map((p) => ({ left: p.left.name }));
  const nameOf = (place: number) => named[place]?.left ?? '';
  if (
    !isProduct(
      whole.quantity,
      factors.map((u) => u.quantity),
    )
  ) {
    throw invalid(
      tx`${factorsText(split, named)} does not give ${quantityText(whole.quantity)}, so it does not split ${nameOf(split.of)}.`,
      tx`Choose the values that multiply to it, such as the volume, the density and the calorific value by mass for an energy.`,
    );
  }
  // One calculation never mixes standard conditions (FR-CNV-03).
  const conditions = places.flatMap((place, n): [StandardConditions, string][] => {
    const at = units[n]?.convention ?? null;
    return at === null || at === 'gauge' ? [] : [[at, nameOf(place)]];
  });
  const [first] = conditions;
  const other = conditions.find(([at]) => at !== first?.[0]);
  if (first !== undefined && other !== undefined) {
    throw invalid(
      tx`${first[1]} is at ${standardConditionsText(first[0])} and ${other[1]} at ${standardConditionsText(other[0])}: one calculation cannot mix standard conditions.`,
      tx`Calculate with values at one set of conditions.`,
    );
  }
  let scale = 1;
  for (const u of factors) scale *= u.toSI.factor;
  return { ...split, scale: scale / whole.toSI.factor };
}

/** Of all orders of `n` factors, one in this many has a given set of `before` others, and no more, ahead of a factor. */
function ordersOf(n: number, before: number): number {
  let ways = n;
  for (let i = 0; i < before; i += 1) ways = (ways * (n - 1 - i)) / (i + 1);
  return ways;
}

/** What each factor makes of the difference of two products of two or more factors, in their own units. */
export function partsOf(left: readonly number[], right: readonly number[]): number[] {
  const n = left.length;
  return left.map((mine, k) => {
    const others = left.flatMap((l, j) => (j === k ? [] : [[l, right[j] as number] as const]));
    /** The product of the others, those whose bit is set at the left's value and the rest at the right's. */
    const product = (gone: number) => others.reduce((p, [l, r], bit) => p * (((gone >> bit) & 1) === 1 ? l : r), 1);
    // Each choice is added with its reverse, which is as likely, so that two sides exchanged give the same digits.
    const every = (1 << others.length) - 1;
    let mean = 0;
    for (let gone = 0; gone <= every >> 1; gone += 1) {
      const before = others.filter((_, bit) => ((gone >> bit) & 1) === 1).length;
      mean += (product(gone) + product(every - gone)) / ordersOf(n, before);
    }
    return (mine - (right[k] as number)) * mean;
  });
}

/**
 * A matched row split, from its values on each side in the order of the pairs: null when a side lacks
 * a factor, and undefined when a side lacks the value itself, which then has no difference.
 */
export function splitRow(
  split: CheckedSplit,
  lefts: readonly (number | null)[],
  rights: readonly (number | null)[],
): SplitRow | null | undefined {
  const [left, right] = [lefts[split.of] ?? null, rights[split.of] ?? null];
  if (left === null || right === null) return undefined;
  const [mine, theirs] = [lefts, rights].map((side) => split.by.map((i) => side[i] ?? null)) as [number[], number[]];
  if ([...mine, ...theirs].some((v: number | null) => v === null)) return null;
  const product = (factors: number[]) => factors.reduce((all, v) => all * v, 1) * split.scale;
  return {
    value: { left, right },
    product: { left: product(mine), right: product(theirs) },
    parts: partsOf(mine, theirs).map((p) => p * split.scale),
  };
}

/** What a split row's value has beyond the product of its factors, the left's less the right's. */
export function restOf({ value, product }: SplitRow): number {
  return value.left - product.left - (value.right - product.right);
}

/** The split rows of a comparison or of a group, added up in the comparison's order. */
export class SplitOf {
  private rows = 0;
  private lacking = 0;
  private readonly value = { left: 0, right: 0 };
  private readonly product = { left: 0, right: 0 };
  private readonly parts: number[];

  constructor(factors: number) {
    this.parts = new Array<number>(factors).fill(0);
  }

  /** One row with a value on both sides; null when a side lacks a factor. */
  add(row: SplitRow | null): void {
    if (row === null) {
      this.lacking += 1;
      return;
    }
    this.rows += 1;
    for (const side of ['left', 'right'] as const) {
      this.value[side] += row.value[side];
      this.product[side] += row.product[side];
    }
    row.parts.forEach((p, i) => {
      this.parts[i] = (this.parts[i] as number) + p;
    });
  }

  /** The figures: totals or means over the rows split, the percentages of the right's value. */
  result(basis: 'total' | 'mean'): SplitTally {
    const { rows, value, product } = this;
    const figure = (sum: number) => (rows === 0 ? null : finite(basis === 'total' ? sum : sum / rows));
    const between = (difference: number) => ({
      difference: figure(difference),
      percent: rows === 0 ? null : percentOf(difference, value.right),
    });
    const sides = (left: number, right: number): SplitFigure => ({
      left: figure(left),
      right: figure(right),
      ...between(left - right),
    });
    return {
      rows,
      lacking: this.lacking,
      value: sides(value.left, value.right),
      product: sides(product.left, product.right),
      parts: this.parts.map(between),
      rest: sides(value.left - product.left, value.right - product.right),
    };
  }
}

/**
 * Below this share of the value, a figure is what the last digits of doubles differ by and no
 * difference, as the view writes it too.
 */
const DUST = 1e-9;

const dustOf = (tally: SplitTally): number => DUST * Math.abs(tally.value.right ?? 0);

/** Where the largest part of a difference comes from: a factor's place in the split, or 'rest'; null for none. */
function largestOf(tally: SplitTally): number | 'rest' | null {
  let [largest, size]: [number | 'rest' | null, number] = [null, dustOf(tally)];
  [...tally.parts, tally.rest].forEach(({ difference }, i) => {
    if (difference === null || Math.abs(difference) <= size) return;
    [largest, size] = [i === tally.parts.length ? 'rest' : i, Math.abs(difference)];
  });
  return largest;
}

/** What the split found, in plain language. */
export function splitSummary(split: DifferenceSplit, tally: SplitTally, values: readonly ComparedValue[]): Msg[] {
  const pair = pairText(values[split.of] as ComparedValue);
  const factors = factorsText(split, values);
  const { rows, lacking } = tally;
  if (rows === 0) {
    return lacking === 0
      ? []
      : [tx`${pair}: the difference is not split, as every row lacks one of the factors ${factors} on a side.`];
  }
  const lines = [
    lacking === 0
      ? tx`${pair}: the difference is split by the factors ${factors}.`
      : tx`${pair}: the difference is split by the factors ${factors} on ${rows} rows; ${lacking} more lack one of them on a side.`,
  ];
  const [largest, { difference }] = [largestOf(tally), tally.value];
  if (largest === null) return lines;
  if (difference !== null && Math.abs(difference) <= dustOf(tally)) {
    lines.push(tx`${pair}: the values add up to the same on both sides, as the parts cancel.`);
  } else if (largest === 'rest') {
    lines.push(tx`${pair}: the largest part of the difference lies beyond these factors.`);
  } else {
    const factor = values[split.by[largest] as number]?.left;
    lines.push(tx`${pair}: the largest part of the difference comes from ${factor}.`);
  }
  return lines;
}
