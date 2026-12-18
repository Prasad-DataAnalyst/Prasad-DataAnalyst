/**
 * The dialogs commands and column menus open: unit conversion, coordinate transformation, local
 * times, calculated columns, joins, filter, columns, resampling, detection overrides, project area,
 * contracts, sites and assets, the Open report, licences, comments and the first-start profile.
 * Each one previews its effect where the engine can, and every change asks for a reason.
 */
import { useEffect, useMemo, useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import {
  type AggregationMethod,
  type CalculationOp,
  type ColumnRole,
  type ResampleInterval,
  ASSIGNEE_MAX_LENGTH,
  COMBUSTION_TEMPERATURES,
  ENERGY_UNITS,
  MAX_CONTRACT_NAME,
  MAX_PLACE_NAME,
  METERING_TEMPERATURES,
  MIN_REASON_LENGTH,
  ROLES,
  STANDARD_CONDITIONS,
  TONNE_ENERGY_UNITS,
  conventionsText,
  referenceTemperatureText,
  standardConditionsText,
  type ColumnId,
  type ColumnSchema,
  type Conventions,
  type CrsInfo,
  type EnergyUnit,
  type StandardConditions,
  type TonneEnergyUnit,
  type DatasetId,
  type EngineErrorData,
  type IssueId,
  type JsonValue,
  type LogicalType,
  type OverridableProperty,
  type ProjectOpenReport,
  type Role,
  type SignOffStatus,
  type StepInput,
  type StepPreview,
  type StepResult,
  type TableSchema,
  type TimeZoneList,
  type UnitInfo,
  type UserProfile,
} from '@tw/model';
import {
  LIBRARIES,
  ROLE_NAMES,
  ROLE_TEXT,
  SbomLinks,
  engineText,
  formatCell,
  loadProfiles,
  localeInfo,
  msg,
  placeGroups,
  reasonLength,
  rememberProfile,
  richText,
  t,
  toErrorData,
  useT,
  useWorkbench,
  type Translate,
} from '@tw/ui-shell';
import { COLUMN_ROLE_TEXT, DetectionValue, ErrorNote, Modal, TYPE_TEXT, display, useReasonPrompt } from './common';
import { OP_LABELS, buildPredicate, opsFor, type FilterCondition, type FilterFormState } from './filter-form';
import {
  OP_LABELS as CALCULATION_OPS,
  calculateStep,
  initialCalculate,
  numberColumns,
  type CalculateForm,
  type OperandForm,
} from './calculate-form';
import { attempt, useEngineQuery, useProject, useRedoWatch } from './hooks';
import {
  AttributionSettingsDialog,
  InvestigationDialog,
  MethaneRoleDialog,
  ReconciliationSettingsDialog,
  TechnologyLibraryDialog,
} from './MethaneDialogs';
import { initialJoin, joinStep, type JoinForm } from './join-form';
import {
  FIXED_OFFSETS,
  initialLocalTime,
  localTimeColumns,
  localTimeStep,
  offsetsText,
  wallText,
  withCountry,
  zoneCountries,
  zonesOf,
  type LocalTimeForm,
} from './local-time-form';
import { MethodsDialog } from './MethodsDialog';
import {
  DAY_STARTS,
  INTERVAL_LABELS,
  METHOD_LABELS,
  hasDays,
  hasInterpolation,
  initialResample,
  methodsFor,
  resampleStep,
  timeColumns,
  valueFor,
  weighsDates,
  type ResampleForm,
} from './resample-form';
import { closeDialog, useViews } from './store';
import { TID } from './testids';

/**
 * What the views keep mounted whatever the layout (decisions D-27 and D-28): the dialogs commands
 * open, and the watch that keeps a redo offered across saves and exports.
 */
export function ViewsHost(p: { engine: EngineClient }): React.JSX.Element | null {
  useRedoWatch(p.engine);
  return <DialogHost engine={p.engine} />;
}

/** Renders whichever dialog a command asked for. */
export function DialogHost(p: { engine: EngineClient }): React.JSX.Element | null {
  const d = useViews((s) => s.dialog);
  if (d === null) return null;
  switch (d.kind) {
    case 'convert':
      return (
        <ConvertUnitsDialog
          engine={p.engine}
          datasetId={d.datasetId}
          columnId={d.columnId ?? null}
          onClose={closeDialog}
        />
      );
    case 'transform':
      return <TransformCrsDialog engine={p.engine} datasetId={d.datasetId} onClose={closeDialog} />;
    case 'localTime':
      return <LocalTimeDialog engine={p.engine} datasetId={d.datasetId} onClose={closeDialog} />;
    case 'filter':
      return <FilterDialog engine={p.engine} datasetId={d.datasetId} onClose={closeDialog} />;
    case 'columns':
      return <ColumnsDialog engine={p.engine} datasetId={d.datasetId} onClose={closeDialog} />;
    case 'resample':
      return <ResampleDialog engine={p.engine} datasetId={d.datasetId} onClose={closeDialog} />;
    case 'calculate':
      return <CalculateDialog engine={p.engine} datasetId={d.datasetId} onClose={closeDialog} />;
    case 'join':
      return <JoinDialog engine={p.engine} datasetId={d.datasetId} onClose={closeDialog} />;
    case 'override':
      return (
        <OverrideDialog engine={p.engine} datasetId={d.datasetId} columnId={d.columnId ?? null} onClose={closeDialog} />
      );
    case 'area':
      return <ProjectAreaDialog engine={p.engine} onClose={closeDialog} />;
    case 'conventions':
      return <ConventionsDialog engine={p.engine} onClose={closeDialog} />;
    case 'technologies':
      return <TechnologyLibraryDialog engine={p.engine} onClose={closeDialog} />;
    case 'methaneRole':
      return <MethaneRoleDialog engine={p.engine} datasetId={d.datasetId} onClose={closeDialog} />;
    case 'reconciliation':
      return <ReconciliationSettingsDialog engine={p.engine} onClose={closeDialog} />;
    case 'investigation':
      return <InvestigationDialog engine={p.engine} site={d.site} onClose={closeDialog} />;
    case 'attribution':
      return <AttributionSettingsDialog engine={p.engine} onClose={closeDialog} />;
    case 'contract':
      return <ContractDialog engine={p.engine} datasetId={d.datasetId} onClose={closeDialog} />;
    case 'place':
      return <PlaceDialog engine={p.engine} datasetId={d.datasetId} onClose={closeDialog} />;
    case 'openReport':
      return <OpenReportDialog report={d.report} onClose={closeDialog} />;
    case 'licences':
      return <LicencesDialog onClose={closeDialog} />;
    case 'methods':
      return <MethodsDialog engine={p.engine} onClose={closeDialog} />;
    case 'comment':
      return <CommentDialog engine={p.engine} issueId={d.issueId} onClose={closeDialog} />;
    case 'newProject':
      return <NewProjectDialog engine={p.engine} onClose={closeDialog} />;
    case 'assign':
      return <AssignDialog engine={p.engine} issueId={d.issueId} assignee={d.assignee} onClose={closeDialog} />;
    case 'signoff':
      return <SignOffDialog engine={p.engine} datasetId={d.datasetId} onClose={closeDialog} />;
    case 'profile':
      return <SwitchProfileDialog engine={p.engine} onClose={closeDialog} />;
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

function useSchema(engine: EngineClient, datasetId: DatasetId, stage: 'working' | 'output') {
  return useEngineQuery(engine, `${stage}:${datasetId}`, () => engine.getSchema(datasetId, stage), [
    'schema',
    'steps',
    'datasets',
  ]);
}

/** Debounced engine preview of a step, so typing does not flood the engine. */
function useStepPreview(engine: EngineClient, datasetId: DatasetId, step: StepInput | null): StepPreview | null {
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

// ---------------------------------------------------------------------------------------------
// Convert units

export function ConvertUnitsDialog(p: {
  engine: EngineClient;
  datasetId: DatasetId;
  columnId: ColumnId | null;
  onClose(): void;
}): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const schema = useSchema(engine, datasetId, 'working');
  const numeric = (schema.data?.columns ?? []).filter(
    (c) => (c.type.value === 'number' || c.type.value === 'integer') && c.unit.value !== null,
  );
  const [columnId, setColumnId] = useState<ColumnId | null>(p.columnId);
  const column = numeric.find((c) => c.id === (columnId ?? numeric[0]?.id));
  const [toUnit, setToUnit] = useState('');
  const [mode, setMode] = useState<'replace' | 'add_column'>('replace');
  const reason = useReasonPrompt();
  const units = useEngineQuery<UnitInfo[]>(
    engine,
    column?.unit.value == null ? null : `units:${column.unit.value}`,
    () => engine.listUnits({ compatibleWith: column?.unit.value ?? '' }),
    [],
  );
  const step: StepInput | null =
    column === undefined || toUnit.trim() === ''
      ? null
      : { kind: 'convert_unit', columnId: column.id, toUnit: toUnit.trim(), mode };
  const preview = useStepPreview(engine, datasetId, step);

  const apply = async () => {
    if (step === null || preview?.ok !== true) return;
    const label = t('Convert {column} to {unit}', { column: column?.name ?? '', unit: toUnit });
    const why = await reason.ask(label, t('Report {column} in {unit}', { column: column?.name ?? '', unit: toUnit }));
    if (why === null) return;
    if (await applyStep(engine, datasetId, step, why, label)) p.onClose();
  };

  return (
    <Modal
      title={t('Convert units')}
      testId={TID.convertDialog}
      wide
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={preview?.ok !== true}
            onClick={() => void apply()}
          >
            {t('Convert…')}
          </button>
        </>
      }
    >
      {numeric.length === 0 ? (
        <p>{t("This dataset has no number columns with a unit. Set a column's unit first (Override detection).")}</p>
      ) : (
        <div className="tw-form-grid">
          <label className="tw-field">
            <span>{t('Column')}</span>
            <select value={column?.id ?? ''} onChange={(e) => setColumnId(e.target.value)}>
              {numeric.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} [{c.unit.value}]
                </option>
              ))}
            </select>
          </label>
          <label className="tw-field">
            <span>{t('Convert to')}</span>
            <input
              list="tw-convert-units"
              data-testid={TID.convertUnit}
              placeholder={t('for example kPa')}
              value={toUnit}
              onChange={(e) => setToUnit(e.target.value)}
            />
            <datalist id="tw-convert-units">
              {(units.data ?? [])
                .filter((u) => u.code !== column?.unit.value)
                .map((u) => (
                  <option key={u.code} value={u.code}>
                    {u.label}
                  </option>
                ))}
            </datalist>
          </label>
          <fieldset className="tw-field" data-testid={TID.convertMode}>
            <legend>{t('Result')}</legend>
            <label>
              <input type="radio" name="mode" checked={mode === 'replace'} onChange={() => setMode('replace')} />{' '}
              {t('Replace the column')}
            </label>
            <label>
              <input type="radio" name="mode" checked={mode === 'add_column'} onChange={() => setMode('add_column')} />{' '}
              {t('Add a converted column')}
            </label>
          </fieldset>
        </div>
      )}
      {column !== undefined && (units.data?.length ?? 0) > 0 && (
        <p className="tw-hint">
          {t('Units {unit} converts to without changing convention: {units}', {
            unit: column.unit.value ?? '',
            units: (units.data ?? [])
              .filter((u) => u.code !== column.unit.value)
              .map((u) => u.code)
              .join(', '),
          })}
        </p>
      )}
      <div data-testid={TID.convertPreview} aria-live="polite">
        {preview !== null && !preview.ok && <ErrorNote error={preview.error} />}
        {preview !== null && preview.ok && (
          <div className="tw-preview-box">
            <p>
              <strong>{engineText(preview.description, preview.descriptionText, t)}</strong>
            </p>
            {preview.method !== undefined && (
              <dl className="tw-kv">
                <dt>{t('Formula')}</dt>
                <dd className="tw-mono">{preview.method.formula}</dd>
                <dt>{t('Factor')}</dt>
                <dd className="tw-mono">
                  × {preview.method.fromFactor} / {preview.method.toFactor}
                </dd>
                <dt>{t('Source')}</dt>
                <dd>{preview.method.source}</dd>
                <dt>{t('Registry')}</dt>
                <dd>{preview.method.registryVersion}</dd>
              </dl>
            )}
            <table className="tw-table tw-sample">
              <thead>
                <tr>
                  <th scope="col">{t('Row')}</th>
                  <th scope="col" className="tw-num">
                    {t('Before [{unit}]', { unit: column?.unit.value ?? '' })}
                  </th>
                  <th scope="col" className="tw-num">
                    {t('After [{unit}]', { unit: toUnit })}
                  </th>
                </tr>
              </thead>
              <tbody>
                {preview.sample.slice(0, 8).map((s) => (
                  <tr key={s.rowId}>
                    <td className="tw-num">{s.rowId + 1}</td>
                    <td className="tw-num">{formatCell(s.before, 'number')}</td>
                    <td className="tw-num">{formatCell(s.after, 'number')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {reason.element}
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Transform coordinates

/**
 * Moves the dataset's coordinates to another coordinate reference system (FR-PRC-02): the geometry
 * column, or the longitude and latitude or easting and northing columns, are replaced by
 * transformed ones. The preview names the EPSG operations and their accuracy, which the log keeps.
 */
export function TransformCrsDialog(p: {
  engine: EngineClient;
  datasetId: DatasetId;
  onClose(): void;
}): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const schema = useSchema(engine, datasetId, 'working');
  const systems = useEngineQuery<CrsInfo[]>(engine, 'crs', () => engine.listCrs(), []);
  const from = schema.data?.crs?.value.code ?? 'unknown';
  const nameOf = (code: string) => systems.data?.find((s) => s.code === code)?.name;
  const [chosen, setChosen] = useState<string | null>(null);
  // WGS 84 unless the data is in it already, which is what a map and GeoJSON need.
  const toCrs = chosen ?? (from === 'EPSG:4326' || from === 'OGC:CRS84' ? '' : 'EPSG:4326');
  const reason = useReasonPrompt();
  const step: StepInput | null = toCrs === '' ? null : { kind: 'transform_crs', toCrs };
  const preview = useStepPreview(engine, datasetId, step);

  const apply = async () => {
    if (step === null || preview?.ok !== true) return;
    const label = t('Transform coordinates to {crs}', { crs: toCrs });
    const why = await reason.ask(label, t('Report the coordinates in {crs}', { crs: nameOf(toCrs) ?? toCrs }));
    if (why === null) return;
    if (await applyStep(engine, datasetId, step, why, label)) p.onClose();
  };

  const group = (kind: CrsInfo['kind']) =>
    (systems.data ?? [])
      .filter((s) => s.kind === kind && s.code !== from)
      .map((s) => (
        <option key={s.code} value={s.code}>
          {s.code} {s.name}
        </option>
      ));

  return (
    <Modal
      title={t('Transform coordinates')}
      testId={TID.transformDialog}
      wide
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={preview?.ok !== true}
            onClick={() => void apply()}
          >
            {t('Transform…')}
          </button>
        </>
      }
    >
      <div className="tw-form-grid">
        <div className="tw-field">
          <span>{t('From')}</span>
          <span>{from === 'unknown' ? t('Not known') : `${from} ${nameOf(from) ?? ''}`}</span>
        </div>
        <label className="tw-field">
          <span>{t('To')}</span>
          <select data-testid={TID.transformTarget} value={toCrs} onChange={(e) => setChosen(e.target.value)}>
            <option value="">{t('Choose a coordinate reference system')}</option>
            <optgroup label={t('Latitude and longitude')}>{group('geographic')}</optgroup>
            <optgroup label={t('Projected (easting and northing)')}>{group('projected')}</optgroup>
          </select>
        </label>
      </div>
      <p className="tw-hint">
        {t(
          "The coordinate columns, or the geometry column, are replaced by transformed ones. The original values stay in the data and in each cell's lineage.",
        )}
      </p>
      <div data-testid={TID.transformPreview} aria-live="polite">
        {preview !== null && !preview.ok && <ErrorNote error={preview.error} />}
        {preview !== null && preview.ok && (
          <div className="tw-preview-box">
            <p>
              <strong>{engineText(preview.description, preview.descriptionText, t)}</strong>
            </p>
            <table className="tw-table tw-sample">
              <thead>
                <tr>
                  <th scope="col">{t('Row')}</th>
                  <th scope="col" className="tw-num">
                    {t('Before [{unit}]', { unit: from })}
                  </th>
                  <th scope="col" className="tw-num">
                    {t('After [{unit}]', { unit: toCrs })}
                  </th>
                </tr>
              </thead>
              <tbody>
                {preview.sample.slice(0, 8).map((s) => (
                  <tr key={s.rowId}>
                    <td className="tw-num">{s.rowId + 1}</td>
                    <td className="tw-num">{formatCell(s.before, 'number')}</td>
                    <td className="tw-num">{formatCell(s.after, 'number')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {reason.element}
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Filter

function emptyCondition(schema: TableSchema | null): FilterCondition {
  const c = schema?.columns[0];
  return {
    columnId: c?.id ?? '',
    op: c === undefined ? 'eq' : (opsFor(c)[0] ?? 'eq'),
    value: '',
    value2: '',
    values: '',
  };
}

export function FilterDialog(p: { engine: EngineClient; datasetId: DatasetId; onClose(): void }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const schema = useSchema(engine, datasetId, 'output');
  const s = schema.data;
  const [form, setForm] = useState<FilterFormState | null>(null);
  const current: FilterFormState = form ?? { combinator: 'all', conditions: [emptyCondition(s)] };
  const [useBox, setUseBox] = useState(false);
  const [label, setLabel] = useState('');
  const reason = useReasonPrompt();
  const effective: FilterFormState = useBox
    ? { ...current, bbox: current.bbox ?? { minLon: '', minLat: '', maxLon: '', maxLat: '' } }
    : { combinator: current.combinator, conditions: current.conditions };
  const built = s === null ? null : buildPredicate(effective, s);
  const step: StepInput | null =
    built?.ok === true
      ? { kind: 'filter', predicate: built.predicate, ...(label.trim() === '' ? {} : { label: label.trim() }) }
      : null;
  const preview = useStepPreview(engine, datasetId, step);
  const update = (next: FilterFormState) => setForm(next);
  const setCondition = (i: number, patch: Partial<FilterCondition>) =>
    update({ ...current, conditions: current.conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const boxCapable = s !== null && (s.geometryColumn !== null || s.columns.some((c) => c.role.value === 'latitude'));

  const apply = async () => {
    if (step === null || preview?.ok !== true) return;
    const why = await reason.ask(t('Add a filter step'), engineText(preview.description, preview.descriptionText, t));
    if (why === null) return;
    if (await applyStep(engine, datasetId, step, why, t('Filter'))) p.onClose();
  };

  return (
    <Modal
      title={t('Filter rows')}
      testId={TID.filterDialog}
      wide
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={preview?.ok !== true}
            onClick={() => void apply()}
          >
            {t('Add filter…')}
          </button>
        </>
      }
    >
      <p className="tw-hint">
        {t('Filtered-out rows stay in the project; only the output and exports leave them out.')}
      </p>
      <label className="tw-inline-field">
        {t('Keep rows matching')}
        <select
          data-testid={TID.filterCombinator}
          value={current.combinator}
          onChange={(e) => update({ ...current, combinator: e.target.value as 'all' | 'any' })}
        >
          <option value="all">{t('all of these conditions (AND)')}</option>
          <option value="any">{t('any of these conditions (OR)')}</option>
        </select>
      </label>
      <div className="tw-conditions">
        {current.conditions.map((x, i) => {
          const col: ColumnSchema | undefined = s?.columns.find((c) => c.id === x.columnId);
          const ops = col === undefined ? [] : opsFor(col);
          const needs = x.op === 'is_null' || x.op === 'not_null' ? 0 : x.op === 'between' ? 2 : 1;
          return (
            <div key={i} className="tw-condition" role="group" aria-label={t('Condition {n}', { n: i + 1 })}>
              <select
                aria-label={t('Column')}
                data-testid={TID.filterCondition(i, 'column')}
                value={x.columnId}
                onChange={(e) => {
                  const c = s?.columns.find((y) => y.id === e.target.value);
                  setCondition(i, { columnId: e.target.value, op: c === undefined ? 'eq' : (opsFor(c)[0] ?? 'eq') });
                }}
              >
                {(s?.columns ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {c.unit.value === null ? '' : ` [${c.unit.value}]`}
                  </option>
                ))}
              </select>
              <select
                aria-label={t('Comparison')}
                data-testid={TID.filterCondition(i, 'op')}
                value={x.op}
                onChange={(e) => setCondition(i, { op: e.target.value })}
              >
                {ops.map((o) => (
                  <option key={o} value={o}>
                    {t(OP_LABELS[o])}
                  </option>
                ))}
              </select>
              {needs >= 1 && x.op === 'in' && (
                <input
                  aria-label={t('Values, separated by commas')}
                  data-testid={TID.filterCondition(i, 'values')}
                  placeholder="a, b, c"
                  value={x.values ?? ''}
                  onChange={(e) => setCondition(i, { values: e.target.value })}
                />
              )}
              {needs >= 1 && x.op !== 'in' && (
                <input
                  aria-label={needs === 2 ? t('From') : t('Value')}
                  data-testid={TID.filterCondition(i, 'value')}
                  placeholder={placeholder(col)}
                  value={x.value ?? ''}
                  onChange={(e) => setCondition(i, { value: e.target.value })}
                />
              )}
              {needs === 2 && (
                <>
                  <span>{t('and')}</span>
                  <input
                    aria-label={t('To')}
                    data-testid={TID.filterCondition(i, 'value2')}
                    placeholder={placeholder(col)}
                    value={x.value2 ?? ''}
                    onChange={(e) => setCondition(i, { value2: e.target.value })}
                  />
                </>
              )}
              <button
                type="button"
                aria-label={t('Remove condition {n}', { n: i + 1 })}
                onClick={() => update({ ...current, conditions: current.conditions.filter((_, j) => j !== i) })}
              >
                ×
              </button>
            </div>
          );
        })}
        <button
          type="button"
          data-testid={TID.filterAdd}
          onClick={() => update({ ...current, conditions: [...current.conditions, emptyCondition(s)] })}
        >
          {t('+ Add condition')}
        </button>
      </div>
      {boxCapable && (
        <fieldset className="tw-bbox">
          <legend>
            <label>
              <input type="checkbox" checked={useBox} onChange={(e) => setUseBox(e.target.checked)} />{' '}
              {t('Inside a bounding box (WGS84 degrees)')}
            </label>
          </legend>
          {useBox &&
            (['minLon', 'minLat', 'maxLon', 'maxLat'] as const).map((k) => (
              <label key={k} className="tw-field">
                <span>
                  {t(
                    {
                      minLon: msg('West (min lon)'),
                      minLat: msg('South (min lat)'),
                      maxLon: msg('East (max lon)'),
                      maxLat: msg('North (max lat)'),
                    }[k],
                  )}
                </span>
                <input
                  inputMode="decimal"
                  value={effective.bbox?.[k] ?? ''}
                  onChange={(e) =>
                    update({
                      ...current,
                      bbox: {
                        ...(current.bbox ?? { minLon: '', minLat: '', maxLon: '', maxLat: '' }),
                        [k]: e.target.value,
                      },
                    })
                  }
                />
              </label>
            ))}
        </fieldset>
      )}
      <label className="tw-field">
        <span>{t('Label (optional)')}</span>
        <input
          value={label}
          placeholder={t('for example January 2026 only')}
          onChange={(e) => setLabel(e.target.value)}
        />
      </label>
      <div data-testid={TID.filterPreview} aria-live="polite" className="tw-preview-box">
        {built !== null && !built.ok && <p className="tw-fail">{built.message}</p>}
        {preview !== null && !preview.ok && <ErrorNote error={preview.error} />}
        {preview?.ok === true && (
          <p>
            {richText(
              t('<b>{step}</b> — keeps {count, plural, one {# row} other {# rows}}.', {
                step: engineText(preview.description, preview.descriptionText, t),
                count: preview.resultingRows ?? 0,
              }),
              { b: (inner) => <strong>{inner}</strong> },
            )}
          </p>
        )}
      </div>
      {reason.element}
    </Modal>
  );
}

function placeholder(c: ColumnSchema | undefined): string {
  switch (c?.type.value) {
    case 'date':
      return 'YYYY-MM-DD';
    case 'datetime':
      return t('YYYY-MM-DD or YYYY-MM-DDTHH:MM');
    case 'number':
    case 'integer':
      return t('number');
    case 'boolean':
      return t('true or false');
    default:
      return t('text');
  }
}

// ---------------------------------------------------------------------------------------------
// Columns

export function ColumnsDialog(p: { engine: EngineClient; datasetId: DatasetId; onClose(): void }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const schema = useSchema(engine, datasetId, 'output');
  const [order, setOrder] = useState<{ id: ColumnId; keep: boolean }[] | null>(null);
  const columns = schema.data?.columns ?? [];
  const list = order ?? columns.map((c) => ({ id: c.id, keep: true }));
  const name = (id: ColumnId) => columns.find((c) => c.id === id)?.name ?? id;
  const reason = useReasonPrompt();
  const kept = list.filter((x) => x.keep).map((x) => x.id);
  const unchanged = order === null || JSON.stringify(kept) === JSON.stringify(columns.map((c) => c.id));
  const move = (i: number, by: number) => {
    const next = [...list];
    const [item] = next.splice(i, 1);
    if (item === undefined) return;
    next.splice(Math.max(0, Math.min(next.length, i + by)), 0, item);
    setOrder(next);
  };
  const apply = async () => {
    const why = await reason.ask(
      t('Choose output columns'),
      t('{count, plural, one {Keep # column} other {Keep # columns}}', { count: kept.length }),
    );
    if (why === null) return;
    if (await applyStep(engine, datasetId, { kind: 'select_columns', columnIds: kept }, why, t('Columns'))) p.onClose();
  };
  return (
    <Modal
      title={t('Output columns')}
      testId={TID.columnsDialog}
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={unchanged || kept.length === 0}
            onClick={() => void apply()}
          >
            {t('Apply…')}
          </button>
        </>
      }
    >
      <p className="tw-hint">
        {t('Untick columns to leave them out of the output; use the arrows to change their order.')}
      </p>
      <ul className="tw-orderable" aria-label={t('Columns')}>
        {list.map((x, i) => (
          <li key={x.id}>
            <label>
              <input
                type="checkbox"
                checked={x.keep}
                onChange={(e) => setOrder(list.map((y) => (y.id === x.id ? { ...y, keep: e.target.checked } : y)))}
              />{' '}
              {name(x.id)}
            </label>
            <span className="tw-toolbar-spacer" />
            <button
              type="button"
              aria-label={t('Move {column} up', { column: name(x.id) })}
              disabled={i === 0}
              onClick={() => move(i, -1)}
            >
              ↑
            </button>
            <button
              type="button"
              aria-label={t('Move {column} down', { column: name(x.id) })}
              disabled={i === list.length - 1}
              onClick={() => move(i, 1)}
            >
              ↓
            </button>
          </li>
        ))}
      </ul>
      {reason.element}
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Calculate column

const NUMBER_OPTION = '#number';

function OperandField(p: {
  index: number;
  columns: ColumnSchema[];
  value: OperandForm;
  onChange(v: OperandForm): void;
}): React.JSX.Element {
  const t = useT();
  return (
    <>
      <select
        aria-label={p.index === 0 ? t('First value') : t('Value {n}', { n: p.index + 1 })}
        data-testid={TID.calculateOperand(p.index, 'source')}
        value={p.value.kind === 'column' ? p.value.column : NUMBER_OPTION}
        onChange={(e) =>
          p.onChange(
            e.target.value === NUMBER_OPTION
              ? { kind: 'number', text: '' }
              : { kind: 'column', column: e.target.value },
          )
        }
      >
        {p.columns.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
            {c.unit.value === null ? '' : ` [${c.unit.value}]`}
          </option>
        ))}
        <option value={NUMBER_OPTION}>{t('A number…')}</option>
      </select>
      {p.value.kind === 'number' && (
        <input
          aria-label={t('Number')}
          inputMode="decimal"
          data-testid={TID.calculateOperand(p.index, 'number')}
          value={p.value.text}
          onChange={(e) => p.onChange({ kind: 'number', text: e.target.value })}
        />
      )}
    </>
  );
}

export function CalculateDialog(p: { engine: EngineClient; datasetId: DatasetId; onClose(): void }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const schema = useSchema(engine, datasetId, 'working');
  const s = schema.data;
  const [form, setForm] = useState<CalculateForm | null>(null);
  const current = form ?? (s === null ? null : initialCalculate(s));
  const built = current === null ? null : calculateStep(current);
  const preview = useStepPreview(engine, datasetId, built?.ok === true ? built.step : null);
  const reason = useReasonPrompt();
  const columns = s === null ? [] : numberColumns(s);
  const update = (patch: Partial<CalculateForm>) => {
    if (current !== null) setForm({ ...current, ...patch });
  };
  const apply = async () => {
    if (built?.ok !== true || preview?.ok !== true) return;
    const why = await reason.ask(
      t('Add a calculated column'),
      engineText(preview.description, preview.descriptionText, t),
    );
    if (why === null) return;
    if (await applyStep(engine, datasetId, built.step, why, t('Calculate'))) p.onClose();
  };
  return (
    <Modal
      title={t('Calculate a column')}
      testId={TID.calculateDialog}
      wide
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={preview?.ok !== true}
            onClick={() => void apply()}
          >
            {t('Add column…')}
          </button>
        </>
      }
    >
      <p className="tw-hint">
        {t(
          'The new column is worked out for every row from number columns and numbers, one operation after another. Its unit follows from the units it reads: values in two units are not added until one is converted. A missing value or a division by zero gives no value.',
        )}
      </p>
      {s !== null && current === null && (
        <p className="tw-fail">{t('The data has no number column to calculate from.')}</p>
      )}
      {current !== null && (
        <>
          <label className="tw-field">
            <span>{t('Name of the new column')}</span>
            <input
              data-testid={TID.calculateName}
              value={current.name}
              placeholder={t('for example GOR')}
              onChange={(e) => update({ name: e.target.value })}
            />
          </label>
          <div className="tw-conditions">
            <div className="tw-condition" role="group" aria-label={t('First value')}>
              <OperandField index={0} columns={columns} value={current.first} onChange={(first) => update({ first })} />
            </div>
            {current.rest.map((x, i) => (
              <div key={i} className="tw-condition" role="group" aria-label={t('Operation {n}', { n: i + 1 })}>
                <select
                  aria-label={t('Operation')}
                  data-testid={TID.calculateOperand(i + 1, 'op')}
                  value={x.op}
                  onChange={(e) =>
                    update({
                      rest: current.rest.map((y, j) => (j === i ? { ...y, op: e.target.value as CalculationOp } : y)),
                    })
                  }
                >
                  {(Object.keys(CALCULATION_OPS) as CalculationOp[]).map((o) => (
                    <option key={o} value={o}>
                      {t(CALCULATION_OPS[o])}
                    </option>
                  ))}
                </select>
                <OperandField
                  index={i + 1}
                  columns={columns}
                  value={x.operand}
                  onChange={(operand) =>
                    update({ rest: current.rest.map((y, j) => (j === i ? { ...y, operand } : y)) })
                  }
                />
                <button
                  type="button"
                  aria-label={t('Remove operation {n}', { n: i + 1 })}
                  onClick={() => update({ rest: current.rest.filter((_, j) => j !== i) })}
                >
                  ✕
                </button>
              </div>
            ))}
            <button
              type="button"
              data-testid={TID.calculateAdd}
              disabled={columns.length === 0}
              onClick={() => {
                const next = columns[1] ?? columns[0];
                if (next !== undefined)
                  update({ rest: [...current.rest, { op: 'add', operand: { kind: 'column', column: next.id } }] });
              }}
            >
              {t('+ Add operation')}
            </button>
          </div>
        </>
      )}
      <div data-testid={TID.calculatePreview} aria-live="polite" className="tw-preview-box">
        {built !== null && !built.ok && <p className="tw-fail">{built.message}</p>}
        {preview !== null && !preview.ok && <ErrorNote error={preview.error} />}
        {preview?.ok === true && (
          <>
            <p>
              <strong>{engineText(preview.description, preview.descriptionText, t)}</strong>
            </p>
            <p className="tw-muted">
              {t('First values: {values}', {
                values: preview.sample
                  .slice(0, 5)
                  .map((x) => formatCell(x.after, 'number') || t('none'))
                  .join(', '),
              })}
            </p>
          </>
        )}
      </div>
      {reason.element}
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Join

export function JoinDialog(p: { engine: EngineClient; datasetId: DatasetId; onClose(): void }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const others = (useProject()?.datasets ?? []).filter((d) => d.id !== datasetId);
  const [otherId, setOtherId] = useState<DatasetId | null>(others[0]?.id ?? null);
  const here = useSchema(engine, datasetId, 'working').data;
  const there = useEngineQuery(
    engine,
    otherId === null ? null : `output:${otherId}`,
    () => engine.getSchema(otherId as DatasetId, 'output'),
    ['schema', 'steps', 'datasets'],
  ).data;
  const [form, setForm] = useState<JoinForm | null>(null);
  const current =
    form !== null && form.datasetId === otherId
      ? form
      : here !== null && there !== null && there.datasetId === otherId
        ? initialJoin(otherId, here, there)
        : null;
  const step = current === null ? null : joinStep(current);
  const preview = useStepPreview(engine, datasetId, step);
  const reason = useReasonPrompt();
  const unitOf = (c: ColumnSchema) => (c.unit.value === null ? '' : ` [${c.unit.value}]`);
  const update = (patch: Partial<JoinForm>) => {
    if (current !== null) setForm({ ...current, ...patch });
  };
  const apply = async () => {
    if (step === null || preview?.ok !== true) return;
    const why = await reason.ask(
      t('Join columns from another dataset'),
      engineText(preview.description, preview.descriptionText, t),
    );
    if (why === null) return;
    if (await applyStep(engine, datasetId, step, why, t('Join'))) p.onClose();
  };
  return (
    <Modal
      title={t('Join columns from another dataset')}
      testId={TID.joinDialog}
      wide
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={preview?.ok !== true}
            onClick={() => void apply()}
          >
            {t('Add columns…')}
          </button>
        </>
      }
    >
      <p className="tw-hint">
        {t(
          "Each row here takes the values of the one row of the other dataset's output whose keys equal its own, as that output is now; later changes there do not reach this step. A key the other dataset holds twice is refused, so no row here is ever doubled.",
        )}
      </p>
      {others.length === 0 && <p className="tw-fail">{t('Import another dataset to join it.')}</p>}
      {others.length > 0 && (
        <label className="tw-field">
          <span>{t('Other dataset')}</span>
          <select
            data-testid={TID.joinDataset}
            value={otherId ?? ''}
            onChange={(e) => {
              setOtherId(e.target.value);
              setForm(null);
            }}
          >
            {others.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {current !== null && here !== null && there !== null && (
        <>
          <fieldset className="tw-section">
            <legend>{t('Match rows where')}</legend>
            <div className="tw-conditions">
              {current.keys.map((k, i) => (
                <div key={i} className="tw-condition" role="group" aria-label={t('Key {n}', { n: i + 1 })}>
                  <select
                    aria-label={t('Column here')}
                    data-testid={TID.joinKey(i, 'left')}
                    value={k.left}
                    onChange={(e) =>
                      update({ keys: current.keys.map((x, j) => (j === i ? { ...x, left: e.target.value } : x)) })
                    }
                  >
                    {here.columns.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                  <span>{t('equals')}</span>
                  <select
                    aria-label={t('Column of {dataset}', { dataset: there.name })}
                    data-testid={TID.joinKey(i, 'right')}
                    value={k.right}
                    onChange={(e) =>
                      update({ keys: current.keys.map((x, j) => (j === i ? { ...x, right: e.target.value } : x)) })
                    }
                  >
                    {there.columns.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    aria-label={t('Remove key {n}', { n: i + 1 })}
                    disabled={current.keys.length === 1}
                    onClick={() => update({ keys: current.keys.filter((_, j) => j !== i) })}
                  >
                    ✕
                  </button>
                </div>
              ))}
              <button
                type="button"
                data-testid={TID.joinAddKey}
                onClick={() => {
                  const [l, r] = [here.columns[0], there.columns[0]];
                  if (l !== undefined && r !== undefined)
                    update({ keys: [...current.keys, { left: l.id, right: r.id }] });
                }}
              >
                {t('+ Add key')}
              </button>
            </div>
          </fieldset>
          <fieldset className="tw-section">
            <legend>{t('Columns to add')}</legend>
            {current.columns.map((x) => {
              const c = there.columns.find((y) => y.id === x.column);
              return (
                <div key={x.column} className="tw-condition">
                  <label className="tw-radio">
                    <input
                      type="checkbox"
                      data-testid={TID.joinColumn(x.column)}
                      checked={x.add}
                      onChange={(e) =>
                        update({
                          columns: current.columns.map((y) =>
                            y.column === x.column ? { ...y, add: e.target.checked } : y,
                          ),
                        })
                      }
                    />{' '}
                    {c?.name ?? x.column}
                    {c === undefined ? '' : unitOf(c)}
                  </label>
                  {x.add && (
                    <input
                      aria-label={t('Name of {column} here', { column: c?.name ?? x.column })}
                      data-testid={TID.joinName(x.column)}
                      value={x.name}
                      onChange={(e) =>
                        update({
                          columns: current.columns.map((y) =>
                            y.column === x.column ? { ...y, name: e.target.value } : y,
                          ),
                        })
                      }
                    />
                  )}
                </div>
              );
            })}
          </fieldset>
        </>
      )}
      <div data-testid={TID.joinPreview} aria-live="polite" className="tw-preview-box">
        {current !== null && step === null && <p className="tw-fail">{t('Tick a column to add.')}</p>}
        {preview !== null && !preview.ok && <ErrorNote error={preview.error} />}
        {preview?.ok === true && (
          <p>
            {richText(
              t('<b>{step}</b> — {count, plural, one {# row finds} other {# rows find}} no match.', {
                step: engineText(preview.description, preview.descriptionText, t),
                count: preview.unmatched ?? 0,
              }),
              { b: (inner) => <strong>{inner}</strong> },
            )}
          </p>
        )}
      </div>
      {reason.element}
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Resample

export function ResampleDialog(p: { engine: EngineClient; datasetId: DatasetId; onClose(): void }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const schema = useSchema(engine, datasetId, 'output');
  const s = schema.data;
  const [form, setForm] = useState<ResampleForm | null>(null);
  const current = form ?? (s === null ? null : initialResample(s));
  const days = current !== null && s !== null && hasDays(current, s);
  const between = current !== null && s !== null && hasInterpolation(current, s);
  const dated = current !== null && s !== null && weighsDates(current, s);
  const list = useEngineQuery<TimeZoneList>(engine, days ? 'time-zones' : null, () => engine.listTimeZones(), []).data;
  const step = current === null || s === null ? null : resampleStep(current, s);
  const preview = useStepPreview(engine, datasetId, step);
  const reason = useReasonPrompt();
  const columns = s?.columns ?? [];
  const unitOf = (c: ColumnSchema) => (c.unit.value === null ? '' : ` [${c.unit.value}]`);
  const update = (patch: Partial<ResampleForm>) => {
    if (current !== null) setForm({ ...current, ...patch });
  };
  const setValue = (i: number, column: ColumnId, method: AggregationMethod) => {
    const c = columns.find((x) => x.id === column);
    if (current === null || c === undefined) return;
    update({ values: current.values.map((v, j) => (j === i ? valueFor(c, method) : v)) });
  };
  const apply = async () => {
    if (step === null || preview?.ok !== true) return;
    const why = await reason.ask(t('Resample the output'), engineText(preview.description, preview.descriptionText, t));
    if (why === null) return;
    if (await applyStep(engine, datasetId, step, why, t('Resample'))) p.onClose();
  };
  return (
    <Modal
      title={t('Resample a time series')}
      testId={TID.resampleDialog}
      wide
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={preview?.ok !== true}
            onClick={() => void apply()}
          >
            {t('Resample…')}
          </button>
        </>
      }
    >
      <p className="tw-hint">
        {t(
          "The output becomes one row per period of each series. Hours are UTC's; days start at midnight UTC unless another hour or a time zone's clocks are chosen, and weeks start on Monday. Empty periods are never filled in. A resample is the last step: remove it to add another.",
        )}
      </p>
      {s !== null && current === null && (
        <p className="tw-fail">{t('The output has no date or date-time column to resample by.')}</p>
      )}
      {current !== null && (
        <>
          <div className="tw-form-grid">
            <label className="tw-field">
              <span>{t('Time column')}</span>
              <select
                data-testid={TID.resampleTime}
                value={current.time}
                onChange={(e) => update({ time: e.target.value })}
              >
                {(s === null ? [] : timeColumns(s)).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="tw-field">
              <span>{t('Interval')}</span>
              <select
                data-testid={TID.resampleInterval}
                value={current.interval}
                onChange={(e) => update({ interval: e.target.value as ResampleInterval })}
              >
                {(Object.keys(INTERVAL_LABELS) as ResampleInterval[]).map((i) => (
                  <option key={i} value={i}>
                    {t(INTERVAL_LABELS[i])}
                  </option>
                ))}
              </select>
            </label>
            {days && (
              <label className="tw-field">
                <span>{t('Each day starts at')}</span>
                <select
                  data-testid={TID.resampleDayStart}
                  value={current.dayStart}
                  onChange={(e) => update({ dayStart: Number(e.target.value) })}
                >
                  {DAY_STARTS.map(([hour, text]) => (
                    <option key={hour} value={hour}>
                      {text}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {days && (
            <fieldset className="tw-section">
              <legend>{t('The clocks the days are counted on')}</legend>
              <div className="tw-choice-row">
                {(
                  [
                    ['utc', msg('UTC')],
                    ['zone', msg('A time zone, with its daylight saving time')],
                    ['fixed', msg('A fixed offset from UTC, all year')],
                  ] as const
                ).map(([clock, text]) => (
                  <label key={clock}>
                    <input
                      type="radio"
                      name="tw-resample-clock"
                      data-testid={TID.resampleClock(clock)}
                      checked={current.clock === clock}
                      onChange={() => update({ clock })}
                    />{' '}
                    {t(text)}
                  </label>
                ))}
              </div>
              {current.clock !== 'utc' && (
                <ClockFields<ResampleForm>
                  mode={current.clock}
                  form={current}
                  list={list}
                  ids={{ country: TID.resampleCountry, zone: TID.resampleZone, offset: TID.resampleOffset }}
                  onChange={setForm}
                />
              )}
              <p className="tw-hint">
                {t(
                  'A day is named by the date it starts on and lasts until the next one starts, so a day in which the clocks change has 23 or 25 hours. Where the clocks jump over the hour a day starts at, it starts at the jump; where they go back over it, at the first of the two.',
                )}
              </p>
            </fieldset>
          )}
          <fieldset className="tw-section">
            <legend>{t('One series per')}</legend>
            {columns
              .filter((c) => c.id !== current.time)
              .map((c) => (
                <label key={c.id} className="tw-radio">
                  <input
                    type="checkbox"
                    data-testid={TID.resampleSeries(c.id)}
                    checked={current.by.includes(c.id)}
                    onChange={(e) =>
                      update({
                        by: e.target.checked ? [...current.by, c.id] : current.by.filter((id) => id !== c.id),
                      })
                    }
                  />{' '}
                  {c.name}
                </label>
              ))}
            <p className="tw-hint">{t('With none ticked, the whole output is one series.')}</p>
          </fieldset>
          <fieldset className="tw-section">
            <legend>{t('Values')}</legend>
            <div className="tw-conditions">
              {current.values.map((v, i) => {
                const c = columns.find((x) => x.id === v.column);
                return (
                  <div key={i} className="tw-condition" role="group" aria-label={t('Value {n}', { n: i + 1 })}>
                    <select
                      aria-label={t('Column')}
                      data-testid={TID.resampleValue(i, 'column')}
                      value={v.column}
                      onChange={(e) => setValue(i, e.target.value, v.method)}
                    >
                      {columns.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name}
                          {unitOf(x)}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={t('Method')}
                      data-testid={TID.resampleValue(i, 'method')}
                      value={v.method}
                      onChange={(e) => setValue(i, v.column, e.target.value as AggregationMethod)}
                    >
                      {(c === undefined ? [] : methodsFor(c)).map((m) => (
                        <option key={m} value={m}>
                          {t(METHOD_LABELS[m])}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      aria-label={t('Remove value {n}', { n: i + 1 })}
                      onClick={() => update({ values: current.values.filter((_, j) => j !== i) })}
                    >
                      ✕
                    </button>
                  </div>
                );
              })}
              <button
                type="button"
                data-testid={TID.resampleAdd}
                disabled={columns.length === 0}
                onClick={() => {
                  const c = columns.find((x) => x.id !== current.time && !current.by.includes(x.id)) ?? columns[0];
                  if (c !== undefined) update({ values: [...current.values, valueFor(c, 'mean')] });
                }}
              >
                {t('+ Add value')}
              </button>
            </div>
            {dated && (
              <p className="tw-hint">
                {t(
                  "A time-weighted value weighs each date's value by the day it holds for; a date with no row has no value.",
                )}
              </p>
            )}
          </fieldset>
          {between && (
            <fieldset className="tw-section">
              <legend>{t('Between readings')}</legend>
              {(
                [
                  ['step', msg('Each value holds until the next reading (step)')],
                  ['linear', msg('In a straight line from each reading to the next (linear)')],
                ] as const
              ).map(([value, text]) => (
                <label key={value} className="tw-radio">
                  <input
                    type="radio"
                    name="tw-resample-interpolation"
                    data-testid={TID.resampleInterpolation(value)}
                    checked={current.interpolation === value}
                    onChange={() => update({ interpolation: value })}
                  />{' '}
                  {t(text)}
                </label>
              ))}
              <p className="tw-hint">
                {t(
                  'A time-weighted value weighs each reading by the time it holds for in a period, split where periods meet. The last reading of a series holds for no time, and a reading with no value leaves its time without one: the hours with a value show how much of each period is covered. Step suits meters and historians that record a value when it changes; linear suits a quantity read as it changes smoothly.',
                )}
              </p>
            </fieldset>
          )}
          <fieldset className="tw-section">
            <legend>{t("Empty periods between a series' first and last")}</legend>
            {(
              [
                ['mark', msg('List them with no values, marked in a Gap column')],
                ['omit', msg('Leave them out')],
              ] as const
            ).map(([value, text]) => (
              <label key={value} className="tw-radio">
                <input
                  type="radio"
                  name="tw-resample-gaps"
                  data-testid={TID.resampleGaps(value)}
                  checked={current.gaps === value}
                  onChange={() => update({ gaps: value })}
                />{' '}
                {t(text)}
              </label>
            ))}
          </fieldset>
        </>
      )}
      <div data-testid={TID.resamplePreview} aria-live="polite" className="tw-preview-box">
        {current !== null && step === null && (
          <p className="tw-fail">
            {current.values.length === 0
              ? t('Add a value to aggregate.')
              : t('Choose the time zone whose clocks the days are counted on.')}
          </p>
        )}
        {preview !== null && !preview.ok && <ErrorNote error={preview.error} />}
        {preview?.ok === true && (
          <p>
            {richText(
              t('<b>{step}</b> — makes {count, plural, one {# row} other {# rows}}.', {
                step: engineText(preview.description, preview.descriptionText, t),
                count: preview.resultingRows ?? 0,
              }),
              { b: (inner) => <strong>{inner}</strong> },
            )}
          </p>
        )}
      </div>
      {reason.element}
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Local time

/**
 * The clocks a dialog reads times on or counts days on (SAD decisions D-43 and D-44): a zone of the
 * registry listTimeZones gives, found by country, or a fixed offset from UTC, with what each holds.
 */
function ClockFields<F extends { country: string; zone: string; offset: string }>(p: {
  mode: 'zone' | 'fixed';
  form: F;
  list: TimeZoneList | null;
  ids: { country: string; zone: string; offset: string };
  onChange(form: F): void;
}): React.JSX.Element {
  const t = useT();
  const { form, list } = p;
  return (
    <>
      {p.mode === 'zone' ? (
        <div className="tw-form-grid">
          <label className="tw-field">
            <span>{t('Country')}</span>
            <select
              data-testid={p.ids.country}
              value={form.country}
              onChange={(e) => list !== null && p.onChange(withCountry(form, list, e.target.value))}
            >
              <option value="">{t('Every country')}</option>
              {(list === null ? [] : zoneCountries(list)).map(([code, name]) => (
                <option key={code} value={code}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className="tw-field tw-field-wide">
            <span>{t('Time zone')}</span>
            <select
              data-testid={p.ids.zone}
              value={form.zone}
              onChange={(e) => p.onChange({ ...form, zone: e.target.value })}
            >
              <option value="" disabled>
                {t('Choose a time zone')}
              </option>
              {(list === null ? [] : zonesOf(list, form.country)).map((z) => (
                <option key={z.id} value={z.id}>
                  {z.comment === '' ? z.id : `${z.id} — ${z.comment}`} ({offsetsText(z)})
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : (
        <div className="tw-form-grid">
          <label className="tw-field">
            <span>{t('Offset from UTC')}</span>
            <select
              data-testid={p.ids.offset}
              value={form.offset}
              onChange={(e) => p.onChange({ ...form, offset: e.target.value })}
            >
              {FIXED_OFFSETS.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {p.mode === 'fixed' ? (
        <p className="tw-hint">{t('A fixed offset holds for any year, and its clocks never change.')}</p>
      ) : (
        list !== null && (
          <p className="tw-hint">
            {t(
              'Time zones of the IANA Time Zone Database, release {version}, each with the offsets its present rules keep. It holds their clocks from {from} to {to}; times outside those years are refused.',
              { version: list.version, from: list.from.slice(0, 4), to: String(Number(list.to.slice(0, 4)) - 1) },
            )}
          </p>
        )
      )}
    </>
  );
}

/**
 * Reads a column of times kept without their offset from UTC as the local times of a time zone
 * (SAD decision D-43): a zone of the registry listTimeZones gives, found by country, or a fixed
 * offset from UTC. No zone is chosen at first, since a wrong one would move every time. The
 * preview counts the times read, the ones the clocks showed twice and the changes of the clocks
 * between the first and the last, and shows the first rows as the clocks showed them and as instants.
 */
export function LocalTimeDialog(p: { engine: EngineClient; datasetId: DatasetId; onClose(): void }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const schema = useSchema(engine, datasetId, 'working');
  const s = schema.data;
  const list = useEngineQuery<TimeZoneList>(engine, 'time-zones', () => engine.listTimeZones(), []).data;
  const [form, setForm] = useState<LocalTimeForm | null>(null);
  const current = form ?? (s === null ? null : initialLocalTime(s));
  const step = current === null ? null : localTimeStep(current);
  const preview = useStepPreview(engine, datasetId, step);
  const reason = useReasonPrompt();
  const update = (patch: Partial<LocalTimeForm>) => {
    if (current !== null) setForm({ ...current, ...patch });
  };
  const column = s?.columns.find((c) => c.id === current?.column);
  const apply = async () => {
    if (step === null || preview?.ok !== true) return;
    const label = t('Read {column} as local times', { column: column?.name ?? '' });
    const why = await reason.ask(label, engineText(preview.description, preview.descriptionText, t));
    if (why === null) return;
    if (await applyStep(engine, datasetId, step, why, label)) p.onClose();
  };
  const summary = preview?.ok === true ? preview.localTime : undefined;
  return (
    <Modal
      title={t('Read local times')}
      testId={TID.localTimeDialog}
      wide
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={preview?.ok !== true}
            onClick={() => void apply()}
          >
            {t('Read times…')}
          </button>
        </>
      }
    >
      <p className="tw-hint">
        {t(
          'Reads times kept without their offset from UTC as the local times of a time zone, and replaces the column with the instants they were. A time the clocks showed twice, in the hour they went back, is read by the order of its series; a time they skipped is refused.',
        )}
      </p>
      {s !== null && current === null && (
        <p className="tw-fail">
          {t(
            'The working table has no date-time column whose times name no time zone: times that carry Z or an offset are instants already.',
          )}
        </p>
      )}
      {current !== null && s !== null && (
        <>
          <div className="tw-form-grid">
            <label className="tw-field">
              <span>{t('Time column')}</span>
              <select
                data-testid={TID.localTimeColumn}
                value={current.column}
                onChange={(e) => update({ column: e.target.value })}
              >
                {localTimeColumns(s).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <fieldset className="tw-section">
            <legend>{t('The clocks that kept the times')}</legend>
            <div className="tw-choice-row">
              {(
                [
                  ['zone', msg('A time zone, with its daylight saving time')],
                  ['fixed', msg('A fixed offset from UTC, all year')],
                ] as const
              ).map(([mode, text]) => (
                <label key={mode}>
                  <input
                    type="radio"
                    name="tw-local-time-mode"
                    data-testid={TID.localTimeMode(mode)}
                    checked={current.mode === mode}
                    onChange={() => update({ mode })}
                  />{' '}
                  {t(text)}
                </label>
              ))}
            </div>
            <ClockFields<LocalTimeForm>
              mode={current.mode}
              form={current}
              list={list}
              ids={{ country: TID.localTimeCountry, zone: TID.localTimeZone, offset: TID.localTimeOffset }}
              onChange={setForm}
            />
          </fieldset>
          {current.mode === 'zone' && (
            <fieldset className="tw-section">
              <legend>{t('One series per')}</legend>
              <div className="tw-choice-row">
                {s.columns
                  .filter((c) => c.id !== current.column)
                  .map((c) => (
                    <label key={c.id}>
                      <input
                        type="checkbox"
                        data-testid={TID.localTimeSeries(c.id)}
                        checked={current.by.includes(c.id)}
                        onChange={(e) =>
                          update({
                            by: e.target.checked ? [...current.by, c.id] : current.by.filter((id) => id !== c.id),
                          })
                        }
                      />{' '}
                      {c.name}
                    </label>
                  ))}
              </div>
              <p className="tw-hint">
                {t(
                  'A time the clocks showed twice is read by the order of the rows of its series: a time before one already read starts the second pass. Tick the columns that tell series apart, such as a tag or a well; with none ticked, all rows are one series.',
                )}
              </p>
            </fieldset>
          )}
        </>
      )}
      <div data-testid={TID.localTimePreview} aria-live="polite" className="tw-preview-box">
        {current !== null && step === null && <p>{t('Choose the time zone the times were kept in.')}</p>}
        {preview !== null && !preview.ok && <ErrorNote error={preview.error} />}
        {preview?.ok === true && (
          <>
            <p>
              <strong>{engineText(preview.description, preview.descriptionText, t)}</strong>
            </p>
            {summary !== undefined && (
              <p data-testid={TID.localTimeCounts}>
                {t(
                  '{read, plural, one {# time read} other {# times read}}; {repeated, plural, =0 {none the clocks showed twice} one {# the clocks showed twice, {later} of them read as the later instant} other {# the clocks showed twice, {later} of them read as the later instant}}; {changes, plural, =0 {no change of the clocks} one {# change of the clocks} other {# changes of the clocks}} from the first to the last.',
                  { read: summary.read, repeated: summary.repeated, later: summary.later, changes: summary.changes },
                )}
              </p>
            )}
            <table className="tw-table tw-sample">
              <thead>
                <tr>
                  <th scope="col">{t('Row')}</th>
                  <th scope="col">{t('As the clocks showed it')}</th>
                  <th scope="col">{t('Instant (UTC)')}</th>
                </tr>
              </thead>
              <tbody>
                {preview.sample.slice(0, 8).map((x) => (
                  <tr key={x.rowId}>
                    <td className="tw-num">{x.rowId + 1}</td>
                    <td className="tw-mono">{wallText(x.before)}</td>
                    <td className="tw-mono">{formatCell(x.after, 'datetime')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
      {reason.element}
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Override detection

const COLUMN_PROPS: { id: OverridableProperty; label: string }[] = [
  { id: 'unit', label: msg('Unit') },
  { id: 'type', label: msg('Type') },
  { id: 'role', label: msg('Role') },
  { id: 'name', label: msg('Name') },
  { id: 'nullMarkers', label: msg('Null markers') },
  { id: 'dateFormat', label: msg('Date format') },
  { id: 'timezone', label: msg('Time zone') },
];
/** What setting each property is called in the reason prompt's title. */
const OVERRIDE_TITLES: Partial<Record<OverridableProperty, string>> = {
  unit: msg('Set the unit of {column}'),
  type: msg('Set the type of {column}'),
  role: msg('Set the role of {column}'),
  name: msg('Rename {column}'),
  nullMarkers: msg('Set the null markers of {column}'),
  dateFormat: msg('Set the date format of {column}'),
  timezone: msg('Set the time zone of {column}'),
};

/** A choice as the dialog shows it: types and roles by name, other codes as they are. */
function choiceText(property: OverridableProperty, code: string, t: Translate): string {
  if (property === 'type') return t(TYPE_TEXT[code as LogicalType] ?? code);
  if (property === 'role') return t(COLUMN_ROLE_TEXT[code as ColumnRole] ?? code);
  return code;
}

const CHOICES: Partial<Record<OverridableProperty, string[]>> = {
  type: ['string', 'integer', 'number', 'boolean', 'date', 'datetime', 'geometry'],
  role: [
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
  ],
  dateFormat: ['iso', 'dmy', 'mdy', 'ymd-slash', 'd-mon-y', 'excel-serial', 'unix-s', 'unix-ms'],
  timezone: ['utc', 'offset', 'naive-assumed-utc'],
};

function OverrideDialog(p: {
  engine: EngineClient;
  datasetId: DatasetId;
  columnId: ColumnId | null;
  onClose(): void;
}): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const schema = useSchema(engine, datasetId, 'working');
  const columns = (schema.data?.columns ?? []).filter((c) => c.derivedFrom === undefined);
  const [columnId, setColumnId] = useState<ColumnId | null>(p.columnId);
  const column = columns.find((c) => c.id === (columnId ?? columns[0]?.id));
  const [property, setProperty] = useState<OverridableProperty>('unit');
  const [value, setValue] = useState<string | null>(null);
  const reason = useReasonPrompt();
  const units = useEngineQuery(engine, 'units:all', () => engine.listUnits(), []);
  const currentDetection =
    column === undefined
      ? undefined
      : property === 'name'
        ? undefined
        : (column as unknown as Record<string, unknown>)[property];
  const currentText =
    column === undefined
      ? ''
      : property === 'name'
        ? column.name
        : display((currentDetection as { value?: unknown } | undefined)?.value ?? '');
  const text = value ?? (currentText === '—' ? '' : currentText);
  const parsed: JsonValue =
    property === 'nullMarkers'
      ? text
          .split(',')
          .map((x) => x.trim())
          .filter((x) => x !== '' && x !== 'none')
      : property === 'unit' && text.trim() === ''
        ? null
        : text.trim();
  const apply = async () => {
    if (column === undefined) return;
    const why = await reason.ask(
      t(OVERRIDE_TITLES[property] ?? 'Set the {property} of {column}', { property, column: column.name }),
    );
    if (why === null) return;
    const done = await attempt(() =>
      engine.decide({
        kind: 'override_detection',
        datasetId,
        columnId: column.id,
        property,
        value: parsed,
        reason: why,
      }),
    );
    if (done !== null) p.onClose();
  };
  const choices = CHOICES[property];
  return (
    <Modal
      title={t('Override detection')}
      testId={TID.overrideDialog}
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={column === undefined}
            onClick={() => void apply()}
          >
            {t('Override…')}
          </button>
        </>
      }
    >
      <div className="tw-form-grid">
        <label className="tw-field">
          <span>{t('Column')}</span>
          <select value={column?.id ?? ''} onChange={(e) => setColumnId(e.target.value)}>
            {columns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="tw-field">
          <span>{t('Property')}</span>
          <select
            value={property}
            onChange={(e) => {
              setProperty(e.target.value as OverridableProperty);
              setValue(null);
            }}
          >
            {COLUMN_PROPS.map((x) => (
              <option key={x.id} value={x.id}>
                {t(x.label)}
              </option>
            ))}
          </select>
        </label>
        <label className="tw-field">
          <span>{t('New value')}</span>
          {choices !== undefined ? (
            <select value={text} onChange={(e) => setValue(e.target.value)}>
              {choices.map((c) => (
                <option key={c} value={c}>
                  {choiceText(property, c, t)}
                </option>
              ))}
            </select>
          ) : (
            <input
              list={property === 'unit' ? 'tw-override-units' : undefined}
              value={text}
              placeholder={property === 'nullMarkers' ? '-999.25, N/A' : property === 'unit' ? t('none') : ''}
              onChange={(e) => setValue(e.target.value)}
            />
          )}
          <datalist id="tw-override-units">
            {(units.data ?? []).map((u) => (
              <option key={u.code} value={u.code}>
                {u.label}
              </option>
            ))}
          </datalist>
        </label>
      </div>
      {currentDetection !== undefined &&
        typeof currentDetection === 'object' &&
        currentDetection !== null &&
        'confidence' in currentDetection && (
          <p className="tw-hint">
            {t('Detected:')} <DetectionValue d={currentDetection as Parameters<typeof DetectionValue>[0]['d']} />
          </p>
        )}
      <p className="tw-hint">
        {t('The column is read again with the new setting, and checks run again if they have run before.')}
      </p>
      {reason.element}
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Project area

function ProjectAreaDialog(p: { engine: EngineClient; onClose(): void }): React.JSX.Element {
  const t = useT();
  const area = useWorkbench((s) => s.project?.projectArea ?? null);
  const [box, setBox] = useState<string[]>(area === null ? ['', '', '', ''] : area.map(String));
  const [error, setError] = useState<EngineErrorData | null>(null);
  const reason = useReasonPrompt();
  const labels = [
    msg('West (min longitude)'),
    msg('South (min latitude)'),
    msg('East (max longitude)'),
    msg('North (max latitude)'),
  ];
  const submit = async (bbox: [number, number, number, number] | null) => {
    const why = await reason.ask(bbox === null ? t('Clear the project area') : t('Set the project area'));
    if (why === null) return;
    try {
      await p.engine.decide({ kind: 'set_project_area', bbox, reason: why });
      p.onClose();
    } catch (e) {
      setError(toErrorData(e));
    }
  };
  const numbers = box.map((x) => Number(x));
  const valid = box.every((x) => x.trim() !== '') && numbers.every(Number.isFinite);
  return (
    <Modal
      title={t('Project area')}
      testId={TID.areaDialog}
      onClose={p.onClose}
      actions={
        <>
          <button type="button" onClick={() => void submit(null)} disabled={area === null}>
            {t('Clear area…')}
          </button>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={!valid}
            onClick={() => void submit(numbers as [number, number, number, number])}
          >
            {t('Set area…')}
          </button>
        </>
      }
    >
      <p className="tw-hint">{t('Locations outside this WGS84 box are flagged by the spatial checks (TW-GEO-003).')}</p>
      <div className="tw-form-grid">
        {labels.map((l, i) => (
          <label key={l} className="tw-field">
            <span>{t(l)}</span>
            <input
              inputMode="decimal"
              value={box[i] ?? ''}
              onChange={(e) => setBox(box.map((x, j) => (j === i ? e.target.value : x)))}
            />
          </label>
        ))}
      </div>
      <ErrorNote error={error} />
      {reason.element}
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Conventions

/** A select of a convention's choices, the empty value meaning "not set". */
function ChoiceField(p: {
  label: string;
  testId: string;
  value: string;
  choices: readonly { value: string; label: string }[];
  onChange(v: string): void;
}): React.JSX.Element {
  const t = useT();
  return (
    <label className="tw-field">
      <span>{p.label}</span>
      <select data-testid={p.testId} value={p.value} onChange={(e) => p.onChange(e.target.value)}>
        <option value="">{t('not set')}</option>
        {p.choices.map((c) => (
          <option key={c.value} value={c.value}>
            {c.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The convention fields of the dialog, as text. */
interface ConventionFields {
  conditions: string;
  energy: string;
  combustion: string;
  metering: string;
  factor: string;
  factorUnit: string;
  source: string;
}

function fieldsOf(c: Conventions | undefined): ConventionFields {
  return {
    conditions: c?.standardConditions ?? '',
    energy: c?.energyUnit ?? '',
    combustion: c?.combustionTemperature == null ? '' : String(c.combustionTemperature),
    metering: c?.meteringTemperature == null ? '' : String(c.meteringTemperature),
    factor: c?.tonneToEnergy == null ? '' : String(c.tonneToEnergy.factor),
    factorUnit: c?.tonneToEnergy?.unit ?? 'MMBtu/t',
    source: c?.tonneToEnergy?.source ?? '',
  };
}

function conventionsFrom(f: ConventionFields): Conventions {
  const withFactor = f.factor.trim() !== '' || f.source.trim() !== '';
  return {
    standardConditions: f.conditions === '' ? null : (f.conditions as StandardConditions),
    energyUnit: f.energy === '' ? null : (f.energy as EnergyUnit),
    combustionTemperature: f.combustion === '' ? null : Number(f.combustion),
    meteringTemperature: f.metering === '' ? null : Number(f.metering),
    tonneToEnergy: withFactor
      ? { factor: Number(f.factor), unit: f.factorUnit as TonneEnergyUnit, source: f.source.trim() }
      : null,
  };
}

const PROJECT_TARGET = '#project';
const NEW_CONTRACT = '#new';

/**
 * File › Conventions… (FR-CNV-01, FR-CNV-02): the conventions of the project, of one of its
 * contracts, or of a new contract; a contract no dataset is under can be removed.
 */
function ConventionsDialog(p: { engine: EngineClient; onClose(): void }): React.JSX.Element {
  const t = useT();
  const project = useWorkbench((s) => s.project);
  const contracts = project?.contracts ?? [];
  const [target, setTarget] = useState(PROJECT_TARGET);
  const [name, setName] = useState('');
  const [fields, setFields] = useState<ConventionFields>(() => fieldsOf(project?.conventions));
  const [error, setError] = useState<EngineErrorData | null>(null);
  const reason = useReasonPrompt();
  const set = (k: keyof ConventionFields) => (v: string) => setFields({ ...fields, [k]: v });
  const choose = (t: string) => {
    setTarget(t);
    setName('');
    setError(null);
    const c = t === PROJECT_TARGET ? project?.conventions : contracts.find((x) => x.name === t)?.conventions;
    setFields(fieldsOf(t === NEW_CONTRACT ? undefined : c));
  };
  const run = async (what: string, decide: (why: string) => Promise<unknown>) => {
    const why = await reason.ask(what);
    if (why === null) return;
    try {
      await decide(why);
      p.onClose();
    } catch (e) {
      setError(toErrorData(e));
    }
  };
  const conventions = conventionsFrom(fields);
  const submit = () =>
    target === PROJECT_TARGET
      ? run(t('Set the conventions'), (why) => p.engine.decide({ kind: 'set_conventions', conventions, reason: why }))
      : run(t('Set the conventions of a contract'), (why) =>
          p.engine.decide({
            kind: 'set_contract',
            name: target === NEW_CONTRACT ? name : target,
            conventions,
            reason: why,
          }),
        );
  const remove = () =>
    run(t('Remove the contract'), (why) =>
      p.engine.decide({ kind: 'set_contract', name: target, conventions: null, reason: why }),
    );
  const temperatures = (list: readonly number[]) =>
    list.map((t) => ({ value: String(t), label: referenceTemperatureText(t) }));
  return (
    <Modal
      title={t('Conventions')}
      testId={TID.conventionsDialog}
      onClose={p.onClose}
      actions={
        <>
          {target !== PROJECT_TARGET && target !== NEW_CONTRACT && (
            <button type="button" data-testid={TID.conventionsRemove} onClick={() => void remove()}>
              {t('Remove contract…')}
            </button>
          )}
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="tw-primary" data-testid={TID.dialogApply} onClick={() => void submit()}>
            {t('Set conventions…')}
          </button>
        </>
      }
    >
      <p className="tw-hint">
        {t(
          "The conventions the project works to, or a contract's, which the datasets under it work to instead (Data › Contract…). Each is chosen here or left unset, never assumed; units at other standard conditions are never converted silently, and a rule-pack that states conventions runs only on data that works to them.",
        )}
      </p>
      <label className="tw-field">
        <span>{t('Conventions of')}</span>
        <select data-testid={TID.conventionsTarget} value={target} onChange={(e) => choose(e.target.value)}>
          <option value={PROJECT_TARGET}>{t('The project')}</option>
          {contracts.map((c) => (
            <option key={c.name} value={c.name}>
              {t('Contract {name}', { name: c.name })}
            </option>
          ))}
          <option value={NEW_CONTRACT}>{t('A new contract…')}</option>
        </select>
      </label>
      {target === NEW_CONTRACT && (
        <label className="tw-field">
          <span>{t('Contract name')}</span>
          <input
            data-testid={TID.conventionsContractName}
            value={name}
            maxLength={MAX_CONTRACT_NAME}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('for example Buyer A gas sales agreement')}
          />
        </label>
      )}
      <div className="tw-form-grid">
        <ChoiceField
          label={t('Standard conditions')}
          testId={TID.conventionsConditions}
          value={fields.conditions}
          choices={STANDARD_CONDITIONS.map((c) => ({ value: c, label: standardConditionsText(c) }))}
          onChange={set('conditions')}
        />
        <ChoiceField
          label={t('Energy unit')}
          testId={TID.conventionsEnergy}
          value={fields.energy}
          choices={ENERGY_UNITS.map((u) => ({ value: u, label: u }))}
          onChange={set('energy')}
        />
        <ChoiceField
          label={t('Combustion reference temperature')}
          testId={TID.conventionsCombustion}
          value={fields.combustion}
          choices={temperatures(COMBUSTION_TEMPERATURES)}
          onChange={set('combustion')}
        />
        <ChoiceField
          label={t('Metering reference temperature')}
          testId={TID.conventionsMetering}
          value={fields.metering}
          choices={temperatures(METERING_TEMPERATURES)}
          onChange={set('metering')}
        />
        <label className="tw-field">
          <span>{t('Tonne-to-energy factor')}</span>
          <input
            data-testid={TID.conventionsFactor}
            inputMode="decimal"
            value={fields.factor}
            onChange={(e) => set('factor')(e.target.value)}
            placeholder={t('for example 52')}
          />
        </label>
        <label className="tw-field">
          <span>{t('Factor unit')}</span>
          <select value={fields.factorUnit} onChange={(e) => set('factorUnit')(e.target.value)}>
            {TONNE_ENERGY_UNITS.map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </select>
        </label>
        <label className="tw-field">
          <span>{t('Source of the factor')}</span>
          <input
            data-testid={TID.conventionsSource}
            value={fields.source}
            onChange={(e) => set('source')(e.target.value)}
            placeholder={t('for example the sales contract, clause 12.3')}
          />
        </label>
      </div>
      <ErrorNote error={error} />
      {reason.element}
    </Modal>
  );
}

/**
 * Data › Contract… (FR-CNV-02): the conventions a dataset works to, the project's or a contract's.
 */
function ContractDialog(p: { engine: EngineClient; datasetId: DatasetId; onClose(): void }): React.JSX.Element {
  const t = useT();
  const project = useWorkbench((s) => s.project);
  const contracts = project?.contracts ?? [];
  const ds = project?.datasets.find((d) => d.id === p.datasetId);
  const [choice, setChoice] = useState<string | null>(ds?.contract ?? null);
  const [error, setError] = useState<EngineErrorData | null>(null);
  const reason = useReasonPrompt();
  const submit = async () => {
    const why = await reason.ask(
      choice === null
        ? t("Place {dataset} under the project's conventions", { dataset: ds?.name ?? p.datasetId })
        : t('Place {dataset} under contract {contract}', { dataset: ds?.name ?? p.datasetId, contract: choice }),
    );
    if (why === null) return;
    try {
      await p.engine.decide({ kind: 'assign_contract', datasetId: p.datasetId, contract: choice, reason: why });
      p.onClose();
    } catch (e) {
      setError(toErrorData(e));
    }
  };
  const options: { value: string | null; label: string; text: string | null }[] = [
    {
      value: null,
      label: t("The project's conventions"),
      text: project === null ? null : conventionsText(project.conventions),
    },
    ...contracts.map((c) => ({
      value: c.name,
      label: t('Contract {name}', { name: c.name }),
      text: conventionsText(c.conventions),
    })),
  ];
  return (
    <Modal
      title={t('Contract')}
      testId={TID.contractDialog}
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={choice === (ds?.contract ?? null)}
            onClick={() => void submit()}
          >
            {t('Apply…')}
          </button>
        </>
      }
    >
      <p className="tw-hint">
        {t(
          'The conventions {dataset} works to. Its exports state them, and a rule-pack that states conventions runs on it only when they agree. Add contracts in File › Conventions….',
          { dataset: ds?.name ?? p.datasetId },
        )}
      </p>
      <fieldset className="tw-section">
        <legend>{t('Works to')}</legend>
        {options.map((o) => (
          <label key={o.value ?? '#project'} className="tw-radio">
            <input type="radio" name="tw-contract" checked={choice === o.value} onChange={() => setChoice(o.value)} />{' '}
            {o.label}
            <span className="tw-muted"> — {o.text ?? t('none set')}</span>
          </label>
        ))}
      </fieldset>
      <ErrorNote error={error} />
      {reason.element}
    </Modal>
  );
}

/**
 * Data › Site and asset… (FR-PRJ-05): where the project tree shows a dataset, at a site and, within
 * it, at one of its assets; or at no site. Existing names are offered as the user types.
 */
function PlaceDialog(p: { engine: EngineClient; datasetId: DatasetId; onClose(): void }): React.JSX.Element {
  const t = useT();
  const project = useWorkbench((s) => s.project);
  const locale = useWorkbench((s) => localeInfo(s.locale).formats);
  const ds = project?.datasets.find((d) => d.id === p.datasetId);
  const [site, setSite] = useState(ds?.place?.site ?? '');
  const [asset, setAsset] = useState(ds?.place?.asset ?? '');
  const [error, setError] = useState<EngineErrorData | null>(null);
  const reason = useReasonPrompt();
  const groups = useMemo(() => placeGroups(project?.datasets ?? [], locale), [project, locale]);
  const next = { site: site.trim() === '' ? null : site.trim(), asset: asset.trim() === '' ? null : asset.trim() };
  const unchanged = next.site === (ds?.place?.site ?? null) && next.asset === (ds?.place?.asset ?? null);
  const assets = groups.sites.find((g) => g.site === next.site)?.assets ?? [];
  const name = ds?.name ?? p.datasetId;
  const submit = async () => {
    const why = await reason.ask(
      next.site === null
        ? t('Place {dataset} at no site', { dataset: name })
        : next.asset === null
          ? t('Place {dataset} at site {site}', { dataset: name, site: next.site })
          : t('Place {dataset} at asset {asset} of site {site}', {
              dataset: name,
              site: next.site,
              asset: next.asset,
            }),
    );
    if (why === null) return;
    try {
      await p.engine.decide({ kind: 'place_dataset', datasetId: p.datasetId, ...next, reason: why });
      p.onClose();
    } catch (e) {
      setError(toErrorData(e));
    }
  };
  return (
    <Modal
      title={t('Site and asset')}
      testId={TID.placeDialog}
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={unchanged}
            onClick={() => void submit()}
          >
            {t('Apply…')}
          </button>
        </>
      }
    >
      <p className="tw-hint">
        {t(
          'Where the project tree shows {dataset}: at a site and, within it, at an asset such as a well, a meter or an LNG train. Leave the site empty for no site; leave the asset empty for the site itself. No value changes.',
          { dataset: name },
        )}
      </p>
      <label className="tw-field">
        <span>{t('Site')}</span>
        <input
          data-testid={TID.placeSite}
          dir="auto"
          list="tw-place-sites"
          value={site}
          maxLength={MAX_PLACE_NAME}
          onChange={(e) => setSite(e.target.value)}
          placeholder={t('for example North Field')}
        />
      </label>
      <datalist id="tw-place-sites">
        {groups.sites.map((g) => (
          <option key={g.site} value={g.site} />
        ))}
      </datalist>
      <label className="tw-field">
        <span>{t('Asset')}</span>
        <input
          data-testid={TID.placeAsset}
          dir="auto"
          list="tw-place-assets"
          value={asset}
          maxLength={MAX_PLACE_NAME}
          onChange={(e) => setAsset(e.target.value)}
          placeholder={t('for example Well NF-7')}
        />
      </label>
      <datalist id="tw-place-assets">
        {assets.map((a) => (
          <option key={a.asset} value={a.asset} />
        ))}
      </datalist>
      <ErrorNote error={error} />
      {reason.element}
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------
// Open report, licences, comment, profile

const CHECK_TEXT: Record<string, string> = {
  zip: msg('The file is a readable archive'),
  mimetype: msg('It identifies itself as a Tracewell project'),
  'format-version': msg('Its format version is supported'),
  'manifest-schema': msg('Its manifest is well formed'),
  'entry-checksum': msg('Every entry matches its checksum'),
  'original-checksum': msg('The original files are unchanged'),
  'audit-chain': msg('The audit chain verifies'),
  'replay-digest': msg('Rebuilding the data reproduces the saved digests'),
};

/** An integrity check's description, or its ID for a check this dialog does not describe. */
function checkText(id: string, t: Translate): string {
  const english = CHECK_TEXT[id];
  return english === undefined ? id : t(english);
}

export function OpenReportDialog(p: { report: ProjectOpenReport; onClose(): void }): React.JSX.Element {
  const t = useT();
  const r = p.report;
  return (
    <Modal
      title={r.readOnly ? t('Project opened read-only') : t('Project opened and verified')}
      testId={TID.openReport}
      wide
      onClose={p.onClose}
      actions={
        <button type="button" className="tw-primary" autoFocus onClick={p.onClose}>
          {t('Close')}
        </button>
      }
    >
      <p>
        {richText(
          t(
            '<b>{project}</b> · {datasets, plural, one {# dataset} other {# datasets}} · {entries, plural, one {# audit entry} other {# audit entries}}',
            { project: r.project.name, datasets: r.project.datasets.length, entries: r.project.auditHead.seq },
          ),
          { b: (inner) => <strong>{inner}</strong> },
        )}
      </p>
      {r.readOnly && (
        <div className="tw-readonly-banner" role="alert">
          {t('One or more integrity checks failed, so the project is open for inspection only. Nothing was repaired.')}
        </div>
      )}
      <ul className="tw-checklist">
        {r.checks.map((c, i) => (
          <li key={`${c.id}-${i}`} className={c.ok ? 'tw-check-ok' : 'tw-check-fail'} data-ok={c.ok}>
            <span className="tw-check-icon" aria-hidden="true">
              {c.ok ? '✓' : '✗'}
            </span>
            <span>
              <strong>{checkText(c.id, t)}</strong>
              {c.ruleId !== undefined && <span className="tw-mono tw-muted"> {c.ruleId}</span>}
              <div className="tw-muted">{c.detail}</div>
            </span>
          </li>
        ))}
      </ul>
    </Modal>
  );
}

function LicencesDialog(p: { onClose(): void }): React.JSX.Element {
  const t = useT();
  return (
    <Modal
      title={t('Open-source licences')}
      onClose={p.onClose}
      actions={
        <button type="button" className="tw-primary" autoFocus onClick={p.onClose}>
          {t('Close')}
        </button>
      }
    >
      <p>{t('Tracewell is built on these open-source libraries, which bring further packages with them.')}</p>
      <table className="tw-table">
        <thead>
          <tr>
            <th scope="col">{t('Library')}</th>
            <th scope="col">{t('Licence')}</th>
            <th scope="col">{t('Used for')}</th>
          </tr>
        </thead>
        <tbody>
          {LIBRARIES.map((l) => (
            <tr key={l.name}>
              <td>{l.name}</td>
              <td>{l.licence}</td>
              <td>{l.use}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <SbomLinks />
    </Modal>
  );
}

function CommentDialog(p: { engine: EngineClient; issueId: IssueId; onClose(): void }): React.JSX.Element {
  const t = useT();
  const [text, setText] = useState('');
  const submit = async () => {
    const done = await attempt(() => p.engine.decide({ kind: 'comment_issue', issueId: p.issueId, text }));
    if (done !== null) p.onClose();
  };
  return (
    <Modal
      title={t('Comment on the issue')}
      onClose={p.onClose}
      actions={
        <>
          <button type="button" onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="tw-primary" disabled={text.trim() === ''} onClick={() => void submit()}>
            {t('Add comment')}
          </button>
        </>
      }
    >
      <label className="tw-field">
        <span>{t('Comment (recorded in the audit log)')}</span>
        <textarea autoFocus rows={4} value={text} onChange={(e) => setText(e.target.value)} />
      </label>
    </Modal>
  );
}

function NewProjectDialog(p: { engine: EngineClient; onClose(): void }): React.JSX.Element {
  const t = useT();
  const current = useWorkbench((s) => s.project);
  const [name, setName] = useState('');
  const [unitSystem, setUnitSystem] = useState<'SI' | 'Oilfield'>(current?.unitSystem ?? 'SI');
  const valid = name.trim() !== '';
  const submit = async () => {
    if (current === null || !valid) return;
    const created = await attempt(() => p.engine.newProject({ name: name.trim(), profile: current.user, unitSystem }));
    if (created === null) return;
    const s = useWorkbench.getState();
    for (const t of [...s.tabs]) s.closeTab(t.id);
    s.select({ kind: 'none' });
    p.onClose();
  };
  return (
    <Modal
      title={t('New project')}
      onClose={p.onClose}
      actions={
        <>
          <button type="button" onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="tw-primary" disabled={!valid} onClick={() => void submit()}>
            {t('Create')}
          </button>
        </>
      }
    >
      {current?.dirty === true && (
        <div className="tw-warning-note" role="note">
          {t('The open project has unsaved changes. Save it first (File › Save project) if you want to keep them.')}
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="tw-field">
          <span>{t('Project name')}</span>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('for example North Sea well tests Q1')}
          />
        </label>
        <label className="tw-field">
          <span>{t('Unit system')}</span>
          <select value={unitSystem} onChange={(e) => setUnitSystem(e.target.value as 'SI' | 'Oilfield')}>
            <option value="SI">{t('SI')}</option>
            <option value="Oilfield">{t('Oilfield')}</option>
          </select>
        </label>
      </form>
    </Modal>
  );
}

/**
 * Who is doing the work (FR-AUD-03): a profile kept on this computer, or a new one with a role. The
 * name appears in the audit log and in every export; the role says what the profile may do.
 */
export function ProfileSetupDialog(p: {
  profiles?: UserProfile[];
  current?: UserProfile | null;
  submitLabel?: string;
  onDone(profile: UserProfile): void;
  onCancel?(): void;
}): React.JSX.Element {
  const t = useT();
  const profiles = p.profiles ?? [];
  const [choice, setChoice] = useState<string>(
    p.current?.id ?? (profiles.length > 0 ? (profiles[0]?.id ?? 'new') : 'new'),
  );
  const [name, setName] = useState('');
  const [role, setRole] = useState<Role>('Analyst');
  const id = useMemo(
    () => `u_${Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('')}`,
    [],
  );
  const chosen = profiles.find((x) => x.id === choice);
  const valid = chosen !== undefined || name.trim().length >= 2;
  return (
    <Modal
      title={profiles.length === 0 ? t('Welcome to Tracewell') : t('Who is working?')}
      testId={TID.profileDialog}
      onClose={() => p.onCancel?.()}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          p.onDone(chosen ?? { id, name: name.trim(), role });
        }}
      >
        <p>
          {t(
            'Tracewell works entirely on this computer. Your name is recorded with every change you make, so reviewers know who decided what.',
          )}
        </p>
        {profiles.length > 0 && (
          <fieldset className="tw-field">
            <legend>{t('Profiles on this computer')}</legend>
            {profiles.map((x, i) => (
              <label key={x.id} className="tw-radio">
                <input
                  type="radio"
                  name="profile"
                  data-testid={TID.profileChoice(i)}
                  checked={choice === x.id}
                  onChange={() => setChoice(x.id)}
                />{' '}
                {t('{name} · {role}', { name: x.name, role: t(ROLE_NAMES[x.role]) })}
              </label>
            ))}
            <label className="tw-radio">
              <input type="radio" name="profile" checked={choice === 'new'} onChange={() => setChoice('new')} />{' '}
              {t('A new profile')}
            </label>
          </fieldset>
        )}
        {chosen === undefined && (
          <>
            <label className="tw-field">
              <span>{t('Your name')}</span>
              <input
                autoFocus
                data-testid={TID.profileName}
                value={name}
                autoComplete="name"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="tw-field">
              <span>{t('Role')}</span>
              <select data-testid={TID.profileRole} value={role} onChange={(e) => setRole(e.target.value as Role)}>
                {ROLES.map((r) => (
                  <option key={r} value={r}>
                    {t(ROLE_NAMES[r])}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        <p className="tw-hint">
          {t('{role}: {does}.', {
            role: t(ROLE_NAMES[chosen?.role ?? role]),
            does: t(ROLE_TEXT[chosen?.role ?? role]),
          })}
        </p>
        <div className="tw-dialog-actions">
          {p.onCancel !== undefined && (
            <button type="button" onClick={() => p.onCancel?.()}>
              {t('Cancel')}
            </button>
          )}
          <button type="submit" className="tw-primary" disabled={!valid}>
            {p.submitLabel ?? t('Start')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** File › Switch profile…: someone else works from now on, with their role (FR-AUD-03). */
function SwitchProfileDialog(p: { engine: EngineClient; onClose(): void }): React.JSX.Element {
  const t = useT();
  const store = useWorkbench();
  const switchTo = async (profile: UserProfile) => {
    const set = await attempt(async () => {
      await p.engine.setProfile(profile);
      return true;
    });
    if (set === null) return;
    rememberProfile(profile);
    store.setUser(profile);
    if (store.project !== null) {
      const summary = await attempt(() => p.engine.getProject());
      if (summary !== null) store.setProject(summary);
    }
    p.onClose();
  };
  return (
    <ProfileSetupDialog
      profiles={loadProfiles()}
      current={store.project?.user ?? store.user}
      submitLabel={t('Switch')}
      onDone={(profile) => void switchTo(profile)}
      onCancel={p.onClose}
    />
  );
}

/** Review › Sign off dataset… (FR-AUD-04): a Reviewer approves the dataset as it stands, or asks for changes. */
function SignOffDialog(p: { engine: EngineClient; datasetId: DatasetId; onClose(): void }): React.JSX.Element {
  const t = useT();
  const dataset = useWorkbench((s) => s.project?.datasets.find((d) => d.id === p.datasetId));
  const [status, setStatus] = useState<SignOffStatus>('approved');
  const [statement, setStatement] = useState('');
  const submit = async () => {
    const done = await attempt(() =>
      p.engine.decide({ kind: 'sign_off', datasetId: p.datasetId, status, reason: statement }),
    );
    if (done !== null) p.onClose();
  };
  return (
    <Modal
      title={t('Sign off {dataset}', { dataset: dataset?.name ?? p.datasetId })}
      testId={TID.signOffDialog}
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={reasonLength(statement) < MIN_REASON_LENGTH}
            onClick={() => void submit()}
          >
            {t('Sign off')}
          </button>
        </>
      }
    >
      <p className="tw-hint">
        {t(
          'The stamp covers the dataset as it stands: its data, steps and issues. A later change to any of them is shown on the stamp, and an export states the latest stamp.',
        )}
      </p>
      <fieldset className="tw-field">
        <legend>{t('Verdict')}</legend>
        <label className="tw-radio">
          <input
            type="radio"
            name="verdict"
            data-testid={TID.signOffStatus('approved')}
            checked={status === 'approved'}
            onChange={() => setStatus('approved')}
          />{' '}
          {t('Approve')}
        </label>
        <label className="tw-radio">
          <input
            type="radio"
            name="verdict"
            data-testid={TID.signOffStatus('changes_requested')}
            checked={status === 'changes_requested'}
            onChange={() => setStatus('changes_requested')}
          />{' '}
          {t('Request changes')}
        </label>
      </fieldset>
      <label className="tw-field">
        <span>{t('Statement (recorded in the audit log)')}</span>
        <textarea
          autoFocus
          rows={3}
          value={statement}
          placeholder={t('For example: Checked against the field sheets for October.')}
          onChange={(e) => setStatement(e.target.value)}
        />
      </label>
    </Modal>
  );
}

/** Assigns an issue to someone by name, or to no one (FR-VAL-04), with a reason. */
function AssignDialog(p: {
  engine: EngineClient;
  issueId: IssueId;
  assignee: string | null;
  onClose(): void;
}): React.JSX.Element {
  const t = useT();
  const [name, setName] = useState(p.assignee ?? '');
  const reason = useReasonPrompt();
  const assign = async (assignee: string | null) => {
    const why = await reason.ask(
      assignee === null ? t('Unassign the issue') : t('Assign the issue to {who}', { who: assignee }),
    );
    if (why === null) return;
    const done = await attempt(() =>
      p.engine.decide({ kind: 'assign_issue', issueId: p.issueId, assignee, reason: why }),
    );
    if (done !== null) p.onClose();
  };
  return (
    <Modal
      title={t('Assign the issue')}
      testId={TID.assignDialog}
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Cancel')}
          </button>
          {p.assignee !== null && (
            <button type="button" onClick={() => void assign(null)}>
              {t('Unassign')}
            </button>
          )}
          <button
            type="button"
            className="tw-primary"
            data-testid={TID.dialogApply}
            disabled={name.trim() === '' || name.trim() === p.assignee}
            onClick={() => void assign(name.trim())}
          >
            {t('Assign')}
          </button>
        </>
      }
    >
      <label className="tw-field">
        <span>{t('Assign to (a name, up to {max} characters)', { max: ASSIGNEE_MAX_LENGTH })}</span>
        <input
          autoFocus
          data-testid={TID.assignName}
          maxLength={ASSIGNEE_MAX_LENGTH}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {reason.element}
    </Modal>
  );
}
