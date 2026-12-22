/**
 * The rows of the verifier package (FR-MET-10, FR-MET-12, SAD decision D-40): for each dataset the
 * reconciliation read, every row of its working stage in the order it was read, with what the
 * reconciliation made of the row, then the row's own columns as the CSV profile writes them. The
 * native engine writes the same files (crates/tracewell-engine/src/methane_rows.rs).
 */
import {
  EngineError,
  tx,
  type CellValue,
  type ColumnId,
  type DatasetId,
  type ExportColumn,
  type LogicalType,
  type MethaneCountedAs,
  type MethaneRowOutcome,
  type ReconciliationDataset,
  type RowId,
} from '@tw/model';
import { columnDigest, type View } from '@tw/table';
import { NOTE_TEXT, SKIP_TEXT } from './methane-report';
import { safeBase } from './names';
import { exportColumn, type ExpectedShape } from './shape';
import { exportable, neutralizeFormula, textOf } from './values';

/** How a row was counted, as the rows files say it. */
export const COUNTED_AS_TEXT: Record<MethaneCountedAs, string> = {
  inventory: 'inventory rate',
  operations: 'operating hours',
  running: 'running',
  stopped: 'not running',
  'state-unknown': 'state not known',
  detection: 'detection',
  'non-detect': 'non-detect',
  'screening-detection': 'screening detection',
  'screening-non-detect': 'screening non-detect',
};

/** A dataset's rows as the reconciliation read them, and what it made of each; null for a dataset it could not use. */
export interface MethaneRowsInput {
  datasetId: DatasetId;
  view: View;
  outcomes: readonly MethaneRowOutcome[] | null;
}

/** A rows file: its path, the dataset's, its header and rows, and what it must read back as. */
export interface MethaneRowsFile {
  path: string;
  datasetId: DatasetId;
  name: string;
  header: string[];
  shape: ExpectedShape;
  rows(): IterableIterator<string[]>;
}

interface OutcomeColumn {
  name: string;
  unit: string | null;
  type: LogicalType;
}

/** The columns before the row's own: what the reconciliation made of it. */
function outcomeColumns(kind: ReconciliationDataset['kind']): OutcomeColumn[] {
  return [
    { name: 'Row ID', unit: null, type: 'integer' },
    { name: 'Outcome', unit: null, type: 'string' },
    { name: 'For site', unit: null, type: 'string' },
    { name: 'Counted as', unit: null, type: 'string' },
    { name: 'On day', unit: null, type: 'date' },
    { name: 'For source', unit: null, type: 'string' },
    kind === 'operations'
      ? { name: 'Hours read', unit: 'h', type: 'number' }
      : { name: 'Rate read', unit: 'kg/h', type: 'number' },
    { name: 'Uncertainty used', unit: '%', type: 'number' },
    { name: 'Why', unit: null, type: 'string' },
  ];
}

/** A row's outcome, in the order of the outcome columns; `problem` is why its dataset is not used. */
function outcomeCells(row: RowId, o: MethaneRowOutcome | null, problem: string | null): CellValue[] {
  if (o === null) return [row, 'not used', null, null, null, null, null, null, problem];
  if (o.outcome === 'left-out') return [row, 'left out', o.site, null, null, null, null, null, SKIP_TEXT[o.reason]];
  return [
    row,
    'counted',
    o.site,
    COUNTED_AS_TEXT[o.as],
    o.day === null ? null : { date: o.day },
    o.source,
    o.value,
    o.uncertainty,
    o.notes.length === 0 ? null : o.notes.map((n) => NOTE_TEXT[n]).join('; '),
  ];
}

/** The rows file of a dataset: `rows/<dataset ID>-<its name>.csv`. */
export function rowsPath(datasetId: DatasetId, name: string): string {
  return `rows/${datasetId}-${safeBase(name)}.csv`;
}

/**
 * Each row's outcome cells, in the view's order, with the row's ID. A dataset the reconciliation
 * read has an outcome for every row of its view, in the same order; anything else is a defect.
 */
function* outcomeRows(d: ReconciliationDataset, input: MethaneRowsInput): IterableIterator<[RowId, CellValue[]]> {
  const outcomes = input.outcomes;
  let k = 0;
  for (const r of input.view.rows()) {
    const o = outcomes === null ? null : (outcomes[k] ?? null);
    if (outcomes !== null && o?.row !== r) throw misaligned(d.name);
    k++;
    yield [r, outcomeCells(r, o, d.problem)];
  }
  if (outcomes !== null && k !== outcomes.length) throw misaligned(d.name);
}

function misaligned(name: string): EngineError {
  return new EngineError(
    'INTERNAL',
    tx`The rows of ${name} are not those the reconciliation read.`,
    tx`Report this problem; the export was not written.`,
  );
}

/** The rows files of the reconciliation's datasets, in its order (methane_rows.rs rows_files). */
export function methaneRowsFiles(
  datasets: readonly ReconciliationDataset[],
  inputs: readonly MethaneRowsInput[],
): MethaneRowsFile[] {
  return datasets.map((d) => {
    const input = inputs.find((i) => i.datasetId === d.datasetId);
    if (input === undefined) throw misaligned(d.name);
    const view = input.view;
    const own = view.columnIds();
    const outcome = outcomeColumns(d.kind);
    const outcomeShape: ExportColumn[] = outcome.map((c, j) => ({
      id: `outcome-${j}` as ColumnId,
      name: c.name,
      header: c.unit === null ? c.name : `${c.name} [${c.unit}]`,
      type: c.type,
      unit: c.unit,
      sha256: columnDigest(
        (function* () {
          for (const [, cells] of outcomeRows(d, input)) yield exportable(cells[j] ?? null);
        })(),
      ),
    }));
    const columns = [...outcomeShape, ...own.map((c) => exportColumn(view, view.columnSchema(c)))];
    // Text a spreadsheet would run as a formula is neutralized, as the CSV profile does.
    const text = columns.map((c) => c.type === 'string');
    const field = (v: CellValue, j: number) => (text[j] === true ? neutralizeFormula(textOf(v)) : textOf(v));
    return {
      path: rowsPath(d.datasetId, d.name),
      datasetId: d.datasetId,
      name: d.name,
      header: columns.map((c) => c.header),
      shape: { rowCount: view.rowCount, columns },
      rows: function* () {
        for (const [r, cells] of outcomeRows(d, input)) {
          yield [...cells.map(field), ...own.map((c, j) => field(view.value(r, c), outcome.length + j))];
        }
      },
    };
  });
}
