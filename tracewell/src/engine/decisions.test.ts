/** Decisions are validated before anything is written, then logged and applied. */
import { describe, expect, it } from 'vitest';
import { fixtureBytes } from '@tw/fixtures';
import type { AuditEntry, DatasetSummary, Decision, FormatOptions, SaveResult, XlsxOptions } from '@tw/model';
import type { LocalEngine } from './engine';
import {
  awaitJob,
  columnId,
  importFixture,
  issueOf,
  open,
  savedProject,
  withProject,
  checked,
} from './__fixtures__/session';
import { rewriteTwp, setText, text } from './__fixtures__/twp';

async function setup(): Promise<{ engine: LocalEngine; id: string; pressure: string }> {
  const engine = await withProject();
  const ds = await importFixture(engine, 'csv_null_markers.csv');
  return { engine, id: ds.id, pressure: await columnId(engine, ds.id, 'Pressure') };
}

function edit(id: string, columnId: string, text: string, reason = 'Field sheet value'): Decision {
  return { kind: 'edit_cell', datasetId: id, rowId: 3, columnId, value: { text }, reason };
}

describe('decisions', () => {
  it.each(['', '  a '])('edit_cell with reason %j is refused with REASON_REQUIRED', async (reason) => {
    const { engine, id, pressure } = await setup();
    const before = (await engine.getProject()).auditHead;
    await expect(engine.decide(edit(id, pressure, '1500', reason))).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    expect((await engine.getProject()).auditHead).toEqual(before);
  });

  it('an unknown dataset, row or column gives NOT_FOUND', async () => {
    const { engine, id, pressure } = await setup();
    await expect(engine.decide(edit('d9', pressure, '1500'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(engine.decide({ ...edit(id, pressure, '1500'), rowId: 10_000 } as Decision)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(engine.decide(edit(id, 'c99', '1500'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it("text 'abc' in a number column gives INVALID_INPUT with a fix", async () => {
    const { engine, id, pressure } = await setup();
    const err = await engine.decide(edit(id, pressure, 'abc')).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'INVALID_INPUT', fix: expect.stringContaining('number') });
  });

  it.each([null, {}, { text: 5 }, 'high'])('an edit whose value is %j names no value and is refused', async (value) => {
    const { engine, id, pressure } = await setup();
    const before = (await engine.getProject()).auditHead;
    const err = await engine
      .decide({ ...edit(id, pressure, '1'), value } as unknown as Decision)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'INVALID_INPUT',
      message: 'The edit gives no value for Pressure.',
      fix: 'Give the new value as text or as a typed value.',
    });
    expect((await engine.getProject()).auditHead).toEqual(before);
  });

  it('a valid edit is logged with old, new, reason, actor and locator, and shows as edited', async () => {
    const { engine, id, pressure } = await setup();
    const [entry] = await engine.decide(edit(id, pressure, '1508.6'));
    expect(entry).toMatchObject({
      action: 'cell.edit',
      target: { datasetId: id, rowId: 3, columnId: pressure, locator: 'line 5, field 3' },
      old: 1508.1,
      new: 1508.6,
      reason: 'Field sheet value',
      actor: { kind: 'user', name: 'Prasad', role: 'Analyst' },
    });
    const rows = await engine.getRows({ datasetId: id, stage: 'working', offset: 3, limit: 1, columns: [pressure] });
    expect(rows.rows[0]).toMatchObject({ rowId: 3, cells: [1508.6], edited: [true], locator: 'line 5' });
  });

  it('a revert is logged as entry.revert and restores the value', async () => {
    const { engine, id, pressure } = await setup();
    const [entry] = await engine.decide(edit(id, pressure, '1508.6'));
    const [revert] = await engine.decide({ kind: 'revert', seq: (entry as AuditEntry).seq, reason: 'Wrong row' });
    expect(revert).toMatchObject({ action: 'entry.revert', target: { seq: (entry as AuditEntry).seq } });
    const rows = await engine.getRows({ datasetId: id, stage: 'working', offset: 3, limit: 1, columns: [pressure] });
    expect(rows.rows[0]).toMatchObject({ cells: [1508.1], edited: [false] });
    await expect(
      engine.decide({ kind: 'revert', seq: (entry as AuditEntry).seq, reason: 'Again' }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('an edit replaced by a later edit cannot be reverted on its own', async () => {
    const { engine, id, pressure } = await setup();
    const [first] = await engine.decide(edit(id, pressure, '1508.6'));
    await engine.decide(edit(id, pressure, '1508.7'));
    await expect(
      engine.decide({ kind: 'revert', seq: (first as AuditEntry).seq, reason: 'Undo' }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('a source.add entry cannot be reverted', async () => {
    const { engine } = await setup();
    const add = (await engine.listAudit({ action: ['source.add'] })).items[0] as AuditEntry;
    await expect(engine.decide({ kind: 'revert', seq: add.seq, reason: 'Remove it' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('a converted column cannot be edited, and a step others depend on cannot be removed', async () => {
    const engine = await withProject();
    const ds = await checked(engine, 'csv_well_daily_golden.csv');
    const pressure = await columnId(engine, ds.id, 'Pressure');
    await awaitJob(
      engine,
      await engine.applyStep(
        ds.id,
        { kind: 'convert_unit', columnId: pressure, toUnit: 'kPa', mode: 'add_column' },
        'kPa too',
      ),
    );
    const derived = `${pressure}~kPa`;
    await expect(engine.decide(edit(ds.id, derived, '1'))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await awaitJob(
      engine,
      await engine.applyStep(
        ds.id,
        { kind: 'filter', predicate: { column: derived, op: 'gt', value: 12_000 } },
        'High only',
      ),
    );
    await expect(engine.removeStep(ds.id, 's1', 'No longer needed')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await engine.removeStep(ds.id, 's2', 'Filter not needed');
    await engine.removeStep(ds.id, 's1', 'Conversion not needed');
    expect((await engine.getProject()).datasets[0]?.steps).toEqual([]);
  });

  it('every change to a read-only project is refused with READ_ONLY_PROJECT', async () => {
    const { bytes, datasetId } = await savedProject();
    const tampered = rewriteTwp(bytes, (files) => {
      setText(files, 'audit.jsonl', text(files, 'audit.jsonl').replace('Report in kPa', 'Report in psi'));
    });
    const { engine, report } = await open(tampered);
    expect(report.readOnly).toBe(true);
    const pressure = 'c2';
    const issue = (await engine.listIssues({ datasetId, limit: 1 })).items[0];
    const refused = { code: 'READ_ONLY_PROJECT' };
    const decisions: Decision[] = [
      { kind: 'edit_cell', datasetId, rowId: 0, columnId: pressure, value: { value: 1 }, reason: 'Change it' },
      { kind: 'accept_issue', issueId: issue?.id ?? 'I-x', rows: 'all', reason: 'Accept it' },
      { kind: 'exclude_rows', datasetId, rows: [0], reason: 'Exclude it' },
      { kind: 'comment_issue', issueId: issue?.id ?? 'I-x', text: 'Note' },
      { kind: 'override_detection', datasetId, columnId: pressure, property: 'unit', value: 'kPa', reason: 'Unit' },
      { kind: 'set_project_area', bbox: null, reason: 'Clear it' },
      { kind: 'revert', seq: 1, reason: 'Undo it' },
    ];
    for (const d of decisions) await expect(engine.decide(d), d.kind).rejects.toMatchObject(refused);
    const file = { kind: 'bytes' as const, bytes: fixtureBytes('csv_pipe_delimited.csv'), name: 'x.csv' };
    await expect(engine.importFile(file)).rejects.toMatchObject(refused);
    await expect(engine.runChecks(datasetId)).rejects.toMatchObject(refused);
    await expect(
      engine.applyStep(datasetId, { kind: 'select_columns', columnIds: ['c0'] }, 'Keep one'),
    ).rejects.toMatchObject(refused);
    await expect(engine.removeStep(datasetId, 's1', 'Remove it')).rejects.toMatchObject(refused);
    await expect(engine.exportData({ datasetId, profile: 'csv' })).rejects.toMatchObject(refused);
    await expect(engine.saveProject()).rejects.toMatchObject(refused);
    // Reading still works, so the project can be inspected.
    expect((await engine.getRows({ datasetId, stage: 'working', offset: 0, limit: 5 })).rows).toHaveLength(5);
  });

  it('accepting rows that are not open is refused', async () => {
    const engine = await withProject();
    const ds = await checked(engine, 'csv_duplicates_rows_and_keys.csv');
    const dup = await issueOf(engine, ds.id, 'TW-DQ-003');
    await expect(
      engine.decide({ kind: 'accept_issue', issueId: dup.id, rows: [0], reason: 'Fine' }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });
});

describe('import settings', () => {
  it('records a changed delimiter as its own detection.override entry after the detected import', async () => {
    const engine = await withProject();
    const bytes = fixtureBytes('csv_semicolon_decimalcomma_cp1252.csv');
    const preview = await engine.sniff({ kind: 'bytes', bytes, name: 'semi.csv' });
    const options = preview.sniff.options;
    if (options.format !== 'csv') throw new Error('expected CSV');
    const chosen = { ...options, csv: { ...options.csv, delimiter: ',' as const } };
    const repreview = await engine.sniff({ kind: 'bytes', bytes, name: 'semi.csv' }, { options: chosen });
    expect(repreview.columns.length).not.toBe(preview.columns.length);
    await expect(
      awaitJob(engine, await engine.importFile({ kind: 'bytes', bytes, name: 'semi.csv' }, { options: chosen })),
    ).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    const ds = await awaitJob<{ id: string; columnCount: number }>(
      engine,
      await engine.importFile(
        { kind: 'bytes', bytes, name: 'semi.csv' },
        { options: chosen, overrideReason: 'Testing the comma' },
      ),
    );
    expect(ds.columnCount).toBe(repreview.columns.length);
    const overrides = (await engine.listAudit({ action: ['detection.override'] })).items;
    const { columns } = await engine.getSchema(ds.id);
    // The entry of a change of reading keeps the columns as they were planned (D-53).
    const payload = { property: 'delimiter', spec: expect.objectContaining({ options: chosen, columns }) as unknown };
    expect(overrides).toEqual([expect.objectContaining({ old: ';', new: ',', reason: 'Testing the comma', payload })]);
  });
});

describe('daily reports (D-48)', () => {
  const file = () => ({
    kind: 'bytes' as const,
    bytes: fixtureBytes('xlsx_daily_reports_month.xlsx'),
    name: 'month.xlsx',
  });
  const xlsxOf = (o: FormatOptions): XlsxOptions => {
    if (o.format !== 'xlsx') throw new Error('expected a workbook');
    return o.xlsx;
  };

  it('records the sheets and totals rows the user chose as overrides of the detected import', async () => {
    const engine = await withProject();
    const preview = await engine.sniff(file());
    const detected = xlsxOf(preview.sniff.options);
    expect(detected).toMatchObject({ sheet: '01', sheets: ['01', '02', '03', '04', '05'], totals: 'leave-out' });
    expect(preview.sniff.alikeSheets).toEqual(['01', '02', '03', '04', '05']);
    const { sheets: _s, totals: _t, ...alone } = detected;
    const chosen: FormatOptions = { format: 'xlsx', xlsx: alone };
    const ds = await awaitJob<DatasetSummary>(
      engine,
      await engine.importFile(file(), { options: chosen, overrideReason: 'Only the first report' }),
    );
    expect(ds.rowCount).toBe(7);
    const overrides = (await engine.listAudit({ action: ['detection.override'] })).items;
    const chose = overrides.map((e) => [(e.payload as { property: string }).property, e.old, e.new]);
    expect(chose).toEqual([
      ['sheets', ['01', '02', '03', '04', '05'], null],
      ['totals', 'leave-out', 'keep'],
    ]);
    const schema = await engine.getSchema(ds.id);
    expect(schema.source).toMatchObject({ sheet: '01' });
    expect(schema.source.stack).toBeUndefined();
    expect(schema.columns.map((c) => c.name)).not.toContain('Report date');

    // An override reads the sheets as one again, and a save replays every choice.
    await engine.decide({
      kind: 'override_detection',
      datasetId: ds.id,
      property: 'sheets',
      value: ['01', '05'],
      reason: 'The whole month',
    });
    let after = await engine.getSchema(ds.id);
    expect(after.source.stack).toEqual({ sheets: ['01', '02', '03', '04', '05'], column: 7, cell: 'C2' });
    expect(after.rowCount).toBe(36);
    await engine.decide({
      kind: 'override_detection',
      datasetId: ds.id,
      property: 'totals',
      value: 'leave-out',
      reason: 'Totals are sums',
    });
    after = await engine.getSchema(ds.id);
    expect(after.rowCount).toBe(31);
    await expect(
      engine.decide({
        kind: 'override_detection',
        datasetId: ds.id,
        property: 'totals',
        value: 'drop',
        reason: 'Bad value',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      engine.decide({
        kind: 'override_detection',
        datasetId: ds.id,
        property: 'sheets',
        value: ['01'],
        reason: 'Bad value',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Another sheet is laid out again, and still read with the sheets that share its table.
    await engine.decide({
      kind: 'override_detection',
      datasetId: ds.id,
      property: 'sheet',
      value: '03',
      reason: 'Start mid-month',
    });
    after = await engine.getSchema(ds.id);
    expect(after.source).toMatchObject({ sheet: '03', stack: { sheets: ['01', '02', '03', '04', '05'] } });
    expect(after.rowCount).toBe(31);
    await engine.decide({
      kind: 'override_detection',
      datasetId: ds.id,
      property: 'sheet',
      value: 'Summary',
      reason: 'The summary',
    });
    // The sheet keeps the table number chosen before, as the import preview's own choice of table follows it.
    expect((await engine.getSchema(ds.id)).columns).toEqual([]);
    await engine.decide({
      kind: 'override_detection',
      datasetId: ds.id,
      property: 'tableIndex',
      value: 0,
      reason: 'Its only table',
    });
    after = await engine.getSchema(ds.id);
    expect(after.source).toMatchObject({ sheet: 'Summary' });
    expect(after.source.stack).toBeUndefined();
    expect(after.columns.map((c) => c.name)).toEqual(['Well', 'Days on', 'Oil', 'Gas', 'Water']);

    const saved = await awaitJob<SaveResult>(engine, await engine.saveProject());
    const { engine: again, report } = await open(saved.bytes as Uint8Array);
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(await again.getSchema(ds.id)).toEqual(after);
  });
});
