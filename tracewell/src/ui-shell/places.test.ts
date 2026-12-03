import { describe, expect, it } from 'vitest';
import type { DatasetPlace, DatasetSummary } from '@tw/model';
import { placeGroups } from './places';

function dataset(id: string, place: DatasetPlace | null): DatasetSummary {
  return { id, name: id, place } as DatasetSummary;
}

const ids = (list: DatasetSummary[]) => list.map((d) => d.id);

describe('placeGroups', () => {
  it('groups datasets by site and asset, names sorted, datasets in project order', () => {
    const g = placeGroups(
      [
        dataset('d1', null),
        dataset('d2', { site: 'South', asset: 'Well 10' }),
        dataset('d3', { site: 'North', asset: null }),
        dataset('d4', { site: 'South', asset: 'Well 9' }),
        dataset('d5', { site: 'South', asset: 'Well 10' }),
        dataset('d6', null),
        dataset('d7', { site: 'South', asset: null }),
      ],
      'en',
    );
    expect(ids(g.unplaced)).toEqual(['d1', 'd6']);
    expect(g.sites.map((s) => [s.site, s.count, ids(s.datasets)])).toEqual([
      ['North', 1, ['d3']],
      ['South', 4, ['d7']],
    ]);
    // Numbers within names sort by value.
    expect(g.sites[1]?.assets.map((a) => [a.asset, ids(a.datasets)])).toEqual([
      ['Well 9', ['d4']],
      ['Well 10', ['d2', 'd5']],
    ]);
  });

  it('keeps names that differ only in case apart, in a stable order', () => {
    const g = placeGroups(
      [dataset('d1', { site: 'alpha', asset: null }), dataset('d2', { site: 'Alpha', asset: null })],
      'en',
    );
    expect(g.sites.map((s) => s.site)).toEqual(['alpha', 'Alpha']);
    const again = placeGroups(
      [dataset('d2', { site: 'Alpha', asset: null }), dataset('d1', { site: 'alpha', asset: null })],
      'en',
    );
    expect(again.sites.map((s) => s.site)).toEqual(['alpha', 'Alpha']);
  });

  it('sorts for the language in use', () => {
    const list = [dataset('d1', { site: 'Zeta', asset: null }), dataset('d2', { site: 'Ärö', asset: null })];
    expect(placeGroups(list, 'de').sites.map((s) => s.site)).toEqual(['Ärö', 'Zeta']);
    expect(placeGroups(list, 'sv').sites.map((s) => s.site)).toEqual(['Zeta', 'Ärö']);
  });

  it('has no groups for no datasets', () => {
    expect(placeGroups([], 'en')).toEqual({ sites: [], unplaced: [] });
  });
});
