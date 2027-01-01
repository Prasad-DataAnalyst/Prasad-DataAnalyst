/**
 * Data › Emissions of LNG cargoes… (SAD decision D-57): what each cargo's chain and its ship emitted,
 * added up in t of CO₂ equivalent and for each MMBtu delivered. The form proposes a source for each
 * column whose header says where and what, and asks for what a header cannot say. The preview says
 * which cargoes lack a value and why, and what the others come to.
 */
import { useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import {
  EMISSION_PLACES,
  MAX_EMISSION_NOTE,
  MAX_EMISSION_SOURCES,
  emissionOutputUnit,
  type DatasetId,
  type EmissionFactorList,
  type EmissionOutput,
  type EmissionPlace,
  type EmissionTableInfo,
  type TableSchema,
  type UnitInfo,
} from '@tw/model';
import { engineText, formatCell, msg, useT } from '@tw/ui-shell';
import { ErrorNote, Modal, Scroller, useReasonPrompt } from './common';
import {
  CARGO_LABELS,
  EMISSION_OUTPUT_LABELS,
  GAS_LABELS,
  NEW_SOURCE,
  PLACE_LABELS,
  TYPED,
  amountColumns,
  amountUnits,
  asksEnergy,
  begun,
  calculable,
  cargoColumns,
  commonData,
  emissionNameOf,
  emissionNeeds,
  emissionNotes,
  emissionStep,
  initialEmissions,
  isFuel,
  settled,
  shrinkageColumns,
  slips,
  whatAt,
  type CargoUse,
  type EmissionEnergy,
  type EmissionForm,
  type ShrinkageStage,
  type SourceForm,
} from './emission-form';
import { MethodData, NewColumnsTable, SelectField, StepSample } from './gas-fields';
import { applyStep, useEngineQuery, useSchema, useStepPreview } from './hooks';
import { withUnit } from './report-format';
import { TID } from './testids';

const DATA: Readonly<Record<Exclude<SourceForm['data'], ''>, string>> = {
  primary: msg('Primary: from this chain'),
  secondary: msg('Secondary: general figures'),
};
const DATA_CHOICES = Object.keys(DATA) as Exclude<SourceForm['data'], ''>[];

/** The energy that leaves the plant is the one loaded. */
const LEAVING: Readonly<Partial<Record<EmissionPlace, string>>> = {
  liquefaction: msg('that was loaded'),
  before_loading: msg('that was loaded'),
};

/** One source: where, what and how much of it, for which energy, whose data, and what its ship measured itself. */
function SourceFields(p: {
  n: number;
  source: SourceForm;
  schema: TableSchema;
  units: readonly UnitInfo[];
  list: EmissionFactorList;
  table: EmissionTableInfo | undefined;
  onChange(patch: Partial<SourceForm>): void;
  onRemove(): void;
}): React.JSX.Element {
  const t = useT();
  const { n, schema, units, onChange } = p;
  const x = settled(p.source, schema, units);
  const { fuels, gases } = whatAt(x.place);
  const ofTable = isFuel(x.what) ? p.table?.factors[x.what] : undefined;
  const typed = (field: 'typed' | 'slip' | 'co2', label: string, byTable?: number) => (
    <label className="tw-field">
      <span>{label}</span>
      <input
        data-testid={TID.emissionsSource(n, field)}
        inputMode="decimal"
        value={x[field]}
        placeholder={byTable === undefined ? '' : t('{x} by the table', { x: byTable })}
        onChange={(e) => onChange({ [field]: e.target.value })}
      />
    </label>
  );
  return (
    <fieldset className="tw-section tw-source" data-testid={TID.emissionsSource(n, 'fields')}>
      <legend>{t('Source {n}', { n })}</legend>
      <div className="tw-form-grid">
        <SelectField
          label={t('Where')}
          testId={TID.emissionsSource(n, 'place')}
          value={x.place}
          choices={EMISSION_PLACES.map((v) => ({ value: v, label: t(PLACE_LABELS[v]) }))}
          empty={t('Choose where')}
          onChange={(place) => onChange({ place })}
        />
        <label className="tw-field">
          <span>{t('Burned or emitted')}</span>
          <select
            data-testid={TID.emissionsSource(n, 'what')}
            value={x.what}
            onChange={(e) => onChange({ what: e.target.value as SourceForm['what'] })}
          >
            <option value="" disabled>
              {t('Choose what')}
            </option>
            {fuels.length > 0 && (
              <optgroup label={t('Fuel burned on the ship')}>
                {p.list.fuels.map((f) => (
                  <option key={f.id} value={f.id}>
                    {begun(t(f.name))}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label={t('Emitted, as stated')}>
              {gases.map((g) => (
                <option key={g} value={g}>
                  {t(GAS_LABELS[g])}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        <SelectField
          label={t('Amount')}
          testId={TID.emissionsSource(n, 'amount')}
          value={x.amount}
          choices={[
            ...amountColumns(x.what, schema).map((c) => ({ value: c.id, label: withUnit(c.name, c.unit.value) })),
            { value: TYPED, label: t('The same for every cargo, typed here') },
          ]}
          empty={t('Choose a column')}
          onChange={(amount) => onChange({ amount })}
        />
        {x.amount === TYPED && (
          <>
            {typed('typed', t('Amount for every cargo'))}
            <SelectField
              label={t('Unit')}
              testId={TID.emissionsSource(n, 'unit')}
              value={x.unit}
              choices={amountUnits(x.what, units).map((u) => ({ value: u.code, label: u.code }))}
              empty={t('Choose a unit')}
              onChange={(unit) => onChange({ unit })}
            />
          </>
        )}
        {asksEnergy(x, schema, units) && (
          <SelectField<EmissionEnergy>
            label={t('For each unit of energy')}
            testId={TID.emissionsSource(n, 'per')}
            value={x.per}
            choices={[
              { value: 'leaving', label: t((x.place !== '' && LEAVING[x.place]) || msg('that left this stage')) },
              { value: 'delivered', label: t('that was delivered') },
            ]}
            empty={t('Choose which')}
            onChange={(per) => onChange({ per })}
          />
        )}
        <SelectField
          label={t('Data')}
          testId={TID.emissionsSource(n, 'data')}
          value={x.data}
          choices={DATA_CHOICES.map((v) => ({ value: v, label: t(DATA[v]) }))}
          empty={t('Choose which')}
          onChange={(data) => onChange({ data })}
        />
      </div>
      <div className="tw-source-more">
        {x.amount !== TYPED && (
          <label>
            <input
              type="checkbox"
              data-testid={TID.emissionsSource(n, 'blank')}
              checked={x.blank}
              onChange={(e) => onChange({ blank: e.target.checked })}
            />{' '}
            {t('An empty cell means none')}
          </label>
        )}
        <details>
          <summary data-testid={TID.emissionsSource(n, 'more')}>
            {isFuel(x.what) ? t('Measured factors and note') : t('Note')}
          </summary>
          <div className="tw-form-grid">
            {isFuel(x.what) && slips(x.what) && typed('slip', t('Left unburned, % by mass'), ofTable?.slip)}
            {isFuel(x.what) && typed('co2', t('CO₂ of each t that burned, t'), ofTable?.co2)}
            <label className="tw-field tw-field-wide">
              <span>{t('Note, which the statement prints')}</span>
              <input
                data-testid={TID.emissionsSource(n, 'note')}
                maxLength={MAX_EMISSION_NOTE}
                value={x.note}
                onChange={(e) => onChange({ note: e.target.value })}
              />
            </label>
          </div>
        </details>
        <button
          type="button"
          data-testid={TID.emissionsSource(n, 'remove')}
          aria-label={t('Remove source {n}', { n })}
          onClick={p.onRemove}
        >
          {t('Remove')}
        </button>
      </div>
    </fieldset>
  );
}

/** The factors of each table and the warming potentials, and where they come from. */
function FactorData(p: { list: EmissionFactorList }): React.JSX.Element {
  const t = useT();
  const { list } = p;
  const number = (x: number) => <td className="tw-num">{formatCell(x, 'number')}</td>;
  return (
    <details data-testid={TID.emissionsData} className="tw-section tw-gas-data">
      <summary>
        {t('Data: emission factors and warming potentials, release {version}', { version: list.version })}
      </summary>
      <MethodData basis={list.basis} sources={list.sources} />
      {list.tables.map((table) => (
        <div key={table.id}>
          <p>
            <strong>{t(table.name)}.</strong> {t(table.note)}
          </p>
          <Scroller label={t(table.name)}>
            <table className="tw-table">
              <thead>
                <tr>
                  <th scope="col">{t('Fuel')}</th>
                  <th scope="col" className="tw-num">
                    {t('CO₂, t/t')}
                  </th>
                  <th scope="col" className="tw-num">
                    {t('CH₄, t/t')}
                  </th>
                  <th scope="col" className="tw-num">
                    {t('N₂O, t/t')}
                  </th>
                  <th scope="col" className="tw-num">
                    {t('Unburned, %')}
                  </th>
                  <th scope="col">{t('What it is')}</th>
                </tr>
              </thead>
              <tbody>
                {list.fuels.map((f) => {
                  const { co2, ch4, n2o, slip } = table.factors[f.id];
                  return (
                    <tr key={f.id}>
                      <th scope="row">{begun(t(f.name))}</th>
                      {number(co2)}
                      {number(ch4)}
                      {number(n2o)}
                      {number(slip)}
                      <td>{t(f.about)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </Scroller>
        </div>
      ))}
      <ul>
        {list.potentials.map((x) => (
          <li key={x.id}>
            <strong>{t(x.name)}:</strong>{' '}
            {t('{ch4} for methane and {n2o} for nitrous oxide.', { ch4: x.ch4, n2o: x.n2o })} {t(x.note)}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function EmissionsDialog(p: { engine: EngineClient; datasetId: DatasetId; onClose(): void }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const s = useSchema(engine, datasetId, 'working').data;
  const units = useEngineQuery<UnitInfo[]>(engine, 'units:all', () => engine.listUnits(), []).data;
  const list = useEngineQuery<EmissionFactorList>(
    engine,
    'emission-factors',
    () => engine.listEmissionFactors(),
    [],
  ).data;
  const [form, setForm] = useState<EmissionForm | null>(null);
  const current = form ?? (s === null ? null : initialEmissions(s));
  const built = current === null || s === null || units === null ? null : emissionStep(current, s, units);
  const step = built?.ok === true && built.step.kind === 'cargo_emissions' ? built.step : null;
  const preview = useStepPreview(engine, datasetId, step);
  const reason = useReasonPrompt();
  const update = (patch: Partial<EmissionForm>) => {
    if (current !== null) setForm({ ...current, ...patch });
  };
  const apply = async () => {
    if (step === null || preview?.ok !== true) return;
    const label = t('Add up emissions');
    const why = await reason.ask(label, engineText(preview.description, preview.descriptionText, t));
    if (why === null) return;
    if (await applyStep(engine, datasetId, step, why, label)) p.onClose();
  };
  const choose = (output: EmissionOutput, chosen: boolean) => {
    if (current === null) return;
    const others = current.outputs.filter((x) => x !== output);
    update({ outputs: chosen ? [...others, output] : others });
  };
  const needs = current === null || s === null || units === null ? null : emissionNeeds(current, s, units);
  const table = list?.tables.find((x) => x.id === current?.factors);
  const potentials = list?.potentials.find((x) => x.id === current?.potentials);
  /** The field of a column of the cargo, which its use may leave out. */
  const column = (use: CargoUse, optional: boolean) => {
    if (current === null || s === null) return null;
    const among = cargoColumns(use, s);
    const { [use]: chosen, ...others } = current.columns;
    const none = optional ? t('None') : t('Choose a column');
    return (
      <SelectField
        label={t(CARGO_LABELS[use])}
        testId={TID.emissionsColumn(use)}
        value={chosen ?? ''}
        choices={among.map((c) => ({ value: c.id, label: withUnit(c.name, c.unit.value) }))}
        empty={
          among.length === 0
            ? t('No number column in a unit such as {unit}', { unit: use === 'mass' ? 't' : 'MMBtu' })
            : none
        }
        optional={optional}
        onChange={(id) => update({ columns: id === '' ? others : { ...others, [use]: id } })}
      />
    );
  };
  const shrinkage = (stage: ShrinkageStage, label: string) => {
    if (current === null || s === null) return null;
    const x = current.shrinkage[stage];
    const set = (patch: Partial<typeof x>) =>
      update({ shrinkage: { ...current.shrinkage, [stage]: { ...x, ...patch } } });
    return (
      <>
        <SelectField
          label={label}
          testId={TID.emissionsShrinkage(stage)}
          value={x.amount}
          choices={[
            ...shrinkageColumns(s).map((c) => ({ value: c.id, label: withUnit(c.name, c.unit.value) })),
            { value: TYPED, label: t('The same for every cargo, typed here') },
          ]}
          empty={t('Choose a column')}
          onChange={(amount) => set({ amount })}
        />
        {x.amount === TYPED && (
          <label className="tw-field">
            <span>{t('{stage}, factor', { stage: label })}</span>
            <input
              data-testid={TID.emissionsTyped(stage)}
              inputMode="decimal"
              value={x.typed}
              onChange={(e) => set({ typed: e.target.value })}
            />
          </label>
        )}
      </>
    );
  };
  const potential = (gas: 'ch4' | 'n2o', label: string) => (
    <label className="tw-field">
      <span>{label}</span>
      <input
        data-testid={TID.emissionsTyped(gas)}
        inputMode="decimal"
        value={current?.typed[gas] ?? ''}
        onChange={(e) => current !== null && update({ typed: { ...current.typed, [gas]: e.target.value } })}
      />
    </label>
  );
  const first = step?.columns[0];
  const energy = s?.columns.find((c) => c.id === current?.columns.energy);
  return (
    <Modal
      title={t('Emissions of LNG cargoes')}
      testId={TID.emissionsDialog}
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
          'Adds up what each cargo caused until it was delivered: what the stages of its chain emitted, and the fuel that its ship burned. The sum is in t of CO₂ equivalent, and for each MMBtu delivered on the gross calorific value. Reports › Emissions statements of LNG cargoes… then states it for each cargo. It is a calculation of your own figures, not a verified statement.',
        )}
      </p>
      {current !== null && s !== null && units !== null && list !== null && needs !== null && (
        <>
          <fieldset className="tw-section">
            <legend>{t('Cargo')}</legend>
            <div className="tw-form-grid">
              {column('energy', false)}
              {column('loaded', !needs.loaded)}
              {column('mass', true)}
            </div>
            <p className="tw-hint">
              {t(
                'Energies are those on the gross calorific value. Each field offers the number columns in a unit of its kind. A column that is missing here has no unit or a wrong one: correct it first, in Data › Override detection…',
              )}
            </p>
          </fieldset>
          <fieldset className="tw-section">
            <legend>{t('Sources')}</legend>
            <div className="tw-form-grid">
              <SelectField
                label={t('Data of every source')}
                testId={TID.emissionsAllData}
                value={commonData(current.sources)}
                choices={DATA_CHOICES.map((v) => ({ value: v, label: t(DATA[v]) }))}
                empty={t('As chosen for each')}
                onChange={(data) => update({ sources: current.sources.map((x) => ({ ...x, data })) })}
              />
            </div>
            <p className="tw-hint">
              {t(
                'Primary data come from the chain of the cargo itself, such as the fuel that its ship measured, even where a table turns it into emissions. Secondary data are general: averages of an industry or a region. Name each emission once: a figure for a whole stage holds what its parts emitted.',
              )}
            </p>
            {current.sources.map((x, i) => (
              <SourceFields
                key={i}
                n={i + 1}
                source={x}
                schema={s}
                units={units}
                list={list}
                table={table}
                onChange={(patch) =>
                  update({ sources: current.sources.map((y, j) => (j === i ? { ...x, ...patch } : y)) })
                }
                onRemove={() => update({ sources: current.sources.filter((_, j) => j !== i) })}
              />
            ))}
            <button
              type="button"
              data-testid={TID.emissionsAdd}
              disabled={current.sources.length >= MAX_EMISSION_SOURCES}
              onClick={() => update({ sources: [...current.sources, NEW_SOURCE] })}
            >
              {t('+ Add source')}
            </button>
          </fieldset>
          {needs.liquefaction && (
            <fieldset className="tw-section">
              <legend>{t('Shrinkage')}</legend>
              <div className="tw-form-grid">
                {needs.transmission && shrinkage('transmission', t('Transmission'))}
                {shrinkage('liquefaction', t('Liquefaction, storage and loading'))}
              </div>
              <p className="tw-hint">
                {t(
                  'The energy that goes into a stage for each unit that leaves it: 1 where the stage uses none of the gas, and more where it does, such as 1.09. By these factors a figure for each unit that left an earlier stage is carried on to the cargo.',
                )}
              </p>
            </fieldset>
          )}
          {needs.potentials && (
            <fieldset className="tw-section">
              <legend>{t('Factors')}</legend>
              <div className="tw-form-grid">
                {needs.factors && (
                  <SelectField
                    label={t('Emission factors of the fuels')}
                    testId={TID.emissionsChoice('factors')}
                    value={current.factors}
                    choices={list.tables.map((x) => ({ value: x.id, label: t(x.name) }))}
                    empty={t('Choose a table')}
                    onChange={(factors) => update({ factors })}
                  />
                )}
                <SelectField
                  label={t('Warming potentials')}
                  testId={TID.emissionsChoice('potentials')}
                  value={current.potentials}
                  choices={[
                    ...list.potentials.map((x) => ({
                      value: x.id,
                      label: t('{ch4} and {n2o}: {name}', { ch4: x.ch4, n2o: x.n2o, name: t(x.name) }),
                    })),
                    { value: TYPED, label: t('Typed here') },
                  ]}
                  empty={t('Choose the warming potentials')}
                  onChange={(x) => update({ potentials: x })}
                />
                {current.potentials === TYPED && (
                  <>
                    {potential('ch4', t('Methane, times CO₂'))}
                    {potential('n2o', t('Nitrous oxide, times CO₂'))}
                  </>
                )}
              </div>
              <p className="tw-hint">
                {t(
                  'The rules that a statement follows say which to take, so neither is assumed. The CO₂ equivalents in your columns keep the potentials they were made with.',
                )}{' '}
                {needs.factors && table !== undefined && t(table.note)} {potentials !== undefined && t(potentials.note)}
              </p>
            </fieldset>
          )}
          <div data-testid={TID.emissionsNotes} aria-live="polite" className="tw-preview-box">
            {built?.ok === false && <p>{built.message}</p>}
            {preview !== null && !preview.ok && <ErrorNote error={preview.error} />}
            {preview?.ok === true && preview.emissions !== undefined && (
              <ul>
                {emissionNotes(preview.emissions, current, s).map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            )}
          </div>
          <fieldset className="tw-section">
            <legend>{t('New columns')}</legend>
            <NewColumnsTable
              heading={t('Value')}
              columns={calculable(current, s, units).map((x) => ({
                key: x,
                label: t(EMISSION_OUTPUT_LABELS[x]),
                unit: emissionOutputUnit(x),
                chosen: current.outputs.includes(x),
                name: emissionNameOf(current, x, s),
              }))}
              testIds={{ chosen: TID.emissionsOutput, name: TID.emissionsName }}
              onChoose={choose}
              onName={(x, name) => update({ names: { ...current.names, [x]: name } })}
            />
            <p className="tw-hint">
              {t(
                'Only what the sources allow is listed: methane, for one, is known when every CO₂ equivalent says how much of it is methane. A statement holds every value, whatever is ticked here.',
              )}
            </p>
          </fieldset>
          <FactorData list={list} />
        </>
      )}
      {preview?.ok === true && step !== null && first !== undefined && (
        <StepSample
          testId={TID.emissionsPreview}
          preview={preview}
          before={energy === undefined ? '' : withUnit(energy.name, energy.unit.value)}
          after={withUnit(first.name.trim(), emissionOutputUnit(first.output))}
        />
      )}
      {reason.element}
    </Modal>
  );
}
