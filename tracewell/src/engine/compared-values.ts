/**
 * Values compared within a tolerance (SAD decision D-51): how two numbers agree, what the rows of a
 * pair of number columns say together, how the left's values are brought to the right's unit, and
 * what a resampled side's output says of the readings behind a value. compare.ts matches the rows and
 * lists the differences. The native engine (compared_values.rs) does the same arithmetic in the same
 * order, so both reach the same doubles.
 *
 * A difference is the left's value less the right's, and its percentage is of the right's, as a
 * regulator takes a volume's change from the one first reported (AER Directive 017, September 2026,
 * sections 4.3.3.3 and 11.2.1.1).
 */
import {
  EngineError,
  canonicalCell,
  canonicalNumber,
  tx,
  type CellValue,
  type ColumnPair,
  type ComparedGroups,
  type LogicalType,
  type Msg,
  type QuantityKind,
  type RowId,
  type ValuePair,
  type ValueTally,
} from '@tw/model';
import { periodLengths } from '@tw/steps';
import type { View } from '@tw/table';
import { applyConversion, checkConvertible, conversionMethod, getUnit, rateParts } from '@tw/units';
import type { DatasetState } from './state';

export type SideName = 'left' | 'right';

/** A side's name as a part of a message, translated in its turn. */
export const SIDE_TEXT: Readonly<Record<SideName, Msg>> = { left: tx`left`, right: tx`right` };

/** A column of a side, as the comparison reads it. */
export interface SideColumn {
  id: string;
  name: string;
  type: LogicalType;
  unit: string | null;
}

/** A tolerance as it is checked: each limit, or null when it was not given. */
export interface Limits {
  amount: number | null;
  percent: number | null;
}

/**
 * What the doubles themselves may be out by, as a share of the larger value: 1.1 and 1 differ by
 * 0.10000000000000009, and agree within 0.1. It is far below what any meter resolves.
 */
const ROUNDING = 1e-12;

/** A result, or null when it is not finite; zero has no sign. */
export function finite(v: number): number | null {
  return Number.isFinite(v) ? (v === 0 ? 0 : v) : null;
}

/** Whether two values agree: they differ by no more than the amount, or no more than the percentage of the right's. */
export function agrees(left: number, right: number, limits: Limits): boolean {
  const difference = Math.abs(left - right);
  const rounding = ROUNDING * Math.max(Math.abs(left), Math.abs(right));
  if (limits.amount !== null && difference <= limits.amount + rounding) return true;
  return limits.percent !== null && difference * 100 <= limits.percent * Math.abs(right) + rounding * 100;
}

/** A difference as a percentage of the right's value; null when that is zero. */
export function percentOf(difference: number, right: number): number | null {
  return right === 0 ? null : finite((difference * 100) / Math.abs(right));
}

/** What the rows of a pair of values say together, added row by row in the comparison's order. */
export class TallyOf {
  compared = 0;
  agree = 0;
  private partial = 0;
  private left = 0;
  private right = 0;
  /** The differences' sizes, added up. */
  private apart = 0;
  private onlyLeft = { rows: 0, sum: 0 };
  private onlyRight = { rows: 0, sum: 0 };

  /** One row: its value on each side, null where it has none, and whether they agree. */
  add(left: number | null, right: number | null, agree: boolean, partial: boolean): void {
    if (left !== null && right !== null) {
      this.compared += 1;
      if (agree) this.agree += 1;
      if (partial) this.partial += 1;
      this.left += left;
      this.right += right;
      this.apart += Math.abs(left - right);
    } else if (left !== null) {
      this.onlyLeft.rows += 1;
      this.onlyLeft.sum += left;
    } else if (right !== null) {
      this.onlyRight.rows += 1;
      this.onlyRight.sum += right;
    }
  }

  /** The figures: totals for amounts, means over the rows compared for any other value. */
  result(basis: 'total' | 'mean'): ValueTally {
    const n = this.compared;
    const figure = (sum: number) => (n === 0 ? null : finite(basis === 'total' ? sum : sum / n));
    const one = (o: { rows: number; sum: number }) => ({
      rows: o.rows,
      total: basis === 'total' && o.rows > 0 ? finite(o.sum) : null,
    });
    const difference = this.left - this.right;
    return {
      compared: n,
      agree: this.agree,
      partial: this.partial,
      left: figure(this.left),
      right: figure(this.right),
      difference: figure(difference),
      percent: n === 0 ? null : percentOf(difference, this.right),
      onlyLeft: one(this.onlyLeft),
      onlyRight: one(this.onlyRight),
    };
  }

  /**
   * Whether these rows, matched with the left's days moved by one, agree clearly better than `now`,
   * the rows as they are: more of them agree, a larger share of those compared too, and their mean
   * difference is less than half.
   */
  clearlyBetterThan(now: TallyOf): boolean {
    if (this.agree <= now.agree) return false;
    if (now.compared === 0) return true;
    return (
      this.agree * now.compared > now.agree * this.compared && 2 * this.apart * now.compared < now.apart * this.compared
    );
  }
}

/** The order a key column's values are given in: numbers by value, dates and times by their text; rows without one last. */
function inOrder(a: CellValue, b: CellValue): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const [x, y] = [canonicalCell(a), canonicalCell(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

/** The tallies of a key column's values, such as of each day or each meter. */
export class GroupTallies {
  private readonly count: number;
  private readonly places = new Map<string, number>();
  private readonly groups: { value: CellValue; tallies: TallyOf[] }[] = [];

  /** `values` are the column's on every row, `sorted` when they are dates, times or numbers. */
  constructor(values: Iterable<CellValue>, sorted: boolean, pairs: number, most: number) {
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
      this.groups.push({ value, tallies: Array.from({ length: pairs }, () => new TallyOf()) });
    }
  }

  add(
    value: CellValue,
    pair: number,
    left: number | null,
    right: number | null,
    agree: boolean,
    partial: boolean,
  ): void {
    const at = this.places.get(canonicalCell(value));
    if (at !== undefined) this.groups[at]?.tallies[pair]?.add(left, right, agree, partial);
  }

  result(key: ColumnPair, bases: readonly ('total' | 'mean')[]): ComparedGroups {
    return {
      key,
      count: this.count,
      groups: this.groups.map((g) => ({
        value: g.value,
        values: g.tallies.map((t, i) => t.result(bases[i] ?? 'mean')),
      })),
    };
  }
}

/** The quantities whose values are amounts, which a comparison totals; it takes the mean of any other. */
const AMOUNTS: ReadonlySet<QuantityKind> = new Set(['volume', 'std_volume', 'mass', 'energy', 'time']);
/** Lengths and areas add up too, when the request asks for totals. */
export const ADDABLE: ReadonlySet<QuantityKind> = new Set([...AMOUNTS, 'length', 'area']);

/** A pair of values, checked: its two columns, the left's conversion, its limits and its basis. */
export interface CheckedPair {
  left: SideColumn;
  right: SideColumn;
  limits: Limits;
  basis: 'total' | 'mean';
  /** The left's value in the right's unit; null when it is no finite number. */
  convert(v: number): number | null;
}

function invalid(message: string | Msg, fix: string | Msg): EngineError {
  return new EngineError('INVALID_INPUT', message, fix);
}

/** A pair's columns as a message names them. */
export function pairText(p: ColumnPair): Msg | string {
  return p.left === p.right ? p.left : tx`${p.left} against ${p.right}`;
}

/** The pairs of values a request names, checked for their form; null when it names none. */
export function readValues(raw: unknown): ValuePair[] | null {
  if (raw === undefined) return null;
  const malformed = () =>
    invalid(
      tx`The values to compare are not a list of a left column, a right column and a tolerance each.`,
      tx`Give each value as a number column of each side, and how far the two may differ and still agree.`,
    );
  if (!Array.isArray(raw)) throw malformed();
  if (raw.length === 0) {
    throw invalid(
      tx`Choose at least one value to compare.`,
      tx`Add a number column of each side, or leave the values out to compare every column both sides have.`,
    );
  }
  const pairs: ValuePair[] = [];
  for (const one of raw as unknown[]) {
    const v = (one ?? {}) as { left?: unknown; right?: unknown; tolerance?: unknown };
    if (typeof v.left !== 'string' || typeof v.right !== 'string') throw malformed();
    const { left, right } = v;
    const { amount, percent } = (v.tolerance ?? {}) as { amount?: unknown; percent?: unknown };
    const given = [amount, percent].filter((x) => x !== undefined);
    if (given.length === 0 || given.some((x) => typeof x !== 'number' || !Number.isFinite(x) || x < 0)) {
      throw invalid(
        tx`The tolerance of ${pairText({ left, right })} is not an amount, a percentage or both, each zero or more.`,
        tx`Say how far the two values may differ and still agree.`,
      );
    }
    if (pairs.some((p) => p.left === left && p.right === right)) {
      throw invalid(tx`${pairText({ left, right })} is compared twice.`, tx`Compare each pair of columns once.`);
    }
    pairs.push({
      left,
      right,
      tolerance: {
        ...(amount === undefined ? {} : { amount: amount as number }),
        ...(percent === undefined ? {} : { percent: percent as number }),
      },
    });
  }
  return pairs;
}

/** The quantity a rate unit counts per time, such as the volume of bbl/d; undefined for any other unit. */
const amountOf = (unit: string) => rateParts(unit)?.amount.quantity;

/** How the left's values are brought to the right's unit; refused when the registry cannot say. */
function conversion(left: SideColumn, right: SideColumn): (v: number) => number | null {
  const [from, to] = [left.unit, right.unit];
  if (from === to) return finite;
  if (from === null) {
    throw invalid(
      tx`${left.name} has no unit on the left and ${right.name} is in ${to} on the right, so their values cannot be compared.`,
      tx`Set the unit of ${left.name} first.`,
    );
  }
  if (to === null) {
    throw invalid(
      tx`${left.name} is in ${from} on the left and ${right.name} has no unit on the right, so their values cannot be compared.`,
      tx`Set the unit of ${right.name} first.`,
    );
  }
  const check = checkConvertible(from, to);
  if (!check.ok) {
    const refused = (message: Msg, fix: Msg) => new EngineError(check.code, message, fix);
    // A rate against an amount of the same thing is the usual slip, with a fix of its own.
    if (amountOf(from) !== undefined && amountOf(from) === getUnit(to)?.quantity) {
      throw refused(
        tx`${left.name} is a rate in ${from} on the left and ${right.name} an amount in ${to} on the right, so their values cannot be compared.`,
        tx`Resample the left with the total over time of ${left.name}, and compare the total.`,
      );
    }
    if (amountOf(to) !== undefined && amountOf(to) === getUnit(from)?.quantity) {
      throw refused(
        tx`${left.name} is an amount in ${from} on the left and ${right.name} a rate in ${to} on the right, so their values cannot be compared.`,
        tx`Resample the right with the total over time of ${right.name}, and compare the total.`,
      );
    }
    throw refused(
      tx`${left.name} cannot be compared with ${right.name}: ${check.message}`,
      tx`Choose two columns of one quantity, at the same reference conditions.`,
    );
  }
  const method = conversionMethod(from, to);
  return (v) => finite(applyConversion(method, v));
}

/** Checks a pair of values against the two sides' columns, which `column` finds by their names. */
export function checkPair(
  p: ValuePair,
  totals: boolean,
  column: (side: SideName, name: string) => SideColumn | undefined,
): CheckedPair {
  const find = (side: SideName): SideColumn => {
    const c = column(side, p[side]);
    const fix = tx`Choose a listed number column of each side.`;
    if (c === undefined) throw invalid(tx`The column ${p[side]} is not on the ${SIDE_TEXT[side]} side.`, fix);
    if (c.type !== 'number' && c.type !== 'integer') {
      throw invalid(tx`${c.name} on the ${SIDE_TEXT[side]} does not hold numbers, so it has no difference.`, fix);
    }
    return c;
  };
  const [left, right] = [find('left'), find('right')];
  const convert = conversion(left, right);
  const quantityOf = (c: SideColumn) => (c.unit === null ? undefined : getUnit(c.unit)?.quantity);
  if (totals) {
    for (const c of [left, right]) {
      const quantity = quantityOf(c);
      if (quantity !== undefined && !ADDABLE.has(quantity)) {
        throw invalid(
          tx`${c.name} is in ${c.unit}, and values in ${c.unit} do not add up to a total.`,
          tx`Compare its rows instead of totals, or compare an amount.`,
        );
      }
    }
  }
  const quantity = quantityOf(right);
  return {
    left,
    right,
    limits: { amount: p.tolerance.amount ?? null, percent: p.tolerance.percent ?? null },
    basis: totals || (quantity !== undefined && AMOUNTS.has(quantity)) ? 'total' : 'mean',
    convert,
  };
}

/** A tolerance in words. */
export function toleranceText(limits: Limits, unit: string | null): Msg {
  const { amount, percent } = limits;
  const size = amount === null ? '' : `${canonicalNumber(amount)}${unit === null ? '' : ` ${unit}`}`;
  if (percent === null) return tx`${size}`;
  const share = canonicalNumber(percent);
  return amount === null
    ? tx`${share}% of the right's value`
    : tx`${share}% of the right's value or ${size}, whichever is larger`;
}

/** What a resampled side's output says of the readings behind a value. */
export interface Readings {
  /** Whether the time has a reading of its own; a value held across it has none. */
  read: boolean;
  /** For how long there is a value, and the time's length, in milliseconds; null when not known. */
  covered: number | null;
  length: number | null;
}

const MS_PER_HOUR = 3_600_000;
const MARK = '~agg-';

/**
 * How to read what is behind the values of a resampled output's column: its Rows column says whether
 * the period has readings, and the hours with a value of the same source, when the resample made
 * them, how much of the period they cover. Null for a side that is not resampled and for a column the
 * resample did not make. `hours` has the same rows, with the hours the output lacks.
 */
export function readingsOf(
  ds: DatasetState,
  view: View,
  column: SideColumn,
  hours: View = view,
): ((row: RowId) => Readings) | null {
  if (view.dataset === ds.dataset) return null;
  const step = ds.steps.find((s) => s.kind === 'resample');
  const at = column.id.lastIndexOf(MARK);
  if (step === undefined || step.kind !== 'resample' || at < 0) return null;
  const covered = `${column.id.slice(0, at)}${MARK}time_covered`;
  const timed = hours.findColumn(covered) !== undefined;
  const lengthOf = periodLengths(step);
  return (row) => {
    const has = timed ? hours.value(row, covered) : null;
    return {
      read: view.value(row, `${step.time}${MARK}rows`) !== 0,
      covered: typeof has === 'number' ? Math.round(has * MS_PER_HOUR) : null,
      length: lengthOf(view.value(row, `${step.time}${MARK}period`)),
    };
  };
}

/** The readings behind a total of several periods. */
export function together(a: Readings | null, b: Readings): Readings {
  if (a === null) return b;
  const sum = (x: number | null, y: number | null) => (x === null || y === null ? null : x + y);
  return { read: a.read || b.read, covered: sum(a.covered, b.covered), length: sum(a.length, b.length) };
}

/** Whether there is a value for only part of the time, as far as the output says. */
export function isPartial(r: Readings | null): boolean {
  return r !== null && r.covered !== null && r.length !== null && r.covered < r.length;
}

/** Milliseconds in hours, to the hundredth below, so that hours short of the whole never read as whole. */
export function hoursText(ms: number): string {
  return canonicalNumber(Math.floor((ms / MS_PER_HOUR) * 100 + 1e-9) / 100);
}

/** What is behind a value that differs: a time without readings, or one only partly covered. */
export function readingReasons(side: SideName, r: Readings | null): Msg[] {
  if (r === null) return [];
  const why: Msg[] = [];
  if (!r.read) why.push(tx`On the ${SIDE_TEXT[side]}, there is no reading in this time.`);
  if (isPartial(r) && r.covered !== 0) {
    why.push(
      tx`On the ${SIDE_TEXT[side]}, ${hoursText(r.covered as number)} of the ${hoursText(r.length as number)} hours have a value.`,
    );
  }
  return why;
}
