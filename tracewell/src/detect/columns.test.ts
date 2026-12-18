import { describe, expect, it } from 'vitest';
import { detection, type RawRow } from '@tw/model';
import { planFixture, planNamed } from './__fixtures__/sniff';
import { collectAssumptions, detectColumns, flattenHeader, type DetectOptions } from './index';

const DOT: DetectOptions = { decimalSeparator: '.', thousandsSeparator: '' };

function rows(...fields: (string | number | null)[][]): RawRow[] {
  return fields.map((f, i) => ({ srcLoc: i + 2, fields: f }));
}

describe('flattenHeader', () => {
  it('joins non-empty parts top to bottom with " / "', () => {
    expect(
      flattenHeader([
        ['Pressure', '', 'Well'],
        ['psia', 'degF', ''],
      ]),
    ).toEqual(['Pressure / psia', 'degF', 'Well']);
  });

  it('collapses a vertically merged cell repeated in both rows', () => {
    expect(flattenHeader([['Gas'], ['Gas']])).toEqual(['Gas']);
  });

  it('de-duplicates names with (2), (3)', () => {
    expect(flattenHeader([['Pressure', 'Pressure', 'Pressure']])).toEqual(['Pressure', 'Pressure (2)', 'Pressure (3)']);
  });

  it('names empty headers by position and handles ragged rows', () => {
    expect(flattenHeader([['a'], ['', '  ']])).toEqual(['a', 'Column 2']);
  });
});

describe('detectColumns', () => {
  it('numbers columns c0..cN by position and keeps the source header cells', () => {
    const plans = detectColumns(
      [
        ['Pressure', 'Well'],
        ['psia', ''],
      ],
      rows(['1.5', 'A']),
      DOT,
    );
    expect(plans.map((p) => [p.id, p.name, p.sourceIndex])).toEqual([
      ['c0', 'Pressure', 0],
      ['c1', 'Well', 1],
    ]);
    expect(plans[0]?.sourceHeader).toEqual(['Pressure', 'psia']);
    expect(plans[0]?.unit.value).toBe('psia');
  });

  it('keeps names unique after units are split off', () => {
    const plans = detectColumns([['Pressure (psia)', 'Pressure (kPa)']], rows(['1', '2']), DOT);
    expect(plans.map((p) => p.name)).toEqual(['Pressure', 'Pressure (2)']);
  });

  it('plans as many columns as the widest sample row when there is no header', () => {
    const plans = detectColumns([], rows(['1'], ['2', 'x']), DOT);
    expect(plans.map((p) => p.name)).toEqual(['Column 1', 'Column 2']);
  });

  it('reads short rows as missing values', () => {
    const plans = detectColumns([['a', 'b']], rows(['1'], ['2', '3']), DOT);
    expect(plans[1]?.type.value).toBe('integer');
  });

  it('samples at most 10,000 rows', () => {
    const sample = rows(...Array.from({ length: 10_000 }, () => ['1']), ['x'], ['y'], ['z']);
    expect(detectColumns([['n']], sample, DOT)[0]?.type).toMatchObject({ value: 'integer', confidence: 'high' });
  });

  it('adds a final geometry column for GeoJSON', () => {
    const { plans } = planFixture('geojson_wells_points_wgs84.geojson');
    const geometry = plans[plans.length - 1];
    expect(geometry).toMatchObject({ id: 'c6', name: 'geometry', sourceIndex: 6, quantity: null });
    expect(geometry?.type.value).toBe('geometry');
    expect(geometry?.role.value).toBe('geometry');
  });

  it('gives numeric columns the file decimal separator', () => {
    const { plans } = planFixture('csv_semicolon_decimalcomma_cp1252.csv');
    expect(planNamed(plans, 'Gas').decimalSeparator?.value).toBe(',');
    expect(planNamed(plans, 'Bemerkung').decimalSeparator).toBeUndefined();
  });

  it('takes the types a file declares, and infers the others from the sample', () => {
    const plans = detectColumns([['row', 'flag', 'empty', 'name']], rows([0, 1, null, 'a'], [1, 0, null, 'b']), {
      ...DOT,
      declaredTypes: ['integer', 'number', 'number', null],
    });
    expect(plans.map((p) => p.type.value)).toEqual(['integer', 'number', 'number', 'string']);
    expect(plans[1]?.type).toMatchObject({ confidence: 'high', method: 'source-format', assumed: false });
    expect(plans[1]?.decimalSeparator?.value).toBe('.');
    expect(plans[3]?.type.method).not.toBe('source-format');
  });

  it('takes the roles a file declares, and detects the others', () => {
    const plans = detectColumns([['row', 'lat', 'gas']], rows([0, 57.1, 5], [1, 57.2, 6]), {
      ...DOT,
      declaredRoles: ['id', null],
    });
    expect(plans.map((p) => p.role.value)).toEqual(['id', 'latitude', 'measure']);
    expect(plans[0]?.role).toMatchObject({
      confidence: 'high',
      method: 'source-format',
      assumed: false,
      evidence: 'The file declares what this column holds.',
    });
    expect(plans[1]?.role.method).not.toBe('source-format');
  });

  it('adopts numeric sentinels before typing, so they do not count as values', () => {
    const plans = detectColumns([['when']], rows(['2026-01-01'], ['-9999'], ['-9999'], ['2026-01-04']), DOT);
    expect(plans[0]?.type).toMatchObject({ value: 'date', confidence: 'high' });
    expect(plans[0]?.nullMarkers.value).toEqual(['-9999']);
  });

  it('reads a historian export: month-name times, states among readings, and the tag as series key', () => {
    const plans = detectColumns(
      [['Tag', 'Timestamp', 'Value']],
      rows(
        ['FIC-101.PV', '17-Dec-26 00:00:00', '12.5'],
        ['FIC-101.PV', '17-Dec-26 01:00:00', 'I/O Timeout'],
        ['FIC-101.PV', '17-Dec-26 02:00:00', '12.7'],
        ['PT-201.PV', '17-Dec-26 00:00:00', '41.2'],
        ['PT-201.PV', '17-Dec-26 01:00:00', 'Shutdown'],
        ['PT-201.PV', '17-Dec-26 02:00:00', '41.0'],
      ),
      DOT,
    );
    expect(plans.map((p) => [p.name, p.type.value, p.role.value])).toEqual([
      ['Tag', 'string', 'id'],
      ['Timestamp', 'datetime', 'time'],
      ['Value', 'number', 'measure'],
    ]);
    expect(plans[0]?.role).toMatchObject({
      confidence: 'medium',
      method: 'series-key',
      assumed: true,
      evidence: 'The name suggests a series and its values repeat beside the times in Timestamp.',
    });
    expect(plans[1]?.dateFormat).toMatchObject({ value: 'd-mon-y', method: 'two-digit-year', assumed: true });
    expect(plans[2]?.nullMarkers).toMatchObject({
      value: ['I/O Timeout', 'Shutdown'],
      confidence: 'high',
      method: 'historian-state',
    });
  });

  it('takes the finer of two series columns as the key, and only names made of series words', () => {
    const plans = detectColumns(
      [['Well', 'Meter type', 'Meter', 'Date', 'Gas']],
      rows(
        ['A-1', 'orifice', 'M1', '2026-01-01', '1'],
        ['A-1', 'orifice', 'M2', '2026-01-01', '2'],
        ['A-1', 'orifice', 'M1', '2026-01-02', '3'],
        ['A-1', 'orifice', 'M2', '2026-01-02', '4'],
      ),
      DOT,
    );
    expect(plans.map((p) => p.role.value)).toEqual(['text', 'text', 'id', 'time', 'measure']);
  });

  it('adds no series key beside an identifier, without times, or when the values never repeat', () => {
    const withId = detectColumns(
      [['well_id', 'Tag', 'Date']],
      rows(['W1', 'T', '2026-01-01'], ['W1', 'T', '2026-01-02']),
      DOT,
    );
    expect(withId.map((p) => p.role.value)).toEqual(['id', 'text', 'time']);
    const noTime = detectColumns([['Tag', 'Value']], rows(['T', '1'], ['T', '2']), DOT);
    expect(noTime.map((p) => p.role.value)).toEqual(['text', 'measure']);
    const distinct = detectColumns([['Tag', 'Date']], rows(['T1', '2026-01-01'], ['T2', '2026-01-02']), DOT);
    expect(distinct.map((p) => p.role.value)).toEqual(['text', 'time']);
  });
});

describe('detectColumns on SCADA exports (D-49)', () => {
  it('reads whole seconds or milliseconds in a time-named column as Unix times in UTC', () => {
    const plans = detectColumns(
      [['t_stamp', 'Time', 'epoch', 'Value']],
      rows(['1782864000', 1782864000000, '1782864000', '12.5'], ['1782864010', 1782864000250, '4102444799', '12.6']),
      DOT,
    );
    expect(plans.map((p) => [p.name, p.type.value, p.dateFormat?.value, p.timezone?.value, p.role.value])).toEqual([
      ['t_stamp', 'datetime', 'unix-s', 'utc', 'time'],
      ['Time', 'datetime', 'unix-ms', 'utc', 'time'],
      ['epoch', 'datetime', 'unix-s', 'utc', 'time'],
      ['Value', 'number', undefined, undefined, 'measure'],
    ]);
    expect(plans[0]?.type).toMatchObject({
      confidence: 'medium',
      method: 'unix-time',
      evidence:
        'Whole numbers in a time-named column are read as seconds since 1970-01-01 00:00 UTC (Unix time): 2026-07-01T00:00:00.000Z to 2026-07-01T00:00:10.000Z.',
    });
    expect(plans[1]?.dateFormat).toMatchObject({
      confidence: 'high',
      method: 'value-pattern',
      evidence: 'Values are whole milliseconds since 1970-01-01 00:00 UTC, from the years 1990 to 2099.',
    });
    expect(plans[1]?.timezone).toMatchObject({ confidence: 'high', method: 'unix-time', assumed: false });
  });

  it('keeps whole numbers outside 1990 to 2099, fractions, unnamed columns and those with a unit as numbers', () => {
    const plans = detectColumns(
      [['timestamp', 'time', 'Value', 'Time (s)', 'stamp']],
      rows(
        ['631151999', '1782864000.5', '1782864000', '1782864000', '1782864000'],
        ['1782864000', '1782864001.5', '1782864010', '1782864010', '4102444800'],
      ),
      DOT,
    );
    expect(plans.map((p) => [p.name, p.type.value])).toEqual([
      ['timestamp', 'integer'],
      ['time', 'number'],
      ['Value', 'integer'],
      ['Time', 'integer'],
      ['stamp', 'integer'],
    ]);
  });
});

describe('collectAssumptions', () => {
  it('lists dataset-level assumptions first, then each column’s assumed detections', () => {
    const { plans } = planFixture('csv_dates_ambiguous_and_mixed.csv');
    const extra = {
      encoding: detection('utf-8', 'high', 'bom', 'UTF-8 BOM.'),
      crs: detection({ code: 'EPSG:4326', source: 'assumed-latlon' }, 'medium', 'latlon-columns', 'Assumed.'),
    };
    const list = collectAssumptions('d1', plans, extra);
    expect(list.map((a) => [a.columnId, a.property, a.value])).toEqual([
      [null, 'crs', { code: 'EPSG:4326', source: 'assumed-latlon' }],
      ['c1', 'dateFormat', 'dmy'],
      ['c3', 'type', 'date'],
      ['c5', 'timezone', 'naive-assumed-utc'],
    ]);
    expect(list[1]).toMatchObject({ datasetId: 'd1', confidence: 'low' });
    expect(list.every((a) => a.evidence.length > 0)).toBe(true);
  });

  it('is empty when nothing is assumed', () => {
    const { plans } = planFixture('csv_pipe_delimited.csv');
    expect(collectAssumptions('d2', plans, {})).toEqual([]);
  });
});
