// @ts-check
/**
 * Writes the text fixtures of the messy-file library (CSV, TSV, GeoJSON and JSON) with exact bytes:
 * encodings, byte-order marks and line endings are chosen per file, never left to the platform.
 * The Parquet fixture is written here too, by hyparquet-writer, whose output depends only on the
 * values given, the FlatGeobuf fixture by a FlatBuffers encoder of this file's own, the KMZ
 * fixture by a ZIP writer of this file's own over fflate's deflate, and the GeoTIFF fixture by a
 * TIFF writer of this file's own over fflate's zlib. Then writes SHA256SUMS over every fixture, the XLSX
 * files and the GeoPackages included.
 *
 * Usage: node fixtures/generators/gen-text-fixtures.mjs [--out <dir>] [--no-sums]
 *   --out <dir>  write into <dir> instead of fixtures/messy
 *   --no-sums    do not write SHA256SUMS (used when only the text files are compared)
 *
 * Run make_xlsx_fixtures.py and make_gpkg_fixtures.py first: SHA256SUMS covers their files too. Each data value below is
 * chosen so that a fixture breaks exactly what fixtures/README.md says it breaks; the expected
 * results in fixtures/messy/<name>.expected.json depend on these values.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, zlibSync } from 'fflate';
import { parquetWriteBuffer } from 'hyparquet-writer';
import { ALL_FIXTURES, hampelFlags, isEntryScript, longestRun, mulberry32, noise } from './shared.mjs';

const DEFAULT_OUT = fileURLToPath(new URL('../messy/', import.meta.url));
/** The tracewell folder, for the registry's reference ESRI WKT. */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * @typedef {{ name: string; bytes: Uint8Array }} FixtureFile
 * @typedef {'\n' | '\r\n'} Eol
 */

// ---------------------------------------------------------------------------------------------
// Encodings

const UTF8_BOM = [0xef, 0xbb, 0xbf];
const UTF16LE_BOM = [0xff, 0xfe];

/** @param {string} text */
function utf8(text) {
  return new Uint8Array(Buffer.from(text, 'utf8'));
}

/** @param {string} text */
function utf8WithBom(text) {
  return concat([new Uint8Array(UTF8_BOM), utf8(text)]);
}

/** @param {string} text */
function utf16leWithBom(text) {
  return concat([new Uint8Array(UTF16LE_BOM), new Uint8Array(Buffer.from(text, 'utf16le'))]);
}

/** The windows-1252 bytes 0x80-0x9F that differ from Latin-1, by code point. */
const CP1252_HIGH = new Map([
  [0x20ac, 0x80],
  [0x201a, 0x82],
  [0x0192, 0x83],
  [0x201e, 0x84],
  [0x2026, 0x85],
  [0x2020, 0x86],
  [0x2021, 0x87],
  [0x02c6, 0x88],
  [0x2030, 0x89],
  [0x0160, 0x8a],
  [0x2039, 0x8b],
  [0x0152, 0x8c],
  [0x017d, 0x8e],
  [0x2018, 0x91],
  [0x2019, 0x92],
  [0x201c, 0x93],
  [0x201d, 0x94],
  [0x2022, 0x95],
  [0x2013, 0x96],
  [0x2014, 0x97],
  [0x02dc, 0x98],
  [0x2122, 0x99],
  [0x0161, 0x9a],
  [0x203a, 0x9b],
  [0x0153, 0x9c],
  [0x017e, 0x9e],
  [0x0178, 0x9f],
]);

/**
 * windows-1252 bytes of `text`. Throws on a character the code page cannot hold, so a typo in
 * the data cannot silently become '?'.
 * @param {string} text
 */
function windows1252(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const byte = code < 0x80 || (code >= 0xa0 && code <= 0xff) ? code : CP1252_HIGH.get(code);
    if (byte === undefined) throw new Error(`U+${code.toString(16)} has no windows-1252 byte.`);
    out[i] = byte;
  }
  return out;
}

/** @param {Uint8Array[]} parts */
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * Offset of the first well-formed UTF-8 multi-byte sequence, or -1. A windows-1252 fixture must
 * have none, or a UTF-8 sniffer could take part of it for UTF-8 text.
 * @param {Uint8Array} bytes
 */
export function firstUtf8MultiByte(bytes) {
  for (let i = 0; i < bytes.length; i++) {
    const lead = bytes[i] ?? 0;
    const length =
      lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
    if (length === 0 || i + length > bytes.length) continue;
    let ok = true;
    for (let k = 1; k < length; k++) ok &&= ((bytes[i + k] ?? 0) & 0xc0) === 0x80;
    if (ok) return i;
  }
  return -1;
}

// ---------------------------------------------------------------------------------------------
// Delimited text

/**
 * One record. A field is quoted only when it must be: it holds the delimiter, a quote or a line
 * break. Embedded quotes are doubled (RFC 4180).
 * @param {readonly string[]} fields
 * @param {string} delimiter
 */
function record(fields, delimiter) {
  return fields
    .map((f) => (f.includes(delimiter) || /["\r\n]/.test(f) ? `"${f.replaceAll('"', '""')}"` : f))
    .join(delimiter);
}

/**
 * @param {readonly (readonly string[])[]} rows header first
 * @param {{ delimiter?: string; eol?: Eol; finalEol?: boolean; preamble?: readonly string[] }} [o]
 */
function delimited(rows, o = {}) {
  const { delimiter = ',', eol = '\n', finalEol = true, preamble = [] } = o;
  const lines = [...preamble, ...rows.map((r) => record(r, delimiter))];
  return lines.join(eol) + (finalEol ? eol : '');
}

/** @param {number} x @param {number} digits */
function fixed(x, digits) {
  const text = x.toFixed(digits);
  if (/^-0\.?0*$/.test(text)) throw new Error(`${x} would be written as negative zero.`);
  return text;
}

/**
 * A number written with a point, rewritten with a decimal comma and '.' digit grouping, as a
 * German spreadsheet writes it: '12450.5' becomes '12.450,5'.
 * @param {string} text
 */
function germanText(text) {
  const [whole = '', fraction] = text.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return fraction === undefined ? grouped : `${grouped},${fraction}`;
}

/**
 * 'YYYY-MM-DD' of the day `offset` days after `start` ('YYYY-MM-DD').
 * @param {string} start
 * @param {number} offset
 */
function addDays(start, offset) {
  const [y = 0, m = 1, d = 1] = start.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + offset)).toISOString().slice(0, 10);
}

/**
 * ISO instant `hours` after `start`, in whole seconds with 'Z'.
 * @param {string} start
 * @param {number} hours
 */
function addHours(start, hours) {
  return new Date(Date.parse(start) + hours * 3_600_000).toISOString().replace('.000Z', 'Z');
}

// ---------------------------------------------------------------------------------------------
// Measured series

/**
 * A slot that repeats slot `from` (a re-sent or double-posted record), times `factor`, plus `offset`.
 * @typedef {{ from: number; factor?: number; offset?: number }} Copy
 */

/**
 * A measured series as text with `digits` decimals: `base` plus uniform noise, one value per slot
 * in the order the time-series rules read them (by time, then file order). Where the strict Hampel
 * test flags a slot that was not planted, the noise of its window is halved and the series is
 * checked again, so the only spikes are those a fixture plants on purpose. `planted` maps a slot
 * to its exact value (a spike, or one member of a flat run); `copies` maps a slot to the slot it
 * repeats.
 * @param {{ base: readonly number[]; amplitude: number; digits: number; rand: () => number;
 *   planted?: ReadonlyMap<number, number>; copies?: ReadonlyMap<number, Copy> }} spec
 * @returns {string[]}
 */
function quietSeries({ base, amplitude, digits, rand, planted = new Map(), copies = new Map() }) {
  const eps = base.map(() => noise(rand, amplitude));
  const render = () => {
    const text = base.map((b, i) => fixed(planted.get(i) ?? b + (eps[i] ?? 0), digits));
    for (const [i, c] of copies) text[i] = fixed(Number(text[c.from]) * (c.factor ?? 1) + (c.offset ?? 0), digits);
    return text;
  };
  for (let round = 0; round < 64; round++) {
    const text = render();
    const stray = hampelFlags(text.map(Number), true).filter((i) => !planted.has(i));
    if (stray.length === 0) return text;
    // A flag can come from the neighbours (a tight cluster makes the MAD tiny), so the whole
    // window is damped; a smooth base alone is never flagged.
    for (const i of stray) for (let j = i - 3; j <= i + 3; j++) if (j in eps) eps[j] = (eps[j] ?? 0) / 2;
  }
  const start = fixed(base[0] ?? 0, digits);
  throw new Error(`The series starting near ${start} did not settle: give it a finer resolution or less noise.`);
}

/**
 * Copies for the slots that repeat their predecessor, which `slots` lists twice in a row.
 * @param {readonly unknown[]} slots
 * @param {(i: number) => Omit<Copy, 'from'>} [change]
 * @returns {Map<number, Copy>}
 */
function repeats(slots, change = () => ({})) {
  /** @type {Map<number, Copy>} */
  const copies = new Map();
  slots.forEach((slot, i) => {
    if (i > 0 && slot === slots[i - 1]) copies.set(i, { from: i - 1, ...change(i) });
  });
  return copies;
}

/** Runs of identical values this long happen by chance; rule TW-TIME-006 starts at 6. */
const MAX_STRAY_RUN = 3;

/**
 * @typedef {{ id: number; time: number; measures: number[]; spikes?: string[]; flat?: Record<string, number> }}
 *   SeriesExpectation spikes as 'group|time|column index'; flat maps 'group|column index' to its run length
 */

/**
 * Checks assembled data rows the way the time-series rules read them: per group, sorted by time
 * and then file order. Each measure column must have exactly the listed spikes under both the
 * documented and the strict Hampel test, and no run of identical values longer than MAX_STRAY_RUN
 * except the listed flat runs. Times must sort as text (ISO 8601 in one format).
 * @param {string} name
 * @param {readonly (readonly string[])[]} rows
 * @param {SeriesExpectation} o
 */
function assertSeries(name, rows, { id, time, measures, spikes = [], flat = {} }) {
  /** @type {Map<string, (readonly string[])[]>} */
  const groups = new Map();
  for (const row of rows) {
    const key = row[id] ?? '';
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  for (const [group, list] of groups) {
    // Array.prototype.sort is stable, so equal times keep their file order.
    const sorted = [...list].sort((a, b) => compareText(a[time] ?? '', b[time] ?? ''));
    for (const col of measures)
      assertColumn(`${name} ${group} column ${col}`, sorted, col, { group, time, spikes, flat });
  }
}

/**
 * @param {string} label
 * @param {readonly (readonly string[])[]} sorted
 * @param {number} col
 * @param {{ group: string; time: number; spikes: string[]; flat: Record<string, number> }} o
 */
function assertColumn(label, sorted, col, { group, time, spikes, flat }) {
  const values = sorted.map((r) => Number(r[col]));
  const expected = sorted.flatMap((r, i) => (spikes.includes(`${group}|${r[time]}|${col}`) ? [i] : []));
  for (const strict of [false, true]) {
    const got = hampelFlags(values, strict);
    if (got.join() !== expected.join()) {
      throw new Error(`${label}: spikes at [${got}] (strict ${strict}), expected [${expected}].`);
    }
  }
  const run = longestRun(values);
  const wanted = flat[`${group}|${col}`];
  if (wanted === undefined ? run > MAX_STRAY_RUN : run !== wanted) throw new Error(`${label}: longest run ${run}.`);
}

/**
 * Code-unit order, which is time order for ISO 8601 text in one format (localeCompare is not).
 * @param {string} a
 * @param {string} b
 */
function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** @param {number} n */
function range(n) {
  return Array.from({ length: n }, (_, i) => i);
}

// ---------------------------------------------------------------------------------------------
// CSV and TSV fixtures

const GOLDEN_WELLS = [
  { id: 'NS-A01', lat: 57.48213, lon: 1.73542, p: 1862, t: 183.4, oil: 2450, gor: 1.18, wc: 12 },
  { id: 'NS-A02', lat: 57.49105, lon: 1.75018, p: 2104, t: 187.1, oil: 3120, gor: 1.32, wc: 8.5 },
  { id: 'NS-B03', lat: 57.52871, lon: 1.69934, p: 1627, t: 179.6, oil: 1980, gor: 1.05, wc: 21 },
];

const GOLDEN_HEADER = [
  'well_id',
  'date',
  'latitude',
  'longitude',
  'Pressure (psia)',
  'Temperature (degF)',
  'Oil (bbl/d)',
  'Gas (Mscf/d)',
  'Water cut (%)',
];

/** NS-A02's reading for 15 January (day 45) was sent twice; the second one corrects the pressure. */
const GOLDEN_RESENT = { well: 'NS-A02', day: 45, pressureOffset: 0.4 };

/**
 * The five measured series of one well, one value per slot. A day listed twice in `slots` is the
 * re-sent reading: the same values, the pressure corrected.
 * @param {(typeof GOLDEN_WELLS)[number]} w
 * @param {readonly number[]} slots day numbers
 * @param {() => number} rand
 */
function goldenSeries(w, slots, rand) {
  const oil = slots.map((d) => w.oil * (1 - 0.0015 * d));
  const same = repeats(slots);
  const corrected = repeats(slots, () => ({ offset: GOLDEN_RESENT.pressureOffset }));
  return [
    quietSeries({ base: slots.map((d) => w.p - 0.85 * d), amplitude: 4, digits: 1, rand, copies: corrected }),
    quietSeries({ base: slots.map((d) => w.t - 0.01 * d), amplitude: 0.6, digits: 2, rand, copies: same }),
    quietSeries({ base: oil, amplitude: 25, digits: 1, rand, copies: same }),
    quietSeries({ base: oil.map((q) => q * w.gor), amplitude: 20, digits: 1, rand, copies: same }),
    quietSeries({ base: slots.map((d) => w.wc + 0.04 * d), amplitude: 0.3, digits: 2, rand, copies: same }),
  ];
}

/** @param {(typeof GOLDEN_WELLS)[number]} w @param {readonly number[]} days */
function goldenSlots(w, days) {
  return days.flatMap((d) => (w.id === GOLDEN_RESENT.well && d === GOLDEN_RESENT.day ? [d, d] : [d]));
}

/** The reference daily report: 3 wells x 90 days, plus one re-sent reading (duplicate key). */
function goldenCsv() {
  const rand = mulberry32(20_260_101);
  const days = range(90);
  const slots = GOLDEN_WELLS.map((w) => goldenSlots(w, days));
  const series = GOLDEN_WELLS.map((w, k) => goldenSeries(w, slots[k] ?? [], rand));
  const next = GOLDEN_WELLS.map(() => 0);
  const rows = [GOLDEN_HEADER];
  for (const day of days) {
    const date = `${addDays('2025-12-01', day)}T06:00:00`;
    GOLDEN_WELLS.forEach((w, k) => {
      // Every slot of this day becomes a row: two for the re-sent reading.
      while (slots[k]?.[next[k] ?? 0] === day) {
        const i = next[k] ?? 0;
        rows.push([w.id, date, String(w.lat), String(w.lon), ...(series[k] ?? []).map((s) => at(s, i))]);
        next[k] = i + 1;
      }
    });
  }
  assertSeries('golden', rows.slice(1), { id: 0, time: 1, measures: [4, 5, 6, 7, 8] });
  return { name: 'csv_well_daily_golden.csv', bytes: utf8(delimited(rows)) };
}

/** A German export: windows-1252, semicolons, decimal commas, '.' digit grouping, CRLF. */
function semicolonCp1252Csv() {
  const rand = mulberry32(49);
  const header = ['Well_ID', 'Datum', 'Temperatur (°C)', 'Druck (barg)', 'Förderrate (m³/d)', 'Gas (Sm³/d)'];
  /** @type {Record<string, string>} */
  const remarks = {
    'DE-07 2026-01-08': 'Filterwechsel, Kosten 350 €',
    'DE-12 2026-01-11': 'Probe für Labor genommen',
    'DE-07 2026-01-14': 'Druckabfall nach Wartung',
  };
  const wells = [
    { id: 'DE-07', t: 78.4, p: 45.3, q: 182.5, gas: 12450.5 },
    { id: 'DE-12', t: 81.2, p: 52.8, q: 210.4, gas: 14820.0 },
  ];
  const days = range(10);
  const series = wells.map((w) => [
    quietSeries({ base: days.map((d) => w.t + 0.08 * d), amplitude: 0.5, digits: 2, rand }),
    quietSeries({ base: days.map((d) => w.p - 0.12 * d), amplitude: 0.3, digits: 1, rand }),
    quietSeries({ base: days.map((d) => w.q - 0.4 * d), amplitude: 1.5, digits: 1, rand }),
    quietSeries({ base: days.map((d) => w.gas - 5 * d), amplitude: 60, digits: 1, rand }),
  ]);
  const rows = [[...header, 'Bemerkung']];
  for (const day of days) {
    const iso = addDays('2026-01-06', day);
    const [y, m, d] = iso.split('-');
    wells.forEach((w, k) => {
      const values = (series[k] ?? []).map((s) => germanText(at(s, day)));
      rows.push([w.id, `${d}.${m}.${y}`, ...values, remarks[`${w.id} ${iso}`] ?? 'Normalbetrieb']);
    });
  }
  const bytes = windows1252(delimited(rows, { delimiter: ';', eol: '\r\n' }));
  if (firstUtf8MultiByte(bytes) >= 0) throw new Error('The windows-1252 fixture contains a UTF-8 sequence.');
  return { name: 'csv_semicolon_decimalcomma_cp1252.csv', bytes };
}

/** LNG cargo deliveries: UTF-8 with a byte-order mark, CRLF, non-Latin-1 letters, a quoted comma. */
function utf8BomCrlfCsv() {
  const header = [
    'cargo_id',
    'vessel',
    'discharge_port',
    'arrival',
    'Volume (m3)',
    'Energy (MMBtu)',
    'Density (kg/m3)',
    'Temperature (°C)',
  ];
  const cargoes = [
    ['Ærøy Spirit', 'Zeebrugge', '2026-03-02T14:30:00Z', '154230', '3481972', '452.6', '-161.4'],
    ['São Gonçalo', 'Świnoujście', '2026-03-04T06:15:00Z', '160480', '3640086', '455.1', '-161.2'],
    ['Côte Bleue', 'Gate, Rotterdam', '2026-03-05T22:40:00Z', '147905', '3333779', '449.8', '-160.9'],
    ['Łódź Star', 'Klaipėda', '2026-03-07T09:05:00Z', '138760', '3128553', '451.3', '-161.6'],
    ['Ísafjörður', 'Dunkerque', '2026-03-09T17:50:00Z', '171215', '3887493', '458.2', '-161.1'],
    ['Mære Gas', 'Montoir-de-Bretagne', '2026-03-11T03:25:00Z', '165340', '3741644', '454.0', '-161.3'],
    ['Šibenik LNG', 'Krk', '2026-03-12T11:10:00Z', '142118', '3207403', '450.7', '-160.8'],
    ['Øresund Pearl', 'Revithoussa', '2026-03-14T19:45:00Z', '158902', '3601808', '456.4', '-161.5'],
    ['Ærøy Spirit', 'Świnoujście', '2026-03-16T08:00:00Z', '153877', '3474006', '452.9', '-161.4'],
    ['Čakovec Dawn', 'Zeebrugge', '2026-03-18T13:35:00Z', '149660', '3374833', '451.8', '-161.0'],
    ['Côte Bleue', 'Dunkerque', '2026-03-20T21:20:00Z', '148020', '3336371', '450.2', '-160.9'],
    ['São Gonçalo', 'Gate, Rotterdam', '2026-03-23T05:55:00Z', '160115', '3631807', '455.4', '-161.2'],
  ];
  const rows = [header, ...cargoes.map((c, i) => [`LNG-2026-${String(i + 1).padStart(3, '0')}`, ...c])];
  return { name: 'csv_utf8_bom_crlf.csv', bytes: utf8WithBom(delimited(rows, { eol: '\r\n' })) };
}

/** Gas chromatograph results as Excel's "Unicode text": UTF-16LE with a byte-order mark, tabs, CRLF. */
function utf16TabTsv() {
  const header = [
    'sample_id',
    'sampled_at',
    'analyst',
    'C1 (mol%)',
    'C2 (mol%)',
    'C3 (mol%)',
    'CO2 (mol%)',
    'N2 (mol%)',
    'H2S (ppm)',
  ];
  const samples = [
    ['2026-02-03', 'Ødegård', '88.42', '6.15', '2.31', '1.84', '1.12', '4.2'],
    ['2026-02-03', 'Łukasz Nowak', '87.95', '6.38', '2.47', '1.91', '1.18', '4.6'],
    ['2026-02-05', 'Αλέξης Παππάς', '89.10', '5.92', '2.12', '1.70', '1.05', '3.9'],
    ['2026-02-06', 'Zoë Martin', '88.76', '6.04', '2.25', '1.79', '1.09', '4.1'],
    ['2026-02-09', 'Søren Ahl', '86.83', '6.81', '2.73', '2.18', '1.31', '5.8'],
    ['2026-02-10', 'Ødegård', '87.40', '6.55', '2.58', '2.02', '1.24', '5.2'],
    ['2026-02-12', 'Αλέξης Παππάς', '88.05', '6.29', '2.40', '1.88', '1.16', '4.4'],
    ['2026-02-13', 'Łukasz Nowak', '89.32', '5.80', '2.05', '1.66', '1.02', '3.7'],
    ['2026-02-16', 'Zoë Martin', '88.61', '6.10', '2.29', '1.81', '1.11', '4.3'],
    ['2026-02-17', 'Søren Ahl', '87.18', '6.67', '2.64', '2.09', '1.27', '5.5'],
  ];
  const rows = [header, ...samples.map((s, i) => [`GC-26-${String(101 + i).padStart(4, '0')}`, ...s])];
  return { name: 'tsv_utf16le_bom.tsv', bytes: utf16leWithBom(delimited(rows, { delimiter: '\t', eol: '\r\n' })) };
}

/** A report export: three title lines above the header, units written in four different ways. */
function titleRowsCsv() {
  const preamble = [
    'Field Alpha - production well tests',
    'Exported 2026-02-10 from the well test database',
    'Separator: SEP-1',
  ];
  const header = [
    'well_id',
    'test_date',
    'Pressure (psia)',
    'T [°F]',
    'gas_rate_kg_h',
    'Depth ft',
    'Oil (bbl/d)',
    'Comments',
  ];
  const rows = [
    header,
    ['W-01', '2025-11-05', '1832.4', '184.2', '5210.5', '8450', '2210.4', 'routine test'],
    ['W-02', '2025-11-06', '1647.9', '178.6', '4388.0', '7920', '1876.3', 'routine test'],
    ['W-01', '2025-12-04', '1810.7', '183.9', '5122.8', '8450', '2174.9', 'after choke change'],
    ['W-02', '2025-12-05', '1631.2', '178.1', '4301.6', '7920', '1849.0', 'sand observed in sample'],
    ['W-01', '2026-01-06', '1789.5', '183.5', '5040.3', '8450', '2139.6', 'routine test'],
    ['W-02', '2026-01-07', '1612.8', '177.4', '4219.9', '7920', '1815.2', 'meter recalibrated'],
    ['W-01', '2026-02-03', '1770.1', '183.0', '4968.7', '8450', '2108.1', 'routine test'],
    ['W-02', '2026-02-04', '1598.3', '177.0', '4150.2', '7920', '1790.7', 'routine test'],
  ];
  return { name: 'csv_title_rows_units_in_header.csv', bytes: utf8(delimited(rows, { preamble })) };
}

/** One well, 16 days; null markers in the pressure column and a lone -9999 in the oil column. */
function nullMarkersCsv() {
  const header = ['well_id', 'date', 'Pressure (psia)', 'Temperature (degF)', 'Oil (bbl/d)', 'Gas (Mscf/d)'];
  const pressure = [
    '1512.4',
    '-999.25',
    '1509.8',
    '1508.1',
    'N/A',
    '1505.9',
    '-999.25',
    '1503.2',
    '',
    '1500.7',
    '1499.5',
    'N/A',
    '1497.0',
    '-999.25',
    '1494.8',
    '1493.6',
  ];
  const temperature = [
    '176.2',
    '176.0',
    '176.3',
    '175.9',
    '175.8',
    '176.1',
    '175.7',
    '175.6',
    '175.9',
    '175.5',
    '175.4',
    '175.7',
    '175.3',
    '175.2',
    '175.5',
    '175.1',
  ];
  const oil = [
    '1210.5',
    '1208.2',
    '1207.9',
    '1205.1',
    '1204.6',
    '1202.3',
    '1201.8',
    '-9999',
    '1198.4',
    '1197.0',
    '1195.6',
    '1194.9',
    '1192.2',
    '1191.7',
    '1189.3',
    '1188.0',
  ];
  const gas = [
    '1452.6',
    '1449.8',
    '1449.5',
    '1446.1',
    '1445.5',
    '1442.8',
    '1442.2',
    '1440.4',
    '1438.1',
    '1436.4',
    '1434.7',
    '1433.9',
    '1430.6',
    '1430.0',
    '1427.2',
    '1425.6',
  ];
  const rows = [header];
  for (let day = 0; day < 16; day++) {
    rows.push([
      'NS-C04',
      addDays('2026-01-01', day),
      at(pressure, day),
      at(temperature, day),
      at(oil, day),
      at(gas, day),
    ]);
  }
  return { name: 'csv_null_markers.csv', bytes: utf8(delimited(rows)) };
}

/** @param {readonly string[]} list @param {number} i */
function at(list, i) {
  const value = list[i];
  if (value === undefined) throw new Error(`No value at index ${i}.`);
  return value;
}

/** Work orders: quoted line breaks (LF and CRLF), doubled quotes, one short and one long row. */
function quotedNewlinesRaggedCsv() {
  const rows = [
    ['wo_id', 'well', 'opened', 'priority', 'description', 'Downtime (h)'],
    ['WO-1001', 'NS-A01', '2026-01-03', 'high', 'Replace choke insert; erosion found\non bean, see photo set 3', '6.5'],
    ['WO-1002', 'NS-A02', '2026-01-04', 'low', 'Routine greasing', '1.0'],
    ['WO-1003', 'NS-B03', '2026-01-06', 'medium', 'Operator noted "hissing" at flowline flange', '2.5'],
    [
      'WO-1004',
      'NS-A01',
      '2026-01-07',
      'high',
      'ESD valve failed to close.\r\nRetested OK after solenoid swap.',
      '8.0',
    ],
    ['WO-1005', 'NS-B03', '2026-01-09', 'low', 'Insulation check'],
    ['WO-1006', 'NS-A02', '2026-01-10', 'medium', 'Multi-step job:\n- isolate\n- drain\n- replace gasket', '3.0'],
    ['WO-1007', 'NS-A01', '2026-01-12', 'low', 'Paint touch-up', '0.5', 'extra-note'],
    ['WO-1008', 'NS-B03', '2026-01-13', 'high', 'Leak "as reported" by night shift', '12.0'],
    ['WO-1009', 'NS-A02', '2026-01-15', 'medium', 'Comma, inside, quoted text', '4.0'],
    ['WO-1010', 'NS-A01', '2026-01-16', 'low', 'Visual inspection', '0.5'],
  ];
  return { name: 'csv_quoted_newlines_ragged.csv', bytes: utf8(delimited(rows)) };
}

/**
 * 'post' is the hour the historian posted twice in a row; 'resend' the hour whose correction was
 * re-sent at the end of the file with the flow scaled by `factor`.
 */
const METERS = [
  { id: 'FM-101', flow: 1254300, p: 6820, t: 41.3, post: 3, resend: 5, factor: 1.0004 },
  { id: 'FM-102', flow: 986400, p: 6655, t: 39.8, post: 7, resend: 9, factor: 0.9996 },
];

/**
 * @param {(typeof METERS)[number]} m
 * @param {readonly number[]} slots hours by time; a repeated hour is the double post or the correction
 * @param {() => number} rand
 */
function meterSeries(m, slots, rand) {
  const same = repeats(slots);
  const corrected = repeats(slots, (i) => (slots[i] === m.resend ? { factor: m.factor } : {}));
  const flow = slots.map((h) => m.flow + 1500 * Math.sin((2 * Math.PI * h) / 12));
  return [
    quietSeries({ base: flow, amplitude: 900, digits: 1, rand, copies: corrected }),
    quietSeries({ base: slots.map((h) => m.p - 1.5 * h), amplitude: 6, digits: 1, rand, copies: same }),
    quietSeries({ base: slots.map((h) => m.t + 0.05 * h), amplitude: 0.4, digits: 2, rand, copies: same }),
  ];
}

/** Hourly meter data: two double-posted rows and two re-sent corrections appended at the end. */
function duplicatesCsv() {
  const rand = mulberry32(77);
  const hours = range(12);
  const slots = METERS.map((m) => hours.flatMap((h) => (h === m.post || h === m.resend ? [h, h] : [h])));
  const series = METERS.map((m, k) => meterSeries(m, slots[k] ?? [], rand));
  const rows = [['meter_id', 'timestamp', 'Flow (Sm3/d)', 'Pressure (kPa)', 'Temperature (degC)']];
  /** @type {string[][]} */
  const resent = [];
  for (const hour of hours) {
    METERS.forEach((m, k) => {
      (slots[k] ?? []).forEach((h, i) => {
        if (h !== hour) return;
        const row = [m.id, addHours('2026-03-10T00:00:00Z', h), ...(series[k] ?? []).map((s) => at(s, i))];
        const isCorrection = h === m.resend && slots[k]?.[i - 1] === h;
        (isCorrection ? resent : rows).push(row);
      });
    });
  }
  rows.push(...resent);
  assertSeries('duplicates', rows.slice(1), { id: 0, time: 1, measures: [2, 3, 4] });
  return { name: 'csv_duplicates_rows_and_keys.csv', bytes: utf8(delimited(rows)) };
}

/** Five date columns: ambiguous d/m, resolved m/d, mixed formats, y/m/d slashes, naive datetimes. */
function datesCsv() {
  const header = ['event', 'reported', 'inspected', 'logged', 'shipped', 'started'];
  const events = [
    'Pump inspection',
    'Valve service',
    'Meter proving',
    'Pig launch',
    'Pig receipt',
    'Flare check',
    'Tank gauging',
    'Sampling',
    'ESD test',
    'Gas detector test',
  ];
  const inspected = [
    '02/03/2026',
    '02/05/2026',
    '02/09/2026',
    '02/13/2026',
    '02/14/2026',
    '02/16/2026',
    '02/18/2026',
    '02/20/2026',
    '02/23/2026',
    '02/25/2026',
  ];
  const started = ['08:15', '09:40', '07:05', '13:30', '16:45', '10:20', '11:55', '14:10', '06:50', '15:25'];
  const rows = [header];
  for (let i = 0; i < 10; i++) {
    const day = String(i + 1).padStart(2, '0');
    const logged = i === 2 ? '3 Feb 2026' : i === 6 ? 'Feb 7 2026' : `2026-02-${day}`;
    const shipped = `2026/02/${String(i + 2).padStart(2, '0')}`;
    rows.push([at(events, i), `${day}/02/2026`, at(inspected, i), logged, shipped, `2026-02-${day} ${at(started, i)}`]);
  }
  return { name: 'csv_dates_ambiguous_and_mixed.csv', bytes: utf8(delimited(rows)) };
}

/** Lab results: identifiers with leading zeros and below-detection-limit text in numeric columns. */
function leadingZeroNdlCsv() {
  const rows = [
    ['sample_id', 'batch', 'sampled', 'Benzene (ppm)', 'H2S (ppm)', 'Sulfur (wt%)'],
    ['0012', '00451', '2026-02-02', '0.8', '3.1', '0.42'],
    ['0013', '00451', '2026-02-03', '<0.5', '2.7', '0.38'],
    ['0014', '00451', '2026-02-04', '1.2', '<1', '0.45'],
    ['0015', '00451', '2026-02-05', 'ND', '4.2', '0.51'],
    ['0016', '00451', '2026-02-06', '0.9', '3.8', '0.47'],
    ['0017', '00452', '2026-02-09', '<0.5', '2.9', '0.36'],
    ['0018', '00452', '2026-02-10', '1.1', '3.3', '0.44'],
    ['0019', '00452', '2026-02-11', '0.7', '4.0', '0.49'],
    ['0020', '00452', '2026-02-12', '1.4', '3.6', '0.41'],
    ['0021', '00452', '2026-02-13', '0.6', '2.8', '0.39'],
  ];
  return { name: 'csv_leading_zero_ids_ndl.csv', bytes: utf8(delimited(rows)) };
}

/** Gulf of Mexico well locations: two swapped pairs and two typos outside the valid range. */
function latLonCsv() {
  const rows = [
    ['well_id', 'Area', 'Latitude', 'Longitude', 'Water depth (ft)'],
    ['GM-001', 'Area A', '28.1432', '-91.2875', '85.3'],
    ['GM-002', 'Area A', '28.2109', '-91.4021', '92.7'],
    ['GM-003', 'Area A', '28.0876', '-91.6630', '101.4'],
    ['GM-004', 'Area B', '-92.4410', '28.7351', '64.0'],
    ['GM-005', 'Area B', '28.6625', '-92.7184', '58.9'],
    ['GM-006', 'Area B', '128.3307', '-93.6612', '120.6'],
    ['GM-007', 'Area C', '27.8841', '-93.9057', '188.2'],
    ['GM-008', 'Area C', '27.7519', '-94.0533', '214.5'],
    ['GM-009', 'Area C', '-94.1026', '27.9184', '176.8'],
    ['GM-010', 'Area D', '27.6203', '-94.6118', '256.1'],
    ['GM-011', 'Area D', '28.0554', '-193.4471', '149.3'],
    ['GM-012', 'Area D', '27.5338', '-94.8292', '271.9'],
  ];
  return { name: 'csv_latlon_swapped_out_of_range.csv', bytes: utf8(delimited(rows)) };
}

const SCADA_START = '2026-04-01T00:00:00Z';

/** Hourly SCADA data for two assets with gaps, a duplicate, a flatline, spikes and rows out of order. */
function timeSeriesCsv() {
  const rand = mulberry32(3_141);
  const rows = [['asset_id', 'timestamp', 'Pressure (barg)', 'Flow (m3/h)', 'Temperature (degC)']];
  rows.push(...assetSeries('P-101', rand, { missing: [10, 14], duplicate: 30, flat: [20, 27], tempSpike: 38 }));
  rows.push(...assetSeries('P-102', rand, { missing: [25, 28], swap: 40, pressureSpike: 16 }));
  assertSeries('time series', rows.slice(1), {
    id: 0,
    time: 1,
    measures: [2, 3, 4],
    spikes: [`P-101|${addHours(SCADA_START, 38)}|4`, `P-102|${addHours(SCADA_START, 16)}|2`],
    flat: { 'P-101|3': 8 },
  });
  return { name: 'csv_timeseries_gaps_dups_flatline_spike.csv', bytes: utf8(delimited(rows)) };
}

/**
 * @typedef {{ missing: [number, number]; duplicate?: number; flat?: [number, number]; tempSpike?: number;
 *   swap?: number; pressureSpike?: number }} SeriesFaults
 */

/**
 * The present hours' index of each planted hour, mapped to its exact value.
 * @param {readonly number[]} hours
 * @param {(hour: number) => number | undefined} plant
 */
function plantedAt(hours, plant) {
  /** @type {Map<number, number>} */
  const planted = new Map();
  hours.forEach((hour, i) => {
    const value = plant(hour);
    if (value !== undefined) planted.set(i, value);
  });
  return planted;
}

/** The logger's second record for the duplicated hour: slightly different readings. */
const SECOND_RECORD = [{ offset: 0.04 }, { offset: 0.3 }, { offset: -0.05 }];

/**
 * @param {string} id
 * @param {() => number} rand
 * @param {SeriesFaults} f
 */
function assetSeries(id, rand, f) {
  const slots = range(48)
    .filter((h) => h < f.missing[0] || h > f.missing[1])
    .flatMap((h) => (h === f.duplicate ? [h, h] : [h]));
  /** @param {number} h */
  const wave = (h) => Math.sin((2 * Math.PI * h) / 24);
  /** @param {number} h */
  const inFlat = (h) => f.flat !== undefined && h >= f.flat[0] && h <= f.flat[1];
  /** @param {number} col */
  const second = (col) => repeats(slots, () => SECOND_RECORD[col] ?? {});
  const pressure = quietSeries({
    base: slots.map((h) => 32 + 0.5 * wave(h)),
    amplitude: 0.15,
    digits: 2,
    rand,
    copies: second(0),
    planted: plantedAt(slots, (h) => (h === f.pressureSpike ? 32 + 0.5 * wave(h) + 9 : undefined)),
  });
  const flow = quietSeries({
    base: slots.map((h) => 150 + 2 * wave(h)),
    amplitude: 0.8,
    digits: 2,
    rand,
    copies: second(1),
    planted: plantedAt(slots, (h) => (inFlat(h) ? 149.5 : undefined)),
  });
  const temperature = quietSeries({
    base: slots.map((h) => 61 + 1.5 * wave(h)),
    amplitude: 0.3,
    digits: 2,
    rand,
    copies: second(2),
    planted: plantedAt(slots, (h) => (h === f.tempSpike ? 61 + 1.5 * wave(h) + 24 : undefined)),
  });
  const rows = slots.map((h, i) => [id, addHours(SCADA_START, h), at(pressure, i), at(flow, i), at(temperature, i)]);
  if (f.swap !== undefined) swapWithNext(rows, f.swap);
  return rows;
}

/**
 * Writes the row for `hour` after the row for `hour + 1`.
 * @param {string[][]} rows
 * @param {number} hour
 */
function swapWithNext(rows, hour) {
  const ts = addHours(SCADA_START, hour);
  const i = rows.findIndex((r) => r[1] === ts);
  const [a, b] = [rows[i], rows[i + 1]];
  if (i < 0 || a === undefined || b === undefined) throw new Error(`No rows to swap at hour ${hour}.`);
  rows[i] = b;
  rows[i + 1] = a;
}

// ---------------------------------------------------------------------------------------------
// Historian exports

const PI_START = '2026-12-17T00:00:00Z';
const PI_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The hour `hours` after PI_START in the PI System's time format, 'DD-MMM-YY hh:mm:ss'.
 * @param {number} hours
 */
function piTime(hours) {
  const d = new Date(Date.parse(PI_START) + hours * 3_600_000);
  /** @param {number} n */
  const two = (n) => String(n).padStart(2, '0');
  const date = `${two(d.getUTCDate())}-${PI_MONTHS[d.getUTCMonth()] ?? ''}-${two(d.getUTCFullYear() % 100)}`;
  return `${date} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
}

/**
 * @typedef {{ tag: string; level: number; swing: number; amplitude: number; digits: number;
 *   states?: Record<number, string>; missing?: readonly number[] }} PiTag
 *   level and swing shape a daily wave; states maps an hour to the digital state written there
 */

/** Hourly tags of one day: a flow, a pressure and a temperature, with the states their scans recorded. */
const PI_TAGS = /** @type {const} */ ({
  flow: { tag: 'FIC-101.PV', level: 1250, swing: 15, amplitude: 2, digits: 1 },
  pressure: { tag: 'PT-201.PV', level: 68.4, swing: 0.6, amplitude: 0.08, digits: 2 },
  temperature: { tag: 'TI-301.PV', level: 41.5, swing: 1.2, amplitude: 0.15, digits: 2 },
});

/**
 * One tag's values by hour: quiet readings, generated for the hours that hold one so the spike
 * test reads them exactly as the rules will once the states are empty, then the states.
 * @param {PiTag} t
 * @param {() => number} rand
 * @returns {Map<number, string>}
 */
function piValues(t, rand) {
  const states = t.states ?? {};
  const hours = range(24).filter((h) => !(t.missing ?? []).includes(h));
  const readings = hours.filter((h) => states[h] === undefined);
  const values = quietSeries({
    base: readings.map((h) => t.level + t.swing * Math.sin((2 * Math.PI * h) / 24)),
    amplitude: t.amplitude,
    digits: t.digits,
    rand,
  });
  const byHour = new Map(readings.map((h, i) => [h, at(values, i)]));
  return new Map(hours.map((h) => [h, states[h] ?? byHour.get(h) ?? '']));
}

/** @param {string} text */
function isPiState(text) {
  return Number.isNaN(Number(text));
}

/**
 * A historian's long export, one row per tag and time: times in the PI System's format with
 * two-digit years, digital states in place of failed readings, and a pressure tag that was not
 * archived for five hours.
 */
function historianLongCsv() {
  const rand = mulberry32(1_217);
  /** @type {PiTag[]} */
  const tags = [
    { ...PI_TAGS.flow, states: { 5: 'I/O Timeout', 6: 'I/O Timeout' } },
    { ...PI_TAGS.pressure, states: { 12: 'Shutdown' }, missing: [15, 16, 17, 18, 19] },
    { ...PI_TAGS.temperature, states: { 11: 'Bad', 12: 'Scan Off' } },
  ];
  const rows = [['Tag', 'Timestamp', 'Value']];
  for (const t of tags) for (const [h, v] of piValues(t, rand)) rows.push([t.tag, piTime(h), v]);
  const readings = rows.slice(1).filter((r) => !isPiState(r[2] ?? ''));
  assertSeries('historian long', readings, { id: 0, time: 1, measures: [2] });
  return { name: 'csv_historian_pi_long.csv', bytes: utf8(delimited(rows)) };
}

/**
 * The same kind of data written one column per tag, as a spreadsheet add-in samples it: states
 * among the readings, a valve's open/closed tag, and a tag that was not scanning all day.
 */
function historianWideCsv() {
  const rand = mulberry32(2_612);
  /** @type {PiTag[]} */
  const tags = [
    { ...PI_TAGS.flow, states: { 3: 'I/O Timeout', 4: 'I/O Timeout' } },
    { ...PI_TAGS.pressure, states: { 10: 'Shutdown' } },
    { ...PI_TAGS.temperature, states: { 13: 'Bad', 14: 'Comm Fail' } },
  ];
  const columns = tags.map((t) => piValues(t, rand));
  const rows = [['Timestamp', ...tags.map((t) => t.tag), 'XV-401.ST', 'FI-501.PV']];
  for (const h of range(24))
    rows.push([piTime(h), ...columns.map((c) => c.get(h) ?? ''), h >= 8 && h <= 11 ? 'CLOSED' : 'OPEN', 'Scan Off']);
  // Without an identifier the rules read the whole table as one series.
  tags.forEach((_, i) => {
    const readings = rows.slice(1).flatMap((r) => (isPiState(r[i + 1] ?? '') ? [] : [['', ...r]]));
    assertSeries(`historian wide column ${i + 1}`, readings, { id: 0, time: 1, measures: [i + 2] });
  });
  return { name: 'csv_historian_pi_wide.csv', bytes: utf8(delimited(rows)) };
}

/**
 * A gas terminal's SCADA log in local clock time, written without a time zone: two meters read
 * every hour, each across a change of the United Kingdom's clocks in 2026. FT-101 runs from noon
 * on 28 March to noon on 29 March, when the clocks went forward and 01:00 never showed; FT-102
 * from noon on 24 October to noon on 25 October, when they went back and 01:00 showed twice.
 */
function scadaLocalClockCsv() {
  const rand = mulberry32(2_903);
  const HOUR = 3_600_000;
  const meters = [
    // The first reading in UTC, the readings, and the instant the clocks changed, with the offsets
    // in hours before and after it.
    { id: 'FT-101', from: Date.UTC(2026, 2, 28, 12), count: 24, change: Date.UTC(2026, 2, 29, 1), before: 0, after: 1 },
    { id: 'FT-102', from: Date.UTC(2026, 9, 24, 11), count: 26, change: Date.UTC(2026, 9, 25, 1), before: 1, after: 0 },
  ];
  const rows = [['Meter', 'Timestamp', 'Pressure (barg)', 'Flow (MMscf/d)']];
  for (const m of meters) {
    const instants = range(m.count).map((i) => m.from + i * HOUR);
    const hourOfDay = instants.map((t) => new Date(t).getUTCHours());
    const pressure = quietSeries({
      base: hourOfDay.map((h) => 68.4 + 0.5 * Math.sin((2 * Math.PI * h) / 24)),
      amplitude: 0.05,
      digits: 2,
      rand,
    });
    const flow = quietSeries({
      base: hourOfDay.map((h) => 42.5 + 0.6 * Math.cos((2 * Math.PI * h) / 24)),
      amplitude: 0.05,
      digits: 2,
      rand,
    });
    instants.forEach((t, i) => {
      const offset = (t < m.change ? m.before : m.after) * HOUR;
      const local = new Date(t + offset).toISOString().slice(0, 16).replace('T', ' ');
      rows.push([m.id, local, at(pressure, i), at(flow, i)]);
    });
  }
  assertSeries('SCADA local clock', rows.slice(1), { id: 0, time: 1, measures: [2, 3] });
  return { name: 'csv_scada_local_clock.csv', bytes: utf8(delimited(rows)) };
}

/**
 * A compressor station's historian table, exported as SCADA tables are: each reading in its own
 * row with its tag, its time in milliseconds since 1970-01-01 00:00 UTC (Unix time), and the OPC
 * DA quality the server gave it. Two tags read every minute for twenty minutes from 00:00 UTC on
 * 1 July 2026. PT-301 lost its link for two readings (24, Bad: Comm Failure), which hold the last
 * good value, and was overridden once by an operator (216, Good: Local Override); TT-301 gave two
 * readings of last usable value (68, Uncertain: Last Usable Value), which hold its last value too.
 */
function scadaUnixMsOpcQualityCsv() {
  const rand = mulberry32(4_901);
  const MINUTE = 60_000;
  const from = Date.UTC(2026, 6, 1);
  const tags = [
    {
      tag: 'PT-301',
      base: 68.4,
      swing: 0.4,
      qualities: new Map([
        [6, 24],
        [7, 24],
        [15, 216],
      ]),
    },
    {
      tag: 'TT-301',
      base: 45.2,
      swing: 0.6,
      qualities: new Map([
        [12, 68],
        [13, 68],
      ]),
    },
  ];
  const minutes = range(20);
  const values = tags.map((t) => {
    // A held reading repeats the last one the server read well.
    const held = [...t.qualities].filter(([, q]) => q !== 216).map(([i]) => i);
    const copies = new Map(held.map((i) => [i, { from: Math.min(...held) - 1 }]));
    return quietSeries({
      base: minutes.map((m) => t.base + t.swing * Math.sin((2 * Math.PI * m) / 20)),
      amplitude: 0.03,
      digits: 2,
      rand,
      copies,
    });
  });
  const rows = [['Tag', 't_stamp', 'Value', 'Quality']];
  for (const m of minutes)
    tags.forEach((t, i) =>
      rows.push([t.tag, String(from + m * MINUTE), at(values[i] ?? [], m), String(t.qualities.get(m) ?? 192)]),
    );
  assertSeries('SCADA Unix milliseconds', rows.slice(1), { id: 0, time: 1, measures: [2] });
  return { name: 'csv_scada_unix_ms_opc_quality.csv', bytes: utf8(delimited(rows)) };
}

/**
 * Two meter runs' flow computers, exported with their times in seconds since 1970-01-01 00:00 UTC
 * (Unix time) and an OPC UA status name for each reading. Each meter reads every hour for twelve
 * hours from 00:00 UTC on 1 July 2026. M-101 did not answer at 04:00 (BadCommunicationError), so
 * that row has no values, gave its next reading as the last usable one (UncertainLastUsableValue)
 * and was overridden by an operator at 09:00 (GoodLocalOverride); M-102's pressure sensor failed
 * at 07:00 (BadSensorFailure), so its pressure is empty there.
 */
function scadaUnixSStatusWordsCsv() {
  const rand = mulberry32(4_902);
  const HOUR = 3_600;
  const from = Date.UTC(2026, 6, 1) / 1000;
  const meters = [
    {
      id: 'M-101',
      flow: 38.6,
      pressure: 61.8,
      statuses: new Map([
        [4, 'BadCommunicationError'],
        [5, 'UncertainLastUsableValue'],
        [9, 'GoodLocalOverride'],
      ]),
      empty: [4],
      emptyPressure: [4],
    },
    {
      id: 'M-102',
      flow: 44.1,
      pressure: 64.3,
      statuses: new Map([[7, 'BadSensorFailure']]),
      empty: [],
      emptyPressure: [7],
    },
  ];
  const hours = range(12);
  const series = meters.map((s) => ({
    flow: quietSeries({
      base: hours.map((h) => s.flow + 0.5 * Math.cos((2 * Math.PI * h) / 24)),
      amplitude: 0.05,
      digits: 2,
      rand,
    }),
    pressure: quietSeries({
      base: hours.map((h) => s.pressure + 0.4 * Math.sin((2 * Math.PI * h) / 24)),
      amplitude: 0.05,
      digits: 2,
      rand,
    }),
  }));
  const rows = [['epoch', 'Meter', 'Flow (MMscf/d)', 'Pressure (barg)', 'Status']];
  for (const h of hours)
    meters.forEach((s, i) => {
      const { flow, pressure } = series[i] ?? { flow: [], pressure: [] };
      rows.push([
        String(from + h * HOUR),
        s.id,
        s.empty.includes(h) ? '' : at(flow, h),
        s.emptyPressure.includes(h) ? '' : at(pressure, h),
        s.statuses.get(h) ?? 'Good',
      ]);
    });
  // The rows with no value are left out of the series checks, as the rules leave them.
  for (const measure of [2, 3]) {
    const readings = rows.slice(1).filter((r) => r[measure] !== '');
    assertSeries(`SCADA Unix seconds column ${measure}`, readings, { id: 1, time: 0, measures: [measure] });
  }
  return { name: 'csv_scada_unix_s_status_words.csv', bytes: utf8(delimited(rows)) };
}

/**
 * The run status of three compressors at two stations over 2026, exported as historians keep a
 * status: a row only when it changed, in time order, from the last change before the year to the
 * first after it. At North, K-102 runs beside K-101 in January and in its place in March and
 * October; K-101's link was lost for two days (COMM FAIL). At South, K-201 starts in April, has a
 * trip and a stop at one time in May, a change with no status in August, and no change after 15
 * October: its record does not say what it did after that.
 *
 * Of the year's 8,760 hours, any of North's equipment runs for 8,708.5 and all of it is stopped for
 * 3.5, and the link leaves 48 not known (K-102 was stopped meanwhile). K-201 runs for 4,428, is
 * stopped for 2,454, and 1,878 are not known. The browser test works them out from the rows below.
 */
function runStatusOnChangeCsv() {
  /** @type {[site: string, compressor: string, time: string, status: string][]} */
  const changes = [
    ['South', 'K-201', '2025-11-03T10:00:00Z', 'STOP'],
    ['North', 'K-101', '2025-12-20T08:00:00Z', 'RUN'],
    ['North', 'K-102', '2025-12-30T00:00:00Z', 'RUN'],
    ['North', 'K-102', '2026-02-01T00:00:00Z', 'STOP'],
    ['North', 'K-101', '2026-03-10T06:00:00Z', 'STOP'],
    ['North', 'K-102', '2026-03-10T07:00:00Z', 'RUN'],
    ['North', 'K-101', '2026-03-14T18:00:00Z', 'RUN'],
    ['North', 'K-102', '2026-03-14T20:00:00Z', 'STOP'],
    ['South', 'K-201', '2026-04-01T06:00:00Z', 'RUN'],
    ['South', 'K-201', '2026-05-20T06:00:00Z', 'TRIP'],
    ['South', 'K-201', '2026-05-20T06:00:00Z', 'STOP'],
    ['South', 'K-201', '2026-06-01T06:00:00Z', 'RUN'],
    ['North', 'K-101', '2026-06-30T12:00:00Z', 'COMM FAIL'],
    ['North', 'K-101', '2026-07-02T12:00:00Z', 'RUN'],
    ['South', 'K-201', '2026-08-10T00:00:00Z', ''],
    ['South', 'K-201', '2026-08-11T00:00:00Z', 'RUN'],
    ['North', 'K-101', '2026-10-01T00:00:00Z', 'TRIP'],
    ['North', 'K-102', '2026-10-01T02:30:00Z', 'RUN'],
    ['North', 'K-101', '2026-10-01T09:30:00Z', 'RUN'],
    ['North', 'K-102', '2026-10-01T11:00:00Z', 'STOP'],
    ['South', 'K-201', '2026-10-15T18:00:00Z', 'STOP'],
    ['North', 'K-101', '2027-01-04T07:00:00Z', 'STOP'],
    ['North', 'K-102', '2027-01-05T00:00:00Z', 'RUN'],
  ];
  const times = changes.map((c) => c[2]);
  if (times.some((t, i) => i > 0 && t < (times[i - 1] ?? '')))
    throw new Error('The run statuses are not in time order.');
  const rows = [['Site', 'Compressor', 'Timestamp', 'Run status'], ...changes];
  return { name: 'csv_run_status_on_change.csv', bytes: utf8(delimited(rows)) };
}

/**
 * Two gas meters as they ran from the gas day of 24 March to noon on 2 April 2026: readings in
 * MMscf/d one to five hours apart, each held until the next. The gas day of Great Britain starts at
 * 05:00 local time: 05:00 UTC until 28 March and 04:00 UTC from 29 March, as the clocks went forward
 * that morning, so the gas day of 28 March has 23 hours.
 */
function gasMeterRun() {
  const rand = mulberry32(5_101);
  const MINUTE = 60_000;
  /** @param {number} i the gas day, 0 for 24 March */
  const dayStart = (i) => Date.UTC(2026, 2, 24 + i, i >= 5 ? 4 : 5);
  const meters = [
    // FT-101's link to the historian was lost for 5.5 hours of 28 March; its flow computer counted on.
    {
      meter: 'FT-101',
      flow: 62.4,
      swing: 2.6,
      days: 3.4,
      lost: { from: Date.UTC(2026, 2, 28, 14), to: Date.UTC(2026, 2, 28, 19, 30) },
    },
    { meter: 'FT-102', flow: 45.2, swing: 1.9, days: 2.7, lost: null },
  ].map((m) => {
    /** @type {number[]} */
    const times = m.lost === null ? [] : [m.lost.to];
    for (let t = dayStart(0); t < Date.UTC(2026, 3, 2, 12); t += (60 + Math.floor(rand() * 241)) * MINUTE)
      times.push(t);
    times.sort((a, b) => a - b);
    const flows = quietSeries({
      base: times.map((t) => m.flow + m.swing * Math.sin((2 * Math.PI * (t - dayStart(0))) / (m.days * 1440 * MINUTE))),
      amplitude: 0.3,
      digits: 2,
      rand,
    });
    return { ...m, readings: times.map((t, i) => ({ at: t, flow: flows[i] ?? '' })) };
  });
  return { rand, dayStart, meters };
}

/**
 * The two meters (gasMeterRun) as their historian exports them from midnight UTC on 26 March:
 * `Meter`, `Timestamp` in UTC, `Flow (MMscf/d)`, one meter after the other, a row for each reading.
 * FT-101 writes `I/O Timeout` when its link was lost at 14:00 on 28 March and nothing until 19:30, so
 * 17.5 of that gas day's 23 hours have a flow. The first and the last gas day are read in part.
 */
function historianGasMetersCsv() {
  const time = (/** @type {number} */ t) => new Date(t).toISOString().replace('.000Z', 'Z');
  const rows = [['Meter', 'Timestamp', 'Flow (MMscf/d)']];
  for (const { meter, readings, lost } of gasMeterRun().meters) {
    for (const r of readings) {
      if (r.at < Date.UTC(2026, 2, 26) || (lost !== null && r.at >= lost.from && r.at < lost.to)) continue;
      if (r.at === lost?.to) rows.push([meter, time(lost.from), 'I/O Timeout']);
      rows.push([meter, time(r.at), r.flow]);
    }
  }
  const readings = rows.slice(1).filter((r) => r[2] !== 'I/O Timeout');
  assertSeries('historian gas meters', readings, { id: 0, time: 1, measures: [2] });
  return { name: 'csv_historian_gas_meters.csv', bytes: utf8(delimited(rows)) };
}

/**
 * The two meters (gasMeterRun) as accounting reports them: `Gas day` with the day first, `Meter`,
 * `Volume (Mscf)`, from 24 March to 1 April 2026. A volume is what the readings make over the gas
 * day, the hours the historian lost included, within 0.35 % as two systems count it, in whole Mscf.
 * FT-102's figure of 30 March has two digits exchanged, and its 31 March was never reported.
 */
function accountingGasDaysCsv() {
  const { rand, dayStart, meters } = gasMeterRun();
  const rows = [['Gas day', 'Meter', 'Volume (Mscf)']];
  for (const i of range(9)) {
    const day = new Date(Date.UTC(2026, 2, 24 + i)).toISOString().slice(0, 10).split('-').reverse().join('/');
    for (const { meter, readings } of meters) {
      // Hundredths of an MMscf/d held for so many minutes, all whole numbers: 144 make one Mscf.
      let held = 0;
      readings.forEach((r, n) => {
        const until = Math.min(readings[n + 1]?.at ?? r.at, dayStart(i + 1));
        const minutes = (until - Math.max(r.at, dayStart(i))) / 60_000;
        if (minutes > 0) held += minutes * Math.round(Number(r.flow) * 100);
      });
      const volume = String(Math.round((held / 144) * (1 + noise(rand, 0.0035))));
      const exchanged = `${volume[0]}${volume[2]}${volume[1]}${volume.slice(3)}`;
      if (meter === 'FT-102' && day === '30/03/2026') {
        if (Math.abs(Number(exchanged) / Number(volume) - 1) < 0.02) throw new Error(`${volume} hides its exchange.`);
        rows.push([day, meter, exchanged]);
      } else if (meter !== 'FT-102' || day !== '31/03/2026') {
        rows.push([day, meter, volume]);
      }
    }
  }
  return { name: 'csv_accounting_gas_days.csv', bytes: utf8(delimited(rows)) };
}

/**
 * What the chromatograph of gasChromatographHoursCsv works out its calorific value from: each peak's
 * usual share of the gas in mol%, how it swings over the day, its noise, and the summation factor and
 * the gross calorific value in kJ/mol that ISO 6976:2016 gives its component at 15 °C, C6+ as n-hexane.
 * @type {[peak: string, share: number, swing: number, noise: number, s: number, gross: number][]}
 */
const GAS_PEAKS = [
  ['Methane', 91.18, 0.42, 0.05, 0.04452, 891.51],
  ['Ethane', 5.41, -0.3, 0.02, 0.0919, 1562.14],
  ['Propane', 1.32, -0.08, 0.006, 0.1344, 2221.1],
  ['i-Butane', 0.214, -0.012, 0.001, 0.1722, 2870.58],
  ['n-Butane', 0.262, -0.015, 0.0012, 0.184, 2879.76],
  ['i-Pentane', 0.0412, -0.002, 0.0002, 0.2251, 3531.68],
  ['n-Pentane', 0.0318, -0.0016, 0.0002, 0.2361, 3538.6],
  ['C6+', 0.0214, -0.0009, 0.0001, 0.3001, 4198.24],
  ['Nitrogen', 0.812, 0.03, 0.004, 0.017, 0],
  ['CO2', 0.705, -0.04, 0.003, 0.0752, 0],
];

/**
 * A day of hourly analyses of a sales gas as the gas chromatograph's report gives them, under three
 * title rows: its peaks in mol% before they are scaled to 100 %, `H2S (ppmv)` and its own
 * `GCV (MJ/Sm3)` by ISO 6976:2016 at 15/15 °C, for which it scales whatever peaks it found and counts
 * C6+ as n-hexane. The totals are within 0.5 % of 100 %, but for: the calibration at 06:00, with no
 * values; 11:00, where the ethane peak was lost, so that its calorific value is 1.4 MJ/Sm3 too low; a
 * nitrogen peak below the baseline at 15:00, whose calorific value is 0.3 MJ/Sm3 too high; and 19:00,
 * when the sample pressure had fallen and every peak with it. H2S below 0.1 ppmv is written `<0.1`.
 * The only spikes are the calorific value at 11:00, nitrogen at 15:00 and methane at 19:00.
 */
function gasChromatographHoursCsv() {
  const rand = mulberry32(8);
  const hours = range(24);
  const [CALIBRATION, LOST, DRIFT, LOW] = [6, 11, 15, 19];
  /** What the injections of the hour hold of a whole one. */
  const injected = hours.map((h) => (h === LOW ? 0.972 : 1 + 0.0042 * Math.sin((2 * Math.PI * h) / 9)));
  const peaks = GAS_PEAKS.map(([peak, share, swing, amplitude]) => {
    const values = quietSeries({
      base: hours.map((h) => share + swing * Math.sin((2 * Math.PI * (h - 4)) / 24)),
      amplitude,
      digits: 6,
      rand,
    });
    return hours.map((h) => {
      if (h === CALIBRATION || (h === LOST && peak === 'Ethane')) return '';
      if (h === DRIFT && peak === 'Nitrogen') return '-0.0120';
      return fixed(Number(values[h]) * (injected[h] ?? 1), 4);
    });
  });
  const sulfide = hours.map((h) =>
    h === CALIBRATION ? '' : [2, 13, 20].includes(h) ? '<0.1' : fixed(0.6 + noise(rand, 0.35), 1),
  );
  /** @param {number} h */
  const gross = (h) => {
    const shares = peaks.map((p) => Math.max(Number(p[h]), 0));
    const total = shares.reduce((a, b) => a + b, 0);
    /** @param {number} of the place of the factor in GAS_PEAKS */
    const mean = (of) => shares.reduce((a, x, i) => a + x * Number(GAS_PEAKS[i]?.[of]), 0) / total;
    return (mean(5) * 101.325) / ((1 - mean(4) ** 2) * 8.3144621 * 288.15);
  };
  const rows = hours.map((h) => [
    addHours('2026-03-03T00:00:00Z', h),
    h === CALIBRATION ? 'Calibration' : h === LOW ? 'Low sample pressure' : 'Analysis',
    ...peaks.map((p) => p[h] ?? ''),
    sulfide[h] ?? '',
    h === CALIBRATION ? '' : fixed(gross(h), 3),
  ]);
  const totals = hours.map((h) => peaks.reduce((a, p) => a + Number(p[h]), 0));
  const far = hours.filter((h) => Math.abs((totals[h] ?? 0) - 100) > 0.5);
  if (far.join() !== [CALIBRATION, LOST, DRIFT, LOW].join()) {
    throw new Error(`Totals of the analyses: ${totals.map((x) => x.toFixed(2)).join(', ')}`);
  }
  const header = ['Time', 'Sample', ...GAS_PEAKS.map(([peak]) => `${peak} (mol%)`), 'H2S (ppmv)', 'GCV (MJ/Sm3)'];
  /** @type {Record<string, number | undefined>} the hour of each column's only spike */
  const spikes = { 'Methane (mol%)': LOW, 'Nitrogen (mol%)': DRIFT, 'GCV (MJ/Sm3)': LOST };
  header.slice(2).forEach((column, j) => {
    const read = rows.filter((r) => /^-?\d/.test(r[j + 2] ?? '')).map((r) => ['GC', r[0] ?? '', r[j + 2] ?? '']);
    const spike = spikes[column];
    assertSeries(column, read, {
      id: 0,
      time: 1,
      measures: [2],
      spikes: spike === undefined ? [] : [`GC|${rows[spike]?.[0]}|2`],
    });
  });
  const preamble = [
    'Analyser: GC-401 sales gas',
    'Peaks as found, not scaled to 100 %',
    'GCV: ISO 6976:2016, 15/15 °C, real gas, C6+ as n-hexane',
  ];
  return { name: 'csv_gas_chromatograph_hours.csv', bytes: utf8(delimited([header, ...rows], { preamble })) };
}

/** The components of LNG_CARGOES, in its order, by their names in src/gas. */
const LNG_COMPONENTS = ['methane', 'ethane', 'propane', 'isobutane', 'n-butane', 'isopentane', 'nitrogen'];

/**
 * What was measured of each cargo of lngCargoRegisterCsv: its number, ship and day, the volumes on
 * board in m³ before and after unloading, the mean temperature of the LNG and of the gas above it in
 * °C, the pressure of that gas in mbar, the gas burned in the engine room meanwhile in MMBtu, and
 * the composition in mol%. An empty text is what the register leaves blank.
 * @type {[cargo: string, ship: string, day: string, before: string, after: string, lng: string,
 *   vapour: string, pressure: string, engineRoom: string, composition: string][]}
 */
const LNG_CARGOES = [
  [
    '26-001',
    'Fulmar',
    '2026-01-05',
    '170412.6',
    '3187.2',
    '-159.9',
    '-137.4',
    '1108',
    '428',
    '90.912 6.431 1.683 0.318 0.402 0.021 0.233',
  ],
  [
    '26-002',
    'Gannet',
    '2026-01-12',
    '172880.4',
    '2950.8',
    '-160.6',
    '-141.0',
    '1096',
    '',
    '96.781 2.714 0.352 0.049 0.061 - 0.043',
  ],
  [
    '26-003',
    'Skua',
    '2026-01-20',
    '143905.1',
    '1842.7',
    '-159.4',
    '-133.9',
    '1121',
    '516',
    '88.874 8.421 1.602 0.171 0.198 - 0.734',
  ],
  [
    '26-004',
    'Tern',
    '2026-01-27',
    '168233.9',
    '3305.5',
    '-160.1',
    '-138.8',
    '1102',
    '391',
    '92.046 5.772 1.297 0.204 0.236 0.008 0.437',
  ],
  [
    '26-005',
    'Fulmar',
    '2026-02-03',
    '169977.0',
    '3154.9',
    '-160.0',
    '-136.6',
    '1105',
    '436',
    '91.036 6.352 1.641 0.309 0.394 0.019 0.249',
  ],
  [
    '26-006',
    'Gannet',
    '2026-02-11',
    '173102.2',
    '3018.3',
    '-160.3',
    '-140.2',
    '1099',
    '',
    '96.902 2.618 0.331 0.047 0.058 - 0.044',
  ],
  [
    '26-007',
    'Tern',
    '2026-02-17',
    '168440.7',
    '3290.1',
    '-159.7',
    '-137.5',
    '1110',
    '402',
    '91.874 5.903 1.331 0.211 0.243 0.009 0.429',
  ],
  [
    '26-008',
    'Skua',
    '2026-02-25',
    '144210.8',
    '1795.4',
    '-159.6',
    '-134.8',
    '1117',
    '508',
    '88.951 8.366 1.577 0.168 0.195 - 0.743',
  ],
  [
    '26-009',
    'Fulmar',
    '2026-03-04',
    '170655.3',
    '3240.9',
    '-157.9',
    '-131.5',
    '1148',
    '441',
    '90.874 6.462 1.691 0.322 0.405 0.022 0.224',
  ],
  [
    '26-010',
    'Gannet',
    '2026-03-11',
    '172671.9',
    '2887.6',
    '-160.4',
    '-140.8',
    '1097',
    '',
    '96.845 2.664 0.342 0.048 0.059 - 0.042',
  ],
  [
    '26-011',
    'Tern',
    '2026-03-19',
    '167985.2',
    '3266.8',
    '-160.2',
    '-139.1',
    '1101',
    '387',
    '92.113 5.714 1.285 0.201 0.232 0.007 0.448',
  ],
  [
    '26-012',
    'Skua',
    '2026-03-26',
    '144087.5',
    '1811.2',
    '-159.5',
    '-134.1',
    '1119',
    '511',
    '88.902 8.397 1.594 0.170 0.197 - 0.740',
  ],
  [
    '26-013',
    'Fulmar',
    '2026-04-02',
    '170236.8',
    '3161.4',
    '-159.8',
    '-136.9',
    '1106',
    '431',
    '90.953 6.407 1.664 0.314 0.399 0.020 0.243',
  ],
  [
    '26-014',
    'Gannet',
    '2026-04-10',
    '172945.6',
    '2972.5',
    '-160.5',
    '-140.6',
    '1095',
    '',
    '96.823 2.681 0.347 0.048 0.060 - 0.041',
  ],
  [
    '26-015',
    'Tern',
    '2026-04-17',
    '168102.4',
    '3279.6',
    '-160.0',
    '-138.5',
    '1104',
    '395',
    '92.008 5.803 1.309 0.206 0.239 0.008 0.427',
  ],
  [
    '26-016',
    'Skua',
    '2026-04-25',
    '143988.0',
    '1828.9',
    '-159.7',
    '-135.2',
    '1116',
    '503',
    '88.927 8.385 1.585 0.169 0.196 - 0.738',
  ],
];

/**
 * How the energy of a cargo is worked out here, apart from the engines, from the tables of src/gas:
 * the revised Klosek-McKinley density of ISO 6578, the calorific value of ISO 6976:2016, and the
 * displaced gas as pure methane at 15 °C, as the general formula of the GIIGNL handbook takes them.
 */
function lngCalculator() {
  /** @param {string} file */
  const data = (file) => JSON.parse(readFileSync(join(ROOT, 'src', 'gas', file), 'utf8'));
  const gas = data('components-2026.1.json');
  const lng = data('lng-density-2026.1.json');
  /** @param {string} id */
  const values = (id) => gas.components.find((/** @type {{ id: string }} */ c) => c.id === id);
  const parts = LNG_COMPONENTS.map(values);
  const volumes = LNG_COMPONENTS.map(
    (id) => lng.molarVolumes.find((/** @type {{ id: string }} */ v) => v.id === id).volumes,
  );
  /** The value at x of the line through the places of xs around it, or its last two. @param {number[]} xs @param {number[]} ys @param {number} x */
  const between = (xs, ys, x) => {
    const i = Math.min(xs.filter((v) => v <= x).length, xs.length - 1);
    const [x0 = 0, x1 = 0, y0 = 0, y1 = 0] = [xs[i - 1], xs[i], ys[i - 1], ys[i]];
    return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
  };
  /** @param {number[]} x @param {(i: number) => number} of */
  const mean = (x, of) => x.reduce((a, share, i) => a + (share / 100) * of(i), 0);
  /** @param {number[]} x */
  const molarMass = (x) => mean(x, (i) => parts[i].molarMass);
  /** kg/m³ at t °C @param {number[]} x @param {number} t */
  const density = (x, t) => {
    const kelvin = t + 273.15;
    const [k1, k2] = [lng.k1, lng.k2].map((/** @type {number[][]} */ table) => {
      const rows = table.map((row) => between(lng.correctionMolarMasses, row, molarMass(x)));
      return between(lng.correctionTemperatures, rows, kelvin) / 1000;
    });
    const [methane = 0, nitrogen = 0] = [x[0], x[6]].map((share) => (share ?? 0) / 100);
    const correction = (k1 ?? 0) + (((k2 ?? 0) - (k1 ?? 0)) * nitrogen) / lng.nitrogenAtK2;
    return molarMass(x) / (mean(x, (i) => between(lng.temperatures, volumes[i], kelvin)) - correction * methane);
  };
  /** MJ/kg at a combustion temperature of t °C @param {number[]} x @param {number} t */
  const gross = (x, t) =>
    mean(x, (i) => parts[i].grossCalorificValues[gas.combustionTemperatures.indexOf(t)]) / molarMass(x);
  /** MJ in a m³ of methane at 15 °C and 101.325 kPa, burned at 15 °C. */
  const methane = (values('methane').grossCalorificValues[1] * 101.325) / ((1 - 0.04452 ** 2) * 8.3144621 * 288.15);
  /** MJ in the gas that takes the place of m³ of LNG, at t °C and p mbar @param {number} volume @param {string} t @param {string} p */
  const displaced = (volume, t, p) => (volume * methane * 288.15 * Number(p)) / ((Number(t) + 273.15) * 1013.25);
  return { density, gross, displaced };
}

/** The shares of a cargo's composition, in mol%: as written, and as numbers. @param {string} cargo @param {string} composition */
function lngShares(cargo, composition) {
  const shares = composition.split(' ').map((share) => (share === '-' ? '' : share));
  const x = shares.map(Number);
  if (Math.abs(x.reduce((a, b) => a + b, 0) - 100) > 1e-9) throw new Error(`${cargo} does not add up to 100 %.`);
  return { shares, x };
}

const MJ_PER_MMBTU = 1055.05585262;
const MJ_PER_MWH = 3600;

/**
 * A register of the cargoes that an LNG terminal took in, under two title rows: what was measured of
 * each, and the density, the gross calorific value and the energy delivered that were stated for it.
 * They follow the revised Klosek-McKinley method of ISO 6578, ISO 6976:2016 at 15 °C and the general
 * formula of the GIIGNL handbook, with the displaced gas as pure methane at 15 °C, and are rounded
 * only as they are written. Four of them are wrong as such values go wrong: 26-003 has the density of
 * the LNG as it was loaded, 2.4 K colder; 26-006 the calorific value at 25 °C; 26-010 leaves the
 * displaced gas in; and 26-015 has its energy in MWh. Four cargoes cannot be recalculated: 26-005 has
 * no volume after unloading, 26-007 two digits of its ethane exchanged, so that it adds up to 103.6 %,
 * 26-009 is too warm for the method, and 26-012 has its two volumes exchanged. Pentane that was not
 * found and engine rooms that burned no gas are left blank.
 */
function lngCargoRegisterCsv() {
  const { density, gross, displaced } = lngCalculator();
  const rows = LNG_CARGOES.map(([cargo, ship, day, before, after, t, tVapour, pVapour, engineRoom, composition]) => {
    const { shares, x } = lngShares(cargo, composition);
    const volume = Number(before) - Number(after);
    const kgPerM3 = density(x, Number(t) - (cargo === '26-003' ? 2.4 : 0));
    const mjPerKg = gross(x, cargo === '26-006' ? 25 : 15);
    const gas = cargo === '26-010' ? 0 : displaced(volume, tVapour, pVapour);
    const mmbtu = (volume * kgPerM3 * mjPerKg - gas) / MJ_PER_MMBTU - Number(engineRoom);
    const written = {
      before: cargo === '26-012' ? after : before,
      after: cargo === '26-012' ? before : cargo === '26-005' ? '' : after,
      shares: shares.map((share, i) => (cargo === '26-007' && i === 1 ? share.replace('5.9', '9.5') : share)),
      energy: cargo === '26-015' ? mmbtu * 0.293_071_070_172 : mmbtu,
    };
    return [
      ...[cargo, ship, day, written.before, written.after, t, tVapour, pVapour, ...written.shares, engineRoom],
      ...[fixed(kgPerM3, 2), fixed(mjPerKg, 3), fixed(written.energy, 0)],
    ];
  });
  const header = [
    ...['Cargo', 'Ship', 'Unloaded', 'Before unloading (m3)', 'After unloading (m3)'],
    ...['LNG temperature (°C)', 'Vapour temperature (°C)', 'Vapour pressure (mbar)'],
    ...['Methane', 'Ethane', 'Propane', 'i-Butane', 'n-Butane', 'i-Pentane', 'Nitrogen'].map((x) => `${x} (mol%)`),
    ...['Gas to engine room (MMBtu)', 'Density (kg/m3)', 'GCV (MJ/kg)', 'Energy delivered (MMBtu)'],
  ];
  const preamble = [
    'LNG cargoes unloaded, January to April 2026',
    'Gross calorific values at 15 °C, displaced gas taken as methane at 15 °C',
  ];
  return { name: 'csv_lng_cargo_register.csv', bytes: utf8(delimited([header, ...rows], { preamble })) };
}

/** The cargo that the terminal has and the ships' register does not, in the form of LNG_CARGOES. */
const LNG_LATE_CARGO = /** @type {(typeof LNG_CARGOES)[number]} */ ([
  '26-017',
  'Fulmar',
  '2026-04-30',
  '170388.2',
  '3170.6',
  '-159.8',
  '-136.8',
  '1107',
  '433',
  '90.941 6.417 1.667 0.314 0.399 0.020 0.242',
]);

/**
 * How far the terminal's figures of a cargo are from the ship's, in the order of LNG_CARGOES: its
 * volume in m³, the temperature of its LNG in K, and its calorific value in MJ/kg. The ship Tern
 * measures about 0.25 % less than the terminal at every call; the terminal had 26-013 1.2 K warmer,
 * where the same mass takes some 618 m³ more.
 * @type {[volume: number, temperature: number, calorific: number][]}
 */
const LNG_SHORE = [
  [-41.7, 0.03, 0.004],
  [63.5, -0.02, -0.003],
  [-28.4, 0.02, 0.002],
  [412.6, 0, -0.002],
  [37.9, 0.01, 0.003],
  [-55.1, 0.02, -0.002],
  [419.3, -0.01, 0.003],
  [22.6, -0.03, -0.004],
  [-47.2, 0.02, 0.002],
  [18.8, 0.01, 0.003],
  [405.8, 0.02, -0.003],
  [-19.5, -0.01, 0.001],
  [624.5, 1.2, 0.002],
  [-36.4, 0.01, -0.002],
  [415.2, 0.01, 0.002],
  [0, 0, 0],
  [0, 0, 0],
];

/**
 * The cargoes of lngCargoRegisterCsv as the terminal measured them in its own tanks and with its own
 * chromatograph, as a European accounting system writes them: semicolons, decimal commas, days first,
 * CRLF, energies in MWh, and the day each unloading was completed, the one after it began. The
 * energies follow the same formula, of the terminal's own figures. It has no density for 26-014, does
 * not have 26-016 yet, and has 26-017, which the other register lacks.
 */
function lngShoreRegisterCsv() {
  const { density, gross, displaced } = lngCalculator();
  const cargoes = [...LNG_CARGOES, LNG_LATE_CARGO];
  const rows = cargoes.flatMap(([cargo, ship, day, before, after, t, tVapour, pVapour, engineRoom, composition], i) => {
    if (cargo === '26-016') return [];
    const [more = 0, warmer = 0, richer = 0] = LNG_SHORE[i] ?? [];
    const { x } = lngShares(cargo, composition);
    const volume = Number(before) - Number(after) + more;
    const [kgPerM3, mjPerKg] = [density(x, Number(t) + warmer), gross(x, 15) + richer];
    const mj = volume * kgPerM3 * mjPerKg - displaced(volume, tVapour, pVapour) - Number(engineRoom) * MJ_PER_MMBTU;
    const [y, m, d] = addDays(day, 1).split('-');
    const figures = [
      fixed(volume, 1),
      cargo === '26-014' ? '' : fixed(kgPerM3, 2),
      fixed(mjPerKg, 3),
      fixed(mj / MJ_PER_MWH, 0),
    ];
    return [[cargo, ship, `${d}.${m}.${y}`, ...figures.map((text) => text.replace('.', ','))]];
  });
  const header = [
    ...['Cargo number', 'Vessel', 'Completed', 'Volume received (m3)'],
    ...['Density (kg/m3)', 'GCV (MJ/kg)', 'Energy received (MWh)'],
  ];
  const preamble = [
    'LNG received in the shore tanks, January to April 2026',
    'Gross calorific values at 15 °C, energies in MWh',
  ];
  const text = delimited([header, ...rows], { delimiter: ';', eol: '\r\n', preamble });
  return { name: 'csv_lng_shore_register.csv', bytes: utf8(text) };
}

/** What the LNG carrier of lngNoonReportsCsv can hold, in m³ at 100 %. */
const CARRIER_CAPACITY = 174_000;

/**
 * The legs of lngNoonReportsCsv: the voyage, whether it was laden, the boil-off that the charter party
 * guarantees in % of the capacity per day, when it left (its offset from UTC then in hours) and the LNG
 * on board then in m³. Then its reports, each with the hours since the one before, those by which the
 * clocks were moved, the LNG that boiled off meanwhile in m³, the fuel oil burned in t, and what else
 * happened: LNG discharged in m³, or hours off hire.
 * @type {{ voyage: string; leg: string; guaranteed: string; left: string; offset: number; aboard: number;
 *   reports: [kind: string, hours: number, clocks: number, boilOff: number, fuel: number,
 *     other?: { discharged?: number; offHire?: number }][] }[]}
 */
const LNG_LEGS = [
  {
    voyage: '031',
    leg: 'Laden',
    guaranteed: '0.1',
    left: '2026-02-03T15:00:00Z',
    offset: 3,
    aboard: 170_312,
    reports: [
      ['Noon', 18, 0, 122, 2.2],
      ['Noon', 24, 0, 168, 2.9],
      ['Noon', 23, 1, 158, 2.7],
      ['Noon', 24, 0, 171, 3.1],
      ['Noon', 23, 1, 160, 2.8],
      ['Noon', 24, 0, 166, 3],
      ['Noon', 23, 1, 163, 2.6],
      ['Noon', 24, 0, 174, 2.8],
      ['Noon', 23, 1, 161, 2.9],
      ['Noon', 24, 0, 170, 3.2],
      ['Noon', 23, 1, 225, 4.1],
      ['Noon', 24, 0, 231, 4.4],
      ['Noon', 23, 1, 172, 3],
      ['Arrival', 18, 0, 127, 2.3],
      ['Departure', 38, 0, 246, 5.6, { discharged: 96_240 }],
      ['Noon', 16, 0, 97, 1.9],
      ['Arrival', 20, 0, 118, 2.5],
    ],
  },
  {
    voyage: '031',
    leg: 'Ballast',
    guaranteed: '0.06',
    left: '2026-02-21T13:00:00Z',
    offset: 9,
    aboard: 4118,
    reports: [
      ['Noon', 14, 0, 53, 8.1],
      ['Noon', 25, -1, 96, 14.6],
      ['Noon', 24, 0, 92, 13.9],
      ['Noon', 25, -1, 97, 14.8],
      ['Noon', 24, 0, 90, 14.1],
      ['Noon', 25, -1, 94, 14.5],
      ['Noon', 24, 0, 91, 13.8],
      ['Noon', 25, -1, 95, 14.9],
      ['Noon', 24, 0, 118, 6.2, { offHire: 14 }],
      ['Noon', 25, -1, 121, 12.4],
      ['Noon', 24, 0, 93, 14],
      ['Noon', 25, -1, 96, 14.7],
      ['Noon', 24, 0, 90, 13.7],
      ['Noon', 24, 0, 89, 14.2],
      ['Arrival', 17, 0, 64, 9.8],
    ],
  },
  {
    voyage: '032',
    leg: 'Laden',
    guaranteed: '0.1',
    left: '2026-03-10T07:00:00Z',
    offset: 3,
    aboard: 170_447,
    reports: [
      ['Noon', 26, 0, 181, 3.3],
      ['Noon', 23, 1, 160, 2.8],
      ['Noon', 24, 0, 167, 3],
      ['Noon', 23, 1, 159, 2.7],
    ],
  },
];

/**
 * A charterer's log of what an LNG carrier reported from the noon of one day to that of the next, under
 * two title rows: the ship's own time, UTC and the hours since the report before, the LNG on board in
 * whole m³, what was discharged, the hours off hire, the ship's own boil-off rate, the rate its charter
 * party guarantees, and the fuel oil on board. It sails east laden, where its clocks go forward and a
 * day has 23 hours, and back in ballast, where a day has 25. The ship takes the boil-off from noon to
 * noon for that of a day, whatever its length. Five slips are planted, as such logs have them: the noon
 * of 7 February stands after that of the 8th; the LNG on board is n/a on 10 February, so the rate that
 * the ship states a day later is that of two days; two digits of 13 February are exchanged, so that
 * there is more LNG than the day before; the departure from the first port, with what was discharged
 * there, was sent twice; and the noon of 27 February is missing.
 */
function lngNoonReportsCsv() {
  let fuel = 1482.6;
  let ms = Number.NaN;
  const rows = LNG_LEGS.flatMap(({ voyage, leg, guaranteed, left, reports, ...at }) => {
    let { offset, aboard } = at;
    const before = ms;
    ms = Date.parse(left);
    /** @param {string} kind @param {string} hours @param {string} discharged @param {number} offHire @param {string} rate */
    const row = (kind, hours, discharged, offHire, rate) => [
      ...[voyage, leg, kind, new Date(ms + offset * 3_600_000).toISOString().slice(0, 16).replace('T', ' ')],
      ...[`${new Date(ms).toISOString().slice(0, 16)}Z`, hours, String(aboard), discharged, String(offHire)],
      ...[rate, guaranteed, fixed(fuel, 1)],
    ];
    const inPort = Number.isNaN(before) ? '' : String((ms - before) / 3_600_000);
    return [
      row('Departure', inPort, '', 0, ''),
      ...reports.map(([kind, hours, clocks, boilOff, used, { discharged = 0, offHire = 0 } = {}]) => {
        ms += hours * 3_600_000;
        offset += clocks;
        aboard -= boilOff + discharged;
        fuel -= used;
        const rate = kind === 'Departure' ? '' : fixed((boilOff / CARRIER_CAPACITY) * 100, 3);
        return row(kind, String(hours), discharged === 0 ? '' : String(discharged), offHire, rate);
      }),
    ];
  });
  /** @param {string} ship */
  const of = (ship) => {
    const i = rows.findIndex((r) => r[3]?.startsWith(ship));
    if (i < 0) throw new Error(`The ship did not report at ${ship}.`);
    return i;
  };
  /** @param {string} ship @param {number} column @param {(text: string) => string} change */
  const slip = (ship, column, change) => {
    const cells = /** @type {string[]} */ (rows[of(ship)]);
    const [was = '', is] = [cells[column], change(cells[column] ?? '')];
    if (was === is) throw new Error(`Nothing to change in "${was}" of ${ship}.`);
    cells[column] = is;
  };
  slip('2026-02-10 12', 6, () => 'n/a');
  slip('2026-02-10 12', 9, () => '');
  slip('2026-02-11 12', 9, () => fixed(((163 + 174) / CARRIER_CAPACITY) * 100, 3));
  slip('2026-02-13 12', 6, (text) => text.replace(/^(\d{3})(\d)(\d)/, '$1$3$2'));
  rows.splice(of('2026-02-18 20'), 0, rows[of('2026-02-18 20')] ?? []);
  rows.splice(of('2026-02-07 12'), 2, rows[of('2026-02-08 12')] ?? [], rows[of('2026-02-07 12')] ?? []);
  rows.splice(of('2026-02-27 12'), 1);
  const header = [
    ...['Voyage', 'Leg', 'Report', 'Ship time', 'UTC', 'Since last report (h)', 'LNG on board (m³)'],
    ...['LNG discharged (m³)', 'Off-hire (h)', 'BOR (%/day)', 'Guaranteed (%/day)', 'VLSFO on board (t)'],
  ];
  const preamble = [
    'Reports of the LNG carrier Dunlin, voyages 031 and 032',
    'Capacity of the tanks 174 000 m³; boil-off guaranteed in % of the capacity per day',
  ];
  return { name: 'csv_lng_noon_reports.csv', bytes: utf8(delimited([header, ...rows], { preamble })) };
}

/**
 * The cargoes of lngEmissionsRegisterCsv: what was loaded of each in MMBtu, the emissions of the plant
 * in t of CO₂ equivalent and the methane among them in kg, and the plant's shrinkage factor, the gas
 * that went in for each unit that left. Then what its ship burned in t and vented in kg: on the way to
 * the plant and with the cargo, the gas of the main engines, that of the generators and the gas oil.
 * @type {{ cargo: string; ship: string; loaded: string; port: string; delivered: string; energy: number;
 *   plant: [co2e: number, methane: number, shrinkage: string];
 *   ballast: [main: number, generators: number, oil: number];
 *   laden: [main: number, generators: number, oil: number]; vented: number }[]}
 */
const PLANT_CARGOES = [
  {
    ...{ cargo: '26-101', ship: 'Skua', loaded: '2026-01-06', port: 'Easthaven', delivered: '2026-01-18' },
    ...{ energy: 3_781_400, plant: [20_431.6, 31_870, '1.0905'] },
    ...{ ballast: [668, 92, 12.4], laden: [742, 101, 13.1], vented: 410 },
  },
  {
    ...{ cargo: '26-102', ship: 'Petrel', loaded: '2026-01-15', port: 'Port Marrow', delivered: '2026-01-24' },
    ...{ energy: 3_792_150, plant: [20_512.9, 32_140, '1.0905'] },
    ...{ ballast: [489, 71, 9.2], laden: [561, 78, 9.8], vented: 0 },
  },
  {
    ...{ cargo: '26-103', ship: 'Gannet', loaded: '2026-01-27', port: 'Salt Quay', delivered: '2026-02-12' },
    ...{ energy: 3_768_900, plant: [20_398.2, 31_655, '1.0905'] },
    ...{ ballast: [871, 124, 16.3], laden: [989, 133, 17.5], vented: 655 },
  },
  {
    ...{ cargo: '26-104', ship: 'Skua', loaded: '2026-02-05', port: 'Easthaven', delivered: '2026-02-17' },
    ...{ energy: 3_785_250, plant: [20_690.7, 33_015, '1.0897'] },
    ...{ ballast: [655, 94, 12.1], laden: [738, 99, 13.4], vented: 380 },
  },
  {
    ...{ cargo: '26-105', ship: 'Petrel', loaded: '2026-02-14', port: 'Port Marrow', delivered: '2026-02-23' },
    ...{ energy: 3_779_600, plant: [20_655.3, 32_900, '1.0897'] },
    ...{ ballast: [496, 69, 0], laden: [554, 80, 9.6], vented: 0 },
  },
  {
    ...{ cargo: '26-106', ship: 'Gannet', loaded: '2026-03-04', port: 'Easthaven', delivered: '2026-03-16' },
    ...{ energy: 3_790_300, plant: [20_874.5, 34_260, '1.0912'] },
    ...{ ballast: [866, 121, 16], laden: [745, 103, 13], vented: 1240 },
  },
  {
    ...{ cargo: '26-107', ship: 'Skua', loaded: '2026-03-11', port: 'Salt Quay', delivered: '2026-03-27' },
    ...{ energy: 3_774_700, plant: [20_791.8, 34_105, '1.0912'] },
    ...{ ballast: [660, 90, 12.5], laden: [996, 131, 17.2], vented: 505 },
  },
  {
    ...{ cargo: '26-108', ship: 'Petrel', loaded: '2026-03-20', port: 'Easthaven', delivered: '2026-04-01' },
    ...{ energy: 3_783_050, plant: [20_836.1, 34_180, '1.0912'] },
    ...{ ballast: [492, 70, 9], laden: [751, 104, 13.3], vented: 290 },
  },
  {
    ...{ cargo: '26-109', ship: 'Gannet', loaded: '2026-04-02', port: 'Port Marrow', delivered: '2026-04-11' },
    ...{ energy: 3_787_500, plant: [20_204.4, 30_725, '1.0889'] },
    ...{ ballast: [671, 95, 12.2], laden: [558, 77, 9.9], vented: 175 },
  },
  {
    ...{ cargo: '26-110', ship: 'Skua', loaded: '2026-04-18', port: 'Easthaven', delivered: '2026-04-30' },
    ...{ energy: 3_776_850, plant: [20_147.9, 30_640, '1.0889'] },
    ...{ ballast: [874, 123, 16.6], laden: [739, 100, 12.9], vented: 0 },
  },
  {
    ...{ cargo: '26-111', ship: 'Petrel', loaded: '2026-04-26', port: 'Port Marrow', delivered: '2026-05-05' },
    ...{ energy: 3_794_200, plant: [20_239.3, 30_790, '1.0889'] },
    ...{ ballast: [663, 91, 12], laden: [566, 79, 9.5], vented: 220 },
  },
  {
    ...{ cargo: '26-112', ship: 'Gannet', loaded: '2026-05-07', port: 'Salt Quay', delivered: '2026-05-23' },
    ...{ energy: 3_771_300, plant: [20_318.5, 31_240, '1.0901'] },
    ...{ ballast: [487, 72, 9.4], laden: [984, 134, 17], vented: 610 },
  },
  {
    ...{ cargo: '26-113', ship: 'Skua', loaded: '2026-05-21', port: 'Easthaven', delivered: '2026-06-02' },
    ...{ energy: 3_780_750, plant: [20_369.9, 31_325, '1.0901'] },
    ...{ ballast: [669, 93, 12.3], laden: [747, 102, 13.2], vented: 465 },
  },
  {
    ...{ cargo: '26-114', ship: 'Petrel', loaded: '2026-06-03', port: 'Port Marrow', delivered: '2026-06-12' },
    ...{ energy: 3_788_900, plant: [20_566.2, 32_480, '1.0894'] },
    ...{ ballast: [494, 68, 9.1], laden: [552, 76, 9.7], vented: 0 },
  },
];

/** The three sister ships of PLANT_CARGOES. No ship has these IMO numbers: their check digits are wrong. */
const PLANT_SHIPS = new Map([
  ['Skua', '9000001'],
  ['Petrel', '9000002'],
  ['Gannet', '9000004'],
]);

/** What a t of a fuel emits, in t: the gas of slow-speed Otto engines and that of medium-speed ones, of which 1.7 % and 3.1 % leave unburned, and gas oil. */
const PLANT_FUELS = [
  { co2: 2.75, ch4: 0, n2o: 0.00011, slip: 0.017 },
  { co2: 2.75, ch4: 0, n2o: 0.00011, slip: 0.031 },
  { co2: 3.206, ch4: 0.00005, n2o: 0.00018, slip: 0 },
];

/** The t of CO₂ equivalent of what a ship burned, by the factors of Regulation (EU) 2015/757 and the potentials of AR5. @param {number[]} burned */
function plantShipCo2e(burned) {
  return burned.reduce((sum, t, i) => {
    const { co2, ch4, n2o, slip } = /** @type {(typeof PLANT_FUELS)[number]} */ (PLANT_FUELS[i]);
    return sum + t * ((1 - slip) * (co2 + 28 * ch4 + 265 * n2o) + 28 * slip);
  }, 0);
}

/**
 * A liquefaction plant's register of the cargoes that it loaded in the first half of 2026, under three
 * title rows, with what their chain and their ships emitted: the fields and the pipeline for each MMBtu
 * that left them, their shrinkage factors, the plant in all, the fuel of both voyages by engine, and
 * what the plant states for each MMBtu delivered. That is worked out here, apart from the engines: each
 * figure for the energy that left a stage is carried to the cargo, and all is divided by what was
 * delivered. Gas oil that was not burned and a mast that vented nothing are left blank. Six slips are
 * planted, as such registers have them: the gas of the main engines is missing of the laden voyage of
 * 26-104; the plant's factor of 26-106 is the share that was left, 0.9164, and not what went in for each
 * unit that left; the energies of 26-108 stand in each other's place; 26-109 was sent twice; the gas of
 * the generators of 26-111 has a minus sign on the ballast voyage; and the figure stated for 26-112 adds
 * up what each stage emits for a unit that leaves it, as if nothing were used on the way.
 */
function lngEmissionsRegisterCsv() {
  const rows = PLANT_CARGOES.map((c) => {
    const { cargo, energy, ballast, laden, vented } = c;
    const [plantCo2e, plantMethane, plant] = c.plant;
    const second = c.loaded >= '2026-04';
    const [fields, pipeline, shrinkage] = second ? ['2.18', '0.71', '1.012'] : ['2.31', '0.74', '1.013'];
    // What the ship burned of its cargo, and the LNG that it keeps to stay cold, never reach the buyer.
    const tonnes = Math.round(energy / 52.04 - laden[0] - laden[1] - 1_060);
    const delivered = Math.round(tonnes * 51.96);
    const ship = plantShipCo2e(ballast) + plantShipCo2e(laden) + (28 * vented) / 1000;
    const entered = energy * Number(plant);
    const before = (Number(fields) * entered * Number(shrinkage) + Number(pipeline) * entered) / 1000 + plantCo2e;
    const added = Number(fields) + Number(pipeline) + (plantCo2e * 1000) / energy + (ship * 1000) / delivered;
    const stated = cargo === '26-112' ? added : ((before + ship) * 1000) / delivered;
    /** @param {number} x @param {number} digits */
    const some = (x, digits) => (x === 0 ? '' : fixed(x, digits));
    const swapped = cargo === '26-108';
    return [
      ...[cargo, c.ship, PLANT_SHIPS.get(c.ship) ?? '', 'Curlew Point', c.loaded, c.port, c.delivered],
      ...(swapped ? [delivered, energy] : [energy, delivered]).map(String),
      ...[String(tonnes), fields, pipeline, shrinkage],
      ...[cargo === '26-106' ? fixed(1 / Number(plant), 4) : plant, fixed(plantCo2e, 1), String(plantMethane)],
      ...[String(ballast[0]), `${cargo === '26-111' ? '-' : ''}${ballast[1]}`, some(ballast[2], 1)],
      ...[cargo === '26-104' ? '' : String(laden[0]), String(laden[1]), some(laden[2], 1), some(vented, 0)],
      fixed(stated, 2),
    ];
  });
  const twice = rows.findIndex(([cargo]) => cargo === '26-109');
  rows.splice(twice, 0, rows[twice] ?? []);
  const header = [
    ...['Cargo', 'Vessel', 'IMO no.', 'Load port', 'Loaded on', 'Discharge port', 'Delivered on'],
    ...['Energy loaded (MMBtu)', 'Energy delivered (MMBtu)', 'LNG delivered (t)'],
    ...['Upstream (kgCO2e/MMBtu)', 'Pipeline (kgCO2e/MMBtu)', 'Pipeline shrinkage', 'Plant shrinkage'],
    ...['Plant emissions (tCO2e)', 'Plant methane (kg)'],
    ...['Main engine gas ballast (t)', 'Generator gas ballast (t)', 'MGO ballast (t)'],
    ...['Main engine gas laden (t)', 'Generator gas laden (t)', 'MGO laden (t)', 'Mast venting laden (kg)'],
    'Stated (kgCO2e/MMBtu)',
  ];
  const preamble = [
    'Curlew LNG: cargoes loaded from January to June 2026 and their emissions',
    'Upstream and pipeline for each MMBtu that left them; energies on the gross calorific value',
    'CO2 equivalents with 28 for methane and 265 for N2O; stated for each MMBtu delivered',
  ];
  return { name: 'csv_lng_emissions_register.csv', bytes: utf8(delimited([header, ...rows], { preamble })) };
}

/** Units written inside the cells, mixed within a column, and a numeric column with no unit at all. */
function mixedUnitsCsv() {
  const rows = [
    ['well_id', 'date', 'Pressure', 'Temperature', 'Choke size'],
    ['W-1', '2026-02-02', '1205.3 psia', '182 degF', '32'],
    ['W-2', '2026-02-02', '1310.5 psia', '176 °F', '28'],
    ['W-1', '2026-02-03', '1198.7 psia', '181 degF', '32'],
    ['W-2', '2026-02-03', '8310 kPa', '84 degC', '28'],
    ['W-1', '2026-02-04', '83.1 bar', '83 °C', '34'],
    ['W-2', '2026-02-04', '90.2 bar', '175 degF', '30'],
    ['W-1', '2026-02-05', '1190.2 psia', '180 degF', '34'],
    ['W-2', '2026-02-05', '1302.8 psia', '176 degF', '30'],
  ];
  return { name: 'csv_mixed_units_in_cells.csv', bytes: utf8(delimited(rows)) };
}

/** A legacy well master export: pipes, commas inside unquoted fields, no line break at the end. */
function pipeCsv() {
  const rows = [
    ['well_id', 'Well name', 'Operator', 'Spud date', 'TD (ft)', 'KB elevation (ft)', 'Status'],
    ['TX-1001', 'Mesa Verde 1H', 'Alder Basin Energy, Inc.', '2019-04-12', '14250', '2875.4', 'Producing'],
    ['TX-1002', 'Mesa Verde 2H', 'Alder Basin Energy, Inc.', '2019-06-03', '14810', '2879.1', 'Producing'],
    ['TX-1003', 'Coyote Draw 4', 'Brindle Creek Operating, LLC', '2020-01-22', '11320', '3011.7', 'Shut-in'],
    ['TX-1004', 'Coyote Draw 5', 'Brindle Creek Operating, LLC', '2020-03-15', '11475', '3008.2', 'Producing'],
    ['TX-1005', 'Salt Flat 7', 'Cobalt Flats Upstream', '2021-08-09', '9875', '2650.0', 'Plugged and abandoned'],
    ['TX-1006', 'Salt Flat 8', 'Cobalt Flats Upstream', '2021-10-30', '10020', '2655.6', 'Drilling'],
    ['TX-1007', 'Red Bluff 12', 'Alder Basin Energy, Inc.', '2022-05-17', '15420', '2902.3', 'Producing'],
    ['TX-1008', 'Red Bluff 14', 'Alder Basin Energy, Inc.', '2022-07-04', '15130', '2898.9', 'Temporarily abandoned'],
  ];
  return { name: 'csv_pipe_delimited.csv', bytes: utf8(delimited(rows, { delimiter: '|', finalEol: false })) };
}

/** One test per well; five values break physics, two look odd but are possible. */
function physicalImpossibleCsv() {
  const rows = [
    [
      'well_id',
      'test_date',
      'Pressure (psia)',
      'Temperature (degC)',
      'Oil (bbl/d)',
      'Gas (Mscf/d)',
      'Water cut (%)',
      'WHP (psig)',
    ],
    ['PI-01', '2026-02-02', '1845.2', '78.4', '1520.6', '1810.2', '14.20', '420.5'],
    ['PI-02', '2026-02-02', '-5.0', '77.9', '1488.1', '1795.4', '15.10', '415.2'],
    ['PI-03', '2026-02-03', '1902.7', '-300.0', '1610.3', '1902.8', '12.80', '431.9'],
    ['PI-04', '2026-02-03', '1876.4', '-10.0', '1575.9', '1850.1', '13.60', '428.7'],
    ['PI-05', '2026-02-04', '1799.3', '76.5', '-12.5', '1702.6', '18.40', '402.3'],
    ['PI-06', '2026-02-04', '1811.8', '79.1', '1498.4', '1766.0', '104.20', '409.8'],
    ['PI-07', '2026-02-05', '1858.0', '80.2', '1533.7', '1820.9', '-0.50', '-3.2'],
    ['PI-08', '2026-02-05', '1832.6', '78.8', '1547.2', '1833.3', '16.90', '418.4'],
    ['PI-09', '2026-02-06', '1867.9', '77.4', '1561.0', '1845.7', '15.70', '424.6'],
    ['PI-10', '2026-02-06', '1821.4', '79.6', '1529.8', '1812.5', '17.30', '412.1'],
  ];
  return { name: 'csv_physical_impossible.csv', bytes: utf8(delimited(rows)) };
}

// ---------------------------------------------------------------------------------------------
// GeoJSON fixtures

/** @param {unknown} doc */
function geojson(doc) {
  return utf8(`${JSON.stringify(doc, null, 2)}\n`);
}

/** @param {Record<string, unknown>} properties @param {unknown} geometry */
function feature(properties, geometry) {
  return { type: 'Feature', properties, geometry };
}

/** @param {number} lon @param {number} lat */
function point(lon, lat) {
  return { type: 'Point', coordinates: [lon, lat] };
}

function wellsWgs84() {
  const wells = [
    ['NS-W01', 'Alfa Øst', 'producing', '2014-03-11', 3520.5, 91.2, 1.8901, 58.4412],
    ['NS-W02', 'Alfa Øst', 'producing', '2014-07-02', 3612.0, 91.8, 1.8957, 58.4436],
    ['NS-W03', 'Alfa Øst', 'injector', '2015-01-19', 3388.4, 92.1, 1.8823, 58.4398],
    ['NS-W04', 'Bravo Sør', 'producing', '2016-05-27', 4105.7, 108.6, 2.1145, 58.2051],
    ['NS-W05', 'Bravo Sør', 'plugged', '2016-09-14', 3950.2, 109.3, 2.1201, 58.2087],
    ['NS-W06', 'Bravo Sør', 'producing', '2017-02-08', 4210.9, 107.9, 2.1088, 58.2016],
    ['NS-W07', 'Charlie Nord', 'producing', '2018-06-21', 2875.3, 76.4, 1.6542, 58.712],
    ['NS-W08', 'Charlie Nord', 'injector', '2018-11-03', 2990.8, 77.0, 1.6611, 58.7159],
    ['NS-W09', 'Charlie Nord', 'producing', '2019-04-16', 3044.1, 75.8, 1.6487, 58.7093],
    ['NS-W10', 'Charlie Nord', 'suspended', '2020-08-30', 2930.6, 76.9, 1.6575, 58.7181],
  ];
  const features = wells.map(([id, platform, status, spud, td, depth, lon, lat]) =>
    feature(
      { well_id: id, platform, status, spud_date: spud, 'TD (m)': td, 'Water depth (m)': depth },
      point(Number(lon), Number(lat)),
    ),
  );
  return { name: 'geojson_wells_points_wgs84.geojson', bytes: geojson({ type: 'FeatureCollection', features }) };
}

function legacyCrs27700() {
  const wells = [
    ['UK-ON-01', 'Kimmeridge Bay', 12.4, 391820.5, 79410.0],
    ['UK-ON-02', 'Wareham', 18.9, 392505.0, 87230.5],
    ['UK-ON-03', 'Arne', 7.6, 397640.0, 88115.0],
    ['UK-ON-04', 'Furzey Island', 4.1, 401110.5, 87390.0],
    ['UK-ON-05', 'Goathorn', 6.3, 401870.0, 85780.5],
    ['UK-ON-06', 'Bestwall', 9.8, 393725.0, 87845.0],
  ];
  const features = wells.map(([id, site, elevation, e, n]) =>
    feature({ well_id: id, site, 'Elevation (m)': elevation }, { type: 'Point', coordinates: [e, n] }),
  );
  const crs = { type: 'name', properties: { name: 'urn:ogc:def:crs:EPSG::27700' } };
  const doc = { type: 'FeatureCollection', name: 'onshore_wells_bng', crs, features };
  return { name: 'geojson_legacy_crs_27700.geojson', bytes: geojson(doc) };
}

/**
 * A closed square ring around (lon, lat) with half-width d, counter-clockwise.
 * @param {number} lon
 * @param {number} lat
 * @param {number} d
 */
function square(lon, lat, d) {
  return [
    [lon - d, lat - d],
    [lon + d, lat - d],
    [lon + d, lat + d],
    [lon - d, lat + d],
    [lon - d, lat - d],
  ];
}

function invalidGeometries() {
  const items = [
    ['well', 'valid point', point(1.7501, 57.4802)],
    [
      'lease',
      'ring not closed',
      {
        type: 'Polygon',
        coordinates: [
          square(1.8, 57.5, 0.01)
            .slice(0, 4)
            .concat([[1.795, 57.49]]),
        ],
      },
    ],
    [
      'platform',
      'valid polygon with a hole',
      { type: 'Polygon', coordinates: [square(1.9, 57.6, 0.02), square(1.9, 57.6, 0.005).reverse()] },
    ],
    [
      'lease',
      'ring with three positions',
      {
        type: 'Polygon',
        coordinates: [
          [
            [2.0, 57.7],
            [2.01, 57.7],
            [2.0, 57.7],
          ],
        ],
      },
    ],
    [
      'pipeline',
      'valid line',
      {
        type: 'LineString',
        coordinates: [
          [1.75, 57.48],
          [1.82, 57.52],
          [1.9, 57.6],
        ],
      },
    ],
    [
      'exclusion zone',
      'bow-tie ring crosses itself',
      {
        type: 'Polygon',
        coordinates: [
          [
            [2.1, 57.8],
            [2.12, 57.82],
            [2.12, 57.8],
            [2.1, 57.82],
            [2.1, 57.8],
          ],
        ],
      },
    ],
    ['pipeline', 'line with one position', { type: 'LineString', coordinates: [[1.76, 57.49]] }],
    ['well', 'longitude is null', { type: 'Point', coordinates: [null, 57.1] }],
    [
      'lease',
      'valid multipolygon',
      { type: 'MultiPolygon', coordinates: [[square(2.2, 57.9, 0.01)], [square(2.25, 57.9, 0.01)]] },
    ],
    ['lease', 'multipolygon without coordinates', { type: 'MultiPolygon', coordinates: [] }],
    ['well', 'geometry missing', null],
    ['exclusion zone', 'unknown geometry type', { type: 'Circle', coordinates: [1.8, 57.5], radius: 500 }],
  ];
  const features = items.map(([kind, note, geometry], i) =>
    feature({ asset_id: `A-${String(i + 1).padStart(2, '0')}`, kind, note }, geometry),
  );
  return { name: 'geojson_invalid_geometries.geojson', bytes: geojson({ type: 'FeatureCollection', features }) };
}

function swappedLonLat() {
  const wells = [
    ['WA-01', 72.4, 115.6214, -20.1132, false],
    ['WA-02', 74.9, 115.6588, -20.0871, false],
    ['WA-03', 81.3, 115.7402, -20.2245, true],
    ['WA-04', 69.8, 115.5931, -20.0419, false],
    ['WA-05', 88.0, 115.8117, -20.3306, false],
    ['WA-06', 92.6, 115.8743, -20.4012, true],
    ['WA-07', 77.1, 115.6995, -20.1658, false],
    ['WA-08', 85.5, 115.7826, -20.2871, false],
    ['WA-09', 96.2, 115.931, -20.4655, true],
    ['WA-10', 79.7, 115.7208, -20.198, false],
  ];
  const features = wells.map(([id, depth, lon, lat, swapped]) =>
    feature(
      { well_id: id, 'Water depth (m)': depth },
      swapped ? point(Number(lat), Number(lon)) : point(Number(lon), Number(lat)),
    ),
  );
  return { name: 'geojson_swapped_lonlat.geojson', bytes: geojson({ type: 'FeatureCollection', features }) };
}

function mixedGeometryNested() {
  const op = (/** @type {string} */ name, /** @type {number} */ share) => ({ name, share });
  const assets = [
    ['MX-01', 'well', op('Alder Basin Energy', 0.6), ['subsea', 'gas'], 45.5, '2015-06-01', true, point(1.81, 57.51)],
    [
      'MX-02',
      'pipeline',
      op('Alder Basin Energy', 0.6),
      ['export'],
      310,
      '2012-09-15',
      true,
      {
        type: 'LineString',
        coordinates: [
          [1.81, 57.51],
          [1.95, 57.6],
          [2.3, 57.75],
        ],
      },
    ],
    [
      'MX-03',
      'platform',
      op('Brindle Creek Operating', 1),
      ['manned', 'oil'],
      120,
      '2009-03-20',
      true,
      { type: 'Polygon', coordinates: [square(1.95, 57.6, 0.002)] },
    ],
    [
      'MX-04',
      'well cluster',
      op('Brindle Creek Operating', 1),
      ['subsea'],
      'pending',
      '2024-11-05',
      false,
      {
        type: 'MultiPoint',
        coordinates: [
          [2.01, 57.62],
          [2.02, 57.63],
        ],
      },
    ],
    [
      'MX-05',
      'flowlines',
      op('Cobalt Flats Upstream', 0.35),
      [],
      60.25,
      '2018-02-12',
      true,
      {
        type: 'MultiLineString',
        coordinates: [
          [
            [2.01, 57.62],
            [1.95, 57.6],
          ],
          [
            [2.02, 57.63],
            [1.95, 57.6],
          ],
        ],
      },
    ],
    [
      'MX-06',
      'field',
      op('Cobalt Flats Upstream', 0.35),
      ['gas', 'condensate'],
      250,
      '2011-07-30',
      true,
      { type: 'MultiPolygon', coordinates: [[square(2.4, 57.8, 0.05)], [square(2.6, 57.85, 0.04)]] },
    ],
    [
      'MX-07',
      'facility',
      op('Alder Basin Energy', 0.6),
      ['onshore'],
      400,
      null,
      true,
      {
        type: 'GeometryCollection',
        geometries: [
          point(-2.1, 57.2),
          {
            type: 'LineString',
            coordinates: [
              [-2.1, 57.2],
              [-2.05, 57.22],
            ],
          },
        ],
      },
    ],
    [
      'MX-08',
      'well',
      op('Brindle Creek Operating', 1),
      ['subsea', 'oil'],
      38.75,
      '2021-04-18',
      false,
      point(2.03, 57.64),
    ],
  ];
  const features = assets.map(([id, type, operator, tags, capacity, commissioned, active, geometry]) => {
    /** @type {Record<string, unknown>} */
    const props = { asset_id: id, asset_type: type, operator, tags, 'Capacity (MMscf/d)': capacity };
    // MX-07 has no commissioning date in the source system: the key is absent, not null.
    if (commissioned !== null) props['commissioned'] = commissioned;
    props['active'] = active;
    return feature(props, geometry);
  });
  return {
    name: 'geojson_mixed_geometry_nested_props.geojson',
    bytes: geojson({ type: 'FeatureCollection', features }),
  };
}

// ---------------------------------------------------------------------------------------------
// JSON and Parquet

/**
 * A reporting system's API response saved to disk: the well tests sit under "data", next to
 * paging members that are not rows. One record lacks the water cut key, one holds it as null, a
 * key first appears in the fifth record, the choke settings are nested objects, and one water cut
 * is over 100 %.
 */
function jsonApiWrapper() {
  const choke = (/** @type {number} */ size) => ({ size, unit: '64ths' });
  const data = [
    {
      well_id: 'NS-B01',
      test_date: '2026-03-02',
      'Oil rate (bbl/d)': 1250.5,
      'Water cut (%)': 12.5,
      choke: choke(32),
      flowing: true,
    },
    {
      well_id: 'NS-B02',
      test_date: '2026-03-02',
      'Oil rate (bbl/d)': 980,
      'Water cut (%)': 30.25,
      choke: choke(28),
      flowing: true,
    },
    {
      well_id: 'NS-B03',
      test_date: '2026-03-03',
      'Oil rate (bbl/d)': 0,
      'Water cut (%)': null,
      choke: null,
      flowing: false,
    },
    { well_id: 'NS-B04', test_date: '2026-03-03', 'Oil rate (bbl/d)': 1105.75, choke: choke(30), flowing: true },
    {
      well_id: 'NS-B05',
      test_date: '2026-03-04',
      'Oil rate (bbl/d)': 1430,
      'Water cut (%)': 8,
      choke: choke(36),
      flowing: true,
      comment: 'after workover',
    },
    {
      well_id: 'NS-B06',
      test_date: '2026-03-05',
      'Oil rate (bbl/d)': 1010.5,
      'Water cut (%)': 140,
      choke: choke(30),
      flowing: true,
    },
  ];
  const doc = { status: 'ok', count: data.length, data, next: null };
  return { name: 'json_api_wrapper_nested.json', bytes: utf8(`${JSON.stringify(doc, null, 2)}\n`) };
}

/**
 * Well tests exported as JSON Lines with CRLF line endings: a blank line between two records, the
 * -999.25 null marker as a number, and a "notes" key that first appears in the sixth record.
 */
function jsonLinesWellTests() {
  const records = [
    { well_id: 'WT-01', start: '2026-02-01T06:00:00Z', 'Gas rate (MMscf/d)': 12.4, 'Separator pressure (psig)': 850 },
    { well_id: 'WT-02', start: '2026-02-01T18:00:00Z', 'Gas rate (MMscf/d)': 11.95, 'Separator pressure (psig)': 842 },
    { well_id: 'WT-03', start: '2026-02-02T06:00:00Z', 'Gas rate (MMscf/d)': 13.1, 'Separator pressure (psig)': 861 },
    null,
    {
      well_id: 'WT-04',
      start: '2026-02-02T18:00:00Z',
      'Gas rate (MMscf/d)': -999.25,
      'Separator pressure (psig)': 838,
    },
    { well_id: 'WT-05', start: '2026-02-03T06:00:00Z', 'Gas rate (MMscf/d)': 12.75, 'Separator pressure (psig)': 855 },
    {
      well_id: 'WT-06',
      start: '2026-02-03T18:00:00Z',
      'Gas rate (MMscf/d)': 12.2,
      'Separator pressure (psig)': 849,
      notes: 'choke changed to 40/64',
    },
    { well_id: 'WT-07', start: '2026-02-04T06:00:00Z', 'Gas rate (MMscf/d)': 12.6, 'Separator pressure (psig)': 851 },
  ];
  const text = records.map((r) => (r === null ? '' : JSON.stringify(r))).join('\r\n');
  return { name: 'jsonl_well_tests_crlf.jsonl', bytes: utf8(`${text}\r\n`) };
}

/**
 * Daily well data as a data platform writes Parquet: typed columns (text, DATE, TIMESTAMP in
 * microseconds marked UTC, DOUBLE, INT64, BOOLEAN), nulls, and units in the column names.
 */
function parquetWellDaily() {
  const days = range(8);
  const wells = ['NS-C01', 'NS-C02'];
  const rows = days.map((i) => ({
    well: /** @type {string} */ (wells[i % 2]),
    day: 20_513 + Math.floor(i / 2),
    at: BigInt(Date.parse('2026-03-01T06:00:00Z') + Math.floor(i / 2) * 86_400_000 + (i % 2) * 60_000) * 1000n,
    rate: i === 5 ? null : 900 + i * 12.5,
    choke: BigInt(28 + (i % 3) * 4),
    shutIn: i === 6,
    remark: i === 6 ? 'shut in for survey' : null,
  }));
  /** @param {string} name @param {string} type @param {string | undefined} converted */
  const column = (name, type, converted) => ({
    name,
    type,
    repetition_type: 'OPTIONAL',
    ...(converted === undefined ? {} : { converted_type: converted }),
  });
  const schema = [
    { name: 'root', num_children: 7 },
    column('well_id', 'BYTE_ARRAY', 'UTF8'),
    column('day', 'INT32', 'DATE'),
    column('recorded_at', 'INT64', 'TIMESTAMP_MICROS'),
    column('Oil rate (bbl/d)', 'DOUBLE', undefined),
    column('choke_64ths', 'INT64', undefined),
    column('shut_in', 'BOOLEAN', undefined),
    column('remark', 'BYTE_ARRAY', 'UTF8'),
  ];
  const buffer = parquetWriteBuffer({
    columnData: [
      { name: 'well_id', data: rows.map((r) => r.well) },
      { name: 'day', data: rows.map((r) => r.day) },
      { name: 'recorded_at', data: rows.map((r) => r.at) },
      { name: 'Oil rate (bbl/d)', data: rows.map((r) => r.rate) },
      { name: 'choke_64ths', data: rows.map((r) => r.choke) },
      { name: 'shut_in', data: rows.map((r) => r.shutIn) },
      { name: 'remark', data: rows.map((r) => r.remark) },
    ],
    schema: /** @type {never} */ (schema),
  });
  return { name: 'parquet_well_daily_typed.parquet', bytes: new Uint8Array(buffer) };
}

// ---------------------------------------------------------------------------------------------
// FlatGeobuf

/**
 * FlatBuffers laid out front to back, as some writers do and unlike the product's own writer: each
 * table is followed by its vtable (so the table's vtable offset is negative), then by the strings,
 * vectors and tables it points to, in field order. Every value is aligned to its size from the
 * start of the buffer.
 *
 * An object is { table: [slot, kind, value][] }, { string }, { vector: kind, values } or
 * { bytes }; kinds are 'u8', 'u16', 'i32', 'u32', 'u64', 'f64' and 'object' (an offset).
 */
class FrontToBack {
  constructor() {
    /** @type {number[]} */
    this.out = [];
  }

  get pos() {
    return this.out.length;
  }

  /** @param {number} n */
  align(n) {
    while (this.out.length % n !== 0) this.out.push(0);
  }

  /** @param {string} kind @param {number | bigint} v */
  scalar(kind, v) {
    const size = { u8: 1, u16: 2, i32: 4, u32: 4, u64: 8, f64: 8 }[kind] ?? 0;
    const d = new DataView(new ArrayBuffer(size));
    if (kind === 'u8') d.setUint8(0, Number(v));
    else if (kind === 'u16') d.setUint16(0, Number(v), true);
    else if (kind === 'i32') d.setInt32(0, Number(v), true);
    else if (kind === 'u32') d.setUint32(0, Number(v), true);
    else if (kind === 'u64') d.setBigUint64(0, BigInt(v), true);
    else d.setFloat64(0, Number(v), true);
    this.align(size);
    const at = this.pos;
    this.out.push(...new Uint8Array(d.buffer));
    return at;
  }

  /** @param {number} at @param {number} v @param {boolean} signed */
  patch(at, v, signed) {
    const d = new DataView(new ArrayBuffer(4));
    if (signed) d.setInt32(0, v, true);
    else d.setUint32(0, v, true);
    this.out.splice(at, 4, ...new Uint8Array(d.buffer));
  }

  /** Writes an object here and what it points to after it; returns where it starts. @param {any} o */
  object(o) {
    if ('string' in o) {
      const bytes = new TextEncoder().encode(o.string);
      const at = this.scalar('u32', bytes.length);
      this.out.push(...bytes, 0);
      return at;
    }
    if ('bytes' in o) {
      const at = this.scalar('u32', o.bytes.length);
      this.out.push(...o.bytes);
      return at;
    }
    if ('vector' in o) {
      if (o.vector === 'f64') while (this.pos % 8 !== 4) this.out.push(0);
      const at = this.scalar('u32', o.values.length);
      if (o.vector !== 'object') {
        for (const v of o.values) this.scalar(o.vector, v);
        return at;
      }
      const slots = o.values.map(() => this.scalar('u32', 0));
      o.values.forEach((/** @type {any} */ v, /** @type {number} */ i) => {
        const target = this.object(v);
        this.patch(slots[i], target - slots[i], false);
      });
      return at;
    }
    this.align(8);
    const table = this.scalar('i32', 0);
    /** @type {number[]} */
    const where = [];
    /** @type {[number, any][]} */
    const pending = [];
    for (const [slot, kind, value] of o.table) {
      if (kind === 'object') {
        const at = this.scalar('u32', 0);
        where[slot] = at - table;
        pending.push([at, value]);
      } else {
        where[slot] = this.scalar(kind, value) - table;
      }
    }
    const size = this.pos - table;
    this.align(2);
    const vtable = this.pos;
    const slots = where.length;
    this.scalar('u16', 4 + 2 * slots);
    this.scalar('u16', size);
    for (let i = 0; i < slots; i++) this.scalar('u16', where[i] ?? 0);
    this.patch(table, table - vtable, true);
    for (const [at, value] of pending) {
      const target = this.object(value);
      this.patch(at, target - at, false);
    }
    return table;
  }

  /** The finished, size-prefixed buffer of a root table. @param {any} root */
  static buffer(root) {
    const b = new FrontToBack();
    const at = b.scalar('u32', 0);
    b.patch(at, b.object(root) - at, false);
    b.align(8);
    const size = new DataView(new ArrayBuffer(4));
    size.setUint32(0, b.out.length, true);
    return [...new Uint8Array(size.buffer), ...b.out];
  }
}

/**
 * Onshore assets on British National Grid as a GIS tool writes FlatGeobuf: a header with the CRS
 * by EPSG code and its WKT, a title and per-column metadata; a packed R-tree spatial index (node
 * size 16) before the features; features of mixed kinds (points, a line, a polygon with a hole, a
 * multipolygon, one without geometry); typed columns (text, double, 32-bit integer, boolean,
 * date-time text, 32-bit float); one feature whose values are written out of column order.
 */
function flatgeobufAssets() {
  const columns = [
    { name: 'asset_id', type: 11 },
    { name: 'kind', type: 11 },
    { name: 'Depth [m]', type: 10 },
    { name: 'slots', type: 5 },
    { name: 'active', type: 2 },
    { name: 'commissioned', type: 13 },
    { name: 'Throughput [m3/d]', type: 9 },
  ];
  const ring = (/** @type {number[][]} */ r) => r;
  const assets = [
    ['W-01', 'well', 1250.5, 2, true, '2019-03-04', null, { type: 1, xy: [[391820.5, 79410]] }],
    ['W-02', 'well', 980, 1, false, '2020-07-15', null, { type: 1, xy: [[392505, 87230.5]] }],
    [
      'PL-01',
      'pipeline',
      null,
      null,
      true,
      '2018-11-30',
      1250.25,
      {
        type: 2,
        xy: [
          [391820.5, 79410],
          [392505, 87230.5],
          [397640, 88115],
        ],
      },
    ],
    [
      'LB-01',
      'licence block',
      null,
      null,
      true,
      '2015-01-01',
      null,
      {
        type: 3,
        rings: [
          ring([
            [390000, 78000],
            [400000, 78000],
            [400000, 90000],
            [390000, 90000],
            [390000, 78000],
          ]),
          ring([
            [394000, 82000],
            [394000, 84000],
            [396000, 84000],
            [396000, 82000],
            [394000, 82000],
          ]),
        ],
      },
    ],
    [
      'FD-01',
      'field',
      null,
      4,
      false,
      '2016-06-30',
      640.5,
      {
        type: 6,
        polygons: [
          [
            ring([
              [391000, 79000],
              [392000, 79000],
              [392000, 80000],
              [391000, 79000],
            ]),
          ],
          [
            ring([
              [397000, 87500],
              [398000, 87500],
              [398000, 88500],
              [397000, 87500],
            ]),
          ],
        ],
      },
    ],
    ['X-01', 'proposed well', null, null, false, null, null, null],
  ];
  /** @param {any} g */
  const simple = (g) => {
    /** @type {[number, string, any][]} */
    const fields = [];
    if (g.rings !== undefined) {
      let end = 0;
      const ends = g.rings.map((/** @type {number[][]} */ r) => (end += r.length));
      if (ends.length > 1) fields.push([0, 'object', { vector: 'u32', values: ends }]);
      fields.push([1, 'object', { vector: 'f64', values: g.rings.flat(2) }]);
    } else {
      fields.push([1, 'object', { vector: 'f64', values: g.xy.flat() }]);
    }
    fields.push([6, 'u8', g.type]);
    return { table: fields };
  };
  /** @param {any} g */
  const geometry = (g) =>
    g.type === 6
      ? {
          table: [
            [6, 'u8', 6],
            [
              7,
              'object',
              { vector: 'object', values: g.polygons.map((/** @type {any} */ rings) => simple({ type: 3, rings })) },
            ],
          ],
        }
      : simple(g);
  /** @param {any[]} values @param {number[]} order */
  const properties = (values, order) => {
    /** @type {number[]} */
    const out = [];
    const put = (/** @type {number} */ size, /** @type {(d: DataView) => void} */ f) => {
      const d = new DataView(new ArrayBuffer(size));
      f(d);
      out.push(...new Uint8Array(d.buffer));
    };
    for (const i of order) {
      const v = values[i];
      if (v === null) continue;
      put(2, (d) => d.setUint16(0, i, true));
      const type = columns[i]?.type;
      if (type === 11 || type === 13) {
        const text = new TextEncoder().encode(String(v));
        put(4, (d) => d.setUint32(0, text.length, true));
        out.push(...text);
      } else if (type === 10) put(8, (d) => d.setFloat64(0, v, true));
      else if (type === 9) put(4, (d) => d.setFloat32(0, v, true));
      else if (type === 5) put(4, (d) => d.setInt32(0, v, true));
      else put(1, (d) => d.setUint8(0, v ? 1 : 0));
    }
    return new Uint8Array(out);
  };
  const features = assets.map((a, k) => {
    const values = a.slice(0, 7);
    // The third feature lists its values from the last column to the first.
    const order = k === 2 ? [6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6];
    /** @type {[number, string, any][]} */
    const fields = [];
    if (a[7] !== null) fields.push([0, 'object', geometry(a[7])]);
    fields.push([1, 'object', { bytes: properties(values, order) }]);
    return FrontToBack.buffer({ table: fields });
  });
  /** @param {any} g @returns {number[][]} */
  const points = (g) => (g === null ? [] : (g.xy ?? g.rings?.flat() ?? g.polygons.flat(2)));
  const boxOf = (/** @type {number[][]} */ ps) =>
    ps.length === 0
      ? [Infinity, Infinity, -Infinity, -Infinity]
      : [
          Math.min(...ps.map((p) => /** @type {number} */ (p[0]))),
          Math.min(...ps.map((p) => /** @type {number} */ (p[1]))),
          Math.max(...ps.map((p) => /** @type {number} */ (p[0]))),
          Math.max(...ps.map((p) => /** @type {number} */ (p[1]))),
        ];
  const boxes = assets.map((a) => boxOf(points(a[7])));
  const all = boxOf(assets.flatMap((a) => points(a[7])));
  const header = FrontToBack.buffer({
    table: [
      [0, 'object', { string: 'onshore_assets_bng' }],
      [1, 'object', { vector: 'f64', values: all }],
      [2, 'u8', 0],
      [
        7,
        'object',
        {
          vector: 'object',
          values: columns.map((c) => ({
            table: [
              [0, 'object', { string: c.name }],
              [1, 'u8', c.type],
              [2, 'object', { string: c.name.replace(/ \[.*\]$/, '') }],
              [4, 'i32', -1],
              [7, 'u8', 1],
            ],
          })),
        },
      ],
      [8, 'u64', BigInt(assets.length)],
      [9, 'u16', 16],
      [
        10,
        'object',
        {
          table: [
            [0, 'object', { string: 'EPSG' }],
            [1, 'i32', 27700],
            [2, 'object', { string: 'OSGB36 / British National Grid' }],
            [
              4,
              'object',
              {
                string:
                  'PROJCS["OSGB36 / British National Grid",GEOGCS["OSGB36",DATUM["Ordnance_Survey_of_Great_Britain_1936",SPHEROID["Airy 1830",6377563.396,299.3249646]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",49],PARAMETER["central_meridian",-2],PARAMETER["scale_factor",0.9996012717],PARAMETER["false_easting",400000],PARAMETER["false_northing",-100000],UNIT["metre",1]]',
              },
            ],
          ],
        },
      ],
      [11, 'object', { string: 'Onshore assets' }],
    ],
  });
  // The packed R-tree: the root, then one leaf per feature with its box and byte offset.
  /** @type {number[]} */
  const index = [];
  const node = (/** @type {number[]} */ box, /** @type {number} */ offset) => {
    const d = new DataView(new ArrayBuffer(40));
    box.forEach((x, i) => d.setFloat64(8 * i, x, true));
    d.setBigUint64(32, BigInt(offset), true);
    index.push(...new Uint8Array(d.buffer));
  };
  node(all, 1);
  let offset = 0;
  features.forEach((f, i) => {
    node(/** @type {number[]} */ (boxes[i]), offset);
    offset += f.length;
  });
  const magic = [0x66, 0x67, 0x62, 0x03, 0x66, 0x67, 0x62, 0x01];
  return {
    name: 'fgb_assets_bng_indexed.fgb',
    bytes: new Uint8Array([...magic, ...header, ...index, ...features.flat()]),
  };
}

// ---------------------------------------------------------------------------------------------
// KML and KMZ

/**
 * North Sea assets as Google Earth saves them: styles, nested Folders, CDATA descriptions,
 * ExtendedData Data values, SchemaData in another placemark, points with an altitude mode, a
 * pipeline, a licence block with a hole, and a proposed well without geometry. UTF-8, tabs, LF.
 */
function kmlWellsFolders() {
  const well = (
    /** @type {string} */ id,
    /** @type {string | null} */ depth,
    /** @type {string} */ spud,
    /** @type {string} */ active,
    /** @type {string} */ at,
    /** @type {string | null} */ description,
  ) =>
    [
      '\t\t\t<Placemark>',
      `\t\t\t\t<name>${id}</name>`,
      ...(description === null ? [] : [`\t\t\t\t<description><![CDATA[${description}]]></description>`]),
      '\t\t\t\t<styleUrl>#well</styleUrl>',
      '\t\t\t\t<ExtendedData>',
      `\t\t\t\t\t<Data name="well_id"><value>${id}</value></Data>`,
      ...(depth === null ? [] : [`\t\t\t\t\t<Data name="Depth (m)"><value>${depth}</value></Data>`]),
      `\t\t\t\t\t<Data name="spud"><value>${spud}</value></Data>`,
      `\t\t\t\t\t<Data name="active"><value>${active}</value></Data>`,
      '\t\t\t\t</ExtendedData>',
      `\t\t\t\t<Point><altitudeMode>clampToGround</altitudeMode><coordinates>${at}</coordinates></Point>`,
      '\t\t\t</Placemark>',
    ].join('\n');
  const text = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2" xmlns:atom="http://www.w3.org/2005/Atom">',
    '<Document>',
    '\t<name>North Sea assets.kml</name>',
    '\t<Style id="well"><IconStyle><scale>1.2</scale><Icon><href>http://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle></Style>',
    '\t<Folder>',
    '\t\t<name>Wells</name>',
    '\t\t<open>1</open>',
    '\t\t<Folder>',
    '\t\t\t<name>Block 21</name>',
    well(
      'NS-21-01',
      '3120.5',
      '2019-03-04',
      'true',
      '1.7501,57.4802,0',
      '<table><tr><td>Producer</td><td>2 slots</td></tr></table>',
    ),
    well('NS-21-02', '2875', '2020-07-15', 'false', '1.8,57.51,0', '<b>Injector</b> &amp; observation'),
    '\t\t</Folder>',
    '\t\t<Folder>',
    '\t\t\t<name>Block 22</name>',
    well('NS-22-01', '4010.25', '2021-01-20', 'true', '2.1,57.9,0', 'Producer'),
    well('NS-22-02', null, '2022-05-02', 'true', '2.15,57.95,0', null),
    '\t\t</Folder>',
    '\t</Folder>',
    '\t<Folder>',
    '\t\t<name>Infrastructure</name>',
    '\t\t<Placemark>',
    '\t\t\t<name>Export pipeline</name>',
    '\t\t\t<ExtendedData><SchemaData schemaUrl="#pipes"><SimpleData name="Diameter (in)">24</SimpleData><SimpleData name="commissioned">2018-11-30</SimpleData></SchemaData></ExtendedData>',
    '\t\t\t<LineString><tessellate>1</tessellate><coordinates>1.7501,57.4802,0 1.8,57.51,0 2.1,57.9,0</coordinates></LineString>',
    '\t\t</Placemark>',
    '\t\t<Placemark>',
    '\t\t\t<name>Licence P.1234</name>',
    '\t\t\t<Polygon>',
    '\t\t\t\t<outerBoundaryIs><LinearRing><coordinates>1.5,57.3,0 2.5,57.3,0 2.5,58.1,0 1.5,58.1,0 1.5,57.3,0</coordinates></LinearRing></outerBoundaryIs>',
    '\t\t\t\t<innerBoundaryIs><LinearRing><coordinates>1.9,57.6,0 2,57.6,0 2,57.7,0 1.9,57.7,0 1.9,57.6,0</coordinates></LinearRing></innerBoundaryIs>',
    '\t\t\t</Polygon>',
    '\t\t</Placemark>',
    '\t</Folder>',
    '\t<Placemark>',
    '\t\t<name>Proposed NS-23-01</name>',
    '\t\t<description>Location to be confirmed</description>',
    '\t\t<ExtendedData><Data name="well_id"><value>NS-23-01</value></Data></ExtendedData>',
    '\t</Placemark>',
    '</Document>',
    '</kml>',
    '',
  ].join('\n');
  return { name: 'kml_wells_folders_extended.kml', bytes: new TextEncoder().encode(text) };
}

/** CRC-32 (IEEE 802.3), for the ZIP writer below. @param {Uint8Array} bytes */
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * A ZIP archive of deflated entries (fflate, deterministic), every entry dated 2026-01-01 00:00,
 * so the bytes do not depend on the clock or the time zone.
 * @param {[string, Uint8Array][]} entries
 */
function zipOf(entries) {
  /** @type {number[]} */
  const out = [];
  /** @type {number[]} */
  const directory = [];
  const u16 = (/** @type {number[]} */ a, /** @type {number} */ v) => a.push(v & 0xff, (v >>> 8) & 0xff);
  const u32 = (/** @type {number[]} */ a, /** @type {number} */ v) =>
    a.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  const date = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const [name, data] of entries) {
    const deflated = deflateSync(data, { level: 6 });
    const path = new TextEncoder().encode(name);
    const crc = crc32(data);
    const at = out.length;
    /** @param {number[]} a */
    const common = (a) => {
      u16(a, 20);
      u16(a, 0);
      u16(a, 8);
      u16(a, 0);
      u16(a, date);
      u32(a, crc);
      u32(a, deflated.length);
      u32(a, data.length);
      u16(a, path.length);
      u16(a, 0);
    };
    u32(out, 0x04034b50);
    common(out);
    out.push(...path, ...deflated);
    u32(directory, 0x02014b50);
    u16(directory, 20);
    common(directory);
    u16(directory, 0);
    u16(directory, 0);
    u16(directory, 0);
    u32(directory, 0);
    u32(directory, at);
    directory.push(...path);
  }
  const start = out.length;
  out.push(...directory);
  u32(out, 0x06054b50);
  u16(out, 0);
  u16(out, 0);
  u16(out, entries.length);
  u16(out, entries.length);
  u32(out, directory.length);
  u32(out, start);
  u16(out, 0);
  return new Uint8Array(out);
}

/**
 * Pipelines as a KMZ: doc.kml declared ISO-8859-1 with accented names, a Schema with SimpleData,
 * line strings and a MultiGeometry of two lines; an icon beside it in the archive.
 */
function kmzPipelinesLatin1() {
  const pipe = (
    /** @type {string} */ name,
    /** @type {string} */ diameter,
    /** @type {string} */ operator,
    /** @type {string} */ geometry,
  ) =>
    `<Placemark><name>${name}</name><ExtendedData><SchemaData schemaUrl="#pipes"><SimpleData name="Diameter (in)">${diameter}</SimpleData><SimpleData name="operator">${operator}</SimpleData></SchemaData></ExtendedData>${geometry}</Placemark>`;
  const text = [
    '<?xml version="1.0" encoding="ISO-8859-1"?>',
    '<kml xmlns="http://www.opengis.net/kml/2.2">',
    '<Document>',
    '<name>Pipelines</name>',
    '<Schema name="pipes" id="pipes"><SimpleField name="Diameter (in)" type="int"/><SimpleField name="operator" type="string"/></Schema>',
    pipe(
      'Förde export line',
      '24',
      'Nordsee Energie',
      '<LineString><coordinates>8.1,54.3 8.4,54.6 8.9,54.8</coordinates></LineString>',
    ),
    pipe(
      'Cañon gathering',
      '12',
      'Petróleos del Sur',
      '<MultiGeometry><LineString><coordinates>-3.7,43.4 -3.6,43.45</coordinates></LineString><LineString><coordinates>-3.6,43.45 -3.5,43.5</coordinates></LineString></MultiGeometry>',
    ),
    pipe('Spur 3', '8', 'Nordsee Energie', '<LineString><coordinates>8.4,54.6 8.45,54.7</coordinates></LineString>'),
    '</Document>',
    '</kml>',
    '',
  ].join('\r\n');
  // ISO-8859-1: every character here is below U+0100, one byte each.
  const latin1 = Uint8Array.from(text, (c) => c.charCodeAt(0));
  const icon = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  return {
    name: 'kmz_pipelines_latin1.kmz',
    bytes: zipOf([
      ['doc.kml', latin1],
      ['files/pipe.png', icon],
    ]),
  };
}

// ---------------------------------------------------------------------------------------------
// Shapefiles

/**
 * The files of a Shapefile, written here as the ESRI Shapefile Technical Description (1998) and
 * dBASE III lay them out, independently of the product's own writer.
 * @param {number} type the shape type of every non-null record
 * @param {Uint8Array[]} records each record's content
 */
function shpAndShx(type, records) {
  const length = 100 + records.reduce((n, r) => n + 8 + r.length, 0);
  const shp = new Uint8Array(length);
  const shx = new Uint8Array(100 + 8 * records.length);
  const header = (/** @type {DataView} */ v, /** @type {number} */ bytes) => {
    v.setInt32(0, 9994, false);
    v.setInt32(24, bytes / 2, false);
    v.setInt32(28, 1000, true);
    v.setInt32(32, type, true);
  };
  const sv = new DataView(shp.buffer);
  const xv = new DataView(shx.buffer);
  header(sv, length);
  header(xv, shx.length);
  let at = 100;
  records.forEach((r, i) => {
    sv.setInt32(at, i + 1, false);
    sv.setInt32(at + 4, r.length / 2, false);
    shp.set(r, at + 8);
    xv.setInt32(100 + 8 * i, at / 2, false);
    xv.setInt32(104 + 8 * i, r.length / 2, false);
    at += 8 + r.length;
  });
  return { shp, shx };
}

/** A polygon record (type 5): rings as written, which give their own orientation. @param {number[][][]} rings */
function polygonRecord(rings) {
  const points = rings.flat();
  const out = new Uint8Array(44 + 4 * rings.length + 16 * points.length);
  const v = new DataView(out.buffer);
  v.setInt32(0, 5, true);
  const xs = points.map((p) => /** @type {number} */ (p[0]));
  const ys = points.map((p) => /** @type {number} */ (p[1]));
  [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].forEach((b, i) =>
    v.setFloat64(4 + 8 * i, b, true),
  );
  v.setInt32(36, rings.length, true);
  v.setInt32(40, points.length, true);
  let start = 0;
  rings.forEach((r, i) => {
    v.setInt32(44 + 4 * i, start, true);
    start += r.length;
  });
  points.forEach((p, i) => {
    v.setFloat64(44 + 4 * rings.length + 16 * i, /** @type {number} */ (p[0]), true);
    v.setFloat64(52 + 4 * rings.length + 16 * i, /** @type {number} */ (p[1]), true);
  });
  return out;
}

/** A PointZ record (type 11): x, y, z and a measure of "no data". @param {number[]} p */
function pointZRecord(p) {
  const out = new Uint8Array(36);
  const v = new DataView(out.buffer);
  v.setInt32(0, 11, true);
  [...p, -1e39].forEach((x, i) => v.setFloat64(4 + 8 * i, x, true));
  return out;
}

/**
 * A dBASE III table; each value is its field's bytes, padded with spaces (numbers to the left).
 * @param {[string, string, number, number][]} fields name, type, width, decimals
 * @param {(Uint8Array | null)[][]} rows
 * @param {number} driver the language driver byte
 */
function dbfFile(fields, rows, driver) {
  const recordLength = 1 + fields.reduce((n, f) => n + f[2], 0);
  const headerLength = 32 + 32 * fields.length + 1;
  const out = new Uint8Array(headerLength + rows.length * recordLength + 1);
  const v = new DataView(out.buffer);
  out[0] = 3;
  out.set([126, 1, 1], 1);
  v.setUint32(4, rows.length, true);
  v.setUint16(8, headerLength, true);
  v.setUint16(10, recordLength, true);
  out[29] = driver;
  fields.forEach(([name, type, width, decimals], i) => {
    out.set(new TextEncoder().encode(name), 32 + 32 * i);
    out[43 + 32 * i] = type.charCodeAt(0);
    out[48 + 32 * i] = width;
    out[49 + 32 * i] = decimals;
  });
  out[headerLength - 1] = 0x0d;
  rows.forEach((row, r) => {
    let at = headerLength + r * recordLength;
    out[at++] = 0x20;
    row.forEach((value, i) => {
      const [, type, width] = /** @type {[string, string, number, number]} */ (fields[i]);
      const bytes = value ?? new Uint8Array(0);
      out.fill(0x20, at, at + width);
      out.set(bytes, type === 'N' ? at + width - bytes.length : at);
      at += width;
    });
  });
  out[out.length - 1] = 0x1a;
  return out;
}

/** Text as windows-1252 bytes; every character here is below U+0100. @param {string} t */
const ansi = (t) => Uint8Array.from(t, (c) => c.charCodeAt(0));

/** The ESRI WKT the epsg.io service publishes for a CRS, as the registry tests keep it. @param {string} code */
function esriWktOf(code) {
  const fixture = JSON.parse(readFileSync(join(ROOT, 'src', 'geo', 'crs', '__fixtures__', 'esri-wkt.json'), 'utf8'));
  return /** @type {string} */ (fixture.wkt[code]);
}

/**
 * Licence blocks on British National Grid as ArcGIS zips a Shapefile: .cpg-less windows-1252
 * attributes (the .dbf's language driver says so), a block with a hole, a block in two parts, a
 * relinquished block without a shape, numbers padded to the left, a blank date and an unknown
 * logical value.
 */
function shapefileLicenceBlocks() {
  const cw = (/** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ s) => [
    [x, y],
    [x, y + s],
    [x + s, y + s],
    [x + s, y],
    [x, y],
  ];
  const ccw = (/** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ s) => cw(x, y, s).reverse();
  const { shp, shx } = shpAndShx(5, [
    polygonRecord([cw(390000, 78000, 10000), ccw(394000, 82000, 2000)]),
    polygonRecord([cw(400000, 80000, 4000), cw(406000, 80000, 4000)]),
    polygonRecord([cw(410000, 76000, 6000)]),
    Uint8Array.of(0, 0, 0, 0),
    polygonRecord([cw(380000, 90000, 5000)]),
  ]);
  const fields = /** @type {[string, string, number, number][]} */ ([
    ['LICENCE', 'C', 10, 0],
    ['OPERATOR', 'C', 30, 0],
    ['AREA', 'N', 12, 3],
    ['BLOCKS', 'N', 3, 0],
    ['AWARDED', 'D', 8, 0],
    ['ACTIVE', 'L', 1, 0],
  ]);
  const row = (/** @type {(string | null)[]} */ values) => values.map((v) => (v === null ? null : ansi(v)));
  const dbf = dbfFile(
    fields,
    [
      row(['P.1234', 'Société Nord Énergie', '96.000', '2', '20150101', 'T']),
      row(['P.2001', 'Försterling Öl', '32.000', '2', '20170630', 'T']),
      row(['P.3010', 'Société Nord Énergie', '36.000', '1', '20190315', 'F']),
      row(['P.4100', 'Ancien Opérateur', null, '1', null, '?']),
      row(['P.5002', 'Försterling Öl', '25.500', '1', '20211201', 'T']),
    ],
    0x57,
  );
  const name = 'licence_blocks_bng';
  return {
    name: 'shp_licence_blocks_bng.zip',
    bytes: zipOf([
      [`${name}.dbf`, dbf],
      [`${name}.prj`, new TextEncoder().encode(esriWktOf('EPSG:27700'))],
      [`${name}.shp`, shp],
      [`${name}.shx`, shx],
    ]),
  };
}

/** Wells as 3D points on WGS 84 with a UTF-8 .cpg, zipped in a folder. */
function shapefileWellsPointZ() {
  const wells = [
    ['NS-A01', '3120.5', '20190304', 'producing', [1.7501, 57.4802, -3120.5]],
    ['NS-A02', '2875.0', '20200715', 'shut in', [1.8, 57.51, -2875]],
    ['NS-A03', '4010.2', '20210120', 'producing', [2.1, 57.9, -4010.2]],
    ['NS-B01', '1980.0', '20220502', 'abandonné', [2.15, 57.95, -1980]],
  ];
  const { shp, shx } = shpAndShx(
    11,
    wells.map((w) => pointZRecord(/** @type {number[]} */ (w[4]))),
  );
  const utf8 = (/** @type {string} */ t) => new TextEncoder().encode(t);
  const dbf = dbfFile(
    [
      ['WELL_ID', 'C', 10, 0],
      ['TVD', 'N', 10, 1],
      ['SPUD', 'D', 8, 0],
      ['STATUS', 'C', 20, 0],
    ],
    wells.map((w) => [utf8(String(w[0])), utf8(String(w[1])), utf8(String(w[2])), utf8(String(w[3]))]),
    0,
  );
  return {
    name: 'shp_wells_pointz_wgs84.zip',
    bytes: zipOf([
      ['wells/wells.shp', shp],
      ['wells/wells.shx', shx],
      ['wells/wells.dbf', dbf],
      ['wells/wells.prj', new TextEncoder().encode(esriWktOf('EPSG:4326'))],
      ['wells/wells.cpg', new TextEncoder().encode('UTF-8')],
    ]),
  };
}

// ---------------------------------------------------------------------------------------------
// GeoTIFF

/** Methane enhancement (ppb) of a plume drifting east-south-east from a vent at row 4, column 3. */
function plumePpb(/** @type {number} */ r, /** @type {number} */ c) {
  const down = c - 3;
  if (down < -1.5) return 0;
  const spread = 1.2 + 0.35 * Math.max(down, 0);
  const across = r - 4 - 0.4 * down;
  return (
    (850 / (1 + 0.25 * Math.max(down, 0))) *
    Math.exp(-(across * across) / (2 * spread * spread) - (down < 0 ? down * down : 0))
  );
}

/**
 * The cells of one image, two float32 bands per cell, given at full-resolution positions: the
 * enhancement to the nearest 0.25 ppb (exact in float32), -9999 below 20 ppb, NaN in a glint gap;
 * and the retrieval count, a whole number stored as float32, 0 in the gap.
 * @param {number} r
 * @param {number} c
 * @returns {[number, number]}
 */
function plumeCell(r, c) {
  const ppb = plumePpb(r, c);
  if (ppb < 20) return [-9999, -9999];
  const gap = (Math.floor(r) === 7 || Math.floor(r) === 8) && Math.floor(c) >= 9 && Math.floor(c) <= 10;
  if (gap) return [NaN, 0];
  return [Math.round(ppb * 4) / 4, 1 + ((Math.floor(r) + 2 * Math.floor(c)) % 9)];
}

/**
 * One 16 x 16 tile of an image, its float32 samples big-endian, coded with the floating-point
 * predictor (Adobe Photoshop TIFF technical note 3: bytes shuffled into planes of the most
 * significant byte first, then each byte the difference from the byte one cell before) and
 * compressed with zlib. Cells past the image's edge hold the no-data value.
 * @param {(r: number, c: number) => [number, number]} cell
 * @param {{ width: number; height: number }} size
 * @param {number} top
 * @param {number} left
 */
function plumeTile(cell, size, top, left) {
  const tile = 16;
  const bands = 2;
  const rowBytes = tile * bands * 4;
  const out = new Uint8Array(rowBytes * tile);
  for (let rr = 0; rr < tile; rr++) {
    const row = new Uint8Array(rowBytes);
    const rv = new DataView(row.buffer);
    for (let cc = 0; cc < tile; cc++) {
      const [r, c] = [top + rr, left + cc];
      const values = r < size.height && c < size.width ? cell(r, c) : [-9999, -9999];
      values.forEach((v, b) => rv.setFloat32((cc * bands + b) * 4, v, false));
    }
    const count = tile * bands;
    const planes = new Uint8Array(rowBytes);
    for (let k = 0; k < count; k++) for (let b = 0; b < 4; b++) planes[b * count + k] = row[k * 4 + b] ?? 0;
    for (let i = rowBytes - 1; i >= bands; i--) planes[i] = ((planes[i] ?? 0) - (planes[i - bands] ?? 0)) & 0xff;
    out.set(planes, rr * rowBytes);
  }
  return zlibSync(out, { level: 6 });
}

/**
 * A methane survey over a North Sea gas site as a Cloud Optimized GeoTIFF: 24 x 18 cells of
 * 0.0005 degrees in WGS 84, two float32 bands (enhancement in ppb, retrieval count), GDAL_NODATA
 * -9999 over the background and NaN in a glint gap, 16 x 16 tiles compressed with Deflate and the
 * floating-point predictor, and one overview of 12 x 9 cells. As a COG lays it out: the header, the
 * directories, the overview's tile, then the full resolution's tiles. Little-endian.
 */
function geotiffMethanePlume() {
  const images = [
    { width: 24, height: 18, subfile: 0, cell: plumeCell },
    // An overview cell spans two full-resolution cells each way; its values are taken at its centre.
    {
      width: 12,
      height: 9,
      subfile: 1,
      cell: (/** @type {number} */ r, /** @type {number} */ c) => plumeCell(2 * r + 0.5, 2 * c + 0.5),
    },
  ];
  const tiles = images.map((im) => {
    /** @type {Uint8Array[]} */
    const list = [];
    for (let top = 0; top < im.height; top += 16) {
      for (let left = 0; left < im.width; left += 16) list.push(plumeTile(im.cell, im, top, left));
    }
    return list;
  });
  const ascii = (/** @type {string} */ t) => [...new TextEncoder().encode(t), 0];
  const doubles = (/** @type {number[]} */ v) => {
    const b = new Uint8Array(v.length * 8);
    v.forEach((x, i) => new DataView(b.buffer).setFloat64(i * 8, x, true));
    return [...b];
  };
  const shorts = (/** @type {number[]} */ v) => v.flatMap((x) => [x & 0xff, (x >>> 8) & 0xff]);
  const longs = (/** @type {number[]} */ v) =>
    v.flatMap((x) => [x & 0xff, (x >>> 8) & 0xff, (x >>> 16) & 0xff, (x >>> 24) & 0xff]);
  /** @typedef {{ tag: number; type: number; count: number; bytes: number[] }} Entry */
  /** @type {(im: typeof images[number], offsets: number[], counts: number[]) => Entry[]} */
  const entriesOf = (im, offsets, counts) => {
    /** @type {Entry[]} */
    const e = [
      { tag: 254, type: 4, count: 1, bytes: longs([im.subfile]) },
      { tag: 256, type: 3, count: 1, bytes: shorts([im.width]) },
      { tag: 257, type: 3, count: 1, bytes: shorts([im.height]) },
      { tag: 258, type: 3, count: 2, bytes: shorts([32, 32]) },
      { tag: 259, type: 3, count: 1, bytes: shorts([8]) },
      { tag: 262, type: 3, count: 1, bytes: shorts([1]) },
      { tag: 277, type: 3, count: 1, bytes: shorts([2]) },
      { tag: 284, type: 3, count: 1, bytes: shorts([1]) },
      { tag: 317, type: 3, count: 1, bytes: shorts([3]) },
      { tag: 322, type: 3, count: 1, bytes: shorts([16]) },
      { tag: 323, type: 3, count: 1, bytes: shorts([16]) },
      { tag: 324, type: 4, count: offsets.length, bytes: longs(offsets) },
      { tag: 325, type: 4, count: counts.length, bytes: longs(counts) },
      { tag: 338, type: 3, count: 1, bytes: shorts([0]) },
      { tag: 339, type: 3, count: 2, bytes: shorts([3, 3]) },
    ];
    if (im.subfile === 0) {
      e.push(
        { tag: 33550, type: 12, count: 3, bytes: doubles([0.0005, 0.0005, 0]) },
        { tag: 33922, type: 12, count: 6, bytes: doubles([0, 0, 0, 1.735, 57.515, 0]) },
        // GTModelType geographic, GTRasterType PixelIsArea, GeographicType 4326, GeogCitation.
        {
          tag: 34735,
          type: 3,
          count: 20,
          bytes: shorts([1, 1, 0, 4, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 4326, 2049, 34737, 7, 0]),
        },
        { tag: 34737, type: 2, count: 8, bytes: ascii('WGS 84|') },
        { tag: 42113, type: 2, count: 6, bytes: ascii('-9999') },
      );
    }
    return e;
  };
  // Directory sizes do not depend on the offsets they hold, so the layout is found first.
  const blockSize = (/** @type {Entry[]} */ e) =>
    2 + e.length * 12 + 4 + e.reduce((n, x) => n + (x.bytes.length > 4 ? x.bytes.length + (x.bytes.length % 2) : 0), 0);
  const dummy = (/** @type {number} */ i) =>
    entriesOf(
      /** @type {typeof images[number]} */ (images[i]),
      new Array((tiles[i] ?? []).length).fill(0),
      new Array((tiles[i] ?? []).length).fill(0),
    );
  const ifdAt = [8, 8 + blockSize(dummy(0))];
  let dataAt = /** @type {number} */ (ifdAt[1]) + blockSize(dummy(1));
  /** @type {number[][]} */
  const offsets = [[], []];
  // The overview's tile first, then the full resolution's, as a COG orders them.
  for (const i of [1, 0]) {
    for (const t of tiles[i] ?? []) {
      offsets[i]?.push(dataAt);
      dataAt += t.length;
    }
  }
  /** @type {number[]} */
  const out = [0x49, 0x49, 42, 0, ...longs([8])];
  images.forEach((im, i) => {
    const at = /** @type {number} */ (ifdAt[i]);
    const e = entriesOf(
      im,
      offsets[i] ?? [],
      (tiles[i] ?? []).map((t) => t.length),
    );
    let extra = at + 2 + e.length * 12 + 4;
    /** @type {number[]} */
    const tail = [];
    out.push(...shorts([e.length]));
    for (const x of e) {
      out.push(...shorts([x.tag, x.type]), ...longs([x.count]));
      if (x.bytes.length <= 4) out.push(...x.bytes, ...new Array(4 - x.bytes.length).fill(0));
      else {
        out.push(...longs([extra]));
        tail.push(...x.bytes);
        if (x.bytes.length % 2 === 1) tail.push(0);
        extra += x.bytes.length + (x.bytes.length % 2);
      }
    }
    out.push(...longs([i + 1 < images.length ? /** @type {number} */ (ifdAt[i + 1]) : 0]), ...tail);
  });
  for (const i of [1, 0]) for (const t of tiles[i] ?? []) out.push(...t);
  return { name: 'tif_methane_plume_cog_wgs84.tif', bytes: new Uint8Array(out) };
}

// ---------------------------------------------------------------------------------------------
// Output

/** @returns {FixtureFile[]} */
export function buildTextFixtures() {
  return [
    goldenCsv(),
    semicolonCp1252Csv(),
    utf8BomCrlfCsv(),
    utf16TabTsv(),
    titleRowsCsv(),
    nullMarkersCsv(),
    quotedNewlinesRaggedCsv(),
    duplicatesCsv(),
    datesCsv(),
    leadingZeroNdlCsv(),
    latLonCsv(),
    timeSeriesCsv(),
    mixedUnitsCsv(),
    pipeCsv(),
    physicalImpossibleCsv(),
    historianLongCsv(),
    historianWideCsv(),
    scadaLocalClockCsv(),
    scadaUnixMsOpcQualityCsv(),
    scadaUnixSStatusWordsCsv(),
    runStatusOnChangeCsv(),
    historianGasMetersCsv(),
    accountingGasDaysCsv(),
    gasChromatographHoursCsv(),
    lngCargoRegisterCsv(),
    lngShoreRegisterCsv(),
    lngNoonReportsCsv(),
    lngEmissionsRegisterCsv(),
    wellsWgs84(),
    legacyCrs27700(),
    invalidGeometries(),
    swappedLonLat(),
    mixedGeometryNested(),
    jsonApiWrapper(),
    jsonLinesWellTests(),
    parquetWellDaily(),
    flatgeobufAssets(),
    kmlWellsFolders(),
    kmzPipelinesLatin1(),
    shapefileLicenceBlocks(),
    shapefileWellsPointZ(),
    geotiffMethanePlume(),
  ];
}

/**
 * '<hex>  <name>' lines in name order, the format of GNU sha256sum.
 * @param {string} dir
 */
function sumsFile(dir) {
  const missing = ALL_FIXTURES.filter((name) => !existsSync(join(dir, name)));
  if (missing.length > 0) {
    throw new Error(
      `Cannot write SHA256SUMS: missing ${missing.join(', ')}. Run make_xlsx_fixtures.py and make_gpkg_fixtures.py first.`,
    );
  }
  return [...ALL_FIXTURES]
    .sort()
    .map((name) => `${fileSha256(join(dir, name))}  ${name}\n`)
    .join('');
}

/** @param {string} path */
function fileSha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** @param {string[]} argv */
function parseArgs(argv) {
  const options = { out: DEFAULT_OUT, sums: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1] !== undefined) options.out = String(argv[++i]);
    else if (arg === '--no-sums') options.sums = false;
    else throw new Error(`unknown option "${arg}". Usage: gen-text-fixtures.mjs [--out <dir>] [--no-sums]`);
  }
  return options;
}

function main() {
  const { out, sums } = parseArgs(process.argv.slice(2));
  mkdirSync(out, { recursive: true });
  const files = buildTextFixtures();
  for (const { name, bytes } of files) writeFileSync(join(out, name), bytes);
  if (sums) writeFileSync(join(out, 'SHA256SUMS'), sumsFile(out));
  console.log(
    `gen-text-fixtures: ${files.length} text fixtures written to ${out}${sums ? ', SHA256SUMS updated' : ''}`,
  );
}

if (isEntryScript(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error(`gen-text-fixtures: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
