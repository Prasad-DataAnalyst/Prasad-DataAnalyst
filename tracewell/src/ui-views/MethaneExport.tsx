/**
 * The methane outputs' export in Methane › Reconcile (FR-MET-12, SAD decision D-40): the
 * reconciliation report, the OGMP 2.0 workbook or the verifier evidence package. The engine works
 * the reconciliation out again from the rows, writes the output, reads it back and packages it with
 * a README, the manifest, the audit log and checksums. The view starts the job, shows its progress and its read-back checks,
 * and offers the package only when every check passed. Only an Analyst exports; the export is
 * recorded in the project's log.
 */
import type { EngineClient } from '@tw/engine-api';
import type { JobHandle, MethaneExportResult, MethaneOutputId } from '@tw/model';
import { engineText, formatCount, msg, useJob, useT, useWorkbench, type Translate } from '@tw/ui-shell';
import { ErrorNote, Progress, downloadBytes, formatBytes } from './common';
import { ReadBackChecks } from './ExportCentreView';
import { attempt } from './hooks';
import { views } from './store';
import { TID } from './testids';

/** Each output's name, and its job's. */
const OUTPUTS: Record<MethaneOutputId, { title: string; job: string }> = {
  'reconciliation-report': { title: msg('Reconciliation report'), job: msg('Export the reconciliation report') },
  'ogmp-workbook': { title: msg('OGMP workbook'), job: msg('Export the OGMP workbook') },
  'verifier-package': { title: msg('Verifier package'), job: msg('Export the verifier package') },
};

/** Starts the export of a methane output and keeps its job for the view. */
export async function startMethaneExport(engine: EngineClient, t: Translate, output: MethaneOutputId): Promise<void> {
  const project = useWorkbench.getState().project;
  if (project === null) return;
  const handle = await attempt(() => engine.exportMethane({ output }));
  if (handle === null) return;
  useWorkbench.getState().trackJob(handle, t(OUTPUTS[output].job));
  views.set({ methaneExport: { handle, projectId: project.id, output } });
}

/** Whether the export job is running, for the button that starts one. */
export function useMethaneExportRunning(handle: JobHandle | null): boolean {
  return useJob<MethaneExportResult>(handle).state === 'running';
}

/** The latest export's progress, or what came of it. */
export function MethaneExportStatus(p: { handle: JobHandle; output: MethaneOutputId }): React.JSX.Element {
  const t = useT();
  const job = useJob<MethaneExportResult>(p.handle);
  const result = job.result;
  const title = t(OUTPUTS[p.output].title);
  return (
    <section
      className="tw-pad"
      aria-label={title}
      data-testid={TID.reconcileExportStatus}
      data-output={p.output}
      data-state={job.state === 'done' ? (result?.ok === true ? 'validated' : 'failed') : job.state}
    >
      <h3 className="tw-prop-subtitle">{title}</h3>
      {job.state === 'running' && (
        <>
          <Progress
            done={job.progress?.done ?? 0}
            {...(job.progress?.total === undefined ? {} : { total: job.progress.total })}
            label={
              job.progress?.phase === undefined
                ? t('Starting')
                : engineText(job.progress.phase, job.progress.phaseText, t)
            }
          />
          <button type="button" onClick={job.cancel}>
            {t('Cancel')}
          </button>
        </>
      )}
      {job.state === 'failed' && <ErrorNote error={job.error} />}
      {job.state === 'cancelled' && <p className="tw-muted">{t('Export cancelled; nothing was written.')}</p>}
      {result !== null && <Outcome result={result} />}
    </section>
  );
}

function Outcome(p: { result: MethaneExportResult }): React.JSX.Element {
  const t = useT();
  const r = p.result;
  const m = r.manifest;
  const w = m.openWarnings;
  return (
    <div className="tw-outcome">
      <div className={`tw-outcome-head ${r.ok ? 'tw-ok' : 'tw-fail'}`} role="status">
        {r.ok ? t('✓ Validated') : t('✗ Validation failed (TW-EXP-001): no package is offered')}
      </div>
      <ReadBackChecks checks={r.validation.checks} />
      {r.ok && (
        <>
          <dl className="tw-kv">
            <dt>{t('Package')}</dt>
            <dd className="tw-mono">{r.packageName}</dd>
            <dt>{t('Size')}</dt>
            <dd>{formatBytes(r.size)}</dd>
            <dt>{t('SHA-256')}</dt>
            <dd className="tw-mono tw-break">{r.packageSha256}</dd>
            <dt>{t('Reconciliation SHA-256')}</dt>
            <dd className="tw-mono tw-break">{m.reconciliation.sha256}</dd>
            <dt>{t('Sites')}</dt>
            <dd>
              {t('{sites} ({compared} compared)', {
                sites: formatCount(m.reconciliation.sites),
                compared: formatCount(m.reconciliation.compared),
              })}
            </dd>
            <dt>{t('Open warnings')}</dt>
            <dd>
              {t(
                '{findings, plural, one {# coverage finding} other {# coverage findings}}, {datasets, plural, one {# dataset not used} other {# datasets not used}}, {sites, plural, one {# site to investigate} other {# sites to investigate}}',
                { findings: w.findings, datasets: w.datasets, sites: w.sites },
              )}
            </dd>
          </dl>
          {r.bytes === undefined && r.path !== undefined ? (
            <p className="tw-muted" data-testid={TID.reconcileExportSave}>
              {t('Saved to')} <span className="tw-mono tw-break">{r.path}</span>
            </p>
          ) : (
            <button
              type="button"
              className="tw-primary"
              data-testid={TID.reconcileExportSave}
              disabled={r.bytes === undefined}
              onClick={() => r.bytes !== undefined && downloadBytes(r.bytes, r.packageName, 'application/zip')}
            >
              {t('Save package')}
            </button>
          )}
        </>
      )}
    </div>
  );
}
