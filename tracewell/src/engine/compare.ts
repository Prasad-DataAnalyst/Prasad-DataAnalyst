/**
 * Comparisons (FR-AUD-05, SAD decision D-19): two datasets, two stages of one dataset or two periods
 * side by side, column by column or, within a tolerance, by pairs of number columns (decision D-51;
 * compared-values.ts has the arithmetic), one of whose differences may be split by the others it is
 * the product of (D-55; compared-split.ts). The native engine (compare.rs) follows the same rules in
 * the same order, so both give the same answer, text included.
 */
import {
  EngineError,
  MAX_COMPARED_GROUPS,
  MAX_COMPARE_ROWS,
  MAX_DIFFERENCES,
  ROW_COUNT_COLUMN,
  canonicalCell,
  canonicalJson,
  canonicalNumber,
  isDateTimeText,
  textOf,
  tx,
  typeWord,
  type AuditEntry,
  type CellValue,
  type ColumnPair,
  type CompareRequest,
  type ComparedColumn,
  type ComparedValue,
  type Comparison,
  type ComparisonDifference,
  type ComparisonSide,
  type LogicalType,
  type Msg,
  type RowId,
} from '@tw/model';
import { addDays } from '@tw/steps';
import type { View } from '@tw/table';
import { combustionLines } from './compared-basis';
import { GroupTallies } from './compared-groups';
import { SplitOf, checkSplit, readSplit, restOf, splitRow, splitSummary, type SplitRow } from './compared-split';
import {
  SIDE_TEXT,
  TallyOf,
  agrees,
  checkPair,
  finite,
  isPartial,
  pairText,
  percentOf,
  readValues,
  readingReasons,
  readingsOf,
  together,
  toleranceText,
  type Readings,
  type SideColumn,
  type SideName,
} from './compared-values';
import { datasetOf } from './decisions';
import type { JobContext } from './jobs';
import type { DatasetState, ProjectState } from './state';
import { viewFor } from './views';

interface Side {
  name: SideName;
  ds: DatasetState;
  view: View;
  stage: 'working' | 'output';
  period: { from: string; to: string } | null;
  columns: SideColumn[];
  byName: Map<string, SideColumn>;
  /** The rows compared, in view order, within the period. */
  rows: RowId[];
}

/** The columns of each side that identify its rows together. */
interface KeyColumn {
  left: SideColumn;
  right: SideColumn;
  /** One side holds dates and the other date-times: a date is then read as its midnight UTC. */
  instants: boolean;
}

/** A column of one side as it is compared. */
interface Read {
  column: SideColumn;
  /** The cell as it is compared: as it is, or for a pair of values a number in the right's unit. */
  value(v: CellValue): CellValue;
  /** What is behind the values of a resampled side, for a pair of values. */
  readings: ((row: RowId) => Readings) | null;
}

/** Two columns compared, and their place in the answer's columns. */
interface Compared {
  at: number;
  left: Read;
  right: Read;
}

/** One row of a side as compared: a row, or for totals a group. */
interface Entry {
  row: RowId | null;
  key: CellValue[];
  /** Its value in each compared column, read when it is compared, and what is behind each. */
  values(): CellValue[];
  readings(): (Readings | null)[];
}

function invalid(message: string | Msg, fix: string | Msg): EngineError {
  return new EngineError('INVALID_INPUT', message, fix);
}

/** A cell as a refusal names it. */
export function cellText(v: CellValue): string {
  if (v === null) return 'empty';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return canonicalNumber(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if ('date' in v) return v.date;
  if ('datetime' in v) return v.datetime;
  return 'a geometry';
}

/** The instant a time cell stands for, as UTC text, or null when it is no date or date-time. */
function timeText(v: CellValue): string | null {
  if (v === null || typeof v !== 'object') return null;
  if ('date' in v) return `${v.date}T00:00:00.000Z`;
  if ('datetime' in v) return v.datetime;
  return null;
}

function readSide(state: ProjectState, name: SideName, raw: unknown): Side {
  const s = (raw ?? {}) as { datasetId?: unknown; stage?: unknown; period?: unknown };
  const ds = datasetOf(state, typeof s.datasetId === 'string' ? s.datasetId : '');
  if (s.stage !== 'working' && s.stage !== 'output') {
    throw invalid(
      tx`The ${SIDE_TEXT[name]} side's stage is not "working" or "output".`,
      tx`Ask for the 'working' or the 'output' stage.`,
    );
  }
  const view = viewFor(ds, s.stage);
  if (view.rowCount > MAX_COMPARE_ROWS) {
    throw invalid(
      tx`The ${SIDE_TEXT[name]} side has ${view.rowCount} rows; a comparison reads at most ${MAX_COMPARE_ROWS} rows a side.`,
      tx`Compare the output of a filter that keeps fewer rows.`,
    );
  }
  const columns = view.columnIds().map((id): SideColumn => {
    const c = view.columnSchema(id);
    return { id, name: c.name, type: c.type.value, unit: c.unit.value };
  });
  let period: Side['period'] = null;
  let time: string | null = null;
  if (s.period !== undefined) {
    const p = s.period as { from?: unknown; to?: unknown } | null;
    const from = p?.from;
    const to = p?.to;
    if (typeof from !== 'string' || typeof to !== 'string' || !isDateTimeText(from) || !isDateTimeText(to)) {
      throw invalid(
        tx`The ${SIDE_TEXT[name]} period is not two UTC instants (YYYY-MM-DDTHH:mm:ss.sssZ).`,
        tx`Give the period as its first instant and the instant after its end.`,
      );
    }
    if (!(from < to)) {
      throw invalid(tx`The ${SIDE_TEXT[name]} period does not end after it starts.`, tx`Give an end after the start.`);
    }
    const t = view
      .columnIds()
      .map((id) => view.columnSchema(id))
      .find((c) => c.role.value === 'time' && (c.type.value === 'date' || c.type.value === 'datetime'));
    if (t === undefined) {
      throw invalid(
        tx`${ds.dataset.schema.name} has no date or date-time column with the time role, so it has no periods.`,
        tx`Set a column's role to time, or compare without a period.`,
      );
    }
    period = { from, to };
    time = t.id;
  }
  const rows: RowId[] = [];
  for (const r of view.rows()) {
    if (time !== null && period !== null) {
      const t = timeText(view.value(r, time));
      if (t === null || t < period.from || t >= period.to) continue;
    }
    rows.push(r);
  }
  const byName = new Map<string, SideColumn>();
  for (const c of columns) if (!byName.has(c.name)) byName.set(c.name, c);
  return { name, ds, view, stage: s.stage, period, columns, byName, rows };
}

/** The key as pairs of names: a name alone stands for a column both sides have. */
function readKey(raw: unknown): ColumnPair[] {
  const pairOf = (k: unknown): ColumnPair | null => {
    if (typeof k === 'string') return { left: k, right: k };
    const { left, right } = (k ?? {}) as { left?: unknown; right?: unknown };
    return typeof left === 'string' && typeof right === 'string' ? { left, right } : null;
  };
  const key = Array.isArray(raw) ? raw.map(pairOf) : [null];
  if (!key.every((k) => k !== null)) {
    throw invalid(
      tx`The key is not a list of column names.`,
      tx`Give the key as the names of columns both sides have, as pairs of a left and a right name, or none.`,
    );
  }
  for (const side of ['left', 'right'] as const) {
    const names = key.map((k) => k[side]);
    const twice = names.find((n, i) => names.indexOf(n) !== i);
    if (twice !== undefined) {
      throw invalid(tx`The key names ${twice} more than once.`, tx`Name each key column once.`);
    }
  }
  return key;
}

/** What a key column's values are matched as: numbers, dates and times, or the type itself. */
function familyOf(type: LogicalType): string {
  return type === 'integer' ? 'number' : type === 'datetime' ? 'date' : type;
}

/** The key's columns on both sides, refused when a side has none of that name or no row could match. */
function keyColumns(key: ColumnPair[], left: Side, right: Side): KeyColumn[] {
  return key.map((k) => {
    const find = (side: Side): SideColumn => {
      const c = side.byName.get(k[side.name]);
      if (c === undefined) {
        throw invalid(
          tx`The key column ${k[side.name]} is not on the ${SIDE_TEXT[side.name]} side.`,
          tx`Choose key columns both sides have.`,
        );
      }
      return c;
    };
    const [l, r] = [find(left), find(right)];
    if (familyOf(l.type) !== familyOf(r.type)) {
      throw invalid(
        tx`The key column ${l.name} holds ${typeWord(l.type)} values on the left and ${r.name} ${typeWord(r.type)} values on the right, so no row would match.`,
        tx`Choose key columns that hold the same kind of value, or change the type of one of them.`,
      );
    }
    return { left: l, right: r, instants: l.type !== r.type && familyOf(l.type) === 'date' };
  });
}

/** A key's columns as a message names them. */
function keyText(key: readonly ColumnPair[]): string {
  return key.map((k) => (k.left === k.right ? k.left : `${k.left} = ${k.right}`)).join(', ');
}

/** The text that tells one group of key values from another. */
export function keyOf(values: CellValue[]): string {
  return canonicalJson(values.map(canonicalCell));
}

function sameCell(a: CellValue, b: CellValue): boolean {
  return canonicalCell(a) === canonicalCell(b);
}

/** A row's key values, as the other side's are matched with them. */
function keyValues(side: Side, key: KeyColumn[], r: RowId): CellValue[] {
  return key.map((k) => {
    const v = side.view.value(r, k[side.name].id);
    return k.instants && typeof v === 'object' && v !== null && 'date' in v
      ? { datetime: `${v.date}T00:00:00.000Z` }
      : v;
  });
}

/** Each row of a side as an entry: its key values, and its values read as they are compared. */
function rowEntries(side: Side, key: KeyColumn[], reads: Read[]): Entry[] {
  return side.rows.map((r) => ({
    row: r,
    key: keyValues(side, key, r),
    values: () => reads.map((c) => c.value(side.view.value(r, c.column.id))),
    readings: () => reads.map((c) => c.readings?.(r) ?? null),
  }));
}

/**
 * A side reduced to one entry per key group, in order of first appearance: the sums of its compared
 * columns, after its row count when `counted`.
 */
function totalEntries(side: Side, key: KeyColumn[], reads: Read[], counted: boolean): Entry[] {
  interface Group {
    key: CellValue[];
    count: number;
    sums: (number | null)[];
    readings: (Readings | null)[];
  }
  const groups = new Map<string, Group>();
  for (const r of side.rows) {
    const values = keyValues(side, key, r);
    const k = keyOf(values);
    let g = groups.get(k);
    if (g === undefined) {
      g = { key: values, count: 0, sums: reads.map(() => null), readings: reads.map(() => null) };
      groups.set(k, g);
    }
    g.count += 1;
    for (const [i, c] of reads.entries()) {
      const v = c.value(side.view.value(r, c.column.id));
      if (typeof v === 'number') g.sums[i] = (g.sums[i] ?? 0) + v;
      if (c.readings !== null) g.readings[i] = together(g.readings[i] ?? null, c.readings(r));
    }
  }
  return [...groups.values()].map((g) => ({
    row: null,
    key: g.key,
    values: () => [...(counted ? [g.count] : []), ...g.sums.map((s) => (s === null ? null : finite(s)))],
    readings: () => [...(counted ? [null] : []), ...g.readings],
  }));
}

/** The key to entry index of a side, refusing a key that does not identify each row. */
function indexByKey(entries: Entry[], side: SideName, key: ColumnPair[], unique: boolean): Map<string, number> {
  const index = new Map<string, number>();
  entries.forEach((e, i) => {
    const k = keyOf(e.key);
    if (index.has(k)) {
      if (!unique) return;
      const text = key.map((n, j) => `${n[side]} ${cellText(e.key[j] ?? null)}`).join(', ');
      throw invalid(
        tx`The key ${key.map((n) => n[side]).join(', ')} does not identify each row on the ${SIDE_TEXT[side]} side: ${text} is on more than one row.`,
        tx`Choose key columns that identify each row, or compare totals.`,
      );
    }
    index.set(k, i);
  });
  return index;
}

function actorName(e: AuditEntry | undefined): Msg | string {
  if (e === undefined) return tx`unknown`;
  return e.actor.kind === 'user' ? e.actor.name : tx`system (${e.actor.component})`;
}

/** Why a cell differs, where the project knows: an edit of it on either side. */
function editReasons(state: ProjectState, sides: [Side, Side], rows: [RowId, RowId], c: Compared): Msg[] {
  const why: Msg[] = [];
  sides.forEach((side, i) => {
    // A resampled output's rows are periods, not rows of the dataset: no edit is theirs.
    if (side.view.dataset !== side.ds.dataset) return;
    const edit = side.ds.overlay.get(rows[i] as RowId, c[side.name].column.id);
    if (edit === undefined) return;
    const entry = state.log.get(edit.seq);
    why.push(
      tx`Edited on the ${SIDE_TEXT[side.name]} in entry ${edit.seq} by ${actorName(entry)}: ${JSON.stringify(entry?.reason ?? '')}.`,
    );
  });
  return why;
}

/** Why a row of one dataset is on one side only: the other side's filters, or its period. */
function missingReason(other: Side, r: RowId): Msg[] {
  if (other.view.indexOf(r) < 0) return [tx`Left out of the output by its filters.`];
  return other.period === null ? [] : [tx`Outside the ${SIDE_TEXT[other.name]} period.`];
}

function describeSide(side: Side, rows: number): ComparisonSide {
  return {
    datasetId: side.ds.id,
    name: side.ds.dataset.schema.name,
    stage: side.stage,
    period: side.period === null ? null : { ...side.period },
    rows,
  };
}

/** Compares two sides as the request says (compareDatasets). */
export function compareDatasets(state: ProjectState, req: CompareRequest, ctx?: JobContext): Comparison {
  const r = (req ?? {}) as Partial<CompareRequest>;
  const key = readKey(r.key);
  if (r.totals !== undefined && typeof r.totals !== 'boolean') {
    throw invalid(tx`The totals option is not true or false.`, tx`Ask for totals with true, or rows with false.`);
  }
  const totals = r.totals === true;
  const wanted = readValues(r.values);
  const asked = readSplit(r.split, wanted?.length ?? 0);
  const left = readSide(state, 'left', r.left);
  const right = readSide(state, 'right', r.right);
  const keys = keyColumns(key, left, right);
  const pairs = (wanted ?? []).map((p) =>
    checkPair(p, totals, (side, name) => (side === 'left' ? left : right).byName.get(name)),
  );
  const burned = combustionLines(state, left, right, pairs);
  const split = asked === null ? null : checkSplit(asked, pairs, totals);
  ctx?.checkCancelled();

  // The columns: the left's in order, then those only the right has; for totals the key, the row
  // count and the number columns both sides have; for pairs of values the key and the pairs.
  const columns: ComparedColumn[] = [];
  const compared: Compared[] = [];
  const describe = (c: SideColumn | undefined) =>
    c === undefined ? null : { name: c.name, type: c.type, unit: c.unit };
  const put = (l: SideColumn | undefined, c: SideColumn | undefined): number =>
    columns.push({ name: (l ?? c)?.name ?? '', left: describe(l), right: describe(c), differing: 0 }) - 1;
  const asItIs = (column: SideColumn): Read => ({ column, value: (v) => v, readings: null });
  const keyLeft = new Map(key.map((k) => [k.left, k.right]));
  const keyRight = new Set(key.map((k) => k.right));
  /** The right's column that a left column goes with, cell by cell. */
  const partnerOf = (name: string) => (keyRight.has(name) ? undefined : right.byName.get(name));
  const counted = totals && wanted === null;
  if (totals || wanted !== null) keys.forEach((k) => put(k.left, k.right));
  if (counted) {
    const rows: SideColumn = { id: ROW_COUNT_COLUMN, name: ROW_COUNT_COLUMN, type: 'integer', unit: null };
    compared.push({ at: put(rows, rows), left: asItIs(rows), right: asItIs(rows) });
  }
  if (wanted !== null) {
    for (const p of pairs) {
      const number = (convert: (v: number) => number | null) => (v: CellValue) =>
        typeof v === 'number' ? convert(v) : null;
      compared.push({
        at: put(p.left, p.right),
        left: { column: p.left, value: number(p.convert), readings: readingsOf(left.ds, left.view, p.left) },
        right: { column: p.right, value: number(finite), readings: readingsOf(right.ds, right.view, p.right) },
      });
    }
  } else if (totals) {
    const numeric = (c: SideColumn | undefined) => c !== undefined && (c.type === 'number' || c.type === 'integer');
    for (const c of left.byName.values()) {
      const other = partnerOf(c.name);
      if (keyLeft.has(c.name) || c.name === ROW_COUNT_COLUMN || !numeric(c) || !numeric(other)) continue;
      compared.push({ at: put(c, other), left: asItIs(c), right: asItIs(other as SideColumn) });
    }
  } else {
    const used = new Set<string>(keyRight);
    for (const c of left.byName.values()) {
      const keyed = keyLeft.get(c.name);
      const other = keyed === undefined ? partnerOf(c.name) : right.byName.get(keyed);
      const at = put(c, other);
      if (other === undefined) continue;
      used.add(other.name);
      if (keyed === undefined) compared.push({ at, left: asItIs(c), right: asItIs(other) });
    }
    for (const c of right.byName.values()) if (!used.has(c.name)) put(undefined, c);
  }

  const entriesOf = (side: Side): Entry[] => {
    const reads = compared.map((c) => c[side.name]);
    return totals ? totalEntries(side, keys, counted ? reads.slice(1) : reads, counted) : rowEntries(side, keys, reads);
  };
  const [lefts, rights] = [entriesOf(left), entriesOf(right)];
  ctx?.checkCancelled();
  const matchedBy: Comparison['matchedBy'] = totals
    ? key.length > 0
      ? 'key'
      : 'total'
    : key.length > 0
      ? 'key'
      : left.ds.id === right.ds.id && left.view.dataset === left.ds.dataset && right.view.dataset === right.ds.dataset
        ? 'row'
        : 'position';

  // Which right entry each left entry matches.
  const partner: (number | undefined)[] = [];
  let rightIndex = new Map<string, number>();
  if (matchedBy === 'key' || matchedBy === 'total') {
    indexByKey(lefts, 'left', key, !totals);
    rightIndex = indexByKey(rights, 'right', key, !totals);
    for (const e of lefts) partner.push(rightIndex.get(keyOf(e.key)));
  } else if (matchedBy === 'row') {
    const byRow = new Map(rights.map((e, i) => [e.row as RowId, i]));
    for (const e of lefts) partner.push(byRow.get(e.row as RowId));
  } else {
    lefts.forEach((_, i) => partner.push(i < rights.length ? i : undefined));
  }
  ctx?.checkCancelled();

  const all = pairs.map(() => new TallyOf());
  const factors = split?.by.length ?? null;
  const splitAll = factors === null ? null : new SplitOf(factors);
  const groups = (wanted === null ? [] : keys).map(
    (k, i) =>
      new GroupTallies(
        [...lefts, ...rights].map((e) => e.key[i] ?? null),
        ['number', 'date'].includes(familyOf(k.left.type)),
        pairs.length,
        factors,
        MAX_COMPARED_GROUPS,
      ),
  );
  const add = (e: Entry, i: number, a: number | null, b: number | null, agree: boolean, partial: boolean) => {
    all[i]?.add(a, b, agree, partial);
    groups.forEach((g, k) => g.add(e.key[k] ?? null, i, a, b, agree, partial));
  };
  const addSplit = (e: Entry, row: SplitRow | null) => {
    splitAll?.add(row);
    groups.forEach((g, k) => g.addSplit(e.key[k] ?? null, row));
  };

  const differences: ComparisonDifference[] = [];
  let [changedCells, matched, onlyLeft, onlyRight, listed] = [0, 0, 0, 0, 0];
  const list = (
    d: Pick<ComparisonDifference, 'kind' | 'key' | 'leftRow' | 'rightRow'> & Partial<ComparisonDifference>,
    why: () => Msg[],
  ) => {
    listed += 1;
    if (differences.length >= MAX_DIFFERENCES) return;
    const reasons = why();
    const { kind, key, leftRow, rightRow, ...rest } = d;
    differences.push({
      kind,
      key,
      leftRow,
      rightRow,
      column: null,
      left: null,
      right: null,
      pair: null,
      difference: null,
      percent: null,
      split: null,
      ...rest,
      why: reasons.map((w) => w.text),
      whyText: reasons.map(textOf),
    });
  };
  const asNumbers = (values: CellValue[]) => values.map((v) => (typeof v === 'number' ? v : null));

  /** A row on one side only: listed once, or for pairs of values once for each value it has. */
  const alone = (e: Entry, kind: 'only_left' | 'only_right', why: () => Msg[]) => {
    const onLeft = kind === 'only_left';
    const row = { kind, key: e.key, leftRow: onLeft ? e.row : null, rightRow: onLeft ? null : e.row };
    const values = wanted === null ? [] : asNumbers(e.values());
    values.forEach((v, i) => {
      if (v === null) return;
      const [a, b] = onLeft ? [v, null] : [null, v];
      add(e, i, a, b, false, false);
      list({ ...row, column: pairs[i]?.left.name ?? null, pair: i, left: a, right: b }, why);
    });
    if (values.every((v) => v === null)) list(row, why);
  };

  const taken = new Set<number>();
  lefts.forEach((e, i) => {
    const j = partner[i];
    if (j === undefined) {
      onlyLeft += 1;
      alone(e, 'only_left', () => (matchedBy === 'row' ? missingReason(right, e.row as RowId) : []));
      return;
    }
    taken.add(j);
    matched += 1;
    const other = rights[j] as Entry;
    const changed = { kind: 'changed' as const, key: e.key, leftRow: e.row, rightRow: other.row };
    const differs = (c: Compared) => {
      changedCells += 1;
      (columns[c.at] as ComparedColumn).differing += 1;
    };
    const edits = (c: Compared) =>
      totals ? [] : editReasons(state, [left, right], [e.row as RowId, other.row as RowId], c);
    if (wanted === null) {
      const [mine, theirs] = [e.values(), other.values()];
      compared.forEach((c, n) => {
        const [a, b] = [mine[n] ?? null, theirs[n] ?? null];
        if (sameCell(a, b)) return;
        differs(c);
        list({ ...changed, column: c.left.column.name, left: a, right: b }, () => edits(c));
      });
      return;
    }
    const [mine, theirs] = [asNumbers(e.values()), asNumbers(other.values())];
    const [behindMine, behindTheirs] = [e.readings(), other.readings()];
    const row = split === null ? undefined : splitRow(split, mine, theirs);
    if (row !== undefined) addSplit(e, row);
    compared.forEach((c, n) => {
      const [a, b] = [mine[n] ?? null, theirs[n] ?? null];
      const [p, q] = [behindMine[n] ?? null, behindTheirs[n] ?? null];
      const both = a !== null && b !== null;
      const agree = both && agrees(a, b, (pairs[n] as (typeof pairs)[number]).limits);
      add(e, n, a, b, agree, both && (isPartial(p) || isPartial(q)));
      if (agree || (a === null && b === null)) return;
      differs(c);
      list(
        {
          ...changed,
          column: c.left.column.name,
          pair: n,
          left: a,
          right: b,
          difference: both ? finite(a - b) : null,
          percent: both ? percentOf(a - b, b) : null,
          split:
            n === split?.of && row !== undefined && row !== null
              ? { parts: row.parts.map(finite), rest: finite(restOf(row)) }
              : null,
        },
        () => [...edits(c), ...readingReasons('left', p), ...readingReasons('right', q)],
      );
    });
  });
  rights.forEach((e, j) => {
    if (taken.has(j)) return;
    onlyRight += 1;
    alone(e, 'only_right', () => (matchedBy === 'row' ? missingReason(left, e.row as RowId) : []));
  });
  ctx?.checkCancelled();

  // How the rows agree with the left's days moved by one day either way, when one key column holds days.
  const days = keys.flatMap((k, i) => (k.left.type === 'date' && k.right.type === 'date' ? [i] : []));
  const day = days.length === 1 && wanted !== null ? days[0] : undefined;
  const moved = (by: 1 | -1): TallyOf[] => {
    const tallies = pairs.map(() => new TallyOf());
    for (const e of lefts) {
      const v = e.key[day as number] ?? null;
      const date = typeof v === 'object' && v !== null && 'date' in v ? addDays(v.date, by) : null;
      if (date === null) continue;
      const j = rightIndex.get(keyOf(e.key.map((x, i) => (i === day ? { date } : x))));
      if (j === undefined) continue;
      const [mine, theirs] = [asNumbers(e.values()), asNumbers((rights[j] as Entry).values())];
      pairs.forEach((p, i) => {
        const [a, b] = [mine[i] ?? null, theirs[i] ?? null];
        tallies[i]?.add(a, b, a !== null && b !== null && agrees(a, b, p.limits), false);
      });
    }
    return tallies;
  };
  const shifts = day === undefined ? [] : ([-1, 1] as const).map((by) => ({ days: by, tallies: moved(by) }));
  const shiftOf = (i: number): ComparedValue['dayShift'] => {
    let best: ComparedValue['dayShift'] = null;
    for (const s of shifts) {
      const t = s.tallies[i] as TallyOf;
      if (t.clearlyBetterThan(all[i] as TallyOf) && t.agree > (best?.agree ?? 0)) {
        best = { days: s.days, compared: t.compared, agree: t.agree };
      }
    }
    return best;
  };
  const values = pairs.map((p, i): ComparedValue => ({
    left: p.left.name,
    right: p.right.name,
    leftUnit: p.left.unit,
    unit: p.right.unit,
    tolerance: p.limits,
    basis: p.basis,
    all: (all[i] as TallyOf).result(p.basis),
    dayShift: shiftOf(i),
  }));

  const splitBasis = split === null ? 'total' : (pairs[split.of] as (typeof pairs)[number]).basis;
  const splitTally = splitAll?.result(splitBasis) ?? null;

  const named = keyText(key);
  const summary: Msg[] = [
    totals
      ? key.length > 0
        ? tx`Totals per ${named}.`
        : tx`Totals of each side.`
      : matchedBy === 'key'
        ? tx`Rows matched by ${named}.`
        : matchedBy === 'row'
          ? tx`Rows matched as the same rows of ${left.ds.dataset.schema.name}.`
          : tx`Rows matched by position.`,
    tx`${matched} matched, ${onlyLeft} only on the left, ${onlyRight} only on the right.`,
  ];
  if (wanted === null) {
    const differing = columns.filter((c) => c.differing > 0).map((c) => `${c.name} (${c.differing})`);
    summary.push(
      changedCells === 0 ? tx`No values differ.` : tx`${changedCells} values differ: ${differing.join(', ')}.`,
    );
    const names = (side: SideName) => columns.filter((c) => c[side] === null).map((c) => c.name);
    const [onlyLeftColumns, onlyRightColumns] = [names('right'), names('left')];
    if (onlyLeftColumns.length > 0) summary.push(tx`Only on the left: ${onlyLeftColumns.join(', ')}.`);
    if (onlyRightColumns.length > 0) summary.push(tx`Only on the right: ${onlyRightColumns.join(', ')}.`);
    for (const { left: l, right: o, name } of columns) {
      if (l === null || o === null) continue;
      if (l.unit !== o.unit) {
        summary.push(tx`${name} is in ${l.unit ?? tx`no unit`} on the left and ${o.unit ?? tx`no unit`} on the right.`);
      }
      if (l.type !== o.type) {
        summary.push(tx`${name} is ${typeWord(l.type)} on the left and ${typeWord(o.type)} on the right.`);
      }
    }
  }
  for (const [i, v] of values.entries()) {
    const pair = pairText(v);
    const { compared: n, agree, partial, onlyLeft: l, onlyRight: o } = v.all;
    summary.push(
      n === 0
        ? tx`${pair}: no row has a value on both sides.`
        : tx`${pair}: ${agree} of ${n} agree within ${toleranceText(v.tolerance, v.unit)}.`,
    );
    if (v.leftUnit !== v.unit) summary.push(tx`${v.left} is converted from ${v.leftUnit} to ${v.unit}.`);
    if (l.rows + o.rows > 0) {
      summary.push(tx`${pair}: ${l.rows} have a value only on the left, and ${o.rows} only on the right.`);
    }
    if (partial > 0) summary.push(tx`${pair}: ${partial} of the ${n} have values for only part of their time.`);
    if (v.dayShift !== null) {
      const { days: by, agree: better, compared: of } = v.dayShift;
      summary.push(
        by === 1
          ? tx`${pair}: with the left's days moved one day later, ${better} of ${of} agree. One side may name a day by the date it ends on.`
          : tx`${pair}: with the left's days moved one day earlier, ${better} of ${of} agree. One side may name a day by the date it ends on.`,
      );
    }
    const temperature = burned[i];
    if (temperature !== null && temperature !== undefined) summary.push(temperature);
  }
  if (split !== null && splitTally !== null) summary.push(...splitSummary(split, splitTally, values));
  if (listed > MAX_DIFFERENCES) summary.push(tx`The first ${MAX_DIFFERENCES} differences are listed.`);

  return {
    left: describeSide(left, lefts.length),
    right: describeSide(right, rights.length),
    key,
    totals,
    matchedBy,
    columns,
    matched,
    onlyLeft,
    onlyRight,
    changedCells,
    values,
    groups: groups.map((g, i) =>
      g.result(
        key[i] as ColumnPair,
        pairs.map((p) => p.basis),
        splitBasis,
      ),
    ),
    split: split === null || splitTally === null ? null : { of: split.of, by: split.by, all: splitTally },
    differences,
    differenceCount: listed,
    truncated: listed > MAX_DIFFERENCES,
    summary: summary.map((m) => m.text),
    summaryText: summary.map(textOf),
  };
}
