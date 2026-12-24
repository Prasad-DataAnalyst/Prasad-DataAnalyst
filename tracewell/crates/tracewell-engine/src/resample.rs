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
//!
//! Time-weighted values (SAD decision D-45): the time-weighted mean, the total over time of a rate
//! and the hours with a value weigh each reading of a series by the time it holds for, split where
//! periods meet. The arithmetic is the TypeScript's, step for step, so the values are the same.

use crate::canonical::{canonical_cell, canonical_json, canonical_number, stringify};
use crate::checks::type_text;
use crate::error::{EngineError, Result, Text, chain_texts};
use crate::parse::Kind;
use crate::steps::{StageColumn, user_detection_of};
use crate::time::{MS_PER_DAY, civil_from_days, date_text, days_from_civil, iso_from_millis};
use crate::tx;
use crate::zones::{TimeZone, find_zone};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};

/// The most rows a resample makes (MAX_RESAMPLE_ROWS).
pub const MAX_RESAMPLE_ROWS: u64 = 1_000_000;

const INTERVALS: [&str; 6] = ["hour", "day", "week", "month", "quarter", "year"];
const METHODS: [&str; 10] = [
    "sum",
    "mean",
    "min",
    "max",
    "first",
    "last",
    "count",
    "time_mean",
    "time_total",
    "time_covered",
];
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
pub(crate) fn js_json(v: Option<&Value>) -> String {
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

/// True for a method that weighs each value by the time it holds for (timeWeighted, D-45).
pub fn time_weighted(method: &str) -> bool {
    matches!(method, "time_mean" | "time_total" | "time_covered")
}

/// The name of an aggregated column: its source's name and the method, a time-weighted one's in
/// words.
fn aggregate_name(source: &StageColumn, method: &str) -> String {
    let words = match method {
        "time_mean" => "time-weighted mean",
        "time_total" => "total over time",
        "time_covered" => "hours with a value",
        other => other,
    };
    format!("{} ({words})", source.name())
}

/// The unit of a rate's total over time: its amount's, such as bbl for bbl/d (totalUnit).
fn total_unit(c: &StageColumn) -> Option<&'static crate::units::Unit> {
    c.schema["unit"]["value"]
        .as_str()
        .and_then(crate::units::rate_parts)
        .map(|(amount, _)| amount)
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
                    "The method {} is not sum, mean, min, max, first, last, count, time_mean, time_total or time_covered.",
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
        if (m == "sum" || m == "mean" || time_weighted(m)) && !numeric(c.typ()) {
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
        let rate = c.schema["quantity"]
            .as_str()
            .unwrap_or_default()
            .ends_with("_rate");
        if m == "sum" && rate {
            return Err(invalid(
                tx!(
                    "{} is a rate, and a sum of rates over time is not an amount.",
                    c.name()
                ),
                tx!("Choose the total over time for the amount, or mean for the average rate."),
            ));
        }
        if m == "time_total" && total_unit(c).is_none() {
            if !rate {
                return Err(invalid(
                    tx!("{} is not a rate, so it has no total over time.", c.name()),
                    tx!(
                        "Choose the time-weighted mean for it, or a column of a rate such as bbl/d."
                    ),
                ));
            }
            return Err(invalid(
                tx!(
                    "{} has no unit of the registry, so its total over time would have none.",
                    c.name()
                ),
                tx!("Set the unit of {} first.", c.name()),
            ));
        }
        if !chosen.insert((c.id(), m)) {
            return Err(invalid(
                tx!("{} is chosen twice.", aggregate_name(c, m)),
                tx!("Choose each value once."),
            ));
        }
    }
    let between = s.get("interpolation");
    if let Some(b) = between
        && !matches!(b.as_str(), Some("step" | "linear"))
    {
        return Err(invalid(
            tx!(
                "The interpolation {} is not step or linear.",
                js_json(Some(b))
            ),
            tx!("Choose step or linear."),
        ));
    }
    let weighted = aggregations
        .iter()
        .any(|a| a["method"].as_str().is_some_and(time_weighted));
    if !weighted {
        if between.is_some() {
            return Err(invalid(
                tx!(
                    "The interpolation says how values go between readings, which only a time-weighted value uses."
                ),
                tx!(
                    "Leave out the interpolation, or choose a time-weighted mean, a total over time or the hours with a value."
                ),
            ));
        }
    } else if time.typ() == "date" {
        if between.is_some() {
            return Err(invalid(
                tx!(
                    "{} holds dates, and each date's value holds for its whole day, so the resample takes no interpolation.",
                    time.name()
                ),
                tx!("Leave out the interpolation."),
            ));
        }
    } else if between.is_none() {
        return Err(invalid(
            tx!(
                "A time-weighted value needs to know how values go between readings of {}.",
                time.name()
            ),
            tx!(
                "Choose step, which holds each value until the next reading, or linear, a straight line from each reading to the next."
            ),
        ));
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
        let (unit, quantity) = (
            c.schema["unit"]["value"].clone(),
            c.schema.get("quantity").cloned(),
        );
        let measure = json!("measure");
        let (typ, kind, role, unit, quantity) = match m {
            "count" => (
                "integer",
                Kind::Integer,
                measure,
                Value::Null,
                Some(Value::Null),
            ),
            "sum" | "mean" | "time_mean" => ("number", Kind::Number, measure, unit, quantity),
            "time_total" => {
                let amount = total_unit(c);
                (
                    "number",
                    Kind::Number,
                    measure,
                    amount.map_or(Value::Null, |u| json!(u.code)),
                    Some(amount.map_or(Value::Null, |u| json!(u.quantity))),
                )
            }
            "time_covered" => (
                "number",
                Kind::Number,
                measure,
                json!("h"),
                Some(json!("time")),
            ),
            _ => (
                c.typ(),
                c.kind,
                c.schema["role"]["value"].clone(),
                unit,
                quantity,
            ),
        };
        out.push(made(
            Made {
                id: format!("{}~agg-{m}", c.id()),
                name: aggregate_name(c, m),
                typ,
                kind,
                role,
                unit,
                quantity,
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
        "time_mean" => tx!("time-weighted mean"),
        "time_total" => tx!("total over time"),
        "time_covered" => tx!("hours with a value"),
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

/// How a resample's time-weighted values go between readings, as its description states it
/// (betweenText).
fn between_text(s: &Value, cols: &[StageColumn]) -> Option<Text> {
    if !list(s, "aggregations")
        .iter()
        .any(|a| a["method"].as_str().is_some_and(time_weighted))
    {
        return None;
    }
    match s.get("interpolation").and_then(Value::as_str) {
        Some("step") => Some(tx!("values held from each reading to the next")),
        Some("linear") => Some(tx!(
            "values in a straight line from each reading to the next"
        )),
        _ => cols
            .iter()
            .find(|c| Some(c.id()) == s["time"].as_str())
            .is_some_and(|c| c.typ() == "date")
            .then(|| tx!("each date's value held for its day")),
    }
}

/// A resample in plain language (describeResample), written with `tx!`.
pub fn describe(s: &Value, cols: &[StageColumn]) -> Text {
    let plain = describe_periods(s, cols);
    let with_days = match days_text(s) {
        Some(days) => tx!("{}; {}", plain, days),
        None => plain,
    };
    match between_text(s, cols) {
        Some(between) => tx!("{}; {}", with_days, between),
        None => with_days,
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

/// The first instant of period `p` (periodBegin, SAD decision D-45): where the period before it
/// ends, as period_of counts the periods; i64::MAX when it starts after the last instant the
/// zone's registry holds.
fn period_begin(interval: &str, p: i64, rule: Days) -> i64 {
    if interval == "hour" {
        return p * MS_PER_HOUR;
    }
    let first_of_month =
        |months: i64| days_from_civil(1970 + months.div_euclid(12), months.rem_euclid(12) + 1, 1);
    let day = match interval {
        "day" => p,
        "week" => p * 7 - 3,
        "month" => first_of_month(p),
        "quarter" => first_of_month(p * 3),
        _ => days_from_civil(1970 + p, 1, 1),
    };
    match rule.zone {
        None => day * MS_PER_DAY + rule.start,
        Some(zone) => zone.day_start(day, rule.start).unwrap_or(i64::MAX),
    }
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

/// The periods a resample makes, as its Period column names them.
pub struct Periods {
    interval: String,
    days: Days,
}

impl Periods {
    pub fn of_step(s: &Value) -> Result<Periods> {
        let zone = match s.get("zone") {
            Some(given) => Some(zone_of(Some(given))?.2),
            None => None,
        };
        Ok(Periods {
            interval: s["interval"].as_str().unwrap_or_default().to_string(),
            days: Days {
                zone,
                start: s.get("dayStart").and_then(day_start).unwrap_or(0) * MS_PER_HOUR,
            },
        })
    }

    /// The length in milliseconds of the period a cell of the Period column names (periodLengths):
    /// a day of a zone is 23 or 25 hours long when its clocks change (SAD decision D-51). None for
    /// a cell that is no date or date-time, and past the last year the zone's registry holds.
    pub fn length(&self, period: &Value) -> Option<i64> {
        // The Period column names a period by its first day, counted here from midnight UTC.
        let utc = Days {
            zone: None,
            start: 0,
        };
        let p = period_of(&self.interval, crate::reconcile::time_ms(period)?, utc)?;
        let from = period_begin(&self.interval, p, self.days);
        let to = period_begin(&self.interval, p + 1, self.days);
        (from != i64::MAX && to != i64::MAX).then(|| to - from)
    }

    /// The cell the Period column holds for a time of the output before the resample (periodCells);
    /// None for a row the resample leaves out: one with no time, or whose day the zone's registry
    /// does not hold.
    pub fn cell(&self, time: &Value) -> Option<Value> {
        let p = period_of(&self.interval, crate::reconcile::time_ms(time)?, self.days)?;
        Some(period_start(&self.interval, p))
    }
}

/// An interval's name, as in 'resampled by week', kept for translation (intervalWord).
pub fn interval_word(interval: &str) -> Text {
    interval_words(interval).0
}

/// The date `days` days after a date written YYYY-MM-DD, or before it for a negative number
/// (addDays); None outside the years 0000 to 9999, which a date can name.
pub fn add_days(date: &str, days: i64) -> Option<String> {
    let part = |r: std::ops::Range<usize>| date.get(r)?.parse::<i64>().ok();
    let day = days_from_civil(part(0..4)?, part(5..7)?, part(8..10)?) + days;
    (0..=9999)
        .contains(&civil_from_days(day).0)
        .then(|| date_text(day))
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
        // Weighed by the time each reading holds for, once a series' readings are all in (weigh).
        "time_mean" | "time_total" | "time_covered" => {}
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

/// What a period has seen of one time-weighted aggregation: value × milliseconds, and milliseconds.
#[derive(Clone, Copy, Default)]
struct Weight {
    area: f64,
    span: i64,
}

/// A row of a series as the time-weighted aggregations read it: its time and its values, in the
/// step's order (null for the other aggregations).
struct Reading {
    at: i64,
    values: Vec<Value>,
}

/// A time-weighted value (weighed): the mean, the total of a rate over its time unit, or the
/// hours with a value.
fn weighed(w: Option<&Weight>, method: &str, per_ms: f64) -> Value {
    let span = w.map_or(0, |w| w.span);
    if method == "time_covered" {
        return json!(span as f64 / MS_PER_HOUR as f64);
    }
    let Some(w) = w.filter(|_| span != 0) else {
        return Value::Null;
    };
    let v = if method == "time_mean" {
        w.area / span as f64
    } else {
        w.area / per_ms
    };
    if v.is_finite() { json!(v) } else { Value::Null }
}

struct Period {
    rows: u64,
    tallies: Vec<Tally>,
}

struct Series {
    key: Vec<Value>,
    periods: BTreeMap<i64, Period>,
    readings: Vec<Reading>,
    weights: BTreeMap<i64, Vec<Weight>>,
}

/// The resampled rows of the output before a resample (resampleRows), fed its rows in row order:
/// each series in the order its first row comes, its periods in time order, empty ones between
/// its first and last marked or left out. Rows with no time are left out.
pub struct Resampler {
    interval: String,
    methods: Vec<String>,
    /// Which aggregations are time-weighted, whether any is, and how values go between readings.
    timed: Vec<bool>,
    weighing: bool,
    linear: bool,
    /// Whether the time column holds dates, each of whose values holds for its day.
    dates: bool,
    /// The milliseconds in each total's unit of time, such as a day's for bbl/d.
    per_ms: Vec<f64>,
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
    /// A resampler for the step `s`, whose time column is named `time` and holds dates or
    /// date-times, and whose values to aggregate have the units `units`, in the step's order.
    pub fn new(s: &Value, time: &str, dates: bool, units: &[Option<&str>]) -> Result<Resampler> {
        let zone = match s.get("zone") {
            Some(given) => Some(zone_of(Some(given))?),
            None => None,
        };
        let start = s.get("dayStart").and_then(day_start).unwrap_or(0) * MS_PER_HOUR;
        let methods: Vec<String> = list(s, "aggregations")
            .iter()
            .map(|a| a["method"].as_str().unwrap_or_default().to_string())
            .collect();
        let timed: Vec<bool> = methods.iter().map(|m| time_weighted(m)).collect();
        let per_ms = methods
            .iter()
            .enumerate()
            .map(|(i, m)| {
                units
                    .get(i)
                    .copied()
                    .flatten()
                    .filter(|_| m == "time_total")
                    .and_then(crate::units::rate_parts)
                    .map_or(1.0, |(_, ms)| ms)
            })
            .collect();
        Ok(Resampler {
            interval: s["interval"].as_str().unwrap_or_default().to_string(),
            weighing: timed.contains(&true),
            timed,
            linear: s["interpolation"] == "linear",
            dates,
            per_ms,
            methods,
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
                    readings: Vec::new(),
                    weights: BTreeMap::new(),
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
        if self.weighing {
            let values = self
                .timed
                .iter()
                .zip(values)
                .map(|(&timed, v)| if timed { v.clone() } else { Value::Null })
                .collect();
            self.series[i].readings.push(Reading { at, values });
        }
    }

    /// Weighs a series' readings by the time each holds for, split where its periods meet
    /// (weigh, SAD decision D-45). The readings go in time order, readings at one time in row
    /// order. With empty periods left out, the time between two readings is weighed only in the
    /// listed periods it touches: the first and the last.
    fn weigh(&self, one: &mut Series) {
        let mut readings = std::mem::take(&mut one.readings);
        // A stable sort: readings at one time keep their row order.
        readings.sort_by_key(|r| r.at);
        for (i, r) in readings.iter().enumerate() {
            let next = readings.get(i + 1);
            // A date-time's reading holds to the next reading; a date's for its day, or to a
            // reading the same day.
            let end = if self.dates {
                let day_end = r.at + MS_PER_DAY;
                next.map_or(day_end, |n| n.at.min(day_end))
            } else {
                match next {
                    Some(n) => n.at,
                    None => continue,
                }
            };
            let mut u = r.at;
            while u < end {
                let Some(p) = period_of(&self.interval, u, self.days) else {
                    break;
                };
                if !(self.mark || one.periods.contains_key(&p)) {
                    // Empty periods are left out: on to the period the reading's time ends in,
                    // if it is listed.
                    let from = match period_of(&self.interval, end - 1, self.days) {
                        Some(q) if q != p => period_begin(&self.interval, q, self.days),
                        _ => u,
                    };
                    // A later period begins after this instant; were it not so, stopping beats
                    // looping on.
                    if from <= u {
                        break;
                    }
                    u = from;
                    continue;
                }
                let w = period_begin(&self.interval, p + 1, self.days).min(end);
                if w <= u {
                    break;
                }
                for (k, &timed) in self.timed.iter().enumerate() {
                    if !timed {
                        continue;
                    }
                    let Some(v0) = r.values[k].as_f64() else {
                        continue;
                    };
                    let area = if self.linear {
                        let Some((n, v1)) = next.and_then(|n| Some((n, n.values[k].as_f64()?)))
                        else {
                            continue;
                        };
                        // The straight line from this reading to the next, at the ends of the
                        // share (a trapezoid).
                        let (t0, t1) = (r.at, n.at);
                        let line = |x: i64| {
                            if x == t0 {
                                v0
                            } else if x == t1 {
                                v1
                            } else {
                                v0 + (v1 - v0) * ((x - t0) as f64 / (t1 - t0) as f64)
                            }
                        };
                        ((line(u) + line(w)) / 2.0) * (w - u) as f64
                    } else {
                        v0 * (w - u) as f64
                    };
                    let weights = one
                        .weights
                        .entry(p)
                        .or_insert_with(|| vec![Weight::default(); self.timed.len()]);
                    weights[k].area += area;
                    weights[k].span += w - u;
                }
                u = w;
            }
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
    pub fn rows(mut self) -> Result<Vec<Vec<Value>>> {
        self.require_size()?;
        let mut series = std::mem::take(&mut self.series);
        if self.weighing {
            for one in &mut series {
                self.weigh(one);
            }
        }
        let mut rows = Vec::new();
        for one in &series {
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
                let weights = one.weights.get(&p);
                let mut row = one.key.clone();
                row.push(period_start(&self.interval, p));
                for (i, m) in self.methods.iter().enumerate() {
                    row.push(if self.timed[i] {
                        weighed(weights.map(|w| &w[i]), m, self.per_ms[i])
                    } else {
                        result(period.map(|x| &x.tallies[i]), m)
                    });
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
    fn periods_have_their_own_length_also_when_the_clocks_change() {
        let hours = |step: Value, period: Value| {
            let periods = Periods::of_step(&step).expect("the periods of a step");
            periods.length(&period).map(|ms| ms / MS_PER_HOUR)
        };
        let day = |date: &str| json!({ "date": date });
        // The clocks of Great Britain went forward at 01:00 UTC on 29 March 2026 and back on 25 October.
        for (date, expected) in [
            ("2026-03-27", 24),
            ("2026-03-28", 23),
            ("2026-03-29", 24),
            ("2026-10-24", 25),
        ] {
            let gas_day = json!({ "interval": "day", "zone": "Europe/London", "dayStart": 6 });
            assert_eq!(hours(gas_day, day(date)), Some(expected), "{date}");
        }
        let plain = |interval: &str| json!({ "interval": interval });
        assert_eq!(hours(plain("day"), day("2026-03-28")), Some(24));
        assert_eq!(
            hours(
                plain("hour"),
                json!({ "datetime": "2026-03-28T05:00:00.000Z" })
            ),
            Some(1)
        );
        let week = json!({ "interval": "week", "zone": "Europe/London" });
        assert_eq!(hours(week, day("2026-03-23")), Some(167));
        assert_eq!(hours(plain("month"), day("2026-02-01")), Some(28 * 24));
        assert_eq!(hours(plain("quarter"), day("2026-01-01")), Some(90 * 24));
        assert_eq!(hours(plain("year"), day("2024-01-01")), Some(366 * 24));
        assert_eq!(hours(plain("day"), Value::Null), None);
    }

    #[test]
    fn a_date_moves_by_a_day_within_the_years_a_date_can_name() {
        assert_eq!(add_days("2026-02-28", 1).as_deref(), Some("2026-03-01"));
        assert_eq!(add_days("2026-01-01", -1).as_deref(), Some("2025-12-31"));
        assert_eq!(add_days("2024-02-28", 1).as_deref(), Some("2024-02-29"));
        assert_eq!(add_days("9999-12-31", 1), None);
        assert_eq!(add_days("0000-01-01", -1), None);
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
        let mut marked = Resampler::new(&step("mark"), "Time", false, &[]).expect("a resampler");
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
        let mut omitted = Resampler::new(&step("omit"), "Time", false, &[]).expect("a resampler");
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
    fn time_weighted_values_hold_each_reading_to_the_next_split_where_periods_meet() {
        // As time-weighted.test.ts: W-1's rate, held or in a straight line, by the day.
        let at = |iso: &str| crate::time::millis_from_iso(iso).expect("an instant");
        let step = |interpolation: &str, gaps: &str| {
            json!({ "interval": "day", "by": [], "gaps": gaps, "interpolation": interpolation,
                "aggregations": [
                    { "column": "c1", "method": "time_mean" },
                    { "column": "c1", "method": "time_total" },
                    { "column": "c1", "method": "time_covered" },
                    { "column": "c1", "method": "count" },
                ] })
        };
        let readings = [
            ("2026-03-01T00:00:00.000Z", json!(1200)),
            ("2026-03-01T06:00:00.000Z", json!(1000)),
            ("2026-03-01T18:00:00.000Z", Value::Null),
            ("2026-03-02T00:00:00.000Z", json!(1100)),
            ("2026-03-02T12:00:00.000Z", json!(1300)),
            ("2026-03-04T12:00:00.000Z", json!(900)),
        ];
        let run = |interpolation: &str, gaps: &str| {
            let mut r = Resampler::new(
                &step(interpolation, gaps),
                "Time",
                false,
                &[Some("bbl/d"); 4],
            )
            .expect("a resampler");
            // In another row order: the readings are weighed in time order.
            for (row, (t, v)) in readings.iter().enumerate().rev() {
                r.push(
                    Some(at(t)),
                    row as i64,
                    vec![],
                    &[v.clone(), v.clone(), v.clone(), v.clone()],
                );
            }
            r.rows()
                .expect("rows")
                .into_iter()
                .map(|row| row[1..5].to_vec())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            run("step", "mark"),
            vec![
                vec![json!(3200.0 / 3.0), json!(800.0), json!(18.0), json!(2)],
                vec![json!(1200.0), json!(1200.0), json!(24.0), json!(2)],
                vec![json!(1300.0), json!(1300.0), json!(24.0), json!(0)],
                vec![json!(1300.0), json!(650.0), json!(12.0), json!(1)],
            ]
        );
        assert_eq!(
            run("linear", "mark"),
            vec![
                vec![json!(1100.0), json!(275.0), json!(6.0), json!(2)],
                vec![json!(1225.0), json!(1225.0), json!(24.0), json!(2)],
                vec![json!(1100.0), json!(1100.0), json!(24.0), json!(0)],
                vec![json!(950.0), json!(475.0), json!(12.0), json!(1)],
            ]
        );
        // With empty days left out, the days listed have the same values.
        assert_eq!(
            run("step", "omit"),
            vec![
                vec![json!(3200.0 / 3.0), json!(800.0), json!(18.0), json!(2)],
                vec![json!(1200.0), json!(1200.0), json!(24.0), json!(2)],
                vec![json!(1300.0), json!(650.0), json!(12.0), json!(1)],
            ]
        );
    }

    #[test]
    fn periods_begin_where_period_of_turns_to_them() {
        let zone = |name: &str| find_zone(name).expect("a zone").1;
        let rules = [
            UTC,
            Days {
                zone: None,
                start: 6 * MS_PER_HOUR,
            },
            Days {
                zone: Some(zone("Europe/London")),
                start: 6 * MS_PER_HOUR,
            },
            Days {
                zone: Some(zone("America/Chicago")),
                start: 9 * MS_PER_HOUR,
            },
            Days {
                zone: Some(zone("UTC+05:30")),
                start: 0,
            },
        ];
        let from = crate::time::millis_from_iso("2025-12-20T00:00:00.000Z").expect("an instant");
        let until = crate::time::millis_from_iso("2036-01-01T00:00:00.000Z").expect("an instant");
        for rule in rules {
            for interval in INTERVALS {
                let mut t = from;
                for _ in 0..40 {
                    if t >= until {
                        break;
                    }
                    let p = period_of(interval, t, rule).expect("a period");
                    let next = period_begin(interval, p + 1, rule);
                    assert!(next > t, "{interval} {t}");
                    assert_eq!(
                        period_of(interval, next - 1, rule),
                        Some(p),
                        "{interval} {next}"
                    );
                    assert_eq!(
                        period_of(interval, next, rule),
                        Some(p + 1),
                        "{interval} {next}"
                    );
                    assert_eq!(period_begin(interval, p, rule) <= t, true, "{interval} {t}");
                    t = next + 7 * MS_PER_HOUR;
                }
            }
        }
    }

    #[test]
    fn times_outside_the_registry_are_left_out_and_refused_when_asked() {
        let step = json!({ "interval": "day", "zone": "Europe/Jersey", "dayStart": 6, "by": [], "gaps": "mark",
            "aggregations": [{ "column": "c1", "method": "sum" }] });
        let mut r = Resampler::new(&step, "Time", false, &[]).expect("a resampler");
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
            Resampler::new(&unknown, "Time", false, &[])
                .err()
                .map(|e| e.message),
            Some("There is no time zone Europe/Londres.".to_string())
        );
    }
}
