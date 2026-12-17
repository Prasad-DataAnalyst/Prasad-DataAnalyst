import { readFileSync } from 'node:fs';
import { EngineError, schemas } from '@tw/model';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  clockChangesBetween,
  dayStartInstant,
  findZone,
  fixedOffsetMinutes,
  fixedOffsetName,
  localDay,
  offsetAt,
  readLocal,
  utcOffsetName,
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

describe('the changes of every zone, by how far the clocks move', () => {
  it('finds the changes by a shift at local times after one time and up to another', () => {
    const found = clockChangesBetween(HOUR, wall('2026-03-29T00:00:00'), wall('2026-03-29T01:00:00'));
    expect(found.map((c) => c.zone)).toEqual([
      'Atlantic/Canary',
      'Atlantic/Faroe',
      'Atlantic/Madeira',
      'Europe/Dublin',
      'Europe/Lisbon',
      'Europe/London',
    ]);
    for (const c of found) expect([c.wall, c.before, c.after]).toEqual([wall('2026-03-29T01:00:00'), 0, HOUR]);
    expect(clockChangesBetween(HOUR, wall('2026-03-29T01:00:00'), wall('2026-03-29T01:59:59'))).toEqual([]);
    expect(
      clockChangesBetween(-HOUR, wall('2026-10-25T01:00:00'), wall('2026-10-25T02:00:00')).map((c) => c.zone),
    ).toContain('Europe/London');
    expect(clockChangesBetween(7 * 60_000, Date.UTC(1970, 0, 1), Date.UTC(2038, 0, 1))).toEqual([]);
  });

  it('holds each change of each zone from 2020 to 2030 once, at its local time', () => {
    for (const { id } of zoneRegistry().zones) {
      for (const c of zoneChanges(zone(id), Date.UTC(2020, 0, 1), Date.UTC(2031, 0, 1))) {
        if (c.after === c.before) continue;
        const local = c.at + c.before;
        const mine = clockChangesBetween(c.after - c.before, local - 1, local).filter((x) => x.zone === id);
        expect(mine, `${id} ${new Date(c.at).toISOString()}`).toEqual([
          { wall: local, before: c.before, after: c.after, zone: id },
        ]);
      }
    }
  });

  it('names an offset as a fixed offset is named, with its seconds when it has some', () => {
    expect(utcOffsetName(0)).toBe('UTC+00:00');
    expect(utcOffsetName(5.5 * HOUR)).toBe('UTC+05:30');
    expect(utcOffsetName(-3.5 * HOUR)).toBe('UTC-03:30');
    expect(utcOffsetName(-(44 * 60 + 30) * 1000)).toBe('UTC-00:44:30');
    expect(utcOffsetName(14 * HOUR)).toBe(fixedOffsetName(14 * 60));
  });
});

describe('the local day an instant falls in', () => {
  const DAY = 24 * HOUR;
  /** A date as days since 1970-01-01. */
  const day = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY;
  const at = (iso: string) => Date.parse(iso);

  it('starts each day at an hour of the local day, and names it by the date it starts on', () => {
    const london = zone('Europe/London');
    // A production day from 06:00: 05:00Z in summer, 06:00Z in winter.
    expect(localDay(london, at('2026-07-01T04:59:59.999Z'), 6 * HOUR)).toBe(day('2026-06-30'));
    expect(localDay(london, at('2026-07-01T05:00:00Z'), 6 * HOUR)).toBe(day('2026-07-01'));
    expect(localDay(london, at('2026-12-01T05:59:59.999Z'), 6 * HOUR)).toBe(day('2026-11-30'));
    expect(localDay(london, at('2026-12-01T06:00:00Z'), 6 * HOUR)).toBe(day('2026-12-01'));
    // From midnight, the local date: 23:30Z on 1 July is 00:30 on 2 July in London.
    expect(localDay(london, at('2026-07-01T23:30:00Z'), 0)).toBe(day('2026-07-02'));
    // The day after the clocks went back has 25 hours: 05:00Z on 24 October to 06:00Z on the 25th.
    expect(localDay(london, at('2026-10-25T05:59:59.999Z'), 6 * HOUR)).toBe(day('2026-10-24'));
    expect(localDay(london, at('2026-10-25T06:00:00Z'), 6 * HOUR)).toBe(day('2026-10-25'));
  });

  it('starts a day the clocks jumped over at the jump, and one they went back over at the earlier time', () => {
    const london = zone('Europe/London');
    // 29 March 2026: at 01:00Z the clocks jumped from 01:00 GMT to 02:00 BST, over 01:30.
    const jump = at('2026-03-29T01:00:00Z');
    expect(localDay(london, jump - 1, 1.5 * HOUR)).toBe(day('2026-03-28'));
    expect(localDay(london, jump, 1.5 * HOUR)).toBe(day('2026-03-29'));
    // 25 October 2026: at 01:00Z they went back from 02:00 BST to 01:00 GMT, so a day from 01:00
    // starts at 01:00 BST (00:00Z) and runs on through 01:00 GMT.
    expect(localDay(london, at('2026-10-24T23:59:59.999Z'), HOUR)).toBe(day('2026-10-24'));
    expect(localDay(london, at('2026-10-25T00:00:00Z'), HOUR)).toBe(day('2026-10-25'));
    expect(localDay(london, at('2026-10-25T01:30:00Z'), HOUR)).toBe(day('2026-10-25'));
    // Troll's clocks went back two hours at 01:00Z, from 03:00 to 01:00: a day from 02:00 began
    // at 00:00Z, so 01:30 on the second pass is in it although 01:30 is before 02:00.
    const troll = zone('Antarctica/Troll');
    expect(localDay(troll, at('2026-10-24T23:59:59.999Z'), 2 * HOUR)).toBe(day('2026-10-24'));
    expect(localDay(troll, at('2026-10-25T00:00:00Z'), 2 * HOUR)).toBe(day('2026-10-25'));
    expect(localDay(troll, at('2026-10-25T01:30:00Z'), 2 * HOUR)).toBe(day('2026-10-25'));
    expect(localDay(troll, at('2026-10-25T02:00:00Z'), 2 * HOUR)).toBe(day('2026-10-25'));
  });

  it('counts days at a fixed offset for any year, and in a zone only within the registry', () => {
    const minus = zone('UTC-03:30');
    expect(localDay(minus, at('1900-01-01T09:29:59.999Z'), 6 * HOUR)).toBe(day('1899-12-31'));
    expect(localDay(minus, at('1900-01-01T09:30:00Z'), 6 * HOUR)).toBe(day('1900-01-01'));
    const london = zone('Europe/London');
    const { from, to } = zoneRegistryRange();
    expect(localDay(london, from - 1, 0)).toBeNull();
    expect(localDay(london, from, 0)).toBe(0);
    expect(localDay(london, to - 1, 6 * HOUR)).toBe(day('2037-12-31'));
    expect(localDay(london, to, 0)).toBeNull();
  });

  it('agrees with the first instant each day starts at, around every change of every zone from 2020 to 2030', () => {
    /** The first instant whose local time is `d` at `start`: the jump, or the earlier of two. */
    const startOf = (z: TimeZone, d: number, start: number): number | null => {
      const r = readLocal(z, d * DAY + start);
      switch (r.kind) {
        case 'unique':
          return r.utc;
        case 'repeated':
          return r.earlier;
        case 'skipped':
          return zoneChange(z, r.change).at;
        case 'outside':
          return null;
      }
    };
    const wrong: string[] = [];
    let checked = 0;
    for (const info of zoneRegistry().zones) {
      const z = zone(info.id);
      for (const c of zoneChanges(z, Date.UTC(2020, 0, 1), Date.UTC(2031, 0, 1))) {
        for (const dt of [-3 * HOUR, -HOUR, -1, 0, 1, HOUR / 2, HOUR, 2 * HOUR, 3 * HOUR]) {
          const t = c.at + dt;
          for (const h of [0, 1, 2, 3, 4, 5, 6, 9, 12, 23]) {
            const d = localDay(z, t, h * HOUR);
            const begins = d === null ? null : startOf(z, d, h * HOUR);
            const next = d === null ? null : startOf(z, d + 1, h * HOUR);
            if (d === null || begins === null || next === null) {
              wrong.push(`${info.id} ${new Date(t).toISOString()} from ${h}:00: no day`);
            } else if (!(begins <= t && t < next)) {
              wrong.push(`${info.id} ${new Date(t).toISOString()} from ${h}:00: day ${d}`);
            }
            checked++;
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(50_000);
  });
});

describe('the first instant of a local day', () => {
  const DAY = 24 * HOUR;
  const day = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY;
  const at = (iso: string) => Date.parse(iso);

  it('is where localDay turns to the day, around every change of every zone the registry holds', () => {
    const { from, to } = zoneRegistryRange();
    const wrong: string[] = [];
    let checked = 0;
    for (const info of zoneRegistry().zones) {
      const z = zone(info.id);
      for (const c of zoneChanges(z, from, to)) {
        for (const h of [0, 2, 6, 23]) {
          const around = localDay(z, c.at, h * HOUR) as number;
          for (const d of [around - 1, around, around + 1]) {
            const t = dayStartInstant(z, d, h * HOUR);
            const ok =
              t !== null &&
              (localDay(z, t, h * HOUR) as number) >= d &&
              (t === from || (localDay(z, t - 1, h * HOUR) as number) < d);
            if (!ok) wrong.push(`${info.id} day ${d} from ${h}:00: ${t === null ? 'none' : new Date(t).toISOString()}`);
            checked++;
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(100_000);
  });

  it('starts a day at the jump when the clocks jumped over its start, and leaves a day they skipped empty', () => {
    const london = zone('Europe/London');
    expect(dayStartInstant(london, day('2026-07-01'), 6 * HOUR)).toBe(at('2026-07-01T05:00:00Z'));
    expect(dayStartInstant(london, day('2026-03-29'), 1.5 * HOUR)).toBe(at('2026-03-29T01:00:00Z'));
    expect(dayStartInstant(london, day('2026-10-25'), HOUR)).toBe(at('2026-10-25T00:00:00Z'));
    // Samoa skipped 30 December 2011: its clocks went from 23:59:59 on the 29th, at UTC−10, to
    // 00:00 on the 31st, at UTC+14, so the 30th starts where the 31st does and holds no time.
    const apia = zone('Pacific/Apia');
    expect(dayStartInstant(apia, day('2011-12-30'), 0)).toBe(at('2011-12-30T10:00:00Z'));
    expect(dayStartInstant(apia, day('2011-12-31'), 0)).toBe(at('2011-12-30T10:00:00Z'));
  });

  it("holds at the registry's edges, and for a fixed offset in any year", () => {
    const { from, to } = zoneRegistryRange();
    // Kiritimati keeps UTC+14: its 1 January 2038 starts on 31 December 2037 in UTC, within the
    // registry, although some offset it once kept would put that local time after its end.
    const kiritimati = zone('Pacific/Kiritimati');
    expect(dayStartInstant(kiritimati, day('2038-01-01'), 0)).toBe(at('2037-12-31T10:00:00Z'));
    expect(dayStartInstant(kiritimati, day('2038-01-02'), 0)).toBeNull();
    expect(dayStartInstant(zone('Europe/London'), day('1960-01-01'), 0)).toBe(from);
    expect(dayStartInstant(zone('America/Chicago'), day('2038-01-01'), 0)).toBeNull();
    expect(to).toBe(at('2038-01-01T00:00:00Z'));
    expect(dayStartInstant(zone('UTC-03:30'), day('1900-01-01'), 6 * HOUR)).toBe(at('1900-01-01T09:30:00Z'));
  });
});
