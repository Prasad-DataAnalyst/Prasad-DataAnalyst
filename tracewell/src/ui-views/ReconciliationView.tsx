/**
 * Methane › Reconcile (R1, FR-MET-04 to FR-MET-07, FR-MET-13, SAD decision D-36): the project's
 * inventory beside its site-level measurements, site by site, each result a value with its 95%
 * range; the measured value under other assumptions; and what was made of each dataset's rows. The
 * engine reads the rows and works it all out as a job, so the view only starts it and shows its
 * result, which it keeps while the session lasts. Reconciling records nothing, so every role may.
 */
import type { EngineClient } from '@tw/engine-api';
import type {
  Agreement,
  Estimate,
  JobProgress,
  Reconciliation,
  ReconciliationDataset,
  ReconciliationSite,
  RowNote,
  SiteStatus,
  SkipReason,
} from '@tw/model';
import {
  currentLocale,
  engineText,
  formatCount,
  msg,
  useJob,
  useT,
  useWorkbench,
  type CentreViewProps,
  type Translate,
} from '@tw/ui-shell';
import { ErrorNote } from './common';
import { attempt, useProject } from './hooks';
import { ROLE_KIND_TEXT } from './MethaneDialogs';
import { openDialog, useViews, views } from './store';
import { TID } from './testids';

const STATUS_TEXT: Readonly<Record<SiteStatus, string>> = {
  compared: msg('Compared'),
  'not-measured': msg('Not measured'),
  'not-in-inventory': msg('Not in the inventory'),
  'screening-only': msg('Screening only'),
};

const AGREEMENT_TEXT: Readonly<Record<Agreement, string>> = {
  agree: msg('Agree within the range'),
  higher: msg('Measured higher'),
  lower: msg('Measured lower'),
};

const USE_TEXT: Readonly<Record<ReconciliationDataset['use'], string>> = {
  inventory: msg('Inventory'),
  measurements: msg('Site-level measurements'),
  screening: msg('Screening, not site-level'),
  operations: msg('Operating hours'),
  unused: msg('Not used'),
};

const SKIP_TEXT: Readonly<Record<SkipReason, string>> = {
  'no-site': msg('no site'),
  'no-time': msg('no time'),
  'outside-period': msg('outside the period'),
  'no-rate': msg('no rate'),
  'rate-out-of-range': msg('a rate below zero or above 1,000,000,000 kg/h'),
  'no-threshold': msg('a non-detect by a technology with no detection threshold'),
  'no-hours': msg('no operating hours'),
  'hours-out-of-range': msg('operating hours below zero or above the period’s'),
};

const NOTE_TEXT: Readonly<Record<RowNote, string>> = {
  'default-uncertainty': msg('no uncertainty stated, so the settings’ one'),
  'invalid-uncertainty': msg('an uncertainty that is not 0 to 1000%, so the default'),
  'no-uncertainty': msg('no uncertainty, stated or the technology’s, so no spread'),
};

/** A rate or a ratio to three significant digits, as the locale writes it. */
function figure(n: number): string {
  return new Intl.NumberFormat(currentLocale().formats, { maximumSignificantDigits: 3 }).format(n);
}

/** Hours to the tenth, as the locale writes them: a site's hours are read as recorded. */
function hoursFigure(n: number): string {
  return new Intl.NumberFormat(currentLocale().formats, { maximumFractionDigits: 1 }).format(n);
}

/** Starts a reconciliation and keeps its job for the view, which shows it once it is done. */
export async function startReconcile(engine: EngineClient, t: Translate): Promise<void> {
  const project = useWorkbench.getState().project;
  if (project === null) return;
  const handle = await attempt(() => engine.reconcile());
  if (handle === null) return;
  useWorkbench.getState().trackJob(handle, t('Reconcile'));
  views.set({ reconcile: { handle, projectId: project.id, seq: project.auditHead.seq } });
}

function progressText(p: JobProgress | null, t: Translate): string {
  if (p === null || p.total === undefined) return t('Reading the datasets…');
  return t('Reconciling site {done} of {total}…', {
    done: formatCount(p.done + 1 > p.total ? p.total : p.done + 1),
    total: formatCount(p.total),
  });
}

export function ReconciliationView(p: CentreViewProps): React.JSX.Element {
  const t = useT();
  const { engine } = p;
  const project = useProject();
  const settings = project?.methane.reconciliation ?? null;
  const kept = useViews((s) => s.reconcile);
  const mine = kept !== null && project !== null && kept.projectId === project.id ? kept : null;
  const job = useJob<Reconciliation>(mine?.handle ?? null);
  const running = job.state === 'running';
  const stale = mine !== null && job.result !== null && project !== null && project.auditHead.seq !== mine.seq;

  return (
    <div className="tw-view tw-reconcile-view" data-testid={TID.reconcileView}>
      <div className="tw-view-toolbar">
        <strong className="tw-view-title">{t('Reconciliation')}</strong>
        <span className="tw-view-meta">
          {settings === null
            ? t('the inventory beside the measurements, site by site; nothing is recorded')
            : t('{from} to {to}, {draws} draws, seed {seed}; nothing is recorded', {
                from: settings.from,
                to: settings.to,
                draws: formatCount(settings.iterations),
                seed: settings.seed,
              })}
        </span>
        <span className="tw-toolbar-spacer" />
        <button
          type="button"
          data-testid={TID.reconcileSettings}
          onClick={() => openDialog({ kind: 'reconciliation' })}
        >
          {t('Settings…')}
        </button>
        {running ? (
          <button type="button" onClick={job.cancel}>
            {t('Cancel')}
          </button>
        ) : null}
        <button
          type="button"
          className="tw-primary"
          data-testid={TID.reconcileRun}
          disabled={settings === null || running}
          onClick={() => void startReconcile(engine, t)}
        >
          {running ? t('Reconciling…') : t('Reconcile')}
        </button>
      </div>
      {settings === null && (
        <p className="tw-empty">
          {t('Set the period, the inventory’s default uncertainty and the draws first, with Settings… above.')}
        </p>
      )}
      {running && (
        <p className="tw-muted" role="status" data-testid={TID.reconcileProgress}>
          {progressText(job.progress, t)}
        </p>
      )}
      <ErrorNote error={job.error?.code === 'CANCELLED' ? null : job.error} />
      {stale && (
        <p className="tw-hint" role="note" data-testid={TID.reconcileStale}>
          {t('The project has changed since this reconciliation. Reconcile again to include the change.')}
        </p>
      )}
      {job.result !== null && <Result r={job.result} />}
    </div>
  );
}

/**
 * A table that scrolls sideways when the view is narrow, its figures kept whole; it takes the
 * focus so that the keyboard can scroll it (WCAG 2.1.1), as the import preview's does.
 */
function Scroller(p: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="tw-table-scroll" role="region" aria-label={p.label} tabIndex={0}>
      {p.children}
    </div>
  );
}

function EstimateCell(p: { e: Estimate | null; ratio?: boolean }): React.JSX.Element {
  const t = useT();
  if (p.e === null) return <td className="tw-num tw-muted">—</td>;
  return (
    <td className="tw-num">
      {figure(p.e.value)}
      <span className="tw-reconcile-range">
        {t('{low} to {high}', { low: figure(p.e.low), high: figure(p.e.high) })}
      </span>
    </td>
  );
}

function estimateText(e: Estimate, t: Translate): string {
  return t('{value} kg/h ({low} to {high})', { value: figure(e.value), low: figure(e.low), high: figure(e.high) });
}

function Result(p: { r: Reconciliation }): React.JSX.Element {
  const t = useT();
  const { r } = p;
  const totals = r.totals;
  const compared = r.sites.filter((s) => s.status === 'compared');
  return (
    <>
      <section aria-label={t('Totals')} data-testid={TID.reconcileSummary}>
        <h3 className="tw-prop-subtitle">{t('Totals')}</h3>
        {totals === null ? (
          <p className="tw-muted">
            {t('No site has both an inventory and site-level measurements, so none is compared.')}
          </p>
        ) : (
          <>
            <p>
              {t(
                '{sites, plural, one {# site compared} other {# sites compared}}: inventory {inventory}, measured {measured}, gap {gap}.',
                {
                  sites: totals.sites,
                  inventory: estimateText(totals.inventory, t),
                  measured: estimateText(totals.measured, t),
                  gap: estimateText(totals.gap, t),
                },
              )}{' '}
              <strong data-agreement={totals.agreement}>{t(AGREEMENT_TEXT[totals.agreement])}</strong>
            </p>
            <p className="tw-hint">
              {t(
                'Each range holds 95% of {draws} draws. A gap agrees when its range includes zero. Non-detects count as half their technology’s detection threshold, never zero.',
                { draws: formatCount(r.settings.iterations) },
              )}
            </p>
          </>
        )}
      </section>
      <Sites sites={r.sites} />
      {compared.length > 0 && totals !== null && <Sensitivity sites={compared} totals={totals} />}
      <Datasets datasets={r.datasets} />
    </>
  );
}

function Sites(p: { sites: readonly ReconciliationSite[] }): React.JSX.Element {
  const t = useT();
  return (
    <section aria-label={t('Sites')}>
      <h3 className="tw-prop-subtitle">{t('Sites')}</h3>
      {p.sites.length === 0 ? (
        <p className="tw-muted">{t('The datasets with a methane role give no site rows to reconcile.')}</p>
      ) : (
        <Scroller label={t('Table of the sites')}>
          <table className="tw-table" data-testid={TID.reconcileSites} aria-label={t('Sites')}>
            <thead>
              <tr>
                <th scope="col">{t('Site')}</th>
                <th scope="col">{t('Status')}</th>
                <th scope="col" className="tw-num">
                  {t('Inventory, kg/h')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Measured, kg/h')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Gap, kg/h')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Measured ÷ inventory')}
                </th>
                <th scope="col">{t('Agreement')}</th>
                <th scope="col" className="tw-num">
                  {t('Visits')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Measurements')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Operating')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Screening detections')}
                </th>
              </tr>
            </thead>
            <tbody>
              {p.sites.map((s) => (
                <tr key={s.site} data-site={s.site} data-status={s.status}>
                  <th scope="row">{s.site}</th>
                  <td>{t(STATUS_TEXT[s.status])}</td>
                  <EstimateCell e={s.inventory} />
                  <EstimateCell e={s.measured} />
                  <EstimateCell e={s.gap} />
                  <EstimateCell e={s.ratio} />
                  <td data-agreement={s.agreement ?? ''}>
                    {s.agreement === null ? '' : t(AGREEMENT_TEXT[s.agreement])}
                  </td>
                  <td className="tw-num">{formatCount(s.visits)}</td>
                  <td className="tw-num">
                    {s.nonDetects > 0
                      ? t('{count} ({nonDetects, plural, one {# non-detect} other {# non-detects}})', {
                          count: formatCount(s.measurements),
                          nonDetects: s.nonDetects,
                        })
                      : formatCount(s.measurements)}
                  </td>
                  <td className="tw-num">
                    {s.operatingHours === null
                      ? ''
                      : t('{hours} h ({share}%)', {
                          hours: hoursFigure(s.operatingHours),
                          share: figure(s.operatingFraction * 100),
                        })}
                  </td>
                  <td className="tw-num">{s.screening > 0 ? formatCount(s.screening) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroller>
      )}
    </section>
  );
}

function Sensitivity(p: {
  sites: readonly ReconciliationSite[];
  totals: NonNullable<Reconciliation['totals']>;
}): React.JSX.Element {
  const t = useT();
  const rows: { name: string; measured: number; s: NonNullable<ReconciliationSite['sensitivity']> }[] = [];
  for (const s of p.sites) {
    if (s.sensitivity !== null && s.measured !== null)
      rows.push({ name: s.site, measured: s.measured.value, s: s.sensitivity });
  }
  return (
    <section aria-label={t('Sensitivity of the measured rate')}>
      <h3 className="tw-prop-subtitle">{t('Sensitivity of the measured rate, kg/h')}</h3>
      <Scroller label={t('Table of the sensitivity of the measured rate')}>
        <table
          className="tw-table"
          data-testid={TID.reconcileSensitivity}
          aria-label={t('Sensitivity of the measured rate')}
        >
          <thead>
            <tr>
              <th scope="col">{t('Site')}</th>
              <th scope="col" className="tw-num">
                {t('As reconciled')}
              </th>
              <th scope="col" className="tw-num">
                {t('Non-detects at zero')}
              </th>
              <th scope="col" className="tw-num">
                {t('Non-detects at the threshold')}
              </th>
              <th scope="col" className="tw-num">
                {t('Operating all the period')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((x) => (
              <tr key={x.name} data-site={x.name}>
                <th scope="row">{x.name}</th>
                <td className="tw-num">{figure(x.measured)}</td>
                <td className="tw-num">{figure(x.s.nonDetectsAtZero)}</td>
                <td className="tw-num">{figure(x.s.nonDetectsAtThreshold)}</td>
                <td className="tw-num">{x.s.operatingAllPeriod === null ? '' : figure(x.s.operatingAllPeriod)}</td>
              </tr>
            ))}
            <tr className="tw-reconcile-total">
              <th scope="row">{t('Total of the compared sites')}</th>
              <td className="tw-num">{figure(p.totals.measured.value)}</td>
              <td className="tw-num">{figure(p.totals.sensitivity.nonDetectsAtZero)}</td>
              <td className="tw-num">{figure(p.totals.sensitivity.nonDetectsAtThreshold)}</td>
              <td className="tw-num">
                {p.totals.sensitivity.operatingAllPeriod === null
                  ? ''
                  : figure(p.totals.sensitivity.operatingAllPeriod)}
              </td>
            </tr>
          </tbody>
        </table>
      </Scroller>
    </section>
  );
}

function Datasets(p: { datasets: readonly ReconciliationDataset[] }): React.JSX.Element {
  const t = useT();
  return (
    <section aria-label={t('Datasets read')}>
      <h3 className="tw-prop-subtitle">{t('Datasets read')}</h3>
      {p.datasets.length === 0 ? (
        <p className="tw-muted">
          {t(
            'No dataset has an inventory, measurements or operating data role. Give one a role with Methane › Dataset role….',
          )}
        </p>
      ) : (
        <Scroller label={t('Table of the datasets read')}>
          <table className="tw-table" data-testid={TID.reconcileDatasets} aria-label={t('Datasets read')}>
            <thead>
              <tr>
                <th scope="col">{t('Dataset')}</th>
                <th scope="col">{t('Methane role')}</th>
                <th scope="col">{t('Used as')}</th>
                <th scope="col" className="tw-num">
                  {t('Rows')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Counted')}
                </th>
                <th scope="col">{t('Left out')}</th>
                <th scope="col">{t('Assumed')}</th>
              </tr>
            </thead>
            <tbody>
              {p.datasets.map((d) => (
                <tr key={d.datasetId} data-dataset={d.datasetId} data-use={d.use}>
                  <th scope="row">{d.name}</th>
                  <td>{t(ROLE_KIND_TEXT[d.kind])}</td>
                  <td>{t(USE_TEXT[d.use])}</td>
                  <td className="tw-num">{formatCount(d.rows)}</td>
                  <td className="tw-num">{formatCount(d.counted)}</td>
                  <td>
                    {d.problem !== null
                      ? engineText(d.problem, d.problemText, t)
                      : d.skipped
                          .map((s) =>
                            t('{why}: {count, plural, one {# row} other {# rows}}', {
                              why: t(SKIP_TEXT[s.reason]),
                              count: s.rows,
                            }),
                          )
                          .join('; ')}
                  </td>
                  <td>
                    {d.notes
                      .map((n) =>
                        t('{why}: {count, plural, one {# row} other {# rows}}', {
                          why: t(NOTE_TEXT[n.note]),
                          count: n.rows,
                        }),
                      )
                      .join('; ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroller>
      )}
    </section>
  );
}
