import {
  detection,
  isDateTimeCell,
  textOf,
  type CellValue,
  type ColumnSchema,
  type LogicalType,
  type Step,
  type TimezoneMode,
} from '@tw/model';
import { Overlay, RowSet, TableBuilder, type Dataset } from '@tw/table';
import { findZone, type TimeZone } from '@tw/units';
import { describe, expect, it } from 'vitest';
import { buildOutputView, buildWorkingView, describeStep, localTimeOf, previewStep, validateStep } from './index';
import { readLocalTimes } from './localtime';
import type { StepState } from './views';

/** A log in local time: tag, time (no zone), value. Times are written as local times. */
function log(
  rows: [string | null, string | null, number][],
  timezone?: { mode: TimezoneMode; method: string },
): Dataset {
  const det = <T>(v: T) => detection(v, 'high', 'test', 'test fixture');
  const column = (id: string, name: string, type: LogicalType): ColumnSchema => ({
    id,
    name,
    sourceHeader: [name],
    sourceIndex: Number(id.slice(1)),
    type: det(type),
    role: det(type === 'datetime' ? 'time' : type === 'string' ? 'id' : 'measure'),
    unit: det<string | null>(null),
    quantity: null,
    nullMarkers: det<string[]>([]),
  });
  const time: ColumnSchema = {
    ...column('c1', 'Time', 'datetime'),
    timezone: detection(timezone?.mode ?? 'naive-assumed-utc', 'low', timezone?.method ?? 'no-zone', 'test fixture'),
  };
  const columns = [column('c0', 'Tag', 'string'), time, column('c2', 'Value', 'number')];
  const b = new TableBuilder(columns.map((c) => ({ id: c.id, type: c.type.value })));
  rows.forEach(([tag, local, value], i) =>
    b.pushRow(i + 2, [
      { ok: true, value: tag },
      { ok: true, value: local === null ? null : { datetime: `${local}.000Z` } },
      { ok: true, value },
    ]),
  );
  return b.finish({
    datasetId: 'd1',
    name: 'log',
    source: { fileId: 'b'.repeat(64), fileName: 'log.csv', format: 'csv' },
    columns,
    crs: null,
    geometryColumn: null,
    partial: false,
  });
}

function state(ds: Dataset, over: Partial<StepState> = {}): StepState {
  return { overlay: new Overlay(), excluded: new RowSet(ds.rowCount), steps: [], ...over };
}

function step(zone: string, by: string[] = [], id = 's1'): Step {
  return { id, seq: 5, kind: 'local_time', columnId: 'c1', zone, by };
}

function zone(name: string): TimeZone {
  const z = findZone(name);
  if (z === null) throw new Error(name);
  return z;
}

/** The instants the step gives each row, as text; '' for none. */
function instants(ds: Dataset, st: StepState): string[] {
  const view = buildWorkingView(ds, st);
  return [...view.rows()].map((r) => {
    const v = view.value(r, 'c1~utc');
    return isDateTimeCell(v) ? v.datetime.slice(0, 19) : '';
  });
}

/** Reads a list of local times with readLocalTimes, as one series unless tags are given. */
function read(times: (string | null)[], name = 'Europe/London', tags?: string[]) {
  const values: CellValue[] = times.map((t) => (t === null ? null : { datetime: `${t}.000Z` }));
  const reading = readLocalTimes(
    times.keys(),
    times.length,
    (c, r) => (c === 'c1' ? (values[r] ?? null) : (tags?.[r] ?? null)),
    { zone: zone(name), columnId: 'c1', by: tags === undefined ? [] : ['c0'] },
  );
  const utc = [...reading.utc].map((u) => (Number.isNaN(u) ? '' : new Date(u).toISOString().slice(11, 16)));
  return { reading, utc };
}

describe('reading the times the clocks repeated', () => {
  // London, 25 October 2026: at 02:00 BST the clocks went back to 01:00 GMT, so 01:00 to 01:59 came twice.
  const day = (hm: string) => `2026-10-25T${hm}:00`;

  it('reads a log in time order: the first pass is the earlier instant, the second the later', () => {
    const { reading, utc } = read(['00:30', '01:00', '01:30', '01:00', '01:30', '02:00'].map(day));
    expect(utc).toEqual(['23:30', '00:00', '00:30', '01:00', '01:30', '02:00']);
    expect([reading.read, reading.repeated, reading.later]).toEqual([6, 4, 2]);
  });

  it('reads a log written newest first the same way, from its last row', () => {
    const { utc } = read(['02:00', '01:30', '01:00', '01:30', '01:00', '00:30'].map(day));
    expect(utc).toEqual(['02:00', '01:30', '01:00', '00:30', '00:00', '23:30']);
  });

  it('reads a time equal to the one before it as the second of the pair, as a log sorted by its local times has them', () => {
    const { utc } = read(['01:00', '01:00', '01:30', '01:30'].map(day));
    expect(utc).toEqual(['00:00', '01:00', '00:30', '01:30']);
  });

  it('reads every time after the clocks are seen going back as the later instant', () => {
    const { utc } = read(['01:00', '01:15', '01:00', '01:15', '01:45'].map(day));
    expect(utc).toEqual(['00:00', '00:15', '01:00', '01:15', '01:45']);
  });

  it('reads a repeated time seen once as the earlier instant', () => {
    expect(read(['00:45', '01:30', '02:15'].map(day)).utc).toEqual(['23:45', '00:30', '02:15']);
  });

  it('reads each series on its own, however its rows are mixed with another', () => {
    const times = ['01:00', '01:00', '01:30', '01:30', '01:00', '01:00', '01:30', '01:30'].map(day);
    const tags = ['A', 'B', 'A', 'B', 'A', 'B', 'A', 'B'];
    expect(read(times, 'Europe/London', tags).utc).toEqual([
      '00:00',
      '00:00',
      '00:30',
      '00:30',
      '01:00',
      '01:00',
      '01:30',
      '01:30',
    ]);
    // Read as one series, the second row would be the second of a pair.
    expect(read(times).utc[1]).toBe('01:00');
  });

  it('skips empty times, which give no instant', () => {
    const { reading, utc } = read([day('01:00'), null, day('01:00')]);
    expect(utc).toEqual(['00:00', '', '01:00']);
    expect(reading.read).toBe(2);
  });

  it('counts the times the clocks skipped and those outside the registry, keeping the first of each', () => {
    const { reading, utc } = read([
      '2026-03-29T00:30:00',
      '2026-03-29T01:30:00',
      '1969-12-31T23:00:00',
      '2026-03-29T01:45:00',
    ]);
    expect(utc).toEqual(['00:30', '', '', '']);
    expect([reading.skipped, reading.outside]).toEqual([2, 1]);
    expect(reading.firstSkipped).toEqual({ row: 1, wall: Date.UTC(2026, 2, 29, 1, 30) });
    expect(reading.firstOutside).toEqual({ row: 2, wall: Date.UTC(1969, 11, 31, 23) });
  });

  it('reads a fixed offset the same way for every time, in any year', () => {
    const { reading, utc } = read(['2026-10-25T01:30:00', '1901-01-01T05:30:00'], 'UTC+05:30');
    expect(utc).toEqual(['20:00', '00:00']);
    expect([reading.repeated, reading.skipped, reading.outside]).toEqual([0, 0, 0]);
  });
});

describe('the local-time step', () => {
  const autumn = log([
    ['A', '2026-10-25T00:30:00', 1],
    ['A', '2026-10-25T01:30:00', 2],
    ['A', '2026-10-25T01:30:00', 3],
    ['A', '2026-10-25T02:30:00', 4],
    ['B', '2026-10-25T01:30:00', 5],
    ['B', null, 6],
  ]);

  it('replaces the column of local times with one of instants, of the same name', () => {
    const st = state(autumn, { steps: [step('Europe/London', ['c0'])] });
    const view = buildWorkingView(autumn, st);
    expect(view.schema.columns.map((c) => c.id)).toEqual(['c0', 'c1~utc', 'c2']);
    const column = view.columnSchema('c1~utc');
    expect(column.name).toBe('Time');
    expect(column.timezone).toMatchObject({ value: 'utc', source: 'user', method: 'local-time' });
    expect(column.timezone?.evidence).toBe('Read as local times in Europe/London by step s1.');
    expect(column.derivedFrom).toEqual({ column: 'c1', step: 's1' });
    expect(instants(autumn, st)).toEqual([
      '2026-10-24T23:30:00',
      '2026-10-25T00:30:00',
      '2026-10-25T01:30:00',
      '2026-10-25T02:30:00',
      '2026-10-25T00:30:00',
      '',
    ]);
  });

  it('previews what it finds: the times read, those repeated, those read as the later, and the changes', () => {
    const preview = previewStep(autumn, state(autumn), {
      kind: 'local_time',
      columnId: 'c1',
      zone: 'Europe/Jersey',
      by: ['c0'],
    });
    expect(preview.ok).toBe(true);
    expect(preview.localTime).toEqual({
      zone: 'Europe/Jersey',
      zoneId: 'Europe/London',
      registryVersion: '2026e',
      read: 5,
      repeated: 3,
      later: 1,
      changes: 1,
    });
    expect(preview.description).toBe(
      'Read Time as local times in Europe/Jersey (Europe/London), from the time zone database 2026e, each series of Tag in time order',
    );
    expect(preview.sample[1]).toEqual({
      rowId: 1,
      before: { datetime: '2026-10-25T01:30:00.000Z' },
      after: { datetime: '2026-10-25T00:30:00.000Z' },
    });
  });

  it('describes a fixed offset and a zone read as one series', () => {
    const schema = autumn.schema;
    expect(describeStep({ kind: 'local_time', columnId: 'c1', zone: 'UTC-03:30', by: [] }, schema).text).toBe(
      'Read Time as times at UTC-03:30',
    );
    expect(describeStep({ kind: 'local_time', columnId: 'c1', zone: 'Asia/Kolkata', by: [] }, schema).text).toBe(
      'Read Time as local times in Asia/Kolkata, from the time zone database 2026e',
    );
    const text = textOf(describeStep({ kind: 'local_time', columnId: 'c1', zone: 'Mars/Base', by: [] }, schema));
    expect(text.template).toBe('Read {0} as local times in {1}');
  });

  it('refuses a column, zone or series it cannot read', () => {
    const refusal = (s: Partial<Extract<Step, { kind: 'local_time' }>>, ds = autumn) => {
      const result = validateStep(
        { kind: 'local_time', columnId: 'c1', zone: 'Europe/London', by: [], ...s },
        ds.schema,
      );
      return result.ok ? null : result.error.message;
    };
    expect(refusal({})).toBeNull();
    expect(refusal({ columnId: 'c2' })).toBe(
      'Value holds number values; only date-time columns can be read as local times.',
    );
    expect(refusal({ zone: 'Europe/Londres' })).toBe('There is no time zone Europe/Londres.');
    expect(refusal({ zone: 'UTC+5:30' })).toBe('There is no time zone UTC+5:30.');
    expect(refusal({ by: ['c1'] })).toBe('Time is the time column, so it cannot also tell series apart.');
    expect(refusal({ by: ['c0', 'c0'] })).toBe('Tag is named twice as a series column.');
    expect(refusal({ by: ['c9'] })).toBe('There is no column c9 at this step.');
    const zoned = log([['A', '2026-01-01T00:00:00', 1]], { mode: 'utc', method: 'explicit-zone' });
    expect(refusal({}, zoned)).toBe('The times in Time carry their offset from UTC, so they are already instants.');
    const mixed = log([['A', '2026-01-01T00:00:00', 1]], { mode: 'naive-assumed-utc', method: 'mixed-zones' });
    expect(refusal({}, mixed)).toBe(
      'Some times in Time carry their offset from UTC and some do not, so they cannot all be read as local times.',
    );
  });

  it('refuses to read a column it has already read', () => {
    const st = state(autumn, { steps: [step('Europe/London')] });
    const preview = previewStep(autumn, st, { kind: 'local_time', columnId: 'c1~utc', zone: 'Europe/Paris', by: [] });
    expect(preview.ok).toBe(false);
    expect(preview.error?.message).toBe('Time has already been read as local times by step s1.');
    expect(
      previewStep(autumn, st, { kind: 'local_time', columnId: 'c1', zone: 'Europe/Paris', by: [] }).error?.message,
    ).toBe('There is no column c1 at this step.');
  });

  it('refuses times the clocks skipped, naming how many and the first', () => {
    const spring = log([
      ['A', '2026-03-29T00:30:00', 1],
      ['A', '2026-03-29T01:15:00', 2],
      ['A', '2026-03-29T01:45:00', 3],
      ['A', '2026-03-29T02:15:00', 4],
    ]);
    const preview = previewStep(spring, state(spring), {
      kind: 'local_time',
      columnId: 'c1',
      zone: 'Europe/London',
      by: [],
    });
    expect(preview.ok).toBe(false);
    expect(preview.error?.message).toBe(
      'Time holds times that never happened in Europe/London, whose clocks jumped forward over them: 2 in all, the first 2026-03-29 01:15:00 on row 2.',
    );
    // Kept on GMT all year, the same times are all instants.
    expect(
      previewStep(spring, state(spring), { kind: 'local_time', columnId: 'c1', zone: 'UTC+00:00', by: [] }).ok,
    ).toBe(true);
    expect(() =>
      localTimeOf(spring, state(spring), { kind: 'local_time', columnId: 'c1', zone: 'Europe/London', by: [] }),
    ).toThrow(/never happened/);
  });

  it('refuses times outside the years the registry holds for a zone, but not for a fixed offset', () => {
    const old = log([['A', '1969-07-20T20:17:00', 1]]);
    const preview = previewStep(old, state(old), {
      kind: 'local_time',
      columnId: 'c1',
      zone: 'America/Chicago',
      by: [],
    });
    expect(preview.error?.message).toBe(
      'Time holds times outside the years the time-zone registry holds for America/Chicago, 1970 to 2037 in UTC: 1 in all, the first 1969-07-20 20:17:00 on row 1.',
    );
    expect(previewStep(old, state(old), { kind: 'local_time', columnId: 'c1', zone: 'UTC-05:00', by: [] }).ok).toBe(
      true,
    );
  });

  it('leaves out excluded rows, and reads an edited time as edited', () => {
    // Without row 1, row 2's 01:30 is the first pass; an edit makes row 3's time one the clocks skipped.
    const excluded = RowSet.of(autumn.rowCount, [1]);
    const overlay = new Overlay();
    overlay.set(3, 'c1', { datetime: '2026-03-29T01:30:00.000Z' }, 9);
    const st = state(autumn, { excluded, overlay, steps: [step('Europe/London', ['c0'])] });
    expect(instants(autumn, st)).toEqual(['2026-10-24T23:30:00', '2026-10-25T00:30:00', '', '2026-10-25T00:30:00', '']);
  });

  it('gives filters after it the instants, and refuses to break a filter before it', () => {
    const filter: Step = {
      id: 's2',
      seq: 6,
      kind: 'filter',
      predicate: { column: 'c1~utc', op: 'lt', value: { datetime: '2026-10-25T01:00:00.000Z' } },
    };
    const view = buildOutputView(autumn, state(autumn, { steps: [step('Europe/London', ['c0']), filter] }));
    expect([...view.rows()]).toEqual([0, 1, 4]);
    const before: Step = { id: 's1', seq: 4, kind: 'filter', predicate: { column: 'c1', op: 'not_null' } };
    const preview = previewStep(autumn, state(autumn, { steps: [before] }), {
      kind: 'local_time',
      columnId: 'c1',
      zone: 'Europe/London',
      by: [],
    });
    expect(preview.error?.message).toBe('This step would break step s1, which uses a column it replaces.');
  });
});
