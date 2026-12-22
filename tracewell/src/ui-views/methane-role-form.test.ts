import { describe, expect, it } from 'vitest';
import { methaneRoleProblem } from '@tw/model';
import type { ColumnSchema, LogicalType, MethaneRole, QuantityKind } from '@tw/model';
import {
  ROLE_PARTS,
  conditionFields,
  equipmentColumns,
  fitsPart,
  partColumns,
  roleFields,
  roleFromFields,
  runTests,
  sameRole,
  signalColumns,
  stateRows,
  suggestedMeaning,
  type RoleFields,
} from './methane-role-form';

function column(
  id: string,
  name: string,
  type: LogicalType,
  unit: [string, QuantityKind] | null = null,
  derived = false,
): ColumnSchema {
  return {
    id,
    name,
    type: { value: type, confidence: 'high', assumed: false, source: 'detected', method: 'test', evidence: '' },
    unit: {
      value: unit?.[0] ?? null,
      confidence: 'high',
      assumed: false,
      source: 'detected',
      method: 'test',
      evidence: '',
    },
    quantity: unit?.[1] ?? null,
    ...(derived ? { derivedFrom: { column: 'c0', step: 's1' } } : {}),
  } as unknown as ColumnSchema;
}

const COLUMNS = [
  column('c0', 'Site name', 'string'),
  column('c1', 'Source site', 'string'),
  column('c2', 'Tag', 'integer'),
  column('c3', 'Rate', 'number', ['kg/h', 'mass_rate']),
  column('c4', 'Detected at', 'datetime'),
  column('c5', 'Asset (derived)', 'string', null, true),
  column('c6', 'Emitted', 'number', ['t', 'mass']),
  column('c7', 'Uncertainty', 'number', ['%', 'fraction']),
  column('c8', 'Hours on', 'number'),
  column('c9', 'Days on', 'integer', ['d', 'time']),
  column('c10', 'Flow', 'number', ['bbl/d', 'volume_rate']),
  column('c11', 'Wind direction', 'number'),
  column('c12', 'Wind speed', 'number', ['m/s', 'velocity']),
];

const SURVEY: MethaneRole = {
  kind: 'measurements',
  site: 'c0',
  asset: null,
  source: 'c3',
  rate: null,
  uncertainty: null,
  time: null,
  hours: null,
  wind: null,
  technology: 'aerial-lidar',
};

const ids = (cs: ColumnSchema[]) => cs.map((c) => c.id);

/** The fields of a role with no run signal, for a dataset whose columns suggest none. */
const NO_SIGNAL = {
  hoursFrom: 'hours',
  signal: '',
  equipment: '',
  test: 'states',
  threshold: '',
  states: new Map(),
} as const;

describe('the methane role form', () => {
  it('offers, for each part, the columns of the type and unit it reads, steps made some, and the one the role names now', () => {
    // The derived asset, a joined or calculated column, is offered like the file's own.
    expect(ids(partColumns(COLUMNS, 'site', 'inventory', null))).toEqual(['c0', 'c1', 'c2', 'c5', 'c9']);
    expect(ids(partColumns(COLUMNS, 'source', 'measurements', SURVEY))).toEqual(['c0', 'c1', 'c2', 'c3', 'c5', 'c9']);
    // An inventory's rate can be a mass over the period; a measurement's cannot.
    expect(ids(partColumns(COLUMNS, 'rate', 'inventory', null))).toEqual(['c3', 'c6']);
    expect(ids(partColumns(COLUMNS, 'rate', 'measurements', null))).toEqual(['c3']);
    expect(ids(partColumns(COLUMNS, 'uncertainty', 'inventory', null))).toEqual(['c2', 'c7', 'c8', 'c11']);
    expect(ids(partColumns(COLUMNS, 'time', 'operations', null))).toEqual(['c4']);
    expect(ids(partColumns(COLUMNS, 'hours', 'operations', null))).toEqual(['c2', 'c8', 'c9', 'c11']);
    // A wind direction is in degrees, from a number column with no unit: the registry has no unit of angle.
    expect(ids(partColumns(COLUMNS, 'wind', 'measurements', null))).toEqual(['c2', 'c8', 'c11']);
    expect(fitsPart(COLUMNS[12] as ColumnSchema, 'wind', 'measurements')).toBe(false);
    expect(fitsPart(COLUMNS[10] as ColumnSchema, 'rate', 'inventory')).toBe(false);
    expect(fitsPart(COLUMNS[2] as ColumnSchema, 'hours', 'operations')).toBe(true);
  });

  it('starts from the role, or from the columns whose names suggest each part and that fit it, each once', () => {
    expect(roleFields(SURVEY, COLUMNS)).toEqual({
      kind: 'measurements',
      site: 'c0',
      asset: '',
      source: 'c3',
      rate: '',
      uncertainty: '',
      time: '',
      hours: '',
      wind: '',
      technology: 'aerial-lidar',
      ...NO_SIGNAL,
    });
    // "Source site" says site too, but the site is already "Site name"; a step made the asset.
    expect(roleFields(null, COLUMNS)).toEqual({
      kind: '',
      site: 'c0',
      asset: 'c5',
      source: 'c1',
      rate: 'c3',
      uncertainty: 'c7',
      time: 'c4',
      hours: 'c8',
      wind: 'c11',
      technology: '',
      ...NO_SIGNAL,
      // Its wind speed could be a run signal, if operating data were read from readings.
      signal: 'c12',
      equipment: 'c5',
      test: 'above',
    });
  });

  it('makes the role from the parts its kind has, an uncertainty only with a rate, a technology for measurements only', () => {
    const fields: RoleFields = {
      kind: 'inventory',
      site: 'c0',
      asset: '',
      source: 'c1',
      rate: 'c3',
      uncertainty: 'c7',
      time: 'c4',
      hours: 'c8',
      wind: 'c11',
      technology: 'aerial-lidar',
      ...NO_SIGNAL,
    };
    const roleOf = (f: RoleFields) => roleFromFields(f, COLUMNS, []);
    expect(roleOf(fields)).toEqual({
      kind: 'inventory',
      site: 'c0',
      asset: null,
      source: 'c1',
      rate: 'c3',
      uncertainty: 'c7',
      time: null,
      hours: null,
      wind: null,
      technology: null,
    });
    expect(roleOf({ ...fields, rate: '' })).toMatchObject({ rate: null, uncertainty: null });
    expect(roleOf({ ...fields, kind: 'measurements' })).toMatchObject({
      time: 'c4',
      hours: null,
      wind: 'c11',
      technology: 'aerial-lidar',
    });
    expect(roleOf({ ...fields, kind: 'measurements', technology: '' })?.technology).toBeNull();
    expect(roleOf({ ...fields, kind: 'locations' })).toMatchObject({
      rate: null,
      uncertainty: null,
      time: null,
    });
    expect(roleOf({ ...fields, kind: 'operations' })).toEqual({
      kind: 'operations',
      site: 'c0',
      asset: null,
      source: null,
      rate: null,
      uncertainty: null,
      time: 'c4',
      hours: 'c8',
      wind: null,
      technology: null,
    });
    expect(roleOf({ ...fields, kind: '' })).toBeNull();
    expect(ROLE_PARTS.operations).toEqual(['site', 'hours', 'time']);
    expect(sameRole(roleOf(roleFields(SURVEY, COLUMNS)), SURVEY)).toBe(true);
    expect(sameRole(SURVEY, { ...SURVEY, asset: 'c2' })).toBe(false);
    expect(sameRole(SURVEY, { ...SURVEY, time: 'c4' })).toBe(false);
    expect(sameRole(SURVEY, { ...SURVEY, wind: 'c11' })).toBe(false);
    expect(sameRole(null, null)).toBe(true);
    expect(sameRole(SURVEY, null)).toBe(false);
  });

  // A run status historian's export: every row a reading of one compressor.
  const RECORD = [
    column('c0', 'Station', 'string'),
    column('c1', 'Site', 'string'),
    column('c2', 'Compressor', 'string'),
    column('c3', 'Time', 'datetime'),
    column('c4', 'Run status', 'string'),
    column('c5', 'Running', 'boolean'),
    column('c6', 'Mode', 'integer'),
    column('c7', 'Speed (rpm)', 'integer'),
    column('c8', 'Power', 'number', ['kW', 'power']),
    column('c9', 'Checked on', 'date'),
  ];
  const byId = (id: string) => RECORD.find((c) => c.id === id);
  const RUN: MethaneRole = {
    kind: 'operations',
    site: 'c1',
    asset: null,
    source: null,
    rate: null,
    uncertainty: null,
    time: 'c3',
    hours: null,
    wind: null,
    technology: null,
    signal: {
      column: 'c4',
      equipment: 'c2',
      condition: { test: 'states', running: ['RUN', 'WARMING'], stopped: ['STOP'] },
    },
  };

  it('offers a run signal the columns that hold a status or a number, and the tests their type can be put to', () => {
    expect(ids(signalColumns(RECORD, null))).toEqual(['c0', 'c1', 'c2', 'c4', 'c5', 'c6', 'c7', 'c8']);
    expect(ids(equipmentColumns(RECORD, null))).toEqual(['c0', 'c1', 'c2', 'c4', 'c6', 'c7']);
    // What the role names now is offered whatever it is.
    const odd: MethaneRole = { ...RUN, signal: { ...RUN.signal, column: 'c9', equipment: 'c5' } as never };
    expect(ids(signalColumns(RECORD, odd))).toContain('c9');
    expect(ids(equipmentColumns(RECORD, odd))).toContain('c5');
    const thresholds = ['above', 'at-least', 'below', 'at-most'];
    expect(runTests(byId('c4'), 'states')).toEqual(['states']);
    expect(runTests(byId('c5'), 'states')).toEqual(['states']);
    expect(runTests(byId('c6'), 'states')).toEqual(['states', ...thresholds]);
    expect(runTests(byId('c8'), 'above')).toEqual(thresholds);
    expect(runTests(byId('c8'), 'states')).toEqual(['states', ...thresholds]);
    expect(runTests(undefined, 'states')).toEqual(['states']);
  });

  it('starts operating data with no column of hours from the run signal its columns suggest', () => {
    expect(roleFields(null, RECORD)).toMatchObject({
      site: 'c1',
      time: 'c3',
      hours: '',
      hoursFrom: 'signal',
      signal: 'c4',
      equipment: 'c2',
      test: 'states',
      threshold: '',
    });
    // Whole numbers are states, 0 and 1 most often, unless their column's name or unit says that they
    // measure something; decimals always do.
    expect(conditionFields(null, 'c6', RECORD).test).toBe('states');
    expect(conditionFields(null, 'c7', RECORD).test).toBe('above');
    expect(conditionFields(null, 'c8', RECORD).test).toBe('above');
    const load = [column('c0', 'Load', 'integer', ['kW', 'power']), column('c1', 'Mode', 'number')];
    expect(conditionFields(null, 'c0', load).test).toBe('above');
    expect(conditionFields(null, 'c1', load).test).toBe('above');
    // The likeliest word comes first, wherever its column is.
    const words = [column('c0', 'Tag', 'string'), column('c1', 'Load', 'number'), ...RECORD.slice(2)];
    expect(roleFields(null, words)).toMatchObject({ site: '', signal: 'c4', equipment: 'c2' });
    // A column of hours is what operating data are read from first, and no column is used twice.
    const hours = [...RECORD.slice(0, 4), column('c4', 'Run hours', 'number'), column('c5', 'Tag', 'string')];
    expect(roleFields(null, hours)).toMatchObject({ hoursFrom: 'hours', hours: 'c4', signal: '', equipment: 'c2' });
    expect(roleFields(null, RECORD.slice(0, 4))).toMatchObject({ hoursFrom: 'hours', hours: '', signal: '' });
  });

  it('lists the states of the column and those only the role names, each as chosen, as the role says or as its text suggests', () => {
    const found = {
      states: [
        { state: 'RUN', rows: 40 },
        { state: 'STOP', rows: 30 },
        { state: 'TRIP', rows: 3 },
        { state: 'constructor', rows: 1 },
      ],
      count: 4,
      empty: 2,
    };
    const fresh = roleFields(null, RECORD);
    expect(stateRows(fresh, null, found)).toEqual([
      { state: 'RUN', rows: 40, means: 'running' },
      { state: 'STOP', rows: 30, means: 'stopped' },
      { state: 'TRIP', rows: 3, means: 'stopped' },
      { state: 'constructor', rows: 1, means: 'unknown' },
    ]);
    // The role says nothing of a trip, so it is not known, whatever its text suggests.
    const given = roleFields(RUN, RECORD);
    expect(stateRows(given, RUN, found)).toEqual([
      { state: 'RUN', rows: 40, means: 'running' },
      { state: 'STOP', rows: 30, means: 'stopped' },
      { state: 'TRIP', rows: 3, means: 'unknown' },
      { state: 'constructor', rows: 1, means: 'unknown' },
      { state: 'WARMING', rows: 0, means: 'running' },
    ]);
    const changed = { ...given, states: new Map([['WARMING', 'stopped' as const]]) };
    expect(stateRows(changed, RUN, found).at(-1)).toEqual({ state: 'WARMING', rows: 0, means: 'stopped' });
    // Before the column's states are known, and when it holds more than are listed, those of the
    // role have no count.
    expect(stateRows(given, RUN, null)).toEqual([
      { state: 'RUN', rows: null, means: 'running' },
      { state: 'WARMING', rows: null, means: 'running' },
      { state: 'STOP', rows: null, means: 'stopped' },
    ]);
    expect(stateRows(given, RUN, { ...found, count: 900 }).at(-1)).toMatchObject({ state: 'WARMING', rows: null });
    // Another column's states are not the role's.
    expect(stateRows({ ...given, signal: 'c5' }, RUN, null)).toEqual([]);
  });

  it('suggests only what a text says of a machine, whatever its letter case', () => {
    for (const s of ['RUN', 'Running', 'on', '1', 'TRUE', 'In-Operation']) expect(suggestedMeaning(s)).toBe('running');
    for (const s of ['Stopped', 'OFF', '0', 'false', 'Not Running', 'not_running', 'TRIPPED', 'Standby'])
      expect(suggestedMeaning(s)).toBe('stopped');
    // A valve, a breaker, a link, an alarm, or a word that differs between machines.
    for (const s of ['Open', 'Closed', 'Online', 'Offline', 'Active', 'Idle', 'Shutdown', 'Bad', '2', 'RUN 2'])
      expect(suggestedMeaning(s)).toBe('unknown');
  });

  it('makes a run signal of the states and what they mean, or of a threshold in its column’s unit', () => {
    const given = roleFields(RUN, RECORD);
    expect(given).toMatchObject({ hoursFrom: 'signal', signal: 'c4', equipment: 'c2', test: 'states', threshold: '' });
    const same = roleFromFields(given, RECORD, stateRows(given, RUN, null));
    expect(same).toEqual(RUN);
    expect(sameRole(same, RUN)).toBe(true);
    // The order the states are named in changes nothing.
    const swapped = structuredClone(RUN);
    if (swapped.signal?.condition.test === 'states') swapped.signal.condition.running.reverse();
    expect(sameRole(swapped, RUN)).toBe(true);
    const other = { ...given, states: new Map([['STOP', 'unknown' as const]]) };
    expect(roleFromFields(other, RECORD, stateRows(other, RUN, null))?.signal?.condition).toEqual({
      test: 'states',
      running: ['RUN', 'WARMING'],
      stopped: [],
    });
    expect(sameRole(roleFromFields(other, RECORD, stateRows(other, RUN, null)), RUN)).toBe(false);

    // A threshold, with no equipment named.
    const power = { ...given, signal: 'c8', equipment: '', ...conditionFields(RUN, 'c8', RECORD), threshold: ' 2.5 ' };
    const role = roleFromFields(power, RECORD, []);
    expect(role).toEqual({
      ...RUN,
      signal: { column: 'c8', equipment: null, condition: { test: 'above', value: 2.5, unit: 'kW' } },
    });
    expect(methaneRoleProblem(role)).toBeNull();
    // A role's threshold comes back as it was given, also before the columns are known.
    expect(roleFields(role, RECORD)).toMatchObject({ test: 'above', threshold: '2.5', equipment: '' });
    expect(roleFields(role, [])).toMatchObject({ test: 'above', threshold: '2.5' });
    // What cannot be read as a number is sent as typed, for the engine to explain.
    expect(methaneRoleProblem(roleFromFields({ ...power, threshold: '' }, RECORD, []))?.text).toBe(
      'the threshold is not a finite number',
    );

    // Hours or a run signal, never both; a signal with no column is none; other kinds have neither.
    const both = { ...given, hours: 'c8' };
    expect(roleFromFields(both, RECORD, [])).toMatchObject({ hours: null, signal: { column: 'c4' } });
    expect(roleFromFields({ ...both, hoursFrom: 'hours' }, RECORD, [])).toEqual({
      ...RUN,
      hours: 'c8',
      signal: undefined,
    });
    expect(roleFromFields({ ...both, hoursFrom: 'hours' }, RECORD, [])).not.toHaveProperty('signal');
    expect(roleFromFields({ ...given, signal: '' }, RECORD, [])).not.toHaveProperty('signal');
    expect(roleFromFields({ ...given, kind: 'locations' }, RECORD, [])).not.toHaveProperty('signal');
  });
});
