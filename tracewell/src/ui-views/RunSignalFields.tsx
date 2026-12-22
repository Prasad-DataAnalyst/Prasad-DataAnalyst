/**
 * The run signal of operating data in Methane › Dataset role… (SAD decision D-50): the column of
 * readings that say when a site's equipment ran, the column that names the equipment, and what a
 * reading must be to mean running: one of the column's states, each with what it means, or a
 * number above, at least, below or at most a threshold.
 */
import type { ColumnSchema, ColumnStates, MethaneRole } from '@tw/model';
import { formatCount, msg, useT } from '@tw/ui-shell';
import {
  conditionFields,
  equipmentColumns,
  runTests,
  signalColumns,
  type HoursFrom,
  type RoleFields,
  type RunTest,
  type StateMeaning,
  type StateRow,
} from './methane-role-form';
import { TID } from './testids';

/** Where operating data's hours come from, in English; translated where it is shown. */
const HOURS_FROM_TEXT: Readonly<Record<HoursFrom, string>> = {
  hours: msg('A column of hours'),
  signal: msg('Readings that say when equipment ran'),
};

export const SIGNAL_HINT = msg(
  'Every row is one reading: its site, its time, and a run status or a number, such as a speed, that says whether the equipment ran. A reading holds until the next one of the same equipment, so an export should start with the last reading before the period and end with the first one after it. A site operates while any of its equipment runs. Time the readings say nothing about is shown as not known, and does not count as operating.',
);

const TEST_TEXT: Readonly<Record<RunTest, string>> = {
  states: msg('a state that means running'),
  above: msg('above a threshold'),
  'at-least': msg('at or above a threshold'),
  below: msg('below a threshold'),
  'at-most': msg('at or below a threshold'),
};

const MEANING_TEXT: Readonly<Record<StateMeaning, string>> = {
  running: msg('Running'),
  stopped: msg('Not running'),
  unknown: msg('Not known'),
};

export function HoursFromField(p: { value: HoursFrom; onChange(v: HoursFrom): void }): React.JSX.Element {
  const t = useT();
  return (
    <label className="tw-field">
      <span>{t('Operating hours come from')}</span>
      <select
        data-testid={TID.methaneRoleHoursFrom}
        value={p.value}
        onChange={(e) => p.onChange(e.target.value as HoursFrom)}
      >
        {(['hours', 'signal'] as const).map((x) => (
          <option key={x} value={x}>
            {t(HOURS_FROM_TEXT[x])}
          </option>
        ))}
      </select>
    </label>
  );
}

interface SignalProps {
  columns: readonly ColumnSchema[];
  /** The role the dataset has now. */
  role: MethaneRole | null;
  fields: RoleFields;
  onChange(change: Partial<RoleFields>): void;
}

/** The columns a run signal reads: its readings and the equipment they are of. */
export function SignalColumns(p: SignalProps): React.JSX.Element {
  const t = useT();
  const { columns, role, fields } = p;
  const options = (cs: readonly ColumnSchema[]) =>
    cs.map((c) => (
      <option key={c.id} value={c.id}>
        {c.name}
      </option>
    ));
  return (
    <>
      <label className="tw-field">
        <span>{t('Column of the readings')}</span>
        <select
          data-testid={TID.methaneRoleSignal}
          value={fields.signal}
          onChange={(e) => p.onChange({ signal: e.target.value, ...conditionFields(role, e.target.value, columns) })}
        >
          <option value="">{t('Choose…')}</option>
          {options(signalColumns(columns, role))}
        </select>
      </label>
      <label className="tw-field">
        <span>{t('Column that names the equipment')}</span>
        <select
          data-testid={TID.methaneRoleEquipment}
          value={fields.equipment}
          onChange={(e) => p.onChange({ equipment: e.target.value })}
        >
          <option value="">{t('None: the readings are of the site itself')}</option>
          {options(equipmentColumns(columns, role))}
        </select>
      </label>
    </>
  );
}

/** What a reading must be to mean running: a threshold, or the column's states and what each means. */
export function SignalCondition(
  p: SignalProps & { states: readonly StateRow[]; found: ColumnStates | null },
): React.JSX.Element {
  const t = useT();
  const { columns, fields, found } = p;
  const column = columns.find((c) => c.id === fields.signal);
  const unit = column?.unit.value ?? null;
  const setMeaning = (state: string, means: StateMeaning) =>
    p.onChange({ states: new Map([...fields.states, [state, means]]) });
  return (
    <>
      <div className="tw-form-grid">
        <label className="tw-field">
          <span>{t('The equipment runs when its reading is')}</span>
          <select
            data-testid={TID.methaneRoleTest}
            value={fields.test}
            disabled={fields.signal === ''}
            onChange={(e) => p.onChange({ test: e.target.value as RunTest })}
          >
            {runTests(column, fields.test).map((x) => (
              <option key={x} value={x}>
                {t(TEST_TEXT[x])}
              </option>
            ))}
          </select>
        </label>
        {fields.test !== 'states' && (
          <label className="tw-field">
            <span>{unit === null ? t('Threshold') : t('Threshold ({unit})', { unit })}</span>
            <input
              data-testid={TID.methaneRoleThreshold}
              inputMode="decimal"
              value={fields.threshold}
              onChange={(e) => p.onChange({ threshold: e.target.value })}
            />
          </label>
        )}
      </div>
      {fields.test === 'states' && fields.signal !== '' && (
        <>
          <p className="tw-hint">
            {t(
              'Say what each state of the column means. A state left as not known, or one that is not listed, says nothing of the equipment.',
            )}
          </p>
          <div className="tw-table-scroll tw-run-states">
            <table className="tw-table" data-testid={TID.methaneRoleStates} aria-label={t('What each state means')}>
              <thead>
                <tr>
                  <th scope="col">{t('State')}</th>
                  <th scope="col" className="tw-num">
                    {t('Rows')}
                  </th>
                  <th scope="col">{t('What it means')}</th>
                </tr>
              </thead>
              <tbody>
                {p.states.map((s) => (
                  <tr key={s.state} data-state={s.state}>
                    <th scope="row">{s.state}</th>
                    <td className="tw-num">{s.rows === null ? '' : formatCount(s.rows)}</td>
                    <td>
                      <select
                        aria-label={t('What {state} means', { state: s.state })}
                        value={s.means}
                        onChange={(e) => setMeaning(s.state, e.target.value as StateMeaning)}
                      >
                        {(['running', 'stopped', 'unknown'] as const).map((m) => (
                          <option key={m} value={m}>
                            {t(MEANING_TEXT[m])}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
                {found !== null && found.empty > 0 && (
                  <tr>
                    <th scope="row">
                      <span className="tw-muted">{t('no value')}</span>
                    </th>
                    <td className="tw-num">{formatCount(found.empty)}</td>
                    <td>{t(MEANING_TEXT.unknown)}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {found !== null && found.count > found.states.length && (
            <p className="tw-hint" data-testid={TID.methaneRoleStatesMore}>
              {t(
                'The column holds more different values than are listed: these {count} have the most rows. A run status has a few; a column of numbers can be held to a threshold.',
                { count: formatCount(found.states.length) },
              )}
            </p>
          )}
        </>
      )}
    </>
  );
}
