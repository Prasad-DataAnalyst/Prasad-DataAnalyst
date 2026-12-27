/**
 * Data › LNG energy… (SAD decision D-54): the energy each cargo delivered, recalculated from its
 * volume, its composition or its stated density and calorific value, and the gas that took the
 * place of the LNG, beside the stated values. The form proposes the columns whose headers name what
 * it reads; how the contract works is chosen here or comes from the conventions, never assumed. The
 * preview says which cargoes get no energy and why.
 */
import { useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import {
  COMBUSTION_TEMPERATURES,
  LNG_ENERGY_UNITS,
  METERING_TEMPERATURES,
  lngOutputUnit,
  type DatasetId,
  type GasComponentList,
  type LngEnergyUnit,
  type LngOutput,
  type LngTransfer,
  type LngVapourGas,
} from '@tw/model';
import { engineText, msg, useT } from '@tw/ui-shell';
import { ErrorNote, Modal, useReasonPrompt } from './common';
import {
  CompositionFields,
  MethodData,
  NewColumnsTable,
  SelectField,
  StepSample,
  TemperatureField,
} from './gas-fields';
import { applyStep, useConventions, useEngineQuery, useSchema, useStepPreview } from './hooks';
import {
  LNG_OUTPUT_LABELS,
  LNG_USES,
  calculable,
  columnsFor,
  gasesFor,
  initialLng,
  isGauge,
  lngComponents,
  lngNameOf,
  lngNotes,
  lngStep,
  type LngForm,
  type LngUse,
} from './lng-form';
import { withUnit } from './report-format';
import { TID } from './testids';

const TRANSFERS: Readonly<Record<LngTransfer, string>> = {
  loading: msg('Loaded onto the ship'),
  unloading: msg('Unloaded from the ship'),
};
const VOLUMES: Readonly<Record<LngForm['volume'], string>> = {
  gauged: msg('On board before and after'),
  transferred: msg('Transferred'),
};
const QUALITIES: Readonly<Record<LngForm['quality'], string>> = {
  composition: msg('The composition'),
  stated: msg('Columns that state them'),
};
const VAPOURS: Readonly<Record<Exclude<LngForm['vapour'], ''>, string>> = {
  state: msg('Its temperature and pressure'),
  stated: msg('A column that states it'),
  none: msg('Nowhere: it is not deducted'),
};
const GASES: Readonly<Record<LngVapourGas, string>> = {
  methane: msg('Pure methane'),
  equilibrium: msg('In equilibrium with the LNG'),
};

export function LngEnergyDialog(p: { engine: EngineClient; datasetId: DatasetId; onClose(): void }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const s = useSchema(engine, datasetId, 'working').data;
  const list = useEngineQuery<GasComponentList>(engine, 'gas-components', () => engine.listGasComponents(), []).data;
  const conventions = useConventions(datasetId);
  const [form, setForm] = useState<LngForm | null>(null);
  const current = form ?? (s === null || list === null ? null : initialLng(s, list, conventions));
  const built = current === null || s === null ? null : lngStep(current, s);
  const step = built?.ok === true && built.step.kind === 'lng_energy' ? built.step : null;
  const preview = useStepPreview(engine, datasetId, step);
  const reason = useReasonPrompt();
  const update = (patch: Partial<LngForm>) => {
    if (current !== null) setForm({ ...current, ...patch });
  };
  const apply = async () => {
    if (step === null || preview?.ok !== true) return;
    const label = t('Calculate LNG energy');
    const why = await reason.ask(label, engineText(preview.description, preview.descriptionText, t));
    if (why === null) return;
    if (await applyStep(engine, datasetId, step, why, label)) p.onClose();
  };
  /** A field of one of a few choices, each named by a text above. */
  const choice = <V extends string>(
    of: string,
    label: string,
    value: V | '',
    texts: Readonly<Record<V, string>>,
    set: (v: V) => void,
    offered = Object.keys(texts) as V[],
  ) => (
    <SelectField
      label={label}
      testId={TID.lngChoice(of)}
      value={offered.includes(value as V) ? value : ''}
      choices={offered.map((v) => ({ value: v, label: t(texts[v]) }))}
      empty={t('Choose…')}
      onChange={(v) => set(v as V)}
    />
  );
  /** The field of the column read for a use, among those in a unit of its quantity. */
  const column = (use: LngUse, optional = false) => {
    if (current === null || s === null) return null;
    const { label, unit } = LNG_USES[use];
    const columns = columnsFor(use, s);
    const none = optional ? t('None') : t('Choose a column');
    const { [use]: chosen, ...others } = current.columns;
    return (
      <SelectField
        label={t(label)}
        testId={TID.lngColumn(use)}
        value={chosen ?? ''}
        choices={columns.map((c) => ({ value: c.id, label: withUnit(c.name, c.unit.value) }))}
        empty={columns.length === 0 ? t('No number column in a unit such as {unit}', { unit }) : none}
        optional={optional}
        onChange={(id) => update({ columns: id === '' ? others : { ...others, [use]: id } })}
      />
    );
  };
  const choose = (output: LngOutput, chosen: boolean) => {
    if (current === null) return;
    const others = current.outputs.filter((x) => x !== output);
    update({ outputs: chosen ? [...others, output] : others });
  };
  const first = step?.columns[0];
  const read = current?.columns[current.volume === 'gauged' ? 'before' : 'transferred'];
  const volume = s?.columns.find((c) => c.id === read);
  return (
    <Modal
      title={t('LNG energy')}
      testId={TID.lngDialog}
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
          "Recalculates the energy of each row's cargo by the general formula of the GIIGNL handbook: volume × density × calorific value, less the gas that takes the place of the LNG, and with the gas burned in the ship's engine room added when loading and taken off when unloading. It is an independent check, not a custody-transfer system.",
        )}
      </p>
      {current !== null && s !== null && list !== null && (
        <>
          <fieldset className="tw-section">
            <legend>{t('Volume')}</legend>
            <div className="tw-form-grid">
              {choice('transfer', t('The LNG was'), current.transfer, TRANSFERS, (transfer) => update({ transfer }))}
              {choice('volume', t('The volume is stated'), current.volume, VOLUMES, (x) => update({ volume: x }))}
              {current.volume === 'gauged' ? (
                <>
                  {column('before')}
                  {column('after')}
                </>
              ) : (
                column('transferred')
              )}
            </div>
            <p className="tw-hint">
              {t(
                'Each field offers the number columns in a unit of its kind. A column that is missing here has no unit or a wrong one: correct it first, in Data › Override detection…',
              )}
            </p>
          </fieldset>
          <fieldset className="tw-section">
            <legend>{t('Density and calorific value')}</legend>
            <div className="tw-form-grid">
              {choice('quality', t('Both come from'), current.quality, QUALITIES, (quality) => update({ quality }))}
              {current.quality === 'composition' ? (
                column('temperature')
              ) : (
                <>
                  {column('density')}
                  {column('grossMass')}
                </>
              )}
              <TemperatureField
                of="combustion"
                label={t('Reference temperature of combustion')}
                choices={COMBUSTION_TEMPERATURES}
                value={current.combustion}
                onChange={(combustion) => update({ combustion })}
              />
            </div>
            {current.quality === 'composition' && (
              <fieldset className="tw-section">
                <legend>{t('Component of each column')}</legend>
                <CompositionFields
                  schema={s}
                  components={lngComponents(list)}
                  form={current}
                  onChange={(patch) => update(patch)}
                />
                <p className="tw-hint">
                  {t(
                    'A row whose total differs from 100 % by more than the tolerance gets no energy; within it, the shares are scaled to 100 %. A column of several components, such as C6+, is given the one component that stands for them, which is your choice.',
                  )}
                </p>
              </fieldset>
            )}
            <p className="tw-hint">
              {current.quality === 'composition'
                ? t(
                    'The density follows the {method} of {standard}, for LNG from {from} K to below {below} K with more than {methane} mol% of methane. A row outside its limits gets no energy.',
                    {
                      method: t(list.lng.method),
                      standard: list.lng.standard,
                      from: list.lng.limits.temperature.from,
                      below: list.lng.limits.temperature.below,
                      methane: list.lng.limits.methaneAbove,
                    },
                  )
                : t(
                    'Choose the reference temperature that the calorific value was stated at: nothing here can check it.',
                  )}
            </p>
          </fieldset>
          <fieldset className="tw-section">
            <legend>{t('Displaced gas and gas to the engine room')}</legend>
            <div className="tw-form-grid">
              {choice('vapour', t('The gas’s energy comes from'), current.vapour, VAPOURS, (vapour) =>
                update({ vapour }),
              )}
              {current.vapour === 'stated' && column('vapourEnergy')}
              {current.vapour === 'state' && (
                <>
                  {column('vapourTemperature')}
                  {column('vapourPressure')}
                  {isGauge(current, s) && column('atmosphere')}
                  {choice('gas', t('The gas is taken as'), current.gas, GASES, (gas) => update({ gas }), [
                    ...gasesFor(current),
                  ])}
                  <TemperatureField
                    of="metering"
                    label={t('Reference temperature of metering')}
                    choices={METERING_TEMPERATURES}
                    value={current.metering}
                    onChange={(metering) => update({ metering })}
                  />
                </>
              )}
              {column('engineRoom', true)}
            </div>
            <p className="tw-hint">
              {t(
                'What the displaced gas is taken as is agreed in the contract. A row that states no gas to the engine room is read as one that burned none.',
              )}
            </p>
          </fieldset>
          <fieldset className="tw-section">
            <legend>{t('Energies and stated values')}</legend>
            <div className="tw-form-grid">
              <SelectField
                label={t('Energies in')}
                testId={TID.lngChoice('energy-unit')}
                value={current.energyUnit}
                choices={LNG_ENERGY_UNITS.map((u) => ({ value: u, label: u }))}
                empty={t('Choose a unit')}
                onChange={(energyUnit) => update({ energyUnit })}
              />
              {column('statedEnergy', true)}
              {current.quality === 'composition' && column('statedDensity', true)}
              {current.quality === 'composition' && column('statedGrossMass', true)}
            </div>
            <p className="tw-hint">
              {t(
                'A deviation is the stated value less the calculated one, in % of the calculated. The reference temperatures and the unit of the energies are never assumed: File › Conventions… sets them for the project or a contract.',
              )}
            </p>
          </fieldset>
          <div data-testid={TID.lngNotes} aria-live="polite" className="tw-preview-box">
            {built?.ok === false && <p>{built.message}</p>}
            {preview !== null && !preview.ok && <ErrorNote error={preview.error} />}
            {preview?.ok === true && preview.lng !== undefined && step !== null && (
              <ul>
                {lngNotes(preview.lng, step, list.lng.limits).map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            )}
          </div>
          <fieldset className="tw-section">
            <legend>{t('New columns')}</legend>
            <NewColumnsTable
              heading={t('Value')}
              columns={calculable(current, s).map((x) => ({
                key: x,
                label: t(LNG_OUTPUT_LABELS[x]),
                // An energy has no unit until one is chosen.
                unit: lngOutputUnit(x, current.energyUnit as LngEnergyUnit),
                chosen: current.outputs.includes(x),
                name: lngNameOf(current, x),
              }))}
              testIds={{ chosen: TID.lngOutput, name: TID.lngName }}
              onChoose={choose}
              onName={(x, name) => update({ names: { ...current.names, [x]: name } })}
            />
            <p className="tw-hint">
              {t(
                'Only what the choices above allow is listed. The mass is that of the LNG alone, before the mass of the displaced gas is taken off.',
              )}
            </p>
          </fieldset>
          <details data-testid={TID.lngData} className="tw-section tw-gas-data">
            <summary>
              {t('Data: {density}, release {densityVersion}, and {calorific}, release {calorificVersion}', {
                density: list.lng.standard,
                densityVersion: list.lng.version,
                calorific: list.standard,
                calorificVersion: list.version,
              })}
            </summary>
            <MethodData basis={list.lng.basis} sources={list.lng.sources} />
            <MethodData basis={list.basis} sources={list.sources} />
          </details>
        </>
      )}
      {preview?.ok === true && step !== null && first !== undefined && (
        <StepSample
          testId={TID.lngPreview}
          preview={preview}
          before={volume === undefined ? '' : withUnit(volume.name, volume.unit.value)}
          after={withUnit(first.name.trim(), lngOutputUnit(first.output, step.energyUnit))}
        />
      )}
      {reason.element}
    </Modal>
  );
}
