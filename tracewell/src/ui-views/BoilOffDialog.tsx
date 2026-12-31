/**
 * Data › Boil-off… (SAD decision D-56): how much LNG was lost between readings of the tanks, or over
 * each passage, per day, as a share of an amount and against what is guaranteed. The form proposes
 * the columns whose headers name what it reads, and asks what the contract says. The preview says
 * which rows lack a value and why, and what looks like a slip in a report.
 */
import { useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import { boilOffOutputUnit, type BoilOffOutput, type ColumnSchema, type DatasetId } from '@tw/model';
import { engineText, msg, useT } from '@tw/ui-shell';
import {
  BOIL_OFF_LABELS,
  BOIL_OFF_OUTPUT_LABELS,
  boilOffNameOf,
  boilOffNotes,
  boilOffStep,
  calculable,
  chosenFor,
  columnsFor,
  initialBoilOff,
  seriesColumns,
  unitFor,
  unitText,
  withLayout,
  type BoilOffForm,
  type BoilOffLayout,
  type BoilOffTime,
  type BoilOffUse,
} from './boil-off-form';
import { ErrorNote, Modal, useReasonPrompt } from './common';
import { NewColumnsTable, SelectField, StepSample } from './gas-fields';
import { applyStep, useSchema, useStepPreview } from './hooks';
import { withUnit } from './report-format';
import { timeColumns } from './resample-form';
import { TID } from './testids';

// A field shows about 30 characters of its choice.
const LAYOUTS: Readonly<Record<BoilOffLayout, string>> = {
  readings: msg('A reading of the tanks'),
  passages: msg('A passage, before and after'),
};
const CLOCKS: Readonly<Record<BoilOffLayout, Readonly<Record<BoilOffForm['clock'], string>>>> = {
  readings: {
    times: msg('The times of the readings'),
    stated: msg('A column that states it'),
  },
  passages: {
    times: msg('Its start and its end'),
    stated: msg('A column that states it'),
  },
};
const BASES: Readonly<Record<BoilOffLayout, Readonly<Record<Exclude<BoilOffForm['base'], ''>, string>>>> = {
  readings: {
    column: msg('An amount in a column'),
    typed: msg('An amount typed here'),
    first: msg('Each series’ first reading'),
    none: msg('Nothing: no rate'),
  },
  passages: {
    column: msg('An amount in a column'),
    typed: msg('An amount typed here'),
    first: msg('The quantity before it'),
    none: msg('Nothing: no rate'),
  },
};
const LIMITS: Readonly<Record<BoilOffForm['limit'], string>> = {
  none: msg('None to compare with'),
  share: msg('A share typed here'),
  amount: msg('An amount typed here'),
  column: msg('A column that states it'),
};

export function BoilOffDialog(p: { engine: EngineClient; datasetId: DatasetId; onClose(): void }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const s = useSchema(engine, datasetId, 'working').data;
  const [form, setForm] = useState<BoilOffForm | null>(null);
  const current = form ?? (s === null ? null : initialBoilOff(s));
  const built = current === null || s === null ? null : boilOffStep(current, s);
  const step = built?.ok === true && built.step.kind === 'boil_off' ? built.step : null;
  const preview = useStepPreview(engine, datasetId, step);
  const reason = useReasonPrompt();
  const update = (patch: Partial<BoilOffForm>) => {
    if (current !== null) setForm({ ...current, ...patch });
  };
  const apply = async () => {
    if (step === null || preview?.ok !== true) return;
    const label = t('Calculate boil-off');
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
  ) => (
    <SelectField
      label={label}
      testId={TID.boilOffChoice(of)}
      value={value}
      choices={(Object.keys(texts) as V[]).map((v) => ({ value: v, label: t(texts[v]) }))}
      empty={t('Choose…')}
      onChange={(v) => set(v as V)}
    />
  );
  /** The field of the column read for a use, among those it can be read from. */
  const column = (use: BoilOffUse | BoilOffTime, among: ColumnSchema[], empty: string, optional = false) => {
    if (current === null || s === null) return null;
    const chosen =
      use === 'time' || use === 'start' || use === 'end' ? current.columns[use] : chosenFor(current, use, s);
    const { [use]: _before, ...others } = current.columns;
    return (
      <SelectField
        label={t(BOIL_OFF_LABELS[use])}
        testId={TID.boilOffColumn(use)}
        value={chosen ?? ''}
        choices={among.map((c) => ({ value: c.id, label: withUnit(c.name, c.unit.value) }))}
        empty={empty}
        optional={optional}
        onChange={(id) => update({ columns: id === '' ? others : { ...others, [use]: id } })}
      />
    );
  };
  const number = (use: BoilOffUse, unit: string, optional = false) => {
    if (current === null || s === null) return null;
    const among = columnsFor(use, s, use === 'quantity' || use === 'before' ? null : unitFor(current, s));
    const none = optional ? t('None') : t('Choose a column');
    return column(
      use,
      among,
      among.length === 0 ? t('No number column in a unit such as {unit}', { unit }) : none,
      optional,
    );
  };
  const time = (use: BoilOffTime) => {
    if (s === null) return null;
    const among = timeColumns(s);
    return column(use, among, among.length === 0 ? t('No column of dates or times') : t('Choose a column'));
  };
  /** A number typed in the unit its label names. */
  const typed = (of: keyof BoilOffForm['typed'], label: string) => (
    <label className="tw-field">
      <span>{label}</span>
      <input
        data-testid={TID.boilOffTyped(of)}
        inputMode="decimal"
        value={current?.typed[of] ?? ''}
        onChange={(e) => current !== null && update({ typed: { ...current.typed, [of]: e.target.value } })}
      />
    </label>
  );
  const choose = (output: BoilOffOutput, chosen: boolean) => {
    if (current === null) return;
    const others = current.outputs.filter((x) => x !== output);
    update({ outputs: chosen ? [...others, output] : others });
  };
  const readings = current?.layout === 'readings';
  const unit = current === null || s === null ? 'm3' : unitFor(current, s);
  const first = step?.columns[0];
  const quantity = s?.columns.find((c) => c.id === current?.columns[readings ? 'quantity' : 'before']);
  return (
    <Modal
      title={t('Boil-off')}
      testId={TID.boilOffDialog}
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
          'Calculates how much LNG was lost from one reading of the tanks to the next, or over each passage, as charters of LNG carriers define it: the quantity before less the quantity after, with what was put in added and what was taken out deducted. Quantities are compared as they are stated: the room that LNG gains as it warms is not taken off. It is an independent check, not the official measurement.',
        )}
      </p>
      {current !== null && s !== null && (
        <>
          <fieldset className="tw-section">
            <legend>{t('Readings')}</legend>
            <div className="tw-form-grid">
              {choice('layout', t('Each row states'), current.layout, LAYOUTS, (layout) =>
                update(withLayout(s, layout)),
              )}
              {readings ? (
                <>
                  {number('quantity', 'm3')}
                  {time('time')}
                </>
              ) : (
                <>
                  {number('before', 'm3')}
                  {number('after', 'm3')}
                </>
              )}
              {choice('clock', t('How long it took comes from'), current.clock, CLOCKS[current.layout], (clock) =>
                update({ clock }),
              )}
              {!readings && current.clock === 'times' && (
                <>
                  {time('start')}
                  {time('end')}
                </>
              )}
              {current.clock === 'stated' && number('duration', 'h')}
              {number('added', unit, true)}
              {number('removed', unit, true)}
            </div>
            <p className="tw-hint">
              {readings
                ? t(
                    'What was put in and taken out is read from the row of the reading that follows it, and an empty cell as none. LNG that a reliquefaction plant put back is in that reading already: choose its column only to know what boiled off before it was put back.',
                  )
                : t(
                    'An empty cell of what was put in or taken out is read as none. LNG that a reliquefaction plant put back is in the quantity after the passage already: choose its column only to know what boiled off before it was put back.',
                  )}
            </p>
          </fieldset>
          {readings && (
            <fieldset className="tw-section">
              <legend>{t('One series per')}</legend>
              <div className="tw-choice-row">
                {seriesColumns(s)
                  .filter((c) => c.id !== current.columns.time)
                  .map((c) => (
                    <label key={c.id}>
                      <input
                        type="checkbox"
                        data-testid={TID.boilOffSeries(c.id)}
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
                  'Each reading is compared with the one before it in time, within its series. Tick what stays the same from one to the next, such as the voyage and whether it was laden; with none ticked, all rows are one series.',
                )}
              </p>
            </fieldset>
          )}
          <fieldset className="tw-section">
            <legend>{t('Rate and guarantee')}</legend>
            <div className="tw-form-grid">
              {choice('base', t('The rate is a share of'), current.base, BASES[current.layout], (base) =>
                update({ base }),
              )}
              {current.base === 'column' && number('base', unit)}
              {current.base === 'typed' &&
                typed('base', t('Amount it is a share of, {unit}', { unit: unitText(unit) }))}
              {choice('limit', t('Guaranteed boil-off per day'), current.limit, LIMITS, (limit) => update({ limit }))}
              {current.limit === 'share' && typed('share', t('Guaranteed share, % per day'))}
              {current.limit === 'amount' &&
                typed('amount', t('Guaranteed amount, {unit} per day', { unit: unitText(unit) }))}
              {current.limit === 'column' && number('limit', '%/d')}
              {current.limit !== 'none' && number('uncounted', 'h', true)}
            </div>
            <p className="tw-hint">
              {t(
                'Contracts differ: some take the rate as a share of the capacity of the tanks, others of the cargo loaded. The guaranteed boil-off is that share or amount per day times the days. Where part of the time does not count, such as off-hire, so much less is guaranteed, and the excess is taken in the same proportion.',
              )}
            </p>
          </fieldset>
          <div data-testid={TID.boilOffNotes} aria-live="polite" className="tw-preview-box">
            {built?.ok === false && <p>{built.message}</p>}
            {preview !== null && !preview.ok && <ErrorNote error={preview.error} />}
            {preview?.ok === true && preview.boilOff !== undefined && (
              <ul>
                {boilOffNotes(preview.boilOff).map((x) => (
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
                label: t(BOIL_OFF_OUTPUT_LABELS[x]),
                unit: boilOffOutputUnit(x, unit),
                chosen: current.outputs.includes(x),
                name: boilOffNameOf(current, x, s),
              }))}
              testIds={{ chosen: TID.boilOffOutput, name: TID.boilOffName }}
              onChoose={choose}
              onName={(x, name) => update({ names: { ...current.names, [x]: name } })}
            />
            <p className="tw-hint">
              {readings
                ? t(
                    'Values that do not say since when are since the reading before. For one row per series, such as a voyage, keep only its last reading afterwards, with Data › Filter…',
                  )
                : t('Only what the choices above allow is listed.')}
            </p>
          </fieldset>
        </>
      )}
      {preview?.ok === true && step !== null && first !== undefined && (
        <StepSample
          testId={TID.boilOffPreview}
          preview={preview}
          before={quantity === undefined ? '' : withUnit(quantity.name, quantity.unit.value)}
          after={withUnit(first.name.trim(), boilOffOutputUnit(first.output, unit))}
        />
      )}
      {reason.element}
    </Modal>
  );
}
