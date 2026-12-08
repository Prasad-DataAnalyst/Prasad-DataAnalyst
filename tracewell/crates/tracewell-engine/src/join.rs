//! Joins (FR-PRC-04, SAD decision D-22), as the TypeScript src/steps/join.ts: columns of another
//! dataset's output added by key columns, a lookup of that output as it is when the step is
//! recorded. The engine keeps what it reads as a table of keys and values per join step, so a
//! replay of the log rebuilds it alike; each added column looks its row up there by the keys of
//! the row here. SQL equality on the stored types is the TypeScript canonical-cell equality: 1 and
//! 1.0 are one key, and a missing key matches nothing. The checks run in the same order with the
//! same messages.

use crate::canonical::canonical_number;
use crate::checks::type_text;
use crate::error::{EngineError, Result, Text};
use crate::import::quote_ident;
use crate::steps::{StageColumn, derived_id};
use crate::tx;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};

/// The most rows of the other output a join reads (MAX_JOIN_ROWS).
pub const MAX_ROWS: u64 = 1_000_000;

/// What a join reads of its other dataset: its name, the columns it adds (as that output holds
/// them), and the SQL relation holding the keys and values, with their column names in it.
#[derive(Clone, Debug)]
pub struct Join {
    pub name: String,
    pub columns: Vec<StageColumn>,
    pub relation: String,
    pub keys: Vec<String>,
    pub values: Vec<String>,
}

/// The joins of a dataset's steps, by step ID.
pub type Joins = BTreeMap<String, Join>;

/// The other dataset as a join is checked against: its ID, its name and its output's columns.
pub struct Other<'a> {
    pub id: &'a str,
    pub name: &'a str,
    pub output: &'a [StageColumn],
}

fn invalid(
    message: impl Into<crate::error::Text>,
    fix: impl Into<crate::error::Text>,
) -> EngineError {
    EngineError::invalid(message, fix)
}

/// A value as a JavaScript template literal writes it, as the TypeScript messages do.
pub fn js_text(v: Option<&Value>) -> String {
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

/// The column ID a join gives a column it adds: its first key column here, and its name.
pub fn joined_id(left: &str, name: &str) -> String {
    derived_id(left, &format!("join_{name}"))
}

/// Which values can equal each other: integers and numbers are both numbers.
fn family(t: &str) -> &str {
    if t == "integer" { "number" } else { t }
}

/// A key value as a message writes it.
pub fn key_text(v: &Value) -> String {
    match v {
        Value::Number(n) => canonical_number(n.as_f64().unwrap_or(0.0)),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Object(o) => o
            .get("date")
            .or_else(|| o.get("datetime"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        _ => String::new(),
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

/// Checks a join against the working view here and the other dataset's output (validateJoin).
pub fn validate(s: &Value, cols: &[StageColumn], here: &str, other: Option<Other>) -> Result<()> {
    let Some(other) = other else {
        return Err(EngineError::not_found(
            tx!(
                "There is no dataset {} in this project.",
                js_text(s.get("datasetId"))
            ),
            tx!("Choose a listed dataset."),
        ));
    };
    if other.id == here {
        return Err(invalid(
            tx!("A dataset cannot be joined to itself."),
            tx!("Choose another dataset."),
        ));
    }
    let find_there = |id: &str| {
        other.output.iter().find(|c| c.id() == id).ok_or_else(|| {
            EngineError::not_found(
                tx!("{} has no column {} in its output.", other.name, id),
                tx!("Choose a listed column."),
            )
        })
    };
    const PAIR_FIX: &str = "Pair a column here with a column of the other dataset.";
    let keys = match s.get("keys").and_then(Value::as_array) {
        Some(keys) if !keys.is_empty() => keys,
        _ => {
            return Err(invalid(
                tx!("Choose at least one pair of key columns."),
                tx!(PAIR_FIX),
            ));
        }
    };
    let (mut lefts, mut rights) = (HashSet::new(), HashSet::new());
    for k in keys {
        let (Some(left), Some(right)) = (
            k.get("left").and_then(Value::as_str),
            k.get("right").and_then(Value::as_str),
        ) else {
            return Err(invalid(
                tx!("A key pair is not a column here and a column of the other dataset."),
                tx!(PAIR_FIX),
            ));
        };
        let l = find(cols, left)?;
        let r = find_there(right)?;
        if l.typ() == "geometry" {
            return Err(invalid(
                tx!("{} holds geometries, which cannot be matched.", l.name()),
                tx!("Choose another key column."),
            ));
        }
        if r.typ() == "geometry" {
            return Err(invalid(
                tx!(
                    "{} of {} holds geometries, which cannot be matched.",
                    r.name(),
                    other.name
                ),
                tx!("Choose another key column."),
            ));
        }
        if family(l.typ()) != family(r.typ()) {
            return Err(invalid(
                tx!(
                    "{} holds {} values and {} of {} holds {} values: they cannot be matched.",
                    l.name(),
                    type_text(l.typ()),
                    r.name(),
                    other.name,
                    type_text(r.typ())
                ),
                tx!("Change the type of one of them first."),
            ));
        }
        if !lefts.insert(l.id()) {
            return Err(invalid(
                tx!("{} is named twice as a key.", l.name()),
                tx!("Name each key column once."),
            ));
        }
        if !rights.insert(r.id()) {
            return Err(invalid(
                tx!("{} of {} is named twice as a key.", r.name(), other.name),
                tx!("Name each key column once."),
            ));
        }
    }
    let columns = match s.get("columns").and_then(Value::as_array) {
        Some(columns) if !columns.is_empty() => columns,
        _ => {
            return Err(invalid(
                tx!("Choose at least one column to add."),
                tx!("Tick the columns to add."),
            ));
        }
    };
    let first = keys[0]["left"].as_str().unwrap_or_default();
    let (mut added, mut names, mut ids) = (HashSet::new(), HashSet::new(), HashSet::new());
    for a in columns {
        let (Some(column), Some(name)) = (
            a.get("column").and_then(Value::as_str),
            a.get("name").and_then(Value::as_str),
        ) else {
            return Err(invalid(
                tx!("A column to add is not a column of the other dataset and a name."),
                tx!("Tick the columns to add."),
            ));
        };
        let c = find_there(column)?;
        if c.typ() == "geometry" {
            return Err(invalid(
                tx!(
                    "{} of {} holds geometries, which a join does not add.",
                    c.name(),
                    other.name
                ),
                tx!("Add its coordinate columns instead."),
            ));
        }
        if !added.insert(c.id()) {
            return Err(invalid(
                tx!("{} of {} is added twice.", c.name(), other.name),
                tx!("Add each column once."),
            ));
        }
        let name = name.trim();
        if name.is_empty() {
            return Err(invalid(
                tx!("Name the column {} is added as.", c.name()),
                tx!("Type a name for it."),
            ));
        }
        if names.contains(name) || cols.iter().any(|x| x.name() == name) {
            return Err(invalid(
                tx!("There is already a column named {}.", name),
                tx!("Choose another name."),
            ));
        }
        names.insert(name.to_string());
        let id = joined_id(first, name);
        if let Some(clash) = cols.iter().find(|x| x.id() == id) {
            return Err(invalid(
                tx!(
                    "{} would have the same column ID as {}.",
                    name,
                    clash.name()
                ),
                tx!("Choose another name."),
            ));
        }
        if !ids.insert(id) {
            return Err(invalid(
                tx!(
                    "{} would have the same column ID as another column it adds.",
                    name
                ),
                tx!("Choose another name."),
            ));
        }
    }
    Ok(())
}

/// The left key column IDs of a join step, in order.
pub fn left_keys(s: &Value) -> Vec<String> {
    s["keys"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|k| k["left"].as_str().unwrap_or_default().to_string())
        .collect()
}

/// The other output's key and added column IDs of a join step, in order.
pub fn right_columns(s: &Value) -> (Vec<String>, Vec<String>) {
    let keys = s["keys"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|k| k["right"].as_str().unwrap_or_default().to_string())
        .collect();
    let values = s["columns"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|a| a["column"].as_str().unwrap_or_default().to_string())
        .collect();
    (keys, values)
}

fn name_of(a: &Value) -> String {
    a["name"].as_str().unwrap_or_default().trim().to_string()
}

/// The columns a join adds: each the other output's column, with its name and ID here, derived
/// from the first key column here; and the SQL that looks its value up.
pub fn added(s: &Value, join: &Join) -> Vec<(StageColumn, String)> {
    let lefts = left_keys(s);
    let first = lefts.first().cloned().unwrap_or_default();
    let step = &s["id"];
    let condition: Vec<String> = join
        .keys
        .iter()
        .zip(&lefts)
        .map(|(k, l)| format!("j.{} = __b.{}", quote_ident(k), quote_ident(l)))
        .collect();
    s["columns"]
        .as_array()
        .into_iter()
        .flatten()
        .zip(join.columns.iter().zip(&join.values))
        .map(|(a, (source, value))| {
            let name = name_of(a);
            let mut schema: Map<String, Value> =
                source.schema.as_object().cloned().unwrap_or_default();
            schema.remove("derivedFrom");
            schema.insert("id".into(), json!(joined_id(&first, &name)));
            schema.insert("name".into(), json!(name));
            schema.insert(
                "derivedFrom".into(),
                json!({ "column": first, "step": step }),
            );
            let sql = format!(
                "(SELECT j.{} FROM {} j WHERE {})",
                quote_ident(value),
                join.relation,
                condition.join(" AND ")
            );
            (
                StageColumn {
                    schema: Value::Object(schema),
                    kind: source.kind,
                },
                sql,
            )
        })
        .collect()
}

/// A join in plain language (describeJoin), written with `tx!`.
pub fn describe(s: &Value, cols: &[StageColumn], other: Option<&str>) -> Text {
    let on: Vec<String> = left_keys(s)
        .iter()
        .map(|id| {
            cols.iter()
                .find(|c| c.id() == id)
                .map_or_else(|| id.clone(), |c| c.name().to_string())
        })
        .collect();
    let names: Vec<String> = s["columns"]
        .as_array()
        .into_iter()
        .flatten()
        .map(name_of)
        .collect();
    let other = other.map_or_else(|| js_text(s.get("datasetId")), String::from);
    tx!("Join {} on {}: {}", other, on.join(", "), names.join(", "))
}

/// The refusal of an other output that holds a key more than once (readJoin).
pub fn duplicate(other: &str, names: &[String], values: &[Value]) -> EngineError {
    let which: Vec<String> = names
        .iter()
        .zip(values)
        .map(|(n, v)| format!("{n} {}", key_text(v)))
        .collect();
    invalid(
        tx!(
            "{} has more than one row with {}, so a row here could match several.",
            other,
            which.join(", ")
        ),
        tx!(
            "Choose key columns that name one row of {}, or filter it to one row per key first.",
            other
        ),
    )
}

/// The refusal of an other output too large to read (readJoin).
pub fn too_large(other: &str, rows: u64) -> EngineError {
    invalid(
        tx!(
            "The output of {} has {} rows; a join reads at most {}.",
            other,
            rows,
            MAX_ROWS
        ),
        tx!("Filter {} to the rows to join first.", other),
    )
}
