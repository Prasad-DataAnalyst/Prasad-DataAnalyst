//! Calculated columns (FR-PRC-04, SAD decision D-21), as the TypeScript src/steps/calculate.ts: a
//! column computed from number columns and numbers with + − × ÷, nested as the calculation says.
//! Its unit follows from the units it reads by the same rules, checked in the same order with the
//! same messages. The arithmetic runs in DuckDB through the scalar functions below, which give no
//! value for a missing value, a division by zero or a result too large for a double, and +0 for
//! zero, exactly as the TypeScript engine computes each operation.

use crate::canonical::{canonical_number, stringify};
use crate::checks::type_text;
use crate::error::{EngineError, Result, Text};
use crate::import::quote_ident;
use crate::parse::Kind;
use crate::steps::{StageColumn, derived_id, user_detection_of};
use crate::tx;
use crate::units::{get_unit, quantity_text, same_family};
use duckdb::Connection;
use duckdb::arrow::array::{Array, ArrayRef, AsArray, Float64Array, RecordBatch};
use duckdb::arrow::datatypes::{DataType, Float64Type};
use duckdb::vscalar::{ArrowFunctionSignature, VArrowScalar};
use serde_json::{Map, Value, json};
use std::error::Error;
use std::sync::Arc;

/// The most operations one calculation may hold (MAX_CALCULATION_OPS).
const MAX_OPS: usize = 20;
const OPS: [&str; 4] = ["add", "subtract", "multiply", "divide"];

/// The unit of a temperature or pressure reading's differences, where the registry has one.
fn difference_unit(reading: &str) -> Option<&'static str> {
    Some(match reading {
        "K" => "delta_K",
        "degC" => "delta_degC",
        "degF" => "delta_degF",
        "kPa" | "kPag" => "delta_kPa",
        "psia" | "psi" | "psig" => "delta_psi",
        _ => return None,
    })
}

/// The quantity of the differences of a quantity of readings.
fn difference_of(q: &str) -> Option<&'static str> {
    Some(match q {
        "temperature" => "temperature_diff",
        "pressure_abs" | "pressure_gauge" => "pressure_diff",
        _ => return None,
    })
}

fn invalid(
    message: impl Into<crate::error::Text>,
    fix: impl Into<crate::error::Text>,
) -> EngineError {
    EngineError::invalid(message, fix)
}

/// A value as a JavaScript template literal writes it, as the TypeScript messages do.
fn js_text(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => canonical_number(n.as_f64().unwrap_or(0.0)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|x| {
                if x.is_null() {
                    String::new()
                } else {
                    js_text(x)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn find<'a>(cols: &'a [StageColumn], id: &str) -> Result<&'a StageColumn> {
    cols.iter().find(|c| c.id() == id).ok_or_else(|| {
        EngineError::not_found(
            tx!("There is no column {} at this step.", id),
            tx!("Choose a listed column."),
        )
    })
}

fn symbol(op: &str) -> &'static str {
    match op {
        "add" => "+",
        "subtract" => "−",
        "multiply" => "×",
        _ => "÷",
    }
}

/// The column ID of a calculated column: the first column it reads, and its name.
pub fn calculated_id(first: &str, name: &str) -> String {
    derived_id(first, &format!("calc_{name}"))
}

fn is_op(e: &Value) -> bool {
    e.get("op").is_some()
}

/// The columns a calculation reads, left to right, each once.
pub fn columns(e: &Value) -> Vec<String> {
    fn walk(x: &Value, out: &mut Vec<String>) {
        if is_op(x) {
            walk(&x["left"], out);
            walk(&x["right"], out);
        } else if let Some(c) = x.get("column").and_then(Value::as_str)
            && !out.iter().any(|o| o == c)
        {
            out.push(c.to_string());
        }
    }
    let mut out = Vec::new();
    walk(e, &mut out);
    out
}

/// A calculation with each column renamed, as a recipe maps its columns.
pub fn map_columns(e: &Value, f: &dyn Fn(&str) -> String) -> Value {
    if is_op(e) {
        return json!({ "op": e["op"], "left": map_columns(&e["left"], f), "right": map_columns(&e["right"], f) });
    }
    if let Some(c) = e.get("column") {
        return json!({ "column": f(c.as_str().unwrap_or("")) });
    }
    json!({ "value": e["value"] })
}

/// A calculation in plain language: names, numbers and + − × ÷, inner operations in parentheses.
pub fn text(e: &Value, cols: &[StageColumn]) -> String {
    if is_op(e) {
        let side = |x: &Value| {
            if is_op(x) {
                format!("({})", text(x, cols))
            } else {
                text(x, cols)
            }
        };
        return format!(
            "{} {} {}",
            side(&e["left"]),
            symbol(e["op"].as_str().unwrap_or_default()),
            side(&e["right"])
        );
    }
    if let Some(c) = e.get("column") {
        let id = c.as_str().unwrap_or_default();
        return cols
            .iter()
            .find(|x| x.id() == id)
            .map_or_else(|| id.to_string(), |x| x.name().to_string());
    }
    canonical_number(e["value"].as_f64().unwrap_or(0.0))
}

/// A part of a calculation as a message names it: an operation in parentheses.
fn part_text(e: &Value, cols: &[StageColumn]) -> String {
    if is_op(e) {
        format!("({})", text(e, cols))
    } else {
        text(e, cols)
    }
}

fn not_a_part() -> EngineError {
    invalid(
        tx!("A part of the calculation is not a column, a number or an operation on two parts."),
        tx!("Build the calculation from columns, numbers and operations."),
    )
}

/// Checks the calculation's shape: columns of numbers, finite numbers, known operations.
fn check_shape(e: &Value, cols: &[StageColumn], ops: &mut usize) -> Result<()> {
    let Some(o) = e.as_object() else {
        return Err(not_a_part());
    };
    if let Some(op) = o.get("op") {
        *ops += 1;
        if *ops > MAX_OPS {
            return Err(invalid(
                tx!("The calculation has more than {} operations.", MAX_OPS),
                tx!("Split it into calculated columns that build on each other."),
            ));
        }
        if !op.as_str().is_some_and(|x| OPS.contains(&x)) {
            return Err(invalid(
                tx!(
                    "The operation {} is not add, subtract, multiply or divide.",
                    stringify(op)
                ),
                tx!("Choose an operation."),
            ));
        }
        check_shape(o.get("left").unwrap_or(&Value::Null), cols, ops)?;
        check_shape(o.get("right").unwrap_or(&Value::Null), cols, ops)?;
        return Ok(());
    }
    if let Some(column) = o.get("column") {
        let c = find(cols, &js_text(column))?;
        if c.typ() != "number" && c.typ() != "integer" {
            return Err(invalid(
                tx!(
                    "{} holds {} values, and a calculation reads numbers.",
                    c.name(),
                    type_text(c.typ())
                ),
                tx!("Choose a number column."),
            ));
        }
        return Ok(());
    }
    if let Some(value) = o.get("value") {
        if !value.as_f64().is_some_and(f64::is_finite) {
            return Err(invalid(
                tx!("{} is not a number.", stringify(value)),
                tx!("Type a number."),
            ));
        }
        return Ok(());
    }
    Err(not_a_part())
}

/// What a part of a calculation is measured in: a plain number, or a unit (None for no unit).
#[derive(Clone, Debug, PartialEq)]
enum Measure {
    Number,
    Unit(Option<String>),
}

fn quantity_of(code: &str) -> Option<String> {
    get_unit(code).map(|u| u.quantity.clone())
}

fn is_reading(q: Option<&str>) -> bool {
    q.and_then(difference_of).is_some()
}

/// The fix for a difference in another unit than its reading's.
fn scale_fix(reading: &str, q: &str) -> crate::error::Text {
    match difference_unit(reading) {
        Some(d) => tx!("Convert the difference to {} first.", d),
        None if q == "pressure_gauge" => tx!("Convert the pressure to kPag or psig first."),
        None => tx!("Convert the pressure to kPa or psia first."),
    }
}

fn added_unit(
    op: &str,
    (a, b): (&Value, &Value),
    (ua, ub): (Measure, Measure),
    cols: &[StageColumn],
) -> Result<Measure> {
    let (u, v) = match (ua, ub) {
        (Measure::Number, other) | (other, Measure::Number) => return Ok(other),
        (Measure::Unit(u), Measure::Unit(v)) => (u, v),
    };
    let verbed = if op == "add" { "added" } else { "subtracted" };
    let (ta, tb) = (part_text(a, cols), part_text(b, cols));
    let phrase = |u: &Option<String>| match u {
        None => "has no unit".to_string(),
        Some(code) => format!("is in {code}"),
    };
    let (u, v) = match (&u, &v) {
        (None, None) => return Ok(Measure::Unit(None)),
        (Some(u), Some(v)) => (u.clone(), v.clone()),
        _ => {
            return Err(invalid(
                tx!(
                    "{} {} and {} {}: they cannot be {}.",
                    ta,
                    phrase(&u),
                    tb,
                    phrase(&v),
                    verbed
                ),
                tx!("Set the unit of the column that has none first."),
            ));
        }
    };
    let (qu, qv) = (quantity_of(&u), quantity_of(&v));
    if u == v {
        if op == "subtract" && is_reading(qu.as_deref()) {
            if let Some(d) = difference_unit(&u) {
                return Ok(Measure::Unit(Some(d.to_string())));
            }
            let q = qu.unwrap_or_default();
            return Err(invalid(
                tx!(
                    "A difference of two {} values in {} has no unit in the registry.",
                    quantity_text(&q),
                    u
                ),
                if q == "pressure_gauge" {
                    tx!("Convert both to kPag or psig first.")
                } else {
                    tx!("Convert both to kPa or psia first.")
                },
            ));
        }
        return Ok(Measure::Unit(Some(u)));
    }
    let (Some(qu), Some(qv)) = (qu, qv) else {
        return Err(invalid(
            tx!(
                "{} is in {} and {} is in {}: they cannot be {}.",
                ta,
                u,
                tb,
                v,
                verbed
            ),
            tx!("Calculate with values in one unit."),
        ));
    };
    if difference_of(&qu) == Some(qv.as_str()) {
        if difference_unit(&u) == Some(v.as_str()) {
            return Ok(Measure::Unit(Some(u)));
        }
        return Err(invalid(
            tx!(
                "{} is in {} and {} is in {}: the difference must match the unit of the {}.",
                ta,
                u,
                tb,
                v,
                quantity_text(&qu)
            ),
            scale_fix(&u, &qu),
        ));
    }
    if difference_of(&qv) == Some(qu.as_str()) {
        if op == "subtract" {
            return Err(invalid(
                tx!(
                    "{} measures {} and {} measures {}: a reading cannot be subtracted from a difference.",
                    ta,
                    quantity_text(&qu),
                    tb,
                    quantity_text(&qv)
                ),
                tx!("Subtract the difference from the reading instead."),
            ));
        }
        if difference_unit(&v) == Some(u.as_str()) {
            return Ok(Measure::Unit(Some(v)));
        }
        return Err(invalid(
            tx!(
                "{} is in {} and {} is in {}: the difference must match the unit of the {}.",
                ta,
                u,
                tb,
                v,
                quantity_text(&qv)
            ),
            scale_fix(&v, &qv),
        ));
    }
    let kinds = [qu.as_str(), qv.as_str()];
    if kinds == ["pressure_abs", "pressure_gauge"] || kinds == ["pressure_gauge", "pressure_abs"] {
        return Err(invalid(
            tx!(
                "{} is in {} and {} is in {}: absolute and gauge pressures differ by the atmospheric pressure, which the data does not give.",
                ta,
                u,
                tb,
                v
            ),
            tx!("Calculate with pressures of one kind."),
        ));
    }
    if same_family(&qu, &qv) {
        return Err(invalid(
            tx!(
                "{} is in {} and {} is in {}: they cannot be {} until one is converted.",
                ta,
                u,
                tb,
                v,
                verbed
            ),
            tx!("Convert one of them to the other's unit first."),
        ));
    }
    Err(invalid(
        tx!(
            "{} measures {} and {} measures {}: they cannot be {}.",
            ta,
            quantity_text(&qu),
            tb,
            quantity_text(&qv),
            verbed
        ),
        tx!("Calculate with values of one quantity."),
    ))
}

fn multiplied_unit(op: &str, ua: Measure, ub: Measure) -> Measure {
    match (ua, ub) {
        (Measure::Number, Measure::Number) => Measure::Number,
        // Scaling by a number keeps the unit; to change the unit, a conversion step is the way.
        (a, Measure::Number) => a,
        (Measure::Number, b) => {
            if op == "multiply" {
                b
            } else {
                Measure::Unit(None)
            }
        }
        (Measure::Unit(Some(u)), Measure::Unit(Some(v))) => {
            // A fraction (factor 1) scales without changing the unit.
            if v == "fraction" {
                Measure::Unit(Some(u))
            } else if u == "fraction" && op == "multiply" {
                Measure::Unit(Some(v))
            } else {
                // Any other product or ratio of two units has no unit in the registry.
                Measure::Unit(None)
            }
        }
        _ => Measure::Unit(None),
    }
}

fn measure_of(e: &Value, cols: &[StageColumn]) -> Result<Measure> {
    if is_op(e) {
        let (a, b) = (&e["left"], &e["right"]);
        let (ua, ub) = (measure_of(a, cols)?, measure_of(b, cols)?);
        let op = e["op"].as_str().unwrap_or_default();
        return if op == "add" || op == "subtract" {
            added_unit(op, (a, b), (ua, ub), cols)
        } else {
            Ok(multiplied_unit(op, ua, ub))
        };
    }
    if let Some(c) = e.get("column") {
        let c = find(cols, c.as_str().unwrap_or_default())?;
        return Ok(Measure::Unit(
            c.schema["unit"]["value"].as_str().map(String::from),
        ));
    }
    Ok(Measure::Number)
}

/// The unit of a calculation's result (None for none), refusing what has no meaning.
pub fn unit(e: &Value, cols: &[StageColumn]) -> Result<Option<String>> {
    Ok(match measure_of(e, cols)? {
        Measure::Unit(u) => u,
        Measure::Number => None,
    })
}

fn name_of(s: &Value) -> String {
    s["name"].as_str().unwrap_or_default().trim().to_string()
}

/// Checks a calculation against the working view (validateCalculation).
pub fn validate(s: &Value, cols: &[StageColumn]) -> Result<()> {
    if !s["name"].as_str().is_some_and(|n| !n.trim().is_empty()) {
        return Err(invalid(
            tx!("Name the calculated column."),
            tx!("Type a name for the new column."),
        ));
    }
    let name = name_of(s);
    if cols.iter().any(|c| c.name() == name) {
        return Err(invalid(
            tx!("There is already a column named {}.", name),
            tx!("Choose another name."),
        ));
    }
    check_shape(s.get("expression").unwrap_or(&Value::Null), cols, &mut 0)?;
    let Some(first) = columns(&s["expression"]).into_iter().next() else {
        return Err(invalid(
            tx!("A calculated column reads at least one column."),
            tx!("Use a column in the calculation."),
        ));
    };
    // One calculation never mixes standard conditions (FR-CNV-03): neither standard volumes at two,
    // nor a volume at one with a calorific value by a volume at another (SAD decision D-53).
    let mut conditions: Vec<(String, String)> = Vec::new();
    for id in columns(&s["expression"]) {
        let c = find(cols, &id)?;
        let at = c.schema["unit"]["value"]
            .as_str()
            .and_then(get_unit)
            .and_then(|u| u.convention.clone())
            .filter(|a| a != "gauge");
        if let Some(at) = at
            && !conditions.iter().any(|(k, _)| *k == at)
        {
            conditions.push((at, c.name().to_string()));
        }
    }
    if let [(a, na), (b, nb), ..] = conditions.as_slice() {
        return Err(invalid(
            tx!(
                "{} is at {} and {} at {}: one calculation cannot mix standard conditions.",
                na,
                crate::conventions::conditions_text(a),
                nb,
                crate::conventions::conditions_text(b)
            ),
            tx!("Calculate with values at one set of conditions."),
        ));
    }
    unit(&s["expression"], cols)?;
    let id = calculated_id(&first, &name);
    if let Some(other) = cols.iter().find(|c| c.id() == id) {
        return Err(invalid(
            tx!(
                "{} would have the same column ID as {}.",
                name,
                other.name()
            ),
            tx!("Choose another name."),
        ));
    }
    Ok(())
}

/// A calculation in plain language (describeCalculation), written with `tx!`.
pub fn describe(s: &Value, cols: &[StageColumn]) -> Text {
    let unit = unit(&s["expression"], cols).ok().flatten();
    let (name, expression) = (name_of(s), text(&s["expression"], cols));
    match unit {
        None => tx!("Calculate {} = {} (no unit)", name, expression),
        Some(unit) => tx!("Calculate {} = {} ({})", name, expression, unit),
    }
}

/// The SQL of a calculation over the view's columns, each operation one of the scalar functions.
pub fn sql(e: &Value) -> String {
    if is_op(e) {
        let f = match e["op"].as_str().unwrap_or_default() {
            "add" => "tw_calc_add",
            "subtract" => "tw_calc_subtract",
            "multiply" => "tw_calc_multiply",
            _ => "tw_calc_divide",
        };
        return format!("{f}({}, {})", sql(&e["left"]), sql(&e["right"]));
    }
    if let Some(c) = e.get("column") {
        return quote_ident(c.as_str().unwrap_or_default());
    }
    format!("CAST('{:?}' AS DOUBLE)", e["value"].as_f64().unwrap_or(0.0))
}

/// The schema of a calculated column, made by the step (with its `id` and `seq`).
pub fn schema(s: &Value, cols: &[StageColumn]) -> Result<StageColumn> {
    let (step, seq) = (&s["id"], &s["seq"]);
    let name = name_of(s);
    let first = find(
        cols,
        columns(&s["expression"]).first().map_or("", String::as_str),
    )?;
    let unit = unit(&s["expression"], cols)?;
    let mut out = Map::new();
    out.insert("id".into(), json!(calculated_id(first.id(), &name)));
    out.insert("name".into(), json!(name));
    out.insert("sourceHeader".into(), json!([]));
    out.insert("sourceIndex".into(), first.schema["sourceIndex"].clone());
    out.insert("type".into(), user_detection_of(json!("number"), seq));
    out.insert("role".into(), user_detection_of(json!("measure"), seq));
    out.insert("unit".into(), user_detection_of(json!(unit), seq));
    out.insert(
        "quantity".into(),
        json!(unit.as_deref().and_then(quantity_of)),
    );
    out.insert("nullMarkers".into(), user_detection_of(json!([]), seq));
    out.insert(
        "derivedFrom".into(),
        json!({ "column": first.id(), "step": step }),
    );
    Ok(StageColumn {
        schema: Value::Object(out),
        kind: Kind::Number,
    })
}

// ---------------------------------------------------------------------------------------------
// The arithmetic, as DuckDB scalar functions

type Out = std::result::Result<Arc<dyn Array>, Box<dyn Error>>;

fn value(a: &ArrayRef, i: usize) -> Option<f64> {
    (!a.is_null(i))
        .then(|| a.as_primitive_opt::<Float64Type>().map(|p| p.value(i)))
        .flatten()
}

/// Applies `f` to each row's two values: no value for a missing one or a result that is not
/// finite, and +0 for zero (evaluateCalculation).
fn each(batch: &RecordBatch, f: impl Fn(f64, f64) -> Option<f64>) -> Out {
    let (a, b) = (batch.column(0), batch.column(1));
    let out: Float64Array = (0..batch.num_rows())
        .map(|i| {
            let r = f(value(a, i)?, value(b, i)?)?;
            r.is_finite().then_some(if r == 0.0 { 0.0 } else { r })
        })
        .collect();
    Ok(Arc::new(out))
}

fn signature() -> Vec<ArrowFunctionSignature> {
    vec![ArrowFunctionSignature::exact(
        vec![DataType::Float64, DataType::Float64],
        DataType::Float64,
    )]
}

struct Add;
struct Subtract;
struct Multiply;
struct Divide;

impl VArrowScalar for Add {
    type State = ();
    fn invoke(_: &(), batch: RecordBatch) -> Out {
        each(&batch, |a, b| Some(a + b))
    }
    fn signatures() -> Vec<ArrowFunctionSignature> {
        signature()
    }
}

impl VArrowScalar for Subtract {
    type State = ();
    fn invoke(_: &(), batch: RecordBatch) -> Out {
        each(&batch, |a, b| Some(a - b))
    }
    fn signatures() -> Vec<ArrowFunctionSignature> {
        signature()
    }
}

impl VArrowScalar for Multiply {
    type State = ();
    fn invoke(_: &(), batch: RecordBatch) -> Out {
        each(&batch, |a, b| Some(a * b))
    }
    fn signatures() -> Vec<ArrowFunctionSignature> {
        signature()
    }
}

impl VArrowScalar for Divide {
    type State = ();
    fn invoke(_: &(), batch: RecordBatch) -> Out {
        each(&batch, |a, b| (b != 0.0).then(|| a / b))
    }
    fn signatures() -> Vec<ArrowFunctionSignature> {
        signature()
    }
}

pub fn register(conn: &Connection) -> duckdb::Result<()> {
    conn.register_scalar_function::<Add>("tw_calc_add")?;
    conn.register_scalar_function::<Subtract>("tw_calc_subtract")?;
    conn.register_scalar_function::<Multiply>("tw_calc_multiply")?;
    conn.register_scalar_function::<Divide>("tw_calc_divide")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn column(id: &str, name: &str, unit: Option<&str>) -> StageColumn {
        StageColumn {
            schema: json!({ "id": id, "name": name, "type": { "value": "number" }, "unit": { "value": unit }, "sourceIndex": 0 }),
            kind: Kind::Number,
        }
    }

    #[test]
    fn units_follow_the_rules_and_refuse_what_has_no_meaning() {
        let cols = [
            column("c1", "Pressure", Some("psia")),
            column("c2", "WHP", Some("psig")),
            column("c3", "Oil", Some("bbl/d")),
            column("c4", "Cut", Some("fraction")),
            column("c5", "Temperature", Some("degC")),
        ];
        let half = |c: &str| json!({ "op": "multiply", "left": { "column": c }, "right": { "value": 0.5 } });
        let calc = |op: &str, l: Value, r: Value| json!({ "op": op, "left": l, "right": r });
        let col = |c: &str| json!({ "column": c });
        let unit_of = |e: &Value| unit(e, &cols).map_err(|e| e.message);
        assert_eq!(
            unit_of(&calc("subtract", col("c1"), half("c1"))),
            Ok(Some("delta_psi".into()))
        );
        assert_eq!(
            unit_of(&calc("multiply", col("c3"), col("c4"))),
            Ok(Some("bbl/d".into()))
        );
        assert_eq!(unit_of(&calc("divide", col("c3"), col("c3"))), Ok(None));
        assert_eq!(
            unit_of(&calc(
                "add",
                col("c5"),
                calc("subtract", col("c5"), half("c5"))
            )),
            Ok(Some("degC".into()))
        );
        assert_eq!(
            unit_of(&calc("subtract", col("c1"), col("c2"))),
            Err("Pressure is in psia and WHP is in psig: absolute and gauge pressures differ by the atmospheric pressure, which the data does not give.".into())
        );
        assert_eq!(
            sql(&calc("divide", col("c3"), json!({ "value": 2 }))),
            "tw_calc_divide(\"c3\", CAST('2.0' AS DOUBLE))"
        );
    }
}
