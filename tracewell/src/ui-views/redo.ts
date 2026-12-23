/**
 * Redo (UI-06, SAD decision D-28). Undo records a revert (FR-AUD-02), and a revert is never itself
 * reverted, so the log reads in one direction. Redo makes an undone change again: the same decision,
 * or the same step, recorded as a new entry with a reason of its own. Both engines take it as they
 * take any change, so redo asks nothing new of them.
 *
 * The changes undone in this session can be redone, the most recently undone first, until the
 * project changes in another way. Saving and exporting change nothing, so a redo outlasts them.
 */
import type {
  AuditAction,
  AuditEntry,
  AuditQuery,
  BBox,
  CellValue,
  DatasetId,
  Decision,
  OverridableProperty,
  Page,
  RowId,
  StepInput,
} from '@tw/model';

/** What making an undone change again takes: a decision, or a step applied as a job. */
export type RedoAction =
  { kind: 'decide'; decision: Decision } | { kind: 'step'; datasetId: DatasetId; step: StepInput; reason: string };

/**
 * The decision or step that makes the change an entry recorded, with a new reason; null for an
 * entry that is not a change Undo takes back.
 */
export function redoAction(entry: AuditEntry, reason: string): RedoAction | null {
  const t = entry.target;
  const payload = (typeof entry.payload === 'object' && entry.payload !== null ? entry.payload : {}) as Record<
    string,
    unknown
  >;
  switch (entry.action) {
    case 'cell.edit':
      if (t.datasetId === undefined || t.rowId === undefined || t.columnId === undefined) return null;
      return {
        kind: 'decide',
        decision: {
          kind: 'edit_cell',
          datasetId: t.datasetId,
          rowId: t.rowId,
          columnId: t.columnId,
          // The value as the edit recorded it, already typed, so it is not parsed again.
          value: { value: (entry.new ?? null) as CellValue },
          reason,
          ...(t.issueId === undefined ? {} : { issueId: t.issueId }),
        },
      };
    case 'issue.accept': {
      const rows = payload['rows'];
      if (t.issueId === undefined || (rows !== 'all' && !Array.isArray(rows))) return null;
      return {
        kind: 'decide',
        decision: { kind: 'accept_issue', issueId: t.issueId, rows: rows as 'all' | RowId[], reason },
      };
    }
    case 'rows.exclude': {
      const rows = payload['rows'];
      if (t.datasetId === undefined || !Array.isArray(rows)) return null;
      return {
        kind: 'decide',
        decision: { kind: 'exclude_rows', datasetId: t.datasetId, rows: rows as RowId[], reason },
      };
    }
    case 'step.apply':
      if (t.datasetId === undefined || typeof entry.new !== 'object' || entry.new === null) return null;
      return { kind: 'step', datasetId: t.datasetId, step: entry.new as unknown as StepInput, reason };
    case 'detection.override': {
      const property = payload['property'];
      if (t.datasetId === undefined || typeof property !== 'string') return null;
      return {
        kind: 'decide',
        decision: {
          kind: 'override_detection',
          datasetId: t.datasetId,
          ...(t.columnId === undefined ? {} : { columnId: t.columnId }),
          property: property as OverridableProperty,
          value: entry.new ?? null,
          reason,
        },
      };
    }
    case 'project.area':
      return {
        kind: 'decide',
        decision: { kind: 'set_project_area', bbox: (entry.new ?? null) as BBox | null, reason },
      };
    default:
      return null;
  }
}

/** The changes undone in this session that can be made again, and how far the log is known to allow it. */
export interface RedoStack {
  projectId: string;
  /** The undone entries, the most recently undone last. */
  undone: AuditEntry[];
  /** The newest entry of the log when the stack was last known to hold. */
  validAt: number;
}

/** Entries that change nothing in the project, so a redo and a report outlast them. */
const CHANGES_NOTHING: ReadonlySet<AuditAction> = new Set<AuditAction>(['project.save', 'export.create']);

/**
 * The stack as it holds against the entries after its `validAt`: the same stack, moved on to the
 * newest of them, when they only saved or exported; null when the project is another or changed.
 */
export function redoStackAfter(
  stack: RedoStack | null,
  projectId: string | null,
  after: readonly AuditEntry[],
): RedoStack | null {
  if (stack === null || projectId === null || stack.projectId !== projectId) return null;
  const newer = after.filter((e) => e.seq > stack.validAt);
  if (newer.some((e) => !CHANGES_NOTHING.has(e.action))) return null;
  const newest = newer.reduce((m, e) => Math.max(m, e.seq), stack.validAt);
  return newest === stack.validAt ? stack : { ...stack, validAt: newest };
}

/** Whether a redo is offered now: the stack is this project's, holds a change and holds at the log's head. */
export function canRedo(stack: RedoStack | null, project: { id: string; auditHead: { seq: number } } | null): boolean {
  return (
    stack !== null &&
    project !== null &&
    stack.projectId === project.id &&
    stack.undone.length > 0 &&
    stack.validAt === project.auditHead.seq
  );
}

type AuditReader = { listAudit(q: AuditQuery): Promise<Page<AuditEntry>> };

/** The stack checked against the log as it is now, or null when it no longer holds. */
export async function heldRedo(
  engine: AuditReader,
  stack: RedoStack | null,
  projectId: string | null,
): Promise<RedoStack | null> {
  if (stack === null || projectId === null || stack.projectId !== projectId) return null;
  const page = await engine.listAudit({ fromSeq: stack.validAt + 1, order: 'asc', limit: 1000 });
  // More entries since than one page holds is more than saving and exporting.
  if (page.items.length < page.total) return null;
  return redoStackAfter(stack, projectId, page.items);
}

/** The newest entry's number, which a stack is valid at after an undo or a redo. */
export async function newestSeq(engine: AuditReader): Promise<number> {
  const page = await engine.listAudit({ limit: 1, order: 'desc' });
  return page.items[0]?.seq ?? 0;
}

/**
 * Whether a project is still as it was at the head `at` of its log. `since` lists the log from that
 * entry on: the entry itself, which another state of the project would have written differently, and
 * then nothing but saves and exports.
 */
export function unchangedSince(at: { hash: string }, since: Page<AuditEntry>): boolean {
  const [head, ...later] = since.items;
  // More entries than one page holds is more than saving and exporting.
  if (head?.hash !== at.hash || since.items.length < since.total) return false;
  return later.every((e) => CHANGES_NOTHING.has(e.action));
}
