/**
 * Methane › Sites and sources (FR-MET-02, SAD decision D-35): the project's sites, the assets at
 * them and their sources, as the datasets with a methane role name them, and where those datasets
 * disagree. The engine reads each dataset's working stage, so an edit or an exclusion shows here
 * at once; the view only asks and shows. Looking records nothing, so every role may.
 */
import { useState } from 'react';
import type {
  ColumnId,
  DatasetId,
  HierarchyAsset,
  HierarchyConflict,
  HierarchySite,
  HierarchySource,
  HierarchyUse,
  MethaneHierarchy,
  RowId,
} from '@tw/model';
import { MAX_HIERARCHY_NAMES } from '@tw/model';
import { formatCount, useWorkbench, type CentreViewProps, type Translate, useT } from '@tw/ui-shell';
import { useEngineQuery, useProject } from './hooks';
import { libraryText, ROLE_KIND_TEXT } from './MethaneDialogs';
import { gotoRow, openDialog } from './store';
import { TID } from './testids';
import { ErrorNote } from './common';

/** How many sites the tree shows at first, and how many more each time it is asked. */
const SITE_PAGE = 100;

interface HierarchyData {
  hierarchy: MethaneHierarchy;
  /** The names of the columns each dataset with a role names, by ID. */
  columns: Map<DatasetId, Map<ColumnId, string>>;
}

/** What a conflict is about, as one sentence. */
function conflictText(c: HierarchyConflict, t: Translate): string {
  const name = c.names[0] ?? '';
  const site = c.site ?? '';
  const names = c.names.join(', ');
  const { level } = c;
  switch (c.kind) {
    case 'missing-name':
      if (level === 'site') return t('Rows name no site');
      return level === 'asset' ? t('Rows name no asset') : t('Rows name no source');
    case 'two-assets':
      return t('Source {name} at site {site} is under {count} assets: {assets}', {
        name,
        site,
        count: c.assets.length,
        assets: c.assets.join(', '),
      });
    case 'similar-names':
      if (level === 'site') return t('Sites {names} differ only in letter case or spacing', { names });
      return level === 'asset'
        ? t('Assets {names} at site {site} differ only in letter case or spacing', { names, site })
        : t('Sources {names} at site {site} differ only in letter case or spacing', { names, site });
    case 'not-in-inventory':
      if (level === 'site') return t('Site {name} is in no inventory', { name });
      return level === 'asset'
        ? t('Asset {name} at site {site} is in no inventory', { name, site })
        : t('Source {name} at site {site} is in no inventory', { name, site });
    case 'not-located':
      if (level === 'site') return t('Site {name} has no location', { name });
      return level === 'asset'
        ? t('Asset {name} at site {site} has no location', { name, site })
        : t('Source {name} at site {site} has no location', { name, site });
  }
}

/** Which datasets name a site, an asset or a source, and on how many rows. */
function usesText(uses: readonly HierarchyUse[], datasetName: (id: DatasetId) => string, t: Translate): string {
  return uses
    .map((u) =>
      t('{dataset} ({count, plural, one {# row} other {# rows}})', {
        dataset: datasetName(u.datasetId),
        count: u.rows,
      }),
    )
    .join(', ');
}

function counts(sites: readonly HierarchySite[]): { assets: number; sources: number } {
  let assets = 0;
  let sources = 0;
  for (const s of sites) {
    assets += s.assets.length;
    sources += s.sources.length;
    for (const a of s.assets) sources += a.sources.length;
  }
  return { assets, sources };
}

function goto(datasetId: DatasetId, rowId: RowId, columnId: ColumnId | null): void {
  const s = useWorkbench.getState();
  const ds = s.project?.datasets.find((d) => d.id === datasetId);
  s.openTab({ id: `data-${datasetId}`, kind: 'data', title: ds?.name ?? datasetId, datasetId });
  gotoRow(datasetId, rowId, columnId ?? undefined);
  if (columnId !== null) s.select({ kind: 'cell', datasetId, rowId, columnId });
}

export function HierarchyView(p: CentreViewProps): React.JSX.Element {
  const t = useT();
  const { engine } = p;
  const project = useProject();
  const datasets = project?.datasets ?? [];
  const query = useEngineQuery<HierarchyData>(
    engine,
    project === null ? null : `hierarchy:${project.id}`,
    async () => {
      const hierarchy = await engine.getMethaneHierarchy();
      const columns = new Map<DatasetId, Map<ColumnId, string>>();
      await Promise.all(
        hierarchy.datasets.map(async (d) => {
          const schema = await engine.getSchema(d.datasetId);
          columns.set(d.datasetId, new Map(schema.columns.map((c) => [c.id, c.name])));
        }),
      );
      return { hierarchy, columns };
    },
    ['project', 'datasets', 'schema', 'audit', 'steps'],
  );
  const data = query.data;
  const datasetName = (id: DatasetId) => datasets.find((d) => d.id === id)?.name ?? id;

  return (
    <div className="tw-view tw-hierarchy-view" data-testid={TID.hierarchyView}>
      <div className="tw-view-toolbar">
        <strong className="tw-view-title">{t('Sites and sources')}</strong>
        <span className="tw-view-meta">
          {t('as the datasets with a methane role name them, in their working data; nothing is recorded')}
        </span>
      </div>
      <ErrorNote error={query.error} />
      {datasets.length === 0 ? (
        <p className="tw-empty">{t('The project has no datasets yet. Import one to give it a methane role.')}</p>
      ) : (
        <>
          <RoleTable data={data} />
          {data !== null && <Summary hierarchy={data.hierarchy} />}
          {data !== null && <Conflicts data={data} datasetName={datasetName} />}
          {data !== null && <Tree hierarchy={data.hierarchy} datasetName={datasetName} />}
        </>
      )}
    </div>
  );
}

/** Every dataset of the project, its methane role and the columns the role names. */
function RoleTable(p: { data: HierarchyData | null }): React.JSX.Element {
  const t = useT();
  const project = useProject();
  const datasets = project?.datasets ?? [];
  const technologies = project?.methane.technologies ?? [];
  const library = project?.methane.library.technologies ?? [];
  const technologyName = (id: string) => {
    const x = technologies.find((y) => y.id === id);
    return x === undefined ? id : libraryText(x.name, library.find((b) => b.id === id)?.name, t);
  };
  const rowsOf = (id: DatasetId) => p.data?.hierarchy.datasets.find((d) => d.datasetId === id)?.rows;
  const columnName = (id: DatasetId, c: ColumnId | null) => (c === null ? '—' : (p.data?.columns.get(id)?.get(c) ?? c));
  return (
    <section aria-label={t('Datasets and their methane roles')}>
      <h3 className="tw-prop-subtitle">{t('Datasets')}</h3>
      <div className="tw-table-scroll">
        <table
          className="tw-table"
          data-testid={TID.hierarchyDatasets}
          aria-label={t('Datasets and their methane roles')}
        >
          <thead>
            <tr>
              <th scope="col">{t('Dataset')}</th>
              <th scope="col">{t('Methane role')}</th>
              <th scope="col">{t('Site column')}</th>
              <th scope="col">{t('Asset column')}</th>
              <th scope="col">{t('Source column')}</th>
              <th scope="col">{t('Technology')}</th>
              <th scope="col" className="tw-num">
                {t('Rows read')}
              </th>
              <th scope="col">
                <span className="tw-visually-hidden">{t('Actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {datasets.map((d) => {
              const role = d.methaneRole;
              const rows = rowsOf(d.id);
              return (
                <tr key={d.id} data-testid={TID.hierarchyRole(d.id)} data-role={role?.kind ?? ''}>
                  <td>{d.name}</td>
                  <td>
                    {role === null ? (
                      <span className="tw-muted">{t('No methane role')}</span>
                    ) : (
                      t(ROLE_KIND_TEXT[role.kind])
                    )}
                  </td>
                  <td>{role === null ? '' : columnName(d.id, role.site)}</td>
                  <td>{role === null ? '' : columnName(d.id, role.asset)}</td>
                  <td>{role === null ? '' : columnName(d.id, role.source)}</td>
                  <td>{role?.technology === null || role === null ? '' : technologyName(role.technology)}</td>
                  <td className="tw-num">{rows === undefined ? '' : formatCount(rows)}</td>
                  <td>
                    <button
                      type="button"
                      aria-label={t('Methane role of {dataset}', { dataset: d.name })}
                      onClick={() => openDialog({ kind: 'methaneRole', datasetId: d.id })}
                    >
                      {t('Role…')}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Summary(p: { hierarchy: MethaneHierarchy }): React.JSX.Element {
  const t = useT();
  const h = p.hierarchy;
  const { assets, sources } = counts(h.sites);
  if (h.datasets.length === 0) {
    return (
      <p className="tw-empty" data-testid={TID.hierarchySummary}>
        {t('No dataset has a methane role yet. Give one a role with Role… above, or Methane › Dataset role….')}
      </p>
    );
  }
  return (
    <div data-testid={TID.hierarchySummary}>
      <p>
        {t(
          '{sites, plural, one {# site} other {# sites}}, {assets, plural, one {# asset} other {# assets}} and {sources, plural, one {# source} other {# sources}}, from {datasets, plural, one {# dataset} other {# datasets}} with a methane role. {conflicts, plural, =0 {No conflicts.} one {# conflict.} other {# conflicts.}}',
          { sites: h.sites.length, assets, sources, datasets: h.datasets.length, conflicts: h.conflictCount },
        )}
      </p>
      {h.truncated && (
        <p className="tw-hint" role="note">
          {t('The project names more than {max} sites, assets and sources; the lists stop there, in their order.', {
            max: formatCount(MAX_HIERARCHY_NAMES),
          })}
        </p>
      )}
    </div>
  );
}

function Conflicts(p: { data: HierarchyData; datasetName(id: DatasetId): string }): React.JSX.Element | null {
  const t = useT();
  const h = p.data.hierarchy;
  if (h.datasets.length === 0) return null;
  const roleOf = (id: DatasetId) => h.datasets.find((d) => d.datasetId === id)?.role ?? null;
  return (
    <section aria-label={t('Conflicts')}>
      <h3 className="tw-prop-subtitle">
        {h.conflictCount > h.conflicts.length
          ? t('Conflicts (the first {shown} of {count})', {
              shown: formatCount(h.conflicts.length),
              count: formatCount(h.conflictCount),
            })
          : t('Conflicts')}
      </h3>
      {h.conflicts.length === 0 ? (
        <p className="tw-muted">{t('The datasets agree on every site, asset and source they name.')}</p>
      ) : (
        <ol className="tw-hierarchy-conflicts" data-testid={TID.hierarchyConflicts}>
          {h.conflicts.map((c, i) => (
            <li key={i} data-testid={TID.hierarchyConflict(i)} data-kind={c.kind} data-level={c.level}>
              <span>{conflictText(c, t)}</span>
              <ul className="tw-hierarchy-rows">
                {c.rows.map((r) => {
                  const column = roleOf(r.datasetId)?.[c.level] ?? null;
                  return (
                    <li key={r.datasetId}>
                      <span className="tw-muted">
                        {t('{dataset}: {count, plural, one {# row} other {# rows}}', {
                          dataset: p.datasetName(r.datasetId),
                          count: r.count,
                        })}
                      </span>{' '}
                      {r.rowIds.map((rowId) => (
                        <button
                          key={rowId}
                          type="button"
                          className="tw-link"
                          aria-label={t('Go to row {row} of {dataset}', {
                            row: rowId + 1,
                            dataset: p.datasetName(r.datasetId),
                          })}
                          onClick={() => goto(r.datasetId, rowId, column)}
                        >
                          {rowId + 1}
                        </button>
                      ))}
                      {r.count > r.rowIds.length && <span className="tw-muted"> …</span>}
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function Tree(p: { hierarchy: MethaneHierarchy; datasetName(id: DatasetId): string }): React.JSX.Element | null {
  const t = useT();
  const [shown, setShown] = useState(SITE_PAGE);
  const sites = p.hierarchy.sites;
  if (p.hierarchy.datasets.length === 0) return null;
  const more = sites.length - shown;
  return (
    <section aria-label={t('Sites, assets and sources')}>
      <h3 className="tw-prop-subtitle">{t('Sites, assets and sources')}</h3>
      {sites.length === 0 ? (
        <p className="tw-muted">{t('The datasets with a methane role name no site.')}</p>
      ) : (
        <ul className="tw-hierarchy-tree" data-testid={TID.hierarchyTree}>
          {sites.slice(0, shown).map((s) => (
            <SiteNode key={s.name} site={s} datasetName={p.datasetName} />
          ))}
        </ul>
      )}
      {more > 0 && (
        <button type="button" onClick={() => setShown(shown + SITE_PAGE)}>
          {t('Show {count, plural, one {# more site} other {# more sites}}', { count: Math.min(more, SITE_PAGE) })}
        </button>
      )}
    </section>
  );
}

/** A site; its assets and sources are drawn only once it is opened, so a long list stays light. */
function SiteNode(p: { site: HierarchySite; datasetName(id: DatasetId): string }): React.JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const s = p.site;
  const { assets, sources } = counts([s]);
  return (
    <li>
      <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} data-site={s.name}>
        <summary>
          <strong>{s.name}</strong>{' '}
          <span className="tw-muted">
            {t(
              '{assets, plural, one {# asset} other {# assets}}, {sources, plural, one {# source} other {# sources}}',
              {
                assets,
                sources,
              },
            )}{' '}
            · {usesText(s.in, p.datasetName, t)}
          </span>
        </summary>
        {open && (
          <ul>
            {s.assets.map((a) => (
              <AssetNode key={a.name} asset={a} datasetName={p.datasetName} />
            ))}
            {s.sources.map((x) => (
              <SourceNode key={x.name} source={x} datasetName={p.datasetName} />
            ))}
          </ul>
        )}
      </details>
    </li>
  );
}

function AssetNode(p: { asset: HierarchyAsset; datasetName(id: DatasetId): string }): React.JSX.Element {
  const t = useT();
  const a = p.asset;
  return (
    <li data-asset={a.name}>
      <span className="tw-hierarchy-kind">{t('Asset')}</span> <strong>{a.name}</strong>{' '}
      <span className="tw-muted">· {usesText(a.in, p.datasetName, t)}</span>
      {a.sources.length > 0 && (
        <ul>
          {a.sources.map((x) => (
            <SourceNode key={x.name} source={x} datasetName={p.datasetName} />
          ))}
        </ul>
      )}
    </li>
  );
}

function SourceNode(p: { source: HierarchySource; datasetName(id: DatasetId): string }): React.JSX.Element {
  const t = useT();
  const x = p.source;
  return (
    <li data-source={x.name}>
      <span className="tw-hierarchy-kind">{t('Source')}</span> {x.name}{' '}
      <span className="tw-muted">· {usesText(x.in, p.datasetName, t)}</span>
    </li>
  );
}
