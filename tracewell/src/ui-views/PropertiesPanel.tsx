/**
 * Properties of whatever is selected: the project, a dataset, a column (detections with their
 * evidence, and statistics), a cell (its full lineage), an issue, a source file, a step or an export.
 */
import { Fragment } from 'react';
import type { EngineClient } from '@tw/engine-api';
import {
  conventionsText,
  type CellLineage,
  type ColumnSchema,
  type DatasetId,
  type IssueId,
  type JsonValue,
  type ProjectSummary,
  type SignOff,
  type StepInput,
} from '@tw/model';
import {
  ROLE_NAMES,
  engineText,
  formatCell,
  formatCount,
  msg,
  richText,
  useT,
  useWorkbench,
  type Selection,
} from '@tw/ui-shell';
import { DetectionValue, ErrorNote, SeverityBadge, TYPE_TEXT, formatBytes, useReasonPrompt } from './common';
import { attempt, useEngineQuery, useProject } from './hooks';
import { ROLE_KIND_TEXT } from './MethaneDialogs';
import { openDialog } from './store';
import { TID } from './testids';

export function PropertiesPanel(p: { engine: EngineClient }): React.JSX.Element {
  const t = useT();
  const selection = useWorkbench((s) => s.selection);
  const project = useProject();
  return (
    // A region that scrolls takes focus, so its text can be scrolled from the keyboard (WCAG 2.1.1).
    <div className="tw-properties" data-testid={TID.properties} role="region" aria-label={t('Properties')} tabIndex={0}>
      {project === null ? (
        <p className="tw-empty">{t('No project is open.')}</p>
      ) : (
        <Body engine={p.engine} selection={selection} project={project} />
      )}
    </div>
  );
}

function Body(p: { engine: EngineClient; selection: Selection; project: ProjectSummary }): React.JSX.Element {
  const t = useT();
  const s = p.selection;
  switch (s.kind) {
    case 'dataset':
      return <DatasetProps engine={p.engine} project={p.project} datasetId={s.datasetId} />;
    case 'column':
      return <ColumnProps engine={p.engine} datasetId={s.datasetId} columnId={s.columnId} />;
    case 'cell':
      return <CellProps engine={p.engine} datasetId={s.datasetId} rowId={s.rowId} columnId={s.columnId} />;
    case 'issue':
      return <IssueProps engine={p.engine} issueId={s.issueId} />;
    case 'source': {
      const o = p.project.originals.find((x) => x.fileId === s.fileId);
      return o === undefined ? (
        <ProjectProps project={p.project} />
      ) : (
        <Section title={t('Source file')}>
          <dl className="tw-kv">
            <dt>{t('Name')}</dt>
            <dd>{o.name}</dd>
            <dt>{t('Size')}</dt>
            <dd>{t('{size} ({bytes} bytes)', { size: formatBytes(o.size), bytes: o.size })}</dd>
            <dt>{t('Type')}</dt>
            <dd>{o.mediaType}</dd>
            <dt>{t('SHA-256')}</dt>
            <dd className="tw-mono tw-break">{o.fileId}</dd>
            <dt>{t('Added by')}</dt>
            <dd>{t('audit entry #{seq}', { seq: o.addedSeq })}</dd>
          </dl>
          <p className="tw-hint">
            {t('The original is kept byte for byte in the project file, addressed by this SHA-256.')}
          </p>
        </Section>
      );
    }
    case 'step':
      return <StepProps engine={p.engine} project={p.project} datasetId={s.datasetId} stepId={s.stepId} />;
    case 'export': {
      const e = p.project.exports.find((x) => x.exportId === s.exportId);
      return e === undefined ? (
        <ProjectProps project={p.project} />
      ) : (
        <Section title={t('Export')}>
          <dl className="tw-kv">
            <dt>{t('Package')}</dt>
            <dd className="tw-mono">{e.packageName}</dd>
            <dt>{t('Profile')}</dt>
            <dd>{e.profile}</dd>
            <dt>{t('Created')}</dt>
            <dd>{t('{time} UTC', { time: e.createdAt.replace('T', ' ').slice(0, 19) })}</dd>
            <dt>{t('SHA-256')}</dt>
            <dd className="tw-mono tw-break">{e.packageSha256}</dd>
          </dl>
        </Section>
      );
    }
    case 'none':
      return <ProjectProps project={p.project} />;
  }
}

function Section(p: { title: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <section className="tw-prop-section" aria-label={p.title}>
      <h3 className="tw-prop-title">{p.title}</h3>
      {p.children}
    </section>
  );
}

function ProjectProps(p: { project: ProjectSummary }): React.JSX.Element {
  const t = useT();
  const pr = p.project;
  return (
    <Section title={t('Project')}>
      <dl className="tw-kv">
        <dt>{t('Name')}</dt>
        <dd>{pr.name}</dd>
        <dt>{t('Analyst')}</dt>
        <dd>{pr.profile.name}</dd>
        <dt>{t('Created')}</dt>
        <dd>{t('{time} UTC', { time: pr.createdAt.replace('T', ' ').slice(0, 19) })}</dd>
        <dt>{t('Unit system')}</dt>
        <dd>{pr.unitSystem}</dd>
        <dt>{t('Project area')}</dt>
        <dd>{pr.projectArea === null ? t('not set') : pr.projectArea.join(', ')}</dd>
        <dt>{t('Conventions')}</dt>
        <dd>{conventionsText(pr.conventions) ?? t('not set')}</dd>
        <dt>{t('Built-in rule-packs')}</dt>
        <dd data-testid={TID.builtinPacks}>
          {pr.builtinPacks.map((r) => `${r.id} ${r.version}`).join(', ')}
          {pr.newerBuiltinPacks.length > 0 && (
            <div className="tw-muted">
              {t('Newer releases available: {packs}', {
                packs: pr.newerBuiltinPacks.map((r) => `${r.id} ${r.version}`).join(', '),
              })}
            </div>
          )}
        </dd>
        <dt>{t('Installed rule-packs')}</dt>
        <dd>
          {pr.installedPacks.length === 0
            ? t('none')
            : pr.installedPacks
                .map((i) =>
                  t('{pack} {version}, signed by {publisher}', {
                    pack: i.id,
                    version: i.version,
                    publisher: i.publisher,
                  }),
                )
                .join('; ')}
        </dd>
        <dt>{t('Audit log')}</dt>
        <dd>
          {t('{count, plural, one {# entry} other {# entries}}', { count: pr.auditHead.seq })}
          <div className="tw-mono tw-muted tw-break">{pr.auditHead.hash.slice(0, 16)}…</div>
        </dd>
        <dt>{t('State')}</dt>
        <dd>{pr.readOnly ? t('Read-only') : pr.dirty ? t('Unsaved changes') : t('Saved')}</dd>
      </dl>
      <p className="tw-hint">{t('Select a dataset, column, cell or issue to see its details here.')}</p>
    </Section>
  );
}

/** A dataset's sign-off stamps, the latest first (FR-AUD-04): who, when, the verdict and whether the dataset changed since. */
function SignOffList(p: { signOffs: SignOff[] }): React.JSX.Element {
  const t = useT();
  if (p.signOffs.length === 0) {
    return (
      <p className="tw-muted" data-testid={TID.signOffs}>
        {t('Not signed off.')}
      </p>
    );
  }
  return (
    <ul className="tw-signoffs" data-testid={TID.signOffs}>
      {[...p.signOffs].reverse().map((s, i) => (
        <li key={s.seq}>
          {richText(
            t(
              s.status === 'approved'
                ? '<b>Approved</b> by {who} ({role}), {time} UTC, entry {seq}'
                : '<b>Changes requested</b> by {who} ({role}), {time} UTC, entry {seq}',
              {
                who: s.by.name,
                role: t(ROLE_NAMES[s.by.role]),
                time: s.at.slice(0, 16).replace('T', ' '),
                seq: s.seq,
              },
            ),
            { b: (inner) => <strong>{inner}</strong> },
          )}
          <div className="tw-muted">
            {s.changedSeq !== null
              ? t('The dataset changed after it, at entry {seq}.', { seq: s.changedSeq })
              : i === 0
                ? t('The dataset has not changed since.')
                : t('Followed by a later sign-off.')}
          </div>
          {s.statement !== '' && <div>“{s.statement}”</div>}
        </li>
      ))}
    </ul>
  );
}

function DatasetProps(p: { engine: EngineClient; project: ProjectSummary; datasetId: DatasetId }): React.JSX.Element {
  const t = useT();
  const d = p.project.datasets.find((x) => x.id === p.datasetId);
  const schema = useEngineQuery(p.engine, `schema:${p.datasetId}`, () => p.engine.getSchema(p.datasetId), [
    'schema',
    'datasets',
  ]);
  if (d === undefined) return <ProjectProps project={p.project} />;
  return (
    <Section title={t('Dataset')}>
      <dl className="tw-kv">
        <dt>{t('Name')}</dt>
        <dd>{d.name}</dd>
        <dt>{t('Source')}</dt>
        <dd>
          {d.source.fileName}
          {d.source.stack !== undefined
            ? ` › ${t('{count} sheets read as one, {first} to {last}', {
                count: d.source.stack.sheets.length,
                first: d.source.stack.sheets[0] ?? '',
                last: d.source.stack.sheets[d.source.stack.sheets.length - 1] ?? '',
              })}`
            : d.source.sheet === undefined
              ? ''
              : ` › ${d.source.sheet}`}{' '}
          ({d.source.format.toUpperCase()})
        </dd>
        <dt>{t('Site and asset')}</dt>
        <dd dir={d.place === null ? undefined : 'auto'}>
          {d.place === null
            ? t('No site')
            : d.place.asset === null
              ? d.place.site
              : t('{asset} at {site}', { asset: d.place.asset, site: d.place.site })}
        </dd>
        <dt>{t('Methane role')}</dt>
        <dd>
          {d.methaneRole === null ? t('No methane role') : t(ROLE_KIND_TEXT[d.methaneRole.kind])}{' '}
          <button
            type="button"
            className="tw-link"
            aria-label={t('Methane role of {dataset}', { dataset: d.name })}
            onClick={() => openDialog({ kind: 'methaneRole', datasetId: d.id })}
          >
            {t('Role…')}
          </button>
        </dd>
        <dt>{t('Rows')}</dt>
        <dd>
          {d.partial
            ? t('{imported} imported, {output} in output (partial import)', {
                imported: d.rowCount,
                output: d.outputRowCount,
              })
            : t('{imported} imported, {output} in output', { imported: d.rowCount, output: d.outputRowCount })}
        </dd>
        <dt>{t('Columns')}</dt>
        <dd>{d.columnCount}</dd>
        <dt>{t('Assumptions')}</dt>
        <dd>{d.assumptions}</dd>
        {schema.data?.crs !== null && schema.data?.crs !== undefined && (
          <>
            <dt>{t('CRS')}</dt>
            <dd>
              <DetectionValue d={schema.data.crs} format={(v) => (v as { code: string }).code} />
            </dd>
          </>
        )}
      </dl>
      <h4 className="tw-prop-subtitle">{t('Sign-off')}</h4>
      <SignOffList signOffs={d.signOffs} />
      {d.steps.length > 0 && (
        <>
          <h4 className="tw-prop-subtitle">{t('Steps')}</h4>
          <ol className="tw-steps">
            {d.steps.map((s) => (
              <li key={s.id}>
                <span className="tw-mono">{s.id}</span> {s.kind.replace('_', ' ')}
              </li>
            ))}
          </ol>
        </>
      )}
      {schema.data !== null && (
        <>
          <h4 className="tw-prop-subtitle">{t('Columns')}</h4>
          <ul className="tw-col-list">
            {schema.data.columns.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  className="tw-link"
                  onClick={() => useWorkbench.getState().select({ kind: 'column', datasetId: d.id, columnId: c.id })}
                >
                  {c.name}
                </button>{' '}
                <span className="tw-muted">
                  {c.type.value}
                  {c.unit.value === null ? '' : ` · ${c.unit.value}`}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Section>
  );
}

function ColumnProps(p: { engine: EngineClient; datasetId: DatasetId; columnId: string }): React.JSX.Element {
  const t = useT();
  const schema = useEngineQuery(p.engine, `schema:${p.datasetId}`, () => p.engine.getSchema(p.datasetId), [
    'schema',
    'datasets',
  ]);
  const stats = useEngineQuery(
    p.engine,
    `stats:${p.datasetId}:${p.columnId}`,
    () => p.engine.getColumnStats(p.datasetId, p.columnId),
    ['datasets', 'schema', 'issues'],
  );
  const c: ColumnSchema | undefined = schema.data?.columns.find((x) => x.id === p.columnId);
  if (c === undefined) return <ErrorNote error={schema.error} />;
  const st = stats.data;
  const rows: [string, React.ReactNode][] = [
    [msg('Type'), <DetectionValue key="t" d={c.type} />],
    [msg('Role'), <DetectionValue key="r" d={c.role} />],
    [msg('Unit'), <DetectionValue key="u" d={c.unit} format={(v) => (v === null ? t('none') : String(v))} />],
    [msg('Null markers'), <DetectionValue key="n" d={c.nullMarkers} />],
  ];
  if (c.dateFormat !== undefined) rows.push([msg('Date format'), <DetectionValue key="df" d={c.dateFormat} />]);
  if (c.timezone !== undefined) rows.push([msg('Time zone'), <DetectionValue key="tz" d={c.timezone} />]);
  if (c.decimalSeparator !== undefined)
    rows.push([msg('Decimal separator'), <DetectionValue key="ds" d={c.decimalSeparator} />]);
  return (
    <Section title={t('Column: {column}', { column: c.name })}>
      <dl className="tw-kv">
        <dt>{t('ID')}</dt>
        <dd className="tw-mono">{c.id}</dd>
        <dt>{t('Source header')}</dt>
        <dd>{c.sourceHeader.join(' / ') || '—'}</dd>
        {c.quantity !== null && (
          <>
            <dt>{t('Quantity')}</dt>
            <dd>{c.quantity.replace(/_/g, ' ')}</dd>
          </>
        )}
        {c.derivedFrom !== undefined && (
          <>
            <dt>{t('Derived')}</dt>
            <dd>{t('from {column} by step {step}', { column: c.derivedFrom.column, step: c.derivedFrom.step })}</dd>
          </>
        )}
        {rows.map(([k, v]) => (
          <Fragment key={k}>
            <dt>{t(k)}</dt>
            <dd>{v}</dd>
          </Fragment>
        ))}
      </dl>
      {st !== null && (
        <>
          <h4 className="tw-prop-subtitle">{t('Statistics (working data)')}</h4>
          <dl className="tw-kv" data-testid={TID.columnStats}>
            <dt>{t('Values')}</dt>
            <dd>{formatCount(st.count - st.nulls)}</dd>
            <dt>{t('Empty')}</dt>
            <dd>{formatCount(st.nulls)}</dd>
            <dt>{t('Did not parse')}</dt>
            <dd>{formatCount(st.rawRejected)}</dd>
            <dt>{t('Distinct')}</dt>
            <dd>
              {formatCount(st.distinct)}
              {st.distinctCapped ? '+' : ''}
            </dd>
            <dt>{t('Minimum')}</dt>
            <dd>{formatCell(st.min, c.type.value)}</dd>
            <dt>{t('Maximum')}</dt>
            <dd>{formatCell(st.max, c.type.value)}</dd>
            {st.mean !== null && (
              <>
                <dt>{t('Mean')}</dt>
                <dd>{formatCell(st.mean, 'number')}</dd>
              </>
            )}
          </dl>
          {st.topValues.length > 0 && (
            <>
              <h4 className="tw-prop-subtitle">{t('Most common')}</h4>
              <ul className="tw-top-values">
                {st.topValues.map((t, i) => (
                  <li key={i}>
                    <span>{formatCell(t.value, c.type.value)}</span>{' '}
                    <span className="tw-muted">×{formatCount(t.count)}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </Section>
  );
}

function json(v: JsonValue | undefined): string {
  if (v === undefined) return '';
  if (v === null) return 'empty';
  if (typeof v === 'object' && !Array.isArray(v)) {
    if ('date' in v) return String(v['date']);
    if ('datetime' in v) return String(v['datetime']);
  }
  return typeof v === 'string' ? v : JSON.stringify(v);
}

function CellProps(p: {
  engine: EngineClient;
  datasetId: DatasetId;
  rowId: number;
  columnId: string;
}): React.JSX.Element {
  const t = useT();
  const lineage = useEngineQuery<CellLineage>(
    p.engine,
    `lineage:${p.datasetId}:${p.rowId}:${p.columnId}`,
    () => p.engine.explainCell(p.datasetId, p.rowId, p.columnId),
    ['datasets', 'schema', 'audit', 'steps'],
  );
  const l = lineage.data;
  if (l === null)
    return lineage.error === null ? (
      <p className="tw-muted">{t('Tracing the value…')}</p>
    ) : (
      <ErrorNote error={lineage.error} />
    );
  return (
    <Section title={t('Cell lineage')}>
      <div data-testid={TID.lineage}>
        <dl className="tw-kv">
          <dt>{t('Current value')}</dt>
          <dd className="tw-strong">
            {l.current === null ? 'empty' : formatCell(l.current, typeof l.current === 'number' ? 'number' : 'string')}
          </dd>
          <dt>{t('Source')}</dt>
          <dd>
            {l.source.fileName}
            <div className="tw-mono">{engineText(l.source.locator, l.source.locatorText, t)}</div>
          </dd>
          <dt>{t('Original text')}</dt>
          <dd className="tw-mono">
            {l.source.rawText === null ? t('(none)') : l.source.rawText === '' ? t('(empty)') : l.source.rawText}
          </dd>
          <dt>{t('Read as')}</dt>
          <dd>
            {l.parse.method}
            {l.parse.nullMarker !== null && (
              <div>{t('matched null marker “{marker}”', { marker: l.parse.nullMarker })}</div>
            )}
            {!l.parse.ok && (
              <div className="tw-fail">
                {t('the text did not parse as {type}', { type: t(TYPE_TEXT[l.parse.type]) })}
              </div>
            )}
          </dd>
        </dl>
        <h4 className="tw-prop-subtitle">{t('History')}</h4>
        {l.history.length === 0 ? (
          <p className="tw-muted">{t('Unchanged since import.')}</p>
        ) : (
          <ol className="tw-history">
            {l.history.map((h) => (
              <li key={h.seq}>
                <div>
                  <span className="tw-mono">#{h.seq}</span> <strong>{h.action}</strong>{' '}
                  <span className="tw-muted">
                    {t('{who}, {time} UTC', { who: h.actor, time: h.at.replace('T', ' ').slice(0, 19) })}
                  </span>
                </div>
                {(h.old !== undefined || h.new !== undefined) && h.action === 'cell.edit' && (
                  <div>
                    {json(h.old)} → {json(h.new)}
                  </div>
                )}
                {h.method !== undefined && (
                  <div className="tw-method">
                    {h.method.formula}
                    <div className="tw-muted">{h.method.source}</div>
                  </div>
                )}
                {h.reason !== undefined && <div className="tw-reason">“{h.reason}”</div>}
              </li>
            ))}
          </ol>
        )}
      </div>
    </Section>
  );
}

function IssueProps(p: { engine: EngineClient; issueId: IssueId }): React.JSX.Element {
  const t = useT();
  const issues = useEngineQuery(p.engine, `issue:${p.issueId}`, () => p.engine.listIssues({ limit: 1000 }), ['issues']);
  const issue = issues.data?.items.find((i) => i.id === p.issueId);
  if (issue === undefined) return <p className="tw-muted">{t('This issue is no longer in the register.')}</p>;
  return (
    <Section title={t('Issue')}>
      <p>
        <SeverityBadge severity={issue.severity} /> <strong>{engineText(issue.title, issue.titleText, t)}</strong>
      </p>
      <dl className="tw-kv">
        <dt>{t('Rule')}</dt>
        <dd className="tw-mono">
          {issue.ruleId} {issue.ruleVersion}
        </dd>
        <dt>{t('Pack')}</dt>
        <dd>{issue.packId}</dd>
        <dt>{t('Message')}</dt>
        <dd>{engineText(issue.message, issue.messageText, t)}</dd>
        <dt>{t('Counts')}</dt>
        <dd>
          {t('{open} open · {accepted} accepted · {excluded} excluded · {fixed} fixed', {
            open: issue.counts.open,
            accepted: issue.counts.accepted,
            excluded: issue.counts.excluded,
            fixed: issue.counts.fixed,
          })}
        </dd>
      </dl>
      <h4 className="tw-prop-subtitle">{t('Why it matters')}</h4>
      <p>{engineText(issue.explanation, issue.explanationText, t)}</p>
      <h4 className="tw-prop-subtitle">{t('Source')}</h4>
      <p className="tw-muted">{engineText(issue.source, issue.sourceText, t)}</p>
      {issue.comments.length > 0 && (
        <>
          <h4 className="tw-prop-subtitle">{t('Comments')}</h4>
          <ul className="tw-comments">
            {issue.comments.map((c) => (
              <li key={c.seq}>
                <span className="tw-muted">{c.by}:</span> {c.text}
              </li>
            ))}
          </ul>
        </>
      )}
    </Section>
  );
}

/** Each kind of step's name, translated where it is shown. */
const STEP_KIND_TEXT: Readonly<Record<StepInput['kind'], string>> = {
  convert_unit: msg('convert unit'),
  transform_crs: msg('transform coordinates'),
  calculate: msg('calculate'),
  join: msg('join'),
  local_time: msg('local time'),
  gas_properties: msg('gas properties'),
  lng_energy: msg('LNG energy'),
  boil_off: msg('boil-off'),
  cargo_emissions: msg('cargo emissions'),
  filter: msg('filter'),
  select_columns: msg('select columns'),
  resample: msg('resample'),
};

function StepProps(p: {
  engine: EngineClient;
  project: ProjectSummary;
  datasetId: DatasetId;
  stepId: string;
}): React.JSX.Element {
  const t = useT();
  const d = p.project.datasets.find((x) => x.id === p.datasetId);
  const step = d?.steps.find((s) => s.id === p.stepId);
  const entry = useEngineQuery(
    p.engine,
    step === undefined ? null : `step:${p.datasetId}:${step.seq}`,
    () => p.engine.listAudit({ fromSeq: step?.seq ?? 0, limit: 1 }),
    ['audit'],
  );
  const reason = useReasonPrompt();
  if (d === undefined || step === undefined) return <ProjectProps project={p.project} />;
  const e = entry.data?.items[0];
  const description = (e?.payload as { description?: string } | undefined)?.description ?? step.kind;
  return (
    <Section title={t('Step {id}', { id: step.id })}>
      <p>{description}</p>
      <dl className="tw-kv">
        <dt>{t('Kind')}</dt>
        <dd>{t(STEP_KIND_TEXT[step.kind])}</dd>
        <dt>{t('Applied')}</dt>
        <dd>
          {e === undefined
            ? t('audit entry #{seq}', { seq: step.seq })
            : t('audit entry #{seq}, {time} UTC', { seq: step.seq, time: e.at.replace('T', ' ').slice(0, 19) })}
        </dd>
        {e?.reason !== undefined && (
          <>
            <dt>{t('Reason')}</dt>
            <dd>{e.reason}</dd>
          </>
        )}
        {e?.method !== undefined && (
          <>
            <dt>{t('Method')}</dt>
            <dd>
              {e.method.formula}
              <div className="tw-muted">{e.method.source}</div>
            </dd>
          </>
        )}
      </dl>
      <button
        type="button"
        disabled={p.project.readOnly}
        onClick={() =>
          void (async () => {
            const why = await reason.ask(t('Remove step {id}', { id: step.id }));
            if (why === null) return;
            const done = await attempt(() => p.engine.removeStep(d.id, step.id, why));
            if (done !== null) useWorkbench.getState().select({ kind: 'dataset', datasetId: d.id });
          })()
        }
      >
        {t('Remove step…')}
      </button>
      {reason.element}
      {step.kind === 'filter' && (
        <p className="tw-hint">{t('Rows outside the filter stay in the project; only the output leaves them out.')}</p>
      )}
    </Section>
  );
}
