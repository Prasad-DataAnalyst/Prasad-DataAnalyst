/**
 * The attribute job (FR-MET-03, SAD decision D-38): refused without settings, run as a job that
 * records nothing and any role may run, cancelled between blocks of rows, never paused. Every
 * measurement row that names no site is attributed, counted and, up to a limit, listed with its
 * candidates. The conformance tests hold the native engine to the same results.
 */
import { describe, expect, it } from 'vitest';
import type { Attribution, Decision, DatasetSummary, JobOutcome, MethaneRole } from '@tw/model';
import { MAX_ATTRIBUTED_ROWS } from '@tw/model';
import type { LocalEngine } from './engine';
import { awaitJob, columnId, withProject } from './__fixtures__/session';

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

const role = (datasetId: string, r: MethaneRole): Decision => ({
  kind: 'set_methane_role',
  datasetId,
  role: r,
  reason: 'Per the GIS team',
});

const LOCATIONS = [
  'Site,Asset,Source,Latitude,Longitude',
  'North,Compressor 1,K-101 seal,57.1012,-2.1',
  'South,,,57.0985,-2.1',
  ',,,57.1,-2.2',
  'East,,,,',
];

/** A project with the locations above, a survey of `rows` (or the rows given) and its settings. */
async function attributionProject(survey: string[]): Promise<{ engine: LocalEngine; loc: string; sur: string }> {
  const engine = await withProject();
  const loc = (await importText(engine, 'locations.csv', LOCATIONS)).id;
  const sur = (await importText(engine, 'survey.csv', ['Site,Latitude,Longitude,Wind from,Rate (kg/h)', ...survey])).id;
  await engine.decide(role(loc, { ...none, kind: 'locations', site: 'c0', asset: 'c1', source: 'c2' }));
  await engine.decide(
    role(sur, { ...none, kind: 'measurements', site: 'c0', rate: 'c4', wind: 'c3', technology: 'aerial-lidar' }),
  );
  await engine.decide({
    kind: 'set_attribution',
    settings: { radius: 200, near: 50, windTolerance: 45 },
    reason: 'The aerial survey of 2026',
  });
  return { engine, loc, sur };
}

describe('the attribute job', () => {
  it('is refused before it starts when the project has no attribution settings', async () => {
    const engine = await withProject();
    await expect(engine.attribute()).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'The project has no attribution settings.',
      fix: 'Set the radius, the near distance and the wind tolerance in Methane › Attribution settings, then attribute.',
    });
  });

  it('attributes the rows that name no site, as a job that records nothing, for an Analyst and a Reviewer alike', async () => {
    const { engine, loc, sur } = await attributionProject([
      ',57.1,-2.1,0,2.0',
      ',57.1,-2.1,,1.0',
      ',57.1,-2.1,90,1.0',
      ',57.1,-2.1,400,1.0',
      ',,,0,1.0',
      'North,57.1,-2.1,0,1.0',
    ]);
    const head = (await engine.getProject()).auditHead.seq;
    const handle = await engine.attribute();
    expect(handle.kind).toBe('attribute');
    const a = await awaitJob<Attribution>(engine, handle);
    expect(a.settings).toEqual({ radius: 200, near: 50, windTolerance: 45 });
    expect(a.places).toBe(2);
    const zero = { places: 0, noName: 0, noPosition: 0, named: 0, attributed: 0, ambiguous: 0, unattributed: 0 };
    expect(a.datasets).toEqual([
      {
        ...zero,
        datasetId: loc,
        name: 'locations',
        kind: 'locations',
        rows: 4,
        places: 2,
        noName: 1,
        noPosition: 1,
        invalidWind: 0,
        problem: null,
      },
      {
        ...zero,
        datasetId: sur,
        name: 'survey',
        kind: 'measurements',
        rows: 6,
        noPosition: 1,
        named: 1,
        attributed: 1,
        ambiguous: 2,
        unattributed: 1,
        invalidWind: 1,
        problem: null,
      },
    ]);
    expect(a.counts).toEqual({ rows: 5, attributed: 1, ambiguous: 2, unattributed: 1, notPlaced: 1 });
    expect(a.truncated).toBe(false);
    expect(a.rows.map((r) => [r.rowId, r.status, r.site, r.asset, r.source, r.windFrom])).toEqual([
      [0, 'attributed', 'North', 'Compressor 1', 'K-101 seal', 0],
      [1, 'ambiguous', null, null, null, null],
      [2, 'unattributed', null, null, null, 90],
      // A wind direction out of range is read as none, and counted.
      [3, 'ambiguous', null, null, null, null],
      [4, 'not-placed', null, null, null, 0],
    ]);
    const [first] = a.rows;
    expect(first?.at).toEqual([-2.1, 57.1]);
    expect([first?.candidateCount, first?.countedCount]).toEqual([2, 1]);
    expect(first?.candidates.map((c) => [c.site, c.asset, c.source, c.datasetId, c.rowId, c.wind, c.counted])).toEqual([
      ['North', 'Compressor 1', 'K-101 seal', loc, 0, 'upwind', true],
      ['South', null, null, loc, 1, 'not-upwind', false],
    ]);
    expect(first?.candidates[0]?.distance).toBeCloseTo(133.67, 1);
    expect(first?.candidates[0]?.bearing).toBe(0);
    expect(first?.candidates[0]?.offWind).toBe(0);
    expect(first?.candidates[0]?.to).toEqual([-2.1, 57.1012]);
    expect(first?.candidates[1]?.distance).toBeCloseTo(167.09, 1);
    expect(first?.candidates[1]?.bearing).toBe(180);
    expect(first?.candidates[1]?.offWind).toBe(180);
    expect(a.rows[1]?.candidates.map((c) => c.wind)).toEqual(['no-wind', 'no-wind']);
    expect(a.rows[4]).toMatchObject({ at: null, candidates: [], candidateCount: 0, countedCount: 0 });
    expect((await engine.getProject()).auditHead.seq).toBe(head);
    await engine.setProfile({ id: 'r1', name: 'Rhea', role: 'Reviewer' });
    expect(await awaitJob<Attribution>(engine, await engine.attribute())).toEqual(a);
  });

  it(`lists the first ${MAX_ATTRIBUTED_ROWS} rows, counts them all, stops when cancelled and cannot be paused`, async () => {
    const rows: string[] = [];
    for (let i = 0; i <= MAX_ATTRIBUTED_ROWS; i++) rows.push(`,57.1,-2.1,${i % 360},1.0`);
    const { engine } = await attributionProject(rows);
    const a = await awaitJob<Attribution>(engine, await engine.attribute());
    expect(a.counts.rows).toBe(MAX_ATTRIBUTED_ROWS + 1);
    expect(a.rows).toHaveLength(MAX_ATTRIBUTED_ROWS);
    expect(a.truncated).toBe(true);
    // Within 45° of north, North alone is upwind; within 45° of south, South alone; else neither.
    const north = rows.filter((_, i) => i % 360 <= 45 || i % 360 >= 315).length;
    const south = rows.filter((_, i) => i % 360 >= 135 && i % 360 <= 225).length;
    expect(a.counts).toMatchObject({ attributed: north + south, unattributed: rows.length - north - south });
    const handle = await engine.attribute();
    await expect(engine.pauseJob(handle.jobId)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'An attribution cannot be paused.',
    });
    await engine.cancelJob(handle.jobId);
    await expect(awaitJob(engine, handle)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(((await engine.jobOutcome(handle.jobId)) as JobOutcome<unknown>).state).toBe('cancelled');
  });

  it('places areas and lines, and says why a dataset is not read or its rows have no position', async () => {
    const { engine, loc, sur } = await attributionProject([',57.1,-2.1,0,1.0', ',57.2,-2.3,,1.0']);
    const boundary = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { Site: 'West', Asset: 'Pad 3' },
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [-2.301, 57.199],
                [-2.299, 57.199],
                [-2.299, 57.201],
                [-2.301, 57.201],
                [-2.301, 57.199],
              ],
            ],
          },
        },
        {
          type: 'Feature',
          properties: { Site: 'West', Asset: 'Export line' },
          geometry: {
            type: 'LineString',
            coordinates: [
              [-2.3, 57.2015],
              [-2.29, 57.2015],
            ],
          },
        },
      ],
    };
    const bytes = new TextEncoder().encode(JSON.stringify(boundary));
    const pads = await awaitJob<DatasetSummary>(
      engine,
      await engine.importFile({ kind: 'bytes', bytes, name: 'pads.geojson' }),
    );
    const c = (n: string) => columnId(engine, pads.id, n);
    await engine.decide(role(pads.id, { ...none, kind: 'locations', site: await c('Site'), asset: await c('Asset') }));
    const grid = await importText(engine, 'grid.csv', ['Site,Easting,Northing,Wind from', ',400000,500000,0']);
    await engine.decide(
      role(grid.id, { ...none, kind: 'measurements', site: 'c0', wind: 'c3', technology: 'satellite-point-source' }),
    );
    let a = await awaitJob<Attribution>(engine, await engine.attribute());
    // Inside Pad 3's boundary it is 0 m away with no bearing; the export line is 167 m north.
    expect(a.rows.map((r) => [r.datasetId, r.status, r.site, r.asset])).toEqual([
      [sur, 'attributed', 'North', 'Compressor 1'],
      [sur, 'attributed', 'West', null],
      [grid.id, 'not-placed', null, null],
    ]);
    expect(a.rows[1]?.candidates.map((c) => [c.asset, c.distance, c.bearing, c.wind])).toEqual([
      ['Pad 3', 0, null, 'near'],
      ['Export line', expect.closeTo(167.05, 1) as number, 0, 'no-wind'],
    ]);
    expect(a.rows[1]?.candidates[0]?.to).toEqual([-2.3, 57.2]);
    expect(a.datasets.find((d) => d.datasetId === grid.id)).toMatchObject({
      noPosition: 1,
      problem: 'The coordinate reference system of the data is not known, so its rows cannot be placed on the map.',
      problemText: {
        template: 'The coordinate reference system of the data is not known, so its rows cannot be placed on the map.',
      },
    });
    // The wind column read as text no longer fits the role: the survey is not read.
    await engine.decide({
      kind: 'override_detection',
      datasetId: sur,
      columnId: 'c3',
      property: 'type',
      value: 'string',
      reason: 'Directions are given as compass points',
    });
    a = await awaitJob<Attribution>(engine, await engine.attribute());
    expect(a.datasets.find((d) => d.datasetId === sur)).toMatchObject({
      rows: 2,
      attributed: 0,
      problem: 'Column Wind from holds string values; a wind direction is a number.',
    });
    expect(a.datasets.map((d) => d.datasetId)).toEqual([loc, sur, pads.id, grid.id]);
    expect(a.counts).toEqual({ rows: 1, attributed: 0, ambiguous: 0, unattributed: 0, notPlaced: 1 });
  });
});
