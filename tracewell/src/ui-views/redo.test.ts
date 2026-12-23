import { describe, expect, it } from 'vitest';
import type { AuditEntry, AuditQuery } from '@tw/model';
import { canRedo, heldRedo, newestSeq, redoAction, redoStackAfter, unchangedSince, type RedoStack } from './redo';

const entry = (seq: number, action: AuditEntry['action'], more: Partial<AuditEntry> = {}): AuditEntry =>
  ({
    seq,
    action,
    target: {},
    at: '',
    actor: { kind: 'system', component: 'engine' },
    prev: '',
    hash: '',
    ...more,
  }) as AuditEntry;

describe('redoAction', () => {
  it('makes an edit again with the value it recorded, already typed', () => {
    const edit = entry(5, 'cell.edit', {
      target: { datasetId: 'd1', rowId: 0, columnId: 'c3', locator: 'line 2, field 5' },
      old: 1860,
      new: 1860.5,
      reason: 'Gauge re-read',
    });
    expect(redoAction(edit, 'Re-read stands')).toEqual({
      kind: 'decide',
      decision: {
        kind: 'edit_cell',
        datasetId: 'd1',
        rowId: 0,
        columnId: 'c3',
        value: { value: 1860.5 },
        reason: 'Re-read stands',
      },
    });
    // An edit that fixed an issue fixes it again; an edit that emptied a cell empties it again.
    const fix = entry(6, 'cell.edit', { target: { datasetId: 'd1', rowId: 2, columnId: 'c1', issueId: 'i4' } });
    expect(redoAction(fix, 'Again')).toMatchObject({
      decision: { kind: 'edit_cell', issueId: 'i4', value: { value: null } },
    });
  });

  it('accepts and excludes the same rows again', () => {
    const accepted = entry(7, 'issue.accept', {
      target: { datasetId: 'd1', issueId: 'i2' },
      payload: { rows: [3, 4] },
    });
    expect(redoAction(accepted, 'Again')).toEqual({
      kind: 'decide',
      decision: { kind: 'accept_issue', issueId: 'i2', rows: [3, 4], reason: 'Again' },
    });
    const whole = entry(8, 'issue.accept', { target: { datasetId: 'd1', issueId: 'i1' }, payload: { rows: 'all' } });
    expect(redoAction(whole, 'Again')).toMatchObject({ decision: { kind: 'accept_issue', rows: 'all' } });
    const excluded = entry(9, 'rows.exclude', { target: { datasetId: 'd1' }, payload: { rows: [1, 2], count: 2 } });
    expect(redoAction(excluded, 'Again')).toEqual({
      kind: 'decide',
      decision: { kind: 'exclude_rows', datasetId: 'd1', rows: [1, 2], reason: 'Again' },
    });
  });

  it('applies the same step again, as a job', () => {
    const step = { kind: 'convert_unit', columnId: 'c3', toUnit: 'kPa', mode: 'replace' };
    const applied = entry(10, 'step.apply', {
      target: { datasetId: 'd1', stepId: 's1', columnId: 'c3' },
      new: step,
      payload: { description: 'Convert Pressure from psi to kPa' },
    });
    expect(redoAction(applied, 'Again')).toEqual({ kind: 'step', datasetId: 'd1', step, reason: 'Again' });
  });

  it('overrides a detection and sets the project area again', () => {
    const column = entry(11, 'detection.override', {
      target: { datasetId: 'd1', columnId: 'c2' },
      old: 'string',
      new: 'date',
      payload: { property: 'type' },
    });
    expect(redoAction(column, 'Again')).toEqual({
      kind: 'decide',
      decision: {
        kind: 'override_detection',
        datasetId: 'd1',
        columnId: 'c2',
        property: 'type',
        value: 'date',
        reason: 'Again',
      },
    });
    const file = entry(12, 'detection.override', {
      target: { datasetId: 'd1' },
      new: ';',
      payload: { property: 'delimiter' },
    });
    expect(redoAction(file, 'Again')).toEqual({
      kind: 'decide',
      decision: { kind: 'override_detection', datasetId: 'd1', property: 'delimiter', value: ';', reason: 'Again' },
    });
    const area = entry(13, 'project.area', { old: null, new: [1, 50, 3, 52] });
    expect(redoAction(area, 'Again')).toEqual({
      kind: 'decide',
      decision: { kind: 'set_project_area', bbox: [1, 50, 3, 52], reason: 'Again' },
    });
    expect(redoAction(entry(14, 'project.area', { old: [1, 50, 3, 52], new: null }), 'Again')).toMatchObject({
      decision: { bbox: null },
    });
  });

  it('makes nothing of an entry Undo does not take back, or one missing what it needs', () => {
    expect(redoAction(entry(1, 'entry.revert', { target: { seq: 5 } }), 'Again')).toBeNull();
    expect(redoAction(entry(2, 'project.save'), 'Again')).toBeNull();
    expect(redoAction(entry(3, 'cell.edit', { target: { datasetId: 'd1' } }), 'Again')).toBeNull();
    expect(redoAction(entry(4, 'rows.exclude', { target: { datasetId: 'd1' }, payload: 'rows' }), 'Again')).toBeNull();
    expect(redoAction(entry(5, 'step.apply', { target: { datasetId: 'd1' } }), 'Again')).toBeNull();
    expect(redoAction(entry(6, 'detection.override', { target: { datasetId: 'd1' } }), 'Again')).toBeNull();
  });
});

describe('the redo stack', () => {
  const stack: RedoStack = { projectId: 'p1', undone: [entry(5, 'cell.edit')], validAt: 6 };

  it('outlasts saving and exporting, and ends with any other change or another project', () => {
    expect(redoStackAfter(stack, 'p1', [])).toBe(stack);
    expect(redoStackAfter(stack, 'p1', [entry(6, 'entry.revert')])).toBe(stack);
    expect(redoStackAfter(stack, 'p1', [entry(7, 'project.save'), entry(8, 'export.create')])).toEqual({
      ...stack,
      validAt: 8,
    });
    expect(redoStackAfter(stack, 'p1', [entry(7, 'project.save'), entry(8, 'cell.edit')])).toBeNull();
    expect(redoStackAfter(stack, 'p1', [entry(7, 'check.run')])).toBeNull();
    expect(redoStackAfter(stack, 'p2', [])).toBeNull();
    expect(redoStackAfter(stack, null, [])).toBeNull();
    expect(redoStackAfter(null, 'p1', [])).toBeNull();
  });

  it('offers a redo only for this project, with a change in the stack, at the head of the log', () => {
    const project = { id: 'p1', auditHead: { seq: 6 } };
    expect(canRedo(stack, project)).toBe(true);
    expect(canRedo(stack, { ...project, auditHead: { seq: 7 } })).toBe(false);
    expect(canRedo(stack, { ...project, id: 'p2' })).toBe(false);
    expect(canRedo({ ...stack, undone: [] }, project)).toBe(false);
    expect(canRedo(null, project)).toBe(false);
    expect(canRedo(stack, null)).toBe(false);
  });

  it('checks the stack against the entries added since, and reads the newest entry', async () => {
    const asked: AuditQuery[] = [];
    const log = [entry(5, 'cell.edit'), entry(6, 'entry.revert'), entry(7, 'project.save')];
    const engine = {
      listAudit: (q: AuditQuery) => {
        asked.push(q);
        const from = log.filter((e) => e.seq >= (q.fromSeq ?? 0));
        const ordered = q.order === 'desc' ? [...from].reverse() : from;
        const items = ordered.slice(0, q.limit ?? 100);
        return Promise.resolve({ items, total: from.length, offset: 0 });
      },
    };
    expect(await heldRedo(engine, stack, 'p1')).toEqual({ ...stack, validAt: 7 });
    expect(asked[0]).toEqual({ fromSeq: 7, order: 'asc', limit: 1000 });
    expect(await heldRedo(engine, stack, 'p2')).toBeNull();
    expect(await newestSeq(engine)).toBe(7);
    log.push(entry(8, 'cell.edit'));
    expect(await heldRedo(engine, stack, 'p1')).toBeNull();
    // More entries since than a page holds is more than saving and exporting.
    const full = { listAudit: () => Promise.resolve({ items: [entry(7, 'project.save')], total: 1001, offset: 0 }) };
    expect(await heldRedo(full, stack, 'p1')).toBeNull();
    expect(await newestSeq({ listAudit: () => Promise.resolve({ items: [], total: 0, offset: 0 }) })).toBe(0);
  });
});

describe('unchangedSince', () => {
  const at = { hash: 'h7' };
  const log = (...later: AuditEntry['action'][]) => {
    const items = [
      entry(7, 'step.apply', { hash: 'h7' }),
      ...later.map((a, i) => entry(8 + i, a, { hash: `h${8 + i}` })),
    ];
    return { items, total: items.length, offset: 0 };
  };

  it('holds over saves and exports, and over no other change', () => {
    expect(unchangedSince(at, log())).toBe(true);
    expect(unchangedSince(at, log('project.save', 'export.create', 'project.save'))).toBe(true);
    expect(unchangedSince(at, log('project.save', 'cell.edit'))).toBe(false);
    expect(unchangedSince(at, log('step.remove', 'export.create'))).toBe(false);
  });

  it('does not hold when the entry is another project state, or the log goes on past what was read', () => {
    expect(unchangedSince({ hash: 'another' }, log())).toBe(false);
    expect(unchangedSince(at, { items: [], total: 0, offset: 0 })).toBe(false);
    expect(unchangedSince(at, { ...log('project.save'), total: 1200 })).toBe(false);
  });
});
