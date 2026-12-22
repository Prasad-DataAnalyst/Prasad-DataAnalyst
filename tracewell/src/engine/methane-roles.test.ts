/**
 * Methane dataset roles and the hierarchy of sites, assets and sources (FR-MET-02, SAD decision
 * D-35): decided, logged, refused, reverted and replayed, and read from each dataset's working stage.
 */
import { describe, expect, it } from 'vitest';
import type { Decision, DatasetSummary, MethaneRole, SaveResult, Step, StepInput } from '@tw/model';
import type { LocalEngine } from './engine';
import { awaitJob, columnId, open, withProject } from './__fixtures__/session';

export const INVENTORY_CSV = [
  'Site,Asset,Source,Emission rate (kg/h)',
  'North,Compressor 1,K-101 seal,0.8',
  'North,Compressor 1,K-101 vent,1.2',
  'North,Separator,V-201 PRV,0.3',
  'North,,Tank T-1,2.5',
  'South,Wellpad 7,W7 pneumatic,0.4',
  ',Wellpad 9,W9 pneumatic,0.4',
  'South,Wellpad 7,,0.1',
  'south,Wellpad 8,W8 tank,1.9',
  'North,Separator,K-101 vent,0.2',
].join('\n');

export const LOCATIONS_CSV = [
  'Site,Asset,Source,Latitude,Longitude',
  'North,Compressor 1,K-101 seal,57.1001,-2.1001',
  'North,Compressor 1,K-101 vent,57.1002,-2.1002',
  'North,Separator,,57.1003,-2.1003',
  'East,,,57.2001,-2.2001',
  'South,Wellpad 7,W7 pneumatic,57.3001,-2.3001',
].join('\n');

export const SURVEY_CSV = [
  'Site,Source,Tag,Rate (kg/h),Detected at',
  'North,K-101 seal,101,1.1,2026-03-02T10:00:00Z',
  'North,Flare stack,102,4.0,2026-03-02T10:05:00Z',
  ',,103,0.9,2026-03-02T10:10:00Z',
  ',Tank T-1,104,2.2,2026-03-02T10:15:00Z',
  'West,,105,3.3,2026-03-02T10:20:00Z',
].join('\n');

export const OPERATIONS_CSV = [
  'Site,Day,Hours on (h),Uptime (%),Note,Emitted (t),Flow (bbl/d)',
  'North,2026-03-01,24,100,running,0.5,1200',
  'North,2026-03-02,20,83,trip,0.4,1000',
  'South,2026-03-01,12,50,maintenance,0.2,600',
].join('\n');

/** Two compressors' readings: a status, a power in kW, a load of no unit and a true or false. */
const RUNS_CSV = [
  'Site,Tag,Read at,Status,Power (kW),Load,On',
  'North,K-101,2026-01-01T00:00:00Z,Running,350.5,80,true',
  'North,K-101,2026-01-01T06:00:00Z,Stopped,0,0,false',
  'North,K-101,2026-01-01T09:00:00Z,Running,340.25,75,true',
  'North,K-102,2026-01-01T00:00:00Z,Stopped,0,0,false',
  'North,K-102,2026-01-01T03:00:00Z,Running,410,90,true',
  'North,K-102,2026-01-01T12:00:00Z,,405.5,88,true',
  'North,K-102,2026-01-01T15:00:00Z,Tripped,0,0,false',
  '',
].join('\n');

async function importText(engine: LocalEngine, name: string, text: string): Promise<DatasetSummary> {
  const bytes = new TextEncoder().encode(`${text}\n`);
  return awaitJob<DatasetSummary>(engine, await engine.importFile({ kind: 'bytes', bytes, name }));
}

const role = (datasetId: string, r: MethaneRole | null, reason = 'Per the operator inventory'): Decision =>
  ({ kind: 'set_methane_role', datasetId, role: r, reason }) as Decision;

/** A project with the three datasets, and the columns of each by name. */
async function methaneProject(): Promise<{
  engine: LocalEngine;
  ids: { inventory: string; locations: string; survey: string };
  col: (dataset: string, name: string) => Promise<string>;
}> {
  const engine = await withProject();
  const inventory = (await importText(engine, 'inventory.csv', INVENTORY_CSV)).id;
  const locations = (await importText(engine, 'locations.csv', LOCATIONS_CSV)).id;
  const survey = (await importText(engine, 'survey.csv', SURVEY_CSV)).id;
  return { engine, ids: { inventory, locations, survey }, col: (d, n) => columnId(engine, d, n) };
}

async function roles(engine: LocalEngine, ids: { inventory: string; locations: string; survey: string }) {
  const c = (d: string, n: string) => columnId(engine, d, n);
  const unset = { rate: null, uncertainty: null, time: null, hours: null, wind: null };
  const inventory: MethaneRole = {
    kind: 'inventory',
    site: await c(ids.inventory, 'Site'),
    asset: await c(ids.inventory, 'Asset'),
    source: await c(ids.inventory, 'Source'),
    ...unset,
    rate: await c(ids.inventory, 'Emission rate'),
    technology: null,
  };
  const locations: MethaneRole = {
    kind: 'locations',
    site: await c(ids.locations, 'Site'),
    asset: await c(ids.locations, 'Asset'),
    source: await c(ids.locations, 'Source'),
    ...unset,
    technology: null,
  };
  const survey: MethaneRole = {
    kind: 'measurements',
    site: await c(ids.survey, 'Site'),
    asset: null,
    source: await c(ids.survey, 'Source'),
    ...unset,
    rate: await c(ids.survey, 'Rate'),
    time: await c(ids.survey, 'Detected at'),
    technology: 'aerial-lidar',
  };
  return { inventory, locations, survey };
}

describe('methane dataset roles', () => {
  it('records a role as a dataset.methane entry, shows it on the dataset and builds the hierarchy', async () => {
    const { engine, ids } = await methaneProject();
    expect((await engine.getMethaneHierarchy()).datasets).toEqual([]);
    const r = await roles(engine, ids);
    const [entry] = await engine.decide(role(ids.inventory, r.inventory));
    expect(entry).toMatchObject({
      action: 'dataset.methane',
      target: { datasetId: ids.inventory },
      old: null,
      new: r.inventory,
      reason: 'Per the operator inventory',
    });
    await engine.decide(role(ids.locations, r.locations, 'Locations from the GIS team'));
    await engine.decide(role(ids.survey, r.survey, 'Aerial survey of March 2026'));
    const summary = await engine.getProject();
    expect(summary.datasets.map((d) => d.methaneRole)).toEqual([r.inventory, r.locations, r.survey]);
    const h = await engine.getMethaneHierarchy();
    expect(h.datasets).toEqual([
      { datasetId: ids.inventory, name: 'inventory', role: r.inventory, rows: 9 },
      { datasetId: ids.locations, name: 'locations', role: r.locations, rows: 5 },
      { datasetId: ids.survey, name: 'survey', role: r.survey, rows: 5 },
    ]);
    expect(h.sites.map((s) => s.name)).toEqual(['East', 'North', 'South', 'West', 'south']);
    expect(h.conflicts.map((c) => [c.kind, c.level, c.site, c.names.join(' | ')])).toEqual([
      ['missing-name', 'site', null, ''],
      ['missing-name', 'source', null, ''],
      ['two-assets', 'source', 'North', 'K-101 vent'],
      ['similar-names', 'site', null, 'South | south'],
      ['not-in-inventory', 'site', null, 'East'],
      ['not-in-inventory', 'site', null, 'West'],
      ['not-in-inventory', 'source', 'North', 'Flare stack'],
      ['not-located', 'site', null, 'south'],
      ['not-located', 'source', 'North', 'Tank T-1'],
      ['not-located', 'source', 'North', 'V-201 PRV'],
    ]);
    expect(h.conflicts[0]?.rows).toEqual([
      { datasetId: ids.inventory, count: 1, rowIds: [5] },
      { datasetId: ids.survey, count: 1, rowIds: [3] },
    ]);
  });

  it('reads the working stage: edits are applied and excluded rows left out', async () => {
    const { engine, ids, col } = await methaneProject();
    const r = await roles(engine, ids);
    for (const [d, x] of [
      [ids.inventory, r.inventory],
      [ids.locations, r.locations],
    ] as const) {
      await engine.decide(role(d, x));
    }
    await engine.decide({
      kind: 'edit_cell',
      datasetId: ids.inventory,
      rowId: 5,
      columnId: await col(ids.inventory, 'Site'),
      value: { text: 'South' },
      reason: 'The field sheet names the site',
    });
    await engine.decide({
      kind: 'exclude_rows',
      datasetId: ids.inventory,
      rows: [7],
      reason: 'Decommissioned in 2025',
    });
    const h = await engine.getMethaneHierarchy();
    expect(h.datasets[0]?.rows).toBe(8);
    expect(h.sites.map((s) => s.name)).toEqual(['East', 'North', 'South']);
    expect(h.conflicts.map((c) => [c.kind, c.level, c.site, c.names.join(' | ')])).toEqual([
      ['missing-name', 'source', null, ''],
      ['two-assets', 'source', 'North', 'K-101 vent'],
      ['not-in-inventory', 'site', null, 'East'],
      ['not-located', 'asset', 'South', 'Wellpad 9'],
      ['not-located', 'source', 'North', 'Tank T-1'],
      ['not-located', 'source', 'North', 'V-201 PRV'],
      ['not-located', 'source', 'South', 'W9 pneumatic'],
    ]);
  });

  it('names sites, assets and sources by whole numbers as their canonical text', async () => {
    const { engine, ids, col } = await methaneProject();
    const r = await roles(engine, ids);
    await engine.decide(role(ids.survey, { ...r.survey, source: await col(ids.survey, 'Tag') }));
    const h = await engine.getMethaneHierarchy();
    expect(h.sites.find((s) => s.name === 'North')?.sources.map((s) => s.name)).toEqual(['101', '102']);
  });

  it('refuses a role that is not valid, with the same messages as the native engine', async () => {
    const { engine, ids, col } = await methaneProject();
    const r = await roles(engine, ids);
    const message = async (d: Decision) => {
      const e = (await engine.decide(d).then(
        () => ({ code: 'ACCEPTED', message: '', fix: '' }),
        (x: unknown) => x as { code: string; message: string; fix: string },
      )) as { code: string; message: string; fix: string };
      return `${e.code}: ${e.message} ${e.fix}`;
    };
    const rate = await col(ids.inventory, 'Emission rate');
    const at = await col(ids.survey, 'Detected at');
    const head = (await engine.getProject()).auditHead.seq;
    expect(await message(role(ids.inventory, null))).toBe(
      `INVALID_INPUT: Dataset ${ids.inventory} has no methane role. Choose a role, or close the dialog.`,
    );
    expect(await message(role(ids.inventory, { ...r.inventory, kind: 'emissions' } as never))).toBe(
      'INVALID_INPUT: The methane role is not valid: the kind is not inventory, locations, measurements or operations. Choose a role and its columns, for measurements their technology, and for a run signal what its readings mean.',
    );
    const { technology: _t, ...noTechnology } = r.inventory;
    expect(await message(role(ids.inventory, noTechnology as never))).toBe(
      'INVALID_INPUT: The methane role is not valid: the role has no technology. Choose a role and its columns, for measurements their technology, and for a run signal what its readings mean.',
    );
    expect(await message(role(ids.inventory, { ...r.inventory, zeta: 1, alpha: 2 } as never))).toMatch(
      /the role has the unknown member alpha, zeta\./,
    );
    expect(await message(role(ids.inventory, { ...r.inventory, site: '' }))).toMatch(
      /the site column is not a column ID or null\./,
    );
    const { hours: _h, ...noHours } = r.inventory;
    expect(await message(role(ids.inventory, noHours as never))).toMatch(/the role has no hours\./);
    for (const part of ['rate', 'uncertainty', 'time', 'hours'] as const) {
      expect(await message(role(ids.inventory, { ...r.inventory, [part]: 7 } as never))).toMatch(
        new RegExp(`the ${part} column is not a column ID or null\\.`),
      );
    }
    expect(await message(role(ids.survey, { ...r.survey, technology: 'Aerial LiDAR' }))).toMatch(
      /the technology is not a technology ID or null\./,
    );
    expect(await message(role(ids.inventory, { ...r.inventory, site: null }))).toBe(
      "INVALID_INPUT: An inventory needs the column that names each row's site. Choose the site column.",
    );
    expect(await message(role(ids.inventory, { ...r.inventory, source: null }))).toBe(
      "INVALID_INPUT: An inventory needs the column that names each row's source. Choose the source column.",
    );
    expect(await message(role(ids.locations, { ...r.locations, site: null }))).toBe(
      "INVALID_INPUT: Locations need the column that names each row's site. Choose the site column.",
    );
    expect(await message(role(ids.survey, { ...r.survey, site: null, asset: r.survey.source, source: null }))).toBe(
      'INVALID_INPUT: An asset column is chosen, but no site column: an asset is always at a site. Choose the site column, or no asset column.',
    );
    expect(await message(role(ids.survey, { ...r.survey, site: null }))).toBe(
      'INVALID_INPUT: A source column is chosen, but no site column: a source is known by its site and its name. Choose the site column, or no source column.',
    );
    expect(await message(role(ids.survey, { ...r.survey, technology: null }))).toBe(
      "INVALID_INPUT: Measurements need the technology they come from. Choose a technology of the project's library.",
    );
    expect(await message(role(ids.inventory, { ...r.inventory, technology: 'aerial-lidar' }))).toBe(
      'INVALID_INPUT: An inventory has no technology: only measurements come from one. Leave the technology unset.',
    );
    expect(await message(role(ids.locations, { ...r.locations, technology: 'aerial-lidar' }))).toBe(
      'INVALID_INPUT: Locations have no technology: only measurements come from one. Leave the technology unset.',
    );
    expect(await message(role(ids.survey, { ...r.survey, technology: 'drone-x' }))).toBe(
      "NOT_FOUND: There is no technology drone-x in the project's library. Choose a listed technology.",
    );
    expect(await message(role(ids.inventory, { ...r.inventory, asset: 'c99' }))).toBe(
      `NOT_FOUND: Dataset ${ids.inventory} has no column c99. Choose a listed column.`,
    );
    expect(await message(role(ids.inventory, { ...r.inventory, asset: rate }))).toBe(
      'INVALID_INPUT: Column Emission rate holds number values; sites, assets and sources are named by text or whole numbers. Choose a column of text or whole numbers.',
    );
    expect(await message(role(ids.survey, { ...r.survey, source: at }))).toBe(
      'INVALID_INPUT: Column Detected at holds datetime values; sites, assets and sources are named by text or whole numbers. Choose a column of text or whole numbers.',
    );
    expect(await message(role(ids.inventory, { ...r.inventory, source: r.inventory.site }))).toBe(
      'INVALID_INPUT: Column Site is chosen twice in the role. Choose a different column for each.',
    );
    expect(await message(role(ids.inventory, r.inventory, ' '))).toMatch(/^REASON_REQUIRED: /);
    expect((await engine.getProject()).auditHead.seq).toBe(head);
    expect(await message(role('ds99', r.inventory))).toMatch(/^NOT_FOUND: There is no dataset ds99 in this project\./);
    await engine.decide(role(ids.inventory, r.inventory));
    expect(await message(role(ids.inventory, r.inventory))).toBe(
      `INVALID_INPUT: Dataset ${ids.inventory} already has this methane role. Change the role, a column or the technology, or close the dialog.`,
    );
    expect((await engine.getProject()).auditHead.seq).toBe(head + 1);
  });

  it('refuses the parts a kind has none of, and columns of the wrong type or unit, with the native messages', async () => {
    const { engine, ids, col } = await methaneProject();
    const r = await roles(engine, ids);
    const ops = (await importText(engine, 'operations.csv', OPERATIONS_CSV)).id;
    const message = async (d: Decision) =>
      engine.decide(d).then(
        () => 'ACCEPTED',
        (x: unknown) => {
          const e = x as { code: string; message: string; fix: string };
          return `${e.code}: ${e.message} ${e.fix}`;
        },
      );
    const c = (name: string) => col(ops, name);
    const operations: MethaneRole = {
      kind: 'operations',
      site: await c('Site'),
      asset: null,
      source: null,
      rate: null,
      uncertainty: null,
      time: await c('Day'),
      hours: await c('Hours on'),
      wind: null,
      technology: null,
    };
    const head = (await engine.getProject()).auditHead.seq;
    const refusals: [MethaneRole, string, string][] = [
      [
        { ...operations, site: null },
        ops,
        "Operating data need the column that names each row's site. Choose the site column.",
      ],
      [
        { ...operations, hours: null },
        ops,
        'Operating data need the column of operating hours, or a run signal. Choose the column of operating hours, or the column of readings that say when the equipment ran.',
      ],
      [
        { ...operations, asset: await c('Note') },
        ops,
        'Operating data name sites only. Leave the asset and source columns unset.',
      ],
      [
        { ...operations, technology: 'aerial-lidar' },
        ops,
        'Operating data have no technology: only measurements come from one. Leave the technology unset.',
      ],
      [
        { ...operations, rate: await c('Emitted') },
        ops,
        'Operating data have no emission rate: only an inventory and measurements give one. Leave the rate and uncertainty columns unset.',
      ],
      [
        { ...r.locations, uncertainty: 'c3' },
        ids.locations,
        'Locations have no emission rate: only an inventory and measurements give one. Leave the rate and uncertainty columns unset.',
      ],
      [
        { ...r.inventory, rate: null, uncertainty: 'c1' },
        ids.inventory,
        "An uncertainty column is chosen, but no rate column: the uncertainty is the rate's. Choose the rate column, or no uncertainty column.",
      ],
      [
        { ...r.inventory, time: 'c1' },
        ids.inventory,
        'An inventory has no time column: only measurements and operating data are dated. Leave the time column unset.',
      ],
      [
        { ...r.locations, time: 'c1' },
        ids.locations,
        'Locations have no time column: only measurements and operating data are dated. Leave the time column unset.',
      ],
      [
        { ...r.survey, hours: 'c2' },
        ids.survey,
        'Only operating data have a column of operating hours. Leave the operating hours column unset.',
      ],
      [
        { ...r.locations, wind: 'c3' },
        ids.locations,
        'Only measurements have a wind direction column. Leave the wind direction column unset.',
      ],
      [
        { ...r.survey, rate: r.survey.source },
        ids.survey,
        'Column Source holds string values; an emission rate is a number. Choose a column of numbers.',
      ],
      [
        { ...r.survey, rate: await col(ids.survey, 'Tag') },
        ids.survey,
        "Column Tag has no unit; an emission rate needs one, such as kg/h. Set the column's unit, or choose another column.",
      ],
      [
        { ...r.survey, uncertainty: r.survey.site },
        ids.survey,
        'Column Site holds string values; an uncertainty is a number. Choose a column of numbers.',
      ],
      [
        { ...r.survey, time: await col(ids.survey, 'Tag') },
        ids.survey,
        'Column Tag holds integer values; a time column holds dates or date-times. Choose a column of dates or date-times.',
      ],
      [
        { ...operations, kind: 'inventory', time: null, hours: null, source: await c('Note'), rate: await c('Flow') },
        ops,
        'Column Flow is in bbl/d, which is neither a mass per unit of time nor a mass. Choose a column of emission rates, such as kg/h, or of emissions over the period, such as t.',
      ],
      [
        { ...operations, kind: 'measurements', hours: null, technology: 'aerial-lidar', rate: await c('Emitted') },
        ops,
        'Column Emitted is in t, which is not a mass per unit of time. Choose a column of emission rates, such as kg/h.',
      ],
      [
        {
          ...operations,
          kind: 'inventory',
          time: null,
          hours: null,
          source: await c('Note'),
          rate: await c('Emitted'),
          uncertainty: await c('Emitted'),
        },
        ops,
        'Column Emitted is in t; an uncertainty is in percent. Choose a column in percent, or one with no unit.',
      ],
      [
        { ...operations, hours: await c('Note') },
        ops,
        'Column Note holds string values; operating hours are a number. Choose a column of numbers.',
      ],
      [
        { ...operations, hours: await c('Uptime') },
        ops,
        'Column Uptime is in %, which is not a unit of time. Choose a column of hours, or one with no unit.',
      ],
      [
        { ...operations, time: await c('Hours on') },
        ops,
        'Column Hours on holds integer values; a time column holds dates or date-times. Choose a column of dates or date-times.',
      ],
      [
        { ...r.survey, wind: r.survey.site },
        ids.survey,
        'Column Site holds string values; a wind direction is a number. Choose a column of numbers.',
      ],
      [
        { ...operations, kind: 'measurements', hours: null, technology: 'aerial-lidar', wind: await c('Uptime') },
        ops,
        'Column Uptime is in %; a wind direction is in degrees, from a column with no unit. Choose a column of degrees that has no unit.',
      ],
    ];
    for (const [x, d, text] of refusals) expect(await message(role(d, x))).toBe(`INVALID_INPUT: ${text}`);
    expect((await engine.getProject()).auditHead.seq).toBe(head);
    // An inventory's emission over the period, in a mass, with its uncertainty in percent; operating data.
    const emitted = {
      ...operations,
      kind: 'inventory',
      time: null,
      hours: null,
      source: await c('Note'),
      rate: await c('Emitted'),
    };
    expect(await message(role(ops, { ...emitted, uncertainty: await c('Uptime') } as MethaneRole))).toBe('ACCEPTED');
    expect(await message(role(ops, operations))).toBe('ACCEPTED');
    // A wind direction is a number of degrees from a column with no unit.
    const windy = { ...r.survey, wind: await col(ids.survey, 'Tag') };
    expect(await message(role(ids.survey, windy))).toBe('ACCEPTED');
    expect((await engine.getProject()).datasets.find((d) => d.id === ids.survey)?.methaneRole).toEqual(windy);
    expect(await message(role(ids.survey, r.survey))).toBe('ACCEPTED');
    expect((await engine.getProject()).datasets.find((d) => d.id === ops)?.methaneRole).toEqual(operations);
  });

  it('names columns that steps make, which their steps then keep while the role names them', async () => {
    const { engine, ids, col } = await methaneProject();
    const r = await roles(engine, ids);
    const rate = await col(ids.inventory, 'Emission rate');
    const stepsNow = async (): Promise<Step[]> =>
      (await engine.getProject()).datasets.find((d) => d.id === ids.inventory)?.steps ?? [];
    const step = async (input: StepInput): Promise<Step> => {
      const before = new Set((await stepsNow()).map((x) => x.id));
      await awaitJob(engine, await engine.applyStep(ids.inventory, input, 'Measured flares twice'));
      return (await stepsNow()).find((x) => !before.has(x.id)) as Step;
    };
    const doubling = await step({
      kind: 'calculate',
      name: 'Doubled',
      expression: { op: 'multiply', left: { column: rate }, right: { value: 2 } },
    });
    const doubled = await col(ids.inventory, 'Doubled');
    // It must still fit the part it is chosen for.
    await expect(engine.decide(role(ids.inventory, { ...r.inventory, asset: doubled }))).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'Column Doubled holds number values; sites, assets and sources are named by text or whole numbers.',
    });
    const [given] = await engine.decide(role(ids.inventory, { ...r.inventory, rate: doubled }));
    expect((await engine.getProject()).datasets.find((d) => d.id === ids.inventory)?.methaneRole).toEqual({
      ...r.inventory,
      rate: doubled,
    });
    // The step cannot go while the role names its column, whichever way it is taken back.
    const kept = {
      code: 'INVALID_INPUT',
      fix: "Change the dataset's methane role first.",
    };
    await expect(engine.removeStep(ids.inventory, doubling.id, 'Not wanted')).rejects.toMatchObject({
      ...kept,
      message: `Removing step ${doubling.id} would remove column Doubled, which the methane role of dataset ${ids.inventory} names.`,
    });
    await expect(engine.decide({ kind: 'revert', seq: doubling.seq, reason: 'Not wanted' })).rejects.toMatchObject({
      ...kept,
      message: `Reverting step ${doubling.id} would remove column Doubled, which the methane role of dataset ${ids.inventory} names.`,
    });
    // Another step, whose column no role names, can.
    const halving = await step({
      kind: 'calculate',
      name: 'Halved',
      expression: { op: 'multiply', left: { column: rate }, right: { value: 0.5 } },
    });
    await engine.removeStep(ids.inventory, halving.id, 'Not wanted');
    // With the role back on the file's rate, the step can go, and the entry that named its column
    // can no longer be reverted to.
    const [back] = await engine.decide(role(ids.inventory, r.inventory, 'As the inventory gives it'));
    await engine.removeStep(ids.inventory, doubling.id, 'Not wanted');
    await expect(engine.decide({ kind: 'revert', seq: back?.seq ?? 0, reason: 'Doubled again' })).rejects.toMatchObject(
      {
        code: 'INVALID_INPUT',
        message: `Dataset ${ids.inventory} no longer has column ${doubled}, which its methane role named before entry ${String(back?.seq)}.`,
      },
    );
    expect(given?.new).toEqual({ ...r.inventory, rate: doubled });
  });

  it("gives operating data a run signal in place of hours, recorded in one form, and keeps its columns' steps", async () => {
    const { engine } = await methaneProject();
    const runs = (await importText(engine, 'runs.csv', RUNS_CSV)).id;
    const c = async (name: string) => columnId(engine, runs, name);
    const base: MethaneRole = {
      kind: 'operations',
      site: await c('Site'),
      asset: null,
      source: null,
      rate: null,
      uncertainty: null,
      time: await c('Read at'),
      hours: null,
      wind: null,
      technology: null,
    };
    const status = await c('Status');
    const tag = await c('Tag');
    const power = await c('Power');
    const states = { test: 'states', running: ['Running', 'Idle'], stopped: ['Stopped'] } as const;
    const signal = (over: Record<string, unknown> = {}) =>
      ({ ...base, signal: { column: status, equipment: tag, condition: states, ...over } }) as unknown as MethaneRole;
    const kw = (over: Record<string, unknown> = {}) =>
      signal({ column: power, condition: { test: 'above', value: 100, unit: 'kW', ...over } });
    const head = (await engine.getProject()).auditHead.seq;
    const shape =
      'Choose a role and its columns, for measurements their technology, and for a run signal what its readings mean.';
    const refusals: [MethaneRole, string, string][] = [
      [{ ...signal(), signal: null } as unknown as MethaneRole, 'the run signal is not an object', shape],
      [signal({ column: '' }), "the run signal's column is not a column ID", shape],
      [signal({ equipment: 3 }), 'the equipment column is not a column ID or null', shape],
      [signal({ units: 1 }), 'the run signal has the unknown member units', shape],
      [
        { ...base, signal: { column: status } } as unknown as MethaneRole,
        'the run signal has no equipment, condition',
        shape,
      ],
      [signal({ condition: 'Running' }), 'the run condition is not an object', shape],
      [
        signal({ condition: { test: 'is' } }),
        'the run condition is not states, above, at-least, below or at-most',
        shape,
      ],
      [signal({ condition: { test: 'states', running: ['Running'] } }), 'the run condition has no stopped', shape],
      [signal({ condition: { ...states, value: 3 } }), 'the run condition has the unknown member value', shape],
      [signal({ condition: { ...states, running: 'Running' } }), 'the running states are not a list of texts', shape],
      [signal({ condition: { ...states, stopped: [0] } }), 'the stopped states are not a list of texts', shape],
      [signal({ condition: { ...states, running: [], stopped: [] } }), 'the run condition names no state', shape],
      [
        signal({ condition: { ...states, running: Array.from({ length: 200 }, (_, i) => `S${i}`) } }),
        'the run condition names more than 200 states',
        shape,
      ],
      [signal({ condition: { ...states, running: [' Running'] } }), 'a state is empty or has spaces around it', shape],
      [
        signal({ condition: { ...states, running: ['x'.repeat(201)] } }),
        'a state is longer than 200 characters',
        shape,
      ],
      [signal({ condition: { ...states, running: ['Stopped'] } }), 'the state Stopped is named twice', shape],
      [kw({ value: Number.POSITIVE_INFINITY }), 'the threshold is not a finite number', shape],
      [kw({ unit: '' }), "the threshold's unit is not a unit or null", shape],
    ];
    const message = async (d: Decision) =>
      engine.decide(d).then(
        () => 'ACCEPTED',
        (x: unknown) => {
          const e = x as { code: string; message: string; fix: string };
          return `${e.code}: ${e.message} ${e.fix}`;
        },
      );
    for (const [r, text, fix] of refusals) {
      expect(await message(role(runs, r))).toBe(`INVALID_INPUT: The methane role is not valid: ${text}. ${fix}`);
    }
    const inventory = { ...signal(), kind: 'inventory', source: tag, time: null } as MethaneRole;
    const others: [MethaneRole, string][] = [
      [inventory, 'Only operating data have a run signal. Leave the run signal out.'],
      [
        { ...signal(), hours: await c('Load') },
        'Operating data give operating hours or a run signal, not both. Leave out the operating hours column or the run signal.',
      ],
      [
        { ...signal(), time: null },
        "A run signal needs the column of its readings' times. Choose the column of dates or date-times.",
      ],
      [
        signal({ column: power }),
        'Column Power holds number values; a run status is text, whole numbers or true and false. Choose a column of statuses, or a threshold for a column of numbers.',
      ],
      [
        kw({ unit: null }),
        "Column Power is in kW, and its threshold has no unit. Give the threshold in the column's unit.",
      ],
      [
        kw({ unit: 'hp' }),
        "Column Power is in kW, and its threshold is in hp. Give the threshold in the column's unit.",
      ],
      [
        signal({ column: await c('Load'), condition: { test: 'at-least', value: 5, unit: '%' } }),
        "Column Load has no unit, and its threshold is in %. Give the threshold in the column's unit.",
      ],
      [
        signal({ condition: { test: 'above', value: 0, unit: null } }),
        'Column Status holds string values; a threshold is for numbers. Choose a column of numbers, or say which states mean running.',
      ],
      [
        signal({ equipment: power }),
        'Column Power holds number values; equipment is named by text or whole numbers. Choose a column of text or whole numbers.',
      ],
      [
        signal({ equipment: base.site }),
        'Column Site is chosen twice in the role. Choose a different column for each.',
      ],
    ];
    for (const [r, text] of others) expect(await message(role(runs, r))).toBe(`INVALID_INPUT: ${text}`);
    expect(await message(role(runs, signal({ column: 'c99' })))).toBe(
      `NOT_FOUND: Dataset ${runs} has no column c99. Choose a listed column.`,
    );
    expect((await engine.getProject()).auditHead.seq).toBe(head);

    // Recorded with its members and states in one order, whatever order they are given in.
    const roleNow = async () => (await engine.getProject()).datasets.find((d) => d.id === runs)?.methaneRole;
    const [given] = await engine.decide(
      role(runs, signal({ condition: { stopped: ['Stopped'], running: ['Running', 'Idle'], test: 'states' } })),
    );
    const recorded = {
      ...base,
      signal: {
        column: status,
        equipment: tag,
        condition: { test: 'states', running: ['Idle', 'Running'], stopped: ['Stopped'] },
      },
    };
    expect(given?.new).toEqual(recorded);
    expect(await roleNow()).toEqual(recorded);
    expect(await message(role(runs, signal()))).toMatch(/^INVALID_INPUT: Dataset d\d+ already has this methane role\./);
    // A threshold of minus zero is zero.
    await engine.decide(role(runs, kw({ value: -0 })));
    expect(await roleNow()).toEqual({
      ...base,
      signal: { column: power, equipment: tag, condition: { test: 'above', value: 0, unit: 'kW' } },
    });
    // Whole numbers and true or false are states too, and numbers of any kind have a threshold.
    expect(
      await message(
        role(runs, signal({ column: await c('Load'), condition: { ...states, running: ['80'], stopped: ['0'] } })),
      ),
    ).toBe('ACCEPTED');
    expect(
      await message(
        role(runs, signal({ column: await c('On'), condition: { ...states, running: ['true'], stopped: ['false'] } })),
      ),
    ).toBe('ACCEPTED');
    expect(
      await message(
        role(runs, signal({ column: await c('Load'), condition: { test: 'at-least', value: 5, unit: null } })),
      ),
    ).toBe('ACCEPTED');

    // Its column can be one a step makes, which the step then keeps.
    await awaitJob(
      engine,
      await engine.applyStep(
        runs,
        { kind: 'convert_unit', columnId: power, toUnit: 'hp', mode: 'add_column' },
        'Rated in horsepower',
      ),
    );
    const hp = (await engine.getSchema(runs)).columns.find((x) => x.unit.value === 'hp')?.id ?? '';
    const [inHp] = await engine.decide(
      role(runs, signal({ column: hp, condition: { test: 'above', value: 100, unit: 'hp' } })),
    );
    const step = (await engine.getProject()).datasets.find((d) => d.id === runs)?.steps[0] as Step;
    await expect(engine.removeStep(runs, step.id, 'Not wanted')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringMatching(
        /^Removing step s1 would remove column .*, which the methane role of dataset d\d+ names\.$/,
      ),
    });
    const [none] = await engine.decide(role(runs, null, 'No run data this year'));
    await engine.removeStep(runs, step.id, 'Not wanted');
    await expect(engine.decide({ kind: 'revert', seq: none?.seq ?? 0, reason: 'Wanted again' })).rejects.toMatchObject({
      message: `Dataset ${runs} no longer has column ${hp}, which its methane role named before entry ${String(none?.seq)}.`,
    });
    expect((inHp?.new as unknown as MethaneRole).signal?.column).toBe(hp);
  });

  it('lists the states a column holds, the most rows first', async () => {
    const { engine } = await methaneProject();
    const runs = (await importText(engine, 'runs.csv', RUNS_CSV)).id;
    const c = async (name: string) => columnId(engine, runs, name);
    expect(await engine.getColumnStates(runs, await c('Status'))).toEqual({
      states: [
        { state: 'Running', rows: 3 },
        { state: 'Stopped', rows: 2 },
        { state: 'Tripped', rows: 1 },
      ],
      count: 3,
      empty: 1,
    });
    expect((await engine.getColumnStates(runs, await c('On'))).states).toEqual([
      { state: 'true', rows: 4 },
      { state: 'false', rows: 3 },
    ]);
    expect((await engine.getColumnStates(runs, await c('Load'))).states[0]).toEqual({ state: '0', rows: 3 });
    await expect(engine.getColumnStates(runs, await c('Power'))).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'Column Power holds number values; a run status is text, whole numbers or true and false.',
    });
    await expect(engine.getColumnStates(runs, 'c99')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: `Dataset ${runs} has no column c99.`,
    });
    // At most 200, none longer than 200 characters; the count says how many there are.
    const many = ['Site,Note'];
    for (let i = 0; i < 230; i++) many.push(`North,Note ${String(i % 215).padStart(3, '0')}`);
    many.push(`North,${'x'.repeat(201)}`);
    const notes = (await importText(engine, 'notes.csv', `${many.join('\n')}\n`)).id;
    const listed = await engine.getColumnStates(notes, await columnId(engine, notes, 'Note'));
    expect(listed.states).toHaveLength(200);
    expect(listed.states[0]).toEqual({ state: 'Note 000', rows: 2 });
    expect(listed.states[15]).toEqual({ state: 'Note 015', rows: 1 });
    expect(listed.count).toBe(216);
  });

  it('is for an Analyst: a Reviewer is refused', async () => {
    const { engine, ids } = await methaneProject();
    const r = await roles(engine, ids);
    await engine.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
    await expect(engine.decide(role(ids.inventory, r.inventory))).rejects.toMatchObject({ code: 'ROLE_NOT_ALLOWED' });
  });

  it('keeps a technology in the library while measurements come from it', async () => {
    const { engine, ids } = await methaneProject();
    const r = await roles(engine, ids);
    const lidar = (await engine.getProject()).methane.technologies.find((t) => t.id === 'aerial-lidar');
    const drone = { ...lidar, id: 'drone-tdlas', name: 'Drone, laser absorption', platform: 'drone' };
    const [added] = await engine.decide({
      kind: 'set_technology',
      id: 'drone-tdlas',
      technology: drone,
      reason: 'New provider',
    } as Decision);
    await engine.decide(role(ids.survey, { ...r.survey, technology: 'drone-tdlas' }, 'Drone survey'));
    const inUse = {
      code: 'INVALID_INPUT',
      message: `Dataset ${ids.survey} has measurements from technology drone-tdlas.`,
      fix: 'Give the dataset another technology, or no methane role, first.',
    };
    await expect(
      engine.decide({ kind: 'set_technology', id: 'drone-tdlas', technology: null, reason: 'Contract ended' }),
    ).rejects.toMatchObject(inUse);
    await expect(
      engine.decide({ kind: 'revert', seq: added?.seq ?? 0, reason: 'Contract not signed' }),
    ).rejects.toMatchObject(inUse);
    // Changing the technology's values is allowed.
    await engine.decide({
      kind: 'set_technology',
      id: 'drone-tdlas',
      technology: { ...drone, quantificationUncertainty: 45 },
      reason: 'New test report',
    } as Decision);
    await engine.decide(role(ids.survey, null, 'Not a methane dataset after all'));
    await engine.decide({ kind: 'set_technology', id: 'drone-tdlas', technology: null, reason: 'Contract ended' });
    expect((await engine.getProject()).methane.technologies.map((t) => t.id)).not.toContain('drone-tdlas');
  });

  it('refuses to read a file into other columns while a role names its columns', async () => {
    const { engine, ids } = await methaneProject();
    const r = await roles(engine, ids);
    await engine.decide(role(ids.inventory, r.inventory));
    await expect(
      engine.decide({
        kind: 'override_detection',
        datasetId: ids.inventory,
        property: 'delimiter',
        value: ';',
        reason: 'The file is semicolon separated',
      } as Decision),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: `Changing the delimiter reads the file into different columns, and dataset ${ids.inventory} has a methane role that names its columns.`,
      fix: 'Give the dataset no methane role first, or import the file again as a new dataset with this setting.',
    });
  });

  it('reverts to the role an entry replaced, unless a later change replaced it, and survives saving and opening', async () => {
    const { engine, ids } = await methaneProject();
    const r = await roles(engine, ids);
    const [first] = await engine.decide(role(ids.survey, r.survey, 'Aerial survey'));
    const [second] = await engine.decide(
      role(ids.survey, { ...r.survey, technology: 'satellite-point-source' }, 'Satellite after all'),
    );
    await expect(engine.decide({ kind: 'revert', seq: first?.seq ?? 0, reason: 'Wrong role' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: `A later change replaced the methane role entry ${first?.seq} gave dataset ${ids.survey}.`,
      fix: 'Revert the later change first, or set the role again.',
    });
    // With no role, the technology the first role named can go; reverting the removal of the role
    // gives back the second, whose technology the library still holds.
    const [paused] = await engine.decide(role(ids.survey, null, 'Pause the survey'));
    await engine.decide({ kind: 'set_technology', id: 'aerial-lidar', technology: null, reason: 'Provider dropped' });
    const [restored] = await engine.decide({ kind: 'revert', seq: paused?.seq ?? 0, reason: 'Survey resumed' });
    expect(restored).toMatchObject({ action: 'entry.revert', target: { datasetId: ids.survey } });
    expect((await engine.getProject()).datasets[2]?.methaneRole).toMatchObject({
      technology: 'satellite-point-source',
    });
    await expect(
      engine.decide({ kind: 'revert', seq: second?.seq ?? 0, reason: 'Back to aerial' }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: `Technology aerial-lidar is no longer in the project's library, so dataset ${ids.survey} cannot have its measurements from it again.`,
      fix: 'Add the technology again first, or choose another entry.',
    });
    const before = await engine.getMethaneHierarchy();
    const roleBefore = (await engine.getProject()).datasets.map((d) => d.methaneRole);
    const saved = await awaitJob<SaveResult>(engine, await engine.saveProject());
    const { engine: reopened, report } = await open(saved.bytes as Uint8Array);
    expect(report.readOnly).toBe(false);
    expect((await reopened.getProject()).datasets.map((d) => d.methaneRole)).toEqual(roleBefore);
    expect(await reopened.getMethaneHierarchy()).toEqual(before);
  });
});
