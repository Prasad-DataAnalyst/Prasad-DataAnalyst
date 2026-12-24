/**
 * Gas properties (SAD decision D-53): columns of the calorific value, the density, the Wobbe index
 * and what they are made from, calculated for each row from the gas's composition by ISO
 * 6976:2016 (the gas module). A working step, as a calculation is. The composition is read only as
 * mole fractions: a column whose name or header states mass fractions is refused, and one that
 * states volume fractions is read as mole fractions and named in what the step says of its rows. The
 * reference temperatures are the user's choice and must be the ones the dataset works to, where
 * its conventions set them (FR-CNV-03). The native engine (gas_step.rs) follows the same rules in
 * the same order, with the same messages.
 */
import {
  COMBUSTION_TEMPERATURES,
  EngineError,
  GAS_PROPERTIES,
  GAS_SHARE_UNITS,
  MAX_GAS_TOLERANCE,
  METERING_TEMPERATURES,
  canonicalNumber,
  gasPropertyUnit,
  referenceTemperatureText,
  statedBasis,
  tx,
  typeWord,
  userDetection,
  type AuditSeq,
  type CellValue,
  type ColumnId,
  type ColumnRole,
  type ColumnSchema,
  type Conventions,
  type FractionBasis,
  type GasProperty,
  type GasShareUnit,
  type GasSummary,
  type LogicalType,
  type Msg,
  type StepId,
  type StepInput,
  type TableSchema,
} from '@tw/model';
import { GAS_DATA, GasCalculator, type GasRow } from '@tw/gas';
import type { DerivedColumn, View } from '@tw/table';
import { getUnit } from '@tw/units';

export type GasStep = Extract<StepInput, { kind: 'gas_properties' }>;

/** What the step needs: its component columns, each with what takes its values to mol%, and the method. */
export interface GasPlan {
  sources: { column: ColumnSchema; unit: GasShareUnit }[];
  /** The names of the columns that state volume fractions. */
  byVolume: string[];
  /** The properties of one row, whose values `get` gives. */
  row(get: (c: ColumnId) => CellValue): GasRow;
}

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

/** What a column's fractions are of: as its name says, which a user may have corrected, or else its header. */
function basisOf(c: ColumnSchema): FractionBasis | null {
  return statedBasis(c.name) ?? statedBasis(c.sourceHeader.join(' '));
}

/** A mole fraction in the unit of its column, in mol%. */
function toPercent(v: number, unit: GasShareUnit): number {
  return unit === '%' ? v : unit === 'fraction' ? v * 100 : v / 10_000;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const written = (v: unknown) => (v === undefined ? 'undefined' : JSON.stringify(v));

/** The column ID of a gas property's column: the first component's column, and its name. */
export function gasColumnId(first: ColumnId, name: string): ColumnId {
  return `${first}~${`gas_${name}`.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

/** The component columns of a step in its order, checked against the working view so far. */
function gasSources(s: GasStep, schema: TableSchema): Pick<GasPlan, 'sources' | 'byVolume'> {
  const listed = s.components as unknown;
  if (
    !Array.isArray(listed) ||
    !listed.every((c) => isObject(c) && typeof c['component'] === 'string' && typeof c['column'] === 'string')
  ) {
    throw invalid(
      tx`The composition is not a list of columns and their components.`,
      tx`Give each column of the composition its component.`,
    );
  }
  if (s.components.length === 0) {
    throw invalid(tx`The step names no column of the composition.`, tx`Give at least one column its component.`);
  }
  if (s.unit !== undefined && !GAS_SHARE_UNITS.includes(s.unit)) {
    throw invalid(
      tx`The unit of the columns without one is given as ${written(s.unit)}, which is not %, fraction or ppm.`,
      tx`Choose %, fraction or ppm.`,
    );
  }
  const sources: GasPlan['sources'] = [];
  const byVolume: string[] = [];
  let without = false;
  for (const { component, column } of s.components) {
    if (!GAS_DATA.components.some((c) => c.id === component)) {
      throw invalid(
        tx`There is no component ${component} in the data of ${GAS_DATA.standard}.`,
        tx`Choose a listed component.`,
      );
    }
    const c = findColumn(schema, column);
    if (c.type.value !== 'number' && c.type.value !== 'integer') {
      throw invalid(
        tx`${c.name} holds ${typeWord(c.type.value)} values, and a composition is made of numbers.`,
        tx`Choose a number column, or change the column type first.`,
      );
    }
    if (sources.some((x) => x.column.id === c.id)) {
      throw invalid(tx`${c.name} is given a component twice.`, tx`Give each column one component.`);
    }
    const basis = basisOf(c);
    if (basis === 'mass') {
      throw invalid(
        tx`${c.name} states mass fractions, and the properties are calculated from mole fractions.`,
        tx`Choose columns of mole fractions. If the header is wrong, rename the column so that its name says mol%.`,
      );
    }
    const unit = c.unit.value;
    if (unit !== null && !(GAS_SHARE_UNITS as readonly string[]).includes(unit)) {
      throw invalid(
        tx`${c.name} is in ${unit}, which is not a unit of mole fractions.`,
        tx`Choose a column in %, fraction or ppm, or correct its unit first.`,
      );
    }
    if (unit === null && s.unit === undefined) {
      throw invalid(
        tx`${c.name} has no unit, and the step does not say what the columns without one hold.`,
        tx`Say whether they hold %, fraction or ppm, or set the column unit first.`,
      );
    }
    if (unit === null) without = true;
    if (basis === 'volume') byVolume.push(c.name);
    sources.push({ column: c, unit: (unit ?? s.unit) as GasShareUnit });
  }
  if (s.unit !== undefined && !without) {
    throw invalid(
      tx`Every column of the composition has a unit, so the step cannot give one for those without.`,
      tx`Leave the unit out.`,
    );
  }
  return { sources, byVolume };
}

/** Checks the columns a step adds: their properties, names and IDs. */
function checkColumns(s: GasStep, schema: TableSchema, first: ColumnId): void {
  const listed = s.columns as unknown;
  if (
    !Array.isArray(listed) ||
    !listed.every((c) => isObject(c) && typeof c['property'] === 'string' && typeof c['name'] === 'string')
  ) {
    throw invalid(
      tx`The new columns are not a list of properties and names.`,
      tx`Choose the properties to calculate, and name the column of each.`,
    );
  }
  if (s.columns.length === 0) {
    throw invalid(tx`The step calculates no property.`, tx`Choose at least one property.`);
  }
  const made: { property: GasProperty; name: string; id: ColumnId }[] = [];
  for (const { property, name: text } of s.columns) {
    if (!GAS_PROPERTIES.includes(property)) {
      throw invalid(tx`There is no gas property ${property}.`, tx`Choose a listed property.`);
    }
    const name = text.trim();
    if (name === '') throw invalid(tx`One of the new columns has no name.`, tx`Type a name for each new column.`);
    if (schema.columns.some((c) => c.name === name)) {
      throw invalid(tx`There is already a column named ${name}.`, tx`Choose another name.`);
    }
    if (made.some((m) => m.name === name)) {
      throw invalid(tx`Two of the new columns are named ${name}.`, tx`Give each new column its own name.`);
    }
    const same = made.find((m) => m.property === property);
    if (same !== undefined) {
      throw invalid(
        tx`${same.name} and ${name} would hold the same property.`,
        tx`Calculate each property in one column.`,
      );
    }
    const id = gasColumnId(first, name);
    const other = schema.columns.find((c) => c.id === id) ?? made.find((m) => m.id === id);
    if (other !== undefined) {
      throw invalid(tx`${name} would have the same column ID as ${other.name}.`, tx`Choose another name.`);
    }
    made.push({ property, name, id });
  }
}

/** Checks a gas-properties step against the working view so far (validateStep). */
export function gasPlanFor(s: GasStep, schema: TableSchema): GasPlan {
  const { sources, byVolume } = gasSources(s, schema);
  if (!COMBUSTION_TEMPERATURES.includes(s.combustionTemperature)) {
    throw invalid(
      tx`The combustion reference temperature ${written(s.combustionTemperature)} is not one of ${COMBUSTION_TEMPERATURES.join(', ')}.`,
      tx`Choose a reference temperature that ${GAS_DATA.standard} lists.`,
    );
  }
  if (!METERING_TEMPERATURES.includes(s.meteringTemperature)) {
    throw invalid(
      tx`The metering reference temperature ${written(s.meteringTemperature)} is not one of ${METERING_TEMPERATURES.join(', ')}.`,
      tx`Choose a reference temperature that ${GAS_DATA.standard} lists.`,
    );
  }
  if (typeof s.tolerance !== 'number' || !(s.tolerance >= 0 && s.tolerance <= MAX_GAS_TOLERANCE)) {
    throw invalid(
      tx`The tolerance of the total is not a number from 0 to ${MAX_GAS_TOLERANCE}.`,
      tx`Type how many mol% a total may differ from 100 %, such as 1.`,
    );
  }
  checkColumns(s, schema, (sources[0] as GasPlan['sources'][number]).column.id);
  const calculator = new GasCalculator(
    s.components.map((c) => c.component),
    s.combustionTemperature,
    s.meteringTemperature,
    s.tolerance,
  );
  const row = (get: (c: ColumnId) => CellValue) =>
    calculator.row(
      sources.map(({ column, unit }) => {
        const v = get(column.id);
        return typeof v === 'number' ? toPercent(v, unit) : null;
      }),
    );
  return { sources, byVolume, row };
}

/** A reference temperature of a step that the conventions set otherwise: which, the step's and theirs. */
export interface GasConventionClash {
  what: 'combustion' | 'metering';
  step: number;
  convention: number;
}

/** The first reference temperature of a step that differs from the one the conventions set. */
export function gasConventionClash(s: GasStep, conventions: Conventions): GasConventionClash | null {
  const { combustionTemperature: burned, meteringTemperature: metered } = conventions;
  if (burned !== null && burned !== s.combustionTemperature) {
    return { what: 'combustion', step: s.combustionTemperature, convention: burned };
  }
  if (metered !== null && metered !== s.meteringTemperature) {
    return { what: 'metering', step: s.meteringTemperature, convention: metered };
  }
  return null;
}

/** Refuses a step at other reference temperatures than the dataset works to (FR-CNV-03). */
export function requireGasConventions(s: GasStep, conventions: Conventions): void {
  const clash = gasConventionClash(s, conventions);
  if (clash === null) return;
  const [step, convention] = [referenceTemperatureText(clash.step), referenceTemperatureText(clash.convention)];
  throw invalid(
    clash.what === 'combustion'
      ? tx`The dataset works to a combustion reference temperature of ${convention}, and this step has ${step}.`
      : tx`The dataset works to a metering reference temperature of ${convention}, and this step has ${step}.`,
    tx`Choose ${convention}, or change the conventions the dataset works to first.`,
  );
}

/** What the step makes of the rows of `view`, as previews, results and the audit log state it. */
export function gasSummary(view: View, plan: GasPlan): GasSummary {
  const out: GasSummary = {
    standard: GAS_DATA.standard,
    dataVersion: GAS_DATA.version,
    rows: view.rowCount,
    calculated: 0,
    empty: 0,
    negative: 0,
    outside: 0,
    firstOutside: null,
    largest: null,
    blanks: 0,
    compressed: 0,
    byVolume: plan.byVolume,
  };
  for (const r of view.rows()) {
    const row = plan.row((c) => view.value(r, c));
    if (row.kind !== 'calculated') {
      out[row.kind]++;
      if (row.kind === 'outside') out.firstOutside ??= { row: r, total: Math.min(row.total, Number.MAX_VALUE) };
      continue;
    }
    out.calculated++;
    out.blanks += row.blanks;
    if (row.values.compression_factor === null) out.compressed++;
    const difference = Math.abs(row.total - 100);
    if (out.largest === null || difference > out.largest) out.largest = difference;
  }
  return out;
}

/** A total as a message writes it: to four decimals. */
function totalText(total: number): string {
  return canonicalNumber(total < 1e9 ? Math.round(total * 10_000) / 10_000 : total);
}

/** Refuses a step that would give no row a property: its columns or their units are not what it takes them for. */
export function requireCalculated(g: GasSummary, s: GasStep): void {
  if (g.rows === 0 || g.calculated > 0) return;
  if (g.firstOutside === null) {
    throw invalid(
      tx`No row has a composition: ${g.empty} without any component and ${g.negative} with a negative value.`,
      tx`Choose the columns that hold the gas's composition.`,
    );
  }
  throw invalid(
    tx`No row's components add up to within ${canonicalNumber(s.tolerance)} mol% of 100 %: row ${g.firstOutside.row + 1} adds up to ${totalText(g.firstOutside.total)} %.`,
    tx`Check that every component has its column, and the unit of each column: fractions add up to 1, percentages to 100.`,
  );
}

/** The columns a step adds, in its order. */
export function gasDerived(step: GasStep & { id: StepId; seq: AuditSeq }, plan: GasPlan): DerivedColumn[] {
  const first = (plan.sources[0] as GasPlan['sources'][number]).column;
  const reads = plan.sources.map((s) => s.column.id);
  return step.columns.map(({ property, name }) => {
    const unit = gasPropertyUnit(property, step.meteringTemperature);
    const schema: ColumnSchema = {
      id: gasColumnId(first.id, name.trim()),
      name: name.trim(),
      sourceHeader: [],
      sourceIndex: first.sourceIndex,
      type: userDetection<LogicalType>('number', step.seq),
      role: userDetection<ColumnRole>('measure', step.seq),
      unit: userDetection<string | null>(unit, step.seq),
      quantity: unit === null ? null : (getUnit(unit)?.quantity ?? null),
      nullMarkers: userDetection<string[]>([], step.seq),
      derivedFrom: { column: first.id, step: step.id },
    };
    return {
      schema,
      reads,
      compute: (get, r) => {
        const row = plan.row((c) => get(c, r));
        if (property !== 'total') return row.kind === 'calculated' ? row.values[property] : null;
        return row.kind === 'empty' || !Number.isFinite(row.total) ? null : row.total;
      },
    };
  });
}

/** The step in plain language, with its template for the interface to translate. */
export function describeGas(s: GasStep, schema: TableSchema): Msg {
  const names = s.columns.map((c) => c.name.trim()).join(', ');
  const from = s.components.map((c) => schema.columns.find((x) => x.id === c.column)?.name ?? c.column).join(', ');
  const [burned, metered] = [s.combustionTemperature, s.meteringTemperature].map(referenceTemperatureText);
  return tx`Calculate ${names} by ${GAS_DATA.standard} from the mole fractions in ${from}, with combustion at ${burned ?? ''} and metering at ${metered ?? ''} and ${canonicalNumber(GAS_DATA.pressure)} kPa, where they add up to within ${canonicalNumber(s.tolerance)} mol% of 100 %`;
}
