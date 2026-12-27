/**
 * What the views share to ask the engine: queries that refresh when the project changes, the preview
 * of a step while it is typed, and applying one.
 */
import { useEffect, useRef, useState } from 'react';
import type { EngineClient, EngineEvent } from '@tw/engine-api';
import {
  NO_CONVENTIONS,
  effectiveConventions,
  type Conventions,
  type DatasetId,
  type EngineErrorData,
  type ProjectSummary,
  type StepInput,
  type StepPreview,
  type StepResult,
} from '@tw/model';
import { toErrorData, useWorkbench, type CentreTab } from '@tw/ui-shell';
import { heldRedo, unchangedSince } from './redo';
import { views } from './store';

type Change = Extract<EngineEvent, { type: 'project.changed' }>['what'][number];

/** A counter that moves on whenever the project changes in one of the watched ways. */
export function useChangeVersion(engine: EngineClient, watch: readonly Change[], datasetId?: DatasetId): number {
  const [version, setVersion] = useState(0);
  const latest = useRef({ watch, datasetId });
  useEffect(() => {
    latest.current = { watch, datasetId };
  });
  useEffect(
    () =>
      engine.onEvent((e) => {
        if (e.type !== 'project.changed') return;
        const { watch: w, datasetId: d } = latest.current;
        if (d !== undefined && e.datasetId !== undefined && e.datasetId !== d) return;
        if (e.what.some((x) => w.includes(x))) setVersion((v) => v + 1);
      }),
    [engine],
  );
  return version;
}

export interface Query<T> {
  data: T | null;
  error: EngineErrorData | null;
  loading: boolean;
}

/**
 * Runs `fetch` whenever `key` or the change version moves on. While a refresh for the same key is
 * running the previous data stays on screen, so a grid or list does not flicker on every change.
 */
export function useEngineQuery<T>(
  engine: EngineClient,
  key: string | null,
  fetch: () => Promise<T>,
  watch: readonly Change[] = ['project', 'datasets', 'schema', 'issues', 'audit', 'steps', 'exports'],
): Query<T> {
  const version = useChangeVersion(engine, watch);
  const fetchRef = useRef(fetch);
  useEffect(() => {
    fetchRef.current = fetch;
  });
  const [result, setResult] = useState<{
    key: string;
    version: number;
    data: T | null;
    error: EngineErrorData | null;
  } | null>(null);
  useEffect(() => {
    if (key === null) return;
    let live = true;
    fetchRef.current().then(
      (data) => live && setResult({ key, version, data, error: null }),
      (e: unknown) => live && setResult({ key, version, data: null, error: toErrorData(e) }),
    );
    return () => {
      live = false;
    };
  }, [key, version]);
  if (key === null || result === null || result.key !== key) return { data: null, error: null, loading: key !== null };
  return { data: result.data, error: result.error, loading: result.version !== version };
}

export function useProject(): ProjectSummary | null {
  return useWorkbench((s) => s.project);
}

/** The conventions a dataset works to: its contract's where it is under one and it sets them, else the project's. */
export function useConventions(datasetId: DatasetId): Conventions {
  const project = useProject();
  if (project === null) return NO_CONVENTIONS;
  const contract = project.datasets.find((d) => d.id === datasetId)?.contract ?? null;
  return effectiveConventions(project.conventions, project.contracts, contract);
}

/** The dataset a view is about: its tab's dataset, else the selected one, else the first. */
export function datasetFor(tab: CentreTab | undefined, project: ProjectSummary | null): DatasetId | null {
  if (tab?.datasetId !== undefined) return tab.datasetId;
  const s = useWorkbench.getState().selection;
  if ('datasetId' in s && s.datasetId !== undefined) return s.datasetId;
  return project?.datasets[0]?.id ?? null;
}

/** Runs an engine call and shows its error in the shell's error banner instead of throwing. */
export async function attempt<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    useWorkbench.getState().showError(null);
    return await run();
  } catch (e) {
    useWorkbench.getState().showError(toErrorData(e));
    return null;
  }
}

/** Applies a step as a job, waits for it and reports a failure in the shell's error banner. */
export async function applyStep(
  engine: EngineClient,
  datasetId: DatasetId,
  s: StepInput,
  reason: string,
  label: string,
): Promise<boolean> {
  const store = useWorkbench.getState();
  try {
    store.showError(null);
    const handle = await engine.applyStep(datasetId, s, reason);
    store.trackJob(handle, label);
    await engine.awaitJob<StepResult>(handle);
    return true;
  } catch (e) {
    useWorkbench.getState().showError(toErrorData(e));
    return false;
  }
}

/** The columns of a dataset's working table or output, read again when its steps change. */
export function useSchema(engine: EngineClient, datasetId: DatasetId, stage: 'working' | 'output') {
  return useEngineQuery(engine, `${stage}:${datasetId}`, () => engine.getSchema(datasetId, stage), [
    'schema',
    'steps',
    'datasets',
  ]);
}

/** Debounced engine preview of a step, so typing does not flood the engine. */
export function useStepPreview(engine: EngineClient, datasetId: DatasetId, step: StepInput | null): StepPreview | null {
  const [preview, setPreview] = useState<{ key: string; value: StepPreview } | null>(null);
  const key = step === null ? null : JSON.stringify(step);
  useEffect(() => {
    if (key === null || step === null) return;
    let live = true;
    const timer = setTimeout(() => {
      engine.previewStep(datasetId, step).then(
        (value) => live && setPreview({ key, value }),
        (e: unknown) =>
          live && setPreview({ key, value: { ok: false, error: toErrorData(e), description: '', sample: [] } }),
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // `key` stands for `step`, whose identity changes on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, datasetId, key]);
  return preview !== null && preview.key === key ? preview.value : null;
}

/**
 * Keeps a redo offered while the log only saves and exports (decision D-28): when the head of the
 * log moves on, checks what was added and moves the redo stack on with it. It never ends a stack;
 * one the log has passed is not offered, and the next undo starts afresh.
 */
export function useRedoWatch(engine: EngineClient): void {
  const head = useWorkbench((s) => (s.project === null ? '' : `${s.project.id}:${s.project.auditHead.seq}`));
  useEffect(() => {
    const stack = views.get().redo;
    const project = useWorkbench.getState().project;
    if (head === '' || stack === null || project === null || stack.validAt === project.auditHead.seq) return;
    let live = true;
    heldRedo(engine, stack, project.id).then(
      (held) => {
        // An undo or a redo that replaced the stack meanwhile knows better.
        if (live && held !== null && views.get().redo === stack) views.set({ redo: held });
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [engine, head]);
}

/**
 * Whether the project has changed since a head of its log, saves and exports aside, so that figures
 * worked out then are out of date. False while the log is being looked at.
 */
export function useChangedSince(engine: EngineClient, at: ProjectSummary['auditHead'] | null): boolean {
  const head = useWorkbench((s) => s.project?.auditHead.hash ?? null);
  const moved = at !== null && head !== null && head !== at.hash;
  const since = useEngineQuery(
    engine,
    moved ? `since:${at.hash}:${head}` : null,
    () => engine.listAudit({ fromSeq: at?.seq ?? 0, order: 'asc', limit: 1000 }),
    [],
  ).data;
  return moved && since !== null && !unchangedSince(at, since);
}
