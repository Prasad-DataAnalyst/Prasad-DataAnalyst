/** The working and output views of a dataset state. */
import type { DatasetId } from '@tw/model';
import { buildOutputView, buildWorkingView, type JoinSource } from '@tw/steps';
import type { View } from '@tw/table';
import type { DatasetState, ProjectState } from './state';

export function workingView(ds: DatasetState): View {
  return buildWorkingView(ds.dataset, { overlay: ds.overlay, excluded: ds.excluded, steps: ds.steps, joins: ds.joins });
}

export function outputView(ds: DatasetState): View {
  return buildOutputView(ds.dataset, { overlay: ds.overlay, excluded: ds.excluded, steps: ds.steps, joins: ds.joins });
}

/** Another dataset of the project as a join reads it: its name and its output as it is now. */
export function joinSource(state: ProjectState, id: DatasetId): JoinSource | undefined {
  const ds = typeof id === 'string' ? state.datasets.get(id) : undefined;
  return ds === undefined ? undefined : { id: ds.id, name: ds.dataset.schema.name, view: outputView(ds) };
}

export function viewFor(ds: DatasetState, stage: 'working' | 'output'): View {
  return stage === 'working' ? workingView(ds) : outputView(ds);
}
