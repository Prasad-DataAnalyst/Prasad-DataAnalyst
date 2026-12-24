/**
 * Calculated columns (FR-PRC-04, SAD decision D-21): a column computed from number columns and
 * numbers with + − × ÷, nested as the calculation says. Its unit follows from the units it reads,
 * by rules that never guess: values are added only in one unit; a difference of two temperatures
 * or pressures is in the difference unit; scaling by a number keeps the unit. An operation on a
 * missing value, a division by zero or a result too large for a double gives no value. The native
 * engine (calculate.rs) follows the same rules in the same order, with the same messages.
 */
import {
  EngineError,
  MAX_CALCULATION_OPS,
  canonicalNumber,
  standardConditionsText,
  userDetection,
  type AuditSeq,
  type CellValue,
  type Calculation,
  type CalculationOp,
  type ColumnId,
  type ColumnRole,
  type ColumnSchema,
  type LogicalType,
  type QuantityKind,
  type StandardConditions,
  type StepId,
  type StepInput,
  type TableSchema,
  tx,
  typeWord,
  type Msg,
} from '@tw/model';
import { getUnit, quantityText, sameFamily } from '@tw/units';

export type CalculateStep = Extract<StepInput, { kind: 'calculate' }>;

const OPS: readonly CalculationOp[] = ['add', 'subtract', 'multiply', 'divide'];
const SYMBOL: Readonly<Record<CalculationOp, string>> = { add: '+', subtract: '−', multiply: '×', divide: '÷' };

/** The unit of a temperature or pressure reading's differences, where the registry has one. */
const DIFFERENCE_UNIT: Readonly<Record<string, string>> = {
  K: 'delta_K',
  degC: 'delta_degC',
  degF: 'delta_degF',
  kPa: 'delta_kPa',
  psia: 'delta_psi',
  psi: 'delta_psi',
  kPag: 'delta_kPa',
  psig: 'delta_psi',
};

/** The quantity of the differences of each quantity of readings. */
const DIFFERENCE_OF: Readonly<Partial<Record<QuantityKind, QuantityKind>>> = {
  temperature: 'temperature_diff',
  pressure_abs: 'pressure_diff',
  pressure_gauge: 'pressure_diff',
};

function invalid(message: string | Msg, fix: string | Msg): EngineError {
  return new EngineError('INVALID_INPUT', message, fix);
}

function findColumn(schema: TableSchema, id: ColumnId): ColumnSchema {
  const c = schema.columns.find((x) => x.id === id);
  if (c === undefined) {
    throw new EngineError('NOT_FOUND', tx`There is no column ${id} at this step.`, tx`Choose a listed column.`);
  }
  return c;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function has(v: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(v, key);
}

/** The column ID of a calculated column: the first column it reads, and its name. */
export function calculatedColumnId(first: ColumnId, name: string): ColumnId {
  return `${first}~${`calc_${name}`.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

/** The columns a calculation reads, left to right, each once. */
export function calculationColumns(e: Calculation): ColumnId[] {
  const out: ColumnId[] = [];
  const walk = (x: Calculation) => {
    if ('op' in x) {
      walk(x.left);
      walk(x.right);
    } else if ('column' in x && !out.includes(x.column)) out.push(x.column);
  };
  walk(e);
  return out;
}

/** A calculation with each column renamed, as a recipe maps its columns. */
export function mapCalculation(e: Calculation, f: (c: ColumnId) => ColumnId): Calculation {
  if ('op' in e) return { op: e.op, left: mapCalculation(e.left, f), right: mapCalculation(e.right, f) };
  if ('column' in e) return { column: f(e.column) };
  return { value: e.value };
}

/** A calculation in plain language: names, numbers and + − × ÷, inner operations in parentheses. */
export function calculationText(e: Calculation, schema: TableSchema): string {
  if ('op' in e) {
    const side = (x: Calculation) => ('op' in x ? `(${calculationText(x, schema)})` : calculationText(x, schema));
    return `${side(e.left)} ${SYMBOL[e.op]} ${side(e.right)}`;
  }
  if ('column' in e) return schema.columns.find((c) => c.id === e.column)?.name ?? e.column;
  return canonicalNumber(e.value);
}

/** A part of a calculation as a message names it: an operation in parentheses. */
function partText(e: Calculation, schema: TableSchema): string {
  return 'op' in e ? `(${calculationText(e, schema)})` : calculationText(e, schema);
}

/** Checks the calculation's shape: columns of numbers, finite numbers, known operations. */
function checkShape(e: unknown, schema: TableSchema, ops: { n: number }): void {
  if (!isObject(e)) {
    throw invalid(
      tx`A part of the calculation is not a column, a number or an operation on two parts.`,
      tx`Build the calculation from columns, numbers and operations.`,
    );
  }
  if (has(e, 'op')) {
    ops.n += 1;
    if (ops.n > MAX_CALCULATION_OPS) {
      throw invalid(
        tx`The calculation has more than ${MAX_CALCULATION_OPS} operations.`,
        tx`Split it into calculated columns that build on each other.`,
      );
    }
    if (!(OPS as readonly unknown[]).includes(e.op)) {
      throw invalid(
        tx`The operation ${e.op === undefined ? 'undefined' : JSON.stringify(e.op)} is not add, subtract, multiply or divide.`,
        tx`Choose an operation.`,
      );
    }
    checkShape(e.left, schema, ops);
    checkShape(e.right, schema, ops);
    return;
  }
  if (has(e, 'column')) {
    const c = findColumn(schema, typeof e.column === 'string' ? e.column : String(e.column));
    if (c.type.value !== 'number' && c.type.value !== 'integer') {
      throw invalid(
        tx`${c.name} holds ${typeWord(c.type.value)} values, and a calculation reads numbers.`,
        tx`Choose a number column.`,
      );
    }
    return;
  }
  if (has(e, 'value')) {
    if (typeof e.value !== 'number' || !Number.isFinite(e.value)) {
      throw invalid(
        tx`${e.value === undefined ? 'undefined' : JSON.stringify(e.value)} is not a number.`,
        tx`Type a number.`,
      );
    }
    return;
  }
  throw invalid(
    tx`A part of the calculation is not a column, a number or an operation on two parts.`,
    tx`Build the calculation from columns, numbers and operations.`,
  );
}

/** What a part of a calculation is measured in: a plain number, a unit, or no unit. */
type Measure = { kind: 'number' } | { kind: 'unit'; code: string | null };

const NUMBER: Measure = { kind: 'number' };

function quantityOf(code: string): QuantityKind | null {
  return getUnit(code)?.quantity ?? null;
}

function isReading(q: QuantityKind | null): q is 'temperature' | 'pressure_abs' | 'pressure_gauge' {
  return q !== null && DIFFERENCE_OF[q] !== undefined;
}

/** The fix for a difference in another unit than its reading's. */
function scaleFix(reading: string, q: QuantityKind): Msg {
  const d = DIFFERENCE_UNIT[reading];
  if (d !== undefined) return tx`Convert the difference to ${d} first.`;
  return q === 'pressure_gauge'
    ? tx`Convert the pressure to kPag or psig first.`
    : tx`Convert the pressure to kPa or psia first.`;
}

function addedUnit(
  op: 'add' | 'subtract',
  a: Calculation,
  b: Calculation,
  ua: Measure,
  ub: Measure,
  schema: TableSchema,
): Measure {
  if (ua.kind === 'number') return ub;
  if (ub.kind === 'number') return ua;
  const verbed = op === 'add' ? 'added' : 'subtracted';
  const [ta, tb] = [partText(a, schema), partText(b, schema)];
  const phrase = (u: string | null) => (u === null ? 'has no unit' : `is in ${u}`);
  const [u, v] = [ua.code, ub.code];
  if (u === null && v === null) return { kind: 'unit', code: null };
  if (u === null || v === null) {
    throw invalid(
      tx`${ta} ${phrase(u)} and ${tb} ${phrase(v)}: they cannot be ${verbed}.`,
      tx`Set the unit of the column that has none first.`,
    );
  }
  const [qu, qv] = [quantityOf(u), quantityOf(v)];
  if (u === v) {
    if (op === 'subtract' && isReading(qu)) {
      const d = DIFFERENCE_UNIT[u];
      if (d !== undefined) return { kind: 'unit', code: d };
      throw invalid(
        tx`A difference of two ${quantityText(qu)} values in ${u} has no unit in the registry.`,
        qu === 'pressure_gauge' ? tx`Convert both to kPag or psig first.` : tx`Convert both to kPa or psia first.`,
      );
    }
    return { kind: 'unit', code: u };
  }
  if (qu === null || qv === null) {
    throw invalid(
      tx`${ta} is in ${u} and ${tb} is in ${v}: they cannot be ${verbed}.`,
      tx`Calculate with values in one unit.`,
    );
  }
  if (isReading(qu) && DIFFERENCE_OF[qu] === qv) {
    if (DIFFERENCE_UNIT[u] === v) return { kind: 'unit', code: u };
    throw invalid(
      tx`${ta} is in ${u} and ${tb} is in ${v}: the difference must match the unit of the ${quantityText(qu)}.`,
      scaleFix(u, qu),
    );
  }
  if (isReading(qv) && DIFFERENCE_OF[qv] === qu) {
    if (op === 'subtract') {
      throw invalid(
        tx`${ta} measures ${quantityText(qu)} and ${tb} measures ${quantityText(qv)}: a reading cannot be subtracted from a difference.`,
        tx`Subtract the difference from the reading instead.`,
      );
    }
    if (DIFFERENCE_UNIT[v] === u) return { kind: 'unit', code: v };
    throw invalid(
      tx`${ta} is in ${u} and ${tb} is in ${v}: the difference must match the unit of the ${quantityText(qv)}.`,
      scaleFix(v, qv),
    );
  }
  if ((qu === 'pressure_abs' && qv === 'pressure_gauge') || (qu === 'pressure_gauge' && qv === 'pressure_abs')) {
    throw invalid(
      tx`${ta} is in ${u} and ${tb} is in ${v}: absolute and gauge pressures differ by the atmospheric pressure, which the data does not give.`,
      tx`Calculate with pressures of one kind.`,
    );
  }
  if (sameFamily(qu, qv)) {
    throw invalid(
      tx`${ta} is in ${u} and ${tb} is in ${v}: they cannot be ${verbed} until one is converted.`,
      tx`Convert one of them to the other's unit first.`,
    );
  }
  throw invalid(
    tx`${ta} measures ${quantityText(qu)} and ${tb} measures ${quantityText(qv)}: they cannot be ${verbed}.`,
    tx`Calculate with values of one quantity.`,
  );
}

function multipliedUnit(op: 'multiply' | 'divide', ua: Measure, ub: Measure): Measure {
  if (ua.kind === 'number' && ub.kind === 'number') return NUMBER;
  // Scaling by a number keeps the unit; to change the unit, a conversion step is the way.
  if (ub.kind === 'number') return ua;
  if (ua.kind === 'number') return op === 'multiply' ? ub : { kind: 'unit', code: null };
  const [u, v] = [ua.code, ub.code];
  if (u === null || v === null) return { kind: 'unit', code: null };
  // A fraction (factor 1) scales without changing the unit.
  if (v === 'fraction') return { kind: 'unit', code: u };
  if (u === 'fraction' && op === 'multiply') return { kind: 'unit', code: v };
  // Any other product or ratio of two units has no unit in the registry.
  return { kind: 'unit', code: null };
}

function measureOf(e: Calculation, schema: TableSchema): Measure {
  if ('op' in e) {
    const [ua, ub] = [measureOf(e.left, schema), measureOf(e.right, schema)];
    return e.op === 'add' || e.op === 'subtract'
      ? addedUnit(e.op, e.left, e.right, ua, ub, schema)
      : multipliedUnit(e.op, ua, ub);
  }
  if ('column' in e) return { kind: 'unit', code: findColumn(schema, e.column).unit.value };
  return NUMBER;
}

/** The unit of a calculation's result (null for none), refusing what has no meaning. */
export function calculationUnit(e: Calculation, schema: TableSchema): string | null {
  const m = measureOf(e, schema);
  return m.kind === 'unit' ? m.code : null;
}

/** Checks a calculation against the working view (validateStep). */
export function validateCalculation(s: CalculateStep, schema: TableSchema): void {
  if (typeof s.name !== 'string' || s.name.trim() === '') {
    throw invalid(tx`Name the calculated column.`, tx`Type a name for the new column.`);
  }
  const name = s.name.trim();
  if (schema.columns.some((c) => c.name === name)) {
    throw invalid(tx`There is already a column named ${name}.`, tx`Choose another name.`);
  }
  checkShape(s.expression as unknown, schema, { n: 0 });
  const first = calculationColumns(s.expression)[0];
  if (first === undefined) {
    throw invalid(tx`A calculated column reads at least one column.`, tx`Use a column in the calculation.`);
  }
  // One calculation never mixes standard conditions (FR-CNV-03): neither standard volumes at two,
  // nor a volume at one with a calorific value by a volume at another (SAD decision D-53).
  const conditions: [StandardConditions, string][] = [];
  for (const id of calculationColumns(s.expression)) {
    const c = findColumn(schema, id);
    const at = (c.unit.value === null ? undefined : getUnit(c.unit.value))?.convention ?? null;
    if (at !== null && at !== 'gauge' && !conditions.some(([k]) => k === at)) conditions.push([at, c.name]);
  }
  const [a, b] = conditions;
  if (a !== undefined && b !== undefined) {
    throw invalid(
      tx`${a[1]} is at ${standardConditionsText(a[0])} and ${b[1]} at ${standardConditionsText(b[0])}: one calculation cannot mix standard conditions.`,
      tx`Calculate with values at one set of conditions.`,
    );
  }
  calculationUnit(s.expression, schema);
  const id = calculatedColumnId(first, name);
  const other = schema.columns.find((c) => c.id === id);
  if (other !== undefined) {
    throw invalid(tx`${name} would have the same column ID as ${other.name}.`, tx`Choose another name.`);
  }
}

/** A calculation in plain language (describeStep). */
export function describeCalculation(s: CalculateStep, schema: TableSchema): Msg {
  const unit = (() => {
    try {
      return calculationUnit(s.expression, schema);
    } catch {
      return null;
    }
  })();
  const name = s.name.trim();
  const expression = calculationText(s.expression, schema);
  return unit === null
    ? tx`Calculate ${name} = ${expression} (no unit)`
    : tx`Calculate ${name} = ${expression} (${unit})`;
}

/**
 * The value of a calculation for one row: no value when any value it reads is missing, when it
 * divides by zero or when a result is not a finite double; zero is always +0.
 */
export function evaluateCalculation(e: Calculation, get: (c: ColumnId) => CellValue): number | null {
  if (!('op' in e)) {
    if ('column' in e) {
      const v = get(e.column);
      return typeof v === 'number' ? v : null;
    }
    return e.value;
  }
  const l = evaluateCalculation(e.left, get);
  if (l === null) return null;
  const r = evaluateCalculation(e.right, get);
  if (r === null) return null;
  let out: number;
  switch (e.op) {
    case 'add':
      out = l + r;
      break;
    case 'subtract':
      out = l - r;
      break;
    case 'multiply':
      out = l * r;
      break;
    case 'divide':
      if (r === 0) return null;
      out = l / r;
      break;
  }
  if (!Number.isFinite(out)) return null;
  return out === 0 ? 0 : out;
}

/** The schema of a calculated column, made by step `step` of entry `seq`. */
export function calculatedSchema(s: CalculateStep, schema: TableSchema, step: StepId, seq: AuditSeq): ColumnSchema {
  const name = s.name.trim();
  const first = findColumn(schema, calculationColumns(s.expression)[0] ?? '');
  const unit = calculationUnit(s.expression, schema);
  return {
    id: calculatedColumnId(first.id, name),
    name,
    sourceHeader: [],
    sourceIndex: first.sourceIndex,
    type: userDetection<LogicalType>('number', seq),
    role: userDetection<ColumnRole>('measure', seq),
    unit: userDetection<string | null>(unit, seq),
    quantity: unit === null ? null : quantityOf(unit),
    nullMarkers: userDetection<string[]>([], seq),
    derivedFrom: { column: first.id, step },
  };
}
