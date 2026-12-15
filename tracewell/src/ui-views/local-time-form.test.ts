import { describe, expect, it } from 'vitest';
import {
  detection,
  type ColumnSchema,
  type LogicalType,
  type TableSchema,
  type TimeZoneList,
  type TimezoneMode,
} from '@tw/model';
import {
  FIXED_OFFSETS,
  initialLocalTime,
  localTimeColumns,
  localTimeStep,
  offsetName,
  offsetsText,
  wallText,
  withCountry,
  zoneCountries,
  zonesOf,
} from './local-time-form';

function col(
  id: string,
  name: string,
  type: LogicalType,
  role: ColumnSchema['role']['value'] = 'measure',
  zone?: { value: TimezoneMode; method: string },
): ColumnSchema {
  return {
    id,
    name,
    sourceHeader: [name],
    sourceIndex: Number(id.slice(1)),
    type: detection(type, 'high', 'test', 'test'),
    role: detection(role, 'high', 'test', 'test'),
    unit: detection<string | null>(null, 'high', 'test', 'test'),
    quantity: null,
    nullMarkers: detection<string[]>([], 'high', 'test', 'test'),
    ...(zone === undefined ? {} : { timezone: detection(zone.value, 'low', zone.method, 'test') }),
  };
}

function schema(columns: ColumnSchema[]): TableSchema {
  return {
    datasetId: 'd1',
    name: 'tags',
    source: { fileId: 'f', fileName: 'tags.csv', format: 'csv' },
    rowCount: 10,
    columns,
    crs: null,
    geometryColumn: null,
    partial: false,
  };
}

/** Three zones of the registry, as listTimeZones gives them, and a country naming none. */
const ZONES: TimeZoneList = {
  version: '2026e',
  sha256: '0'.repeat(64),
  source: 'test',
  from: '1970-01-01T00:00:00Z',
  to: '2038-01-01T00:00:00Z',
  countries: [
    ['US', 'United States'],
    ['GB', 'Britain (UK)'],
    ['AQ', 'Antarctica'],
    ['IN', 'India'],
  ],
  zones: [
    {
      id: 'Europe/London',
      countries: ['GB'],
      comment: '',
      offsets: [
        [0, false, 'GMT'],
        [3600, true, 'BST'],
      ],
    },
    {
      id: 'America/Chicago',
      countries: ['US'],
      comment: 'Central (most areas)',
      offsets: [
        [-21600, false, 'CST'],
        [-18000, true, 'CDT'],
      ],
    },
    { id: 'Asia/Kolkata', countries: ['IN'], comment: '', offsets: [[19800, false, 'IST']] },
  ],
  links: [['US/Central', 'America/Chicago']],
};

const NAIVE = { value: 'naive-assumed-utc', method: 'no-zone' } as const;

const TAGS = schema([
  col('c0', 'Tag', 'string', 'id'),
  col('c1', 'Logged', 'datetime', 'text', { value: 'utc', method: 'explicit-zone' }),
  col('c2', 'Mixed', 'datetime', 'text', { value: 'naive-assumed-utc', method: 'mixed-zones' }),
  col('c3', 'Day', 'date', 'time'),
  col('c4', 'Time', 'datetime', 'time', NAIVE),
  col('c5', 'Rate', 'number'),
  col('c6', 'Read', 'datetime', 'text', { value: 'utc', method: 'local-time' }),
]);

describe('localTimeColumns', () => {
  it('offers the date-time columns whose times name no zone, and no column mixing both kinds', () => {
    expect(localTimeColumns(TAGS).map((c) => c.name)).toEqual(['Time']);
    expect(localTimeColumns(schema([col('c0', 'At', 'datetime')])).map((c) => c.name)).toEqual(['At']);
  });
});

describe('fixed offsets', () => {
  it('writes offsets as the engines read them', () => {
    expect(offsetName(330)).toBe('UTC+05:30');
    expect(offsetName(-210)).toBe('UTC-03:30');
    expect(offsetName(0)).toBe('UTC+00:00');
    expect(offsetName(-720)).toBe('UTC-12:00');
  });

  it('lists the quarter hours from UTC-12:00 to UTC+14:00, west to east, with UTC+00:00 once', () => {
    expect(FIXED_OFFSETS).toHaveLength(105);
    expect(FIXED_OFFSETS[0]).toBe('UTC-12:00');
    expect(FIXED_OFFSETS.at(-1)).toBe('UTC+14:00');
    expect(FIXED_OFFSETS).toContain('UTC+05:45');
    expect(FIXED_OFFSETS).not.toContain('UTC-00:00');
    expect(FIXED_OFFSETS.filter((o) => o === 'UTC+00:00')).toHaveLength(1);
  });
});

describe('zones', () => {
  it('lists the countries that name a zone by name, and the zones of one', () => {
    expect(zoneCountries(ZONES).map(([, name]) => name)).toEqual(['Britain (UK)', 'India', 'United States']);
    expect(zonesOf(ZONES, '').map((z) => z.id)).toEqual(['America/Chicago', 'Asia/Kolkata', 'Europe/London']);
    expect(zonesOf(ZONES, 'GB').map((z) => z.id)).toEqual(['Europe/London']);
    expect(zonesOf(ZONES, 'FR')).toEqual([]);
  });

  it("shows a zone's offsets with their abbreviations", () => {
    const [chicago] = zonesOf(ZONES, 'US');
    expect(chicago === undefined ? '' : offsetsText(chicago)).toBe('UTC-06:00 CST, UTC-05:00 CDT');
  });
});

describe('the form', () => {
  it('starts from the time column, a series per ID column and no zone, so it records nothing yet', () => {
    const f = initialLocalTime(TAGS);
    expect(f).toEqual({ column: 'c4', mode: 'zone', country: '', zone: '', offset: 'UTC+00:00', by: ['c0'] });
    expect(f === null ? 'none' : localTimeStep(f)).toBeNull();
    expect(
      initialLocalTime(schema([col('c0', 'Logged', 'datetime', 'time', { value: 'utc', method: 'x' })])),
    ).toBeNull();
  });

  it("chooses a country's only zone, and drops a chosen zone outside the country", () => {
    const f = initialLocalTime(TAGS);
    if (f === null) throw new Error('no form');
    const gb = withCountry(f, ZONES, 'GB');
    expect(gb.zone).toBe('Europe/London');
    expect(withCountry(gb, ZONES, '').zone).toBe('Europe/London');
    expect(withCountry(gb, ZONES, 'US').zone).toBe('America/Chicago');
    expect(withCountry({ ...gb, zone: 'Asia/Kolkata' }, ZONES, 'GB').zone).toBe('Europe/London');
  });

  it('records the zone with its series, none of them the time column, or the fixed offset with none', () => {
    const f = {
      column: 'c4',
      mode: 'zone',
      country: '',
      zone: 'Europe/London',
      offset: 'UTC+05:30',
      by: ['c0', 'c4'],
    } as const;
    expect(localTimeStep({ ...f, by: [...f.by] })).toEqual({
      kind: 'local_time',
      columnId: 'c4',
      zone: 'Europe/London',
      by: ['c0'],
    });
    expect(localTimeStep({ ...f, by: [...f.by], zone: '', mode: 'fixed' })).toEqual({
      kind: 'local_time',
      columnId: 'c4',
      zone: 'UTC+05:30',
      by: [],
    });
  });
});

describe('wallText', () => {
  it('shows a time as the clocks showed it, without the Z it was read with', () => {
    expect(wallText({ datetime: '2026-10-25T01:30:00.000Z' })).toBe('2026-10-25 01:30:00');
    expect(wallText({ datetime: '2026-10-25T01:30:00.250Z' })).toBe('2026-10-25 01:30:00.250');
    expect(wallText(null)).toBe('');
  });
});
