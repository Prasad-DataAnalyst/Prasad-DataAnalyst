import { describe, expect, it } from 'vitest';
import type {
  ColumnRole,
  ColumnSchema,
  DatasetSummary,
  LogicalType,
  QuantityKind,
  TableSchema,
  UnitInfo,
} from '@tw/model';
import {
  choices,
  compareRequest,
  firstStage,
  initialChoices,
  initialCompare,
  nextKey,
  nextValue,
  numberChoices,
  pairsOn,
  splitName,
  splitsOf,
  suggestedKeys,
  type CompareForm,
  type SideForm,
} from './compare-form';

type Spec = [name: string, type: LogicalType, role: ColumnRole, unit?: string, quantity?: QuantityKind];

const table = (name: string, columns: Spec[]): TableSchema =>
  ({
    datasetId: name,
    name,
    columns: columns.map(
      ([column, type, role, unit, quantity], i) =>
        ({
          id: `${name}-${i}`,
          name: column,
          sourceHeader: [column],
          type: { value: type },
          role: { value: role },
          unit: { value: unit ?? null },
          quantity: quantity ?? null,
        }) as ColumnSchema,
    ),
  }) as TableSchema;

// A historian's flow resampled to gas days, and the volumes accounting reported.
const historian = table('historian', [
  ['Meter', 'string', 'id'],
  ['Period', 'date', 'time'],
  ['Rows', 'integer', 'measure'],
  ['Flow (hours with a value)', 'number', 'measure', 'h', 'time'],
  ['Flow (total over time)', 'number', 'measure', 'MMscf', 'std_volume'],
]);
const accounting = table('accounting', [
  ['Gas day', 'date', 'time'],
  ['Meter', 'string', 'id'],
  ['Volume', 'integer', 'measure', 'Mscf', 'std_volume'],
  ['Hours on', 'number', 'measure', 'h', 'time'],
  ['Shape', 'geometry', 'geometry'],
]);

// Two parties' registers of LNG cargoes, the ship's with a volume calculated from its two gaugings.
const ship = table('ship', [
  ['Cargo', 'string', 'id'],
  ['Ship', 'string', 'text'],
  ['Unloaded', 'date', 'time'],
  ['Before unloading', 'number', 'measure', 'm3', 'volume'],
  ['After unloading', 'number', 'measure', 'm3', 'volume'],
  ['Density', 'number', 'measure', 'kg/m3', 'density'],
  ['GCV', 'number', 'measure', 'MJ/kg', 'calorific_mass'],
  ['Energy delivered', 'integer', 'measure', 'MMBtu', 'energy'],
  ['Calculated energy', 'number', 'measure', 'MMBtu', 'energy'],
  ['Calculated volume', 'number', 'measure', 'm3', 'volume'],
]);
const shore = table('shore', [
  ['Cargo number', 'string', 'id'],
  ['Vessel', 'string', 'text'],
  ['Completed', 'date', 'time'],
  ['Volume received', 'number', 'measure', 'm3', 'volume'],
  ['Density', 'number', 'measure', 'g/cm3', 'density'],
  ['GCV', 'number', 'measure', 'kWh/kg', 'calorific_mass'],
  ['Energy received', 'integer', 'measure', 'MWh', 'energy'],
]);
const without = (t: TableSchema, ...names: string[]): TableSchema => ({
  ...t,
  columns: t.columns.filter((c) => !names.includes(c.name)),
});

describe('the pairs a comparison suggests', () => {
  it('matches the ID columns of one name and the time columns, whatever their names', () => {
    expect(suggestedKeys(historian, accounting)).toEqual([
      { left: 'Meter', right: 'Meter' },
      { left: 'Period', right: 'Gas day' },
    ]);
  });

  it('matches the first ID columns when none share a name, and nothing when no row could match', () => {
    const wells = table('wells', [
      ['UWI', 'string', 'id'],
      ['Pad', 'string', 'id'],
      ['Start', 'datetime', 'time'],
    ]);
    const tests = table('tests', [
      ['Well', 'string', 'id'],
      ['Tested', 'date', 'time'],
      ['Start', 'datetime', 'time'],
    ]);
    // Of the times, the ones of one name; a date and a date-time could match too.
    expect(suggestedKeys(wells, tests)).toEqual([
      { left: 'UWI', right: 'Well' },
      { left: 'Start', right: 'Start' },
    ]);
    const numbered = table('numbered', [['Well', 'integer', 'id']]);
    expect(suggestedKeys(wells, numbered)).toEqual([]);
  });

  it('adds the most telling pair not named yet, and none when every column is named', () => {
    const first = nextKey(historian, accounting, []);
    expect(first).toEqual({ left: 'Meter', right: 'Meter' });
    const second = nextKey(historian, accounting, [{ left: 'Meter', right: 'Meter' }]);
    expect(second).toEqual({ left: 'Period', right: 'Gas day' });
    // What is left are numbers, which can match too.
    const third = nextKey(historian, accounting, suggestedKeys(historian, accounting));
    expect(third).toEqual({ left: 'Rows', right: 'Volume' });
    const one = table('one', [['Tag', 'string', 'text']]);
    expect(nextKey(one, one, [])).toEqual({ left: 'Tag', right: 'Tag' });
    expect(nextKey(one, one, [{ left: 'Tag', right: 'Tag' }])).toBeNull();
  });

  it('compares amounts first, then values of one quantity, with no tolerance of its own', () => {
    const first = nextValue(historian, accounting, []);
    expect(first).toEqual({ left: 'Flow (total over time)', right: 'Volume', percent: '', amount: '' });
    expect(nextValue(historian, accounting, first === null ? [] : [first])).toMatchObject({
      left: 'Flow (hours with a value)',
      right: 'Hours on',
    });
    // One name and one quantity before another of that quantity; a name alone before nothing in common.
    const left = table('l', [
      ['Allocated', 'number', 'measure', 'bbl', 'volume'],
      ['Metered', 'number', 'measure', 'bbl', 'volume'],
      ['Count', 'integer', 'measure'],
    ]);
    const right = table('r', [
      ['Metered', 'number', 'measure', 'm3', 'volume'],
      ['Count', 'integer', 'measure'],
    ]);
    expect(nextValue(left, right, [])).toMatchObject({ left: 'Metered', right: 'Metered' });
    expect(nextValue(left, right, [{ left: 'Metered', right: 'Metered' }])).toMatchObject({ left: 'Count' });
    // With every column of a side named, the first pair again: the analyst changes it.
    const all = [
      { left: 'Metered', right: 'Metered' },
      { left: 'Count', right: 'Count' },
    ];
    expect(nextValue(left, right, all)).toMatchObject({ left: 'Allocated', right: 'Metered' });
    expect(nextValue(left, table('none', [['Tag', 'string', 'text']]), [])).toBeNull();
  });

  it('starts cell by cell without a key, and for values with one unless the rows are the same', () => {
    expect(initialCompare('columns', historian, accounting, false)).toEqual({ keys: [], values: [] });
    expect(initialCompare('values', historian, accounting, false)).toMatchObject({
      keys: [{ left: 'Meter' }, { left: 'Period' }],
      values: [{ right: 'Volume' }],
    });
    expect(initialCompare('values', accounting, accounting, true)).toMatchObject({
      keys: [],
      values: [{ left: 'Volume', right: 'Volume' }],
    });
  });

  it("starts two parties' LNG cargoes with the energy and what makes it, by the cargo's number alone", () => {
    expect(initialCompare('values', ship, shore, false)).toEqual({
      keys: [{ left: 'Cargo', right: 'Cargo number' }],
      values: [
        { left: 'Calculated volume', right: 'Volume received', percent: '', amount: '' },
        { left: 'Density', right: 'Density', percent: '', amount: '' },
        { left: 'GCV', right: 'GCV', percent: '', amount: '' },
        { left: 'Energy delivered', right: 'Energy received', percent: '', amount: '' },
      ],
    });
    // The ship is the next key to add, before the day, which the two have a day apart.
    const cargo = suggestedKeys(ship, shore, true);
    expect(nextKey(ship, shore, cargo)).toEqual({ left: 'Ship', right: 'Vessel' });
    expect(nextKey(ship, shore, [...cargo, { left: 'Ship', right: 'Vessel' }])).toEqual({
      left: 'Unloaded',
      right: 'Completed',
    });
    // Without a number on both sides the days are all there is to go by.
    expect(suggestedKeys(without(ship, 'Cargo'), shore, true)).toEqual([{ left: 'Unloaded', right: 'Completed' }]);
    // Of cargoes that lack one of the four, one pair is suggested, as of any other tables; so of the same rows.
    for (const lacks of ['Calculated volume', 'Density', 'GCV', 'Energy delivered']) {
      expect(initialCompare('values', without(ship, lacks), shore, false).values, lacks).toHaveLength(1);
    }
    expect(initialCompare('values', ship, ship, true).values).toHaveLength(1);
  });

  it('starts at the output of a dataset that is resampled', () => {
    const dataset = (...kinds: string[]) => ({ steps: kinds.map((kind) => ({ kind })) }) as DatasetSummary;
    expect(firstStage(dataset('filter', 'resample'))).toBe('output');
    expect(firstStage(dataset('filter'))).toBe('working');
    expect(firstStage(undefined)).toBe('working');
  });

  it('opens with a dataset against another, or else with its working data against its output', () => {
    const dataset = (id: string, ...kinds: string[]) =>
      ({ id, steps: kinds.map((kind) => ({ kind })) }) as DatasetSummary;
    const sides = (datasets: DatasetSummary[], first: string | null) => {
      const { left, right } = initialChoices(datasets, first);
      return [left, right].map((s) => `${s.datasetId ?? 'none'} ${s.stage}`);
    };
    const [cargoes, hours] = [dataset('d1', 'filter'), dataset('d2', 'resample')];
    expect(sides([cargoes, hours], 'd1')).toEqual(['d1 working', 'd2 output']);
    expect(sides([cargoes, hours], 'd2')).toEqual(['d2 output', 'd1 working']);
    expect(sides([cargoes], 'd1')).toEqual(['d1 working', 'd1 output']);
    expect(sides([hours], 'd2')).toEqual(['d2 output', 'd2 working']);
    expect(sides([], null)).toEqual(['none working', 'none output']);
    // Every row of both, cell by cell, with whatever pairs suit them.
    expect(initialChoices([cargoes], 'd1')).toMatchObject({
      left: { from: '', to: '' },
      what: 'columns',
      keys: null,
      values: null,
      totals: false,
      split: null,
    });
  });

  it('names each column once, as the engine finds it, and drops pairs a side no longer has', () => {
    const twice = table('twice', [
      ['Volume', 'string', 'text'],
      ['Volume', 'number', 'measure'],
      ['Place', 'geometry', 'geometry'],
      ['Rate', 'number', 'measure'],
    ]);
    expect(choices(twice).map((c) => c.name)).toEqual(['Volume', 'Rate']);
    expect(numberChoices(twice).map((c) => c.name)).toEqual(['Rate']);
    const pairs = [
      { left: 'Meter', right: 'Meter' },
      { left: 'Meter', right: 'Shape' },
      { left: 'Gone', right: 'Meter' },
    ];
    expect(pairsOn(historian, accounting, pairs)).toEqual([pairs[0]]);
  });
});

describe('the splits the pairs allow', () => {
  const units: UnitInfo[] = (
    [
      ['m3', 'volume', null],
      ['g/cm3', 'density', null],
      ['kWh/kg', 'calorific_mass', null],
      ['MWh', 'energy', null],
      ['t', 'mass', null],
      ['Sm3', 'std_volume', 'std-15C-101.325kPa'],
      ['Nm3', 'std_volume', 'std-0C-101.325kPa'],
      ['MJ/Sm3', 'calorific_std_volume', 'std-15C-101.325kPa'],
    ] as const
  ).map(([code, quantity, convention]) => ({ code, label: code, quantity, convention }));
  const pairs = (...names: string[]) => names.map((n) => ({ left: n, right: n }));
  const { values } = initialCompare('values', ship, shore, false);

  it('are those whose units multiply to the value, by the right side, of the most factors first', () => {
    expect(splitsOf(shore, values, units)).toEqual([{ of: 3, by: [0, 1, 2] }]);
    const weighed = table('weighed', [
      ['Mass', 'number', 'measure', 't', 'mass'],
      ['Volume', 'number', 'measure', 'm3', 'volume'],
      ['Energy', 'number', 'measure', 'MWh', 'energy'],
      ['Density', 'number', 'measure', 'g/cm3', 'density'],
      ['GCV', 'number', 'measure', 'kWh/kg', 'calorific_mass'],
    ]);
    const all = pairs('Mass', 'Volume', 'Energy', 'Density', 'GCV');
    expect(splitsOf(weighed, all, units)).toEqual([
      { of: 2, by: [1, 3, 4] },
      { of: 0, by: [1, 3] },
      { of: 2, by: [0, 4] },
    ]);
    // Each is kept by the names of its columns, wherever its pairs are.
    const [first] = splitsOf(weighed, all, units);
    const fewer = pairs('Energy', 'GCV', 'Density', 'Volume');
    const [again] = splitsOf(weighed, fewer, units);
    expect(again).toEqual({ of: 0, by: [1, 2, 3] });
    if (first === undefined || again === undefined) throw new Error('No split was found.');
    expect(splitName(all, first)).toBe('[["Energy","Energy"],["Volume","Volume"],["Density","Density"],["GCV","GCV"]]');
    expect(splitName(fewer, again)).not.toBe(splitName(all, first));
    expect(splitsOf(weighed, pairs('Mass', 'Volume', 'Energy'), units)).toEqual([]);
  });

  it('never mix standard conditions, and need the unit of each value', () => {
    const gas = table('gas', [
      ['Gas', 'number', 'measure', 'Sm3', 'std_volume'],
      ['Gas at 0 °C', 'number', 'measure', 'Nm3', 'std_volume'],
      ['GCV', 'number', 'measure', 'MJ/Sm3', 'calorific_std_volume'],
      ['Energy', 'number', 'measure', 'MWh', 'energy'],
      ['Plain', 'number', 'measure'],
    ]);
    expect(splitsOf(gas, pairs('Gas', 'Gas at 0 °C', 'GCV', 'Energy', 'Plain'), units)).toEqual([
      { of: 3, by: [0, 2] },
    ]);
    expect(splitsOf(shore, values, [])).toEqual([]);
    expect(splitsOf(without(shore, 'GCV'), values, units)).toEqual([]);
  });
});

describe('the request the form makes', () => {
  const side = (o: Partial<SideForm>): SideForm => ({ datasetId: 'd1', stage: 'working', from: '', to: '', ...o });
  const form: CompareForm = {
    what: 'values',
    keys: [{ left: 'Period', right: 'Gas day' }],
    values: [{ left: 'Flow', right: 'Volume', percent: ' 1.5 ', amount: '' }],
    totals: false,
    split: null,
  };

  it('sends the days of a period as the instants they start and end at', () => {
    const r = compareRequest(
      side({ stage: 'output', from: '2026-02-01', to: '2026-02-28' }),
      side({ from: '2026-02-01' }),
      form,
    );
    expect(r).toEqual({
      left: {
        datasetId: 'd1',
        stage: 'output',
        period: { from: '2026-02-01T00:00:00.000Z', to: '2026-03-01T00:00:00.000Z' },
      },
      right: { datasetId: 'd1', stage: 'working' },
      key: [{ left: 'Period', right: 'Gas day' }],
      totals: false,
      values: [{ left: 'Flow', right: 'Volume', tolerance: { percent: 1.5 } }],
    });
  });

  it('names the split by the places of the pairs, and none of totals or cell by cell', () => {
    const split = { of: 3, by: [0, 1, 2] };
    const four = {
      ...form,
      values: ['V', 'D', 'H', 'E'].map((n) => ({ left: n, right: n, percent: '1', amount: '' })),
    };
    expect(compareRequest(side({}), side({}), { ...four, split })?.split).toEqual(split);
    expect(compareRequest(side({}), side({}), four)).not.toHaveProperty('split');
    expect(compareRequest(side({}), side({}), { ...four, split, totals: true })).not.toHaveProperty('split');
    expect(compareRequest(side({}), side({}), { ...four, split, what: 'columns' })).not.toHaveProperty('split');
  });

  it('leaves out limits not typed, sends one that is no number as typed, and no values cell by cell', () => {
    const typed = (percent: string, amount: string) =>
      compareRequest(side({}), side({}), { ...form, values: [{ left: 'a', right: 'b', percent, amount }] })?.values;
    expect(typed('', '')).toEqual([{ left: 'a', right: 'b', tolerance: {} }]);
    expect(typed('5', '20')).toEqual([{ left: 'a', right: 'b', tolerance: { percent: 5, amount: 20 } }]);
    expect(typed('1 %', '')).toEqual([{ left: 'a', right: 'b', tolerance: { percent: '1 %' } }]);
    expect(compareRequest(side({}), side({}), { ...form, what: 'columns' })).not.toHaveProperty('values');
    expect(compareRequest(side({ datasetId: null }), side({}), form)).toBeNull();
  });
});
