//! What a daily or monthly report reads (SAD decision D-52), as engine/report-rows.ts has it: its
//! settings checked against the dataset's output, the days it covers, and each series' value on
//! each of them with what is behind it. The output must have one row for each series and day;
//! anything else is refused with the way to get there. production_report.rs makes the figures of
//! what is read here. The checks run in the TypeScript's order, with its texts.

use crate::canonical::stringify;
use crate::compared_values::{
    ADDABLE, Readings, ReadingsAt, SideColumn, finite, hours_ms, is_partial,
};
use crate::digest::{Cell, cell_at};
use crate::engine::{Dataset, Engine, output_before, resampled_hours};
use crate::error::{EngineError, Result, Text};
use crate::export::order_by;
use crate::import::quote_ident;
use crate::parse::Kind;
use crate::reconcile::day_number;
use crate::resample::{Periods, add_days, interval_word, time_weighted};
use crate::steps::{Derived, Resampled, StageColumn, Stages};
use crate::stream::each_batch;
use crate::time::{MS_PER_DAY, civil_from_days, date_text, days_from_civil, iso_from_millis};
use crate::tx;
use crate::units::{get_unit, rate_parts};
use duckdb::arrow::array::AsArray;
use duckdb::arrow::datatypes::Int64Type;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};

/// The most series, such as wells, a report has (MAX_REPORT_SERIES).
pub const MAX_REPORT_SERIES: usize = 10_000;
/// The most values, such as oil, gas and water, a report gives of each series (MAX_REPORT_VALUES).
pub const MAX_REPORT_VALUES: usize = 30;

fn invalid(message: Text, fix: Text) -> EngineError {
    EngineError::invalid(message, fix)
}

fn cancelled() -> EngineError {
    EngineError::new(
        "CANCELLED",
        tx!("The operation was cancelled."),
        tx!("Start the operation again when you are ready."),
    )
}

// ---------------------------------------------------------------------------------------------
// The settings

/// How a value adds up (ReportBasis).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Basis {
    Total,
    Mean,
    Last,
}

impl Basis {
    fn of(name: &Value) -> Option<Basis> {
        match name.as_str()? {
            "total" => Some(Basis::Total),
            "mean" => Some(Basis::Mean),
            "last" => Some(Basis::Last),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Basis::Total => "total",
            Basis::Mean => "mean",
            Basis::Last => "last",
        }
    }
}

/// The settings of a request (ReportSettings), checked for their form.
#[derive(Clone, Debug)]
pub struct Settings {
    pub monthly: bool,
    /// The day or the month asked for; None for the last one with a row.
    of: Option<String>,
    pub date: String,
    pub series: Vec<String>,
    pub values: Vec<(String, Basis)>,
}

impl Settings {
    /// readSettings.
    pub fn read(raw: &Value) -> Result<Settings> {
        let monthly = match raw["period"].as_str() {
            Some("day") => false,
            Some("month") => true,
            _ => {
                return Err(invalid(
                    tx!("The report's period is not a day or a month."),
                    tx!("Choose a daily or a monthly report."),
                ));
            }
        };
        let given = raw.get("of");
        let of = match given {
            Some(Value::Null) => None,
            Some(Value::String(of)) if first_day(monthly, of).is_some() => Some(of.clone()),
            _ => {
                let written = given.map_or_else(|| "undefined".to_string(), stringify);
                return Err(if monthly {
                    invalid(
                        tx!("The month {} is not a month written YYYY-MM.", written),
                        tx!("Give the month of the report, or none for the last month with a row."),
                    )
                } else {
                    invalid(
                        tx!("The day {} is not a date written YYYY-MM-DD.", written),
                        tx!("Give the day of the report, or none for the last day with a row."),
                    )
                });
            }
        };
        let series: Option<Vec<String>> = raw["series"].as_array().and_then(|list| {
            list.iter()
                .map(|c| c.as_str().map(String::from))
                .collect::<Option<_>>()
        });
        let Some(series) = series else {
            return Err(invalid(
                tx!("The series columns are not a list of column IDs."),
                tx!("Give the columns that tell series apart, or none."),
            ));
        };
        let malformed = || {
            invalid(
                tx!(
                    "The report's values are not a list of a number column and how it adds up each."
                ),
                tx!("Give each value as a number column with total, mean or last."),
            )
        };
        let values = raw["values"].as_array().ok_or_else(malformed)?;
        if values.is_empty() {
            return Err(invalid(
                tx!("Choose at least one value to report."),
                tx!("Add a number column."),
            ));
        }
        let values: Vec<(String, Basis)> = values
            .iter()
            .map(|v| {
                let column = v["column"].as_str().map(String::from)?;
                Some((column, Basis::of(&v["as"])?))
            })
            .collect::<Option<_>>()
            .ok_or_else(malformed)?;
        if values.len() > MAX_REPORT_VALUES {
            return Err(invalid(
                tx!(
                    "A report gives at most {} values of each series, and this one asks for {}.",
                    MAX_REPORT_VALUES,
                    values.len()
                ),
                tx!("Choose fewer values, or make a second report of the others."),
            ));
        }
        Ok(Settings {
            monthly,
            of,
            date: raw["date"].as_str().unwrap_or("").to_string(),
            series,
            values,
        })
    }

    /// The settings a report was made with, its day or month named.
    pub fn json(&self, of: &str) -> Value {
        json!({
            "period": if self.monthly { "month" } else { "day" },
            "of": of,
            "date": self.date,
            "series": self.series,
            "values": self
                .values
                .iter()
                .map(|(column, basis)| json!({ "column": column, "as": basis.name() }))
                .collect::<Vec<_>>(),
        })
    }
}

/// The day a report's text names, or the first day of its month; None for a text that names none.
fn first_day(monthly: bool, of: &str) -> Option<i64> {
    let text = if monthly {
        format!("{of}-01")
    } else {
        of.to_string()
    };
    day_number(&Value::String(text))
}

/// A value of the report with what its figures need (Value).
pub struct ValueColumn {
    pub column: StageColumn,
    pub basis: Basis,
    pub adds: bool,
    /// For a rate that is totalled: the unit of its amounts, and the milliseconds of its unit of time.
    pub rate: Option<(String, f64)>,
}

fn unit_of(c: &StageColumn) -> Option<&str> {
    c.schema["unit"]["value"].as_str()
}

fn check_value(column: &StageColumn, basis: Basis) -> Result<ValueColumn> {
    let (name, unit) = (column.name(), unit_of(column));
    if !matches!(column.typ(), "number" | "integer") {
        return Err(invalid(
            tx!("{} is not a number column, so it cannot be reported.", name),
            tx!("Choose a number column."),
        ));
    }
    let quantity = unit.and_then(get_unit).map(|u| u.quantity.as_str());
    let parts = unit.and_then(rate_parts);
    let amounts = quantity.is_none_or(|q| ADDABLE.contains(&q));
    if let (Basis::Total, false, None, Some(unit)) = (basis, amounts, parts, unit) {
        return Err(invalid(
            tx!(
                "{} is in {}, and values in {} do not add up to a total.",
                name,
                unit,
                unit
            ),
            tx!("Report the mean or the last value of {} instead.", name),
        ));
    }
    Ok(ValueColumn {
        column: column.clone(),
        basis,
        adds: basis == Basis::Total || (basis == Basis::Last && amounts),
        rate: parts
            .filter(|_| basis == Basis::Total)
            .map(|(amount, per_ms)| (amount.code.clone(), per_ms)),
    })
}

/// The columns a report reads, checked against the output's (Columns).
pub struct Columns {
    pub date: StageColumn,
    pub series: Vec<StageColumn>,
    pub values: Vec<ValueColumn>,
}

fn no_column(d: &Dataset, id: &str) -> EngineError {
    EngineError::not_found(
        tx!("Dataset {} has no column {} at this stage.", d.id, id),
        tx!("Choose a listed column."),
    )
}

/// checkColumns.
pub fn check_columns(d: &Dataset, stages: &Stages, s: &Settings) -> Result<Columns> {
    let visible = |id: &str| -> Result<&StageColumn> {
        let c = stages.output.iter().find(|c| c.id() == id);
        c.ok_or_else(|| no_column(d, id))
    };
    let date = visible(&s.date)?;
    if !matches!(date.typ(), "date" | "datetime") {
        return Err(invalid(
            tx!(
                "{} is not a date or date-time column, so it cannot say which day a row is of.",
                date.name()
            ),
            tx!("Choose a date or date-time column."),
        ));
    }
    let mut series: Vec<StageColumn> = Vec::with_capacity(s.series.len());
    for id in &s.series {
        let c = visible(id)?;
        if c.id() == date.id() {
            return Err(invalid(
                tx!(
                    "{} is the date column, so it cannot also name the series.",
                    c.name()
                ),
                tx!("Choose other series columns."),
            ));
        }
        if c.typ() == "geometry" {
            return Err(invalid(
                tx!("{} holds geometries, which do not name a series.", c.name()),
                tx!("Choose a column such as the well or the meter."),
            ));
        }
        if series.iter().any(|x| x.id() == c.id()) {
            return Err(invalid(
                tx!("{} is named twice as a series column.", c.name()),
                tx!("Name each series column once."),
            ));
        }
        series.push(c.clone());
    }
    let mut values: Vec<ValueColumn> = Vec::with_capacity(s.values.len());
    for (id, basis) in &s.values {
        let c = visible(id)?;
        if series.iter().any(|x| x.id() == c.id()) {
            return Err(invalid(
                tx!(
                    "{} names the series, so it cannot also be a value of the report.",
                    c.name()
                ),
                tx!("Report it as a value or name the series by it, not both."),
            ));
        }
        if values.iter().any(|x| x.column.id() == c.id()) {
            return Err(invalid(
                tx!("{} is reported twice.", c.name()),
                tx!("Report each value once."),
            ));
        }
        values.push(check_value(c, *basis)?);
    }
    if let Some(r) = &stages.resample
        && r.step["interval"] != "day"
    {
        return Err(invalid(
            tx!(
                "The output is resampled by {}, and a report needs one row for each day.",
                interval_word(r.step["interval"].as_str().unwrap_or_default())
            ),
            tx!(
                "Remove step {}, then resample by the day.",
                r.step["id"].as_str().unwrap_or_default()
            ),
        ));
    }
    Ok(Columns {
        date: date.clone(),
        series,
        values,
    })
}

// ---------------------------------------------------------------------------------------------
// The days, as days since 1970-01-01

/// The day a row is of, or None for a row without a date; a time that is not midnight is refused
/// (dayOf).
fn day_of(v: &Cell, column: &StageColumn) -> Result<Option<i64>> {
    match v {
        Cell::Date(d) => Ok(Some(*d)),
        Cell::DateTime(ms) if ms.rem_euclid(MS_PER_DAY) == 0 => Ok(Some(ms.div_euclid(MS_PER_DAY))),
        Cell::DateTime(ms) => Err(invalid(
            tx!(
                "{} holds times of the day, such as {}, and a report needs one row for each day.",
                column.name(),
                iso_from_millis(*ms)
            ),
            tx!("Resample by the day first, with the hour and the time zone each day starts at."),
        )),
        _ => Ok(None),
    }
}

/// What a report covers (Period).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Period {
    pub of: String,
    /// The first and the last day of the report: a daily one's month up to its day, or all of a
    /// monthly one's month.
    pub from: i64,
    pub to: i64,
    /// The first day read: `from`, or the day before the report's when it lies in the month before.
    pub first: i64,
    /// The place among the days read of the day before a daily report's.
    pub before: Option<usize>,
}

impl Period {
    /// periodOf; `last` is the last day with a row.
    pub fn of(s: &Settings, last: i64) -> Period {
        let (y, m, _) = civil_from_days(
            s.of.as_deref()
                .and_then(|of| first_day(s.monthly, of))
                .unwrap_or(last),
        );
        let from = days_from_civil(y, m, 1);
        if s.monthly {
            let of = date_text(from)[..7].to_string();
            let to = days_from_civil(if m == 12 { y + 1 } else { y }, m % 12 + 1, 1) - 1;
            return Period {
                of,
                from,
                to,
                first: from,
                before: None,
            };
        }
        let of = s.of.clone().unwrap_or_else(|| date_text(last));
        let to = first_day(false, &of).unwrap_or(last);
        // The day before the first of the year 0 has no date.
        let outside = to == from && add_days(&of, -1).is_some();
        let first = if outside { from - 1 } else { from };
        Period {
            of,
            from,
            to,
            first,
            before: (to > first).then(|| (to - first - 1) as usize),
        }
    }

    /// How many days are read.
    pub fn read(&self) -> usize {
        (self.to - self.first + 1) as usize
    }

    /// The place among the days read of the first day of the report.
    pub fn offset(&self) -> usize {
        (self.from - self.first) as usize
    }

    /// The place of the last day: the day a daily report is of, and the last of a monthly one's.
    pub fn day(&self) -> usize {
        self.read() - 1
    }
}

// ---------------------------------------------------------------------------------------------
// The rows

/// What is known of one series: its rows, values and amounts on each day read, and what is behind
/// them (Series).
pub struct Series {
    /// The cells of the columns that name it.
    pub key: Vec<Cell>,
    /// Whether it has a row on each day.
    pub rows: Vec<bool>,
    /// Each day's values, one after another; NaN where there is none.
    values: Vec<f64>,
    /// The amounts of the rates that are totalled, in the same places.
    amounts: Vec<f64>,
    /// What the resampled output says of the readings behind the values that are not simply of a
    /// whole day.
    behind: HashMap<usize, Readings>,
    /// The entries that changed each column's cells by hand, by day and the column's place in a note.
    changed: HashMap<usize, Vec<u64>>,
    width: usize,
    noted: usize,
}

impl Series {
    fn new(key: Vec<Cell>, days: usize, width: usize, noted: usize) -> Series {
        Series {
            key,
            rows: vec![false; days],
            values: vec![f64::NAN; days * width],
            amounts: vec![f64::NAN; days * width],
            behind: HashMap::new(),
            changed: HashMap::new(),
            width,
            noted,
        }
    }

    fn at(&self, day: usize, value: usize) -> usize {
        day * self.width + value
    }

    pub fn value(&self, day: usize, value: usize) -> Option<f64> {
        Some(self.values[self.at(day, value)]).filter(|v| !v.is_nan())
    }

    pub fn amount(&self, day: usize, value: usize) -> Option<f64> {
        Some(self.amounts[self.at(day, value)]).filter(|v| !v.is_nan())
    }

    pub fn behind(&self, day: usize, value: usize) -> Option<Readings> {
        self.behind.get(&self.at(day, value)).copied()
    }

    /// Whether it has at least one of the values on a day.
    pub fn reports(&self, day: usize) -> bool {
        (0..self.width).any(|v| self.value(day, v).is_some())
    }

    /// Notes that `seq` changed a cell of the column at `place` on a day.
    fn change(&mut self, day: usize, place: usize, seq: u64) {
        let seqs = self.changed.entry(day * self.noted + place).or_default();
        if !seqs.contains(&seq) {
            seqs.push(seq);
        }
    }

    /// The entries that changed a column's cells on a day, in order.
    pub fn changes(&self, day: usize, place: usize) -> Vec<u64> {
        let mut seqs = self
            .changed
            .get(&(day * self.noted + place))
            .cloned()
            .unwrap_or_default();
        seqs.sort_unstable();
        seqs
    }
}

/// The dataset's own columns that a column's values come from: itself, or all that its steps read
/// (View.sources).
fn sources(derived: &[Derived], id: &str) -> HashSet<String> {
    let mut found = HashSet::new();
    let mut open = vec![(id.to_string(), derived.len())];
    while let Some((id, limit)) = open.pop() {
        match derived[..limit].iter().rposition(|d| d.id == id) {
            Some(at) => open.extend(derived[at].reads.iter().map(|read| (read.clone(), at))),
            None => {
                found.insert(id);
            }
        }
    }
    found
}

/// The text that tells one group of cells from another.
fn key_of<'a>(cells: impl Iterator<Item = &'a Cell>) -> String {
    let mut key = String::new();
    let mut one = String::new();
    for c in cells {
        one.clear();
        c.canonical(&mut one);
        key.push_str(&format!("{}:{one}", one.len()));
    }
    key
}

/// The first and the last day with a row, and the rows without a date.
pub struct Span {
    pub first: i64,
    pub last: i64,
    pub undated: u64,
}

/// Reads the days of every row of the output, in row order; None when no row has a date.
pub fn read_span(
    engine: &Engine,
    d: &Dataset,
    date: &StageColumn,
    cancel: &AtomicBool,
) -> Result<Option<Span>> {
    let sql = format!(
        "SELECT {} FROM {}{}",
        quote_ident(date.id()),
        quote_ident(&d.out_view()),
        order_by(d.out_ordered())
    );
    let mut days: Option<(i64, i64)> = None;
    let mut undated = 0;
    each_batch(&engine.conn, &sql, |batch| {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        for i in 0..batch.num_rows() {
            match day_of(&cell_at(batch.column(0), i, date.kind), date)? {
                Some(on) => {
                    let (first, last) = days.unwrap_or((on, on));
                    days = Some((first.min(on), last.max(on)));
                }
                None => undated += 1,
            }
        }
        Ok(())
    })?;
    Ok(days.map(|(first, last)| Span {
        first,
        last,
        undated,
    }))
}

/// Reads the rows of the days a report reads (readRows): each series in the order of its first
/// row, with its values and what is behind them, and how many rows there are.
pub fn read_rows(
    engine: &Engine,
    d: &Dataset,
    stages: &Stages,
    columns: &Columns,
    period: &Period,
    cancel: &AtomicBool,
) -> Result<(Vec<Series>, u64)> {
    let Columns {
        date,
        series: named,
        values,
    } = columns;
    let resample = stages.resample.as_ref().map(|r| &r.step);
    let noted = 1 + named.len() + values.len();
    // A resampled output's own columns say what is behind its values; its rows are few.
    let cols: Vec<&StageColumn> = if resample.is_some() {
        stages.output.iter().collect()
    } else {
        std::iter::once(date)
            .chain(named)
            .chain(values.iter().map(|v| &v.column))
            .collect()
    };
    let place = |id: &str| -> Result<usize> {
        let at = cols.iter().position(|c| c.id() == id);
        at.ok_or_else(|| no_column(d, id))
    };
    let date_at = place(date.id())?;
    let series_at: Vec<usize> = named.iter().map(|c| place(c.id())).collect::<Result<_>>()?;
    let value_at: Vec<usize> = values
        .iter()
        .map(|v| place(v.column.id()))
        .collect::<Result<_>>()?;
    let side: Vec<SideColumn> = cols.iter().map(|c| side_column(c)).collect();
    let readings: Vec<Option<ReadingsAt>> = values
        .iter()
        .map(|v| ReadingsAt::of(resample, &side, &side_column(&v.column)))
        .collect();
    let hours = match &stages.resample {
        Some(r) => hours_of(engine, d, stages, r, values)?,
        None => Vec::new(),
    };
    if cancel.load(Ordering::Relaxed) {
        return Err(cancelled());
    }

    // The cells changed by hand that are behind the columns, by row: the column's place in a note
    // and the entry. A resampled output's rows are not the dataset's: its edited readings are
    // placed in the rows they are part of afterwards.
    let mut edited: HashMap<u64, Vec<(usize, u64)>> = HashMap::new();
    if resample.is_none() && !d.edits.is_empty() {
        for (place, c) in cols.iter().enumerate() {
            let behind = sources(&stages.derived, c.id());
            for ((column, row), (_, seq)) in &d.edits {
                if behind.contains(column) {
                    edited.entry(*row).or_default().push((place, *seq));
                }
            }
        }
    }
    let step = resample.filter(|_| !d.edits.is_empty());
    let mut made_at: Vec<usize> = Vec::new();
    if let Some(s) = step {
        for by in s["by"].as_array().into_iter().flatten() {
            made_at.push(place(by.as_str().unwrap_or_default())?);
        }
        let time = s["time"].as_str().unwrap_or_default();
        made_at.push(place(&format!("{time}~agg-period"))?);
    }
    let mut made: HashMap<String, (usize, usize)> = HashMap::new();

    let select: Vec<String> = cols.iter().map(|c| quote_ident(c.id())).collect();
    let sql = format!(
        "SELECT CAST(__rid AS BIGINT), {} FROM {}{}",
        select.join(", "),
        quote_ident(&d.out_view()),
        order_by(d.out_ordered())
    );
    let mut all: Vec<Series> = Vec::new();
    let mut found: HashMap<String, usize> = HashMap::new();
    let mut rows = 0u64;
    each_batch(&engine.conn, &sql, |batch| {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        let rids = batch.column(0).as_primitive::<Int64Type>();
        for i in 0..batch.num_rows() {
            let rid = rids.value(i) as u64;
            let cell = |c: usize| cell_at(batch.column(c + 1), i, cols[c].kind);
            let Some(on) = day_of(&cell(date_at), date)?.filter(|on| *on <= period.to) else {
                continue;
            };
            let key: Vec<Cell> = series_at.iter().map(|&c| cell(c)).collect();
            let k = key_of(key.iter());
            let at = match found.get(&k) {
                Some(&at) => at,
                None => {
                    if all.len() == MAX_REPORT_SERIES {
                        return Err(invalid(
                            tx!(
                                "The rows are of more than {} series, the most a report has.",
                                MAX_REPORT_SERIES
                            ),
                            tx!(
                                "Name the series by columns such as the well or the meter, or filter the rows first."
                            ),
                        ));
                    }
                    all.push(Series::new(key, period.read(), values.len(), noted));
                    found.insert(k, all.len() - 1);
                    all.len() - 1
                }
            };
            if on < period.first {
                continue;
            }
            let (one, day) = (&mut all[at], (on - period.first) as usize);
            rows += 1;
            if one.rows[day] {
                return Err(repeated(one, on));
            }
            one.rows[day] = true;
            for (v, value) in values.iter().enumerate() {
                let at = one.at(day, v);
                let mut behind = readings[v].as_ref().map(|r| r.read(|c| cell(c).json()));
                if let (Some(b), Some(Some(hours))) = (&mut behind, hours.get(v)) {
                    b.covered = hours[rid as usize].map(hours_ms);
                }
                if let Some(b) = behind.filter(|b| !b.read || is_partial(Some(*b))) {
                    one.behind.insert(at, b);
                }
                let Cell::Num(x) = cell(value_at[v]) else {
                    continue;
                };
                one.values[at] = finite(x).unwrap_or(f64::NAN);
                if let Some((_, per_ms)) = &value.rate {
                    // The time the rate holds for: the hours with a value when they are known,
                    // else the day's.
                    let ms = behind.and_then(|b| b.covered.or(b.length));
                    let ms = ms.unwrap_or(MS_PER_DAY) as f64;
                    one.amounts[at] = finite(x * (ms / per_ms)).unwrap_or(f64::NAN);
                }
            }
            for &(place, seq) in edited.get(&rid).into_iter().flatten() {
                one.change(day, place, seq);
            }
            if step.is_some() {
                let cells: Vec<Cell> = made_at.iter().map(|&c| cell(c)).collect();
                made.insert(key_of(cells.iter()), (at, day));
            }
        }
        Ok(())
    })?;
    if let Some(step) = step {
        for c in changed_readings(engine, d, stages, step, columns, &made, cancel)? {
            all[c.one].change(c.day, c.place, c.seq);
        }
    }
    Ok((all, rows))
}

/// The hours with a value behind each value, by the output's rows, where the output's resample
/// weighed the column by time and did not give those hours (hoursView). So what a rate comes to
/// does not hang on the columns the resample was asked for.
fn hours_of(
    engine: &Engine,
    d: &Dataset,
    stages: &Stages,
    r: &Resampled,
    values: &[ValueColumn],
) -> Result<Vec<Option<Vec<Option<f64>>>>> {
    let methods = |source: &str| -> Vec<&str> {
        let made = r.step["aggregations"].as_array().into_iter().flatten();
        made.filter(|a| a["column"] == source)
            .filter_map(|a| a["method"].as_str())
            .filter(|m| time_weighted(m))
            .collect()
    };
    let sources: Vec<Option<&str>> = values
        .iter()
        .map(|v| {
            let from = &v.column.schema["derivedFrom"];
            let source = from["column"]
                .as_str()
                .filter(|_| from["step"] == r.step["id"])?;
            let weighed = methods(source);
            (!weighed.is_empty() && !weighed.contains(&"time_covered")).then_some(source)
        })
        .collect();
    let mut columns: Vec<&str> = sources.iter().flatten().copied().collect();
    columns.sort_unstable();
    columns.dedup();
    if columns.is_empty() {
        return Ok(Vec::new());
    }
    let hours = resampled_hours(&engine.conn, d, stages, r, &columns)?;
    let of = |source: &str| {
        columns
            .binary_search(&source)
            .ok()
            .map(|i| hours[i].clone())
    };
    Ok(sources.iter().map(|s| s.and_then(of)).collect())
}

fn side_column(c: &StageColumn) -> SideColumn {
    SideColumn {
        id: c.id().to_string(),
        name: c.name().to_string(),
        typ: c.typ().to_string(),
        unit: unit_of(c).map(String::from),
    }
}

/// The refusal of a second row for a series on a day.
fn repeated(one: &Series, on: i64) -> EngineError {
    let fix = tx!(
        "Name the series by more columns, exclude the rows that repeat, or resample by the day first."
    );
    let on = date_text(on);
    if one.key.is_empty() {
        return invalid(
            tx!(
                "There is more than one row on {}, and a report needs one row for each day.",
                on
            ),
            fix,
        );
    }
    let named: Vec<String> = one
        .key
        .iter()
        .map(|c| match c {
            Cell::Null => "empty".into(),
            c => c.text(),
        })
        .collect();
    invalid(
        tx!(
            "{} has more than one row on {}, and a report needs one row for each day.",
            named.join(", "),
            on
        ),
        fix,
    )
}

/// A cell of a series changed by hand: the series, the day, the column's place in a note, and the
/// entry.
struct Change {
    one: usize,
    day: usize,
    place: usize,
    seq: u64,
}

/// The rows of a resampled output that hold a reading changed by hand (changedReadings): each
/// edited row of the dataset is placed in its period and series as the resample places it. `made`
/// has the output's rows by their series and period.
fn changed_readings(
    engine: &Engine,
    d: &Dataset,
    stages: &Stages,
    step: &Value,
    columns: &Columns,
    made: &HashMap<String, (usize, usize)>,
    cancel: &AtomicBool,
) -> Result<Vec<Change>> {
    // A column the resample made comes from the one its schema names; a series column is as it was.
    let behind = |c: &StageColumn| {
        let from = &c.schema["derivedFrom"];
        let source = from["column"]
            .as_str()
            .filter(|_| from["step"] == step["id"]);
        sources(&stages.derived, source.unwrap_or_else(|| c.id()))
    };
    let of_columns: Vec<HashSet<String>> = std::iter::once(&columns.date)
        .chain(&columns.series)
        .chain(columns.values.iter().map(|v| &v.column))
        .map(behind)
        .collect();
    let mut edited: HashMap<u64, Vec<(usize, u64)>> = HashMap::new();
    for ((column, row), (_, seq)) in &d.edits {
        for (place, s) in of_columns.iter().enumerate() {
            if s.contains(column) {
                edited.entry(*row).or_default().push((place, *seq));
            }
        }
    }
    let (Some(first), Some(last)) = (edited.keys().min(), edited.keys().max()) else {
        return Ok(Vec::new());
    };
    let time = step["time"].as_str().unwrap_or_default();
    let by = step["by"].as_array().into_iter().flatten();
    let ids: Vec<&str> = by
        .filter_map(Value::as_str)
        .chain(std::iter::once(time))
        .collect();
    let kinds: Vec<Kind> = ids
        .iter()
        .map(|id| {
            let reads = stages.resample.iter().flat_map(|r| &r.reads);
            reads
                .into_iter()
                .find(|c| c.id() == *id)
                .map_or(Kind::String, |c| c.kind)
        })
        .collect();
    let periods = Periods::of_step(step)?;
    let select: Vec<String> = ids.iter().map(|id| quote_ident(id)).collect();
    let sql = format!(
        "SELECT CAST(__rid AS BIGINT), {} FROM ({}) WHERE __rid BETWEEN {first} AND {last}",
        select.join(", "),
        output_before(d, stages)?
    );
    let mut found = Vec::new();
    each_batch(&engine.conn, &sql, |batch| {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        let rids = batch.column(0).as_primitive::<Int64Type>();
        for i in 0..batch.num_rows() {
            let Some(changes) = edited.get(&(rids.value(i) as u64)) else {
                continue;
            };
            let mut cells: Vec<Cell> = kinds
                .iter()
                .enumerate()
                .map(|(c, kind)| cell_at(batch.column(c + 1), i, *kind))
                .collect();
            let at = cells.pop().and_then(|time| periods.cell(&time.json()));
            // The period as the output's Period column holds it.
            cells.push(
                at.and_then(|v| day_number(&v["date"]))
                    .map_or(Cell::Null, Cell::Date),
            );
            if let Some(&(one, day)) = made.get(&key_of(cells.iter())) {
                found.extend(changes.iter().map(|&(place, seq)| Change {
                    one,
                    day,
                    place,
                    seq,
                }));
            }
        }
        Ok(())
    })?;
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::steps::Below;

    fn settings(monthly: bool, of: Option<&str>) -> Settings {
        Settings {
            monthly,
            of: of.map(str::to_string),
            date: "c0".into(),
            series: Vec::new(),
            values: Vec::new(),
        }
    }

    /// The first and last day of a report and the first read, as dates, with the places of the
    /// report's first day, of the day before and of the last day among the days read.
    fn period(monthly: bool, of: Option<&str>) -> (String, [String; 3], [Option<usize>; 3]) {
        let last = days_from_civil(2026, 3, 3);
        let p = Period::of(&settings(monthly, of), last);
        (
            p.of.clone(),
            [p.from, p.to, p.first].map(date_text),
            [Some(p.offset()), p.before, Some(p.day())],
        )
    }

    #[test]
    fn a_daily_report_reads_its_month_so_far_and_the_day_before() {
        let read = |of: &str, days: [&str; 3], places: [Option<usize>; 3]| {
            let days = days.map(str::to_string);
            assert_eq!(period(false, Some(of)), (of.to_string(), days, places));
        };
        read(
            "2026-12-05",
            ["2026-12-01", "2026-12-05", "2026-12-01"],
            [Some(0), Some(3), Some(4)],
        );
        // The day before the first lies in the month before: it is read, and is no day of the report.
        read(
            "2026-03-01",
            ["2026-03-01", "2026-03-01", "2026-02-28"],
            [Some(1), Some(0), Some(1)],
        );
        read(
            "2024-02-29",
            ["2024-02-01", "2024-02-29", "2024-02-01"],
            [Some(0), Some(27), Some(28)],
        );
        // The first day there is has none before it.
        read(
            "0000-01-01",
            ["0000-01-01", "0000-01-01", "0000-01-01"],
            [Some(0), None, Some(0)],
        );
    }

    #[test]
    fn a_monthly_report_reads_all_of_its_month() {
        for (of, from, to, day) in [
            ("2026-12", "2026-12-01", "2026-12-31", 30),
            ("2026-02", "2026-02-01", "2026-02-28", 27),
            ("2024-02", "2024-02-01", "2024-02-29", 28),
        ] {
            let days = [from, to, from].map(str::to_string);
            let places = [Some(0), None, Some(day)];
            assert_eq!(period(true, Some(of)), (of.to_string(), days, places));
        }
    }

    #[test]
    fn a_report_of_no_day_is_of_the_last_with_a_row() {
        assert_eq!(period(false, None).0, "2026-03-03");
        assert_eq!(period(false, None).1[0], "2026-03-01");
        assert_eq!(period(true, None).0, "2026-03");
        assert_eq!(period(true, None).1[1], "2026-03-31");
    }

    #[test]
    fn a_columns_sources_are_the_datasets_own_columns_its_steps_read() {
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
            let mut found: Vec<String> = sources(&steps, id).into_iter().collect();
            found.sort();
            found
        };
        assert_eq!(of("c0"), ["c0"]);
        assert_eq!(of("c1"), ["c1", "c3"]);
        assert_eq!(of("twice"), ["c1", "c2"]);
    }

    #[test]
    fn the_cells_that_name_a_series_never_run_into_each_other() {
        let text = |s: &str| Cell::Text(s.into());
        let key = |cells: &[Cell]| key_of(cells.iter());
        assert_ne!(key(&[text("a"), text("bc")]), key(&[text("ab"), text("c")]));
        assert_ne!(key(&[text("1")]), key(&[Cell::Num(1.0)]));
        assert_ne!(key(&[text("")]), key(&[Cell::Null]));
        assert_eq!(key(&[Cell::Num(0.0)]), key(&[Cell::Num(-0.0)]));
    }

    #[test]
    fn a_series_keeps_each_entry_that_changed_a_day_once_and_in_order() {
        let mut one = Series::new(Vec::new(), 3, 2, 4);
        for seq in [9, 7, 9] {
            one.change(1, 3, seq);
        }
        assert_eq!(one.changes(1, 3), [7, 9]);
        assert!(one.changes(1, 2).is_empty() && one.changes(2, 3).is_empty());
        assert_eq!(
            (one.value(1, 0), one.amount(1, 0), one.reports(1)),
            (None, None, false)
        );
    }
}
