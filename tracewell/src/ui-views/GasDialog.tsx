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
  METERING_TEMPERATURES,
  gasPropertyUnit,
  type DatasetId,
  type GasComponentList,
  type GasProperty,
} from '@tw/model';
import { engineText, useT } from '@tw/ui-shell';
import { ErrorNote, Modal, useReasonPrompt } from './common';
import { CompositionFields, MethodData, NewColumnsTable, StepSample, TemperatureField } from './gas-fields';
import {
  GAS_PROPERTY_LABELS,
  composition,
  gasNotes,
  gasStep,
  initialGas,
  nameOf,
  shareColumns,
  type GasForm,
} from './gas-form';
import { applyStep, useConventions, useEngineQuery, useSchema, useStepPreview } from './hooks';
import { withUnit } from './report-format';
import { TID } from './testids';

export function GasPropertiesDialog(p: {
  engine: EngineClient;
  datasetId: DatasetId;
  onClose(): void;
}): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const s = useSchema(engine, datasetId, 'working').data;
  const list = useEngineQuery<GasComponentList>(engine, 'gas-components', () => engine.listGasComponents(), []).data;
  const conventions = useConventions(datasetId);
  const [form, setForm] = useState<GasForm | null>(null);
  const current = form ?? (s === null || list === null ? null : initialGas(s, list, conventions));
  const built = current === null || s === null ? null : gasStep(current, s);
  const step = built?.ok === true ? built.step : null;
  const preview = useStepPreview(engine, datasetId, step);
  const reason = useReasonPrompt();
  const update = (patch: Partial<GasForm>) => {
    if (current !== null) setForm({ ...current, ...patch });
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
            <CompositionFields schema={s} components={list.components} form={current} onChange={update} />
            <p className="tw-hint">
              {t(
                'A row whose total differs from 100 % by more than the tolerance gets no properties; within it, the shares are scaled to 100 %. A column of several components, such as C6+, is given the one component that stands for them, which is your choice.',
              )}
            </p>
          </fieldset>
          <fieldset className="tw-section">
            <legend>{t('Reference temperatures')}</legend>
            <div className="tw-form-grid">
              <TemperatureField
                of="combustion"
                label={t('Combustion')}
                choices={COMBUSTION_TEMPERATURES}
                value={current.combustion}
                onChange={(combustion) => update({ combustion })}
              />
              <TemperatureField
                of="metering"
                label={t('Metering, for values by volume')}
                choices={METERING_TEMPERATURES}
                value={current.metering}
                onChange={(metering) => update({ metering })}
              />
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
            <NewColumnsTable
              heading={t('Property')}
              columns={GAS_PROPERTIES.map((x) => ({
                key: x,
                label: t(GAS_PROPERTY_LABELS[x]),
                unit: gasPropertyUnit(x, current.metering),
                chosen: current.properties.includes(x),
                name: nameOf(current, x),
              }))}
              testIds={{ chosen: TID.gasProperty, name: TID.gasName }}
              onChoose={choose}
              onName={(x, name) => update({ names: { ...current.names, [x]: name } })}
            />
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
            <MethodData basis={list.basis} sources={list.sources} />
          </details>
        </>
      )}
      {preview?.ok === true && step?.kind === 'gas_properties' && current !== null && (
        <StepSample
          testId={TID.gasPreview}
          preview={preview}
          before={first === undefined ? '' : withUnit(first.name, first.unit.value)}
          after={
            firstProperty === undefined
              ? ''
              : withUnit(nameOf(current, firstProperty), gasPropertyUnit(firstProperty, step.meteringTemperature))
          }
        />
      )}
      {reason.element}
    </Modal>
  );
}
