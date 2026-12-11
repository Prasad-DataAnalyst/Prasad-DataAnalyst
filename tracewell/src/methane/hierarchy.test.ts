/** The hierarchy of sites, assets and sources, and the conflicts between datasets (FR-MET-02, SAD decision D-35). */
import { describe, expect, it } from 'vitest';
import {
  MAX_CONFLICT_ROWS,
  MAX_HIERARCHY_CONFLICTS,
  MAX_HIERARCHY_NAMES,
  type MethaneRole,
  type RowId,
} from '@tw/model';
import { foldedName, methaneHierarchy, nameOf, type RoleRows, type RowNames } from './hierarchy';

const UNSET = { rate: null, uncertainty: null, time: null, hours: null, wind: null };
const INVENTORY: MethaneRole = { kind: 'inventory', site: 'c1', asset: 'c2', source: 'c3', ...UNSET, technology: null };
const LOCATIONS: MethaneRole = { kind: 'locations', site: 'c1', asset: 'c2', source: 'c3', ...UNSET, technology: null };
const SURVEY: MethaneRole = {
  kind: 'measurements',
  site: 'c1',
  asset: null,
  source: 'c2',
  ...UNSET,
  technology: 'aerial-lidar',
};

type Names = [string | null, string | null, string | null];

function rows(datasetId: string, name: string, role: MethaneRole, list: Names[]): RoleRows {
  const names: RowNames[] = list.map(([site, asset, source], i) => [i as RowId, site, asset, source]);
  return { datasetId, name, role, rows: list.length, names };
}

/** An inventory, the locations of most of it, and an aerial survey, which disagree in every way the hierarchy flags. */
const PROJECT: RoleRows[] = [
  rows('ds1', 'Inventory', INVENTORY, [
    ['North', 'Compressor 1', 'K-101 seal'],
    ['North', 'Compressor 1', 'K-101 vent'],
    ['North', 'Separator', 'V-201 PRV'],
    ['North', null, 'Tank T-1'],
    ['South', 'Wellpad 7', 'W7 pneumatic'],
    [null, 'Wellpad 9', 'W9 pneumatic'],
    ['South', 'Wellpad 7', null],
    ['south', 'Wellpad 8', 'W8 tank'],
    ['North', 'Separator', 'K-101 vent'],
  ]),
  rows('ds2', 'Locations', LOCATIONS, [
    ['North', 'Compressor 1', 'K-101 seal'],
    ['North', 'Compressor 1', 'K-101 vent'],
    ['North', 'Separator', null],
    ['East', null, null],
    ['South', 'Wellpad 7', 'W7 pneumatic'],
  ]),
  rows('ds3', 'Aerial survey', SURVEY, [
    ['North', null, 'K-101 seal'],
    ['North', null, 'Flare stack'],
    [null, null, null],
    [null, null, 'Tank T-1'],
    ['West', null, null],
  ]),
];

describe('nameOf', () => {
  it('gives text trimmed, numbers as canonical text and dates as their text; nothing for empty cells and geometries', () => {
    expect(nameOf(null)).toBeNull();
    expect(nameOf('  K-101 seal \t')).toBe('K-101 seal');
    expect(nameOf('   ')).toBeNull();
    expect(nameOf(101)).toBe('101');
    expect(nameOf(1.5)).toBe('1.5');
    expect(nameOf(true)).toBe('true');
    expect(nameOf({ date: '2026-03-02' })).toBe('2026-03-02');
    expect(nameOf({ datetime: '2026-03-02T10:00:00Z' })).toBe('2026-03-02T10:00:00Z');
    expect(nameOf({ geometry: { type: 'Point', coordinates: [1, 2] } })).toBeNull();
    expect(nameOf(-0)).toBe('0');
  });

  it('folds letter case and runs of spaces for similar names', () => {
    expect(foldedName('Well  Pad \tA')).toBe('well pad a');
    expect(foldedName('north')).toBe(foldedName('NORTH'));
  });
});

describe('methaneHierarchy', () => {
  it('lists every dataset with a role, and the sites, assets and sources they name, in code unit order', () => {
    const h = methaneHierarchy(PROJECT);
    expect(h.datasets).toEqual([
      { datasetId: 'ds1', name: 'Inventory', role: INVENTORY, rows: 9 },
      { datasetId: 'ds2', name: 'Locations', role: LOCATIONS, rows: 5 },
      { datasetId: 'ds3', name: 'Aerial survey', role: SURVEY, rows: 5 },
    ]);
    expect(h.truncated).toBe(false);
    // Upper case sorts before lower case: 'West' before 'south'.
    expect(h.sites.map((s) => s.name)).toEqual(['East', 'North', 'South', 'West', 'south']);
    const north = h.sites[1];
    expect(north).toEqual({
      name: 'North',
      in: [
        { datasetId: 'ds1', rows: 5 },
        { datasetId: 'ds2', rows: 3 },
        { datasetId: 'ds3', rows: 2 },
      ],
      assets: [
        {
          name: 'Compressor 1',
          in: [
            { datasetId: 'ds1', rows: 2 },
            { datasetId: 'ds2', rows: 2 },
          ],
          sources: [
            {
              name: 'K-101 seal',
              in: [
                { datasetId: 'ds1', rows: 1 },
                { datasetId: 'ds2', rows: 1 },
                { datasetId: 'ds3', rows: 1 },
              ],
            },
          ],
        },
        {
          name: 'Separator',
          in: [
            { datasetId: 'ds1', rows: 2 },
            { datasetId: 'ds2', rows: 1 },
          ],
          sources: [{ name: 'V-201 PRV', in: [{ datasetId: 'ds1', rows: 1 }] }],
        },
      ],
      // A source under no asset, or under two, is at the site itself.
      sources: [
        { name: 'Flare stack', in: [{ datasetId: 'ds3', rows: 1 }] },
        {
          name: 'K-101 vent',
          in: [
            { datasetId: 'ds1', rows: 2 },
            { datasetId: 'ds2', rows: 1 },
          ],
        },
        { name: 'Tank T-1', in: [{ datasetId: 'ds1', rows: 1 }] },
      ],
    });
    expect(h.sites[0]).toEqual({ name: 'East', in: [{ datasetId: 'ds2', rows: 1 }], assets: [], sources: [] });
    expect(h.sites[4]?.assets[0]?.sources).toEqual([{ name: 'W8 tank', in: [{ datasetId: 'ds1', rows: 1 }] }]);
  });

  it('flags missing names, a source under two assets, similar names, and names missing from the inventory or the locations', () => {
    const h = methaneHierarchy(PROJECT);
    expect(h.conflictCount).toBe(10);
    const one = (datasetId: string, row: number) => ({ datasetId, count: 1, rowIds: [row] });
    expect(h.conflicts).toEqual([
      // The inventory row with no site, and the survey row that names a source without its site;
      // the survey row that names nothing is not missing anything.
      { kind: 'missing-name', level: 'site', site: null, names: [], assets: [], rows: [one('ds1', 5), one('ds3', 3)] },
      { kind: 'missing-name', level: 'source', site: null, names: [], assets: [], rows: [one('ds1', 6)] },
      {
        kind: 'two-assets',
        level: 'source',
        site: 'North',
        names: ['K-101 vent'],
        assets: ['Compressor 1', 'Separator'],
        rows: [{ datasetId: 'ds1', count: 2, rowIds: [1, 8] }, one('ds2', 1)],
      },
      {
        kind: 'similar-names',
        level: 'site',
        site: null,
        names: ['South', 'south'],
        assets: [],
        rows: [{ datasetId: 'ds1', count: 3, rowIds: [4, 6, 7] }, one('ds2', 4)],
      },
      { kind: 'not-in-inventory', level: 'site', site: null, names: ['East'], assets: [], rows: [one('ds2', 3)] },
      { kind: 'not-in-inventory', level: 'site', site: null, names: ['West'], assets: [], rows: [one('ds3', 4)] },
      {
        kind: 'not-in-inventory',
        level: 'source',
        site: 'North',
        names: ['Flare stack'],
        assets: [],
        rows: [one('ds3', 1)],
      },
      { kind: 'not-located', level: 'site', site: null, names: ['south'], assets: [], rows: [one('ds1', 7)] },
      { kind: 'not-located', level: 'source', site: 'North', names: ['Tank T-1'], assets: [], rows: [one('ds1', 3)] },
      { kind: 'not-located', level: 'source', site: 'North', names: ['V-201 PRV'], assets: [], rows: [one('ds1', 2)] },
    ]);
  });

  it('checks against the inventory and the locations only when the project has them, at the levels they name', () => {
    const [inventory, locations, survey] = PROJECT as [RoleRows, RoleRows, RoleRows];
    const kinds = (list: RoleRows[]) => methaneHierarchy(list).conflicts.map((c) => `${c.kind} ${c.level}`);
    // With no inventory, nothing is missing from one, and locations alone are never "not located".
    expect(kinds([locations, survey])).toEqual(['missing-name site']);
    // Locations that name sites only: assets and sources are not checked for a location.
    const sitesOnly = rows('ds2', 'Sites', { ...LOCATIONS, asset: null, source: null }, [['North', null, null]]);
    expect(kinds([inventory, sitesOnly])).toEqual([
      'missing-name site',
      'missing-name source',
      'two-assets source',
      'similar-names site',
      'not-located site',
      'not-located site',
    ]);
    // An inventory with no asset column: the survey's assets are not checked against it.
    const flat = rows('ds1', 'Inventory', { ...INVENTORY, asset: null }, [['North', null, 'K-101 seal']]);
    const withAssets = rows('ds3', 'Survey', { ...SURVEY, asset: 'c3' }, [['North', 'Compressor 9', 'K-101 seal']]);
    expect(kinds([flat, withAssets])).toEqual([]);
  });

  it('counts the rows behind a conflict and gives the first ten of each dataset', () => {
    const many = rows(
      'ds1',
      'Inventory',
      INVENTORY,
      Array.from({ length: 25 }, (): Names => [null, null, 'S']),
    );
    const [missing] = methaneHierarchy([many]).conflicts;
    expect(missing?.rows).toEqual([
      { datasetId: 'ds1', count: 25, rowIds: Array.from({ length: MAX_CONFLICT_ROWS }, (_, i) => i) },
    ]);
  });

  it('stops listing names and conflicts at their limits, and says so', () => {
    const sites = rows(
      'ds1',
      'Locations',
      LOCATIONS,
      Array.from({ length: MAX_HIERARCHY_NAMES + 1 }, (_, i): Names => [`S${String(i).padStart(6, '0')}`, null, null]),
    );
    const listed = methaneHierarchy([sites]);
    expect(listed.truncated).toBe(true);
    expect(listed.sites).toHaveLength(MAX_HIERARCHY_NAMES);
    expect(listed.sites.at(-1)?.name).toBe(`S${String(MAX_HIERARCHY_NAMES - 1).padStart(6, '0')}`);
    // Exactly at the limit, nothing is left out.
    const exact = rows(
      'ds1',
      'Locations',
      LOCATIONS,
      Array.from({ length: MAX_HIERARCHY_NAMES - 2 }, (_, i): Names => [
        `S${String(i).padStart(6, '0')}`,
        null,
        null,
      ]).concat([['T', 'Asset', null]]),
    );
    expect(methaneHierarchy([exact]).truncated).toBe(false);
    expect(methaneHierarchy([exact]).sites.at(-1)).toMatchObject({ name: 'T', assets: [{ name: 'Asset' }] });
    const inventory = rows('ds1', 'Inventory', INVENTORY, [['Home', null, 'S']]);
    const survey = rows(
      'ds2',
      'Survey',
      SURVEY,
      Array.from({ length: MAX_HIERARCHY_CONFLICTS + 1 }, (_, i): Names => [
        `X${String(i).padStart(4, '0')}`,
        null,
        null,
      ]),
    );
    const flagged = methaneHierarchy([inventory, survey]);
    expect(flagged.conflictCount).toBe(MAX_HIERARCHY_CONFLICTS + 1);
    expect(flagged.conflicts).toHaveLength(MAX_HIERARCHY_CONFLICTS);
    expect(flagged.conflicts[0]?.names).toEqual(['X0000']);
  });

  it('is empty for a project with no dataset with a role', () => {
    expect(methaneHierarchy([])).toEqual({
      datasets: [],
      sites: [],
      truncated: false,
      conflicts: [],
      conflictCount: 0,
    });
  });
});
