/**
 * Date and datetime text: the formats detection recognises, and parsing into canonical cells.
 * All arithmetic is in UTC, so results never depend on the machine's time zone.
 */
import type { DateCell, DateFormat, DateTimeCell, TimezoneMode } from '@tw/model';

/** Whether a text names a time zone: none, UTC ('Z', 'UTC', 'GMT') or a numeric offset. */
export type ZoneKind = 'none' | 'utc' | 'offset';

interface TimeOfDay {
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
  /** Minutes east of UTC; null when the text names no zone. */
  offsetMinutes: number | null;
  zone: ZoneKind;
}

/** The pieces of a date text as written, before day/month order is decided. */
export interface DateParts {
  /** 'day-name' is a day, a month name and a year ('17-Dec-26'); its month is known from the name. */
  family: 'iso' | 'ymd-slash' | 'day-name' | 'day-month';
  year: number;
  /** For 'day-month', the first and second numbers as written; otherwise month and day. */
  first: number;
  second: number;
  /** Whether the year was written with two digits, and so its century assumed (see fullYear). */
  shortYear: boolean;
  time: TimeOfDay | null;
}

const MAX_DATE_TEXT = 48;

const ISO_DATE = /^(\d{4})-(\d{1,2})-(\d{1,2})(.*)$/su;
const YMD_SLASH = /^(\d{4})([/.])(\d{1,2})\2(\d{1,2})(.*)$/su;
const DAY_MONTH = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})(.*)$/su;
/** A day, a month name and a year: '17-Dec-26 00:00:00' (the PI System's time format), '17 December 2026'. */
const DAY_NAME = /^(\d{1,2})([-/ ])([A-Za-z]{3,9})\2(\d{4}|\d{2})(.*)$/su;

/**
 * English month names, abbreviated and in full, as the C (POSIX) locale's strptime %b reads them:
 * either form, with case ignored.
 */
const MONTH_NAMES: ReadonlyMap<string, number> = new Map(
  [
    'january',
    'february',
    'march',
    'april',
    'may',
    'june',
    'july',
    'august',
    'september',
    'october',
    'november',
    'december',
  ].flatMap((name, i): [string, number][] => [
    [name, i + 1],
    [name.slice(0, 3), i + 1],
  ]),
);

/**
 * The year a two-digit year stands for, by POSIX strptime %y: 69 to 99 are 1969 to 1999, and
 * 00 to 68 are 2000 to 2068. A fixed rule, so a reading never depends on the day it runs.
 */
export function fullYear(twoDigits: number): number {
  return twoDigits >= 69 ? 1900 + twoDigits : 2000 + twoDigits;
}

const TIME =
  /^(?:T|\s+)(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?(?:\s*([AaPp])[Mm])?\s*(Z|UTC|GMT|[+-]\d{2}(?::?\d{2})?)?$/su;

/** Days from 1899-12-30 (Excel serial 0 in the 1900 system, after its 1900 leap-year bug) to 1970-01-01. */
const EXCEL_EPOCH_OFFSET_DAYS = 25569;
const MS_PER_DAY = 86_400_000;
/** Serial of 9999-12-31, the last day Excel can show. */
export const EXCEL_MAX_SERIAL = 2_958_465;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

export function isValidDay(year: number, month: number, day: number): boolean {
  return year >= 1 && year <= 9999 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

function parseOffset(zone: string | undefined): { zone: ZoneKind; offsetMinutes: number | null } | null {
  if (zone === undefined) return { zone: 'none', offsetMinutes: null };
  const upper = zone.toUpperCase();
  if (upper === 'Z' || upper === 'UTC' || upper === 'GMT') return { zone: 'utc', offsetMinutes: 0 };
  const digits = zone.slice(1).replace(':', '');
  const hours = Number(digits.slice(0, 2));
  const minutes = digits.length > 2 ? Number(digits.slice(2)) : 0;
  if (hours > 14 || minutes > 59) return null;
  const sign = zone.startsWith('-') ? -1 : 1;
  return { zone: 'offset', offsetMinutes: sign * (hours * 60 + minutes) };
}

/** Converts a 12-hour clock reading; null for an hour that a 12-hour clock cannot show. */
function to24Hour(hour: number, meridiem: string | undefined): number | null {
  if (meridiem === undefined) return hour;
  if (hour < 1 || hour > 12) return null;
  const pm = meridiem.toUpperCase() === 'P';
  return (hour % 12) + (pm ? 12 : 0);
}

/** Parses what follows the date: nothing, or a time of day with an optional zone. */
function parseTimeSuffix(rest: string): TimeOfDay | null | undefined {
  if (rest.trim() === '') return null;
  const m = TIME.exec(rest);
  if (m === null) return undefined;
  const hour = to24Hour(Number(m[1]), m[5]);
  const minute = Number(m[2]);
  const second = m[3] === undefined ? 0 : Number(m[3]);
  const millisecond = m[4] === undefined ? 0 : Number(m[4].slice(0, 3).padEnd(3, '0'));
  const offset = parseOffset(m[6]);
  // No 24:00 and no leap seconds: Date and every engine's timestamp type refuse both.
  if (hour === null || hour > 23 || minute > 59 || second > 59 || offset === null) return undefined;
  return { hour, minute, second, millisecond, ...offset };
}

function partsFrom(
  family: DateParts['family'],
  year: string | undefined,
  first: string | undefined,
  second: string | undefined,
  rest: string | undefined,
): DateParts | null {
  const time = parseTimeSuffix(rest ?? '');
  if (time === undefined) return null;
  return { family, year: Number(year), first: Number(first), second: Number(second), shortYear: false, time };
}

/** Parts of a day, month name and year; null when the name is not a month's. */
function dayNameParts(m: RegExpExecArray): DateParts | null {
  const month = MONTH_NAMES.get((m[3] ?? '').toLowerCase());
  const digits = m[4] ?? '';
  const parts = month === undefined ? null : partsFrom('day-name', digits, String(month), m[1], m[5]);
  if (parts === null || digits.length !== 2) return parts;
  return { ...parts, year: fullYear(parts.year), shortYear: true };
}

/** Splits a date text into its written parts, or null when it is not one of the known layouts. */
export function dateParts(text: string): DateParts | null {
  const t = text.trim();
  if (t.length > MAX_DATE_TEXT) return null;
  const iso = ISO_DATE.exec(t);
  if (iso !== null) return partsFrom('iso', iso[1], iso[2], iso[3], iso[4]);
  const ymd = YMD_SLASH.exec(t);
  if (ymd !== null) return partsFrom('ymd-slash', ymd[1], ymd[3], ymd[4], ymd[5]);
  const dm = DAY_MONTH.exec(t);
  if (dm !== null) return partsFrom('day-month', dm[4], dm[1], dm[3], dm[5]);
  const dn = DAY_NAME.exec(t);
  return dn === null ? null : dayNameParts(dn);
}

/** The family of written parts a format reads. */
function familyOf(f: DateFormat): DateParts['family'] {
  if (f === 'dmy' || f === 'mdy') return 'day-month';
  if (f === 'd-mon-y') return 'day-name';
  return f === 'iso' ? 'iso' : 'ymd-slash';
}

/** Month and day of the parts under a format, or null when the parts do not fit that format. */
export function monthDay(p: DateParts, f: DateFormat): { month: number; day: number } | null {
  if (f === 'excel-serial' || isUnixFormat(f) || p.family !== familyOf(f)) return null;
  const [month, day] = f === 'dmy' ? [p.second, p.first] : [p.first, p.second];
  return isValidDay(p.year, month, day) ? { month, day } : null;
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

function dateText(year: number, month: number, day: number): string {
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
}

/** Milliseconds since the epoch; setUTCFullYear avoids Date.UTC mapping years 0–99 to 1900–1999. */
function utcMillis(year: number, month: number, day: number, t: TimeOfDay | null): number {
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(t?.hour ?? 0, t?.minute ?? 0, t?.second ?? 0, t?.millisecond ?? 0);
  return d.getTime() - (t?.offsetMinutes ?? 0) * 60_000;
}

/** The canonical datetime text of an instant, or null outside years 0001–9999. */
export function isoFromMillis(ms: number): string | null {
  // Beyond ±8.64e15 ms a Date is invalid and toISOString throws.
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  const iso = new Date(ms).toISOString();
  return /^\d{4}-/.test(iso) && !iso.startsWith('0000') ? iso : null;
}

/** Excel 1900-system serial to epoch milliseconds; null for serial 60 (the non-existent 1900-02-29). */
export function excelSerialToMillis(serial: number): number | null {
  if (!Number.isFinite(serial) || serial < 1 || serial >= EXCEL_MAX_SERIAL + 1 || Math.floor(serial) === 60)
    return null;
  // Serials before 60 sit before Excel's phantom leap day, so they are one day further from the epoch.
  const days = serial < 60 ? serial - EXCEL_EPOCH_OFFSET_DAYS + 1 : serial - EXCEL_EPOCH_OFFSET_DAYS;
  return Math.round(days * MS_PER_DAY);
}

/** Unix time (SAD decision D-49): whole seconds or milliseconds since 1970-01-01T00:00:00Z. */
export type UnixFormat = 'unix-s' | 'unix-ms';

export function isUnixFormat(f: DateFormat): f is UnixFormat {
  return f === 'unix-s' || f === 'unix-ms';
}

/** A whole number as Unix time is written: digits, a minus sign at most, sixteen digits at most. */
const UNIX_TEXT = /^-?\d{1,16}$/;

/**
 * The whole number a Unix time is written as, stored as a number or as text, or null: a fraction,
 * an exponent or a number beyond 2^53 is not one.
 */
export function unixNumber(raw: number | string): number | null {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) ? raw : null;
  const t = raw.trim();
  if (!UNIX_TEXT.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}

/** Epoch milliseconds of a Unix time, or null when it is not a whole number or not an instant of years 0001–9999. */
export function unixMillis(raw: number | string, f: UnixFormat): number | null {
  const n = unixNumber(raw);
  if (n === null) return null;
  const ms = f === 'unix-s' ? n * 1000 : n;
  return Number.isSafeInteger(ms) && isoFromMillis(ms) !== null ? ms : null;
}

/** The cell a Unix time reads as: a date-time, or a date when the instant is a UTC midnight. */
export function unixCell(raw: number | string, f: UnixFormat, withTime: boolean): DateCell | DateTimeCell | null {
  const ms = unixMillis(raw, f);
  const iso = ms === null ? null : isoFromMillis(ms);
  if (ms === null || iso === null) return null;
  if (withTime) return { datetime: iso };
  return ms % MS_PER_DAY === 0 ? { date: iso.slice(0, 10) } : null;
}

function serialFromText(text: string): number | null {
  const t = text.trim();
  return /^\d+(?:\.\d+)?$/.test(t) ? Number(t) : null;
}

function isMidnight(t: TimeOfDay | null): boolean {
  return t === null || (t.hour === 0 && t.minute === 0 && t.second === 0 && t.millisecond === 0 && t.zone === 'none');
}

/**
 * Reads a calendar date written in format `f`. A time part is accepted only when it is a bare
 * midnight, which is how many tools write dates; any other time means the value is a datetime.
 */
export function parseDate(text: string, f: DateFormat): DateCell | null {
  if (isUnixFormat(f)) return unixCell(text, f, false) as DateCell | null;
  if (f === 'excel-serial') {
    const serial = serialFromText(text);
    if (serial === null || !Number.isInteger(serial)) return null;
    const ms = excelSerialToMillis(serial);
    const iso = ms === null ? null : isoFromMillis(ms);
    return iso === null ? null : { date: iso.slice(0, 10) };
  }
  const parts = dateParts(text);
  const md = parts === null ? null : monthDay(parts, f);
  if (parts === null || md === null || !isMidnight(parts.time)) return null;
  return { date: dateText(parts.year, md.month, md.day) };
}

/**
 * Reads an instant written in format `f`. An explicit zone is always honoured. A value without
 * one is read as UTC in every mode: the column's mode records whether that was assumed
 * (rule TW-TIME-004), and a user confirming UTC for a naive column must not make it unreadable.
 * A date without a time is midnight.
 */
export function parseDateTime(text: string, f: DateFormat, tz: TimezoneMode): DateTimeCell | null {
  // Every mode reads naive values as UTC (see above); the parameter keeps the call sites explicit.
  void tz;
  if (isUnixFormat(f)) return unixCell(text, f, true) as DateTimeCell | null;
  if (f === 'excel-serial') {
    const serial = serialFromText(text);
    const ms = serial === null ? null : excelSerialToMillis(serial);
    const iso = ms === null ? null : isoFromMillis(ms);
    return iso === null ? null : { datetime: iso };
  }
  const parts = dateParts(text);
  const md = parts === null ? null : monthDay(parts, f);
  if (parts === null || md === null) return null;
  const iso = isoFromMillis(utcMillis(parts.year, md.month, md.day, parts.time));
  return iso === null ? null : { datetime: iso };
}
