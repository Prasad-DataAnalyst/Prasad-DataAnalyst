/**
 * Reports › Emissions statements of LNG cargoes… (SAD decision D-57): a statement for each cargo of
 * what was emitted until it was delivered, by the figures of an emissions step. The view asks who
 * states it, lists the cargoes with what they come to or what each still lacks, and exports the
 * statements of the chosen ones as PDFs, which the engine works out again, writes and reads back.
 * Working them out records nothing, so every role may; an Analyst exports them.
 */
import type { EngineClient } from '@tw/engine-api';
import {
  CARGO_DETAILS,
  MAX_STATEMENT_REPORTER,
  type DatasetId,
  type ExportResult,
  type Step,
  type TableSchema,
} from '@tw/model';
import { roleOf, useJob, useT, useWorkbench, type CentreViewProps } from '@tw/ui-shell';
import { ErrorNote } from './common';
import { ExportStatus, startExport } from './ExportCentreView';
import { SelectField } from './gas-fields';
import { datasetFor, useChangedSince, useProject, useSchema } from './hooks';
import { withUnit } from './report-format';
import {
  DETAIL_LABELS,
  areAsked,
  emissionSteps,
  initialStatements,
  sayingColumns,
  statedCargoes,
  statementSettings,
  statementsLack,
  statementsOn,
  type StatementForm,
} from './statement-form';
import { keepStatements, makeStatements } from './statement-job';
import { StatementResult } from './StatementResult';
import { datasetKey, exportKey, openDialog, useViews } from './store';
import { TID } from './testids';

export function StatementView(p: CentreViewProps): React.JSX.Element {
  const t = useT();
  const project = useProject();
  const datasetId = datasetFor(p.tab, project);
  if (datasetId === null) {
    return <div className="tw-empty">{t('Import a file before making emissions statements.')}</div>;
  }
  return <CargoStatements key={datasetId} engine={p.engine} datasetId={datasetId} />;
}

function CargoStatements(p: { engine: EngineClient; datasetId: DatasetId }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const project = useProject();
  const dataset = project?.datasets.find((d) => d.id === datasetId);
  const steps = dataset?.steps ?? [];
  const key = datasetKey(project?.id, datasetId);
  const kept = useViews((s) => s.statements[key] ?? null);
  const made = kept?.made ?? null;
  const busy = kept?.busy === true;
  const schema = useSchema(engine, datasetId, 'output');
  const columns = schema.data;
  const proposed = columns === null ? null : initialStatements(columns, steps);
  const own = kept?.form ?? null;
  const form =
    columns === null || proposed === null || own === null ? proposed : statementsOn(own, columns, steps, proposed);
  const change = (patch: Partial<StatementForm>) => {
    if (form !== null) keepStatements(key, { form: { ...form, ...patch } });
  };

  const changed = useChangedSince(engine, made?.at ?? null);
  const current = made !== null && form !== null && areAsked(form, made.asked) && !changed;
  const lack = form === null ? null : statementsLack(form, t);
  const stated = made === null || form === null ? [] : statedCargoes(form, made.statements);
  const profile = 'emissions-statement';
  const exporting = useViews((s) => s.exports[exportKey(project?.id, datasetId, profile)] ?? null);
  const exported = useJob<ExportResult>(exporting);
  const mayExport = useWorkbench((s) => s.project !== null && !s.project.readOnly && roleOf(s) === 'Analyst');

  return (
    <div className="tw-view tw-report-view" data-testid={TID.statementsView}>
      <div className="tw-view-toolbar">
        <strong className="tw-view-title">
          {t('Emissions statements {dataset}', { dataset: dataset?.name ?? datasetId })}
        </strong>
        <span className="tw-view-meta">
          {t(
            'a PDF for each cargo of what was emitted until it was delivered; nothing is recorded until they are exported',
          )}
        </span>
      </div>
      <ErrorNote error={schema.error} />
      {columns !== null && form === null && (
        <div className="tw-empty">
          <p>{t('No step adds up what was emitted for each cargo yet.')}</p>
          <button
            type="button"
            data-testid={TID.statementsAddStep}
            disabled={project?.readOnly === true}
            onClick={() => openDialog({ kind: 'emissions', datasetId })}
          >
            {t('Emissions of LNG cargoes…')}
          </button>
        </div>
      )}
      {columns !== null && form !== null && (
        <>
          <Settings schema={columns} steps={steps} form={form} onChange={change} />
          <div className="tw-actions">
            <button
              type="button"
              className={current ? undefined : 'tw-primary'}
              data-testid={TID.statementsRun}
              disabled={busy || lack !== null}
              onClick={() => void makeStatements(engine, datasetId, statementSettings(form, null), t)}
            >
              {t('Work out the statements')}
            </button>
            <button
              type="button"
              className={current ? 'tw-primary' : undefined}
              data-testid={TID.statementsExport}
              disabled={!mayExport || busy || !current || stated.length === 0 || exported.state === 'running'}
              onClick={() => {
                const rows = stated.map((c) => c.row);
                const title = t(
                  'Export {count, plural, one {# emissions statement} other {# emissions statements}} of {dataset}',
                  { count: rows.length, dataset: dataset?.name ?? datasetId },
                );
                void startExport(engine, { datasetId, profile, statement: statementSettings(form, rows) }, title);
              }}
            >
              {exported.state === 'running'
                ? t('Exporting…')
                : made === null
                  ? t('Export statements (PDF)')
                  : t('Export {count, plural, one {# statement} other {# statements}} (PDF)', { count: stated.length })}
            </button>
            {busy && kept?.job != null && (
              <button type="button" onClick={() => void engine.cancelJob(kept.job?.jobId ?? '')}>
                {t('Cancel')}
              </button>
            )}
            {busy && (
              <span className="tw-muted" role="status">
                {t('Working out the statements…')}
              </span>
            )}
          </div>
          {lack !== null && <p className="tw-hint tw-pad">{lack}</p>}
          <ErrorNote error={kept?.error} />
          {made !== null && !busy && !current && (
            <p className="tw-hint tw-pad" role="note" data-testid={TID.statementsStale}>
              {changed
                ? t('The project has changed since these statements were worked out. Work them out again.')
                : t('These statements were worked out with other settings. Work them out again to use those above.')}
            </p>
          )}
        </>
      )}
      {exporting !== null && (
        <section className="tw-pad" aria-label={t('Export')}>
          <ExportStatus job={exported} brief />
          {exported.state === 'running' && (
            <button type="button" onClick={exported.cancel}>
              {t('Cancel')}
            </button>
          )}
        </section>
      )}
      {made !== null && form !== null && columns !== null && (
        <StatementResult
          engine={engine}
          made={made.statements}
          schema={columns}
          form={form}
          shown={kept?.shown ?? null}
          onShow={(row) => keepStatements(key, { shown: row })}
          onChoose={(without) => change({ without })}
        />
      )}
    </div>
  );
}

/** Who states the emissions, by which step, and the columns that say which cargo each row is. */
function Settings(p: {
  schema: TableSchema;
  steps: readonly Step[];
  form: StatementForm;
  onChange(patch: Partial<StatementForm>): void;
}): React.JSX.Element {
  const t = useT();
  const { schema, form, onChange } = p;
  const adding = emissionSteps(p.steps);
  const columns = sayingColumns(schema).map((c) => ({ value: c.id, label: withUnit(c.name, c.unit.value) }));
  return (
    <div className="tw-report-form tw-statement-form">
      <fieldset className="tw-compare-side">
        <legend>{t('Statements')}</legend>
        <div className="tw-form-grid">
          <label className="tw-field tw-field-wide">
            <span>{t('Stated by')}</span>
            <input
              data-testid={TID.statementsReporter}
              maxLength={MAX_STATEMENT_REPORTER}
              value={form.reporter}
              onChange={(e) => onChange({ reporter: e.target.value })}
            />
          </label>
          {adding.length > 1 && (
            <SelectField
              label={t('Figures of')}
              testId={TID.statementsStep}
              value={form.step}
              choices={adding.map(({ step, n }) => ({
                value: step.id,
                label: t('Step {n}: {columns}', { n, columns: step.columns.map((c) => c.name).join(', ') }),
              }))}
              empty={t('Choose a step')}
              onChange={(step) => onChange({ step })}
            />
          )}
        </div>
        <p className="tw-hint">
          {t('The company or the person who states the emissions. Every statement names them.')}
        </p>
      </fieldset>
      <fieldset className="tw-compare-side">
        <legend>{t('What each statement says of its cargo')}</legend>
        <div className="tw-form-grid">
          <SelectField
            label={t('Cargo')}
            testId={TID.statementsColumn('cargo')}
            value={form.cargo}
            choices={columns}
            empty={t('Choose a column')}
            onChange={(cargo) => onChange({ cargo })}
          />
          {CARGO_DETAILS.map((detail) => {
            const { [detail]: chosen, ...others } = form.details;
            return (
              <SelectField
                key={detail}
                label={t(DETAIL_LABELS[detail])}
                testId={TID.statementsColumn(detail)}
                value={chosen ?? ''}
                choices={columns}
                empty={t('Not stated')}
                optional
                onChange={(id) => onChange({ details: id === '' ? others : { ...others, [detail]: id } })}
              />
            );
          })}
        </div>
      </fieldset>
    </div>
  );
}
