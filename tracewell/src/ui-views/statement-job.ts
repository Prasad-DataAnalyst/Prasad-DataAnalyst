/**
 * Working out the emissions statements of a dataset's cargoes and opening their tab (SAD decision
 * D-57), which the Reports menu, the Export centre's card and the view share. The form and the latest
 * statements are kept while the session lasts, so that a look at a cell to correct loses neither.
 * Working them out records nothing, so every role may.
 */
import type { EngineClient } from '@tw/engine-api';
import type { DatasetId, EmissionStatements, StatementSettings } from '@tw/model';
import { toErrorData, useWorkbench, type Translate } from '@tw/ui-shell';
import { datasetKey, views, type KeptStatements } from './store';

const NOTHING: KeptStatements = { form: null, busy: false, job: null, made: null, error: null, shown: null };

/** Keeps a change of the statements kept under a `datasetKey`. */
export function keepStatements(key: string, patch: Partial<KeptStatements>): void {
  views.set(({ statements }) => ({
    statements: { ...statements, [key]: { ...NOTHING, ...statements[key], ...patch } },
  }));
}

/** Works the statements out and keeps them; the last ones stay when these cannot be made. */
export async function makeStatements(
  engine: EngineClient,
  datasetId: DatasetId,
  asked: StatementSettings,
  t: Translate,
): Promise<void> {
  const { project, trackJob } = useWorkbench.getState();
  if (project === null) return;
  const key = datasetKey(project.id, datasetId);
  const dataset = project.datasets.find((d) => d.id === datasetId)?.name ?? datasetId;
  keepStatements(key, { busy: true, job: null, error: null });
  try {
    const job = await engine.emissionStatements({ datasetId, settings: asked });
    trackJob(job, t('Emissions statements {dataset}', { dataset }));
    keepStatements(key, { job });
    const statements = await engine.awaitJob<EmissionStatements>(job);
    keepStatements(key, { busy: false, job: null, made: { statements, asked, at: project.auditHead } });
  } catch (e) {
    const error = toErrorData(e);
    keepStatements(key, { busy: false, job: null, error: error.code === 'CANCELLED' ? null : error });
  }
}

/** Opens the tab of a dataset's statements, which asks who states them before it makes any. */
export function openStatements(datasetId: DatasetId, t: Translate): void {
  const { project, openTab } = useWorkbench.getState();
  const dataset = project?.datasets.find((d) => d.id === datasetId);
  if (dataset === undefined) return;
  openTab({
    id: `statements-${datasetId}`,
    kind: 'statements',
    title: t('Emissions statements {dataset}', { dataset: dataset.name }),
    datasetId,
  });
}
