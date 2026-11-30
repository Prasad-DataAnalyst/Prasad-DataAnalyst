/**
 * Joins (FR-PRC-04, SAD decision D-22): columns of another dataset's output added by key columns,
 * a lookup of that output as it is when the step is recorded. Each row here takes the values of
 * the one row there whose keys equal its own, as canonical cells (so 1 and 1.0 are one key), or
 * none; a missing key matches nothing. The other output must hold each key once, so no row here
 * is ever doubled. The native engine (join.rs) follows the same rules in the same order, with the
 * same messages.
 */
import {
  EngineError,
  MAX_JOIN_ROWS,
  canonicalCell,
  canonicalJson,
  canonicalNumber,
  type CellValue,
  type ColumnId,
  type ColumnSchema,
  type DatasetId,
  type LogicalType,
  type StepId,
  type StepInput,
  type TableSchema,
} from '@tw/model';
import type { View } from '@tw/table';

export type JoinStep = Extract<StepInput, { kind: 'join' }>;

/** The other dataset as a join reads it: its name and its output view. */
export interface JoinSource {
  id: DatasetId;
  name: string;
  view: View;
}

/** What a join keeps of the other output: its name, the columns it adds and their values per key. */
export interface JoinTable {
  name: string;
  columns: readonly ColumnSchema[];
  rows: ReadonlyMap<string, readonly CellValue[]>;
}

function invalid(message: string, fix: string): EngineError {
  return new EngineError('INVALID_INPUT', message, fix);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function findColumn(schema: TableSchema, id: ColumnId): ColumnSchema {
  const c = schema.columns.find((x) => x.id === id);
  if (c === undefined) {
    throw new EngineError('NOT_FOUND', `There is no column ${id} at this step.`, 'Choose a listed column.');
  }
  return c;
}

/** The column ID a join gives a column it adds: its first key column here, and its name. */
export function joinedColumnId(leftKey: ColumnId, name: string): ColumnId {
  return `${leftKey}~${`join_${name}`.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

/** The key of a row: the canonical cells of its key values; null when any is missing. */
export function joinKey(values: readonly CellValue[]): string | null {
  if (values.some((v) => v === null)) return null;
  return canonicalJson(values.map(canonicalCell));
}

/** Which values can equal each other: integers and numbers are both numbers. */
function family(t: LogicalType): string {
  return t === 'integer' ? 'number' : t;
}

/** A key value as a message writes it. */
function keyText(v: CellValue): string {
  if (typeof v === 'number') return canonicalNumber(v);
  if (typeof v === 'string' || typeof v === 'boolean') return String(v);
  if (v !== null && typeof v === 'object') {
    if ('date' in v) return v.date;
    if ('datetime' in v) return v.datetime;
  }
  return '';
}

/** Checks a join against the working view here and the other dataset's output (validateStep). */
export function validateJoin(s: JoinStep, schema: TableSchema, other: JoinSource | undefined): void {
  if (other === undefined) {
    throw new EngineError(
      'NOT_FOUND',
      `There is no dataset ${String(s.datasetId)} in this project.`,
      'Choose a listed dataset.',
    );
  }
  if (other.id === schema.datasetId) throw invalid('A dataset cannot be joined to itself.', 'Choose another dataset.');
  const there = other.view.schema;
  const findThere = (id: string): ColumnSchema => {
    const c = there.columns.find((x) => x.id === id);
    if (c === undefined) {
      throw new EngineError('NOT_FOUND', `${other.name} has no column ${id} in its output.`, 'Choose a listed column.');
    }
    return c;
  };
  const pairFix = 'Pair a column here with a column of the other dataset.';
  if (!Array.isArray(s.keys) || s.keys.length === 0) throw invalid('Choose at least one pair of key columns.', pairFix);
  const lefts = new Set<ColumnId>();
  const rights = new Set<ColumnId>();
  for (const k of s.keys as unknown[]) {
    if (!isObject(k) || typeof k.left !== 'string' || typeof k.right !== 'string') {
      throw invalid('A key pair is not a column here and a column of the other dataset.', pairFix);
    }
    const l = findColumn(schema, k.left);
    const r = findThere(k.right);
    if (l.type.value === 'geometry') {
      throw invalid(`${l.name} holds geometries, which cannot be matched.`, 'Choose another key column.');
    }
    if (r.type.value === 'geometry') {
      throw invalid(
        `${r.name} of ${other.name} holds geometries, which cannot be matched.`,
        'Choose another key column.',
      );
    }
    if (family(l.type.value) !== family(r.type.value)) {
      throw invalid(
        `${l.name} holds ${l.type.value} values and ${r.name} of ${other.name} holds ${r.type.value} values: they cannot be matched.`,
        'Change the type of one of them first.',
      );
    }
    if (lefts.has(l.id)) throw invalid(`${l.name} is named twice as a key.`, 'Name each key column once.');
    if (rights.has(r.id)) {
      throw invalid(`${r.name} of ${other.name} is named twice as a key.`, 'Name each key column once.');
    }
    lefts.add(l.id);
    rights.add(r.id);
  }
  if (!Array.isArray(s.columns) || s.columns.length === 0) {
    throw invalid('Choose at least one column to add.', 'Tick the columns to add.');
  }
  const first = (s.keys[0] as { left: ColumnId }).left;
  const added = new Set<ColumnId>();
  const names = new Set<string>();
  const ids = new Set<ColumnId>();
  for (const a of s.columns as unknown[]) {
    if (!isObject(a) || typeof a.column !== 'string' || typeof a.name !== 'string') {
      throw invalid('A column to add is not a column of the other dataset and a name.', 'Tick the columns to add.');
    }
    const c = findThere(a.column);
    if (c.type.value === 'geometry') {
      throw invalid(
        `${c.name} of ${other.name} holds geometries, which a join does not add.`,
        'Add its coordinate columns instead.',
      );
    }
    if (added.has(c.id)) throw invalid(`${c.name} of ${other.name} is added twice.`, 'Add each column once.');
    added.add(c.id);
    const name = a.name.trim();
    if (name === '') throw invalid(`Name the column ${c.name} is added as.`, 'Type a name for it.');
    if (names.has(name) || schema.columns.some((x) => x.name === name)) {
      throw invalid(`There is already a column named ${name}.`, 'Choose another name.');
    }
    names.add(name);
    const id = joinedColumnId(first, name);
    const clash = schema.columns.find((x) => x.id === id);
    if (clash !== undefined)
      throw invalid(`${name} would have the same column ID as ${clash.name}.`, 'Choose another name.');
    if (ids.has(id))
      throw invalid(`${name} would have the same column ID as another column it adds.`, 'Choose another name.');
    ids.add(id);
  }
}

/**
 * Reads what a join keeps of the other output: for each key, in row order, the values of the
 * columns it adds. Refuses an output too large to read, and one that holds a key more than once.
 */
export function readJoin(s: JoinStep, other: JoinSource): JoinTable {
  const view = other.view;
  if (view.rowCount > MAX_JOIN_ROWS) {
    throw invalid(
      `The output of ${other.name} has ${view.rowCount} rows; a join reads at most ${MAX_JOIN_ROWS}.`,
      `Filter ${other.name} to the rows to join first.`,
    );
  }
  const keys = s.keys.map((k) => k.right);
  const columns = s.columns.map((a) => a.column);
  const rows = new Map<string, CellValue[]>();
  for (const r of view.rows()) {
    const values = keys.map((k) => view.value(r, k));
    const key = joinKey(values);
    if (key === null) continue;
    if (rows.has(key)) {
      const which = keys.map((k, i) => `${view.columnSchema(k).name} ${keyText(values[i] ?? null)}`).join(', ');
      throw invalid(
        `${other.name} has more than one row with ${which}, so a row here could match several.`,
        `Choose key columns that name one row of ${other.name}, or filter it to one row per key first.`,
      );
    }
    rows.set(
      key,
      columns.map((c) => view.value(r, c)),
    );
  }
  return { name: other.name, columns: columns.map((c) => view.columnSchema(c)), rows };
}

/** The schemas of the columns a join adds: the other output's, with their names and IDs here. */
export function joinedSchemas(s: JoinStep, table: JoinTable, step: StepId): ColumnSchema[] {
  const first = (s.keys[0] as { left: ColumnId }).left;
  return s.columns.map((a, i) => {
    const { derivedFrom: _from, ...source } = table.columns[i] as ColumnSchema;
    const name = a.name.trim();
    return { ...source, id: joinedColumnId(first, name), name, derivedFrom: { column: first, step } };
  });
}

/** A join in plain language (describeStep). */
export function describeJoin(s: JoinStep, schema: TableSchema, otherName: string | undefined): string {
  const name = (id: ColumnId) => schema.columns.find((c) => c.id === id)?.name ?? id;
  const on = s.keys.map((k) => name(k.left)).join(', ');
  return `Join ${otherName ?? s.datasetId} on ${on}: ${s.columns.map((a) => a.name.trim()).join(', ')}`;
}

/** The rows of a view whose keys find no row of the join's table: a missing key finds none. */
export function unmatchedRows(view: View, s: JoinStep, table: JoinTable): number {
  let n = 0;
  for (const r of view.rows()) {
    const key = joinKey(s.keys.map((k) => view.value(r, k.left)));
    if (key === null || !table.rows.has(key)) n += 1;
  }
  return n;
}
