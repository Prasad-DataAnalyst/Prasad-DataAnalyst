/** The bottom panels: the audit log, read-only with its chain status, and the jobs list. */
import { useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import {
  isPausable,
  type AuditAction,
  type AuditEntry,
  type JobId,
  type JsonValue,
  type MethaneRoleKind,
} from '@tw/model';
import { engineText, formatList, msg, useT, useWorkbench, type TrackedJob, type Translate } from '@tw/ui-shell';
import { ErrorNote, Progress } from './common';
import { attempt, useEngineQuery, useProject } from './hooks';
import { ROLE_KIND_TEXT } from './MethaneDialogs';
import { TID } from './testids';

const PAGE = 100;

const ACTION_TEXT: Record<AuditAction, string> = {
  'project.create': msg('Project created'),
  'source.add': msg('File imported'),
  'detection.assume': msg('Detections assumed'),
  'detection.override': msg('Detection overridden'),
  'check.run': msg('Checks run'),
  'cell.edit': msg('Cell edited'),
  'issue.accept': msg('Issue accepted'),
  'issue.comment': msg('Comment'),
  'issue.assign': msg('Issue assigned'),
  'rows.exclude': msg('Rows excluded'),
  'step.apply': msg('Step applied'),
  'step.remove': msg('Step removed'),
  'entry.revert': msg('Change reverted'),
  'project.area': msg('Project area set'),
  'project.conventions': msg('Conventions set'),
  'contract.set': msg('Contract set'),
  'dataset.contract': msg('Dataset placed under a contract'),
  'dataset.place': msg('Dataset placed at a site'),
  'dataset.methane': msg('Dataset methane role changed'),
  'project.technology': msg('Technology library changed'),
  'project.reconciliation': msg('Reconciliation settings changed'),
  'project.investigation': msg('Investigation log changed'),
  'project.attribution': msg('Attribution settings changed'),
  'rulepack.install': msg('Rule-pack installed'),
  'rulepack.update': msg('Built-in rule-packs updated'),
  'dataset.signoff': msg('Signed off'),
  'export.create': msg('Exported'),
  'project.save': msg('Project saved'),
  'recipe.apply': msg('Recipe run'),
};

/** What a job's state is called. */
const JOB_STATE_TEXT: Readonly<Record<string, string>> = {
  running: msg('running'),
  pausing: msg('pausing'),
  paused: msg('paused'),
  done: msg('done'),
  failed: msg('failed'),
  cancelled: msg('cancelled'),
};

function short(v: JsonValue | undefined, t: Translate): string {
  if (v === undefined) return '';
  if (v === null) return t('empty');
  if (typeof v === 'object' && !Array.isArray(v)) {
    if ('date' in v) return String(v['date']);
    if ('datetime' in v) return String(v['datetime']);
  }
  const text = typeof v === 'string' ? v : JSON.stringify(v);
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

/** The members of a technology the log names when a library change alters them (FR-MET-01). */
const TECHNOLOGY_MEMBER_TEXT: Readonly<Record<string, string>> = {
  name: msg('name'),
  platform: msg('platform'),
  temporalCoverage: msg('coverage in time'),
  scale: msg('what it sees'),
  detectionThreshold: msg('detection threshold'),
  quantificationUncertainty: msg('quantification uncertainty'),
  siteLevel: msg('site-level setting'),
  references: msg('references'),
  note: msg('note'),
};

function recordOf(v: JsonValue | undefined): Readonly<Record<string, JsonValue>> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? v : null;
}

/** A technology library change: the technology added or removed, or the members it changed. */
function technologyChange(e: AuditEntry, t: Translate): string {
  const before = recordOf(e.old);
  const after = recordOf(e.new);
  if (before === null) return t('added');
  if (after === null) return t('removed');
  const changed = Object.keys(TECHNOLOGY_MEMBER_TEXT).filter(
    (k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null),
  );
  return formatList(changed.map((k) => t(TECHNOLOGY_MEMBER_TEXT[k] ?? k)));
}

/** The reconciliation settings the log names when a change alters them (FR-MET-04 to FR-MET-07). */
const RECONCILIATION_MEMBER_TEXT: Readonly<Record<string, string>> = {
  from: msg('first day'),
  to: msg('last day'),
  inventoryUncertainty: msg("inventory's uncertainty"),
  iterations: msg('number of draws'),
  seed: msg('seed'),
};

/** A reconciliation settings change: the period first set, or the settings it changed. */
function reconciliationChange(e: AuditEntry, t: Translate): string {
  const before = recordOf(e.old);
  const after = recordOf(e.new);
  if (after === null) return t('not set');
  if (before === null) return t('{from} to {to}', { from: String(after['from']), to: String(after['to']) });
  const changed = Object.keys(RECONCILIATION_MEMBER_TEXT).filter((k) => before[k] !== after[k]);
  return formatList(changed.map((k) => t(RECONCILIATION_MEMBER_TEXT[k] ?? k)));
}

/** The attribution settings the log names when a change alters them (FR-MET-03). */
const ATTRIBUTION_MEMBER_TEXT: Readonly<Record<string, string>> = {
  radius: msg('radius'),
  near: msg('near distance'),
  windTolerance: msg('wind tolerance'),
};

/** An attribution settings change: the radius first set, or the settings it changed. */
function attributionChange(e: AuditEntry, t: Translate): string {
  const before = recordOf(e.old);
  const after = recordOf(e.new);
  if (after === null) return t('not set');
  if (before === null) return t('within {radius} m', { radius: String(after['radius']) });
  const changed = Object.keys(ATTRIBUTION_MEMBER_TEXT).filter((k) => before[k] !== after[k]);
  return formatList(changed.map((k) => t(ATTRIBUTION_MEMBER_TEXT[k] ?? k)));
}

/** The members of an investigation the log names when a change alters them (FR-MET-09). */
const INVESTIGATION_MEMBER_TEXT: Readonly<Record<string, string>> = {
  cause: msg('cause'),
  explanation: msg('explanation'),
  adjustment: msg('adjustment'),
  uncertainty: msg("adjustment's uncertainty"),
};

/** An investigation log change: the site's investigation recorded or removed, or the members it changed. */
function investigationChange(e: AuditEntry, t: Translate): string {
  const before = recordOf(e.old);
  const after = recordOf(e.new);
  if (before === null) return t('recorded');
  if (after === null) return t('removed');
  const changed = Object.keys(INVESTIGATION_MEMBER_TEXT).filter(
    (k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null),
  );
  return formatList(changed.map((k) => t(INVESTIGATION_MEMBER_TEXT[k] ?? k)));
}

/** The members of a methane role the log names when a change keeps the role's kind (FR-MET-02). */
const ROLE_MEMBER_TEXT: Readonly<Record<string, string>> = {
  site: msg('site column'),
  asset: msg('asset column'),
  source: msg('source column'),
  rate: msg('rate column'),
  uncertainty: msg('uncertainty column'),
  time: msg('time column'),
  hours: msg('operating hours column'),
  wind: msg('wind direction column'),
  technology: msg('technology'),
  signal: msg('run signal'),
};

/** A methane role change: the role before and after, or the members it changed. */
function methaneChange(e: AuditEntry, t: Translate): string {
  const before = recordOf(e.old);
  const after = recordOf(e.new);
  const kind = (r: Readonly<Record<string, JsonValue>> | null) => {
    if (r === null) return t('no methane role');
    const text = ROLE_KIND_TEXT[r['kind'] as MethaneRoleKind] as string | undefined;
    return text === undefined ? String(r['kind']) : t(text);
  };
  if (before !== null && after !== null && before['kind'] === after['kind']) {
    // An entry of protocol 0.26 has no rate, uncertainty, time or hours, and one before 0.32 no
    // wind direction: they were unset. Only a role with a run signal has the member.
    const changed = Object.keys(ROLE_MEMBER_TEXT).filter(
      (k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null),
    );
    return t('{role}: {members}', {
      role: kind(after),
      members: formatList(changed.map((k) => t(ROLE_MEMBER_TEXT[k] ?? k))),
    });
  }
  return `${kind(before)} → ${kind(after)}`;
}

function target(e: AuditEntry, t: Translate): string {
  if (e.action === 'project.technology') {
    const id = (recordOf(e.new) ?? recordOf(e.old))?.['id'];
    return typeof id === 'string' ? id : '';
  }
  if (e.action === 'project.investigation') {
    const site = (recordOf(e.new) ?? recordOf(e.old))?.['site'];
    return typeof site === 'string' ? site : '';
  }
  const at = e.target;
  const parts = [
    at.datasetId,
    at.locator ?? (at.rowId === undefined ? undefined : t('row {row}', { row: at.rowId + 1 })),
    at.locator === undefined ? at.columnId : undefined,
    at.stepId,
    at.issueId,
    at.seq === undefined ? undefined : t('entry #{seq}', { seq: at.seq }),
    (e.payload as { property?: string } | undefined)?.property,
  ];
  return parts.filter((x) => x !== undefined && x !== '').join(' · ');
}

const ROWS = msg('{count, plural, one {# row} other {# rows}}');

function change(e: AuditEntry, t: Translate): string {
  if (e.action === 'rows.exclude') return t(ROWS, { count: (e.payload as { count?: number } | undefined)?.count ?? 0 });
  if (e.action === 'issue.accept') {
    const rows = (e.payload as { rows?: number[] | 'all' } | undefined)?.rows;
    return rows === 'all' ? t('whole issue') : t(ROWS, { count: rows?.length ?? 0 });
  }
  if (e.action === 'step.apply') return (e.payload as { description?: string } | undefined)?.description ?? '';
  if (e.action === 'source.add') return short((e.new as { fileName?: JsonValue } | undefined)?.fileName, t);
  if (e.action === 'detection.assume') {
    const count = (e.payload as { assumptions?: unknown[] } | undefined)?.assumptions?.length ?? 0;
    return t('{count, plural, one {# assumption} other {# assumptions}}', { count });
  }
  if (e.action === 'project.technology') return technologyChange(e, t);
  if (e.action === 'dataset.methane') return methaneChange(e, t);
  if (e.action === 'project.reconciliation') return reconciliationChange(e, t);
  if (e.action === 'project.investigation') return investigationChange(e, t);
  if (e.action === 'project.attribution') return attributionChange(e, t);
  if (e.old === undefined && e.new === undefined) return '';
  return e.old === undefined ? short(e.new, t) : `${short(e.old, t)} → ${short(e.new, t)}`;
}

export function LogPanel(p: { engine: EngineClient }): React.JSX.Element {
  const t = useT();
  const { engine } = p;
  const project = useProject();
  const [offset, setOffset] = useState(0);
  const key = project === null ? null : `${project.id}:${offset}`;
  const page = useEngineQuery(engine, key, () => engine.listAudit({ offset, limit: PAGE, order: 'desc' }), ['audit']);
  const chain = useEngineQuery(engine, project === null ? null : `chain:${project.id}`, () => engine.verifyAudit(), [
    'audit',
  ]);
  const items = page.data?.items ?? [];
  const total = page.data?.total ?? 0;
  return (
    <div className="tw-log" data-testid={TID.log}>
      <div className="tw-view-toolbar">
        <span data-testid={TID.chainStatus} className={chain.data?.ok === false ? 'tw-fail' : 'tw-ok'} role="status">
          {chain.data === null
            ? t('Verifying the audit chain…')
            : chain.data.ok
              ? t('✓ Audit chain verified: {count} entries, each linked to the one before by SHA-256', {
                  count: chain.data.entries,
                })
              : t('✗ Audit chain broken at entry {seq}: {reason}', {
                  seq: chain.data.brokenAt ?? '?',
                  reason: chain.data.reason ?? '',
                })}
        </span>
        <span className="tw-toolbar-spacer" />
        {total > PAGE && (
          <span className="tw-pager">
            <button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
              {t('Newer')}
            </button>
            <span>
              {t('{first}–{last} of {total}', {
                first: offset + 1,
                last: Math.min(total, offset + PAGE),
                total,
              })}
            </span>
            <button type="button" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
              {t('Older')}
            </button>
          </span>
        )}
      </div>
      <ErrorNote error={page.error} />
      <div className="tw-table-scroll">
        <table className="tw-table tw-log-table" aria-label={t('Audit log')}>
          <thead>
            <tr>
              <th scope="col" className="tw-num">
                #
              </th>
              <th scope="col">{t('Time (UTC)')}</th>
              <th scope="col">{t('By')}</th>
              <th scope="col">{t('Action')}</th>
              <th scope="col">{t('Target')}</th>
              <th scope="col">{t('Change')}</th>
              <th scope="col">{t('Reason')}</th>
              <th scope="col">{t('Method')}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((e) => (
              <tr key={e.seq} data-testid={TID.logRow(e.seq)} data-action={e.action}>
                <td className="tw-num">{e.seq}</td>
                <td className="tw-mono">{e.at.replace('T', ' ').slice(0, 19)}</td>
                <td>
                  {e.actor.kind === 'user' ? e.actor.name : t('system ({component})', { component: e.actor.component })}
                </td>
                <td title={e.action}>{t(ACTION_TEXT[e.action])}</td>
                <td className="tw-mono">{target(e, t)}</td>
                <td>{change(e, t)}</td>
                <td>{e.reason ?? ''}</td>
                <td>
                  {e.method === undefined ? (
                    ''
                  ) : (
                    <span title={e.method.source}>
                      {e.method.formula} <span className="tw-muted">({e.method.source})</span>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** The state a job is shown in: a running job asked to pause is "pausing" until it reaches a pause point. */
function shownState(j: TrackedJob): string {
  return j.state === 'running' && j.pausing === true ? 'pausing' : j.state;
}

export function JobsPanel(p: { engine: EngineClient }): React.JSX.Element {
  const t = useT();
  const jobs = useWorkbench((s) => s.jobs);
  const list = Object.values(jobs).reverse();
  // Marked before the call, as the engine may say it has paused before the call returns.
  const pause = async (jobId: JobId) => {
    useWorkbench.getState().setPausing(jobId, true);
    if ((await attempt(() => p.engine.pauseJob(jobId))) === null) useWorkbench.getState().setPausing(jobId, false);
  };
  const resume = async (jobId: JobId) => {
    useWorkbench.getState().setPausing(jobId, false);
    await attempt(() => p.engine.resumeJob(jobId));
  };
  return (
    <div className="tw-jobs" data-testid={TID.jobs}>
      {list.length === 0 ? (
        <p className="tw-empty">{t('No jobs yet. Imports, checks, steps, exports, saves and opens run here.')}</p>
      ) : (
        <table className="tw-table" aria-label={t('Jobs')}>
          <thead>
            <tr>
              <th scope="col">{t('Job')}</th>
              <th scope="col">{t('State')}</th>
              <th scope="col">{t('Progress')}</th>
              <th scope="col">
                <span className="tw-visually-hidden">{t('Actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {list.map((j) => (
              <tr key={j.handle.jobId} data-state={shownState(j)}>
                <td>{j.label}</td>
                <td>
                  <span className={`tw-job tw-job-${shownState(j)}`}>
                    {t(JOB_STATE_TEXT[shownState(j)] ?? shownState(j))}
                  </span>
                  {j.error !== undefined && (
                    <div className="tw-fail">{engineText(j.error.message, j.error.messageText, t)}</div>
                  )}
                </td>
                <td>
                  {j.state === 'running' || j.state === 'paused' ? (
                    <Progress
                      done={j.progress?.done ?? 0}
                      {...(j.progress?.total === undefined ? {} : { total: j.progress.total })}
                      label={
                        j.progress?.phase === undefined
                          ? t('Waiting')
                          : engineText(j.progress.phase, j.progress.phaseText, t)
                      }
                    />
                  ) : (
                    ''
                  )}
                </td>
                <td>
                  {(j.state === 'running' || j.state === 'paused') && (
                    <span className="tw-job-actions">
                      {isPausable(j.handle.kind) &&
                        (j.state === 'paused' || j.pausing === true ? (
                          <button type="button" data-testid={TID.resumeJob} onClick={() => void resume(j.handle.jobId)}>
                            {t('Resume')}
                          </button>
                        ) : (
                          <button type="button" data-testid={TID.pauseJob} onClick={() => void pause(j.handle.jobId)}>
                            {t('Pause')}
                          </button>
                        ))}
                      <button type="button" onClick={() => void p.engine.cancelJob(j.handle.jobId)}>
                        {t('Cancel')}
                      </button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
