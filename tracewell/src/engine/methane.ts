/**
 * The project's methane hierarchy (FR-MET-02, SAD decision D-35): the names each dataset with a
 * methane role gives its rows, read from its working stage (edits applied, excluded rows left out),
 * and the sites, assets, sources and conflicts that @tw/methane works out from them.
 */
import { methaneHierarchy, nameOf, type RoleRows, type RowNames } from '@tw/methane';
import type { ColumnId, MethaneHierarchy, RowId } from '@tw/model';
import type { ProjectState } from './state';
import { workingView } from './views';

export function methaneHierarchyOf(state: ProjectState): MethaneHierarchy {
  const datasets: RoleRows[] = [];
  for (const ds of state.datasets.values()) {
    const role = ds.methaneRole;
    if (role === null) continue;
    // A role names columns of the working stage, read from the file or made by a step, hidden or not.
    const view = workingView(ds);
    const read = (c: ColumnId | null, r: RowId) => (c === null ? null : nameOf(view.value(r, c)));
    const { site, asset, source } = role;
    function* names(): Generator<RowNames> {
      for (const r of view.rows()) yield [r, read(site, r), read(asset, r), read(source, r)];
    }
    datasets.push({ datasetId: ds.id, name: ds.dataset.schema.name, role, rows: view.rowCount, names: names() });
  }
  return methaneHierarchy(datasets);
}
