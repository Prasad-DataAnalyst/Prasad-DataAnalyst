/**
 * Boil-off (SAD decision D-56): columns of how much LNG was lost between one reading of the tanks
 * and the next, or over the passage in each row: the quantity before less the quantity after, more
 * what was put in and less what was taken out meanwhile, as time charters define it. From it come
 * the boil-off per day, its share of a base per day, and how far it is above or below what was
 * guaranteed, in proportion to the time that counts. A working step, as a calculation is, that
 * reads across rows as a reading of local times does. The native engine (boil_off.rs) follows the
 * same rules in the same order, with the same messages.
 *
 * Readings are taken in the order of their times, and by row where two have the same, each series
 * (the rows with the same values in the series columns) by itself. A row without a usable quantity
 * is no reading; what was put in and taken out in it, and the times it states, count at the next
 * one. Nothing is filled in for a cell that is empty or cannot be: the interval it belongs to lacks
 * the values that need it, and so do the totals of its series from there on. An empty cell of what
 * was put in or taken out, or of the time that does not count, is none.
 */
import {
  BOIL_OFF_OUTPUTS,
  boilOffCalculates,
  boilOffOutputUnit,
  canonicalCell,
  canonicalJson,
  canonicalNumber,
  chainTexts,
  tx,
  typeWord,
  userDetection,
  type AuditSeq,
  type BoilOffClock,
  type BoilOffGap,
  type BoilOffGapReason,
  type BoilOffOutput,
  type BoilOffSummary,
  type BoilOffUnit,
  type ColumnId,
  type ColumnRole,
  type ColumnSchema,
  type LogicalType,
  type Msg,
  type QuantityKind,
  type RowId,
  type StepId,
  type StepInput,
  type TableSchema,
} from '@tw/model';
import type { DerivedColumn, View } from '@tw/table';
import { allUnits, applyConversion, conversionMethod, getUnit, quantityText } from '@tw/units';
import { NumberColumns, holdsText, unitOf, use, type Source } from './columns';
import { checkAdded, findColumn, invalid, isObject, written } from './gas';
import { timeMs } from './resample';

export type BoilOffStep = Extract<StepInput, { kind: 'boil_off' }>;

const MS_PER_DAY = 86_400_000;
/** What two times may be apart as doubles add them, in days: a time not counted past it is too long. */
const TIME_ROUNDING = 1e-9;
/** What an amount may be out by as doubles add it, in m³ or t: a rise or an excess is more than this. */
const AMOUNT_ROUNDING = 1e-6;

/** What the step needs: its columns, each with what takes its values to the unit they are calculated in. */
export interface BoilOffPlan {
  unit: BoilOffUnit;
  clock: BoilOffClock;
  /** Every column it reads, that of the first quantity first. */
  reads: ColumnSchema[];
  rows:
    | { quantity: Source; time: ColumnSchema; by: ColumnSchema[] }
    | { before: Source; after: Source; start: ColumnSchema | null; end: ColumnSchema | null };
  duration: Source | null;
  added: Source | null;
  removed: Source | null;
  base: number | Source | 'first' | null;
  /** What is guaranteed per day: a share of the base in %, or an amount. */
  limit: { share: boolean; from: number | Source } | null;
  uncounted: Source | null;
}

/** The column ID of a boil-off step's column: the column of the first quantity, and its name. */
export function boilOffColumnId(first: ColumnId, name: string): ColumnId {
  return `${first}~${`boil_${name}`.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

/** The columns a step reads, in the order it reads them: that of the first quantity first. */
export function boilOffColumns(s: BoilOffStep): ColumnId[] {
  const { readings: r, base, guarantee } = s;
  return [
    ...('quantity' in r ? [r.quantity, r.time, ...r.by] : [r.before, r.after, r.start, r.end]),
    s.duration,
    s.added,
    s.removed,
    base !== undefined && 'column' in base ? base.column : undefined,
    guarantee !== undefined && 'column' in guarantee.limit ? guarantee.limit.column : undefined,
    guarantee?.uncounted,
  ].filter((c) => c !== undefined);
}

/** The step with each of its columns taken to another. */
export function mapBoilOffColumns(s: BoilOffStep, f: (c: ColumnId) => ColumnId): BoilOffStep {
  const { readings: r, base, guarantee } = s;
  return {
    ...s,
    readings:
      'quantity' in r
        ? { quantity: f(r.quantity), time: f(r.time), by: r.by.map(f) }
        : {
            before: f(r.before),
            after: f(r.after),
            ...(r.start === undefined ? {} : { start: f(r.start) }),
            ...(r.end === undefined ? {} : { end: f(r.end) }),
          },
    ...(s.duration === undefined ? {} : { duration: f(s.duration) }),
    ...(s.added === undefined ? {} : { added: f(s.added) }),
    ...(s.removed === undefined ? {} : { removed: f(s.removed) }),
    ...(base !== undefined && 'column' in base ? { base: { column: f(base.column) } } : {}),
    ...(guarantee === undefined
      ? {}
      : {
          guarantee: {
            limit: 'column' in guarantee.limit ? { column: f(guarantee.limit.column) } : guarantee.limit,
            ...(guarantee.uncounted === undefined ? {} : { uncounted: f(guarantee.uncounted) }),
          },
        }),
  };
}

/** What each column of numbers is read for, as a message names it. */
const READ_FOR = {
  quantity: tx`the quantity in the tanks`,
  before: tx`the quantity before`,
  after: tx`the quantity after`,
  duration: tx`the time it took`,
  added: tx`what was put in`,
  removed: tx`what was taken out`,
  base: tx`what the rate is a share of`,
  limit: tx`the guaranteed boil-off`,
  uncounted: tx`the time that does not count`,
} as const;

const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isColumn = (x: unknown) => x === undefined || typeof x === 'string';

/** Refuses a guarantee of the wrong shape, or one that is a share of nothing. */
function requireGuarantee(guarantee: unknown, base: unknown): void {
  const limit = isObject(guarantee) ? guarantee['limit'] : undefined;
  const kinds = isObject(limit) ? ['share', 'amount', 'column'].filter((k) => k in limit) : [];
  if (!isObject(limit) || kinds.length !== 1 || (kinds[0] === 'column' && typeof limit['column'] !== 'string')) {
    throw invalid(
      tx`The step does not say what boil-off is guaranteed.`,
      tx`Give a share per day, an amount per day or a column of either.`,
    );
  }
  if (!isColumn((guarantee as { uncounted?: unknown }).uncounted)) {
    throw invalid(
      tx`The step does not say which column holds ${READ_FOR.uncounted}.`,
      tx`Choose a column, or leave it out.`,
    );
  }
  if (kinds[0] === 'column') return;
  const typed = limit[kinds[0] as string];
  if (!isNumber(typed) || typed < 0) {
    throw invalid(
      tx`The guaranteed boil-off is given as ${written(typed)}, which is not a number of zero or more.`,
      tx`Type the share or the amount per day that the contract names.`,
    );
  }
  if (kinds[0] === 'share' && base === undefined) throw shareOfNothing();
}

const shareOfNothing = () =>
  invalid(
    tx`The guaranteed boil-off is a share per day, and the step does not say of what.`,
    tx`Say what the boil-off rate is a share of.`,
  );

/** Checks that the settings have the shape of a boil-off step's; a step may come from anywhere. */
function requireSettings(s: BoilOffStep): void {
  const r = s.readings as unknown;
  const passages = holdsText(r, ['before', 'after'], ['quantity', 'time', 'by']);
  if (!passages && !holdsText(r, ['quantity', 'time'], ['before', 'after', 'start', 'end'])) {
    throw invalid(
      tx`The step does not say which columns hold the readings.`,
      tx`Choose the columns of the quantity in the tanks and its time, or those of the quantities before and after each passage.`,
    );
  }
  if (!passages) {
    const { by } = r as { by?: unknown };
    if (!Array.isArray(by) || by.some((b) => typeof b !== 'string')) {
      throw invalid(
        tx`The series columns are not a list of column IDs.`,
        tx`Give the columns that tell series apart, or none.`,
      );
    }
  }
  for (const name of ['duration', 'added', 'removed'] as const) {
    if (isColumn(s[name])) continue;
    throw invalid(
      tx`The step does not say which column holds ${READ_FOR[name]}.`,
      tx`Choose a column, or leave it out.`,
    );
  }
  if (passages) {
    const given = ['start', 'end'].filter((k) => k in (r as object));
    if (s.duration !== undefined && given.length > 0) {
      throw invalid(
        tx`The step takes the time of each passage both from a column that states it and from its start and end.`,
        tx`Leave one of the two out.`,
      );
    }
    if (s.duration === undefined && !holdsText(r, ['start', 'end'])) {
      throw invalid(
        tx`The step does not say how long each passage took.`,
        tx`Choose the columns of its start and its end, or the one that states the time it took.`,
      );
    }
  }
  const base = s.base as unknown;
  if (base !== undefined) {
    const kinds = isObject(base) ? ['value', 'column', 'reading'].filter((k) => k in base) : [];
    if (
      !isObject(base) ||
      kinds.length !== 1 ||
      ('column' in base && typeof base['column'] !== 'string') ||
      ('reading' in base && base['reading'] !== 'first')
    ) {
      throw invalid(
        tx`The step does not say what the boil-off rate is a share of.`,
        tx`Give an amount, its column or the first reading, or leave it out.`,
      );
    }
    if ('value' in base && !(isNumber(base['value']) && base['value'] > 0)) {
      throw invalid(
        tx`The amount the rate is a share of is given as ${written(base['value'])}, which is not a number above zero.`,
        tx`Type the capacity of the tanks, or the amount that the contract names.`,
      );
    }
  }
  if (s.guarantee !== undefined) requireGuarantee(s.guarantee, base);
}

/** The columns of a boil-off step, each checked against what it is read for. */
class Columns extends NumberColumns {
  /** The first quantity, whose unit says whether the step works with volumes or with masses. */
  quantity(id: ColumnId, what: Msg): { source: Source; unit: BoilOffUnit } {
    const column = this.number(id, what);
    const from = unitOf(column, what, 'm3');
    const kind = getUnit(from)?.quantity;
    if (kind !== 'volume' && kind !== 'mass') {
      throw invalid(
        tx`${column.name} is in ${from}, which is neither a unit of volume nor one of mass.`,
        tx`Choose a column of volumes, such as in m3, or of masses, such as in t, or correct its unit first.`,
      );
    }
    const unit = kind === 'volume' ? 'm3' : 't';
    return { source: { column, method: conversionMethod(from, unit) }, unit };
  }

  /** The guaranteed boil-off per day: a share of the base, or an amount of the kind the step works with. */
  limit(id: ColumnId, unit: BoilOffUnit): { share: boolean; from: Source } {
    const what = READ_FOR.limit;
    const column = this.number(id, what);
    const from = unitOf(column, what, `%/d`);
    const rate: QuantityKind = unit === 'm3' ? 'volume_rate' : 'mass_rate';
    const kind = getUnit(from)?.quantity;
    if (kind === 'fraction_rate') return { share: true, from: { column, method: conversionMethod(from, '%/d') } };
    if (kind === rate) return { share: false, from: { column, method: conversionMethod(from, `${unit}/d`) } };
    const units = allUnits().filter((u) => u.quantity === 'fraction_rate' || u.quantity === rate);
    throw invalid(
      tx`${column.name} is in ${from}, which is neither a share per day nor a unit of ${quantityText(rate)}.`,
      tx`Choose a column in ${units.map((u) => u.code).join(', ')}, or correct its unit first.`,
    );
  }

  time(id: ColumnId, what: Msg): ColumnSchema {
    const c = findColumn(this.schema, id);
    if (c.type.value !== 'date' && c.type.value !== 'datetime') {
      throw invalid(
        tx`${c.name} holds ${typeWord(c.type.value)} values, and ${what} is a date or a date and time.`,
        tx`Choose a date or date-time column, or change the column type first.`,
      );
    }
    this.claim(c, what);
    return c;
  }

  series(ids: readonly ColumnId[]): ColumnSchema[] {
    const by: ColumnSchema[] = [];
    for (const id of ids) {
      const c = findColumn(this.schema, id);
      if (by.some((b) => b.id === c.id)) {
        throw invalid(tx`${c.name} is named twice as a series column.`, tx`Name each series column once.`);
      }
      this.claim(c, tx`telling series apart`);
      by.push(c);
    }
    return by;
  }
}

/** What the time between two cells of a column is counted from. */
function clockOf(c: ColumnSchema): BoilOffClock {
  if (c.type.value === 'date') return 'dates';
  return (c.timezone?.value ?? 'naive-assumed-utc') === 'naive-assumed-utc' ? 'local' : 'instants';
}

/** Refuses a start and an end that no time can be counted between. */
function requireSameClock(start: ColumnSchema, end: ColumnSchema): void {
  const [a, b] = [clockOf(start), clockOf(end)];
  if (a === b) return;
  if (a === 'dates' || b === 'dates') {
    throw invalid(
      tx`${start.name} holds ${typeWord(start.type.value)} values and ${end.name} holds ${typeWord(end.type.value)} values, so the time between them cannot be counted.`,
      tx`Choose two columns of dates, or two of dates and times.`,
    );
  }
  const [zoned, local] = a === 'instants' ? [start, end] : [end, start];
  throw invalid(
    tx`The times in ${zoned.name} are instants and those in ${local.name} name no time zone, so the time between them cannot be counted.`,
    tx`Read the times in ${local.name} as local times first, or choose the column that states the time each passage took.`,
  );
}

/** Checks a boil-off step against the working view so far (validateStep). */
export function boilOffPlanFor(s: BoilOffStep, schema: TableSchema): BoilOffPlan {
  requireSettings(s);
  const columns = new Columns(schema);
  const { readings } = s;
  const [first, what] =
    'quantity' in readings ? [readings.quantity, READ_FOR.quantity] : [readings.before, READ_FOR.before];
  const { source: quantity, unit } = columns.quantity(first, what);
  const kind: QuantityKind = unit === 'm3' ? 'volume' : 'mass';
  const amount = (id: ColumnId, name: 'after' | 'added' | 'removed' | 'base') =>
    columns.source(id, use(READ_FOR[name], kind, unit, unit));
  const time = (id: ColumnId | undefined, name: 'duration' | 'uncounted') =>
    id === undefined ? null : columns.source(id, use(READ_FOR[name], 'time', 'd', 'h'));

  let rows: BoilOffPlan['rows'];
  let clock: BoilOffClock = 'stated';
  if ('quantity' in readings) {
    const at = columns.time(readings.time, tx`the time of the reading`);
    rows = { quantity, time: at, by: columns.series(readings.by) };
    if (s.duration === undefined) clock = clockOf(at);
  } else {
    const after = amount(readings.after, 'after');
    const start = readings.start === undefined ? null : columns.time(readings.start, tx`the start of the passage`);
    const end = readings.end === undefined ? null : columns.time(readings.end, tx`the end of the passage`);
    if (start !== null && end !== null) {
      requireSameClock(start, end);
      clock = clockOf(start);
    }
    rows = { before: quantity, after, start, end };
  }
  const duration = time(s.duration, 'duration');
  const added = s.added === undefined ? null : amount(s.added, 'added');
  const removed = s.removed === undefined ? null : amount(s.removed, 'removed');
  let base: BoilOffPlan['base'] = null;
  if (s.base !== undefined) {
    base = 'value' in s.base ? s.base.value : 'column' in s.base ? amount(s.base.column, 'base') : 'first';
  }
  let limit: BoilOffPlan['limit'] = null;
  if (s.guarantee !== undefined) {
    const { limit: given } = s.guarantee;
    if ('column' in given) limit = columns.limit(given.column, unit);
    else limit = 'share' in given ? { share: true, from: given.share } : { share: false, from: given.amount };
    if (limit.share && base === null) throw shareOfNothing();
  }
  const uncounted = time(s.guarantee?.uncounted, 'uncounted');
  checkOutputs(s, schema, quantity.column.id);
  const reads = boilOffColumns(s).map((id) => findColumn(schema, id));
  return { unit, clock, reads, rows, duration, added, removed, base, limit, uncounted };
}

/** Checks the columns a step adds: what they hold, their names and IDs. */
function checkOutputs(s: BoilOffStep, schema: TableSchema, first: ColumnId): void {
  const listed = s.columns as unknown;
  if (!Array.isArray(listed) || !listed.every((c) => holdsText(c, ['output', 'name']))) {
    throw invalid(
      tx`The new columns are not a list of values and names.`,
      tx`Choose the values to calculate, and name the column of each.`,
    );
  }
  if (s.columns.length === 0) {
    throw invalid(tx`The step calculates no value.`, tx`Choose at least one value.`);
  }
  checkAdded(
    s.columns.map(({ output, name }) => ({ holds: output, name })),
    (output) => {
      if (!BOIL_OFF_OUTPUTS.includes(output)) {
        throw invalid(tx`A boil-off step does not calculate ${output}.`, tx`Choose a listed value.`);
      }
      if (!boilOffCalculates(output, s)) {
        throw invalid(
          tx`With these settings the step does not calculate ${output}: it needs a setting that is not given.`,
          tx`Leave it out, or give the settings it needs.`,
        );
      }
    },
    schema,
    (name) => boilOffColumnId(first, name),
  );
}

/** What keeps a row from a value it should have: the reason, and the cell at fault. */
interface Gap {
  reason: BoilOffGapReason;
  cell: BoilOffGap['first'];
}
/** An amount in the unit it is calculated in, or what keeps it from being known. */
type Amount = number | Gap;

const gapOf = (x: Amount | null): Gap | null => (typeof x === 'number' ? null : x);
const missing = (row: RowId, { name: column }: ColumnSchema): Gap => ({ reason: 'missing', cell: { row, column } });
const impossible = (row: RowId, { name: column }: ColumnSchema, value: number): Gap => ({
  reason: 'impossible',
  cell: { row, column, value },
});
/** A value a row can have: a finite number, and never minus zero. */
const finite = (x: number): number | null => (Number.isFinite(x) ? x + 0 : null);
/** An amount where it is known; a sum past the largest number is not. */
const known = (x: Amount): number | null => (typeof x === 'number' ? finite(x) : null);
const notNegative = (x: number) => x >= 0;
const positive = (x: number) => x > 0;

/** Amounts added up row by row; one that is not known keeps the sum from being known. */
class Sum {
  private sum = 0;
  private gap: Gap | null = null;

  add(x: Amount): void {
    if (typeof x === 'number') this.sum += x;
    else this.gap ??= x;
  }

  take(x: Amount): void {
    this.add(typeof x === 'number' ? -x : x);
  }

  get amount(): Amount {
    return this.gap ?? this.sum;
  }
}

/** What happened since the reading before, over the rows read since. */
class Meanwhile {
  readonly moved = new Sum();
  readonly stated = new Sum();
  readonly uncounted = new Sum();
}

/** The values of the time from one reading to the next, or of a passage. */
interface Interval {
  boil_off: number | null;
  days: number | null;
  per_day: number | null;
  rate: number | null;
  guaranteed: number | null;
  excess: number | null;
}
const INTERVAL = ['boil_off', 'days', 'per_day', 'rate', 'guaranteed', 'excess'] as const;

/** What reading the rows gives: the values asked for, by row (NaN for none), and what was found. */
export interface BoilOffReading {
  values: ReadonlyMap<BoilOffOutput, Float64Array>;
  /** The readings that have one before them, or the passages. */
  intervals: number;
  summary: BoilOffSummary;
}

/** Reads the rows of a view, the working view before the step. */
class Reader {
  private readonly values = new Map<BoilOffOutput, Float64Array>();
  /** With a column that states the time: the time between a reading and the one before, by row. */
  private readonly between: Float64Array | null;
  private readonly gaps = new Map<BoilOffGapReason, { rows: number; at: RowId; first: Gap }>();
  private intervals = 0;
  private calculated = 0;
  private firsts = 0;
  private noTotals = 0;

  constructor(
    private readonly view: View,
    private readonly plan: BoilOffPlan,
    asked: readonly BoilOffOutput[],
  ) {
    for (const output of new Set([...INTERVAL, ...asked])) this.values.set(output, this.column());
    this.between = 'quantity' in plan.rows && plan.duration !== null ? this.column() : null;
  }

  private column(): Float64Array {
    return new Float64Array(this.view.dataset.rowCount).fill(Number.NaN);
  }

  private set(output: BoilOffOutput, r: RowId, x: number | null): void {
    const column = this.values.get(output);
    if (column !== undefined && x !== null) column[r] = x;
  }

  private lacks(r: RowId, gap: Gap): void {
    const found = this.gaps.get(gap.reason);
    if (found === undefined) this.gaps.set(gap.reason, { rows: 1, at: r, first: gap });
    else {
      found.rows++;
      if (r < found.at) Object.assign(found, { at: r, first: gap });
    }
  }

  /** A cell where `holds` allows its value; an empty one is `empty`, or else not known. */
  private cell({ column, method }: Source, r: RowId, holds: (x: number) => boolean, empty?: number): Amount {
    const raw = this.view.value(r, column.id);
    if (typeof raw !== 'number') return empty ?? missing(r, column);
    const x = applyConversion(method, raw);
    return Number.isFinite(x) && holds(x) ? x : impossible(r, column, raw);
  }

  private time(c: ColumnSchema, r: RowId): Amount {
    return timeMs(this.view.value(r, c.id)) ?? missing(r, c);
  }

  /** Adds what a row says happened since the row before it. */
  private happened(since: Meanwhile, r: RowId): void {
    const { added, removed, duration, uncounted } = this.plan;
    if (added !== null) since.moved.add(this.cell(added, r, notNegative, 0));
    if (removed !== null) since.moved.take(this.cell(removed, r, notNegative, 0));
    if (duration !== null) since.stated.add(this.cell(duration, r, notNegative));
    if (uncounted !== null) since.uncounted.add(this.cell(uncounted, r, notNegative, 0));
  }

  /** What the rate of an interval that ends in row `r` is a share of; `first` is the first reading. */
  private base(r: RowId, first: { row: RowId; quantity: Amount }, quantity: ColumnSchema): Amount | null {
    const { base } = this.plan;
    if (base === null || typeof base === 'number') return base;
    if (base !== 'first') return this.cell(base, r, positive);
    return first.quantity === 0 ? impossible(first.row, quantity, 0) : first.quantity;
  }

  /** What is guaranteed per day in an interval that ends in row `r`. */
  private allowed(r: RowId, base: Amount | null): Amount | null {
    const { limit } = this.plan;
    if (limit === null) return null;
    const x = typeof limit.from === 'number' ? limit.from : this.cell(limit.from, r, notNegative);
    if (!limit.share || typeof x !== 'number') return x;
    return typeof base === 'number' ? (base * x) / 100 : base;
  }

  /** The time of an interval that does not count, too long when it is longer than the interval. */
  private counted(r: RowId, days: number, uncounted: number): Amount {
    const counted = days - uncounted;
    if (counted >= 0) return counted;
    if (counted > -TIME_ROUNDING) return 0;
    const { name } = (this.plan.uncounted as Source).column;
    return { reason: 'uncounted', cell: { row: r, column: name, value: Math.min(uncounted, Number.MAX_VALUE) } };
  }

  /** The values of an interval that ends in row `r`, and the first thing that keeps it from having them all. */
  private interval(
    r: RowId,
    lost: Amount,
    days: Amount,
    base: Amount | null,
    uncounted: Amount,
    quantity: ColumnSchema,
  ): Interval {
    const allowed = this.allowed(r, base);
    let gap = gapOf(lost) ?? gapOf(days) ?? gapOf(base) ?? gapOf(allowed) ?? gapOf(uncounted);
    const boilOff = typeof lost === 'number' ? finite(lost) : null;
    const time = known(days);
    const perDay = boilOff === null || time === null || time === 0 ? null : finite(boilOff / time);
    const rate = perDay === null || typeof base !== 'number' ? null : finite((perDay * 100) / base);
    let [guaranteed, excess]: [number | null, number | null] = [null, null];
    if (typeof allowed === 'number' && time !== null && typeof uncounted === 'number') {
      const counted = this.counted(r, time, uncounted);
      gap ??= gapOf(counted);
      if (typeof counted === 'number') {
        guaranteed = finite(allowed * counted);
        // All of it counts, or the excess over the whole time in proportion to the time that counts.
        if (boilOff !== null) {
          excess = finite(
            uncounted === 0 || time === 0 ? boilOff - allowed * time : ((boilOff - allowed * time) * counted) / time,
          );
        }
      }
    }
    if (time === 0) gap ??= { reason: 'no_time', cell: { row: r } };
    const made: Interval = { boil_off: boilOff, days: time, per_day: perDay, rate, guaranteed, excess };
    const asked = [
      boilOff,
      perDay,
      ...(base === null ? [] : [rate]),
      ...(allowed === null ? [] : [guaranteed, excess]),
    ];
    if (gap === null && asked.includes(null)) {
      // Past the largest number, when nothing else is wrong.
      const raw = this.view.value(r, quantity.id);
      gap = impossible(r, quantity, typeof raw === 'number' ? raw : 0);
    }
    this.intervals++;
    if (gap === null) this.calculated++;
    else this.lacks(r, gap);
    for (const output of INTERVAL) this.set(output, r, made[output]);
    return made;
  }

  /** Reads one series, whose rows are in the order of their times. */
  private readSeries(rows: readonly { row: RowId; ms: number }[], quantity: Source): void {
    const { plan } = this;
    let first: { row: RowId; ms: number; quantity: number } | null = null;
    let before = { row: 0, ms: 0, quantity: 0 };
    let since = new Meanwhile();
    const total = { moved: new Sum(), stated: new Sum(), guaranteed: 0 as number | null, excess: 0 as number | null };
    for (const { row: r, ms } of rows) {
      this.happened(since, r);
      const q = this.cell(quantity, r, notNegative);
      if (typeof q !== 'number') {
        this.lacks(r, q);
        continue;
      }
      const reading = { row: r, ms, quantity: q };
      if (first === null) {
        first = reading;
        this.firsts++;
      } else {
        const { moved, stated, uncounted } = since;
        const between = (ms - before.ms) / MS_PER_DAY;
        if (this.between !== null) this.between[r] = between;
        const lost = typeof moved.amount === 'number' ? before.quantity - q + moved.amount : moved.amount;
        const base = this.base(r, first, quantity.column);
        const made = this.interval(
          r,
          lost,
          plan.duration === null ? between : stated.amount,
          base,
          uncounted.amount,
          quantity.column,
        );
        total.moved.add(moved.amount);
        total.stated.add(stated.amount);
        this.totals(r, first, reading, base, total, made);
      }
      before = reading;
      since = new Meanwhile();
    }
    if (first !== null) this.set('last_reading', before.row, 1);
  }

  /** The values of a reading since the first one of its series. */
  private totals(
    r: RowId,
    first: { ms: number; quantity: number },
    { ms, quantity }: { ms: number; quantity: number },
    base: Amount | null,
    total: { moved: Sum; stated: Sum; guaranteed: number | null; excess: number | null },
    made: Interval,
  ): void {
    const moved = known(total.moved.amount);
    const lost = moved === null ? null : finite(first.quantity - quantity + moved);
    const days = this.plan.duration === null ? (ms - first.ms) / MS_PER_DAY : known(total.stated.amount);
    const perDay = lost === null || days === null || days === 0 ? null : finite(lost / days);
    const add = (sum: number | null, x: number | null) => (sum === null || x === null ? null : finite(sum + x));
    total.guaranteed = add(total.guaranteed, made.guaranteed);
    total.excess = add(total.excess, made.excess);
    this.set('total_boil_off', r, lost);
    this.set('total_days', r, days);
    this.set('mean_per_day', r, perDay);
    this.set('mean_rate', r, perDay === null || typeof base !== 'number' ? null : finite((perDay * 100) / base));
    this.set('total_guaranteed', r, total.guaranteed);
    this.set('total_excess', r, total.excess);
    const against = this.plan.limit !== null && (total.guaranteed === null || total.excess === null);
    if (lost === null || days === null || against) this.noTotals++;
  }

  private readReadings({ quantity, time, by }: Extract<BoilOffPlan['rows'], { quantity: unknown }>): void {
    const series = new Map<string, { row: RowId; ms: number }[]>();
    for (const r of this.view.rows()) {
      const ms = this.time(time, r);
      if (typeof ms !== 'number') {
        this.lacks(r, ms);
        continue;
      }
      const key = canonicalJson(by.map((c) => canonicalCell(this.view.value(r, c.id))));
      const rows = series.get(key);
      if (rows === undefined) series.set(key, [{ row: r, ms }]);
      else rows.push({ row: r, ms });
    }
    for (const rows of series.values()) {
      rows.sort((a, b) => a.ms - b.ms || a.row - b.row);
      this.readSeries(rows, quantity);
    }
  }

  private readPassages({ before, after, start, end }: Extract<BoilOffPlan['rows'], { before: unknown }>): void {
    for (const r of this.view.rows()) {
      const since = new Meanwhile();
      this.happened(since, r);
      const [from, to] = [this.cell(before, r, notNegative), this.cell(after, r, notNegative)];
      const moved = since.moved.amount;
      let lost: Amount;
      if (typeof from !== 'number') lost = from;
      else if (typeof to !== 'number') lost = to;
      else lost = typeof moved === 'number' ? from - to + moved : moved;
      let days = since.stated.amount;
      if (start !== null && end !== null) {
        const [began, ended] = [this.time(start, r), this.time(end, r)];
        if (typeof began !== 'number') days = began;
        else if (typeof ended !== 'number') days = ended;
        else days = ended < began ? { reason: 'backwards', cell: { row: r } } : (ended - began) / MS_PER_DAY;
      }
      const base = this.base(r, { row: r, quantity: from }, before.column);
      this.interval(r, lost, days, base, since.uncounted.amount, before.column);
    }
  }

  read(): BoilOffReading {
    const { rows } = this.plan;
    if ('quantity' in rows) this.readReadings(rows);
    else this.readPassages(rows);
    return { values: this.values, intervals: this.intervals, summary: this.summary() };
  }

  /** What the values add up to, in the order of the rows. */
  private summary(): BoilOffSummary {
    const { plan, view, between } = this;
    const [lost, days, perDay, rate, guaranteed, excess] = INTERVAL.map((o) => this.values.get(o) as Float64Array) as [
      Float64Array,
      Float64Array,
      Float64Array,
      Float64Array,
      Float64Array,
      Float64Array,
    ];
    const total = { rows: 0, boilOff: 0, days: 0 };
    const against = { rows: 0, above: 0, guaranteed: 0, excess: 0 };
    let most: { row: RowId; excess: number } | null = null;
    let rises: BoilOffSummary['rises'] = null;
    let highest: BoilOffSummary['highest'] = null;
    let statedTime: BoilOffSummary['statedTime'] = null;
    let furthest = 0;
    for (const r of view.rows()) {
      const [gone, time] = [lost[r] as number, days[r] as number];
      if (!Number.isNaN(gone) && !Number.isNaN(time)) {
        total.rows++;
        total.boilOff += gone;
        total.days += time;
      }
      if (gone < -AMOUNT_ROUNDING) {
        if (rises === null) rises = { rows: 1, first: { row: r, boilOff: gone } };
        else rises.rows++;
      }
      const daily = perDay[r] as number;
      if (!Number.isNaN(daily) && (highest === null || daily > highest.perDay)) {
        const share = rate[r] as number;
        highest = { row: r, perDay: daily, rate: Number.isNaN(share) ? null : share };
      }
      const over = excess[r] as number;
      if (!Number.isNaN(over)) {
        against.rows++;
        against.guaranteed += guaranteed[r] as number;
        against.excess += over;
        if (over > AMOUNT_ROUNDING) {
          against.above++;
          if (most === null || over > most.excess) most = { row: r, excess: over };
        }
      }
      if (between !== null) {
        const apart = Math.abs(time - (between[r] as number));
        if (apart > furthest) {
          furthest = apart;
          statedTime = { row: r, stated: time, between: between[r] as number };
        }
      }
    }
    return {
      unit: plan.unit,
      clock: plan.clock,
      rows: view.rowCount,
      calculated: this.calculated,
      series: 'quantity' in plan.rows ? this.firsts : null,
      total: total.rows === 0 ? null : { boilOff: finite(total.boilOff), days: finite(total.days) },
      gaps: REASONS.flatMap((reason) => {
        const gap = this.gaps.get(reason);
        return gap === undefined ? [] : [{ reason, rows: gap.rows, first: gap.first.cell }];
      }),
      noTotals: this.noTotals,
      rises,
      highest,
      statedTime,
      guarantee:
        plan.limit === null
          ? null
          : {
              rows: against.rows,
              above: against.above,
              guaranteed: against.rows === 0 ? null : finite(against.guaranteed),
              excess: against.rows === 0 ? null : finite(against.excess),
              most,
            },
    };
  }
}

/** The reasons in the order a summary lists them. */
const REASONS: readonly BoilOffGapReason[] = ['missing', 'impossible', 'backwards', 'uncounted', 'no_time'];

/** Reads the rows of `view`, the working view before the step, as the columns it makes will. */
export function readBoilOff(view: View, s: BoilOffStep, plan: BoilOffPlan): BoilOffReading {
  return new Reader(
    view,
    plan,
    s.columns.map((c) => c.output),
  ).read();
}

/** A time as a message writes it: in days, to four decimals. */
const daysText = (days: number) => canonicalNumber(Math.round(days * 10_000) / 10_000);

/** Refuses a step that would give no row all its values: its columns are not what it takes them for. */
export function requireBoilOff({ intervals, summary: b }: BoilOffReading): void {
  if (b.rows === 0 || b.calculated > 0) return;
  // The reason of the most rows; of several as frequent, the first.
  const gap = b.gaps.length === 0 ? null : b.gaps.reduce((x, y) => (y.rows > x.rows ? y : x));
  if (gap === null || (intervals === 0 && (b.series ?? 0) > gap.rows)) {
    throw invalid(
      tx`No reading has one before it to be compared with: every series has only one.`,
      tx`Tell series apart only by columns whose values stay the same from one reading to the next, such as the voyage.`,
    );
  }
  const { row, column = '', value = 0 } = gap.first;
  const n = row + 1;
  switch (gap.reason) {
    case 'missing':
      throw invalid(
        tx`No row has all the values the step calculates: row ${n} has no value in ${column}.`,
        tx`Check that each value is read from the column that holds it.`,
      );
    case 'impossible':
      throw invalid(
        tx`No row has all the values the step calculates: row ${n} has ${canonicalNumber(value)} in ${column}, which cannot be.`,
        tx`Check that each value is read from the column that holds it, and the unit of each column.`,
      );
    case 'backwards':
      throw invalid(
        tx`No row has all the values the step calculates: the passage in row ${n} ends before it starts.`,
        tx`Check which column holds the start and which the end.`,
      );
    case 'uncounted':
      throw invalid(
        tx`No row has all the values the step calculates: up to row ${n}, ${daysText(value)} days in ${column} do not count, which is longer than the time there was.`,
        tx`Check which column holds the time that does not count, and its unit.`,
      );
    case 'no_time':
      throw invalid(
        b.series === null
          ? tx`No row has all the values the step calculates: the passage in row ${n} took no time.`
          : tx`No row has all the values the step calculates: no time passed between the reading in row ${n} and the one before it.`,
        tx`Check which column holds which time.`,
      );
  }
}

/**
 * The columns a step adds, in its order. Their values come from one reading of every row of
 * `before` (the working view before the step), made when a value is first asked for.
 */
export function boilOffDerived(
  step: BoilOffStep & { id: StepId; seq: AuditSeq },
  plan: BoilOffPlan,
  before: View,
): DerivedColumn[] {
  let made: Map<BoilOffOutput, Float64Array> | null = null;
  const valuesOf = (output: BoilOffOutput) => {
    if (made === null) {
      // Only the values the columns hold are kept.
      const { values } = readBoilOff(before, step, plan);
      made = new Map(step.columns.map((c) => [c.output, values.get(c.output) as Float64Array]));
    }
    return made.get(output) as Float64Array;
  };
  const first = plan.reads[0] as ColumnSchema;
  const reads = plan.reads.map((c) => c.id);
  return step.columns.map(({ output, name }) => {
    const unit = boilOffOutputUnit(output, plan.unit);
    const last = output === 'last_reading';
    const schema: ColumnSchema = {
      id: boilOffColumnId(first.id, name.trim()),
      name: name.trim(),
      sourceHeader: [],
      sourceIndex: first.sourceIndex,
      type: userDetection<LogicalType>(last ? 'boolean' : 'number', step.seq),
      role: userDetection<ColumnRole>(last ? 'text' : 'measure', step.seq),
      unit: userDetection<string | null>(unit, step.seq),
      quantity: unit === null ? null : (getUnit(unit)?.quantity ?? null),
      nullMarkers: userDetection<string[]>([], step.seq),
      derivedFrom: { column: first.id, step: step.id },
    };
    return {
      schema,
      reads,
      compute: (_get, r) => {
        const x = valuesOf(output)[r] ?? Number.NaN;
        if (last) return x === 1;
        return Number.isNaN(x) ? null : x;
      },
    };
  });
}

/** The step in plain language, with its template for the interface to translate. */
export function describeBoilOff(s: BoilOffStep, schema: TableSchema): Msg {
  const column = (id: ColumnId) => schema.columns.find((c) => c.id === id);
  const name = (id: ColumnId) => column(id)?.name ?? id;
  const names = s.columns.map((c) => c.name.trim()).join(', ');
  const { readings: r, duration, added, removed, base, guarantee } = s;
  const first = 'quantity' in r ? r.quantity : r.before;
  const unit: BoilOffUnit = getUnit(column(first)?.unit.value ?? '')?.quantity === 'mass' ? 't' : 'm3';
  const parts: Msg[] = [];
  if ('quantity' in r) {
    parts.push(
      r.by.length === 0
        ? tx`all rows as one series in time order`
        : tx`each series of ${r.by.map(name).join(', ')} in time order`,
    );
  } else if (r.start !== undefined && r.end !== undefined) {
    parts.push(tx`the time from ${name(r.start)} to ${name(r.end)}`);
  }
  if (duration !== undefined) parts.push(tx`the time as ${name(duration)} states it`);
  if (added !== undefined) parts.push(tx`plus what was put in, in ${name(added)}`);
  if (removed !== undefined) parts.push(tx`less what was taken out, in ${name(removed)}`);
  if (base !== undefined) {
    parts.push(
      'value' in base
        ? tx`the rate as a share of ${canonicalNumber(base.value)} ${unit}`
        : 'column' in base
          ? tx`the rate as a share of ${name(base.column)}`
          : 'quantity' in r
            ? tx`the rate as a share of the first reading of each series`
            : tx`the rate as a share of ${name(first)}`,
    );
  }
  if (guarantee !== undefined) {
    const { limit, uncounted } = guarantee;
    parts.push(
      'share' in limit
        ? tx`against a guaranteed ${canonicalNumber(limit.share)} % of it per day`
        : 'amount' in limit
          ? tx`against a guaranteed ${canonicalNumber(limit.amount)} ${unit} per day`
          : tx`against the guaranteed boil-off in ${name(limit.column)}`,
    );
    if (uncounted !== undefined) parts.push(tx`the time in ${name(uncounted)} not counted`);
  }
  const how = chainTexts(parts, '; ');
  return 'quantity' in r
    ? tx`Calculate ${names} from the readings of ${name(r.quantity)} at the times in ${name(r.time)}: ${how}`
    : tx`Calculate ${names} for the passage in each row, from ${name(r.before)} before it to ${name(r.after)} after it: ${how}`;
}
