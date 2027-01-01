//! Emissions statements of LNG cargoes (SAD decision D-57), as the TypeScript
//! src/engine/statement.ts: the figures of each cargo by an emissions step of the dataset, with
//! what its columns say of it and the values changed by hand behind them. Only the rows left in
//! the output have a statement, and the step's cells are read from the columns that the step
//! reads, whatever a later step made of them. The checks run in the TypeScript's order with its
//! texts; statement_export.rs writes the document of each cargo.

use crate::canonical::canonical_number;
use crate::digest::{Cell, cell_at};
use crate::emission_data::data;
use crate::emissions::{Cargoes, Figures, Gap, STAGES};
use crate::emissions_step::{self, Plan};
use crate::engine::{Dataset, Engine};
use crate::error::{EngineError, Result, Text};
use crate::export::with_unit;
use crate::gas::cell;
use crate::import::quote_ident;
use crate::report_rows::no_column;
use crate::steps::{Origins, Places, StageColumn, Stages};
use crate::stream::each_batch;
use crate::tx;
use crate::units::js_trim;
use duckdb::arrow::array::AsArray;
use duckdb::arrow::datatypes::Int64Type;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};

/// The most cargoes whose statements are made at once (MAX_STATEMENTS).
const MAX_STATEMENTS: usize = 500;
/// The longest name of who states the emissions, in characters (MAX_STATEMENT_REPORTER).
const MAX_REPORTER: usize = 200;
/// The largest whole number a JavaScript number holds exactly (Number.MAX_SAFE_INTEGER).
const MAX_ROW: f64 = 9_007_199_254_740_991.0;

/// What a statement may say of its cargo besides its name, in the order a form and a statement
/// list it (CARGO_DETAILS).
pub const DETAILS: [&str; 6] = [
    "vessel",
    "imo_number",
    "load_port",
    "loaded_on",
    "discharge_port",
    "delivered_on",
];

/// The settings of the statements (StatementSettings).
pub struct Settings {
    pub step: String,
    /// Who states the emissions.
    pub reporter: String,
    /// The column that names each cargo.
    cargo: String,
    /// The columns of the details that are given, in the order of DETAILS.
    pub details: Vec<(&'static str, String)>,
    /// The rows of the cargoes to state, as they were asked for; None for every row of the output.
    rows: Option<Vec<u64>>,
}

/// What keeps a cargo from having its figures (CargoGap): a column without a value, or with one
/// that cannot be.
pub struct Lacking {
    column: String,
    impossible: Option<f64>,
}

/// A cell behind a statement that was changed by hand (CargoChange).
pub struct Change {
    /// The name of its column.
    pub column: String,
    /// The entry of the log that changed it, and the reason given there.
    pub seq: u64,
    pub reason: Option<String>,
}

/// What is stated of one cargo (CargoStatement).
pub struct CargoStatement {
    pub row: u64,
    /// As its column names it; empty when that cell is.
    pub cargo: String,
    /// What the columns of the settings' details hold; None for an empty cell.
    pub details: Vec<Option<String>>,
    pub changes: Vec<Change>,
    pub stated: std::result::Result<Figures, Lacking>,
}

/// The statements of a dataset's cargoes, and what their documents are written from
/// (StatementData).
pub struct StatementData {
    pub dataset_id: String,
    pub name: String,
    pub settings: Settings,
    /// The emissions step whose figures are stated.
    pub step: Value,
    /// In the order of the output.
    pub cargoes: Vec<CargoStatement>,
    /// The title of each column the step reads, with its unit, by ID.
    pub headers: HashMap<String, String>,
    /// The places among the dataset's steps of the emissions step and of those that made the
    /// columns it reads.
    pub steps: Vec<usize>,
}

fn invalid(message: Text, fix: Text) -> EngineError {
    EngineError::invalid(message, fix)
}

fn check_cancelled(cancel: &AtomicBool) -> Result<()> {
    if cancel.load(Ordering::Relaxed) {
        return Err(EngineError::new(
            "CANCELLED",
            tx!("The operation was cancelled."),
            tx!("Start the operation again when you are ready."),
        ));
    }
    Ok(())
}

/// A row ID as the protocol carries it: a whole number, however JSON wrote it.
fn row_id(v: &Value) -> Option<u64> {
    let x = v.as_f64()?;
    (x >= 0.0 && x <= MAX_ROW && x.fract() == 0.0).then_some(x as u64)
}

impl Settings {
    /// The settings of a request, checked for their form (readSettings).
    fn read(raw: &Value) -> Result<Settings> {
        let Some(step) = raw["step"].as_str() else {
            return Err(invalid(
                tx!("The statements do not say which step they follow."),
                tx!("Choose a step that adds up the emissions of the cargoes."),
            ));
        };
        let reporter = js_trim(raw["reporter"].as_str().unwrap_or_default());
        if reporter.is_empty() || reporter.chars().count() > MAX_REPORTER {
            return Err(invalid(
                tx!(
                    "The statements do not say who states the emissions, in 1 to {} characters.",
                    MAX_REPORTER
                ),
                tx!("Type the name of the company or the person who states them."),
            ));
        }
        let Some(cargo) = raw["cargo"].as_str() else {
            return Err(invalid(
                tx!("The statements do not say which column names each cargo."),
                tx!("Choose the column of the cargoes' numbers or names."),
            ));
        };
        let given = raw["details"].as_object().filter(|details| {
            details
                .iter()
                .all(|(id, c)| DETAILS.contains(&id.as_str()) && c.is_string())
        });
        let Some(given) = given else {
            return Err(invalid(
                tx!("The details of the cargoes are not each given by a column."),
                tx!("Give a column for any of {}.", DETAILS.join(", ")),
            ));
        };
        let rows = match raw.get("rows") {
            Some(Value::Null) => Some(None),
            Some(Value::Array(rows)) => rows.iter().map(row_id).collect::<Option<_>>().map(Some),
            _ => None,
        };
        let Some(rows) = rows else {
            return Err(invalid(
                tx!("The cargoes of the statements are not a list of rows."),
                tx!("Give the row of each cargo, or none for every row of the output."),
            ));
        };
        Ok(Settings {
            step: step.to_string(),
            reporter: reporter.to_string(),
            cargo: cargo.to_string(),
            details: DETAILS
                .iter()
                .filter_map(|d| Some((*d, given.get(*d)?.as_str()?.to_string())))
                .collect(),
            rows,
        })
    }

    fn json(&self) -> Value {
        let details: Map<String, Value> = self
            .details
            .iter()
            .map(|(id, column)| (id.to_string(), json!(column)))
            .collect();
        json!({
            "step": self.step,
            "reporter": self.reporter,
            "cargo": self.cargo,
            "details": details,
            "rows": self.rows,
        })
    }
}

/// A column that says something of each cargo, checked against the output's (checkColumn).
fn check_column<'s>(d: &Dataset, stages: &'s Stages, id: &str) -> Result<&'s StageColumn> {
    let found = stages.output.iter().find(|c| c.id() == id);
    let column = found.ok_or_else(|| no_column(d, id))?;
    if column.typ() == "geometry" {
        return Err(invalid(
            tx!(
                "{} holds geometries, which say nothing of a cargo in a statement.",
                column.name()
            ),
            tx!("Choose another column."),
        ));
    }
    Ok(column)
}

/// Rows as SQL lists them.
fn listed(rows: &[u64]) -> String {
    let rows: Vec<String> = rows.iter().map(u64::to_string).collect();
    rows.join(", ")
}

/// The rows of the cargoes asked for, in the order of the output (rowsOf); None for all of them.
fn rows_of(engine: &Engine, d: &Dataset, asked: Option<&Vec<u64>>) -> Result<Option<Vec<u64>>> {
    if d.output_rows == 0 {
        return Err(invalid(
            tx!("The output has no rows, so there is no cargo to state."),
            tx!("Look at the filters and the excluded rows."),
        ));
    }
    let count = asked.map_or(d.output_rows, |rows| rows.len() as u64);
    if count == 0 {
        return Err(invalid(
            tx!("No cargo is chosen."),
            tx!("Choose at least one cargo."),
        ));
    }
    if count > MAX_STATEMENTS as u64 {
        return Err(invalid(
            tx!(
                "The statements are of {} cargoes, and at most {} are made at once.",
                count,
                MAX_STATEMENTS
            ),
            tx!("Choose fewer cargoes, or filter the rows first."),
        ));
    }
    let Some(asked) = asked else {
        return Ok(None);
    };
    let sql = format!(
        "SELECT CAST(__rid AS BIGINT) FROM {} WHERE __rid IN ({})",
        quote_ident(&d.out_view()),
        listed(asked)
    );
    let mut held = HashSet::new();
    each_batch(&engine.conn, &sql, |batch| {
        let rids = batch.column(0).as_primitive::<Int64Type>();
        held.extend(rids.values().iter().map(|r| *r as u64));
        Ok(())
    })?;
    let mut rows: Vec<u64> = Vec::with_capacity(asked.len());
    for r in asked {
        if !held.contains(r) {
            return Err(invalid(
                tx!("The output has no row {}.", r + 1),
                tx!("Choose rows that the output holds."),
            ));
        }
        if rows.contains(r) {
            return Err(invalid(
                tx!("Row {} is chosen twice.", r + 1),
                tx!("Choose each cargo once."),
            ));
        }
        rows.push(*r);
    }
    rows.sort_unstable();
    Ok(Some(rows))
}

/// What a cell says of its cargo; None when it says nothing (detailText).
fn detail_text(cell: &Cell) -> Option<String> {
    let text = match cell {
        Cell::DateTime(_) | Cell::DateTimeText(_) => {
            let time: String = cell.text().chars().take(19).collect();
            format!("{} UTC", time.replacen('T', " ", 1))
        }
        other => js_trim(&other.text()).to_string(),
    };
    (!text.is_empty()).then_some(text)
}

/// The changes by hand of the cells behind some columns, by row, each row's in the order of the log
/// (changesOf).
fn changes_of(
    engine: &Engine,
    d: &Dataset,
    sources: &HashSet<String>,
) -> Result<HashMap<u64, Vec<Change>>> {
    let entries = engine.project()?.log.entries();
    let reason = |seq: u64| {
        let entry = entries.iter().find(|e| e["seq"] == seq)?;
        Some(entry["reason"].as_str()?.to_string())
    };
    let mut changes: HashMap<u64, Vec<Change>> = HashMap::new();
    let columns = d.base_columns();
    for c in columns.iter().filter(|c| sources.contains(c.id())) {
        let edits = d
            .edits
            .range((c.id().to_string(), 0)..=(c.id().to_string(), u64::MAX));
        for ((_, row), (_, seq)) in edits {
            changes.entry(*row).or_default().push(Change {
                column: c.name().to_string(),
                seq: *seq,
                reason: reason(*seq),
            });
        }
    }
    for of_row in changes.values_mut() {
        of_row.sort_by_key(|c| c.seq);
    }
    Ok(changes)
}

/// Works out the statements of a dataset's cargoes (workOutStatements): what the screen shows, and
/// what their documents say.
pub fn work_out(
    engine: &Engine,
    dataset: &Value,
    settings: &Value,
    cancel: &AtomicBool,
) -> Result<StatementData> {
    let d = engine.dataset(dataset)?;
    let settings = Settings::read(settings)?;
    let at = d.steps.iter().position(|s| s["id"] == *settings.step);
    let step = at.map(|at| &d.steps[at]);
    let (Some(at), Some(step)) = (at, step.filter(|s| s["kind"] == "cargo_emissions")) else {
        return Err(invalid(
            match at {
                None => tx!("Dataset {} has no step {}.", d.id, settings.step),
                Some(_) => tx!(
                    "Step {} does not add up the emissions of cargoes.",
                    settings.step
                ),
            },
            tx!("Choose a step that adds up the emissions of the cargoes."),
        ));
    };
    if let Some((reason, fix)) = crate::statement_export::resampled(&d.steps) {
        return Err(invalid(reason, fix));
    }
    let stages = d.stages()?;
    let named = check_column(d, &stages, &settings.cargo)?;
    let details: Vec<&StageColumn> = settings
        .details
        .iter()
        .map(|(_, id)| check_column(d, &stages, id))
        .collect::<Result<_>>()?;
    let rows = rows_of(engine, d, settings.rows.as_ref())?;

    // The columns as the step finds them, before any later step that changes a unit. Each stays in
    // the working view under its own ID, so its cells are read there.
    let before = crate::steps::build(
        &d.base_columns(),
        &d.steps[..at],
        &Places::of(&d.spec),
        &d.joins,
    )?;
    let plan = emissions_step::plan(step, &before.working)?;
    let read: Vec<Origins> = plan
        .reads
        .iter()
        .map(|c| Origins::of(&before.derived, c.id()))
        .collect();
    let said = std::iter::once(named)
        .chain(details.iter().copied())
        .map(|c| Origins::of(&stages.derived, c.id()));
    let sources: HashSet<String> = read
        .iter()
        .flat_map(|x| x.own.iter().cloned())
        .chain(said.flat_map(|x| x.own))
        .collect();
    let mut changes = changes_of(engine, d, &sources)?;
    // The steps that made the columns it reads, by the columns they made.
    let mut made_by: HashSet<&str> = HashSet::from([settings.step.as_str()]);
    for id in read.iter().flat_map(|x| &x.derived) {
        let column = before.every.iter().find(|c| c.id() == id);
        made_by.extend(column.and_then(|c| c.schema["derivedFrom"]["step"].as_str()));
    }
    let steps = (0..d.steps.len())
        .filter(|i| {
            d.steps[*i]["id"]
                .as_str()
                .is_some_and(|id| made_by.contains(id))
        })
        .collect();

    let cargoes = read_cargoes(engine, d, &plan, named, &details, rows.as_deref(), cancel)?
        .into_iter()
        .map(|c| CargoStatement {
            changes: changes.remove(&c.row).unwrap_or_default(),
            ..c
        })
        .collect();
    Ok(StatementData {
        dataset_id: d.id.clone(),
        name: d.name.clone(),
        step: step.clone(),
        cargoes,
        headers: plan
            .reads
            .iter()
            .map(|c| {
                let unit = c.schema["unit"]["value"].as_str();
                (c.id().to_string(), with_unit(c.name(), unit))
            })
            .collect(),
        steps,
        settings,
    })
}

/// Reads what the columns say of each cargo and what the step makes of its cells, without the
/// changes by hand.
fn read_cargoes(
    engine: &Engine,
    d: &Dataset,
    plan: &Plan,
    named: &StageColumn,
    details: &[&StageColumn],
    rows: Option<&[u64]>,
    cancel: &AtomicBool,
) -> Result<Vec<CargoStatement>> {
    let said: Vec<&StageColumn> = std::iter::once(named)
        .chain(details.iter().copied())
        .collect();
    let select: Vec<String> = plan
        .reads
        .iter()
        .chain(said.iter().copied())
        .enumerate()
        .map(|(i, c)| format!("{} AS c{i}", quote_ident(c.id())))
        .collect();
    let sql = format!(
        "SELECT CAST(__rid AS BIGINT) AS rid, {} FROM {}{} ORDER BY __rid",
        select.join(", "),
        quote_ident(&d.out_view()),
        rows.map_or(String::new(), |rows| format!(
            " WHERE __rid IN ({})",
            listed(rows)
        )),
    );
    let of_step = plan.reads.len();
    let cargoes = Cargoes::new(&plan.settings)?;
    let mut found = Vec::new();
    check_cancelled(cancel)?;
    each_batch(&engine.conn, &sql, |batch| {
        check_cancelled(cancel)?;
        let rids = batch.column(0).as_primitive::<Int64Type>();
        for i in 0..batch.num_rows() {
            let cells: Vec<Option<f64>> = plan
                .reads
                .iter()
                .enumerate()
                .map(|(k, c)| match cell_at(batch.column(1 + k), i, c.kind) {
                    Cell::Num(x) => cell(x),
                    _ => None,
                })
                .collect();
            let mut texts = said
                .iter()
                .enumerate()
                .map(|(k, c)| detail_text(&cell_at(batch.column(1 + of_step + k), i, c.kind)));
            let cargo = texts.next().flatten().unwrap_or_default();
            let details = texts.collect();
            let x = cargoes.row(&cells);
            let lacking = match x.gap {
                _ if cargo.is_empty() => Some((named, None)),
                None => None,
                Some(Gap::Missing(at)) => Some((&plan.reads[at], None)),
                Some(Gap::Impossible(at, value)) => Some((&plan.reads[at], Some(value))),
            };
            let stated = match lacking {
                Some((column, impossible)) => Err(Lacking {
                    impossible,
                    ..Lacking::value(column.name())
                }),
                None => Ok(cargoes.figures(&x).ok_or_else(|| {
                    EngineError::internal(tx!("A cargo with all its values has no figures."))
                })?),
            };
            found.push(CargoStatement {
                row: rids.value(i) as u64,
                cargo,
                details,
                changes: Vec::new(),
                stated,
            });
        }
        Ok(())
    })?;
    Ok(found)
}

impl Lacking {
    /// For want of a value in a column.
    pub fn value(column: &str) -> Lacking {
        Lacking {
            column: column.to_string(),
            impossible: None,
        }
    }

    fn json(&self) -> Value {
        match self.impossible {
            None => json!({ "reason": "missing", "column": self.column }),
            Some(x) => json!({ "reason": "impossible", "column": self.column, "value": x }),
        }
    }
}

/// The figures of a cargo as the protocol and a manifest carry them (CargoFigures).
pub fn figures_json(f: &Figures) -> Value {
    let stages: Vec<Value> = f
        .stages
        .iter()
        .map(|s| {
            let name = STAGES.iter().find(|(stage, _)| *stage == s.stage);
            json!({
                "stage": name.map(|(_, name)| *name),
                "co2e": s.co2e,
                "intensity": s.intensity,
                "ch4": s.ch4,
                "secondary": s.secondary,
            })
        })
        .collect();
    let sources: Vec<Value> = f
        .sources
        .iter()
        .map(|s| {
            json!({
                "amount": s.amount,
                "energy": s.energy,
                "co2": s.co2,
                "ch4": s.ch4,
                "n2o": s.n2o,
                "co2e": s.co2e,
                "blank": s.blank,
            })
        })
        .collect();
    json!({
        "energy": f.energy,
        "mass": f.mass,
        "loaded": f.loaded,
        "gained": f.gained,
        "shrinkage": { "transmission": f.transmission, "liquefaction": f.liquefaction },
        "co2e": f.co2e,
        "intensity": f.intensity,
        "ch4": f.ch4,
        "ch4Intensity": f.ch4_intensity,
        "ch4Share": f.ch4_share,
        "secondary": f.secondary,
        "stages": stages,
        "sources": sources,
    })
}

impl StatementData {
    /// Refuses statements of a cargo that lacks a value (requireStated): none is left out without a
    /// word.
    pub fn require_stated(&self) -> Result<()> {
        for c in &self.cargoes {
            let Err(Lacking { column, impossible }) = &c.stated else {
                continue;
            };
            let which = if c.cargo.is_empty() {
                tx!("Row {}", c.row + 1)
            } else {
                tx!("The cargo {} in row {}", c.cargo, c.row + 1)
            };
            return Err(invalid(
                match impossible {
                    None => tx!(
                        "{} has no value in {}, so there is no statement of it.",
                        which,
                        column
                    ),
                    Some(x) => tx!(
                        "{} has {} in {}, which cannot be, so there is no statement of it.",
                        which,
                        canonical_number(*x),
                        column
                    ),
                },
                tx!("Put the value right, or leave the cargo out of the statements."),
            ));
        }
        Ok(())
    }

    /// The statements as the protocol carries them (EmissionStatements).
    pub fn json(&self) -> Value {
        let emissions: Map<String, Value> = [
            "delivered",
            "loaded",
            "sources",
            "shrinkage",
            "factors",
            "potentials",
        ]
        .iter()
        .filter_map(|member| Some((member.to_string(), self.step.get(*member)?.clone())))
        .collect();
        let cargoes: Vec<Value> = self
            .cargoes
            .iter()
            .map(|c| {
                let details: Map<String, Value> = self
                    .settings
                    .details
                    .iter()
                    .zip(&c.details)
                    .map(|((id, _), text)| (id.to_string(), json!(text)))
                    .collect();
                let changes: Vec<Value> = c
                    .changes
                    .iter()
                    .map(|x| json!({ "column": x.column, "seq": x.seq, "reason": x.reason }))
                    .collect();
                json!({
                    "row": c.row,
                    "cargo": c.cargo,
                    "details": details,
                    "changes": changes,
                    "figures": c.stated.as_ref().ok().map(figures_json),
                    "gap": c.stated.as_ref().err().map(Lacking::json),
                })
            })
            .collect();
        json!({
            "datasetId": self.dataset_id,
            "name": self.name,
            "settings": self.settings.json(),
            "emissions": emissions,
            "factors": { "version": data().version, "sha256": data().sha256 },
            "cargoes": cargoes,
        })
    }
}
