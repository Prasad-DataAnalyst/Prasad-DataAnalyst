/** The boil-off dialog's form (SAD decision D-56): what headers propose, what is asked for, the step and what is said of its rows. */
import { describe, expect, it } from 'vitest';
import {
  BOIL_OFF_OUTPUTS,
  detection,
  type BoilOffGap,
  type BoilOffSummary,
  type ColumnSchema,
  type LogicalType,
  type QuantityKind,
  type TableSchema,
} from '@tw/model';
import {
  BOIL_OFF_LABELS,
  BOIL_OFF_OUTPUT_LABELS,
  boilOffColumnName,
  boilOffNotes,
  boilOffStep,
  calculable,
  chosenFor,
  columnsFor,
  initialBoilOff,
  seriesColumns,
  unitFor,
  withLayout,
  type BoilOffForm,
  type BoilOffLayout,
} from './boil-off-form';

/** The quantity of each unit these tests use. */
const QUANTITIES: Readonly<Record<string, QuantityKind>> = {
  m3: 'volume',
  t: 'mass',
  'm3/d': 'volume_rate',
  't/d': 'mass_rate',
  '%/d': 'fraction_rate',
  '%': 'fraction',
  h: 'time',
};

/** What a header may end with, for a column that does not hold numbers with a unit. */
const TYPES: Readonly<Record<string, LogicalType>> = {
  text: 'string',
  count: 'integer',
  date: 'date',
  utc: 'datetime',
  local: 'datetime',
};

/** A table of columns c0, c1…: `Tank (m3)` holds numbers in m³, `UTC :utc` times with their zone and `Ship time :local` times without. */
function table(...headers: string[]): TableSchema {
  const columns = headers.map((header, i): ColumnSchema => {
    const [, plain = header, kind] = /^(.*) :(\w+)$/.exec(header) ?? [];
    const [, name = plain, unit = null] = /^(.*) \((.*)\)$/.exec(plain) ?? [];
    const zone = kind === 'utc' ? 'utc' : kind === 'local' ? 'naive-assumed-utc' : null;
    const type = kind === undefined ? 'number' : (TYPES[kind] ?? 'string');
    const time = type === 'date' || type === 'datetime';
    return {
      id: `c${i}`,
      name,
      sourceHeader: [plain],
      sourceIndex: i,
      type: detection<LogicalType>(type, 'high', 'test', 'test'),
      role: detection<ColumnSchema['role']['value']>(time ? 'time' : 'measure', 'high', 'test', 'test'),
      unit: detection<string | null>(unit, 'high', 'test', 'test'),
      quantity: unit === null ? null : (QUANTITIES[unit] ?? null),
      nullMarkers: detection<string[]>([], 'high', 'test', 'test'),
      ...(zone === null ? {} : { timezone: detection(zone, 'high' as const, 'test', 'test') }),
    } as ColumnSchema;
  });
  return {
    datasetId: 'd1',
    name: 'reports',
    source: { fileId: 'f', fileName: 'reports.csv', format: 'csv' },
    rowCount: 3,
    columns,
    crs: null,
    geometryColumn: null,
    partial: false,
  };
}

/** The columns of a charterer's log of noon reports, as csv_lng_noon_reports.csv has them. */
const LOG = table(
  'Voyage :text', // c0
  'Leg :text',
  'Report :text',
  'Ship time :local',
  'UTC :utc',
  'Since last report (h)', // c5
  'LNG on board (m3)',
  'LNG discharged (m3)',
  'Off-hire (h)',
  'BOR (%/d)',
  'Guaranteed (%/d)', // c10
  'VLSFO on board (t)',
);

/** A register of passages, a row for each. */
const REGISTER = table(
  'Passage no. :count', // c0
  'Left loading port :utc',
  'Reached discharge port :utc',
  'After loading (m3)',
  'Before unloading (m3)',
  'Cargo tank capacity (m3)', // c5
  'Off-hire (h)',
  'Allowed (m3/d)',
);

/** The headers that a form starts with, for each thing it reads. */
function proposed(layout: BoilOffLayout, ...headers: string[]): Record<string, string | undefined> {
  const { columns } = withLayout(table(...headers), layout);
  return Object.fromEntries(Object.entries(columns).map(([use, id]) => [use, headers[Number(id.slice(1))]]));
}

const log = initialBoilOff(LOG);
const register = initialBoilOff(REGISTER);
const step = (f: BoilOffForm, schema = LOG) => {
  const r = boilOffStep(f, schema);
  return r.ok ? r.step : r.message;
};

describe('what the form proposes', () => {
  it('are the columns whose headers name what is read, in a unit of its kind', () => {
    expect(log).toEqual({
      layout: 'readings',
      clock: 'times',
      columns: { quantity: 'c6', time: 'c4', duration: 'c5', removed: 'c7', uncounted: 'c8', limit: 'c10' },
      by: ['c0', 'c1'],
      // What the rate is a share of is asked, whatever the headers say.
      base: '',
      limit: 'column',
      typed: { base: '', share: '', amount: '' },
      outputs: BOIL_OFF_OUTPUTS.filter((o) => o !== 'total_days' && o !== 'total_guaranteed'),
      names: {},
    });
    expect(register).toMatchObject({
      layout: 'passages',
      clock: 'times',
      columns: { before: 'c3', after: 'c4', start: 'c1', end: 'c2', base: 'c5', uncounted: 'c6', limit: 'c7' },
      base: '',
      limit: 'column',
    });
    // A plain table proposes nothing: a number without a unit, or in one of another kind, is none of them.
    const bare = initialBoilOff(table('LNG on board', 'LNG on board, share of capacity (%)'));
    expect(bare).toMatchObject({ layout: 'readings', clock: 'times', columns: {}, by: [], limit: 'none' });
  });

  it('follows the words of other reports, and leaves out what is no cargo', () => {
    expect(
      proposed(
        'readings',
        ...['HFO ROB (t)', 'MGO ROB (t)', 'Fresh water ROB (t)', 'Ballast ROB (m3)', 'BOG consumed (m3)'],
        ...['Boil-off (m3)', 'Cargo ROB (m3)', 'Reliquefied (m3)'],
      ),
    ).toEqual({ quantity: 'Cargo ROB (m3)', added: 'Reliquefied (m3)' });
    expect(
      proposed(
        'readings',
        ...['Day :date', 'Opening stock (t)', 'Received (t)', 'Sent out (t)', 'Closing stock (t)', 'Boil-off gas (t)'],
      ),
    ).toEqual({ time: 'Day :date', quantity: 'Closing stock (t)', added: 'Received (t)', removed: 'Sent out (t)' });
    // What a voyage loaded is what a rate may be a share of, not LNG put in before each report.
    expect(proposed('readings', 'Volume (m3)', 'Cargo loaded (m3)', 'Unloaded (m3)')).toEqual({
      quantity: 'Volume (m3)',
      base: 'Cargo loaded (m3)',
      removed: 'Unloaded (m3)',
    });
    // What leaves one port reaches the next.
    expect(
      proposed('passages', 'Arrival (m3)', 'Departure (m3)', 'ETA :utc', 'Arrived :utc', 'Sailed :utc', 'Took (h)'),
    ).toEqual({
      before: 'Departure (m3)',
      after: 'Arrival (m3)',
      start: 'Sailed :utc',
      end: 'Arrived :utc',
      duration: 'Took (h)',
    });
  });

  it('takes the hours a report states where its times name no time zone, as a ship’s clocks are moved', () => {
    const local = initialBoilOff(table('LNG (m3)', 'ETA :utc', 'Date and time :local', 'Hours since last (h)'));
    expect(local).toMatchObject({ clock: 'stated', columns: { time: 'c2', duration: 'c3' } });
    // Without such a column the times count, and the preview says what that means.
    expect(initialBoilOff(table('LNG (m3)', 'Date and time :local'))).toMatchObject({ clock: 'times' });
    // Times that are instants come first, wherever they stand.
    expect(initialBoilOff(table('LNG (m3)', 'Ship time :local', 'UTC :utc')).columns.time).toBe('c2');
    // A passage without its times takes the hours it states.
    const stated = initialBoilOff(table('After loading (m3)', 'Before discharge (m3)', 'Passage time (h)'));
    expect(stated).toMatchObject({ layout: 'passages', clock: 'stated', columns: { duration: 'c2' } });
  });

  it('ticks the columns that name nothing but what readings belong to', () => {
    const of = (...headers: string[]) => {
      const schema = table(...headers);
      return initialBoilOff(schema).by.map((id) => schema.columns.find((c) => c.id === id)?.name);
    };
    expect(of('Voyage no. :count', 'Laden/ballast :text', 'IMO number :count', 'Tank :text')).toHaveLength(4);
    expect(of('Vessel :text', 'Cargo temperature :text', 'Voyage remarks :text', 'Port :text')).toEqual(['Vessel']);
    // Any text, whole number or date without a unit can be ticked: not what is measured.
    expect(seriesColumns(LOG).map((c) => c.id)).toEqual(['c0', 'c1', 'c2']);
    expect(seriesColumns(table('Day :date', 'UTC :utc', 'Tank :count', 'LNG (m3)')).map((c) => c.id)).toEqual([
      'c0',
      'c2',
    ]);
  });

  it('reads the rows in another way with what was typed kept', () => {
    const typed = { ...log, limit: 'amount' as const, typed: { ...log.typed, amount: '174' } };
    const other = { ...typed, ...withLayout(LOG, 'passages') };
    expect(other).toMatchObject({ layout: 'passages', limit: 'amount', typed: { amount: '174' }, by: ['c0', 'c1'] });
    expect(other.columns).toMatchObject({ removed: 'c7', uncounted: 'c8', duration: 'c5' });
    expect(other.columns).not.toHaveProperty('quantity');
  });
});

describe('the columns to choose from', () => {
  it('are amounts of one kind: all volumes, or all masses', () => {
    const both = table('A (m3)', 'B (t)', 'C (m3)', 'D (%/d)', 'E (m3/d)', 'F (t/d)', 'G (h)');
    const ids = (...of: Parameters<typeof columnsFor>) => columnsFor(...of).map((c) => c.id);
    expect(ids('quantity', both, null)).toEqual(['c0', 'c1', 'c2']);
    expect(ids('removed', both, 'm3')).toEqual(['c0', 'c2']);
    expect(ids('base', both, 't')).toEqual(['c1']);
    // A guarantee is a share of the amount or an amount, per day either way.
    expect(ids('limit', both, 'm3')).toEqual(['c3', 'c4']);
    expect(ids('limit', both, 't')).toEqual(['c3', 'c5']);
    expect(ids('uncounted', both, 'm3')).toEqual(['c6']);
    const byVolume: BoilOffForm = { ...initialBoilOff(both), columns: { quantity: 'c0', removed: 'c2' } };
    expect([unitFor(byVolume, both), chosenFor(byVolume, 'removed', both)]).toEqual(['m3', 'c2']);
    // Masses in the tanks: the volume chosen before is not read.
    const byMass = { ...byVolume, columns: { ...byVolume.columns, quantity: 'c1' } };
    expect([unitFor(byMass, both), chosenFor(byMass, 'removed', both)]).toEqual(['t', undefined]);
    expect(unitFor({ ...byMass, columns: {} }, both)).toBe('m3');
  });
});

describe('the step', () => {
  it('compares the readings of each series, and calculates what the form lists in its order', () => {
    const chosen: BoilOffForm = {
      ...log,
      base: 'typed',
      typed: { ...log.typed, base: ' 174000 ' },
      outputs: ['last_reading', 'rate', 'boil_off'],
      names: { rate: 'Rate by UTC' },
    };
    expect(step(chosen)).toEqual({
      kind: 'boil_off',
      readings: { quantity: 'c6', time: 'c4', by: ['c0', 'c1'] },
      removed: 'c7',
      base: { value: 174000 },
      guarantee: { limit: { column: 'c10' }, uncounted: 'c8' },
      columns: [
        { output: 'boil_off', name: 'Boil-off' },
        { output: 'rate', name: 'Rate by UTC' },
        { output: 'last_reading', name: 'Last reading' },
      ],
    });
    // The hours are read only where they count, and what does not count only beside a guarantee.
    expect(step({ ...chosen, clock: 'stated' })).toMatchObject({ duration: 'c5' });
    expect(step({ ...chosen, limit: 'none' })).not.toHaveProperty('guarantee');
    expect(step({ ...chosen, base: 'first', limit: 'share', typed: { ...log.typed, share: '0.1' } })).toMatchObject({
      base: { reading: 'first' },
      guarantee: { limit: { share: 0.1 } },
    });
    expect(step({ ...chosen, base: 'none', limit: 'amount', typed: { ...log.typed, amount: '174' } })).toMatchObject({
      guarantee: { limit: { amount: 174 } },
      columns: [{ output: 'boil_off' }, { output: 'last_reading' }],
    });
    expect(step({ ...chosen, base: 'none' })).not.toHaveProperty('base');
    // The time tells no series apart, and what is typed wrong goes to the engine as it is.
    expect(step({ ...chosen, by: ['c4', 'c0'] })).toMatchObject({ readings: { by: ['c0'] } });
    expect(step({ ...chosen, typed: { ...log.typed, base: '174 000' } })).toMatchObject({ base: { value: '174 000' } });
  });

  it('compares the two quantities of each passage, over its times or the hours it states', () => {
    const chosen: BoilOffForm = { ...register, base: 'column', outputs: ['excess', 'total_excess', 'mean_rate'] };
    expect(step(chosen, REGISTER)).toEqual({
      kind: 'boil_off',
      readings: { before: 'c3', after: 'c4', start: 'c1', end: 'c2' },
      base: { column: 'c5' },
      guarantee: { limit: { column: 'c7' }, uncounted: 'c6' },
      // A passage has no totals: each row is one by itself.
      columns: [{ output: 'excess', name: 'Excess boil-off' }],
    });
    const hours = { ...chosen, clock: 'stated' as const, columns: { ...register.columns, duration: 'c6' } };
    expect(step(hours, REGISTER)).toMatchObject({ readings: { before: 'c3', after: 'c4' }, duration: 'c6' });
    expect(step(hours, REGISTER)).not.toHaveProperty('readings.start');
  });

  it('asks for what is still to choose, one thing at a time and in the order of the form', () => {
    let f: BoilOffForm = { ...log, columns: {}, clock: 'stated', outputs: [] };
    const asked: [Partial<BoilOffForm>, string][] = [
      [{ columns: { quantity: 'c6' } }, 'Choose the column of the quantity in the tanks.'],
      [{ columns: { quantity: 'c6', time: 'c4' } }, 'Choose the column of the time of each reading.'],
      [{ columns: { quantity: 'c6', time: 'c4', duration: 'c5' } }, 'Choose the column that states how long it took.'],
      [{ base: 'column' }, 'Choose what the boil-off rate is a share of, as the contract says.'],
      [{ base: 'typed' }, 'Choose the column of the amount that the rate is a share of.'],
      [{ typed: { ...log.typed, base: '174000' } }, 'Type the amount that the rate is a share of.'],
      [{ limit: 'share' }, 'Choose the column of the guaranteed boil-off.'],
      [{ limit: 'amount' }, 'Type the guaranteed boil-off per day.'],
      [{ limit: 'none' }, 'Type the guaranteed boil-off per day.'],
      [{ outputs: ['excess', 'days'] }, 'Choose at least one value.'],
    ];
    for (const [answer, question] of asked) {
      expect(step(f)).toBe(question);
      f = { ...f, ...answer };
    }
    // The excess was ticked, and needs a guarantee.
    expect(step(f)).toMatchObject({ columns: [{ output: 'days', name: 'Days' }] });
    const passages: BoilOffForm = { ...f, layout: 'passages', clock: 'times' };
    expect(step(passages)).toBe('Choose the columns of the quantities before and after the passage.');
    expect(step({ ...passages, columns: { before: 'c6', after: 'c7', start: 'c3' } })).toBe(
      'Choose the columns of the start and the end of the passage.',
    );
  });
});

describe('the values the form lists', () => {
  it('are those that its choices leave to calculate', () => {
    expect(calculable({ ...log, base: 'first' }, LOG)).toEqual(BOIL_OFF_OUTPUTS);
    expect(calculable({ ...log, base: 'none', limit: 'none' }, LOG)).toEqual([
      ...['boil_off', 'days', 'per_day', 'total_boil_off', 'total_days', 'mean_per_day', 'last_reading'],
    ]);
    expect(calculable({ ...register, base: 'column' }, REGISTER)).toEqual([
      ...['boil_off', 'days', 'per_day', 'rate', 'guaranteed', 'excess'],
    ]);
  });

  it('have a label and a name each, which says that it is calculated beside a column of that name', () => {
    const names = BOIL_OFF_OUTPUTS.map((o) => boilOffColumnName(o, LOG));
    expect(new Set(names).size).toBe(BOIL_OFF_OUTPUTS.length);
    expect(new Set(Object.values(BOIL_OFF_OUTPUT_LABELS)).size).toBe(BOIL_OFF_OUTPUTS.length);
    expect(new Set(Object.values(BOIL_OFF_LABELS)).size).toBe(Object.keys(BOIL_OFF_LABELS).length);
    const stated = table('LNG (m3)', 'Boil-off rate (%/d)', 'Days :count');
    expect(boilOffColumnName('rate', stated)).toBe('Calculated boil-off rate');
    expect(boilOffColumnName('days', stated)).toBe('Calculated days');
    expect(boilOffColumnName('mean_rate', stated)).toBe('Mean boil-off rate');
  });
});

describe('what the preview says of the rows', () => {
  /** A summary with nothing to look at. */
  const clean: BoilOffSummary = {
    unit: 'm3',
    clock: 'instants',
    rows: 5,
    calculated: 4,
    series: 1,
    total: { boilOff: 667, days: 4 },
    gaps: [],
    noTotals: 0,
    rises: null,
    highest: { row: 2, perDay: 167.07692307692307, rate: 0.096021 },
    statedTime: null,
    guarantee: { rows: 4, above: 0, guaranteed: 696, excess: -29, most: null },
  };
  const gap = (reason: BoilOffGap['reason'], rows: number, first: Partial<BoilOffGap['first']>): BoilOffGap => ({
    reason,
    rows,
    first: { row: 8, ...first },
  });

  it('is what boiled off in all, the highest rate, and how that stands to the guarantee', () => {
    expect(boilOffNotes(clean)).toEqual([
      'Values for 4 of 5 rows. The first reading of the series has none, as there is no reading before it.',
      'In all, 667 m³ boiled off in 4 days.',
      'The highest boil-off per day is 167.0769 m³, a rate of 0.096 % per day, in row 3.',
      'Of 4 rows compared with the guaranteed boil-off, none is above it.',
      'In all, 696 m³ were guaranteed, and the net saving is 29 m³.',
    ]);
    const above = {
      rows: 34,
      above: 5,
      guaranteed: 4995.25,
      excess: 189.083333333333,
      most: { row: 11, excess: 58.25 },
    };
    expect(boilOffNotes({ ...clean, series: 3, unit: 't', guarantee: above })).toEqual([
      'Values for 4 of 5 rows. The first reading of each of the 3 series has none, as there is no reading before it.',
      'In all, 667 t boiled off in 4 days.',
      'The highest boil-off per day is 167.0769 t, a rate of 0.096 % per day, in row 3.',
      'Of 34 rows compared with the guaranteed boil-off, 5 are above it.',
      'In all, 4,995.25 t were guaranteed, and the net excess is 189.0833 t.',
      'The largest excess is 58.25 t, in row 12.',
    ]);
    const even = { rows: 1, above: 1, guaranteed: 696, excess: 0, most: { row: 0, excess: 1 } };
    expect(boilOffNotes({ ...clean, guarantee: even }).slice(3, 5)).toEqual([
      'Of 1 row compared with the guaranteed boil-off, 1 is above it.',
      'In all, the boil-off is what was guaranteed: 696 m³.',
    ]);
  });

  it('is nothing that is not known', () => {
    const little = { ...clean, total: { boilOff: 667, days: null }, highest: null, guarantee: null };
    expect(boilOffNotes(little)).toHaveLength(1);
    expect(boilOffNotes({ ...little, highest: { row: 0, perDay: 250, rate: null } })[1]).toBe(
      'The highest boil-off per day is 250 m³, in row 1.',
    );
    const none = { rows: 0, above: 0, guaranteed: null, excess: null, most: null };
    expect(boilOffNotes({ ...little, guarantee: none })).toHaveLength(1);
    expect(boilOffNotes({ ...little, guarantee: { ...none, rows: 2, above: 1 } })).toHaveLength(2);
  });

  it('is what to put right before what the rows come to, which it distorts', () => {
    // As the log of two voyages has it: a report sent twice takes what was discharged off twice.
    const asSent: BoilOffSummary = {
      ...clean,
      total: { boilOff: -91365, days: 34.875 },
      gaps: [gap('missing', 1, { row: 7, column: 'LNG on board' })],
      rises: { rows: 2, first: { row: 10, boilOff: -100 } },
      guarantee: { rows: 35, above: 5, guaranteed: 4995.25, excess: -96429.08333, most: { row: 11, excess: 328.25 } },
    };
    expect(boilOffNotes(asSent).slice(1)).toEqual([
      '1 row lacks a value because a cell is empty or cannot be read: the first is in row 8, LNG on board.',
      expect.stringMatching(
        /^In 2 rows there is more LNG than what was put in explains: the first is row 11, by 100 m³./,
      ),
      'In all, the tanks gained 91,365 m³ in 34.875 days that nothing put in explains.',
      'The highest boil-off per day is 167.0769 m³, a rate of 0.096 % per day, in row 3.',
      'Of 35 rows compared with the guaranteed boil-off, 5 are above it.',
      'The largest excess is 328.25 m³, in row 12.',
    ]);
  });

  it('is why rows lack a value, with the first of them', () => {
    const notes = (series: number | null, ...gaps: BoilOffGap[]) =>
      boilOffNotes({ ...clean, series, total: null, highest: null, guarantee: null, gaps }).slice(1);
    expect(
      notes(
        3,
        gap('missing', 1, { column: 'LNG on board' }),
        gap('impossible', 2, { column: 'LNG on board', value: -160 }),
        gap('no_time', 1, {}),
      ),
    ).toEqual([
      '1 row lacks a value because a cell is empty or cannot be read: the first is in row 9, LNG on board.',
      '2 rows lack a value because a cell holds one that cannot be: the first is -160 in row 9, LNG on board.',
      'No time passed before 1 reading, so it has no boil-off per day: the first is in row 9. Exclude a report that was sent twice, as what it states would count twice.',
    ]);
    expect(boilOffNotes({ ...clean, series: null, rows: 1, calculated: 1 })[0]).toBe('Values for 1 of 1 passage.');
    expect(
      notes(
        null,
        gap('backwards', 2, {}),
        gap('uncounted', 1, { column: 'Off-hire', value: 10.416666666666666 }),
        gap('no_time', 2, {}),
      ),
    ).toEqual([
      '2 passages end before they start: the first is in row 9.',
      'In 1 row the time that does not count is longer than the time there was: up to row 9 it is 10.417 days, in Off-hire.',
      '2 passages took no time, so they have no boil-off per day: the first is in row 9.',
    ]);
  });

  it('is what looks like a slip: LNG that nothing explains, and times that do not agree', () => {
    const notes = (s: Partial<BoilOffSummary>) =>
      boilOffNotes({ ...clean, total: null, highest: null, guarantee: null, ...s }).slice(1);
    expect(notes({ rises: { rows: 2, first: { row: 10, boilOff: -100 } }, noTotals: 1 })).toEqual([
      '1 reading has no totals, as something before it is not known.',
      'In 2 rows there is more LNG than what was put in explains: the first is row 11, by 100 m³. Look for a slip in a reading, or for LNG put in that no column states.',
    ]);
    expect(notes({ statedTime: { row: 25, stated: 1, between: 2.0416666666666665 } })).toEqual([
      'In row 26 the stated time is 1 day, and the time between the readings 2.0417 days: a report between the two may be missing.',
    ]);
    expect(notes({ statedTime: { row: 16, stated: 1.5833333333333333, between: 0 } })).toEqual([
      'In row 17 the stated time is 1.5833 days, and the time between the readings only 0 days: the report may have been sent twice, or one of the two is wrong.',
    ]);
    // Ships move their clocks by an hour, seldom by more.
    expect(notes({ statedTime: { row: 3, stated: 1, between: 0.9583333333333334 } })).toEqual([
      'The stated time and the time between the readings differ by at most 1 hour, in row 4, as when a ship’s clocks are moved.',
    ]);
    expect(notes({ clock: 'local' })[0]).toMatch(/^The times name no time zone, so a day on which the clocks/);
    expect(notes({ clock: 'dates' })).toEqual(['Dates name no hour, so whole days are counted.']);
  });
});
