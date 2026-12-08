/**
 * The issues register (SAD section 7.7): issues grouped per rule, dataset and columns, with counts
 * that show what is open, accepted, excluded and fixed. Each issue drills down to its occurrences
 * with source locators; accepting and excluding always ask for a reason.
 */
import { useMemo, useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import type { DatasetId, Issue, IssueDelta, IssueOccurrence, IssueQuery, RowId, Severity } from '@tw/model';
import {
  engineText,
  formatCell,
  formatCount,
  msg,
  roleOf,
  useT,
  useWorkbench,
  type CentreViewProps,
  type Translate,
} from '@tw/ui-shell';
import { ErrorNote, SeverityBadge, display, useReasonPrompt } from './common';
import { attempt, datasetFor, useEngineQuery, useProject } from './hooks';
import { gotoRow, openDialog } from './store';
import { TID } from './testids';

const SEVERITIES: Severity[] = ['error', 'warning', 'note'];
const STATUS_TEXT: Record<Issue['status'], string> = {
  open: msg('Open'),
  partly_resolved: msg('Partly resolved'),
  resolved: msg('Resolved'),
};
const OCCURRENCE_PAGE = 200;

export function IssuesView(p: CentreViewProps): React.JSX.Element {
  const project = useProject();
  return <IssuesRegister engine={p.engine} datasetId={datasetFor(p.tab, project)} variant="view" />;
}

export function IssuesPanel(p: { engine: EngineClient }): React.JSX.Element {
  return <IssuesRegister engine={p.engine} datasetId={null} variant="panel" />;
}

interface Filters {
  severity: Severity[];
  status: Issue['status'] | 'all' | 'unresolved';
  ruleId: string;
  text: string;
  sort: NonNullable<IssueQuery['sort']>;
  /** Against the baseline of the recipe last run: 'auto' shows only new or changed issues in a dataset's register. */
  delta: 'auto' | 'all' | 'new_or_changed';
}

function IssuesRegister(p: {
  engine: EngineClient;
  datasetId: DatasetId | null;
  variant: 'view' | 'panel';
}): React.JSX.Element {
  const t = useT();
  const { engine } = p;
  const project = useProject();
  const select = useWorkbench((s) => s.select);
  const [filters, setFilters] = useState<Filters>({
    severity: [],
    status: 'all',
    ruleId: '',
    text: '',
    sort: 'severity',
    delta: 'auto',
  });
  const [selected, setSelected] = useState<string | null>(null);
  const all = useEngineQuery(
    engine,
    project === null ? null : `rules:${project.id}:${p.datasetId ?? ''}`,
    () => engine.listIssues({ ...(p.datasetId === null ? {} : { datasetId: p.datasetId }), limit: 1000 }),
    ['issues'],
  );
  const hasDelta = (all.data?.items ?? []).some((i) => i.delta !== undefined);
  const delta =
    filters.delta === 'auto' ? (p.variant === 'view' && hasDelta ? 'new_or_changed' : 'all') : filters.delta;
  const query: IssueQuery = {
    ...(p.datasetId === null ? {} : { datasetId: p.datasetId }),
    ...(filters.severity.length === 0 ? {} : { severity: filters.severity }),
    ...(filters.status === 'all'
      ? {}
      : filters.status === 'unresolved'
        ? { status: ['open', 'partly_resolved'] as Issue['status'][] }
        : { status: [filters.status] }),
    ...(filters.ruleId === '' ? {} : { ruleId: filters.ruleId }),
    ...(filters.text.trim() === '' ? {} : { text: filters.text }),
    ...(delta === 'new_or_changed' ? { delta: ['new', 'changed'] as IssueDelta[] } : {}),
    sort: filters.sort,
    limit: 1000,
  };
  const key = project === null ? null : JSON.stringify({ q: query, p: project.id });
  const issues = useEngineQuery(engine, key, () => engine.listIssues(query), ['issues', 'datasets', 'project']);
  const rules = useMemo(() => [...new Set((all.data?.items ?? []).map((i) => i.ruleId))].sort(), [all.data]);
  const items = issues.data?.items ?? [];
  const current = items.find((i) => i.id === selected) ?? null;
  const datasetName = (id: string) =>
    project?.datasets.find((d) => d.id === id)?.name ?? (id === '' ? t('Project') : id);
  const totals = (all.data?.items ?? []).reduce(
    (t, i) => ({ ...t, [i.severity]: t[i.severity] + (i.counts.open > 0 ? 1 : 0) }),
    { error: 0, warning: 0, note: 0 } as Record<Severity, number>,
  );

  const checked = project?.rulePacks.length !== 0;
  return (
    <div
      className={`tw-view tw-issues tw-issues-${p.variant}`}
      data-testid={p.variant === 'view' ? TID.issuesView : TID.issuesPanel}
    >
      <div className="tw-view-toolbar tw-filterbar" role="toolbar" aria-label={t('Issue filters')}>
        <div role="group" aria-label={t('Severity')} className="tw-chips">
          {SEVERITIES.map((s) => {
            const on = filters.severity.includes(s);
            return (
              <button
                key={s}
                type="button"
                aria-pressed={on}
                className={`tw-chip tw-chip-${s}${on ? ' tw-chip-on' : ''}`}
                data-testid={TID.issueFilter(s)}
                onClick={() =>
                  setFilters({
                    ...filters,
                    severity: on ? filters.severity.filter((x) => x !== s) : [...filters.severity, s],
                  })
                }
              >
                <span className={`tw-sev-dot tw-sev-dot-${s}`} aria-hidden="true" />
                {s === 'error'
                  ? t('Errors {count}', { count: totals[s] })
                  : s === 'warning'
                    ? t('Warnings {count}', { count: totals[s] })
                    : t('Notes {count}', { count: totals[s] })}
              </button>
            );
          })}
        </div>
        <label className="tw-inline-field">
          {t('Status')}
          <select
            value={filters.status}
            data-testid={TID.issueFilter('status')}
            onChange={(e) => setFilters({ ...filters, status: e.target.value as Filters['status'] })}
          >
            <option value="all">{t('All')}</option>
            <option value="unresolved">{t('Not resolved')}</option>
            <option value="open">{t('Open')}</option>
            <option value="partly_resolved">{t('Partly resolved')}</option>
            <option value="resolved">{t('Resolved')}</option>
          </select>
        </label>
        <label className="tw-inline-field">
          {t('Rule')}
          <select
            value={filters.ruleId}
            data-testid={TID.issueFilter('rule')}
            onChange={(e) => setFilters({ ...filters, ruleId: e.target.value })}
          >
            <option value="">{t('All rules')}</option>
            {rules.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </label>
        {hasDelta && (
          <label className="tw-inline-field">
            {t('Since recipe')}
            <select
              value={delta}
              data-testid={TID.issueFilter('delta')}
              onChange={(e) => setFilters({ ...filters, delta: e.target.value as Filters['delta'] })}
            >
              <option value="new_or_changed">{t('New or changed')}</option>
              <option value="all">{t('All issues')}</option>
            </select>
          </label>
        )}
        <label className="tw-inline-field">
          {t('Sort')}
          <select
            value={filters.sort}
            data-testid={TID.issueFilter('sort')}
            onChange={(e) => setFilters({ ...filters, sort: e.target.value as Filters['sort'] })}
          >
            <option value="severity">{t('Severity')}</option>
            <option value="count">{t('Open count')}</option>
            <option value="rule">{t('Rule')}</option>
            <option value="column">{t('Column')}</option>
          </select>
        </label>
        <input
          type="search"
          placeholder={t('Search issues')}
          aria-label={t('Search issues')}
          data-testid={TID.issueFilter('text')}
          value={filters.text}
          onChange={(e) => setFilters({ ...filters, text: e.target.value })}
        />
        <span className="tw-toolbar-spacer" />
        <span className="tw-view-meta" role="status">
          {t('{count, plural, one {# issue} other {# issues}}', { count: issues.data?.total ?? 0 })}
        </span>
      </div>
      <ErrorNote error={issues.error} />
      {p.variant === 'view' && p.datasetId !== null && <HealthStrip engine={engine} datasetId={p.datasetId} />}
      {!checked && items.length === 0 ? (
        <div className="tw-empty">
          {t('No checks have run yet. Choose Data › Run checks (or the Check stage) to find issues.')}
        </div>
      ) : (
        <div className={`tw-split${current === null ? '' : ' tw-split-open'}`}>
          <div className="tw-table-scroll">
            <table className="tw-table tw-issues-table" aria-label={t('Issues')}>
              <thead>
                <tr>
                  <th scope="col">{t('Severity')}</th>
                  <th scope="col">{t('Rule')}</th>
                  <th scope="col">{t('Issue')}</th>
                  {p.datasetId === null && <th scope="col">{t('Dataset')}</th>}
                  <th scope="col" className="tw-num">
                    {t('Open')}
                  </th>
                  <th scope="col" className="tw-num">
                    {t('Accepted')}
                  </th>
                  <th scope="col" className="tw-num">
                    {t('Excluded')}
                  </th>
                  <th scope="col" className="tw-num">
                    {t('Fixed')}
                  </th>
                  <th scope="col">{t('Status')}</th>
                  <th scope="col">{t('Assigned to')}</th>
                  {hasDelta && <th scope="col">{t('Since recipe')}</th>}
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr
                    key={i.id}
                    tabIndex={0}
                    aria-selected={i.id === selected}
                    className={i.id === selected ? 'tw-row-selected' : ''}
                    data-testid={TID.issueRow(i.id)}
                    data-rule={i.ruleId}
                    onClick={() => {
                      setSelected(i.id);
                      select({ kind: 'issue', issueId: i.id });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelected(i.id);
                        select({ kind: 'issue', issueId: i.id });
                      }
                    }}
                  >
                    <td>
                      <SeverityBadge severity={i.severity} />
                    </td>
                    <td className="tw-mono">{i.ruleId}</td>
                    <td>
                      <div className="tw-issue-title">{engineText(i.title, i.titleText, t)}</div>
                      <div className="tw-muted tw-issue-message">{engineText(i.message, i.messageText, t)}</div>
                    </td>
                    {p.datasetId === null && <td>{datasetName(i.datasetId)}</td>}
                    <td className="tw-num">{formatCount(i.counts.open)}</td>
                    <td className="tw-num">{formatCount(i.counts.accepted)}</td>
                    <td className="tw-num">{formatCount(i.counts.excluded)}</td>
                    <td className="tw-num">{formatCount(i.counts.fixed)}</td>
                    <td>
                      <span className={`tw-status tw-status-${i.status}`}>{t(STATUS_TEXT[i.status])}</span>
                    </td>
                    <td>{i.assignee ?? ''}</td>
                    {hasDelta && (
                      <td className="tw-delta" data-testid={TID.issueDelta} data-delta={i.delta?.state ?? ''}>
                        {i.delta === undefined
                          ? ''
                          : i.delta.state === 'new'
                            ? t('New')
                            : i.delta.state === 'changed'
                              ? t('Changed (was {count})', { count: i.delta.previous ?? 0 })
                              : t('Unchanged')}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {current !== null && (
            <IssueDetail key={current.id} engine={engine} issue={current} onClose={() => setSelected(null)} />
          )}
        </div>
      )}
    </div>
  );
}

function IssueDetail(p: { engine: EngineClient; issue: Issue; onClose(): void }): React.JSX.Element {
  const t = useT();
  const { engine, issue } = p;
  const project = useProject();
  const readOnly = project?.readOnly === true;
  // An Analyst decides on rows; a Reviewer comments and assigns (FR-AUD-03, FR-AUD-04).
  const role = useWorkbench((s) => roleOf(s));
  const canDecide = !readOnly && role === 'Analyst';
  const canReview = !readOnly && role !== 'Viewer';
  const [offset, setOffset] = useState(0);
  const [picked, setPicked] = useState<Set<RowId>>(new Set());
  const reason = useReasonPrompt();
  const occurrences = useEngineQuery(
    engine,
    `${issue.id}:${offset}`,
    () => engine.listOccurrences(issue.id, { offset, limit: OCCURRENCE_PAGE }),
    ['issues', 'datasets'],
  );
  const rows = occurrences.data?.items ?? [];
  const total = occurrences.data?.total ?? 0;
  const openPicked = [...picked].filter((r) => rows.some((o) => o.rowId === r && o.state === 'open'));
  const rowScope = issue.scope === 'rows';
  const isSystem = issue.packId === 'tracewell.system' && issue.ruleId.startsWith('TW-PRJ');

  const accept = async (rowsToAccept: RowId[] | 'all') => {
    const why = await reason.ask(
      rowsToAccept === 'all'
        ? t('Accept every open occurrence of {rule}', { rule: issue.ruleId })
        : t('Accept {count, plural, one {# occurrence} other {# occurrences}} of {rule}', {
            count: rowsToAccept.length,
            rule: issue.ruleId,
          }),
    );
    if (why === null) return;
    const done = await attempt(() =>
      engine.decide({ kind: 'accept_issue', issueId: issue.id, rows: rowsToAccept, reason: why }),
    );
    if (done !== null) setPicked(new Set());
  };
  const exclude = async (which: RowId[] | 'open') => {
    const why = await reason.ask(
      which === 'open'
        ? t('Exclude every open row of {rule}', { rule: issue.ruleId })
        : t('Exclude {count, plural, one {# row} other {# rows}}', { count: which.length }),
    );
    if (why === null) return;
    const done = await attempt(() =>
      engine.decide({
        kind: 'exclude_rows',
        datasetId: issue.datasetId,
        rows: which === 'open' ? { issueId: issue.id } : which,
        reason: why,
      }),
    );
    if (done !== null) setPicked(new Set());
  };
  const goto = (o: IssueOccurrence) => {
    const s = useWorkbench.getState();
    const ds = project?.datasets.find((d) => d.id === issue.datasetId);
    s.openTab({
      id: `data-${issue.datasetId}`,
      kind: 'data',
      title: ds?.name ?? issue.datasetId,
      datasetId: issue.datasetId,
    });
    gotoRow(issue.datasetId, o.rowId, o.columnId ?? undefined);
    s.select({
      kind: 'cell',
      datasetId: issue.datasetId,
      rowId: o.rowId,
      columnId: o.columnId ?? issue.columns[0] ?? '',
    });
  };

  return (
    <section className="tw-issue-detail" aria-label={t('Issue {rule} details', { rule: issue.ruleId })}>
      <header className="tw-detail-head">
        <SeverityBadge severity={issue.severity} />
        <strong>{engineText(issue.title, issue.titleText, t)}</strong>
        <span className="tw-mono tw-muted">{issue.ruleId}</span>
        <span className="tw-toolbar-spacer" />
        <button type="button" aria-label={t('Close issue details')} onClick={p.onClose}>
          ×
        </button>
      </header>
      <p className="tw-detail-text">{engineText(issue.message, issue.messageText, t)}</p>
      <p className="tw-muted tw-detail-text">{engineText(issue.explanation, issue.explanationText, t)}</p>
      <p className="tw-detail-text" data-testid={TID.issueAssignee}>
        {t('Assigned to {who}', { who: issue.assignee ?? t('no one') })}
      </p>
      {!isSystem && (
        <div className="tw-actions" role="toolbar" aria-label={t('Issue actions')}>
          <button
            type="button"
            data-testid={TID.issueAction('accept-all')}
            disabled={!canDecide || issue.counts.open === 0}
            onClick={() => void accept('all')}
          >
            {t('Accept all open')}
          </button>
          {rowScope && (
            <>
              <button
                type="button"
                data-testid={TID.issueAction('accept')}
                disabled={!canDecide || openPicked.length === 0}
                onClick={() => void accept(openPicked)}
              >
                {t('Accept selected ({count})', { count: openPicked.length })}
              </button>
              <button
                type="button"
                data-testid={TID.issueAction('exclude-all')}
                disabled={!canDecide || issue.counts.open === 0}
                onClick={() => void exclude('open')}
              >
                {t('Exclude open rows')}
              </button>
              <button
                type="button"
                data-testid={TID.issueAction('exclude')}
                disabled={!canDecide || picked.size === 0}
                onClick={() => void exclude([...picked])}
              >
                {t('Exclude selected ({count})', { count: picked.size })}
              </button>
            </>
          )}
          <button
            type="button"
            data-testid={TID.issueAction('comment')}
            disabled={!canReview}
            onClick={() => openDialog({ kind: 'comment', issueId: issue.id })}
          >
            {t('Comment…')}
          </button>
          <button
            type="button"
            data-testid={TID.issueAction('assign')}
            disabled={!canReview}
            onClick={() => openDialog({ kind: 'assign', issueId: issue.id, assignee: issue.assignee })}
          >
            {t('Assign…')}
          </button>
        </div>
      )}
      {issue.comments.length > 0 && (
        <ul className="tw-comments" aria-label={t('Comments')}>
          {issue.comments.map((c) => (
            <li key={c.seq}>
              <span className="tw-muted">
                {t('{who}, {time} UTC:', { who: c.by, time: c.at.slice(0, 16).replace('T', ' ') })}
              </span>{' '}
              {c.text}
            </li>
          ))}
        </ul>
      )}
      {rowScope && (
        <>
          <div className="tw-table-scroll">
            <table className="tw-table tw-occurrences" data-testid={TID.occurrences} aria-label={t('Occurrences')}>
              <thead>
                <tr>
                  <th scope="col">
                    <span className="tw-visually-hidden">{t('Select')}</span>
                  </th>
                  <th scope="col">{t('Row')}</th>
                  <th scope="col">{t('Source')}</th>
                  <th scope="col">{t('Value')}</th>
                  <th scope="col">{t('Raw text')}</th>
                  <th scope="col">{t('State')}</th>
                  <th scope="col">
                    <span className="tw-visually-hidden">{t('Go to')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((o) => (
                  <tr key={o.rowId} data-testid={TID.occurrence(o.rowId)} data-state={o.state}>
                    <td>
                      {/* The label around the box is its 24-pixel target (WCAG 2.2 2.5.8). */}
                      <label className="tw-check-target">
                        <input
                          type="checkbox"
                          aria-label={t('Select row {row}', { row: o.rowId + 1 })}
                          checked={picked.has(o.rowId)}
                          disabled={o.state === 'excluded' || !canDecide}
                          onChange={(e) => {
                            const next = new Set(picked);
                            if (e.target.checked) next.add(o.rowId);
                            else next.delete(o.rowId);
                            setPicked(next);
                          }}
                        />
                      </label>
                    </td>
                    <td className="tw-num">{o.rowId + 1}</td>
                    <td className="tw-mono">{engineText(o.locator, o.locatorText, t)}</td>
                    <td>
                      {o.value === null ? (
                        <span className="tw-muted">{t('empty')}</span>
                      ) : (
                        formatCell(o.value, typeof o.value === 'number' ? 'number' : 'string')
                      )}
                    </td>
                    <td className="tw-mono">{o.raw === null ? '' : display(o.raw)}</td>
                    <td>
                      <span className={`tw-occ tw-occ-${o.state}`}>
                        {o.state}
                        {o.decidedBy === null ? '' : ` (#${o.decidedBy})`}
                      </span>
                    </td>
                    <td>
                      <button type="button" className="tw-link" onClick={() => goto(o)}>
                        {t('Go to row')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {total > OCCURRENCE_PAGE && (
            <div className="tw-pager">
              <button
                type="button"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - OCCURRENCE_PAGE))}
              >
                {t('Previous')}
              </button>
              <span>
                {t('{first}–{last} of {total}', {
                  first: offset + 1,
                  last: Math.min(total, offset + OCCURRENCE_PAGE),
                  total,
                })}
              </span>
              <button
                type="button"
                disabled={offset + OCCURRENCE_PAGE >= total}
                onClick={() => setOffset(offset + OCCURRENCE_PAGE)}
              >
                {t('Next')}
              </button>
            </div>
          )}
        </>
      )}
      {reason.element}
    </section>
  );
}

const CATEGORY_NAMES: Record<string, string> = {
  completeness: msg('Completeness'),
  uniqueness: msg('Uniqueness'),
  validity: msg('Validity'),
  range: msg('Physical range'),
  units: msg('Units'),
  time: msg('Time'),
  spatial: msg('Spatial'),
  import: msg('Import'),
};

function categoryName(category: string, t: Translate): string {
  const english = CATEGORY_NAMES[category];
  return english === undefined ? category : t(english);
}

function healthClass(score: number): string {
  return score >= 99 ? 'tw-health-good' : score >= 90 ? 'tw-health-fair' : 'tw-health-poor';
}

/**
 * The data health score (FR-VAL-05): the share of rows that no open error or warning concerns,
 * overall and per rule category.
 */
function HealthStrip(p: { engine: EngineClient; datasetId: DatasetId }): React.JSX.Element | null {
  const t = useT();
  const { engine, datasetId } = p;
  const health = useEngineQuery(engine, `health:${datasetId}`, () => engine.getHealth(datasetId), [
    'issues',
    'datasets',
    'project',
  ]);
  const h = health.data;
  if (h === null || h === undefined || !h.checked || h.score === null) return null;
  return (
    <section className="tw-health" aria-label={t('Data health')} data-testid={TID.health}>
      <div className={`tw-health-score ${healthClass(h.score)}`} data-score={h.score}>
        <span className="tw-health-value">{h.score.toFixed(1)}</span>
        <span className="tw-health-label">
          {t('Data health')}
          <span className="tw-muted">
            {t('{clean} of {rows} rows without open errors or warnings', {
              clean: h.rows - h.affectedRows,
              rows: h.rows,
            })}
          </span>
        </span>
      </div>
      <ul className="tw-health-categories" aria-label={t('Data health by category')}>
        {h.categories.map((c) => (
          <li
            key={c.category}
            className={c.score === null ? '' : healthClass(c.score)}
            data-testid={TID.healthCategory(c.category)}
            title={t(
              '{rows, plural, one {# row affected} other {# rows affected}}; {issues, plural, one {# open issue} other {# open issues}}',
              { rows: c.affectedRows, issues: c.openIssues },
            )}
          >
            <span>{categoryName(c.category, t)}</span>
            <strong>{c.score === null ? '-' : c.score.toFixed(1)}</strong>
          </li>
        ))}
      </ul>
    </section>
  );
}
