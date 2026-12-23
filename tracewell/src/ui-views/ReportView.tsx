/**
 * Reports › Daily or monthly report… (FR-EXP-02, SAD decision D-52): what each series of a dataset,
 * such as each well or meter, came to on a day with its month to date, or over a month. The engine
 * works the figures out as a job; the view proposes what to report, shows the figures, and exports
 * the report shown as an Excel workbook, which the engine works out again, writes and reads back.
 * Making a report records nothing, so every role may; an Analyst exports it.
 */
import type { EngineClient } from '@tw/engine-api';
import type { ColumnSchema, DatasetId, ExportResult, ReportBasis, Step, TableSchema } from '@tw/model';
import { msg, roleOf, useJob, useT, useWorkbench, type CentreViewProps } from '@tw/ui-shell';
import { ErrorNote } from './common';
import { ExportStatus, startExport } from './ExportCentreView';
import { datasetFor, useChangedSince, useEngineQuery, useProject } from './hooks';
import {
  basesFor,
  formOn,
  initialReport,
  isAsked,
  nextSeries,
  nextValue,
  proposedBasis,
  reportSettings,
  seriesChoices,
  shownOf,
  valueChoices,
  type ReportForm,
} from './report-form';
import { reportTitle, withUnit } from './report-format';
import { keepReport, makeReport } from './report-job';
import { ReportResult } from './ReportResult';
import { timeColumns } from './resample-form';
import { datasetKey, exportKey, useViews } from './store';
import { TID } from './testids';

const BASIS_LABELS: Readonly<Record<ReportBasis, string>> = {
  total: msg('Total'),
  mean: msg('Mean'),
  last: msg('Last value'),
};

export function ReportView(p: CentreViewProps): React.JSX.Element {
  const t = useT();
  const project = useProject();
  const datasetId = datasetFor(p.tab, project);
  if (datasetId === null) return <div className="tw-empty">{t('Import a file before making a report.')}</div>;
  return <DatasetReport key={datasetId} engine={p.engine} datasetId={datasetId} />;
}

function DatasetReport(p: { engine: EngineClient; datasetId: DatasetId }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const project = useProject();
  const dataset = project?.datasets.find((d) => d.id === datasetId);
  const steps = dataset?.steps ?? [];
  const key = datasetKey(project?.id, datasetId);
  const kept = useViews((s) => s.reports[key] ?? null);
  const made = kept?.made ?? null;
  const busy = kept?.busy === true;
  const schema = useEngineQuery(engine, `output:${datasetId}`, () => engine.getSchema(datasetId, 'output'), [
    'schema',
    'steps',
    'datasets',
  ]);
  const columns = schema.data;
  const proposed = columns === null ? null : initialReport(columns, steps);
  const own = kept?.form ?? null;
  const form = columns === null || proposed === null || own === null ? proposed : formOn(own, columns, proposed);

  const changed = useChangedSince(engine, made?.at ?? null);
  const asked = made !== null && form !== null && isAsked(form, made);
  const profile = 'production-report';
  const exporting = useViews((s) => s.exports[exportKey(project?.id, datasetId, profile)] ?? null);
  const exported = useJob<ExportResult>(exporting);
  const mayExport = useWorkbench((s) => s.project !== null && !s.project.readOnly && roleOf(s) === 'Analyst');

  return (
    <div className="tw-view tw-report-view" data-testid={TID.reportView}>
      <div className="tw-view-toolbar">
        <strong className="tw-view-title">{t('Report {dataset}', { dataset: dataset?.name ?? datasetId })}</strong>
        <span className="tw-view-meta">
          {t(
            'a day with its month to date, or a month, of every well or meter; nothing is recorded until it is exported',
          )}
        </span>
      </div>
      <ErrorNote error={schema.error} />
      {columns !== null && form === null && (
        <p className="tw-empty">{t('The output has no date column that says which day each row is of.')}</p>
      )}
      {columns !== null && form !== null && form.values.length === 0 && valueChoices(columns).length === 0 && (
        <p className="tw-empty">{t('The output has no number column to report.')}</p>
      )}
      {columns !== null && form !== null && valueChoices(columns).length > 0 && (
        <>
          <Settings
            schema={columns}
            steps={steps}
            form={form}
            lastDay={made?.report.lastDay ?? null}
            onChange={(f) => {
              keepReport(key, { form: f });
            }}
          />
          <div className="tw-actions">
            <button
              type="button"
              className={made === null || changed || !asked ? 'tw-primary' : undefined}
              data-testid={TID.reportRun}
              disabled={busy}
              onClick={() => void makeReport(engine, datasetId, reportSettings(form), t)}
            >
              {t('Make report')}
            </button>
            <button
              type="button"
              className={made === null || changed || !asked ? undefined : 'tw-primary'}
              data-testid={TID.reportExport}
              disabled={!mayExport || busy || made === null || changed || !asked || exported.state === 'running'}
              onClick={() => {
                if (made === null) return;
                const title = t('Export {report}', { report: reportTitle(made.report, t) });
                void startExport(engine, { datasetId, profile, report: made.report.settings }, title);
              }}
            >
              {exported.state === 'running' ? t('Exporting…') : t('Export to Excel')}
            </button>
            {busy && kept.job !== null && (
              <button type="button" onClick={() => void engine.cancelJob(kept.job?.jobId ?? '')}>
                {t('Cancel')}
              </button>
            )}
            {busy && (
              <span className="tw-muted" role="status">
                {t('Working out the report…')}
              </span>
            )}
          </div>
          <ErrorNote error={kept?.error} />
          {made !== null && !busy && (changed || !asked) && (
            <p className="tw-hint tw-pad" role="note" data-testid={TID.reportStale}>
              {changed
                ? t('The project has changed since this report was made. Make it again to include the change.')
                : t('This report was made with other settings. Make it again to use those above.')}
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
      {made !== null && <ReportResult report={made.report} />}
    </div>
  );
}

/** What the report is of: its day or month, and the output's columns it reads. */
function Settings(p: {
  schema: TableSchema;
  steps: readonly Step[];
  form: ReportForm;
  /** The last day with a row, once a report has found it. */
  lastDay: string | null;
  onChange(f: ReportForm): void;
}): React.JSX.Element {
  const t = useT();
  const { schema, steps, form, lastDay } = p;
  const change = (patch: Partial<ReportForm>) => {
    p.onChange({ ...form, ...patch });
  };
  const daily = form.period === 'day';
  const periods = [
    ['day', msg('A day, with its month to date')],
    ['month', msg('A month')],
  ] as const;
  return (
    <div className="tw-report-form">
      <div className="tw-report-side">
        <fieldset className="tw-compare-side">
          <legend>{t('Report of')}</legend>
          <div className="tw-choice-row">
            {periods.map(([period, label]) => (
              <label key={period} className="tw-radio">
                <input
                  type="radio"
                  name="tw-report-period"
                  data-testid={TID.reportPeriod(period)}
                  checked={form.period === period}
                  onChange={() => {
                    change({ period });
                  }}
                />{' '}
                {t(label)}
              </label>
            ))}
          </div>
          <label className="tw-field">
            <span>{daily ? t('Day') : t('Month')}</span>
            {daily ? (
              <input
                type="date"
                data-testid={TID.reportDay}
                value={shownOf(form, lastDay)}
                onChange={(e) => {
                  change({ day: e.target.value });
                }}
              />
            ) : (
              // Where a month has no field of its own, it is typed as text.
              <input
                type="month"
                placeholder="YYYY-MM"
                data-testid={TID.reportMonth}
                value={shownOf(form, lastDay)}
                onChange={(e) => {
                  change({ month: e.target.value });
                }}
              />
            )}
          </label>
          <p className="tw-hint">
            {daily
              ? t('Leave it empty for the last day with a row.')
              : t('Written as YYYY-MM. Leave it empty for the last month with a row.')}
          </p>
        </fieldset>
        <fieldset className="tw-compare-side">
          <legend>{t('Rows')}</legend>
          <label className="tw-field">
            <span>{t('The day of each row')}</span>
            <ColumnSelect
              testId={TID.reportDate}
              columns={timeColumns(schema)}
              value={form.date}
              onChange={(date) => {
                change({ date, series: form.series.filter((c) => c !== date) });
              }}
            />
          </label>
          <SeriesRows schema={schema} form={form} onChange={change} />
        </fieldset>
      </div>
      <fieldset className="tw-compare-side">
        <legend>{t('Values')}</legend>
        <ValueRows schema={schema} steps={steps} form={form} onChange={change} />
        <p className="tw-hint">
          {t(
            "A total adds up over the series and the days; a rate's adds up over the series, and over the days as its amount, such as MMscf for MMscf/d. A mean suits a pressure or a temperature, and the last value a stock or a counter.",
          )}
        </p>
      </fieldset>
    </div>
  );
}

function ColumnSelect(p: {
  testId: string;
  /** Its name, where no label holds it. */
  label?: string;
  columns: readonly ColumnSchema[];
  value: string;
  onChange(id: string): void;
}): React.JSX.Element {
  return (
    <select
      data-testid={p.testId}
      aria-label={p.label}
      value={p.value}
      onChange={(e) => {
        p.onChange(e.target.value);
      }}
    >
      {p.columns.map((c) => (
        <option key={c.id} value={c.id}>
          {withUnit(c.name, c.unit.value)}
        </option>
      ))}
    </select>
  );
}

function SeriesRows(p: {
  schema: TableSchema;
  form: ReportForm;
  onChange(patch: Partial<ReportForm>): void;
}): React.JSX.Element {
  const t = useT();
  const { series } = p.form;
  const next = nextSeries(p.schema, p.form);
  return (
    <div className="tw-conditions" role="group" aria-label={t('The columns that name each series')}>
      <span>{series.length === 0 ? t('Every row is of one series.') : t('Each series is named by')}</span>
      {series.map((id, i) => (
        <div key={i} className="tw-condition" role="group" aria-label={t('Series column {n}', { n: i + 1 })}>
          <ColumnSelect
            testId={TID.reportSeries(i)}
            label={t('Column')}
            columns={seriesChoices(p.schema, p.form.date)}
            value={id}
            onChange={(column) => {
              p.onChange({ series: series.map((c, j) => (j === i ? column : c)) });
            }}
          />
          <button
            type="button"
            aria-label={t('Remove series column {n}', { n: i + 1 })}
            onClick={() => {
              p.onChange({ series: series.filter((_, j) => j !== i) });
            }}
          >
            ✕
          </button>
        </div>
      ))}
      <button
        type="button"
        data-testid={TID.reportAddSeries}
        disabled={next === null}
        onClick={() => {
          if (next !== null) p.onChange({ series: [...series, next] });
        }}
      >
        {t('+ Add column')}
      </button>
    </div>
  );
}

function ValueRows(p: {
  schema: TableSchema;
  steps: readonly Step[];
  form: ReportForm;
  onChange(patch: Partial<ReportForm>): void;
}): React.JSX.Element {
  const t = useT();
  const { schema, steps } = p;
  const { values } = p.form;
  const choices = valueChoices(schema);
  const next = nextValue(schema, p.form, steps);
  const put = (i: number, value: ReportForm['values'][number]) => {
    p.onChange({ values: values.map((v, j) => (j === i ? value : v)) });
  };
  return (
    <div className="tw-conditions">
      {values.map((v, i) => {
        const column = choices.find((c) => c.id === v.column);
        return (
          <div key={i} className="tw-condition" role="group" aria-label={t('Value {n}', { n: i + 1 })}>
            <ColumnSelect
              testId={TID.reportValue(i, 'column')}
              label={t('Column')}
              columns={choices}
              value={v.column}
              onChange={(id) => {
                const c = choices.find((x) => x.id === id);
                if (c !== undefined) put(i, { column: id, as: proposedBasis(c, steps) });
              }}
            />
            <select
              aria-label={t('How it adds up')}
              data-testid={TID.reportValue(i, 'as')}
              value={v.as}
              onChange={(e) => {
                put(i, { column: v.column, as: e.target.value as ReportBasis });
              }}
            >
              {(column === undefined ? [v.as] : basesFor(column)).map((as) => (
                <option key={as} value={as}>
                  {t(BASIS_LABELS[as])}
                </option>
              ))}
            </select>
            <button
              type="button"
              aria-label={t('Remove value {n}', { n: i + 1 })}
              disabled={values.length === 1}
              onClick={() => {
                p.onChange({ values: values.filter((_, j) => j !== i) });
              }}
            >
              ✕
            </button>
          </div>
        );
      })}
      <button
        type="button"
        data-testid={TID.reportAddValue}
        disabled={next === null}
        onClick={() => {
          if (next !== null) p.onChange({ values: [...values, next] });
        }}
      >
        {t('+ Add value')}
      </button>
    </div>
  );
}
