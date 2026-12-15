/**
 * The time zones a local-time step may name, as listTimeZones gives them (protocol 0.41, SAD
 * decision D-43): each zone of the registry with the offsets its clocks keep in the registry's last
 * year, the other names that lead to the zones and the countries they name, with the release of the
 * IANA Time Zone Database and the SHA-256 of the registry's file. The native engine (zones.rs)
 * gives the same list.
 */
import { sha256Hex } from '@tw/io';
import type { TimeZoneList, ZoneDef, ZoneOffset } from '@tw/model';
import { ZONES_JSON, zoneRegistry } from '@tw/units';

let LIST: TimeZoneList | null = null;

/** The offsets a zone keeps from `start` (seconds since 1970) to the registry's end, in order of first use. */
function offsetsFrom(zone: ZoneDef, start: number): ZoneOffset[] {
  let kept = zone.initial;
  const used: number[] = [];
  for (const [t, k] of zone.changes) {
    if (t <= start) kept = k;
    else used.push(k);
  }
  const order = [...new Set([kept, ...used])];
  return order.map((k) => {
    const [seconds, dst, abbreviation] = zone.offsets[k] as ZoneOffset;
    return [seconds, dst, abbreviation];
  });
}

function build(): TimeZoneList {
  const file = zoneRegistry();
  const to = Date.parse(file.to);
  const lastYear = Date.UTC(new Date(to - 1).getUTCFullYear(), 0, 1) / 1000;
  return {
    version: file.version,
    sha256: sha256Hex(ZONES_JSON),
    source: file.source,
    from: file.from,
    to: file.to,
    countries: file.countries.map(([code, name]) => [code, name]),
    zones: file.zones.map((z) => ({
      id: z.id,
      countries: [...z.countries],
      comment: z.comment,
      offsets: offsetsFrom(z, lastYear),
    })),
    links: file.links.map(([name, zone]) => [name, zone]),
  };
}

/** A copy of the list, built once. */
export function listTimeZones(): TimeZoneList {
  LIST ??= build();
  return structuredClone(LIST);
}
