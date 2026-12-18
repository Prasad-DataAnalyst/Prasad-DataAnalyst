//! Cell parsing under a column plan: a port of the TypeScript parser (src/detect/parser.ts and
//! the number, null-marker and date rules it uses), so both engines read every field to the same
//! value. A field that does not fit keeps its raw text; nothing is dropped (SAD section 7.2).

use crate::time::{MS_PER_DAY, days_from_civil};
use crate::units::js_trim;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    String,
    Integer,
    Number,
    Boolean,
    Date,
    DateTime,
    /// A GeoJSON geometry, held as the JSON text JavaScript writes for it. Geometries come from
    /// a GeoJSON feature's geometry, never from a field; a field under this type does not fit.
    Geometry,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DateFormat {
    Iso,
    Dmy,
    Mdy,
    YmdSlash,
    /// A day, an English month name and a year: '17-Dec-26', '17 December 2026'.
    DMonY,
    ExcelSerial,
    /// Unix time (SAD decision D-49): whole seconds since 1970-01-01T00:00:00Z.
    UnixS,
    /// Unix time in whole milliseconds since 1970-01-01T00:00:00Z.
    UnixMs,
}

impl DateFormat {
    pub fn is_unix(self) -> bool {
        matches!(self, DateFormat::UnixS | DateFormat::UnixMs)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Cell {
    Null,
    Text(String),
    Number(f64),
    Bool(bool),
    /// Days since 1970-01-01.
    Date(i64),
    /// Milliseconds since the epoch, UTC.
    DateTime(i64),
}

/// A field as a reader emits it (RawField): text, or a value the format types itself, such as a
/// Parquet number or a spreadsheet date. Detection gives it a type; the parser reads it under one.
#[derive(Clone, Debug, PartialEq)]
pub enum Raw {
    Null,
    Text(String),
    Number(f64),
    Bool(bool),
    /// A calendar date, 'YYYY-MM-DD'.
    Date(String),
    /// A UTC instant, 'YYYY-MM-DDTHH:mm:ss.sssZ'.
    DateTime(String),
    /// A spreadsheet error cell, such as '#DIV/0!'; the workbook readers emit it.
    #[allow(dead_code)]
    Error(String),
}

impl Raw {
    /// The field's text (rawToText): numbers in their canonical form, booleans as JSON words.
    pub fn text(&self) -> String {
        match self {
            Raw::Null => String::new(),
            Raw::Text(t) | Raw::Date(t) | Raw::DateTime(t) | Raw::Error(t) => t.clone(),
            Raw::Number(n) => crate::canonical::canonical_number(*n),
            Raw::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        }
    }

    /// The field as a reader's sample row carries it in the protocol.
    pub fn to_json(&self) -> serde_json::Value {
        use serde_json::json;
        match self {
            Raw::Null => serde_json::Value::Null,
            Raw::Text(t) => json!(t),
            Raw::Number(n) => json!(n),
            Raw::Bool(b) => json!(b),
            Raw::Date(d) => json!({ "date": d }),
            Raw::DateTime(t) => json!({ "datetime": t }),
            Raw::Error(e) => json!({ "error": e }),
        }
    }
}

/// The outcome for one field: a value (null names the marker it matched, if any), or raw text.
#[derive(Clone, Debug, PartialEq)]
pub enum Parsed {
    Value(Cell, Option<String>),
    Failed(String),
}

pub struct ColumnParser {
    pub kind: Kind,
    pub markers: Vec<String>,
    /// The markers that are numbers, with their values, in plan order.
    numeric_markers: Vec<(f64, String)>,
    pub decimal: char,
    pub thousands: String,
    pub format: DateFormat,
}

const TRUE_WORDS: [&str; 5] = ["true", "yes", "y", "t", "1"];
const FALSE_WORDS: [&str; 5] = ["false", "no", "n", "f", "0"];
const MAX_NUMBER_TEXT: usize = 64;
const MAX_DATE_TEXT: usize = 48;
const EXCEL_EPOCH_OFFSET_DAYS: f64 = 25569.0;
const EXCEL_MAX_SERIAL: f64 = 2_958_465.0;

impl ColumnParser {
    pub fn new(
        kind: Kind,
        markers: Vec<String>,
        decimal: char,
        thousands: String,
        format: DateFormat,
    ) -> Self {
        let numeric_markers = markers
            .iter()
            .filter(|m| !m.is_empty())
            .filter_map(|m| parse_number(m, '.', "").map(|v| (v, m.clone())))
            .collect();
        ColumnParser {
            kind,
            markers,
            numeric_markers,
            decimal,
            thousands,
            format,
        }
    }

    pub fn parse(&self, raw: Option<&str>) -> Parsed {
        let Some(raw) = raw else {
            return Parsed::Value(Cell::Null, None);
        };
        let t = js_trim(raw);
        if t.is_empty() {
            return Parsed::Value(Cell::Null, None);
        }
        if let Some(m) = self.markers.iter().find(|m| m.as_str() == t) {
            return Parsed::Value(Cell::Null, Some(m.clone()));
        }
        // A numeric marker also matches the same number written differently ('-999.250').
        if !self.numeric_markers.is_empty()
            && let Some(v) = parse_number(raw, self.decimal, "")
            && let Some((_, m)) = self.numeric_markers.iter().find(|(x, _)| *x == v)
        {
            return Parsed::Value(Cell::Null, Some(m.clone()));
        }
        let value = match self.kind {
            Kind::String => Some(Cell::Text(raw.to_string())),
            Kind::Number => parse_number(raw, self.decimal, &self.thousands).map(Cell::Number),
            Kind::Integer => parse_number(raw, self.decimal, &self.thousands)
                .filter(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
                .map(Cell::Number),
            Kind::Boolean => {
                let w = t.to_lowercase();
                if TRUE_WORDS.contains(&w.as_str()) {
                    Some(Cell::Bool(true))
                } else if FALSE_WORDS.contains(&w.as_str()) {
                    Some(Cell::Bool(false))
                } else {
                    None
                }
            }
            Kind::Date => parse_date(raw, self.format).map(Cell::Date),
            Kind::DateTime => parse_datetime(raw, self.format).map(Cell::DateTime),
            Kind::Geometry => None,
        };
        match value {
            Some(v) => Parsed::Value(v, None),
            None => Parsed::Failed(raw.to_string()),
        }
    }
}

impl ColumnParser {
    /// Parses a typed field as the TypeScript parser does (makeParser): text as `parse` reads it;
    /// a native number, boolean or date converts to the column's type where the type holds it.
    pub fn parse_raw(&self, raw: &Raw) -> Parsed {
        let n = match raw {
            Raw::Null => return Parsed::Value(Cell::Null, None),
            Raw::Text(t) => return self.parse(Some(t)),
            Raw::Number(n) => Some(*n),
            _ => None,
        };
        // A native number matches a marker that is the same number ('-999.25').
        if let Some(v) = n
            && let Some((_, m)) = self.numeric_markers.iter().find(|(x, _)| *x == v)
        {
            return Parsed::Value(Cell::Null, Some(m.clone()));
        }
        let value = match (self.kind, raw) {
            (_, Raw::Error(_)) => None,
            (Kind::String, _) => Some(Cell::Text(raw.text())),
            (Kind::Number, Raw::Number(n)) => n.is_finite().then_some(Cell::Number(*n)),
            (Kind::Integer, Raw::Number(n)) => {
                (n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
                    .then_some(Cell::Number(*n))
            }
            (Kind::Boolean, Raw::Bool(b)) => Some(Cell::Bool(*b)),
            (Kind::Boolean, Raw::Number(n)) if *n == 1.0 || *n == 0.0 => {
                Some(Cell::Bool(*n == 1.0))
            }
            (Kind::Date, Raw::Date(d)) => parse_date(d, DateFormat::Iso).map(Cell::Date),
            // A spreadsheet datetime at midnight is a date written with a zero time.
            (Kind::Date, Raw::DateTime(t)) => t
                .strip_suffix("T00:00:00.000Z")
                .and_then(|d| parse_date(d, DateFormat::Iso))
                .map(Cell::Date),
            (Kind::Date, Raw::Number(n)) if self.format == DateFormat::ExcelSerial => {
                serial_cell(*n, false)
            }
            (Kind::Date, Raw::Number(n)) if self.format.is_unix() => {
                unix_number(*n).and_then(|v| unix_cell(v, self.format, false))
            }
            (Kind::DateTime, Raw::DateTime(t)) => {
                parse_datetime(t, DateFormat::Iso).map(Cell::DateTime)
            }
            (Kind::DateTime, Raw::Date(d)) => {
                parse_date(d, DateFormat::Iso).map(|days| Cell::DateTime(days * MS_PER_DAY))
            }
            (Kind::DateTime, Raw::Number(n)) if self.format == DateFormat::ExcelSerial => {
                serial_cell(*n, true)
            }
            (Kind::DateTime, Raw::Number(n)) if self.format.is_unix() => {
                unix_number(*n).and_then(|v| unix_cell(v, self.format, true))
            }
            _ => None,
        };
        match value {
            Some(v) => Parsed::Value(v, None),
            None => Parsed::Failed(raw.text()),
        }
    }
}

/// An Excel serial day number as a date, or with its fraction as a date-time (serialDate).
fn serial_cell(serial: f64, with_time: bool) -> Option<Cell> {
    if !with_time && serial.fract() != 0.0 {
        return None;
    }
    let ms = excel_serial_millis(serial)?;
    Some(if with_time {
        Cell::DateTime(ms)
    } else {
        Cell::Date(ms.div_euclid(MS_PER_DAY))
    })
}

/// The largest whole number a JavaScript number holds exactly, 2^53 − 1.
const MAX_SAFE: i64 = 9_007_199_254_740_991;

/// A stored number as a Unix time is held (unixNumber): a whole number within 2^53 − 1 of zero.
pub fn unix_number(n: f64) -> Option<i64> {
    (n.is_finite() && n.fract() == 0.0 && n.abs() <= MAX_SAFE as f64).then_some(n as i64)
}

/// Text as a Unix time is written (unixNumber): sixteen digits at most after a minus sign at most,
/// within 2^53 − 1 of zero; a fraction, an exponent or a plus sign is not one.
pub fn unix_text(text: &str) -> Option<i64> {
    let t = js_trim(text);
    let digits = t.strip_prefix('-').unwrap_or(t);
    if digits.is_empty() || digits.len() > 16 || !all_digits(digits) {
        return None;
    }
    let n: i64 = t.parse().ok()?;
    (n.abs() <= MAX_SAFE).then_some(n)
}

/// Epoch milliseconds of a Unix time (unixMillis), or None outside the years 0001–9999.
pub fn unix_millis(n: i64, f: DateFormat) -> Option<i64> {
    let ms = if f == DateFormat::UnixS {
        n.checked_mul(1000)?
    } else {
        n
    };
    let lo = days_from_civil(1, 1, 1) * MS_PER_DAY;
    let hi = days_from_civil(10000, 1, 1) * MS_PER_DAY;
    (lo..hi).contains(&ms).then_some(ms)
}

/// A Unix time as a cell (unixCell): a date-time, or a date when the instant is a UTC midnight.
fn unix_cell(n: i64, f: DateFormat, with_time: bool) -> Option<Cell> {
    let ms = unix_millis(n, f)?;
    if with_time {
        Some(Cell::DateTime(ms))
    } else {
        (ms.rem_euclid(MS_PER_DAY) == 0).then(|| Cell::Date(ms.div_euclid(MS_PER_DAY)))
    }
}

fn all_digits(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_digit())
}

/// The integer digits with grouping removed, or None when the grouping is malformed.
fn strip_thousands(int_part: &str, thousands: &str) -> Option<String> {
    if all_digits(int_part) {
        return Some(int_part.to_string());
    }
    if thousands.is_empty() {
        return None;
    }
    let normalized: String = if thousands == " " {
        int_part
            .chars()
            .map(|c| {
                if matches!(c, ' ' | '\u{a0}' | '\u{202f}') {
                    ' '
                } else {
                    c
                }
            })
            .collect()
    } else {
        int_part.to_string()
    };
    let groups: Vec<&str> = normalized.split(thousands).collect();
    let first = groups[0];
    let ok = groups.len() > 1
        && (1..=3).contains(&first.len())
        && all_digits(first)
        && groups[1..].iter().all(|g| g.len() == 3 && all_digits(g));
    ok.then(|| groups.concat())
}

/// The common case, decided without allocating: an optional ASCII sign, digits with at most one
/// '.' (when '.' is the decimal separator) and an exponent of 1 to 4 digits. Rust's float parsing
/// is correctly rounded, as JavaScript's is. None means the text needs the full rules.
fn plain_number(t: &str, decimal: char) -> Option<Option<f64>> {
    let b = t.as_bytes();
    let digits_from = |mut i: usize| {
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        (i, i - start)
    };
    let mut i = usize::from(matches!(b.first(), Some(b'-' | b'+')));
    let (after_int, int_n) = digits_from(i);
    i = after_int;
    let mut frac_n = 0;
    if decimal == '.' && b.get(i) == Some(&b'.') {
        (i, frac_n) = digits_from(i + 1);
    }
    if int_n + frac_n == 0 {
        return None;
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        i += 1 + usize::from(matches!(b.get(i + 1), Some(b'+' | b'-')));
        let (end, exp_n) = digits_from(i);
        if !(1..=4).contains(&exp_n) {
            return None;
        }
        i = end;
    }
    if i != b.len() {
        return None;
    }
    let value: f64 = t.parse().ok()?;
    Some(
        value
            .is_finite()
            .then_some(if value == 0.0 { 0.0 } else { value }),
    )
}

/// Strict locale-aware number parsing, as the TypeScript parseNumber.
pub fn parse_number(text: &str, decimal: char, thousands: &str) -> Option<f64> {
    let trimmed = js_trim(text);
    if trimmed.is_empty() || trimmed.chars().count() > MAX_NUMBER_TEXT {
        return None;
    }
    if let Some(plain) = plain_number(trimmed, decimal) {
        return plain;
    }
    let (sign, signless) = match trimmed.chars().next() {
        Some('-') => ("-", &trimmed[1..]),
        Some('\u{2212}') => ("-", &trimmed['\u{2212}'.len_utf8()..]),
        Some('+') => ("", &trimmed[1..]),
        _ => ("", trimmed),
    };
    // An exponent at the end: [eE][+-]?\d{1,4}
    let exponent = {
        let b = signless.as_bytes();
        let mut end_digits = b.len();
        while end_digits > 0 && b[end_digits - 1].is_ascii_digit() {
            end_digits -= 1;
        }
        let n_digits = b.len() - end_digits;
        let mut at = end_digits;
        if (1..=4).contains(&n_digits) && at > 0 && (b[at - 1] == b'+' || b[at - 1] == b'-') {
            at -= 1;
        }
        if (1..=4).contains(&n_digits) && at > 0 && (b[at - 1] == b'e' || b[at - 1] == b'E') {
            &signless[at - 1..]
        } else {
            ""
        }
    };
    let body = &signless[..signless.len() - exponent.len()];
    let parts: Vec<&str> = body.split(decimal).collect();
    if parts.len() > 2 {
        return None;
    }
    let int_digits = strip_thousands(parts[0], thousands)?;
    let fraction = parts.get(1).copied().unwrap_or("");
    if !all_digits(fraction) || (int_digits.is_empty() && fraction.is_empty()) {
        return None;
    }
    let canonical = format!(
        "{sign}{}{}{exponent}",
        if int_digits.is_empty() {
            "0"
        } else {
            &int_digits
        },
        if fraction.is_empty() {
            String::new()
        } else {
            format!(".{fraction}")
        }
    );
    let value: f64 = canonical.parse().ok()?;
    if !value.is_finite() {
        return None;
    }
    Some(if value == 0.0 { 0.0 } else { value })
}

pub struct TimeOfDay {
    ms: i64,
    offset_minutes: i64,
    pub zoned: bool,
    /// The zone is written Z, UTC or GMT rather than as an offset.
    pub utc: bool,
}

/// A date's parts as written (dates.ts DateParts).
pub struct DateParts {
    pub family: u8, // 0 iso, 1 ymd-slash, 2 day-month, 3 day-name
    pub year: i64,
    pub first: i64,
    pub second: i64,
    /// The year was written with two digits, so its century is assumed (full_year).
    pub short_year: bool,
    pub time: Option<TimeOfDay>,
}

/// English month names as the C (POSIX) locale's strptime %b reads them: abbreviated or in full,
/// with case ignored (dates.ts MONTH_NAMES).
const MONTH_NAMES: [&str; 12] = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
];

fn month_number(name: &str) -> Option<i64> {
    let lower = name.to_ascii_lowercase();
    let i = MONTH_NAMES
        .iter()
        .position(|m| *m == lower || m[..3] == lower)?;
    Some(i as i64 + 1)
}

/// The year a two-digit year stands for, by POSIX strptime %y: 69 to 99 are 1969 to 1999, and
/// 00 to 68 are 2000 to 2068 (dates.ts fullYear).
pub fn full_year(two_digits: i64) -> i64 {
    if two_digits >= 69 {
        1900 + two_digits
    } else {
        2000 + two_digits
    }
}

fn take_digits(s: &str, min: usize, max: usize) -> Option<(i64, &str)> {
    let n = s.bytes().take_while(|b| b.is_ascii_digit()).count();
    if n < min || n > max {
        return None;
    }
    Some((s[..n].parse().ok()?, &s[n..]))
}

/// Parses what follows a date: nothing, or a time with an optional zone. Some(None) means no time.
fn time_suffix(rest: &str) -> Option<Option<TimeOfDay>> {
    if js_trim(rest).is_empty() {
        return Some(None);
    }
    let mut s = if let Some(x) = rest.strip_prefix('T') {
        x
    } else {
        let t = rest.trim_start();
        if t.len() == rest.len() {
            return None;
        }
        t
    };
    let (hour, r) = take_digits(s, 1, 2)?;
    let r = r.strip_prefix(':')?;
    let (minute, mut r) = take_digits(r, 2, 2)?;
    let mut second = 0;
    let mut milli = 0;
    if let Some(x) = r.strip_prefix(':') {
        let (sec, r2) = take_digits(x, 2, 2)?;
        second = sec;
        r = r2;
        if let Some(x) = r.strip_prefix('.').or_else(|| r.strip_prefix(',')) {
            let n = x.bytes().take_while(|b| b.is_ascii_digit()).count();
            if !(1..=9).contains(&n) {
                return None;
            }
            let digits = format!("{:0<3}", &x[..n.min(3)]);
            milli = digits.parse().ok()?;
            r = &x[n..];
        }
    }
    s = r.trim_start();
    let mut hour24 = hour;
    let bytes = s.as_bytes();
    if bytes.len() >= 2
        && matches!(bytes[0], b'A' | b'a' | b'P' | b'p')
        && matches!(bytes[1], b'M' | b'm')
    {
        if !(1..=12).contains(&hour) {
            return None;
        }
        hour24 = hour % 12
            + if matches!(bytes[0], b'P' | b'p') {
                12
            } else {
                0
            };
        s = s[2..].trim_start();
    }
    let s = s.trim_end();
    let utc = s.eq_ignore_ascii_case("z")
        || s.eq_ignore_ascii_case("utc")
        || s.eq_ignore_ascii_case("gmt");
    let (zoned, offset_minutes) = if s.is_empty() {
        (false, 0)
    } else if utc {
        (true, 0)
    } else {
        let sign = match s.as_bytes()[0] {
            b'+' => 1,
            b'-' => -1,
            _ => return None,
        };
        let digits = s[1..].replacen(':', "", 1);
        if !(digits.len() == 2 || digits.len() == 4) || !all_digits(&digits) {
            return None;
        }
        let h: i64 = digits[..2].parse().ok()?;
        let m: i64 = if digits.len() > 2 {
            digits[2..].parse().ok()?
        } else {
            0
        };
        if h > 14 || m > 59 {
            return None;
        }
        (true, sign * (h * 60 + m))
    };
    if hour24 > 23 || minute > 59 || second > 59 {
        return None;
    }
    Some(Some(TimeOfDay {
        ms: ((hour24 * 60 + minute) * 60 + second) * 1000 + milli,
        offset_minutes,
        zoned,
        utc,
    }))
}

pub fn date_parts(text: &str) -> Option<DateParts> {
    let t = js_trim(text);
    if t.chars().count() > MAX_DATE_TEXT {
        return None;
    }
    let parts = |family, year, first, second, rest: &str| {
        time_suffix(rest).map(|time| DateParts {
            family,
            year,
            first,
            second,
            short_year: false,
            time,
        })
    };
    // ISO: YYYY-M-D…
    if let Some((year, r)) = take_digits(t, 4, 4) {
        if let Some(r) = r.strip_prefix('-') {
            let (m, r) = take_digits(r, 1, 2)?;
            let r = r.strip_prefix('-')?;
            let (d, rest) = take_digits(r, 1, 2)?;
            return parts(0, year, m, d, rest);
        }
        let sep = r.chars().next()?;
        if sep == '/' || sep == '.' {
            let (m, r) = take_digits(&r[1..], 1, 2)?;
            let r = r.strip_prefix(sep)?;
            let (d, rest) = take_digits(r, 1, 2)?;
            return parts(1, year, m, d, rest);
        }
        return None;
    }
    let (first, r) = take_digits(t, 1, 2)?;
    let sep = r.chars().next()?;
    // Day, month name, year (dates.ts DAY_NAME): the letters run to the same separator again,
    // and the year is four digits when four are written, else two.
    if matches!(sep, '-' | '/' | ' ') && r[1..].starts_with(|c: char| c.is_ascii_alphabetic()) {
        let after = &r[1..];
        let letters = after.bytes().take_while(u8::is_ascii_alphabetic).count();
        if !(3..=9).contains(&letters) {
            return None;
        }
        let month = month_number(&after[..letters])?;
        let r = after[letters..].strip_prefix(sep)?;
        let digits = r.bytes().take_while(u8::is_ascii_digit).count();
        let len = match digits {
            4.. => 4,
            2 | 3 => 2,
            _ => return None,
        };
        let written: i64 = r[..len].parse().ok()?;
        let short_year = len == 2;
        let year = if short_year {
            full_year(written)
        } else {
            written
        };
        return parts(3, year, month, first, &r[len..]).map(|p| DateParts { short_year, ..p });
    }
    if !matches!(sep, '/' | '.' | '-') {
        return None;
    }
    let (second, r) = take_digits(&r[1..], 1, 2)?;
    let r = r.strip_prefix(sep)?;
    let (year, rest) = take_digits(r, 4, 4)?;
    parts(2, year, first, second, rest)
}

fn is_leap(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || y % 400 == 0
}

fn valid_day(y: i64, m: i64, d: i64) -> bool {
    let dim = match m {
        2 => {
            if is_leap(y) {
                29
            } else {
                28
            }
        }
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return false,
    };
    (1..=9999).contains(&y) && d >= 1 && d <= dim
}

pub fn month_day(p: &DateParts, f: DateFormat) -> Option<(i64, i64)> {
    let wanted = match f {
        DateFormat::Dmy | DateFormat::Mdy => 2,
        DateFormat::Iso => 0,
        DateFormat::YmdSlash => 1,
        DateFormat::DMonY => 3,
        DateFormat::ExcelSerial | DateFormat::UnixS | DateFormat::UnixMs => return None,
    };
    if p.family != wanted {
        return None;
    }
    let (m, d) = if f == DateFormat::Dmy {
        (p.second, p.first)
    } else {
        (p.first, p.second)
    };
    valid_day(p.year, m, d).then_some((m, d))
}

fn serial(text: &str) -> Option<f64> {
    let t = js_trim(text);
    let (int, frac) = t.split_once('.').unwrap_or((t, ""));
    if int.is_empty()
        || !all_digits(int)
        || (t.contains('.') && (frac.is_empty() || !all_digits(frac)))
    {
        return None;
    }
    t.parse().ok()
}

fn excel_serial_millis(s: f64) -> Option<i64> {
    if !s.is_finite() || !(1.0..EXCEL_MAX_SERIAL + 1.0).contains(&s) || s.floor() == 60.0 {
        return None;
    }
    let days = if s < 60.0 {
        s - EXCEL_EPOCH_OFFSET_DAYS + 1.0
    } else {
        s - EXCEL_EPOCH_OFFSET_DAYS
    };
    Some((days * MS_PER_DAY as f64).round() as i64)
}

/// A calendar date in format `f`, as days since the epoch; a time is accepted only at midnight.
pub fn parse_date(text: &str, f: DateFormat) -> Option<i64> {
    if f.is_unix() {
        let ms = unix_millis(unix_text(text)?, f)?;
        return (ms.rem_euclid(MS_PER_DAY) == 0).then(|| ms.div_euclid(MS_PER_DAY));
    }
    if f == DateFormat::ExcelSerial {
        let s = serial(text).filter(|s| s.fract() == 0.0)?;
        return Some(excel_serial_millis(s)?.div_euclid(MS_PER_DAY));
    }
    let p = date_parts(text)?;
    let (m, d) = month_day(&p, f)?;
    if let Some(t) = &p.time
        && (t.ms != 0 || t.zoned)
    {
        return None;
    }
    Some(days_from_civil(p.year, m, d))
}

/// An instant in format `f`; an explicit zone is honoured and a naive value is read as UTC.
pub fn parse_datetime(text: &str, f: DateFormat) -> Option<i64> {
    if f.is_unix() {
        return unix_millis(unix_text(text)?, f);
    }
    if f == DateFormat::ExcelSerial {
        return excel_serial_millis(serial(text)?);
    }
    let p = date_parts(text)?;
    let (m, d) = month_day(&p, f)?;
    let (ms, offset) = p.time.as_ref().map_or((0, 0), |t| (t.ms, t.offset_minutes));
    let instant = days_from_civil(p.year, m, d) * MS_PER_DAY + ms - offset * 60_000;
    // Years 0001–9999 only, like the TypeScript engine.
    let lo = days_from_civil(1, 1, 1) * MS_PER_DAY;
    let hi = days_from_civil(10000, 1, 1) * MS_PER_DAY;
    (lo..hi).contains(&instant).then_some(instant)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::time::{date_text, iso_from_millis};

    #[test]
    fn parses_numbers_strictly() {
        assert_eq!(parse_number(" 1 234,5 ", ',', " "), Some(1234.5));
        assert_eq!(parse_number("1,5", '.', ","), None);
        assert_eq!(parse_number("1.2e3", '.', ""), Some(1200.0));
        assert_eq!(parse_number("\u{2212}7", '.', ""), Some(-7.0));
        assert_eq!(parse_number("-0", '.', ""), Some(0.0));
        assert_eq!(parse_number("12a", '.', ""), None);
        assert_eq!(parse_number(".5", '.', ""), Some(0.5));
    }

    #[test]
    fn matches_null_markers_by_text_and_by_value() {
        let p = ColumnParser::new(
            Kind::Number,
            vec!["-999.25".into(), "N/A".into()],
            '.',
            String::new(),
            DateFormat::Iso,
        );
        assert_eq!(
            p.parse(Some("-999.250")),
            Parsed::Value(Cell::Null, Some("-999.25".into()))
        );
        assert_eq!(
            p.parse(Some(" N/A ")),
            Parsed::Value(Cell::Null, Some("N/A".into()))
        );
        assert_eq!(p.parse(Some("   ")), Parsed::Value(Cell::Null, None));
        assert_eq!(p.parse(Some("abc")), Parsed::Failed("abc".into()));
    }

    #[test]
    fn parses_day_month_name_year_with_posix_two_digit_years() {
        let date = |t: &str| parse_date(t, DateFormat::DMonY).map(date_text);
        assert_eq!(date("17-Dec-2026").as_deref(), Some("2026-12-17"));
        assert_eq!(date("17 December 2026").as_deref(), Some("2026-12-17"));
        assert_eq!(date("5/sep/2026").as_deref(), Some("2026-09-05"));
        assert_eq!(date("01-JAN-69").as_deref(), Some("1969-01-01"));
        assert_eq!(date("31-Dec-68").as_deref(), Some("2068-12-31"));
        assert_eq!(date("29-Feb-24").as_deref(), Some("2024-02-29"));
        assert_eq!(date("17-Dec-26 00:00:00").as_deref(), Some("2026-12-17"));
        for refused in [
            "29-Feb-25",
            "17-Sept-2026",
            "17-Dez-2026",
            "17-Dec/2026",
            "17-Dec-202",
            "17/12/2026",
            "17.Dec.2026",
        ] {
            assert_eq!(date(refused), None, "{refused}");
        }
        assert_eq!(parse_date("17-Dec-2026", DateFormat::Dmy), None);
        let instant = |t: &str| parse_datetime(t, DateFormat::DMonY).map(iso_from_millis);
        assert_eq!(
            instant("17-Dec-26 13:45:07.1234").as_deref(),
            Some("2026-12-17T13:45:07.123Z")
        );
        assert_eq!(
            instant("3 March 1999 2:05 PM").as_deref(),
            Some("1999-03-03T14:05:00.000Z")
        );
        assert_eq!(
            instant("17-dec-2026T10:00:00Z").as_deref(),
            Some("2026-12-17T10:00:00.000Z")
        );
        let p = date_parts("17-Dec-26").expect("parts");
        assert_eq!(
            (p.family, p.year, p.first, p.second, p.short_year),
            (3, 2026, 12, 17, true)
        );
    }

    #[test]
    fn parses_dates_and_times_in_utc() {
        assert_eq!(
            parse_datetime("2025-12-01T06:00:00", DateFormat::Iso)
                .map(iso_from_millis)
                .as_deref(),
            Some("2025-12-01T06:00:00.000Z")
        );
        assert_eq!(
            parse_datetime("2025-12-01 06:00+01:00", DateFormat::Iso)
                .map(iso_from_millis)
                .as_deref(),
            Some("2025-12-01T05:00:00.000Z")
        );
        assert_eq!(
            parse_datetime("01/02/2026 1:30 PM", DateFormat::Dmy)
                .map(iso_from_millis)
                .as_deref(),
            Some("2026-02-01T13:30:00.000Z")
        );
        assert_eq!(parse_date("2026-02-30", DateFormat::Iso), None);
        assert_eq!(
            parse_date("2026-01-05", DateFormat::Iso)
                .map(date_text)
                .as_deref(),
            Some("2026-01-05")
        );
        assert_eq!(
            parse_date("45658", DateFormat::ExcelSerial)
                .map(date_text)
                .as_deref(),
            Some("2025-01-01")
        );
    }

    #[test]
    fn parses_unix_times_as_the_typescript_engine_does() {
        let at = |text: &str, f: DateFormat| parse_datetime(text, f).map(iso_from_millis);
        for (text, f, want) in [
            ("1782864010", DateFormat::UnixS, "2026-07-01T00:00:10.000Z"),
            (
                "0001782864010",
                DateFormat::UnixS,
                "2026-07-01T00:00:10.000Z",
            ),
            (
                "1782864000250",
                DateFormat::UnixMs,
                "2026-07-01T00:00:00.250Z",
            ),
            (
                "-62135596800",
                DateFormat::UnixS,
                "0001-01-01T00:00:00.000Z",
            ),
            (
                "253402300799999",
                DateFormat::UnixMs,
                "9999-12-31T23:59:59.999Z",
            ),
        ] {
            assert_eq!(at(text, f).as_deref(), Some(want), "{text}");
        }
        for (text, f) in [
            ("-62135596801", DateFormat::UnixS),
            ("253402300800", DateFormat::UnixS),
            ("9007199254740993", DateFormat::UnixMs),
            ("12345678901234567", DateFormat::UnixMs),
            ("9000000000000000", DateFormat::UnixMs),
            ("-9000000000000000", DateFormat::UnixMs),
            ("1782864000.5", DateFormat::UnixS),
            ("+1782864000", DateFormat::UnixS),
            ("1.782864e9", DateFormat::UnixS),
            ("", DateFormat::UnixS),
            ("-", DateFormat::UnixS),
        ] {
            assert_eq!(at(text, f), None, "{text}");
        }
        let day = |text: &str, f: DateFormat| parse_date(text, f).map(date_text);
        assert_eq!(
            day("1782864000", DateFormat::UnixS).as_deref(),
            Some("2026-07-01")
        );
        assert_eq!(
            day(" -86400 ", DateFormat::UnixS).as_deref(),
            Some("1969-12-31")
        );
        assert_eq!(
            day("1782864000000", DateFormat::UnixMs).as_deref(),
            Some("2026-07-01")
        );
        assert_eq!(day("1782864010", DateFormat::UnixS), None);
        assert_eq!(unix_number(1782864010.0), Some(1782864010));
        assert_eq!(unix_number(-0.0), Some(0));
        assert_eq!(unix_number(1782864010.5), None);
        assert_eq!(unix_number(9007199254740992.0), None);
    }
}
