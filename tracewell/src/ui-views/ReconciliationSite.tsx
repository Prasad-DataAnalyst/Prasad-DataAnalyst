/**
 * The rows behind one site of Methane › Reconcile (FR-MET-08, SAD decision D-36): the inventory's
 * sources, each visit with the rates its own rate adds up, the screening detections, the operating
 * hours, what the run signals of its equipment say (decision D-50), and the rows that name the site,
 * or are attributed to it, but were left out, and why. Rows that named no site and are attributed to
 * it (decision D-38) count with it, and are said to be. The engine reads them by the reconciliation's
 * rules from the rows as they are now, and every row number opens its row in the dataset's grid, at
 * the cell the reconciliation read. The site's investigation, if one is recorded, comes first
 * (FR-MET-09, decision D-37), with the button that records or changes it.
 */
import { useEffect, useRef } from 'react';
import type { EngineClient } from '@tw/engine-api';
import type {
  ColumnId,
  DatasetId,
  MethaneRole,
  ProjectSummary,
  ReconciliationSiteRows,
  RowId,
  SiteRunSignals,
  SiteSkipped,
  SiteVisit,
  SiteVisitGroup,
} from '@tw/model';
import { formatCount, roleOf, useT, useWorkbench, type Translate } from '@tw/ui-shell';
import { ErrorNote, showCell } from './common';
import { useEngineQuery, useProject } from './hooks';
import { CAUSE_TEXT, NOTE_TEXT, SKIP_TEXT, adjustmentText, figure, hoursFigure } from './reconcile-format';
import { openDialog, views } from './store';
import { TID } from './testids';

/** Each pick of a site moves this on; the site's rows take the focus once for each. */
let picks = 0;
let focused = 0;

/** Shows a site's rows in the Reconciliation tab, and brings them into view with the focus. */
export function pickSite(projectId: string, site: string): void {
  views.set({ reconcileSite: { projectId, site, nonce: ++picks } });
}

/** The column a row left out is opened at: the one that put it out. */
function skipColumn(role: MethaneRole | null, reason: SiteSkipped['reason']): ColumnId | null {
  if (role === null) return null;
  if (reason === 'no-time' || reason === 'outside-period' || reason === 'same-time') return role.time;
  if (reason === 'no-hours' || reason === 'hours-out-of-range') return role.hours;
  if (reason === 'no-equipment') return role.signal?.equipment ?? null;
  return role.rate;
}

/** The project's names for what the rows refer to. */
interface Names {
  dataset(id: DatasetId): string;
  role(id: DatasetId): MethaneRole | null;
  technology(id: string): string;
  wholeSite(id: string): boolean;
}

function namesOf(project: ProjectSummary | null): Names {
  const datasets = project?.datasets ?? [];
  const technologies = project?.methane.technologies ?? [];
  return {
    dataset: (id) => datasets.find((d) => d.id === id)?.name ?? id,
    role: (id) => datasets.find((d) => d.id === id)?.methaneRole ?? null,
    technology: (id) => technologies.find((x) => x.id === id)?.name ?? id,
    wholeSite: (id) => technologies.find((x) => x.id === id)?.scale === 'site',
  };
}

/** Links to the first of a dataset's rows, and how many more there are. */
function RowLinks(p: {
  datasetId: DatasetId;
  rowIds: readonly RowId[];
  rows: number;
  column: ColumnId | null;
  names: Names;
}): React.JSX.Element {
  const t = useT();
  const dataset = p.names.dataset(p.datasetId);
  return (
    <span className="tw-reconcile-rows">
      {p.rowIds.map((rowId) => {
        const row = formatCount(rowId + 1);
        return (
          <button
            key={rowId}
            type="button"
            className="tw-link"
            aria-label={t('Go to row {row} of {dataset}', { row, dataset })}
            onClick={() => showCell(p.datasetId, rowId, p.column)}
          >
            {row}
          </button>
        );
      })}
      {p.rows > p.rowIds.length && (
        <span className="tw-muted">{t('and {count} more', { count: formatCount(p.rows - p.rowIds.length) })}</span>
      )}
    </span>
  );
}

function rowsText(rows: number, nonDetects: number, t: Translate): string {
  return nonDetects > 0
    ? t('{count} ({nonDetects, plural, one {# non-detect} other {# non-detects}})', {
        count: formatCount(rows),
        nonDetects,
      })
    : formatCount(rows);
}

function groupText(v: SiteVisit, g: SiteVisitGroup, names: Names, t: Translate): string {
  const source = g.source ?? (names.wholeSite(v.technology) ? t('all its rows') : t('a row naming no source'));
  const values = { source, rate: figure(g.rate), nonDetects: g.nonDetects, attributed: g.attributed };
  // Rows that named no site and were attributed to this one are said to be (decision D-38).
  if (g.attributed > 0) {
    return g.nonDetects > 0
      ? t(
          '{source}: {rate} kg/h, {nonDetects, plural, one {# non-detect} other {# non-detects}}, {attributed, plural, one {# row attributed by its position} other {# rows attributed by their positions}}',
          values,
        )
      : t(
          '{source}: {rate} kg/h, {attributed, plural, one {# row attributed by its position} other {# rows attributed by their positions}}',
          values,
        );
  }
  return g.nonDetects > 0
    ? t('{source}: {rate} kg/h, {nonDetects, plural, one {# non-detect} other {# non-detects}}', values)
    : t('{source}: {rate} kg/h', values);
}

/** A part's heading, and a note when the engine gave the first of more than it lists. */
function Part(p: { title: string; shown: number; count: number; children: React.ReactNode }): React.JSX.Element {
  const t = useT();
  return (
    <>
      <h4>{p.title}</h4>
      {p.count > p.shown && (
        <p className="tw-hint">
          {t('The first {shown} of {count}.', { shown: formatCount(p.shown), count: formatCount(p.count) })}
        </p>
      )}
      <div className="tw-table-scroll">{p.children}</div>
    </>
  );
}

/** What the run signals of a site's equipment say (decision D-50): together, and each piece of equipment. */
function Signals(p: { signals: SiteRunSignals; names: Names }): React.JSX.Element {
  const t = useT();
  const { signals, names } = p;
  return (
    <Part title={t('Run signals')} shown={signals.equipment.length} count={signals.equipmentCount}>
      <p data-testid={TID.reconcileSiteSignalsSummary}>
        {t(
          'Any of its equipment ran for {running} h of the period. For {unknown} h the readings do not say whether the site operated.',
          { running: hoursFigure(signals.running), unknown: hoursFigure(signals.unknown) },
        )}
      </p>
      <table className="tw-table" data-testid={TID.reconcileSiteSignals} aria-label={t('Run signals')}>
        <thead>
          <tr>
            <th scope="col">{t('Dataset')}</th>
            <th scope="col">{t('Equipment')}</th>
            <th scope="col" className="tw-num">
              {t('Running, h')}
            </th>
            <th scope="col" className="tw-num">
              {t('Not running, h')}
            </th>
            <th scope="col" className="tw-num">
              {t('Longest a reading holds, h')}
            </th>
            <th scope="col" className="tw-num">
              {t('Rows')}
            </th>
            <th scope="col">{t('First rows')}</th>
          </tr>
        </thead>
        <tbody>
          {signals.equipment.map((e) => {
            const column = names.role(e.datasetId)?.signal?.column ?? null;
            const links = { datasetId: e.datasetId, column, names };
            return (
              <tr key={`${e.datasetId}:${e.name ?? ''}`} data-equipment={e.name ?? ''}>
                <th scope="row">{names.dataset(e.datasetId)}</th>
                <td>{e.name ?? <span className="tw-muted">{t('the site itself')}</span>}</td>
                <td className="tw-num">{hoursFigure(e.running)}</td>
                <td className="tw-num">{hoursFigure(e.stopped)}</td>
                <td className="tw-num">
                  {t('{hours} from row', { hours: hoursFigure(e.longest) })}{' '}
                  <RowLinks {...links} rowIds={[e.longestRow]} rows={1} />
                </td>
                <td className="tw-num">{formatCount(e.rows)}</td>
                <td>
                  <RowLinks {...links} rowIds={e.rowIds} rows={e.rows} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Part>
  );
}

function Body(p: { rows: ReconciliationSiteRows; names: Names }): React.JSX.Element {
  const t = useT();
  const { rows, names } = p;
  const found = rows.sourceCount + rows.visitCount + rows.detectionCount + rows.operations.length + rows.skipped.length;
  if (found === 0 && rows.signals === null)
    return <p className="tw-muted">{t('No row of the datasets with a methane role names this site now.')}</p>;
  return (
    <>
      {rows.sourceCount > 0 && (
        <Part title={t('Inventory sources')} shown={rows.sources.length} count={rows.sourceCount}>
          <table className="tw-table" data-testid={TID.reconcileSiteSources} aria-label={t('Inventory sources')}>
            <thead>
              <tr>
                <th scope="col">{t('Source')}</th>
                <th scope="col">{t('Dataset')}</th>
                <th scope="col">{t('Row')}</th>
                <th scope="col" className="tw-num">
                  {t('Rate, kg/h')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Uncertainty, ±%')}
                </th>
                <th scope="col">{t('Assumed')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.sources.map((s) => (
                <tr key={`${s.datasetId}:${s.rowId}`}>
                  <th scope="row">{s.source ?? <span className="tw-muted">{t('none named')}</span>}</th>
                  <td>{names.dataset(s.datasetId)}</td>
                  <td>
                    <RowLinks
                      datasetId={s.datasetId}
                      rowIds={[s.rowId]}
                      rows={1}
                      column={names.role(s.datasetId)?.rate ?? null}
                      names={names}
                    />
                  </td>
                  <td className="tw-num">{figure(s.rate)}</td>
                  <td className="tw-num">{figure(s.uncertainty)}</td>
                  <td>{s.note === null ? '' : t(NOTE_TEXT[s.note])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Part>
      )}
      {rows.visitCount > 0 && (
        <Part title={t('Visits')} shown={rows.visits.length} count={rows.visitCount}>
          <table className="tw-table" data-testid={TID.reconcileSiteVisits} aria-label={t('Visits')}>
            <thead>
              <tr>
                <th scope="col">{t('Day')}</th>
                <th scope="col">{t('Dataset')}</th>
                <th scope="col">{t('Technology')}</th>
                <th scope="col" className="tw-num">
                  {t('Rate, kg/h')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Rows')}
                </th>
                <th scope="col">{t('Rates added up, with their rows')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.visits.map((v) => (
                <tr key={`${v.datasetId}:${v.day}`} data-day={v.day}>
                  <th scope="row" className="tw-reconcile-day">
                    {v.day}
                  </th>
                  <td>{names.dataset(v.datasetId)}</td>
                  <td>{names.technology(v.technology)}</td>
                  <td className="tw-num">{figure(v.rate)}</td>
                  <td className="tw-num">{rowsText(v.rows, v.nonDetects, t)}</td>
                  <td>
                    <ul className="tw-reconcile-groups">
                      {v.groups.map((g, i) => (
                        <li key={i}>
                          <span>{groupText(v, g, names, t)}</span>
                          <RowLinks
                            datasetId={v.datasetId}
                            rowIds={g.rowIds}
                            rows={g.rows}
                            column={names.role(v.datasetId)?.rate ?? null}
                            names={names}
                          />
                        </li>
                      ))}
                    </ul>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Part>
      )}
      {rows.detectionCount > 0 && (
        <Part title={t('Screening detections')} shown={rows.detections.length} count={rows.detectionCount}>
          <table className="tw-table" data-testid={TID.reconcileSiteDetections} aria-label={t('Screening detections')}>
            <thead>
              <tr>
                <th scope="col">{t('Day')}</th>
                <th scope="col">{t('Dataset')}</th>
                <th scope="col">{t('Technology')}</th>
                <th scope="col" className="tw-num">
                  {t('Rate, kg/h')}
                </th>
                <th scope="col">{t('Row')}</th>
                <th scope="col">{t('Site')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.detections.map((d) => (
                <tr key={`${d.datasetId}:${d.rowId}`}>
                  <th scope="row" className="tw-reconcile-day">
                    {d.day}
                  </th>
                  <td>{names.dataset(d.datasetId)}</td>
                  <td>{names.technology(d.technology)}</td>
                  <td className="tw-num">{figure(d.rate)}</td>
                  <td>
                    <RowLinks
                      datasetId={d.datasetId}
                      rowIds={[d.rowId]}
                      rows={1}
                      column={names.role(d.datasetId)?.rate ?? null}
                      names={names}
                    />
                  </td>
                  <td>{d.attributed ? t('attributed by its position') : t('named by its row')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Part>
      )}
      {rows.operations.length > 0 && (
        <Part title={t('Operating hours')} shown={rows.operations.length} count={rows.operations.length}>
          <table className="tw-table" data-testid={TID.reconcileSiteOperations} aria-label={t('Operating hours')}>
            <thead>
              <tr>
                <th scope="col">{t('Dataset')}</th>
                <th scope="col" className="tw-num">
                  {t('Hours')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Rows')}
                </th>
                <th scope="col">{t('First rows')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.operations.map((o) => (
                <tr key={o.datasetId}>
                  <th scope="row">{names.dataset(o.datasetId)}</th>
                  <td className="tw-num">{hoursFigure(o.hours)}</td>
                  <td className="tw-num">{formatCount(o.rows)}</td>
                  <td>
                    <RowLinks
                      datasetId={o.datasetId}
                      rowIds={o.rowIds}
                      rows={o.rows}
                      column={names.role(o.datasetId)?.hours ?? null}
                      names={names}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Part>
      )}
      {rows.signals !== null && <Signals signals={rows.signals} names={names} />}
      {rows.skipped.length > 0 && (
        <Part title={t('Rows left out')} shown={rows.skipped.length} count={rows.skipped.length}>
          <table className="tw-table" data-testid={TID.reconcileSiteSkipped} aria-label={t('Rows left out')}>
            <thead>
              <tr>
                <th scope="col">{t('Dataset')}</th>
                <th scope="col">{t('Why')}</th>
                <th scope="col" className="tw-num">
                  {t('Rows')}
                </th>
                <th scope="col">{t('First rows')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.skipped.map((s) => (
                <tr key={`${s.datasetId}:${s.reason}`} data-reason={s.reason}>
                  <th scope="row">{names.dataset(s.datasetId)}</th>
                  <td>{t(SKIP_TEXT[s.reason])}</td>
                  <td className="tw-num">{formatCount(s.rows)}</td>
                  <td>
                    <RowLinks
                      datasetId={s.datasetId}
                      rowIds={s.rowIds}
                      rows={s.rows}
                      column={skipColumn(names.role(s.datasetId), s.reason)}
                      names={names}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Part>
      )}
    </>
  );
}

/** The site's investigation, if one is recorded, and the button that records or changes it. */
function SiteInvestigation(p: { site: string }): React.JSX.Element {
  const t = useT();
  const investigation = useWorkbench((s) => s.project?.methane.investigations.find((i) => i.site === p.site) ?? null);
  const canChange = useWorkbench((s) => s.project !== null && !s.project.readOnly && roleOf(s) === 'Analyst');
  return (
    <div data-testid={TID.reconcileSiteInvestigation}>
      <h4>{t('Investigation')}</h4>
      {investigation === null ? (
        <p className="tw-muted">{t('No investigation of the site is recorded.')}</p>
      ) : (
        <dl className="tw-kv">
          <dt>{t('Cause')}</dt>
          <dd>{t(CAUSE_TEXT[investigation.cause])}</dd>
          <dt>{t('What was found')}</dt>
          <dd className="tw-reconcile-finding">{investigation.explanation}</dd>
          <dt>{t('Adjustment')}</dt>
          <dd>{adjustmentText(investigation, t)}</dd>
        </dl>
      )}
      {canChange && (
        <button type="button" onClick={() => openDialog({ kind: 'investigation', site: p.site })}>
          {investigation === null ? t('Record an investigation…') : t('Change the investigation…')}
        </button>
      )}
    </div>
  );
}

export function SiteRows(p: {
  engine: EngineClient;
  site: string;
  /** The pick that showed the site: the rows take the focus once for each pick. */
  nonce: number;
  /** Whether the project changed after the reconciliation shown. */
  stale: boolean;
  onClose: () => void;
}): React.JSX.Element {
  const t = useT();
  const project = useProject();
  const { engine, site } = p;
  const query = useEngineQuery<ReconciliationSiteRows>(
    engine,
    project === null ? null : `reconcile-site:${project.id}:${site}`,
    () => engine.getReconciliationSite(site),
  );
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (p.nonce <= focused) return;
    focused = p.nonce;
    heading.current?.scrollIntoView({ block: 'nearest' });
    heading.current?.focus({ preventScroll: true });
  }, [p.nonce]);
  return (
    <section
      className="tw-reconcile-site"
      aria-label={t('Rows of {site}', { site })}
      data-testid={TID.reconcileSite}
      data-site={site}
    >
      <div className="tw-reconcile-site-head">
        <h3 ref={heading} tabIndex={-1} className="tw-prop-subtitle">
          {t('Rows of {site}', { site })}
        </h3>
        <button type="button" data-testid={TID.reconcileSiteClose} onClick={p.onClose}>
          {t('Close')}
        </button>
      </div>
      <p className="tw-hint">
        {p.stale
          ? t('The project has changed since this reconciliation: these are the site’s rows as they are now.')
          : t(
              'The rows the reconciliation read for the site, by its rules. A row number opens the row in its dataset.',
            )}
      </p>
      <SiteInvestigation site={site} />
      <ErrorNote error={query.error} />
      {query.data !== null ? (
        <Body rows={query.data} names={namesOf(project)} />
      ) : (
        query.loading && <p className="tw-muted">{t('Reading the site’s rows…')}</p>
      )}
    </section>
  );
}
