/**
 * The export centre (SAD section 10): one card per destination. Every package is written, read
 * back independently and checked before it is offered; the checklist shows each read-back check,
 * and a package that fails any check is never offered for saving.
 */
import { useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import type {
  DatasetId,
  ExportProfileId,
  ExportProfileStatus,
  ExportRequest,
  ExportResult,
  ValidationCheck,
} from '@tw/model';
import {
  engineText,
  formatCount,
  msg,
  useJob,
  useT,
  useWorkbench,
  type CentreViewProps,
  type Translate,
} from '@tw/ui-shell';
import { ErrorNote, Progress, downloadBytes, formatBytes } from './common';
import { attempt, datasetFor, useEngineQuery, useProject } from './hooks';
import { openReport } from './report-job';
import { openStatements } from './statement-job';
import { exportKey, useViews, views } from './store';
import { TID } from './testids';

const CHECK_LABELS: Record<string, string> = {
  'RB-OPEN': msg('The file opens'),
  'RB-ROWS': msg('Row count matches'),
  'RB-HEADER': msg('Headers and units match'),
  'RB-VALUES': msg('Every value matches its column digest'),
  'RB-CSV-ENCODING': msg('UTF-8, with a byte-order mark only for Power BI and Tableau, same field count on every row'),
  'RB-XLSX-TYPES': msg('Cell types are right (numbers, dates, text)'),
  'RB-XLSX-STRUCTURE': msg('Workbook structure (sheets, frozen header, filter)'),
  'RB-XLSX-VALUES': msg('Every cell reads back as written'),
  'RB-REPORT-TOTALS': msg('The totals add up from the sheets'),
  'RB-GEOJSON-STRUCTURE': msg('Valid GeoJSON in WGS84'),
  'RB-PARQUET-TYPES': msg('Parquet column types are right (numbers, dates, timestamps)'),
  'RB-PDF-STRUCTURE': msg('A4 pages in the standard fonts, with the document properties'),
  'RB-PDF-TEXT': msg('Every line reads back as laid out'),
  'RB-PDF-CONTENT': msg('The document names every checksum'),
  'RB-JSON-CONTENT': msg('The JSON reads back as written, with its checksum'),
  'RB-BI-FIELDS': msg("The field list gives every column's name, unit and type in each tool"),
  'RB-BI-SCRIPT': msg("The Power Query script loads data.csv with every column's type"),
  'RB-PKG-CHECKSUMS': msg('Package checksums verify'),
  'RB-PKG-CONTENTS': msg('Package contents complete'),
};

/** Starts an export and keeps its job for the Export centre and for the view that asked for it. */
export async function startExport(engine: EngineClient, request: ExportRequest, title: string): Promise<void> {
  const { project, trackJob } = useWorkbench.getState();
  const job = await attempt(() => engine.exportData(request));
  if (job === null) return;
  trackJob(job, title);
  const key = exportKey(project?.id, request.datasetId, request.profile);
  views.set((s) => ({ exports: { ...s.exports, [key]: job } }));
}

/** A read-back check's name, or its ID for a check this view does not name. */
function checkLabel(id: string, t: Translate): string {
  const label = CHECK_LABELS[id];
  return label === undefined ? id : t(label);
}

export function ExportCentreView(p: CentreViewProps): React.JSX.Element {
  const t = useT();
  const project = useProject();
  const datasetId = datasetFor(p.tab, project);
  if (datasetId === null) return <div className="tw-empty">{t('Import a file before exporting.')}</div>;
  return <Centre engine={p.engine} datasetId={datasetId} />;
}

function Centre(p: { engine: EngineClient; datasetId: DatasetId }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const project = useProject();
  const summary = project?.datasets.find((d) => d.id === datasetId);
  const profiles = useEngineQuery(engine, `profiles:${datasetId}`, () => engine.listExportProfiles(datasetId), [
    'datasets',
    'schema',
    'steps',
  ]);
  const [baseName, setBaseName] = useState('');
  return (
    <div className="tw-view tw-export-centre" data-testid={TID.exportCentre}>
      <div className="tw-view-toolbar">
        <strong className="tw-view-title">{t('Export {dataset}', { dataset: summary?.name ?? datasetId })}</strong>
        <span className="tw-view-meta">
          {t(
            '{rows, plural, one {# output row} other {# output rows}} · {steps, plural, one {# step} other {# steps}}',
            {
              rows: summary?.outputRowCount ?? 0,
              steps: summary?.steps.length ?? 0,
            },
          )}
        </span>
        <span className="tw-toolbar-spacer" />
        <label className="tw-inline-field">
          {t('File name')}
          <input
            placeholder={summary?.name ?? 'export'}
            value={baseName}
            aria-label={t('Export file name')}
            onChange={(e) => setBaseName(e.target.value)}
          />
        </label>
      </div>
      <p className="tw-hint tw-pad">
        {t(
          'Each package holds the data file, a README, the manifest, the audit log, the open issues and checksums. It is read back and verified before it is offered.',
        )}
      </p>
      <ErrorNote error={profiles.error} />
      <div className="tw-cards">
        {(profiles.data ?? []).map((s) => (
          <ExportCard key={s.profile.id} engine={engine} datasetId={datasetId} status={s} baseName={baseName} />
        ))}
      </div>
    </div>
  );
}

function ExportCard(p: {
  engine: EngineClient;
  datasetId: DatasetId;
  status: ExportProfileStatus;
  baseName: string;
}): React.JSX.Element {
  const t = useT();
  const { engine, datasetId, status } = p;
  const profile = status.profile;
  const key = exportKey(useProject()?.id, datasetId, profile.id);
  const handle = useViews((s) => s.exports[key] ?? null);
  const job = useJob<ExportResult>(handle);
  const readOnly = useWorkbench((s) => s.project?.readOnly === true);
  const [neutralize, setNeutralize] = useState(false);

  const start = () => {
    const request: ExportRequest = {
      datasetId,
      profile: profile.id,
      ...(p.baseName.trim() === '' ? {} : { baseName: p.baseName.trim() }),
      ...(profile.id === 'csv' && neutralize ? { neutralizeFormulas: true } : {}),
    };
    return startExport(engine, request, t('Export {profile}', { profile: profile.label }));
  };

  return (
    <article
      className={`tw-card${status.available ? '' : ' tw-card-disabled'}`}
      data-testid={TID.exportCard(profile.id)}
      aria-labelledby={`card-${profile.id}`}
    >
      <header className="tw-card-head">
        <span className="tw-card-ext" aria-hidden="true">
          {profile.dataExtension}
        </span>
        <div>
          <h3 id={`card-${profile.id}`} className="tw-card-title">
            {profile.label}
          </h3>
          <div className="tw-muted">{profile.destinations.join(' · ')}</div>
        </div>
      </header>
      <p className="tw-card-text">{profile.description}</p>
      {!status.available && (
        <div className="tw-error-note" role="note">
          <strong>{engineText(status.reason ?? '', status.reasonText, t)}</strong>
          {status.fix !== undefined && <div>{engineText(status.fix, status.fixText, t)}</div>}
        </div>
      )}
      {status.substitutions.map((s, i) => (
        <div key={i} className="tw-warning-note" role="note">
          <strong>{s.ruleId}:</strong> {s.what} — {s.why} {s.instead}
        </div>
      ))}
      {profile.id === 'csv' && (
        <label className="tw-card-option">
          <input
            type="checkbox"
            checked={neutralize}
            data-testid={TID.neutralizeFormulas}
            onChange={(e) => setNeutralize(e.target.checked)}
          />
          {t('Protect against spreadsheet formulas: text starting with = + - @ gets a leading apostrophe')}
        </label>
      )}
      <div className="tw-card-actions">
        {profile.id === 'production-report' ? (
          // It has a day or month, series and values to choose first, and is exported where it is shown.
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.exportButton(profile.id)}
            onClick={() => void openReport(engine, datasetId, t)}
          >
            {t('Open the report')}
          </button>
        ) : profile.id === 'emissions-statement' ? (
          // It asks who states the emissions and for which cargoes, and is exported where they are shown.
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.exportButton(profile.id)}
            onClick={() => openStatements(datasetId, t)}
          >
            {t('Open the statements')}
          </button>
        ) : (
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.exportButton(profile.id)}
            disabled={!status.available || readOnly || job.state === 'running'}
            onClick={() => void start()}
          >
            {job.state === 'running' ? t('Exporting…') : t('Export {profile}', { profile: profile.label })}
          </button>
        )}
        {job.state === 'running' && (
          <button type="button" onClick={job.cancel}>
            {t('Cancel')}
          </button>
        )}
      </div>
      <ExportStatus job={job} />
    </article>
  );
}

/**
 * An export's progress, or what came of it: its checks and, when every one passed, the package to
 * save. `brief` folds the checks that passed away under the package, where something else is shown too.
 */
export function ExportStatus(p: { job: ReturnType<typeof useJob<ExportResult>>; brief?: boolean }): React.JSX.Element {
  const t = useT();
  const { job } = p;
  const result = job.result;
  return (
    <div
      data-testid={TID.exportStatus}
      data-state={job.state === 'done' ? (result?.ok === true ? 'validated' : 'failed') : job.state}
    >
      {job.state === 'running' && (
        <Progress
          done={job.progress?.done ?? 0}
          {...(job.progress?.total === undefined ? {} : { total: job.progress.total })}
          label={
            job.progress?.phase === undefined
              ? t('Starting')
              : engineText(job.progress.phase, job.progress.phaseText, t)
          }
        />
      )}
      {job.state === 'failed' && <ErrorNote error={job.error} />}
      {job.state === 'cancelled' && <p className="tw-muted">{t('Export cancelled; nothing was written.')}</p>}
      {result !== null && <ExportOutcome result={result} brief={p.brief === true} />}
    </div>
  );
}

/** The read-back checks of a package, each passed or failed, with what it found. */
export function ReadBackChecks(p: { checks: readonly ValidationCheck[] }): React.JSX.Element {
  const t = useT();
  return (
    <ul className="tw-checklist" data-testid={TID.validation} aria-label={t('Read-back checks')}>
      {p.checks.map((c, i) => (
        <li
          key={`${c.id}-${c.file ?? ''}-${i}`}
          className={c.ok ? 'tw-check-ok' : 'tw-check-fail'}
          data-testid={TID.validationCheck(c.id)}
          data-ok={c.ok}
        >
          <span className="tw-check-icon" aria-hidden="true">
            {c.ok ? '✓' : '✗'}
          </span>
          <span>
            <strong>{checkLabel(c.id, t)}</strong> <span className="tw-mono tw-muted">{c.id}</span>
            {c.file !== undefined && <span className="tw-muted"> · {c.file}</span>}
            <div className="tw-muted">{c.detail}</div>
          </span>
        </li>
      ))}
    </ul>
  );
}

function ExportOutcome(p: { result: ExportResult; brief: boolean }): React.JSX.Element {
  const t = useT();
  const r = p.result;
  const m = r.manifest;
  const checks = r.validation.checks;
  const folded = p.brief && r.ok;
  return (
    <div className="tw-outcome">
      <div className={`tw-outcome-head ${r.ok ? 'tw-ok' : 'tw-fail'}`} role="status">
        {r.ok ? t('✓ Validated') : t('✗ Validation failed (TW-EXP-001): no package is offered')}
      </div>
      {!folded && <ReadBackChecks checks={checks} />}
      {r.ok && (
        <>
          <dl className="tw-kv">
            <dt>{t('Package')}</dt>
            <dd className="tw-mono">{r.packageName}</dd>
            <dt>{t('Size')}</dt>
            <dd>{formatBytes(r.size)}</dd>
            <dt>{t('SHA-256')}</dt>
            <dd className="tw-mono tw-break">{r.packageSha256}</dd>
            <dt>{m.statement === undefined ? t('Rows') : t('Statements')}</dt>
            <dd>
              {m.statement !== undefined
                ? formatCount(m.statement.cargoes.length)
                : m.report === undefined
                  ? t('{rows} ({excluded} excluded)', { rows: m.dataset.rowCount, excluded: m.excludedRows })
                  : t(
                      '{rows, plural, one {# row} other {# rows}} of {series, plural, one {# series} other {# series}}',
                      { rows: m.report.rows, series: m.report.series },
                    )}
            </dd>
            <dt>{t('Open issues')}</dt>
            <dd>
              {t(
                '{errors, plural, one {# error} other {# errors}}, {warnings, plural, one {# warning} other {# warnings}}, {notes, plural, one {# note} other {# notes}}',
                { errors: m.openIssues.error, warnings: m.openIssues.warning, notes: m.openIssues.note },
              )}
            </dd>
            <dt>{t('Assumptions')}</dt>
            <dd>{m.assumptions.length}</dd>
          </dl>
          {r.bytes === undefined && r.path !== undefined ? (
            <p className="tw-muted" data-testid={TID.savePackage}>
              {t('Saved to')} <span className="tw-mono tw-break">{r.path}</span>
            </p>
          ) : (
            <button
              type="button"
              className="tw-primary"
              data-testid={TID.savePackage}
              disabled={r.bytes === undefined}
              onClick={() => r.bytes !== undefined && downloadBytes(r.bytes, r.packageName, 'application/zip')}
            >
              {t('Save package')}
            </button>
          )}
        </>
      )}
      {folded && (
        <details className="tw-outcome-checks">
          <summary>
            {t('{count, plural, one {# read-back check passed} other {# read-back checks passed}}', {
              count: checks.length,
            })}
          </summary>
          <ReadBackChecks checks={checks} />
        </details>
      )}
    </div>
  );
}

export type { ExportProfileId };
