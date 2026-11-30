/**
 * The join dialog's form (FR-PRC-04, SAD decision D-22): the other dataset, the pairs of key
 * columns, and the columns of its output to add, each with its name here. Pure, so the dialog and
 * the tests share its rules: keys start from the columns both sides name alike, and a column's
 * name here starts as its own, or with the other dataset's name when this dataset has it already.
 */
import type { ColumnId, ColumnSchema, DatasetId, StepInput, TableSchema } from '@tw/model';

export interface JoinColumnForm {
  column: ColumnId;
  name: string;
  add: boolean;
}

export interface JoinForm {
  datasetId: DatasetId;
  keys: { left: ColumnId; right: ColumnId }[];
  columns: JoinColumnForm[];
}

const family = (c: ColumnSchema) => (c.type.value === 'integer' ? 'number' : c.type.value);

/** The first pair of columns the two sides name alike and can match, an ID column first. */
export function defaultKeys(here: TableSchema, there: TableSchema): { left: ColumnId; right: ColumnId }[] {
  const pairs = here.columns.flatMap((l) =>
    there.columns
      .filter((r) => r.name === l.name && family(r) === family(l) && r.type.value !== 'geometry')
      .map((r) => ({ l, r })),
  );
  const best = pairs.find((p) => p.l.role.value === 'id') ?? pairs[0];
  if (best !== undefined) return [{ left: best.l.id, right: best.r.id }];
  const [l, r] = [here.columns[0], there.columns[0]];
  return l === undefined || r === undefined ? [] : [{ left: l.id, right: r.id }];
}

/** The columns of the other output a join can add, none ticked, named so as not to clash. */
export function candidateColumns(here: TableSchema, there: TableSchema): JoinColumnForm[] {
  const taken = new Set(here.columns.map((c) => c.name));
  return there.columns
    .filter((c) => c.type.value !== 'geometry')
    .map((c) => ({ column: c.id, name: taken.has(c.name) ? `${c.name} (${there.name})` : c.name, add: false }));
}

/** Where the form starts for the other dataset. */
export function initialJoin(datasetId: DatasetId, here: TableSchema, there: TableSchema): JoinForm {
  return { datasetId, keys: defaultKeys(here, there), columns: candidateColumns(here, there) };
}

/** The step the form records; null until a key pair and a column to add are chosen. */
export function joinStep(f: JoinForm): StepInput | null {
  const columns = f.columns.filter((c) => c.add).map((c) => ({ column: c.column, name: c.name.trim() }));
  if (f.keys.length === 0 || columns.length === 0) return null;
  return { kind: 'join', datasetId: f.datasetId, keys: f.keys.map((k) => ({ ...k })), columns };
}
