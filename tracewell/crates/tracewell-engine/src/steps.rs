//! Steps (SAD section 7.7), as the TypeScript src/steps and src/units/convert.ts: a unit
//! conversion adds a derived column to the working view, and a coordinate transformation replaces
//! the coordinate columns or the geometry column with transformed ones and changes the view's CRS;
//! the checks read the working view. Filters and column selections shape the output view, which
//! exports write, in step order. Conversions go through SI with the registry's factors and are
//! refused, with the reason and a fix, where the result would depend on something the data does
//! not say. Filters become SQL with the TypeScript semantics: every comparison with null is false,
//! even under `not`.

use crate::canonical::canonical_number;
use crate::checks::type_text;
use crate::error::{EngineError, Result, Text, chain_texts};
use crate::geodesy::{Transformer, crs_definition};
use crate::import::{quote_ident, quote_text};
use crate::parse::Kind;
use crate::tx;
use crate::units::{Unit, all_units, get_unit, quantity_text, registry_version, same_family};
use serde_json::{Value, json};
use std::collections::HashSet;

/// A column at a stage: its schema as the protocol carries it, and how its values are stored.
#[derive(Clone, Debug)]
pub struct StageColumn {
    pub schema: Value,
    pub kind: Kind,
}

impl StageColumn {
    pub fn id(&self) -> &str {
        self.schema["id"].as_str().unwrap_or_default()
    }

    pub(crate) fn name(&self) -> &str {
        self.schema["name"].as_str().unwrap_or_default()
    }

    pub(crate) fn typ(&self) -> &str {
        self.schema["type"]["value"].as_str().unwrap_or_default()
    }

    /// The column it is computed from, when a conversion derived it.
    pub fn derived_from(&self) -> Option<&str> {
        self.schema["derivedFrom"]["column"].as_str()
    }
}

// ---------------------------------------------------------------------------------------------
// Conversions (convert.ts)

/// How one unit converts to another (ConversionMethod).
#[derive(Clone, Debug, PartialEq)]
pub struct Method {
    pub from: String,
    pub to: String,
    pub from_factor: f64,
    pub from_offset: f64,
    pub to_factor: f64,
    pub to_offset: f64,
    pub formula: String,
    pub source: String,
}

/// A number as a DOUBLE of SQL.
pub(crate) fn double(x: f64) -> String {
    format!("CAST('{x:?}' AS DOUBLE)")
}

impl Method {
    pub fn to_json(&self) -> Value {
        json!({
            "from": self.from,
            "to": self.to,
            "fromFactor": self.from_factor,
            "fromOffset": self.from_offset,
            "toFactor": self.to_factor,
            "toOffset": self.to_offset,
            "formula": self.formula,
            "source": self.source,
            "registryVersion": registry_version(),
        })
    }

    fn identity(&self) -> bool {
        self.from_factor == self.to_factor && self.from_offset == self.to_offset
    }

    /// applyConversion on a number, operation for operation.
    pub fn apply(&self, x: f64) -> f64 {
        if self.identity() {
            return x;
        }
        (x * self.from_factor + self.from_offset - self.to_offset) / self.to_factor
    }

    /// applyConversion over a DOUBLE expression, operation for operation:
    /// y = ((x * fromFactor + fromOffset) - toOffset) / toFactor, or x for identical units.
    pub fn sql(&self, x: &str) -> String {
        if self.identity() {
            return x.to_string();
        }
        format!(
            "((({x} * {}) + {}) - {}) / {}",
            double(self.from_factor),
            double(self.from_offset),
            double(self.to_offset),
            double(self.to_factor)
        )
    }
}

// A conversion's refusals are one template each, whole sentences for each case, as convert.ts
// writes them (UI-09, SAD decision D-29); a quantity's name and a unit's reference conditions are
// parts, translated in their turn.

/// A convention's reference conditions; the temperatures and pressures read as written.
fn convention_text(c: &str) -> Text {
    match c {
        "gauge" => tx!("gauge, relative to the local atmospheric pressure"),
        "std-60F-14.696psia" => tx!("{} and {}", "60 °F", "14.696 psia"),
        "std-15C-101.325kPa" => tx!("{} and {}", "15 °C", "101.325 kPa"),
        "std-0C-101.325kPa" => tx!("{} and {}", "0 °C", "101.325 kPa"),
        "std-20C-101.325kPa" => tx!("{} and {}", "20 °C", "101.325 kPa"),
        _ => tx!("unstated conditions"),
    }
}

/// The other units `u` converts to, as a list for a fix text; empty when there are none.
fn alternatives(u: &Unit) -> String {
    all_units()
        .filter(|v| {
            same_family(&u.quantity, &v.quantity)
                && v.convention == u.convention
                && v.code != u.code
        })
        .map(|v| v.code.clone())
        .collect::<Vec<_>>()
        .join(", ")
}

fn unknown_unit(code: &str) -> EngineError {
    EngineError::new(
        "UNIT_UNKNOWN",
        tx!(
            "\"{}\" is not a unit code in the Tracewell unit registry {}.",
            code,
            registry_version()
        ),
        tx!(
            "Choose a unit from the registry's list, or first set the column's unit to a unit from that list."
        ),
    )
}

fn is_pair(a: &Unit, b: &Unit, x: &str, y: &str) -> bool {
    (a.quantity == x && b.quantity == y) || (a.quantity == y && b.quantity == x)
}

fn conditions_of(u: &Unit) -> Text {
    u.convention
        .as_deref()
        .map_or_else(|| tx!("no stated reference conditions"), convention_text)
}

fn refusal_for(from: &Unit, to: &Unit) -> Option<EngineError> {
    if is_pair(from, to, "pressure_abs", "pressure_gauge") {
        let others = alternatives(from);
        let (message, fix) = if from.quantity == "pressure_gauge" {
            (
                tx!(
                    "{} is a gauge pressure and {} is an absolute pressure. Converting between them needs the local atmospheric pressure, which Tracewell does not assume.",
                    from.code,
                    to.code
                ),
                if others.is_empty() {
                    tx!(
                        "No other unit that is also gauge is in the registry, so keep {}. If the values are really absolute readings, change the column's unit to {} instead of converting.",
                        from.code,
                        to.code
                    )
                } else {
                    tx!(
                        "Choose a unit that is also gauge: {}. If the values are really absolute readings, change the column's unit to {} instead of converting.",
                        others,
                        to.code
                    )
                },
            )
        } else {
            (
                tx!(
                    "{} is an absolute pressure and {} is a gauge pressure. Converting between them needs the local atmospheric pressure, which Tracewell does not assume.",
                    from.code,
                    to.code
                ),
                if others.is_empty() {
                    tx!(
                        "No other unit that is also absolute is in the registry, so keep {}. If the values are really gauge readings, change the column's unit to {} instead of converting.",
                        from.code,
                        to.code
                    )
                } else {
                    tx!(
                        "Choose a unit that is also absolute: {}. If the values are really gauge readings, change the column's unit to {} instead of converting.",
                        others,
                        to.code
                    )
                },
            )
        };
        return Some(EngineError::new("UNIT_GAUGE_ABSOLUTE", message, fix));
    }
    if is_pair(from, to, "volume", "std_volume")
        || is_pair(from, to, "volume_rate", "std_volume_rate")
    {
        let from_actual = from.convention.is_none();
        let (actual, standard) = if from_actual { (from, to) } else { (to, from) };
        let others = alternatives(from);
        let fix = match (from_actual, others.is_empty()) {
            (true, true) => tx!(
                "No other unit of the same kind is in the registry, so keep {}. If the values are already at standard conditions, change the column's unit to {} instead of converting.",
                from.code,
                to.code
            ),
            (true, false) => tx!(
                "Choose a unit of the same kind: {}. If the values are already at standard conditions, change the column's unit to {} instead of converting.",
                others,
                to.code
            ),
            (false, true) => tx!(
                "No other unit of the same kind is in the registry, so keep {}. If the values are really at the measured conditions, change the column's unit to {} instead of converting.",
                from.code,
                to.code
            ),
            (false, false) => tx!(
                "Choose a unit of the same kind: {}. If the values are really at the measured conditions, change the column's unit to {} instead of converting.",
                others,
                to.code
            ),
        };
        return Some(EngineError::new(
            "UNIT_CONVENTION",
            tx!(
                "{} measures volume at the conditions where it was measured and {} measures volume at {}. Converting needs the measured pressure and temperature, which Tracewell does not assume.",
                actual.code,
                standard.code,
                conditions_of(standard)
            ),
            fix,
        ));
    }
    // Two calorific values by volume, or two densities, one of which states no reference conditions
    // of its volume (unstatedConditions).
    if is_pair(from, to, "calorific_volume", "calorific_std_volume")
        || is_pair(from, to, "density", "std_density")
    {
        let others = alternatives(from);
        let from_unstated = from.convention.is_none();
        let (unstated, stated) = if from_unstated {
            (from, to)
        } else {
            (to, from)
        };
        let conditions = conditions_of(stated);
        let fix = match (from_unstated, others.is_empty()) {
            (true, true) => tx!(
                "If the values are at {}, change the column's unit to {} instead of converting.",
                conditions,
                to.code
            ),
            (true, false) => tx!(
                "If the values are at {}, change the column's unit to {} instead of converting. Otherwise choose a unit that states none either: {}.",
                conditions,
                to.code,
                others
            ),
            (false, true) => tx!(
                "No other unit at {} is in the registry, so keep {}.",
                conditions,
                from.code
            ),
            (false, false) => tx!("Choose a unit at {}: {}.", conditions, others),
        };
        return Some(EngineError::new(
            "UNIT_CONVENTION",
            tx!(
                "{} does not state the reference conditions of its volume and {} is at {}, so one cannot be converted to the other.",
                unstated.code,
                stated.code,
                conditions
            ),
            fix,
        ));
    }
    if !same_family(&from.quantity, &to.quantity) {
        let kinds: HashSet<&str> = [from.quantity.as_str(), to.quantity.as_str()].into();
        let (a, b) = (quantity_text(&from.quantity), quantity_text(&to.quantity));
        // Why two quantities that look alike still differ, when something needs saying: a pressure
        // difference only against a pressure, since next to a length or a temperature the note
        // would explain nothing.
        let message = if kinds.contains("temperature") && kinds.contains("temperature_diff") {
            tx!(
                "{} measures {} and {} measures {}, so one cannot be converted to the other. A temperature difference has no zero offset: 10 °C warmer is 10 K warmer, but 10 °C is 283.15 K.",
                from.code,
                a,
                to.code,
                b
            )
        } else if kinds.contains("pressure_diff")
            && (kinds.contains("pressure_abs") || kinds.contains("pressure_gauge"))
        {
            tx!(
                "{} measures {} and {} measures {}, so one cannot be converted to the other. A pressure difference is not measured from vacuum or from the atmosphere, so it is not a pressure.",
                from.code,
                a,
                to.code,
                b
            )
        } else {
            tx!(
                "{} measures {} and {} measures {}, so one cannot be converted to the other.",
                from.code,
                a,
                to.code,
                b
            )
        };
        let others = alternatives(from);
        let fix = if others.is_empty() {
            tx!(
                "No other unit of {} is in the registry, so keep {}.",
                a,
                from.code
            )
        } else {
            tx!("Choose a unit of {}: {}.", a, others)
        };
        return Some(EngineError::new("UNIT_DIMENSION", message, fix));
    }
    if from.convention != to.convention {
        let conditions = conditions_of(from);
        let others = alternatives(from);
        let fix = if others.is_empty() {
            tx!(
                "No other unit at {} is in the registry, so keep {}. Conversions between reference conditions are not supported in this version.",
                conditions,
                from.code
            )
        } else {
            tx!(
                "Choose a unit at {}: {}. Conversions between reference conditions are not supported in this version.",
                conditions,
                others
            )
        };
        return Some(EngineError::new(
            "UNIT_CONVENTION",
            tx!(
                "{} is a {} at {} and {} is at {}. Changing the reference conditions needs a correction for the fluid, which Tracewell does not apply silently.",
                from.code,
                quantity_text(&from.quantity),
                conditions,
                to.code,
                conditions_of(to)
            ),
            fix,
        ));
    }
    None
}

/// `expr + value`, written `expr - |value|` for a negative value; expr itself when value is 0.
fn plus(expr: &str, value: f64) -> String {
    if value == 0.0 {
        expr.to_string()
    } else if value > 0.0 {
        format!("{expr} + {}", canonical_number(value))
    } else {
        format!("{expr} - {}", canonical_number(-value))
    }
}

fn formula_text(ff: f64, fo: f64, tf: f64, to: f64) -> String {
    if ff == tf && fo == to {
        return "y = x".into();
    }
    let scaled = if ff == 1.0 {
        "x".to_string()
    } else {
        format!("x * {}", canonical_number(ff))
    };
    let shifted = plus(&plus(&scaled, fo), -to);
    if tf == 1.0 {
        return format!("y = {shifted}");
    }
    let dividend = if shifted == scaled {
        shifted
    } else {
        format!("({shifted})")
    };
    format!("y = {dividend} / {}", canonical_number(tf))
}

/// The method that converts `from` to `to` (conversionMethod), or the refusal with its reason.
pub fn conversion_method(from: &str, to: &str) -> Result<Method> {
    let a = get_unit(from).ok_or_else(|| unknown_unit(from))?;
    let b = get_unit(to).ok_or_else(|| unknown_unit(to))?;
    if let Some(refusal) = refusal_for(a, b) {
        return Err(refusal);
    }
    Ok(Method {
        from: a.code.clone(),
        to: b.code.clone(),
        from_factor: a.factor,
        from_offset: a.offset,
        to_factor: b.factor,
        to_offset: b.offset,
        formula: formula_text(a.factor, a.offset, b.factor, b.offset),
        source: if a.source == b.source {
            a.source.clone()
        } else {
            format!("{}: {} | {}: {}", a.code, a.source, b.code, b.source)
        },
    })
}

// ---------------------------------------------------------------------------------------------
// Predicates (predicate.ts), as SQL

fn invalid(
    message: impl Into<crate::error::Text>,
    fix: impl Into<crate::error::Text>,
) -> EngineError {
    EngineError::invalid(message, fix)
}

fn column_of<'a>(cols: &'a [StageColumn], id: &str) -> Result<&'a StageColumn> {
    cols.iter().find(|c| c.id() == id).ok_or_else(|| {
        invalid(
            tx!(
                "The filter refers to column {}, which is not in the data at this step.",
                id
            ),
            tx!("Choose a listed column."),
        )
    })
}

fn sole_string<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    let o = v.as_object()?;
    (o.len() == 1).then(|| o.get(key)?.as_str()).flatten()
}

fn comparable(typ: &str, v: &Value) -> bool {
    match typ {
        "integer" | "number" => v.is_number(),
        "string" => v.is_string(),
        "boolean" => v.is_boolean(),
        "date" => sole_string(v, "date").is_some(),
        "datetime" => sole_string(v, "datetime").is_some(),
        _ => false,
    }
}

fn check_value(c: &StageColumn, v: &Value) -> Result<()> {
    if comparable(c.typ(), v) {
        return Ok(());
    }
    Err(invalid(
        tx!(
            "The value {} cannot be compared with {}, which holds {} values.",
            serde_json::to_string(v).unwrap_or_default(),
            c.name(),
            type_text(c.typ())
        ),
        tx!("Enter a {} value.", type_text(c.typ())),
    ))
}

/// The value of a column as the TypeScript filter compares it: dates and date-times as their
/// canonical text, everything else as stored.
fn key_expr(c: &StageColumn) -> String {
    let q = quote_ident(c.id());
    match c.typ() {
        "date" => format!("CAST(DATE '1970-01-01' + {q} AS VARCHAR)"),
        "datetime" => format!("strftime(make_timestamp({q} * 1000), '%Y-%m-%dT%H:%M:%S.%gZ')"),
        _ => q,
    }
}

fn literal(c: &StageColumn, v: &Value) -> String {
    match c.typ() {
        "integer" | "number" => double(v.as_f64().unwrap_or(f64::NAN)),
        "boolean" => if v.as_bool() == Some(true) {
            "TRUE"
        } else {
            "FALSE"
        }
        .into(),
        "date" => quote_text(sole_string(v, "date").unwrap_or_default()),
        "datetime" => quote_text(sole_string(v, "datetime").unwrap_or_default()),
        _ => quote_text(v.as_str().unwrap_or_default()),
    }
}

/// The predicate as a SQL condition that is never null (compilePredicate), checked against the
/// columns of the step it belongs to.
pub fn predicate_sql(p: &Value, cols: &[StageColumn]) -> Result<String> {
    let all_of = |parts: &[Value], join: &str, empty: &str| -> Result<String> {
        if parts.is_empty() {
            return Ok(empty.into());
        }
        let sql: Vec<String> = parts
            .iter()
            .map(|x| predicate_sql(x, cols))
            .collect::<Result<_>>()?;
        Ok(format!("({})", sql.join(join)))
    };
    if let Some(parts) = p.get("all").and_then(Value::as_array) {
        return all_of(parts, " AND ", "TRUE");
    }
    if let Some(parts) = p.get("any").and_then(Value::as_array) {
        return all_of(parts, " OR ", "FALSE");
    }
    if let Some(inner) = p.get("not") {
        return Ok(format!("(NOT {})", predicate_sql(inner, cols)?));
    }
    if let Some(bbox) = p.get("bbox") {
        let b: Vec<f64> = bbox
            .as_array()
            .map(|a| a.iter().map(|x| x.as_f64().unwrap_or(f64::NAN)).collect())
            .unwrap_or_default();
        let at = |i: usize| b.get(i).copied().unwrap_or(f64::NAN);
        if let Some(g) = p.get("geometry") {
            let g = column_of(cols, g.as_str().unwrap_or_default())?;
            if g.typ() != "geometry" {
                return Err(invalid(
                    tx!("{} does not hold geometries.", g.name()),
                    tx!("Choose the geometry column."),
                ));
            }
            // A value with the shape of a geometry that shares a point with the box (geofn.rs).
            return Ok(format!(
                "coalesce(tw_geo_meets({}, {}, {}, {}, {}), false)",
                quote_ident(g.id()),
                double(at(0)),
                double(at(1)),
                double(at(2)),
                double(at(3))
            ));
        }
        let lat = column_of(cols, p["lat"].as_str().unwrap_or_default())?;
        let lon = column_of(cols, p["lon"].as_str().unwrap_or_default())?;
        for c in [lat, lon] {
            if c.typ() != "number" && c.typ() != "integer" {
                return Err(invalid(
                    tx!(
                        "{} does not hold numbers, so it cannot be used as a coordinate.",
                        c.name()
                    ),
                    tx!("Choose the latitude and longitude columns."),
                ));
            }
        }
        let (y, x) = (quote_ident(lat.id()), quote_ident(lon.id()));
        let (w, s, e, n) = (at(0), at(1), at(2), at(3));
        let lon_test = if w <= e {
            format!("{x} >= {} AND {x} <= {}", double(w), double(e))
        } else {
            format!(
                "(({x} >= {} AND {x} <= 180) OR ({x} >= -180 AND {x} <= {}))",
                double(w),
                double(e)
            )
        };
        return Ok(format!(
            "coalesce((isfinite({x}) AND isfinite({y}) AND {y} >= {} AND {y} <= {} AND {lon_test}), false)",
            double(s),
            double(n)
        ));
    }
    let c = column_of(cols, p["column"].as_str().unwrap_or_default())?;
    let k = key_expr(c);
    let q = quote_ident(c.id());
    let op = p["op"].as_str().unwrap_or_default();
    Ok(match op {
        "is_null" => format!("({q} IS NULL)"),
        "not_null" => format!("({q} IS NOT NULL)"),
        "eq" | "ne" | "lt" | "le" | "gt" | "ge" => {
            check_value(c, &p["value"])?;
            if c.typ() == "boolean" && op != "eq" && op != "ne" {
                return Err(invalid(
                    tx!(
                        "{} holds true/false values, which can only be tested for equal or not equal.",
                        c.name()
                    ),
                    tx!("Use = or ≠."),
                ));
            }
            let sql_op = match op {
                "eq" => "=",
                "ne" => "<>",
                "lt" => "<",
                "le" => "<=",
                "gt" => ">",
                _ => ">=",
            };
            format!(
                "coalesce(({k} {sql_op} {}), false)",
                literal(c, &p["value"])
            )
        }
        "between" => {
            check_value(c, &p["low"])?;
            check_value(c, &p["high"])?;
            format!(
                "coalesce(({k} >= {} AND {k} <= {}), false)",
                literal(c, &p["low"]),
                literal(c, &p["high"])
            )
        }
        "in" => {
            let values = p["values"].as_array().cloned().unwrap_or_default();
            for v in &values {
                check_value(c, v)?;
            }
            if values.is_empty() {
                "FALSE".into()
            } else {
                let list: Vec<String> = values.iter().map(|v| literal(c, v)).collect();
                format!("coalesce(({k} IN ({})), false)", list.join(", "))
            }
        }
        "contains" => {
            if c.typ() != "string" {
                return Err(invalid(
                    tx!(
                        "\"Contains\" works on text columns; {} holds {} values.",
                        c.name(),
                        type_text(c.typ())
                    ),
                    tx!("Use a comparison instead."),
                ));
            }
            let text = p["text"].as_str().unwrap_or_default();
            if p["caseSensitive"] == true {
                format!("coalesce(contains({q}, {}), false)", quote_text(text))
            } else {
                format!(
                    "coalesce(contains(lower({q}), {}), false)",
                    quote_text(&text.to_lowercase())
                )
            }
        }
        other => {
            return Err(invalid(
                tx!("The filter operator {} does not exist.", other),
                tx!("Choose one of the listed comparisons."),
            ));
        }
    })
}

/// The plain-language form of a predicate, for step descriptions (describePredicate), written with
/// `tx!` so the interface can translate it.
pub fn describe_predicate(p: &Value, cols: &[StageColumn]) -> Text {
    let name = |id: &str| -> String {
        cols.iter()
            .find(|c| c.id() == id)
            .map_or(id.to_string(), |c| c.name().to_string())
    };
    let value = |v: &Value| -> String {
        match v {
            Value::Object(o) => o
                .get("date")
                .or_else(|| o.get("datetime"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            Value::String(s) => format!("\"{s}\""),
            Value::Number(_) => canonical_number(v.as_f64().unwrap_or(0.0)),
            other => other.to_string(),
        }
    };
    if let Some(parts) = p.get("all").and_then(Value::as_array) {
        let parts: Vec<Text> = parts.iter().map(|x| describe_predicate(x, cols)).collect();
        return chain_texts(&parts, " and ");
    }
    if let Some(parts) = p.get("any").and_then(Value::as_array) {
        let parts: Vec<Text> = parts.iter().map(|x| describe_predicate(x, cols)).collect();
        return tx!("({})", chain_texts(&parts, " or "));
    }
    if let Some(inner) = p.get("not") {
        return tx!("not ({})", describe_predicate(inner, cols));
    }
    if let Some(b) = p.get("bbox") {
        let parts: Vec<String> = b
            .as_array()
            .into_iter()
            .flatten()
            .map(|x| canonical_number(x.as_f64().unwrap_or(0.0)))
            .collect();
        return tx!("location is within [{}]", parts.join(", "));
    }
    let col = name(p["column"].as_str().unwrap_or_default());
    match p["op"].as_str().unwrap_or_default() {
        "is_null" => tx!("{} is empty", col),
        "not_null" => tx!("{} is not empty", col),
        "between" => tx!(
            "{} is between {} and {}",
            col,
            value(&p["low"]),
            value(&p["high"])
        ),
        "in" => tx!(
            "{} is one of {}",
            col,
            p["values"]
                .as_array()
                .into_iter()
                .flatten()
                .map(value)
                .collect::<Vec<_>>()
                .join(", ")
        ),
        "contains" => {
            let text = p["text"].as_str().unwrap_or_default();
            if p["caseSensitive"] == true {
                tx!("{} contains \"{}\" (case-sensitive)", col, text)
            } else {
                tx!("{} contains \"{}\"", col, text)
            }
        }
        // Each comparison is a template of its own, as describePredicate writes them.
        op => {
            let v = value(&p["value"]);
            match op {
                "eq" => tx!("{} = {}", col, v),
                "ne" => tx!("{} ≠ {}", col, v),
                "lt" => tx!("{} < {}", col, v),
                "le" => tx!("{} ≤ {}", col, v),
                "gt" => tx!("{} > {}", col, v),
                _ => tx!("{} ≥ {}", col, v),
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Views (views.ts)

/// The ID of the column a conversion derives: `<column>~<unit>` with every character other than
/// a letter, digit or underscore as `_` (one per UTF-16 unit, as the JavaScript pattern replaces).
pub fn derived_id(column: &str, to_unit: &str) -> String {
    let mut out = format!("{column}~");
    for ch in to_unit.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch);
        } else {
            for _ in 0..ch.len_utf16() {
                out.push('_');
            }
        }
    }
    out
}

pub fn find_column<'a>(cols: &'a [StageColumn], id: &str) -> Result<&'a StageColumn> {
    cols.iter().find(|c| c.id() == id).ok_or_else(|| {
        EngineError::not_found(
            tx!("There is no column {} at this step.", id),
            tx!("Choose a listed column."),
        )
    })
}

/// The method a conversion step uses on the columns it sees (conversionFor).
pub fn conversion_for(step: &Value, cols: &[StageColumn]) -> Result<Method> {
    let c = find_column(cols, step["columnId"].as_str().unwrap_or_default())?;
    if c.typ() != "number" && c.typ() != "integer" {
        return Err(EngineError::invalid(
            tx!(
                "{} holds {} values; only number columns can be converted.",
                c.name(),
                type_text(c.typ())
            ),
            tx!("Choose a numeric column, or change the column type first."),
        ));
    }
    let Some(from) = c.schema["unit"]["value"].as_str() else {
        return Err(EngineError::new(
            "UNIT_UNKNOWN",
            tx!("{} has no unit, so it cannot be converted.", c.name()),
            tx!("Set the column unit first."),
        ));
    };
    conversion_method(from, step["toUnit"].as_str().unwrap_or_default())
}

// ---------------------------------------------------------------------------------------------
// Coordinate transformations (views.ts crsPlanFor)

/// What a coordinate transformation reads: the geometry column, or the x and y columns.
pub struct CrsPlan {
    pub transformer: Transformer,
    pub geometry: Option<StageColumn>,
    /// Longitude or easting, and latitude or northing.
    pub pair: Option<(StageColumn, StageColumn)>,
}

fn unknown_crs(code: &str) -> EngineError {
    EngineError::invalid(
        tx!(
            "{} is not a coordinate reference system this edition can transform.",
            code
        ),
        tx!("Choose a listed coordinate reference system."),
    )
}

/// The plan of a transformation step against the columns and places it sees (crsPlanFor).
pub fn crs_plan(step: &Value, cols: &[StageColumn], places: &Places) -> Result<CrsPlan> {
    let to = step["toCrs"].as_str().unwrap_or_default();
    let from = match places.code() {
        Some(code) if code != "unknown" => code,
        _ => {
            return Err(EngineError::invalid(
                tx!(
                    "The coordinate reference system of the data is not known, so its coordinates cannot be transformed."
                ),
                tx!("Set the coordinate reference system of the dataset first."),
            ));
        }
    };
    if from == to {
        return Err(EngineError::invalid(
            tx!("The coordinates are already in {}.", from),
            tx!("Choose another coordinate reference system."),
        ));
    }
    if crs_definition(from).is_none() {
        return Err(unknown_crs(from));
    }
    let transformer = Transformer::new(from, to).ok_or_else(|| unknown_crs(to))?;
    match coordinate_source(cols, places, transformer.from.geographic) {
        Some(Coordinates::Geometry(g)) => Ok(CrsPlan {
            transformer,
            geometry: Some(g),
            pair: None,
        }),
        Some(Coordinates::Pair(x, y)) => Ok(CrsPlan {
            transformer,
            geometry: None,
            pair: Some((x, y)),
        }),
        None => {
            let pair = pair_name(transformer.from.geographic);
            Err(EngineError::invalid(
                tx!(
                    "The data has no geometry column and no numeric {} columns to transform from {}.",
                    pair,
                    from
                ),
                tx!("Set the {} roles on the coordinate columns first.", pair),
            ))
        }
    }
}

/// Where a view's coordinates are (coordinateSource).
pub enum Coordinates {
    Geometry(StageColumn),
    /// Longitude or easting, and latitude or northing.
    Pair(StageColumn, StageColumn),
}

/// The geometry column, or else the numeric longitude and latitude columns (easting and northing
/// when the CRS is projected); None when there is neither (coordinateSource).
pub fn coordinate_source(
    cols: &[StageColumn],
    places: &Places,
    geographic: bool,
) -> Option<Coordinates> {
    let geometry = places
        .geometry_column
        .as_deref()
        .and_then(|g| cols.iter().find(|c| c.id() == g))
        .filter(|c| c.typ() == "geometry");
    if let Some(g) = geometry {
        return Some(Coordinates::Geometry(g.clone()));
    }
    let with_role = |role: &str| {
        cols.iter()
            .find(|c| c.schema["role"]["value"] == role && matches!(c.typ(), "number" | "integer"))
            .cloned()
    };
    let x = with_role(if geographic { "longitude" } else { "easting" })?;
    let y = with_role(if geographic { "latitude" } else { "northing" })?;
    Some(Coordinates::Pair(x, y))
}

/// The coordinate pair a CRS of that kind is read from, as a message names it (pairName).
pub fn pair_name(geographic: bool) -> &'static str {
    if geographic {
        "latitude and longitude"
    } else {
        "easting and northing"
    }
}

/// The transformed columns of a transformation (crsDerived), each to replace its source column,
/// with the columns it reads and the SQL that computes it.
fn crs_columns(step: &Value, plan: &CrsPlan) -> Vec<(StageColumn, Derived)> {
    let t = &plan.transformer;
    let to = step["toCrs"].as_str().unwrap_or_default();
    let systems = format!("{}, {}", quote_text(&t.from.code), quote_text(&t.to.code));
    let derived = |c: &StageColumn, reads: Vec<String>, sql: String| Derived {
        id: derived_id(c.id(), to),
        source: c.id().to_string(),
        reads,
        sql,
        below: Below::Nothing,
    };
    let from_step = |c: &StageColumn| json!({ "column": c.id(), "step": step["id"] });
    if let Some(g) = &plan.geometry {
        let mut schema = g.schema.clone();
        schema["id"] = json!(derived_id(g.id(), to));
        schema["derivedFrom"] = from_step(g);
        let sql = format!("tw_crs_geometry({}, {systems})", quote_ident(g.id()));
        let d = derived(g, vec![g.id().to_string()], sql);
        return vec![(
            StageColumn {
                schema,
                kind: Kind::Geometry,
            },
            d,
        )];
    }
    let Some((x, y)) = &plan.pair else {
        return Vec::new();
    };
    let geographic = t.to.geographic;
    let same_kind = t.from.geographic == geographic;
    let by = format!("Set by step {}.", step["id"].as_str().unwrap_or_default());
    let reads = vec![x.id().to_string(), y.id().to_string()];
    [(x, 0), (y, 1)]
        .into_iter()
        .map(|(c, axis)| {
            let mut schema = c.schema.clone();
            schema["id"] = json!(derived_id(c.id(), to));
            let (name, role) = match (geographic, axis) {
                (true, 0) => ("Longitude", "longitude"),
                (true, _) => ("Latitude", "latitude"),
                (false, 0) => ("Easting", "easting"),
                (false, _) => ("Northing", "northing"),
            };
            if !same_kind {
                schema["name"] = json!(name);
            }
            schema["type"]["value"] = json!("number");
            if !same_kind {
                schema["role"]["value"] = json!(role);
                schema["role"]["source"] = json!("user");
                schema["role"]["evidence"] = json!(by);
                schema["unit"]["value"] = if geographic { Value::Null } else { json!("m") };
                schema["unit"]["source"] = json!("user");
                schema["unit"]["evidence"] = json!(by);
                schema["quantity"] = if geographic {
                    Value::Null
                } else {
                    json!("length")
                };
            }
            schema["derivedFrom"] = from_step(c);
            let sql = format!(
                "tw_crs_transform(CAST({} AS DOUBLE), CAST({} AS DOUBLE), {systems}, CAST({axis} AS INTEGER))",
                quote_ident(x.id()),
                quote_ident(y.id())
            );
            let d = derived(c, reads.clone(), sql);
            (
                StageColumn {
                    schema,
                    kind: Kind::Number,
                },
                d,
            )
        })
        .collect()
}

/// What the audit log records of a transformation (crsTransformationOf): the systems, the EPSG
/// operations, the accuracy and the registry they come from.
pub fn crs_transformation(step: &Value, stages: &Stages) -> Result<Value> {
    let t = crs_plan(step, &stages.working, &stages.places)?.transformer;
    Ok(json!({
        "from": t.from.code,
        "to": t.to.code,
        "operations": t.operations(),
        "accuracy": t.accuracy(),
        "registryVersion": crate::geodesy::registry_version(),
        "source": crate::geodesy::registry_source(),
    }))
}

/// A column a step derives: what it is computed from and the SQL that computes it from the layer
/// below, where every earlier column, hidden or not, is still there.
pub struct Derived {
    pub id: String,
    /// The column it replaces or is added beside.
    pub source: String,
    /// Every column its values are computed from.
    pub reads: Vec<String>,
    pub sql: String,
    pub below: Below,
}

/// What the views work out for a column in layers of their own below it, before its own SQL is
/// read.
pub enum Below {
    /// Nothing: its SQL reads each row alone.
    Nothing,
    /// A reading of local times reads the rows of each series in order: what it reads, for
    /// localtime.rs to work the column out with no SQL of its own.
    LocalTime(crate::localtime::Read),
    /// For the first of several columns worked out at once, such as a gas's properties: a hidden
    /// column that holds them all and the SQL that works it out from each row. The columns read
    /// their places in it.
    Together { all: String, sql: String },
    /// For the first column of a boil-off step, which reads the rows of each series in order: what
    /// it reads, for boil_off_step.rs to work out a hidden column that holds them all.
    BoilOff(crate::boil_off_step::Read),
}

impl Derived {
    /// The SQL that adds the column to `below`, naming the rows it reads `__b`. `excluded` is a
    /// relation of the row IDs (`rid`) the view leaves out, when `below` still has them: a step
    /// that reads across rows does not read them.
    pub fn layer(&self, below: &str, excluded: Option<&str>) -> String {
        let add = |sql: &str, id: &str, below: &str| {
            format!("SELECT *, {sql} AS {} FROM ({below}) __b", quote_ident(id))
        };
        match &self.below {
            Below::Nothing => add(&self.sql, &self.id, below),
            Below::LocalTime(read) => crate::localtime::layer(below, read, &self.id, excluded),
            Below::Together { all, sql } => add(&self.sql, &self.id, &add(sql, all, below)),
            Below::BoilOff(read) => {
                let below = crate::boil_off_step::layer(below, read, excluded);
                add(&self.sql, &self.id, &below)
            }
        }
    }
}

/// What the values of a column come from (View.origins).
#[derive(Debug, Default)]
pub struct Origins {
    /// The dataset's own columns: the column itself, or all that the steps behind it read.
    pub own: HashSet<String>,
    /// The derived columns the values went through, the column itself among them.
    pub derived: HashSet<String>,
}

impl Origins {
    /// The origins of a column of a view with the columns `derived`, in the order they are made.
    pub fn of(derived: &[Derived], id: &str) -> Origins {
        let mut found = Origins::default();
        let mut open = vec![(id.to_string(), derived.len())];
        while let Some((id, limit)) = open.pop() {
            match derived[..limit].iter().rposition(|d| d.id == id) {
                Some(at) => {
                    open.extend(derived[at].reads.iter().map(|read| (read.clone(), at)));
                    found.derived.insert(id);
                }
                None => {
                    found.own.insert(id);
                }
            }
        }
        found
    }
}

/// Where a view's places are (the schema's `crs` and `geometryColumn`): as the import found them or
/// the user set them, until a coordinate transformation gives the view a new CRS.
#[derive(Clone, Debug)]
pub struct Places {
    pub crs: Value,
    pub geometry_column: Option<String>,
}

impl Places {
    /// The places of a dataset as its import plan records them.
    pub fn of(spec: &Value) -> Places {
        Places {
            crs: spec["crs"].clone(),
            geometry_column: crate::detect::geometry_column_of(spec).map(String::from),
        }
    }

    pub fn code(&self) -> Option<&str> {
        self.crs["value"]["code"].as_str()
    }

    /// Where an export finds the places.
    pub fn spatial(&self) -> crate::export::Spatial {
        crate::export::Spatial {
            geometry_column: self.geometry_column.clone(),
            crs: self.code().map(String::from),
        }
    }
}

/// What the steps make of a dataset's columns.
pub struct Stages {
    /// The working view's columns, in order: replaced sources hidden, derived columns placed.
    pub working: Vec<StageColumn>,
    /// Every column of the working view, hidden ones included.
    pub every: Vec<StageColumn>,
    pub derived: Vec<Derived>,
    /// The output view's columns, in order.
    pub output: Vec<StageColumn>,
    /// The filters' conditions, in step order.
    pub filters: Vec<String>,
    /// The places of the working view, which the output view shares unless it is resampled.
    pub places: Places,
    /// The resample that makes the output, when the last step is one (D-20).
    pub resample: Option<Resampled>,
}

/// A resample of the output: the step, and the columns of the output before it, which it reads.
#[derive(Clone, Debug)]
pub struct Resampled {
    pub step: Value,
    pub reads: Vec<StageColumn>,
}

impl Stages {
    /// The places of the output view: the working view's, or none once it is resampled, as the
    /// periods of a resample have no place (resampledView).
    pub fn output_places(&self) -> Places {
        match self.resample {
            Some(_) => Places {
                crs: Value::Null,
                geometry_column: None,
            },
            None => self.places.clone(),
        }
    }
}

/// Steps that read and change the working view, before any filter or selection (isWorkingStep).
pub fn is_working_step(step: &Value) -> bool {
    matches!(
        step["kind"].as_str(),
        Some(
            "convert_unit"
                | "transform_crs"
                | "calculate"
                | "join"
                | "local_time"
                | "gas_properties"
                | "lng_energy"
                | "boil_off"
                | "cargo_emissions"
        )
    )
}

/// The columns a step reads: the working view's for a conversion or a transformation, the output
/// so far for a filter or a selection.
pub fn seen<'s>(step: &Value, stages: &'s Stages) -> &'s [StageColumn] {
    if is_working_step(step) {
        &stages.working
    } else {
        &stages.output
    }
}

fn user_detection(value: &str, seq: &Value) -> Value {
    user_detection_of(json!(value), seq)
}

/// A property the user set by the step recorded in entry `seq` (userDetection).
pub(crate) fn user_detection_of(value: Value, seq: &Value) -> Value {
    json!({
        "value": value,
        "confidence": "high",
        "assumed": false,
        "source": "user",
        "method": "user-override",
        "evidence": format!("Set by the user in audit entry {}.", seq.as_u64().map_or_else(|| seq.to_string(), |s| s.to_string())),
        "overriddenBy": seq,
    })
}

/// Builds the working and output views' columns from the dataset's columns, places and steps (with
/// their IDs and seqs), as buildWorkingView and buildOutputView do. Fails as they do when a step
/// no longer builds.
pub fn build(
    base: &[StageColumn],
    steps: &[Value],
    places: &Places,
    joins: &crate::join::Joins,
) -> Result<Stages> {
    let mut every: Vec<StageColumn> = base.to_vec();
    let mut order: Vec<String> = base.iter().map(|c| c.id().to_string()).collect();
    let mut hidden: HashSet<String> = HashSet::new();
    let mut derived = Vec::new();
    let mut places = places.clone();
    let visible = |order: &[String], hidden: &HashSet<String>, every: &[StageColumn]| {
        order
            .iter()
            .filter(|id| !hidden.contains(*id))
            .filter_map(|id| every.iter().find(|c| c.id() == id).cloned())
            .collect::<Vec<_>>()
    };
    let mut working = visible(&order, &hidden, &every);
    for step in steps.iter().filter(|s| is_working_step(s)) {
        if step["kind"] == "join" {
            let join = joins
                .get(step["id"].as_str().unwrap_or_default())
                .ok_or_else(|| {
                    EngineError::internal(tx!(
                        "Step {} joins a dataset whose rows were not read.",
                        step["id"].as_str().unwrap_or_default()
                    ))
                })?;
            let lefts = crate::join::left_keys(step);
            for l in &lefts {
                find_column(&working, l)?;
            }
            // After the last key column, in the order the step lists them.
            let at = lefts
                .iter()
                .filter_map(|l| order.iter().position(|o| o == l))
                .max()
                .map_or(0, |a| a + 1);
            for (i, (column, sql)) in crate::join::added(step, join).into_iter().enumerate() {
                let id = column.id().to_string();
                derived.push(Derived {
                    id: id.clone(),
                    source: lefts.first().cloned().unwrap_or_default(),
                    reads: lefts.clone(),
                    sql,
                    below: Below::Nothing,
                });
                every.push(column);
                order.insert(at + i, id);
            }
            working = visible(&order, &hidden, &every);
            continue;
        }
        if step["kind"] == "calculate" {
            let column = crate::calculate::schema(step, &working)?;
            let id = column.id().to_string();
            let reads = crate::calculate::columns(&step["expression"]);
            // After the last column it reads, in the view's order.
            let at = reads
                .iter()
                .filter_map(|r| order.iter().position(|o| o == r))
                .max();
            derived.push(Derived {
                id: id.clone(),
                source: reads.first().cloned().unwrap_or_default(),
                reads,
                sql: crate::calculate::sql(&step["expression"]),
                below: Below::Nothing,
            });
            every.push(column);
            order.insert(at.map_or(0, |a| a + 1), id);
            working = visible(&order, &hidden, &every);
            continue;
        }
        let several = match step["kind"].as_str() {
            Some("gas_properties") => {
                let plan = crate::gas_step::plan(step, &working)?;
                let added = crate::gas_step::derived(step, &plan);
                Some((crate::gas_step::columns(step), added))
            }
            Some("lng_energy") => {
                let plan = crate::lng_step::plan(step, &working)?;
                let added = crate::lng_step::derived(step, &plan);
                Some((crate::lng_step::columns(step), added))
            }
            Some("boil_off") => {
                let plan = crate::boil_off_step::plan(step, &working)?;
                let added = crate::boil_off_step::derived(step, &plan);
                Some((crate::boil_off_step::columns(step), added))
            }
            Some("cargo_emissions") => {
                let plan = crate::emissions_step::plan(step, &working)?;
                let added = crate::emissions_step::derived(step, &plan);
                Some((crate::emissions_step::columns(step), added))
            }
            _ => None,
        };
        if let Some((reads, added)) = several {
            // After the last column it reads, in the order the step lists them.
            let at = reads
                .iter()
                .filter_map(|c| order.iter().position(|o| o == c))
                .max()
                .map_or(0, |a| a + 1);
            for (i, (column, d)) in added.into_iter().enumerate() {
                order.insert(at + i, d.id.clone());
                every.push(column);
                derived.push(d);
            }
            working = visible(&order, &hidden, &every);
            continue;
        }
        if step["kind"] == "local_time" {
            // Its column of instants replaces the column of local times, in place.
            let plan = crate::localtime::plan(step, &working)?;
            let (column, d) = crate::localtime::derived(step, &plan);
            for id in order.iter_mut().filter(|id| **id == d.source) {
                *id = d.id.clone();
            }
            hidden.insert(d.source.clone());
            every.push(column);
            derived.push(d);
            working = visible(&order, &hidden, &every);
            continue;
        }
        if step["kind"] == "transform_crs" {
            let plan = crs_plan(step, &working, &places)?;
            for (column, d) in crs_columns(step, &plan) {
                for id in order.iter_mut().filter(|id| **id == d.source) {
                    *id = d.id.clone();
                }
                hidden.insert(d.source.clone());
                every.push(column);
                derived.push(d);
            }
            let to = step["toCrs"].as_str().unwrap_or_default();
            places = Places {
                crs: json!({
                    "value": { "code": plan.transformer.to.code, "source": "user" },
                    "confidence": "high",
                    "assumed": false,
                    "source": "user",
                    "method": "transform",
                    "evidence": format!(
                        "Transformed from {} by step {}.",
                        plan.transformer.from.code,
                        step["id"].as_str().unwrap_or_default()
                    ),
                }),
                geometry_column: match &plan.geometry {
                    Some(g) => Some(derived_id(g.id(), to)),
                    None => places.geometry_column,
                },
            };
            working = visible(&order, &hidden, &every);
            continue;
        }
        let column = step["columnId"].as_str().unwrap_or_default().to_string();
        let source = find_column(&working, &column)?.clone();
        let method = conversion_for(step, &working)?;
        let to = step["toUnit"].as_str().unwrap_or_default();
        let id = derived_id(&column, to);
        let replace = step["mode"] == "replace";
        let mut schema = source.schema.clone();
        schema["id"] = json!(id);
        if !replace {
            schema["name"] = json!(format!("{} ({})", source.name(), method.to));
        }
        schema["type"]["value"] = json!("number");
        schema["unit"] = user_detection(&method.to, &step["seq"]);
        if let Some(unit) = get_unit(&method.to) {
            schema["quantity"] = json!(unit.quantity);
        }
        schema["derivedFrom"] = json!({ "column": column, "step": step["id"] });
        every.push(StageColumn {
            schema,
            kind: Kind::Number,
        });
        derived.push(Derived {
            id: id.clone(),
            source: column.clone(),
            reads: vec![column.clone()],
            sql: method.sql(&quote_ident(&column)),
            below: Below::Nothing,
        });
        let at = order
            .iter()
            .position(|c| *c == column)
            .unwrap_or(order.len());
        if replace {
            hidden.insert(column.clone());
            if at < order.len() {
                order[at] = id;
            } else {
                order.push(id);
            }
        } else {
            order.insert((at + 1).min(order.len()), id);
        }
        working = visible(&order, &hidden, &every);
    }
    let mut output = working.clone();
    let mut filters = Vec::new();
    let mut resample: Option<Resampled> = None;
    for step in steps {
        if let Some(r) = &resample {
            crate::resample::require_nothing_after(std::slice::from_ref(&r.step))?;
        }
        match step["kind"].as_str() {
            Some("resample") => {
                let made = crate::resample::columns(step, &output)?;
                resample = Some(Resampled {
                    step: step.clone(),
                    reads: std::mem::replace(&mut output, made),
                });
            }
            Some("filter") => filters.push(predicate_sql(&step["predicate"], &output)?),
            Some("select_columns") => {
                let ids: Vec<&str> = step["columnIds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                for id in &ids {
                    find_column(&output, id)?;
                }
                output = ids
                    .iter()
                    .map(|id| find_column(&working, id).cloned())
                    .collect::<Result<_>>()?;
            }
            _ => {}
        }
    }
    Ok(Stages {
        working,
        every,
        derived,
        output,
        filters,
        places,
        resample,
    })
}

/// The step as it would be recorded next, for building the views with it.
pub(crate) fn next_step_of(steps: &[Value], s: &Value) -> Value {
    let mut next = s.clone();
    next["id"] = json!(format!("s{}", steps.len() + 1));
    next["seq"] = json!(9_007_199_254_740_991u64);
    next
}

/// Refuses a step whose views would not build (requireNextStepBuilds): a conversion or
/// transformation runs before every filter and selection, so one that replaces a column an earlier
/// filter or selection reads would leave that step without its column.
pub fn require_next_step_builds(
    base: &[StageColumn],
    steps: &[Value],
    places: &Places,
    joins: &crate::join::Joins,
    s: &Value,
) -> Result<()> {
    // A resample is last and reads the output so far, and a join, a gas's properties, an LNG energy,
    // a boil-off or a cargo's emissions only add columns, so none breaks an earlier step: what fails
    // is its own.
    if matches!(
        s["kind"].as_str(),
        Some(
            "resample" | "join" | "gas_properties" | "lng_energy" | "boil_off" | "cargo_emissions"
        )
    ) {
        let mut all = steps.to_vec();
        all.push(next_step_of(steps, s));
        return build(base, &all, places, joins).map(|_| ());
    }
    let builds = |upto: &[Value]| {
        let mut all = upto.to_vec();
        all.push(next_step_of(steps, s));
        build(base, &all, places, joins).is_ok()
    };
    if builds(steps) {
        return Ok(());
    }
    let broken = (0..steps.len())
        .find(|&i| !builds(&steps[..=i]))
        .and_then(|i| steps[i]["id"].as_str())
        .unwrap_or("a later step");
    let that = if broken == "a later step" {
        "that step"
    } else {
        broken
    };
    Err(EngineError::invalid(
        tx!(
            "This step would break step {}, which uses a column it replaces.",
            broken
        ),
        tx!(
            "Remove step {} first, then apply it again after this step.",
            that
        ),
    ))
}

/// Checks a new step against the columns it would see (validateStep): the working view's for a
/// conversion, the output so far for a filter or a selection; and against the conventions the
/// dataset works to, which it must follow (FR-CNV-03).
pub fn validate(step: &Value, stages: &Stages, conventions: &Value) -> Result<()> {
    match step["kind"].as_str() {
        Some("transform_crs") => {
            crs_plan(step, &stages.working, &stages.places)?;
        }
        Some("convert_unit") => {
            conversion_for(step, &stages.working)?;
            let id = derived_id(
                step["columnId"].as_str().unwrap_or_default(),
                step["toUnit"].as_str().unwrap_or_default(),
            );
            if stages.working.iter().any(|c| c.id() == id) {
                return Err(EngineError::invalid(
                    tx!(
                        "The column is already converted to {}.",
                        step["toUnit"].as_str().unwrap_or_default()
                    ),
                    tx!("Remove the earlier conversion first."),
                ));
            }
        }
        Some("calculate") => crate::calculate::validate(step, &stages.working)?,
        Some("local_time") => {
            crate::localtime::plan(step, &stages.working)?;
        }
        Some("gas_properties") => {
            crate::gas_step::plan(step, &stages.working)?;
            crate::step_conventions::require(step, conventions)?;
        }
        Some("lng_energy") => {
            crate::lng_step::plan(step, &stages.working)?;
            crate::step_conventions::require(step, conventions)?;
        }
        Some("boil_off") => {
            crate::boil_off_step::plan(step, &stages.working)?;
        }
        Some("cargo_emissions") => {
            crate::emissions_step::plan(step, &stages.working)?;
        }
        // A join is checked against its other dataset, which the engine holds (join.rs).
        Some("join") => {
            return Err(EngineError::internal(tx!(
                "A join is checked against its other dataset."
            )));
        }
        Some("filter") => {
            predicate_sql(&step["predicate"], &stages.output)?;
        }
        Some("resample") => crate::resample::validate(step, &stages.output)?,
        Some("select_columns") => {
            let ids: Vec<&Value> = step["columnIds"].as_array().into_iter().flatten().collect();
            if ids.is_empty() {
                return Err(EngineError::invalid(
                    tx!("Select at least one column to keep."),
                    tx!("Tick the columns to keep."),
                ));
            }
            let distinct: HashSet<String> = ids.iter().map(|v| v.to_string()).collect();
            if distinct.len() != ids.len() {
                return Err(EngineError::invalid(
                    tx!("A column is selected twice."),
                    tx!("Select each column once."),
                ));
            }
            for id in ids {
                find_column(&stages.output, id.as_str().unwrap_or_default())?;
            }
        }
        other => {
            return Err(EngineError::invalid(
                tx!(
                    "The step kind {} does not exist.",
                    other.unwrap_or("undefined")
                ),
                tx!(
                    "Choose a unit conversion, a coordinate transformation, a calculated column, a join, a reading of local times, a gas's properties, the energy of LNG, a filter, a column selection or a resample."
                ),
            ));
        }
    }
    Ok(())
}

/// A step in plain language (describeStep), against the stage it reads, written with `tx!` so the
/// interface can translate it; a filter's label is the user's own words, shown as written.
pub fn describe(step: &Value, stages: &Stages) -> Text {
    let cols = seen(step, stages);
    match step["kind"].as_str() {
        Some("transform_crs") => match crs_plan(step, cols, &stages.places) {
            Ok(plan) => {
                let t = plan.transformer;
                let operations = t.operations();
                let datum: Vec<String> = operations
                    .iter()
                    .filter(|o| !o["accuracy"].is_null())
                    .map(|o| {
                        format!(
                            "{} ({})",
                            o["name"].as_str().unwrap_or_default(),
                            o["code"].as_str().unwrap_or_default()
                        )
                    })
                    .collect();
                let from = format!("{} ({})", t.from.code, t.from.name);
                let to = format!("{} ({})", t.to.code, t.to.name);
                if datum.is_empty() {
                    tx!("Transform coordinates from {} to {}", from, to)
                } else {
                    tx!(
                        "Transform coordinates from {} to {}, through {}, accurate to {} m",
                        from,
                        to,
                        datum.join(" and "),
                        canonical_number(t.accuracy())
                    )
                }
            }
            Err(_) => tx!(
                "Transform coordinates to {}",
                step["toCrs"].as_str().unwrap_or_default()
            ),
        },
        Some("convert_unit") => {
            let id = step["columnId"].as_str().unwrap_or_default();
            let name = cols
                .iter()
                .find(|c| c.id() == id)
                .map_or(id.to_string(), |c| c.name().to_string());
            match conversion_for(step, cols) {
                Ok(m) => {
                    let how = if m.from_offset == 0.0 && m.to_offset == 0.0 {
                        format!("×{}", canonical_number(m.from_factor / m.to_factor))
                    } else {
                        m.formula.clone()
                    };
                    if step["mode"] == "add_column" {
                        tx!(
                            "Convert {} from {} to {} ({}, {}), as a new column",
                            name,
                            m.from,
                            m.to,
                            how,
                            m.source
                        )
                    } else {
                        tx!(
                            "Convert {} from {} to {} ({}, {})",
                            name,
                            m.from,
                            m.to,
                            how,
                            m.source
                        )
                    }
                }
                Err(_) => tx!(
                    "Convert {} to {}",
                    name,
                    step["toUnit"].as_str().unwrap_or_default()
                ),
            }
        }
        Some("filter") => step["label"].as_str().map_or_else(
            || {
                tx!(
                    "Keep rows where {}",
                    describe_predicate(&step["predicate"], cols)
                )
            },
            |label| Text::verbatim(label.to_string()),
        ),
        Some("resample") => crate::resample::describe(step, cols),
        Some("calculate") => crate::calculate::describe(step, cols),
        Some("join") => crate::join::describe(step, cols, None),
        Some("local_time") => crate::localtime::describe(step, cols),
        Some("gas_properties") => crate::gas_step::describe(step, cols),
        Some("lng_energy") => crate::lng_step::describe(step, cols),
        Some("boil_off") => crate::boil_off_step::describe(step, cols),
        Some("cargo_emissions") => crate::emissions_step::describe(step, cols),
        _ => {
            let names: Vec<String> = step["columnIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|id| {
                    cols.iter()
                        .find(|c| c.id() == id)
                        .map_or(id.to_string(), |c| c.name().to_string())
                })
                .collect();
            tx!("Keep columns {}", names.join(", "))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_columns_origins_are_the_datasets_own_columns_and_the_derived_ones_between() {
        let step = |id: &str, reads: &[&str]| Derived {
            id: id.into(),
            source: String::new(),
            reads: reads.iter().map(|r| r.to_string()).collect(),
            sql: String::new(),
            below: Below::Nothing,
        };
        // c1 is converted in place, then doubled beside it with c2, and converted once more.
        let steps = [
            step("c1", &["c1"]),
            step("twice", &["c1", "c2"]),
            step("c1", &["c1", "c3"]),
        ];
        let of = |id: &str| {
            let Origins { own, derived } = Origins::of(&steps, id);
            [own, derived].map(|found| {
                let mut ids: Vec<String> = found.into_iter().collect();
                ids.sort();
                ids.join(" ")
            })
        };
        assert_eq!(of("c0"), ["c0", ""]);
        assert_eq!(of("c1"), ["c1 c3", "c1"]);
        assert_eq!(of("twice"), ["c1 c2", "c1 twice"]);
    }

    #[test]
    fn conversions_follow_the_registry_and_refuse_what_needs_more_data() {
        let m = conversion_method("psia", "kPa").expect("converts");
        assert_eq!(m.from_offset, 0.0);
        assert!(m.formula.starts_with("y = x * "));
        assert_ne!(
            conversion_method("degC", "degF")
                .expect("converts")
                .from_offset,
            0.0
        );
        assert_eq!(
            conversion_method("psia", "psig").err().map(|e| e.code),
            Some("UNIT_GAUGE_ABSOLUTE")
        );
        assert_eq!(
            conversion_method("m", "kg").err().map(|e| e.code),
            Some("UNIT_DIMENSION")
        );
        assert_eq!(
            conversion_method("m", "furlong").err().map(|e| e.code),
            Some("UNIT_UNKNOWN")
        );
    }

    #[test]
    fn refusals_are_whole_sentences_with_quantities_and_conditions_as_parts() {
        let template = |from: &str, to: &str| {
            let e = conversion_method(from, to).expect_err("refused");
            (
                e.message_text.as_deref().and_then(Text::json),
                e.fix_text.as_deref().and_then(Text::json),
            )
        };
        // The same templates as convert.ts writes, the units as values.
        let (message, fix) = template("kPa", "m");
        assert_eq!(
            message,
            Some(json!({
                "template": "{0} measures {1} and {2} measures {3}, so one cannot be converted to the other.",
                "values": ["kPa", { "template": "absolute pressure", "values": [] }, "m", { "template": "length", "values": [] }]
            }))
        );
        assert_eq!(
            fix,
            Some(json!({
                "template": "Choose a unit of {0}: {1}.",
                "values": [{ "template": "absolute pressure", "values": [] }, "Pa, MPa, bar, mbar, psia, psi"]
            }))
        );
        let (message, fix) = template("Nm3", "Sm3");
        let conditions = |t: &str, p: &str| json!({ "template": "{0} and {1}", "values": [t, p] });
        assert_eq!(
            message,
            Some(json!({
                "template": "{0} is a {1} at {2} and {3} is at {4}. Changing the reference conditions needs a correction for the fluid, which Tracewell does not apply silently.",
                "values": ["Nm3", { "template": "standard volume", "values": [] }, conditions("0 °C", "101.325 kPa"), "Sm3", conditions("15 °C", "101.325 kPa")]
            }))
        );
        assert_eq!(
            fix,
            Some(json!({
                "template": "No other unit at {0} is in the registry, so keep {1}. Conversions between reference conditions are not supported in this version.",
                "values": [conditions("0 °C", "101.325 kPa"), "Nm3"]
            }))
        );
        let e = conversion_method("psia", "psig").expect_err("refused");
        assert_eq!(
            e.fix,
            "Choose a unit that is also absolute: Pa, kPa, MPa, bar, mbar, psi. If the values are really gauge readings, change the column's unit to psig instead of converting."
        );
    }

    #[test]
    fn derived_ids_replace_each_utf16_unit() {
        assert_eq!(derived_id("c3", "kPa"), "c3~kPa");
        assert_eq!(derived_id("c3", "m3/d"), "c3~m3_d");
        assert_eq!(derived_id("c3", "°F"), "c3~_F");
        assert_eq!(derived_id("c3", "𝑚"), "c3~__");
    }

    #[test]
    fn filters_are_never_null_so_not_inverts_them_as_typescript_does() {
        let cols = vec![StageColumn {
            schema: json!({ "id": "c1", "name": "Pressure", "type": { "value": "number" } }),
            kind: Kind::Number,
        }];
        let sql = predicate_sql(
            &json!({ "not": { "column": "c1", "op": "gt", "value": 5 } }),
            &cols,
        )
        .expect("compiles");
        assert_eq!(
            sql,
            "(NOT coalesce((\"c1\" > CAST('5.0' AS DOUBLE)), false))"
        );
        let err = predicate_sql(
            &json!({ "column": "c1", "op": "contains", "text": "x" }),
            &cols,
        )
        .err();
        assert_eq!(
            err.map(|e| e.message),
            Some("\"Contains\" works on text columns; Pressure holds number values.".to_string())
        );
        let described = describe_predicate(
            &json!({ "all": [{ "column": "c1", "op": "ge", "value": 1200 }, { "column": "c1", "op": "is_null" }] }),
            &cols,
        );
        assert_eq!(described.text, "Pressure ≥ 1200 and Pressure is empty");
        // The template and its parts, as describePredicate writes them for the interface (D-29).
        assert_eq!(
            described.json(),
            Some(json!({
                "template": "{0} and {1}",
                "values": [
                    { "template": "{0} ≥ {1}", "values": ["Pressure", "1200"] },
                    { "template": "{0} is empty", "values": ["Pressure"] }
                ]
            }))
        );
    }
}
