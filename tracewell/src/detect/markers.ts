/**
 * Null markers and below-detection-limit text. Both keep their raw text (SAD section 7.2); this
 * file only decides which texts they are.
 */
import { detection, type Detection, type RawField } from '@tw/model';
import { parseNumber } from './numbers';

/** Markers recognised by default, in the order the product spec lists them. */
export const DEFAULT_NULL_MARKERS: readonly string[] = Object.freeze([
  '',
  'NA',
  'N/A',
  '#N/A',
  'NULL',
  'null',
  '-',
  '-999.25',
  '-9999',
]);

/**
 * Numeric sentinels (the LAS null value and its common cousin) are also real numbers, so a single
 * occurrence is read as data; from this many occurrences on they are adopted as markers, assumed.
 */
const SENTINEL_MIN_COUNT = 2;
const SENTINELS: readonly number[] = [-999.25, -9999];

/**
 * Digital states that a PI System records in place of a value when a reading fails or a point is
 * not scanning (its System State Set), as its exports write them. Matched on the exact trimmed
 * text, and only in a column that also holds numbers: there a state is plainly not a reading,
 * while a column of nothing but states may be a real status column.
 */
export const HISTORIAN_STATES: ReadonlySet<string> = new Set([
  'Arc Off-line',
  'Bad',
  'Bad Input',
  'Calc Failed',
  'Comm Fail',
  'Configure',
  'Equip Fail',
  'I/O Timeout',
  'Invalid Data',
  'No Data',
  'Over Range',
  'Pt Created',
  'Scan Off',
  'Shutdown',
  'Under Range',
]);

/** The default markers that are not numbers: matched on their exact (trimmed) text. */
export const TEXT_NULL_MARKERS: ReadonlySet<string> = new Set(
  DEFAULT_NULL_MARKERS.filter((m) => parseNumber(m, '.', '') === null),
);

/** A number written with either decimal separator, as sentinels appear in both kinds of file. */
function anyLocaleNumber(text: string): number | null {
  return parseNumber(text, '.', '') ?? parseNumber(text, ',', '');
}

function numericValue(raw: RawField, decimal: '.' | ','): number | null {
  if (typeof raw === 'number') return raw;
  return typeof raw === 'string' ? parseNumber(raw, decimal, '') : null;
}

/**
 * The marker in `markers` that `raw` stands for, or undefined. Text markers match the trimmed
 * text exactly; a marker that is a number also matches the same number written differently
 * ('-999.250', or a native -999.25 from a spreadsheet).
 */
export function matchNullMarker(raw: RawField, markers: readonly string[], decimal: '.' | ','): string | undefined {
  if (raw === null || typeof raw === 'boolean' || typeof raw === 'object') return undefined;
  const text = typeof raw === 'string' ? raw.trim() : undefined;
  if (text !== undefined && markers.includes(text)) return text;
  const value = numericValue(raw, decimal);
  if (value === null) return undefined;
  return markers.find((m) => m !== '' && parseNumber(m, '.', '') === value);
}

/** A value that reads as a number other than a sentinel, in either locale or as a native number. */
function isReading(raw: RawField): boolean {
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? anyLocaleNumber(raw.trim()) : null;
  return value !== null && !SENTINELS.includes(value);
}

/**
 * The marker a raw field is a candidate for, before frequency is considered. Historian states are
 * candidates only in a column with readings.
 */
function candidateMarker(raw: RawField, readings: boolean): string | undefined {
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (TEXT_NULL_MARKERS.has(text) || (readings && HISTORIAN_STATES.has(text))) return text;
    const value = anyLocaleNumber(text);
    return value !== null && SENTINELS.includes(value) ? String(value) : undefined;
  }
  return typeof raw === 'number' && SENTINELS.includes(raw) ? String(raw) : undefined;
}

interface Tally {
  marker: string;
  count: number;
  first: number;
}

function tallyMarkers(values: RawField[]): Tally[] {
  const tallies = new Map<string, Tally>();
  const readings = values.some(isReading);
  values.forEach((raw, index) => {
    const marker = candidateMarker(raw, readings);
    if (marker === undefined) return;
    const tally = tallies.get(marker) ?? { marker, count: 0, first: index };
    tally.count++;
    tallies.set(marker, tally);
  });
  // Most frequent first, then in order of first appearance, so the list reads as the data does.
  return [...tallies.values()].sort((a, b) => b.count - a.count || a.first - b.first);
}

function isSentinel(marker: string): boolean {
  return marker !== '' && SENTINELS.includes(Number(marker));
}

/** 'a', 'a and b', 'a, b and c'. */
function listed(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1] ?? ''}`;
}

function describe(t: Tally): string {
  return `${t.marker === '' ? 'empty text' : `'${t.marker}'`} (${t.count}×)`;
}

/**
 * The null markers a column uses. Text markers are adopted on sight, and so are historian states
 * among numbers; numeric sentinels only when they occur at least twice, and then the detection is
 * assumed because they could be real values.
 */
export function detectNullMarkers(values: RawField[]): Detection<string[]> {
  const adopted = tallyMarkers(values).filter((t) => !isSentinel(t.marker) || t.count >= SENTINEL_MIN_COUNT);
  const markers = adopted.map((t) => t.marker);
  if (adopted.length === 0) return detection(markers, 'high', 'marker-list', 'No null markers found in the sample.');
  const sentinels = adopted.filter((t) => isSentinel(t.marker));
  const states = adopted.filter((t) => HISTORIAN_STATES.has(t.marker)).map((t) => `'${t.marker}'`);
  const found = `Found ${adopted.map(describe).join(', ')} in the sample.`;
  const recorded =
    states.length === 0
      ? ''
      : ` ${listed(states)} ${states.length === 1 ? 'is a state' : 'are states'} that a PI System records in place of a reading.`;
  if (sentinels.length > 0) {
    const assumed = `${sentinels.map((t) => t.marker).join(' and ')} repeat and are assumed to mean "no value".`;
    return detection(markers, 'medium', 'sentinel-frequency', `${found}${recorded} ${assumed}`);
  }
  return detection(markers, 'high', states.length === 0 ? 'marker-list' : 'historian-state', `${found}${recorded}`);
}

/** Below-detection-limit text is defined in the model so the rules read it the same way. */
export { isBelowDetectionLimit } from '@tw/model';
