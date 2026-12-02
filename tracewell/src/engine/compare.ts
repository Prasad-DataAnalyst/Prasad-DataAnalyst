/**
 * Comparisons (FR-AUD-05, SAD decision D-19): two datasets, two stages of one dataset or two periods
 * side by side. The native engine (compare.rs) follows the same rules in the same order, so both
 * give the same answer, text included.
 */
import {
  EngineError,
  MAX_COMPARE_ROWS,
  MAX_DIFFERENCES,
  ROW_COUNT_COLUMN,
  canonicalCell,
  canonicalJson,
  canonicalNumber,
  isDateTimeText,
  type AuditEntry,
  type CellValue,
  type ColumnId,
  type ComparedColumn,
  type Comparison,
  type ComparisonDifference,
  type ComparisonSide,
  type CompareRequest,
  type LogicalType,
  type RowId,
  tx,
  type Msg,
} from '@tw/model';
import type { View } from '@tw/table';
import { datasetOf } from './decisions';
import type { JobContext } from './jobs';
import type { DatasetState, ProjectState } from './state';
import { viewFor } from './views';

type SideName = 'left' | 'right';

interface Column {
  id: ColumnId;
  name: string;
  type: LogicalType;
  unit: string | null;
}

interface Side {
  name: SideName;
  ds: DatasetState;
  view: View;
  stage: 'working' | 'output';
  period: { from: string; to: string } | null;
  columns: Column[];
  byName: Map<string, Column>;
  /** The rows compared, in view order, within the period. */
  rows: RowId[];
}

/** One row of a side as compared: a row, or for totals a group. */
interface Entry {
  row: RowId | null;
  key: CellValue[];
  /** The entry's value in a compared column, read when it is compared. */
  value(column: string): CellValue;
}

function invalid(message: string | Msg, fix: string | Msg): EngineError {
  return new EngineError('INVALID_INPUT', message, fix);
}

/** A cell as a refusal names it. */
function cellText(v: CellValue): string {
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
      tx`The ${name} side's stage is not "working" or "output".`,
      tx`Ask for the 'working' or the 'output' stage.`,
    );
  }
  const view = viewFor(ds, s.stage);
  if (view.rowCount > MAX_COMPARE_ROWS) {
    throw invalid(
      tx`The ${name} side has ${view.rowCount} rows; a comparison reads at most ${MAX_COMPARE_ROWS} rows a side.`,
      tx`Compare the output of a filter that keeps fewer rows.`,
    );
  }
  const columns = view.columnIds().map((id): Column => {
    const c = view.columnSchema(id);
    return { id, name: c.name, type: c.type.value, unit: c.unit.value };
  });
  let period: Side['period'] = null;
  let time: ColumnId | null = null;
  if (s.period !== undefined) {
    const p = s.period as { from?: unknown; to?: unknown } | null;
    const from = p?.from;
    const to = p?.to;
    if (typeof from !== 'string' || typeof to !== 'string' || !isDateTimeText(from) || !isDateTimeText(to)) {
      throw invalid(
        tx`The ${name} period is not two UTC instants (YYYY-MM-DDTHH:mm:ss.sssZ).`,
        tx`Give the period as its first instant and the instant after its end.`,
      );
    }
    if (!(from < to)) {
      throw invalid(tx`The ${name} period does not end after it starts.`, tx`Give an end after the start.`);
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
  const byName = new Map<string, Column>();
  for (const c of columns) if (!byName.has(c.name)) byName.set(c.name, c);
  return { name, ds, view, stage: s.stage, period, columns, byName, rows };
}

function readKey(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some((k) => typeof k !== 'string')) {
    throw invalid(
      tx`The key is not a list of column names.`,
      tx`Give the key as the names of columns both sides have, or none.`,
    );
  }
  const key = raw as string[];
  const twice = key.find((k, i) => key.indexOf(k) !== i);
  if (twice !== undefined) {
    throw invalid(tx`The key names ${twice} more than once.`, tx`Name each key column once.`);
  }
  return key;
}

function keyOf(values: CellValue[]): string {
  return canonicalJson(values.map(canonicalCell));
}

function sameCell(a: CellValue, b: CellValue): boolean {
  return canonicalCell(a) === canonicalCell(b);
}

/** Each row of a side as an entry: its key values, and its values read as they are compared. */
function rowEntries(side: Side, key: string[]): Entry[] {
  const keyIds = key.map((k) => (side.byName.get(k) as Column).id);
  return side.rows.map((r) => ({
    row: r,
    key: keyIds.map((c) => side.view.value(r, c)),
    value: (column) => side.view.value(r, (side.byName.get(column) as Column).id),
  }));
}

/** A side reduced to one entry per key group, in order of first appearance: its row count and sums. */
function totalEntries(side: Side, key: string[], measures: string[]): Entry[] {
  const keyIds = key.map((k) => (side.byName.get(k) as Column).id);
  const ids = measures.map((n) => (side.byName.get(n) as Column).id);
  const groups = new Map<string, { key: CellValue[]; count: number; sums: (number | null)[] }>();
  for (const r of side.rows) {
    const values = keyIds.map((c) => side.view.value(r, c));
    const k = keyOf(values);
    let g = groups.get(k);
    if (g === undefined) {
      g = { key: values, count: 0, sums: measures.map(() => null) };
      groups.set(k, g);
    }
    g.count += 1;
    ids.forEach((c, i) => {
      const v = side.view.value(r, c);
      if (typeof v === 'number') g.sums[i] = (g.sums[i] ?? 0) + v;
    });
  }
  return [...groups.values()].map((g) => ({
    row: null,
    key: g.key,
    value: (column) => (column === ROW_COUNT_COLUMN ? g.count : (g.sums[measures.indexOf(column)] ?? null)),
  }));
}

/** The key to entry index of a side, refusing a key that does not identify each row. */
function indexByKey(entries: Entry[], side: SideName, key: string[], unique: boolean): Map<string, number> {
  const index = new Map<string, number>();
  entries.forEach((e, i) => {
    const k = keyOf(e.key);
    if (index.has(k)) {
      if (!unique) return;
      const text = key.map((n, j) => `${n} ${cellText(e.key[j] ?? null)}`).join(', ');
      throw invalid(
        tx`The key ${key.join(', ')} does not identify each row on the ${side} side: ${text} is on more than one row.`,
        tx`Choose key columns that identify each row, or compare totals.`,
      );
    }
    index.set(k, i);
  });
  return index;
}

function actorName(e: AuditEntry | undefined): string {
  if (e === undefined) return 'unknown';
  return e.actor.kind === 'user' ? e.actor.name : `system (${e.actor.component})`;
}

/** Why a cell differs, where the project knows: an edit of it on either side. */
function editReasons(state: ProjectState, sides: [Side, Side], rows: [RowId, RowId], column: string): string[] {
  const why: string[] = [];
  sides.forEach((side, i) => {
    // A resampled output's rows are periods, not rows of the dataset: no edit is theirs.
    if (side.view.dataset !== side.ds.dataset) return;
    const c = side.byName.get(column) as Column;
    const edit = side.ds.overlay.get(rows[i] as RowId, c.id);
    if (edit === undefined) return;
    const entry = state.log.get(edit.seq);
    why.push(
      `Edited on the ${side.name} in entry ${edit.seq} by ${actorName(entry)}: ${JSON.stringify(entry?.reason ?? '')}.`,
    );
  });
  return why;
}

/** Why a row of one dataset is on one side only: the other side's filters, or its period. */
function missingReason(other: Side, r: RowId): string[] {
  if (other.view.indexOf(r) < 0) return ['Left out of the output by its filters.'];
  return other.period === null ? [] : [`Outside the ${other.name} period.`];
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
  const left = readSide(state, 'left', r.left);
  const right = readSide(state, 'right', r.right);
  for (const k of key) {
    for (const side of [left, right]) {
      if (!side.byName.has(k)) {
        throw invalid(
          tx`The key column ${k} is not on the ${side.name} side.`,
          tx`Choose key columns both sides have.`,
        );
      }
    }
  }
  ctx?.checkCancelled();

  // The columns: the left's in order, then those only the right has; for totals, the key, the row
  // count and the number columns both sides have.
  const describe = (c: Column | undefined) => (c === undefined ? null : { type: c.type, unit: c.unit });
  const numeric = (c: Column | undefined) => c !== undefined && (c.type === 'number' || c.type === 'integer');
  let names: string[];
  let compared: string[];
  let columns: ComparedColumn[];
  if (totals) {
    compared = [
      ROW_COUNT_COLUMN,
      ...left.columns
        .map((c) => c.name)
        .filter(
          (n, i, all) =>
            all.indexOf(n) === i &&
            !key.includes(n) &&
            n !== ROW_COUNT_COLUMN &&
            numeric(left.byName.get(n)) &&
            numeric(right.byName.get(n)),
        ),
    ];
    names = [...key, ...compared];
    const count = { type: 'integer' as const, unit: null };
    columns = names.map((n) => ({
      name: n,
      left: n === ROW_COUNT_COLUMN && !key.includes(n) ? count : describe(left.byName.get(n)),
      right: n === ROW_COUNT_COLUMN && !key.includes(n) ? count : describe(right.byName.get(n)),
      differing: 0,
    }));
  } else {
    names = [...new Set([...left.columns.map((c) => c.name), ...right.columns.map((c) => c.name)])];
    compared = names.filter((n) => left.byName.has(n) && right.byName.has(n) && !key.includes(n));
    columns = names.map((n) => ({
      name: n,
      left: describe(left.byName.get(n)),
      right: describe(right.byName.get(n)),
      differing: 0,
    }));
  }

  const entries: [Entry[], Entry[]] = totals
    ? [totalEntries(left, key, compared.slice(1)), totalEntries(right, key, compared.slice(1))]
    : [rowEntries(left, key), rowEntries(right, key)];
  const [lefts, rights] = entries;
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
  if (matchedBy === 'key' || matchedBy === 'total') {
    indexByKey(lefts, 'left', key, !totals);
    const rightIndex = indexByKey(rights, 'right', key, !totals);
    lefts.forEach((e) => partner.push(rightIndex.get(keyOf(e.key))));
  } else if (matchedBy === 'row') {
    const rightIndex = new Map(rights.map((e, i) => [e.row as RowId, i]));
    lefts.forEach((e) => partner.push(rightIndex.get(e.row as RowId)));
  } else {
    lefts.forEach((_, i) => partner.push(i < rights.length ? i : undefined));
  }

  const differences: ComparisonDifference[] = [];
  const counts = new Map<string, number>();
  let changedCells = 0;
  let matched = 0;
  let onlyLeft = 0;
  let onlyRight = 0;
  let listed = 0;
  const list = (d: ComparisonDifference) => {
    listed += 1;
    if (differences.length < MAX_DIFFERENCES) differences.push(d);
  };
  const taken = new Set<number>();
  lefts.forEach((e, i) => {
    const j = partner[i];
    if (j === undefined) {
      onlyLeft += 1;
      list({
        kind: 'only_left',
        key: e.key,
        leftRow: e.row,
        rightRow: null,
        column: null,
        left: null,
        right: null,
        why: matchedBy === 'row' ? missingReason(right, e.row as RowId) : [],
      });
      return;
    }
    taken.add(j);
    matched += 1;
    const other = rights[j] as Entry;
    for (const n of compared) {
      const a = e.value(n);
      const b = other.value(n);
      if (sameCell(a, b)) continue;
      changedCells += 1;
      counts.set(n, (counts.get(n) ?? 0) + 1);
      list({
        kind: 'changed',
        key: e.key,
        leftRow: e.row,
        rightRow: other.row,
        column: n,
        left: a,
        right: b,
        why: totals ? [] : editReasons(state, [left, right], [e.row as RowId, other.row as RowId], n),
      });
    }
  });
  rights.forEach((e, j) => {
    if (taken.has(j)) return;
    onlyRight += 1;
    list({
      kind: 'only_right',
      key: e.key,
      leftRow: null,
      rightRow: e.row,
      column: null,
      left: null,
      right: null,
      why: matchedBy === 'row' ? missingReason(left, e.row as RowId) : [],
    });
  });
  for (const c of columns) c.differing = counts.get(c.name) ?? 0;

  const summary: string[] = [];
  summary.push(
    totals
      ? key.length > 0
        ? `Totals per ${key.join(', ')}.`
        : 'Totals of each side.'
      : matchedBy === 'key'
        ? `Rows matched by ${key.join(', ')}.`
        : matchedBy === 'row'
          ? `Rows matched as the same rows of ${left.ds.dataset.schema.name}.`
          : 'Rows matched by position.',
  );
  summary.push(`${matched} matched, ${onlyLeft} only on the left, ${onlyRight} only on the right.`);
  const differing = columns.filter((c) => c.differing > 0);
  summary.push(
    changedCells === 0
      ? 'No values differ.'
      : `${changedCells} values differ: ${differing.map((c) => `${c.name} (${c.differing})`).join(', ')}.`,
  );
  const onlyLeftColumns = columns.filter((c) => c.right === null).map((c) => c.name);
  const onlyRightColumns = columns.filter((c) => c.left === null).map((c) => c.name);
  if (onlyLeftColumns.length > 0) summary.push(`Only on the left: ${onlyLeftColumns.join(', ')}.`);
  if (onlyRightColumns.length > 0) summary.push(`Only on the right: ${onlyRightColumns.join(', ')}.`);
  for (const c of columns) {
    if (c.left === null || c.right === null) continue;
    if (c.left.unit !== c.right.unit) {
      summary.push(
        `${c.name} is in ${c.left.unit ?? 'no unit'} on the left and ${c.right.unit ?? 'no unit'} on the right.`,
      );
    }
    if (c.left.type !== c.right.type)
      summary.push(`${c.name} is ${c.left.type} on the left and ${c.right.type} on the right.`);
  }
  if (listed > MAX_DIFFERENCES) summary.push(`The first ${MAX_DIFFERENCES} differences are listed.`);

  return {
    left: describeSide(left, lefts.length),
    right: describeSide(right, rights.length),
    key: [...key],
    totals,
    matchedBy,
    columns,
    matched,
    onlyLeft,
    onlyRight,
    changedCells,
    differences,
    truncated: listed > MAX_DIFFERENCES,
    summary,
  };
}
