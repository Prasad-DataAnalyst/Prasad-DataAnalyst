/**
 * Projects of native builds before protocol 0.50 (SAD section 9.4, decision D-52), for the
 * conformance and parity suites: those builds wrote a number as near to two shortest numbers as the
 * greater of the two, so the hashes of a log and the digests of its datasets are of other texts.
 */
import { expect } from 'vitest';
import { AuditLog, genesisHash, hashEntry } from '@tw/audit';
import type { EngineClient } from '@tw/engine-api';
import { checksumsFile, readZip, sha256Hex, writeZip } from '@tw/io';
import {
  canonicalJson,
  earlierCell,
  earlierJson,
  utf8,
  type DatasetId,
  type DatasetSummary,
  type JsonValue,
  type ProjectManifest,
  type ProjectOpenReport,
  type SaveResult,
  type Sha256Hex,
} from '@tw/model';
import { columnDigest } from '@tw/table';
import { newProject } from './harness';

/** Readings that a historian kept in 32 bits, with every digit they have, each as near to two shortest numbers. */
const HALFWAY_READINGS = [
  'time,tag,pressure (psig)',
  ...Array.from({ length: 12 }, (_, i) => `2026-04-01T00:${10 + i}:00Z,PT-1,${((65537 + 2 * i) / 131072).toFixed(17)}`),
  '',
].join('\n');

/** The digest of a stage's data (SAD section 9.4), its numbers written as those builds wrote them. */
async function earlierDigest(e: EngineClient, datasetId: DatasetId, stage: 'working' | 'output'): Promise<Sha256Hex> {
  const { columns } = await e.getSchema(datasetId, stage);
  const { rows, totalRows } = await e.getRows({ datasetId, stage, offset: 0, limit: 1000 });
  const digests = columns.map((c, i) => ({
    name: c.name,
    unit: c.unit.value,
    type: c.type.value,
    sha256: columnDigest(
      rows.map((r) => r.cells[i] ?? null),
      earlierCell,
    ),
  }));
  return sha256Hex(canonicalJson({ rowCount: totalRows, columns: digests }));
}

/**
 * The project open in `e`, saved as `bytes`, as a native build before protocol 0.50 saved it: the
 * hashes of its log and the digests of its datasets are of the numbers as those builds wrote them.
 * The rest of the file stays as it is, a native engine's saved working data included.
 */
async function before050(bytes: Uint8Array, e: EngineClient): Promise<Uint8Array> {
  const zip = readZip(bytes);
  const manifest = manifestOf(bytes);
  const datasets: ProjectManifest['datasets'] = [];
  for (const d of manifest.datasets) {
    const [workingDigest, outputDigest] = [
      await earlierDigest(e, d.id, 'working'),
      await earlierDigest(e, d.id, 'output'),
    ];
    datasets.push({ ...d, workingDigest, outputDigest });
  }
  let auditHead = { seq: 0, hash: genesisHash(manifest.projectId) };
  const { log } = AuditLog.fromJsonl(manifest.projectId, zip.readText('audit.jsonl'));
  const lines = log.entries().map((entry) => {
    // A save records the digests too.
    const payload = entry.action === 'project.save' ? { payload: { datasets } } : {};
    const unsealed = { ...entry, ...payload, prev: auditHead.hash };
    auditHead = { seq: entry.seq, hash: hashEntry(unsealed, earlierJson) };
    return `${earlierJson({ ...unsealed, hash: auditHead.hash } as unknown as JsonValue)}\n`;
  });
  const files = new Map(zip.paths().map((path) => [path, zip.read(path)]));
  files.set('audit.jsonl', utf8(lines.join('')));
  const entries = manifest.entries.map(({ path }) => {
    const data = files.get(path) as Uint8Array;
    return { path, size: data.length, sha256: sha256Hex(data) };
  });
  files.set('manifest.json', utf8(JSON.stringify({ ...manifest, datasets, auditHead, entries })));
  files.delete('CHECKSUMS.sha256');
  const sums = [...files].map(([path, data]) => ({ path, sha256: sha256Hex(data) }));
  files.set('CHECKSUMS.sha256', utf8(checksumsFile(sums)));
  return writeZip([...files].map(([path, data]) => ({ path, data, store: path === 'mimetype' })));
}

const manifestOf = (bytes: Uint8Array) => JSON.parse(readZip(bytes).readText('manifest.json')) as ProjectManifest;

const saved = async (e: EngineClient) => (await e.awaitJob<SaveResult>(await e.saveProject())).bytes as Uint8Array;

/** A project made in `e` on readings of 32 bits, as it is saved now and as a build before protocol 0.50 saved it. */
export async function savedNowAndBefore050(e: EngineClient): Promise<{ now: Uint8Array; before: Uint8Array }> {
  await newProject(e, 'Earlier');
  const bytes = utf8(HALFWAY_READINGS);
  const ds = await e.awaitJob<DatasetSummary>(await e.importFile({ kind: 'bytes', bytes, name: 'readings.csv' }));
  const columnId = (await e.getSchema(ds.id)).columns.find((c) => c.name === 'pressure')?.id as string;
  const value = { text: '0.5' };
  await e.decide({ kind: 'edit_cell', datasetId: ds.id, rowId: 1, columnId, value, reason: 'As the gauge read' });
  const now = await saved(e);
  const before = await before050(now, e);
  const [a, b] = [manifestOf(now), manifestOf(before)];
  expect(b.datasets.map((d) => d.workingDigest)).not.toEqual(a.datasets.map((d) => d.workingDigest));
  expect(b.datasets.map((d) => d.outputDigest)).not.toEqual(a.datasets.map((d) => d.outputDigest));
  expect(b.auditHead.hash).not.toBe(a.auditHead.hash);
  return { now, before };
}

/** Opens the earlier file in `e` with every check passing, to work on, and saves it as projects are saved now. */
export async function opensBefore050(e: EngineClient, project: { now: Uint8Array; before: Uint8Array }): Promise<void> {
  const open = async (bytes: Uint8Array) => {
    const report = await e.awaitJob<ProjectOpenReport>(
      await e.openProject({ kind: 'bytes', bytes, name: 'Earlier.twp' }),
    );
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.readOnly).toBe(false);
    expect(await e.verifyAudit()).toMatchObject({ ok: true });
  };
  await open(project.before);
  // Its digests are the ones every build gives now; the log's entries keep their hashes.
  const again = await saved(e);
  expect(manifestOf(again).datasets).toEqual(manifestOf(project.now).datasets);
  await open(again);
}
