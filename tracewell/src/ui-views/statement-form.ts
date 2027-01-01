/**
 * The form of the view for emissions statements (SAD decision D-57): the emissions step that is
 * stated, who states it, and the columns that say which cargo each row is. Pure, so the view and the
 * tests share its rules: what the headers propose, what is still to fill in, the settings to ask for
 * and which cargoes get a statement. Who states the emissions is always asked, never assumed.
 */
import {
  CARGO_DETAILS,
  type CargoDetail,
  type CargoFigures,
  type CargoStatement,
  type ColumnId,
  type ColumnSchema,
  type EmissionStatements,
  type RowId,
  type StatementSettings,
  type Step,
  type StepId,
  type TableSchema,
} from '@tw/model';
import { msg, type Translate } from '@tw/ui-shell';
import { says } from './emission-form';

export interface StatementForm {
  /** The emissions step whose figures are stated. */
  step: StepId;
  reporter: string;
  /** The column that names each cargo; '' while it is still to choose. */
  cargo: ColumnId;
  details: Readonly<Partial<Record<CargoDetail, ColumnId>>>;
  /** The rows of the cargoes that get no statement although they could. */
  without: readonly RowId[];
}

/** A cargo that has a statement: none of its values is missing. */
export type StatedCargo = CargoStatement & { figures: CargoFigures };

/** What a statement says of its cargo, named in English; translated where it is shown. */
export const DETAIL_LABELS: Readonly<Record<CargoDetail, string>> = {
  vessel: msg('Vessel'),
  imo_number: msg('IMO number'),
  load_port: msg('Load port'),
  loaded_on: msg('Loaded on'),
  discharge_port: msg('Discharge port'),
  delivered_on: msg('Delivered on'),
};

/** The steps of a dataset that add up emissions, each with its place among them all. */
export function emissionSteps(
  steps: readonly Step[],
): { step: Extract<Step, { kind: 'cargo_emissions' }>; n: number }[] {
  return steps.flatMap((step, i) => (step.kind === 'cargo_emissions' ? [{ step, n: i + 1 }] : []));
}

/** The columns that can say something of a cargo. */
export function sayingColumns(schema: TableSchema): ColumnSchema[] {
  return schema.columns.filter((c) => c.type.value !== 'geometry');
}

const isText = (c: ColumnSchema) => c.type.value === 'string';
const isDate = (c: ColumnSchema) => c.type.value === 'date' || c.type.value === 'datetime';
/** Texts and numbers without a unit can be the name of something, such as a cargo's number. */
const canName = (c: ColumnSchema) => isText(c) || (!isDate(c) && c.type.value !== 'boolean' && c.unit.value === null);

const LOADED = /\b(load|lift)|\bb\/?l\b|bill of lading/;
const DELIVERED = /discharg|unload|deliver|receiv/;
/** A time that says something else than when the loading or the delivery was done. */
const OTHER_TIME =
  /start|commenc|begin|plan|sched|arriv|depart|sail|berth|window|laycan|\b(eta|etd|nor|due)\b|notice of readiness/;
/** What is said of a cargo or a ship besides its name. */
const NO_NAME = /type|grade|status|owner|operator|buyer|seller|receiver|shipper|agent|flag|class|remark|comment/;
const PLACE = /\b(port|terminal|plant|harbou?r|berth|jetty|point|place|at|to|from)\b/;

/** The columns that a header proposes for each detail; of several the first. */
const DETAILS: Readonly<Record<CargoDetail, (c: ColumnSchema) => boolean>> = {
  vessel: (c) => isText(c) && says(c, /\b(vessel|ship|tanker|carrier|lngc)\b/) && !says(c, NO_NAME),
  imo_number: (c) => canName(c) && says(c, /\bimo\b/),
  load_port: (c) =>
    isText(c) &&
    ((says(c, /\b(load|lift|export)/) && says(c, PLACE)) || says(c, /\b(origin|pol)\b/)) &&
    !says(c, NO_NAME),
  loaded_on: (c) => isDate(c) && says(c, LOADED) && !says(c, OTHER_TIME),
  discharge_port: (c) =>
    isText(c) &&
    ((says(c, /discharg|unload|deliver|receiving|\bimport/) && says(c, PLACE)) || says(c, /\b(destination|pod)\b/)) &&
    !says(c, NO_NAME),
  delivered_on: (c) => isDate(c) && says(c, DELIVERED) && !says(c, OTHER_TIME),
};

const CARGO = /\b(cargo|parcel|shipment|lifting)\b|\b(load|deliver)\w* (no|nr|num|id|ref)/;

/** The column proposed for the cargoes' names: one headed as such, else an ID that is no ship's, else the voyages'. */
function proposedCargoes(schema: TableSchema): ColumnId {
  const naming = sayingColumns(schema).filter((c) => canName(c) && !says(c, NO_NAME) && !says(c, /\bimo\b/));
  const named = naming.filter((c) => says(c, CARGO));
  const isId = (c: ColumnSchema) => c.role.value === 'id';
  const ofShip = (c: ColumnSchema) => says(c, /\b(vessel|ship|tanker|carrier|lngc|voyage)\b/);
  const cargo =
    named.find(isId) ??
    named[0] ??
    naming.find((c) => isId(c) && !ofShip(c)) ??
    naming.find((c) => says(c, /^voyage( (no|nr|num|number|id|ref)\.?)?$/));
  return cargo?.id ?? '';
}

/** Where the form starts: the last step that adds up emissions; null when there is none. */
export function initialStatements(schema: TableSchema, steps: readonly Step[]): StatementForm | null {
  const last = emissionSteps(steps).at(-1)?.step;
  if (last === undefined) return null;
  const cargo = proposedCargoes(schema);
  const details: Partial<Record<CargoDetail, ColumnId>> = {};
  for (const detail of CARGO_DETAILS) {
    const found = sayingColumns(schema).find((c) => c.id !== cargo && DETAILS[detail](c));
    if (found !== undefined) details[detail] = found.id;
  }
  return { step: last.id, reporter: '', cargo, details, without: [] };
}

/** The analyst's form on the output as it is now: a change of the steps may have taken its step or columns away. */
export function statementsOn(
  form: StatementForm,
  schema: TableSchema,
  steps: readonly Step[],
  proposed: StatementForm,
): StatementForm {
  const ids = new Set(sayingColumns(schema).map((c) => c.id));
  const kept = CARGO_DETAILS.flatMap((d) => {
    const id = form.details[d];
    return id !== undefined && ids.has(id) ? [[d, id] as const] : [];
  });
  return {
    ...form,
    step: emissionSteps(steps).some((x) => x.step.id === form.step) ? form.step : proposed.step,
    cargo: ids.has(form.cargo) ? form.cargo : proposed.cargo,
    details: Object.fromEntries(kept),
  };
}

/** What the form still lacks, one thing at a time; null when the statements can be made. */
export function statementsLack(f: StatementForm, t: Translate): string | null {
  if (f.cargo === '') return t('Choose the column that names each cargo.');
  if (f.reporter.trim() === '') return t('Type who states the emissions: the name of a company or a person.');
  return null;
}

/** The settings the form asks for, of some rows or of every row of the output. */
export function statementSettings(f: StatementForm, rows: RowId[] | null): StatementSettings {
  const given = CARGO_DETAILS.flatMap((d) => {
    const id = f.details[d];
    return id === undefined ? [] : [[d, id] as const];
  });
  return { step: f.step, reporter: f.reporter.trim(), cargo: f.cargo, details: Object.fromEntries(given), rows };
}

/** Whether statements are those the form asks for now. */
export function areAsked(f: StatementForm, asked: StatementSettings): boolean {
  return JSON.stringify(statementSettings(f, asked.rows)) === JSON.stringify(asked);
}

const isStated = (c: CargoStatement): c is StatedCargo => c.figures !== null;

/** The cargoes that get a statement: those with all their values, but for the ones taken out. */
export function statedCargoes(f: StatementForm, made: EmissionStatements): StatedCargo[] {
  return made.cargoes.filter(isStated).filter((c) => !f.without.includes(c.row));
}

/** The rows taken out once a cargo is chosen, or is not. */
export function chooseCargo(f: StatementForm, row: RowId, chosen: boolean): RowId[] {
  const others = f.without.filter((r) => r !== row);
  return chosen ? others : [...others, row];
}

/** The cargoes that several of the statements name, such as one whose row was sent twice. */
export function namedTwice(cargoes: readonly CargoStatement[]): { cargo: string; rows: RowId[] }[] {
  const rows = new Map<string, RowId[]>();
  for (const c of cargoes) rows.set(c.cargo, [...(rows.get(c.cargo) ?? []), c.row]);
  return [...rows].flatMap(([cargo, of]) => (of.length > 1 ? [{ cargo, rows: of }] : []));
}

/** What the statements come to in all, and for each MMBtu that their cargoes delivered. */
export function sumOf(cargoes: readonly StatedCargo[]): { co2e: number; energy: number; intensity: number } {
  const co2e = cargoes.reduce((sum, c) => sum + c.figures.co2e, 0);
  const energy = cargoes.reduce((sum, c) => sum + c.figures.energy, 0);
  return { co2e, energy, intensity: energy === 0 ? 0 : (co2e * 1000) / energy };
}

/** The column behind a cell that keeps a cargo from its figures, where the output still has it under that name. */
export function gapColumn(made: EmissionStatements, column: string, schema: TableSchema): ColumnId | null {
  const { delivered, loaded, sources, shrinkage } = made.emissions;
  const read = [
    made.settings.cargo,
    delivered.energy,
    delivered.mass,
    loaded,
    ...[...sources.map((x) => x.from), shrinkage?.transmission, shrinkage?.liquefaction].map((x) =>
      x !== undefined && 'column' in x ? x.column : undefined,
    ),
  ];
  return schema.columns.find((c) => c.name === column && read.includes(c.id))?.id ?? null;
}
