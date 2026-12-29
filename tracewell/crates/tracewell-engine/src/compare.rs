//! Comparisons (FR-AUD-05, SAD decision D-19), as engine/compare.ts makes them: two datasets, two
//! stages of one dataset or two periods side by side, column by column or, within a tolerance, by
//! pairs of number columns (decision D-51; compared_values.rs has the arithmetic), one of whose
//! differences may be split by the others it is the product of (D-55; compared_split.rs), with the
//! same rules in the same order, so both engines give the same answer, text included.

use crate::canonical::{canonical_cell, canonical_json, canonical_number, stringify};
use crate::checks::type_text;
use crate::compared_basis::{Basis, combustion_lines};
use crate::compared_groups::GroupTallies;
use crate::compared_split::{SplitOf, SplitRow, check_split, read_split, split_row, split_summary};
use crate::compared_values::{
    CheckedPair, ColumnPair, Readings, ReadingsAt, SideColumn, Tally, agrees, check_pair, finite,
    is_partial, percent_of, read_values, reading_reasons, side_text, together, tolerance_text,
};
use crate::engine::{Dataset, Engine, conventions_of};
use crate::error::{EngineError, Result, Text};
use crate::import::quote_ident;
use crate::parse::Kind;
use crate::resample::add_days;
use crate::tx;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};

/// The most rows a comparison reads from each side (MAX_COMPARE_ROWS).
pub const MAX_COMPARE_ROWS: u64 = 500_000;
/// The most differences a comparison lists (MAX_DIFFERENCES); it counts them all.
pub const MAX_DIFFERENCES: usize = 1000;
/// The most values of one key column a comparison gives the figures of (MAX_COMPARED_GROUPS).
pub const MAX_COMPARED_GROUPS: usize = 1000;
/// The column a totals comparison counts each group's rows in.
pub const ROW_COUNT_COLUMN: &str = "Row count";

struct Side<'a> {
    name: &'static str,
    d: &'a Dataset,
    stage: &'static str,
    period: Option<(String, String)>,
    columns: Vec<SideColumn>,
    by_name: HashMap<String, usize>,
    /// The rows compared, in view order, within the period: each row ID and its cells.
    rows: Vec<(u64, Vec<Value>)>,
    /// Every row of the stage, before the period.
    stage_rows: HashSet<u64>,
    /// The side is a resampled output, whose rows are periods, not rows of the dataset.
    resampled: bool,
}

impl Side<'_> {
    fn column(&self, name: &str) -> Option<&SideColumn> {
        self.by_name.get(name).map(|&i| &self.columns[i])
    }

    /// The resample step whose periods this side's rows are.
    fn resample(&self) -> Option<&Value> {
        self.resampled
            .then(|| self.d.steps.iter().find(|s| s["kind"] == "resample"))
            .flatten()
    }

    /// The first column of each name, in order.
    fn named(&self) -> impl Iterator<Item = &SideColumn> {
        self.columns
            .iter()
            .enumerate()
            .filter(|(i, c)| self.by_name[&c.name] == *i)
            .map(|(_, c)| c)
    }
}

/// The columns of each side that identify its rows together (KeyColumn).
struct KeyColumn {
    left: SideColumn,
    right: SideColumn,
    /// One side holds dates and the other date-times: a date is then read as its midnight UTC.
    instants: bool,
}

/// How a cell is read as it is compared: as it is, or for a pair of values as a number, the left's
/// in the right's unit.
#[derive(Clone, Copy)]
enum Take<'a> {
    AsItIs,
    Number,
    Converted(&'a CheckedPair),
}

/// A column of one side as it is compared (Read): its place in the side's columns, how its cells
/// are read, and what is behind the values of a resampled side.
struct Read<'a> {
    at: usize,
    take: Take<'a>,
    readings: Option<ReadingsAt>,
}

impl Read<'_> {
    fn value(&self, cells: &[Value]) -> Value {
        let cell = &cells[self.at];
        let number = |f: &dyn Fn(f64) -> Option<f64>| {
            json!(cell.as_f64().filter(|_| cell.is_number()).and_then(f))
        };
        match self.take {
            Take::AsItIs => cell.clone(),
            Take::Number => number(&finite),
            Take::Converted(pair) => number(&|v| pair.convert(v)),
        }
    }
}

/// Two columns compared (Compared): their place in the answer's columns, the left's name, and how
/// each side is read; None for the row count of totals.
struct Compared<'a> {
    at: usize,
    name: String,
    reads: Option<[Read<'a>; 2]>,
}

/// One row of a side as compared: a row, or for totals a group. `readings` are of a pair of values
/// only, and empty otherwise.
struct Entry {
    row: Option<u64>,
    key: Vec<Value>,
    values: Vec<Value>,
    readings: Vec<Option<Readings>>,
}

impl Entry {
    fn behind(&self, i: usize) -> Option<Readings> {
        self.readings.get(i).copied().flatten()
    }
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
                    side_text(name)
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
                side_text(name),
                count,
                MAX_COMPARE_ROWS
            ),
            tx!("Compare the output of a filter that keeps fewer rows."),
        ));
    }
    let columns: Vec<SideColumn> = cols
        .iter()
        .map(|c| SideColumn {
            id: c.id().to_string(),
            name: c.schema["name"].as_str().unwrap_or("").to_string(),
            typ: c.schema["type"]["value"].as_str().unwrap_or("").to_string(),
            unit: c.schema["unit"]["value"].as_str().map(String::from),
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
                    side_text(name)
                ),
                tx!("Give the period as its first instant and the instant after its end."),
            ));
        };
        if from >= to {
            return Err(invalid(
                tx!(
                    "The {} period does not end after it starts.",
                    side_text(name)
                ),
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

/// The key as pairs of names (readKey): a name alone stands for a column both sides have.
fn read_key(raw: &Value) -> Result<Vec<ColumnPair>> {
    let pair_of = |k: &Value| -> Option<ColumnPair> {
        if let Some(name) = k.as_str() {
            return Some(ColumnPair {
                left: name.into(),
                right: name.into(),
            });
        }
        let name = |side: &str| k.get(side).and_then(Value::as_str).map(String::from);
        Some(ColumnPair {
            left: name("left")?,
            right: name("right")?,
        })
    };
    let key: Option<Vec<ColumnPair>> = raw
        .as_array()
        .and_then(|list| list.iter().map(pair_of).collect());
    let Some(key) = key else {
        return Err(invalid(
            tx!("The key is not a list of column names."),
            tx!(
                "Give the key as the names of columns both sides have, as pairs of a left and a right name, or none."
            ),
        ));
    };
    for side in ["left", "right"] {
        let names: Vec<&str> = key.iter().map(|k| k.side(side)).collect();
        if let Some(twice) = names
            .iter()
            .enumerate()
            .find(|(i, n)| names.iter().position(|x| x == *n) != Some(*i))
            .map(|(_, n)| *n)
        {
            return Err(invalid(
                tx!("The key names {} more than once.", twice),
                tx!("Name each key column once."),
            ));
        }
    }
    Ok(key)
}

/// What a key column's values are matched as (familyOf): numbers, dates and times, or the type
/// itself.
fn family_of(typ: &str) -> &str {
    match typ {
        "integer" => "number",
        "datetime" => "date",
        other => other,
    }
}

/// The key's columns on both sides (keyColumns), refused when a side has none of that name or no
/// row could match.
fn key_columns(key: &[ColumnPair], left: &Side, right: &Side) -> Result<Vec<KeyColumn>> {
    key.iter()
        .map(|k| {
            let find = |side: &Side| -> Result<SideColumn> {
                let name = k.side(side.name);
                side.column(name).cloned().ok_or_else(|| {
                    invalid(
                        tx!(
                            "The key column {} is not on the {} side.",
                            name,
                            side_text(side.name)
                        ),
                        tx!("Choose key columns both sides have."),
                    )
                })
            };
            let (l, r) = (find(left)?, find(right)?);
            if family_of(&l.typ) != family_of(&r.typ) {
                return Err(invalid(
                    tx!(
                        "The key column {} holds {} values on the left and {} {} values on the right, so no row would match.",
                        l.name,
                        type_text(&l.typ),
                        r.name,
                        type_text(&r.typ)
                    ),
                    tx!(
                        "Choose key columns that hold the same kind of value, or change the type of one of them."
                    ),
                ));
            }
            let instants = l.typ != r.typ && family_of(&l.typ) == "date";
            Ok(KeyColumn {
                left: l,
                right: r,
                instants,
            })
        })
        .collect()
}

/// A key's columns as a message names them (keyText).
fn key_text(key: &[ColumnPair]) -> String {
    key.iter()
        .map(|k| {
            if k.left == k.right {
                k.left.clone()
            } else {
                format!("{} = {}", k.left, k.right)
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn key_of(values: &[Value]) -> String {
    canonical_json(&Value::Array(
        values.iter().map(|v| json!(canonical_cell(v))).collect(),
    ))
}

/// Where a side's key columns are, and whether each is read as an instant.
fn key_places(side: &Side, key: &[KeyColumn]) -> Vec<(usize, bool)> {
    key.iter()
        .map(|k| {
            let c = if side.name == "left" {
                &k.left
            } else {
                &k.right
            };
            (side.by_name[&c.name], k.instants)
        })
        .collect()
}

/// A row's key values, as the other side's are matched with them (keyValues).
fn key_values(places: &[(usize, bool)], cells: &[Value]) -> Vec<Value> {
    places
        .iter()
        .map(|&(i, instant)| match cells[i].get("date") {
            Some(d) if instant => {
                json!({ "datetime": format!("{}T00:00:00.000Z", d.as_str().unwrap_or_default()) })
            }
            _ => cells[i].clone(),
        })
        .collect()
}

/// Each row of a side as an entry (rowEntries): its key values, and its values as they are
/// compared.
fn row_entries(side: &Side, key: &[KeyColumn], reads: &[&Read]) -> Vec<Entry> {
    let places = key_places(side, key);
    let any = reads.iter().any(|c| c.readings.is_some());
    side.rows
        .iter()
        .map(|(rid, cells)| Entry {
            row: Some(*rid),
            key: key_values(&places, cells),
            values: reads.iter().map(|c| c.value(cells)).collect(),
            readings: if any {
                reads
                    .iter()
                    .map(|c| c.readings.as_ref().map(|r| r.read(|c| cells[c].clone())))
                    .collect()
            } else {
                Vec::new()
            },
        })
        .collect()
}

/// A side reduced to one entry per key group, in order of first appearance (totalEntries): the
/// sums of its compared columns, after its row count when `counted`.
fn total_entries(side: &Side, key: &[KeyColumn], reads: &[&Read], counted: bool) -> Vec<Entry> {
    struct Group {
        key: Vec<Value>,
        count: u64,
        sums: Vec<Option<f64>>,
        readings: Vec<Option<Readings>>,
    }
    let places = key_places(side, key);
    let mut groups: Vec<Group> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for (_, cells) in &side.rows {
        let values = key_values(&places, cells);
        let at = *index.entry(key_of(&values)).or_insert_with(|| {
            groups.push(Group {
                key: values,
                count: 0,
                sums: vec![None; reads.len()],
                readings: vec![None; reads.len()],
            });
            groups.len() - 1
        });
        let g = &mut groups[at];
        g.count += 1;
        for (i, c) in reads.iter().enumerate() {
            let v = c.value(cells);
            if let Some(v) = v.as_f64().filter(|_| v.is_number()) {
                g.sums[i] = Some(g.sums[i].unwrap_or(0.0) + v);
            }
            if let Some(r) = &c.readings {
                g.readings[i] = Some(together(g.readings[i], r.read(|c| cells[c].clone())));
            }
        }
    }
    groups
        .into_iter()
        .map(|g| {
            let count = counted.then(|| json!(g.count));
            Entry {
                row: None,
                key: g.key,
                values: count
                    .into_iter()
                    .chain(g.sums.into_iter().map(|s| json!(s.and_then(finite))))
                    .collect(),
                readings: if counted { Vec::new() } else { g.readings },
            }
        })
        .collect()
}

/// The key to entry index of a side, refusing a key that does not identify each row (indexByKey).
fn index_by_key(
    entries: &[Entry],
    side: &str,
    key: &[ColumnPair],
    unique: bool,
) -> Result<HashMap<String, usize>> {
    let mut index = HashMap::new();
    for (i, e) in entries.iter().enumerate() {
        let k = key_of(&e.key);
        if index.contains_key(&k) {
            if !unique {
                continue;
            }
            let names: Vec<&str> = key.iter().map(|n| n.side(side)).collect();
            let text: Vec<String> = names
                .iter()
                .zip(&e.key)
                .map(|(n, v)| format!("{n} {}", cell_text(v)))
                .collect();
            return Err(invalid(
                tx!(
                    "The key {} does not identify each row on the {} side: {} is on more than one row.",
                    names.join(", "),
                    side_text(side),
                    text.join(", ")
                ),
                tx!("Choose key columns that identify each row, or compare totals."),
            ));
        }
        index.insert(k, i);
    }
    Ok(index)
}

fn actor_name(e: Option<&Value>) -> Text {
    match e {
        None => tx!("unknown"),
        Some(e) if e["actor"]["kind"] == "user" => {
            Text::from(e["actor"]["name"].as_str().unwrap_or(""))
        }
        Some(e) => tx!(
            "system ({})",
            e["actor"]["component"].as_str().unwrap_or("")
        ),
    }
}

/// Why a cell differs, where the project knows: an edit of it on either side (editReasons).
fn edit_reasons(
    engine: &Engine,
    sides: [&Side; 2],
    rows: [Option<u64>; 2],
    c: &Compared,
) -> Vec<Text> {
    let entries = engine.project().map(|p| p.log.entries()).unwrap_or(&[]);
    let mut why = Vec::new();
    let Some(reads) = &c.reads else {
        return why;
    };
    for (i, side) in sides.into_iter().enumerate() {
        // A resampled output's rows are periods, not rows of the dataset: no edit is theirs.
        let (false, Some(row)) = (side.resampled, rows[i]) else {
            continue;
        };
        let column = &side.columns[reads[i].at];
        let Some((_, seq)) = side.d.edits.get(&(column.id.clone(), row)) else {
            continue;
        };
        let entry = entries.iter().find(|e| e["seq"].as_u64() == Some(*seq));
        why.push(tx!(
            "Edited on the {} in entry {} by {}: {}.",
            side_text(side.name),
            seq,
            actor_name(entry),
            stringify(&json!(
                entry.and_then(|e| e["reason"].as_str()).unwrap_or("")
            ))
        ));
    }
    why
}

/// Why a row of one dataset is on one side only: the other side's filters, or its period
/// (missingReason).
fn missing_reason(other: &Side, row: Option<u64>) -> Vec<Text> {
    if !row.is_some_and(|r| other.stage_rows.contains(&r)) {
        return vec![tx!("Left out of the output by its filters.")];
    }
    if other.period.is_some() {
        vec![tx!("Outside the {} period.", side_text(other.name))]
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

fn describe(c: Option<&SideColumn>) -> Value {
    c.map_or(
        Value::Null,
        |c| json!({ "name": c.name, "type": c.typ, "unit": c.unit }),
    )
}

/// The answer's columns as they are added, each with the matched rows whose values differ.
#[derive(Default)]
struct Columns(Vec<(Option<SideColumn>, Option<SideColumn>, u64)>);

impl Columns {
    /// Adds a column and gives its place (put).
    fn put(&mut self, left: Option<&SideColumn>, right: Option<&SideColumn>) -> usize {
        self.0.push((left.cloned(), right.cloned(), 0));
        self.0.len() - 1
    }

    fn name(&self, at: usize) -> &str {
        let (l, r, _) = &self.0[at];
        l.as_ref().or(r.as_ref()).map_or("", |c| c.name.as_str())
    }

    fn json(&self) -> Vec<Value> {
        self.0
            .iter()
            .enumerate()
            .map(|(i, (l, r, differing))| {
                json!({
                    "name": self.name(i),
                    "left": describe(l.as_ref()),
                    "right": describe(r.as_ref()),
                    "differing": differing,
                })
            })
            .collect()
    }
}

/// The differences listed, all of them counted.
#[derive(Default)]
struct Listed {
    differences: Vec<Value>,
    count: usize,
}

/// A difference before its reasons are written out.
struct Difference<'a> {
    kind: &'static str,
    key: &'a [Value],
    rows: [Option<u64>; 2],
    column: Option<&'a str>,
    left: Value,
    right: Value,
    pair: Option<usize>,
    difference: Option<f64>,
    percent: Option<f64>,
    split: Option<Value>,
}

impl<'a> Difference<'a> {
    /// A row of its own, or a matched one, before anything is said of its values.
    fn of(kind: &'static str, key: &'a [Value], rows: [Option<u64>; 2]) -> Difference<'a> {
        Difference {
            kind,
            key,
            rows,
            column: None,
            left: Value::Null,
            right: Value::Null,
            pair: None,
            difference: None,
            percent: None,
            split: None,
        }
    }
}

impl Listed {
    fn add(&mut self, d: Difference, why: impl FnOnce() -> Vec<Text>) {
        self.count += 1;
        if self.differences.len() >= MAX_DIFFERENCES {
            return;
        }
        let why = why();
        self.differences.push(json!({
            "kind": d.kind,
            "key": d.key,
            "leftRow": d.rows[0],
            "rightRow": d.rows[1],
            "column": d.column,
            "left": d.left,
            "right": d.right,
            "pair": d.pair,
            "difference": d.difference,
            "percent": d.percent,
            "split": d.split,
            "why": why.iter().map(|w| w.text.as_str()).collect::<Vec<_>>(),
            "whyText": why.iter().map(Text::json).collect::<Vec<_>>(),
        }));
    }
}

/// The tallies of the pairs of values, and of the split of one: all rows together, and by each key
/// column.
struct Tallies {
    all: Vec<Tally>,
    split: Option<SplitOf>,
    groups: Vec<GroupTallies>,
}

impl Tallies {
    fn add(&mut self, e: &Entry, i: usize, values: [Option<f64>; 2], agree: bool, partial: bool) {
        let [a, b] = values;
        self.all[i].add(a, b, agree, partial);
        for (k, g) in self.groups.iter_mut().enumerate() {
            g.add(&e.key[k], i, a, b, agree, partial);
        }
    }

    /// A matched row split, or None for one that lacks a factor on a side.
    fn add_split(&mut self, e: &Entry, row: Option<&SplitRow>) {
        if let Some(split) = &mut self.split {
            split.add(row);
        }
        for (k, g) in self.groups.iter_mut().enumerate() {
            g.add_split(&e.key[k], row);
        }
    }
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
    let wanted = read_values(req.get("values"))?;
    let asked = read_split(req.get("split"), wanted.as_ref().map_or(0, Vec::len))?;
    let left = read_side(engine, "left", &req["left"], cancel)?;
    let right = read_side(engine, "right", &req["right"], cancel)?;
    let keys = key_columns(&key, &left, &right)?;
    let by_pairs = wanted.is_some();
    let pairs: Vec<CheckedPair> = wanted
        .unwrap_or_default()
        .iter()
        .map(|p| {
            check_pair(
                p,
                totals,
                left.column(&p.names.left),
                right.column(&p.names.right),
            )
        })
        .collect::<Result<_>>()?;
    let project = engine.project()?;
    let burned = combustion_lines(
        &Basis::of(left.d, left.stage, conventions_of(project, left.d))?,
        &Basis::of(right.d, right.stage, conventions_of(project, right.d))?,
        &pairs,
    )?;
    let split = asked.map(|s| check_split(s, &pairs, totals)).transpose()?;
    let factors = split.as_ref().map(|s| s.places.by.len());
    let check_cancelled = || {
        if cancel.load(Ordering::Relaxed) {
            Err(cancelled())
        } else {
            Ok(())
        }
    };
    check_cancelled()?;

    // The columns: the left's in order, then those only the right has; for totals the key, the row
    // count and the number columns both sides have; for pairs of values the key and the pairs.
    let mut columns = Columns::default();
    let mut compared: Vec<Compared> = Vec::new();
    let as_it_is = |l: &SideColumn, r: &SideColumn| {
        let read = |at: usize| Read {
            at,
            take: Take::AsItIs,
            readings: None,
        };
        Some([read(left.by_name[&l.name]), read(right.by_name[&r.name])])
    };
    let key_left: HashMap<&str, &str> = key
        .iter()
        .map(|k| (k.left.as_str(), k.right.as_str()))
        .collect();
    let key_right: HashSet<&str> = key.iter().map(|k| k.right.as_str()).collect();
    // The right's column that a left column goes with, cell by cell.
    let partner_of = |name: &str| {
        (!key_right.contains(name))
            .then(|| right.column(name))
            .flatten()
    };
    let counted = totals && !by_pairs;
    if totals || by_pairs {
        for k in &keys {
            columns.put(Some(&k.left), Some(&k.right));
        }
    }
    if counted {
        let rows = SideColumn {
            id: ROW_COUNT_COLUMN.into(),
            name: ROW_COUNT_COLUMN.into(),
            typ: "integer".into(),
            unit: None,
        };
        compared.push(Compared {
            at: columns.put(Some(&rows), Some(&rows)),
            name: ROW_COUNT_COLUMN.into(),
            reads: None,
        });
    }
    if by_pairs {
        for p in &pairs {
            compared.push(Compared {
                at: columns.put(Some(&p.left), Some(&p.right)),
                name: p.left.name.clone(),
                reads: Some([
                    Read {
                        at: left.by_name[&p.left.name],
                        take: Take::Converted(p),
                        readings: ReadingsAt::of(left.resample(), &left.columns, &p.left),
                    },
                    Read {
                        at: right.by_name[&p.right.name],
                        take: Take::Number,
                        readings: ReadingsAt::of(right.resample(), &right.columns, &p.right),
                    },
                ]),
            });
        }
    } else if totals {
        let numeric = |c: &SideColumn| c.typ == "number" || c.typ == "integer";
        for c in left.named() {
            let Some(other) = partner_of(&c.name).filter(|o| numeric(o) && numeric(c)) else {
                continue;
            };
            if key_left.contains_key(c.name.as_str()) || c.name == ROW_COUNT_COLUMN {
                continue;
            }
            compared.push(Compared {
                at: columns.put(Some(c), Some(other)),
                name: c.name.clone(),
                reads: as_it_is(c, other),
            });
        }
    } else {
        let mut used = key_right.clone();
        for c in left.named() {
            let keyed = key_left.get(c.name.as_str());
            let other = match keyed {
                None => partner_of(&c.name),
                Some(name) => right.column(name),
            };
            let at = columns.put(Some(c), other);
            let Some(other) = other else {
                continue;
            };
            used.insert(other.name.as_str());
            if keyed.is_none() {
                compared.push(Compared {
                    at,
                    name: c.name.clone(),
                    reads: as_it_is(c, other),
                });
            }
        }
        for c in right.named() {
            if !used.contains(c.name.as_str()) {
                columns.put(None, Some(c));
            }
        }
    }

    let entries_of = |side: &Side, i: usize| -> Vec<Entry> {
        let reads: Vec<&Read> = compared
            .iter()
            .filter_map(|c| c.reads.as_ref().map(|r| &r[i]))
            .collect();
        if totals {
            total_entries(side, &keys, &reads, counted)
        } else {
            row_entries(side, &keys, &reads)
        }
    };
    let (lefts, rights) = (entries_of(&left, 0), entries_of(&right, 1));
    check_cancelled()?;
    let matched_by = match (totals, key.is_empty()) {
        (_, false) => "key",
        (true, true) => "total",
        (false, true) if left.d.id == right.d.id && !left.resampled && !right.resampled => "row",
        (false, true) => "position",
    };

    // Which right entry each left entry matches.
    let mut right_index: HashMap<String, usize> = HashMap::new();
    let partner: Vec<Option<usize>> = match matched_by {
        "key" | "total" => {
            index_by_key(&lefts, "left", &key, !totals)?;
            right_index = index_by_key(&rights, "right", &key, !totals)?;
            lefts
                .iter()
                .map(|e| right_index.get(&key_of(&e.key)).copied())
                .collect()
        }
        "row" => {
            let by_row: HashMap<u64, usize> = rights
                .iter()
                .enumerate()
                .filter_map(|(i, e)| e.row.map(|r| (r, i)))
                .collect();
            lefts
                .iter()
                .map(|e| e.row.and_then(|r| by_row.get(&r).copied()))
                .collect()
        }
        _ => (0..lefts.len())
            .map(|i| (i < rights.len()).then_some(i))
            .collect(),
    };
    check_cancelled()?;

    let mut tallies = Tallies {
        all: vec![Tally::default(); pairs.len()],
        split: factors.map(SplitOf::new),
        groups: if by_pairs {
            keys.iter()
                .enumerate()
                .map(|(i, k)| {
                    GroupTallies::new(
                        lefts.iter().chain(&rights).map(|e| &e.key[i]),
                        matches!(family_of(&k.left.typ), "number" | "date"),
                        pairs.len(),
                        factors,
                        MAX_COMPARED_GROUPS,
                    )
                })
                .collect()
        } else {
            Vec::new()
        },
    };
    let mut listed = Listed::default();
    let (mut changed_cells, mut matched, mut only_left, mut only_right) = (0u64, 0u64, 0u64, 0u64);

    // A row on one side only: listed once, or for pairs of values once for each value it has.
    let alone = |e: &Entry, on_left: bool, tallies: &mut Tallies, listed: &mut Listed| {
        let other = if on_left { &right } else { &left };
        let why = || {
            if matched_by == "row" {
                missing_reason(other, e.row)
            } else {
                Vec::new()
            }
        };
        let kind = if on_left { "only_left" } else { "only_right" };
        let rows = if on_left {
            [e.row, None]
        } else {
            [None, e.row]
        };
        let mut some = false;
        for (i, p) in pairs.iter().enumerate() {
            let Some(v) = e.values[i].as_f64() else {
                continue;
            };
            some = true;
            let values = if on_left {
                [Some(v), None]
            } else {
                [None, Some(v)]
            };
            tallies.add(e, i, values, false, false);
            let d = Difference {
                column: Some(&p.left.name),
                pair: Some(i),
                left: json!(values[0]),
                right: json!(values[1]),
                ..Difference::of(kind, &e.key, rows)
            };
            listed.add(d, why);
        }
        if !some {
            listed.add(Difference::of(kind, &e.key, rows), why);
        }
    };

    let mut taken = HashSet::new();
    for (e, partner) in lefts.iter().zip(&partner) {
        let Some(j) = *partner else {
            only_left += 1;
            alone(e, true, &mut tallies, &mut listed);
            continue;
        };
        taken.insert(j);
        matched += 1;
        let other = &rights[j];
        let rows = [e.row, other.row];
        let row = split.as_ref().and_then(|s| {
            let numbers = |e: &Entry| e.values.iter().map(Value::as_f64).collect::<Vec<_>>();
            split_row(s, &numbers(e), &numbers(other))
        });
        if let Some(row) = &row {
            tallies.add_split(e, row.as_ref());
        }
        for (n, c) in compared.iter().enumerate() {
            let (a, b) = (&e.values[n], &other.values[n]);
            let changed = Difference {
                column: Some(&c.name),
                left: a.clone(),
                right: b.clone(),
                ..Difference::of("changed", &e.key, rows)
            };
            let edits = || {
                if totals {
                    Vec::new()
                } else {
                    edit_reasons(engine, [&left, &right], rows, c)
                }
            };
            if !by_pairs {
                if canonical_cell(a) != canonical_cell(b) {
                    changed_cells += 1;
                    columns.0[c.at].2 += 1;
                    listed.add(changed, edits);
                }
                continue;
            }
            let (a, b) = (a.as_f64(), b.as_f64());
            let (p, q) = (e.behind(n), other.behind(n));
            let both = a.zip(b);
            let agree = both.is_some_and(|(a, b)| agrees(a, b, pairs[n].limits));
            let partial = both.is_some() && (is_partial(p) || is_partial(q));
            tallies.add(e, n, [a, b], agree, partial);
            if agree || (a.is_none() && b.is_none()) {
                continue;
            }
            changed_cells += 1;
            columns.0[c.at].2 += 1;
            let d = Difference {
                pair: Some(n),
                difference: both.and_then(|(a, b)| finite(a - b)),
                percent: both.and_then(|(a, b)| percent_of(a - b, b)),
                split: row
                    .iter()
                    .flatten()
                    .find(|_| split.as_ref().is_some_and(|s| s.places.of == n))
                    .map(SplitRow::json),
                ..changed
            };
            listed.add(d, || {
                let mut why = edits();
                why.extend(reading_reasons("left", p));
                why.extend(reading_reasons("right", q));
                why
            });
        }
    }
    for (j, e) in rights.iter().enumerate() {
        if !taken.contains(&j) {
            only_right += 1;
            alone(e, false, &mut tallies, &mut listed);
        }
    }
    check_cancelled()?;

    // How the rows agree with the left's days moved by one day either way, when one key column
    // holds days.
    let days: Vec<usize> = keys
        .iter()
        .enumerate()
        .filter(|(_, k)| k.left.typ == "date" && k.right.typ == "date")
        .map(|(i, _)| i)
        .collect();
    let moved = |day: usize, by: i64| -> Vec<Tally> {
        let mut shifted = vec![Tally::default(); pairs.len()];
        for e in &lefts {
            let Some(date) = e.key[day]["date"].as_str().and_then(|d| add_days(d, by)) else {
                continue;
            };
            let mut there = e.key.clone();
            there[day] = json!({ "date": date });
            let Some(&j) = right_index.get(&key_of(&there)) else {
                continue;
            };
            for (i, p) in pairs.iter().enumerate() {
                let (a, b) = (e.values[i].as_f64(), rights[j].values[i].as_f64());
                let agree = a.zip(b).is_some_and(|(a, b)| agrees(a, b, p.limits));
                shifted[i].add(a, b, agree, false);
            }
        }
        shifted
    };
    let shifts: Vec<(i64, Vec<Tally>)> = match days[..] {
        [day] if by_pairs => [-1, 1].into_iter().map(|by| (by, moved(day, by))).collect(),
        _ => Vec::new(),
    };
    let shift_of = |i: usize| -> Option<(i64, u64, u64)> {
        let mut best: Option<(i64, u64, u64)> = None;
        for (by, shifted) in &shifts {
            let t = &shifted[i];
            if t.clearly_better_than(&tallies.all[i]) && t.agree > best.map_or(0, |b| b.2) {
                best = Some((*by, t.compared, t.agree));
            }
        }
        best
    };

    let named = key_text(&key);
    let mut summary = vec![
        match (totals, matched_by) {
            (true, _) if !key.is_empty() => tx!("Totals per {}.", named),
            (true, _) => tx!("Totals of each side."),
            (false, "key") => tx!("Rows matched by {}.", named),
            (false, "row") => tx!("Rows matched as the same rows of {}.", left.d.name),
            _ => tx!("Rows matched by position."),
        },
        tx!(
            "{} matched, {} only on the left, {} only on the right.",
            matched,
            only_left,
            only_right
        ),
    ];
    if !by_pairs {
        let differing: Vec<String> = (0..columns.0.len())
            .filter(|&i| columns.0[i].2 > 0)
            .map(|i| format!("{} ({})", columns.name(i), columns.0[i].2))
            .collect();
        summary.push(if changed_cells == 0 {
            tx!("No values differ.")
        } else {
            tx!("{} values differ: {}.", changed_cells, differing.join(", "))
        });
        let only = |missing: fn(&(Option<SideColumn>, Option<SideColumn>, u64)) -> bool| {
            (0..columns.0.len())
                .filter(|&i| missing(&columns.0[i]))
                .map(|i| columns.name(i).to_string())
                .collect::<Vec<_>>()
        };
        let (only_left_columns, only_right_columns) =
            (only(|c| c.1.is_none()), only(|c| c.0.is_none()));
        if !only_left_columns.is_empty() {
            summary.push(tx!("Only on the left: {}.", only_left_columns.join(", ")));
        }
        if !only_right_columns.is_empty() {
            summary.push(tx!("Only on the right: {}.", only_right_columns.join(", ")));
        }
        for (i, (l, r, _)) in columns.0.iter().enumerate() {
            let (Some(l), Some(r)) = (l, r) else {
                continue;
            };
            if l.unit != r.unit {
                let unit =
                    |c: &SideColumn| c.unit.as_ref().map_or_else(|| tx!("no unit"), Text::from);
                summary.push(tx!(
                    "{} is in {} on the left and {} on the right.",
                    columns.name(i),
                    unit(l),
                    unit(r)
                ));
            }
            if l.typ != r.typ {
                summary.push(tx!(
                    "{} is {} on the left and {} on the right.",
                    columns.name(i),
                    type_text(&l.typ),
                    type_text(&r.typ)
                ));
            }
        }
    }
    let mut values: Vec<Value> = Vec::new();
    for (i, p) in pairs.iter().enumerate() {
        let t = &tallies.all[i];
        let (pair, unit) = (p.names().text(), p.right.unit.as_deref());
        let (n, agree) = (t.compared, t.agree);
        summary.push(if n == 0 {
            tx!("{}: no row has a value on both sides.", pair)
        } else {
            tx!(
                "{}: {} of {} agree within {}.",
                pair,
                agree,
                n,
                tolerance_text(p.limits, unit)
            )
        });
        if let (true, Some(from), Some(to)) = (p.left.unit != p.right.unit, &p.left.unit, unit) {
            summary.push(tx!("{} is converted from {} to {}.", p.left.name, from, to));
        }
        let (partial, l, r) = t.apart_from_compared();
        if l + r > 0 {
            summary.push(tx!(
                "{}: {} have a value only on the left, and {} only on the right.",
                pair,
                l,
                r
            ));
        }
        if partial > 0 {
            summary.push(tx!(
                "{}: {} of the {} have values for only part of their time.",
                pair,
                partial,
                n
            ));
        }
        let shift = shift_of(i);
        if let Some((by, of, better)) = shift {
            summary.push(if by == 1 {
                tx!(
                    "{}: with the left's days moved one day later, {} of {} agree. One side may name a day by the date it ends on.",
                    pair,
                    better,
                    of
                )
            } else {
                tx!(
                    "{}: with the left's days moved one day earlier, {} of {} agree. One side may name a day by the date it ends on.",
                    pair,
                    better,
                    of
                )
            });
        }
        summary.extend(burned[i].clone());
        values.push(json!({
            "left": p.left.name,
            "right": p.right.name,
            "leftUnit": p.left.unit,
            "unit": p.right.unit,
            "tolerance": { "amount": p.limits.amount, "percent": p.limits.percent },
            "basis": p.basis,
            "all": t.result(p.basis),
            "dayShift": shift.map(|(by, compared, agree)| json!({ "days": by, "compared": compared, "agree": agree })),
        }));
    }
    // The split is of its value's basis: totals of amounts, and means of any other.
    let split_basis = split.as_ref().map_or("total", |s| pairs[s.places.of].basis);
    let split_all = split
        .as_ref()
        .zip(tallies.split.as_ref())
        .map(|(s, all)| (&s.places, all.result(split_basis)));
    if let Some((places, all)) = &split_all {
        summary.extend(split_summary(places, all, &pairs));
    }
    let truncated = listed.count > MAX_DIFFERENCES;
    if truncated {
        summary.push(tx!("The first {} differences are listed.", MAX_DIFFERENCES));
    }
    let bases: Vec<&str> = pairs.iter().map(|p| p.basis).collect();

    Ok(json!({
        "left": describe_side(&left, lefts.len()),
        "right": describe_side(&right, rights.len()),
        "key": key.iter().map(ColumnPair::json).collect::<Vec<_>>(),
        "totals": totals,
        "matchedBy": matched_by,
        "columns": columns.json(),
        "matched": matched,
        "onlyLeft": only_left,
        "onlyRight": only_right,
        "changedCells": changed_cells,
        "values": values,
        "groups": tallies.groups.iter().zip(&key).map(|(g, k)| g.result(k, &bases, split_basis)).collect::<Vec<_>>(),
        "split": split_all.map(|(s, all)| json!({ "of": s.of, "by": s.by, "all": all.json() })),
        "differences": listed.differences,
        "differenceCount": listed.count,
        "truncated": truncated,
        "summary": summary.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(),
        "summaryText": summary.iter().map(Text::json).collect::<Vec<_>>(),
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
        assert!(read_key(&json!([{ "left": "a" }])).is_err());
        assert!(read_key(&json!(["a", { "left": "b", "right": "a" }])).is_err());
        let key = read_key(&json!(["a", { "left": "b", "right": "c" }])).expect("a key");
        assert_eq!(key_text(&key), "a, b = c");
        // A date is read as its midnight UTC beside a date-time.
        assert_eq!(
            key_values(&[(0, true), (0, false)], &[json!({ "date": "2026-01-01" })]),
            [
                json!({ "datetime": "2026-01-01T00:00:00.000Z" }),
                json!({ "date": "2026-01-01" })
            ]
        );
    }
}
