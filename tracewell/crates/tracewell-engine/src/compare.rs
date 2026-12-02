//! Comparisons (FR-AUD-05, SAD decision D-19), as engine/compare.ts makes them: two datasets, two
//! stages of one dataset or two periods side by side, with the same rules in the same order, so
//! both engines give the same answer, text included.

use crate::canonical::{canonical_cell, canonical_json, canonical_number, stringify};
use crate::engine::{Dataset, Engine};
use crate::error::{EngineError, Result};
use crate::import::quote_ident;
use crate::parse::Kind;
use crate::tx;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};

/// The most rows a comparison reads from each side (MAX_COMPARE_ROWS).
pub const MAX_COMPARE_ROWS: u64 = 500_000;
/// The most differences a comparison lists (MAX_DIFFERENCES); it counts them all.
pub const MAX_DIFFERENCES: usize = 1000;
/// The column a totals comparison counts each group's rows in.
pub const ROW_COUNT_COLUMN: &str = "Row count";

struct Column {
    id: String,
    name: String,
    typ: String,
    unit: Value,
}

struct Side<'a> {
    name: &'static str,
    d: &'a Dataset,
    stage: &'static str,
    period: Option<(String, String)>,
    columns: Vec<Column>,
    by_name: HashMap<String, usize>,
    /// The rows compared, in view order, within the period: each row ID and its cells.
    rows: Vec<(u64, Vec<Value>)>,
    /// Every row of the stage, before the period.
    stage_rows: HashSet<u64>,
    /// The side is a resampled output, whose rows are periods, not rows of the dataset.
    resampled: bool,
}

impl Side<'_> {
    fn column(&self, name: &str) -> Option<&Column> {
        self.by_name.get(name).map(|&i| &self.columns[i])
    }

    fn index(&self, name: &str) -> usize {
        self.by_name[name]
    }
}

/// One row of a side as compared: a row, or for totals a group.
struct Entry {
    row: Option<u64>,
    key: Vec<Value>,
    values: Vec<Value>,
}

fn invalid(
    message: impl Into<crate::error::Text>,
    fix: impl Into<crate::error::Text>,
) -> EngineError {
    EngineError::invalid(message, fix)
}

/// A cell as a refusal names it (cellText).
fn cell_text(v: &Value) -> String {
    match v {
        Value::Null => "empty".into(),
        Value::String(s) => s.clone(),
        Value::Number(n) => canonical_number(n.as_f64().unwrap_or(0.0)),
        Value::Bool(b) => b.to_string(),
        Value::Object(o) => o
            .get("date")
            .or_else(|| o.get("datetime"))
            .and_then(Value::as_str)
            .map_or_else(|| "a geometry".to_string(), String::from),
        _ => String::new(),
    }
}

/// The instant a time cell stands for, as UTC text (timeText).
fn time_text(v: &Value) -> Option<String> {
    if let Some(d) = v.get("date").and_then(Value::as_str) {
        return Some(format!("{d}T00:00:00.000Z"));
    }
    v.get("datetime").and_then(Value::as_str).map(String::from)
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        2 if (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400) => {
            29
        }
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// A UTC instant written as YYYY-MM-DDTHH:mm:ss.sssZ naming a real moment (isDateTimeText).
fn is_date_time_text(t: &str) -> bool {
    let b = t.as_bytes();
    let digits = |r: std::ops::Range<usize>| -> Option<u32> {
        b.get(r.clone())
            .filter(|s| s.iter().all(u8::is_ascii_digit))
            .and_then(|_| t[r].parse().ok())
    };
    if b.len() != 24
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
        || b[19] != b'.'
        || b[23] != b'Z'
    {
        return false;
    }
    let parts = (
        digits(0..4),
        digits(5..7),
        digits(8..10),
        digits(11..13),
        digits(14..16),
        digits(17..19),
        digits(20..23),
    );
    let (Some(y), Some(mo), Some(d), Some(h), Some(mi), Some(s), Some(_)) = parts else {
        return false;
    };
    (1..=12).contains(&mo) && d >= 1 && d <= days_in_month(y, mo) && h < 24 && mi < 60 && s < 60
}

fn read_side<'a>(
    engine: &'a Engine,
    name: &'static str,
    raw: &Value,
    cancel: &AtomicBool,
) -> Result<Side<'a>> {
    let d = engine.dataset(&Value::String(
        raw["datasetId"].as_str().unwrap_or("").to_string(),
    ))?;
    let stage = match raw["stage"].as_str() {
        Some("working") => "working",
        Some("output") => "output",
        _ => {
            return Err(invalid(
                tx!(
                    "The {} side's stage is not \"working\" or \"output\".",
                    name
                ),
                tx!("Ask for the 'working' or the 'output' stage."),
            ));
        }
    };
    let stages = d.stages()?;
    let (cols, view, count) = if stage == "output" {
        (&stages.output, d.out_view(), d.output_rows)
    } else {
        (&stages.working, d.view.clone(), d.visible_rows())
    };
    if count > MAX_COMPARE_ROWS {
        return Err(invalid(
            tx!(
                "The {} side has {} rows; a comparison reads at most {} rows a side.",
                name,
                count,
                MAX_COMPARE_ROWS
            ),
            tx!("Compare the output of a filter that keeps fewer rows."),
        ));
    }
    let columns: Vec<Column> = cols
        .iter()
        .map(|c| Column {
            id: c.id().to_string(),
            name: c.schema["name"].as_str().unwrap_or("").to_string(),
            typ: c.schema["type"]["value"].as_str().unwrap_or("").to_string(),
            unit: c.schema["unit"]["value"].clone(),
        })
        .collect();
    let mut period = None;
    let mut time = None;
    if let Some(p) = raw.get("period") {
        let (from, to) = (p["from"].as_str(), p["to"].as_str());
        let (Some(from), Some(to)) = (
            from.filter(|f| is_date_time_text(f)),
            to.filter(|t| is_date_time_text(t)),
        ) else {
            return Err(invalid(
                tx!(
                    "The {} period is not two UTC instants (YYYY-MM-DDTHH:mm:ss.sssZ).",
                    name
                ),
                tx!("Give the period as its first instant and the instant after its end."),
            ));
        };
        if from >= to {
            return Err(invalid(
                tx!("The {} period does not end after it starts.", name),
                tx!("Give an end after the start."),
            ));
        }
        let t = cols.iter().position(|c| {
            c.schema["role"]["value"] == "time"
                && matches!(
                    c.schema["type"]["value"].as_str(),
                    Some("date" | "datetime")
                )
        });
        let Some(t) = t else {
            return Err(invalid(
                tx!(
                    "{} has no date or date-time column with the time role, so it has no periods.",
                    d.name
                ),
                tx!("Set a column's role to time, or compare without a period."),
            ));
        };
        period = Some((from.to_string(), to.to_string()));
        time = Some(t);
    }
    let select: Vec<String> = cols.iter().map(|c| quote_ident(c.id())).collect();
    let sql = format!(
        "SELECT __rid{}{} FROM {} ORDER BY __rid",
        if select.is_empty() { "" } else { ", " },
        select.join(", "),
        quote_ident(&view)
    );
    let kinds: Vec<Kind> = cols.iter().map(|c| c.kind).collect();
    let mut stmt = engine.conn.prepare(&sql)?;
    let mut query = stmt.query([])?;
    let mut rows = Vec::new();
    let mut stage_rows = HashSet::new();
    while let Some(row) = query.next()? {
        let rid: i64 = row.get(0)?;
        let rid = rid as u64;
        stage_rows.insert(rid);
        let mut cells = Vec::with_capacity(kinds.len());
        for (j, kind) in kinds.iter().enumerate() {
            cells.push(Engine::cell(row, j + 1, *kind)?);
        }
        if let (Some(t), Some((from, to))) = (time, &period) {
            match time_text(&cells[t]) {
                Some(at) if at.as_str() >= from.as_str() && at.as_str() < to.as_str() => {}
                _ => continue,
            }
        }
        rows.push((rid, cells));
        if rows.len() % 65_536 == 0 && cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
    }
    let mut by_name = HashMap::new();
    for (i, c) in columns.iter().enumerate() {
        by_name.entry(c.name.clone()).or_insert(i);
    }
    Ok(Side {
        name,
        d,
        stage,
        period,
        columns,
        by_name,
        rows,
        stage_rows,
        resampled: stage == "output" && d.resampled(),
    })
}

fn cancelled() -> EngineError {
    EngineError::new(
        "CANCELLED",
        tx!("The operation was cancelled."),
        tx!("Start the operation again when you are ready."),
    )
}

fn read_key(raw: &Value) -> Result<Vec<String>> {
    let Some(list) = raw.as_array().filter(|a| a.iter().all(Value::is_string)) else {
        return Err(invalid(
            tx!("The key is not a list of column names."),
            tx!("Give the key as the names of columns both sides have, or none."),
        ));
    };
    let key: Vec<String> = list
        .iter()
        .map(|k| k.as_str().unwrap_or("").to_string())
        .collect();
    if let Some((_, twice)) = key
        .iter()
        .enumerate()
        .find(|(i, k)| key.iter().position(|x| x == *k) != Some(*i))
    {
        return Err(invalid(
            tx!("The key names {} more than once.", twice),
            tx!("Name each key column once."),
        ));
    }
    Ok(key)
}

fn key_of(values: &[Value]) -> String {
    canonical_json(&Value::Array(
        values.iter().map(|v| json!(canonical_cell(v))).collect(),
    ))
}

fn row_entries(side: &Side, key: &[String], compared: &[String]) -> Vec<Entry> {
    let key_at: Vec<usize> = key.iter().map(|k| side.index(k)).collect();
    let at: Vec<usize> = compared.iter().map(|n| side.index(n)).collect();
    side.rows
        .iter()
        .map(|(rid, cells)| Entry {
            row: Some(*rid),
            key: key_at.iter().map(|&i| cells[i].clone()).collect(),
            values: at.iter().map(|&i| cells[i].clone()).collect(),
        })
        .collect()
}

/// A side reduced to one entry per key group, in order of first appearance (totalEntries).
fn total_entries(side: &Side, key: &[String], measures: &[String]) -> Vec<Entry> {
    let key_at: Vec<usize> = key.iter().map(|k| side.index(k)).collect();
    let at: Vec<usize> = measures.iter().map(|n| side.index(n)).collect();
    let mut order: Vec<(Vec<Value>, u64, Vec<Option<f64>>)> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for (_, cells) in &side.rows {
        let values: Vec<Value> = key_at.iter().map(|&i| cells[i].clone()).collect();
        let k = key_of(&values);
        let g = *index.entry(k).or_insert_with(|| {
            order.push((values, 0, vec![None; at.len()]));
            order.len() - 1
        });
        let group = &mut order[g];
        group.1 += 1;
        for (m, &i) in at.iter().enumerate() {
            if let Some(v) = cells[i].as_f64().filter(|_| cells[i].is_number()) {
                group.2[m] = Some(group.2[m].unwrap_or(0.0) + v);
            }
        }
    }
    order
        .into_iter()
        .map(|(key, count, sums)| Entry {
            row: None,
            key,
            values: std::iter::once(json!(count))
                .chain(
                    sums.into_iter()
                        .map(|s| s.map_or(Value::Null, |v| json!(v))),
                )
                .collect(),
        })
        .collect()
}

/// The key to entry index of a side, refusing a key that does not identify each row (indexByKey).
fn index_by_key(
    entries: &[Entry],
    side: &str,
    key: &[String],
    unique: bool,
) -> Result<HashMap<String, usize>> {
    let mut index = HashMap::new();
    for (i, e) in entries.iter().enumerate() {
        let k = key_of(&e.key);
        if index.contains_key(&k) {
            if !unique {
                continue;
            }
            let text: Vec<String> = key
                .iter()
                .zip(&e.key)
                .map(|(n, v)| format!("{n} {}", cell_text(v)))
                .collect();
            return Err(invalid(
                tx!(
                    "The key {} does not identify each row on the {} side: {} is on more than one row.",
                    key.join(", "),
                    side,
                    text.join(", ")
                ),
                tx!("Choose key columns that identify each row, or compare totals."),
            ));
        }
        index.insert(k, i);
    }
    Ok(index)
}

fn actor_name(e: Option<&Value>) -> String {
    match e {
        None => "unknown".into(),
        Some(e) if e["actor"]["kind"] == "user" => {
            e["actor"]["name"].as_str().unwrap_or("").to_string()
        }
        Some(e) => format!(
            "system ({})",
            e["actor"]["component"].as_str().unwrap_or("")
        ),
    }
}

/// Why a cell differs, where the project knows: an edit of it on either side (editReasons).
fn edit_reasons(engine: &Engine, sides: [&Side; 2], rows: [u64; 2], column: &str) -> Vec<String> {
    let entries = engine.project().map(|p| p.log.entries()).unwrap_or(&[]);
    let mut why = Vec::new();
    for (side, row) in sides.iter().zip(rows) {
        // A resampled output's rows are periods, not rows of the dataset: no edit is theirs.
        if side.resampled {
            continue;
        }
        let Some(c) = side.column(column) else {
            continue;
        };
        let Some((_, seq)) = side.d.edits.get(&(c.id.clone(), row)) else {
            continue;
        };
        let entry = entries.iter().find(|e| e["seq"].as_u64() == Some(*seq));
        why.push(format!(
            "Edited on the {} in entry {seq} by {}: {}.",
            side.name,
            actor_name(entry),
            stringify(&json!(
                entry.and_then(|e| e["reason"].as_str()).unwrap_or("")
            ))
        ));
    }
    why
}

/// Why a row of one dataset is on one side only: the other side's filters, or its period.
fn missing_reason(other: &Side, row: u64) -> Vec<String> {
    if !other.stage_rows.contains(&row) {
        return vec!["Left out of the output by its filters.".into()];
    }
    if other.period.is_some() {
        vec![format!("Outside the {} period.", other.name)]
    } else {
        Vec::new()
    }
}

fn describe_side(side: &Side, rows: usize) -> Value {
    json!({
        "datasetId": side.d.id,
        "name": side.d.name,
        "stage": side.stage,
        "period": side.period.as_ref().map_or(Value::Null, |(from, to)| json!({ "from": from, "to": to })),
        "rows": rows,
    })
}

fn describe(c: Option<&Column>) -> Value {
    c.map_or(Value::Null, |c| json!({ "type": c.typ, "unit": c.unit }))
}

fn numeric(c: Option<&Column>) -> bool {
    c.is_some_and(|c| c.typ == "number" || c.typ == "integer")
}

/// Compares two sides as the request says (compareDatasets). Result: Comparison.
pub fn compare(engine: &Engine, req: &Value, cancel: &AtomicBool) -> Result<Value> {
    let key = read_key(&req["key"])?;
    let totals = match req.get("totals") {
        None => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => {
            return Err(invalid(
                tx!("The totals option is not true or false."),
                tx!("Ask for totals with true, or rows with false."),
            ));
        }
    };
    let left = read_side(engine, "left", &req["left"], cancel)?;
    let right = read_side(engine, "right", &req["right"], cancel)?;
    for k in &key {
        for side in [&left, &right] {
            if side.column(k).is_none() {
                return Err(invalid(
                    tx!("The key column {} is not on the {} side.", k, side.name),
                    tx!("Choose key columns both sides have."),
                ));
            }
        }
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(cancelled());
    }

    let mut left_names: Vec<String> = Vec::new();
    for c in &left.columns {
        if !left_names.contains(&c.name) {
            left_names.push(c.name.clone());
        }
    }
    let (compared, mut columns): (Vec<String>, Vec<Value>) = if totals {
        let mut compared = vec![ROW_COUNT_COLUMN.to_string()];
        compared.extend(
            left_names
                .iter()
                .filter(|n| {
                    !key.contains(n)
                        && n.as_str() != ROW_COUNT_COLUMN
                        && numeric(left.column(n))
                        && numeric(right.column(n))
                })
                .cloned(),
        );
        let count = json!({ "type": "integer", "unit": null });
        let columns = key
            .iter()
            .chain(&compared)
            .map(|n| {
                let row_count = n == ROW_COUNT_COLUMN && !key.contains(n);
                json!({
                    "name": n,
                    "left": if row_count { count.clone() } else { describe(left.column(n)) },
                    "right": if row_count { count.clone() } else { describe(right.column(n)) },
                    "differing": 0,
                })
            })
            .collect();
        (compared, columns)
    } else {
        let mut names = left_names.clone();
        for c in &right.columns {
            if !names.contains(&c.name) {
                names.push(c.name.clone());
            }
        }
        let compared = names
            .iter()
            .filter(|n| left.column(n).is_some() && right.column(n).is_some() && !key.contains(n))
            .cloned()
            .collect();
        let columns = names
            .iter()
            .map(|n| {
                json!({
                    "name": n,
                    "left": describe(left.column(n)),
                    "right": describe(right.column(n)),
                    "differing": 0,
                })
            })
            .collect();
        (compared, columns)
    };

    let (lefts, rights) = if totals {
        (
            total_entries(&left, &key, &compared[1..]),
            total_entries(&right, &key, &compared[1..]),
        )
    } else {
        (
            row_entries(&left, &key, &compared),
            row_entries(&right, &key, &compared),
        )
    };
    if cancel.load(Ordering::Relaxed) {
        return Err(cancelled());
    }
    let matched_by = match (totals, key.is_empty()) {
        (true, false) | (false, false) => "key",
        (true, true) => "total",
        (false, true) if left.d.id == right.d.id && !left.resampled && !right.resampled => "row",
        (false, true) => "position",
    };

    let partner: Vec<Option<usize>> = match matched_by {
        "key" | "total" => {
            index_by_key(&lefts, "left", &key, !totals)?;
            let right_index = index_by_key(&rights, "right", &key, !totals)?;
            lefts
                .iter()
                .map(|e| right_index.get(&key_of(&e.key)).copied())
                .collect()
        }
        "row" => {
            let right_index: HashMap<u64, usize> = rights
                .iter()
                .enumerate()
                .filter_map(|(i, e)| e.row.map(|r| (r, i)))
                .collect();
            lefts
                .iter()
                .map(|e| e.row.and_then(|r| right_index.get(&r).copied()))
                .collect()
        }
        _ => (0..lefts.len())
            .map(|i| (i < rights.len()).then_some(i))
            .collect(),
    };

    let mut differences: Vec<Value> = Vec::new();
    let mut counts: HashMap<String, u64> = HashMap::new();
    let (mut changed_cells, mut matched, mut only_left, mut only_right, mut listed) =
        (0u64, 0u64, 0u64, 0u64, 0usize);
    let mut list = |d: Value| {
        listed += 1;
        if differences.len() < MAX_DIFFERENCES {
            differences.push(d);
        }
    };
    let row_json = |r: Option<u64>| r.map_or(Value::Null, |r| json!(r));
    let mut taken = HashSet::new();
    for (i, e) in lefts.iter().enumerate() {
        let Some(j) = partner[i] else {
            only_left += 1;
            let why = if matched_by == "row" {
                missing_reason(&right, e.row.unwrap_or(0))
            } else {
                Vec::new()
            };
            list(json!({
                "kind": "only_left", "key": e.key, "leftRow": row_json(e.row), "rightRow": null,
                "column": null, "left": null, "right": null, "why": why,
            }));
            continue;
        };
        taken.insert(j);
        matched += 1;
        let other = &rights[j];
        for (m, n) in compared.iter().enumerate() {
            let (a, b) = (&e.values[m], &other.values[m]);
            if canonical_cell(a) == canonical_cell(b) {
                continue;
            }
            changed_cells += 1;
            *counts.entry(n.clone()).or_default() += 1;
            let why = if totals {
                Vec::new()
            } else {
                edit_reasons(
                    engine,
                    [&left, &right],
                    [e.row.unwrap_or(0), other.row.unwrap_or(0)],
                    n,
                )
            };
            list(json!({
                "kind": "changed", "key": e.key, "leftRow": row_json(e.row), "rightRow": row_json(other.row),
                "column": n, "left": a, "right": b, "why": why,
            }));
        }
    }
    for (j, e) in rights.iter().enumerate() {
        if taken.contains(&j) {
            continue;
        }
        only_right += 1;
        let why = if matched_by == "row" {
            missing_reason(&left, e.row.unwrap_or(0))
        } else {
            Vec::new()
        };
        list(json!({
            "kind": "only_right", "key": e.key, "leftRow": null, "rightRow": row_json(e.row),
            "column": null, "left": null, "right": null, "why": why,
        }));
    }
    for c in &mut columns {
        let n = c["name"].as_str().unwrap_or("").to_string();
        c["differing"] = json!(counts.get(&n).copied().unwrap_or(0));
    }

    let mut summary = Vec::new();
    summary.push(match (totals, matched_by) {
        (true, _) if !key.is_empty() => format!("Totals per {}.", key.join(", ")),
        (true, _) => "Totals of each side.".to_string(),
        (false, "key") => format!("Rows matched by {}.", key.join(", ")),
        (false, "row") => format!("Rows matched as the same rows of {}.", left.d.name),
        _ => "Rows matched by position.".to_string(),
    });
    summary.push(format!(
        "{matched} matched, {only_left} only on the left, {only_right} only on the right."
    ));
    let differing: Vec<String> = columns
        .iter()
        .filter(|c| c["differing"].as_u64().unwrap_or(0) > 0)
        .map(|c| format!("{} ({})", c["name"].as_str().unwrap_or(""), c["differing"]))
        .collect();
    summary.push(if changed_cells == 0 {
        "No values differ.".to_string()
    } else {
        format!("{changed_cells} values differ: {}.", differing.join(", "))
    });
    let only = |side: &str| -> Vec<String> {
        columns
            .iter()
            .filter(|c| c[side].is_null())
            .map(|c| c["name"].as_str().unwrap_or("").to_string())
            .collect()
    };
    let (only_left_columns, only_right_columns) = (only("right"), only("left"));
    if !only_left_columns.is_empty() {
        summary.push(format!(
            "Only on the left: {}.",
            only_left_columns.join(", ")
        ));
    }
    if !only_right_columns.is_empty() {
        summary.push(format!(
            "Only on the right: {}.",
            only_right_columns.join(", ")
        ));
    }
    for c in &columns {
        let (l, r) = (&c["left"], &c["right"]);
        if l.is_null() || r.is_null() {
            continue;
        }
        let name = c["name"].as_str().unwrap_or("");
        if l["unit"] != r["unit"] {
            summary.push(format!(
                "{name} is in {} on the left and {} on the right.",
                l["unit"].as_str().unwrap_or("no unit"),
                r["unit"].as_str().unwrap_or("no unit")
            ));
        }
        if l["type"] != r["type"] {
            summary.push(format!(
                "{name} is {} on the left and {} on the right.",
                l["type"].as_str().unwrap_or(""),
                r["type"].as_str().unwrap_or("")
            ));
        }
    }
    if listed > MAX_DIFFERENCES {
        summary.push(format!(
            "The first {MAX_DIFFERENCES} differences are listed."
        ));
    }

    Ok(json!({
        "left": describe_side(&left, lefts.len()),
        "right": describe_side(&right, rights.len()),
        "key": key,
        "totals": totals,
        "matchedBy": matched_by,
        "columns": columns,
        "matched": matched,
        "onlyLeft": only_left,
        "onlyRight": only_right,
        "changedCells": changed_cells,
        "differences": differences,
        "truncated": listed > MAX_DIFFERENCES,
        "summary": summary,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_instants_and_names_cells_as_the_typescript_code_does() {
        assert!(is_date_time_text("2026-02-28T23:59:59.999Z"));
        assert!(!is_date_time_text("2026-02-29T00:00:00.000Z"));
        assert!(is_date_time_text("2024-02-29T00:00:00.000Z"));
        assert!(!is_date_time_text("2026-01-01T24:00:00.000Z"));
        assert!(!is_date_time_text("2026-01-01"));
        assert_eq!(cell_text(&json!(null)), "empty");
        assert_eq!(cell_text(&json!(1.5)), "1.5");
        assert_eq!(cell_text(&json!({ "date": "2026-01-01" })), "2026-01-01");
        assert_eq!(
            time_text(&json!({ "date": "2026-01-01" })).as_deref(),
            Some("2026-01-01T00:00:00.000Z")
        );
        assert_eq!(key_of(&[json!("A"), json!(1)]), r#"["s:A","n:1"]"#);
        assert!(read_key(&json!(["a", "a"])).is_err());
        assert!(read_key(&json!("a")).is_err());
    }
}
