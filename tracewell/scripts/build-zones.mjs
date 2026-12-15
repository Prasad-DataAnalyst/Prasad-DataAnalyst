// @ts-check
/**
 * Builds the registry of time zones (SAD decision D-43) from a copy of the IANA Time Zone
 * Database compiled into TZif files, such as an operating system's /usr/share/zoneinfo.
 *
 *   node scripts/build-zones.mjs /usr/share/zoneinfo src/units/zones-<release>.json
 *
 * It reads tzdata.zi (the release and every name), zone1970.tab (the zones whose clocks have
 * agreed since 1970), iso3166.tab (the countries' names) and each name's compiled file. Every
 * zone of zone1970.tab is written with its offsets from UTC and its changes from
 * 1970-01-01T00:00Z to 2038-01-01T00:00Z. Every other name with a region becomes a link to the
 * one zone whose clocks agreed with it over those years, or to its target when the database
 * declares it a link and its compiled file is not installed. The file has a zone or a link per
 * line, so a new release shows as a readable difference.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEntryScript } from './is-entry.mjs';

const FROM = 0; // 1970-01-01T00:00:00Z
const TO = 2145916800; // 2038-01-01T00:00:00Z
const REGIONS = [
  'Africa/',
  'America/',
  'Antarctica/',
  'Arctic/',
  'Asia/',
  'Atlantic/',
  'Australia/',
  'Europe/',
  'Indian/',
  'Pacific/',
  'Brazil/',
  'Canada/',
  'Chile/',
  'Mexico/',
  'US/',
];

/** @typedef {[number, boolean, string]} Type an offset in seconds, daylight saving, abbreviation */

/**
 * The transitions of a compiled file's 64-bit data: times in seconds and the type after each.
 * @param {Buffer} b
 * @param {string} name
 */
function tzif(b, name) {
  if (b.toString('latin1', 0, 4) !== 'TZif') throw new Error(`${name} is not a TZif file.`);
  const counts = (/** @type {number} */ at) => {
    const read = (/** @type {number} */ i) => b.readInt32BE(at + 20 + 4 * i);
    return { isutc: read(0), isstd: read(1), leap: read(2), timecnt: read(3), typecnt: read(4), charcnt: read(5) };
  };
  const v1 = counts(0);
  const second = 44 + v1.timecnt * 5 + v1.typecnt * 6 + v1.charcnt + v1.leap * 8 + v1.isstd + v1.isutc;
  if (b.toString('latin1', second, second + 4) !== 'TZif' || (b[second + 4] ?? 0) < 0x32) {
    throw new Error(`${name} has no 64-bit data.`);
  }
  const { timecnt, typecnt, charcnt } = counts(second);
  let p = second + 44;
  const times = [];
  for (let i = 0; i < timecnt; i++) times.push(Number(b.readBigInt64BE(p + 8 * i)));
  p += timecnt * 8;
  const index = [...b.subarray(p, p + timecnt)];
  p += timecnt;
  const raw = [];
  for (let i = 0; i < typecnt; i++) {
    raw.push({ utoff: b.readInt32BE(p), isdst: b[p + 4] === 1, abbr: b[p + 5] });
    p += 6;
  }
  const chars = b.subarray(p, p + charcnt);
  /** @type {Type[]} */
  const types = raw.map((r) => [r.utoff, r.isdst, chars.toString('latin1', r.abbr, chars.indexOf(0, r.abbr))]);
  return { times, index, types };
}

/**
 * The type at FROM, and each change of type before TO.
 * @param {string} dir
 * @param {string} name
 */
function segments(dir, name) {
  const { times, index, types } = tzif(readFileSync(join(dir, name)), name);
  let initial = /** @type {Type} */ (types[0]);
  /** @type {[number, Type][]} */
  const changes = [];
  times.forEach((t, i) => {
    const type = /** @type {Type} */ (types[/** @type {number} */ (index[i])]);
    if (t <= FROM) initial = type;
    else if (t < TO) changes.push([t, type]);
  });
  return { initial, changes };
}

/**
 * What the clocks showed, each change with its time: the offsets alone, or with the
 * daylight-saving flags and abbreviations too.
 * @param {{ initial: Type; changes: [number, Type][] }} s
 * @param {boolean} full
 */
function signature(s, full) {
  const key = (/** @type {Type} */ ty) => (full ? ty.join('|') : String(ty[0]));
  const out = [key(s.initial)];
  let last = key(s.initial);
  for (const [t, ty] of s.changes) {
    if (key(ty) !== last) {
      out.push(`${t}:${key(ty)}`);
      last = key(ty);
    }
  }
  return out.join(',');
}

/**
 * A zone's entry: its distinct types in order of first use, its type at FROM and its changes.
 * @param {{ initial: Type; changes: [number, Type][] }} s
 * @param {string} id
 * @param {string[]} countries
 * @param {string} comment
 */
function zoneEntry(s, id, countries, comment) {
  /** @type {Type[]} */
  const offsets = [];
  const indexOf = (/** @type {Type} */ ty) => {
    const k = offsets.findIndex((o) => o[0] === ty[0] && o[1] === ty[1] && o[2] === ty[2]);
    if (k >= 0) return k;
    offsets.push(ty);
    return offsets.length - 1;
  };
  const initial = indexOf(s.initial);
  /** @type {[number, number][]} */
  const changes = [];
  let current = initial;
  for (const [t, ty] of s.changes) {
    const k = indexOf(ty);
    if (k !== current) changes.push([t, k]);
    current = k;
  }
  // Two changes no further apart than their jumps together could make a local time three
  // instants; the registry's schema refuses such a zone, and so does this.
  const offsetAfter = (/** @type {number} */ i) =>
    /** @type {Type} */ (offsets[i < 0 ? initial : /** @type {[number, number]} */ (changes[i])[1]])[0];
  for (let k = 1; k < changes.length; k++) {
    const jumps = Math.abs(offsetAfter(k - 1) - offsetAfter(k - 2)) + Math.abs(offsetAfter(k) - offsetAfter(k - 1));
    const gap = /** @type {[number, number]} */ (changes[k])[0] - /** @type {[number, number]} */ (changes[k - 1])[0];
    if (gap <= jumps) throw new Error(`${id} changes twice within ${gap} s.`);
  }
  return { id, countries, comment, offsets, initial, changes };
}

/**
 * @param {string} dir
 * @param {string} out
 */
export function buildZones(dir, out) {
  const first = readFileSync(join(dir, 'tzdata.zi'), 'utf8').split('\n', 1)[0] ?? '';
  if (!first.startsWith('# version ')) throw new Error('tzdata.zi does not give its release.');
  const version = first.slice('# version '.length).trim();
  const zones = [];
  /** @type {Map<string, string>} */
  const full = new Map();
  /** @type {Map<string, string[]>} */
  const clocks = new Map();
  for (const line of readFileSync(join(dir, 'zone1970.tab'), 'utf8').split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    const f = line.split('\t');
    const id = /** @type {string} */ (f[2]);
    const s = segments(dir, id);
    const sig = signature(s, true);
    if (full.has(sig)) throw new Error(`${id} agrees with ${full.get(sig)} since 1970.`);
    full.set(sig, id);
    const same = signature(s, false);
    clocks.set(same, [...(clocks.get(same) ?? []), id]);
    zones.push(zoneEntry(s, id, (f[0] ?? '').split(','), f[3] ?? ''));
  }
  zones.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ids = new Set(zones.map((z) => z.id));
  const names = new Set();
  /** @type {Map<string, string>} */
  const declared = new Map();
  for (const line of readFileSync(join(dir, 'tzdata.zi'), 'utf8').split('\n')) {
    const f = line.split(' ');
    if (f[0] === 'Z') names.add(f[1]);
    else if (f[0] === 'L') {
      names.add(f[2]);
      declared.set(/** @type {string} */ (f[2]), /** @type {string} */ (f[1]));
    }
  }
  const regional = (/** @type {string} */ name) => REGIONS.some((r) => name.startsWith(r));
  /** @type {Map<string, string>} */
  const links = new Map();
  for (const name of [...names].sort()) {
    if (ids.has(name) || !regional(name) || !existsSync(join(dir, name))) continue;
    const s = segments(dir, name);
    let target = full.get(signature(s, true));
    if (target === undefined) {
      // The same offsets as exactly one zone, when only the abbreviations or flags differ.
      const same = clocks.get(signature(s, false)) ?? [];
      target = same.length === 1 ? same[0] : undefined;
    }
    if (target !== undefined) links.set(name, target);
  }
  // A link the database declares, whose compiled file is not installed, names the same clocks as
  // its target at every time, so it follows the target.
  for (const name of [...declared.keys()].sort()) {
    if (ids.has(name) || links.has(name) || !regional(name)) continue;
    let target = /** @type {string} */ (declared.get(name));
    while (declared.has(target) && !ids.has(target) && !links.has(target))
      target = /** @type {string} */ (declared.get(target));
    const zone = ids.has(target) ? target : links.get(target);
    if (zone !== undefined) links.set(name, zone);
  }
  const used = new Set(zones.flatMap((z) => z.countries));
  const countries = readFileSync(join(dir, 'iso3166.tab'), 'utf8')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => {
      const [code = '', name = ''] = line.split('\t');
      return [code, name];
    })
    .filter(([code]) => used.has(code ?? ''));
  const head = {
    format: 'tracewell-zones',
    version,
    source:
      `IANA Time Zone Database, release ${version}: every time zone of zone1970.tab, with its ` +
      'offsets from UTC and the changes between them from 1970 to 2037 as the compiled files ' +
      'give them, and every other name with a region whose clocks agreed with one of those ' +
      'zones over the same years. Country names from iso3166.tab.',
    from: '1970-01-01T00:00:00Z',
    to: '2038-01-01T00:00:00Z',
  };
  // One item per line: JSON.stringify's own spacing, with a space after each comma and colon.
  const item = (/** @type {unknown} */ v) =>
    JSON.stringify(v)
      .replace(/("(?:[^"\\]|\\.)*")|,/g, (m, s) => (s === undefined ? ', ' : m))
      .replace(/("(?:[^"\\]|\\.)*")|:/g, (m, s) => (s === undefined ? ': ' : m));
  const block = (/** @type {string} */ key, /** @type {unknown[]} */ items, last = false) => [
    `  ${JSON.stringify(key)}: [`,
    ...items.map((x, i) => `    ${item(x)}${i < items.length - 1 ? ',' : ''}`),
    `  ]${last ? '' : ','}`,
  ];
  const lines = [
    '{',
    ...Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`),
    ...block('countries', countries),
    ...block('zones', zones),
    ...block(
      'links',
      [...links.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
      true,
    ),
    '}',
  ];
  const text = `${lines.join('\n')}\n`;
  JSON.parse(text);
  writeFileSync(out, text);
  const changes = zones.reduce((n, z) => n + z.changes.length, 0);
  return { version, zones: zones.length, changes, links: links.size, countries: countries.length, bytes: text.length };
}

if (isEntryScript(import.meta.url)) {
  const [dir, out] = process.argv.slice(2);
  if (dir === undefined || out === undefined) {
    console.error('usage: node scripts/build-zones.mjs <zoneinfo directory> <output file>');
    process.exit(2);
  }
  console.log(buildZones(dir, out));
}
