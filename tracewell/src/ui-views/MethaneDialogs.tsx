/**
 * The methane dialogs (R1, SAD decisions D-34 and D-35). Methane › Technology library… (FR-MET-01):
 * the detection and quantification technologies the project's measurements come from, each with
 * its detection threshold, quantification uncertainty and references, and whether it counts as a
 * site-level measurement (FR-MET-13). A project starts with the built-in library's cited values.
 * Methane › Dataset role… (FR-MET-02): what a dataset is to the reconciliation, an inventory,
 * locations, measurements or operating data, and the columns each part of the role reads.
 * Methane › Reconciliation settings… (FR-MET-04 to FR-MET-07, D-36): the period a reconciliation
 * covers, the uncertainty of an inventory rate whose row states none, and the Monte Carlo draws.
 * The investigation of a site (FR-MET-09, D-37), opened from Methane › Reconcile: what was found,
 * its cause and the adjustment it makes to the site's inventory. Every change asks for a reason and
 * is recorded in the audit log.
 */
import { useMemo, useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import {
  INVESTIGATION_CAUSES,
  MAX_ATTRIBUTION_RADIUS,
  MAX_EXPLANATION,
  MAX_ITERATIONS,
  MAX_TECHNOLOGY_NAME,
  MAX_TECHNOLOGY_NOTE,
  MAX_WIND_TOLERANCE,
  METHANE_ROLE_KINDS,
  MIN_ITERATIONS,
  SPATIAL_SCALES,
  TECHNOLOGY_PLATFORMS,
  TEMPORAL_COVERAGES,
  recordedTechnology,
  type DatasetId,
  type EngineErrorData,
  type Investigation,
  type InvestigationCause,
  type MethaneRoleColumn,
  type MethaneRoleKind,
  type MethaneTechnology,
  type SpatialScale,
  type TechnologyPlatform,
  type TemporalCoverage,
} from '@tw/model';
import { msg, roleOf, toErrorData, useT, useWorkbench, type Translate } from '@tw/ui-shell';
import { attributionFields, attributionFromFields, sameAttribution, type AttributionFields } from './attribution-form';
import { ErrorNote, Modal, Scroller, useReasonPrompt } from './common';
import { useEngineQuery } from './hooks';
import {
  investigationFields,
  investigationFromFields,
  sameInvestigation,
  type InvestigationFields,
} from './investigation-form';
import {
  ROLE_PARTS,
  partColumns,
  roleFields,
  roleFromFields,
  sameRole,
  stateRows,
  type RoleFields,
} from './methane-role-form';
import { CAUSE_TEXT } from './reconcile-format';
import {
  reconciliationFields,
  sameSettings,
  settingsFromFields,
  type ReconciliationFields,
} from './reconciliation-form';
import { HoursFromField, SIGNAL_HINT, SignalColumns, SignalCondition } from './RunSignalFields';
import { TID } from './testids';
import {
  technologyFields,
  technologyFromFields,
  technologyOrigin,
  type TechnologyFields,
  type TechnologyOrigin,
} from './technology-form';

/** The platforms' names, in English; translated where they are shown. */
export const PLATFORM_TEXT: Readonly<Record<TechnologyPlatform, string>> = {
  fixed: msg('Fixed installation'),
  aircraft: msg('Aircraft'),
  drone: msg('Drone'),
  vehicle: msg('Vehicle'),
  satellite: msg('Satellite'),
  handheld: msg('Handheld'),
};

export const COVERAGE_TEXT: Readonly<Record<TemporalCoverage, string>> = {
  continuous: msg('Continuous'),
  snapshot: msg('Snapshot'),
};

export const SCALE_TEXT: Readonly<Record<SpatialScale, string>> = {
  source: msg('Single sources'),
  site: msg('Whole sites'),
};

const ORIGIN_TEXT: Readonly<Record<TechnologyOrigin, string>> = {
  library: msg('Library value'),
  edited: msg('Changed'),
  added: msg('Added'),
};

/** What a dataset is to the reconciliation, in English; translated where it is shown. */
export const ROLE_KIND_TEXT: Readonly<Record<MethaneRoleKind, string>> = {
  inventory: msg('Inventory of emission sources'),
  locations: msg('Locations of sites, assets and sources'),
  measurements: msg('Measurements'),
  operations: msg('Operating data'),
};

const ROLE_KIND_HINT: Readonly<Record<MethaneRoleKind, string>> = {
  inventory: msg(
    'Every row of an inventory names its site and its source; the asset is optional. Its emission rates can be a mass per unit of time, or a mass emitted over the reconciliation period.',
  ),
  locations: msg(
    "Every row names a site. Name assets and sources too, to check that each of the inventory's is located.",
  ),
  measurements: msg(
    'Measurements come from one technology of the library, and may name a site, an asset and a source, or none of them. A reconciliation reads their rates and times; an attribution places those that name no site by their position and the direction the wind blew from.',
  ),
  operations: msg(
    'Every row names a site and the hours it operated, and may say the day they are for. A column of hours with no unit is read in hours.',
  ),
};

/** The label of each part's column, in English; translated where it is shown. */
const PART_TEXT: Readonly<Record<MethaneRoleColumn, string>> = {
  site: msg('Column that names the site'),
  asset: msg('Column that names the asset'),
  source: msg('Column that names the source'),
  rate: msg('Column of emission rates'),
  uncertainty: msg('Column of rate uncertainties (± %)'),
  time: msg('Column of dates or times'),
  hours: msg('Column of operating hours'),
  wind: msg('Column of wind directions (degrees the wind blew from)'),
};

const PART_TEST_ID: Readonly<Record<MethaneRoleColumn, string>> = {
  site: TID.methaneRoleSite,
  asset: TID.methaneRoleAsset,
  source: TID.methaneRoleSource,
  rate: TID.methaneRoleRate,
  uncertainty: TID.methaneRoleUncertainty,
  time: TID.methaneRoleTime,
  hours: TID.methaneRoleHours,
  wind: TID.methaneRoleWind,
};

/** A built-in text in the language in use; a text the project changed shows as written. */
export function libraryText(text: string, original: string | undefined, t: Translate): string {
  return text === original && text !== '' ? t(text) : text;
}

function thresholdText(t: MethaneTechnology, tr: Translate): string {
  const d = t.detectionThreshold;
  if (d === null) return tr('not stated');
  return d.low === d.high ? tr('{low} kg/h', { low: d.low }) : tr('{low}–{high} kg/h', { low: d.low, high: d.high });
}

const NEW_TECHNOLOGY = '#new';

/**
 * Methane › Technology library… (FR-MET-01, FR-MET-13): the project's technologies beside the
 * built-in library's, an editor for one of them or a new one, and the built-in technologies the
 * project removed, which can be put back.
 */
export function TechnologyLibraryDialog(p: { engine: EngineClient; onClose(): void }): React.JSX.Element {
  const t = useT();
  const project = useWorkbench((s) => s.project);
  const canChange = useWorkbench((s) => s.project !== null && !s.project.readOnly && roleOf(s) === 'Analyst');
  const technologies = project?.methane.technologies ?? [];
  const library = project?.methane.library.technologies ?? [];
  const [choice, setChoice] = useState<string>(() => technologies[0]?.id ?? NEW_TECHNOLOGY);
  const current = technologies.find((x) => x.id === choice);
  const builtIn = library.find((x) => x.id === choice);
  const [fields, setFields] = useState<TechnologyFields>(() => technologyFields(current));
  const [error, setError] = useState<EngineErrorData | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const reason = useReasonPrompt();
  const set =
    <K extends keyof TechnologyFields>(k: K) =>
    (v: TechnologyFields[K]) =>
      setFields({ ...fields, [k]: v });
  const choose = (id: string) => {
    setChoice(id);
    setError(null);
    setDone(null);
    setFields(technologyFields(technologies.find((x) => x.id === id)));
  };
  const removed = library.filter((b) => !technologies.some((x) => x.id === b.id));
  const nameOf = (x: MethaneTechnology) => libraryText(x.name, library.find((b) => b.id === x.id)?.name, t);
  const run = async (what: string, id: string, technology: MethaneTechnology | null, status: string) => {
    const why = await reason.ask(what);
    if (why === null) return;
    try {
      await p.engine.decide({ kind: 'set_technology', id, technology, reason: why });
      // The form shows the technology as the library now holds it, or the next one after a removal.
      const next = technology === null ? technologies.find((x) => x.id !== id) : recordedTechnology(technology);
      setChoice(next?.id ?? NEW_TECHNOLOGY);
      setFields(technologyFields(next));
      setError(null);
      setDone(status);
    } catch (e) {
      setDone(null);
      setError(toErrorData(e));
    }
  };
  const save = () => {
    const technology = technologyFromFields(choice === NEW_TECHNOLOGY ? fields : { ...fields, id: choice });
    const name = technology.name.trim();
    if (choice !== NEW_TECHNOLOGY)
      return run(
        t('Change technology {name}', { name: name === '' ? choice : name }),
        choice,
        technology,
        t('Technology {name} changed.', { name: name === '' ? choice : name }),
      );
    return run(
      name === '' ? t('Add a technology') : t('Add technology {name}', { name }),
      technology.id,
      technology,
      t('Technology {name} added.', { name: name === '' ? technology.id : name }),
    );
  };
  const remove = () => {
    if (current === undefined) return;
    const name = nameOf(current);
    return run(t('Remove technology {name}', { name }), current.id, null, t('Technology {name} removed.', { name }));
  };
  const putBack = (b: MethaneTechnology) => {
    const name = libraryText(b.name, b.name, t);
    return run(t('Put back technology {name}', { name }), b.id, b, t('Technology {name} put back.', { name }));
  };
  const libraryFields = builtIn === undefined ? null : technologyFields(builtIn);
  const atLibraryValues = libraryFields !== null && JSON.stringify(libraryFields) === JSON.stringify(fields);
  const methane = project?.methane;
  return (
    <Modal
      title={t('Technology library')}
      testId={TID.technologyDialog}
      wide
      onClose={p.onClose}
      actions={
        <>
          {canChange && current !== undefined && (
            <button type="button" data-testid={TID.technologyRemove} onClick={() => void remove()}>
              {t('Remove…')}
            </button>
          )}
          {canChange && libraryFields !== null && !atLibraryValues && (
            <button
              type="button"
              data-testid={TID.technologyLibraryValues}
              onClick={() => {
                setFields(libraryFields);
                setError(null);
              }}
            >
              {t('Use the library values')}
            </button>
          )}
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {t('Close')}
          </button>
          {canChange && (
            <button type="button" className="tw-primary" data-testid={TID.dialogApply} onClick={() => void save()}>
              {t('Save technology…')}
            </button>
          )}
        </>
      }
    >
      <p className="tw-hint">
        {t(
          "The technologies the project's methane measurements come from. Detection thresholds are methane rates in kg/h detected with 90% probability, and quantification uncertainties are plus or minus percent at 95% confidence. A satellite imager is not a site-level measurement unless you set it so. Check each value against your provider's tested performance before you rely on it.",
        )}
      </p>
      {methane !== undefined && (
        <p className="tw-hint" data-testid={TID.technologyLibraryVersion}>
          {t('Built-in library {version}, SHA-256 {digest}', {
            version: methane.library.version,
            digest: methane.library.sha256,
          })}
        </p>
      )}
      <Scroller label={t('Technology library')}>
        <table className="tw-table" data-testid={TID.technologyTable}>
          <thead>
            <tr>
              <th scope="col">{t('Technology')}</th>
              <th scope="col">{t('Platform')}</th>
              <th scope="col">{t('Coverage')}</th>
              <th scope="col">{t('Detection threshold')}</th>
              <th scope="col">{t('Uncertainty')}</th>
              <th scope="col">{t('Site-level')}</th>
              <th scope="col">{t('Origin')}</th>
            </tr>
          </thead>
          <tbody>
            {technologies.map((x) => (
              <tr
                key={x.id}
                data-testid={TID.technologyRow(x.id)}
                className={x.id === choice ? 'tw-row-selected' : undefined}
              >
                <td>
                  {nameOf(x)} <span className="tw-mono tw-muted">{x.id}</span>
                </td>
                <td>{t(PLATFORM_TEXT[x.platform])}</td>
                <td>{t(COVERAGE_TEXT[x.temporalCoverage])}</td>
                <td>{thresholdText(x, t)}</td>
                <td>
                  {x.quantificationUncertainty === null
                    ? t('not stated')
                    : t('±{percent}%', { percent: x.quantificationUncertainty })}
                </td>
                <td>{x.siteLevel ? t('yes') : t('no')}</td>
                <td>{t(ORIGIN_TEXT[technologyOrigin(x, library)])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Scroller>
      {removed.length > 0 && (
        <div className="tw-removed-technologies">
          <p className="tw-hint">{t('Built-in technologies the project removed:')}</p>
          <ul>
            {removed.map((b) => (
              <li key={b.id}>
                {libraryText(b.name, b.name, t)} <span className="tw-mono tw-muted">{b.id}</span>{' '}
                {canChange && (
                  <button type="button" data-testid={TID.technologyPutBack(b.id)} onClick={() => void putBack(b)}>
                    {t('Put back…')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {(canChange || current !== undefined) && (
        <>
          <label className="tw-field tw-technology-pick">
            <span>{canChange ? t('Technology to change') : t('Technology')}</span>
            <select data-testid={TID.technologyChoice} value={choice} onChange={(e) => choose(e.target.value)}>
              {technologies.map((x) => (
                <option key={x.id} value={x.id}>
                  {nameOf(x)}
                </option>
              ))}
              {canChange && <option value={NEW_TECHNOLOGY}>{t('A new technology…')}</option>}
            </select>
          </label>
          <TechnologyForm
            fields={fields}
            isNew={choice === NEW_TECHNOLOGY}
            readOnly={!canChange}
            original={builtIn}
            set={set}
          />
        </>
      )}
      {done !== null && error === null && (
        <p className="tw-hint" role="status" data-testid={TID.technologyStatus}>
          {done}
        </p>
      )}
      <ErrorNote error={error} />
      {reason.element}
    </Modal>
  );
}

/**
 * Methane › Dataset role… (FR-MET-02, SAD decision D-35): whether a dataset is an inventory of
 * emission sources, the locations of sites, assets and sources, measurements from a technology of
 * the library, or operating data, and which of its columns, read from its file or made by its steps,
 * each part of the role reads: the site, asset and source, the emission rate and its uncertainty, the
 * time and the operating hours, or in place of hours the readings that say when equipment ran
 * (decision D-50). Methane › Sites and sources shows what the roles make of the project and where
 * datasets disagree.
 */
export function MethaneRoleDialog(p: {
  engine: EngineClient;
  datasetId: DatasetId;
  onClose(): void;
}): React.JSX.Element {
  const t = useT();
  const project = useWorkbench((s) => s.project);
  const canChange = useWorkbench((s) => s.project !== null && !s.project.readOnly && roleOf(s) === 'Analyst');
  const ds = project?.datasets.find((d) => d.id === p.datasetId);
  const current = ds?.methaneRole ?? null;
  const schema = useEngineQuery(p.engine, `schema:${p.datasetId}`, () => p.engine.getSchema(p.datasetId), [
    'schema',
    'datasets',
  ]);
  const columns = useMemo(() => schema.data?.columns ?? [], [schema.data]);
  // The fields changed here; the others are the dataset's role, or the columns named for a role
  // once they are known, even when a field is changed before they are.
  const [edits, setEdits] = useState<Partial<RoleFields>>({});
  const fields: RoleFields = { ...roleFields(current, columns), ...edits };
  const [error, setError] = useState<EngineErrorData | null>(null);
  const reason = useReasonPrompt();
  const technologies = project?.methane.technologies ?? [];
  const library = project?.methane.library.technologies ?? [];
  const technologyName = (x: MethaneTechnology) => libraryText(x.name, library.find((b) => b.id === x.id)?.name, t);
  const change = (fieldsChanged: Partial<RoleFields>) => {
    setEdits({ ...edits, ...fieldsChanged });
    setError(null);
  };
  const set =
    <K extends keyof RoleFields>(k: K) =>
    (v: RoleFields[K]) =>
      // An uncertainty is the rate's: no rate, no uncertainty.
      change(k === 'rate' && v === '' ? { rate: '', uncertainty: '' } : { [k]: v });
  // Operating data read from a run signal (decision D-50), and the states of one that is a run status.
  const fromSignal = fields.kind === 'operations' && fields.hoursFrom === 'signal';
  const byState = fromSignal && fields.signal !== '' && fields.test === 'states';
  const found = useEngineQuery(p.engine, byState ? `states:${p.datasetId}:${fields.signal}` : null, () =>
    p.engine.getColumnStates(p.datasetId, fields.signal),
  );
  const states = byState ? stateRows(fields, current, found.data) : [];
  const next = roleFromFields(fields, columns, states);
  const unchanged = sameRole(next, current);
  // What the columns are, and which states a run status has, must be known before a role is given.
  const waiting = next !== null && (schema.data === null || (byState && found.data === null));
  const name = ds?.name ?? p.datasetId;
  const submit = async () => {
    const why = await reason.ask(
      next === null
        ? t('Take the methane role from {dataset}', { dataset: name })
        : t('Give {dataset} the methane role {role}', { dataset: name, role: t(ROLE_KIND_TEXT[next.kind]) }),
    );
    if (why === null) return;
    try {
      await p.engine.decide({ kind: 'set_methane_role', datasetId: p.datasetId, role: next, reason: why });
      p.onClose();
    } catch (e) {
      setError(toErrorData(e));
    }
  };
  // Before a kind is chosen, the parts every kind but operating data has, to be chosen after it.
  const parts = fields.kind === '' ? ROLE_PARTS.locations : ROLE_PARTS[fields.kind];
  const columnSelect = (part: MethaneRoleColumn) => (
    <label className="tw-field" key={part}>
      <span>{t(PART_TEXT[part])}</span>
      <select
        data-testid={PART_TEST_ID[part]}
        value={fields[part]}
        disabled={fields.kind === '' || (part === 'uncertainty' && fields.rate === '')}
        onChange={(e) => set(part)(e.target.value)}
      >
        <option value="">{t('None')}</option>
        {partColumns(columns, part, fields.kind === '' ? 'measurements' : fields.kind, current).map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
  const siteColumns = partColumns(columns, 'site', 'locations', current);
  return (
    <Modal
      title={t('Methane role')}
      testId={TID.methaneRoleDialog}
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {canChange ? t('Cancel') : t('Close')}
          </button>
          {canChange && (
            <button
              type="button"
              className="tw-primary"
              data-testid={TID.dialogApply}
              disabled={unchanged || waiting}
              onClick={() => void submit()}
            >
              {t('Apply…')}
            </button>
          )}
        </>
      }
    >
      <p className="tw-hint">
        {t(
          'What {dataset} is to the methane reconciliation, and which of its columns each part of the role reads. A source is known by its site and its name. No value changes.',
          { dataset: name },
        )}
      </p>
      <fieldset className="tw-methane-role-form" disabled={!canChange}>
        <legend className="tw-visually-hidden">{t('Methane role')}</legend>
        <label className="tw-field">
          <span>{t('Role')}</span>
          <select
            data-testid={TID.methaneRoleKind}
            value={fields.kind}
            onChange={(e) => set('kind')(e.target.value as MethaneRoleKind | '')}
          >
            <option value="">{t('No methane role')}</option>
            {METHANE_ROLE_KINDS.map((k) => (
              <option key={k} value={k}>
                {t(ROLE_KIND_TEXT[k])}
              </option>
            ))}
          </select>
        </label>
        {fields.kind === 'operations' && <HoursFromField value={fields.hoursFrom} onChange={set('hoursFrom')} />}
        {fields.kind !== '' && <p className="tw-hint">{t(fromSignal ? SIGNAL_HINT : ROLE_KIND_HINT[fields.kind])}</p>}
        <div className="tw-form-grid">
          {parts.map((part) =>
            part === 'hours' && fromSignal ? (
              <SignalColumns key={part} columns={columns} role={current} fields={fields} onChange={change} />
            ) : (
              columnSelect(part)
            ),
          )}
          {fields.kind === 'measurements' && (
            <label className="tw-field">
              <span>{t('Technology')}</span>
              <select
                data-testid={TID.methaneRoleTechnology}
                value={fields.technology}
                onChange={(e) => set('technology')(e.target.value)}
              >
                <option value="">{t('Choose…')}</option>
                {technologies.map((x) => (
                  <option key={x.id} value={x.id}>
                    {technologyName(x)}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        {fromSignal && (
          <SignalCondition
            columns={columns}
            role={current}
            fields={fields}
            onChange={change}
            states={states}
            found={found.data}
          />
        )}
        {siteColumns.length === 0 && schema.data !== null && (
          <p className="tw-hint">{t('The dataset has no column of text or whole numbers to name sites with.')}</p>
        )}
      </fieldset>
      <ErrorNote error={error ?? schema.error ?? found.error} />
      {reason.element}
    </Modal>
  );
}

/**
 * Methane › Reconciliation settings… (FR-MET-04 to FR-MET-07, D-36): the period the reconciliation
 * covers, from its first day to its last, the uncertainty of an inventory rate whose row states
 * none, and the number and seed of the Monte Carlo draws that give every result its range. A
 * project without settings is offered the last whole calendar year.
 */
export function ReconciliationSettingsDialog(p: { engine: EngineClient; onClose(): void }): React.JSX.Element {
  const t = useT();
  const current = useWorkbench((s) => s.project?.methane.reconciliation ?? null);
  const canChange = useWorkbench((s) => s.project !== null && !s.project.readOnly && roleOf(s) === 'Analyst');
  const [today] = useState(() => new Date().toISOString().slice(0, 10));
  const [edits, setEdits] = useState<Partial<ReconciliationFields>>({});
  const fields: ReconciliationFields = { ...reconciliationFields(current, today), ...edits };
  const [error, setError] = useState<EngineErrorData | null>(null);
  const reason = useReasonPrompt();
  const set = (k: keyof ReconciliationFields) => (v: string) => {
    setEdits({ ...edits, [k]: v });
    setError(null);
  };
  const next = settingsFromFields(fields);
  const unchanged = sameSettings(next, current);
  const submit = async () => {
    const why = await reason.ask(t('Set the reconciliation for {from} to {to}', { from: next.from, to: next.to }));
    if (why === null) return;
    try {
      await p.engine.decide({ kind: 'set_reconciliation', settings: next, reason: why });
      p.onClose();
    } catch (e) {
      setError(toErrorData(e));
    }
  };
  const field = (
    k: keyof ReconciliationFields,
    label: string,
    testId: string,
    kind: 'date' | 'decimal' | 'numeric',
  ) => (
    <label className="tw-field">
      <span>{label}</span>
      <input
        data-testid={testId}
        {...(kind === 'date' ? { type: 'date' } : { inputMode: kind })}
        value={fields[k]}
        onChange={(e) => set(k)(e.target.value)}
      />
    </label>
  );
  return (
    <Modal
      title={t('Reconciliation settings')}
      testId={TID.reconciliationDialog}
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {canChange ? t('Cancel') : t('Close')}
          </button>
          {canChange && (
            <button
              type="button"
              className="tw-primary"
              data-testid={TID.dialogApply}
              disabled={unchanged}
              onClick={() => void submit()}
            >
              {t('Apply…')}
            </button>
          )}
        </>
      }
    >
      <p className="tw-hint">
        {t(
          "A reconciliation compares each site's inventory with its measurements over a period of whole days, in UTC. Every result has a range from the Monte Carlo draws: the same settings and data always give the same ranges. No value changes.",
        )}
      </p>
      {current === null && (
        <p className="tw-hint" data-testid={TID.reconciliationUnset}>
          {t(
            'The project has no reconciliation settings yet. These are the usual ones, for the last whole calendar year.',
          )}
        </p>
      )}
      <fieldset className="tw-reconciliation-form" disabled={!canChange}>
        <legend className="tw-visually-hidden">{t('Reconciliation settings')}</legend>
        <div className="tw-form-grid">
          {field('from', t('First day of the period'), TID.reconciliationFrom, 'date')}
          {field('to', t('Last day of the period (included)'), TID.reconciliationTo, 'date')}
        </div>
        {field(
          'inventoryUncertainty',
          t('Uncertainty of an inventory rate whose row states none (± % at 95% confidence)'),
          TID.reconciliationUncertainty,
          'decimal',
        )}
        <div className="tw-form-grid">
          {field('iterations', t('Number of Monte Carlo draws'), TID.reconciliationIterations, 'numeric')}
          {field('seed', t('Seed of the draws'), TID.reconciliationSeed, 'numeric')}
        </div>
        <p className="tw-hint">
          {t(
            'From {min} to {max} draws. More draws give steadier ranges and take longer. Another seed gives other draws.',
            { min: MIN_ITERATIONS, max: MAX_ITERATIONS },
          )}
        </p>
      </fieldset>
      <ErrorNote error={error} />
      {reason.element}
    </Modal>
  );
}

/**
 * Methane › Attribution settings… (FR-MET-03, D-38): how measurements that name no site are
 * attributed to the sites, assets and sources that locations datasets place near them: the radius
 * within which equipment is a candidate, the near distance within which it counts whatever the
 * wind, and how far either side of the direction the wind blew from a farther candidate may lie.
 */
export function AttributionSettingsDialog(p: { engine: EngineClient; onClose(): void }): React.JSX.Element {
  const t = useT();
  const current = useWorkbench((s) => s.project?.methane.attribution ?? null);
  const canChange = useWorkbench((s) => s.project !== null && !s.project.readOnly && roleOf(s) === 'Analyst');
  const [edits, setEdits] = useState<Partial<AttributionFields>>({});
  const fields: AttributionFields = { ...attributionFields(current), ...edits };
  const [error, setError] = useState<EngineErrorData | null>(null);
  const reason = useReasonPrompt();
  const set = (k: keyof AttributionFields) => (v: string) => {
    setEdits({ ...edits, [k]: v });
    setError(null);
  };
  const next = attributionFromFields(fields);
  const unchanged = sameAttribution(next, current);
  const submit = async () => {
    const why = await reason.ask(t('Set the attribution within {radius} m', { radius: String(next.radius) }));
    if (why === null) return;
    try {
      await p.engine.decide({ kind: 'set_attribution', settings: next, reason: why });
      p.onClose();
    } catch (e) {
      setError(toErrorData(e));
    }
  };
  const field = (k: keyof AttributionFields, label: string, testId: string) => (
    <label className="tw-field">
      <span>{label}</span>
      <input data-testid={testId} inputMode="decimal" value={fields[k]} onChange={(e) => set(k)(e.target.value)} />
    </label>
  );
  return (
    <Modal
      title={t('Attribution settings')}
      testId={TID.attributionDialog}
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {canChange ? t('Cancel') : t('Close')}
          </button>
          {canChange && (
            <button
              type="button"
              className="tw-primary"
              data-testid={TID.dialogApply}
              disabled={unchanged}
              onClick={() => void submit()}
            >
              {t('Apply…')}
            </button>
          )}
        </>
      }
    >
      <p className="tw-hint">
        {t(
          'Measurements that name no site, such as plumes an aircraft or a satellite detected, are attributed to the sites, assets and sources that locations datasets place near them. Beyond the near distance, a candidate must lie upwind: a plume is carried downwind of its source. A measurement whose candidates are at two or more sites is flagged as ambiguous, never attributed by guessing. No value changes.',
        )}
      </p>
      {current === null && (
        <p className="tw-hint" data-testid={TID.attributionUnset}>
          {t('The project has no attribution settings yet. These are the usual ones.')}
        </p>
      )}
      <fieldset className="tw-attribution-form" disabled={!canChange}>
        <legend className="tw-visually-hidden">{t('Attribution settings')}</legend>
        {field('radius', t('Radius: the farthest a candidate may be from a measurement (m)'), TID.attributionRadius)}
        {field('near', t('Near distance: a candidate this close counts whatever the wind (m)'), TID.attributionNear)}
        {field(
          'windTolerance',
          t('Wind tolerance: how far a farther candidate may lie either side of the direction the wind blew from (°)'),
          TID.attributionWindTolerance,
        )}
        <p className="tw-hint">
          {t(
            'A radius of at most {radius} m, and a near distance no greater than it. A wind tolerance of at most {tolerance}°. A measurement that gives no wind direction counts every candidate within the radius.',
            { radius: MAX_ATTRIBUTION_RADIUS, tolerance: MAX_WIND_TOLERANCE },
          )}
        </p>
      </fieldset>
      <ErrorNote error={error} />
      {reason.element}
    </Modal>
  );
}

/**
 * The investigation of a site (FR-MET-09, D-37), opened from Methane › Reconcile: the cause of its
 * gap, what was found, and the rate it adds to the site's inventory, or takes away, with the
 * rate's uncertainty. A reconciliation then shows the site before and after the adjustment.
 */
export function InvestigationDialog(p: { engine: EngineClient; site: string; onClose(): void }): React.JSX.Element {
  const t = useT();
  const { site } = p;
  const current = useWorkbench((s) => s.project?.methane.investigations.find((i) => i.site === site) ?? null);
  const canChange = useWorkbench((s) => s.project !== null && !s.project.readOnly && roleOf(s) === 'Analyst');
  const [edits, setEdits] = useState<Partial<InvestigationFields>>({});
  const fields: InvestigationFields = { ...investigationFields(current), ...edits };
  const [error, setError] = useState<EngineErrorData | null>(null);
  const reason = useReasonPrompt();
  const set = (k: keyof InvestigationFields) => (v: string) => {
    setEdits({ ...edits, [k]: v });
    setError(null);
  };
  const next = investigationFromFields(site, fields);
  const unchanged = fields.cause === '' || sameInvestigation(next, current);
  const decide = async (investigation: Investigation | null, prompt: string) => {
    const why = await reason.ask(prompt);
    if (why === null) return;
    try {
      await p.engine.decide({ kind: 'set_investigation', site, investigation, reason: why });
      p.onClose();
    } catch (e) {
      setError(toErrorData(e));
    }
  };
  const number = (k: 'adjustment' | 'uncertainty', label: string, testId: string) => (
    <label className="tw-field">
      <span>{label}</span>
      <input data-testid={testId} inputMode="decimal" value={fields[k]} onChange={(e) => set(k)(e.target.value)} />
    </label>
  );
  return (
    <Modal
      title={t('Investigation of {site}', { site })}
      testId={TID.investigationDialog}
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid={TID.dialogCancel} onClick={p.onClose}>
            {canChange ? t('Cancel') : t('Close')}
          </button>
          {canChange && current !== null && (
            <button
              type="button"
              data-testid={TID.investigationRemove}
              onClick={() => void decide(null, t('Remove the investigation of {site}', { site }))}
            >
              {t('Remove…')}
            </button>
          )}
          {canChange && (
            <button
              type="button"
              className="tw-primary"
              data-testid={TID.dialogApply}
              disabled={unchanged}
              onClick={() =>
                void decide(
                  next,
                  current === null
                    ? t('Record the investigation of {site}', { site })
                    : t('Change the investigation of {site}', { site }),
                )
              }
            >
              {t('Apply…')}
            </button>
          )}
        </>
      }
    >
      <p className="tw-hint">
        {t(
          "Record what explains the site's gap between its inventory and its measurements, and what it changes in the inventory. A reconciliation adds the adjustment to the site's inventory and shows the site before and after it. No value changes.",
        )}
      </p>
      <fieldset className="tw-investigation-form" disabled={!canChange}>
        <legend className="tw-visually-hidden">{t('Investigation of {site}', { site })}</legend>
        <label className="tw-field">
          <span>{t('Cause')}</span>
          <select
            data-testid={TID.investigationCause}
            value={fields.cause}
            onChange={(e) => set('cause')(e.target.value as InvestigationCause)}
          >
            <option value="">{t('Choose the cause…')}</option>
            {INVESTIGATION_CAUSES.map((c) => (
              <option key={c} value={c}>
                {t(CAUSE_TEXT[c])}
              </option>
            ))}
          </select>
        </label>
        <label className="tw-field">
          <span>{t('What was found')}</span>
          <textarea
            data-testid={TID.investigationExplanation}
            rows={4}
            value={fields.explanation}
            onChange={(e) => set('explanation')(e.target.value)}
          />
        </label>
        <p className="tw-hint">{t('At most {max} characters.', { max: MAX_EXPLANATION })}</p>
        <div className="tw-form-grid">
          {number('adjustment', t("Adjustment to the site's inventory, kg/h"), TID.investigationAdjustment)}
          {number(
            'uncertainty',
            t('Uncertainty of the adjustment (± % at 95% confidence)'),
            TID.investigationUncertainty,
          )}
        </div>
        <p className="tw-hint">
          {t(
            'A rate the inventory lacks adds to it; a rate below zero takes away from it. Leave the adjustment empty, or 0, when the investigation changes nothing in the inventory, and the uncertainty empty when it states none.',
          )}
        </p>
      </fieldset>
      <ErrorNote error={error} />
      {reason.element}
    </Modal>
  );
}

function TechnologyForm(p: {
  fields: TechnologyFields;
  isNew: boolean;
  readOnly: boolean;
  original: MethaneTechnology | undefined;
  set<K extends keyof TechnologyFields>(k: K): (v: TechnologyFields[K]) => void;
}): React.JSX.Element {
  const t = useT();
  const f = p.fields;
  const choices = <T extends string>(values: readonly T[], text: Readonly<Record<T, string>>) =>
    values.map((v) => (
      <option key={v} value={v}>
        {t(text[v])}
      </option>
    ));
  // A built-in name or note shows in the language in use until it is changed.
  const shown = (value: string, original: string | undefined) => (p.readOnly ? libraryText(value, original, t) : value);
  return (
    <fieldset className="tw-technology-form" disabled={p.readOnly}>
      <legend className="tw-visually-hidden">{t('Technology')}</legend>
      <div className="tw-technology-fields">
        <div className="tw-form-grid">
          {p.isNew && (
            <label className="tw-field">
              <span>{t('ID')}</span>
              <input
                data-testid={TID.technologyId}
                value={f.id}
                maxLength={40}
                onChange={(e) => p.set('id')(e.target.value)}
                placeholder={t('for example drone-tdlas')}
              />
            </label>
          )}
          <label className="tw-field">
            <span>{t('Name')}</span>
            <input
              data-testid={TID.technologyName}
              value={shown(f.name, p.original?.name)}
              maxLength={MAX_TECHNOLOGY_NAME}
              onChange={(e) => p.set('name')(e.target.value)}
            />
          </label>
          <label className="tw-field">
            <span>{t('Platform')}</span>
            <select
              data-testid={TID.technologyPlatform}
              value={f.platform}
              onChange={(e) => p.set('platform')(e.target.value)}
            >
              {f.platform === '' && <option value="">{t('Choose…')}</option>}
              {choices(TECHNOLOGY_PLATFORMS, PLATFORM_TEXT)}
            </select>
          </label>
          <label className="tw-field">
            <span>{t('Coverage in time')}</span>
            <select
              data-testid={TID.technologyCoverage}
              value={f.coverage}
              onChange={(e) => p.set('coverage')(e.target.value)}
            >
              {f.coverage === '' && <option value="">{t('Choose…')}</option>}
              {choices(TEMPORAL_COVERAGES, COVERAGE_TEXT)}
            </select>
          </label>
          <label className="tw-field">
            <span>{t('Sees')}</span>
            <select data-testid={TID.technologyScale} value={f.scale} onChange={(e) => p.set('scale')(e.target.value)}>
              {f.scale === '' && <option value="">{t('Choose…')}</option>}
              {choices(SPATIAL_SCALES, SCALE_TEXT)}
            </select>
          </label>
          <label className="tw-field">
            <span>{t('Detection threshold, low (kg/h)')}</span>
            <input
              data-testid={TID.technologyLow}
              inputMode="decimal"
              value={f.low}
              onChange={(e) => p.set('low')(e.target.value)}
              placeholder={t('not stated')}
            />
          </label>
          <label className="tw-field">
            <span>{t('Detection threshold, high (kg/h)')}</span>
            <input
              data-testid={TID.technologyHigh}
              inputMode="decimal"
              value={f.high}
              onChange={(e) => p.set('high')(e.target.value)}
              placeholder={t('not stated')}
            />
          </label>
          <label className="tw-field">
            <span>{t('Quantification uncertainty (± %)')}</span>
            <input
              data-testid={TID.technologyUncertainty}
              inputMode="decimal"
              value={f.uncertainty}
              onChange={(e) => p.set('uncertainty')(e.target.value)}
              placeholder={t('not stated')}
            />
          </label>
        </div>
        <p className="tw-hint">
          {t('Give the same value twice for a single detection threshold, or leave both empty when none is stated.')}
        </p>
        <label className="tw-check-field">
          <input
            type="checkbox"
            data-testid={TID.technologySiteLevel}
            checked={f.siteLevel}
            onChange={(e) => p.set('siteLevel')(e.target.checked)}
          />{' '}
          {t("Its measurements count as site-level measurements in the reconciliation with the site's inventory")}
        </label>
        <label className="tw-field">
          <span>{t('References, one per line (name one for each value you state)')}</span>
          <textarea
            data-testid={TID.technologyReferences}
            rows={3}
            value={f.references}
            onChange={(e) => p.set('references')(e.target.value)}
          />
        </label>
        <label className="tw-field">
          <span>{t('Note')}</span>
          <textarea
            data-testid={TID.technologyNote}
            rows={3}
            maxLength={MAX_TECHNOLOGY_NOTE}
            value={shown(f.note, p.original?.note)}
            onChange={(e) => p.set('note')(e.target.value)}
          />
        </label>
      </div>
    </fieldset>
  );
}
