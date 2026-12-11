/**
 * Methane dataset roles and the hierarchy of sites, assets and sources (FR-MET-02, SAD decision
 * D-35): decided, logged, refused, reverted and replayed, and read from each dataset's working stage.
 */
import { describe, expect, it } from 'vitest';
import type { Decision, DatasetSummary, MethaneRole, SaveResult } from '@tw/model';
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
      'INVALID_INPUT: The methane role is not valid: the kind is not inventory, locations, measurements or operations. Choose a role and its columns, and for measurements their technology.',
    );
    const { technology: _t, ...noTechnology } = r.inventory;
    expect(await message(role(ids.inventory, noTechnology as never))).toBe(
      'INVALID_INPUT: The methane role is not valid: the role has no technology. Choose a role and its columns, and for measurements their technology.',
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
        'Operating data need the column of operating hours. Choose the column of operating hours.',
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

  it('refuses a column a step made: a role names columns read from the file', async () => {
    const { engine, ids, col } = await methaneProject();
    const r = await roles(engine, ids);
    const rate = await col(ids.inventory, 'Emission rate');
    await awaitJob(
      engine,
      await engine.applyStep(
        ids.inventory,
        {
          kind: 'calculate',
          name: 'Doubled',
          expression: { op: 'multiply', left: { column: rate }, right: { value: 2 } },
        },
        'Twice the rate',
      ),
    );
    const doubled = await col(ids.inventory, 'Doubled');
    await expect(engine.decide(role(ids.inventory, { ...r.inventory, asset: doubled }))).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'Column Doubled is made by a step, and a methane role names columns read from the file.',
      fix: 'Choose a column read from the file.',
    });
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
