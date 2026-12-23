//! Daily and monthly reports (FR-EXP-02, SAD decision D-52), as engine/report.ts makes them: the
//! figures of each series of a dataset's output on a day with its month to date, or over a month,
//! and what a reader should know of them. report_rows.rs reads the rows; report_workbook.rs makes
//! the workbook. The sums are made in the TypeScript's order, so both engines give the same
//! doubles, texts and notes.
//!
//! Totals are of the values as they are, and only what is shown is rounded, as a regulator has
//! volumes totalled before the total is rounded (AER Directive 017, September 2026, section 6.3.2).

use crate::canonical::canonical_number;
use crate::compared_values::{finite, hours_text};
use crate::digest::Cell;
use crate::engine::Engine;
use crate::error::{EngineError, Result, Text};
use crate::parse::Kind;
use crate::report_rows::{
    Basis, Period, Series, Settings, Span, ValueColumn, check_columns, read_rows, read_span,
};
use crate::time::date_text;
use crate::tx;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};

/// The most series, and the most notes, a report lists on the screen (MAX_REPORT_LISTED).
const MAX_REPORT_LISTED: usize = 500;
/// The most notes a report's workbook lists (MAX_REPORT_NOTES).
const MAX_REPORT_NOTES: usize = 100_000;
/// The entries a note names one by one; it gives the first and the last of more.
const NAMED_ENTRIES: usize = 10;

// ---------------------------------------------------------------------------------------------
// The figures

/// Values added up in order (Sum); those that are missing are left out.
#[derive(Clone, Copy, Default)]
struct Sum {
    n: usize,
    of: f64,
}

impl Sum {
    fn add(&mut self, v: Option<f64>) {
        if let Some(v) = v {
            self.n += 1;
            self.of += v;
        }
    }

    /// Takes up another sum, as one number of as many values.
    fn take(&mut self, other: Sum) {
        self.n += other.n;
        self.of += other.of;
    }

    fn total(self) -> Option<f64> {
        if self.n == 0 { None } else { finite(self.of) }
    }

    fn over(self, n: usize) -> Option<f64> {
        if self.n == 0 || n == 0 {
            None
        } else {
            finite(self.of / n as f64)
        }
    }
}

fn less(a: Option<f64>, b: Option<f64>) -> Option<f64> {
    finite(a? - b?)
}

/// A figure on the report's day, on the day before, and the change from the one to the other.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct OnDays {
    pub day: Option<f64>,
    pub before: Option<f64>,
    pub change: Option<f64>,
}

/// What a value comes to, of one series or of all of them (ReportFigures).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Figures {
    pub value: OnDays,
    /// A rate's amounts on the same days; None for any other value.
    pub amount: Option<OnDays>,
    pub total: Option<f64>,
    pub mean: Option<f64>,
}

impl Figures {
    fn json(&self) -> Value {
        let on = |d: OnDays| json!({ "day": d.day, "before": d.before, "change": d.change });
        let mut out = on(self.value);
        out["amount"] = self.amount.map_or(Value::Null, on);
        out["total"] = json!(self.total);
        out["mean"] = json!(self.mean);
        out
    }
}

/// A value and its amount on a day, one of them or both None when there is none.
type OfDay = (Option<f64>, Option<f64>);

/// A value's figures on the report's day and the day before (dayFigures), from the values on each
/// day read.
fn day_figures(value: &ValueColumn, period: &Period, on: impl Fn(usize) -> OfDay) -> Figures {
    let day = on(period.day());
    let before = period.before.map_or((None, None), on);
    let days = |day: Option<f64>, before: Option<f64>| OnDays {
        day,
        before,
        change: less(day, before),
    };
    Figures {
        value: days(day.0, before.0),
        amount: value.rate.as_ref().map(|_| days(day.1, before.1)),
        total: None,
        mean: None,
    }
}

/// What adding and converting doubles may leave over of a number, as a share of it: no digit of
/// its own (LEFT_OVER).
const LEFT_OVER: f64 = 1e-12;

/// The decimals numbers are shown with (decimalsFor): the fewest, up to three, that show every one
/// as it is, and for numbers that need more, as many as give the largest six significant digits.
/// None when no fixed number of decimals suits them, as they are very large or very small.
fn decimals_for(values: impl Iterator<Item = f64>) -> Option<u32> {
    const SCALES: [f64; 4] = [1.0, 10.0, 100.0, 1000.0];
    let (mut need, mut largest) = (0, 0.0f64);
    for v in values {
        let x = v.abs();
        largest = largest.max(x);
        while let Some(scale) = SCALES.get(need) {
            let scaled = x * scale;
            if (scaled - (scaled + 0.5).floor()).abs() <= LEFT_OVER * scaled.max(1.0) {
                break;
            }
            need += 1;
        }
    }
    if largest == 0.0 {
        return Some(0);
    }
    let magnitude = magnitude_of(largest);
    if magnitude < -5 {
        return None;
    }
    if need < SCALES.len() {
        return Some(need as u32);
    }
    (magnitude <= 14).then(|| (5 - magnitude).max(0) as u32)
}

/// The power of ten of a number's first digit (magnitudeOf): 2 for 123.4 and -3 for 0.0012.
fn magnitude_of(v: f64) -> i64 {
    let text = canonical_number(v);
    let (digits, power) = text.split_once('e').unwrap_or((&text, "0"));
    let (whole, part) = digits.split_once('.').unwrap_or((digits, ""));
    let first = if whole == "0" {
        -1 - part.find(|c| ('1'..='9').contains(&c)).unwrap_or(0) as i64
    } else {
        whole.len() as i64 - 1
    };
    first + power.parse::<i64>().unwrap_or(0)
}

// ---------------------------------------------------------------------------------------------
// The report

/// A column that names the report's series (ReportSeriesColumn).
pub struct SeriesColumn {
    pub name: String,
    pub unit: Option<String>,
    pub kind: Kind,
    column: String,
    typ: String,
}

/// A value of a report (ReportedValue).
pub struct Reported {
    pub name: String,
    pub unit: Option<String>,
    pub basis: Basis,
    pub adds: bool,
    pub amount_unit: Option<String>,
    pub decimals: Option<u32>,
    pub amount_decimals: Option<u32>,
    column: String,
}

#[cfg(test)]
impl Reported {
    /// A value of which only how it adds up matters.
    pub fn of_basis(basis: Basis, adds: bool, amount_unit: Option<&str>) -> Reported {
        Reported {
            name: String::new(),
            unit: None,
            basis,
            adds,
            amount_unit: amount_unit.map(str::to_string),
            decimals: None,
            amount_decimals: None,
            column: String::new(),
        }
    }
}

/// The report of one series (ReportLine).
pub struct Line {
    pub values: Vec<Figures>,
    pub days_missing: u64,
    pub values_missing: u64,
    pub days_in_part: u64,
    pub days_changed: u64,
}

/// One of the report's days, over all the series (ReportDay).
pub struct Day {
    /// Each value over the series that have one, and for a rate that is totalled its amount.
    pub values: Vec<OfDay>,
    pub reporting: u64,
    pub not_reporting: u64,
    pub values_missing: u64,
}

/// Something a reader of the figures should know of, on one day or on several in a row
/// (ReportNote).
pub struct Note {
    kind: &'static str,
    /// The series it is about, by its place; None for a note on all of them.
    pub series: Option<usize>,
    /// The name of the column it is about; None for a note on the row.
    pub column: Option<String>,
    /// The days, since 1970-01-01.
    pub from: i64,
    pub to: i64,
    pub text: Text,
}

impl Note {
    pub fn days(&self) -> i64 {
        self.to - self.from + 1
    }
}

/// A report (ProductionReport) with every series, as its workbook is written from it (ReportData).
pub struct ReportData {
    dataset_id: String,
    pub name: String,
    pub settings: Settings,
    pub period: Period,
    /// The first and the last day with a row, and the rows without a date.
    pub span: Span,
    /// The rows read.
    pub rows: u64,
    pub series_columns: Vec<SeriesColumn>,
    pub values: Vec<Reported>,
    /// All the series together, and how many of them have each value.
    pub all: Vec<(Figures, u64)>,
    /// Every series, and what is known of each.
    pub lines: Vec<Line>,
    pub series: Vec<Series>,
    pub days: Vec<Day>,
    /// The notes a workbook lists, of all there are.
    pub notes: Vec<Note>,
    pub note_count: usize,
    /// The names of the columns a note can be about: the date, the series columns, the values.
    names: Vec<String>,
}

impl ReportData {
    /// The settings it was made with, its day or month named.
    pub fn settings_json(&self) -> Value {
        self.settings.json(&self.period.of)
    }

    /// The report as the screen shows it, its series and notes the first of many.
    pub fn json(&self) -> Value {
        let key = |i: usize| -> Vec<Value> { self.series[i].key.iter().map(Cell::json).collect() };
        json!({
            "datasetId": self.dataset_id,
            "name": self.name,
            "settings": self.settings_json(),
            "from": date_text(self.period.from),
            "to": date_text(self.period.to),
            "firstDay": date_text(self.span.first),
            "lastDay": date_text(self.span.last),
            "rows": self.rows,
            "undated": self.span.undated,
            "seriesColumns": self
                .series_columns
                .iter()
                .map(|c| json!({ "column": c.column, "name": c.name, "type": c.typ, "unit": c.unit }))
                .collect::<Vec<_>>(),
            "values": self
                .values
                .iter()
                .map(|v| {
                    json!({
                        "column": v.column,
                        "name": v.name,
                        "unit": v.unit,
                        "as": v.basis.name(),
                        "adds": v.adds,
                        "amountUnit": v.amount_unit,
                        "decimals": v.decimals,
                        "amountDecimals": v.amount_decimals,
                    })
                })
                .collect::<Vec<_>>(),
            "seriesCount": self.series.len(),
            "all": self
                .all
                .iter()
                .map(|(f, reporting)| {
                    let mut one = f.json();
                    one["reporting"] = json!(reporting);
                    one
                })
                .collect::<Vec<_>>(),
            "lines": self
                .lines
                .iter()
                .take(MAX_REPORT_LISTED)
                .enumerate()
                .map(|(i, l)| {
                    json!({
                        "series": key(i),
                        "values": l.values.iter().map(Figures::json).collect::<Vec<_>>(),
                        "daysMissing": l.days_missing,
                        "valuesMissing": l.values_missing,
                        "daysInPart": l.days_in_part,
                        "daysChanged": l.days_changed,
                    })
                })
                .collect::<Vec<_>>(),
            "days": self
                .days
                .iter()
                .enumerate()
                .map(|(i, d)| {
                    json!({
                        "date": date_text(self.period.from + i as i64),
                        "values": d
                            .values
                            .iter()
                            .map(|(value, amount)| json!({ "value": value, "amount": amount }))
                            .collect::<Vec<_>>(),
                        "reporting": d.reporting,
                        "notReporting": d.not_reporting,
                        "valuesMissing": d.values_missing,
                    })
                })
                .collect::<Vec<_>>(),
            "notes": self
                .notes
                .iter()
                .take(MAX_REPORT_LISTED)
                .map(|n| {
                    let mut one = json!({
                        "kind": n.kind,
                        "series": n.series.map(key),
                        "column": n.column,
                        "from": date_text(n.from),
                        "to": date_text(n.to),
                        "days": n.days(),
                    });
                    n.text.put(&mut one, "note");
                    one
                })
                .collect::<Vec<_>>(),
            "noteCount": self.note_count,
        })
    }

    /// What an export's manifest says the report covers (ExportedReport).
    pub fn manifest(&self) -> Value {
        json!({
            "settings": self.settings_json(),
            "from": date_text(self.period.from),
            "to": date_text(self.period.to),
            "series": self.lines.len(),
            "rows": self.rows,
            "undated": self.span.undated,
            "notes": self.note_count,
        })
    }

    /// A series' value and its amount on one of the report's days, all by their place (onDay).
    pub fn on_day(&self, series: usize, day: usize, value: usize) -> OfDay {
        let at = day + self.period.offset();
        let one = &self.series[series];
        (one.value(at, value), one.amount(at, value))
    }

    /// What a reader should know of a series' values on that day, in words (aboutDay); None for
    /// nothing.
    pub fn about_day(&self, series: usize, day: usize) -> Option<String> {
        let at = day + self.period.offset();
        let said: Vec<String> = self
            .remarks(series, at)
            .iter()
            .map(|r| match r.place {
                None => r.text.text.clone(),
                Some(place) => format!("{}: {}", self.names[place], r.text.text),
            })
            .collect();
        (!said.is_empty()).then(|| said.join(" "))
    }

    fn remarks(&self, series: usize, day: usize) -> Vec<Remark> {
        remarks_of(
            &self.series[series],
            day,
            self.series_columns.len(),
            self.values.len(),
        )
    }
}

// ---------------------------------------------------------------------------------------------
// The notes

/// Something to know of a series on one day (Remark): of the column at `place` in a note, or of the
/// row.
struct Remark {
    kind: &'static str,
    place: Option<usize>,
    text: Text,
}

fn changed_text(seqs: &[u64]) -> Text {
    match seqs {
        [one] => tx!("Changed by hand in entry {} of the log.", one),
        some if some.len() <= NAMED_ENTRIES => {
            let listed: Vec<String> = some.iter().map(u64::to_string).collect();
            tx!(
                "Changed by hand in entries {} of the log.",
                listed.join(", ")
            )
        }
        many => tx!(
            "Changed by hand in {} entries of the log, from {} to {}.",
            many.len(),
            many[0],
            many[many.len() - 1]
        ),
    }
}

/// What a reader should know of a series' figures on one day read, in the order its columns are
/// listed (remarksOf).
fn remarks_of(one: &Series, day: usize, series_columns: usize, values: usize) -> Vec<Remark> {
    let about = |kind: &'static str, place: Option<usize>, text: Text| Remark { kind, place, text };
    if !one.rows[day] {
        return vec![about("no-row", None, tx!("There is no row."))];
    }
    let mut out = Vec::new();
    let reports = one.reports(day);
    if !reports {
        let unread = (0..values).any(|v| one.behind(day, v).is_some_and(|b| !b.read));
        let text = if unread {
            tx!("There is no reading on the day.")
        } else {
            tx!("The row has none of the values.")
        };
        out.push(about("no-value", None, text));
    }
    let changed = |out: &mut Vec<Remark>, place: usize| {
        let seqs = one.changes(day, place);
        if !seqs.is_empty() {
            out.push(about("changed", Some(place), changed_text(&seqs)));
        }
    };
    let first = 1 + series_columns;
    for place in 0..first {
        changed(&mut out, place);
    }
    for v in 0..values {
        let place = first + v;
        let behind = one.behind(day, v);
        if reports && one.value(day, v).is_none() {
            out.push(about("no-value", Some(place), tx!("There is no value.")));
        } else if reports && let Some(b) = behind {
            out.push(if b.read {
                about(
                    "part",
                    Some(place),
                    tx!(
                        "{} of the {} hours have a value.",
                        hours_text(b.covered.unwrap_or_default()),
                        hours_text(b.length.unwrap_or_default())
                    ),
                )
            } else {
                about(
                    "held",
                    Some(place),
                    tx!("There is no reading on the day; the value comes from those around it."),
                )
            });
        }
        changed(&mut out, place);
    }
    out
}

/// Notes in order, those that say the same of days in a row made one (Notes).
struct Notes<'a> {
    listed: Vec<Note>,
    count: usize,
    /// The first day read, and how many there are.
    first: i64,
    days: usize,
    names: &'a [String],
}

impl Notes<'_> {
    /// Adds what there is to know of a series, or of all of them, on each day read.
    fn add(&mut self, series: Option<usize>, remarks: impl Fn(usize) -> Vec<Remark>) {
        // Each remark's last note, by its place among those listed, and its last day.
        let mut open: HashMap<(&'static str, Option<usize>, String), (usize, usize)> =
            HashMap::new();
        for day in 0..self.days {
            let on = self.first + day as i64;
            for r in remarks(day) {
                let key = (r.kind, r.place, r.text.text.clone());
                if let Some((at, last)) = open.get_mut(&key)
                    && *last + 1 == day
                {
                    *last = day;
                    if let Some(note) = self.listed.get_mut(*at) {
                        note.to = on;
                    }
                    continue;
                }
                open.insert(key, (self.count, day));
                self.count += 1;
                if self.listed.len() < MAX_REPORT_NOTES {
                    self.listed.push(Note {
                        kind: r.kind,
                        series,
                        column: r.place.map(|p| self.names[p].clone()),
                        from: on,
                        to: on,
                        text: r.text,
                    });
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Working it out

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

/// Works out a report (workOutReport): what the screen shows of it, and what its workbook is
/// written from.
pub fn work_out(
    engine: &Engine,
    dataset: &Value,
    settings: &Value,
    cancel: &AtomicBool,
) -> Result<ReportData> {
    let d = engine.dataset(dataset)?;
    let settings = Settings::read(settings)?;
    let stages = d.stages()?;
    let columns = check_columns(d, &stages, &settings)?;
    let (date, values) = (&columns.date, &columns.values);
    let Some(span) = read_span(engine, d, date, cancel)? else {
        return Err(EngineError::invalid(
            tx!("No row of the output has a date in {}.", date.name()),
            tx!("Choose the column that says which day each row is of, or look at the filters."),
        ));
    };
    check_cancelled(cancel)?;
    let period = Period::of(&settings, span.last);
    let (series, rows) = read_rows(engine, d, &stages, &columns, &period, cancel)?;
    let offset = period.offset();
    let first = if settings.monthly {
        offset
    } else {
        period.day()
    };
    let days = offset..period.read();
    if !series.iter().any(|x| x.rows[first..].contains(&true)) {
        let spans = tx!(
            "The rows are of days from {} to {}; choose one with rows.",
            date_text(span.first),
            date_text(span.last)
        );
        return Err(if settings.monthly {
            EngineError::invalid(tx!("There is no row in {}.", period.of), spans)
        } else {
            EngineError::invalid(tx!("There is no row on {}.", period.of), spans)
        });
    }
    check_cancelled(cancel)?;

    // Each value over the series on each day read, the series in order.
    let over: Vec<Vec<(Sum, Sum)>> = (0..period.read())
        .map(|d| {
            (0..values.len())
                .map(|v| {
                    let (mut value, mut amount) = (Sum::default(), Sum::default());
                    for one in &series {
                        value.add(one.value(d, v));
                        amount.add(one.amount(d, v));
                    }
                    (value, amount)
                })
                .collect()
        })
        .collect();
    let on_day = |d: usize, v: usize| -> OfDay {
        let (value, amount) = over[d][v];
        (
            if values[v].adds {
                value.total()
            } else {
                value.over(value.n)
            },
            values[v].rate.as_ref().and_then(|_| amount.total()),
        )
    };

    let named = columns.series.len();
    let remarks = |one: &Series, d: usize| remarks_of(one, d, named, values.len());
    let mut all = vec![(Sum::default(), Sum::default(), 0u64); values.len()];
    let mut lines = Vec::with_capacity(series.len());
    for one in &series {
        let mut figures = Vec::with_capacity(values.len());
        for (v, value) in values.iter().enumerate() {
            let (mut sum, mut amounts) = (Sum::default(), Sum::default());
            for d in days.clone() {
                sum.add(one.value(d, v));
                amounts.add(one.amount(d, v));
            }
            let totalled = if value.rate.is_none() { sum } else { amounts };
            let total = (value.basis == Basis::Total)
                .then(|| totalled.total())
                .flatten();
            let (together, totals, reporting) = &mut all[v];
            together.take(sum);
            totals.add(total);
            let has = if settings.monthly {
                sum.n > 0
            } else {
                one.value(period.day(), v).is_some()
            };
            *reporting += u64::from(has);
            figures.push(Figures {
                total,
                mean: (value.basis != Basis::Last)
                    .then(|| sum.over(sum.n))
                    .flatten(),
                ..day_figures(value, &period, |d| (one.value(d, v), one.amount(d, v)))
            });
        }
        let mut line = Line {
            values: figures,
            days_missing: 0,
            values_missing: 0,
            days_in_part: 0,
            days_changed: 0,
        };
        for d in days.clone() {
            if one.reports(d) {
                line.values_missing += missing(one, d, values.len());
            } else {
                line.days_missing += 1;
            }
            let said = remarks(one, d);
            let says = |kinds: &[&str]| u64::from(said.iter().any(|r| kinds.contains(&r.kind)));
            line.days_in_part += says(&["part", "held"]);
            line.days_changed += says(&["changed"]);
        }
        lines.push(line);
    }
    check_cancelled(cancel)?;

    let together: Vec<(Figures, u64)> = values
        .iter()
        .zip(&all)
        .enumerate()
        .map(|(v, (value, (sum, total, reporting)))| {
            // A total's mean is per day: over the days on which any series has a value.
            let n = if value.basis == Basis::Total {
                days.clone().filter(|d| over[*d][v].0.n > 0).count()
            } else {
                sum.n
            };
            let figures = Figures {
                total: (value.basis == Basis::Total)
                    .then(|| total.total())
                    .flatten(),
                mean: (value.basis != Basis::Last).then(|| sum.over(n)).flatten(),
                ..day_figures(value, &period, |d| on_day(d, v))
            };
            (figures, *reporting)
        })
        .collect();
    let per_day: Vec<Day> = days
        .clone()
        .map(|d| {
            let reporting: Vec<&Series> = series.iter().filter(|one| one.reports(d)).collect();
            Day {
                values: (0..values.len()).map(|v| on_day(d, v)).collect(),
                reporting: reporting.len() as u64,
                not_reporting: (series.len() - reporting.len()) as u64,
                values_missing: reporting
                    .iter()
                    .map(|one| missing(one, d, values.len()))
                    .sum(),
            }
        })
        .collect();

    let names: Vec<String> = std::iter::once(date)
        .chain(&columns.series)
        .chain(values.iter().map(|v| &v.column))
        .map(|c| c.name().to_string())
        .collect();
    let mut notes = Notes {
        listed: Vec::new(),
        count: 0,
        first: period.first,
        days: period.read(),
        names: &names,
    };
    let empty: Vec<bool> = (0..period.read())
        .map(|d| !series.iter().any(|one| one.rows[d]))
        .collect();
    let none = if named == 0 {
        tx!("There is no row.")
    } else {
        tx!("No series has a row.")
    };
    notes.add(None, |d| {
        let remark = || Remark {
            kind: "no-rows",
            place: None,
            text: none.clone(),
        };
        empty[d].then(remark).into_iter().collect()
    });
    for (s, one) in series.iter().enumerate() {
        notes.add(Some(s), |d| {
            if empty[d] {
                Vec::new()
            } else {
                remarks(one, d)
            }
        });
    }
    let (listed, note_count) = (notes.listed, notes.count);
    check_cancelled(cancel)?;

    let read = period.read();
    let each = |v: usize, of: fn(&Series, usize, usize) -> Option<f64>| {
        decimals_for(
            series
                .iter()
                .flat_map(|one| (0..read).filter_map(move |d| of(one, d, v))),
        )
    };
    let reported = values
        .iter()
        .enumerate()
        .map(|(v, value)| Reported {
            name: value.column.name().to_string(),
            unit: value.column.schema["unit"]["value"]
                .as_str()
                .map(String::from),
            basis: value.basis,
            adds: value.adds,
            amount_unit: value.rate.as_ref().map(|(amount, _)| amount.clone()),
            decimals: each(v, Series::value),
            amount_decimals: value.rate.as_ref().and_then(|_| each(v, Series::amount)),
            column: value.column.id().to_string(),
        })
        .collect();
    let series_columns = columns
        .series
        .iter()
        .map(|c| SeriesColumn {
            name: c.name().to_string(),
            unit: c.schema["unit"]["value"].as_str().map(String::from),
            kind: c.kind,
            column: c.id().to_string(),
            typ: c.typ().to_string(),
        })
        .collect();
    Ok(ReportData {
        dataset_id: d.id.clone(),
        name: d.name.clone(),
        settings,
        period,
        span,
        rows,
        series_columns,
        values: reported,
        all: together,
        lines,
        series,
        days: per_day,
        notes: listed,
        note_count,
        names,
    })
}

/// The values a series does not have on a day.
fn missing(one: &Series, day: usize, values: usize) -> u64 {
    (0..values).filter(|v| one.value(day, *v).is_none()).count() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_are_shown_with_the_fewest_decimals_that_show_them() {
        let of = |values: &[f64]| decimals_for(values.iter().copied());
        assert_eq!(of(&[]), Some(0));
        assert_eq!(of(&[0.0, 12.0, 4570.0]), Some(0));
        assert_eq!(of(&[24.0, 14.3]), Some(1));
        assert_eq!(of(&[-0.25, 100.0]), Some(2));
        // What adding leaves over is no digit of a number's own.
        assert_eq!(of(&[0.1 + 0.2]), Some(1));
        assert_eq!(of(&[1.0 / 3.0]), Some(6));
        assert_eq!(of(&[1.0 / 3.0, 108.324_7]), Some(3));
        assert_eq!(of(&[1_234_567.891_234]), Some(0));
        assert_eq!(of(&[3e-12]), None);
        assert_eq!(of(&[1.5e16]), Some(0));
        assert_eq!(magnitude_of(123.4), 2);
        assert_eq!(magnitude_of(0.0012), -3);
        assert_eq!(magnitude_of(1e21), 21);
        assert_eq!(magnitude_of(2.5e-9), -9);
    }

    #[test]
    fn the_entries_that_changed_a_value_are_named_up_to_ten() {
        assert_eq!(
            changed_text(&[7]).text,
            "Changed by hand in entry 7 of the log."
        );
        assert_eq!(
            changed_text(&[7, 9]).text,
            "Changed by hand in entries 7, 9 of the log."
        );
        let ten: Vec<u64> = (1..=10).collect();
        assert!(changed_text(&ten).text.contains("9, 10 of the log"));
        let eleven: Vec<u64> = (3..=13).collect();
        assert_eq!(
            changed_text(&eleven).text,
            "Changed by hand in 11 entries of the log, from 3 to 13."
        );
    }

    #[test]
    fn a_sum_of_nothing_is_no_value() {
        let mut none = Sum::default();
        none.add(None);
        assert_eq!((none.total(), none.over(3)), (None, None));
        let mut some = Sum::default();
        for v in [Some(1.5), None, Some(-1.5)] {
            some.add(v);
        }
        assert_eq!((some.total(), some.over(2)), (Some(0.0), Some(0.0)));
        assert_eq!(less(Some(3.0), Some(1.0)), Some(2.0));
        assert_eq!((less(None, Some(1.0)), less(Some(1.0), None)), (None, None));
    }
}
