/**
 * The methane outputs (FR-MET-12, SAD decision D-40): the reconciliation report is exported as a
 * validated package, only by an Analyst and only with settings; it records an export that names no
 * dataset, and its manifest, README and report say what the reconciliation found, with the SHA-256
 * of the reconciliation the reconcile job gives. The conformance tests hold the native engine to
 * the same package.
 */
import { describe, expect, it } from 'vitest';
import { readPdf } from '@tw/formats-pdf';
import { readZip, sha256Hex } from '@tw/io';
import {
  canonicalJson,
  schemas,
  type Decision,
  type DatasetSummary,
  type JsonValue,
  type MethaneExportResult,
  type Reconciliation,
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

async function exported(engine: LocalEngine): Promise<MethaneExportResult> {
  return awaitJob<MethaneExportResult>(engine, await engine.exportMethane({ output: 'reconciliation-report' }));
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
