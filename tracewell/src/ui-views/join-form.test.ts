import { describe, expect, it } from 'vitest';
import { detection, type ColumnSchema, type LogicalType, type TableSchema } from '@tw/model';
import { candidateColumns, defaultKeys, initialJoin, joinStep } from './join-form';

function col(
  id: string,
  name: string,
  type: LogicalType,
  role: ColumnSchema['role']['value'] = 'measure',
): ColumnSchema {
  return {
    id,
    name,
    sourceHeader: [name],
    sourceIndex: Number(id.slice(1)),
    type: detection(type, 'high', 'test', 'test'),
    role: detection(role, 'high', 'test', 'test'),
    unit: detection<string | null>(null, 'high', 'test', 'test'),
    quantity: null,
    nullMarkers: detection<string[]>([], 'high', 'test', 'test'),
  };
}

function schema(datasetId: string, name: string, columns: ColumnSchema[]): TableSchema {
  return {
    datasetId,
    name,
    source: { fileId: 'f', fileName: `${name}.csv`, format: 'csv' },
    rowCount: 10,
    columns,
    crs: null,
    geometryColumn: null,
    partial: false,
  };
}

const DAILY = schema('d1', 'daily', [
  col('c0', 'date', 'datetime', 'time'),
  col('c1', 'well_id', 'string', 'id'),
  col('c2', 'Oil', 'number'),
]);
const WELLS = schema('d2', 'wells', [
  col('c0', 'well_id', 'string', 'id'),
  col('c1', 'Oil', 'number'),
  col('c2', 'operator', 'string', 'text'),
  col('c3', 'geometry', 'geometry', 'geometry'),
]);

describe('defaultKeys', () => {
  it('pairs the columns both sides name alike, an ID column first', () => {
    expect(defaultKeys(DAILY, WELLS)).toEqual([{ left: 'c1', right: 'c0' }]);
  });

  it('falls back to the first columns when no name is shared', () => {
    const other = schema('d3', 'other', [col('c0', 'name', 'string')]);
    expect(defaultKeys(DAILY, other)).toEqual([{ left: 'c0', right: 'c0' }]);
  });
});

describe('candidateColumns and joinStep', () => {
  it('offers every column but the geometry, named apart from the columns here', () => {
    expect(candidateColumns(DAILY, WELLS)).toEqual([
      { column: 'c0', name: 'well_id (wells)', add: false },
      { column: 'c1', name: 'Oil (wells)', add: false },
      { column: 'c2', name: 'operator', add: false },
    ]);
  });

  it('records the ticked columns with their names, and nothing until one is ticked', () => {
    const form = initialJoin('d2', DAILY, WELLS);
    expect(joinStep(form)).toBeNull();
    const ticked = {
      ...form,
      columns: form.columns.map((c) => (c.column === 'c2' ? { ...c, add: true, name: ' Operator ' } : c)),
    };
    expect(joinStep(ticked)).toEqual({
      kind: 'join',
      datasetId: 'd2',
      keys: [{ left: 'c1', right: 'c0' }],
      columns: [{ column: 'c2', name: 'Operator' }],
    });
    expect(joinStep({ ...ticked, keys: [] })).toBeNull();
  });
});
