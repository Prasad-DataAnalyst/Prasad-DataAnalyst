/**
 * The comparison view's form (FR-AUD-05, SAD decisions D-19, D-51 and D-55): the two sides, the pairs
 * of columns that match their rows, what is compared, every column both sides have or chosen pairs of
 * numbers within a tolerance, and the value whose difference is split by others it is the product of.
 * Pure, so the view and the tests share its rules: which pairs it suggests, which splits they allow,
 * and the request it sends. The engine finds columns by their names, the first of each.
 */
import {
  MAX_SPLIT_FACTORS,
  isProduct,
  type ColumnPair,
  type ColumnSchema,
  type CompareRequest,
  type CompareSide,
  type DatasetId,
  type DatasetSummary,
  type DifferenceSplit,
  type QuantityKind,
  type TableSchema,
  type UnitInfo,
} from '@tw/model';
import { proposedColumns, type LngUse } from './lng-form';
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
  /** The value whose difference is split, by the places of the pairs; null for none. */
  split: DifferenceSplit | null;
}

/** What the analyst chose in the view, null where it is still what suits the two sides. */
export interface CompareChoices extends Pick<CompareForm, 'what' | 'totals'> {
  left: SideForm;
  right: SideForm;
  keys: ColumnPair[] | null;
  values: ValueForm[] | null;
  /** The name of the split (`splitName`), empty for none; null for the first one the pairs allow. */
  split: string | null;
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
/** One party writes Ship and the other Vessel: with a cargo's number matched, the differences of each ship. */
const bothShips = ({ l, r }: Pair) => [l, r].every((c) => /\b(ship|vessel|tanker|carrier)\b/i.test(c.name));

/**
 * The key pairs that tell the rows of two tables apart: the ID columns both name alike, or else the
 * first ID column of each, and the time column of each, whatever its name. A cargo's number tells it
 * apart without a day, which two parties may have a day apart.
 */
export function suggestedKeys(left: TableSchema, right: TableSchema, cargoes = false): ColumnPair[] {
  const pairs = pairsOf(choices(left), choices(right)).filter((p) => matches(p.l, p.r));
  const ids = pairs.filter((p) => bothIds(p) && sameName(p));
  const id = ids.length > 0 ? ids : pairs.filter(bothIds).slice(0, 1);
  const time = cargoes && id.length > 0 ? undefined : firstBy(pairs.filter(bothTimes), [sameName, () => true]);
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
    bothShips,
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

/** An LNG cargo's energy and what it is worked out from, as the LNG dialog finds them in a table. */
const CARGO: readonly LngUse[] = ['transferred', 'density', 'grossMass', 'statedEnergy'];

/** The pairs that say where two parties' energies of a cargo differ (D-55), or none unless both have all four. */
function cargoValues(left: TableSchema, right: TableSchema): ValueForm[] {
  const names = [left, right].map((schema) => {
    const columns = numberChoices(schema);
    const proposed = proposedColumns({ ...schema, columns });
    return CARGO.map((use) => columns.find((c) => c.id === proposed[use])?.name);
  });
  const pairs = CARGO.flatMap((_, i) => {
    const [l, r] = names.map((side) => side[i]);
    return l === undefined || r === undefined ? [] : [{ left: l, right: r, percent: '', amount: '' }];
  });
  return pairs.length === CARGO.length ? pairs : [];
}

/** Every way to take `n` of some places, in their order. */
function take(places: readonly number[], n: number): number[][] {
  if (n === 0) return [[]];
  return places.flatMap((place, i) => take(places.slice(i + 1), n - 1).map((rest) => [place, ...rest]));
}

/**
 * The splits the pairs allow (SAD decision D-55): each value that two or more of the others multiply
 * to, in units at one set of standard conditions; of the most factors first, then as they are listed.
 * The values are compared in the right's units, so those decide.
 */
export function splitsOf(
  right: TableSchema,
  values: readonly ColumnPair[],
  units: readonly UnitInfo[],
): DifferenceSplit[] {
  const columns = numberChoices(right);
  const read = values.map((v) => {
    const code = columns.find((c) => c.name === v.right)?.unit.value;
    return units.find((u) => u.code === code);
  });
  const allowed = ({ of, by }: DifferenceSplit): boolean => {
    const [whole, ...factors] = [of, ...by].flatMap((i) => read[i] ?? []);
    if (whole === undefined || factors.length < by.length) return false;
    const conditions = [whole, ...factors].flatMap((u) => u.convention ?? []);
    return (
      new Set(conditions).size <= 1 &&
      isProduct(
        whole.quantity,
        factors.map((u) => u.quantity),
      )
    );
  };
  const places = values.map((_, i) => i);
  const found: DifferenceSplit[] = [];
  for (let n = MAX_SPLIT_FACTORS; n >= 2; n -= 1) {
    for (const of of places) {
      const others = places.filter((i) => i !== of);
      found.push(...take(others, n).flatMap((by) => (allowed({ of, by }) ? [{ of, by }] : [])));
    }
  }
  return found;
}

/** What a choice of a split is kept by while the pairs change around it: the names of its columns. */
export function splitName(values: readonly ColumnPair[], s: DifferenceSplit): string {
  return JSON.stringify([s.of, ...s.by].map((i) => [values[i]?.left, values[i]?.right]));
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
 * The two sides the view opens with: a dataset against another when there is one, and otherwise its
 * working data against its output. Cell by cell, as two versions of one file are compared.
 */
export function initialChoices(datasets: readonly DatasetSummary[], first: DatasetId | null): CompareChoices {
  const side = (id: DatasetId | null): SideForm => ({
    datasetId: id,
    stage: firstStage(datasets.find((d) => d.id === id)),
    from: '',
    to: '',
  });
  const left = side(first);
  const other = datasets.find((d) => d.id !== first)?.id;
  const right: SideForm =
    other === undefined ? { ...left, stage: left.stage === 'output' ? 'working' : 'output' } : side(other);
  return { left, right, what: 'columns', keys: null, values: null, totals: false, split: null };
}

/**
 * Where the form starts for two sides. Cell by cell it has no key, as two versions of one file match
 * by position; for values it suggests one, unless the two sides are the same rows of one dataset. Two
 * parties' figures of LNG cargoes start with the energy and all it is worked out from.
 */
export function initialCompare(
  what: CompareForm['what'],
  left: TableSchema,
  right: TableSchema,
  sameRows: boolean,
): Pick<CompareForm, 'keys' | 'values'> {
  if (what === 'columns') return { keys: [], values: [] };
  const cargoes = sameRows ? [] : cargoValues(left, right);
  const value = nextValue(left, right, []);
  return {
    keys: sameRows ? [] : suggestedKeys(left, right, cargoes.length > 0),
    values: cargoes.length > 0 ? cargoes : value === null ? [] : [value],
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
          ...(form.split === null || form.totals ? {} : { split: { of: form.split.of, by: [...form.split.by] } }),
        }
      : {}),
  };
}
