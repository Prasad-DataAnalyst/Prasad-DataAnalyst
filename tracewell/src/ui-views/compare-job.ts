/**
 * Comparing two datasets in the Compare tab (FR-AUD-05, SAD decisions D-19 and D-55). What was chosen
 * and what the latest comparison found are kept while the tab is open, so a look at the data loses
 * neither: a slip the comparison shows is corrected in the grid, and the two compared again. Comparing
 * records nothing, so every role may.
 */
import type { EngineClient } from '@tw/engine-api';
import type { CompareRequest, Comparison, DatasetId, ProjectId } from '@tw/model';
import { useWorkbench, type Translate } from '@tw/ui-shell';
import type { CompareChoices } from './compare-form';
import { attempt } from './hooks';
import { views, type KeptComparison } from './store';

const TAB = 'compare';
const NOTHING: KeptComparison = { chosen: null, busy: false, made: null };

/** Keeps a change of what a project's Compare tab holds. */
export function keepComparison(projectId: ProjectId, patch: Partial<KeptComparison>): void {
  views.set(({ comparisons }) => ({
    comparisons: { ...comparisons, [projectId]: { ...NOTHING, ...comparisons[projectId], ...patch } },
  }));
}

/** Compares as asked and keeps what it found; the latest comparison stays when this one cannot be made. */
export async function makeComparison(
  engine: EngineClient,
  asked: CompareRequest,
  chosen: CompareChoices,
  t: Translate,
): Promise<void> {
  const { project, trackJob } = useWorkbench.getState();
  if (project === null) return;
  keepComparison(project.id, { chosen, busy: true });
  const result = await attempt(async () => {
    const job = await engine.compareDatasets(asked);
    trackJob(job, t('Compare'));
    return engine.awaitJob<Comparison>(job);
  });
  keepComparison(project.id, {
    busy: false,
    ...(result === null ? {} : { made: { result, asked, at: project.auditHead } }),
  });
}

/** Brings the Compare tab to the front; one opened anew starts with what suits the dataset at hand. */
export function openComparison(datasetId: DatasetId | null, t: Translate): void {
  const { project, tabs, openTab } = useWorkbench.getState();
  if (project !== null && !tabs.some((x) => x.id === TAB)) keepComparison(project.id, NOTHING);
  openTab({ id: TAB, kind: 'compare', title: t('Compare'), ...(datasetId === null ? {} : { datasetId }) });
}
