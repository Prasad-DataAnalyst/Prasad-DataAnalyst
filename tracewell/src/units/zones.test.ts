import { readFileSync } from 'node:fs';
import { EngineError, schemas } from '@tw/model';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  findZone,
  fixedOffsetMinutes,
  fixedOffsetName,
  offsetAt,
  readLocal,
  zoneChange,
  zoneChanges,
  zoneRegistry,
  zoneRegistryRange,
  ZONES_JSON,
  type LocalReading,
  type TimeZone,
} from './index';
import { loadZoneRegistry } from './zones';

const HOUR = 3_600_000;

/** Reference cases computed by Python's zoneinfo from the same release of the database. */
const CASES = JSON.parse(readFileSync(new URL('./__fixtures__/zone-cases.json', import.meta.url), 'utf8')) as {
  source: string;
  outside: string;
  cases: [string, string, string[] | 'outside'][];
};

/** A local time such as 2026-03-29T01:30:00, counted as if it were UTC. */
function wall(local: string): number {
  return Date.parse(`${local}Z`);
}

function zone(name: string): TimeZone {
  const z = findZone(name);
  if (z === null) throw new Error(`No zone ${name}`);
  return z;
}

/** A reading as the cases state it: 'outside', or the instants in order. */
function instants(r: LocalReading): string[] | 'outside' {
  switch (r.kind) {
    case 'outside':
      return 'outside';
    case 'skipped':
      return [];
    case 'unique':
      return [new Date(r.utc).toISOString()];
    case 'repeated':
      return [new Date(r.earlier).toISOString(), new Date(r.later).toISOString()];
  }
}

describe('the time-zone registry', () => {
  it('is release 2026e of the database, from 1970 to the end of 2037', () => {
    const file = zoneRegistry();
    expect(file.version).toBe('2026e');
    expect([file.zones.length, file.links.length, file.countries.length]).toEqual([312, 206, 247]);
    expect(zoneRegistryRange()).toEqual({ from: Date.UTC(1970, 0, 1), to: Date.UTC(2038, 0, 1) });
    expect(Object.isFrozen(file.zones[0]?.changes[0])).toBe(true);
    expect(schemas.zoneRegistry.safeParse(JSON.parse(ZONES_JSON)).success).toBe(true);
  });

  it('refuses a registry whose changes would make a local time three instants', () => {
    const file = JSON.parse(ZONES_JSON) as { zones: { id: string; changes: [number, number][] }[] };
    const london = file.zones.find((z) => z.id === 'Europe/London');
    const [first, second] = london?.changes ?? [];
    if (first === undefined || second === undefined) throw new Error('London has no changes');
    second[0] = first[0] + 3600;
    expect(() => loadZoneRegistry(JSON.stringify(file))).toThrow(EngineError);
    expect(() => loadZoneRegistry(JSON.stringify(file))).toThrow(/changes twice within 3600 s/);
  });
});

describe('reading a local time', () => {
  it(`agrees with every reference case (${CASES.cases.length})`, () => {
    const wrong: string[] = [];
    for (const [name, local, expected] of CASES.cases) {
      const got = instants(readLocal(zone(name), wall(local)));
      if (JSON.stringify(got) !== JSON.stringify(expected)) {
        wrong.push(`${name} ${local}: ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('covers times the clocks skip, repeat and keep once, and times outside the registry', () => {
    const kinds = new Map<string, number>();
    for (const [name, local] of CASES.cases) {
      const kind = readLocal(zone(name), wall(local)).kind;
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    expect(Object.fromEntries(kinds)).toEqual({ unique: 2386, repeated: 1286, skipped: 644, outside: 67 });
  });

  it('names the change that skipped or repeated the time', () => {
    const london = zone('Europe/London');
    const spring = readLocal(london, wall('2026-03-29T01:30:00'));
    const autumn = readLocal(london, wall('2026-10-25T01:30:00'));
    expect(spring).toEqual({ kind: 'skipped', change: expect.any(Number) as number });
    expect(autumn).toEqual({
      kind: 'repeated',
      earlier: Date.parse('2026-10-25T00:30:00Z'),
      later: Date.parse('2026-10-25T01:30:00Z'),
      change: expect.any(Number) as number,
    });
    if (spring.kind !== 'skipped' || autumn.kind !== 'repeated') throw new Error('unreachable');
    expect(zoneChange(london, spring.change)).toEqual({
      index: spring.change,
      at: Date.parse('2026-03-29T01:00:00Z'),
      before: 0,
      after: HOUR,
    });
    expect(zoneChange(london, autumn.change)).toEqual({
      index: autumn.change,
      at: Date.parse('2026-10-25T01:00:00Z'),
      before: HOUR,
      after: 0,
    });
    expect(autumn.change).toBe(spring.change + 1);
  });

  it('reads Lord Howe Island, whose clocks change by half an hour', () => {
    const lordHowe = zone('Australia/Lord_Howe');
    expect(instants(readLocal(lordHowe, wall('2026-04-05T01:45:00')))).toEqual([
      '2026-04-04T14:45:00.000Z',
      '2026-04-04T15:15:00.000Z',
    ]);
    expect(readLocal(lordHowe, wall('2026-10-04T02:15:00')).kind).toBe('skipped');
  });

  it('reads Samoa on the day it skipped, 30 December 2011', () => {
    const apia = zone('Pacific/Apia');
    expect(readLocal(apia, wall('2011-12-30T12:00:00')).kind).toBe('skipped');
    expect(instants(readLocal(apia, wall('2011-12-29T23:59:00')))).toEqual(['2011-12-30T09:59:00.000Z']);
    expect(instants(readLocal(apia, wall('2011-12-31T00:00:00')))).toEqual(['2011-12-30T10:00:00.000Z']);
  });

  it('reads every instant back from its local time, in every zone', () => {
    const ids = zoneRegistry().zones.map((z) => z.id);
    const spans = zoneRegistry().zones.map(
      (z) => Math.max(...z.offsets.map((o) => o[0])) - Math.min(...z.offsets.map((o) => o[0])),
    );
    expect(Math.max(...spans)).toBe(25 * 3600);
    const { from, to } = zoneRegistryRange();
    fc.assert(
      fc.property(
        fc.constantFrom(...ids),
        // A day and two hours from either end: no zone's offsets span more (Samoa's, -11:00 to +14:00).
        fc.integer({ min: (from + 26 * HOUR) / 1000, max: (to - 26 * HOUR) / 1000 - 1 }),
        (id, seconds) => {
          const z = zone(id);
          const utc = seconds * 1000;
          const offset = offsetAt(z, utc);
          if (offset === null) return false;
          const r = readLocal(z, utc + offset);
          if (r.kind === 'unique') return r.utc === utc;
          if (r.kind === 'repeated') return r.earlier === utc || r.later === utc;
          return false;
        },
      ),
      { numRuns: 20_000, seed: 43 },
    );
  });

  it('reads the instants either side of each change of a zone', () => {
    for (const id of ['America/Chicago', 'Pacific/Chatham', 'Antarctica/Troll', 'Africa/Casablanca']) {
      const z = zone(id);
      for (const c of zoneChanges(z, Date.UTC(1971, 0, 1), Date.UTC(2037, 0, 1))) {
        for (const utc of [c.at - 1000, c.at]) {
          const offset = offsetAt(z, utc);
          expect(offset).toBe(utc < c.at ? c.before : c.after);
          const r = readLocal(z, utc + (offset as number));
          expect(r.kind === 'unique' ? [r.utc] : r.kind === 'repeated' ? [r.earlier, r.later] : []).toContain(utc);
        }
      }
    }
  });

  it('is outside the registry when an instant the time could be is before 1970 or from 2038', () => {
    const london = zone('Europe/London');
    expect(readLocal(london, wall('1970-01-01T00:59:59')).kind).toBe('outside');
    expect(readLocal(london, wall('1970-01-01T01:00:00'))).toEqual({ kind: 'unique', utc: Date.UTC(1970, 0, 1) });
    expect(readLocal(london, wall('2037-12-31T23:59:59')).kind).toBe('unique');
    expect(readLocal(london, wall('2038-01-01T00:00:00')).kind).toBe('outside');
    expect(offsetAt(london, Date.UTC(1969, 11, 31))).toBeNull();
    expect(offsetAt(london, Date.UTC(2038, 0, 1))).toBeNull();
  });
});

describe('finding a zone', () => {
  it('finds a zone by its name or another name of it', () => {
    expect(findZone('Europe/London')).toEqual({ name: 'Europe/London', id: 'Europe/London', fixed: false });
    expect(findZone('US/Central')).toEqual({ name: 'US/Central', id: 'America/Chicago', fixed: false });
    expect(findZone('Asia/Calcutta')).toEqual({ name: 'Asia/Calcutta', id: 'Asia/Kolkata', fixed: false });
    expect(findZone('Europe/Kiev')?.id).toBe('Europe/Kyiv');
    for (const name of ['europe/london', 'London', 'Mars/Olympus_Mons', '', 'UTC', 'GMT', 'Etc/GMT+5']) {
      expect(findZone(name)).toBeNull();
    }
  });

  it('reads a link exactly as the zone it leads to', () => {
    const local = wall('2026-11-01T01:30:00');
    expect(readLocal(zone('US/Central'), local)).toEqual(readLocal(zone('America/Chicago'), local));
  });

  it('finds a fixed offset from UTC-12:00 to UTC+14:00 in quarter hours, for any year', () => {
    expect([
      fixedOffsetMinutes('UTC+00:00'),
      fixedOffsetMinutes('UTC+05:45'),
      fixedOffsetMinutes('UTC-03:30'),
      fixedOffsetMinutes('UTC+14:00'),
      fixedOffsetMinutes('UTC-12:00'),
    ]).toEqual([0, 345, -210, 840, -720]);
    for (const name of ['UTC-00:00', 'UTC+14:15', 'UTC-12:15', 'UTC+05:10', 'UTC+5:30', 'UTC+05:60', 'UTC 05:30']) {
      expect(fixedOffsetMinutes(name)).toBeNull();
      expect(findZone(name)).toBeNull();
    }
    const kathmandu = zone('UTC+05:45');
    expect(kathmandu).toEqual({ name: 'UTC+05:45', id: 'UTC+05:45', fixed: true });
    expect(readLocal(kathmandu, wall('1900-01-01T05:45:00'))).toEqual({ kind: 'unique', utc: Date.UTC(1900, 0, 1) });
    expect(readLocal(kathmandu, wall('2100-06-30T12:00:00'))).toEqual({
      kind: 'unique',
      utc: Date.UTC(2100, 5, 30, 6, 15),
    });
    expect(offsetAt(kathmandu, Date.UTC(2200, 0, 1))).toBe(345 * 60_000);
    // No instant before year 1 or after year 9999.
    expect(readLocal(kathmandu, wall('0001-01-01T05:44:59'))).toEqual({ kind: 'outside' });
    expect(readLocal(kathmandu, wall('0001-01-01T05:45:00')).kind).toBe('unique');
    expect(readLocal(zone('UTC-12:00'), wall('9999-12-31T12:00:00'))).toEqual({ kind: 'outside' });
    expect(readLocal(zone('UTC-12:00'), wall('9999-12-31T11:59:59')).kind).toBe('unique');
    expect(zoneChanges(kathmandu, 0, Date.UTC(2037, 0, 1))).toEqual([]);
  });

  it('names a fixed offset in the form it is found by', () => {
    expect([0, 345, -210, 840, -720, 60].map(fixedOffsetName)).toEqual([
      'UTC+00:00',
      'UTC+05:45',
      'UTC-03:30',
      'UTC+14:00',
      'UTC-12:00',
      'UTC+01:00',
    ]);
  });

  it('refuses a zone it did not find', () => {
    const forged: TimeZone = { name: 'Europe/London', id: 'Europe/London', fixed: false };
    expect(() => readLocal(forged, 0)).toThrow(EngineError);
  });
});

describe('the changes of a zone', () => {
  it('lists the changes between two instants, both included', () => {
    const london = zone('Europe/London');
    const at = Date.parse('2026-03-29T01:00:00Z');
    expect(
      zoneChanges(london, Date.UTC(2026, 0, 1), Date.UTC(2027, 0, 1)).map((c) => [c.at, c.before, c.after]),
    ).toEqual([
      [at, 0, HOUR],
      [Date.parse('2026-10-25T01:00:00Z'), HOUR, 0],
    ]);
    expect(zoneChanges(london, at, at).map((c) => c.at)).toEqual([at]);
    expect(zoneChanges(zone('Asia/Kolkata'), Date.UTC(1980, 0, 1), Date.UTC(2037, 0, 1))).toEqual([]);
  });

  it('refuses a change the zone has not', () => {
    expect(() => zoneChange(zone('Asia/Kolkata'), 0)).toThrow(EngineError);
    expect(() => zoneChange(zone('Europe/London'), -1)).toThrow(EngineError);
  });
});
