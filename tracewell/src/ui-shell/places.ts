/**
 * The project tree's sites and assets (FR-PRJ-05): the datasets grouped by where each is placed,
 * sites and assets sorted by name for the interface's language, datasets kept in project order.
 */
import type { DatasetSummary } from '@tw/model';

export interface AssetGroup {
  asset: string;
  datasets: DatasetSummary[];
}

export interface SiteGroup {
  site: string;
  /** The site's assets, each with the datasets placed at it. */
  assets: AssetGroup[];
  /** The datasets placed at the site itself, at none of its assets. */
  datasets: DatasetSummary[];
  /** Every dataset at the site, its assets' included. */
  count: number;
}

export interface PlaceGroups {
  sites: SiteGroup[];
  /** The datasets placed at no site. */
  unplaced: DatasetSummary[];
}

/** Names in the order the language sorts them; names it holds equal, such as "A" and "a", by code unit. */
function sorted<T>(entries: Iterable<[string, T]>, locale: string): [string, T][] {
  const collator = new Intl.Collator(locale, { numeric: true });
  return [...entries].sort(([a], [b]) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0));
}

export function placeGroups(datasets: readonly DatasetSummary[], locale: string): PlaceGroups {
  const sites = new Map<string, { assets: Map<string, DatasetSummary[]>; datasets: DatasetSummary[] }>();
  const unplaced: DatasetSummary[] = [];
  for (const d of datasets) {
    if (d.place === null) {
      unplaced.push(d);
      continue;
    }
    let site = sites.get(d.place.site);
    if (site === undefined) {
      site = { assets: new Map(), datasets: [] };
      sites.set(d.place.site, site);
    }
    if (d.place.asset === null) {
      site.datasets.push(d);
    } else {
      const list = site.assets.get(d.place.asset) ?? [];
      list.push(d);
      site.assets.set(d.place.asset, list);
    }
  }
  return {
    sites: sorted(sites, locale).map(([site, g]) => {
      const assets = sorted(g.assets, locale).map(([asset, list]) => ({ asset, datasets: list }));
      return {
        site,
        assets,
        datasets: g.datasets,
        count: g.datasets.length + assets.reduce((n, a) => n + a.datasets.length, 0),
      };
    }),
    unplaced,
  };
}
