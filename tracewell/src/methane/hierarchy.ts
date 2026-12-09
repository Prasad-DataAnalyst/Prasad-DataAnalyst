/**
 * The project's hierarchy of sites, assets and sources, and the conflicts between the datasets that
 * name them (FR-MET-02, SAD decision D-35). The engines read the names from each dataset with a
 * methane role; this works out the rest. The native engine (methane.rs) follows the same rules in
 * the same order, so both give the same answer.
 */
import {
  HIERARCHY_CONFLICT_KINDS,
  MAX_CONFLICT_ROWS,
  MAX_HIERARCHY_CONFLICTS,
  MAX_HIERARCHY_NAMES,
  canonicalNumber,
  recordedRole,
  type CellValue,
  type DatasetId,
  type HierarchyConflict,
  type HierarchyLevel,
  type HierarchyRows,
  type HierarchySite,
  type HierarchySource,
  type HierarchyUse,
  type MethaneHierarchy,
  type MethaneRole,
  type RowId,
} from '@tw/model';

/** The names one row of a dataset gives: its site, asset and source, null when empty or not mapped. */
export type RowNames = readonly [row: RowId, site: string | null, asset: string | null, source: string | null];

/** A dataset with a methane role, and the names each row of its working stage gives, in row order. */
export interface RoleRows {
  datasetId: DatasetId;
  name: string;
  role: MethaneRole;
  rows: number;
  names: Iterable<RowNames>;
}

/**
 * The name a cell gives: text trimmed, a number as canonical text, a date or a date-time as its
 * text; null for an empty cell, text of spaces, and a geometry.
 */
export function nameOf(v: CellValue): string | null {
  if (v === null) return null;
  if (typeof v === 'string') {
    const name = v.trim();
    return name === '' ? null : name;
  }
  if (typeof v === 'number') return canonicalNumber(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if ('date' in v) return v.date;
  if ('datetime' in v) return v.datetime;
  return null;
}

/** Names compared for `similar-names`: letter case and runs of spaces set aside. */
export function foldedName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, ' ');
}

function byCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Rows of one dataset: how many, and the first of them. */
interface RowsAcc {
  count: number;
  rowIds: RowId[];
}

/** Rows by dataset, the dataset by its place in the list. */
type Uses = Map<number, RowsAcc>;

interface Entity {
  uses: Uses;
  /** Named by a row of an inventory, or of locations. */
  inventory: boolean;
  locations: boolean;
}

interface SourceAcc extends Entity {
  /** The rows that give the source each asset. */
  assets: Map<string, Uses>;
}

interface SiteAcc extends Entity {
  assets: Map<string, Entity>;
  sources: Map<string, SourceAcc>;
}

function entity(): Entity {
  return { uses: new Map(), inventory: false, locations: false };
}

function add(uses: Uses, d: number, row: RowId): void {
  let acc = uses.get(d);
  if (acc === undefined) {
    acc = { count: 0, rowIds: [] };
    uses.set(d, acc);
  }
  acc.count += 1;
  if (acc.rowIds.length < MAX_CONFLICT_ROWS) acc.rowIds.push(row);
}

function named(e: Entity, role: MethaneRole): void {
  if (role.kind === 'inventory') e.inventory = true;
  if (role.kind === 'locations') e.locations = true;
}

function sortedKeys<V>(m: Map<string, V>): string[] {
  return [...m.keys()].sort(byCodeUnits);
}

/** The project's sites, assets and sources and their conflicts, from its datasets with a methane role. */
export function methaneHierarchy(datasets: readonly RoleRows[]): MethaneHierarchy {
  const sites = new Map<string, SiteAcc>();
  const missing: Record<'site' | 'source', Uses> = { site: new Map(), source: new Map() };
  for (const [d, ds] of datasets.entries()) {
    const needsSite = ds.role.kind !== 'measurements';
    for (const [row, site, asset, source] of ds.names) {
      if (site === null) {
        // A row that names nothing is only missing a name when its role needs one.
        if (needsSite || asset !== null || source !== null) add(missing.site, d, row);
        continue;
      }
      if (ds.role.kind === 'inventory' && source === null) add(missing.source, d, row);
      let s = sites.get(site);
      if (s === undefined) {
        s = { ...entity(), assets: new Map(), sources: new Map() };
        sites.set(site, s);
      }
      named(s, ds.role);
      add(s.uses, d, row);
      if (asset !== null) {
        let a = s.assets.get(asset);
        if (a === undefined) {
          a = entity();
          s.assets.set(asset, a);
        }
        named(a, ds.role);
        add(a.uses, d, row);
      }
      if (source !== null) {
        let src = s.sources.get(source);
        if (src === undefined) {
          src = { ...entity(), assets: new Map() };
          s.sources.set(source, src);
        }
        named(src, ds.role);
        add(src.uses, d, row);
        if (asset !== null) {
          let given = src.assets.get(asset);
          if (given === undefined) {
            given = new Map();
            src.assets.set(asset, given);
          }
          add(given, d, row);
        }
      }
    }
  }

  const useList = (uses: Uses): HierarchyUse[] =>
    [...uses.entries()]
      .sort(([a], [b]) => a - b)
      .map(([d, acc]) => ({ datasetId: (datasets[d] as RoleRows).datasetId, rows: acc.count }));
  const rowsOf = (list: readonly Uses[]): HierarchyRows[] => {
    const merged = new Map<number, RowsAcc>();
    for (const uses of list) {
      for (const [d, acc] of uses) {
        const m = merged.get(d) ?? { count: 0, rowIds: [] };
        m.count += acc.count;
        m.rowIds.push(...acc.rowIds);
        merged.set(d, m);
      }
    }
    return [...merged.entries()]
      .sort(([a], [b]) => a - b)
      .map(([d, m]) => ({
        datasetId: (datasets[d] as RoleRows).datasetId,
        count: m.count,
        rowIds: m.rowIds.sort((a, b) => a - b).slice(0, MAX_CONFLICT_ROWS),
      }));
  };

  // The tree: a source goes under the one asset its rows give it, else at the site itself.
  const tree: HierarchySite[] = [];
  for (const siteName of sortedKeys(sites)) {
    const s = sites.get(siteName) as SiteAcc;
    const assets = sortedKeys(s.assets).map((name) => ({
      name,
      in: useList((s.assets.get(name) as Entity).uses),
      sources: [] as HierarchySource[],
    }));
    const atSite: HierarchySource[] = [];
    for (const name of sortedKeys(s.sources)) {
      const src = s.sources.get(name) as SourceAcc;
      const node = { name, in: useList(src.uses) };
      const given = [...src.assets.keys()];
      const under = given.length === 1 ? assets.find((a) => a.name === given[0]) : undefined;
      (under === undefined ? atSite : under.sources).push(node);
    }
    tree.push({ name: siteName, in: useList(s.uses), assets, sources: atSite });
  }
  // The lists stop after MAX_HIERARCHY_NAMES names, in the tree's order.
  let budget = MAX_HIERARCHY_NAMES;
  let truncated = false;
  const take = (): boolean => {
    if (budget === 0) {
      truncated = true;
      return false;
    }
    budget -= 1;
    return true;
  };
  const listed: HierarchySite[] = [];
  for (const site of tree) {
    if (!take()) break;
    const assets = [];
    for (const asset of site.assets) {
      if (!take()) break;
      const sources = [];
      for (const source of asset.sources) {
        if (!take()) break;
        sources.push(source);
      }
      assets.push({ ...asset, sources });
    }
    const sources = [];
    for (const source of site.sources) {
      if (!take()) break;
      sources.push(source);
    }
    listed.push({ ...site, assets, sources });
  }

  const conflicts: HierarchyConflict[] = [];
  const conflict = (
    kind: HierarchyConflict['kind'],
    level: HierarchyLevel,
    site: string | null,
    names: string[],
    rows: HierarchyRows[],
    assets: string[] = [],
  ) => conflicts.push({ kind, level, site, names, assets, rows });

  for (const level of ['site', 'source'] as const) {
    if (missing[level].size > 0) conflict('missing-name', level, null, [], rowsOf([missing[level]]));
  }
  for (const siteName of sortedKeys(sites)) {
    const s = sites.get(siteName) as SiteAcc;
    for (const name of sortedKeys(s.sources)) {
      const src = s.sources.get(name) as SourceAcc;
      if (src.assets.size < 2) continue;
      conflict('two-assets', 'source', siteName, [name], rowsOf([...src.assets.values()]), sortedKeys(src.assets));
    }
  }
  const similar = (level: HierarchyLevel, site: string | null, entities: Map<string, Entity>) => {
    const groups = new Map<string, string[]>();
    for (const name of entities.keys()) {
      const key = foldedName(name);
      groups.set(key, [...(groups.get(key) ?? []), name]);
    }
    for (const names of groups.values()) {
      if (names.length < 2) continue;
      names.sort(byCodeUnits);
      conflict('similar-names', level, site, names, rowsOf(names.map((n) => (entities.get(n) as Entity).uses)));
    }
  };
  similar('site', null, sites);
  for (const siteName of sortedKeys(sites)) {
    const s = sites.get(siteName) as SiteAcc;
    similar('asset', siteName, s.assets);
    similar('source', siteName, s.sources);
  }
  const has = (kind: MethaneRole['kind'], column?: 'asset' | 'source') =>
    datasets.some((ds) => ds.role.kind === kind && (column === undefined || ds.role[column] !== null));
  if (has('inventory')) {
    const inventoryAssets = has('inventory', 'asset');
    for (const siteName of sortedKeys(sites)) {
      const s = sites.get(siteName) as SiteAcc;
      if (!s.inventory) {
        conflict('not-in-inventory', 'site', null, [siteName], rowsOf([s.uses]));
        continue;
      }
      if (inventoryAssets) {
        for (const name of sortedKeys(s.assets)) {
          const a = s.assets.get(name) as Entity;
          if (!a.inventory) conflict('not-in-inventory', 'asset', siteName, [name], rowsOf([a.uses]));
        }
      }
      for (const name of sortedKeys(s.sources)) {
        const src = s.sources.get(name) as SourceAcc;
        if (!src.inventory) conflict('not-in-inventory', 'source', siteName, [name], rowsOf([src.uses]));
      }
    }
  }
  if (has('locations')) {
    const locatedAssets = has('locations', 'asset');
    const locatedSources = has('locations', 'source');
    for (const siteName of sortedKeys(sites)) {
      const s = sites.get(siteName) as SiteAcc;
      if (!s.inventory) continue;
      if (!s.locations) {
        conflict('not-located', 'site', null, [siteName], rowsOf([s.uses]));
        continue;
      }
      if (locatedAssets) {
        for (const name of sortedKeys(s.assets)) {
          const a = s.assets.get(name) as Entity;
          if (a.inventory && !a.locations) conflict('not-located', 'asset', siteName, [name], rowsOf([a.uses]));
        }
      }
      if (locatedSources) {
        for (const name of sortedKeys(s.sources)) {
          const src = s.sources.get(name) as SourceAcc;
          if (src.inventory && !src.locations) {
            conflict('not-located', 'source', siteName, [name], rowsOf([src.uses]));
          }
        }
      }
    }
  }
  const LEVELS: readonly HierarchyLevel[] = ['site', 'asset', 'source'];
  conflicts.sort(
    (a, b) =>
      HIERARCHY_CONFLICT_KINDS.indexOf(a.kind) - HIERARCHY_CONFLICT_KINDS.indexOf(b.kind) ||
      LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) ||
      byCodeUnits(a.site ?? '', b.site ?? '') ||
      byCodeUnits(a.names[0] ?? '', b.names[0] ?? ''),
  );
  return {
    datasets: datasets.map((ds) => ({
      datasetId: ds.datasetId,
      name: ds.name,
      role: recordedRole(ds.role),
      rows: ds.rows,
    })),
    sites: listed,
    truncated,
    conflicts: conflicts.slice(0, MAX_HIERARCHY_CONFLICTS),
    conflictCount: conflicts.length,
  };
}
