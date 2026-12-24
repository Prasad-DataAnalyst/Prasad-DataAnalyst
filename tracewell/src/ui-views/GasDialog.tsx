/**
 * Data › Gas properties… (SAD decision D-53): the calorific value, the density and the Wobbe index
 * of each row's gas, from its composition by ISO 6976. The form proposes a component for each
 * column whose header names one; the reference temperatures are those the dataset works to, or
 * chosen here, never assumed. The preview says which rows get no properties and why.
 */
import { useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import {
  COMBUSTION_TEMPERATURES,
  GAS_PROPERTIES,
  GAS_SHARE_UNITS,
  METERING_TEMPERATURES,
  NO_CONVENTIONS,
  effectiveConventions,
  gasPropertyUnit,
  referenceTemperatureText,
  type DatasetId,
  type GasComponentList,
  type GasProperty,
  type GasShareUnit,
} from '@tw/model';
import { engineText, formatCell, msg, useT } from '@tw/ui-shell';
import { ErrorNote, Modal, useReasonPrompt } from './common';
import {
  GAS_PROPERTY_LABELS,
  composition,
  gasNotes,
  gasStep,
  initialGas,
  lacksUnit,
  nameOf,
  shareColumns,
  type GasForm,
} from './gas-form';
import { applyStep, useEngineQuery, useProject, useSchema, useStepPreview } from './hooks';
import { TID } from './testids';

const UNIT_LABELS: Readonly<Record<GasShareUnit, string>> = {
  '%': msg('percentages, which add up to 100'),
  fraction: msg('fractions, which add up to 1'),
  ppm: msg('parts per million'),
};

const withUnit = (name: string, unit: string | null) => (unit === null ? name : `${name} [${unit}]`);

export function GasPropertiesDialog(p: {
  engine: EngineClient;
  datasetId: DatasetId;
  onClose(): void;
}): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const s = useSchema(engine, datasetId, 'working').data;
  const list = useEngineQuery<GasComponentList>(engine, 'gas-components', () => engine.listGasComponents(), []).data;
  const project = useProject();
  const contract = project?.datasets.find((d) => d.id === datasetId)?.contract ?? null;
  const conventions =
    project === null ? NO_CONVENTIONS : effectiveConventions(project.conventions, project.contracts, contract);
  const [form, setForm] = useState<GasForm | null>(null);
  const current = form ?? (s === null || list === null ? null : initialGas(s, list, conventions));
  const built = current === null || s === null ? null : gasStep(current, s);
  const step = built?.ok === true ? built.step : null;
  const preview = useStepPreview(engine, datasetId, step);
  const reason = useReasonPrompt();
  const update = (patch: Partial<GasForm>) => {
    if (current !== null) setForm({ ...current, ...patch });
  };
  const setComponent = (columnId: string, component: string) => {
    if (current === null) return;
    const { [columnId]: _before, ...others } = current.components;
    update({ components: component === '' ? others : { ...others, [columnId]: component } });
  };
  const choose = (property: GasProperty, chosen: boolean) => {
    if (current === null) return;
    const others = current.properties.filter((x) => x !== property);
    update({ properties: chosen ? [...others, property] : others });
  };
  const apply = async () => {
    if (step === null || preview?.ok !== true) return;
    const label = t('Calculate gas properties');
    const why = await reason.ask(label, engineText(preview.description, preview.descriptionText, t));
    if (why === null) return;
    if (await applyStep(engine, datasetId, step, why, label)) p.onClose();
  };
  const columns = s === null ? [] : shareColumns(s);
  const first = current === null || s === null ? undefined : composition(current, s)[0];
  const firstProperty = GAS_PROPERTIES.find((x) => current?.properties.includes(x) === true);
  const temperature = (
    of: 'combustion' | 'metering',
    label: string,
    choices: readonly number[],
    value: number | null,
  ) => (
    <label className="tw-field">
      <span>{label}</span>
      <select
        data-testid={TID.gasTemperature(of)}
        value={value === null ? '' : String(value)}
        onChange={(e) => update({ [of]: Number(e.target.value) })}
      >
        <option value="" disabled>
          {t('Choose a temperature')}
        </option>
        {choices.map((x) => (
          <option key={x} value={String(x)}>
            {referenceTemperatureText(x)}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <Modal
      title={t('Gas properties')}
      testId={TID.gasDialog}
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
            {t('Calculate…')}
          </button>
        </>
      }
    >
      <p className="tw-hint">
        {t(
          "Calculates the calorific value, the density and the Wobbe index of each row's gas from its composition in mole fractions, by {standard}, as new columns. It is an independent check, not a custody-transfer system.",
          { standard: list?.standard ?? 'ISO 6976' },
        )}
      </p>
      {s !== null && columns.length === 0 && (
        <p className="tw-fail">
          {t('The working table has no number column in %, fraction or ppm, or without a unit.')}
        </p>
      )}
      {current !== null && s !== null && list !== null && columns.length > 0 && (
        <>
          <fieldset className="tw-section">
            <legend>{t('Component of each column')}</legend>
            <div className="tw-form-grid">
              {columns.map((c) => (
                <label key={c.id} className="tw-field">
                  <span>{withUnit(c.name, c.unit.value)}</span>
                  <select
                    data-testid={TID.gasComponent(c.id)}
                    value={current.components[c.id] ?? ''}
                    onChange={(e) => setComponent(c.id, e.target.value)}
                  >
                    <option value="">{t('Not in the composition')}</option>
                    {list.components.map((x) => (
                      <option key={x.id} value={x.id}>
                        {t(x.name)} ({x.formula})
                      </option>
                    ))}
                  </select>
                </label>
              ))}
              {lacksUnit(current, s) && (
                <label className="tw-field">
                  <span>{t('The columns without a unit hold')}</span>
                  <select
                    data-testid={TID.gasUnit}
                    value={current.unit}
                    onChange={(e) => update({ unit: e.target.value as GasShareUnit })}
                  >
                    <option value="" disabled>
                      {t('Choose what they hold')}
                    </option>
                    {GAS_SHARE_UNITS.map((u) => (
                      <option key={u} value={u}>
                        {t(UNIT_LABELS[u])}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label className="tw-field">
                <span>{t('Tolerance of the total, mol%')}</span>
                <input
                  data-testid={TID.gasTolerance}
                  inputMode="decimal"
                  value={current.tolerance}
                  onChange={(e) => update({ tolerance: e.target.value })}
                />
              </label>
            </div>
            <p className="tw-hint">
              {t(
                'A row whose total differs from 100 % by more than the tolerance gets no properties; within it, the shares are scaled to 100 %. A column of several components, such as C6+, is given the one component that stands for them, which is your choice.',
              )}
            </p>
          </fieldset>
          <fieldset className="tw-section">
            <legend>{t('Reference temperatures')}</legend>
            <div className="tw-form-grid">
              {temperature('combustion', t('Combustion'), COMBUSTION_TEMPERATURES, current.combustion)}
              {temperature('metering', t('Metering, for values by volume'), METERING_TEMPERATURES, current.metering)}
            </div>
            <p className="tw-hint">
              {conventions.combustionTemperature !== null && conventions.meteringTemperature !== null
                ? t('The conventions the dataset works to set both.')
                : t(
                    'A calorific value means nothing without its reference temperatures, so they are never assumed. File › Conventions… sets them for the project or a contract.',
                  )}
            </p>
          </fieldset>
          <div data-testid={TID.gasNotes} aria-live="polite" className="tw-preview-box">
            {built?.ok === false && <p>{built.message}</p>}
            {preview !== null && !preview.ok && <ErrorNote error={preview.error} />}
            {preview?.ok === true && preview.gas !== undefined && step?.kind === 'gas_properties' && (
              <ul>
                {gasNotes(preview.gas, step.tolerance).map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            )}
          </div>
          <fieldset className="tw-section">
            <legend>{t('Properties')}</legend>
            <table className="tw-table tw-gas-properties">
              <thead>
                <tr>
                  <th scope="col">{t('Property')}</th>
                  <th scope="col">{t('Unit')}</th>
                  <th scope="col">{t('Name of the new column')}</th>
                </tr>
              </thead>
              <tbody>
                {GAS_PROPERTIES.map((x) => {
                  const chosen = current.properties.includes(x);
                  return (
                    <tr key={x}>
                      <td>
                        <label>
                          <input
                            type="checkbox"
                            data-testid={TID.gasProperty(x)}
                            checked={chosen}
                            onChange={(e) => choose(x, e.target.checked)}
                          />
                          {t(GAS_PROPERTY_LABELS[x])}
                        </label>
                      </td>
                      <td>{gasPropertyUnit(x, current.metering) ?? ''}</td>
                      <td>
                        <input
                          data-testid={TID.gasName(x)}
                          aria-label={t('Name of the column of {property}', { property: t(GAS_PROPERTY_LABELS[x]) })}
                          value={nameOf(current, x)}
                          disabled={!chosen}
                          onChange={(e) => update({ names: { ...current.names, [x]: e.target.value } })}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="tw-hint">
              {t(
                'Gross values count the water formed as condensed, net values as vapour. Convert units… gives a column in another unit.',
              )}
            </p>
          </fieldset>
          <details data-testid={TID.gasData} className="tw-section tw-gas-data">
            <summary>
              {t('Component data: {standard}, release {version}', { standard: list.standard, version: list.version })}
            </summary>
            <p>{t(list.basis)}</p>
            <ul>
              {list.sources.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          </details>
        </>
      )}
      {preview?.ok === true && step?.kind === 'gas_properties' && (
        <div data-testid={TID.gasPreview} className="tw-preview-box">
          <p>
            <strong>{engineText(preview.description, preview.descriptionText, t)}</strong>
          </p>
          <table className="tw-table tw-sample">
            <thead>
              <tr>
                <th scope="col">{t('Row')}</th>
                <th scope="col" className="tw-num">
                  {first === undefined ? '' : withUnit(first.name, first.unit.value)}
                </th>
                <th scope="col" className="tw-num">
                  {current === null || firstProperty === undefined
                    ? ''
                    : withUnit(
                        nameOf(current, firstProperty),
                        gasPropertyUnit(firstProperty, step.meteringTemperature),
                      )}
                </th>
              </tr>
            </thead>
            <tbody>
              {preview.sample.slice(0, 8).map((x) => (
                <tr key={x.rowId}>
                  <td className="tw-num">{x.rowId + 1}</td>
                  <td className="tw-num">{formatCell(x.before, 'number')}</td>
                  <td className="tw-num">{formatCell(x.after, 'number')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {reason.element}
    </Modal>
  );
}
