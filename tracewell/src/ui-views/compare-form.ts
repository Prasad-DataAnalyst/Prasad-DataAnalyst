/**
 * The comparison view's form (FR-AUD-05, SAD decisions D-19 and D-51): the two sides, the pairs of
 * columns that match their rows, and what is compared, every column both sides have or chosen pairs
 * of numbers within a tolerance. Pure, so the view and the tests share its rules: which pairs it
 * suggests, and the request it sends. The engine finds columns by their names, the first of each.
 */
import type {
  ColumnPair,
  ColumnSchema,
  CompareRequest,
  CompareSide,
  DatasetId,
  DatasetSummary,
  QuantityKind,
  TableSchema,
} from '@tw/model';
import { typedNumber } from './typed-number';

export interface SideForm {
  datasetId: DatasetId | null;
  stage: 'working' | 'output';
  /** The first and the last day of a period, or empty for every row. */
  from: string;
  to: string;
}

/** A pair of number columns, and its tolerance as typed: either limit may be left empty. */
export interface ValueForm extends ColumnPair {
  percent: string;
  amount: string;
}

export interface CompareForm {
  /** Every column both sides have, cell by cell, or the chosen values within a tolerance. */
  what: 'columns' | 'values';
  keys: ColumnPair[];
  values: ValueForm[];
  totals: boolean;
}

/** The columns a pair can name: the first of each name, geometry aside. */
export function choices(schema: TableSchema): ColumnSchema[] {
  const seen = new Set<string>();
  return schema.columns.filter((c) => {
    if (seen.has(c.name)) return false;
    seen.add(c.name);
    return c.type.value !== 'geometry';
  });
}

const isNumber = (c: ColumnSchema) => c.type.value === 'number' || c.type.value === 'integer';
const isTime = (c: ColumnSchema) => c.type.value === 'date' || c.type.value === 'datetime';

/** The number columns a pair of values can name. */
export function numberChoices(schema: TableSchema): ColumnSchema[] {
  return choices(schema).filter(isNumber);
}

/** Whether rows can match by the two columns: numbers with numbers, dates with times, else the same type. */
function matches(l: ColumnSchema, r: ColumnSchema): boolean {
  return (isNumber(l) && isNumber(r)) || (isTime(l) && isTime(r)) || l.type.value === r.type.value;
}

/** The pairs of two lists' columns, in the left's order, then the right's. */
function pairsOf(left: ColumnSchema[], right: ColumnSchema[]): { l: ColumnSchema; r: ColumnSchema }[] {
  return left.flatMap((l) => right.map((r) => ({ l, r })));
}

const pairOf = (p: { l: ColumnSchema; r: ColumnSchema }): ColumnPair => ({ left: p.l.name, right: p.r.name });

/** The first of the pairs that the earliest of `ranks` holds for. */
function firstBy<T>(pairs: T[], ranks: ((p: T) => boolean)[]): T | undefined {
  for (const rank of ranks) {
    const found = pairs.find(rank);
    if (found !== undefined) return found;
  }
  return undefined;
}

type Pair = { l: ColumnSchema; r: ColumnSchema };
const sameName = ({ l, r }: Pair) => l.name === r.name;
const bothIds = ({ l, r }: Pair) => l.role.value === 'id' && r.role.value === 'id';
const bothTimes = ({ l, r }: Pair) => isTime(l) && isTime(r) && l.role.value === 'time' && r.role.value === 'time';

/**
 * The key pairs that tell the rows of two tables apart: the ID columns both name alike, or else the
 * first ID column of each, and the time column of each, whatever its name.
 */
export function suggestedKeys(left: TableSchema, right: TableSchema): ColumnPair[] {
  const pairs = pairsOf(choices(left), choices(right)).filter((p) => matches(p.l, p.r));
  const ids = pairs.filter((p) => bothIds(p) && sameName(p));
  const id = ids.length > 0 ? ids : pairs.filter(bothIds).slice(0, 1);
  const time = firstBy(pairs.filter(bothTimes), [sameName, () => true]);
  return [...id, ...(time === undefined ? [] : [time])].map(pairOf);
}

/** The next key pair to add, of columns no pair names yet: the most telling first. Null when none is left. */
export function nextKey(left: TableSchema, right: TableSchema, keys: readonly ColumnPair[]): ColumnPair | null {
  const [mine, theirs] = [new Set(keys.map((k) => k.left)), new Set(keys.map((k) => k.right))];
  const free = pairsOf(
    choices(left).filter((c) => !mine.has(c.name)),
    choices(right).filter((c) => !theirs.has(c.name)),
  ).filter((p) => matches(p.l, p.r));
  const found = firstBy(free, [
    (p) => sameName(p) && bothIds(p),
    (p) => sameName(p) && bothTimes(p),
    bothIds,
    bothTimes,
    (p) => sameName(p) && !isNumber(p.l),
    sameName,
    () => true,
  ]);
  return found === undefined ? null : pairOf(found);
}

/** The quantities accounts are kept in: these are compared before a day's hours or its mean pressure. */
const ACCOUNTED: ReadonlySet<QuantityKind | null> = new Set<QuantityKind>(['std_volume', 'volume', 'mass', 'energy']);

/**
 * The next pair of values to add: two amounts of one quantity, such as a flow's total over time and a
 * reported volume, then two values of any one quantity, then two columns of one name, and of either
 * kind those that share a name first. Null without a number column on each side.
 */
export function nextValue(left: TableSchema, right: TableSchema, values: readonly ColumnPair[]): ValueForm | null {
  const [mine, theirs] = [new Set(values.map((v) => v.left)), new Set(values.map((v) => v.right))];
  const pairs = pairsOf(numberChoices(left), numberChoices(right));
  const free = pairs.filter((p) => !mine.has(p.l.name) && !theirs.has(p.r.name));
  const oneQuantity = ({ l, r }: Pair) => l.quantity !== null && l.quantity === r.quantity;
  const amounts = (p: Pair) => oneQuantity(p) && ACCOUNTED.has(p.l.quantity);
  const ranks = [
    (p: Pair) => sameName(p) && amounts(p),
    amounts,
    (p: Pair) => sameName(p) && oneQuantity(p),
    oneQuantity,
    sameName,
    () => true,
  ];
  const found = firstBy(free, ranks) ?? pairs[0];
  return found === undefined ? null : { ...pairOf(found), percent: '', amount: '' };
}

/** Whether a dataset's output is one row per period of a resample, not rows of the dataset. */
export function isResampled(d: DatasetSummary | undefined): boolean {
  return d !== undefined && d.steps.some((s) => s.kind === 'resample');
}

/** The stage a dataset is first compared at: its output when that is resampled, else every row. */
export function firstStage(d: DatasetSummary | undefined): 'working' | 'output' {
  return isResampled(d) ? 'output' : 'working';
}

/**
 * Where the form starts for two sides. Cell by cell it has no key, as two versions of one file match
 * by position; for values it suggests one, unless the two sides are the same rows of one dataset.
 */
export function initialCompare(
  what: CompareForm['what'],
  left: TableSchema,
  right: TableSchema,
  sameRows: boolean,
): Pick<CompareForm, 'keys' | 'values'> {
  const value = what === 'values' ? nextValue(left, right, []) : null;
  return {
    keys: what === 'values' && !sameRows ? suggestedKeys(left, right) : [],
    values: value === null ? [] : [value],
  };
}

/** The pairs whose columns both sides still have. */
export function pairsOn<T extends ColumnPair>(left: TableSchema, right: TableSchema, pairs: readonly T[]): T[] {
  const [mine, theirs] = [left, right].map((s) => new Set(choices(s).map((c) => c.name)));
  return pairs.filter((p) => mine?.has(p.left) === true && theirs?.has(p.right) === true);
}

/** The instant a day starts, and the instant after a day ends, as the engine takes them. */
const dayStart = (day: string) => `${day}T00:00:00.000Z`;
function dayAfter(day: string): string {
  const d = new Date(dayStart(day));
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString();
}

function sideRequest(f: SideForm): CompareSide | null {
  if (f.datasetId === null) return null;
  const period = f.from !== '' && f.to !== '' ? { period: { from: dayStart(f.from), to: dayAfter(f.to) } } : {};
  return { datasetId: f.datasetId, stage: f.stage, ...period };
}

/**
 * The request the form makes, or null until both sides name a dataset. A limit left empty is left
 * out, and one that is no number is sent as typed: the engine says what is wrong with it.
 */
export function compareRequest(left: SideForm, right: SideForm, form: CompareForm): CompareRequest | null {
  const [l, r] = [sideRequest(left), sideRequest(right)];
  if (l === null || r === null) return null;
  const limit = (name: 'amount' | 'percent', text: string) => (text.trim() === '' ? {} : { [name]: typedNumber(text) });
  return {
    left: l,
    right: r,
    key: form.keys.map((k) => ({ left: k.left, right: k.right })),
    totals: form.totals,
    ...(form.what === 'values'
      ? {
          values: form.values.map((v) => ({
            left: v.left,
            right: v.right,
            tolerance: { ...limit('amount', v.amount), ...limit('percent', v.percent) },
          })),
        }
      : {}),
  };
}
