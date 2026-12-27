/**
 * Projects of builds before SAD decision D-54, for the conformance and parity suites: those builds
 * compared the total of a gas analysis with its tolerance as doubles add it, and the step they
 * recorded does not say what a total may be out by.
 */
import { expect } from 'vitest';
import { AuditLog } from '@tw/audit';
import type { EngineClient } from '@tw/engine-api';
import { sha256Hex } from '@tw/io';
import {
  canonicalJson,
  utf8,
  type AuditEntry,
  type CellValue,
  type DatasetSummary,
  type JsonValue,
  type ProjectManifest,
  type ProjectOpenReport,
  type RecipeRun,
  type SaveResult,
  type StepResult,
  type TableSchema,
} from '@tw/model';
import { readTwp, writeTwp } from '@tw/project';
import { columnDigest } from '@tw/table';
import { gasColumnId } from '@tw/steps';
import type { GasStep } from './gas-cases';
import { newProject } from './harness';

/** Analyses whose shares add up to 100 % as decimals; the second row's do not as doubles. */
const ANALYSES = [
  'Sample,Methane (mol%),Ethane (mol%),Propane (mol%),n-Butane (mol%),Nitrogen (mol%)',
  'As doubles too,95,3,1,0.5,0.5',
  'As decimals,92.51,2.55,1.28,0.12,3.54',
  'A peak lost,92.51,2.55,1.28,,3.54',
  '',
].join('\n');

/** The rows with a calorific value: as every build before D-54 gave them, and as a build since does. */
const EARLIER = [true, false, false];
const NOW = [true, true, false];

/** A gas step that asks for a total of exactly 100 %, its new columns named after `name`. */
function exactStep(schema: TableSchema, name: string): GasStep {
  const id = (of: string) => schema.columns.find((c) => c.name === of)?.id as string;
  return {
    kind: 'gas_properties',
    components: [
      { component: 'methane', column: id('Methane') },
      { component: 'ethane', column: id('Ethane') },
      { component: 'propane', column: id('Propane') },
      { component: 'n-butane', column: id('n-Butane') },
      { component: 'nitrogen', column: id('Nitrogen') },
    ],
    combustionTemperature: 15,
    meteringTemperature: 15,
    tolerance: 0,
    columns: [
      { property: 'gross_volume', name },
      { property: 'total', name: `${name} total` },
    ],
  };
}

const saved = async (e: EngineClient) => (await e.awaitJob<SaveResult>(await e.saveProject())).bytes as Uint8Array;

const applied = async (e: EngineClient, datasetId: string, step: GasStep) =>
  e.awaitJob<StepResult>(await e.applyStep(datasetId, step, 'For the energy ledger'));

/** The steps as the log records them. */
const recorded = async (e: EngineClient) =>
  (await e.listAudit({ action: ['step.apply'], limit: 100 })).items.map((x: AuditEntry) => x.new as unknown as GasStep);

/** The cells of the first dataset, a list for each column. */
async function cells(e: EngineClient, datasetId: string, schema: TableSchema): Promise<CellValue[][]> {
  const { rows } = await e.getRows({ datasetId, stage: 'working', offset: 0, limit: 10 });
  return schema.columns.map((_, i) => rows.map((r) => r.cells[i] as CellValue));
}

/** Which rows have a value in the column a gas step named `name`. */
async function calculated(e: EngineClient, datasetId: string, name: string): Promise<boolean[]> {
  const schema = await e.getSchema(datasetId);
  const at = schema.columns.findIndex((c) => c.name === name);
  return ((await cells(e, datasetId, schema))[at] as CellValue[]).map((v) => v !== null);
}

/**
 * A project as a build before D-54 saved it: its gas step records no rounding, and the row whose
 * shares add up to 100.00000000000001 as doubles has a total and no calorific value.
 */
export async function savedBeforeD54(e: EngineClient): Promise<Uint8Array> {
  await newProject(e, 'Earlier totals');
  const ds = await e.awaitJob<DatasetSummary>(
    await e.importFile({ kind: 'bytes', bytes: utf8(ANALYSES), name: 'analyses.csv' }),
  );
  await applied(e, ds.id, exactStep(await e.getSchema(ds.id), 'GCV'));
  // What this build records and gives.
  expect((await recorded(e)).map((s) => s.rounding)).toEqual([1e-10]);
  expect(await calculated(e, ds.id, 'GCV')).toEqual(NOW);

  const schema = await e.getSchema(ds.id);
  const gcv = schema.columns.findIndex((c) => c.id === gasColumnId(schema.columns[1]?.id as string, 'GCV'));
  const columns = await cells(e, ds.id, schema);
  const digest = sha256Hex(
    canonicalJson({
      rowCount: 3,
      columns: schema.columns.map((c, i) => ({
        name: c.name,
        unit: c.unit.value,
        type: c.type.value,
        sha256: columnDigest((columns[i] as CellValue[]).map((v, r) => (i === gcv && EARLIER[r] === false ? null : v))),
      })),
    }),
  );
  const twp = readTwp(await saved(e));
  if (twp.manifest === null || twp.auditJsonl === null || twp.unitRegistry === null) {
    throw new Error('The project file cannot be read.');
  }
  const { entries: _entries, format: _format, formatVersion: _version, caches: _caches, ...manifest } = twp.manifest;
  const datasets: ProjectManifest['datasets'] = manifest.datasets.map((d) => ({
    ...d,
    workingDigest: digest,
    outputDigest: digest,
  }));
  const rebuilt = new AuditLog(manifest.projectId);
  for (const entry of AuditLog.fromJsonl(manifest.projectId, twp.auditJsonl).log.entries()) {
    const { seq: _seq, at, actor, prev: _prev, hash: _hash, ...draft } = entry;
    if (entry.action === 'step.apply') {
      const { rounding: _rounding, ...step } = entry.new as unknown as GasStep;
      draft.new = step as unknown as JsonValue;
    } else if (entry.action === 'project.save') {
      draft.payload = { ...(entry.payload as Record<string, JsonValue>), datasets: datasets as unknown as JsonValue };
    }
    rebuilt.append(draft, at, actor);
  }
  return writeTwp({
    manifest: { ...manifest, datasets, auditHead: rebuilt.head },
    originals: [...twp.originals.values()],
    auditJsonl: rebuilt.toJsonl(),
    rulePacks: twp.rulePacks,
    unitRegistry: twp.unitRegistry,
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
 * Opens the earlier project in `e` as it was saved: its step gives the rows the values it gave. The
 * same step applied now counts the total as 100 %, and so does a recipe made of the earlier one; the
 * project then saves and opens again, each step read as it was recorded.
 */
export async function opensAsBeforeD54(e: EngineClient, bytes: Uint8Array): Promise<void> {
  await opened(e, bytes);
  const [ds] = (await e.getProject()).datasets as [DatasetSummary];
  expect(await calculated(e, ds.id, 'GCV')).toEqual(EARLIER);
  expect(await calculated(e, ds.id, 'GCV total')).toEqual([true, true, true]);

  const step = exactStep(await e.getSchema(ds.id), 'GCV now');
  expect((await e.previewStep(ds.id, step)).gas).toMatchObject({ rows: 3, calculated: 2, outside: 1 });
  expect((await applied(e, ds.id, step)).gas).toMatchObject({ rows: 3, calculated: 2, outside: 1 });
  expect(await calculated(e, ds.id, 'GCV')).toEqual(EARLIER);
  expect(await calculated(e, ds.id, 'GCV now')).toEqual(NOW);

  const again = await e.awaitJob<DatasetSummary>(
    await e.importFile({ kind: 'bytes', bytes: utf8(ANALYSES), name: 'again.csv' }),
  );
  const recipe = await e.saveRecipe({ datasetId: ds.id, name: 'Calorific values', export: null });
  const file = { kind: 'bytes' as const, bytes: recipe.bytes, name: recipe.fileName };
  await e.awaitJob<RecipeRun>(await e.applyRecipe(again.id, file, 'The same analyses again'));
  const names = [
    [ds.id, 'GCV'],
    [ds.id, 'GCV now'],
    [again.id, 'GCV'],
    [again.id, 'GCV now'],
  ] as const;
  const shown = async () => Promise.all(names.map(([id, name]) => calculated(e, id, name)));
  expect(await shown()).toEqual([EARLIER, NOW, NOW, NOW]);
  expect((await recorded(e)).map((s) => s.rounding)).toEqual([undefined, 1e-10, 1e-10, 1e-10]);
  await opened(e, await saved(e));
  expect(await shown()).toEqual([EARLIER, NOW, NOW, NOW]);
}
