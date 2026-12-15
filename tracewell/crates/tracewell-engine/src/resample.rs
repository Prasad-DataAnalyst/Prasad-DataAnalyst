//! Time-series resampling (FR-PRC-03, SAD decision D-20), as the TypeScript src/steps/resample.ts:
//! the output becomes one row per period of each series, with the values the step asks for.
//! Periods start at midnight UTC and a week on Monday; empty periods between a series' first and
//! last are listed with no values and marked, or left out, and never filled in. The checks run in
//! the same order with the same messages, and the values are the same: sums are added in row order.
//!
//! Production days (SAD decision D-44): a resample by the day or longer may count its days in a
//! time zone and start each at an hour of the local day, such as the 06:00 production day or the
//! gas day. A day is named by the local date it starts on, and the weeks, months, quarters and years
//! are made of those days. In a zone of the registry, a time outside the years it holds is refused
//! when the step is previewed or applied, and is left out, as a row without a time is, if an edit
//! makes one afterwards.

use crate::canonical::{canonical_cell, canonical_json, canonical_number, stringify};
use crate::checks::type_text;
use crate::error::{EngineError, Result, Text, chain_texts};
use crate::parse::Kind;
use crate::steps::{StageColumn, user_detection_of};
use crate::time::{MS_PER_DAY, civil_from_days, date_text, iso_from_millis};
use crate::tx;
use crate::zones::{TimeZone, find_zone};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};

/// The most rows a resample makes (MAX_RESAMPLE_ROWS).
pub const MAX_RESAMPLE_ROWS: u64 = 1_000_000;

const INTERVALS: [&str; 6] = ["hour", "day", "week", "month", "quarter", "year"];
const METHODS: [&str; 7] = ["sum", "mean", "min", "max", "first", "last", "count"];
const MS_PER_HOUR: i64 = 3_600_000;

fn invalid(
    message: impl Into<crate::error::Text>,
    fix: impl Into<crate::error::Text>,
) -> EngineError {
    EngineError::invalid(message, fix)
}

/// A value as a JavaScript template literal writes it, as the TypeScript messages do.
fn js_text(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => canonical_number(n.as_f64().unwrap_or(0.0)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|x| {
                if x.is_null() {
                    String::new()
                } else {
                    js_text(Some(x))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// A value as JavaScript's JSON.stringify writes it in a message: `undefined` when it is missing.
fn js_json(v: Option<&Value>) -> String {
    v.map_or_else(|| "undefined".into(), stringify)
}

fn find<'a>(cols: &'a [StageColumn], id: Option<&Value>) -> Result<&'a StageColumn> {
    id.and_then(Value::as_str)
        .and_then(|id| cols.iter().find(|c| c.id() == id))
        .ok_or_else(|| {
            EngineError::not_found(
                tx!("There is no column {} at this step.", js_text(id)),
                tx!("Choose a listed column."),
            )
        })
}

fn numeric(t: &str) -> bool {
    t == "number" || t == "integer"
}

fn orderable(t: &str) -> bool {
    numeric(t) || t == "date" || t == "datetime"
}

/// The name of an aggregated column: its source's name and the method.
fn aggregate_name(source: &StageColumn, method: &str) -> String {
    format!("{} ({method})", source.name())
}

fn list<'a>(s: &'a Value, key: &str) -> &'a [Value] {
    s[key].as_array().map_or(&[], Vec::as_slice)
}

/// Checks a resample against the output so far (validateResample).
pub fn validate(s: &Value, cols: &[StageColumn]) -> Result<()> {
    let time = find(cols, s.get("time"))?;
    if time.typ() != "date" && time.typ() != "datetime" {
        return Err(invalid(
            tx!(
                "{} is not a date or date-time column, so it cannot be resampled.",
                time.name()
            ),
            tx!("Choose a date or date-time column."),
        ));
    }
    let Some(interval) = s
        .get("interval")
        .and_then(Value::as_str)
        .filter(|i| INTERVALS.contains(i))
    else {
        return Err(invalid(
            tx!(
                "The interval {} is not hour, day, week, month, quarter or year.",
                js_json(s.get("interval"))
            ),
            tx!("Choose an interval."),
        ));
    };
    if interval == "hour" && time.typ() == "date" {
        return Err(invalid(
            tx!(
                "{} holds dates without a time of day, which cannot be resampled by the hour.",
                time.name()
            ),
            tx!("Choose a day or a longer interval."),
        ));
    }
    let (zone, start) = (s.get("zone"), s.get("dayStart"));
    if zone.is_some() || start.is_some() {
        if interval == "hour" {
            return Err(invalid(
                tx!(
                    "An hourly resample counts its hours in UTC, so it takes no time zone or day start."
                ),
                tx!(
                    "Leave out the time zone and the day start, or choose a day or a longer interval."
                ),
            ));
        }
        if time.typ() == "date" {
            return Err(invalid(
                tx!(
                    "{} holds dates without a time of day, so its days need no time zone or day start.",
                    time.name()
                ),
                tx!("Leave out the time zone and the day start, or choose a date-time column."),
            ));
        }
    }
    if zone.is_some() {
        zone_of(zone)?;
    }
    if let Some(h) = start
        && day_start(h).is_none()
    {
        return Err(invalid(
            tx!(
                "The day start {} is not a whole hour from 0 to 23.",
                js_json(Some(h))
            ),
            tx!("Choose the hour at which each day starts."),
        ));
    }
    let by = match s.get("by").and_then(Value::as_array) {
        Some(items) if items.iter().all(Value::is_string) => items,
        _ => {
            return Err(invalid(
                tx!("The series columns are not a list of column IDs."),
                tx!("Give the columns that tell series apart, or none."),
            ));
        }
    };
    let mut series = HashSet::new();
    for id in by {
        let c = find(cols, Some(id))?;
        if c.id() == time.id() {
            return Err(invalid(
                tx!(
                    "{} is the time column, so it cannot also tell series apart.",
                    c.name()
                ),
                tx!("Choose other series columns."),
            ));
        }
        if !series.insert(c.id()) {
            return Err(invalid(
                tx!("{} is named twice as a series column.", c.name()),
                tx!("Name each series column once."),
            ));
        }
    }
    let Some(aggregations) = s.get("aggregations").and_then(Value::as_array) else {
        return Err(invalid(
            tx!("The aggregations are not a list."),
            tx!("Give each value to aggregate as a column and a method."),
        ));
    };
    if aggregations.is_empty() {
        return Err(invalid(
            tx!("Choose at least one value to aggregate."),
            tx!("Add a column and a method."),
        ));
    }
    let mut chosen = HashSet::new();
    for a in aggregations {
        let method = a.get("method");
        let Some(m) = method
            .and_then(Value::as_str)
            .filter(|m| METHODS.contains(m))
        else {
            return Err(invalid(
                tx!(
                    "The method {} is not sum, mean, min, max, first, last or count.",
                    js_json(method)
                ),
                tx!("Choose a method."),
            ));
        };
        let empty = json!("");
        let c = find(
            cols,
            Some(a.get("column").filter(|c| c.is_string()).unwrap_or(&empty)),
        )?;
        if (m == "sum" || m == "mean") && !numeric(c.typ()) {
            return Err(invalid(
                tx!(
                    "{} is not a number column, so it has no {}.",
                    c.name(),
                    method_word(m)
                ),
                tx!("Choose min, max, first, last or count for it."),
            ));
        }
        if (m == "min" || m == "max") && !orderable(c.typ()) {
            return Err(invalid(
                tx!(
                    "{} holds {} values, which have no {}.",
                    c.name(),
                    type_text(c.typ()),
                    method_word(m)
                ),
                tx!("Choose first, last or count for it."),
            ));
        }
        if m == "sum"
            && c.schema["quantity"]
                .as_str()
                .unwrap_or_default()
                .ends_with("_rate")
        {
            return Err(invalid(
                tx!(
                    "{} is a rate, and a sum of rates over time is not an amount.",
                    c.name()
                ),
                tx!("Choose mean for the average rate, or convert the rate to an amount first."),
            ));
        }
        if !chosen.insert((c.id(), m)) {
            return Err(invalid(
                tx!("{} is chosen twice.", aggregate_name(c, m)),
                tx!("Choose each value once."),
            ));
        }
    }
    let gaps = s.get("gaps");
    if !matches!(gaps.and_then(Value::as_str), Some("mark" | "omit")) {
        return Err(invalid(
            tx!("The gaps {} are not mark or omit.", js_json(gaps)),
            tx!("Mark the empty periods, or leave them out."),
        ));
    }
    let mut names: Vec<String> = Vec::new();
    for id in by {
        names.push(find(cols, Some(id))?.name().to_string());
    }
    names.push("Period".into());
    for a in aggregations {
        let c = find(cols, a.get("column"))?;
        names.push(aggregate_name(c, a["method"].as_str().unwrap_or_default()));
    }
    names.push("Rows".into());
    if s["gaps"] == "mark" {
        names.push("Gap".into());
    }
    if let Some(twice) = names
        .iter()
        .enumerate()
        .find(|(i, n)| names[..*i].contains(n))
        .map(|(_, n)| n)
    {
        return Err(invalid(
            tx!(
                "The resampled output would have two columns named {}.",
                twice
            ),
            tx!("Rename one of the columns before resampling."),
        ));
    }
    Ok(())
}

/// A column the resample makes, derived from one it reads.
struct Made<'a> {
    id: String,
    name: String,
    typ: &'a str,
    kind: Kind,
    role: Value,
    unit: Value,
    /// None when the source has no quantity member, as the TypeScript copies it.
    quantity: Option<Value>,
    from: &'a StageColumn,
}

fn made(m: Made, step: &Value, seq: &Value) -> StageColumn {
    let mut schema = Map::new();
    schema.insert("id".into(), json!(m.id));
    schema.insert("name".into(), json!(m.name));
    schema.insert("sourceHeader".into(), json!([]));
    schema.insert("sourceIndex".into(), m.from.schema["sourceIndex"].clone());
    schema.insert("type".into(), user_detection_of(json!(m.typ), seq));
    schema.insert("role".into(), user_detection_of(m.role, seq));
    schema.insert("unit".into(), user_detection_of(m.unit, seq));
    if let Some(q) = m.quantity {
        schema.insert("quantity".into(), q);
    }
    schema.insert("nullMarkers".into(), user_detection_of(json!([]), seq));
    schema.insert(
        "derivedFrom".into(),
        json!({ "column": m.from.id(), "step": step }),
    );
    StageColumn {
        schema: Value::Object(schema),
        kind: m.kind,
    }
}

/// The output's columns (resampleColumns): the series columns, the period, each aggregation, the
/// rows and the gap mark. A made column's ID is its source's with an `~agg-` suffix, which no unit
/// code has.
pub fn columns(s: &Value, cols: &[StageColumn]) -> Result<Vec<StageColumn>> {
    let (step, seq) = (&s["id"], &s["seq"]);
    let time = find(cols, s.get("time"))?;
    let hourly = s["interval"] == "hour";
    let mut out = Vec::new();
    for id in list(s, "by") {
        out.push(find(cols, Some(id))?.clone());
    }
    let plain = |id: String, name: &str, typ: &'static str, kind: Kind, role: &str| Made {
        id,
        name: name.into(),
        typ,
        kind,
        role: json!(role),
        unit: Value::Null,
        quantity: Some(Value::Null),
        from: time,
    };
    out.push(made(
        plain(
            format!("{}~agg-period", time.id()),
            "Period",
            if hourly { "datetime" } else { "date" },
            if hourly { Kind::DateTime } else { Kind::Date },
            "time",
        ),
        step,
        seq,
    ));
    for a in list(s, "aggregations") {
        let c = find(cols, a.get("column"))?;
        let m = a["method"].as_str().unwrap_or_default();
        let count = m == "count";
        let total = matches!(m, "sum" | "mean" | "count");
        let (typ, kind) = match m {
            "count" => ("integer", Kind::Integer),
            "sum" | "mean" => ("number", Kind::Number),
            _ => (c.typ(), c.kind),
        };
        out.push(made(
            Made {
                id: format!("{}~agg-{m}", c.id()),
                name: aggregate_name(c, m),
                typ,
                kind,
                role: if total {
                    json!("measure")
                } else {
                    c.schema["role"]["value"].clone()
                },
                unit: if count {
                    Value::Null
                } else {
                    c.schema["unit"]["value"].clone()
                },
                quantity: if count {
                    Some(Value::Null)
                } else {
                    c.schema.get("quantity").cloned()
                },
                from: c,
            },
            step,
            seq,
        ));
    }
    out.push(made(
        plain(
            format!("{}~agg-rows", time.id()),
            "Rows",
            "integer",
            Kind::Integer,
            "measure",
        ),
        step,
        seq,
    ));
    if s["gaps"] == "mark" {
        out.push(made(
            plain(
                format!("{}~agg-gap", time.id()),
                "Gap",
                "boolean",
                Kind::Boolean,
                "text",
            ),
            step,
            seq,
        ));
    }
    Ok(out)
}

/// An interval's name, one and many, as a step's description has it, kept for translation.
fn interval_words(interval: &str) -> (Text, Text) {
    match interval {
        "hour" => (tx!("hour"), tx!("hours")),
        "day" => (tx!("day"), tx!("days")),
        "week" => (tx!("week"), tx!("weeks")),
        "month" => (tx!("month"), tx!("months")),
        "quarter" => (tx!("quarter"), tx!("quarters")),
        _ => (tx!("year"), tx!("years")),
    }
}

/// A method's name as a step's description has it, kept for translation.
fn method_word(method: &str) -> Text {
    match method {
        "sum" => tx!("sum"),
        "mean" => tx!("mean"),
        "min" => tx!("min"),
        "max" => tx!("max"),
        "first" => tx!("first"),
        "last" => tx!("last"),
        "count" => tx!("count"),
        // A method the protocol does not know is refused before a step is described; shown as written.
        other => Text::verbatim(other.to_string()),
    }
}

/// A zone a resample names (zoneOf): the name it was given, the registry's zone it leads to, and
/// the zone; refused when there is none by that name.
fn zone_of(given: Option<&Value>) -> Result<(String, String, TimeZone)> {
    given
        .and_then(Value::as_str)
        .and_then(|name| find_zone(name).map(|(id, zone)| (name.to_string(), id, zone)))
        .ok_or_else(|| {
            invalid(
                tx!("There is no time zone {}.", js_text(given)),
                tx!("Choose a listed time zone, or a fixed offset from UTC such as UTC+05:30."),
            )
        })
}

/// A day start: a whole hour from 0 to 23, or None.
fn day_start(v: &Value) -> Option<i64> {
    v.as_f64()
        .filter(|h| h.fract() == 0.0 && (0.0..=23.0).contains(h))
        .map(|h| h as i64)
}

/// How a resample counts its days, as its description states them; None for days from midnight
/// UTC.
fn days_text(s: &Value) -> Option<Text> {
    let (zone, start) = (s.get("zone"), s.get("dayStart"));
    if zone.is_none() && start.is_none() {
        return None;
    }
    let start = format!("{:02}:00", start.and_then(day_start).unwrap_or(0));
    Some(match zone {
        None => tx!("days start at {} UTC", start),
        Some(given) => {
            let name = match zone_of(Some(given)) {
                Ok((name, id, _)) => crate::localtime::zone_name(&name, &id),
                Err(_) => js_text(Some(given)),
            };
            tx!("days start at {} in {}", start, name)
        }
    })
}

/// A resample in plain language (describeResample), written with `tx!`.
pub fn describe(s: &Value, cols: &[StageColumn]) -> Text {
    let plain = describe_periods(s, cols);
    match days_text(s) {
        Some(days) => tx!("{}; {}", plain, days),
        None => plain,
    }
}

fn describe_periods(s: &Value, cols: &[StageColumn]) -> Text {
    let name = |v: &Value| {
        let id = v.as_str().unwrap_or_default();
        cols.iter()
            .find(|c| c.id() == id)
            .map_or_else(|| id.to_string(), |c| c.name().to_string())
    };
    let by: Vec<String> = list(s, "by").iter().map(name).collect();
    let values: Vec<Text> = list(s, "aggregations")
        .iter()
        .map(|a| {
            tx!(
                "{} ({})",
                name(&a["column"]),
                method_word(a["method"].as_str().unwrap_or_default())
            )
        })
        .collect();
    let values = chain_texts(&values, ", ");
    let (one, many) = interval_words(s["interval"].as_str().unwrap_or_default());
    let mark = s["gaps"] == "mark";
    if by.is_empty() {
        return if mark {
            tx!("Resample by {}: {}; empty {} marked", one, values, many)
        } else {
            tx!("Resample by {}: {}; empty {} left out", one, values, many)
        };
    }
    let per = by.join(", ");
    if mark {
        tx!(
            "Resample by {} per {}: {}; empty {} marked",
            one,
            per,
            values,
            many
        )
    } else {
        tx!(
            "Resample by {} per {}: {}; empty {} left out",
            one,
            per,
            values,
            many
        )
    }
}

/// A resample is the last step: no step comes after it (requireNothingAfterResample).
pub fn require_nothing_after(steps: &[Value]) -> Result<()> {
    match steps.iter().find(|x| x["kind"] == "resample") {
        Some(r) => {
            let id = r["id"].as_str().unwrap_or_default();
            Err(EngineError::invalid(
                tx!(
                    "The output is resampled by step {}, which is the last step.",
                    id
                ),
                tx!(
                    "Remove step {} first, then add this step and resample again.",
                    id
                ),
            ))
        }
        None => Ok(()),
    }
}

/// How a resample counts its days: in a zone, or in UTC, each from an hour of the local day.
#[derive(Clone, Copy)]
struct Days {
    zone: Option<TimeZone>,
    /// Milliseconds after local midnight at which each day starts.
    start: i64,
}

/// The period an instant falls in, as a whole number of the interval's units; None when its day
/// is not known, outside the years the registry holds for the zone.
fn period_of(interval: &str, ms: i64, rule: Days) -> Option<i64> {
    if interval == "hour" {
        return Some(ms.div_euclid(MS_PER_HOUR));
    }
    let days = match rule.zone {
        None => (ms - rule.start).div_euclid(MS_PER_DAY),
        Some(zone) => zone.local_day(ms, rule.start)?,
    };
    Some(match interval {
        "day" => days,
        // 1970-01-01 was a Thursday: day -3 is the Monday that starts week 0.
        "week" => (days + 3).div_euclid(7),
        "month" => {
            let (y, m, _) = civil_from_days(days);
            (y - 1970) * 12 + (m - 1)
        }
        "quarter" => {
            let (y, m, _) = civil_from_days(days);
            (y - 1970) * 4 + (m - 1) / 3
        }
        _ => civil_from_days(days).0 - 1970,
    })
}

/// The cell a period starts at: a date-time for an hour, a date for longer periods.
fn period_start(interval: &str, p: i64) -> Value {
    let monthly = |months: i64| json!({ "date": format!("{:04}-{:02}-01", 1970 + months.div_euclid(12), months.rem_euclid(12) + 1) });
    match interval {
        "hour" => json!({ "datetime": iso_from_millis(p * MS_PER_HOUR) }),
        "day" => json!({ "date": date_text(p) }),
        "week" => json!({ "date": date_text(p * 7 - 3) }),
        "month" => monthly(p),
        "quarter" => monthly(p * 3),
        _ => json!({ "date": format!("{:04}-01-01", 1970 + p) }),
    }
}

/// What a period has seen of one aggregation.
#[derive(Clone)]
struct Tally {
    n: u64,
    sum: f64,
    best: Value,
    best_at: i64,
}

/// Numbers by value, dates and date-times by their text, which sorts as time does.
fn ordered(a: &Value, b: &Value) -> Ordering {
    if let (Some(x), Some(y)) = (a.as_f64(), b.as_f64()) {
        return x.partial_cmp(&y).unwrap_or(Ordering::Equal);
    }
    let text = |v: &Value| {
        v.get("date")
            .or_else(|| v.get("datetime"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    text(a).cmp(&text(b))
}

fn tally(t: &mut Tally, method: &str, v: &Value, at: i64) {
    match method {
        "sum" | "mean" => {
            if let Some(x) = v.as_f64() {
                t.n += 1;
                t.sum += x;
            }
        }
        "count" => {
            if !v.is_null() {
                t.n += 1;
            }
        }
        "min" | "max" => {
            if v.is_null() {
                return;
            }
            let wanted = if method == "min" {
                Ordering::Less
            } else {
                Ordering::Greater
            };
            if t.n == 0 || ordered(v, &t.best) == wanted {
                t.best = v.clone();
            }
            t.n += 1;
        }
        "first" => {
            // Rows come in row order, so an earlier row wins a tie in time.
            if v.is_null() {
                return;
            }
            if t.n == 0 || at < t.best_at {
                t.best = v.clone();
                t.best_at = at;
            }
            t.n += 1;
        }
        _ => {
            if v.is_null() {
                return;
            }
            if t.n == 0 || at >= t.best_at {
                t.best = v.clone();
                t.best_at = at;
            }
            t.n += 1;
        }
    }
}

fn result(t: Option<&Tally>, method: &str) -> Value {
    if method == "count" {
        return json!(t.map_or(0, |t| t.n));
    }
    match t {
        Some(t) if t.n > 0 => match method {
            "sum" => json!(t.sum),
            "mean" => json!(t.sum / t.n as f64),
            _ => t.best.clone(),
        },
        _ => Value::Null,
    }
}

struct Period {
    rows: u64,
    tallies: Vec<Tally>,
}

struct Series {
    key: Vec<Value>,
    periods: BTreeMap<i64, Period>,
}

/// The resampled rows of the output before a resample (resampleRows), fed its rows in row order:
/// each series in the order its first row comes, its periods in time order, empty ones between
/// its first and last marked or left out. Rows with no time are left out.
pub struct Resampler {
    interval: String,
    methods: Vec<String>,
    mark: bool,
    series: Vec<Series>,
    index: HashMap<String, usize>,
    days: Days,
    /// The time column's name and the zone's, for the refusal of times outside the registry.
    time: String,
    zone: String,
    /// The rows whose day the zone cannot place, and the first of them: its row and its time.
    outside: u64,
    first_outside: Option<(i64, i64)>,
}

impl Resampler {
    /// A resampler for the step `s`, whose time column is named `time`.
    pub fn new(s: &Value, time: &str) -> Result<Resampler> {
        let zone = match s.get("zone") {
            Some(given) => Some(zone_of(Some(given))?),
            None => None,
        };
        let start = s.get("dayStart").and_then(day_start).unwrap_or(0) * MS_PER_HOUR;
        Ok(Resampler {
            interval: s["interval"].as_str().unwrap_or_default().to_string(),
            methods: list(s, "aggregations")
                .iter()
                .map(|a| a["method"].as_str().unwrap_or_default().to_string())
                .collect(),
            mark: s["gaps"] == "mark",
            series: Vec::new(),
            index: HashMap::new(),
            days: Days {
                zone: zone.as_ref().map(|(_, _, z)| *z),
                start,
            },
            time: time.to_string(),
            zone: zone.map_or_else(String::new, |(name, id, _)| {
                crate::localtime::zone_name(&name, &id)
            }),
            outside: 0,
            first_outside: None,
        })
    }

    /// One row: its time in milliseconds since the epoch, its row, its series key and the values
    /// it aggregates, in the step's order.
    pub fn push(&mut self, at: Option<i64>, row: i64, key: Vec<Value>, values: &[Value]) {
        let Some(at) = at else {
            return;
        };
        let Some(p) = period_of(&self.interval, at, self.days) else {
            self.outside += 1;
            self.first_outside.get_or_insert((row, at));
            return;
        };
        let k = canonical_json(&Value::Array(
            key.iter()
                .map(|v| Value::String(canonical_cell(v)))
                .collect(),
        ));
        let i = match self.index.get(&k) {
            Some(&i) => i,
            None => {
                self.series.push(Series {
                    key,
                    periods: BTreeMap::new(),
                });
                self.index.insert(k, self.series.len() - 1);
                self.series.len() - 1
            }
        };
        let fresh = Tally {
            n: 0,
            sum: 0.0,
            best: Value::Null,
            best_at: 0,
        };
        let count = self.methods.len();
        let period = self.series[i].periods.entry(p).or_insert_with(|| Period {
            rows: 0,
            tallies: vec![fresh; count],
        });
        period.rows += 1;
        for ((t, m), v) in period.tallies.iter_mut().zip(&self.methods).zip(values) {
            tally(t, m, v, at);
        }
    }

    /// Refuses a resample whose days are counted in a zone of the registry when a time is outside
    /// the years the registry holds for that zone (requireResampleTimes).
    pub fn require_times(&self) -> Result<()> {
        let Some((row, at)) = self.first_outside else {
            return Ok(());
        };
        let (first, last) = crate::localtime::registry_years();
        Err(invalid(
            tx!(
                "{} holds times outside the years the time-zone registry holds for {}, {} to {} in UTC: {} in all, the first {} on row {}.",
                self.time,
                self.zone,
                first,
                last,
                self.outside.to_string(),
                format!("{} UTC", iso_from_millis(at)[..19].replace('T', " ")),
                (row + 1).to_string()
            ),
            tx!(
                "Choose a fixed offset such as UTC+01:00, which holds for any year, or exclude those rows."
            ),
        ))
    }

    /// The rows the resample makes, counting each marked empty period.
    pub fn total(&self) -> u64 {
        self.series
            .iter()
            .map(
                |one| match (one.periods.keys().next(), one.periods.keys().last()) {
                    (Some(lo), Some(hi)) if self.mark => (hi - lo + 1) as u64,
                    _ => one.periods.len() as u64,
                },
            )
            .sum()
    }

    /// Refuses a resample that would make more rows than it can.
    pub fn require_size(&self) -> Result<u64> {
        let total = self.total();
        if total > MAX_RESAMPLE_ROWS {
            return Err(invalid(
                tx!(
                    "The resample would make {} rows, more than the {} it can make.",
                    total,
                    MAX_RESAMPLE_ROWS
                ),
                tx!("Choose a longer interval, or filter out times far from the others."),
            ));
        }
        Ok(total)
    }

    /// The rows, each the series key, the period, the aggregated values, the rows and the gap.
    pub fn rows(self) -> Result<Vec<Vec<Value>>> {
        self.require_size()?;
        let mut rows = Vec::new();
        for one in &self.series {
            let (Some(&from), Some(&to)) = (one.periods.keys().next(), one.periods.keys().last())
            else {
                continue;
            };
            let each: Vec<i64> = if self.mark {
                (from..=to).collect()
            } else {
                one.periods.keys().copied().collect()
            };
            for p in each {
                let period = one.periods.get(&p);
                let mut row = one.key.clone();
                row.push(period_start(&self.interval, p));
                for (i, m) in self.methods.iter().enumerate() {
                    row.push(result(period.map(|x| &x.tallies[i]), m));
                }
                row.push(json!(period.map_or(0, |x| x.rows)));
                if self.mark {
                    row.push(json!(period.is_none()));
                }
                rows.push(row);
            }
        }
        Ok(rows)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Days from midnight UTC.
    const UTC: Days = Days {
        zone: None,
        start: 0,
    };

    /// The period of an instant, which is always known in UTC.
    fn utc_period(interval: &str, ms: i64) -> i64 {
        period_of(interval, ms, UTC).expect("a period in UTC")
    }

    #[test]
    fn periods_start_in_utc_and_weeks_on_monday() {
        // 2025-12-03 was a Wednesday; its week starts on Monday 2025-12-01.
        let wednesday = crate::time::days_from_civil(2025, 12, 3) * MS_PER_DAY + 5 * MS_PER_HOUR;
        let week = utc_period("week", wednesday);
        assert_eq!(period_start("week", week), json!({ "date": "2025-12-01" }));
        let quarter = utc_period("quarter", wednesday);
        assert_eq!(
            period_start("quarter", quarter),
            json!({ "date": "2025-10-01" })
        );
        let hour = utc_period("hour", wednesday);
        assert_eq!(
            period_start("hour", hour),
            json!({ "datetime": "2025-12-03T05:00:00.000Z" })
        );
        // Before the epoch too.
        let old = crate::time::days_from_civil(1969, 12, 31) * MS_PER_DAY;
        assert_eq!(
            period_start("month", utc_period("month", old)),
            json!({ "date": "1969-12-01" })
        );
        assert_eq!(
            period_start("week", utc_period("week", old)),
            json!({ "date": "1969-12-29" })
        );
    }

    #[test]
    fn empty_periods_are_marked_or_left_out_and_never_filled() {
        let step = |gaps: &str| {
            json!({ "interval": "day", "by": [], "gaps": gaps, "aggregations": [
                { "column": "c1", "method": "sum" },
                { "column": "c1", "method": "count" },
                { "column": "c1", "method": "last" },
            ] })
        };
        let feed = |r: &mut Resampler| {
            r.push(Some(0), 0, vec![], &[json!(1.5), json!(1.5), json!(1.5)]);
            r.push(Some(10), 1, vec![], &[json!(2.0), json!(2.0), json!(2.0)]);
            r.push(
                Some(2 * MS_PER_DAY),
                2,
                vec![],
                &[Value::Null, Value::Null, Value::Null],
            );
            r.push(None, 3, vec![], &[json!(9.0), json!(9.0), json!(9.0)]);
        };
        let mut marked = Resampler::new(&step("mark"), "Time").expect("a resampler");
        feed(&mut marked);
        assert_eq!(marked.total(), 3);
        assert_eq!(
            marked.rows().expect("rows"),
            vec![
                vec![
                    json!({ "date": "1970-01-01" }),
                    json!(3.5),
                    json!(2),
                    json!(2.0),
                    json!(2),
                    json!(false)
                ],
                vec![
                    json!({ "date": "1970-01-02" }),
                    Value::Null,
                    json!(0),
                    Value::Null,
                    json!(0),
                    json!(true)
                ],
                vec![
                    json!({ "date": "1970-01-03" }),
                    Value::Null,
                    json!(0),
                    Value::Null,
                    json!(1),
                    json!(false)
                ],
            ]
        );
        let mut omitted = Resampler::new(&step("omit"), "Time").expect("a resampler");
        feed(&mut omitted);
        assert_eq!(omitted.total(), 2);
    }

    #[test]
    fn production_days_start_at_an_hour_of_the_local_day_and_make_the_longer_periods() {
        let zone = |name: &str| find_zone(name).expect("a zone").1;
        let london = Days {
            zone: Some(zone("Europe/London")),
            start: 6 * MS_PER_HOUR,
        };
        let at = |iso: &str| crate::time::millis_from_iso(iso).expect("an instant");
        let day =
            |ms: i64, rule: Days| period_start("day", period_of("day", ms, rule).expect("a day"));
        // 06:00 is 05:00Z in summer; the day from 24 October 2026, when the clocks went back, ends
        // at 06:00Z the next morning.
        assert_eq!(
            day(at("2026-10-24T04:59:59.999Z"), london),
            json!({ "date": "2026-10-23" })
        );
        assert_eq!(
            day(at("2026-10-24T05:00:00.000Z"), london),
            json!({ "date": "2026-10-24" })
        );
        assert_eq!(
            day(at("2026-10-25T05:59:59.999Z"), london),
            json!({ "date": "2026-10-24" })
        );
        assert_eq!(
            day(at("2026-10-25T06:00:00.000Z"), london),
            json!({ "date": "2026-10-25" })
        );
        // A month of production days: 05:30 on 1 November is still the day of 31 October.
        let early = at("2026-11-01T05:30:00.000Z");
        let month =
            |rule: Days| period_start("month", period_of("month", early, rule).expect("a month"));
        assert_eq!(month(london), json!({ "date": "2026-10-01" }));
        assert_eq!(month(UTC), json!({ "date": "2026-11-01" }));
        // A day start in UTC, and a fixed offset, for any year.
        let six = Days {
            zone: None,
            start: 6 * MS_PER_HOUR,
        };
        assert_eq!(
            day(at("1900-01-01T05:59:59.999Z"), six),
            json!({ "date": "1899-12-31" })
        );
        let minus = Days {
            zone: Some(zone("UTC-03:30")),
            start: 6 * MS_PER_HOUR,
        };
        assert_eq!(
            day(at("1900-01-01T09:30:00.000Z"), minus),
            json!({ "date": "1900-01-01" })
        );
        // Troll's clocks went back two hours at 01:00Z, from 03:00 to 01:00: a day from 02:00 began
        // at 00:00Z, so 01:30 on the second pass is in it.
        let troll = Days {
            zone: Some(zone("Antarctica/Troll")),
            start: 2 * MS_PER_HOUR,
        };
        assert_eq!(
            day(at("2026-10-25T01:30:00.000Z"), troll),
            json!({ "date": "2026-10-25" })
        );
        // Outside the registry's years, a zone's day is not known; an hour is always in UTC.
        assert_eq!(
            period_of("day", at("1969-12-31T23:00:00.000Z"), london),
            None
        );
        assert_eq!(
            period_of("hour", at("1969-12-31T23:00:00.000Z"), london),
            Some(-1)
        );
    }

    #[test]
    fn times_outside_the_registry_are_left_out_and_refused_when_asked() {
        let step = json!({ "interval": "day", "zone": "Europe/Jersey", "dayStart": 6, "by": [], "gaps": "mark",
            "aggregations": [{ "column": "c1", "method": "sum" }] });
        let mut r = Resampler::new(&step, "Time").expect("a resampler");
        let at = |iso: &str| crate::time::millis_from_iso(iso).expect("an instant");
        r.push(
            Some(at("2026-10-24T05:00:00.000Z")),
            0,
            vec![],
            &[json!(1.0)],
        );
        r.push(
            Some(at("1969-12-31T23:00:00.000Z")),
            4,
            vec![],
            &[json!(2.0)],
        );
        r.push(
            Some(at("1969-12-31T22:00:00.000Z")),
            7,
            vec![],
            &[json!(4.0)],
        );
        let e = r.require_times().expect_err("a refusal");
        assert_eq!(
            e.message,
            "Time holds times outside the years the time-zone registry holds for Europe/Jersey (Europe/London), 1970 to 2037 in UTC: 2 in all, the first 1969-12-31 23:00:00 UTC on row 5."
        );
        assert_eq!(
            r.rows().expect("rows"),
            vec![vec![
                json!({ "date": "2026-10-24" }),
                json!(1.0),
                json!(1),
                json!(false)
            ]]
        );
        let unknown = json!({ "interval": "day", "zone": "Europe/Londres", "by": [], "gaps": "mark", "aggregations": [] });
        assert_eq!(
            Resampler::new(&unknown, "Time").err().map(|e| e.message),
            Some("There is no time zone Europe/Londres.".to_string())
        );
    }
}
