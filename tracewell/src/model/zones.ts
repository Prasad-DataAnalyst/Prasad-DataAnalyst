/**
 * The time-zone registry (SAD decision D-43): each time zone of the IANA Time Zone Database with
 * its offsets from UTC and the instants its clocks changed, over the years the registry holds, and
 * the database's other names that lead to one of those zones. It is one file,
 * src/units/zones-<release>.json, built by scripts/build-zones.mjs from the database's compiled
 * files and read by both engines; a new release of the database is a new file.
 */

/** An offset a zone's clocks kept: seconds east of UTC, whether it is daylight saving time, and its abbreviation. */
export type ZoneOffset = [number, boolean, string];

/** One time zone of the registry. */
export interface ZoneDef {
  /** The database's name for it, such as Europe/London. */
  id: string;
  /** The countries whose clocks follow it, as ISO 3166 codes, from the database's zone1970.tab. */
  countries: string[];
  /** The database's note on the part of those countries it covers, or ''. */
  comment: string;
  /** Every offset its clocks kept in the registry's years, in the order they were first kept. */
  offsets: ZoneOffset[];
  /** The offset (an index of `offsets`) its clocks kept at the start of the registry's years. */
  initial: number;
  /**
   * Each change of its clocks in increasing order: the instant, in seconds since
   * 1970-01-01T00:00Z, and the offset (an index of `offsets`) kept from then.
   */
  changes: [number, number][];
}

/** The registry file. */
export interface ZoneRegistryFile {
  format: 'tracewell-zones';
  /** The database's release, such as 2026e. */
  version: string;
  /** Where the registry's values come from. */
  source: string;
  /** The first instant the registry holds, such as 1970-01-01T00:00:00Z. */
  from: string;
  /** The instant after the last one it holds, such as 2038-01-01T00:00:00Z. */
  to: string;
  /** Each country a zone names: its ISO 3166 code and its name, from the database's iso3166.tab. */
  countries: [string, string][];
  zones: ZoneDef[];
  /** Each other name and the zone it leads to: [name, zone]. */
  links: [string, string][];
}

/** A zone as listTimeZones gives it (protocol 0.41). */
export interface TimeZoneInfo {
  id: string;
  countries: string[];
  comment: string;
  /** The offsets its clocks keep in the registry's last year, as the database expects them to: in order of first use. */
  offsets: ZoneOffset[];
}

/** The time zones a local-time step may name (listTimeZones, protocol 0.41, SAD decision D-43). */
export interface TimeZoneList {
  /** The release of the IANA Time Zone Database, and the SHA-256 of the registry's file. */
  version: string;
  sha256: string;
  source: string;
  /** The first instant the registry holds and the instant after its last. */
  from: string;
  to: string;
  countries: [string, string][];
  zones: TimeZoneInfo[];
  /** Each other name and the zone it leads to: [name, zone]. */
  links: [string, string][];
}
