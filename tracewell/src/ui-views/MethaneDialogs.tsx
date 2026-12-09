/**
 * The methane dialogs (R1, SAD decision D-34). Methane › Technology library… (FR-MET-01): the
 * detection and quantification technologies the project's measurements come from, each with its
 * detection threshold, quantification uncertainty and references, and whether it counts as a
 * site-level measurement (FR-MET-13). A project starts with the built-in library's cited values;
 * every change asks for a reason and is recorded in the audit log.
 */
import { useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import {
  MAX_TECHNOLOGY_NAME,
  MAX_TECHNOLOGY_NOTE,
  SPATIAL_SCALES,
  TECHNOLOGY_PLATFORMS,
  TEMPORAL_COVERAGES,
  recordedTechnology,
  type EngineErrorData,
  type MethaneTechnology,
  type SpatialScale,
  type TechnologyPlatform,
  type TemporalCoverage,
} from '@tw/model';
import { msg, roleOf, toErrorData, useT, useWorkbench, type Translate } from '@tw/ui-shell';
import { ErrorNote, Modal, useReasonPrompt } from './common';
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

/** A built-in text in the language in use; a text the project changed shows as written. */
function libraryText(text: string, original: string | undefined, t: Translate): string {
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
      <div className="tw-table-scroll">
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
      </div>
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
