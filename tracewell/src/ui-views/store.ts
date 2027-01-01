/**
 * State the views share that is not project state: the dialog a command asked for, a pending
 * "go to row", files waiting in the import preview, the latest export job per destination, each
 * dataset's daily or monthly report and emissions statements, the comparison in the Compare tab, the
 * latest reconciliation and the site whose rows it shows, the latest attribution and the measurement
 * picked in it, and the changes Redo can make again.
 * A small external store read with useSyncExternalStore, so this module depends on React alone.
 */
import { useSyncExternalStore } from 'react';
import type {
  ColumnId,
  CompareRequest,
  Comparison,
  DatasetId,
  EmissionStatements,
  EngineErrorData,
  ExportProfileId,
  ImportPreview,
  IssueId,
  JobHandle,
  MethaneOutputId,
  ProductionReport,
  ProjectId,
  ProjectOpenReport,
  ProjectSummary,
  ReportSettings,
  RowId,
  StatementSettings,
} from '@tw/model';
import type { CompareChoices } from './compare-form';
import type { RedoStack } from './redo';
import type { ReportForm } from './report-form';
import type { StatementForm } from './statement-form';

export type DialogRequest =
  | { kind: 'convert'; datasetId: DatasetId; columnId?: ColumnId }
  | { kind: 'transform'; datasetId: DatasetId }
  | { kind: 'localTime'; datasetId: DatasetId }
  | { kind: 'filter'; datasetId: DatasetId }
  | { kind: 'columns'; datasetId: DatasetId }
  | { kind: 'resample'; datasetId: DatasetId }
  | { kind: 'calculate'; datasetId: DatasetId }
  | { kind: 'gasProperties'; datasetId: DatasetId }
  | { kind: 'lngEnergy'; datasetId: DatasetId }
  | { kind: 'boilOff'; datasetId: DatasetId }
  | { kind: 'emissions'; datasetId: DatasetId }
  | { kind: 'join'; datasetId: DatasetId }
  | { kind: 'override'; datasetId: DatasetId; columnId?: ColumnId }
  | { kind: 'area' }
  | { kind: 'conventions' }
  | { kind: 'technologies' }
  | { kind: 'methaneRole'; datasetId: DatasetId }
  | { kind: 'reconciliation' }
  | { kind: 'attribution' }
  | { kind: 'investigation'; site: string }
  | { kind: 'contract'; datasetId: DatasetId }
  | { kind: 'place'; datasetId: DatasetId }
  | { kind: 'openReport'; report: ProjectOpenReport }
  | { kind: 'licences' }
  | { kind: 'methods' }
  | { kind: 'comment'; issueId: IssueId }
  | { kind: 'assign'; issueId: IssueId; assignee: string | null }
  | { kind: 'signoff'; datasetId: DatasetId }
  | { kind: 'profile' }
  | { kind: 'newProject' };

/** A dataset's daily or monthly report, kept while the session lasts (SAD decision D-52). */
export interface KeptReport {
  /** The form as the analyst left it; null while it is the one proposed. */
  form: ReportForm | null;
  /** Whether a report is being worked out, and its job once it has one. */
  busy: boolean;
  job: JobHandle | null;
  /** The latest report, the settings it was asked for with and the head of the log it was made at. */
  made: { report: ProductionReport; asked: ReportSettings; at: ProjectSummary['auditHead'] } | null;
  /** Why the last one asked for could not be made. */
  error: EngineErrorData | null;
}

/** The emissions statements of a dataset's cargoes, kept while the session lasts (SAD decision D-57). */
export interface KeptStatements {
  /** The form as the analyst left it; null while it is the one proposed. */
  form: StatementForm | null;
  /** Whether they are being worked out, and their job once they have one. */
  busy: boolean;
  job: JobHandle | null;
  /** The latest ones, the settings they were asked for with and the head of the log they were made at. */
  made: { statements: EmissionStatements; asked: StatementSettings; at: ProjectSummary['auditHead'] } | null;
  /** Why the last ones asked for could not be made. */
  error: EngineErrorData | null;
  /** The row of the cargo whose statement is shown in full; null for the first that has one. */
  shown: RowId | null;
}

/** What the Compare tab of a project holds, kept while the tab is open (SAD decision D-55). */
export interface KeptComparison {
  /** What the analyst chose; null while it is what the tab opened with. */
  chosen: CompareChoices | null;
  /** Whether a comparison is being worked out. */
  busy: boolean;
  /** The latest comparison, what it was asked for with and the head of the log it was made at. */
  made: { result: Comparison; asked: CompareRequest; at: ProjectSummary['auditHead'] } | null;
}

export interface ViewsState {
  dialog: DialogRequest | null;
  goto: { datasetId: DatasetId; rowId: RowId; columnId?: ColumnId; nonce: number } | null;
  /** The latest export job of each dataset and destination, by `exportKey`. */
  exports: Record<string, JobHandle>;
  /** Each dataset's daily or monthly report, by `datasetKey`. */
  reports: Record<string, KeptReport>;
  /** The emissions statements of each dataset's cargoes, by `datasetKey`. */
  statements: Record<string, KeptStatements>;
  /** What the Compare tab holds, by project. */
  comparisons: Record<ProjectId, KeptComparison>;
  /** Moves on when Edit › Edit cell asks the grid to edit its active cell. */
  editNonce: number;
  /** The changes undone in this session that Edit › Redo can make again (decision D-28). */
  redo: RedoStack | null;
  /** The latest reconcile job of this session, its project and the audit entry it followed. */
  reconcile: { handle: JobHandle; projectId: string; seq: number } | null;
  /** The site whose rows the Reconciliation tab shows, and the pick that showed it. */
  reconcileSite: { projectId: string; site: string; nonce: number } | null;
  /** The latest export of a methane output in this session, its project and which output (decision D-40). */
  methaneExport: { handle: JobHandle; projectId: string; output: MethaneOutputId } | null;
  /** The latest attribute job of this session, its project and the audit entry it followed. */
  attribute: { handle: JobHandle; projectId: string; seq: number } | null;
  /**
   * The measurement whose candidates the Attribution tab shows, as `datasetId:rowId`, the pick that
   * showed it, and whether the map moves to it: a pick in the table moves it, one on the map does not.
   */
  attributePick: { projectId: string; key: string; nonce: number; move: boolean } | null;
}

type Listener = () => void;

export interface Store<T> {
  get(): T;
  set(patch: Partial<T> | ((s: T) => Partial<T>)): void;
  subscribe(l: Listener): () => void;
}

export function createStore<T extends object>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<Listener>();
  return {
    get: () => state,
    set: (patch) => {
      state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
      for (const l of [...listeners]) l();
    },
    subscribe: (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
  };
}

export const views = createStore<ViewsState>({
  dialog: null,
  goto: null,
  exports: {},
  reports: {},
  statements: {},
  comparisons: {},
  editNonce: 0,
  redo: null,
  reconcile: null,
  reconcileSite: null,
  methaneExport: null,
  attribute: null,
  attributePick: null,
});

/** Reads one slice of the views store; the selector must return a stored value, not a new object. */
export function useViews<S>(select: (s: ViewsState) => S): S {
  return useSyncExternalStore(views.subscribe, () => select(views.get()));
}

export function openDialog(d: DialogRequest): void {
  views.set({ dialog: d });
}

export function closeDialog(): void {
  views.set({ dialog: null });
}

let gotoNonce = 0;

export function gotoRow(datasetId: DatasetId, rowId: RowId, columnId?: ColumnId): void {
  views.set({ goto: { datasetId, rowId, ...(columnId === undefined ? {} : { columnId }), nonce: ++gotoNonce } });
}

/** What a dataset's exports, report and statements are kept under: every project has a dataset d1, so its own ID is not enough. */
export function datasetKey(projectId: ProjectId | undefined, datasetId: DatasetId): string {
  return `${projectId ?? ''}:${datasetId}`;
}

export function exportKey(projectId: ProjectId | undefined, datasetId: DatasetId, profile: ExportProfileId): string {
  return `${datasetKey(projectId, datasetId)}:${profile}`;
}

/** Files picked for import, waiting in their preview tab. Files cannot live in a serialisable store. */
export const pendingImports = new Map<string, { file: File; preview: ImportPreview }>();
let importCounter = 0;

export function addPendingImport(file: File, preview: ImportPreview): string {
  const id = `import-${++importCounter}`;
  pendingImports.set(id, { file, preview });
  return id;
}
