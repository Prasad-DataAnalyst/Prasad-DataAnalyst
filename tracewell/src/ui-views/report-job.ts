/**
 * Working out a dataset's daily or monthly report and opening its tab (FR-EXP-02, SAD decision
 * D-52), which the Reports menu, the Export centre's card and the report view share. The form and
 * the latest report are kept while the session lasts, so a look at the data loses neither. Making a
 * report records nothing, so every role may.
 */
import type { EngineClient } from '@tw/engine-api';
import type { DatasetId, ProductionReport, ReportSettings } from '@tw/model';
import { toErrorData, useWorkbench, type Translate } from '@tw/ui-shell';
import { attempt } from './hooks';
import { initialReport, reportSettings } from './report-form';
import { datasetKey, views, type KeptReport } from './store';

const NOTHING: KeptReport = { form: null, busy: false, job: null, made: null, error: null };

/** Keeps a change of the report kept under a `datasetKey`. */
export function keepReport(key: string, patch: Partial<KeptReport>): void {
  views.set(({ reports }) => ({ reports: { ...reports, [key]: { ...NOTHING, ...reports[key], ...patch } } }));
}

/** Works a report out and keeps it; the last one made stays when this one cannot be. */
export async function makeReport(
  engine: EngineClient,
  datasetId: DatasetId,
  asked: ReportSettings,
  t: Translate,
): Promise<void> {
  const { project, trackJob } = useWorkbench.getState();
  if (project === null) return;
  const key = datasetKey(project.id, datasetId);
  const dataset = project.datasets.find((d) => d.id === datasetId)?.name ?? datasetId;
  keepReport(key, { busy: true, job: null, error: null });
  try {
    const job = await engine.productionReport({ datasetId, settings: asked });
    trackJob(job, t('Report {dataset}', { dataset }));
    keepReport(key, { job });
    const report = await engine.awaitJob<ProductionReport>(job);
    keepReport(key, { busy: false, job: null, made: { report, asked, at: project.auditHead } });
  } catch (e) {
    const error = toErrorData(e);
    keepReport(key, { busy: false, job: null, error: error.code === 'CANCELLED' ? null : error });
  }
}

/** Opens a dataset's report, and makes it as proposed when this session has nothing of it yet. */
export async function openReport(engine: EngineClient, datasetId: DatasetId, t: Translate): Promise<void> {
  const { project, openTab } = useWorkbench.getState();
  const dataset = project?.datasets.find((d) => d.id === datasetId);
  if (project === null || dataset === undefined) return;
  openTab({
    id: `report-${datasetId}`,
    kind: 'report',
    title: t('Report {dataset}', { dataset: dataset.name }),
    datasetId,
  });
  const key = datasetKey(project.id, datasetId);
  if (views.get().reports[key] !== undefined) return;
  keepReport(key, { busy: true });
  const schema = await attempt(() => engine.getSchema(datasetId, 'output'));
  const form = schema === null ? null : initialReport(schema, dataset.steps);
  if (form === null || form.values.length === 0) keepReport(key, { busy: false });
  else await makeReport(engine, datasetId, reportSettings(form), t);
}
