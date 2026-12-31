/**
 * The boil-off dialog's form (SAD decision D-56), turned into the step it records. Pure, so the
 * dialog and the tests share its rules: the columns that can hold each value, those the headers
 * propose, what the settings leave to calculate, the names the new columns start with, and what is
 * still to choose. A header is read for a proposal only. Charters differ on what a boil-off rate is
 * a share of, so that is never assumed: the form asks.
 */
import {
  BOIL_OFF_OUTPUTS,
  boilOffCalculates,
  type BoilOffGap,
  type BoilOffLimit,
  type BoilOffOutput,
  type BoilOffSettings,
  type BoilOffSummary,
  type BoilOffUnit,
  type ColumnId,
  type ColumnSchema,
  type QuantityKind,
  type StepInput,
  type TableSchema,
} from '@tw/model';
import { msg, t } from '@tw/ui-shell';
import type { FormResult } from './gas-form';
import { timeColumns } from './resample-form';
import { typedNumber } from './typed-number';

type BoilOffStep = Extract<StepInput, { kind: 'boil_off' }>;

/** What each row states: the quantity in the tanks at a time, or that before and after a passage. */
export type BoilOffLayout = 'readings' | 'passages';

/** What the step reads a column of numbers for. */
export type BoilOffUse =
  'quantity' | 'before' | 'after' | 'duration' | 'added' | 'removed' | 'base' | 'limit' | 'uncounted';

/** What it reads a column of dates or times for. */
export type BoilOffTime = 'time' | 'start' | 'end';

export interface BoilOffForm {
  layout: BoilOffLayout;
  /** How long it took: counted from the times, or as a column states it. */
  clock: 'times' | 'stated';
  /** The column chosen for each use; one that the other choices do not need stays and is not read. */
  columns: Readonly<Partial<Record<BoilOffUse | BoilOffTime, ColumnId>>>;
  /** The columns whose values tell series of readings apart. */
  by: readonly ColumnId[];
  /** What the rate is a share of; '' until chosen. */
  base: 'column' | 'typed' | 'first' | 'none' | '';
  /** What boil-off is guaranteed per day. */
  limit: 'none' | 'share' | 'amount' | 'column';
  /** As typed: the amount the rate is a share of, and the guaranteed share or amount per day. */
  typed: Readonly<Record<'base' | 'share' | 'amount', string>>;
  outputs: readonly BoilOffOutput[];
  /** The names typed for the new columns; one without has the name boilOffColumnName gives. */
  names: Readonly<Partial<Record<BoilOffOutput, string>>>;
}

/** What a column is read for, in English; translated where it is shown. */
export const BOIL_OFF_LABELS: Readonly<Record<BoilOffUse | BoilOffTime, string>> = {
  quantity: msg('Quantity in the tanks'),
  time: msg('Time of the reading'),
  before: msg('Quantity before the passage'),
  after: msg('Quantity after the passage'),
  start: msg('Start of the passage'),
  end: msg('End of the passage'),
  duration: msg('Column of the time it took'),
  added: msg('Put in meanwhile'),
  removed: msg('Taken out meanwhile'),
  base: msg('Column it is a share of'),
  limit: msg('Column of the guaranteed boil-off'),
  uncounted: msg('Time that does not count'),
};

/** The calculated values' names, in English; translated where they are shown. */
export const BOIL_OFF_OUTPUT_LABELS: Readonly<Record<BoilOffOutput, string>> = {
  boil_off: msg('Boil-off'),
  days: msg('Days'),
  per_day: msg('Boil-off per day'),
  rate: msg('Boil-off rate'),
  guaranteed: msg('Guaranteed boil-off'),
  excess: msg('Excess over the guaranteed boil-off'),
  total_boil_off: msg('Boil-off since the first reading'),
  total_days: msg('Days since the first reading'),
  mean_per_day: msg('Boil-off per day since the first reading'),
  mean_rate: msg('Boil-off rate since the first reading'),
  total_guaranteed: msg('Guaranteed boil-off since the first reading'),
  total_excess: msg('Excess since the first reading'),
  last_reading: msg('Whether it is the last reading of its series'),
};

/** What the form calculates at first, as far as its choices allow; of the totals, those a charter settles. */
const FIRST_OUTPUTS: readonly BoilOffOutput[] = BOIL_OFF_OUTPUTS.filter(
  (o) => !['total_days', 'total_guaranteed'].includes(o),
);

/** What a header says that proposes its column, the surest words first; and what it says of something else. */
interface Named {
  says: readonly RegExp[];
  not?: RegExp;
}

/** What a ship reports beside its cargo: fuels, water, and the boil-off as it works it out itself. */
const NOT_CARGO =
  /boil|\bbog\b|\bbor\b|consum|burn|used|fuel|diesel|\b(h|l|vls|uls|ls|m|i)?fo\b|\bm[dg]o\b|lube|\blo\b|water|\bfw\b|ballast(?! (leg|voy|pass))|nitrogen/;

/** The amounts of a register of passages: what leaves one port reaches the next. */
const LEAVING = /after.{0,15}(load|disch)|depart|sail|opening|initial|\bstart|before(?!.{0,15}(load|disch))/;
const REACHING = /before.{0,15}(load|disch)|arriv|closing|final|\bend|after(?!.{0,15}(load|disch))/;
/** What a whole voyage loaded, which its reports repeat: an amount a rate may be a share of, not one that was put in. */
const CARGO_LOADED = /cargo loaded|loaded cargo|loaded (volume|quantity|mass)/;

const NAMED: Readonly<Record<BoilOffUse, Named>> = {
  base: { says: [/capacit/, CARGO_LOADED] },
  uncounted: { says: [/off.?hire|exclud|uncount|not.?count/] },
  before: { says: [LEAVING], not: NOT_CARGO },
  after: { says: [REACHING], not: NOT_CARGO },
  removed: { says: [/disch|unload|deliver|remov|taken|\bsent\b/], not: /before|after/ },
  added: {
    says: [/load|receiv|receipt|return|reliq|added|put.?in\b/],
    not: new RegExp(`${CARGO_LOADED.source}|unload|before|after`),
  },
  quantity: {
    // Of a day's opening and closing stock, the closing one is what its movements lead to.
    says: [
      /closing|final/,
      /\blng\b|cargo/,
      /on.?board|aboard|\brob\b|remain|inventor|tank|stock/,
      /volume|mass|quant/,
    ],
    not: new RegExp(`${NOT_CARGO.source}|opening|initial`),
  },
  duration: { says: [/since|elaps|interval|period|between|duration|passage|voyage|took/] },
  limit: { says: [/guarant|allow|warrant|maxim|\bmax\b|limit|contract|charter/] },
};

/** The uses of each way to read the rows, each proposed the first column that is left for it. */
const READ_IN: Readonly<Record<BoilOffLayout, readonly BoilOffUse[]>> = {
  readings: ['base', 'uncounted', 'removed', 'added', 'quantity', 'duration', 'limit'],
  passages: ['base', 'uncounted', 'before', 'after', 'removed', 'added', 'duration', 'limit'],
};

const START = /\bcosp\b|after.{0,15}(load|disch)|depart|\bleft\b|sail|\bstart|began|\bbegin|\bfrom\b/;
const END = /\beosp\b|before.{0,15}(load|disch)|arriv|\bend|finish|reach|\bto\b/;
/** Times that a report names besides its own. */
const NOT_YET = /\bet[abcd]\b|estimat|expect|next|plan/;

/** A column's name and its header, in lower case. */
const namesOf = (c: ColumnSchema): string[] => [c.name, c.sourceHeader.join(' ')].map((n) => n.toLowerCase());
const says = (c: ColumnSchema, word: RegExp) => namesOf(c).some((n) => word.test(n));

/** The columns that can be read for a use: numbers in a unit of its quantity, volumes or masses alike with the first. */
export function columnsFor(use: BoilOffUse, schema: TableSchema, unit: BoilOffUnit | null): ColumnSchema[] {
  const amounts: QuantityKind[] = unit === null ? ['volume', 'mass'] : unit === 'm3' ? ['volume'] : ['mass'];
  const rates: QuantityKind[] =
    unit === null ? ['volume_rate', 'mass_rate'] : unit === 'm3' ? ['volume_rate'] : ['mass_rate'];
  const kinds: Readonly<Record<BoilOffUse, readonly QuantityKind[]>> = {
    quantity: ['volume', 'mass'],
    before: ['volume', 'mass'],
    after: amounts,
    added: amounts,
    removed: amounts,
    base: amounts,
    limit: ['fraction_rate', ...rates],
    duration: ['time'],
    uncounted: ['time'],
  };
  return schema.columns.filter(
    (c) =>
      (c.type.value === 'number' || c.type.value === 'integer') &&
      c.quantity !== null &&
      kinds[use].includes(c.quantity),
  );
}

/** Whether a column's times are instants: with those a day on which clocks are moved has its true length. */
const isInstant = (c: ColumnSchema) =>
  c.type.value === 'datetime' && ['utc', 'offset'].includes(c.timezone?.value ?? '');

/** The column proposed for each use, by its name or else its header; none is proposed for two uses. */
export function proposedColumns(schema: TableSchema, layout: BoilOffLayout): BoilOffForm['columns'] {
  const out: Partial<Record<BoilOffUse | BoilOffTime, ColumnId>> = {};
  const taken = new Set<ColumnId>();
  const propose = (use: BoilOffUse | BoilOffTime, c: ColumnSchema | undefined) => {
    if (c === undefined) return;
    out[use] = c.id;
    taken.add(c.id);
  };
  for (const use of READ_IN[layout]) {
    const { says: words, not } = NAMED[use];
    const unit = unitOf(layout, out, schema);
    const free = columnsFor(use, schema, unit).filter((c) => !taken.has(c.id) && (not === undefined || !says(c, not)));
    propose(
      use,
      words.map((word) => free.find((c) => says(c, word))).find((c) => c !== undefined),
    );
  }
  const times = timeColumns(schema).filter((c) => !says(c, NOT_YET));
  const byZone = [...times.filter(isInstant), ...times.filter((c) => !isInstant(c))];
  if (layout === 'readings') {
    propose('time', byZone.find((c) => isInstant(c) || c.role.value === 'time') ?? byZone[0]);
  } else {
    propose(
      'start',
      byZone.find((c) => says(c, START)),
    );
    propose(
      'end',
      byZone.find((c) => !taken.has(c.id) && says(c, END)),
    );
  }
  return out;
}

/** Words that name what readings belong to, and those a header may add to them. */
const SERIES = new Set(
  'voyage voyages voy leg passage cargo tank vessel ship carrier hull imo condition laden ballast'.split(' '),
);
const SERIES_TOO = new Set('no nr num number name id code ref type or and s'.split(' '));

/** The columns that can tell series apart: those of texts, whole numbers and dates without a unit. */
export function seriesColumns(schema: TableSchema): ColumnSchema[] {
  return schema.columns.filter(
    (c) => c.unit.value === null && ['string', 'integer', 'boolean', 'date'].includes(c.type.value),
  );
}

/** Whether a header names nothing but what readings belong to, such as Voyage no. or Laden/ballast. */
function namesSeries(c: ColumnSchema): boolean {
  if (c.type.value === 'date') return false;
  return namesOf(c).some((n) => {
    const words = n.split(/[^a-z0-9]+/).filter((w) => w !== '');
    return words.some((w) => SERIES.has(w)) && words.every((w) => SERIES.has(w) || SERIES_TOO.has(w));
  });
}

/** Where the form starts. */
export function initialBoilOff(schema: TableSchema): BoilOffForm {
  const passages = proposedColumns(schema, 'passages');
  const timed = (passages.start !== undefined && passages.end !== undefined) || passages.duration !== undefined;
  const layout: BoilOffLayout =
    passages.before !== undefined && passages.after !== undefined && timed ? 'passages' : 'readings';
  const proposed = withLayout(schema, layout);
  return {
    ...proposed,
    by: seriesColumns(schema)
      .filter(namesSeries)
      .map((c) => c.id),
    base: '',
    limit: proposed.columns.limit === undefined ? 'none' : 'column',
    typed: { base: '', share: '', amount: '' },
    outputs: FIRST_OUTPUTS,
    names: {},
  };
}

/** What a way to read the rows proposes: its columns, and how the time is counted. */
export function withLayout(
  schema: TableSchema,
  layout: BoilOffLayout,
): Pick<BoilOffForm, 'layout' | 'clock' | 'columns'> {
  const columns = proposedColumns(schema, layout);
  const at = schema.columns.find((c) => c.id === columns.time);
  // A ship's clocks are moved as it sails, so where times name no zone, the hours a report states count.
  const counted =
    layout === 'readings'
      ? at !== undefined && isInstant(at)
      : columns.start !== undefined && columns.end !== undefined;
  return {
    layout,
    clock: counted || columns.duration === undefined ? 'times' : 'stated',
    columns,
  };
}

/** The unit of the amounts, from the column of the first quantity; null until it is chosen. */
function unitOf(layout: BoilOffLayout, columns: BoilOffForm['columns'], schema: TableSchema): BoilOffUnit | null {
  const first = layout === 'readings' ? columns.quantity : columns.before;
  const quantity = schema.columns.find((c) => c.id === first)?.quantity ?? null;
  return quantity === null ? null : quantity === 'mass' ? 't' : 'm3';
}

/** The unit the step gives its amounts in: m³, or t where the quantities are masses. */
export function unitFor(f: BoilOffForm, schema: TableSchema): BoilOffUnit {
  return unitOf(f.layout, f.columns, schema) ?? 'm3';
}

/** The column chosen for a use; none where it cannot be read for it, as a volume beside masses. */
export function chosenFor(f: BoilOffForm, use: BoilOffUse, schema: TableSchema): ColumnId | undefined {
  const id = f.columns[use];
  return columnsFor(use, schema, unitOf(f.layout, f.columns, schema)).some((c) => c.id === id) ? id : undefined;
}

/** The settings the form stands for, with '' in place of a column still to choose. */
function settingsOf(f: BoilOffForm, schema: TableSchema): Omit<BoilOffStep, 'kind' | 'columns'> {
  const id = (use: BoilOffUse): ColumnId => chosenFor(f, use, schema) ?? '';
  const at = (use: BoilOffTime): ColumnId => f.columns[use] ?? '';
  const stated = f.clock === 'stated';
  const [added, removed, uncounted] = [id('added'), id('removed'), id('uncounted')];
  const limit: BoilOffLimit =
    f.limit === 'column'
      ? { column: id('limit') }
      : f.limit === 'share'
        ? { share: typedNumber(f.typed.share) }
        : { amount: typedNumber(f.typed.amount) };
  return {
    readings:
      f.layout === 'readings'
        ? { quantity: id('quantity'), time: at('time'), by: f.by.filter((c) => c !== f.columns.time) }
        : { before: id('before'), after: id('after'), ...(stated ? {} : { start: at('start'), end: at('end') }) },
    ...(stated ? { duration: id('duration') } : {}),
    ...(added === '' ? {} : { added }),
    ...(removed === '' ? {} : { removed }),
    ...(f.base === 'column' ? { base: { column: id('base') } } : {}),
    ...(f.base === 'typed' ? { base: { value: typedNumber(f.typed.base) } } : {}),
    ...(f.base === 'first' ? { base: { reading: 'first' as const } } : {}),
    ...(f.limit === 'none' ? {} : { guarantee: { limit, ...(uncounted === '' ? {} : { uncounted }) } }),
  };
}

/** The values that the form's choices leave to calculate, in the order the form lists them. */
export function calculable(f: BoilOffForm, schema: TableSchema): BoilOffOutput[] {
  const settings: BoilOffSettings = settingsOf(f, schema);
  return BOIL_OFF_OUTPUTS.filter((o) => boilOffCalculates(o, settings));
}

/** The names the new columns start with. They go into the data, so they are in English in every language. */
const COLUMN_NAMES: Readonly<Record<BoilOffOutput, string>> = {
  boil_off: 'Boil-off',
  days: 'Days',
  per_day: 'Boil-off per day',
  rate: 'Boil-off rate',
  guaranteed: 'Guaranteed boil-off',
  excess: 'Excess boil-off',
  total_boil_off: 'Total boil-off',
  total_days: 'Total days',
  mean_per_day: 'Mean boil-off per day',
  mean_rate: 'Mean boil-off rate',
  total_guaranteed: 'Total guaranteed boil-off',
  total_excess: 'Total excess boil-off',
  last_reading: 'Last reading',
};

/** The name a value's column starts with; beside a column of that name, such as a ship's own rate, it says it is calculated. */
export function boilOffColumnName(output: BoilOffOutput, schema: TableSchema): string {
  const name = COLUMN_NAMES[output];
  if (!schema.columns.some((c) => c.name === name)) return name;
  return `Calculated ${name.charAt(0).toLowerCase()}${name.slice(1)}`;
}

/** The name of a value's column: as typed, or the one it starts with. */
export function boilOffNameOf(f: BoilOffForm, output: BoilOffOutput, schema: TableSchema): string {
  return f.names[output] ?? boilOffColumnName(output, schema);
}

/** The first thing still to choose, in the order of the form; null when nothing is. */
function boilOffLacks(f: BoilOffForm, schema: TableSchema): string | null {
  const lacks = (...uses: BoilOffUse[]) => uses.some((u) => chosenFor(f, u, schema) === undefined);
  const stated = f.clock === 'stated';
  if (f.layout === 'readings') {
    if (lacks('quantity')) return t('Choose the column of the quantity in the tanks.');
    if (f.columns.time === undefined) return t('Choose the column of the time of each reading.');
  } else {
    if (lacks('before', 'after')) return t('Choose the columns of the quantities before and after the passage.');
    if (!stated && (f.columns.start === undefined || f.columns.end === undefined)) {
      return t('Choose the columns of the start and the end of the passage.');
    }
  }
  if (stated && lacks('duration')) return t('Choose the column that states how long it took.');
  if (f.base === '') return t('Choose what the boil-off rate is a share of, as the contract says.');
  if (f.base === 'column' && lacks('base')) return t('Choose the column of the amount that the rate is a share of.');
  if (f.base === 'typed' && f.typed.base.trim() === '') return t('Type the amount that the rate is a share of.');
  if (f.limit === 'column' && lacks('limit')) return t('Choose the column of the guaranteed boil-off.');
  if ((f.limit === 'share' || f.limit === 'amount') && f.typed[f.limit].trim() === '') {
    return t('Type the guaranteed boil-off per day.');
  }
  return null;
}

/** The step the form records, or what to choose first; the engine has the last word on the rest. */
export function boilOffStep(f: BoilOffForm, schema: TableSchema): FormResult {
  const message = boilOffLacks(f, schema);
  if (message !== null) return { ok: false, message };
  const outputs = calculable(f, schema).filter((o) => f.outputs.includes(o));
  if (outputs.length === 0) return { ok: false, message: t('Choose at least one value.') };
  return {
    ok: true,
    step: {
      kind: 'boil_off',
      ...settingsOf(f, schema),
      columns: outputs.map((output) => ({ output, name: boilOffNameOf(f, output, schema) })),
    },
  };
}

/** A calculated number as a note writes it, to so many digits: what comes after them is not known. */
const digits = (x: number, n: number): number => Number(x.toPrecision(n));
/** An amount, a time in days and a rate, each to the digits that mean something. */
const amount = (x: number) => digits(x, 7);
const days = (x: number) => digits(x, 5);
const rate = (x: number) => digits(x, 3);

/** The unit of the amounts, as a text writes it. */
export const unitText = (unit: BoilOffUnit): string => (unit === 'm3' ? 'm³' : 't');

/** Why rows lack a value, with the first of them. */
function gapNote({ reason, rows: count, first }: BoilOffGap, passages: boolean): string {
  const of = { count, row: first.row + 1, column: first.column ?? '' };
  switch (reason) {
    case 'missing':
      return t(
        '{count, plural, one {# row lacks} other {# rows lack}} a value because a cell is empty or cannot be read: the first is in row {row}, {column}.',
        of,
      );
    case 'impossible':
      return t(
        '{count, plural, one {# row lacks} other {# rows lack}} a value because a cell holds one that cannot be: the first is {value} in row {row}, {column}.',
        { ...of, value: first.value ?? 0 },
      );
    case 'backwards':
      return t(
        '{count, plural, one {# passage ends before it starts} other {# passages end before they start}}: the first is in row {row}.',
        of,
      );
    case 'uncounted':
      return t(
        'In {count, plural, one {# row} other {# rows}} the time that does not count is longer than the time there was: up to row {row} it is {value, plural, one {# day} other {# days}}, in {column}.',
        { ...of, value: days(first.value ?? 0) },
      );
    case 'no_time':
      return passages
        ? t(
            '{count, plural, one {# passage took no time, so it has} other {# passages took no time, so they have}} no boil-off per day: the first is in row {row}.',
            of,
          )
        : t(
            'No time passed before {count, plural, one {# reading, so it has} other {# readings, so they have}} no boil-off per day: the first is in row {row}. Exclude a report that was sent twice, as what it states would count twice.',
            of,
          );
  }
}

/** What the boil-off comes to, per day and against what was guaranteed. */
function resultNotes(s: BoilOffSummary, unit: string): string[] {
  const notes: string[] = [];
  const total = s.total?.boilOff ?? null;
  if (total !== null && s.total?.days != null) {
    const of = { boilOff: amount(Math.abs(total)), unit, days: days(s.total.days) };
    notes.push(
      total < 0
        ? t(
            'In all, the tanks gained {boilOff} {unit} in {days, plural, one {# day} other {# days}} that nothing put in explains.',
            of,
          )
        : t('In all, {boilOff} {unit} boiled off in {days, plural, one {# day} other {# days}}.', of),
    );
  }
  if (s.highest !== null) {
    const of = { perDay: amount(s.highest.perDay), unit, row: s.highest.row + 1 };
    notes.push(
      s.highest.rate === null
        ? t('The highest boil-off per day is {perDay} {unit}, in row {row}.', of)
        : t('The highest boil-off per day is {perDay} {unit}, a rate of {rate} % per day, in row {row}.', {
            ...of,
            rate: rate(s.highest.rate),
          }),
    );
  }
  const g = s.guarantee;
  if (g === null || g.rows === 0) return notes;
  notes.push(
    t(
      'Of {rows, plural, one {# row} other {# rows}} compared with the guaranteed boil-off, {above, plural, =0 {none is} one {# is} other {# are}} above it.',
      { rows: g.rows, above: g.above },
    ),
  );
  // Where the tanks gained LNG that nothing explains, no saving on the guarantee is one.
  if (g.guaranteed !== null && g.excess !== null && !(total !== null && total < 0)) {
    const of = { guaranteed: amount(g.guaranteed), excess: amount(Math.abs(g.excess)), unit };
    if (of.excess < 1e-6) {
      notes.push(t('In all, the boil-off is what was guaranteed: {guaranteed} {unit}.', of));
    } else if (g.excess > 0) {
      notes.push(t('In all, {guaranteed} {unit} were guaranteed, and the net excess is {excess} {unit}.', of));
    } else {
      notes.push(t('In all, {guaranteed} {unit} were guaranteed, and the net saving is {excess} {unit}.', of));
    }
  }
  if (g.most !== null) {
    const of = { excess: amount(g.most.excess), unit, row: g.most.row + 1 };
    notes.push(t('The largest excess is {excess} {unit}, in row {row}.', of));
  }
  return notes;
}

/** Up to this many days apart, a stated time differs from the time between the readings as ships' clocks are moved. */
const CLOCKS_MOVED = 0.1;

/** What looks like a slip in the readings, which the totals carry on. */
function slipNotes(s: BoilOffSummary, unit: string): string[] {
  const notes: string[] = [];
  if (s.noTotals > 0) {
    notes.push(
      t(
        '{count, plural, one {# reading has no totals, as something before it} other {# readings have no totals, as something before them}} is not known.',
        { count: s.noTotals },
      ),
    );
  }
  if (s.rises !== null) {
    notes.push(
      t(
        'In {count, plural, one {# row} other {# rows}} there is more LNG than what was put in explains: the first is row {row}, by {boilOff} {unit}. Look for a slip in a reading, or for LNG put in that no column states.',
        { count: s.rises.rows, row: s.rises.first.row + 1, boilOff: amount(-s.rises.first.boilOff), unit },
      ),
    );
  }
  if (s.statedTime !== null && Math.abs(s.statedTime.stated - s.statedTime.between) > CLOCKS_MOVED) {
    const { row, stated, between } = s.statedTime;
    const of = { row: row + 1, stated: days(stated), between: days(between) };
    notes.push(
      stated < between
        ? t(
            'In row {row} the stated time is {stated, plural, one {# day} other {# days}}, and the time between the readings {between, plural, one {# day} other {# days}}: a report between the two may be missing.',
            of,
          )
        : t(
            'In row {row} the stated time is {stated, plural, one {# day} other {# days}}, and the time between the readings only {between, plural, one {# day} other {# days}}: the report may have been sent twice, or one of the two is wrong.',
            of,
          ),
    );
  }
  return notes;
}

/** What to know of how the time was counted. */
function clockNotes(s: BoilOffSummary): string[] {
  if (s.clock === 'local') {
    return [
      t(
        'The times name no time zone, so a day on which the clocks were moved counts as 24 hours. Times in UTC, or a column that states the time it took, count it right.',
      ),
    ];
  }
  if (s.clock === 'dates') return [t('Dates name no hour, so whole days are counted.')];
  const apart = s.statedTime === null ? 0 : Math.abs(s.statedTime.stated - s.statedTime.between);
  if (s.statedTime === null || apart > CLOCKS_MOVED) return [];
  return [
    t(
      'The stated time and the time between the readings differ by at most {hours, plural, one {# hour} other {# hours}}, in row {row}, as when a ship’s clocks are moved.',
      { row: s.statedTime.row + 1, hours: rate(apart * 24) },
    ),
  ];
}

/** What a step makes of the rows it reads: which have values, what to put right, what they come to and how time was counted. */
export function boilOffNotes(s: BoilOffSummary): string[] {
  const unit = unitText(s.unit);
  const of = { calculated: s.calculated, rows: s.rows };
  return [
    s.series === null
      ? t('Values for {calculated} of {rows, plural, one {# passage} other {# passages}}.', of)
      : t(
          'Values for {calculated} of {rows, plural, one {# row} other {# rows}}. The first reading of {series, plural, one {the series} other {each of the # series}} has none, as there is no reading before it.',
          { ...of, series: s.series },
        ),
    ...s.gaps.map((g) => gapNote(g, s.series === null)),
    ...slipNotes(s, unit),
    ...resultNotes(s, unit),
    ...clockNotes(s),
  ];
}
