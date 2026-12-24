/**
 * Projects of builds before SAD decision D-53, for the conformance and parity suites: those builds
 * knew only the unit names of the registry's release 2026.1, and the entry of a changed reading
 * setting, or of its revert, did not keep the columns it planned, so a replay plans them again.
 */
import { expect } from 'vitest';
import { AuditLog } from '@tw/audit';
import type { EngineClient } from '@tw/engine-api';
import { importSource, previewSource } from '@tw/ingest';
import { bytesSource, sha256Hex } from '@tw/io';
import {
  canonicalJson,
  utf8,
  type CellValue,
  type ColumnPlan,
  type DatasetSummary,
  type Decision,
  type FormatOptions,
  type JsonValue,
  type ProjectManifest,
  type ProjectOpenReport,
  type SaveResult,
} from '@tw/model';
import { readTwp, writeTwp } from '@tw/project';
import { columnDigest } from '@tw/table';
import { newProject } from './harness';

/** Columns in two units that release 2026.1 did not know, and in one that it did. */
const READINGS = [
  'Point,GCV (MJ/m3),Molar mass g/mol,Methane (mol%)',
  'ST-1,38.512,17.388,91.204',
  'ST-2,38.498,17.391,91.187',
  'ST-3,39.001,17.402,90.915',
  '',
].join('\n');
const FILE_NAME = 'gas_quality.csv';

/** The columns as every build before D-53 read them, and as a build since then does. */
const EARLIER = [
  ['Point', null],
  ['GCV (MJ/m3)', null],
  ['Molar mass g/mol', null],
  ['Methane', '%'],
];
const NOW = [
  ['Point', null],
  ['GCV', 'MJ/m3'],
  ['Molar mass', 'kg/kmol'],
  ['Methane', '%'],
];

const columns = async (e: EngineClient, datasetId: string) =>
  (await e.getSchema(datasetId)).columns.map((c) => [c.name, c.unit.value]);

const values = async (e: EngineClient, datasetId: string) =>
  (await e.getRows({ datasetId, stage: 'working', offset: 0, limit: 10 })).rows.map((r) => r.cells);

const saved = async (e: EngineClient) => (await e.awaitJob<SaveResult>(await e.saveProject())).bytes as Uint8Array;

const imported = async (e: EngineClient) =>
  e.awaitJob<DatasetSummary>(await e.importFile({ kind: 'bytes', bytes: utf8(READINGS), name: FILE_NAME }));

const readWithCommas = (datasetId: string): Decision => ({
  kind: 'override_detection',
  datasetId,
  property: 'decimalSeparator',
  value: ',',
  reason: 'The meter writes decimal commas',
});

/** The digest of the readings (SAD section 9.4) as an earlier build read them: as numbers, or as text. */
function earlierDigest(type: 'number' | 'string'): string {
  const lines = READINGS.trim()
    .split('\n')
    .slice(1)
    .map((l) => l.split(','));
  const cells = (i: number): CellValue[] =>
    lines.map((f) => (i > 0 && type === 'number' ? Number(f[i]) : (f[i] as string)));
  return sha256Hex(
    canonicalJson({
      rowCount: lines.length,
      columns: EARLIER.map(([name, unit], i) => ({
        name: name as string,
        unit: unit as string | null,
        type: i === 0 ? 'string' : type,
        sha256: columnDigest(cells(i)),
      })),
    }),
  );
}

/** How a build before D-53 planned the file, read as detected or with these options. */
async function earlierSpec(options?: FormatOptions) {
  const src = bytesSource(utf8(READINGS), FILE_NAME);
  const { spec } = await previewSource(src, { unitNames: '2026.1', ...(options === undefined ? {} : { options }) });
  const context = {
    signal: new AbortController().signal,
    memoryBudgetBytes: Number.MAX_SAFE_INTEGER,
    onProgress: () => undefined,
  };
  return (await importSource(src, 'd1', spec, context)).spec;
}

/**
 * A project as a build before D-53 saved it: the file imported twice, the first read with decimal
 * commas and that taken back, the second read with decimal commas. `firstRegistry` is the text of
 * the registry's release 2026.1, which such a file stores.
 */
export async function savedBeforeD53(e: EngineClient, firstRegistry: string): Promise<Uint8Array> {
  await newProject(e, 'Earlier units');
  const [first, second] = [await imported(e), await imported(e)];
  const [override] = await e.decide(readWithCommas(first.id));
  await e.decide({ kind: 'revert', seq: override?.seq ?? 0, reason: 'The meter writes points' });
  await e.decide(readWithCommas(second.id));
  // What this build recorded: the plan of the columns with each change of the reading.
  const log = (await e.listAudit({ offset: 0, limit: 100 })).items;
  const plans = log.flatMap((x) => {
    const p = x.payload as { spec?: { columns: ColumnPlan[] } } | undefined;
    return p?.spec === undefined ? [] : [[x.action, p.spec.columns.map((c) => [c.name, c.unit.value])]];
  });
  expect(plans).toEqual([
    ['source.add', NOW],
    ['source.add', NOW],
    ['detection.override', NOW],
    ['entry.revert', NOW],
    ['detection.override', NOW],
  ]);

  const twp = readTwp(await saved(e));
  if (twp.manifest === null || twp.auditJsonl === null) throw new Error('The project file cannot be read.');
  const { entries: _entries, format: _format, formatVersion: _version, caches: _caches, ...manifest } = twp.manifest;
  const digests: Record<string, string> = {
    [first.id]: earlierDigest('number'),
    [second.id]: earlierDigest('string'),
  };
  const datasets: ProjectManifest['datasets'] = manifest.datasets.map((d) => {
    const sha256 = digests[d.id] as string;
    return { ...d, workingDigest: sha256, outputDigest: sha256 };
  });
  const spec = (await earlierSpec()) as unknown as JsonValue;
  const rebuilt = new AuditLog(manifest.projectId);
  for (const entry of AuditLog.fromJsonl(manifest.projectId, twp.auditJsonl).log.entries()) {
    const { seq: _seq, at, actor, prev: _prev, hash: _hash, payload, ...draft } = entry;
    let p = payload as Record<string, JsonValue> | undefined;
    if (entry.action === 'source.add') p = { ...p, spec };
    else if (entry.action === 'project.save') p = { ...p, datasets: datasets as unknown as JsonValue };
    else if (entry.action === 'entry.revert') p = undefined;
    else if (entry.action === 'detection.override') p = { property: 'decimalSeparator' };
    rebuilt.append({ ...draft, ...(p === undefined ? {} : { payload: p }) }, at, actor);
  }
  return writeTwp({
    manifest: { ...manifest, datasets, auditHead: rebuilt.head },
    originals: [...twp.originals.values()],
    auditJsonl: rebuilt.toJsonl(),
    rulePacks: twp.rulePacks,
    unitRegistry: { version: '2026.1', json: firstRegistry },
  });
}

/** Opens a project file with every check passing. */
async function opened(e: EngineClient, bytes: Uint8Array): Promise<void> {
  const report = await e.awaitJob<ProjectOpenReport>(
    await e.openProject({ kind: 'bytes', bytes, name: 'Earlier.twp' }),
  );
  expect(report.checks.filter((c) => !c.ok)).toEqual([]);
  expect(report.readOnly).toBe(false);
}

/**
 * Opens the earlier project in `e` as it was saved: each column keeps the name and unit it had. A
 * file imported now, or a setting changed now, is read by today's unit names; the project then
 * saves and opens again, each entry replayed as it was made.
 */
export async function opensAsBeforeD53(e: EngineClient, bytes: Uint8Array): Promise<void> {
  await opened(e, bytes);
  const [first, second] = (await e.getProject()).datasets.map((d) => d.id) as [string, string];
  expect(await columns(e, first)).toEqual(EARLIER);
  expect(await columns(e, second)).toEqual(EARLIER);
  expect((await values(e, first))[0]).toEqual(['ST-1', 38.512, 17.388, 91.204]);
  expect((await values(e, second))[0]).toEqual(['ST-1', '38.512', '17.388', '91.204']);
  await e.decide(readWithCommas(first));
  const third = await imported(e);
  const shown = async () => ({
    first: [await columns(e, first), await values(e, first)],
    second: [await columns(e, second), await values(e, second)],
    third: [await columns(e, third.id), await values(e, third.id)],
  });
  const before = await shown();
  expect(before.first[0]).toEqual(NOW);
  expect(before.second[0]).toEqual(EARLIER);
  expect(before.third[0]).toEqual(NOW);
  await opened(e, await saved(e));
  expect(await shown()).toEqual(before);
}
