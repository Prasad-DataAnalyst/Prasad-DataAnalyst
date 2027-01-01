/**
 * What the gas-properties dialog (SAD decision D-53) and the LNG dialog (D-54) are both made of: a
 * field of one choice, the component of each column of a composition, a reference temperature, the
 * table of the columns a step adds, the data a method uses, and what the step makes of the first rows.
 */
import {
  GAS_SHARE_UNITS,
  referenceTemperatureText,
  type GasComponentInfo,
  type GasShareUnit,
  type StepPreview,
  type TableSchema,
} from '@tw/model';
import { Fragment } from 'react';
import { engineText, formatCell, msg, useT } from '@tw/ui-shell';
import { lacksUnit, shareColumns, type CompositionForm } from './gas-form';
import { withUnit } from './report-format';
import { TID } from './testids';

const UNIT_LABELS: Readonly<Record<GasShareUnit, string>> = {
  '%': msg('percentages, which add up to 100'),
  fraction: msg('fractions, which add up to 1'),
  ppm: msg('parts per million'),
};

/** A field of one choice. What its empty option says is a choice too where the field is `optional`. */
export function SelectField<V extends string>(p: {
  label: string;
  testId: string;
  value: V | '';
  choices: readonly { value: V; label: string }[];
  empty: string;
  optional?: boolean;
  onChange(v: V | ''): void;
}): React.JSX.Element {
  return (
    <label className="tw-field">
      <span>{p.label}</span>
      <select data-testid={p.testId} value={p.value} onChange={(e) => p.onChange(e.target.value as V | '')}>
        <option value="" disabled={p.optional !== true}>
          {p.empty}
        </option>
        {p.choices.map((c) => (
          <option key={c.value} value={c.value}>
            {c.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** One of the standard's reference temperatures, °C; none until one is chosen. */
export function TemperatureField(p: {
  of: 'combustion' | 'metering';
  label: string;
  choices: readonly number[];
  value: number | null;
  onChange(x: number): void;
}): React.JSX.Element {
  const t = useT();
  return (
    <SelectField
      label={p.label}
      testId={TID.gasTemperature(p.of)}
      value={p.value === null ? '' : String(p.value)}
      choices={p.choices.map((x) => ({ value: String(x), label: referenceTemperatureText(x) }))}
      empty={t('Choose a temperature')}
      onChange={(x) => p.onChange(Number(x))}
    />
  );
}

/** The component of each column that can hold a share, what those without a unit hold, and the tolerance of the total. */
export function CompositionFields(p: {
  schema: TableSchema;
  components: readonly GasComponentInfo[];
  form: CompositionForm;
  onChange(patch: Partial<CompositionForm>): void;
}): React.JSX.Element {
  const t = useT();
  const { form, onChange } = p;
  const set = (columnId: string, component: string) => {
    const { [columnId]: _before, ...others } = form.components;
    onChange({ components: component === '' ? others : { ...others, [columnId]: component } });
  };
  return (
    <div className="tw-form-grid">
      {shareColumns(p.schema).map((c) => (
        <SelectField
          key={c.id}
          label={withUnit(c.name, c.unit.value)}
          testId={TID.gasComponent(c.id)}
          value={form.components[c.id] ?? ''}
          choices={p.components.map((x) => ({ value: x.id, label: `${t(x.name)} (${x.formula})` }))}
          empty={t('Not in the composition')}
          optional
          onChange={(component) => set(c.id, component)}
        />
      ))}
      {lacksUnit(form, p.schema) && (
        <SelectField
          label={t('The columns without a unit hold')}
          testId={TID.gasUnit}
          value={form.unit}
          choices={GAS_SHARE_UNITS.map((u) => ({ value: u, label: t(UNIT_LABELS[u]) }))}
          empty={t('Choose what they hold')}
          onChange={(unit) => onChange({ unit })}
        />
      )}
      <label className="tw-field">
        <span>{t('Tolerance of the total, mol%')}</span>
        <input
          data-testid={TID.gasTolerance}
          inputMode="decimal"
          value={form.tolerance}
          onChange={(e) => onChange({ tolerance: e.target.value })}
        />
      </label>
    </div>
  );
}

/** A value that a step can add a column of. */
export interface NewColumn<K extends string> {
  key: K;
  /** What it is, in the reader's language. */
  label: string;
  unit: string | null;
  chosen: boolean;
  name: string;
}

/** A unit that a narrow column may break after a slash, which a browser does not by itself. */
function unitParts(unit: string): React.ReactNode {
  return unit.split('/').map((part, i) => (
    <Fragment key={i}>
      {i > 0 && (
        <>
          /<wbr />
        </>
      )}
      {part}
    </Fragment>
  ));
}

/** The values a step can calculate: which it does, the unit of each and the name of its column. */
export function NewColumnsTable<K extends string>(p: {
  heading: string;
  columns: readonly NewColumn<K>[];
  testIds: { chosen(key: K): string; name(key: K): string };
  onChoose(key: K, chosen: boolean): void;
  onName(key: K, name: string): void;
}): React.JSX.Element {
  const t = useT();
  return (
    <table className="tw-table tw-new-columns">
      <thead>
        <tr>
          <th scope="col">{p.heading}</th>
          <th scope="col">{t('Unit')}</th>
          <th scope="col">{t('Name of the new column')}</th>
        </tr>
      </thead>
      <tbody>
        {p.columns.map((c) => (
          <tr key={c.key}>
            <td>
              <label>
                <input
                  type="checkbox"
                  data-testid={p.testIds.chosen(c.key)}
                  checked={c.chosen}
                  onChange={(e) => p.onChoose(c.key, e.target.checked)}
                />
                {c.label}
              </label>
            </td>
            <td>{unitParts(c.unit ?? '')}</td>
            <td>
              <input
                data-testid={p.testIds.name(c.key)}
                aria-label={t('Name of the column of {property}', { property: c.label })}
                value={c.name}
                disabled={!c.chosen}
                onChange={(e) => p.onName(c.key, e.target.value)}
              />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** What a method's data are, how far they were checked, and where they come from. */
export function MethodData(p: { basis: string; sources: readonly string[] }): React.JSX.Element {
  const t = useT();
  return (
    <>
      <p>{t(p.basis)}</p>
      <ul>
        {p.sources.map((x) => (
          <li key={x}>{x}</li>
        ))}
      </ul>
    </>
  );
}

/** A step in words, and in the first rows the first column it reads beside the first it adds. */
export function StepSample(p: {
  testId: string;
  preview: StepPreview;
  before: string;
  after: string;
}): React.JSX.Element {
  const t = useT();
  return (
    <div data-testid={p.testId} className="tw-preview-box">
      <p>
        <strong>{engineText(p.preview.description, p.preview.descriptionText, t)}</strong>
      </p>
      <table className="tw-table tw-sample">
        <thead>
          <tr>
            <th scope="col">{t('Row')}</th>
            <th scope="col" className="tw-num">
              {p.before}
            </th>
            <th scope="col" className="tw-num">
              {p.after}
            </th>
          </tr>
        </thead>
        <tbody>
          {p.preview.sample.slice(0, 8).map((x) => (
            <tr key={x.rowId}>
              <td className="tw-num">{x.rowId + 1}</td>
              <td className="tw-num">{formatCell(x.before, 'number')}</td>
              <td className="tw-num">{formatCell(x.after, 'number')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
