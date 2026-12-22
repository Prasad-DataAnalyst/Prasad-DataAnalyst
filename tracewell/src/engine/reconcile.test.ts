/**
 * The reconcile job (FR-MET-04 to FR-MET-07, SAD decision D-36): refused without settings, run as a
 * job that records nothing and any role may run, cancelled between sites, never paused. A site's
 * rows (FR-MET-08) are read by the same rules: the sources, visits, detections, operating hours
 * and rows left out behind its result. With attribution settings, a measurement that names no site
 * counts at the site it is attributed to (decision D-38), and one that is not is left out, saying
 * why. Run signals give a site the hours any of its equipment ran (decision D-50). The conformance
 * tests hold the native engine to the same results, row rules included.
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

  it("checks the OGMP pack's coverage rules over the sites as reconciled (FR-MET-11, decision D-39)", async () => {
    const engine = await methaneProject(12);
    const r = await awaitJob<Reconciliation>(engine, await engine.reconcile());
    expect(r.coverage.packs.map((p) => p.id)).toEqual(['tracewell.ogmp']);
    const found = (ruleId: string) => r.coverage.checks.find((c) => c.ruleId === ruleId)?.findings.map((f) => f.site);
    // Every site in the inventory was measured, none only by non-detects, and none only screened.
    expect(found('TW-OGMP-001')).toEqual([]);
    expect(found('TW-OGMP-003')).toEqual([]);
    expect(found('TW-OGMP-004')).toEqual([]);
    // Each was measured on one visit: those whose gap is significant want another.
    const significant = r.sites.filter((s) => s.agreement !== 'agree').map((s) => s.site);
    expect(significant.length).toBeGreaterThan(0);
    expect(found('TW-OGMP-002')).toEqual(significant);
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
    // Coverage looks at the sites as reconciled, before any adjustment (decision D-39).
    expect(r.coverage).toEqual(before.coverage);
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
            { source: 'K-101 seal', rate: 4, rows: 2, nonDetects: 0, attributed: 0, rowIds: [0, 2] },
            { source: 'Tank T-1', rate: 2, rows: 1, nonDetects: 0, attributed: 0, rowIds: [1] },
            { source: null, rate: 1, rows: 1, nonDetects: 0, attributed: 0, rowIds: [3] },
          ],
        },
        {
          datasetId: survey,
          technology: 'aerial-lidar',
          day: '2026-06-10',
          rate: 1.5,
          rows: 1,
          nonDetects: 1,
          groups: [{ source: 'K-101 seal', rate: 1.5, rows: 1, nonDetects: 1, attributed: 0, rowIds: [4] }],
        },
        {
          datasetId: monitor,
          technology: 'continuous-point-sensors',
          day: '2026-05-01',
          rate: monitored,
          rows: 3,
          nonDetects: 1,
          groups: [{ source: null, rate: monitored, rows: 3, nonDetects: 1, attributed: 0, rowIds: [0, 1, 2] }],
        },
      ],
      visitCount: 3,
      detections: [
        {
          datasetId: satellite,
          technology: 'satellite-point-source',
          rowId: 0,
          day: '2026-04-01',
          rate: 250,
          attributed: false,
        },
      ],
      detectionCount: 1,
      operations: [{ datasetId: ops, hours: 5380, rows: 2, rowIds: [0, 1] }],
      signals: null,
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
      signals: null,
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
      attributed: 0,
      rowIds: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    });
  });
});

describe('operating hours from run signals', () => {
  const role = (datasetId: string, r: Pick<MethaneRole, 'kind' | 'site'> & Partial<MethaneRole>): Decision => ({
    kind: 'set_methane_role',
    datasetId,
    role: { ...none, ...r },
    reason: 'Per the operator',
  });
  const tenDays: Decision = {
    kind: 'set_reconciliation',
    settings: { from: '2026-01-01', to: '2026-01-10', inventoryUncertainty: 30, iterations: 100, seed: 1 },
    reason: 'The first ten days of 2026',
  };
  const status = {
    test: 'states' as const,
    running: ['Running'],
    stopped: ['Stopped'],
  };

  /**
   * Ten days, 240 hours. North has two compressors, K-101 in two files that follow one another; South
   * a pump whose daily mean power says whether it ran, and a row of hours; East a row of hours; and
   * West a compressor whose readings never say whether it ran.
   */
  async function runsProject(): Promise<{ engine: LocalEngine; ids: string[] }> {
    const engine = await withProject();
    const files: [string, string[]][] = [
      ['inventory.csv', ['Site,Source,Rate (kg/h)', 'North,Seal,2', 'South,Pump,1', 'East,Tank,1', 'West,Valve,1']],
      [
        'survey.csv',
        ['Site,Rate (kg/h),Day', 'North,4,2026-01-05', 'South,2,2026-01-05', 'East,1,2026-01-05', 'West,1,2026-01-05'],
      ],
      [
        'runs-a.csv',
        [
          'Site,Tag,Read at,Status',
          'North,K-101,2025-12-31T20:00:00Z,Running',
          'North,K-101,2026-01-02T00:00:00Z,Stopped',
          'North,K-101,2026-01-05T12:00:00Z,Running',
          'North,K-102,2026-01-01T12:00:00Z,Running',
          'North,K-102,2026-01-03T00:00:00Z,Stopped',
          'North,K-102,2026-01-11T06:00:00Z,Running',
          'North,,2026-01-04T00:00:00Z,Running',
          'North,K-101,,Running',
          ',K-101,2026-01-04T00:00:00Z,Running',
        ],
      ],
      [
        'runs-b.csv',
        [
          'Site,Tag,Read at,Status',
          'North,K-101,2026-01-08T00:00:00Z,Stopped',
          'North,K-101,2026-01-09T00:00:00Z,Tripped',
          'North,K-101,2026-01-10T00:00:00Z,Stopped',
          'North,K-101,2026-01-10T00:00:00Z,Running',
          'West,K-1,2026-01-03T00:00:00Z,Tripped',
          'West,K-1,2026-01-04T00:00:00Z,Tripped',
        ],
      ],
      [
        'power.csv',
        [
          'Site,Day,Power (kW)',
          'South,2026-01-01,350.5',
          'South,2026-01-02,0',
          'South,2026-01-03,300',
          'South,2026-01-05,120',
          'South,2026-01-06,5',
        ],
      ],
      ['hours.csv', ['Site,Day,Hours on (h)', 'East,2026-01-02,100', 'South,2026-01-07,10']],
    ];
    const ids: string[] = [];
    for (const [name, lines] of files) ids.push((await importText(engine, name, lines)).id);
    const [inv, survey, a, b, power, hours] = ids as [string, string, string, string, string, string];
    const runs = { column: 'c3', equipment: 'c1', condition: status };
    const decisions: Decision[] = [
      role(inv, { kind: 'inventory', site: 'c0', source: 'c1', rate: 'c2' }),
      role(survey, { kind: 'measurements', site: 'c0', rate: 'c1', time: 'c2', technology: 'aerial-lidar' }),
      role(a, { kind: 'operations', site: 'c0', time: 'c2', signal: runs }),
      role(b, { kind: 'operations', site: 'c0', time: 'c2', signal: runs }),
      role(power, {
        kind: 'operations',
        site: 'c0',
        time: 'c1',
        signal: { column: 'c2', equipment: null, condition: { test: 'at-least', value: 100, unit: 'kW' } },
      }),
      role(hours, { kind: 'operations', site: 'c0', time: 'c1', hours: 'c2' }),
      tenDays,
    ];
    for (const d of decisions) await engine.decide(d);
    return { engine, ids };
  }

  it('are the time any of a site’s equipment ran, beside the hours nothing tells', async () => {
    const { engine } = await runsProject();
    const r = await awaitJob<Reconciliation>(engine, await engine.reconcile());
    expect(r.periodHours).toBe(240);
    // North's K-101 runs on day 1 and from noon on day 5 to the end of day 7, and K-102 from noon on
    // day 1 to the end of day 2: 48 + 60 hours. Both are stopped on days 3 to noon on day 5, and on
    // day 8; from day 9 K-101 has tripped, which is neither. South's power says three days of five,
    // and its row adds ten hours. West's readings say nothing, so its emissions are not scaled.
    expect(r.sites.map((s) => [s.site, s.operatingHours, s.unknownHours, s.operatingFraction])).toEqual([
      ['East', 100, null, 100 / 240],
      ['North', 108, 48, 0.45],
      ['South', 82, 120, 82 / 240],
      ['West', null, 240, 1],
    ]);
    const north = r.sites.find((s) => s.site === 'North');
    expect(north?.measured?.value).toBe(4 * 0.45);
    expect(r.datasets.map((d) => [d.name, d.use, d.rows, d.counted, d.skipped])).toEqual([
      ['inventory', 'inventory', 4, 4, []],
      ['survey', 'measurements', 4, 4, []],
      [
        'runs-a',
        'operations',
        9,
        5,
        [
          { reason: 'no-site', rows: 1 },
          { reason: 'no-time', rows: 1 },
          { reason: 'outside-period', rows: 1 },
          { reason: 'no-equipment', rows: 1 },
        ],
      ],
      ['runs-b', 'operations', 6, 5, [{ reason: 'same-time', rows: 1 }]],
      ['power', 'operations', 5, 5, []],
      ['hours', 'operations', 2, 2, []],
    ]);
  });

  it('are told from each piece of equipment, with its longest reading and the rows left out', async () => {
    const { engine, ids } = await runsProject();
    const [, , a, b, power, hours] = ids as [string, string, string, string, string, string];
    const north = await engine.getReconciliationSite('North');
    expect(north.operations).toEqual([]);
    expect(north.signals).toEqual({
      running: 108,
      unknown: 48,
      equipment: [
        {
          datasetId: a,
          name: 'K-101',
          running: 84,
          stopped: 84,
          rows: 3,
          rowIds: [0, 1, 2],
          longest: 84,
          longestRow: 1,
        },
        {
          datasetId: a,
          name: 'K-102',
          running: 36,
          stopped: 192,
          rows: 2,
          rowIds: [3, 4],
          longest: 192,
          longestRow: 4,
        },
        {
          datasetId: b,
          name: 'K-101',
          running: 0,
          stopped: 24,
          rows: 3,
          rowIds: [0, 1, 3],
          longest: 24,
          longestRow: 0,
        },
      ],
      equipmentCount: 3,
    });
    expect(north.skipped).toEqual([
      { datasetId: a, reason: 'no-time', rows: 1, rowIds: [7] },
      { datasetId: a, reason: 'outside-period', rows: 1, rowIds: [5] },
      { datasetId: a, reason: 'no-equipment', rows: 1, rowIds: [6] },
      { datasetId: b, reason: 'same-time', rows: 1, rowIds: [2] },
    ]);
    const south = await engine.getReconciliationSite('South');
    expect(south.operations).toEqual([{ datasetId: hours, hours: 10, rows: 1, rowIds: [1] }]);
    expect(south.signals).toEqual({
      running: 72,
      unknown: 120,
      equipment: [
        {
          datasetId: power,
          name: null,
          running: 72,
          stopped: 48,
          rows: 5,
          rowIds: [0, 1, 2, 3, 4],
          longest: 24,
          longestRow: 0,
        },
      ],
      equipmentCount: 1,
    });
    expect((await engine.getReconciliationSite('West')).signals).toMatchObject({ running: 0, unknown: 240 });
    expect((await engine.getReconciliationSite('East')).signals).toBeNull();
  });

  it('leave out a dataset whose threshold no longer fits its column, saying so', async () => {
    const { engine, ids } = await runsProject();
    const power = ids[4] as string;
    await engine.decide({
      kind: 'override_detection',
      datasetId: power,
      columnId: 'c2',
      property: 'unit',
      value: 'MW',
      reason: 'Per the drive',
    });
    const r = await awaitJob<Reconciliation>(engine, await engine.reconcile());
    expect(r.datasets.find((d) => d.datasetId === power)).toMatchObject({
      use: 'unused',
      counted: 0,
      problem: 'Column Power is in MW, and its threshold is in kW.',
    });
    expect(r.sites.find((s) => s.site === 'South')).toMatchObject({ operatingHours: 10, unknownHours: null });
    expect((await engine.getReconciliationSite('South')).signals).toBeNull();
  });

  it('read the site a join adds to a record that names only its tags', async () => {
    const engine = await withProject();
    const tags = await importText(engine, 'tags.csv', ['Tag,Site', 'K-101,North', 'K-102,North', 'P-7,South']);
    const runs = await importText(engine, 'runs.csv', [
      'Tag,Read at,Status',
      'K-101,2026-01-01T00:00:00Z,Running',
      'K-101,2026-01-03T00:00:00Z,Stopped',
      'K-101,2026-01-11T00:00:00Z,Stopped',
      'K-102,2026-01-02T00:00:00Z,Running',
      'K-102,2026-01-04T00:00:00Z,Stopped',
      'K-102,2026-01-11T00:00:00Z,Stopped',
      'P-7,2026-01-01T00:00:00Z,Stopped',
      'P-7,2026-01-02T00:00:00Z,Stopped',
      'K-9,2026-01-01T00:00:00Z,Running',
    ]);
    const survey = await importText(engine, 'survey.csv', [
      'Site,Rate (kg/h),Day',
      'North,4,2026-01-05',
      'South,2,2026-01-05',
    ]);
    await awaitJob(
      engine,
      await engine.applyStep(
        runs.id,
        {
          kind: 'join',
          datasetId: tags.id,
          keys: [{ left: 'c0', right: 'c0' }],
          columns: [{ column: 'c1', name: 'Site' }],
        },
        'The tag list says which site each compressor is at',
      ),
    );
    const site = (await engine.getSchema(runs.id)).columns.find((c) => c.name === 'Site')?.id as string;
    await engine.decide(
      role(survey.id, { kind: 'measurements', site: 'c0', rate: 'c1', time: 'c2', technology: 'aerial-lidar' }),
    );
    await engine.decide(
      role(runs.id, {
        kind: 'operations',
        site,
        time: 'c1',
        signal: { column: 'c2', equipment: 'c0', condition: status },
      }),
    );
    await engine.decide(tenDays);
    const r = await awaitJob<Reconciliation>(engine, await engine.reconcile());
    // North ran on days 1 to 3, and both of its compressors are stopped from day 4 on. K-102's record
    // starts on day 2, but K-101 runs on day 1. South's pump is known to be stopped on day 1 only, and
    // its emissions are scaled to the time it is known to run: none.
    expect(r.sites.map((s) => [s.site, s.operatingHours, s.unknownHours, s.measured?.value])).toEqual([
      ['North', 72, 0, 4 * 0.3],
      ['South', 0, 216, 0],
    ]);
    expect(r.datasets.find((d) => d.datasetId === runs.id)?.skipped).toEqual([
      { reason: 'no-site', rows: 1 },
      { reason: 'outside-period', rows: 2 },
    ]);
  });
});

describe('measurements that name no site', () => {
  // The equipment and the plumes of the browser tests (methane-attribution.spec.ts): with the wind
  // from the north, the first plume counts at North; from the south, the second at South's wellpad,
  // a source; with no wind, the third is ambiguous; the fourth is within 50 m of North's sources;
  // the fifth and sixth have no candidate that counts; the seventh has no position; the eighth's
  // wind of 400° is read as none, so it is ambiguous; the last names North.
  async function plumesProject(attribution: boolean): Promise<{ engine: LocalEngine; ids: string[] }> {
    const engine = await withProject();
    const files: [string, string[]][] = [
      [
        'equipment.csv',
        [
          'Site,Asset,Source,Latitude,Longitude',
          'North,Compressor,K-101 seal,57.1000,-2.1000',
          'North,Tank farm,Tank T-1,57.1003,-2.1000',
          'South,Wellpad,W7 pneumatic,57.0985,-2.1000',
        ],
      ],
      [
        'plumes.csv',
        [
          'Site,Rate (kg/h),Detected at,Wind direction,Latitude,Longitude',
          ',4.0,2026-03-02T10:00:00Z,0,57.0993,-2.1000',
          ',2.5,2026-03-02T10:05:00Z,180,57.0993,-2.1000',
          ',3.1,2026-03-02T10:10:00Z,,57.0993,-2.1000',
          ',1.2,2026-03-02T10:15:00Z,90,57.1001,-2.1000',
          ',6.0,2026-03-02T10:20:00Z,200,57.2000,-2.1000',
          ',0.8,2026-03-02T10:25:00Z,90,57.0990,-2.1000',
          ',2.2,2026-03-02T10:30:00Z,270,,',
          ',1.9,2026-03-02T10:35:00Z,400,57.1000,-2.1001',
          'North,5.0,2026-03-02T10:40:00Z,0,57.1000,-2.1000',
        ],
      ],
      // A satellite's detections name no site at all: 111 m north of the seal, near nothing, and a
      // non-detect north of the seal.
      [
        'satellite.csv',
        [
          'Rate (kg/h),Overpass,Latitude,Longitude',
          '300,2026-04-01,57.1010,-2.1000',
          '250,2026-05-01,58.0000,-2.1000',
          ',2026-05-01,57.1010,-2.1000',
        ],
      ],
      ['inventory.csv', ['Site,Source,Rate (kg/h)', 'North,K-101 seal,2.0', 'South,W7 pneumatic,0.5']],
    ];
    const ids: string[] = [];
    for (const [name, lines] of files) ids.push((await importText(engine, name, lines)).id);
    const [equipment, plumes, satellite, inventory] = ids as [string, string, string, string];
    const role = (datasetId: string, r: Pick<MethaneRole, 'kind' | 'site'> & Partial<MethaneRole>): Decision => ({
      kind: 'set_methane_role',
      datasetId,
      role: { ...none, ...r },
      reason: 'Per the operator',
    });
    const decisions: Decision[] = [
      role(equipment, { kind: 'locations', site: 'c0', asset: 'c1', source: 'c2' }),
      role(plumes, {
        kind: 'measurements',
        site: 'c0',
        rate: 'c1',
        time: 'c2',
        wind: 'c3',
        technology: 'aerial-lidar',
      }),
      role(satellite, {
        kind: 'measurements',
        site: null,
        rate: 'c0',
        time: 'c1',
        technology: 'satellite-point-source',
      }),
      role(inventory, { kind: 'inventory', site: 'c0', source: 'c1', rate: 'c2' }),
      {
        kind: 'set_reconciliation',
        settings: { from: '2026-01-01', to: '2026-12-31', inventoryUncertainty: 30, iterations: 1000, seed: 1 },
        reason: 'The 2026 reporting year',
      },
    ];
    if (attribution) {
      decisions.push({
        kind: 'set_attribution',
        settings: { radius: 200, near: 50, windTolerance: 45 },
        reason: 'The aerial survey of 2026',
      });
    }
    for (const d of decisions) await engine.decide(d);
    return { engine, ids };
  }

  it('are left out without attribution settings, and a dataset with no site column is not used', async () => {
    const { engine } = await plumesProject(false);
    const r = await awaitJob<Reconciliation>(engine, await engine.reconcile());
    expect(r.attribution).toBeNull();
    expect(r.datasets.map((d) => [d.name, d.use, d.counted, d.skipped, d.notes, d.problem])).toEqual([
      ['plumes', 'measurements', 1, [{ reason: 'no-site', rows: 8 }], [], null],
      [
        'satellite',
        'unused',
        0,
        [],
        [],
        'Measurements with no site column need attribution settings to be reconciled.',
      ],
      ['inventory', 'inventory', 3 - 1, [], [{ note: 'default-uncertainty', rows: 2 }], null],
    ]);
    expect(r.sites.map((s) => [s.site, s.status, s.measured?.value ?? null])).toEqual([
      ['North', 'compared', 5],
      ['South', 'not-measured', null],
    ]);
  });

  it('count at the site they are attributed to, and say why the others are left out', async () => {
    const { engine, ids } = await plumesProject(true);
    const [, plumes, satellite] = ids as [string, string, string];
    const r = await awaitJob<Reconciliation>(engine, await engine.reconcile());
    expect(r.attribution).toEqual({ settings: { radius: 200, near: 50, windTolerance: 45 }, places: 3 });
    expect(r.datasets.map((d) => [d.name, d.use, d.counted, d.skipped, d.notes])).toEqual([
      [
        'plumes',
        'measurements',
        4,
        [
          { reason: 'ambiguous', rows: 2 },
          { reason: 'unattributed', rows: 2 },
          { reason: 'not-placed', rows: 1 },
        ],
        [{ note: 'attributed', rows: 3 }],
      ],
      ['satellite', 'screening', 2, [{ reason: 'unattributed', rows: 1 }], [{ note: 'attributed', rows: 2 }]],
      ['inventory', 'inventory', 2, [], [{ note: 'default-uncertainty', rows: 2 }]],
    ]);
    // North's visit adds the plumes attributed to it, each a group of its own, to the one naming
    // it: 4.0 + 1.2 + 5.0 kg/h. South's is its wellpad's, a source.
    const north = r.sites.find((s) => s.site === 'North');
    expect(north).toMatchObject({ status: 'compared', visits: 1, measurements: 3, screening: 1 });
    expect(north?.measured?.value).toBeCloseTo(10.2, 12);
    const south = r.sites.find((s) => s.site === 'South');
    expect(south).toMatchObject({ status: 'compared', visits: 1, measurements: 1, screening: 0 });
    expect(south?.measured?.value).toBe(2.5);
    // The rows behind each site say which rows were attributed to it.
    const northRows = await engine.getReconciliationSite('North');
    expect(northRows.visits[0]?.groups.map((g) => [g.source, g.rate, g.rows, g.attributed, g.rowIds])).toEqual([
      [null, 4, 1, 1, [0]],
      [null, 1.2, 1, 1, [3]],
      [null, 5, 1, 0, [8]],
    ]);
    expect(northRows.detections).toEqual([
      {
        datasetId: satellite,
        technology: 'satellite-point-source',
        rowId: 0,
        day: '2026-04-01',
        rate: 300,
        attributed: true,
      },
    ]);
    const southRows = await engine.getReconciliationSite('South');
    expect(southRows.visits.map((v) => [v.datasetId, v.rate, v.groups])).toEqual([
      [plumes, 2.5, [{ source: 'W7 pneumatic', rate: 2.5, rows: 1, nonDetects: 0, attributed: 1, rowIds: [1] }]],
    ]);
  });

  it('attributed to a site and then left out by its rules are among that site’s rows left out', async () => {
    const { engine, ids } = await plumesProject(true);
    const [, plumes] = ids as [string, string];
    // The first plume, attributed to North, is moved out of the period.
    await engine.decide({
      kind: 'edit_cell',
      datasetId: plumes,
      rowId: 0,
      columnId: 'c2',
      value: { text: '2025-12-31T10:00:00Z' },
      reason: 'Flown the year before',
    });
    const r = await awaitJob<Reconciliation>(engine, await engine.reconcile());
    expect(r.datasets[0]?.skipped).toEqual([
      { reason: 'ambiguous', rows: 2 },
      { reason: 'unattributed', rows: 2 },
      { reason: 'not-placed', rows: 1 },
      { reason: 'outside-period', rows: 1 },
    ]);
    expect(r.datasets[0]?.notes).toEqual([{ note: 'attributed', rows: 2 }]);
    const rows = await engine.getReconciliationSite('North');
    expect(rows.skipped).toEqual([{ datasetId: plumes, reason: 'outside-period', rows: 1, rowIds: [0] }]);
  });
});
