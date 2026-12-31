/**
 * Readings of LNG tanks and boil-off steps (SAD decision D-56) that the conformance and the parity
 * suites both run: the noon reports of a laden and a ballast voyage with the slips such reports have,
 * passages with a guarantee and time off hire, a storage tank by mass, every step an engine refuses
 * with its message, and generated readings with a step for each.
 */
import { BOIL_OFF_OUTPUTS, boilOffCalculates, type RowId, type StepInput, type TableSchema } from '@tw/model';
import { idOf } from './gas-cases';
import type { Draws } from './report-cases';

export type BoilOffStep = Extract<StepInput, { kind: 'boil_off' }>;

/**
 * Noon reports of the laden voyage 12L and the ballast voyage 12B of a ship of 138,249.5 m³, as the
 * charter party of the Golar Winter guarantees them: 0.15 % of the capacity per day laden, and 0.125 %
 * in ballast. The ship's clocks went forward an hour on 2 March; the report of 4 March never came; part
 * of the cargo was discharged at a first port on the 6th; and the tanks were not read on the 7th. Of
 * the ballast voyage the report of the 14th has the digits of 2,790 swapped, 500 m³ was taken in on
 * the 15th, and the last discharge is below zero.
 */
export const NOON_REPORTS = [
  'Voyage,Reported,On board (m3),Loaded (m3),Discharged (m3),Since last (h),Off-hire (h),Capacity (m3),Guaranteed (%/d)',
  '12L,2026-03-01T12:00:00Z,136000,,,,,138249.5,0.15',
  '12L,2026-03-02T11:00:00Z,135800,,,23,,138249.5,0.15',
  '12L,2026-03-03T11:00:00Z,135590,,,24,6,138249.5,0.15',
  '12B,2026-03-13T12:00:00Z,2950,,,24,,138249.5,0.125',
  '12L,2026-03-05T11:00:00Z,135170,,,24,,138249.5,0.15',
  '12L,2026-03-06T17:00:00Z,65200,,69700,30,,138249.5,0.15',
  '12L,2026-03-08T17:00:00Z,64790,,,24,,138249.5,0.15',
  '12L,2026-03-07T17:00:00Z,n/a,,,24,,138249.5,0.15',
  '12B,2026-03-12T12:00:00Z,3100,,,,,138249.5,0.125',
  '12B,2026-03-14T12:00:00Z,2970,,,24,,138249.5,0.125',
  '12B,2026-03-15T12:00:00Z,3130,500,,24,,138249.5,0.125',
  '12B,2026-03-16T12:00:00Z,2970,,-160,24,,138249.5,0.125',
  '12B,,2800,,,24,,138249.5,0.125',
];

/** Every value of NOON_REPORTS, the time taken from the reports and the guarantee a share of the capacity. */
export function noonReportStep(schema: TableSchema): BoilOffStep {
  const id = (name: string) => idOf(schema, name);
  return {
    kind: 'boil_off',
    readings: { quantity: id('On board'), time: id('Reported'), by: [id('Voyage')] },
    added: id('Loaded'),
    removed: id('Discharged'),
    base: { column: id('Capacity') },
    guarantee: { limit: { column: id('Guaranteed') }, uncounted: id('Off-hire') },
    columns: [
      { output: 'boil_off', name: 'Boil-off' },
      { output: 'days', name: 'Days' },
      { output: 'per_day', name: 'Per day' },
      { output: 'rate', name: 'Rate' },
      { output: 'guaranteed', name: 'Allowed' },
      { output: 'excess', name: 'Excess' },
      { output: 'total_boil_off', name: 'Total' },
      { output: 'total_days', name: 'Total days' },
      { output: 'mean_per_day', name: 'Mean per day' },
      { output: 'mean_rate', name: 'Mean rate' },
      { output: 'total_guaranteed', name: 'Total allowed' },
      { output: 'total_excess', name: 'Total excess' },
      { output: 'last_reading', name: 'Last' },
    ],
  };
}

/** The same with the hours each report states, a rate of what was on board first, and 200 m³ a day guaranteed. */
export function statedHoursStep(schema: TableSchema): BoilOffStep {
  const id = (name: string) => idOf(schema, name);
  return {
    kind: 'boil_off',
    readings: { quantity: id('On board'), time: id('Reported'), by: [id('Voyage')] },
    duration: id('Since last'),
    added: id('Loaded'),
    removed: id('Discharged'),
    base: { reading: 'first' },
    guarantee: { limit: { amount: 200 }, uncounted: id('Off-hire') },
    columns: [
      { output: 'days', name: 'Stated days' },
      { output: 'rate', name: 'Share of the first' },
      { output: 'total_excess', name: 'Over 200 m3 a day' },
    ],
  };
}

/** The log of csv_lng_noon_reports.csv by UTC, or by the hours its reports state, against its charter party. */
export function noonLogStep(schema: TableSchema, clock: 'utc' | 'stated'): BoilOffStep {
  const id = (name: string) => idOf(schema, name);
  return {
    kind: 'boil_off',
    readings: { quantity: id('LNG on board'), time: id('UTC'), by: [id('Voyage'), id('Leg')] },
    ...(clock === 'stated' ? { duration: id('Since last report') } : {}),
    removed: id('LNG discharged'),
    base: { value: 174_000 },
    guarantee: { limit: { column: id('Guaranteed') }, uncounted: id('Off-hire') },
    columns: [
      { output: 'days', name: `Days (${clock})` },
      { output: 'rate', name: `Rate (${clock})` },
      { output: 'total_boil_off', name: `Total (${clock})` },
      { output: 'total_days', name: `Total days (${clock})` },
      { output: 'mean_rate', name: `Mean rate (${clock})` },
      { output: 'total_excess', name: `Total excess (${clock})` },
      { output: 'last_reading', name: `Last (${clock})` },
    ],
  };
}

/**
 * Passages of ten days with 2,500 m³ gone, of which the off-hire is none, two days and all of it, and
 * passages that lack a value: what was loaded, a time in order, a passage as long as its off-hire, and
 * one of any length.
 */
export const PASSAGES = [
  'Passage,Before (m3),After (m3),Left,Arrived,Off-hire (h),Loaded (m3),Allowed (m3/d)',
  'On hire,140000,137500,2026-03-01T06:00:00Z,2026-03-11T06:00:00Z,,140000,200',
  'Two days off hire,140000,137500,2026-03-01T06:00:00Z,2026-03-11T06:00:00Z,48,140000,200',
  'Off hire all the way,140000,137500,2026-03-01T06:00:00Z,2026-03-11T06:00:00Z,240,140000,200',
  'In ballast,3000,1800,2026-03-13T00:00:00Z,2026-03-21T00:00:00Z,0,,170',
  'Arrived before it left,140000,137500,2026-03-11T06:00:00Z,2026-03-01T06:00:00Z,,140000,200',
  'Off hire too long,140000,137500,2026-03-01T06:00:00Z,2026-03-11T06:00:00Z,250,140000,200',
  'One time twice,140000,137500,2026-03-01T06:00:00Z,2026-03-01T06:00:00Z,,140000,200',
];

export function passageStep(schema: TableSchema): BoilOffStep {
  const id = (name: string) => idOf(schema, name);
  return {
    kind: 'boil_off',
    readings: { before: id('Before'), after: id('After'), start: id('Left'), end: id('Arrived') },
    base: { column: id('Loaded') },
    guarantee: { limit: { column: id('Allowed') }, uncounted: id('Off-hire') },
    columns: [
      { output: 'boil_off', name: 'Boil-off' },
      { output: 'days', name: 'Days' },
      { output: 'per_day', name: 'Per day' },
      { output: 'rate', name: 'Rate' },
      { output: 'guaranteed', name: 'Guaranteed' },
      { output: 'excess', name: 'Excess' },
    ],
  };
}

/**
 * What a storage tank of 72,000 t holds by date, two readings of one day among them, with what a carrier
 * brought and a pump took out. It loses about 0.05 % of its capacity a day.
 */
export const TANK_BY_MASS = [
  'Day,Tank (t),Brought (t),Pumped out (kg)',
  '2026-03-01,60000,,',
  '2026-03-02,59965,,',
  '2026-03-04,62394,3000,500000',
  '2026-03-04,62390,,',
  '2026-03-05,62354,,1500',
];

export function tankStep(schema: TableSchema): BoilOffStep {
  const id = (name: string) => idOf(schema, name);
  return {
    kind: 'boil_off',
    readings: { quantity: id('Tank'), time: id('Day'), by: [] },
    added: id('Brought'),
    removed: id('Pumped out'),
    base: { value: 72_000 },
    guarantee: { limit: { share: 0.05 } },
    columns: [
      { output: 'boil_off', name: 'Lost' },
      { output: 'per_day', name: 'Lost per day' },
      { output: 'excess', name: 'Above 0.05 %' },
      { output: 'mean_rate', name: 'Mean rate' },
      { output: 'total_excess', name: 'Total above' },
    ],
  };
}

/** Columns of every kind a boil-off step must refuse or read with care, in two readings a day apart. */
export const BOIL_OFF_ODDITIES = [
  'Voyage,Report,Reported,Day,Ship time,On board (m3),Later (m3),Weighed (t),Gas (Sm3),Level,Opening (m3),Closing (m3),Below (m3),Empty (m3),Since (h),Nought (h),Long (h),Minus (h),Rate (%/d),Mass rate (t/d),Left,Arrived',
  '12L,1,2026-03-01T12:00:00Z,2026-03-01,2026-03-01 12:00,1000,990,450,5,1.5,1000,,-10,0,24,0,31,-1,0.1,2,2026-03-04T12:00:00Z,2026-03-02T12:00:00Z',
  '12L,2,2026-03-02T12:00:00Z,2026-03-02,2026-03-02 12:00,990,980,445,5,1.5,,980,-9,0,24,0,31,-1,0.1,2,2026-03-04T12:00:00Z,2026-03-02T12:00:00Z',
];

export interface RefusedBoilOffStep {
  what: string;
  step: Record<string, unknown>;
  code: string;
  message: string;
  fix: string;
}

/** Steps on BOIL_OFF_ODDITIES that an engine refuses, and how. */
export function refusedBoilOffSteps(schema: TableSchema): RefusedBoilOffStep[] {
  const id = (name: string) => idOf(schema, name);
  const readings = { quantity: id('On board'), time: id('Reported'), by: [id('Voyage')] };
  const passage = { before: id('On board'), after: id('Later') };
  const base = { kind: 'boil_off', readings, columns: [{ output: 'per_day', name: 'Per day' }] };
  const refused = (
    what: string,
    change: Record<string, unknown>,
    message: string,
    fix: string,
    code = 'INVALID_INPUT',
  ): RefusedBoilOffStep => ({ what, step: { ...base, ...change }, code, message, fix });
  const named = (...columns: [string, string][]) => ({ columns: columns.map(([output, name]) => ({ output, name })) });

  const READINGS = [
    'The step does not say which columns hold the readings.',
    'Choose the columns of the quantity in the tanks and its time, or those of the quantities before and after each passage.',
  ] as const;
  const SERIES = [
    'The series columns are not a list of column IDs.',
    'Give the columns that tell series apart, or none.',
  ] as const;
  const HOW_LONG = [
    'The step does not say how long each passage took.',
    'Choose the columns of its start and its end, or the one that states the time it took.',
  ] as const;
  const BASE = [
    'The step does not say what the boil-off rate is a share of.',
    'Give an amount, its column or the first reading, or leave it out.',
  ] as const;
  const GUARANTEE = [
    'The step does not say what boil-off is guaranteed.',
    'Give a share per day, an amount per day or a column of either.',
  ] as const;
  const OF_NOTHING = [
    'The guaranteed boil-off is a share per day, and the step does not say of what.',
    'Say what the boil-off rate is a share of.',
  ] as const;
  const COLUMNS = [
    'The new columns are not a list of values and names.',
    'Choose the values to calculate, and name the column of each.',
  ] as const;
  const LEAVE_OUT = 'Choose a column, or leave it out.';
  const ANOTHER = 'Choose another column for one of them.';
  const NUMBER_FIX = 'Choose a number column, or change the column type first.';
  const TIME_FIX = 'Choose a date or date-time column, or change the column type first.';
  const AMOUNT_FIX = 'Type the capacity of the tanks, or the amount that the contract names.';
  const LIMIT_FIX = 'Type the share or the amount per day that the contract names.';
  const NONE = 'No row has all the values the step calculates: ';
  const IMPOSSIBLE_FIX = 'Check that each value is read from the column that holds it, and the unit of each column.';
  const ZONES = [
    'The times in Reported are instants and those in Ship time name no time zone, so the time between them cannot be counted.',
    'Read the times in Ship time as local times first, or choose the column that states the time each passage took.',
  ] as const;
  return [
    refused('no readings', { readings: null }, ...READINGS),
    refused('a quantity without its time', { readings: { quantity: id('On board') } }, ...READINGS),
    refused('readings given in two ways', { readings: { ...readings, ...passage } }, ...READINGS),
    refused('no list of series', { readings: { quantity: id('On board'), time: id('Reported') } }, ...SERIES),
    refused('a series that is no column', { readings: { ...readings, by: [7] } }, ...SERIES),
    refused(
      'a time that is no column',
      { duration: 24 },
      'The step does not say which column holds the time it took.',
      LEAVE_OUT,
    ),
    refused(
      'an amount put in that is no column',
      { added: 0 },
      'The step does not say which column holds what was put in.',
      LEAVE_OUT,
    ),
    refused(
      'nothing taken out',
      { removed: null },
      'The step does not say which column holds what was taken out.',
      LEAVE_OUT,
    ),
    refused(
      'the time of a passage given in two ways',
      { readings: { ...passage, start: id('Reported'), end: id('Left') }, duration: id('Since') },
      'The step takes the time of each passage both from a column that states it and from its start and end.',
      'Leave one of the two out.',
    ),
    refused('a passage of no time', { readings: passage }, ...HOW_LONG),
    refused('a passage without an end', { readings: { ...passage, start: id('Reported') } }, ...HOW_LONG),
    refused('a rate of nothing', { base: {} }, ...BASE),
    refused('a rate of two things', { base: { value: 1000, reading: 'first' } }, ...BASE),
    refused('a rate of the last reading', { base: { reading: 'last' } }, ...BASE),
    refused(
      'a rate of an amount of zero',
      { base: { value: 0 } },
      'The amount the rate is a share of is given as 0, which is not a number above zero.',
      AMOUNT_FIX,
    ),
    refused(
      'a rate of an amount in words',
      { base: { value: 'full' } },
      'The amount the rate is a share of is given as "full", which is not a number above zero.',
      AMOUNT_FIX,
    ),
    refused('a guarantee of nothing', { guarantee: {} }, ...GUARANTEE),
    refused('a guarantee of two things', { guarantee: { limit: { share: 0.1, amount: 200 } } }, ...GUARANTEE),
    refused(
      'a time not counted that is no column',
      { guarantee: { limit: { amount: 200 }, uncounted: 6 } },
      'The step does not say which column holds the time that does not count.',
      LEAVE_OUT,
    ),
    refused(
      'a guarantee below zero',
      { guarantee: { limit: { amount: -200 } } },
      'The guaranteed boil-off is given as -200, which is not a number of zero or more.',
      LIMIT_FIX,
    ),
    refused('a guaranteed share of nothing', { guarantee: { limit: { share: 0.15 } } }, ...OF_NOTHING),
    refused(
      'a column of guaranteed shares of nothing',
      { guarantee: { limit: { column: id('Rate') } } },
      ...OF_NOTHING,
    ),
    refused(
      'an unknown column',
      { added: 'c99' },
      'There is no column c99 at this step.',
      'Choose a listed column.',
      'NOT_FOUND',
    ),
    refused(
      'a quantity that is text',
      { readings: { ...readings, quantity: id('Voyage') } },
      'Voyage holds string values, and the quantity in the tanks is a number.',
      NUMBER_FIX,
    ),
    refused(
      'a quantity without a unit',
      { readings: { ...readings, quantity: id('Level') } },
      'Level has no unit, and the quantity in the tanks needs one.',
      'Set the column unit first, such as m3.',
    ),
    refused(
      'a volume of gas',
      { readings: { ...readings, quantity: id('Gas') } },
      'Gas is in Sm3, which is neither a unit of volume nor one of mass.',
      'Choose a column of volumes, such as in m3, or of masses, such as in t, or correct its unit first.',
    ),
    refused(
      'a mass taken from a volume',
      { removed: id('Weighed') },
      'Weighed is in t, which is not a unit of volume.',
      'Choose a column in m3, L, bbl, ft3, or correct its unit first.',
    ),
    refused(
      'a volume put to a mass',
      { readings: { ...readings, quantity: id('Weighed') }, added: id('Later') },
      'Later is in m3, which is not a unit of mass.',
      'Choose a column in kg, t, lb, or correct its unit first.',
    ),
    refused(
      'a time that is text',
      { readings: { ...readings, time: id('Voyage') } },
      'Voyage holds string values, and the time of the reading is a date or a date and time.',
      TIME_FIX,
    ),
    refused(
      'a start that is a number',
      { readings: { ...passage, start: id('Since'), end: id('Reported') } },
      'Since holds integer values, and the start of the passage is a date or a date and time.',
      TIME_FIX,
    ),
    refused(
      'a stated time in cubic metres',
      { duration: id('Later') },
      'Later is in m3, which is not a unit of time.',
      'Choose a column in s, min, h, d, or correct its unit first.',
    ),
    refused(
      'one column twice',
      { readings: { ...passage, after: id('On board') }, duration: id('Since') },
      'On board is chosen for the quantity before and for the quantity after.',
      ANOTHER,
    ),
    refused(
      'one time for both',
      { duration: id('Since'), guarantee: { limit: { amount: 200 }, uncounted: id('Since') } },
      'Since is chosen for the time it took and for the time that does not count.',
      ANOTHER,
    ),
    refused(
      'a series by the time of the reading',
      { readings: { ...readings, by: [id('Reported')] } },
      'Reported is chosen for the time of the reading and for telling series apart.',
      ANOTHER,
    ),
    refused(
      'a series by one column twice',
      { readings: { ...readings, by: [id('Voyage'), id('Voyage')] } },
      'Voyage is named twice as a series column.',
      'Name each series column once.',
    ),
    refused(
      'a guarantee by mass for a volume',
      { guarantee: { limit: { column: id('Mass rate') } } },
      'Mass rate is in t/d, which is neither a share per day nor a unit of volume flow rate.',
      'Choose a column in m3/s, m3/h, m3/d, bbl/d, %/d, or correct its unit first.',
    ),
    refused(
      'a passage from a time to a date',
      { readings: { ...passage, start: id('Reported'), end: id('Day') } },
      'Reported holds datetime values and Day holds date values, so the time between them cannot be counted.',
      'Choose two columns of dates, or two of dates and times.',
    ),
    refused(
      "a passage from an instant to a ship's time",
      { readings: { ...passage, start: id('Reported'), end: id('Ship time') } },
      ...ZONES,
    ),
    refused(
      "a passage from a ship's time to an instant",
      { readings: { ...passage, start: id('Ship time'), end: id('Reported') } },
      ...ZONES,
    ),
    refused('columns that are no list', { columns: { output: 'per_day', name: 'Per day' } }, ...COLUMNS),
    refused('a column without a name', { columns: [{ output: 'per_day' }] }, ...COLUMNS),
    refused('no value', { columns: [] }, 'The step calculates no value.', 'Choose at least one value.'),
    refused(
      'an unknown value',
      named(['emissions', 'CO2']),
      'A boil-off step does not calculate emissions.',
      'Choose a listed value.',
    ),
    refused(
      'a rate without what it is a share of',
      named(['per_day', 'Per day'], ['rate', 'Rate']),
      'With these settings the step does not calculate rate: it needs a setting that is not given.',
      'Leave it out, or give the settings it needs.',
    ),
    refused(
      'the total of a passage',
      { readings: passage, duration: id('Since'), ...named(['total_boil_off', 'Total']) },
      'With these settings the step does not calculate total_boil_off: it needs a setting that is not given.',
      'Leave it out, or give the settings it needs.',
    ),
    refused(
      'a blank name',
      named(['per_day', ' ']),
      'One of the new columns has no name.',
      'Type a name for each new column.',
    ),
    refused(
      "a column's name",
      named(['per_day', 'Later']),
      'There is already a column named Later.',
      'Choose another name.',
    ),
    refused(
      'one value twice',
      named(['days', 'D1'], ['days', 'D2']),
      'D1 and D2 would hold the same values.',
      'Calculate each of them in one column.',
    ),
    refused(
      'names that make one column ID',
      named(['days', 'Time (d)'], ['per_day', 'Time [d]']),
      'Time [d] would have the same column ID as Time (d).',
      'Choose another name.',
    ),
    refused(
      'a series for every reading',
      { readings: { ...readings, by: [id('Report')] } },
      'No reading has one before it to be compared with: every series has only one.',
      'Tell series apart only by columns whose values stay the same from one reading to the next, such as the voyage.',
    ),
    refused(
      'a gauging missing in every row',
      { readings: { before: id('Opening'), after: id('Closing') }, duration: id('Since') },
      `${NONE}row 1 has no value in Closing.`,
      'Check that each value is read from the column that holds it.',
    ),
    refused(
      'a quantity below zero',
      { readings: { ...readings, quantity: id('Below') } },
      `${NONE}row 1 has -10 in Below, which cannot be.`,
      IMPOSSIBLE_FIX,
    ),
    refused(
      'a stated time below zero',
      { duration: id('Minus') },
      `${NONE}row 2 has -1 in Minus, which cannot be.`,
      IMPOSSIBLE_FIX,
    ),
    refused(
      'a rate of tanks that were empty first',
      { readings: { ...readings, quantity: id('Empty') }, base: { reading: 'first' }, ...named(['rate', 'Share']) },
      `${NONE}row 1 has 0 in Empty, which cannot be.`,
      IMPOSSIBLE_FIX,
    ),
    refused(
      'a start and an end exchanged',
      { readings: { ...passage, start: id('Left'), end: id('Arrived') } },
      `${NONE}the passage in row 1 ends before it starts.`,
      'Check which column holds the start and which the end.',
    ),
    refused(
      'a passage that took no time',
      { readings: passage, duration: id('Nought') },
      `${NONE}the passage in row 1 took no time.`,
      'Check which column holds which time.',
    ),
    refused(
      'readings of one time',
      { readings: { ...readings, time: id('Left') } },
      `${NONE}no time passed between the reading in row 2 and the one before it.`,
      'Check which column holds which time.',
    ),
    refused(
      'more time not counted than there was',
      { guarantee: { limit: { amount: 5 }, uncounted: id('Long') } },
      `${NONE}up to row 2, 1.2917 days in Long do not count, which is longer than the time there was.`,
      'Check which column holds the time that does not count, and its unit.',
    ),
  ];
}

/** A unit in a header, and what turns a value in the unit the draws are made in, the first of its kind, into one in it. */
type DrawnUnit = readonly [name: string, of: (x: number) => number];
const DRAWN_UNITS = {
  volume: [
    ['m3', (x) => x],
    ['L', (x) => x * 1000],
    ['bbl', (x) => x / 0.158987294928],
    ['ft3', (x) => x / 0.028316846592],
  ],
  mass: [
    ['t', (x) => x],
    ['kg', (x) => x * 1000],
    ['lb', (x) => x / 0.00045359237],
  ],
  time: [
    ['h', (x) => x],
    ['d', (x) => x / 24],
    ['min', (x) => x * 60],
    ['s', (x) => x * 3600],
  ],
  volume_rate: [
    ['m3/d', (x) => x],
    ['m3/h', (x) => x / 24],
    ['bbl/d', (x) => x / 0.158987294928],
  ],
  mass_rate: [
    ['t/d', (x) => x],
    ['kg/h', (x) => (x * 1000) / 24],
    ['lb/h', (x) => x / 24 / 0.00045359237],
  ],
  share: [['%/d', (x) => x]],
} satisfies Record<string, readonly [DrawnUnit, ...DrawnUnit[]]>;

/** A generated log of readings or register of passages, and a step that reads it. */
export interface DrawnBoilOff {
  /** The CSV file. */
  text: string;
  /** Rows to exclude before the step is applied. */
  excluded: RowId[];
  /** The step, given the ID of each column by its name. */
  step(id: (name: string) => string): BoilOffStep;
}

const HOUR = 3_600_000;
const START = Date.UTC(2026, 2, 1);

/**
 * Up to 60 readings of up to four series that text, whole numbers and dates name together, or as many
 * passages, in volumes or masses of every unit, with times as dates, instants or clock times, stated
 * or not; any combination of what was put in and taken out, of a base and of a guarantee; rows out of
 * order, of one time and excluded, blanks, slips and extremes among them.
 */
export function drawnBoilOff(d: Draws): DrawnBoilOff {
  const header: string[] = [];
  const cells: ((row: number) => string)[] = [];
  const places = d.pick([0, 2, 6, 12]);
  /** A column of numbers whose values, in the first unit of the kind, are those of `value`; null is an empty cell. */
  const numbers = (name: string, kind: keyof typeof DRAWN_UNITS, value: (row: number) => number | null): void => {
    const [unit, of] = d.pick(DRAWN_UNITS[kind] as readonly [DrawnUnit, ...DrawnUnit[]]);
    header.push(`${name} (${unit})`);
    cells.push((row) => {
      const x = value(row);
      if (x === null || d.chance(0.015)) return '';
      if (d.chance(0.006)) return d.pick(['-0.01', '1e308', '-1e308', '0', '-0', '5e-324']);
      return of(x).toFixed(places);
    });
  };
  const text = (name: string, value: (row: number) => string): void => {
    header.push(name);
    cells.push(value);
  };
  const passages = d.chance(0.35);
  const mass = d.chance(0.4);
  const kind = mass ? 'mass' : 'volume';
  const dated = d.pick(['date', 'instant', 'instant', 'clock']);
  const written = (ms: number): string => {
    const iso = new Date(ms).toISOString();
    if (dated === 'date') return iso.slice(0, 10);
    return dated === 'instant' ? iso : iso.slice(0, 19).replace('T', ' ');
  };

  const count = 5 + d.below(56);
  const names = passages ? [] : (['voyage', 'tank', 'since'] as const).slice(0, d.below(4));
  const serieses = names.length === 0 ? 1 : 1 + d.below(4);
  const full = d.pick([3_000, 60_000, 140_000]);
  // Each series boils off at a rate of its own, and is read about once a day.
  const series = Array.from({ length: serieses }, (_, i) => ({
    voyage: d.pick(['12L', '12B', '13L']),
    tank: i % 3,
    since: written(START - d.below(3) * 24 * HOUR).slice(0, 10),
    rate: (0.05 + d.next() * 0.2) / 100,
    ms: START + d.below(48) * HOUR,
    quantity: full * (0.9 + d.next() * 0.1),
  }));
  const of = Array.from({ length: count }, () => d.pick(series as [(typeof series)[number], ...typeof series]));
  const rows = of.map((s) => {
    const hours = d.chance(0.06) ? 0 : d.chance(0.1) ? 1 + d.below(100) : d.pick([23, 24, 24, 24, 25]);
    const before = s.quantity;
    const put = d.chance(0.12) ? d.below(2000) : null;
    const taken = d.chance(0.12) ? d.below(Math.max(1, Math.floor(before * 0.4))) : null;
    s.ms += hours * HOUR;
    s.quantity = Math.max(0, before * (1 - (s.rate * hours) / 24) + (put ?? 0) - (taken ?? 0));
    return { of: s, hours, before, after: s.quantity, put, taken, ms: s.ms };
  });
  // The rows of a file come mostly in the order of their times.
  for (let i = 0; i < rows.length / 10; i++) {
    const [a, b] = [d.below(rows.length), d.below(rows.length)];
    [rows[a], rows[b]] = [rows[b] as (typeof rows)[number], rows[a] as (typeof rows)[number]];
  }
  const row = (r: number) => rows[r] as (typeof rows)[number];

  text('Row', String);
  const stated = d.chance(passages ? 0.5 : 0.4);
  if (passages) {
    numbers('Before', kind, (r) => row(r).before);
    numbers('After', kind, (r) => row(r).after);
    if (!stated) {
      // One in thirty ends before it starts.
      const turned = Array.from({ length: count }, () => d.chance(0.03));
      const [start, end] = [(r: number) => row(r).ms - row(r).hours * HOUR, (r: number) => row(r).ms];
      text('Left', (r) => (d.chance(0.02) ? '' : written((turned[r] ? end : start)(r))));
      text('Arrived', (r) => (d.chance(0.02) ? '' : written((turned[r] ? start : end)(r))));
    }
  } else {
    text('Read at', (r) => (d.chance(0.02) ? '' : written(row(r).ms)));
    numbers('Aboard', kind, (r) => row(r).after);
    for (const name of names) text(name, (r) => (d.chance(0.02) ? '' : String(row(r).of[name])));
  }
  // A few reports state another time than there was, as when one before them is missing.
  if (stated) numbers('Took', 'time', (r) => (d.chance(0.05) ? 24 : row(r).hours));
  const [added, removed] = [d.chance(0.6), d.chance(0.6)];
  if (added) numbers('Put in', kind, (r) => row(r).put);
  if (removed) numbers('Taken out', kind, (r) => row(r).taken);
  const base = d.pick(['none', 'typed', 'column', 'first'] as const);
  if (base === 'column') numbers('Capacity', kind, () => full);
  const limits = ['none', 'amount', 'amounts', ...(base === 'none' ? [] : (['share', 'shares', 'share'] as const))];
  const limit = d.pick(limits as ['none', ...('none' | 'amount' | 'amounts' | 'share' | 'shares')[]]);
  if (limit === 'amounts') numbers('Allowed', mass ? 'mass_rate' : 'volume_rate', () => full * 0.0014);
  if (limit === 'shares') numbers('Allowed', 'share', () => d.pick([0.1, 0.125, 0.15]));
  const uncounted = limit !== 'none' && d.chance(0.6);
  if (uncounted) numbers('Off', 'time', (r) => (d.chance(0.7) ? null : row(r).hours * d.pick([0.25, 0.5, 1, 1, 1.5])));
  const [typedBase, typedAmount, typedShare] = [full, Math.round(full * 0.0014), d.pick([0, 0.1, 0.125, 0.15])];
  const wanted = BOIL_OFF_OUTPUTS.filter(() => d.chance(0.75));

  const filled = cells.map((cell) => rows.map((_, r) => cell(r)));
  // A column of no value at all would be read as text.
  for (const of of filled) if (!of.some((v) => v !== '')) of[0] = '0';
  const lines = rows.map((_, r) => filled.map((of) => of[r]).join(','));
  return {
    text: [header.join(','), ...lines, ''].join('\n'),
    excluded: d.chance(0.3) ? rows.map((_, r) => r).filter(() => d.chance(0.1)) : [],
    step: (id) => {
      const settings: Omit<BoilOffStep, 'kind' | 'columns'> = {
        readings: passages
          ? {
              before: id('Before'),
              after: id('After'),
              ...(stated ? {} : { start: id('Left'), end: id('Arrived') }),
            }
          : { quantity: id('Aboard'), time: id('Read at'), by: names.map(id) },
        ...(stated ? { duration: id('Took') } : {}),
        ...(added ? { added: id('Put in') } : {}),
        ...(removed ? { removed: id('Taken out') } : {}),
        ...(base === 'typed' ? { base: { value: typedBase } } : {}),
        ...(base === 'column' ? { base: { column: id('Capacity') } } : {}),
        ...(base === 'first' ? { base: { reading: 'first' } } : {}),
        ...(limit === 'none'
          ? {}
          : {
              guarantee: {
                limit:
                  limit === 'amount'
                    ? { amount: typedAmount }
                    : limit === 'share'
                      ? { share: typedShare }
                      : { column: id('Allowed') },
                ...(uncounted ? { uncounted: id('Off') } : {}),
              },
            }),
      };
      const calculated = wanted.filter((output) => boilOffCalculates(output, settings));
      const outputs = calculated.length === 0 ? (['per_day'] as const) : calculated;
      return {
        kind: 'boil_off',
        ...settings,
        columns: outputs.map((output) => ({ output, name: `New ${output}` })),
      };
    },
  };
}
