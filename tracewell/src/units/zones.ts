/**
 * Time zones (SAD decision D-43): which instant a local time was, read from the registry of the
 * IANA Time Zone Database (zones-<release>.json, built by scripts/build-zones.mjs), or from a fixed
 * offset from UTC. The native engine (zones.rs) reads the same file the same way, and both engines'
 * tests run the reference cases that Python's zoneinfo computed (__fixtures__/zone-cases.json).
 *
 * A zone's local time is one instant, two when its clocks went back over it (the earlier and the
 * later), none when they jumped forward over it, or outside the registry's years. Every time is in
 * whole milliseconds, a local time counted as if it were UTC, so all arithmetic is exact.
 */
import { EngineError, schemas, tx, type ZoneOffset, type ZoneRegistryFile } from '@tw/model';
import zonesText from './zones-2026e.json?raw';

/** A zone, or a fixed offset, ready for reading local times. */
export interface TimeZone {
  /** The name it was found by: a zone of the registry, another name of one, or a fixed offset. */
  readonly name: string;
  /** The registry's zone that name leads to, or the fixed offset itself, such as UTC+05:30. */
  readonly id: string;
  /** True for a fixed offset from UTC, which holds for any year. */
  readonly fixed: boolean;
}

/** Which instant a local time was (each in milliseconds since 1970-01-01T00:00Z). */
export type LocalReading =
  | { kind: 'unique'; utc: number }
  /** The clocks went back over it at change `change` (an index of the zone's changes). */
  | { kind: 'repeated'; earlier: number; later: number; change: number }
  /** The clocks jumped forward over it at change `change`. */
  | { kind: 'skipped'; change: number }
  /**
   * One of the instants it could be is outside the registry's years (for a fixed offset: outside
   * the years 1 to 9999 that a date-time value can have).
   */
  | { kind: 'outside' };

/** A change of a zone's clocks: when, and the offsets before and after, in milliseconds east of UTC. */
export interface ZoneChange {
  index: number;
  at: number;
  before: number;
  after: number;
}

interface Segments {
  /** Each stretch of time with one offset: where it starts, ascending; the first is the registry's start. */
  starts: readonly number[];
  /** Its offset in milliseconds east of UTC. */
  offsets: readonly number[];
  /** The least and greatest of those offsets. */
  lo: number;
  hi: number;
}

interface Loaded {
  file: ZoneRegistryFile;
  from: number;
  to: number;
  zones: ReadonlyMap<string, Segments>;
  links: ReadonlyMap<string, string>;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const FIXED = /^UTC([+-])(\d{2}):(\d{2})$/;
/** The fixed offsets a zone name may give: UTC−12:00 to UTC+14:00 in quarter hours, as clocks have kept. */
const FIXED_MIN = -12 * 60;
const FIXED_MAX = 14 * 60;

/** The instants a date-time value can be: 0001-01-01T00:00:00.000Z to 9999-12-31T23:59:59.999Z. */
const FIRST_INSTANT = -62_135_596_800_000;
const LAST_INSTANT = 253_402_300_799_999;

const BROKEN_FIX = tx`The time-zone registry shipped with Tracewell is damaged; reinstall Tracewell or restore the file.`;

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    for (const child of Object.values(v)) deepFreeze(child);
    Object.freeze(v);
  }
  return v;
}

/** Parses and checks registry text. Throws INTERNAL when it is not a valid registry. */
export function loadZoneRegistry(text: string): Loaded {
  const parsed = schemas.zoneRegistry.safeParse(JSON.parse(text));
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new EngineError('INTERNAL', tx`The time-zone registry is invalid: ${problems}`, BROKEN_FIX);
  }
  const file = deepFreeze(parsed.data);
  const from = Date.parse(file.from);
  const to = Date.parse(file.to);
  const zones = new Map<string, Segments>();
  for (const zone of file.zones) {
    const offsetOf = (k: number): number => (zone.offsets[k] as ZoneOffset)[0] * SECOND;
    const starts = [from, ...zone.changes.map(([t]) => t * SECOND)];
    const offsets = [offsetOf(zone.initial), ...zone.changes.map(([, k]) => offsetOf(k))];
    zones.set(
      zone.id,
      Object.freeze({
        starts: Object.freeze(starts),
        offsets: Object.freeze(offsets),
        lo: Math.min(...offsets),
        hi: Math.max(...offsets),
      }),
    );
  }
  return { file, from, to, zones, links: new Map(file.links) };
}

let LOADED: Loaded | null = null;

/** The registry, parsed when first needed: a worker that never reads a local time never parses it. */
function registry(): Loaded {
  LOADED ??= loadZoneRegistry(zonesText);
  return LOADED;
}

/** Exact text of zones-2026e.json, whose SHA-256 the engines state with the registry's release. */
export const ZONES_JSON: string = zonesText;

/** The whole registry file, parsed and frozen. */
export function zoneRegistry(): ZoneRegistryFile {
  return registry().file;
}

/** The offset in minutes east of UTC that a fixed-offset name gives, or null when it is not one. */
export function fixedOffsetMinutes(name: string): number | null {
  const m = FIXED.exec(name);
  if (m === null) return null;
  const hours = Number(m[2]);
  const minutes = Number(m[3]);
  if (minutes % 15 !== 0 || minutes > 45) return null;
  const total = (m[1] === '-' ? -1 : 1) * (hours * 60 + minutes);
  if (total < FIXED_MIN || total > FIXED_MAX || (total === 0 && m[1] === '-')) return null;
  return total;
}

/** The name of a fixed offset of whole minutes, such as UTC+05:30 or UTC-03:00 (UTC+00:00 for none). */
export function fixedOffsetName(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `UTC${sign}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
}

/** What a TimeZone made by findZone reads with: its stretches of time, or its fixed offset in milliseconds. */
interface Reading {
  segments: Segments | null;
  offset: number;
}

const READINGS = new WeakMap<TimeZone, Reading>();

function made(name: string, id: string, reading: Reading): TimeZone {
  const zone: TimeZone = Object.freeze({ name, id, fixed: reading.segments === null });
  READINGS.set(zone, reading);
  return zone;
}

function readingOf(zone: TimeZone): Reading {
  const reading = READINGS.get(zone);
  if (reading === undefined) {
    throw new EngineError('INTERNAL', tx`${zone.id} was not found in the time-zone registry.`, BROKEN_FIX);
  }
  return reading;
}

/**
 * The zone a name gives: a zone of the registry (Europe/London), another name of one (US/Central,
 * which leads to America/Chicago), or a fixed offset (UTC+05:30); null for any other name.
 */
export function findZone(name: string): TimeZone | null {
  const minutes = fixedOffsetMinutes(name);
  if (minutes !== null) return made(name, name, { segments: null, offset: minutes * MINUTE });
  const loaded = registry();
  const id = loaded.links.get(name) ?? name;
  const segments = loaded.zones.get(id);
  return segments === undefined ? null : made(name, id, { segments, offset: 0 });
}

/** The last index whose start is at or before `t`, or -1. */
function lastAtOrBefore(starts: readonly number[], t: number): number {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((starts[mid] as number) <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** Which instant (or instants) the local time `wall` was in `zone`; `wall` is the local time counted as if it were UTC. */
export function readLocal(zone: TimeZone, wall: number): LocalReading {
  const { segments: s, offset: fixed } = readingOf(zone);
  if (s === null) {
    // A fixed offset holds for any year a date-time value can have.
    const utc = wall - fixed;
    return utc < FIRST_INSTANT || utc > LAST_INSTANT ? { kind: 'outside' } : { kind: 'unique', utc };
  }
  const { from, to } = registry();
  if (wall - s.hi < from || wall - s.lo >= to) return { kind: 'outside' };
  const found: number[] = [];
  let skipped = -1;
  for (let i = Math.max(lastAtOrBefore(s.starts, wall - s.hi), 0); i < s.starts.length; i++) {
    const start = s.starts[i] as number;
    if (start > wall - s.lo) break;
    const offset = s.offsets[i] as number;
    const end = i + 1 < s.starts.length ? (s.starts[i + 1] as number) : to;
    const utc = wall - offset;
    if (utc >= start && utc < end) found.push(i);
    // The clocks jumped from the offset before to this one at `start`, past the local time.
    if (i > 0 && start + (s.offsets[i - 1] as number) <= wall && wall < start + offset) skipped = i - 1;
  }
  const [first, second] = found;
  if (first === undefined) {
    if (skipped < 0) throw internal(zone, wall);
    return { kind: 'skipped', change: skipped };
  }
  if (second === undefined) return { kind: 'unique', utc: wall - (s.offsets[first] as number) };
  if (found.length > 2 || second !== first + 1) throw internal(zone, wall);
  return {
    kind: 'repeated',
    earlier: wall - (s.offsets[first] as number),
    later: wall - (s.offsets[second] as number),
    change: first,
  };
}

function internal(zone: TimeZone, wall: number): EngineError {
  return new EngineError(
    'INTERNAL',
    tx`The time-zone registry gives no single reading of ${new Date(wall).toISOString()} in ${zone.id}.`,
    BROKEN_FIX,
  );
}

/** The offset in milliseconds east of UTC that `zone` kept at the instant `utc`, or null outside the registry's years. */
export function offsetAt(zone: TimeZone, utc: number): number | null {
  const { segments: s, offset: fixed } = readingOf(zone);
  if (s === null) return fixed;
  const { from, to } = registry();
  if (utc < from || utc >= to) return null;
  return s.offsets[lastAtOrBefore(s.starts, utc)] as number;
}

/**
 * The local day the instant `utc` falls in when each of `zone`'s days starts `start` milliseconds
 * after its local midnight (SAD decision D-44): the days since 1970-01-01 of the local date the day
 * starts on, or null outside the registry's years. A day starts at the first instant whose local
 * time is its date at `start`: where the clocks jumped forward over that time, at the jump; where
 * they went back over it, at the earlier of the two.
 */
export function localDay(zone: TimeZone, utc: number, start: number): number | null {
  const { segments: s, offset: fixed } = readingOf(zone);
  if (s === null) return Math.floor((utc + fixed - start) / DAY);
  const { from, to } = registry();
  if (utc < from || utc >= to) return null;
  const i = lastAtOrBefore(s.starts, utc);
  const offset = s.offsets[i] as number;
  const wall = utc + offset;
  const day = Math.floor((wall - start) / DAY);
  if (i > 0) {
    // After the clocks went back, the local times up to the one they went back from come again: a
    // day whose start was among them began before they went back, on the clocks' first pass.
    const before = s.offsets[i - 1] as number;
    const backFrom = (s.starts[i] as number) + before;
    if (offset < before && wall < backFrom && (day + 1) * DAY + start < backFrom) return day + 1;
  }
  return day;
}

/**
 * The first instant of local day `day` when each of `zone`'s days starts `start` milliseconds after
 * its local midnight (SAD decision D-45), as localDay counts the days: the earliest instant from the
 * registry's first on that localDay places in that day or a later one, or null when no instant
 * before the registry's end is. A fixed offset's day starts at its date at `start`, in any year.
 */
export function dayStartInstant(zone: TimeZone, day: number, start: number): number | null {
  const { segments: s, offset: fixed } = readingOf(zone);
  const wall = day * DAY + start;
  if (s === null) return wall - fixed;
  const { from, to } = registry();
  // The first stretch that starts in that day or a later one: the day starts in the stretch
  // before it, or else where it starts.
  let lo = 0;
  let hi = s.starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((localDay(zone, s.starts[mid] as number, start) as number) < day) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return from;
  const next = lo < s.starts.length ? (s.starts[lo] as number) : null;
  const utc = wall - (s.offsets[lo - 1] as number);
  return utc < (next ?? to) ? utc : next;
}

/** The changes of `zone`'s clocks at instants from `from` to `to` inclusive, in order; none for a fixed offset. */
export function zoneChanges(zone: TimeZone, from: number, to: number): ZoneChange[] {
  const s = readingOf(zone).segments;
  if (s === null) return [];
  const out: ZoneChange[] = [];
  for (let i = Math.max(lastAtOrBefore(s.starts, from), 1); i < s.starts.length; i++) {
    const at = s.starts[i] as number;
    if (at > to) break;
    if (at >= from) out.push({ index: i - 1, at, before: s.offsets[i - 1] as number, after: s.offsets[i] as number });
  }
  return out;
}

/** The change `index` of `zone`'s clocks; throws for an index the zone has not. */
export function zoneChange(zone: TimeZone, index: number): ZoneChange {
  const s = readingOf(zone).segments;
  const at = s?.starts[index + 1];
  if (s === null || at === undefined || index < 0) {
    throw new EngineError('INTERNAL', tx`${zone.id} has no change ${String(index)}.`, BROKEN_FIX);
  }
  return { index, at, before: s.offsets[index] as number, after: s.offsets[index + 1] as number };
}

/**
 * A change of a zone's clocks as the clock-change check matches it (SAD decision D-47): the local
 * time it happened at, as the clocks showed it just before, counted as if UTC; the offsets before
 * and after, in milliseconds east of UTC; and the zone.
 */
export interface ClockChange {
  wall: number;
  before: number;
  after: number;
  zone: string;
}

let CHANGES: ReadonlyMap<number, readonly ClockChange[]> | null = null;

/** Every change of the registry's zones' clocks by its shift (after − before), each shift's by local time, then zone. */
function changesByShift(): ReadonlyMap<number, readonly ClockChange[]> {
  if (CHANGES !== null) return CHANGES;
  const { file, zones } = registry();
  const groups = new Map<number, ClockChange[]>();
  for (const zone of file.zones) {
    const s = zones.get(zone.id) as Segments;
    for (let i = 1; i < s.starts.length; i++) {
      const before = s.offsets[i - 1] as number;
      const after = s.offsets[i] as number;
      if (after === before) continue;
      const change = { wall: (s.starts[i] as number) + before, before, after, zone: zone.id };
      const group = groups.get(after - before);
      if (group === undefined) groups.set(after - before, [change]);
      else group.push(change);
    }
  }
  for (const group of groups.values()) {
    group.sort((a, b) => a.wall - b.wall || (a.zone < b.zone ? -1 : a.zone > b.zone ? 1 : 0));
  }
  CHANGES = groups;
  return groups;
}

/**
 * The changes of clocks by `shift` milliseconds (after − before) whose local time is after `from`
 * and at or before `to`, both local times counted as if UTC; in order of local time, then zone.
 */
export function clockChangesBetween(shift: number, from: number, to: number): readonly ClockChange[] {
  const group = changesByShift().get(shift);
  if (group === undefined) return [];
  let lo = 0;
  let hi = group.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((group[mid] as ClockChange).wall > from) hi = mid;
    else lo = mid + 1;
  }
  const out: ClockChange[] = [];
  for (let i = lo; i < group.length && (group[i] as ClockChange).wall <= to; i++) out.push(group[i] as ClockChange);
  return out;
}

/** An offset from UTC in milliseconds as UTC+01:00 or UTC-00:44:30, its seconds written only when it has some. */
export function utcOffsetName(ms: number): string {
  const sign = ms < 0 ? '-' : '+';
  const total = Math.abs(ms) / SECOND;
  const two = (n: number): string => String(n).padStart(2, '0');
  const hm = `UTC${sign}${two(Math.floor(total / 3600))}:${two(Math.floor(total / 60) % 60)}`;
  return total % 60 === 0 ? hm : `${hm}:${two(total % 60)}`;
}

/** The first instant the registry holds and the instant after its last, in milliseconds. */
export function zoneRegistryRange(): { from: number; to: number } {
  const { from, to } = registry();
  return { from, to };
}
