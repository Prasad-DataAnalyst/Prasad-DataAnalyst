/**
 * The reconcile job (FR-MET-04 to FR-MET-07, SAD decision D-36): refused without settings, run as a
 * job that records nothing and any role may run, cancelled between sites, never paused. The
 * conformance tests hold the native engine to the same results, row rules included.
 */
import { describe, expect, it } from 'vitest';
import type { Decision, DatasetSummary, JobOutcome, Reconciliation } from '@tw/model';
import type { LocalEngine } from './engine';
import { awaitJob, withProject } from './__fixtures__/session';

async function importText(engine: LocalEngine, name: string, lines: string[]): Promise<DatasetSummary> {
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
  return awaitJob<DatasetSummary>(engine, await engine.importFile({ kind: 'bytes', bytes, name }));
}

const none = { asset: null, source: null, rate: null, uncertainty: null, time: null, hours: null, technology: null };

/** A project with an inventory of `sites` sites and an aerial survey of each, and its settings. */
async function methaneProject(sites: number, iterations = 1000): Promise<LocalEngine> {
  const engine = await withProject();
  const inventory = ['Site,Source,Rate (kg/h)'];
  const survey = ['Site,Source,Rate (kg/h),Day'];
  for (let i = 0; i < sites; i++) {
    inventory.push(`Site ${i},Tank,${1 + (i % 5)}`);
    survey.push(`Site ${i},Tank,${1 + (i % 3)},2026-0${1 + (i % 9)}-15`);
  }
  const inv = await importText(engine, 'inventory.csv', inventory);
  const sur = await importText(engine, 'survey.csv', survey);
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
      kind: 'set_reconciliation',
      settings: { from: '2026-01-01', to: '2026-12-31', inventoryUncertainty: 30, iterations, seed: 1 },
      reason: 'The 2026 reporting year',
    },
  ];
  for (const d of decisions) await engine.decide(d);
  return engine;
}

describe('the reconcile job', () => {
  it('is refused before it starts when the project has no reconciliation settings', async () => {
    const engine = await withProject();
    await expect(engine.reconcile()).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'The project has no reconciliation settings.',
      fix: 'Set the period and the draws in Methane › Reconciliation settings, then reconcile.',
    });
  });

  it('reconciles every site as a job that records nothing, for an Analyst and a Reviewer alike', async () => {
    const engine = await methaneProject(12);
    const head = (await engine.getProject()).auditHead.seq;
    const handle = await engine.reconcile();
    expect(handle.kind).toBe('reconcile');
    const r = await awaitJob<Reconciliation>(engine, handle);
    expect(r.sites).toHaveLength(12);
    expect(r.sites.every((s) => s.status === 'compared')).toBe(true);
    expect(r.draws).toBe(24 * 1000);
    expect(r.totals?.sites).toBe(12);
    expect(r.datasets.map((d) => [d.name, d.use, d.counted])).toEqual([
      ['inventory', 'inventory', 12],
      ['survey', 'measurements', 12],
    ]);
    expect((await engine.getProject()).auditHead.seq).toBe(head);
    await engine.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
    expect(await awaitJob<Reconciliation>(engine, await engine.reconcile())).toEqual(r);
  });

  it('stops between sites when cancelled, and cannot be paused', async () => {
    const engine = await methaneProject(200, 20_000);
    const handle = await engine.reconcile();
    await expect(engine.pauseJob(handle.jobId)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'A reconciliation cannot be paused.',
    });
    await engine.cancelJob(handle.jobId);
    await expect(awaitJob(engine, handle)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(((await engine.jobOutcome(handle.jobId)) as JobOutcome<unknown>).state).toBe('cancelled');
  });

  it('refuses to draw more than 50,000,000 rates', async () => {
    const engine = await methaneProject(600, 50_000);
    await expect(awaitJob(engine, await engine.reconcile())).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'The reconciliation would draw 60000000 rates, 1200 rows 50000 times, and it draws at most 50000000.',
      fix: 'Set fewer draws in the reconciliation settings, or a shorter period.',
    });
  });
});
