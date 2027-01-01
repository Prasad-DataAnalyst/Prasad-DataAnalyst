/**
 * Emissions statements of LNG cargoes (SAD decision D-57): the figures of each cargo by an emissions
 * step of the dataset, with what its columns say of it and the values changed by hand behind them.
 * The step's cells are read as the step reads them, before it and every step after it, and only the
 * rows left in the output have a statement. The native engine (statement.rs) reads in the same order
 * and refuses with the same texts.
 */
import { listEmissionFactors } from '@tw/emissions';
import type { StatementData } from '@tw/export';
import {
  CARGO_DETAILS,
  MAX_STATEMENTS,
  MAX_STATEMENT_REPORTER,
  tx,
  type CargoChange,
  type CargoDetail,
  type CargoStatement,
  type CellValue,
  type ColumnId,
  type ColumnSchema,
  type EmissionSettings,
  type RowId,
  type StatementRequest,
  type StatementSettings,
} from '@tw/model';
import { buildWorkingView, cargoFigures, emissionPlanFor, readCargo } from '@tw/steps';
import type { View } from '@tw/table';
import { cellText } from './compare';
import { datasetOf } from './decisions';
import type { JobContext } from './jobs';
import { invalid } from './report-rows';
import type { DatasetState, ProjectState } from './state';
import { outputView } from './views';
import { requireVisibleColumn } from './windows';

const isRow = (x: unknown): x is RowId => Number.isSafeInteger(x) && (x as number) >= 0;

/** The settings of a request, checked for their form. */
function readSettings(raw: unknown): StatementSettings {
  const { step, reporter, cargo, details, rows } = (raw ?? {}) as Partial<Record<keyof StatementSettings, unknown>>;
  if (typeof step !== 'string') {
    throw invalid(
      tx`The statements do not say which step they follow.`,
      tx`Choose a step that adds up the emissions of the cargoes.`,
    );
  }
  const name = typeof reporter === 'string' ? reporter.trim() : '';
  if (name === '' || [...name].length > MAX_STATEMENT_REPORTER) {
    throw invalid(
      tx`The statements do not say who states the emissions, in 1 to ${MAX_STATEMENT_REPORTER} characters.`,
      tx`Type the name of the company or the person who states them.`,
    );
  }
  if (typeof cargo !== 'string') {
    throw invalid(
      tx`The statements do not say which column names each cargo.`,
      tx`Choose the column of the cargoes' numbers or names.`,
    );
  }
  const given = typeof details === 'object' && details !== null && !Array.isArray(details) ? details : null;
  const known = (id: string) => (CARGO_DETAILS as readonly string[]).includes(id);
  if (given === null || !Object.entries(given).every(([id, c]) => known(id) && typeof c === 'string')) {
    throw invalid(
      tx`The details of the cargoes are not each given by a column.`,
      tx`Give a column for any of ${CARGO_DETAILS.join(', ')}.`,
    );
  }
  if (rows !== null && !(Array.isArray(rows) && rows.every(isRow))) {
    throw invalid(
      tx`The cargoes of the statements are not a list of rows.`,
      tx`Give the row of each cargo, or none for every row of the output.`,
    );
  }
  const columns = given as Partial<Record<CargoDetail, ColumnId>>;
  return {
    step,
    reporter: name,
    cargo,
    details: Object.fromEntries(CARGO_DETAILS.filter((d) => d in columns).map((d) => [d, columns[d] as ColumnId])),
    rows,
  };
}

/** A column that says something of each cargo, checked against the output's. */
function checkColumn(view: View, id: ColumnId): ColumnSchema {
  const column = requireVisibleColumn(view, id);
  if (column.type.value === 'geometry') {
    throw invalid(
      tx`${column.name} holds geometries, which say nothing of a cargo in a statement.`,
      tx`Choose another column.`,
    );
  }
  return column;
}

/** The rows of the cargoes asked for, in the order of the output. */
function rowsOf(view: View, asked: RowId[] | null): RowId[] {
  if (view.rowCount === 0) {
    throw invalid(
      tx`The output has no rows, so there is no cargo to state.`,
      tx`Look at the filters and the excluded rows.`,
    );
  }
  const count = asked === null ? view.rowCount : asked.length;
  if (count === 0) throw invalid(tx`No cargo is chosen.`, tx`Choose at least one cargo.`);
  if (count > MAX_STATEMENTS) {
    throw invalid(
      tx`The statements are of ${count} cargoes, and at most ${MAX_STATEMENTS} are made at once.`,
      tx`Choose fewer cargoes, or filter the rows first.`,
    );
  }
  if (asked === null) return [...view.rows()];
  const rows = new Set<RowId>();
  for (const r of asked) {
    if (view.indexOf(r) < 0) throw invalid(tx`The output has no row ${r + 1}.`, tx`Choose rows that the output holds.`);
    if (rows.has(r)) throw invalid(tx`Row ${r + 1} is chosen twice.`, tx`Choose each cargo once.`);
    rows.add(r);
  }
  return [...rows].sort((a, b) => a - b);
}

/** What a cell says of its cargo; null when it says nothing. */
function detailText(v: CellValue): string | null {
  if (v === null) return null;
  const time = typeof v === 'object' && 'datetime' in v ? v.datetime : null;
  const text = time === null ? cellText(v).trim() : `${time.slice(0, 19).replace('T', ' ')} UTC`;
  return text === '' ? null : text;
}

/** The changes by hand of the cells behind some columns, by row. */
function changesOf(state: ProjectState, ds: DatasetState, sources: ReadonlySet<ColumnId>) {
  const edited = new Set([...ds.overlay.entries()].map((e) => e.columnId));
  const columns = ds.dataset.schema.columns.filter((c) => edited.has(c.id) && sources.has(c.id));
  return (row: RowId): CargoChange[] =>
    columns
      .flatMap(({ id, name }) => {
        const edit = ds.overlay.get(row, id);
        return edit === undefined
          ? []
          : [{ column: name, seq: edit.seq, reason: state.log.get(edit.seq)?.reason ?? null }];
      })
      .sort((a, b) => a.seq - b.seq);
}

/** Works out the statements of a dataset's cargoes: what the screen shows, and what their documents say. */
export function workOutStatements(state: ProjectState, req: StatementRequest, ctx?: JobContext): StatementData {
  const ds = datasetOf(state, typeof req?.datasetId === 'string' ? req.datasetId : '');
  const settings = readSettings(req.settings);
  const at = ds.steps.findIndex((s) => s.id === settings.step);
  const step = ds.steps[at];
  if (step?.kind !== 'cargo_emissions') {
    throw invalid(
      step === undefined
        ? tx`Dataset ${ds.id} has no step ${settings.step}.`
        : tx`Step ${step.id} does not add up the emissions of cargoes.`,
      tx`Choose a step that adds up the emissions of the cargoes.`,
    );
  }
  const view = outputView(ds);
  const resample = view.dataset === ds.dataset ? undefined : ds.steps.find((s) => s.kind === 'resample');
  if (resample !== undefined) {
    throw invalid(
      tx`The output is resampled, so its rows are no longer cargoes.`,
      tx`Remove step ${resample.id} to state the emissions of the cargoes.`,
    );
  }
  const named = checkColumn(view, settings.cargo);
  const details = CARGO_DETAILS.flatMap((detail) => {
    const id = settings.details[detail];
    return id === undefined ? [] : [{ detail, column: checkColumn(view, id) }];
  });
  const rows = rowsOf(view, settings.rows);

  // The cells as the step reads them: before it, and so before any later step that changes a unit.
  const before = buildWorkingView(ds.dataset, {
    overlay: ds.overlay,
    excluded: ds.excluded,
    steps: ds.steps.slice(0, at),
    joins: ds.joins,
  });
  const plan = emissionPlanFor(step, before.schema);
  const read = plan.reads.map((c) => before.origins(c.id));
  const said = [named, ...details.map((d) => d.column)].map((c) => view.sources(c.id));
  const changes = changesOf(state, ds, new Set([...read.map((x) => x.columns), ...said].flat()));
  const steps = new Set([step.id, ...read.flatMap((x) => x.steps)]);
  const cargoes = rows.map((row, i): CargoStatement => {
    if (i % 100 === 0) ctx?.checkCancelled();
    const name = detailText(view.value(row, named.id)) ?? '';
    const about = {
      row,
      cargo: name,
      details: Object.fromEntries(details.map((d) => [d.detail, detailText(view.value(row, d.column.id))])),
      changes: changes(row),
    };
    const cargo = readCargo(plan, (c) => before.value(row, c));
    const gap = name === '' ? { reason: 'missing' as const, column: named.name } : cargo.gap;
    return gap === null ? { ...about, figures: cargoFigures(plan, cargo), gap } : { ...about, figures: null, gap };
  });
  const { delivered, loaded, sources, shrinkage, factors, potentials } = step;
  const emissions: EmissionSettings = {
    delivered,
    ...(loaded === undefined ? {} : { loaded }),
    sources,
    ...(shrinkage === undefined ? {} : { shrinkage }),
    ...(factors === undefined ? {} : { factors }),
    ...(potentials === undefined ? {} : { potentials }),
  };
  const register = listEmissionFactors();
  return {
    statements: {
      datasetId: ds.id,
      name: ds.dataset.schema.name,
      settings,
      emissions: structuredClone(emissions),
      factors: { version: register.version, sha256: register.sha256 },
      cargoes,
    },
    columns: new Map(plan.reads.map((c) => [c.id, c])),
    steps: ds.steps.flatMap((s, i) => (steps.has(s.id) ? [i] : [])),
    register,
  };
}

/** Refuses statements of a cargo that lacks a value: none is left out without a word. */
export function requireStated({ statements }: StatementData): void {
  const lacking = statements.cargoes.find((c) => c.gap !== null);
  if (lacking?.gap == null) return;
  const { row, cargo, gap } = lacking;
  const which = cargo === '' ? tx`Row ${row + 1}` : tx`The cargo ${cargo} in row ${row + 1}`;
  throw invalid(
    gap.reason === 'missing'
      ? tx`${which} has no value in ${gap.column}, so there is no statement of it.`
      : tx`${which} has ${gap.value ?? 0} in ${gap.column}, which cannot be, so there is no statement of it.`,
    tx`Put the value right, or leave the cargo out of the statements.`,
  );
}
