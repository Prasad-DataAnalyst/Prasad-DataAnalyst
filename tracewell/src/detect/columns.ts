/**
 * Column plans: everything detection decides about each column of a table, from its header
 * cells and up to 10,000 sample rows.
 */
import {
  detection,
  type CellValue,
  type ColumnPlan,
  type ColumnRole,
  type Detection,
  type LogicalType,
  type QuantityKind,
  type RawField,
  type RawRow,
  type UnitNames,
} from '@tw/model';
import { getUnit, parseHeaderUnit } from '@tw/units';
import { EXCEL_MAX_SERIAL, isoFromMillis, unixNumber, type UnixFormat } from './dates';
import { detectNullMarkers, matchNullMarker } from './markers';
import {
  flattenHeader,
  hasBooleanHint,
  hasDateHint,
  headerWidth,
  nameTokens,
  placeholderName,
  uniqueNames,
} from './names';
import { parseNumber } from './numbers';
import { SAMPLE_LIMIT, type DetectOptions } from './options';
import { makeParser } from './parser';
import { detectRole, namesLatitude } from './roles';
import { inferType, type TypeInference } from './types';

/**
 * Smallest serial read as an Excel date from a date-named column: 1910-01-01. Smaller numbers
 * under such a header are far more often day counts or offsets than dates before 1910.
 */
const EXCEL_MIN_SERIAL = 3654;

interface NamedColumn {
  name: string;
  sourceHeader: string[];
  unit: Detection<string | null>;
}

function headerColumn(header: string[][], flat: string, index: number, names: UnitNames | undefined): NamedColumn {
  const parsed = parseHeaderUnit(flat, names);
  const unit: Detection<string | null> =
    parsed.unit ?? detection<string | null>(null, 'high', 'header', 'The header names no unit.');
  return {
    name: parsed.name === '' ? placeholderName(index) : parsed.name,
    sourceHeader: header.map((row) => row[index] ?? ''),
    unit,
  };
}

function numericValues(values: RawField[], o: DetectOptions): number[] | null {
  const nums: number[] = [];
  for (const v of values) {
    if (v === null || (typeof v === 'string' && v.trim() === '')) continue;
    const n =
      typeof v === 'number'
        ? v
        : typeof v === 'string'
          ? parseNumber(v, o.decimalSeparator, o.thousandsSeparator)
          : null;
    if (n === null) return null;
    nums.push(n);
  }
  return nums.length > 0 ? nums : null;
}

/** Numbers under a date-like header (Excel serials stored without a date format) become dates, assumed. */
function asSerialDates(nums: number[]): TypeInference | null {
  if (!nums.every((n) => n >= EXCEL_MIN_SERIAL && n <= EXCEL_MAX_SERIAL)) return null;
  const withTime = nums.some((n) => !Number.isInteger(n));
  const result: TypeInference = {
    type: detection<LogicalType>(
      withTime ? 'datetime' : 'date',
      'medium',
      'excel-serial',
      'Numbers in a date-named column are read as Excel serial dates.',
    ),
    dateFormat: detection(
      'excel-serial',
      'high',
      'value-pattern',
      'Values are Excel serial day numbers (1900 date system).',
    ),
  };
  if (withTime)
    result.timezone = detection(
      'naive-assumed-utc',
      'low',
      'no-zone',
      'Excel serial times name no time zone; they are read as UTC.',
      'default',
    );
  return result;
}

/**
 * Unix times read from a time-named column (SAD decision D-49): whole seconds or milliseconds
 * from 1990-01-01 to before 2100-01-01. Seconds there have 9 or 10 digits and milliseconds 12 or
 * 13, so the two never meet, nor Excel serials, which end at 2,958,465.
 */
const UNIX_FROM_S = 631_152_000;
const UNIX_TO_S = 4_102_444_800;

function unixFormatOf(values: RawField[]): { format: UnixFormat; least: number; most: number } | null {
  let least = Infinity;
  let most = -Infinity;
  for (const v of values) {
    if (v === null || (typeof v === 'string' && v.trim() === '')) continue;
    const n = typeof v === 'number' || typeof v === 'string' ? unixNumber(v) : null;
    if (n === null) return null;
    least = Math.min(least, n);
    most = Math.max(most, n);
  }
  if (least === Infinity) return null;
  if (least >= UNIX_FROM_S && most < UNIX_TO_S) return { format: 'unix-s', least, most };
  if (least >= UNIX_FROM_S * 1000 && most < UNIX_TO_S * 1000) return { format: 'unix-ms', least, most };
  return null;
}

/** Whole numbers under a date-like header in the years Unix times are read from become date-times in UTC, assumed. */
function asUnixTimes(values: RawField[]): TypeInference | null {
  const found = unixFormatOf(values);
  if (found === null) return null;
  const scale = found.format === 'unix-s' ? 1000 : 1;
  const words = found.format === 'unix-s' ? 'seconds' : 'milliseconds';
  const from = isoFromMillis(found.least * scale) ?? '';
  const to = isoFromMillis(found.most * scale) ?? '';
  return {
    type: detection<LogicalType>(
      'datetime',
      'medium',
      'unix-time',
      `Whole numbers in a time-named column are read as ${words} since 1970-01-01 00:00 UTC (Unix time): ${from} to ${to}.`,
    ),
    dateFormat: detection(
      found.format,
      'high',
      'value-pattern',
      `Values are whole ${words} since 1970-01-01 00:00 UTC, from the years 1990 to 2099.`,
    ),
    timezone: detection(
      'utc',
      'high',
      'unix-time',
      'Unix time counts from 1970-01-01 00:00 UTC, so the times are UTC.',
    ),
  };
}

/** Header hints that values alone cannot give: serial dates, Unix times and 1/0 booleans. */
function refineByName(
  inferred: TypeInference,
  tokens: string[],
  hasUnit: boolean,
  values: RawField[],
  o: DetectOptions,
): TypeInference {
  const type = inferred.type.value;
  if (type !== 'integer' && type !== 'number') return inferred;
  const nums = numericValues(values, o);
  if (nums === null) return inferred;
  if (!hasUnit && hasDateHint(tokens)) return asSerialDates(nums) ?? asUnixTimes(values) ?? inferred;
  if (type === 'integer' && hasBooleanHint(tokens) && nums.every((n) => n === 0 || n === 1))
    return {
      type: detection<LogicalType>('boolean', 'medium', 'name-and-values', 'Only 1 and 0 under a yes/no style header.'),
    };
  return inferred;
}

function quantityOf(unit: string | null): QuantityKind | null {
  return unit === null ? null : (getUnit(unit)?.quantity ?? null);
}

function parsedValues(plan: ColumnPlan, values: RawField[], o: DetectOptions): CellValue[] {
  const parse = makeParser(plan, o);
  return values.flatMap((raw) => {
    const r = parse(raw);
    return r.ok ? [r.value] : [];
  });
}

function planColumn(
  named: NamedColumn,
  index: number,
  values: RawField[],
  o: DetectOptions,
  besideLatitude: boolean,
): ColumnPlan {
  const nullMarkers = detectNullMarkers(values);
  const typed = values.filter((v) => matchNullMarker(v, nullMarkers.value, o.decimalSeparator) === undefined);
  const declared = o.declaredTypes?.[index] ?? null;
  const inferred: TypeInference =
    declared === null
      ? refineByName(inferType(typed, o), nameTokens(named.name), named.unit.value !== null, typed, o)
      : { type: detection(declared, 'high', 'source-format', 'The file declares the type of this column.') };
  const plan: ColumnPlan = {
    id: `c${index}`,
    name: named.name,
    sourceHeader: named.sourceHeader,
    sourceIndex: index,
    type: inferred.type,
    // Replaced below, once the values can be parsed under the detected type.
    role: detection('text', 'high', 'type', ''),
    unit: named.unit,
    quantity: quantityOf(named.unit.value),
    nullMarkers,
  };
  if (inferred.dateFormat !== undefined) plan.dateFormat = inferred.dateFormat;
  if (inferred.timezone !== undefined) plan.timezone = inferred.timezone;
  if (inferred.type.value === 'integer' || inferred.type.value === 'number')
    plan.decimalSeparator = detection(
      o.decimalSeparator,
      'high',
      'file-dialect',
      'The decimal separator detected for the file.',
    );
  const declaredRole = o.declaredRoles?.[index] ?? null;
  plan.role =
    declaredRole === null
      ? detectRole(plan.name, plan.type.value, parsedValues(plan, values, o), plan.unit.value, besideLatitude)
      : detection(declaredRole, 'high', 'source-format', 'The file declares what this column holds.');
  return plan;
}

/** Words that name what a series is of: a historian's tag or point, a well, a meter. */
const SERIES_WORDS: ReadonlySet<string> = new Set(['tag', 'tagname', 'point', 'pointname', 'well', 'meter']);

/** A name made only of series words and 'name': 'Tag', 'TagName', 'Point name', 'Well'; not 'Meter type'. */
function namesSeries(name: string): boolean {
  const tokens = nameTokens(name);
  return tokens.some((t) => SERIES_WORDS.has(t)) && tokens.every((t) => SERIES_WORDS.has(t) || t === 'name');
}

interface KeyCandidate {
  plan: ColumnPlan;
  distinct: number;
}

/** A text column named for a series whose values repeat; null otherwise. */
function keyCandidate(plan: ColumnPlan, values: RawField[], o: DetectOptions): KeyCandidate | null {
  if (plan.type.value !== 'string' || plan.role.value !== 'text' || plan.role.method !== 'type') return null;
  if (!namesSeries(plan.name)) return null;
  const present = parsedValues(plan, values, o)
    .filter((v) => v !== null)
    .map(String);
  const distinct = new Set(present).size;
  return present.length >= 2 && distinct < present.length ? { plan, distinct } : null;
}

/**
 * The series key of a table that has times but no identifier: a text column named for a tag,
 * point, well or meter whose values repeat beside the times, as in a historian's long export
 * (Tag, Timestamp, Value). The time rules then check each series on its own. Of two such
 * columns, the one with more distinct values, the finer series, is the key. Assumed.
 */
function withSeriesKey(plans: ColumnPlan[], rows: RawRow[], o: DetectOptions): ColumnPlan[] {
  const time = plans.find((p) => p.role.value === 'time' && (p.type.value === 'date' || p.type.value === 'datetime'));
  if (time === undefined || plans.some((p) => p.role.value === 'id')) return plans;
  let best: KeyCandidate | null = null;
  for (const plan of plans) {
    const c = keyCandidate(
      plan,
      rows.map((r) => r.fields[plan.sourceIndex] ?? null),
      o,
    );
    if (c !== null && (best === null || c.distinct > best.distinct)) best = c;
  }
  if (best === null) return plans;
  const key = best.plan;
  const role = detection<ColumnRole>(
    'id',
    'medium',
    'series-key',
    `The name suggests a series and its values repeat beside the times in ${time.name}.`,
  );
  return plans.map((p) => (p === key ? { ...p, role } : p));
}

function geometryPlan(index: number, name: string): ColumnPlan {
  return {
    id: `c${index}`,
    name,
    sourceHeader: ['geometry'],
    sourceIndex: index,
    type: detection('geometry', 'high', 'source-format', 'Feature geometries from the GeoJSON file.'),
    role: detection('geometry', 'high', 'type', 'The column holds geometries.'),
    unit: detection<string | null>(null, 'high', 'type', 'Geometries have no unit.'),
    quantity: null,
    nullMarkers: detection<string[]>([], 'high', 'type', 'Missing geometries are null.'),
  };
}

function columnWidth(header: string[][], sample: RawRow[]): number {
  const width = headerWidth(header);
  // Without header rows, the widest sample row decides how many columns there are.
  return width > 0 ? width : sample.reduce((w, row) => Math.max(w, row.fields.length), 0);
}

/**
 * Plans every column of a table: name and unit from the header, type, null markers, date format,
 * timezone and role from the sample, and a series key when the table has times but no identifier. Column ids are c0..cN by source position; with
 * `geometryColumn` a final geometry column follows the fields.
 */
export function detectColumns(header: string[][], sample: RawRow[], o: DetectOptions): ColumnPlan[] {
  const rows = sample.slice(0, SAMPLE_LIMIT);
  const width = columnWidth(header, rows);
  const flat = flattenHeader(header);
  const named = Array.from({ length: width }, (_, i) =>
    headerColumn(header, flat[i] ?? placeholderName(i), i, o.unitNames),
  );
  const names = uniqueNames([...named.map((c) => c.name), ...(o.geometryColumn === true ? ['geometry'] : [])]);
  const besideLatitude = names.some(namesLatitude);
  const plans = withSeriesKey(
    named.map((column, i) =>
      planColumn(
        { ...column, name: names[i] ?? column.name },
        i,
        rows.map((r) => r.fields[i] ?? null),
        o,
        besideLatitude,
      ),
    ),
    rows,
    o,
  );
  if (o.geometryColumn === true) plans.push(geometryPlan(width, names[width] ?? 'geometry'));
  return plans;
}
