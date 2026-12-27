/**
 * Decision validation: every review action is checked here before anything is written. A valid
 * decision becomes one audit draft (bulk actions are one entry, never one per row).
 */
import { cellParser } from '@tw/ingest';
import {
  ASSIGNEE_MAX_LENGTH,
  EngineError,
  MAX_CONTRACT_NAME,
  MAX_PLACE_NAME,
  MAX_TECHNOLOGIES,
  TECHNOLOGY_ID,
  MIN_REASON_LENGTH,
  SIGN_OFF_STATUSES,
  signOffsOf,
  canonicalJson,
  conventionsProblem,
  effectiveConventions,
  METHANE_ROLE_COLUMNS,
  methaneRoleProblem,
  reconciliationProblem,
  recordedReconciliation,
  attributionProblem,
  recordedAttribution,
  investigationProblem,
  recordedInvestigation,
  MAX_INVESTIGATIONS,
  MAX_SITE_NAME,
  recordedRole,
  roleColumnIds,
  roleOfEntry,
  recordedTechnology,
  technologyProblem,
  isDateCell,
  isDateTimeCell,
  isGeometryCell,
  type AuditDraft,
  type AuditEntry,
  type BBox,
  type CellValue,
  type ColumnId,
  type ColumnSchema,
  type Contract,
  type Conventions,
  type DatasetId,
  type DatasetPlace,
  type Decision,
  type Investigation,
  type JsonValue,
  type LogicalType,
  type MethaneRole,
  type MethaneRoleColumn,
  type MethaneTechnology,
  type Msg,
  type OverridableProperty,
  type RunCondition,
  tx,
  typeWord,
} from '@tw/model';
import { LATEST_RELEASES } from '@tw/rules';
import { buildOutputView, buildWorkingView, conventionClash } from '@tw/steps';
import { locator } from '@tw/table';
import { getUnit } from '@tw/units';
import { COLUMN_PROPERTIES, changesRows, withOption } from './reducer';
import type { DatasetState, IssueState, ProjectState } from './state';
import { workingView } from './views';

const REVERTIBLE = new Set([
  'cell.edit',
  'issue.accept',
  'rows.exclude',
  'step.apply',
  'detection.override',
  'project.area',
  'project.conventions',
  'contract.set',
  'dataset.contract',
  'dataset.place',
  'dataset.methane',
  'project.technology',
  'project.reconciliation',
  'project.investigation',
  'project.attribution',
]);
const LOGICAL_TYPES = new Set<LogicalType>(['string', 'integer', 'number', 'boolean', 'date', 'datetime', 'geometry']);
const ROLES = new Set([
  'measure',
  'id',
  'time',
  'latitude',
  'longitude',
  'easting',
  'northing',
  'geometry',
  'unit',
  'text',
  'quality',
]);

export function reasonLength(text: string): number {
  return text.replace(/\s/g, '').length;
}

export function requireReason(reason: string | undefined): string {
  const text = (reason ?? '').trim();
  if (reasonLength(text) < MIN_REASON_LENGTH) {
    throw new EngineError(
      'REASON_REQUIRED',
      tx`A reason of at least ${MIN_REASON_LENGTH} characters is required; it is recorded in the audit log.`,
      tx`Say briefly why, for example "Re-sent value; the field sheet confirms 1205.3".`,
    );
  }
  return text;
}

export function datasetOf(state: ProjectState, id: string): DatasetState {
  const ds = state.datasets.get(id);
  if (ds === undefined)
    throw new EngineError('NOT_FOUND', tx`There is no dataset ${id} in this project.`, tx`Choose a listed dataset.`, {
      datasetId: id,
    });
  return ds;
}

export function issueOf(state: ProjectState, issueId: string): { ds: DatasetState; st: IssueState } {
  for (const ds of state.datasets.values()) {
    const st = ds.issues.get(issueId);
    if (st !== undefined) return { ds, st };
  }
  throw new EngineError(
    'NOT_FOUND',
    tx`There is no issue ${issueId}.`,
    tx`Refresh the issues list and choose a listed issue.`,
    { issueId },
  );
}

function fits(v: CellValue, type: LogicalType): boolean {
  if (v === null) return true;
  switch (type) {
    case 'string':
      return typeof v === 'string';
    case 'integer':
      return typeof v === 'number' && Number.isInteger(v);
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'boolean':
      return typeof v === 'boolean';
    case 'date':
      return isDateCell(v);
    case 'datetime':
      return isDateTimeCell(v);
    case 'geometry':
      return isGeometryCell(v);
  }
}

/** How to enter a value of each type, for the fix of a refused edit; each a whole message to translate. */
const EXAMPLES: Record<LogicalType, Msg> = {
  string: tx`Enter any text.`,
  integer: tx`Enter a whole number such as 42.`,
  number: tx`Enter a number such as 1205.3.`,
  boolean: tx`Enter true or false.`,
  date: tx`Enter a date such as 2026-01-31.`,
  datetime: tx`Enter a date and time such as 2026-01-31T06:00:00Z.`,
  geometry: tx`Enter a GeoJSON geometry.`,
};

function editDraft(state: ProjectState, d: Extract<Decision, { kind: 'edit_cell' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const ds = datasetOf(state, d.datasetId);
  if (!Number.isSafeInteger(d.rowId) || d.rowId < 0 || d.rowId >= ds.dataset.rowCount) {
    throw new EngineError(
      'NOT_FOUND',
      tx`Dataset ${ds.id} has no row ${d.rowId}.`,
      tx`Choose a row shown in the data grid.`,
      { rowId: d.rowId },
    );
  }
  const plan = ds.spec.columns.find((c) => c.id === d.columnId);
  if (plan === undefined) {
    const derived = workingView(ds).schema.columns.some((c) => c.id === d.columnId);
    throw derived
      ? new EngineError(
          'INVALID_INPUT',
          tx`A converted column is calculated from its source and cannot be edited.`,
          tx`Edit the value in the source column instead.`,
          { columnId: d.columnId },
        )
      : new EngineError('NOT_FOUND', tx`Dataset ${ds.id} has no column ${d.columnId}.`, tx`Choose a listed column.`, {
          columnId: d.columnId,
        });
  }
  const type = plan.type.value;
  // A caller outside TypeScript can send anything, and an edit that names no value is not one that
  // empties the cell.
  const input: unknown = d.value;
  const named =
    typeof input === 'object' &&
    input !== null &&
    ('text' in input ? typeof input.text === 'string' : 'value' in input);
  if (!named) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The edit gives no value for ${plan.name}.`,
      tx`Give the new value as text or as a typed value.`,
      { columnId: plan.id },
    );
  }
  let value: CellValue;
  if ('text' in d.value) {
    const parsed = cellParser(plan, ds.spec.options)(d.value.text);
    if (!parsed.ok) {
      throw new EngineError(
        'INVALID_INPUT',
        tx`"${d.value.text}" is not a valid ${typeWord(type)} value for ${plan.name}.`,
        EXAMPLES[type],
        {
          columnId: plan.id,
        },
      );
    }
    value = parsed.value;
  } else {
    value = d.value.value;
    if (!fits(value, type)) {
      throw new EngineError(
        'INVALID_INPUT',
        tx`The value does not fit ${plan.name}, which holds ${typeWord(type)} values.`,
        EXAMPLES[type],
        { columnId: plan.id },
      );
    }
  }
  const view = workingView(ds);
  const old = view.value(d.rowId, d.columnId);
  const previous = ds.overlay.get(d.rowId, d.columnId);
  return {
    action: 'cell.edit',
    target: {
      datasetId: ds.id,
      rowId: d.rowId,
      columnId: d.columnId,
      locator: locator(ds.dataset.schema, ds.dataset.srcLoc(d.rowId), plan),
      ...(d.issueId === undefined ? {} : { issueId: d.issueId }),
    },
    old: old as JsonValue,
    new: value as JsonValue,
    reason,
    payload: { previousEditSeq: previous?.seq ?? null },
  };
}

function openRows(st: IssueState, ds: DatasetState): number[] {
  return st.current.minus(ds.excluded).minus(st.accepted).toArray();
}

function acceptDraft(state: ProjectState, d: Extract<Decision, { kind: 'accept_issue' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const { ds, st } = issueOf(state, d.issueId);
  let rows: number[] | 'all';
  if (st.draft.scope !== 'rows') {
    if (!st.present || st.acceptedWhole)
      throw new EngineError('INVALID_INPUT', tx`This issue is not open.`, tx`Choose an open issue.`);
    rows = 'all';
  } else {
    const open = new Set(openRows(st, ds));
    rows = d.rows === 'all' ? [...open] : [...new Set(d.rows)].sort((a, b) => a - b);
    const notOpen = rows.filter((r) => !open.has(r));
    if (notOpen.length > 0) {
      throw new EngineError(
        'INVALID_INPUT',
        tx`Rows ${notOpen.slice(0, 5).join(', ')} are not open in this issue.`,
        tx`Choose rows the issue currently flags.`,
        { rows: notOpen.slice(0, 20) },
      );
    }
    if (rows.length === 0)
      throw new EngineError(
        'INVALID_INPUT',
        tx`The issue has no open rows to accept.`,
        tx`Choose an issue with open rows.`,
      );
  }
  return { action: 'issue.accept', target: { datasetId: ds.id, issueId: d.issueId }, reason, payload: { rows } };
}

function excludeDraft(state: ProjectState, d: Extract<Decision, { kind: 'exclude_rows' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const ds = datasetOf(state, d.datasetId);
  let rows: number[];
  if (Array.isArray(d.rows)) {
    rows = [...new Set(d.rows)].sort((a, b) => a - b);
    const bad = rows.filter((r) => !Number.isSafeInteger(r) || r < 0 || r >= ds.dataset.rowCount);
    if (bad.length > 0)
      throw new EngineError(
        'NOT_FOUND',
        tx`Dataset ${ds.id} has no row ${bad[0]}.`,
        tx`Choose rows shown in the data grid.`,
        { rows: bad.slice(0, 20) },
      );
  } else {
    const { ds: owner, st } = issueOf(state, d.rows.issueId);
    if (owner.id !== ds.id)
      throw new EngineError(
        'INVALID_INPUT',
        tx`The issue belongs to another dataset.`,
        tx`Choose an issue of this dataset.`,
      );
    rows = openRows(st, ds);
  }
  rows = rows.filter((r) => !ds.excluded.has(r));
  if (rows.length === 0)
    throw new EngineError(
      'INVALID_INPUT',
      tx`Every chosen row is already excluded.`,
      tx`Choose rows that are still included.`,
    );
  return { action: 'rows.exclude', target: { datasetId: ds.id }, reason, payload: { rows, count: rows.length } };
}

function commentDraft(state: ProjectState, d: Extract<Decision, { kind: 'comment_issue' }>): AuditDraft {
  const { ds } = issueOf(state, d.issueId);
  const text = d.text.trim();
  if (text === '') throw new EngineError('INVALID_INPUT', tx`The comment is empty.`, tx`Type a comment.`);
  return { action: 'issue.comment', target: { datasetId: ds.id, issueId: d.issueId }, new: text };
}

export function checkOverrideValue(property: OverridableProperty, value: JsonValue): void {
  const bad = (what: string) =>
    new EngineError(
      'INVALID_INPUT',
      tx`${JSON.stringify(value)} is not a valid ${what}.`,
      tx`Choose a valid ${what}.`,
      {
        property,
      },
    );
  switch (property) {
    case 'name':
      if (typeof value !== 'string' || value.trim() === '') throw bad('column name');
      return;
    case 'type':
      if (typeof value !== 'string' || !LOGICAL_TYPES.has(value as LogicalType)) throw bad('column type');
      return;
    case 'unit':
      if (value !== null && (typeof value !== 'string' || getUnit(value) === undefined)) {
        throw new EngineError(
          'UNIT_UNKNOWN',
          tx`The unit ${JSON.stringify(value)} is not in the unit registry.`,
          tx`Choose a unit from the list.`,
          { unit: value },
        );
      }
      return;
    case 'role':
      if (typeof value !== 'string' || !ROLES.has(value)) throw bad('column role');
      return;
    case 'nullMarkers':
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw bad('list of null markers');
      return;
    case 'dateFormat':
      if (!['iso', 'dmy', 'mdy', 'ymd-slash', 'd-mon-y', 'excel-serial', 'unix-s', 'unix-ms'].includes(value as string))
        throw bad('date format');
      return;
    case 'timezone':
      if (!['utc', 'offset', 'naive-assumed-utc'].includes(value as string)) throw bad('time zone setting');
      return;
    case 'crs':
      if (
        typeof value !== 'object' ||
        value === null ||
        Array.isArray(value) ||
        typeof (value as { code?: unknown }).code !== 'string'
      )
        throw bad('coordinate reference system');
      return;
    case 'sheets':
      if (
        value !== null &&
        (!Array.isArray(value) ||
          value.length < 2 ||
          !value.every((v) => typeof v === 'string' && v !== '') ||
          new Set(value).size !== value.length)
      )
        throw bad('list of at least two different sheets');
      return;
    case 'totals':
      if (value !== 'leave-out' && value !== 'keep') throw bad('choice for totals rows');
      return;
    default:
      return;
  }
}

function overrideDraft(state: ProjectState, d: Extract<Decision, { kind: 'override_detection' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const ds = datasetOf(state, d.datasetId);
  checkOverrideValue(d.property, d.value);
  let old: JsonValue;
  if (COLUMN_PROPERTIES.has(d.property)) {
    const plan = ds.spec.columns.find((c) => c.id === d.columnId);
    if (plan === undefined)
      throw new EngineError(
        'NOT_FOUND',
        tx`Dataset ${ds.id} has no column ${String(d.columnId)}.`,
        tx`Choose a listed column.`,
      );
    old = (
      d.property === 'name'
        ? plan.name
        : ((plan as unknown as Record<string, { value: JsonValue } | undefined>)[d.property]?.value ?? null)
    ) as JsonValue;
  } else if (d.property === 'crs') {
    old = (ds.spec.crs?.value ?? null) as JsonValue;
  } else {
    requireNoWork(ds, d.property);
    withOption(ds.spec.options, d.property, d.value);
    old = current(ds, d.property);
  }
  return {
    action: 'detection.override',
    target: { datasetId: ds.id, ...(d.columnId === undefined ? {} : { columnId: d.columnId }) },
    old,
    new: d.value,
    reason,
    payload: { property: d.property },
  };
}

/** True when the dataset has edits, exclusions or steps that a re-read into new rows would lose. */
export function hasWork(ds: DatasetState): boolean {
  return !ds.overlay.entries().next().done || ds.excluded.size > 0 || ds.steps.length > 0;
}

function requireNoWork(ds: DatasetState, property: OverridableProperty): void {
  if (ds.methaneRole !== null) {
    // A methane role names columns by ID, and a file read another way can have other columns.
    throw new EngineError(
      'INVALID_INPUT',
      tx`Changing the ${property} reads the file into different columns, and dataset ${ds.id} has a methane role that names its columns.`,
      tx`Give the dataset no methane role first, or import the file again as a new dataset with this setting.`,
      { property },
    );
  }
  if (!hasWork(ds)) return;
  throw new EngineError(
    'INVALID_INPUT',
    tx`Changing the ${property} reads the file into different rows, and this dataset already has edits, exclusions or steps.`,
    tx`Import the file again as a new dataset with this setting, so the existing work is kept.`,
    { property },
  );
}

/** Refuses a step list that no longer builds, such as a filter on a column a removed step created. */
export function requireStepsBuild(ds: DatasetState, steps: DatasetState['steps'], what: string): void {
  try {
    buildOutputView(ds.dataset, { overlay: ds.overlay, excluded: ds.excluded, steps, joins: ds.joins });
  } catch (e) {
    const later = steps.find((s) => {
      try {
        buildOutputView(ds.dataset, {
          overlay: ds.overlay,
          excluded: ds.excluded,
          steps: steps.slice(0, steps.indexOf(s) + 1),
          joins: ds.joins,
        });
        return false;
      } catch {
        return true;
      }
    });
    throw new EngineError(
      'INVALID_INPUT',
      tx`${what} would break step ${later?.id ?? 'a later step'}, which uses a column it creates.`,
      tx`Remove step ${later?.id ?? 'the later step'} first.`,
      { step: later?.id ?? null, cause: e instanceof Error ? e.message : String(e) },
    );
  }
}

/**
 * Refuses to take away a column the dataset's methane role names (SAD decision D-50): what a role
 * names cannot change under it. The steps left must build (requireStepsBuild).
 */
export function requireRoleColumns(ds: DatasetState, steps: DatasetState['steps'], what: string): void {
  const role = ds.methaneRole;
  if (role === null) return;
  const view = buildWorkingView(ds.dataset, { overlay: ds.overlay, excluded: ds.excluded, steps, joins: ds.joins });
  for (const column of roleColumnIds(role)) {
    if (view.findColumn(column) !== undefined) continue;
    const name = workingView(ds).findColumn(column)?.name ?? column;
    throw new EngineError(
      'INVALID_INPUT',
      tx`${what} would remove column ${name}, which the methane role of dataset ${ds.id} names.`,
      tx`Change the dataset's methane role first.`,
    );
  }
}

function current(ds: DatasetState, property: OverridableProperty): JsonValue {
  const o = ds.spec.options;
  if (o.format === 'csv' || o.format === 'tsv')
    return (o.csv as unknown as Record<string, JsonValue>)[property] ?? null;
  if (o.format === 'xlsx') {
    if (property === 'totals') return o.xlsx.totals ?? 'keep';
    return (o.xlsx as unknown as Record<string, JsonValue>)[property] ?? null;
  }
  return null;
}

function areaDraft(state: ProjectState, d: Extract<Decision, { kind: 'set_project_area' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const b = d.bbox;
  if (b !== null) {
    const [w, s, e, n] = b as BBox;
    const valid =
      [w, s, e, n].every(Number.isFinite) && Math.abs(w) <= 180 && Math.abs(e) <= 180 && s >= -90 && n <= 90 && s <= n;
    if (!valid)
      throw new EngineError(
        'INVALID_INPUT',
        tx`The project area is not a valid longitude/latitude box.`,
        tx`Enter west, south, east and north in degrees (south ≤ north).`,
      );
  }
  return { action: 'project.area', target: {}, old: state.projectArea, new: b, reason };
}

const CONVENTIONS_FIX = tx`Choose each convention from its list or leave it unset, and give a tonne-to-energy factor greater than 0 with its unit and its source.`;

/** The conventions as they are recorded: their members in one order, the factor's source trimmed. */
export function recordedConventions(c: Conventions): Conventions {
  const t = c.tonneToEnergy;
  return {
    standardConditions: c.standardConditions,
    energyUnit: c.energyUnit,
    combustionTemperature: c.combustionTemperature,
    meteringTemperature: c.meteringTemperature,
    tonneToEnergy: t === null ? null : { factor: t.factor, unit: t.unit, source: t.source.trim() },
  };
}

function assignDraft(state: ProjectState, d: Extract<Decision, { kind: 'assign_issue' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const { ds, st } = issueOf(state, d.issueId);
  const raw = d.assignee as unknown;
  const next = typeof raw === 'string' ? raw.trim() : raw;
  if (next !== null && (typeof next !== 'string' || next === '' || next.length > ASSIGNEE_MAX_LENGTH)) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`An assignee is a name of 1 to ${ASSIGNEE_MAX_LENGTH} characters, or no one.`,
      tx`Type the name of the person to assign the issue to, or choose no one.`,
    );
  }
  if (next === st.assignee) {
    throw next === null
      ? new EngineError('INVALID_INPUT', tx`The issue is not assigned to anyone.`, tx`Choose someone to assign it to.`)
      : new EngineError(
          'INVALID_INPUT',
          tx`The issue is already assigned to ${next}.`,
          tx`Choose someone else, or close the dialog.`,
        );
  }
  return {
    action: 'issue.assign',
    target: { datasetId: ds.id, issueId: d.issueId },
    old: st.assignee,
    new: next,
    reason,
  };
}

function signOffDraft(state: ProjectState, d: Extract<Decision, { kind: 'sign_off' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const ds = datasetOf(state, d.datasetId);
  if (!(SIGN_OFF_STATUSES as readonly unknown[]).includes(d.status)) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The sign-off status ${JSON.stringify(d.status)} is not "approved" or "changes_requested".`,
      tx`Approve the dataset, or request changes.`,
    );
  }
  if (!ds.checked) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`${ds.dataset.schema.name} has not been checked, so it cannot be signed off.`,
      tx`Ask the analyst to run the checks first.`,
    );
  }
  const previous = signOffsOf(state.log.entries()).get(ds.id)?.at(-1)?.status ?? null;
  return { action: 'dataset.signoff', target: { datasetId: ds.id }, old: previous, new: { status: d.status }, reason };
}

/** A change of what the project's datasets work to: its conventions, its contracts, or one dataset's contract. */
interface ConventionsChange {
  conventions?: Conventions;
  /** Set, added or put back in place of the one of its name. */
  contract?: Contract;
  under?: { id: DatasetId; contract: string | null };
}

/**
 * Refuses a change after which a gas-properties or an LNG step would work by other conventions than
 * its dataset (FR-CNV-03, SAD decisions D-53 and D-54).
 */
function requireStepConventions(state: ProjectState, change: ConventionsChange): void {
  const { contract: set, under } = change;
  const contracts = set === undefined ? state.contracts : [...state.contracts.filter((c) => c.name !== set.name), set];
  for (const ds of state.datasets.values()) {
    const contract = under?.id === ds.id ? under.contract : ds.contract;
    const conventions = effectiveConventions(change.conventions ?? state.conventions, contracts, contract);
    for (const step of ds.steps) {
      const clash = conventionClash(step, conventions);
      if (clash === null) continue;
      const { what, step: has, convention: would } = clash;
      const gas = step.kind === 'gas_properties';
      throw new EngineError(
        'INVALID_INPUT',
        what === 'combustion'
          ? gas
            ? tx`Step ${step.id} of dataset ${ds.id} calculates gas properties with combustion at ${has}, and the dataset would then work to ${would}.`
            : tx`Step ${step.id} of dataset ${ds.id} calculates LNG energy with combustion at ${has}, and the dataset would then work to ${would}.`
          : what === 'metering'
            ? gas
              ? tx`Step ${step.id} of dataset ${ds.id} calculates gas properties with metering at ${has}, and the dataset would then work to ${would}.`
              : tx`Step ${step.id} of dataset ${ds.id} calculates LNG energy with metering at ${has}, and the dataset would then work to ${would}.`
            : tx`Step ${step.id} of dataset ${ds.id} calculates LNG energy in ${has}, and the dataset would then work to ${would}.`,
        gas
          ? tx`Remove step ${step.id} first, then calculate the properties again at the new reference temperatures.`
          : tx`Remove step ${step.id} first, then calculate the energy again by the new conventions.`,
        { datasetId: ds.id, stepId: step.id },
      );
    }
  }
}

function conventionsDraft(state: ProjectState, d: Extract<Decision, { kind: 'set_conventions' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const problem = conventionsProblem(d.conventions);
  if (problem !== null) {
    throw new EngineError('INVALID_INPUT', tx`The conventions are not valid: ${problem}.`, CONVENTIONS_FIX);
  }
  const next = recordedConventions(d.conventions);
  if (canonicalJson(next as unknown as JsonValue) === canonicalJson(state.conventions as unknown as JsonValue)) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The project already works to these conventions.`,
      tx`Change at least one convention, or close the dialog.`,
    );
  }
  requireStepConventions(state, { conventions: next });
  return {
    action: 'project.conventions',
    target: {},
    old: state.conventions as unknown as JsonValue,
    new: next as unknown as JsonValue,
    reason,
  };
}

function contractDraft(state: ProjectState, d: Extract<Decision, { kind: 'set_contract' }>): AuditDraft {
  const reason = requireReason(d.reason);
  if (typeof d.name !== 'string' || d.name.trim() === '') {
    throw new EngineError('INVALID_INPUT', tx`Name the contract.`, tx`Type the contract's name.`);
  }
  const name = d.name.trim();
  if (name.length > MAX_CONTRACT_NAME) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The contract's name is longer than ${MAX_CONTRACT_NAME} characters.`,
      tx`Shorten the name.`,
    );
  }
  const existing = state.contracts.find((c) => c.name === name);
  if (d.conventions === null) {
    if (existing === undefined) {
      throw new EngineError('NOT_FOUND', tx`There is no contract named ${name}.`, tx`Choose a listed contract.`);
    }
    const under = [...state.datasets.values()].find((x) => x.contract === name);
    if (under !== undefined) {
      throw new EngineError(
        'INVALID_INPUT',
        tx`Dataset ${under.id} works to contract ${name}, so the contract cannot be removed.`,
        tx`Place the dataset under another contract or the project's conventions first.`,
      );
    }
    return { action: 'contract.set', target: {}, old: existing as unknown as JsonValue, new: null, reason };
  }
  const problem = conventionsProblem(d.conventions);
  if (problem !== null) {
    throw new EngineError('INVALID_INPUT', tx`The conventions are not valid: ${problem}.`, CONVENTIONS_FIX);
  }
  const next = { name, conventions: recordedConventions(d.conventions) };
  if (
    existing !== undefined &&
    canonicalJson(existing.conventions as unknown as JsonValue) ===
      canonicalJson(next.conventions as unknown as JsonValue)
  ) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`Contract ${name} already works to these conventions.`,
      tx`Change at least one convention, or close the dialog.`,
    );
  }
  requireStepConventions(state, { contract: next });
  return {
    action: 'contract.set',
    target: {},
    old: (existing ?? null) as unknown as JsonValue,
    new: next as unknown as JsonValue,
    reason,
  };
}

function assignContractDraft(state: ProjectState, d: Extract<Decision, { kind: 'assign_contract' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const ds = datasetOf(state, d.datasetId);
  const contract = d.contract;
  if (contract !== null && !state.contracts.some((c) => c.name === contract)) {
    throw new EngineError(
      'NOT_FOUND',
      tx`There is no contract named ${String(contract)}.`,
      tx`Choose a listed contract.`,
    );
  }
  if (ds.contract === contract) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`Dataset ${ds.id} already works to ${contract === null ? "the project's conventions" : `contract ${contract}`}.`,
      tx`Choose another contract, or close the dialog.`,
    );
  }
  requireStepConventions(state, { under: { id: ds.id, contract } });
  return { action: 'dataset.contract', target: { datasetId: ds.id }, old: ds.contract, new: contract, reason };
}

/** A site's or an asset's name as given, trimmed: refused when it is missing or too long. */
function placeName(value: unknown, what: 'site' | 'asset'): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new EngineError(
      'INVALID_INPUT',
      what === 'site' ? tx`Name the site.` : tx`Name the asset.`,
      what === 'site' ? tx`Type the site's name, or choose no site.` : tx`Type the asset's name, or choose no asset.`,
    );
  }
  const name = value.trim();
  if (name.length > MAX_PLACE_NAME) {
    throw new EngineError(
      'INVALID_INPUT',
      what === 'site'
        ? tx`The site's name is longer than ${MAX_PLACE_NAME} characters.`
        : tx`The asset's name is longer than ${MAX_PLACE_NAME} characters.`,
      tx`Shorten the name.`,
    );
  }
  return name;
}

/** Places a dataset at a site and asset of the project tree (FR-PRJ-05). */
function placeDraft(state: ProjectState, d: Extract<Decision, { kind: 'place_dataset' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const ds = datasetOf(state, d.datasetId);
  let place: DatasetPlace | null = null;
  if (d.site === null) {
    if (d.asset !== null) {
      throw new EngineError(
        'INVALID_INPUT',
        tx`An asset is named, but no site: an asset is always at a site.`,
        tx`Name the asset's site, or choose no asset.`,
      );
    }
  } else {
    place = { site: placeName(d.site, 'site'), asset: d.asset === null ? null : placeName(d.asset, 'asset') };
  }
  if (canonicalJson(ds.place as unknown as JsonValue) === canonicalJson(place as unknown as JsonValue)) {
    throw new EngineError(
      'INVALID_INPUT',
      place === null ? tx`Dataset ${ds.id} is already at no site.` : tx`Dataset ${ds.id} is already there.`,
      tx`Choose another site or asset, or close the dialog.`,
    );
  }
  return {
    action: 'dataset.place',
    target: { datasetId: ds.id },
    old: ds.place as unknown as JsonValue,
    new: place as unknown as JsonValue,
    reason,
  };
}

function revertDraft(state: ProjectState, d: Extract<Decision, { kind: 'revert' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const target = state.log.get(d.seq);
  if (target === undefined)
    throw new EngineError('NOT_FOUND', tx`There is no audit entry ${d.seq}.`, tx`Choose an entry from the log.`);
  if (!REVERTIBLE.has(target.action)) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`A ${target.action} entry cannot be reverted.`,
      tx`Revert an edit, acceptance, exclusion, step, override or project-area change.`,
      { seq: d.seq },
    );
  }
  if (state.reverted.has(d.seq))
    throw new EngineError('INVALID_INPUT', tx`Entry ${d.seq} is already reverted.`, tx`Choose another entry.`);
  requireRevertible(state, target);
  return {
    action: 'entry.revert',
    target: { seq: d.seq, ...(target.target.datasetId === undefined ? {} : { datasetId: target.target.datasetId }) },
    reason,
  };
}

/** Refuses a revert that would undo more than its own entry, or that no longer has anything to undo. */
function requireRevertible(state: ProjectState, target: AuditEntry): void {
  const ds = target.target.datasetId === undefined ? undefined : state.datasets.get(target.target.datasetId);
  if (target.action === 'project.area') return;
  if (target.action === 'project.conventions') {
    requireStepConventions(state, { conventions: target.old as unknown as Conventions });
    return;
  }
  if (target.action === 'project.technology') {
    // A revert puts back what the entry replaced, so a later change of the same technology would be lost.
    const id = technologyIdOf(target);
    const current = state.technologies.find((t) => t.id === id) ?? null;
    if (canonicalJson((current ?? null) as unknown as JsonValue) !== canonicalJson(target.new ?? null)) {
      throw new EngineError(
        'INVALID_INPUT',
        tx`A later change replaced technology ${id} as entry ${target.seq} set it.`,
        tx`Revert the later change first, or set the technology again.`,
      );
    }
    // Reverting the entry that added a technology removes it.
    if (target.old === null) requireTechnologyUnused(state, id);
    return;
  }
  if (target.action === 'project.investigation') {
    // A revert puts back what the entry replaced, so a later change of the same site's would be lost.
    const site = investigationSiteOf(target);
    const current = state.investigations.find((i) => i.site === site) ?? null;
    if (canonicalJson(current as unknown as JsonValue) !== canonicalJson(target.new ?? null)) {
      throw new EngineError(
        'INVALID_INPUT',
        tx`A later change replaced the investigation of site ${site} as entry ${target.seq} left it.`,
        tx`Revert the later change first, or record the investigation again.`,
      );
    }
    // Reverting the entry that removed an investigation records it again.
    if (target.new === null) requireInvestigationRoom(state);
    return;
  }
  if (target.action === 'project.reconciliation') {
    // A revert puts back the settings the entry replaced, so a later change would be lost.
    if (canonicalJson(state.reconciliation as unknown as JsonValue) !== canonicalJson(target.new ?? null)) {
      throw new EngineError(
        'INVALID_INPUT',
        tx`A later change replaced the reconciliation settings entry ${target.seq} set.`,
        tx`Revert the later change first, or set the reconciliation again.`,
      );
    }
    return;
  }
  if (target.action === 'project.attribution') {
    // A revert puts back the settings the entry replaced, so a later change would be lost.
    if (canonicalJson(state.attribution as unknown as JsonValue) !== canonicalJson(target.new ?? null)) {
      throw new EngineError(
        'INVALID_INPUT',
        tx`A later change replaced the attribution settings entry ${target.seq} set.`,
        tx`Revert the later change first, or set the attribution again.`,
      );
    }
    return;
  }
  if (target.action === 'contract.set') {
    // Reverting the entry that added a contract removes it, which no dataset may still be under.
    const added = target.old === null ? (target.new as unknown as { name: string }).name : null;
    const under = added === null ? undefined : [...state.datasets.values()].find((x) => x.contract === added);
    if (under !== undefined) {
      throw new EngineError(
        'INVALID_INPUT',
        tx`Dataset ${under.id} works to contract ${added ?? ''}, which the revert would remove.`,
        tx`Place the dataset under another contract or the project's conventions first.`,
      );
    }
    if (target.old !== null) requireStepConventions(state, { contract: target.old as unknown as Contract });
    return;
  }
  if (ds === undefined)
    throw new EngineError(
      'NOT_FOUND',
      tx`The dataset of entry ${target.seq} is no longer in the project.`,
      tx`Choose another entry.`,
    );
  switch (target.action) {
    case 'cell.edit': {
      const edit = ds.overlay.get(target.target.rowId as number, target.target.columnId as string);
      if (edit?.seq !== target.seq) {
        throw new EngineError(
          'INVALID_INPUT',
          tx`A later change (entry ${edit?.seq ?? 'unknown'}) replaced the value entry ${target.seq} wrote.`,
          tx`Revert the later change first, or edit the cell again.`,
          { seq: target.seq, current: edit?.seq ?? null },
        );
      }
      return;
    }
    case 'step.apply': {
      if (!ds.steps.some((s) => s.id === target.target.stepId)) {
        throw new EngineError(
          'INVALID_INPUT',
          tx`Step ${String(target.target.stepId)} has already been removed.`,
          tx`Choose another entry.`,
        );
      }
      const without = ds.steps.filter((s) => s.id !== target.target.stepId);
      requireStepsBuild(ds, without, `Reverting step ${String(target.target.stepId)}`);
      requireRoleColumns(ds, without, `Reverting step ${String(target.target.stepId)}`);
      return;
    }
    case 'detection.override': {
      const { property } = target.payload as { property: OverridableProperty };
      if (changesRows(property)) requireNoWork(ds, property);
      return;
    }
    case 'dataset.methane': {
      const replaced = roleOfEntry(target.new ?? null) as unknown as JsonValue;
      if (canonicalJson(ds.methaneRole as unknown as JsonValue) !== canonicalJson(replaced)) {
        throw new EngineError(
          'INVALID_INPUT',
          tx`A later change replaced the methane role entry ${target.seq} gave dataset ${ds.id}.`,
          tx`Revert the later change first, or set the role again.`,
        );
      }
      const old = roleOfEntry(target.old ?? null);
      if (old === null) return;
      if (old.technology !== null && !state.technologies.some((t) => t.id === old.technology)) {
        throw new EngineError(
          'INVALID_INPUT',
          tx`Technology ${old.technology} is no longer in the project's library, so dataset ${ds.id} cannot have its measurements from it again.`,
          tx`Add the technology again first, or choose another entry.`,
        );
      }
      const view = workingView(ds);
      for (const column of roleColumnIds(old)) {
        if (view.findColumn(column) === undefined) {
          throw new EngineError(
            'INVALID_INPUT',
            tx`Dataset ${ds.id} no longer has column ${column}, which its methane role named before entry ${target.seq}.`,
            tx`Choose another entry.`,
          );
        }
      }
      return;
    }
    case 'dataset.contract': {
      const old = target.old as string | null;
      if (old !== null && !state.contracts.some((c) => c.name === old)) {
        throw new EngineError(
          'INVALID_INPUT',
          tx`Contract ${old} no longer exists, so dataset ${ds.id} cannot go back under it.`,
          tx`Choose another entry.`,
        );
      }
      requireStepConventions(state, { under: { id: ds.id, contract: old } });
      return;
    }
    default:
      return;
  }
}

const TECHNOLOGY_FIX = tx`Give the technology a name, choose its platform, coverage and scale, state its detection threshold and quantification uncertainty or leave them unset, and name a reference for each value you state.`;

/** Adds, sets or removes a technology of the project's methane library (FR-MET-01). */
function technologyDraft(state: ProjectState, d: Extract<Decision, { kind: 'set_technology' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const id = d.id;
  if (typeof id !== 'string' || !TECHNOLOGY_ID.test(id)) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`A technology's ID is 1 to 40 lowercase letters, digits and hyphens that start and end with a letter or a digit.`,
      tx`Choose a listed technology, or give the new one such an ID.`,
    );
  }
  const existing = state.technologies.find((t) => t.id === id) ?? null;
  if (d.technology === null) {
    if (existing === null) {
      throw new EngineError(
        'NOT_FOUND',
        tx`There is no technology ${id} in the project's library.`,
        tx`Choose a listed technology.`,
      );
    }
    requireTechnologyUnused(state, id);
    return { action: 'project.technology', target: {}, old: existing as unknown as JsonValue, new: null, reason };
  }
  const problem = technologyProblem(d.technology);
  if (problem !== null) {
    throw new EngineError('INVALID_INPUT', tx`The technology is not valid: ${problem}.`, TECHNOLOGY_FIX);
  }
  const next = recordedTechnology(d.technology);
  if (next.id !== id) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The technology's ID is ${next.id}, not ${id}, the technology being set.`,
      tx`Set a technology under its own ID. To rename one, add it under the new ID and remove the old one.`,
    );
  }
  if (existing === null && state.technologies.length >= MAX_TECHNOLOGIES) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The library holds ${MAX_TECHNOLOGIES} technologies, the most it can.`,
      tx`Remove a technology the project does not use first.`,
    );
  }
  if (
    existing !== null &&
    canonicalJson(existing as unknown as JsonValue) === canonicalJson(next as unknown as JsonValue)
  ) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The library already holds technology ${id} as given.`,
      tx`Change at least one value, or close the dialog.`,
    );
  }
  return {
    action: 'project.technology',
    target: {},
    old: (existing ?? null) as unknown as JsonValue,
    new: next as unknown as JsonValue,
    reason,
  };
}

/** The technology an entry of the library changed, by ID. */
export function technologyIdOf(e: Pick<AuditEntry, 'old' | 'new'>): string {
  return ((e.new ?? e.old) as unknown as MethaneTechnology).id;
}

/** Refuses to remove a technology that a dataset's measurements come from. */
function requireTechnologyUnused(state: ProjectState, id: string): void {
  const user = [...state.datasets.values()].find((x) => x.methaneRole?.technology === id);
  if (user !== undefined) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`Dataset ${user.id} has measurements from technology ${id}.`,
      tx`Give the dataset another technology, or no methane role, first.`,
    );
  }
}

const ROLE_FIX = tx`Choose a role and its columns, for measurements their technology, and for a run signal what its readings mean.`;

/** Refuses a role whose kind needs a column it lacks, or names a column or technology the kind has none of. */
function requireRoleShape(role: MethaneRole): void {
  const invalid = (message: Msg, fix: Msg) => new EngineError('INVALID_INPUT', message, fix);
  const { kind } = role;
  if (kind === 'inventory' && role.site === null) {
    throw invalid(tx`An inventory needs the column that names each row's site.`, tx`Choose the site column.`);
  }
  if (kind === 'inventory' && role.source === null) {
    throw invalid(tx`An inventory needs the column that names each row's source.`, tx`Choose the source column.`);
  }
  if (kind === 'locations' && role.site === null) {
    throw invalid(tx`Locations need the column that names each row's site.`, tx`Choose the site column.`);
  }
  if (kind === 'operations' && role.site === null) {
    throw invalid(tx`Operating data need the column that names each row's site.`, tx`Choose the site column.`);
  }
  if (kind === 'operations' && role.hours === null && role.signal === undefined) {
    throw invalid(
      tx`Operating data need the column of operating hours, or a run signal.`,
      tx`Choose the column of operating hours, or the column of readings that say when the equipment ran.`,
    );
  }
  if (role.site === null && role.asset !== null) {
    throw invalid(
      tx`An asset column is chosen, but no site column: an asset is always at a site.`,
      tx`Choose the site column, or no asset column.`,
    );
  }
  if (role.site === null && role.source !== null) {
    throw invalid(
      tx`A source column is chosen, but no site column: a source is known by its site and its name.`,
      tx`Choose the site column, or no source column.`,
    );
  }
  if (kind === 'operations' && (role.asset !== null || role.source !== null)) {
    throw invalid(tx`Operating data name sites only.`, tx`Leave the asset and source columns unset.`);
  }
  if (kind === 'measurements' && role.technology === null) {
    throw invalid(
      tx`Measurements need the technology they come from.`,
      tx`Choose a technology of the project's library.`,
    );
  }
  if (kind === 'inventory' && role.technology !== null) {
    throw invalid(
      tx`An inventory has no technology: only measurements come from one.`,
      tx`Leave the technology unset.`,
    );
  }
  if (kind === 'locations' && role.technology !== null) {
    throw invalid(tx`Locations have no technology: only measurements come from one.`, tx`Leave the technology unset.`);
  }
  if (kind === 'operations' && role.technology !== null) {
    throw invalid(
      tx`Operating data have no technology: only measurements come from one.`,
      tx`Leave the technology unset.`,
    );
  }
  const rated = role.rate !== null || role.uncertainty !== null;
  if (kind === 'locations' && rated) {
    throw invalid(
      tx`Locations have no emission rate: only an inventory and measurements give one.`,
      tx`Leave the rate and uncertainty columns unset.`,
    );
  }
  if (kind === 'operations' && rated) {
    throw invalid(
      tx`Operating data have no emission rate: only an inventory and measurements give one.`,
      tx`Leave the rate and uncertainty columns unset.`,
    );
  }
  if (role.rate === null && role.uncertainty !== null) {
    throw invalid(
      tx`An uncertainty column is chosen, but no rate column: the uncertainty is the rate's.`,
      tx`Choose the rate column, or no uncertainty column.`,
    );
  }
  if (kind === 'inventory' && role.time !== null) {
    throw invalid(
      tx`An inventory has no time column: only measurements and operating data are dated.`,
      tx`Leave the time column unset.`,
    );
  }
  if (kind === 'locations' && role.time !== null) {
    throw invalid(
      tx`Locations have no time column: only measurements and operating data are dated.`,
      tx`Leave the time column unset.`,
    );
  }
  if (kind !== 'operations' && role.hours !== null) {
    throw invalid(
      tx`Only operating data have a column of operating hours.`,
      tx`Leave the operating hours column unset.`,
    );
  }
  if (kind !== 'measurements' && role.wind !== null) {
    throw invalid(tx`Only measurements have a wind direction column.`, tx`Leave the wind direction column unset.`);
  }
  if (role.signal === undefined) return;
  if (kind !== 'operations') {
    throw invalid(tx`Only operating data have a run signal.`, tx`Leave the run signal out.`);
  }
  if (role.hours !== null) {
    throw invalid(
      tx`Operating data give operating hours or a run signal, not both.`,
      tx`Leave out the operating hours column or the run signal.`,
    );
  }
  if (role.time === null) {
    throw invalid(
      tx`A run signal needs the column of its readings' times.`,
      tx`Choose the column of dates or date-times.`,
    );
  }
}

/** Why a column does not fit the part of a role it is chosen for, or null when it does. */
function rolePartProblem(
  kind: MethaneRole['kind'],
  part: MethaneRoleColumn,
  plan: Pick<ColumnSchema, 'name' | 'type' | 'unit'>,
): EngineError | null {
  const invalid = (message: Msg, fix: Msg) => new EngineError('INVALID_INPUT', message, fix);
  const type = plan.type.value;
  const unit = plan.unit.value;
  const quantity = unit === null ? null : (getUnit(unit)?.quantity ?? null);
  const numeric = type === 'integer' || type === 'number';
  switch (part) {
    case 'site':
    case 'asset':
    case 'source':
      if (type === 'string' || type === 'integer') return null;
      return invalid(
        tx`Column ${plan.name} holds ${typeWord(type)} values; sites, assets and sources are named by text or whole numbers.`,
        tx`Choose a column of text or whole numbers.`,
      );
    case 'rate':
      if (!numeric) {
        return invalid(
          tx`Column ${plan.name} holds ${typeWord(type)} values; an emission rate is a number.`,
          tx`Choose a column of numbers.`,
        );
      }
      if (unit === null) {
        return invalid(
          tx`Column ${plan.name} has no unit; an emission rate needs one, such as kg/h.`,
          tx`Set the column's unit, or choose another column.`,
        );
      }
      if (kind === 'inventory' && quantity !== 'mass_rate' && quantity !== 'mass') {
        return invalid(
          tx`Column ${plan.name} is in ${unit}, which is neither a mass per unit of time nor a mass.`,
          tx`Choose a column of emission rates, such as kg/h, or of emissions over the period, such as t.`,
        );
      }
      if (kind !== 'inventory' && quantity !== 'mass_rate') {
        return invalid(
          tx`Column ${plan.name} is in ${unit}, which is not a mass per unit of time.`,
          tx`Choose a column of emission rates, such as kg/h.`,
        );
      }
      return null;
    case 'uncertainty':
      if (!numeric) {
        return invalid(
          tx`Column ${plan.name} holds ${typeWord(type)} values; an uncertainty is a number.`,
          tx`Choose a column of numbers.`,
        );
      }
      if (unit !== null && unit !== '%') {
        return invalid(
          tx`Column ${plan.name} is in ${unit}; an uncertainty is in percent.`,
          tx`Choose a column in percent, or one with no unit.`,
        );
      }
      return null;
    case 'time':
      if (type === 'date' || type === 'datetime') return null;
      return invalid(
        tx`Column ${plan.name} holds ${typeWord(type)} values; a time column holds dates or date-times.`,
        tx`Choose a column of dates or date-times.`,
      );
    case 'hours':
      if (!numeric) {
        return invalid(
          tx`Column ${plan.name} holds ${typeWord(type)} values; operating hours are a number.`,
          tx`Choose a column of numbers.`,
        );
      }
      if (unit !== null && quantity !== 'time') {
        return invalid(
          tx`Column ${plan.name} is in ${unit}, which is not a unit of time.`,
          tx`Choose a column of hours, or one with no unit.`,
        );
      }
      return null;
    case 'wind':
      if (!numeric) {
        return invalid(
          tx`Column ${plan.name} holds ${typeWord(type)} values; a wind direction is a number.`,
          tx`Choose a column of numbers.`,
        );
      }
      // The unit registry has no unit of angle: a direction is read in degrees from a column with none.
      if (unit !== null) {
        return invalid(
          tx`Column ${plan.name} is in ${unit}; a wind direction is in degrees, from a column with no unit.`,
          tx`Choose a column of degrees that has no unit.`,
        );
      }
      return null;
  }
}

/** Why a column cannot hold the readings of a run signal, or null when it can (SAD decision D-50). */
function signalColumnProblem(
  condition: RunCondition,
  plan: Pick<ColumnSchema, 'name' | 'type' | 'unit'>,
): EngineError | null {
  const invalid = (message: Msg, fix: Msg) => new EngineError('INVALID_INPUT', message, fix);
  const type = plan.type.value;
  if (condition.test === 'states') return holdsStates(type) ? null : notStates(plan.name, type);
  if (type !== 'integer' && type !== 'number') {
    return invalid(
      tx`Column ${plan.name} holds ${typeWord(type)} values; a threshold is for numbers.`,
      tx`Choose a column of numbers, or say which states mean running.`,
    );
  }
  const unit = plan.unit.value;
  if (unit === condition.unit) return null;
  const fix = tx`Give the threshold in the column's unit.`;
  if (unit === null) {
    return invalid(tx`Column ${plan.name} has no unit, and its threshold is in ${condition.unit ?? ''}.`, fix);
  }
  return condition.unit === null
    ? invalid(tx`Column ${plan.name} is in ${unit}, and its threshold has no unit.`, fix)
    : invalid(tx`Column ${plan.name} is in ${unit}, and its threshold is in ${condition.unit}.`, fix);
}

/** Whether a column's values can be states: a run status is text, whole numbers or true and false. */
export function holdsStates(type: LogicalType): boolean {
  return type === 'string' || type === 'integer' || type === 'boolean';
}

/** The refusal of a column whose values cannot be states. */
export function notStates(name: string, type: LogicalType): EngineError {
  return new EngineError(
    'INVALID_INPUT',
    tx`Column ${name} holds ${typeWord(type)} values; a run status is text, whole numbers or true and false.`,
    tx`Choose a column of statuses, or a threshold for a column of numbers.`,
  );
}

/** Why a column cannot name the equipment a run signal's readings are of, or null when it can. */
function equipmentColumnProblem(plan: Pick<ColumnSchema, 'name' | 'type' | 'unit'>): EngineError | null {
  const type = plan.type.value;
  if (type === 'string' || type === 'integer') return null;
  return new EngineError(
    'INVALID_INPUT',
    tx`Column ${plan.name} holds ${typeWord(type)} values; equipment is named by text or whole numbers.`,
    tx`Choose a column of text or whole numbers.`,
  );
}

/**
 * Why a role's columns do not fit the dataset, or null when they do: each must be a column of its
 * working stage, read from the file or made by a step (SAD decision D-50), of the type (and for a
 * rate, an uncertainty or operating hours, the unit) its part reads, and no column may be chosen
 * twice. A reconciliation asks again, since a column's type or unit can change after the role is set.
 */
export function roleColumnsProblem(ds: DatasetState, role: MethaneRole): EngineError | null {
  const chosen: string[] = [];
  const view = workingView(ds);
  const problemOf = (
    column: ColumnId | null | undefined,
    unfit: (plan: ColumnSchema) => EngineError | null,
  ): EngineError | null => {
    if (column === null || column === undefined) return null;
    const plan = view.findColumn(column);
    if (plan === undefined) {
      return new EngineError('NOT_FOUND', tx`Dataset ${ds.id} has no column ${column}.`, tx`Choose a listed column.`);
    }
    const problem = unfit(plan);
    if (problem !== null) return problem;
    if (chosen.includes(column)) {
      return new EngineError(
        'INVALID_INPUT',
        tx`Column ${plan.name} is chosen twice in the role.`,
        tx`Choose a different column for each.`,
      );
    }
    chosen.push(column);
    return null;
  };
  for (const part of METHANE_ROLE_COLUMNS) {
    const problem = problemOf(role[part], (plan) => rolePartProblem(role.kind, part, plan));
    if (problem !== null) return problem;
  }
  const signal = role.signal;
  if (signal === undefined) return null;
  return (
    problemOf(signal.column, (plan) => signalColumnProblem(signal.condition, plan)) ??
    problemOf(signal.equipment, equipmentColumnProblem)
  );
}

/** Gives a dataset a methane role, with the columns each part of it reads (FR-MET-02). */
function methaneRoleDraft(state: ProjectState, d: Extract<Decision, { kind: 'set_methane_role' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const ds = datasetOf(state, d.datasetId);
  const draft = (role: MethaneRole | null): AuditDraft => ({
    action: 'dataset.methane',
    target: { datasetId: ds.id },
    old: ds.methaneRole as unknown as JsonValue,
    new: role as unknown as JsonValue,
    reason,
  });
  if (d.role === null) {
    if (ds.methaneRole === null) {
      throw new EngineError(
        'INVALID_INPUT',
        tx`Dataset ${ds.id} has no methane role.`,
        tx`Choose a role, or close the dialog.`,
      );
    }
    return draft(null);
  }
  const problem = methaneRoleProblem(d.role);
  if (problem !== null) {
    throw new EngineError('INVALID_INPUT', tx`The methane role is not valid: ${problem}.`, ROLE_FIX);
  }
  const role = recordedRole(d.role);
  requireRoleShape(role);
  if (role.technology !== null && !state.technologies.some((t) => t.id === role.technology)) {
    throw new EngineError(
      'NOT_FOUND',
      tx`There is no technology ${role.technology} in the project's library.`,
      tx`Choose a listed technology.`,
    );
  }
  const columns = roleColumnsProblem(ds, role);
  if (columns !== null) throw columns;
  if (canonicalJson(ds.methaneRole as unknown as JsonValue) === canonicalJson(role as unknown as JsonValue)) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`Dataset ${ds.id} already has this methane role.`,
      tx`Change the role, a column or the technology, or close the dialog.`,
    );
  }
  return draft(role);
}

/** Sets how the project's methane reconciliation is run (FR-MET-04 to FR-MET-07, SAD decision D-36). */
function reconciliationDraft(state: ProjectState, d: Extract<Decision, { kind: 'set_reconciliation' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const problem = reconciliationProblem(d.settings);
  if (problem !== null) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The reconciliation settings are not valid: ${problem}.`,
      tx`Choose the period's first and last days, the inventory's uncertainty, the number of draws and the seed.`,
    );
  }
  const next = recordedReconciliation(d.settings);
  const old = state.reconciliation as unknown as JsonValue;
  if (canonicalJson(old) === canonicalJson(next as unknown as JsonValue)) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The reconciliation is already set as given.`,
      tx`Change at least one setting, or close the dialog.`,
    );
  }
  return { action: 'project.reconciliation', target: {}, old, new: next as unknown as JsonValue, reason };
}

/** Sets how measurements that name no site are attributed to equipment (FR-MET-03, SAD decision D-38). */
function attributionDraft(state: ProjectState, d: Extract<Decision, { kind: 'set_attribution' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const problem = attributionProblem(d.settings);
  if (problem !== null) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The attribution settings are not valid: ${problem}.`,
      tx`Give the radius and the near distance in metres, and the wind tolerance in degrees.`,
    );
  }
  const next = recordedAttribution(d.settings);
  const old = state.attribution as unknown as JsonValue;
  if (canonicalJson(old) === canonicalJson(next as unknown as JsonValue)) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The attribution is already set as given.`,
      tx`Change at least one setting, or close the dialog.`,
    );
  }
  return { action: 'project.attribution', target: {}, old, new: next as unknown as JsonValue, reason };
}

/** The site an investigation entry recorded, changed or removed the investigation of. */
export function investigationSiteOf(e: Pick<AuditEntry, 'old' | 'new'>): string {
  return ((e.new ?? e.old) as unknown as Investigation).site;
}

function requireInvestigationRoom(state: ProjectState): void {
  if (state.investigations.length >= MAX_INVESTIGATIONS) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The project holds ${MAX_INVESTIGATIONS} investigations, the most it can.`,
      tx`Remove an investigation the project no longer needs first.`,
    );
  }
}

const INVESTIGATION_FIX = tx`Name the site, choose a cause, say what was found, and give the adjustment to the site's inventory in kg/h, 0 for none, with its uncertainty or none.`;

/**
 * Records what the investigation of a site found and the adjustment it makes to the site's
 * inventory, changes it, or removes it (FR-MET-09, SAD decision D-37).
 */
function investigationDraft(state: ProjectState, d: Extract<Decision, { kind: 'set_investigation' }>): AuditDraft {
  const reason = requireReason(d.reason);
  const site = typeof d.site === 'string' ? d.site.trim() : '';
  if (site === '' || site.length > MAX_SITE_NAME) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`A site is named by text of 1 to ${MAX_SITE_NAME} characters.`,
      tx`Name the site as the datasets do.`,
    );
  }
  const existing = state.investigations.find((i) => i.site === site) ?? null;
  if (d.investigation === null) {
    if (existing === null) {
      throw new EngineError(
        'NOT_FOUND',
        tx`No investigation of site ${site} is recorded.`,
        tx`Choose a site whose investigation is recorded.`,
      );
    }
    return { action: 'project.investigation', target: {}, old: existing as unknown as JsonValue, new: null, reason };
  }
  const problem = investigationProblem(d.investigation);
  if (problem !== null) {
    throw new EngineError('INVALID_INPUT', tx`The investigation is not valid: ${problem}.`, INVESTIGATION_FIX);
  }
  const next = recordedInvestigation(d.investigation);
  if (next.site !== site) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The investigation is of site ${next.site}, not ${site}, the site it is recorded for.`,
      tx`Record an investigation under its own site.`,
    );
  }
  if (existing === null) requireInvestigationRoom(state);
  if (
    existing !== null &&
    canonicalJson(existing as unknown as JsonValue) === canonicalJson(next as unknown as JsonValue)
  ) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The investigation of site ${site} is already recorded as given.`,
      tx`Change at least one value, or close the dialog.`,
    );
  }
  return {
    action: 'project.investigation',
    target: {},
    old: (existing ?? null) as unknown as JsonValue,
    new: next as unknown as JsonValue,
    reason,
  };
}

/**
 * Moves the project to the latest releases of the built-in packs this version carries (SAD decision
 * D-47): later check runs run them. Refused when the project runs them already.
 */
function updateRulePacksDraft(state: ProjectState, d: Extract<Decision, { kind: 'update_rule_packs' }>): AuditDraft {
  const reason = requireReason(d.reason);
  if (LATEST_RELEASES.every((r) => state.builtinPacks.includes(r))) {
    const packs = LATEST_RELEASES.map((r) => `${r.ref.id} ${r.ref.version}`).join(', ');
    throw new EngineError(
      'INVALID_INPUT',
      tx`The project already runs the latest releases of the built-in rule packs: ${packs}.`,
      tx`Run the checks as they are; there is no later release to move to.`,
    );
  }
  return {
    action: 'rulepack.update',
    target: {},
    old: state.builtinPacks.map((r) => ({ ...r.ref })) as unknown as JsonValue,
    new: LATEST_RELEASES.map((r) => ({ ...r.ref })) as unknown as JsonValue,
    reason,
  };
}

export function decisionDraft(state: ProjectState, d: Decision): AuditDraft {
  switch (d.kind) {
    case 'edit_cell':
      return editDraft(state, d);
    case 'accept_issue':
      return acceptDraft(state, d);
    case 'exclude_rows':
      return excludeDraft(state, d);
    case 'comment_issue':
      return commentDraft(state, d);
    case 'assign_issue':
      return assignDraft(state, d);
    case 'sign_off':
      return signOffDraft(state, d);
    case 'override_detection':
      return overrideDraft(state, d);
    case 'set_project_area':
      return areaDraft(state, d);
    case 'set_conventions':
      return conventionsDraft(state, d);
    case 'set_contract':
      return contractDraft(state, d);
    case 'assign_contract':
      return assignContractDraft(state, d);
    case 'place_dataset':
      return placeDraft(state, d);
    case 'set_technology':
      return technologyDraft(state, d);
    case 'set_methane_role':
      return methaneRoleDraft(state, d);
    case 'set_reconciliation':
      return reconciliationDraft(state, d);
    case 'set_investigation':
      return investigationDraft(state, d);
    case 'set_attribution':
      return attributionDraft(state, d);
    case 'update_rule_packs':
      return updateRulePacksDraft(state, d);
    case 'revert':
      return revertDraft(state, d);
  }
}
