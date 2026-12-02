/**
 * The calculated-column dialog's form (FR-PRC-04, SAD decision D-21): a first value, then each
 * operation in turn, applied left to right, so `A − B × C` reads as `(A − B) × C`, as its
 * description writes it. Pure, so the dialog and the tests share its rules.
 */
import type { Calculation, CalculationOp, ColumnId, ColumnSchema, StepInput, TableSchema } from '@tw/model';
import { msg, t } from '@tw/ui-shell';

export type OperandForm = { kind: 'column'; column: ColumnId } | { kind: 'number'; text: string };

export interface CalculateForm {
  name: string;
  first: OperandForm;
  rest: { op: CalculationOp; operand: OperandForm }[];
}

export const OP_LABELS: Readonly<Record<CalculationOp, string>> = {
  add: msg('+ plus'),
  subtract: msg('− minus'),
  multiply: msg('× times'),
  divide: msg('÷ divided by'),
};

export type CalculateResult = { ok: true; step: StepInput } | { ok: false; message: string };

/** The columns a calculation can read: numbers. */
export function numberColumns(schema: TableSchema): ColumnSchema[] {
  return schema.columns.filter((c) => c.type.value === 'number' || c.type.value === 'integer');
}

/** Where the form starts: the first number column, no operation yet, no name. */
export function initialCalculate(schema: TableSchema): CalculateForm | null {
  const first = numberColumns(schema)[0];
  return first === undefined ? null : { name: '', first: { kind: 'column', column: first.id }, rest: [] };
}

const NUMBER = /^[-+]?(\d[\d,]*\.?\d*|\.\d+)(e[-+]?\d+)?$/i;

function operand(o: OperandForm): Calculation | string {
  if (o.kind === 'column') return { column: o.column };
  const text = o.text.trim();
  const n = Number(text.replace(/,/g, ''));
  if (text === '' || !NUMBER.test(text) || !Number.isFinite(n)) {
    return text === '' ? t('Enter a number.') : t('"{text}" is not a number.', { text });
  }
  return { value: n };
}

/** The step the form records, or what to fix first. */
export function calculateStep(f: CalculateForm): CalculateResult {
  if (f.name.trim() === '') return { ok: false, message: t('Name the new column.') };
  let e = operand(f.first);
  if (typeof e === 'string') return { ok: false, message: e };
  for (const { op, operand: o } of f.rest) {
    const right = operand(o);
    if (typeof right === 'string') return { ok: false, message: right };
    e = { op, left: e, right };
  }
  return { ok: true, step: { kind: 'calculate', name: f.name.trim(), expression: e } };
}
