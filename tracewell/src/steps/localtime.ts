/**
 * Local time (SAD decision D-43): a column of times kept without their offset from UTC, read as
 * the local times of a time zone: a zone of the IANA Time Zone Database, another name of one, or a
 * fixed offset from UTC. A working step, as a conversion is: its column of instants replaces the
 * column it reads, before every filter, so the checks, filters and resamples see instants. The
 * native engine (localtime.rs) follows the same rules in the same order, with the same messages.
 *
 * A time the zone's clocks showed once is that instant. A time they showed twice, in the hour they
 * went back, is told apart by the order of the rows. Each series (the rows with the same values in
 * the series columns) is read in time order: the order of its rows, or the reverse when its last
 * time is before its first. Among its times that one going back of the clocks repeated, a time
 * before one already read starts the second pass, and from then on every time is the later
 * instant; a time equal to the latest already read is the second of a pair, so the later; any
 * other is the earlier. A time the clocks skipped, or one outside the years the registry holds, is
 * refused when the step is previewed or applied, and is empty if an edit makes one afterwards.
 */
import {
  EngineError,
  canonicalCell,
  canonicalJson,
  isDateTimeCell,
  tx,
  typeWord,
  type CellValue,
  type ColumnId,
  type ColumnSchema,
  type LocalTimeSummary,
  type Msg,
  type RowId,
  type StepId,
  type StepInput,
  type TableSchema,
} from '@tw/model';
import type { DerivedColumn, View } from '@tw/table';
import { findZone, readLocal, zoneChanges, zoneRegistry, zoneRegistryRange, type TimeZone } from '@tw/units';

export type LocalTimeStep = Extract<StepInput, { kind: 'local_time' }>;

/** What the step needs: the column it reads, the zone and the series columns. */
export interface LocalTimePlan {
  source: ColumnSchema;
  zone: TimeZone;
  by: ColumnSchema[];
}

/** What reading the times gives: each row's instant (NaN for none) and what was found. */
export interface LocalTimeReading {
  utc: Float64Array;
  /** Times read as one instant or as one of two. */
  read: number;
  repeated: number;
  later: number;
  skipped: number;
  outside: number;
  /** The first row (in row order) whose time was skipped, or outside the registry, and that time. */
  firstSkipped: { row: RowId; wall: number } | null;
  firstOutside: { row: RowId; wall: number } | null;
  /** The earliest and latest instants read; NaN when none was. */
  earliest: number;
  latest: number;
}

function invalid(message: string | Msg, fix: string | Msg): EngineError {
  return new EngineError('INVALID_INPUT', message, fix);
}

function findColumn(schema: TableSchema, id: ColumnId): ColumnSchema {
  const c = schema.columns.find((x) => x.id === id);
  if (c === undefined) {
    throw new EngineError('NOT_FOUND', tx`There is no column ${id} at this step.`, tx`Choose a listed column.`);
  }
  return c;
}

/** The column ID the step gives the column of instants that replaces the one it reads. */
export function localTimeColumnId(columnId: ColumnId): ColumnId {
  return `${columnId}~utc`;
}

/** The detection method a step records on the column it makes. */
const METHOD = 'local-time';

/** Checks a local-time step against the working view so far (validateStep). */
export function localTimePlanFor(s: LocalTimeStep, schema: TableSchema): LocalTimePlan {
  const source = findColumn(schema, s.columnId);
  if (source.type.value !== 'datetime') {
    throw invalid(
      tx`${source.name} holds ${typeWord(source.type.value)} values; only date-time columns can be read as local times.`,
      tx`Choose a date-time column, or change the column type first.`,
    );
  }
  const tz = source.timezone;
  if (tz?.method === METHOD && source.derivedFrom !== undefined) {
    throw invalid(
      tx`${source.name} has already been read as local times by step ${source.derivedFrom.step}.`,
      tx`Remove that step first to read the times in another zone.`,
    );
  }
  if (tz !== undefined && tz.value !== 'naive-assumed-utc' && tz.overriddenBy !== undefined) {
    throw invalid(
      tx`The time zone of ${source.name} was set to ${tz.value} in audit entry ${String(tz.overriddenBy)}, so its times are already instants.`,
      tx`Set its time zone back to naive-assumed-utc first, then read its times as local times.`,
    );
  }
  if (tz !== undefined && tz.value !== 'naive-assumed-utc') {
    throw invalid(
      tx`The times in ${source.name} carry their offset from UTC, so they are already instants.`,
      tx`Choose a column whose times name no time zone.`,
    );
  }
  if (tz?.method === 'mixed-zones') {
    throw invalid(
      tx`Some times in ${source.name} carry their offset from UTC and some do not, so they cannot all be read as local times.`,
      tx`Correct the source so that its times all carry their offset or all name no zone, then import it again.`,
    );
  }
  const zone = typeof s.zone === 'string' ? findZone(s.zone) : null;
  if (zone === null) {
    throw invalid(
      tx`There is no time zone ${String(s.zone)}.`,
      tx`Choose a listed time zone, or a fixed offset from UTC such as UTC+05:30.`,
    );
  }
  if (!Array.isArray(s.by) || s.by.some((b) => typeof b !== 'string')) {
    throw invalid(
      tx`The series columns are not a list of column IDs.`,
      tx`Give the columns that tell series apart, or none.`,
    );
  }
  const by: ColumnSchema[] = [];
  for (const id of s.by) {
    const c = findColumn(schema, id);
    if (c.id === source.id) {
      throw invalid(
        tx`${c.name} is the time column, so it cannot also tell series apart.`,
        tx`Choose other series columns.`,
      );
    }
    if (by.some((b) => b.id === c.id)) {
      throw invalid(tx`${c.name} is named twice as a series column.`, tx`Name each series column once.`);
    }
    by.push(c);
  }
  return { source, zone, by };
}

/** How a step names its zone: the zone, or the other name and the zone it leads to. */
export function zoneText(zone: TimeZone): string {
  return zone.name === zone.id ? zone.id : `${zone.name} (${zone.id})`;
}

/**
 * Reads the times of `columnId` in `rows` (in row order) as local times of `zone`, telling the
 * times the clocks repeated apart by the order of each series. `rowCount` sizes the result.
 */
export function readLocalTimes(
  rows: Iterable<RowId>,
  rowCount: number,
  get: (c: ColumnId, r: RowId) => CellValue,
  plan: Pick<LocalTimePlan, 'zone'> & { columnId: ColumnId; by: readonly ColumnId[] },
): LocalTimeReading {
  const out: LocalTimeReading = {
    utc: new Float64Array(rowCount).fill(Number.NaN),
    read: 0,
    repeated: 0,
    later: 0,
    skipped: 0,
    outside: 0,
    firstSkipped: null,
    firstOutside: null,
    earliest: Number.NaN,
    latest: Number.NaN,
  };
  const instant = (r: RowId, u: number) => {
    out.utc[r] = u;
    out.read++;
    if (Number.isNaN(out.earliest) || u < out.earliest) out.earliest = u;
    if (Number.isNaN(out.latest) || u > out.latest) out.latest = u;
  };
  const fixed = plan.zone.fixed;
  /** Each series' first and last time in row order, by its key. */
  const ends = new Map<string, { first: number; last: number }>();
  /** The repeated times of each series and change: rows, times and their two instants, in row order. */
  const groups = new Map<string, { series: string; rows: RowId[]; walls: number[]; pairs: [number, number][] }>();
  for (const r of rows) {
    const v = get(plan.columnId, r);
    if (!isDateTimeCell(v)) continue;
    const wall = Date.parse(v.datetime);
    const series = fixed ? '' : canonicalJson(plan.by.map((c) => canonicalCell(get(c, r))));
    if (!fixed) {
      const end = ends.get(series);
      if (end === undefined) ends.set(series, { first: wall, last: wall });
      else end.last = wall;
    }
    const reading = readLocal(plan.zone, wall);
    switch (reading.kind) {
      case 'unique':
        instant(r, reading.utc);
        break;
      case 'repeated': {
        const key = `${series}\u0000${reading.change}`;
        let group = groups.get(key);
        if (group === undefined) {
          group = { series, rows: [], walls: [], pairs: [] };
          groups.set(key, group);
        }
        group.rows.push(r);
        group.walls.push(wall);
        group.pairs.push([reading.earlier, reading.later]);
        break;
      }
      case 'skipped':
        out.skipped++;
        out.firstSkipped ??= { row: r, wall };
        break;
      case 'outside':
        out.outside++;
        out.firstOutside ??= { row: r, wall };
        break;
    }
  }
  for (const group of groups.values()) {
    const end = ends.get(group.series) as { first: number; last: number };
    const n = group.rows.length;
    const descending = end.last < end.first;
    let latest = Number.NEGATIVE_INFINITY;
    let secondPass = false;
    for (let k = 0; k < n; k++) {
      const i = descending ? n - 1 - k : k;
      const wall = group.walls[i] as number;
      if (wall < latest) secondPass = true;
      const later = secondPass || wall === latest;
      const [earlierUtc, laterUtc] = group.pairs[i] as [number, number];
      out.repeated++;
      if (later) out.later++;
      instant(group.rows[i] as RowId, later ? laterUtc : earlierUtc);
      if (wall > latest) latest = wall;
    }
  }
  return out;
}

/** A local time as messages write it: 2026-03-29 01:30:00. */
export function localText(wall: number): string {
  return new Date(wall).toISOString().slice(0, 19).replace('T', ' ');
}

/** The years the registry holds, as messages write them: 1970 and 2037. */
export function registryYears(): [string, string] {
  const { from, to } = zoneRegistryRange();
  return [String(new Date(from).getUTCFullYear()), String(new Date(to - 1).getUTCFullYear())];
}

/** Refuses a reading with times the zone's clocks skipped, or times outside the years it can read. */
export function requireReadable(reading: LocalTimeReading, plan: LocalTimePlan): void {
  const name = plan.source.name;
  const zone = zoneText(plan.zone);
  const skipped = reading.firstSkipped;
  if (skipped !== null) {
    throw invalid(
      tx`${name} holds times that never happened in ${zone}, whose clocks jumped forward over them: ${String(reading.skipped)} in all, the first ${localText(skipped.wall)} on row ${String(skipped.row + 1)}.`,
      tx`Choose the zone the times were kept in, or a fixed offset such as UTC+01:00 if the clocks were never changed; or exclude those rows.`,
    );
  }
  const outside = reading.firstOutside;
  if (outside !== null) {
    const [first, last] = registryYears();
    throw plan.zone.fixed
      ? invalid(
          tx`${name} holds times that at ${zone} would be before the year 1 or after the year 9999: ${String(reading.outside)} in all, the first ${localText(outside.wall)} on row ${String(outside.row + 1)}.`,
          tx`Exclude those rows.`,
        )
      : invalid(
          tx`${name} holds times outside the years the time-zone registry holds for ${zone}, ${first} to ${last} in UTC: ${String(reading.outside)} in all, the first ${localText(outside.wall)} on row ${String(outside.row + 1)}.`,
          tx`Choose a fixed offset such as UTC+01:00, which holds for any year, or exclude those rows.`,
        );
  }
}

/** Reads the step's times in the working view before it, as the column it makes will. */
export function readLocalTimesOf(view: View, s: LocalTimeStep, plan: LocalTimePlan): LocalTimeReading {
  return readLocalTimes(view.rows(), view.dataset.rowCount, (c, r) => view.value(r, c), {
    zone: plan.zone,
    columnId: s.columnId,
    by: s.by,
  });
}

/** What the step makes of the times, as previews, results and the audit log state it. */
export function localTimeSummary(reading: LocalTimeReading, plan: LocalTimePlan): LocalTimeSummary {
  const changes = Number.isNaN(reading.earliest) ? 0 : zoneChanges(plan.zone, reading.earliest, reading.latest).length;
  return {
    zone: plan.zone.name,
    zoneId: plan.zone.id,
    registryVersion: zoneRegistry().version,
    read: reading.read,
    repeated: reading.repeated,
    later: reading.later,
    changes,
  };
}

/**
 * The column of instants that replaces the one the step reads. Its values come from one reading of
 * every row of `before` (the working view before the step), made when a value is first asked for.
 */
export function localTimeDerived(
  step: LocalTimeStep & { id: StepId },
  plan: LocalTimePlan,
  before: View,
): DerivedColumn {
  let utc: Float64Array | null = null;
  const schema: ColumnSchema = {
    ...plan.source,
    id: localTimeColumnId(plan.source.id),
    timezone: {
      value: 'utc',
      confidence: 'high',
      assumed: false,
      source: 'user',
      method: METHOD,
      evidence: `Read as local times in ${zoneText(plan.zone)} by step ${step.id}.`,
    },
    derivedFrom: { column: plan.source.id, step: step.id },
  };
  return {
    schema,
    reads: [plan.source.id, ...plan.by.map((c) => c.id)],
    compute: (_get, r) => {
      utc ??= readLocalTimesOf(before, step, plan).utc;
      const u = utc[r];
      return u === undefined || Number.isNaN(u) ? null : { datetime: new Date(u).toISOString() };
    },
  };
}

/** The step in plain language, with its template for the interface to translate. */
export function describeLocalTime(s: LocalTimeStep, schema: TableSchema): Msg {
  const name = schema.columns.find((c) => c.id === s.columnId)?.name ?? s.columnId;
  let plan: LocalTimePlan;
  try {
    plan = localTimePlanFor(s, schema);
  } catch {
    return tx`Read ${name} as local times in ${String(s.zone)}`;
  }
  if (plan.zone.fixed) return tx`Read ${name} as times at ${plan.zone.id}`;
  const zone = zoneText(plan.zone);
  const version = zoneRegistry().version;
  if (plan.by.length === 0) return tx`Read ${name} as local times in ${zone}, from the time zone database ${version}`;
  const series = plan.by.map((c) => c.name).join(', ');
  return tx`Read ${name} as local times in ${zone}, from the time zone database ${version}, each series of ${series} in time order`;
}
