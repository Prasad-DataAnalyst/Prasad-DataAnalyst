/**
 * Methane › Reconcile (R1, FR-MET-04 to FR-MET-08, FR-MET-13, SAD decision D-36): the project's
 * inventory beside its site-level measurements, site by site, each result a value with its 95%
 * range; the measured value under other assumptions; and what was made of each dataset's rows. The
 * engine reads the rows and works it all out as a job, so the view only starts it and shows its
 * result, which it keeps while the session lasts. Reconciling records nothing, so every role may.
 * A site picked in the sites' table or the gap chart shows the rows behind it (ReconciliationSite).
 * The sites that call for an investigation are listed with what each investigation found and the
 * site's gap after the adjustment it makes (FR-MET-09, decision D-37), which an Analyst records.
 * The coverage rules of the rule-packs, the built-in OGMP 2.0 pack's first, say where the sites fall
 * short of what they expect (FR-MET-11, decision D-39). An Analyst exports the reconciliation report,
 * which the engine works out again and verifies before it offers the package (FR-MET-12, D-40).
 */
import type { EngineClient } from '@tw/engine-api';
import type {
  Estimate,
  Investigation,
  JobProgress,
  Reconciliation,
  ReconciliationAttribution,
  ReconciliationCoverage,
  ReconciliationDataset,
  ReconciliationSite,
  SiteStatus,
} from '@tw/model';
import {
  engineText,
  formatCount,
  msg,
  roleOf,
  useJob,
  useT,
  useWorkbench,
  type CentreViewProps,
  type Translate,
} from '@tw/ui-shell';
import { ErrorNote, SeverityBadge } from './common';
import { attempt, useProject } from './hooks';
import { investigationLines } from './investigations';
import { ROLE_KIND_TEXT } from './MethaneDialogs';
import { MethaneExportStatus, startMethaneExport, useMethaneExportRunning } from './MethaneExport';
import { GapChart } from './ReconciliationChart';
import { SiteRows, pickSite } from './ReconciliationSite';
import {
  AGREEMENT_TEXT,
  CAUSE_TEXT,
  NOTE_TEXT,
  SKIP_TEXT,
  TRIGGER_TEXT,
  adjustmentText,
  estimateText,
  figure,
  hoursFigure,
  tenthFigure,
} from './reconcile-format';
import { openDialog, useViews, views } from './store';
import { TID } from './testids';

const STATUS_TEXT: Readonly<Record<SiteStatus, string>> = {
  compared: msg('Compared'),
  'not-measured': msg('Not measured'),
  'not-in-inventory': msg('Not in the inventory'),
  'screening-only': msg('Screening only'),
};

const USE_TEXT: Readonly<Record<ReconciliationDataset['use'], string>> = {
  inventory: msg('Inventory'),
  measurements: msg('Site-level measurements'),
  screening: msg('Screening, not site-level'),
  operations: msg('Operating hours'),
  unused: msg('Not used'),
};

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
  const canChange = useWorkbench((s) => s.project !== null && !s.project.readOnly && roleOf(s) === 'Analyst');
  const keptExport = useViews((s) => s.methaneExport);
  const mineExport = keptExport !== null && project !== null && keptExport.projectId === project.id ? keptExport : null;
  const exporting = useMethaneExportRunning(mineExport?.handle ?? null);
  const exportingOutput = exporting ? (mineExport?.output ?? null) : null;
  const keptSite = useViews((s) => s.reconcileSite);
  const picked = keptSite !== null && project !== null && keptSite.projectId === project.id ? keptSite : null;
  const pick = (site: string) => {
    if (project !== null) pickSite(project.id, site);
  };
  const close = () => {
    const site = picked?.site;
    views.set({ reconcileSite: null });
    if (site === undefined) return;
    // The focus goes back to the site's name in the table, which showed its rows.
    document
      .querySelector<HTMLButtonElement>(
        `[data-testid="${TID.reconcileSites}"] tr[data-site="${CSS.escape(site)}"] button`,
      )
      ?.focus();
  };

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
        <button
          type="button"
          data-testid={TID.reconcileExport}
          disabled={settings === null || !canChange || exporting}
          onClick={() => void startMethaneExport(engine, t, 'reconciliation-report')}
        >
          {exportingOutput === 'reconciliation-report' ? t('Exporting…') : t('Export report')}
        </button>
        <button
          type="button"
          data-testid={TID.reconcileExportWorkbook}
          disabled={settings === null || !canChange || exporting}
          onClick={() => void startMethaneExport(engine, t, 'ogmp-workbook')}
        >
          {exportingOutput === 'ogmp-workbook' ? t('Exporting…') : t('Export workbook')}
        </button>
        <button
          type="button"
          data-testid={TID.reconcileExportVerifier}
          disabled={settings === null || !canChange || exporting}
          onClick={() => void startMethaneExport(engine, t, 'verifier-package')}
        >
          {exportingOutput === 'verifier-package' ? t('Exporting…') : t('Export verifier package')}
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
      {mineExport !== null && <MethaneExportStatus handle={mineExport.handle} output={mineExport.output} />}
      {job.result !== null && (
        <Result
          r={job.result}
          investigations={project?.methane.investigations ?? []}
          canChange={canChange}
          picked={picked?.site ?? null}
          onPick={pick}
          details={
            picked === null ? null : (
              <SiteRows engine={engine} site={picked.site} nonce={picked.nonce} stale={stale} onClose={close} />
            )
          }
        />
      )}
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

function Result(p: {
  r: Reconciliation;
  /** The project's investigations as they are now. */
  investigations: readonly Investigation[];
  /** Whether the profile working may record investigations. */
  canChange: boolean;
  /** The site whose rows are shown, if any, and how to show another's. */
  picked: string | null;
  onPick: (site: string) => void;
  details: React.ReactNode;
}): React.JSX.Element {
  const t = useT();
  const { r } = p;
  const totals = r.totals;
  const adjusted = r.adjustedTotals;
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
        {adjusted !== null && (
          <p data-testid={TID.reconcileAdjusted}>
            {t(
              'After the investigations’ adjustments, {sites, plural, one {# site compared} other {# sites compared}}: inventory {inventory}, measured {measured}, gap {gap}.',
              {
                sites: adjusted.sites,
                inventory: estimateText(adjusted.inventory, t),
                measured: estimateText(adjusted.measured, t),
                gap: estimateText(adjusted.gap, t),
              },
            )}{' '}
            <strong data-agreement={adjusted.agreement}>{t(AGREEMENT_TEXT[adjusted.agreement])}</strong>
          </p>
        )}
      </section>
      {compared.length > 0 && <GapChart sites={r.sites} picked={p.picked} onPick={p.onPick} />}
      <Sites sites={r.sites} picked={p.picked} onPick={p.onPick} />
      {p.details}
      <Investigations r={r} investigations={p.investigations} canChange={p.canChange} />
      <Coverage coverage={r.coverage} onPick={p.onPick} />
      {compared.length > 0 && totals !== null && <Sensitivity sites={compared} totals={totals} />}
      <Datasets datasets={r.datasets} attribution={r.attribution} />
    </>
  );
}

function Sites(p: {
  sites: readonly ReconciliationSite[];
  picked: string | null;
  onPick: (site: string) => void;
}): React.JSX.Element {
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
                  <th scope="row">
                    <button
                      type="button"
                      className="tw-link"
                      aria-label={t('Show the rows of {site}', { site: s.site })}
                      aria-current={p.picked === s.site ? 'true' : undefined}
                      onClick={() => p.onPick(s.site)}
                    >
                      {s.site}
                    </button>
                  </th>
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
                    {s.operatingHours !== null &&
                      t('{hours} h ({share}%)', {
                        hours: hoursFigure(s.operatingHours),
                        share: figure(s.operatingFraction * 100),
                      })}
                    {/* What its run signals do not say (decision D-50), which does not count as operating. */}
                    {s.unknownHours !== null && s.unknownHours > 0 && (
                      <div className="tw-muted">{t('{hours} h not known', { hours: hoursFigure(s.unknownHours) })}</div>
                    )}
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

/**
 * The sites that call for an investigation and why, those with one recorded, and the
 * investigations of sites this reconciliation does not list: what each found, its adjustment, and
 * the site's gap after it.
 */
function Investigations(p: {
  r: Reconciliation;
  investigations: readonly Investigation[];
  canChange: boolean;
}): React.JSX.Element {
  const t = useT();
  const { lines, called, explained } = investigationLines(p.r, p.investigations);
  return (
    <section aria-label={t('Investigations')}>
      <h3 className="tw-prop-subtitle">{t('Investigations')}</h3>
      <p data-testid={TID.reconcileInvestigationsSummary}>
        {t(
          '{count, plural, =0 {No site calls for an investigation.} one {# site calls for an investigation.} other {# sites call for an investigation.}}',
          { count: called },
        )}
        {called > 0 &&
          ` ${t('{count, plural, =0 {None is explained yet.} one {# is explained.} other {# are explained.}}', {
            count: explained,
          })}`}
      </p>
      <p className="tw-hint">
        {t(
          'A site calls for an investigation when the 95% range of its gap lies above or below zero, when it emits but is not in the inventory, or when screening detected it. The results after the adjustments add each investigation’s adjustment to its site’s inventory.',
        )}
      </p>
      {lines.length > 0 && (
        <Scroller label={t('Table of the investigations')}>
          <table className="tw-table" data-testid={TID.reconcileInvestigations} aria-label={t('Investigations')}>
            <thead>
              <tr>
                <th scope="col">{t('Site')}</th>
                <th scope="col">{t('Why')}</th>
                <th scope="col">{t('Cause')}</th>
                <th scope="col" className="tw-num">
                  {t('Gap, kg/h')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Adjustment')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Gap after adjustment, kg/h')}
                </th>
                <th scope="col">{t('Agreement after adjustment')}</th>
                <th scope="col">{t('What was found')}</th>
                {p.canChange && (
                  <th scope="col">
                    <span className="tw-visually-hidden">{t('Record or change')}</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => {
                const after = l.result?.adjusted ?? null;
                return (
                  <tr key={l.site} data-site={l.site} data-explained={l.investigation !== null}>
                    <th scope="row">{l.site}</th>
                    <td className="tw-reconcile-phrase">
                      {l.result === null ? (
                        <span className="tw-muted">{t('not in this reconciliation')}</span>
                      ) : (
                        l.triggers.map((x) => t(TRIGGER_TEXT[x])).join('; ')
                      )}
                    </td>
                    <td className="tw-reconcile-phrase">
                      {l.investigation === null ? (
                        <span className="tw-muted">{t('not investigated')}</span>
                      ) : (
                        t(CAUSE_TEXT[l.investigation.cause])
                      )}
                    </td>
                    <EstimateCell e={l.result?.gap ?? null} />
                    <td className="tw-num">{l.investigation === null ? '' : adjustmentText(l.investigation, t)}</td>
                    <EstimateCell e={after?.gap ?? null} />
                    <td className="tw-reconcile-phrase" data-agreement={after?.agreement ?? ''}>
                      {after?.agreement == null ? '' : t(AGREEMENT_TEXT[after.agreement])}
                    </td>
                    <td className="tw-reconcile-finding">{l.investigation?.explanation ?? ''}</td>
                    {p.canChange && (
                      <td>
                        <button
                          type="button"
                          data-testid={TID.reconcileInvestigate}
                          aria-label={
                            l.investigation === null
                              ? t('Record the investigation of {site}', { site: l.site })
                              : t('Change the investigation of {site}', { site: l.site })
                          }
                          onClick={() => openDialog({ kind: 'investigation', site: l.site })}
                        >
                          {l.investigation === null ? t('Record…') : t('Change…')}
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Scroller>
      )}
    </section>
  );
}

/**
 * The coverage rules the reconciliation checked over its sites (FR-MET-11, decision D-39): the
 * built-in OGMP 2.0 pack's, then those of the installed packs that hold any, each with its
 * severity, what it found or that it found nothing, why it asks, and where it comes from. A finding
 * about a site shows that site's rows, as its name in the sites' table does.
 */
function Coverage(p: { coverage: ReconciliationCoverage; onPick: (site: string) => void }): React.JSX.Element {
  const t = useT();
  const { packs, checks } = p.coverage;
  const short = checks.filter((c) => c.findingCount > 0).length;
  return (
    <section aria-label={t('Coverage')} data-testid={TID.reconcileCoverage}>
      <h3 className="tw-prop-subtitle">{t('Coverage')}</h3>
      <p data-testid={TID.reconcileCoverageSummary}>
        {t(
          '{count, plural, =0 {The sites meet every coverage rule.} one {# coverage rule finds the sites short of what it expects.} other {# coverage rules find the sites short of what they expect.}}',
          { count: short },
        )}
      </p>
      <p className="tw-hint">
        {t(
          'The coverage rules come from the rule-packs {packs}. They look at the sites as reconciled, before any investigation’s adjustment.',
          { packs: packs.map((x) => `${x.id} ${x.version}`).join(', ') },
        )}
      </p>
      <ul className="tw-coverage">
        {checks.map((c) => (
          <li key={`${c.packId} ${c.ruleId}`} data-rule={c.ruleId} data-findings={c.findingCount}>
            <div className="tw-coverage-head">
              <SeverityBadge severity={c.severity} />
              <strong>{engineText(c.title, c.titleText, t)}</strong>
              <span className="tw-mono tw-muted">{c.ruleId}</span>
            </div>
            {c.findingCount === 0 ? (
              <p className="tw-muted">{t('Nothing found.')}</p>
            ) : (
              <ul className="tw-coverage-findings">
                {c.findings.map((f, i) => {
                  const site = f.site;
                  return (
                    <li key={`${site ?? ''} ${i}`}>
                      {engineText(f.message, f.messageText, t)}
                      {site !== null && (
                        <>
                          {' '}
                          <button
                            type="button"
                            className="tw-link"
                            aria-label={t('Show the rows of {site}', { site })}
                            onClick={() => p.onPick(site)}
                          >
                            {t('Show the rows')}
                          </button>
                        </>
                      )}
                    </li>
                  );
                })}
                {c.findingCount > c.findings.length && (
                  <li className="tw-muted">
                    {t('{count, plural, one {# more is not listed.} other {# more are not listed.}}', {
                      count: c.findingCount - c.findings.length,
                    })}
                  </li>
                )}
              </ul>
            )}
            <p className="tw-muted">{engineText(c.explanation, c.explanationText, t)}</p>
            <p className="tw-muted">
              {t('{source} Rule {rule} {ruleVersion} of the pack {pack} {packVersion}.', {
                source: engineText(c.source, c.sourceText, t),
                rule: c.ruleId,
                ruleVersion: c.ruleVersion,
                pack: c.packId,
                packVersion: c.packVersion,
              })}
            </p>
          </li>
        ))}
      </ul>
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

function Datasets(p: {
  datasets: readonly ReconciliationDataset[];
  attribution: ReconciliationAttribution | null;
}): React.JSX.Element {
  const t = useT();
  const a = p.attribution;
  // Measurements left out for naming no site, which attribution settings would attribute.
  const unnamed =
    a === null && p.datasets.some((d) => d.kind === 'measurements' && d.skipped.some((s) => s.reason === 'no-site'));
  return (
    <section aria-label={t('Datasets read')}>
      <h3 className="tw-prop-subtitle">{t('Datasets read')}</h3>
      {a !== null && (
        <p className="tw-hint" data-testid={TID.reconcileAttribution}>
          {t(
            'Measurements that name no site are attributed by their positions and the wind, as Methane › Attribute attributes them: within {radius} m, {near} m whatever the wind, {tolerance}° either side of the wind. {places, plural, =0 {The locations datasets place no equipment.} one {The locations datasets place # site, asset or source.} other {The locations datasets place # sites, assets and sources.}}',
            {
              radius: tenthFigure(a.settings.radius),
              near: tenthFigure(a.settings.near),
              tolerance: tenthFigure(a.settings.windTolerance),
              places: a.places,
            },
          )}
        </p>
      )}
      {unnamed && (
        <p className="tw-hint" data-testid={TID.reconcileAttribution}>
          {t(
            'Measurements that name no site are left out. With Methane › Attribution settings…, they are attributed to a site by their positions and the wind.',
          )}
        </p>
      )}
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
