/**
 * The single reducer (SAD section 8.1): applied to each new audit entry during live operation and
 * to every entry when a project is opened. Because both paths run the same code, a replay that
 * reproduces the saved digests is a real proof that the history explains the data.
 *
 * A live job may already have done an entry's expensive part (the import, the check run) before
 * appending it; it hands that result over as `prepared` so it is not done twice. The result is
 * exactly what this reducer would compute, because the job computed it on the same state.
 */
import { applyOverrides, importSource, previewSource, type ImportOutcome, type ImportSpec } from '@tw/ingest';
import { bytesSource } from '@tw/io';
import { TECHNOLOGY_LIBRARY } from '@tw/methane';
import {
  EngineError,
  conventionsAgree,
  effectiveConventions,
  putInvestigation,
  putTechnology,
  recordedInvestigation,
  recordedTechnology,
  roleOfEntry,
  schemas,
  userDetection,
  type Assumption,
  type AttributionSettings,
  type AuditEntry,
  type AuditSeq,
  type BBox,
  type ByteSource,
  type CellValue,
  type ColumnOverride,
  type Contract,
  type Conventions,
  type DatasetPlace,
  type InstalledRulePack,
  type Investigation,
  type RulePack,
  type CrsRef,
  type Detection,
  type ExportRecord,
  type FormatOptions,
  type IssueDraft,
  type JsonValue,
  type MethaneTechnology,
  type OverridableProperty,
  type Recipe,
  type ReconciliationSettings,
  type RulePackRef,
  type StepInput,
  type UnitNames,
  type UserProfile,
  tx,
} from '@tw/model';
import { builtinRelease, FIRST_RELEASES, runRules, type BuiltinRelease } from '@tw/rules';
import { isWorkingStep, readJoin, type JoinSource } from '@tw/steps';
import { Overlay, RowSet } from '@tw/table';
import { FIRST_UNIT_NAMES } from '@tw/units';
import { mergeCheckRun } from './issues-state';
import { newDatasetState, type DatasetState, type ProjectState } from './state';
import { joinSource, workingView } from './views';

/** What a live job computed for the entry it is about to apply. */
export interface Prepared {
  datasetId: string;
  outcome?: ImportOutcome;
  drafts?: IssueDraft[];
}

export interface ReduceEnv {
  memoryBudgetBytes: number;
  signal: AbortSignal;
  prepared?: Prepared;
}

/** The packs a check run runs: the project's releases of the built-in packs, then the installed ones in install order. */
export function checkPacksOf(state: ProjectState): RulePack[] {
  return [...state.builtinPacks.map((r) => r.pack), ...state.installedPacks.map((i) => i.pack)];
}

/**
 * The releases of the built-in packs that entry `seq` names (SAD decision D-47). A project made with
 * a later version of Tracewell may name a release this one does not carry: it cannot be replayed.
 */
export function releasesNamed(refs: readonly RulePackRef[], seq: AuditSeq): BuiltinRelease[] {
  return refs.map((ref) => {
    const found = builtinRelease(ref);
    if (found === undefined) {
      throw new EngineError(
        'PROJECT_INVALID',
        tx`Entry ${seq} runs release ${ref.version} of the rule pack ${ref.id}, which this version of Tracewell does not carry.`,
        tx`Open the project with the version of Tracewell that saved it, or a later one.`,
      );
    }
    return found;
  });
}

/** The conventions a dataset works to: its contract's, else the project's (FR-CNV-02). */
export function conventionsOf(state: ProjectState, ds: DatasetState): Conventions {
  return effectiveConventions(state.conventions, state.contracts, ds.contract);
}

/**
 * The installed packs a dataset's check runs run (FR-CNV-02): those that state no conventions,
 * and those whose conventions the dataset's agree with.
 */
export function installedFor(state: ProjectState, ds: DatasetState): ProjectState['installedPacks'] {
  const conventions = conventionsOf(state, ds);
  return state.installedPacks.filter(
    (i) => i.pack.conventions === undefined || conventionsAgree(i.pack.conventions, conventions),
  );
}

/** The packs a dataset's check runs run: the project's releases of the built-in packs, then the installed ones that apply. */
export function packsFor(state: ProjectState, ds: DatasetState): RulePack[] {
  return [...state.builtinPacks.map((r) => r.pack), ...installedFor(state, ds).map((i) => i.pack)];
}

/** Which installed packs apply to each dataset, to tell when a change of conventions changes it. */
function applying(state: ProjectState): Map<string, string> {
  return new Map(
    [...state.datasets.values()].map((ds) => [
      ds.id,
      installedFor(state, ds)
        .map((i) => i.info.sha256)
        .join(','),
    ]),
  );
}

/** Runs the checks again on each dataset whose applying packs a change of conventions changed. */
async function recheckWhereChanged(state: ProjectState, before: Map<string, string>, seq: AuditSeq): Promise<void> {
  const after = applying(state);
  for (const ds of state.datasets.values()) {
    if (after.get(ds.id) !== before.get(ds.id)) await recheck(state, ds, seq);
  }
}

/** A contract set to `next`, or removed when `next` is null; a new one comes last. */
function putContract(state: ProjectState, name: string, next: Contract | null): void {
  const at = state.contracts.findIndex((c) => c.name === name);
  if (next === null) state.contracts = state.contracts.filter((c) => c.name !== name);
  else if (at < 0) state.contracts = [...state.contracts, next];
  else state.contracts = state.contracts.map((c, i) => (i === at ? next : c));
}

/** The library with the technology `from` named set to `to`, or removed when `to` is null. */
function setTechnology(state: ProjectState, from: JsonValue | undefined, to: JsonValue | undefined): void {
  const next = to === undefined || to === null ? null : recordedTechnology(to as unknown as MethaneTechnology);
  const id = next?.id ?? (from as unknown as MethaneTechnology).id;
  state.technologies = putTechnology(state.technologies, TECHNOLOGY_LIBRARY.technologies, id, next);
}

/** Puts `to` in place of the investigation `from` or `to` is of, or takes it away when `to` is null (FR-MET-09). */
function setInvestigation(state: ProjectState, from: JsonValue | undefined, to: JsonValue | undefined): void {
  const next = to === undefined || to === null ? null : recordedInvestigation(to as unknown as Investigation);
  const site = next?.site ?? (from as unknown as Investigation).site;
  state.investigations = putInvestigation(state.investigations, site, next);
}

const NEVER = new AbortController().signal;

/** Properties that only change how a column is read; anything else changes the rows themselves. */
export const COLUMN_PROPERTIES: ReadonlySet<OverridableProperty> = new Set([
  'name',
  'type',
  'unit',
  'role',
  'nullMarkers',
  'dateFormat',
  'timezone',
]);

/** True when an override of `property` reads the file into a different set of rows. */
export function changesRows(property: OverridableProperty): boolean {
  return !COLUMN_PROPERTIES.has(property) && property !== 'crs';
}

function dataset(state: ProjectState, id: string | undefined): DatasetState {
  const ds = id === undefined ? undefined : state.datasets.get(id);
  if (ds === undefined) {
    throw new EngineError(
      'NOT_FOUND',
      tx`There is no dataset ${String(id)} in this project.`,
      tx`Choose a listed dataset.`,
    );
  }
  return ds;
}

function payload<T>(e: AuditEntry): T {
  return e.payload as unknown as T;
}

function preparedFor(env: ReduceEnv, datasetId: string | undefined): Prepared | undefined {
  return env.prepared !== undefined && env.prepared.datasetId === datasetId ? env.prepared : undefined;
}

/** Runs every check on the dataset's working view, as a check run does. */
export function checkDrafts(
  state: ProjectState,
  ds: DatasetState,
  signal: AbortSignal,
  onProgress: (done: number, total: number) => void,
  pausePoint?: () => Promise<void>,
): Promise<IssueDraft[]> {
  return runRules(packsFor(state, ds), {
    view: workingView(ds),
    importNotes: ds.notes,
    assumptions: ds.assumptions,
    projectArea: state.projectArea,
    signal,
    onProgress,
    ...(pausePoint === undefined ? {} : { pausePoint }),
  });
}

/** Re-runs the checks after a change, once the user has run them on this dataset. */
export async function recheck(state: ProjectState, ds: DatasetState, seq: AuditSeq): Promise<void> {
  if (!ds.checked) return;
  mergeCheckRun(ds, await checkDrafts(state, ds, NEVER, () => undefined), seq);
}

export function originalSource(state: ProjectState, ds: DatasetState): ByteSource {
  const original = state.originals.get(ds.fileId);
  if (original === undefined) {
    throw new EngineError(
      'PROJECT_INVALID',
      tx`The original file of dataset ${ds.id} is missing.`,
      tx`Open the project from a complete .twp file.`,
    );
  }
  return bytesSource(original.bytes, original.info.name);
}

/** The spec after one override value, marked as the user's, set by audit entry `seq`. */
async function overrideSpec(
  state: ProjectState,
  ds: DatasetState,
  property: OverridableProperty,
  columnId: string | undefined,
  value: JsonValue,
  seq: AuditSeq,
  unitNames: UnitNames | undefined,
): Promise<ImportSpec> {
  if (property === 'crs') return { ...ds.spec, crs: userDetection(value as unknown as CrsRef, seq) };
  if (COLUMN_PROPERTIES.has(property)) {
    const o = { columnId: columnId as string, [property]: value } as ColumnOverride;
    const next = applyOverrides(ds.spec, [o]);
    const columns = next.columns.map((c) => {
      if (c.id !== columnId || property === 'name') return c;
      const d = (c as unknown as Record<string, Detection<unknown> | undefined>)[property];
      return d === undefined ? c : { ...c, [property]: userDetection(d.value, seq) };
    });
    return { ...next, columns, fileId: ds.spec.fileId };
  }
  // A reading option: plan the columns again with the new option.
  const options = withOption(ds.spec.options, property, value);
  const preview = await previewSource(originalSource(state, ds), {
    options,
    ...(unitNames === undefined ? {} : { unitNames }),
  });
  const planned = JSON.parse(JSON.stringify(preview.spec)) as Omit<ImportSpec, 'fileId'>;
  return { ...planned, fileId: ds.spec.fileId, datasetName: ds.spec.datasetName };
}

/**
 * What an override's entry, or its revert's, keeps of how the file was read (SAD decision D-53): the
 * columns planned with the new reading option, as an import's entry keeps its own, so that a replay
 * reads them as they were and never detects them again.
 */
interface RecordedReading {
  spec?: ImportSpec;
}

/** Reads the dataset again as audit entry `seq` says it should be read. */
export async function overrideOutcome(
  state: ProjectState,
  ds: DatasetState,
  o: {
    property: OverridableProperty;
    columnId: string | undefined;
    value: JsonValue;
    seq: AuditSeq;
    /** The plan the entry holds, when it is replayed. */
    recorded?: ImportSpec | undefined;
    unitNames?: UnitNames;
  },
  env: Pick<ReduceEnv, 'memoryBudgetBytes' | 'signal'>,
): Promise<ImportOutcome> {
  const spec = o.recorded ?? (await overrideSpec(state, ds, o.property, o.columnId, o.value, o.seq, o.unitNames));
  return importSource(originalSource(state, ds), ds.id, spec, {
    signal: env.signal,
    memoryBudgetBytes: env.memoryBudgetBytes,
    onProgress: () => undefined,
  });
}

export function withOption(options: FormatOptions, property: OverridableProperty, value: JsonValue): FormatOptions {
  if (options.format === 'csv' || options.format === 'tsv') {
    const csv = { ...options.csv };
    if (property === 'encoding') csv.encoding = value as typeof csv.encoding;
    else if (property === 'delimiter') csv.delimiter = value as typeof csv.delimiter;
    else if (property === 'decimalSeparator') csv.decimalSeparator = value as typeof csv.decimalSeparator;
    else if (property === 'headerRows') csv.headerRows = value as number;
    else if (property === 'skipLines') csv.skipLines = value as number;
    else throw unsupported(property, options.format);
    if (property === 'encoding') csv.bomLength = 0;
    return { ...options, csv };
  }
  if (options.format === 'xlsx') {
    const xlsx = { ...options.xlsx };
    if (property === 'sheet' || property === 'tableIndex') {
      if (property === 'sheet') xlsx.sheet = value as string;
      else xlsx.tableIndex = value as number;
      // A data start row of 0 asks for the table as layout detection finds it, whatever the
      // default preview chose (D-48). Sheets read as one stay so: the sheets with the new table's
      // columns are found again, the new sheet among them.
      xlsx.dataStartRow = 0;
    } else if (property === 'sheets') {
      // The sheets with the table's columns are found again as the file is read (D-48).
      if (value === null) delete xlsx.sheets;
      else xlsx.sheets = (value as string[]).slice();
    } else if (property === 'totals') {
      if (value === 'leave-out') xlsx.totals = 'leave-out';
      else delete xlsx.totals;
    } else {
      throw unsupported(property, options.format);
    }
    if (xlsx.sheets !== undefined) xlsx.sheets = [...new Set([xlsx.sheet, ...xlsx.sheets])];
    return { ...options, xlsx };
  }
  throw unsupported(property, options.format);
}

function unsupported(property: string, format: string): EngineError {
  return new EngineError(
    'INVALID_INPUT',
    tx`The setting "${property}" does not apply to ${format.toUpperCase()} files.`,
    tx`Choose a setting that applies to this file.`,
  );
}

function install(ds: DatasetState, outcome: ImportOutcome, rowsChange: boolean): void {
  ds.spec = outcome.spec;
  ds.dataset = outcome.dataset;
  ds.notes = outcome.notes;
  // A value the user set is never assumed, so the outcome's assumptions already leave it out.
  ds.assumptions = outcome.assumptions;
  if (rowsChange) {
    ds.overlay = new Overlay();
    ds.excluded = new RowSet(ds.dataset.rowCount);
    ds.excludedBy = new Map();
    ds.issues = new Map();
  }
}

/**
 * Applies the override `target` with `value`, as entry `e` records it: the override itself, or its
 * revert with the old value. An entry made before decision D-53 holds no plan of the columns, so
 * they are planned again, by the unit names there were then.
 */
async function applyOverride(
  state: ProjectState,
  e: AuditEntry,
  target: AuditEntry,
  value: JsonValue,
  env: ReduceEnv,
): Promise<void> {
  const ds = dataset(state, target.target.datasetId);
  const { property } = payload<{ property: OverridableProperty }>(target);
  const { columnId } = target.target;
  const recorded = (e.payload as unknown as RecordedReading | undefined)?.spec;
  const outcome =
    preparedFor(env, ds.id)?.outcome ??
    (await overrideOutcome(
      state,
      ds,
      { property, columnId, value, seq: e.seq, recorded, unitNames: FIRST_UNIT_NAMES },
      env,
    ));
  install(ds, outcome, changesRows(property));
  await recheck(state, ds, e.seq);
}

export async function applyEntry(state: ProjectState, e: AuditEntry, env: ReduceEnv): Promise<void> {
  switch (e.action) {
    case 'project.create': {
      const n = e.new as { name: string; unitSystem: 'SI' | 'Oilfield' };
      state.name = n.name;
      state.unitSystem = n.unitSystem;
      state.createdAt = e.at;
      const p = payload<{ profile: UserProfile; rulePacks?: RulePackRef[] }>(e);
      state.profile = p.profile;
      // A project made before decision D-47 records no releases: it ran the first ones.
      state.builtinPacks = p.rulePacks === undefined ? FIRST_RELEASES : releasesNamed(p.rulePacks, e.seq);
      return;
    }
    case 'source.add': {
      const p = payload<{ spec: ImportSpec; mediaType: string }>(e);
      const id = e.target.datasetId as string;
      const original = state.originals.get(p.spec.fileId);
      if (original === undefined) {
        throw new EngineError(
          'PROJECT_INVALID',
          tx`The original file ${p.spec.fileName} is missing.`,
          tx`Open the project from a complete .twp file.`,
        );
      }
      if (original.info.addedSeq === 0) original.info = { ...original.info, addedSeq: e.seq };
      const outcome =
        preparedFor(env, id)?.outcome ??
        (await importSource(bytesSource(original.bytes, p.spec.fileName), id, p.spec, {
          signal: env.signal,
          memoryBudgetBytes: env.memoryBudgetBytes,
          onProgress: () => undefined,
        }));
      state.datasets.set(id, newDatasetState(id, outcome.spec, outcome.dataset, outcome.notes, outcome.assumptions));
      state.nextDataset = Math.max(state.nextDataset, Number(id.slice(1)) + 1);
      return;
    }
    case 'detection.assume': {
      dataset(state, e.target.datasetId).assumptions = payload<{ assumptions: Assumption[] }>(e).assumptions;
      return;
    }
    case 'detection.override':
      await applyOverride(state, e, e, e.new as JsonValue, env);
      return;
    case 'check.run': {
      const ds = dataset(state, e.target.datasetId);
      ds.checked = true;
      ds.checkPacks = payload<{ packs: RulePackRef[] }>(e).packs;
      for (const ref of ds.checkPacks) {
        if (!state.rulePacks.some((r) => r.id === ref.id && r.version === ref.version)) state.rulePacks.push(ref);
      }
      const drafts = preparedFor(env, ds.id)?.drafts;
      if (drafts === undefined) await recheck(state, ds, e.seq);
      else mergeCheckRun(ds, drafts, e.seq);
      return;
    }
    case 'cell.edit': {
      const ds = dataset(state, e.target.datasetId);
      ds.overlay.set(e.target.rowId as number, e.target.columnId as string, e.new as CellValue, e.seq);
      await recheck(state, ds, e.seq);
      return;
    }
    case 'issue.accept': {
      const ds = dataset(state, e.target.datasetId);
      const st = ds.issues.get(e.target.issueId as string);
      if (st === undefined) return;
      const rows = payload<{ rows: number[] | 'all' }>(e).rows;
      if (rows === 'all' || st.draft.scope !== 'rows') st.acceptedWhole = true;
      for (const r of rows === 'all' ? st.current.toArray() : rows) {
        st.accepted.add(r);
        st.decidedBy.set(r, e.seq);
      }
      return;
    }
    case 'rows.exclude': {
      const ds = dataset(state, e.target.datasetId);
      for (const r of payload<{ rows: number[] }>(e).rows) {
        ds.excluded.add(r);
        ds.excludedBy.set(r, e.seq);
      }
      await recheck(state, ds, e.seq);
      return;
    }
    case 'issue.comment': {
      const ds = dataset(state, e.target.datasetId);
      const st = ds.issues.get(e.target.issueId as string);
      const by = e.actor.kind === 'user' ? e.actor.name : `system (${e.actor.component})`;
      st?.comments.push({ seq: e.seq, at: e.at, by, text: e.new as string });
      return;
    }
    case 'issue.assign': {
      const st = dataset(state, e.target.datasetId).issues.get(e.target.issueId as string);
      if (st !== undefined) st.assignee = (e.new as string | null) ?? null;
      return;
    }
    // A sign-off changes nothing in the project's state: its stamps are read from the log (signOffsOf).
    case 'dataset.signoff':
      return;
    case 'step.apply': {
      const ds = dataset(state, e.target.datasetId);
      const input = e.new as unknown as StepInput;
      const id = e.target.stepId as string;
      // A join keeps the other dataset's output as it is now, so replaying the log rebuilds it alike.
      if (input.kind === 'join') {
        const other = joinSource(state, dataset(state, input.datasetId).id) as JoinSource;
        ds.joins.set(id, readJoin(input, other));
      }
      ds.steps.push({ ...input, id, seq: e.seq });
      state.nextStep = Math.max(state.nextStep, Number(id.slice(1)) + 1);
      if (isWorkingStep(input)) await recheck(state, ds, e.seq);
      return;
    }
    case 'step.remove': {
      const ds = dataset(state, e.target.datasetId);
      const removed = ds.steps.find((s) => s.id === e.target.stepId);
      ds.steps = ds.steps.filter((s) => s.id !== e.target.stepId);
      if (removed !== undefined && isWorkingStep(removed)) await recheck(state, ds, e.seq);
      return;
    }
    case 'entry.revert':
      await applyRevert(state, e, env);
      return;
    case 'project.area': {
      state.projectArea = e.new as BBox | null;
      for (const ds of state.datasets.values()) await recheck(state, ds, e.seq);
      return;
    }
    case 'project.conventions': {
      const before = applying(state);
      state.conventions = structuredClone(e.new) as unknown as Conventions;
      await recheckWhereChanged(state, before, e.seq);
      return;
    }
    case 'contract.set': {
      const before = applying(state);
      const next = structuredClone(e.new) as unknown as Contract | null;
      putContract(state, next?.name ?? (e.old as unknown as Contract).name, next);
      await recheckWhereChanged(state, before, e.seq);
      return;
    }
    case 'dataset.contract': {
      const before = applying(state);
      dataset(state, e.target.datasetId).contract = e.new as string | null;
      await recheckWhereChanged(state, before, e.seq);
      return;
    }
    case 'dataset.place':
      // Where a dataset sits changes no value and no check (FR-PRJ-05).
      dataset(state, e.target.datasetId).place = structuredClone(e.new) as unknown as DatasetPlace | null;
      return;
    case 'dataset.methane':
      // A methane role changes no value and no check; the hierarchy is read when asked for (FR-MET-02).
      // Entries of protocol 0.26 have no rate, uncertainty, time or hours columns, and entries
      // before 0.32 no wind direction column: they read as unset.
      dataset(state, e.target.datasetId).methaneRole = roleOfEntry(e.new ?? null);
      return;
    case 'project.technology':
      // The technology library changes no value and no check (FR-MET-01).
      setTechnology(state, e.old, e.new);
      return;
    case 'project.reconciliation':
      // The settings change no value and no check: a reconciliation reads them when it runs.
      state.reconciliation = structuredClone(e.new) as unknown as ReconciliationSettings | null;
      return;
    case 'project.investigation':
      // An investigation changes no value and no check: a reconciliation reads its adjustment (FR-MET-09).
      setInvestigation(state, e.old, e.new);
      return;
    case 'project.attribution':
      // The settings change no value and no check: an attribution reads them when it runs (FR-MET-03).
      state.attribution = structuredClone(e.new) as unknown as AttributionSettings | null;
      return;
    case 'rulepack.install': {
      const info = structuredClone(e.new) as unknown as InstalledRulePack;
      const parsed = schemas.rulePack.safeParse(payload<{ pack: unknown }>(e).pack);
      if (!parsed.success) {
        throw new EngineError(
          'INTERNAL',
          tx`The rule-pack ${info.id} ${info.version} recorded in entry ${e.seq} does not follow the rule-pack format.`,
          tx`Open the project file this project was saved as, or install the rule-pack again.`,
        );
      }
      state.packsBySha.set(info.sha256, parsed.data);
      state.installedPacks = [
        ...state.installedPacks.filter((i) => i.info.id !== info.id),
        { info, pack: parsed.data },
      ];
      return;
    }
    case 'rulepack.update':
      // Later check runs, and the checks a later change runs again, run the new releases (D-47).
      state.builtinPacks = releasesNamed(e.new as unknown as RulePackRef[], e.seq);
      return;
    case 'export.create': {
      state.exports.push(payload<{ record: ExportRecord }>(e).record);
      return;
    }
    case 'project.save': {
      state.lastSavedAt = e.at;
      state.lastSavedSeq = e.seq;
      return;
    }
    case 'recipe.apply': {
      const { recipe } = payload<{ recipe: Recipe }>(e);
      dataset(state, e.target.datasetId).recipe = {
        id: recipe.id,
        name: recipe.name,
        version: recipe.version,
        baseline: recipe.baseline,
        export: recipe.export,
      };
      return;
    }
  }
}

async function applyRevert(state: ProjectState, e: AuditEntry, env: ReduceEnv): Promise<void> {
  const target = state.log.get(e.target.seq as number);
  if (target === undefined) return;
  state.reverted.add(target.seq);
  switch (target.action) {
    case 'cell.edit': {
      const ds = dataset(state, target.target.datasetId);
      const r = target.target.rowId as number;
      const c = target.target.columnId as string;
      const previous = payload<{ previousEditSeq: number | null }>(target).previousEditSeq;
      if (previous === null) ds.overlay.delete(r, c);
      else ds.overlay.set(r, c, target.old as CellValue, e.seq);
      await recheck(state, ds, e.seq);
      return;
    }
    case 'issue.accept': {
      const ds = dataset(state, target.target.datasetId);
      const st = ds.issues.get(target.target.issueId as string);
      if (st === undefined) return;
      st.acceptedWhole = false;
      for (const [r, seq] of [...st.decidedBy]) {
        if (seq !== target.seq) continue;
        st.accepted.delete(r);
        st.decidedBy.delete(r);
      }
      return;
    }
    case 'rows.exclude': {
      const ds = dataset(state, target.target.datasetId);
      for (const r of payload<{ rows: number[] }>(target).rows) {
        if (ds.excludedBy.get(r) !== target.seq) continue;
        ds.excluded.delete(r);
        ds.excludedBy.delete(r);
      }
      await recheck(state, ds, e.seq);
      return;
    }
    case 'step.apply': {
      const ds = dataset(state, target.target.datasetId);
      ds.steps = ds.steps.filter((s) => s.id !== target.target.stepId);
      await recheck(state, ds, e.seq);
      return;
    }
    case 'detection.override':
      await applyOverride(state, e, target, target.old as JsonValue, env);
      return;
    case 'project.area': {
      state.projectArea = target.old as BBox | null;
      for (const ds of state.datasets.values()) await recheck(state, ds, e.seq);
      return;
    }
    case 'project.conventions': {
      const before = applying(state);
      state.conventions = structuredClone(target.old) as unknown as Conventions;
      await recheckWhereChanged(state, before, e.seq);
      return;
    }
    case 'contract.set': {
      const before = applying(state);
      const old = structuredClone(target.old) as unknown as Contract | null;
      putContract(state, old?.name ?? (target.new as unknown as Contract).name, old);
      await recheckWhereChanged(state, before, e.seq);
      return;
    }
    case 'dataset.contract': {
      const before = applying(state);
      dataset(state, target.target.datasetId).contract = target.old as string | null;
      await recheckWhereChanged(state, before, e.seq);
      return;
    }
    case 'dataset.place':
      dataset(state, target.target.datasetId).place = structuredClone(target.old) as unknown as DatasetPlace | null;
      return;
    case 'dataset.methane':
      dataset(state, target.target.datasetId).methaneRole = roleOfEntry(target.old ?? null);
      return;
    case 'project.technology':
      setTechnology(state, target.new, target.old);
      return;
    case 'project.reconciliation':
      state.reconciliation = structuredClone(target.old) as unknown as ReconciliationSettings | null;
      return;
    case 'project.investigation':
      setInvestigation(state, target.new, target.old);
      return;
    case 'project.attribution':
      state.attribution = structuredClone(target.old) as unknown as AttributionSettings | null;
      return;
    default:
      return;
  }
}
