/**
 * The dataset cases of the register of calculation methods (FR-PRC-05, SAD decision D-42), run
 * through the engine protocol alone: each case's CSV imported into a new project, its steps
 * applied with their columns found by name, and what it expects read back, a daily or monthly
 * report made with its columns found by name too. The conformance suite
 * runs them on every engine registered there, and the parity suite on the native engine beside the
 * reference engine.
 */
import { expect } from 'vitest';
import type { EngineClient } from '@tw/engine-api';
import {
  utf8,
  type CellValue,
  type DatasetCase,
  type DatasetSummary,
  type JsonValue,
  type MethodTolerance,
  type ProductionReport,
  type ReportExpectation,
  type ReportFigures,
  type RowWindow,
  type StepInput,
} from '@tw/model';
import { newProject, runChecks } from './harness';

/** What an expectation reads from an engine: a column's unit and values, the rows a rule flags, or figures of a report. */
export type Reading = { unit: string | null; values: CellValue[] } | { rows: number[] } | { figures: ReportFigures[] };

/** What an engine gave for a case. */
export interface DatasetCaseResult {
  /** The code of the error that refused a step, or null when every step was applied. */
  refusal: string | null;
  /** What each of the case's expectations reads, in order; none when a step was refused. */
  readings: Reading[];
}

const REASON = 'Reference case';

type Step = Record<string, JsonValue>;

function asList(v: JsonValue | undefined, what: string): JsonValue[] {
  if (!Array.isArray(v)) throw new Error(`${what} is not a list.`);
  return v;
}

function asStep(v: JsonValue | undefined, what: string): Step {
  if (v === null || v === undefined || typeof v !== 'object' || Array.isArray(v))
    throw new Error(`${what} is not an object.`);
  return v;
}

/** A calculation whose column leaves name their columns, with the IDs in their place. */
function expressionWithIds(e: JsonValue | undefined, id: (name: JsonValue | undefined) => string): JsonValue {
  const node = asStep(e, 'An expression');
  if ('column' in node) return { column: id(node['column']) };
  if ('op' in node) {
    return {
      op: node['op'] ?? null,
      left: expressionWithIds(node['left'], id),
      right: expressionWithIds(node['right'], id),
    };
  }
  return node;
}

/** The components of a composition, whose columns are named, with the IDs in their place. */
function componentsWithIds(components: JsonValue | undefined, id: (name: JsonValue | undefined) => string): Step[] {
  return asList(components, 'components').map((c) => {
    const o = asStep(c, 'A component');
    return { ...o, column: id(o['column']) };
  });
}

/** A case's step, its column names replaced by the IDs the engine gave those columns. */
function withIds(step: Step, id: (name: JsonValue | undefined) => string): StepInput {
  switch (step['kind']) {
    case 'convert_unit': {
      const { column, ...rest } = step;
      return { ...rest, columnId: id(column) } as unknown as StepInput;
    }
    case 'calculate':
      return { ...step, expression: expressionWithIds(step['expression'], id) } as unknown as StepInput;
    case 'local_time': {
      const { column, ...rest } = step;
      return { ...rest, columnId: id(column), by: asList(step['by'], 'by').map(id) } as unknown as StepInput;
    }
    case 'resample':
      return {
        ...step,
        time: id(step['time']),
        by: asList(step['by'], 'by').map(id),
        aggregations: asList(step['aggregations'], 'aggregations').map((a) => {
          const o = asStep(a, 'An aggregation');
          return { ...o, column: id(o['column']) };
        }),
      } as unknown as StepInput;
    case 'gas_properties':
      return { ...step, components: componentsWithIds(step['components'], id) } as unknown as StepInput;
    case 'lng_energy': {
      // Every member of these names a column, but for the components and what is no column's name.
      const named = (o: Step): Step =>
        Object.fromEntries(
          Object.entries(o).map(([k, v]) => [k, typeof v === 'string' && k !== 'gas' && k !== 'unit' ? id(v) : v]),
        );
      const { volume, quality, vapour, stated, engineRoom, ...rest } = step;
      const { components, ...ofLng } = asStep(quality, 'The quality');
      return {
        ...rest,
        volume: named(asStep(volume, 'The volume')),
        quality: {
          ...named(ofLng),
          ...(components === undefined ? {} : { components: componentsWithIds(components, id) }),
        },
        ...(vapour === undefined ? {} : { vapour: named(asStep(vapour, 'The displaced gas')) }),
        ...(stated === undefined ? {} : { stated: named(asStep(stated, 'The stated values')) }),
        ...(engineRoom === undefined ? {} : { engineRoom: id(engineRoom) }),
      } as unknown as StepInput;
    }
    case 'boil_off': {
      // The readings and the others are columns; what a rate or a guarantee is taken from may be typed.
      const { readings, base, guarantee, columns, kind, ...others } = step;
      const named = (o: Step): Step =>
        Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Array.isArray(v) ? v.map(id) : id(v)]));
      const given = (v: JsonValue | undefined, what: string): Step => {
        const o = asStep(v, what);
        return 'column' in o ? named(o) : o;
      };
      const { limit, uncounted } = guarantee === undefined ? {} : asStep(guarantee, 'The guarantee');
      return {
        kind,
        readings: named(asStep(readings, 'The readings')),
        ...named(others),
        ...(base === undefined ? {} : { base: given(base, 'What the rate is a share of') }),
        ...(guarantee === undefined
          ? {}
          : {
              guarantee: {
                limit: given(limit, 'What is guaranteed'),
                ...(uncounted === undefined ? {} : { uncounted: id(uncounted) }),
              },
            }),
        columns,
      } as unknown as StepInput;
    }
    case 'cargo_emissions': {
      // What a source emitted and a shrinkage factor are of a column, or typed for every cargo.
      const { delivered, loaded, sources, shrinkage, ...rest } = step;
      const { energy, mass } = asStep(delivered, 'What was delivered');
      const given = (v: JsonValue | undefined, what: string): Step => {
        const o = asStep(v, what);
        return 'column' in o ? { ...o, column: id(o['column']) } : o;
      };
      return {
        ...rest,
        delivered: { energy: id(energy), ...(mass === undefined ? {} : { mass: id(mass) }) },
        ...(loaded === undefined ? {} : { loaded: id(loaded) }),
        sources: asList(sources, 'The sources').map((s) => {
          const o = asStep(s, 'A source');
          return { ...o, from: given(o['from'], 'What a source is read from') };
        }),
        ...(shrinkage === undefined
          ? {}
          : {
              shrinkage: Object.fromEntries(
                Object.entries(asStep(shrinkage, 'The shrinkage factors')).map(([k, v]) => [k, given(v, k)]),
              ),
            }),
      } as unknown as StepInput;
    }
    default:
      throw new Error(`The cases do not name the columns of a ${String(step['kind'])} step.`);
  }
}

async function rowsOf(engine: EngineClient, datasetId: string, stage: 'working' | 'output'): Promise<RowWindow> {
  const first = await engine.getRows({ datasetId, stage, offset: 0, limit: 1000 });
  const rows = [...first.rows];
  for (let offset = 1000; offset < first.totalRows; offset += 1000) {
    rows.push(...(await engine.getRows({ datasetId, stage, offset, limit: 1000 })).rows);
  }
  return { ...first, rows };
}

function columnId(window: RowWindow, name: JsonValue | undefined): string {
  const c = window.columns.find((x) => x.name === name);
  if (c === undefined) throw new Error(`The dataset has no column named ${JSON.stringify(name)}.`);
  return c.id;
}

/** What a report gives of the value and the series an expectation names. */
function figuresOf(report: ProductionReport, x: ReportExpectation): ReportFigures {
  const v = report.values.findIndex((c) => c.name === x.value);
  const of = x.series === null ? report.all : report.lines.find((l) => same(l.series, x.series))?.values;
  const figures = of?.[v];
  if (figures === undefined) {
    throw new Error(`The report has no ${x.value} of ${x.series === null ? 'all series' : JSON.stringify(x.series)}.`);
  }
  const { day, before, change, amount, total, mean } = figures;
  return { day, before, change, amount, total, mean };
}

function codeOf(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : `not an engine error: ${String(e)}`;
}

/** Runs a dataset case in a new project on the engine. */
export async function runDatasetCase(engine: EngineClient, c: DatasetCase): Promise<DatasetCaseResult> {
  await newProject(engine, 'Reference case');
  const bytes = utf8(`${c.csv.join('\n')}\n`);
  const ds = await engine.awaitJob<DatasetSummary>(await engine.importFile({ kind: 'bytes', bytes, name: 'case.csv' }));
  for (const step of c.steps) {
    const output = await engine.getRows({ datasetId: ds.id, stage: 'output', offset: 0, limit: 1 });
    const input = withIds(step, (name) => columnId(output, name));
    try {
      await engine.awaitJob(await engine.applyStep(ds.id, input, REASON));
    } catch (e) {
      return { refusal: codeOf(e), readings: [] };
    }
  }
  if (!('expect' in c)) return { refusal: null, readings: [] };
  const output = await rowsOf(engine, ds.id, 'output');
  const needsChecks = c.expect.some((e) => 'rule' in e);
  const issues = needsChecks ? await runChecks(engine, ds.id) : [];
  const working = needsChecks ? await rowsOf(engine, ds.id, 'working') : output;
  const reports: ProductionReport[] = [];
  for (const e of c.expect) {
    if (!('report' in e)) continue;
    const settings = {
      ...e.report,
      date: columnId(output, e.report.date),
      series: e.report.series.map((name) => columnId(output, name)),
      values: e.report.values.map((v) => ({ ...v, column: columnId(output, v.column) })),
    };
    reports.push(
      await engine.awaitJob<ProductionReport>(await engine.productionReport({ datasetId: ds.id, settings })),
    );
  }
  const readings = c.expect.map((e): Reading => {
    if ('report' in e) {
      const report = reports.shift() as ProductionReport;
      return { figures: e.figures.map((x) => figuresOf(report, x)) };
    }
    if ('rule' in e) {
      const column = e.column === undefined ? null : columnId(working, e.column);
      const rows = new Set<number>();
      for (const i of issues) {
        if (i.ruleId !== e.rule || (column !== null && !i.columns.includes(column))) continue;
        for (const [from, to] of i.openRows.ranges) for (let r = from; r <= to; r++) rows.add(r + 1);
      }
      return { rows: [...rows].sort((a, b) => a - b) };
    }
    const j = output.columns.findIndex((x) => x.name === e.column);
    if (j < 0) throw new Error(`The output has no column named ${e.column}.`);
    return { unit: output.columns[j]?.unit ?? null, values: output.rows.map((r) => r.cells[j] ?? null) };
  });
  return { refusal: null, readings };
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The most that the values of a column, or the figures of a report's value, may differ from the case's. */
function toleranceOf(title: string, tolerance: MethodTolerance, name: string): number {
  const most = typeof tolerance === 'number' ? tolerance : tolerance[name];
  if (most === undefined) throw new Error(`${title}: no tolerance for ${name}.`);
  return most;
}

function close(got: CellValue, want: CellValue, tolerance: number): boolean {
  if (typeof got === 'number' && typeof want === 'number') return Math.abs(got - want) <= tolerance;
  return same(got, want);
}

/** Checks the figures of a report that an expectation gives; the others it leaves open. */
function checkFigures(title: string, x: ReportExpectation, got: ReportFigures, tolerance: number): void {
  const { value, series, amount, ...figures } = x;
  const check = (name: string, had: number | null | undefined, want: number | null) => {
    const what = `${title}: ${value} of ${series === null ? 'all series' : JSON.stringify(series)}, ${name}`;
    expect(
      close(had ?? null, want, tolerance),
      `${what} is ${String(had)}, expected ${String(want)} ± ${tolerance}`,
    ).toBe(true);
  };
  for (const [name, want] of Object.entries(figures)) check(name, got[name as keyof typeof figures], want);
  if (amount === null) expect(got.amount, `${title}: ${value} has an amount`).toBeNull();
  else if (amount !== undefined) {
    for (const [name, want] of Object.entries(amount)) {
      check(`the amount's ${name}`, got.amount?.[name as keyof typeof amount], want);
    }
  }
}

/** Checks what an engine gave against what the case expects, within its tolerance. */
export function checkDatasetCase(c: DatasetCase, result: DatasetCaseResult): void {
  if ('refusal' in c) {
    expect(result.refusal, `${c.title}: the refusal`).toBe(c.refusal);
    return;
  }
  expect(result.refusal, `${c.title}: refused`).toBeNull();
  c.expect.forEach((e, k) => {
    const reading = result.readings[k];
    if ('report' in e) {
      if (reading === undefined || !('figures' in reading)) throw new Error(`${c.title}: the report was not read.`);
      e.figures.forEach((x, i) => {
        checkFigures(c.title, x, reading.figures[i] as ReportFigures, toleranceOf(c.title, c.tolerance, x.value));
      });
      return;
    }
    if ('rule' in e) {
      expect(reading, `${c.title}: the rows ${e.rule} flags`).toEqual({ rows: e.rows });
      return;
    }
    if (reading === undefined || !('values' in reading)) throw new Error(`${c.title}: ${e.column} was not read.`);
    if (e.unit !== undefined) expect(reading.unit, `${c.title}: the unit of ${e.column}`).toBe(e.unit);
    expect(reading.values, `${c.title}: ${e.column}`).toHaveLength(e.values.length);
    const tolerance = toleranceOf(c.title, c.tolerance, e.column);
    e.values.forEach((want, i) => {
      const got = reading.values[i] ?? null;
      expect(
        close(got, want, tolerance),
        `${c.title}: ${e.column}[${i}] is ${JSON.stringify(got)}, expected ${JSON.stringify(want)} ± ${tolerance}`,
      ).toBe(true);
    });
  });
}
