import { describe, expect, it } from 'vitest';
import type { ColumnRole, ColumnSchema, DatasetSummary, LogicalType, QuantityKind, TableSchema } from '@tw/model';
import {
  choices,
  compareRequest,
  firstStage,
  initialCompare,
  nextKey,
  nextValue,
  numberChoices,
  pairsOn,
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

  it('starts at the output of a dataset that is resampled', () => {
    const dataset = (...kinds: string[]) => ({ steps: kinds.map((kind) => ({ kind })) }) as DatasetSummary;
    expect(firstStage(dataset('filter', 'resample'))).toBe('output');
    expect(firstStage(dataset('filter'))).toBe('working');
    expect(firstStage(undefined)).toBe('working');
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

describe('the request the form makes', () => {
  const side = (o: Partial<SideForm>): SideForm => ({ datasetId: 'd1', stage: 'working', from: '', to: '', ...o });
  const form: CompareForm = {
    what: 'values',
    keys: [{ left: 'Period', right: 'Gas day' }],
    values: [{ left: 'Flow', right: 'Volume', percent: ' 1.5 ', amount: '' }],
    totals: false,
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
