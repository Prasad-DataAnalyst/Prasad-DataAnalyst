/**
 * The methane outputs (FR-MET-12, SAD decision D-40): the reconciliation report is exported as a
 * validated package, only by an Analyst and only with settings; it records an export that names no
 * dataset, and its manifest, README and report say what the reconciliation found, with the SHA-256
 * of the reconciliation the reconcile job gives. The conformance tests hold the native engine to
 * the same package.
 */
import { describe, expect, it } from 'vitest';
import { readPdf } from '@tw/formats-pdf';
import { openWorkbook } from '@tw/formats-xlsx';
import { checksumsFile, readZip, sha256Hex, writeZip } from '@tw/io';
import {
  canonicalJson,
  schemas,
  type Decision,
  type DatasetSummary,
  type JsonValue,
  type MethaneExportResult,
  type Reconciliation,
  type RunSignal,
} from '@tw/model';
import { readBack } from '@tw/export';
import type { LocalEngine } from './engine';
import { awaitJob, withProject } from './__fixtures__/session';

async function importText(engine: LocalEngine, name: string, lines: string[]): Promise<DatasetSummary> {
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
  return awaitJob<DatasetSummary>(engine, await engine.importFile({ kind: 'bytes', bytes, name }));
}

const none = {
  asset: null,
  source: null,
  rate: null,
  uncertainty: null,
  time: null,
  hours: null,
  wind: null,
  technology: null,
};

/** An inventory of three sites, an aerial survey of two and a satellite detection, with settings. */
async function methaneProject(settings = true): Promise<LocalEngine> {
  const engine = await withProject();
  const inv = await importText(engine, 'inventory.csv', [
    'Site,Source,Rate (kg/h)',
    'North,Tank,2',
    'North,Seal,1.5',
    'South,Tank,1',
    'West,Flare,4',
  ]);
  const sur = await importText(engine, 'survey.csv', [
    'Site,Source,Rate (kg/h),Day',
    'North,Tank,6,2026-03-02',
    'North,Seal,2,2026-03-02',
    'South,Tank,1.2,2026-06-10',
    'Pad 9,,2,2026-06-11',
    'South,Tank,1,2027-01-01',
  ]);
  const sat = await importText(engine, 'satellite.csv', ['Site,Rate (kg/h),Day', 'West,250,2026-04-01']);
  const decisions: Decision[] = [
    {
      kind: 'set_methane_role',
      datasetId: inv.id,
      role: { ...none, kind: 'inventory', site: 'c0', source: 'c1', rate: 'c2' },
      reason: 'Per the operator inventory',
    },
    {
      kind: 'set_methane_role',
      datasetId: sur.id,
      role: {
        ...none,
        kind: 'measurements',
        site: 'c0',
        source: 'c1',
        rate: 'c2',
        time: 'c3',
        technology: 'aerial-lidar',
      },
      reason: 'The 2026 aerial survey',
    },
    {
      kind: 'set_methane_role',
      datasetId: sat.id,
      role: { ...none, kind: 'measurements', site: 'c0', rate: 'c1', time: 'c2', technology: 'satellite-point-source' },
      reason: 'The satellite detections',
    },
  ];
  if (settings) {
    decisions.push({
      kind: 'set_reconciliation',
      settings: { from: '2026-01-01', to: '2026-12-31', inventoryUncertainty: 30, iterations: 500, seed: 3 },
      reason: 'The 2026 reporting year',
    });
  }
  for (const d of decisions) await engine.decide(d);
  return engine;
}

async function exported(
  engine: LocalEngine,
  output: MethaneExportResult['manifest']['output'] = 'reconciliation-report',
): Promise<MethaneExportResult> {
  return awaitJob<MethaneExportResult>(engine, await engine.exportMethane({ output }));
}

/** A sheet's rows as read back, the header row first, each row as wide as the header. */
function sheetRows(bytes: Uint8Array, name: string): unknown[][] {
  const sheet = openWorkbook(bytes).readSheet(name);
  const width = sheet.rows[0]?.cells.length ?? 0;
  return sheet.rows.map((row) => {
    const out: unknown[] = new Array<unknown>(width).fill(null);
    for (const cell of row.cells) out[cell.c] = cell.v;
    return out;
  });
}

describe('the methane reconciliation report', () => {
  it('is refused without settings, for an output that does not exist and for a Reviewer', async () => {
    const bare = await methaneProject(false);
    await expect(bare.exportMethane({ output: 'reconciliation-report' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'The project has no reconciliation settings.',
    });
    const engine = await methaneProject();
    await expect(engine.exportMethane({ output: 'workbook' as 'reconciliation-report' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'The methane output workbook does not exist.',
    });
    await engine.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
    await expect(engine.exportMethane({ output: 'reconciliation-report' })).rejects.toMatchObject({
      code: 'ROLE_NOT_ALLOWED',
    });
    expect((await engine.getProject()).exports).toEqual([]);
  });

  it('is a validated package that records an export naming no dataset', async () => {
    const engine = await methaneProject();
    const reconciliation = await awaitJob<Reconciliation>(engine, await engine.reconcile());
    const r = await exported(engine);
    expect(r.validation.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.validation.checks.map((c) => `${c.id} ${c.file ?? ''}`)).toEqual([
      'RB-OPEN reconciliation.pdf',
      'RB-PDF-STRUCTURE reconciliation.pdf',
      'RB-PDF-TEXT reconciliation.pdf',
      'RB-PDF-CONTENT reconciliation.pdf',
      'RB-PKG-CHECKSUMS ',
      'RB-PKG-CONTENTS ',
      'RB-OPEN package:reconciliation.pdf',
      'RB-PDF-STRUCTURE package:reconciliation.pdf',
      'RB-PDF-TEXT package:reconciliation.pdf',
      'RB-PDF-CONTENT package:reconciliation.pdf',
    ]);
    expect(r.packageName).toBe(`Engine test-${r.exportId}.zip`);
    const m = r.manifest;
    expect(schemas.methaneExportManifest.safeParse(m).error?.issues ?? []).toEqual([]);
    // The reconciliation it reports is the one the reconcile job gives, to the bit.
    expect(m.reconciliation.sha256).toBe(sha256Hex(canonicalJson(reconciliation as unknown as JsonValue)));
    expect(m.reconciliation).toMatchObject({ periodHours: 8760, sites: 4, compared: 2, investigations: 0 });
    expect(m.datasets.map((d) => [d.name, d.kind, d.technology, d.use, d.rows, d.counted])).toEqual([
      ['inventory', 'inventory', null, 'inventory', 4, 4],
      ['survey', 'measurements', 'aerial-lidar', 'measurements', 5, 4],
      ['satellite', 'measurements', 'satellite-point-source', 'screening', 1, 1],
    ]);
    expect(m.datasets.map((d) => d.source?.name)).toEqual(['inventory.csv', 'survey.csv', 'satellite.csv']);
    expect(m.rulePacks.map((p) => p.id)).toEqual(['tracewell.ogmp']);
    // North is measured higher, Pad 9 is measured and not in the inventory, West has a screening detection.
    expect(m.openWarnings.sites).toBe(3);
    expect(m.files.map((f) => [f.path, f.role])).toEqual([
      ['reconciliation.pdf', 'report'],
      ['README.txt', 'readme'],
      ['audit.jsonl', 'audit'],
    ]);

    const zip = readZip(r.bytes as Uint8Array);
    expect(zip.paths().sort()).toEqual([
      'CHECKSUMS.sha256',
      'README.txt',
      'audit.jsonl',
      'manifest.json',
      'reconciliation.pdf',
    ]);
    expect(readBack.methanePackage(r.bytes as Uint8Array, m).every((c) => c.ok)).toBe(true);
    const readme = zip.readText('README.txt');
    expect(readme).toContain(`SHA-256 of its canonical JSON: ${m.reconciliation.sha256}`);
    expect(readme).toContain('OPEN WARNINGS');
    expect(readme).toContain('North calls for an investigation and has none: measured higher than the inventory');
    const pdf = readPdf(zip.read('reconciliation.pdf'));
    const lines = pdf.pages.flatMap((p) => p.texts.map((t) => t.text));
    expect(lines[0]).toBe('Methane reconciliation: Engine test');
    expect(lines).toContain(m.reconciliation.sha256);
    expect(lines).toContain('Sites to investigate');

    // Recorded as an export of no dataset, which the project lists.
    const project = await engine.getProject();
    expect(project.exports).toEqual([
      {
        exportId: r.exportId,
        profile: 'reconciliation-report',
        packageName: r.packageName,
        packageSha256: r.packageSha256,
        createdAt: m.createdAt,
        ok: true,
      },
    ]);
    const last = (await engine.listAudit({ limit: 1, order: 'desc' })).items[0];
    expect(last).toMatchObject({ action: 'export.create', target: {}, new: { packageName: r.packageName } });
  });

  it('records nothing when cancelled', async () => {
    const engine = await methaneProject();
    const handle = await engine.exportMethane({ output: 'reconciliation-report' });
    await engine.cancelJob(handle.jobId);
    await expect(awaitJob(engine, handle)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect((await engine.getProject()).exports).toEqual([]);
  });
});

describe('the OGMP 2.0 reconciliation workbook', () => {
  it('holds the reconciliation cell for cell, read back before it is offered', async () => {
    const engine = await methaneProject();
    await engine.decide({
      kind: 'set_investigation',
      site: 'North',
      investigation: {
        site: 'North',
        cause: 'missing-source',
        explanation: 'A vent the register lacked.',
        adjustment: 3,
        uncertainty: 20,
      },
      reason: 'Found on the follow-up visit',
    });
    const reconciliation = await awaitJob<Reconciliation>(engine, await engine.reconcile());
    const r = await exported(engine, 'ogmp-workbook');
    expect(r.validation.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.validation.checks.map((c) => `${c.id} ${c.file ?? ''}`)).toEqual([
      'RB-OPEN ogmp-reconciliation.xlsx',
      'RB-XLSX-STRUCTURE ogmp-reconciliation.xlsx',
      'RB-XLSX-TYPES ogmp-reconciliation.xlsx',
      'RB-XLSX-VALUES ogmp-reconciliation.xlsx',
      'RB-PKG-CHECKSUMS ',
      'RB-PKG-CONTENTS ',
      'RB-OPEN package:ogmp-reconciliation.xlsx',
      'RB-XLSX-STRUCTURE package:ogmp-reconciliation.xlsx',
      'RB-XLSX-TYPES package:ogmp-reconciliation.xlsx',
      'RB-XLSX-VALUES package:ogmp-reconciliation.xlsx',
    ]);
    const m = r.manifest;
    expect(m.output).toBe('ogmp-workbook');
    expect(m.reconciliation.sha256).toBe(sha256Hex(canonicalJson(reconciliation as unknown as JsonValue)));
    expect(m.files.map((f) => [f.path, f.role])).toEqual([
      ['ogmp-reconciliation.xlsx', 'workbook'],
      ['README.txt', 'readme'],
      ['audit.jsonl', 'audit'],
    ]);
    const zip = readZip(r.bytes as Uint8Array);
    expect(zip.readText('README.txt')).toContain('Tracewell methane export: ogmp-workbook');
    const xlsx = zip.read('ogmp-reconciliation.xlsx');
    expect(openWorkbook(xlsx).sheets.map((x) => x.name)).toEqual([
      'Summary',
      'Sites',
      'Visits',
      'Investigations',
      'Coverage',
      'Datasets',
      'Left out and noted',
      'Technologies',
      'Decisions',
    ]);

    // Each visit counted, by site, with the rate the site's measured rate is the mean of: North's
    // is its tank's 6 kg/h and its seal's 2.
    expect(sheetRows(xlsx, 'Visits')).toEqual([
      ['Site', 'Dataset', 'Dataset ID', 'Technology', 'Day', 'Rate [kg/h]', 'Measurements', 'Non-detects'],
      ['North', 'survey', 'd2', 'aerial-lidar', { date: '2026-03-02' }, 8, 2, 0],
      ['Pad 9', 'survey', 'd2', 'aerial-lidar', { date: '2026-06-11' }, 2, 1, 0],
      ['South', 'survey', 'd2', 'aerial-lidar', { date: '2026-06-10' }, 1.2, 1, 0],
    ]);

    // The sites at full precision, as the reconciliation gives them, and over the period in tonnes.
    const sites = sheetRows(xlsx, 'Sites');
    const header = sites[0] as string[];
    const col = (name: string) => header.indexOf(name);
    const row = (site: string) => sites.find((x) => x[0] === site) as unknown[];
    const north = reconciliation.sites.find((x) => x.site === 'North');
    expect(row('North')[col('Inventory [kg/h]')]).toBe(north?.inventory?.value);
    expect(row('North')[col('Gap high [kg/h]')]).toBe(north?.gap?.high);
    expect(row('North')[col('Inventory over the period [t]')]).toBe((3.5 * 8760) / 1000);
    expect(row('North')[col('Investigation')]).toBe('a source the inventory lacks');
    expect(row('North')[col('Adjustment [kg/h]')]).toBe(3);
    expect(row('North')[col('Inventory after investigation [kg/h]')]).toBe(north?.adjusted?.inventory.value);
    expect(row('North')[col('To investigate')]).toBe(null);
    expect(row('Pad 9')[col('To investigate')]).toBe('detected but not in the inventory');
    expect(row('West')[col('Status')]).toBe('not measured');
    expect(row('West')[col('To investigate')]).toBe('screening detections');

    const summary = sheetRows(xlsx, 'Summary');
    expect(summary.find((x) => x[0] === 'Reconciliation SHA-256')).toEqual([
      'Reconciliation SHA-256',
      m.reconciliation.sha256,
      null,
      null,
      null,
      null,
    ]);
    expect(summary.find((x) => x[0] === 'Period')).toEqual(['Period', null, 8760, null, null, 'h']);
    expect(sheetRows(xlsx, 'Investigations')).toEqual([
      ['Site', 'Cause', 'Adjustment [kg/h]', 'Adjustment uncertainty [%]', 'Explanation'],
      ['North', 'a source the inventory lacks', 3, 20, 'A vent the register lacked.'],
    ]);
    expect(sheetRows(xlsx, 'Left out and noted')).toEqual([
      ['Dataset', 'Dataset ID', 'What', 'Why', 'Rows'],
      ['inventory', 'd1', 'noted', "no uncertainty stated, so the settings' one", 4],
      ['survey', 'd2', 'left out', 'outside the period', 1],
    ]);
    const decisions = sheetRows(xlsx, 'Decisions');
    expect(decisions.map((x) => x[4])).toEqual([
      'Action',
      'dataset.methane',
      'dataset.methane',
      'dataset.methane',
      'project.reconciliation',
      'project.investigation',
    ]);
    expect((await engine.getProject()).exports.map((e) => e.profile)).toEqual(['ogmp-workbook']);
  });
});

describe('the verifier evidence package', () => {
  const pdfChecks = ['RB-OPEN', 'RB-PDF-STRUCTURE', 'RB-PDF-TEXT', 'RB-PDF-CONTENT'];
  const xlsxChecks = ['RB-OPEN', 'RB-XLSX-STRUCTURE', 'RB-XLSX-TYPES', 'RB-XLSX-VALUES'];
  const csvChecks = ['RB-OPEN', 'RB-CSV-ENCODING', 'RB-HEADER', 'RB-ROWS', 'RB-VALUES'];
  const rowsFiles = ['rows/d1-inventory.csv', 'rows/d2-survey.csv', 'rows/d3-satellite.csv'];
  const dataChecks = (at: string) => [
    ...pdfChecks.map((id) => `${id} ${at}reconciliation.pdf`),
    ...xlsxChecks.map((id) => `${id} ${at}ogmp-reconciliation.xlsx`),
    `RB-JSON-CONTENT ${at}reconciliation.json`,
    `RB-JSON-CONTENT ${at}technologies.json`,
    ...rowsFiles.flatMap((f) => csvChecks.map((id) => `${id} ${at}${f}`)),
  ];

  it('holds every row read with what the reconciliation made of it, its JSON and the source files', async () => {
    const engine = await methaneProject();
    const reconciliation = await awaitJob<Reconciliation>(engine, await engine.reconcile());
    const r = await exported(engine, 'verifier-package');
    expect(r.validation.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.validation.checks.map((c) => `${c.id} ${c.file ?? ''}`)).toEqual([
      ...dataChecks(''),
      'RB-PKG-CHECKSUMS ',
      'RB-PKG-CONTENTS ',
      ...dataChecks('package:'),
    ]);
    const m = r.manifest;
    expect(m.output).toBe('verifier-package');
    expect(schemas.methaneExportManifest.safeParse(m).error?.issues ?? []).toEqual([]);
    const sources = m.datasets.map((d) => d.source as NonNullable<(typeof d)['source']>);
    expect(m.files.map((f) => [f.path, f.role])).toEqual([
      ['reconciliation.pdf', 'report'],
      ['ogmp-reconciliation.xlsx', 'workbook'],
      ['reconciliation.json', 'reconciliation'],
      ['technologies.json', 'technologies'],
      ...rowsFiles.map((f) => [f, 'rows']),
      ...sources.map((s) => [`originals/${s.fileId}/${s.name}`, 'original']),
      ['README.txt', 'readme'],
      ['audit.jsonl', 'audit'],
    ]);

    const zip = readZip(r.bytes as Uint8Array);
    // The reconciliation's canonical JSON, whose SHA-256 the manifest, report and workbook give.
    expect(zip.readText('reconciliation.json')).toBe(canonicalJson(reconciliation as unknown as JsonValue));
    expect(sha256Hex(zip.read('reconciliation.json'))).toBe(m.reconciliation.sha256);
    expect(sha256Hex(zip.read('technologies.json'))).toBe(m.technologies.sha256);
    // Each source file byte for byte, in a folder named after its SHA-256.
    for (const s of sources) expect(sha256Hex(zip.read(`originals/${s.fileId}/${s.name}`))).toBe(s.fileId);
    expect(zip.readText(`originals/${sources[2]?.fileId ?? ''}/satellite.csv`)).toBe(
      'Site,Rate (kg/h),Day\nWest,250,2026-04-01\n',
    );

    // Every row of each dataset, what the reconciliation made of it, then the row as it is.
    const lines = (path: string) => zip.readText(path).split('\r\n');
    const head = 'Row ID,Outcome,For site,Counted as,On day,For source,Rate read [kg/h],Uncertainty used [%],Why';
    expect(lines('rows/d1-inventory.csv')).toEqual([
      `${head},Site,Source,Rate [kg/h]`,
      '0,counted,North,inventory rate,,Tank,2,30,"no uncertainty stated, so the settings\' one",North,Tank,2',
      '1,counted,North,inventory rate,,Seal,1.5,30,"no uncertainty stated, so the settings\' one",North,Seal,1.5',
      '2,counted,South,inventory rate,,Tank,1,30,"no uncertainty stated, so the settings\' one",South,Tank,1',
      '3,counted,West,inventory rate,,Flare,4,30,"no uncertainty stated, so the settings\' one",West,Flare,4',
      '',
    ]);
    expect(lines('rows/d2-survey.csv')).toEqual([
      `${head},Site,Source,Rate [kg/h],Day`,
      '0,counted,North,detection,2026-03-02,Tank,6,87,,North,Tank,6,2026-03-02',
      '1,counted,North,detection,2026-03-02,Seal,2,87,,North,Seal,2,2026-03-02',
      '2,counted,South,detection,2026-06-10,Tank,1.2,87,,South,Tank,1.2,2026-06-10',
      '3,counted,Pad 9,detection,2026-06-11,,2,87,,Pad 9,,2,2026-06-11',
      '4,left out,South,,,,,,outside the period,South,Tank,1,2027-01-01',
      '',
    ]);
    expect(lines('rows/d3-satellite.csv')).toEqual([
      `${head},Site,Rate [kg/h],Day`,
      '0,counted,West,screening detection,2026-04-01,,250,,,West,250,2026-04-01',
      '',
    ]);

    const readme = zip.readText('README.txt');
    expect(readme).toContain('Tracewell methane export: verifier-package');
    expect(readme).toContain(
      "  Each file in rows/ holds every row of a dataset's working stage, in the order the reconciliation",
    );
    expect(readme).toContain(
      '  5. originals/ holds each source file byte for byte, in a folder named after its SHA-256.',
    );
    for (const f of m.files.filter((x) => x.role !== 'readme')) {
      expect(readme).toContain(`  ${f.path}  ${f.size} bytes  SHA-256 ${f.sha256}`);
    }
    expect((await engine.getProject()).exports.map((e) => e.profile)).toEqual(['verifier-package']);
  });

  it('says why a row is left out or not used, and what was assumed of it', async () => {
    const engine = await withProject();
    const ops = await importText(engine, 'operations.csv', [
      'Site,Hours,Day',
      'North,700,2026-02-01',
      ',10,2026-02-02',
      'North,,2026-02-03',
      'North,9000,2026-02-04',
      '=cmd,5,2026-02-05',
    ]);
    const odd = await importText(engine, 'odd.csv', ['Site,Rate (kg/h),Day', 'North,1,2026-02-01']);
    await engine.decide({
      kind: 'set_methane_role',
      datasetId: ops.id,
      role: { ...none, kind: 'operations', site: 'c0', hours: 'c1', time: 'c2' },
      reason: 'Operating hours',
    });
    // Measurements with no rate column cannot be used.
    await engine.decide({
      kind: 'set_methane_role',
      datasetId: odd.id,
      role: { ...none, kind: 'measurements', site: 'c0', time: 'c2', technology: 'aerial-lidar' },
      reason: 'A survey',
    });
    await engine.decide({
      kind: 'set_reconciliation',
      settings: { from: '2026-01-01', to: '2026-12-31', inventoryUncertainty: 30, iterations: 100, seed: 1 },
      reason: 'The 2026 reporting year',
    });
    const r = await exported(engine, 'verifier-package');
    expect(r.validation.checks.filter((c) => !c.ok)).toEqual([]);
    const zip = readZip(r.bytes as Uint8Array);
    const lines = (path: string) => zip.readText(path).split('\r\n');
    expect(lines('rows/d1-operations.csv').slice(1)).toEqual([
      '0,counted,North,operating hours,2026-02-01,,700,,,North,700,2026-02-01',
      '1,left out,,,,,,,no site,,10,2026-02-02',
      '2,left out,North,,,,,,no operating hours,North,,2026-02-03',
      "3,left out,North,,,,,,operating hours below zero or above the period's,North,9000,2026-02-04",
      // A spreadsheet would run the site's name as a formula, so it is written with an apostrophe.
      "4,counted,'=cmd,operating hours,2026-02-05,,5,,,'=cmd,5,2026-02-05",
      '',
    ]);
    expect(lines('rows/d1-operations.csv')[0]).toContain(',Hours read [h],');
    expect(lines('rows/d2-odd.csv').slice(1)).toEqual([
      '0,not used,,,,,,,Measurements need a rate and a time column to be reconciled.,North,1,2026-02-01',
      '',
    ]);
  });

  it('says what each run signal reading meant, how long it held, and what counts as running', async () => {
    const engine = await withProject();
    const runs = await importText(engine, 'runs.csv', [
      'Site,Tag,Read at,Status',
      'North,K-101,2026-01-01T00:00:00Z,Running',
      'North,K-101,2026-01-04T08:00:00Z,Off',
      'North,K-101,2026-01-04T08:30:00Z,Tripped',
      'North,K-101,2026-01-05T00:00:00Z,Running',
      'North,K-101,2026-01-05T00:00:00Z,Running',
      'North,,2026-01-05T00:00:00Z,Running',
      'North,K-101,2026-01-11T00:00:00Z,Running',
    ]);
    const power = await importText(engine, 'power.csv', ['Site,Day,Power (kW)', 'South,2026-01-01,350.5']);
    const survey = await importText(engine, 'survey.csv', [
      'Site,Rate (kg/h),Day',
      'North,4,2026-01-05',
      'South,2,2026-01-05',
      'West,1,2026-01-05',
    ]);
    const signal = (datasetId: string, time: string, s: RunSignal): Decision => ({
      kind: 'set_methane_role',
      datasetId,
      role: { ...none, kind: 'operations', site: 'c0', time, signal: s },
      reason: 'Per the operator',
    });
    const states = { test: 'states' as const, running: ['Running', 'Idle'], stopped: ['Off'] };
    const decisions: Decision[] = [
      signal(runs.id, 'c2', { column: 'c3', equipment: 'c1', condition: states }),
      signal(power.id, 'c1', {
        column: 'c2',
        equipment: null,
        condition: { test: 'at-least', value: 0.5, unit: 'kW' },
      }),
      {
        kind: 'set_methane_role',
        datasetId: survey.id,
        role: { ...none, kind: 'measurements', site: 'c0', rate: 'c1', time: 'c2', technology: 'aerial-lidar' },
        reason: 'The January survey',
      },
      {
        kind: 'set_reconciliation',
        settings: { from: '2026-01-01', to: '2026-01-10', inventoryUncertainty: 30, iterations: 100, seed: 1 },
        reason: 'The first ten days of 2026',
      },
    ];
    for (const d of decisions) await engine.decide(d);
    const r = await exported(engine, 'verifier-package');
    expect(r.validation.checks.filter((c) => !c.ok)).toEqual([]);
    const m = r.manifest;
    expect(schemas.methaneExportManifest.safeParse(m).error?.issues ?? []).toEqual([]);
    // The columns by name, and the condition as it is recorded; a dataset with no run signal has none.
    expect(m.datasets.map((d) => d.runSignal)).toEqual([
      { column: 'Status', time: 'Read at', equipment: 'Tag', condition: { ...states, running: ['Idle', 'Running'] } },
      { column: 'Power', time: 'Day', equipment: null, condition: { test: 'at-least', value: 0.5, unit: 'kW' } },
      undefined,
    ]);
    const zip = readZip(r.bytes as Uint8Array);
    const lines = (path: string) => zip.readText(path).split('\r\n');
    // K-101 ran for 80 hours, was off for half an hour, tripped for 15.5 and ran the last 144.
    expect(lines('rows/d1-runs.csv')).toEqual([
      'Row ID,Outcome,For site,Counted as,On day,For source,Hours read [h],Uncertainty used [%],Why,Site,Tag,Read at,Status',
      '0,counted,North,running,2026-01-01,,80,,,North,K-101,2026-01-01T00:00:00.000Z,Running',
      '1,counted,North,not running,2026-01-04,,0.5,,,North,K-101,2026-01-04T08:00:00.000Z,Off',
      '2,counted,North,state not known,2026-01-04,,15.5,,,North,K-101,2026-01-04T08:30:00.000Z,Tripped',
      '3,left out,North,,,,,,another reading at the same time,North,K-101,2026-01-05T00:00:00.000Z,Running',
      '4,counted,North,running,2026-01-05,,144,,,North,K-101,2026-01-05T00:00:00.000Z,Running',
      '5,left out,North,,,,,,no equipment named,North,,2026-01-05T00:00:00.000Z,Running',
      '6,left out,North,,,,,,outside the period,North,K-101,2026-01-11T00:00:00.000Z,Running',
      '',
    ]);
    expect(lines('rows/d2-power.csv')[1]).toBe('0,counted,South,running,2026-01-01,,24,,,South,2026-01-01,350.5');

    const xlsx = zip.read('ogmp-reconciliation.xlsx');
    const sites = sheetRows(xlsx, 'Sites');
    const at = (name: string) => (sites[0] as string[]).indexOf(name);
    expect(
      sites
        .slice(1)
        .map((x) => [x[0], x[at('Operating hours [h]')], x[at('Hours not known [h]')], x[at('Operating share')]]),
    ).toEqual([
      ['North', 224, 15.5, 224 / 240],
      ['South', 24, 216, 0.1],
      ['West', null, null, 1],
    ]);
    const datasets = sheetRows(xlsx, 'Datasets');
    const from = (datasets[0] as string[]).indexOf('Run signal');
    expect(datasets.map((x) => x.slice(from, from + 5))).toEqual([
      ['Run signal', 'Times', 'Equipment', 'Running when', 'Stopped when'],
      ['Status', 'Read at', 'Tag', 'Idle; Running', 'Off'],
      ['Power', 'Day', null, 'at least 0.5 kW', 'any other value'],
      [null, null, null, null, null],
    ]);

    const report = readPdf(zip.read('reconciliation.pdf')).pages.flatMap((p) => p.texts.map((t) => t.text));
    const after = (text: string, n: number) => report.slice(report.indexOf(text), report.indexOf(text) + n);
    expect(after('Run signals', 1)).toEqual(['Run signals']);
    for (const text of ['Idle; Running', 'Off', 'the site', 'at least 0.5 kW', 'any other value', '224.0', '15.5']) {
      expect(report).toContain(text);
    }
  });

  it('fails the JSON check for a file that is not the canonical JSON written', () => {
    const json = { b: [1, 2.5], a: 'x' } as JsonValue;
    const text = canonicalJson(json);
    const bytes = new TextEncoder().encode(text);
    const sha256 = sha256Hex(bytes);
    expect(readBack.json(bytes, 'x.json', { json, sha256 })).toEqual([
      {
        id: 'RB-JSON-CONTENT',
        ok: true,
        detail: 'The file parses as the canonical JSON written, with the SHA-256 the manifest gives.',
        file: 'x.json',
      },
    ]);
    const spaced = new TextEncoder().encode(JSON.stringify(json, null, 1));
    expect(readBack.json(spaced, 'x.json', { json, sha256 })[0]?.detail).toBe(
      'The file differs from the JSON written: it is not written as canonical JSON; its SHA-256 is not the one the manifest gives.',
    );
    const changed = new TextEncoder().encode(canonicalJson({ a: 'y', b: [1, 2.5] }));
    expect(readBack.json(changed, 'x.json', { json, sha256 })[0]?.detail).toBe(
      'The file differs from the JSON written: it does not hold the values written; its SHA-256 is not the one the manifest gives.',
    );
    expect(readBack.json(new TextEncoder().encode('{"a":'), 'x.json', { json, sha256 })[0]).toMatchObject({
      id: 'RB-JSON-CONTENT',
      ok: false,
    });
  });

  it('fails the contents check for a source file that is not the original', async () => {
    const engine = await methaneProject();
    const r = await exported(engine, 'verifier-package');
    const zip = readZip(r.bytes as Uint8Array);
    const original = r.manifest.files.find((f) => f.role === 'original')?.path as string;
    // The original swapped and the checksums written again: only the folder's SHA-256 tells.
    const entries = zip
      .paths()
      .filter((p) => p !== 'CHECKSUMS.sha256')
      .map((path) => ({
        path,
        data: path === original ? new TextEncoder().encode('Site\nElsewhere\n') : zip.read(path),
      }));
    const sums = checksumsFile(entries.map((e) => ({ path: e.path, sha256: sha256Hex(e.data) })));
    const forged = writeZip([...entries, { path: 'CHECKSUMS.sha256', data: new TextEncoder().encode(sums) }], {
      sort: true,
    });
    const checks = readBack.methanePackage(forged, r.manifest);
    expect(checks.map((c) => [c.id, c.ok])).toEqual([
      ['RB-PKG-CHECKSUMS', true],
      ['RB-PKG-CONTENTS', false],
    ]);
    expect(checks[1]?.detail).toBe(
      `Package contents problems: ${original} is not byte for byte the source file its folder names.`,
    );
  });
});
