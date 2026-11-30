import { describe, expect, it } from 'vitest';
import { detection, type ColumnSchema, type LogicalType, type TableSchema } from '@tw/model';
import { calculateStep, initialCalculate, numberColumns, type CalculateForm } from './calculate-form';

function col(id: string, name: string, type: LogicalType): ColumnSchema {
  return {
    id,
    name,
    sourceHeader: [name],
    sourceIndex: Number(id.slice(1)),
    type: detection(type, 'high', 'test', 'test'),
    role: detection<ColumnSchema['role']['value']>('measure', 'high', 'test', 'test'),
    unit: detection<string | null>(null, 'high', 'test', 'test'),
    quantity: null,
    nullMarkers: detection<string[]>([], 'high', 'test', 'test'),
  };
}

const SCHEMA: TableSchema = {
  datasetId: 'd1',
  name: 'wells',
  source: { fileId: 'f', fileName: 'wells.csv', format: 'csv' },
  rowCount: 10,
  columns: [
    col('c0', 'well_id', 'string'),
    col('c1', 'Oil', 'number'),
    col('c2', 'Gas', 'number'),
    col('c3', 'Wells', 'integer'),
  ],
  crs: null,
  geometryColumn: null,
  partial: false,
};

describe('numberColumns and initialCalculate', () => {
  it('reads number columns and starts from the first, with no name and no operation', () => {
    expect(numberColumns(SCHEMA).map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
    expect(initialCalculate(SCHEMA)).toEqual({ name: '', first: { kind: 'column', column: 'c1' }, rest: [] });
    expect(initialCalculate({ ...SCHEMA, columns: [col('c0', 'well_id', 'string')] })).toBeNull();
  });
});

describe('calculateStep', () => {
  const form = (patch: Partial<CalculateForm>): CalculateForm => ({
    name: ' GOR ',
    first: { kind: 'column', column: 'c2' },
    rest: [{ op: 'divide', operand: { kind: 'column', column: 'c1' } }],
    ...patch,
  });

  it('applies the operations left to right', () => {
    expect(
      calculateStep(form({ rest: [...form({}).rest, { op: 'multiply', operand: { kind: 'number', text: '1,000' } }] })),
    ).toEqual({
      ok: true,
      step: {
        kind: 'calculate',
        name: 'GOR',
        expression: {
          op: 'multiply',
          left: { op: 'divide', left: { column: 'c2' }, right: { column: 'c1' } },
          right: { value: 1000 },
        },
      },
    });
  });

  it('asks for a name and for numbers it can read', () => {
    expect(calculateStep(form({ name: '  ' }))).toEqual({ ok: false, message: 'Name the new column.' });
    expect(calculateStep(form({ first: { kind: 'number', text: '' } }))).toEqual({
      ok: false,
      message: 'Enter a number.',
    });
    expect(calculateStep(form({ rest: [{ op: 'add', operand: { kind: 'number', text: '1.2.3' } }] }))).toEqual({
      ok: false,
      message: '"1.2.3" is not a number.',
    });
    expect(calculateStep(form({ rest: [{ op: 'add', operand: { kind: 'number', text: '-2.5e3' } }] }))).toMatchObject({
      ok: true,
      step: { expression: { right: { value: -2500 } } },
    });
  });
});
