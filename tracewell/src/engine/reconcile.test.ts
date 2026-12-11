/**
 * The reconcile job (FR-MET-04 to FR-MET-07, SAD decision D-36): refused without settings, run as a
 * job that records nothing and any role may run, cancelled between sites, never paused. A site's
 * rows (FR-MET-08) are read by the same rules: the sources, visits, detections, operating hours
 * and rows left out behind its result. The conformance tests hold the native engine to the same
 * results, row rules included.
 */
import { describe, expect, it } from 'vitest';
import type {
  Decision,
  DatasetSummary,
  JobOutcome,
  MethaneRole,
  Reconciliation,
  ReconciliationSiteRows,
} from '@tw/model';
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

  it("adds each investigation's adjustment to its site's inventory, and draws it as a row", async () => {
    const engine = await methaneProject(3);
    const before = await awaitJob<Reconciliation>(engine, await engine.reconcile());
    const investigate = (site: string, adjustment: number, uncertainty: number | null): Decision => ({
      kind: 'set_investigation',
      site,
      investigation: {
        site,
        cause: 'inventory-rate',
        explanation: 'The register is out of date.',
        adjustment,
        uncertainty,
      },
      reason: 'Field visit of 2026-07-03',
    });
    await engine.decide(investigate('Site 1', -0.5, 20));
    // Explained with no adjustment, and an investigation of a site no row names: neither is drawn.
    await engine.decide(investigate('Site 2', 0, null));
    await engine.decide(investigate('Nowhere', 4, null));
    const r = await awaitJob<Reconciliation>(engine, await engine.reconcile());
    expect(r.draws).toBe((6 + 1) * 1000);
    expect(r.sites.map((s) => s.site)).toEqual(['Site 0', 'Site 1', 'Site 2']);
    // The results before the adjustments are those of the run without them.
    expect(r.sites.map((s) => ({ ...s, adjusted: null }))).toEqual(before.sites);
    expect(r.totals).toEqual(before.totals);
    const adjusted = r.sites[1]?.adjusted;
    expect(adjusted?.adjustment).toBe(-0.5);
    expect(adjusted?.uncertainty).toBe(20);
    expect(adjusted?.inventory.value).toBe(2 - 0.5);
    expect(adjusted?.gap?.value).toBe((r.sites[1]?.measured?.value ?? 0) - 1.5);
    expect(r.sites[0]?.adjusted).toBeNull();
    expect(r.sites[2]?.adjusted).toBeNull();
    expect(r.adjustedTotals?.sites).toBe(3);
    expect(r.adjustedTotals?.inventory.value).toBe((before.totals?.inventory.value ?? 0) - 0.5);
    expect(r.adjustedTotals?.measured).toEqual(before.totals?.measured);
  });
});

describe("a site's rows", () => {
  /** A project whose site North has rows of every kind, a few of them left out. */
  async function northProject(): Promise<{ engine: LocalEngine; ids: string[] }> {
    const engine = await withProject();
    const files: [string, string[]][] = [
      [
        'inventory.csv',
        [
          'Site,Source,Rate (kg/h),Uncertainty (%)',
          'North,K-101 seal,2.0,25',
          'North,Tank T-1,1.0,',
          'South,W7 pneumatic,0.5,40',
          ' North ,PRV,0.5,5000',
          'North,Flare,,',
          'North,Vent,-3,',
        ],
      ],
      [
        'survey.csv',
        [
          'Site,Source,Rate (kg/h),Detected at',
          'North,K-101 seal,4.5,2026-03-02T10:00:00Z',
          'North,Tank T-1,2.0,2026-03-02T10:05:00Z',
          'North,K-101 seal,3.5,2026-03-02T10:30:00Z',
          'North,,1.0,2026-03-02T11:00:00Z',
          'North,K-101 seal,,2026-06-10T09:00:00Z',
          'North,K-101 seal,1.0,2025-12-30T10:00:00Z',
          'North,K-101 seal,1.0,',
          'South,W7 pneumatic,0.6,2026-03-02T11:00:00Z',
        ],
      ],
      [
        'monitor.csv',
        [
          'Site,Time,Methane (kg/h)',
          'North,2026-05-01T00:00:00Z,2',
          'North,2026-05-01T01:00:00Z,0',
          'North,2026-05-01T02:00:00Z,4',
        ],
      ],
      [
        'satellite.csv',
        ['Site,Rate (kg/h),Overpass', 'North,250,2026-04-01', 'North,,2026-05-01', 'North,300,2027-01-15'],
      ],
      [
        'operations.csv',
        [
          'Site,Day,Hours on (h)',
          'North,2026-01-01,4380',
          'North,2026-07-01,1000',
          'North,2026-01-02,',
          'South,2026-01-01,8000',
        ],
      ],
    ];
    const ids: string[] = [];
    for (const [name, lines] of files) ids.push((await importText(engine, name, lines)).id);
    const [inv, survey, monitor, satellite, ops] = ids as [string, string, string, string, string];
    const role = (datasetId: string, r: Pick<MethaneRole, 'kind' | 'site'> & Partial<MethaneRole>): Decision => ({
      kind: 'set_methane_role',
      datasetId,
      role: { ...none, ...r },
      reason: 'Per the operator',
    });
    const decisions: Decision[] = [
      role(inv, { kind: 'inventory', site: 'c0', source: 'c1', rate: 'c2', uncertainty: 'c3' }),
      role(survey, {
        kind: 'measurements',
        site: 'c0',
        source: 'c1',
        rate: 'c2',
        time: 'c3',
        technology: 'aerial-lidar',
      }),
      role(monitor, {
        kind: 'measurements',
        site: 'c0',
        rate: 'c2',
        time: 'c1',
        technology: 'continuous-point-sensors',
      }),
      role(satellite, {
        kind: 'measurements',
        site: 'c0',
        rate: 'c1',
        time: 'c2',
        technology: 'satellite-point-source',
      }),
      role(ops, { kind: 'operations', site: 'c0', time: 'c1', hours: 'c2' }),
      {
        kind: 'set_reconciliation',
        settings: { from: '2026-01-01', to: '2026-12-31', inventoryUncertainty: 30, iterations: 1000, seed: 1 },
        reason: 'The 2026 reporting year',
      },
    ];
    for (const d of decisions) await engine.decide(d);
    return { engine, ids };
  }

  it('is refused without settings, and for a site that is not text', async () => {
    const engine = await withProject();
    await expect(engine.getReconciliationSite('North')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'The project has no reconciliation settings.',
    });
    const { engine: other } = await northProject();
    await expect(other.getReconciliationSite(7 as unknown as string)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'A site is named by text.',
      fix: 'Name the site as the datasets do.',
    });
  });

  it('gives the sources, visits, detections, hours and rows left out behind a site, by its rules', async () => {
    const { engine, ids } = await northProject();
    const [inv, survey, monitor, satellite, ops] = ids as [string, string, string, string, string];
    const rows = await engine.getReconciliationSite('North');
    // The monitor's non-detect counts as half its threshold of 6.8 kg/h; LiDAR's as half of 3.
    const monitored = (2 + 6.8 * 0.5 + 4) / 3;
    expect(rows).toEqual<ReconciliationSiteRows>({
      site: 'North',
      sources: [
        { datasetId: inv, rowId: 0, source: 'K-101 seal', rate: 2, uncertainty: 25, note: null },
        { datasetId: inv, rowId: 1, source: 'Tank T-1', rate: 1, uncertainty: 30, note: 'default-uncertainty' },
        { datasetId: inv, rowId: 3, source: 'PRV', rate: 0.5, uncertainty: 30, note: 'invalid-uncertainty' },
      ],
      sourceCount: 3,
      visits: [
        {
          datasetId: survey,
          technology: 'aerial-lidar',
          day: '2026-03-02',
          rate: 7,
          rows: 4,
          nonDetects: 0,
          groups: [
            { source: 'K-101 seal', rate: 4, rows: 2, nonDetects: 0, rowIds: [0, 2] },
            { source: 'Tank T-1', rate: 2, rows: 1, nonDetects: 0, rowIds: [1] },
            { source: null, rate: 1, rows: 1, nonDetects: 0, rowIds: [3] },
          ],
        },
        {
          datasetId: survey,
          technology: 'aerial-lidar',
          day: '2026-06-10',
          rate: 1.5,
          rows: 1,
          nonDetects: 1,
          groups: [{ source: 'K-101 seal', rate: 1.5, rows: 1, nonDetects: 1, rowIds: [4] }],
        },
        {
          datasetId: monitor,
          technology: 'continuous-point-sensors',
          day: '2026-05-01',
          rate: monitored,
          rows: 3,
          nonDetects: 1,
          groups: [{ source: null, rate: monitored, rows: 3, nonDetects: 1, rowIds: [0, 1, 2] }],
        },
      ],
      visitCount: 3,
      detections: [
        { datasetId: satellite, technology: 'satellite-point-source', rowId: 0, day: '2026-04-01', rate: 250 },
      ],
      detectionCount: 1,
      operations: [{ datasetId: ops, hours: 5380, rows: 2, rowIds: [0, 1] }],
      skipped: [
        { datasetId: inv, reason: 'no-rate', rows: 1, rowIds: [4] },
        { datasetId: inv, reason: 'rate-out-of-range', rows: 1, rowIds: [5] },
        { datasetId: survey, reason: 'no-time', rows: 1, rowIds: [6] },
        { datasetId: survey, reason: 'outside-period', rows: 1, rowIds: [5] },
        { datasetId: satellite, reason: 'outside-period', rows: 1, rowIds: [2] },
        { datasetId: ops, reason: 'no-hours', rows: 1, rowIds: [2] },
      ],
    });
    // They are the rows behind the site's result: its counts, and its measured rate to the bit.
    const r = await awaitJob<Reconciliation>(engine, await engine.reconcile());
    const north = r.sites.find((s) => s.site === 'North');
    expect(north).toMatchObject({
      sources: rows.sourceCount,
      visits: rows.visitCount,
      measurements: 8,
      nonDetects: 2,
      screening: rows.detectionCount,
      operatingHours: 5380,
    });
    const mean = rows.visits.reduce((sum, v) => sum + v.rate, 0) / rows.visits.length;
    expect(north?.measured?.value).toBe(mean * (north?.operatingFraction ?? Number.NaN));
  });

  it('is read by any role and records nothing; a site no row names has no rows', async () => {
    const { engine } = await northProject();
    const head = (await engine.getProject()).auditHead.seq;
    const rows = await engine.getReconciliationSite('North');
    await engine.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
    expect(await engine.getReconciliationSite('North')).toEqual(rows);
    expect((await engine.getProject()).auditHead.seq).toBe(head);
    // Names are matched as the datasets give them, without the spaces around them.
    expect(await engine.getReconciliationSite(' North ')).toEqual({
      site: ' North ',
      sources: [],
      sourceCount: 0,
      visits: [],
      visitCount: 0,
      detections: [],
      detectionCount: 0,
      operations: [],
      skipped: [],
    });
  });

  it('lists the first 1,000 sources and the first 10 rows of a group, and counts them all', async () => {
    const engine = await withProject();
    const inventory = ['Site,Source,Rate (kg/h)'];
    for (let i = 0; i < 1005; i++) inventory.push(`Big,S${i},0.1`);
    const monitor = ['Site,Time,Methane (kg/h)'];
    for (let i = 0; i < 12; i++) monitor.push(`Big,2026-05-01T${String(i).padStart(2, '0')}:00:00Z,1`);
    const inv = await importText(engine, 'inventory.csv', inventory);
    const mon = await importText(engine, 'monitor.csv', monitor);
    const decisions: Decision[] = [
      {
        kind: 'set_methane_role',
        datasetId: inv.id,
        role: { ...none, kind: 'inventory', site: 'c0', source: 'c1', rate: 'c2' },
        reason: 'Per the operator',
      },
      {
        kind: 'set_methane_role',
        datasetId: mon.id,
        role: {
          ...none,
          kind: 'measurements',
          site: 'c0',
          rate: 'c2',
          time: 'c1',
          technology: 'continuous-point-sensors',
        },
        reason: 'Per the operator',
      },
      {
        kind: 'set_reconciliation',
        settings: { from: '2026-01-01', to: '2026-12-31', inventoryUncertainty: 30, iterations: 100, seed: 1 },
        reason: 'The 2026 reporting year',
      },
    ];
    for (const d of decisions) await engine.decide(d);
    const rows = await engine.getReconciliationSite('Big');
    expect(rows.sourceCount).toBe(1005);
    expect(rows.sources).toHaveLength(1000);
    expect(rows.sources.at(-1)).toMatchObject({ rowId: 999, source: 'S999' });
    expect(rows.visits[0]?.groups[0]).toEqual({
      source: null,
      rate: 1,
      rows: 12,
      nonDetects: 0,
      rowIds: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    });
  });
});
