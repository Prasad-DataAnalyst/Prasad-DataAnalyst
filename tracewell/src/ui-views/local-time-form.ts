/**
 * The local-time dialog's form (SAD decision D-43), turned into the step it records. Pure, so the
 * dialog and the tests share its rules: the columns offered are the date-time columns whose times
 * name no time zone, the zones are the registry's as listTimeZones gives them, narrowed by country,
 * and the fixed offsets run from UTC−12:00 to UTC+14:00 in quarter hours, as the engines accept.
 */
import type { CellValue, ColumnId, ColumnSchema, StepInput, TableSchema, TimeZoneInfo, TimeZoneList } from '@tw/model';

export interface LocalTimeForm {
  column: ColumnId;
  /** Whether the times were kept in a zone of the registry or at a fixed offset from UTC. */
  mode: 'zone' | 'fixed';
  /** The country whose zones are offered, or '' for every zone. */
  country: string;
  /** The zone chosen, or '' until one is. */
  zone: string;
  /** The fixed offset chosen, such as UTC+05:30. */
  offset: string;
  /** The columns whose values tell series apart. */
  by: ColumnId[];
}

/**
 * The date-time columns whose times name no time zone: the ones a local-time step can read. Times
 * that carry Z or an offset are instants already, and a column mixing both kinds is refused.
 */
export function localTimeColumns(schema: TableSchema): ColumnSchema[] {
  return schema.columns.filter(
    (c) =>
      c.type.value === 'datetime' &&
      (c.timezone === undefined || (c.timezone.value === 'naive-assumed-utc' && c.timezone.method !== 'mixed-zones')),
  );
}

/** The name of a fixed offset of whole minutes east of UTC, as the engines write it: UTC+05:30, UTC-03:00, UTC+00:00. */
export function offsetName(minutes: number): string {
  const abs = Math.abs(minutes);
  const two = (n: number) => String(n).padStart(2, '0');
  return `UTC${minutes < 0 ? '-' : '+'}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
}

/** The fixed offsets the engines accept, from west to east: UTC-12:00 to UTC+14:00 in quarter hours. */
export const FIXED_OFFSETS: readonly string[] = Array.from({ length: (26 * 60) / 15 + 1 }, (_, i) =>
  offsetName(-12 * 60 + i * 15),
);

const byName = new Intl.Collator('en').compare;

/** The countries that name at least one zone, as [code, name], sorted by name. */
export function zoneCountries(list: TimeZoneList): [string, string][] {
  const named = new Set(list.zones.flatMap((z) => z.countries));
  return list.countries.filter(([code]) => named.has(code)).sort((a, b) => byName(a[1], b[1]));
}

/** The zones of a country, or every zone for '', sorted by name. */
export function zonesOf(list: TimeZoneList, country: string): TimeZoneInfo[] {
  return list.zones.filter((z) => country === '' || z.countries.includes(country)).sort((a, b) => byName(a.id, b.id));
}

/** The offsets a zone keeps, as its option shows them: UTC+00:00 GMT, UTC+01:00 BST. */
export function offsetsText(z: TimeZoneInfo): string {
  return z.offsets.map(([seconds, , abbreviation]) => `${offsetName(seconds / 60)} ${abbreviation}`).join(', ');
}

/**
 * Where the form starts: the column with the time role among those it can read, else the first;
 * one series per ID column, as a resample starts; and no zone yet, since a wrong zone would move
 * every time without a trace of doubt. Null when no column can be read.
 */
export function initialLocalTime(schema: TableSchema): LocalTimeForm | null {
  const columns = localTimeColumns(schema);
  const column = columns.find((c) => c.role.value === 'time') ?? columns[0];
  if (column === undefined) return null;
  const by = schema.columns.filter((c) => c.id !== column.id && c.role.value === 'id').map((c) => c.id);
  return { column: column.id, mode: 'zone', country: '', zone: '', offset: 'UTC+00:00', by };
}

/**
 * A form after choosing a country: its only zone is chosen, and a chosen zone outside it is dropped.
 * The local-time and resample forms pick zones alike.
 */
export function withCountry<F extends { country: string; zone: string }>(f: F, list: TimeZoneList, country: string): F {
  const zones = zonesOf(list, country);
  const only = zones.length === 1 ? (zones[0] as TimeZoneInfo).id : '';
  const kept = zones.some((z) => z.id === f.zone) ? f.zone : only;
  return { ...f, country, zone: kept };
}

/**
 * The step the form records; null until a zone is chosen. At a fixed offset no time repeats, so
 * the series columns, which only order repeated times, are not recorded.
 */
export function localTimeStep(f: LocalTimeForm): StepInput | null {
  if (f.mode === 'fixed') return { kind: 'local_time', columnId: f.column, zone: f.offset, by: [] };
  if (f.zone === '') return null;
  return { kind: 'local_time', columnId: f.column, zone: f.zone, by: f.by.filter((id) => id !== f.column) };
}

/** A time as the clocks showed it: the stored value without the Z it was read with, since it named no zone. */
export function wallText(v: CellValue): string {
  if (v !== null && typeof v === 'object' && 'datetime' in v)
    return v.datetime.replace(/(\.000)?Z$/, '').replace('T', ' ');
  return '';
}
