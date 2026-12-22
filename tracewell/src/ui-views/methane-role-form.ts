/**
 * The Methane › Dataset role… form (FR-MET-02, SAD decision D-35): the fields as the dialog holds
 * them, the columns it offers for each part of a role, what the states of a run signal suggest
 * (decision D-50) and the role the fields make. The engines check the role; the form only offers
 * what can pass.
 */
import {
  METHANE_ROLE_COLUMNS,
  RUN_THRESHOLDS,
  recordedRole,
  type ColumnId,
  type ColumnSchema,
  type ColumnStates,
  type MethaneRole,
  type MethaneRoleColumn,
  type MethaneRoleKind,
  type RunCondition,
  type RunSignal,
} from '@tw/model';
import { typedNumber } from './typed-number';

/** Where operating data's hours come from: a column of hours, or readings that say when equipment ran. */
export type HoursFrom = 'hours' | 'signal';

export type RunTest = RunCondition['test'];

/** What a state of a run status says of its equipment. */
export type StateMeaning = 'running' | 'stopped' | 'unknown';

export interface RoleFields {
  kind: MethaneRoleKind | '';
  site: ColumnId | '';
  asset: ColumnId | '';
  source: ColumnId | '';
  rate: ColumnId | '';
  uncertainty: ColumnId | '';
  time: ColumnId | '';
  hours: ColumnId | '';
  wind: ColumnId | '';
  technology: string;
  hoursFrom: HoursFrom;
  /** The column of a run signal's readings, and the one that names the equipment they are of. */
  signal: ColumnId | '';
  equipment: ColumnId | '';
  /** How a reading says that its equipment runs. */
  test: RunTest;
  threshold: string;
  /** What the dialog says states mean; the others mean what the role says, or their text suggests. */
  states: ReadonlyMap<string, StateMeaning>;
}

/** The parts of a role each kind has, in the order the dialog shows them. */
export const ROLE_PARTS: Readonly<Record<MethaneRoleKind, readonly MethaneRoleColumn[]>> = Object.freeze({
  inventory: ['site', 'asset', 'source', 'rate', 'uncertainty'],
  locations: ['site', 'asset', 'source'],
  measurements: ['site', 'asset', 'source', 'rate', 'uncertainty', 'time', 'wind'],
  operations: ['site', 'hours', 'time'],
});

const numeric = (c: ColumnSchema) => c.type.value === 'integer' || c.type.value === 'number';

/** Whether a column can be the part of a role of a kind: its type and, for numbers, its unit. */
export function fitsPart(c: ColumnSchema, part: MethaneRoleColumn, kind: MethaneRoleKind): boolean {
  const unit = c.unit.value;
  switch (part) {
    case 'site':
    case 'asset':
    case 'source':
      return c.type.value === 'string' || c.type.value === 'integer';
    case 'rate':
      return (
        numeric(c) && unit !== null && (c.quantity === 'mass_rate' || (kind === 'inventory' && c.quantity === 'mass'))
      );
    case 'uncertainty':
      return numeric(c) && (unit === null || unit === '%');
    case 'time':
      return c.type.value === 'date' || c.type.value === 'datetime';
    case 'hours':
      return numeric(c) && (unit === null || c.quantity === 'time');
    case 'wind':
      // Degrees, from a column with no unit: the unit registry has no unit of angle.
      return numeric(c) && unit === null;
  }
}

/**
 * The columns a part of a role can name: the dataset's columns that fit it, read from the file or
 * made by a step (SAD decision D-50), and the one the role names for it now, whatever it is.
 */
export function partColumns(
  columns: readonly ColumnSchema[],
  part: MethaneRoleColumn,
  kind: MethaneRoleKind,
  role: MethaneRole | null,
): ColumnSchema[] {
  const named = role?.[part] ?? null;
  return columns.filter((c) => fitsPart(c, part, kind) || c.id === named);
}

/** Whether a column can hold a run signal's readings: a run status, or a number to hold to a threshold. */
export function fitsSignal(c: ColumnSchema): boolean {
  return c.type.value === 'string' || c.type.value === 'boolean' || numeric(c);
}

/** The columns a run signal can read, and the one the role's reads now, whatever it is. */
export function signalColumns(columns: readonly ColumnSchema[], role: MethaneRole | null): ColumnSchema[] {
  return columns.filter((c) => fitsSignal(c) || c.id === role?.signal?.column);
}

/** The columns that can name equipment, as they can a site, and the one the role names now. */
export function equipmentColumns(columns: readonly ColumnSchema[], role: MethaneRole | null): ColumnSchema[] {
  return columns.filter((c) => fitsPart(c, 'site', 'operations') || c.id === role?.signal?.equipment);
}

const RUN_TESTS: readonly RunTest[] = ['states', ...RUN_THRESHOLDS];

/** The tests a column's readings can be put to, by their type, and the one chosen now, whatever it is. */
export function runTests(c: ColumnSchema | undefined, chosen: RunTest): RunTest[] {
  const type = c?.type.value;
  return RUN_TESTS.filter((x) => x === chosen || (x === 'states' ? type !== 'number' : c !== undefined && numeric(c)));
}

/** Words of a column's name that say it holds a measure to hold to a threshold, whatever its unit. */
const MEASURE_WORDS: readonly string[] = ['speed', 'rpm', 'power'];

const named = (c: ColumnSchema, words: readonly string[]) => words.some((w) => c.name.toLowerCase().includes(w));

/**
 * The test a column's readings most likely need. Whole numbers with no unit are states, such as 0
 * and 1, unless the column's name says that they are a speed or a power: no unit of speed in turns
 * is known.
 */
function likelyTest(c: ColumnSchema | undefined): RunTest {
  if (c === undefined || !numeric(c)) return 'states';
  return c.type.value === 'integer' && c.unit.value === null && !named(c, MEASURE_WORDS) ? 'states' : 'above';
}

/** The fields of a run signal's condition for a column's readings: the role's when it reads the column, else none chosen. */
export function conditionFields(
  role: MethaneRole | null,
  column: ColumnId | '',
  columns: readonly ColumnSchema[],
): Pick<RoleFields, 'test' | 'threshold' | 'states'> {
  const c = role?.signal?.column === column ? role.signal.condition : null;
  if (c === null) return { test: likelyTest(columns.find((x) => x.id === column)), threshold: '', states: new Map() };
  return { test: c.test, threshold: c.test === 'states' ? '' : String(c.value), states: new Map() };
}

/**
 * States whose text says that a machine runs or does not. Words that can as well be about a valve, a
 * breaker, a link or an alarm (open, closed, online, offline, active), and those that differ between
 * machines (idle), are left for the user to decide, as is everything else.
 */
const RUNNING_STATES: ReadonlySet<string> = new Set([
  'run',
  'running',
  'on',
  'start',
  'started',
  'operating',
  'in operation',
  'true',
  'yes',
  '1',
]);
const STOPPED_STATES: ReadonlySet<string> = new Set([
  'stop',
  'stopped',
  'off',
  'not running',
  'not operating',
  'out of service',
  'standby',
  'trip',
  'tripped',
  'false',
  'no',
  '0',
]);

/** What a state's text suggests that it means, whatever its letter case. */
export function suggestedMeaning(state: string): StateMeaning {
  const text = state.toLowerCase().replace(/[\s_-]+/g, ' ');
  if (RUNNING_STATES.has(text)) return 'running';
  return STOPPED_STATES.has(text) ? 'stopped' : 'unknown';
}

/** A state of a run status, its rows (null when they are not counted) and what it means. */
export interface StateRow {
  state: string;
  rows: number | null;
  means: StateMeaning;
}

/**
 * The states the dialog lists: the column's, as the engine counted them, and then those only the
 * role names. Each means what the dialog says, or what the role says when it reads the column (a
 * state it does not name is not known), or for a new signal what its text suggests.
 */
export function stateRows(f: RoleFields, role: MethaneRole | null, found: ColumnStates | null): StateRow[] {
  const condition = role !== null && role.signal?.column === f.signal ? role.signal.condition : null;
  const said = condition?.test === 'states' ? condition : null;
  const means = (state: string): StateMeaning => {
    const chosen = f.states.get(state);
    if (chosen !== undefined) return chosen;
    if (said === null) return suggestedMeaning(state);
    if (said.running.includes(state)) return 'running';
    return said.stopped.includes(state) ? 'stopped' : 'unknown';
  };
  const listed = found?.states ?? [];
  const rows: StateRow[] = listed.map((s) => ({ state: s.state, rows: s.rows, means: means(s.state) }));
  const known = new Set(listed.map((s) => s.state));
  // A state the column does not hold has no rows, when every one it holds is listed.
  const none = found !== null && found.count === listed.length ? 0 : null;
  for (const state of [...(said?.running ?? []), ...(said?.stopped ?? [])]) {
    if (!known.has(state)) rows.push({ state, rows: none, means: means(state) });
  }
  return rows;
}

/** The words that suggest a column is a part of a role, for a dataset with none. */
const GUESS_WORDS: Readonly<Record<MethaneRoleColumn, readonly string[]>> = {
  site: ['site'],
  asset: ['asset'],
  source: ['source'],
  rate: ['rate', 'emission'],
  uncertainty: ['uncert'],
  time: ['time', 'date'],
  hours: ['hour'],
  wind: ['direction', 'wind_dir', 'wind dir', 'winddir', 'wind-dir'],
};

/** The parts whose type and unit say enough that the first column that fits is a good guess. */
const GUESS_ANY: ReadonlySet<MethaneRoleColumn> = new Set(['rate', 'time']);

/** The words that suggest a column holds a run signal's readings, or names the equipment they are of: the likeliest first. */
const SIGNAL_WORDS: readonly string[] = ['status', 'state', 'run', ...MEASURE_WORDS];
const EQUIPMENT_WORDS: readonly string[] = ['equipment', 'machine', 'compressor', 'pump', 'engine', 'asset', 'tag'];

/**
 * The form for a dataset's role; for a dataset with none, the first columns whose names suggest
 * each part and that fit it, each column at most once. Its hours are read from a column of hours
 * when it seems to have one, or else from a run signal when it seems to have that.
 */
export function roleFields(role: MethaneRole | null, columns: readonly ColumnSchema[]): RoleFields {
  if (role !== null) {
    const signal = role.signal?.column ?? '';
    return {
      kind: role.kind,
      site: role.site ?? '',
      asset: role.asset ?? '',
      source: role.source ?? '',
      rate: role.rate ?? '',
      uncertainty: role.uncertainty ?? '',
      time: role.time ?? '',
      hours: role.hours ?? '',
      wind: role.wind ?? '',
      technology: role.technology ?? '',
      hoursFrom: role.signal === undefined ? 'hours' : 'signal',
      signal,
      equipment: role.signal?.equipment ?? '',
      ...conditionFields(role, signal, columns),
    };
  }
  const taken = new Set<ColumnId>();
  const guess = (part: MethaneRoleColumn): ColumnId | '' => {
    const fitting = columns.filter((x) => !taken.has(x.id) && fitsPart(x, part, 'measurements'));
    const c = fitting.find((x) => named(x, GUESS_WORDS[part])) ?? (GUESS_ANY.has(part) ? fitting[0] : undefined);
    if (c === undefined) return '';
    taken.add(c.id);
    return c.id;
  };
  const fields: RoleFields = {
    kind: '',
    site: '',
    asset: '',
    source: '',
    rate: '',
    uncertainty: '',
    time: '',
    hours: '',
    wind: '',
    technology: '',
    hoursFrom: 'hours',
    signal: '',
    equipment: '',
    ...conditionFields(null, '', columns),
  };
  for (const part of METHANE_ROLE_COLUMNS) fields[part] = guess(part);
  // Operating data have no asset or source of their own, so a run signal can read those columns.
  const used = new Set<ColumnId | ''>([fields.site, fields.time, fields.hours]);
  const suggested = (fits: (c: ColumnSchema) => boolean, words: readonly string[]): ColumnId | '' => {
    const free = columns.filter((c) => !used.has(c.id) && fits(c));
    for (const word of words) {
      const c = free.find((x) => named(x, [word]));
      if (c === undefined) continue;
      used.add(c.id);
      return c.id;
    }
    return '';
  };
  fields.signal = suggested(fitsSignal, SIGNAL_WORDS);
  fields.equipment = suggested((c) => fitsPart(c, 'site', 'operations'), EQUIPMENT_WORDS);
  if (fields.hours === '' && fields.signal !== '') fields.hoursFrom = 'signal';
  return { ...fields, ...conditionFields(null, fields.signal, columns) };
}

/** The run signal the fields state, sent as they are for the engine to check. */
function signalFromFields(f: RoleFields, columns: readonly ColumnSchema[], states: readonly StateRow[]): RunSignal {
  const meaning = (m: StateMeaning) => states.filter((s) => s.means === m).map((s) => s.state);
  return {
    column: f.signal,
    equipment: f.equipment === '' ? null : f.equipment,
    condition:
      f.test === 'states'
        ? { test: 'states', running: meaning('running'), stopped: meaning('stopped') }
        : {
            test: f.test,
            value: typedNumber(f.threshold),
            unit: columns.find((c) => c.id === f.signal)?.unit.value ?? null,
          },
  };
}

/**
 * The role the form makes, or null for no methane role. Only the parts the kind has are kept, an
 * uncertainty only with a rate, a technology only for measurements, and of operating data's hours
 * and run signal the one chosen: its threshold is in the unit its column has now, and `states` are
 * the states listed, as stateRows gives them.
 */
export function roleFromFields(
  f: RoleFields,
  columns: readonly ColumnSchema[],
  states: readonly StateRow[],
): MethaneRole | null {
  if (f.kind === '') return null;
  const signal = f.kind === 'operations' && f.hoursFrom === 'signal';
  const parts = ROLE_PARTS[f.kind].filter((part) => part !== 'hours' || !signal);
  const column = (part: MethaneRoleColumn) => (parts.includes(part) && f[part] !== '' ? f[part] : null);
  const rate = column('rate');
  return {
    kind: f.kind,
    site: column('site'),
    asset: column('asset'),
    source: column('source'),
    rate,
    uncertainty: rate === null ? null : column('uncertainty'),
    time: column('time'),
    hours: column('hours'),
    wind: column('wind'),
    technology: f.kind === 'measurements' && f.technology !== '' ? f.technology : null,
    ...(signal && f.signal !== '' ? { signal: signalFromFields(f, columns, states) } : {}),
  };
}

/** Whether two roles are the same as a project records them, whatever the order of a run signal's states. */
export function sameRole(a: MethaneRole | null, b: MethaneRole | null): boolean {
  if (a === null || b === null) return a === b;
  return JSON.stringify(recordedRole(a)) === JSON.stringify(recordedRole(b));
}
