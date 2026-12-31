//! The boil-off step (SAD decision D-56), as the TypeScript src/steps/boil-off.ts: columns of how
//! much LNG was lost between one reading of the tanks and the next, or over the passage in each
//! row. A working step, as a calculation is, that reads across rows as a reading of local times
//! does. The checks run in the same order with the same messages; the rows of each series are
//! calculated by boil_off.rs.
//!
//! SQL gathers the cells the step reads of each series into one list, and tw_boil_off answers for
//! all of its rows at once, so cell edits and exclusions reach the step as they reach every other
//! column. Excluded rows are not read, and have none of its values.

use crate::boil_off::{
    ANSWERS, Answer, Base, CELLS, Cell, Gap, Kind as RowKind, Limit, OUTPUTS, REASONS, Settings,
    asked, place_of,
};
use crate::canonical::{canonical_number, js_round};
use crate::checks::type_text;
use crate::columns::{NumberColumns, Use, holds_text, unit_of};
use crate::error::{EngineError, Result, Text, chain_texts};
use crate::gas_step::{calculated_column, check_added, listed};
use crate::import::quote_ident;
use crate::localtime::series_expr;
use crate::parse::Kind;
use crate::resample::js_json;
use crate::steps::{
    Below, Derived, StageColumn, derived_id, double, find_column, user_detection_of,
};
use crate::tx;
use crate::units::{self, all_units, get_unit, js_trim, quantity_text};
use duckdb::Connection;
use serde_json::{Value, json};

/// What an amount may be out by as doubles add it, in m³ or t: a rise or an excess is more than
/// this.
const AMOUNT_ROUNDING: f64 = 1e-6;

/// What the step needs: the columns it reads, each with the cell it is, that of the first quantity
/// first; the columns that tell series apart; and the settings of its calculation.
pub struct Plan {
    sources: Vec<(StageColumn, Cell)>,
    by: Vec<StageColumn>,
    /// What the time between two readings is counted from (BoilOffClock).
    clock: &'static str,
    settings: Settings,
}

fn invalid(message: impl Into<Text>, fix: impl Into<Text>) -> EngineError {
    EngineError::invalid(message, fix)
}

/// The column ID of a boil-off step's column (boilOffColumnId): the column of the first quantity,
/// and its name.
pub fn column_id(first: &str, name: &str) -> String {
    derived_id(first, &format!("boil_{name}"))
}

/// The columns a step reads, by where each is in it, in the order it reads them: that of the first
/// quantity first (boilOffColumns).
fn places(step: &Value) -> Vec<String> {
    let mut out: Vec<String> = ["quantity", "time"]
        .map(|k| format!("/readings/{k}"))
        .to_vec();
    let by = step["readings"]["by"].as_array().map_or(0, Vec::len);
    out.extend((0..by).map(|i| format!("/readings/by/{i}")));
    out.extend(["before", "after", "start", "end"].map(|k| format!("/readings/{k}")));
    out.extend(["/duration", "/added", "/removed", "/base/column"].map(String::from));
    out.extend(["/guarantee/limit/column", "/guarantee/uncounted"].map(String::from));
    out
}

/// The columns a step reads, in the order it reads them (boilOffColumns).
pub fn columns(step: &Value) -> Vec<String> {
    let places = places(step);
    let ids = places.iter().filter_map(|p| step.pointer(p)?.as_str());
    ids.map(String::from).collect()
}

/// The step with each of its columns taken to another (mapBoilOffColumns).
pub fn map_columns(step: &Value, f: &dyn Fn(&str) -> String) -> Value {
    let mut out = step.clone();
    for place in places(step) {
        if let Some(Value::String(id)) = out.pointer_mut(&place) {
            *id = f(id);
        }
    }
    out
}

/// The values a step calculates, each with the name of its column.
fn outputs(step: &Value) -> Vec<(&str, &str)> {
    step["columns"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| Some((c["output"].as_str()?, js_trim(c["name"].as_str()?))))
        .collect()
}

/// The first column it reads, and the ID of the first one it adds: what a preview shows.
pub fn first_of(step: &Value) -> (String, String) {
    let first = columns(step).into_iter().next().unwrap_or_default();
    let name = outputs(step).first().map_or("", |(_, name)| name);
    let id = column_id(&first, name);
    (first, id)
}

/// What a cell is read for, as a message names it (READ_FOR), in a step of readings or of passages.
fn read_for(cell: Cell, passages: bool) -> Text {
    match cell {
        Cell::Time if passages => tx!("the start of the passage"),
        Cell::Time => tx!("the time of the reading"),
        Cell::End => tx!("the end of the passage"),
        Cell::Quantity if passages => tx!("the quantity before"),
        Cell::Quantity => tx!("the quantity in the tanks"),
        Cell::After => tx!("the quantity after"),
        Cell::Duration => tx!("the time it took"),
        Cell::Added => tx!("what was put in"),
        Cell::Removed => tx!("what was taken out"),
        Cell::Base => tx!("what the rate is a share of"),
        Cell::Limit => tx!("the guaranteed boil-off"),
        Cell::Uncounted => tx!("the time that does not count"),
    }
}

/// The setting of `v` that names one of `kinds`, when it names no other.
fn one_of<'k>(v: &Value, kinds: &[&'k str]) -> Option<&'k str> {
    let mut given = kinds.iter().filter(|k| v.get(**k).is_some());
    let one = given.next()?;
    given.next().is_none().then_some(*one)
}

fn share_of_nothing() -> EngineError {
    invalid(
        tx!("The guaranteed boil-off is a share per day, and the step does not say of what."),
        tx!("Say what the boil-off rate is a share of."),
    )
}

/// Refuses a guarantee of the wrong shape, or one that is a share of nothing (requireGuarantee).
fn require_guarantee(guarantee: &Value, based: bool) -> Result<()> {
    let limit = &guarantee["limit"];
    let kind = one_of(limit, &["share", "amount", "column"]);
    let Some(kind) = kind.filter(|k| *k != "column" || limit["column"].is_string()) else {
        return Err(invalid(
            tx!("The step does not say what boil-off is guaranteed."),
            tx!("Give a share per day, an amount per day or a column of either."),
        ));
    };
    require_column(guarantee, "uncounted", Cell::Uncounted)?;
    if kind == "column" {
        return Ok(());
    }
    let typed = limit.get(kind);
    if typed
        .and_then(Value::as_f64)
        .is_none_or(|x| !x.is_finite() || x < 0.0)
    {
        return Err(invalid(
            tx!(
                "The guaranteed boil-off is given as {}, which is not a number of zero or more.",
                js_json(typed)
            ),
            tx!("Type the share or the amount per day that the contract names."),
        ));
    }
    if kind == "share" && !based {
        return Err(share_of_nothing());
    }
    Ok(())
}

/// Refuses a setting that is given but is no column.
fn require_column(of: &Value, key: &str, cell: Cell) -> Result<()> {
    if of.get(key).is_none_or(Value::is_string) {
        return Ok(());
    }
    Err(invalid(
        tx!(
            "The step does not say which column holds {}.",
            read_for(cell, false)
        ),
        tx!("Choose a column, or leave it out."),
    ))
}

/// Checks that the settings have the shape of a boil-off step's (requireSettings); a step may come
/// from anywhere.
fn require_settings(step: &Value) -> Result<()> {
    let readings = &step["readings"];
    let passages = holds_text(readings, &["before", "after"], &["quantity", "time", "by"]);
    let others = ["before", "after", "start", "end"];
    if !passages && !holds_text(readings, &["quantity", "time"], &others) {
        return Err(invalid(
            tx!("The step does not say which columns hold the readings."),
            tx!(
                "Choose the columns of the quantity in the tanks and its time, or those of the quantities before and after each passage."
            ),
        ));
    }
    if !passages {
        let by = readings["by"].as_array();
        if by.is_none_or(|by| !by.iter().all(Value::is_string)) {
            return Err(invalid(
                tx!("The series columns are not a list of column IDs."),
                tx!("Give the columns that tell series apart, or none."),
            ));
        }
    }
    for (key, cell) in [
        ("duration", Cell::Duration),
        ("added", Cell::Added),
        ("removed", Cell::Removed),
    ] {
        require_column(step, key, cell)?;
    }
    if passages {
        let stated = step.get("duration").is_some();
        if stated && ["start", "end"].iter().any(|k| readings.get(*k).is_some()) {
            return Err(invalid(
                tx!(
                    "The step takes the time of each passage both from a column that states it and from its start and end."
                ),
                tx!("Leave one of the two out."),
            ));
        }
        if !stated && !holds_text(readings, &["start", "end"], &[]) {
            return Err(invalid(
                tx!("The step does not say how long each passage took."),
                tx!(
                    "Choose the columns of its start and its end, or the one that states the time it took."
                ),
            ));
        }
    }
    if let Some(base) = step.get("base") {
        let kind = one_of(base, &["value", "column", "reading"]);
        let given = match kind {
            Some("column") => base["column"].is_string(),
            Some("reading") => base["reading"] == "first",
            kind => kind.is_some(),
        };
        if !given {
            return Err(invalid(
                tx!("The step does not say what the boil-off rate is a share of."),
                tx!("Give an amount, its column or the first reading, or leave it out."),
            ));
        }
        let typed = base.get("value");
        if typed.is_some_and(|x| x.as_f64().is_none_or(|x| !x.is_finite() || x <= 0.0)) {
            return Err(invalid(
                tx!(
                    "The amount the rate is a share of is given as {}, which is not a number above zero.",
                    js_json(typed)
                ),
                tx!("Type the capacity of the tanks, or the amount that the contract names."),
            ));
        }
    }
    if let Some(guarantee) = step.get("guarantee") {
        require_guarantee(guarantee, step.get("base").is_some())?;
    }
    Ok(())
}

/// The columns of a boil-off step, each checked against what it is read for (Columns).
struct Columns<'a> {
    step: &'a Value,
    passages: bool,
    named: NumberColumns<'a>,
    sources: Vec<(StageColumn, Cell)>,
    units: [Option<usize>; CELLS.len()],
}

impl<'a> Columns<'a> {
    fn id(&self, place: &str) -> &'a str {
        let id = self.step.pointer(place).and_then(Value::as_str);
        id.unwrap_or_default()
    }

    fn keep(&mut self, column: &StageColumn, cell: Cell) {
        let unit = column.schema["unit"]["value"].as_str();
        self.units[cell as usize] = unit.and_then(units::place_of);
        self.sources.push((column.clone(), cell));
    }

    /// The first quantity, whose unit says whether the step works with volumes or with masses:
    /// true for masses.
    fn quantity(&mut self, place: &str) -> Result<bool> {
        let what = read_for(Cell::Quantity, self.passages);
        let column = self.named.number(self.id(place), &what)?;
        let from = unit_of(column, &what, "m3")?;
        let mass = match get_unit(from).map(|u| u.quantity.as_str()) {
            Some("volume") => false,
            Some("mass") => true,
            _ => {
                return Err(invalid(
                    tx!(
                        "{} is in {}, which is neither a unit of volume nor one of mass.",
                        column.name(),
                        from
                    ),
                    tx!(
                        "Choose a column of volumes, such as in m3, or of masses, such as in t, or correct its unit first."
                    ),
                ));
            }
        };
        self.keep(column, Cell::Quantity);
        Ok(mass)
    }

    /// A column of amounts of the kind the step works with.
    fn amount(&mut self, place: &str, cell: Cell, mass: bool) -> Result<()> {
        let (quantity, unit) = if mass {
            ("mass", "t")
        } else {
            ("volume", "m3")
        };
        self.source(place, cell, quantity, unit, unit)
    }

    /// A column of times, such as the hours a report covers.
    fn duration(&mut self, place: &str, cell: Cell) -> Result<()> {
        self.source(place, cell, "time", "d", "h")
    }

    fn source(
        &mut self,
        place: &str,
        cell: Cell,
        quantity: &'static str,
        unit: &'static str,
        example: &'static str,
    ) -> Result<()> {
        let of = Use {
            what: read_for(cell, self.passages),
            quantity,
            unit,
            example,
        };
        let column = self.named.source(self.id(place), &of)?;
        self.keep(column, cell);
        Ok(())
    }

    /// The guaranteed boil-off per day: a share of the base, for which this is true, or an amount
    /// of the kind the step works with.
    fn limit(&mut self, place: &str, mass: bool) -> Result<bool> {
        let what = read_for(Cell::Limit, self.passages);
        let column = self.named.number(self.id(place), &what)?;
        let from = unit_of(column, &what, "%/d")?;
        let rate = if mass { "mass_rate" } else { "volume_rate" };
        let quantity = get_unit(from).map(|u| u.quantity.as_str());
        if quantity == Some("fraction_rate") || quantity == Some(rate) {
            self.keep(column, Cell::Limit);
            return Ok(quantity != Some(rate));
        }
        let units: Vec<&str> = all_units()
            .filter(|u| u.quantity == "fraction_rate" || u.quantity == rate)
            .map(|u| u.code.as_str())
            .collect();
        Err(invalid(
            tx!(
                "{} is in {}, which is neither a share per day nor a unit of {}.",
                column.name(),
                from,
                quantity_text(rate)
            ),
            tx!(
                "Choose a column in {}, or correct its unit first.",
                units.join(", ")
            ),
        ))
    }

    fn time(&mut self, place: &str, cell: Cell) -> Result<&'a StageColumn> {
        let c = find_column(self.named.cols, self.id(place))?;
        let what = read_for(cell, self.passages);
        if c.typ() != "date" && c.typ() != "datetime" {
            return Err(invalid(
                tx!(
                    "{} holds {} values, and {} is a date or a date and time.",
                    c.name(),
                    type_text(c.typ()),
                    what
                ),
                tx!("Choose a date or date-time column, or change the column type first."),
            ));
        }
        self.named.claim(c, &what)?;
        self.sources.push((c.clone(), cell));
        Ok(c)
    }

    fn series(&mut self) -> Result<Vec<StageColumn>> {
        let mut by: Vec<StageColumn> = Vec::new();
        let ids = self.step["readings"]["by"].as_array();
        for id in ids.into_iter().flatten() {
            let c = find_column(self.named.cols, id.as_str().unwrap_or_default())?;
            if by.iter().any(|b| b.id() == c.id()) {
                return Err(invalid(
                    tx!("{} is named twice as a series column.", c.name()),
                    tx!("Name each series column once."),
                ));
            }
            self.named.claim(c, &tx!("telling series apart"))?;
            by.push(c.clone());
        }
        Ok(by)
    }
}

/// What the time between two cells of a column is counted from (clockOf).
fn clock_of(c: &StageColumn) -> &'static str {
    if c.typ() == "date" {
        return "dates";
    }
    match c.schema["timezone"]["value"].as_str() {
        None | Some("naive-assumed-utc") => "local",
        Some(_) => "instants",
    }
}

/// Refuses a start and an end that no time can be counted between (requireSameClock).
fn require_same_clock(start: &StageColumn, end: &StageColumn) -> Result<()> {
    let (a, b) = (clock_of(start), clock_of(end));
    if a == b {
        return Ok(());
    }
    if a == "dates" || b == "dates" {
        return Err(invalid(
            tx!(
                "{} holds {} values and {} holds {} values, so the time between them cannot be counted.",
                start.name(),
                type_text(start.typ()),
                end.name(),
                type_text(end.typ())
            ),
            tx!("Choose two columns of dates, or two of dates and times."),
        ));
    }
    let (zoned, local) = if a == "instants" {
        (start, end)
    } else {
        (end, start)
    };
    Err(invalid(
        tx!(
            "The times in {} are instants and those in {} name no time zone, so the time between them cannot be counted.",
            zoned.name(),
            local.name()
        ),
        tx!(
            "Read the times in {} as local times first, or choose the column that states the time each passage took.",
            local.name()
        ),
    ))
}

/// Checks a boil-off step against the working view so far (boilOffPlanFor).
pub fn plan(step: &Value, cols: &[StageColumn]) -> Result<Plan> {
    require_settings(step)?;
    let readings = &step["readings"];
    let passages = readings.get("quantity").is_none();
    let mut columns = Columns {
        step,
        passages,
        named: NumberColumns::new(cols),
        sources: Vec::new(),
        units: [None; CELLS.len()],
    };
    let mut by = Vec::new();
    let mut clock = "stated";
    let stated = step.get("duration").is_some();
    let mass;
    if passages {
        mass = columns.quantity("/readings/before")?;
        columns.amount("/readings/after", Cell::After, mass)?;
        if !stated {
            let start = columns.time("/readings/start", Cell::Time)?;
            let end = columns.time("/readings/end", Cell::End)?;
            require_same_clock(start, end)?;
            clock = clock_of(start);
        }
    } else {
        mass = columns.quantity("/readings/quantity")?;
        let time = columns.time("/readings/time", Cell::Time)?;
        by = columns.series()?;
        if !stated {
            clock = clock_of(time);
        }
    }
    if stated {
        columns.duration("/duration", Cell::Duration)?;
    }
    for (key, cell) in [("added", Cell::Added), ("removed", Cell::Removed)] {
        if step.get(key).is_some() {
            columns.amount(&format!("/{key}"), cell, mass)?;
        }
    }
    let base = match step.get("base") {
        None => Base::None,
        Some(base) if base.get("column").is_some() => {
            columns.amount("/base/column", Cell::Base, mass)?;
            Base::Column
        }
        Some(base) => base["value"].as_f64().map_or(Base::First, Base::Typed),
    };
    let mut limit = None;
    if let Some(guarantee) = step.get("guarantee") {
        let given = &guarantee["limit"];
        let share = if given.get("column").is_some() {
            columns.limit("/guarantee/limit/column", mass)?
        } else {
            given.get("share").is_some()
        };
        if share && base == Base::None {
            return Err(share_of_nothing());
        }
        limit = Some(Limit {
            share,
            typed: given["share"].as_f64().or(given["amount"].as_f64()),
        });
        if guarantee.get("uncounted").is_some() {
            columns.duration("/guarantee/uncounted", Cell::Uncounted)?;
        }
    }
    check_outputs(step, cols, columns.sources[0].0.id())?;
    Ok(Plan {
        sources: columns.sources,
        by,
        clock,
        settings: Settings {
            passages,
            mass,
            base,
            limit,
            units: columns.units,
        },
    })
}

/// Whether a step of these settings calculates a value (boilOffCalculates): totals need a series, a
/// rate its base and an excess a guarantee.
fn calculates(output: &str, step: &Value) -> bool {
    let series = step["readings"].get("quantity").is_some();
    let (base, guarantee) = (step.get("base").is_some(), step.get("guarantee").is_some());
    match output {
        "rate" => base,
        "guaranteed" | "excess" => guarantee,
        "total_boil_off" | "total_days" | "mean_per_day" | "last_reading" => series,
        "mean_rate" => series && base,
        "total_guaranteed" | "total_excess" => series && guarantee,
        _ => true,
    }
}

/// The unit of a calculated value, for a step whose amounts are in t or in m³ (boilOffOutputUnit);
/// None for the one that is true or false.
fn output_unit(output: &str, mass: bool) -> Option<&'static str> {
    let (amount, per_day) = if mass { ("t", "t/d") } else { ("m3", "m3/d") };
    match output {
        "days" | "total_days" => Some("d"),
        "per_day" | "mean_per_day" => Some(per_day),
        "rate" | "mean_rate" => Some("%/d"),
        "last_reading" => None,
        _ => Some(amount),
    }
}

/// Checks the columns a step adds: what they hold, their names and IDs (checkOutputs).
fn check_outputs(step: &Value, cols: &[StageColumn], first: &str) -> Result<()> {
    let Some(columns) = listed(step, "columns", ["output", "name"]) else {
        return Err(invalid(
            tx!("The new columns are not a list of values and names."),
            tx!("Choose the values to calculate, and name the column of each."),
        ));
    };
    if columns.is_empty() {
        return Err(invalid(
            tx!("The step calculates no value."),
            tx!("Choose at least one value."),
        ));
    }
    let known = |output: &str| {
        if !OUTPUTS.contains(&output) {
            return Err(invalid(
                tx!("A boil-off step does not calculate {}.", output),
                tx!("Choose a listed value."),
            ));
        }
        if !calculates(output, step) {
            return Err(invalid(
                tx!(
                    "With these settings the step does not calculate {}: it needs a setting that is not given.",
                    output
                ),
                tx!("Leave it out, or give the settings it needs."),
            ));
        }
        Ok(())
    };
    check_added(&outputs(step), &known, cols, &|name| column_id(first, name))
}

// ---------------------------------------------------------------------------------------------
// The SQL of the rows' answers

fn numbers(of: impl IntoIterator<Item = f64>) -> String {
    let items: Vec<String> = of.into_iter().map(double).collect();
    format!("[{}]", items.join(", "))
}

/// The SQL of what the function takes of a row: its ID and its cells, as doubles, with NaN for one
/// that is empty or not read; times in milliseconds since 1970.
fn cells(plan: &Plan) -> String {
    let mut args = vec!["CAST(__rid AS DOUBLE)".to_string()];
    args.extend(CELLS.map(|cell| {
        let none = double(f64::NAN);
        let Some((column, _)) = plan.sources.iter().find(|(_, c)| *c == cell) else {
            return none;
        };
        let x = format!("CAST({} AS DOUBLE)", quote_ident(column.id()));
        if column.kind == Kind::Date {
            format!("coalesce({x} * {}, {none})", double(86_400_000.0))
        } else {
            format!("coalesce({x}, {none})")
        }
    }));
    format!("array_value({})", args.join(", "))
}

/// What the views read to work a step's columns out.
#[derive(Clone, Debug)]
pub struct Read {
    /// The hidden column that holds the answers for each row: its ID, then the values asked for.
    all: String,
    /// The SQL of the answers for the rows of a series, or for the passage in a row.
    call: String,
    /// The SQL of what tells series apart; None for passages.
    series: Option<Vec<String>>,
}

impl Read {
    fn of(plan: &Plan, asked: &[usize], all: String) -> Read {
        let rows = if plan.settings.passages {
            format!("[{}]", cells(plan))
        } else {
            format!("list({})", cells(plan))
        };
        Read {
            all,
            call: format!(
                "tw_boil_off({}, {}, {rows})",
                numbers(plan.settings.constants()),
                numbers(asked.iter().map(|i| *i as f64))
            ),
            series: (!plan.settings.passages).then(|| plan.by.iter().map(series_expr).collect()),
        }
    }

    /// The SQL of the answers (`v`, a list of numbers) for the rows of `from`, a relation, less
    /// those whose IDs are in the relation `excluded`.
    fn answers(&self, from: &str, excluded: Option<&str>) -> String {
        let kept = excluded.map_or_else(String::new, |e| {
            format!(" WHERE __rid NOT IN (SELECT rid FROM {e})")
        });
        let by = self.series.as_ref().filter(|by| !by.is_empty());
        let by = by.map_or_else(String::new, |by| format!(" GROUP BY {}", by.join(", ")));
        format!("SELECT unnest({}) AS v FROM {from}{kept}{by}", self.call)
    }
}

/// The layer that adds the answers of each row to `below`, in the hidden column.
pub fn layer(below: &str, read: &Read, excluded: Option<&str>) -> String {
    let all = quote_ident(&read.all);
    if read.series.is_none() {
        let answer = format!("{}[1]", read.call);
        let answer = excluded.map_or(answer.clone(), |e| {
            format!("CASE WHEN __rid IN (SELECT rid FROM {e}) THEN NULL ELSE {answer} END")
        });
        return format!("SELECT *, {answer} AS {all} FROM ({below}) __b");
    }
    // The rows are read twice, so they are named once.
    format!(
        "WITH __w AS ({below}) SELECT __b.*, __a.v AS {all} FROM __w __b \
         LEFT JOIN ({}) __a ON __a.v[1] = __b.__rid",
        read.answers("__w", excluded)
    )
}

/// The columns the step (with its `id` and `seq`) adds, in its order, and how the views work each
/// out (boilOffDerived).
pub fn derived(step: &Value, plan: &Plan) -> Vec<(StageColumn, Derived)> {
    let first = &plan.sources[0].0;
    let reads = columns(step);
    let named = outputs(step);
    // The answers are worked out once, in a hidden column; no column ID of a schema holds a #.
    let name = named.first().map_or("", |(_, name)| name);
    let all = format!("{}#", column_id(first.id(), name));
    let of: Vec<&str> = named.iter().map(|(output, _)| *output).collect();
    let read = Read::of(plan, &asked(&of), all.clone());
    named
        .into_iter()
        .enumerate()
        .map(|(i, (output, name))| {
            let id = column_id(first.id(), name);
            let unit = output_unit(output, plan.settings.mass);
            let mut column = calculated_column(step, first, &id, name, unit);
            let mut sql = format!("{}[{}]", quote_ident(&all), i + 2);
            if output == "last_reading" {
                let seq = &step["seq"];
                column.schema["type"] = user_detection_of(json!("boolean"), seq);
                column.schema["role"] = user_detection_of(json!("text"), seq);
                column.kind = Kind::Boolean;
                sql = format!("coalesce({sql} = 1, false)");
            }
            let derived = Derived {
                id,
                source: first.id().to_string(),
                reads: reads.clone(),
                sql,
                below: if i == 0 {
                    Below::BoilOff(read.clone())
                } else {
                    Below::Nothing
                },
            };
            (column, derived)
        })
        .collect()
}

// ---------------------------------------------------------------------------------------------
// What the step makes of the rows

/// The rows that lack a value for one reason, and the first of them (BoilOffGap).
struct Gaps {
    rows: u64,
    /// The row of the cell at fault, which may be an earlier one than the row that lacks the value.
    row: i64,
    first: Gap,
}

/// Two sums and the number of the rows added up.
#[derive(Default)]
struct Sums {
    rows: u64,
    first: f64,
    second: f64,
}

impl Sums {
    fn add(&mut self, first: f64, second: f64) {
        self.rows += 1;
        self.first += first;
        self.second += second;
    }

    /// A sum of at least one row, when it is not past the largest number.
    fn of(&self, sum: f64) -> Option<f64> {
        (self.rows > 0 && sum.is_finite()).then_some(sum + 0.0)
    }
}

/// What the rows of a step come to, added in row order (summary).
#[derive(Default)]
struct Tally {
    rows: u64,
    calculated: u64,
    /// The readings that have one before them, or the passages.
    intervals: u64,
    /// The series with a reading.
    series: u64,
    no_totals: u64,
    /// By the place of the reason in REASONS.
    gaps: [Option<Gaps>; REASONS.len()],
    /// The boil-off and the days of the rows that have both.
    total: Sums,
    /// The rows whose quantity grew, with the first of them and its boil-off.
    rises: u64,
    first_rise: Option<(i64, f64)>,
    /// The row with the highest boil-off per day, that boil-off and its rate.
    highest: Option<(i64, f64, Option<f64>)>,
    /// The row whose stated time is furthest from the time between the readings, and both in days.
    stated_time: Option<(i64, f64, f64)>,
    /// What was guaranteed and the excess of the rows that have one, those above it, and the row
    /// with the largest excess.
    against: Sums,
    above: u64,
    most: Option<(i64, f64)>,
}

impl Tally {
    fn add(&mut self, answer: &Answer) {
        let row = answer.row;
        let value = |output: &str| answer.values[place_of(output)];
        self.rows += 1;
        self.series += u64::from(answer.kind == RowKind::First);
        self.no_totals += u64::from(answer.no_totals);
        if answer.kind == RowKind::Interval {
            self.intervals += 1;
            self.calculated += u64::from(answer.fault.is_none());
        }
        if let Some(fault) = answer.fault {
            let gaps = &mut self.gaps[fault.gap.reason()];
            let of = gaps.get_or_insert(Gaps {
                rows: 0,
                row: fault.row,
                first: fault.gap,
            });
            of.rows += 1;
        }
        let (lost, days) = (value("boil_off"), value("days"));
        if let Some((lost, days)) = lost.zip(days) {
            self.total.add(lost, days);
        }
        if let Some(lost) = lost.filter(|lost| *lost < -AMOUNT_ROUNDING) {
            self.rises += 1;
            self.first_rise.get_or_insert((row, lost));
        }
        if let Some(per_day) = value("per_day")
            && self.highest.is_none_or(|(_, most, _)| per_day > most)
        {
            self.highest = Some((row, per_day, value("rate")));
        }
        if let Some(excess) = value("excess") {
            self.against
                .add(value("guaranteed").unwrap_or(f64::NAN), excess);
            if excess > AMOUNT_ROUNDING {
                self.above += 1;
                if self.most.is_none_or(|(_, most)| excess > most) {
                    self.most = Some((row, excess));
                }
            }
        }
        if let Some((stated, between)) = days.zip(answer.between) {
            let furthest = self
                .stated_time
                .map_or(0.0, |(_, stated, between)| (stated - between).abs());
            if (stated - between).abs() > furthest {
                self.stated_time = Some((row, stated, between));
            }
        }
    }
}

/// What the step makes of the rows of `view`, a relation with the row IDs as `__rid`, as previews,
/// results and the audit log state it (BoilOffSummary). Refused when the step does not fit the
/// view's columns, or when it would give no row all its values (requireBoilOff).
pub fn summary_of(
    conn: &Connection,
    view: &str,
    step: &Value,
    cols: &[StageColumn],
) -> Result<Value> {
    let plan = plan(step, cols)?;
    let every: Vec<usize> = (0..ANSWERS).collect();
    let numbers: Vec<String> = (1..=ANSWERS).map(|i| format!("v[{i}]")).collect();
    let sql = format!(
        "SELECT {} FROM ({}) ORDER BY v[1]",
        numbers.join(", "),
        Read::of(&plan, &every, String::new()).answers(view, None)
    );
    let mut tally = Tally::default();
    let mut query = conn.prepare(&sql)?;
    let mut rows = query.query([])?;
    while let Some(r) = rows.next()? {
        tally.add(&Answer::read(r)?);
    }
    if tally.rows > 0 && tally.calculated == 0 {
        return Err(refused(&plan, &tally));
    }
    let Tally { total, against, .. } = &tally;
    let gaps: Vec<Value> = tally
        .gaps
        .iter()
        .zip(REASONS)
        .filter_map(|(gaps, reason)| {
            let gaps = gaps.as_ref()?;
            let mut first = json!({ "row": gaps.row });
            if let Some(cell) = gaps.first.cell() {
                first["column"] = json!(name_of(&plan, cell));
            }
            if let Some(value) = gaps.first.value() {
                first["value"] = json!(value);
            }
            Some(json!({ "reason": reason, "rows": gaps.rows, "first": first }))
        })
        .collect();
    Ok(json!({
        "unit": if plan.settings.mass { "t" } else { "m3" },
        "clock": plan.clock,
        "rows": tally.rows,
        "calculated": tally.calculated,
        "series": (!plan.settings.passages).then_some(tally.series),
        "total": (total.rows > 0).then(|| json!({
            "boilOff": total.of(total.first),
            "days": total.of(total.second),
        })),
        "gaps": gaps,
        "noTotals": tally.no_totals,
        "rises": tally.first_rise.map(|(row, lost)| json!({
            "rows": tally.rises,
            "first": { "row": row, "boilOff": lost },
        })),
        "highest": tally.highest
            .map(|(row, per_day, rate)| json!({ "row": row, "perDay": per_day, "rate": rate })),
        "statedTime": tally.stated_time
            .map(|(row, stated, between)| json!({ "row": row, "stated": stated, "between": between })),
        "guarantee": plan.settings.limit.map(|_| json!({
            "rows": against.rows,
            "above": tally.above,
            "guaranteed": against.of(against.first),
            "excess": against.of(against.second),
            "most": tally.most.map(|(row, excess)| json!({ "row": row, "excess": excess })),
        })),
    }))
}

/// The name of the column that a cell is read from.
fn name_of(plan: &Plan, cell: Cell) -> &str {
    let source = plan.sources.iter().find(|(_, c)| *c == cell);
    source.map_or("", |(column, _)| column.name())
}

/// The refusal of a step that would give no row all its values (requireBoilOff): its columns are
/// not what it takes them for.
fn refused(plan: &Plan, tally: &Tally) -> EngineError {
    // The reason of the most rows; of several as frequent, the first.
    let mut most: Option<&Gaps> = None;
    for gaps in tally.gaps.iter().flatten() {
        if most.is_none_or(|m| gaps.rows > m.rows) {
            most = Some(gaps);
        }
    }
    let alone = tally.intervals == 0;
    let Some(gaps) = most.filter(|m| !alone || tally.series <= m.rows) else {
        return invalid(
            tx!("No reading has one before it to be compared with: every series has only one."),
            tx!(
                "Tell series apart only by columns whose values stay the same from one reading to the next, such as the voyage."
            ),
        );
    };
    let n = gaps.row + 1;
    match gaps.first {
        Gap::Missing(cell) => invalid(
            tx!(
                "No row has all the values the step calculates: row {} has no value in {}.",
                n,
                name_of(plan, cell)
            ),
            tx!("Check that each value is read from the column that holds it."),
        ),
        Gap::Impossible(cell, value) => invalid(
            tx!(
                "No row has all the values the step calculates: row {} has {} in {}, which cannot be.",
                n,
                canonical_number(value),
                name_of(plan, cell)
            ),
            tx!(
                "Check that each value is read from the column that holds it, and the unit of each column."
            ),
        ),
        Gap::Backwards => invalid(
            tx!(
                "No row has all the values the step calculates: the passage in row {} ends before it starts.",
                n
            ),
            tx!("Check which column holds the start and which the end."),
        ),
        Gap::Uncounted(days) => invalid(
            tx!(
                "No row has all the values the step calculates: up to row {}, {} days in {} do not count, which is longer than the time there was.",
                n,
                canonical_number(js_round(days * 10_000.0) / 10_000.0),
                name_of(plan, Cell::Uncounted)
            ),
            tx!("Check which column holds the time that does not count, and its unit."),
        ),
        Gap::NoTime => invalid(
            if plan.settings.passages {
                tx!(
                    "No row has all the values the step calculates: the passage in row {} took no time.",
                    n
                )
            } else {
                tx!(
                    "No row has all the values the step calculates: no time passed between the reading in row {} and the one before it.",
                    n
                )
            },
            tx!("Check which column holds which time."),
        ),
    }
}

/// The step in plain language (describeBoilOff), written with `tx!` so the interface can translate
/// it.
pub fn describe(step: &Value, cols: &[StageColumn]) -> Text {
    let column = |id: &str| cols.iter().find(|c| c.id() == id);
    let name = |place: &str| -> Option<String> {
        let id = step.pointer(place)?.as_str()?;
        Some(column(id).map_or(id, StageColumn::name).to_string())
    };
    let named = |place: &str| name(place).unwrap_or_default();
    let typed = |place: &str| step.pointer(place).and_then(Value::as_f64);
    let readings = step["readings"].get("quantity").is_some();
    let first = if readings {
        "/readings/quantity"
    } else {
        "/readings/before"
    };
    let unit = step
        .pointer(first)
        .and_then(Value::as_str)
        .and_then(column)
        .and_then(|c| get_unit(c.schema["unit"]["value"].as_str()?));
    let unit = if unit.is_some_and(|u| u.quantity == "mass") {
        "t"
    } else {
        "m3"
    };
    let mut parts = Vec::new();
    if readings {
        let by = step["readings"]["by"].as_array().map_or(0, Vec::len);
        let by: Vec<String> = (0..by)
            .map(|i| named(&format!("/readings/by/{i}")))
            .collect();
        parts.push(if by.is_empty() {
            tx!("all rows as one series in time order")
        } else {
            tx!("each series of {} in time order", by.join(", "))
        });
    } else if let Some((start, end)) = name("/readings/start").zip(name("/readings/end")) {
        parts.push(tx!("the time from {} to {}", start, end));
    }
    if let Some(duration) = name("/duration") {
        parts.push(tx!("the time as {} states it", duration));
    }
    if let Some(added) = name("/added") {
        parts.push(tx!("plus what was put in, in {}", added));
    }
    if let Some(removed) = name("/removed") {
        parts.push(tx!("less what was taken out, in {}", removed));
    }
    if step.get("base").is_some() {
        parts.push(if let Some(value) = typed("/base/value") {
            tx!(
                "the rate as a share of {} {}",
                canonical_number(value),
                unit
            )
        } else if let Some(base) = name("/base/column") {
            tx!("the rate as a share of {}", base)
        } else if readings {
            tx!("the rate as a share of the first reading of each series")
        } else {
            tx!("the rate as a share of {}", named(first))
        });
    }
    if step.get("guarantee").is_some() {
        parts.push(if let Some(share) = typed("/guarantee/limit/share") {
            tx!(
                "against a guaranteed {} % of it per day",
                canonical_number(share)
            )
        } else if let Some(amount) = typed("/guarantee/limit/amount") {
            tx!(
                "against a guaranteed {} {} per day",
                canonical_number(amount),
                unit
            )
        } else {
            tx!(
                "against the guaranteed boil-off in {}",
                named("/guarantee/limit/column")
            )
        });
        if let Some(uncounted) = name("/guarantee/uncounted") {
            parts.push(tx!("the time in {} not counted", uncounted));
        }
    }
    let names: Vec<&str> = outputs(step).into_iter().map(|(_, name)| name).collect();
    let how = chain_texts(&parts, "; ");
    if readings {
        tx!(
            "Calculate {} from the readings of {} at the times in {}: {}",
            names.join(", "),
            named(first),
            named("/readings/time"),
            how
        )
    } else {
        tx!(
            "Calculate {} for the passage in each row, from {} before it to {} after it: {}",
            names.join(", "),
            named(first),
            named("/readings/after"),
            how
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::boil_off::Fault;

    fn whole() -> Value {
        json!({
            "kind": "boil_off",
            "readings": { "quantity": "c1", "time": "c2", "by": ["c3", "c4"] },
            "duration": "c5", "added": "c6", "removed": "c7",
            "base": { "column": "c8" },
            "guarantee": { "limit": { "column": "c9" }, "uncounted": "c10" },
            "columns": [{ "output": "per_day", "name": " Boil-off / day " }]
        })
    }

    #[test]
    fn its_columns_are_read_first_quantity_first_and_each_taken_to_another() {
        let step = whole();
        let read: Vec<String> = (1..=10).map(|i| format!("c{i}")).collect();
        assert_eq!(columns(&step), read);
        assert_eq!(
            first_of(&step),
            ("c1".into(), "c1~boil_Boil_off___day".into())
        );
        let mapped = map_columns(&step, &|c| format!("{c}~a"));
        let to: Vec<String> = read.iter().map(|c| format!("{c}~a")).collect();
        assert_eq!(columns(&mapped), to);
        assert_eq!(map_columns(&mapped, &|c| c.replace("~a", "")), step);
        let passage = json!({
            "readings": { "end": "e", "start": "s", "after": "a", "before": "b" },
            "base": { "reading": "first" }, "guarantee": { "limit": { "amount": 200 } },
            "columns": []
        });
        assert_eq!(columns(&passage), ["b", "a", "s", "e"]);
    }

    #[test]
    fn every_value_has_a_unit_of_the_registry_and_only_what_the_settings_lead_to_is_calculated() {
        for mass in [false, true] {
            for output in OUTPUTS {
                let unit = output_unit(output, mass);
                assert_eq!(
                    unit.is_some_and(|u| get_unit(u).is_some()),
                    output != "last_reading",
                    "{output}"
                );
            }
        }
        let calculated = |step: &Value| -> Vec<&str> {
            let all = OUTPUTS.into_iter();
            all.filter(|o| calculates(o, step)).collect()
        };
        assert_eq!(calculated(&whole()), OUTPUTS);
        let passage = json!({ "readings": { "before": "b", "after": "a" }, "duration": "d" });
        assert_eq!(calculated(&passage), ["boil_off", "days", "per_day"]);
        let log = json!({ "readings": { "quantity": "q", "time": "t", "by": [] } });
        assert_eq!(
            calculated(&log),
            [
                "boil_off",
                "days",
                "per_day",
                "total_boil_off",
                "total_days",
                "mean_per_day",
                "last_reading"
            ]
        );
    }

    #[test]
    fn a_summary_names_the_first_row_of_each_reason_and_the_largest_of_each_kind() {
        let answer = |row: i64, lost: f64, days: f64, excess: f64| {
            let mut values = [None; OUTPUTS.len()];
            for (output, x) in [
                ("boil_off", lost),
                ("days", days),
                ("per_day", lost / days),
                ("guaranteed", 100.0 * days),
                ("excess", excess),
            ] {
                values[place_of(output)] = Some(x);
            }
            Answer {
                row,
                values,
                kind: RowKind::Interval,
                no_totals: false,
                fault: None,
                between: Some(1.0),
            }
        };
        let mut tally = Tally::default();
        tally.add(&answer(1, 120.0, 1.0, 20.0));
        tally.add(&answer(2, -5.0, 1.0, -105.0));
        tally.add(&answer(3, 240.0, 2.0, 40.0));
        tally.add(&answer(4, 0.0000001, 3.0, 0.0000001));
        for row in [5, 6] {
            let fault = Fault {
                row: row - 2,
                gap: Gap::Impossible(Cell::Added, -1.0),
            };
            tally.add(&Answer {
                fault: Some(fault),
                ..answer(row, 0.0, 1.0, 0.0)
            });
        }
        assert_eq!((tally.rows, tally.calculated, tally.intervals), (6, 4, 6));
        assert_eq!((tally.rises, tally.first_rise), (1, Some((2, -5.0))));
        assert_eq!(tally.highest, Some((1, 120.0, None)));
        assert_eq!((tally.above, tally.most), (2, Some((3, 40.0))));
        assert_eq!(tally.stated_time, Some((4, 3.0, 1.0)));
        let gaps = tally.gaps[1].as_ref().expect("a gap");
        assert_eq!((gaps.rows, gaps.row), (2, 3));
    }
}
