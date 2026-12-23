//! The workbook of a daily or monthly report (FR-EXP-02, SAD decision D-52), with the sheets,
//! rows, cells and number formats export/report-workbook.ts gives it: a Summary over all the
//! series, the day or the month of each series, each day over all the series, for a month each
//! series' values day by day, and the notes. Every sheet has one header row with units, one kind of
//! value to a column, no merged cells and no formulas; its cells hold the full values and show them
//! with a fixed number of decimals. Totals are on the Summary alone, so a filter or a pivot table
//! of another sheet never counts one twice.
//!
//! The report says which cells of a sheet add up to which cell of another, and the read-back
//! (workbook.rs) adds the file's own cells up again.

use crate::digest::Cell;
use crate::export::{item_columns, log_columns, log_row, with_unit};
use crate::parse::Kind;
use crate::production_report::{Figures, ReportData, Reported};
use crate::report_rows::Basis;
use crate::time::date_text;
use crate::workbook::{Addition, CellAt, WorkbookSheet};
use crate::xlsx::writer::{Column, Layout, NumberFormat};
use serde_json::Value;

type Row = Vec<Cell>;
type Formats = Vec<Option<NumberFormat>>;

/// The most series columns a sheet keeps in view beside its dates (FROZEN_SERIES): more would
/// leave no room to scroll.
const FROZEN_SERIES: usize = 3;
/// The width of a note beside a row's values, where it wraps, and on the sheet of its own.
const NOTE_BESIDE: f64 = 50.0;
const NOTE_ALONE: f64 = 70.0;

/// The name of a report's workbook in the package, for its day or month (reportFileName).
pub fn file_name(monthly: bool, of: &str) -> String {
    let what = if monthly { "monthly" } else { "daily" };
    format!("{what}-report-{of}.xlsx")
}

/// What a report is of, in words (reportWords): 'daily report, 2026-12-05'.
pub fn words(monthly: bool, of: &str) -> String {
    let what = if monthly { "monthly" } else { "daily" };
    format!("{what} report, {of}")
}

fn text(header: &str) -> Column {
    Column::new(header, Kind::String)
}

fn date(header: &str) -> Column {
    Column::new(header, Kind::Date)
}

fn count(header: &str) -> Column {
    Column::new(header, Kind::Integer)
}

fn number(header: impl Into<String>, format: Option<NumberFormat>) -> Column {
    Column {
        format,
        ..Column::new(header, Kind::Number)
    }
}

fn note(width: f64) -> Column {
    Column {
        width: Some(width),
        ..Column::new("Note", Kind::String)
    }
}

fn fixed(decimals: Option<u32>) -> Option<NumberFormat> {
    decimals.map(|decimals| NumberFormat {
        decimals,
        signed: false,
    })
}

fn signed(decimals: Option<u32>) -> Option<NumberFormat> {
    decimals.map(|decimals| NumberFormat {
        decimals,
        signed: true,
    })
}

/// A mean is shown with one decimal more than the values it is of.
fn of_mean(decimals: Option<u32>) -> Option<u32> {
    decimals.map(|d| d + 1)
}

/// The decimals of what a value comes to over the series (overSeries): their sum, or their mean.
fn over_series(v: &Reported) -> Option<u32> {
    if v.adds {
        v.decimals
    } else {
        of_mean(v.decimals)
    }
}

/// How a value adds up, in words (basisText): over the series and the days, as far as the report
/// has either.
pub fn basis_text(v: &Reported, series: bool, amount: bool) -> String {
    let both = if series {
        "the series and the days"
    } else {
        "the days"
    };
    if amount {
        return format!("The rate over each day's hours, added up over {both}.");
    }
    match v.basis {
        Basis::Mean => format!("The mean over {both}."),
        Basis::Last if !series => "The last day's value.".into(),
        Basis::Last => format!(
            "{} over the series; over the days, the last day's.",
            if v.adds { "Added up" } else { "The mean" }
        ),
        Basis::Total if v.amount_unit.is_none() => format!("Added up over {both}."),
        Basis::Total if series => "Added up over the series; the mean over the days.".into(),
        Basis::Total => "The mean over the days.".into(),
    }
}

/// A cell of a sheet (held): empty text is an empty cell, which is how a workbook holds none.
fn held(v: Cell) -> Cell {
    match v {
        Cell::Text(s) if s.is_empty() => Cell::Null,
        // A geometry cannot name a series.
        Cell::Geometry(_) => Cell::Null,
        v => v,
    }
}

fn txt(s: &str) -> Cell {
    held(Cell::Text(s.into()))
}

fn unit(u: Option<&String>) -> Cell {
    u.map_or(Cell::Null, |u| txt(u))
}

fn num(v: Option<f64>) -> Cell {
    v.map_or(Cell::Null, Cell::Num)
}

fn whole(n: u64) -> Cell {
    Cell::Num(n as f64)
}

/// The pages of a sheet: `frozen` of its first columns kept in view beside its header.
fn page(frozen: usize) -> Layout {
    Layout {
        page: Some(frozen),
        ..Layout::TABLE
    }
}

fn sheet(name: &'static str, columns: Vec<Column>, rows: Vec<Row>, frozen: usize) -> WorkbookSheet {
    WorkbookSheet {
        name,
        columns,
        rows,
        formats: None,
        layout: page(frozen),
    }
}

/// The sheets of a report, with what adds up to what across them (Built).
pub struct Built {
    pub sheets: Vec<WorkbookSheet>,
    pub additions: Vec<Addition>,
}

/// What a daily report's sheets say of a value from the first of the month (toDate): its total or
/// its mean.
fn to_date(f: &Figures) -> Option<f64> {
    f.total.or(f.mean)
}

impl ReportData {
    fn has_series(&self) -> bool {
        !self.series_columns.is_empty()
    }

    fn names(&self) -> Vec<Column> {
        self.series_columns
            .iter()
            .map(|c| {
                let kind = if c.kind == Kind::Geometry {
                    Kind::String
                } else {
                    c.kind
                };
                Column::new(with_unit(&c.name, c.unit.as_deref()), kind)
            })
            .collect()
    }

    /// The columns a sheet keeps in view: its dates and the first of those that name the series.
    fn frozen(&self, dates: usize) -> usize {
        dates + self.series_columns.len().min(FROZEN_SERIES)
    }

    /// The rows of the Summary (summaryRows): each value by its place, and after a rate its amounts.
    fn summary_rows(&self) -> Vec<(usize, bool)> {
        self.values
            .iter()
            .enumerate()
            .flat_map(|(i, v)| {
                std::iter::once((i, false)).chain(v.amount_unit.is_some().then_some((i, true)))
            })
            .collect()
    }

    /// The row of the Summary a value is on (summaryAt); rows count from the header, 0.
    fn summary_at(&self, value: usize, amount: bool) -> usize {
        let rows = self.summary_rows();
        1 + rows
            .iter()
            .position(|r| *r == (value, amount))
            .unwrap_or_default()
    }

    /// The place of a value's first column on a sheet that gives each value `width` columns, after
    /// `before` others (placeOf).
    fn place_of(&self, value: usize, before: usize, width: impl Fn(&Reported) -> usize) -> usize {
        before + self.values[..value].iter().map(width).sum::<usize>()
    }

    fn series_cells(&self, series: usize) -> impl Iterator<Item = Cell> + '_ {
        self.series[series].key.iter().map(|c| held(c.clone()))
    }
}

/// The start of a Summary row: the value's name, the unit of its figures and how it adds up.
fn said(d: &ReportData, v: &Reported, amount: bool) -> [Cell; 3] {
    let of = if amount { &v.amount_unit } else { &v.unit };
    [
        txt(&v.name),
        unit(of.as_ref()),
        Cell::Text(basis_text(v, d.has_series(), amount)),
    ]
}

fn daily_summary(d: &ReportData) -> WorkbookSheet {
    let mut rows: Vec<Row> = Vec::new();
    let mut formats: Vec<Formats> = Vec::new();
    for (i, amount) in d.summary_rows() {
        let (v, (f, reporting)) = (&d.values[i], &d.all[i]);
        let day = if amount {
            f.amount.unwrap_or_default()
        } else {
            f.value
        };
        let rate = v.amount_unit.is_some() && !amount;
        let mut row = vec![Cell::Date(d.period.to)];
        row.extend(said(d, v, amount));
        row.extend([
            num(day.day),
            num(day.before),
            num(day.change),
            num(if rate { f.mean } else { to_date(f) }),
            whole(*reporting),
            whole(d.lines.len() as u64 - reporting),
        ]);
        rows.push(row);
        let decimals = if amount {
            v.amount_decimals
        } else {
            over_series(v)
        };
        let to_month = if amount || (v.basis == Basis::Total && !rate) {
            decimals
        } else {
            of_mean(v.decimals)
        };
        formats.push(vec![
            None,
            None,
            None,
            None,
            fixed(decimals),
            fixed(decimals),
            signed(decimals),
            fixed(to_month),
            None,
            None,
        ]);
    }
    WorkbookSheet {
        formats: Some(formats),
        ..sheet(
            "Summary",
            vec![
                date("Date"),
                text("Value"),
                text("Unit"),
                text("How it adds up"),
                number("Day", None),
                number("Day before", None),
                number("Change", None),
                number("Month to date", None),
                count("Reporting"),
                count("Not reporting"),
            ],
            rows,
            0,
        )
    }
}

fn monthly_summary(d: &ReportData) -> WorkbookSheet {
    let mut rows: Vec<Row> = Vec::new();
    let mut formats: Vec<Formats> = Vec::new();
    for (i, amount) in d.summary_rows() {
        let (v, (f, reporting)) = (&d.values[i], &d.all[i]);
        let rate = v.amount_unit.is_some() && !amount;
        let mut row = vec![Cell::Date(d.period.from), Cell::Date(d.period.to)];
        row.extend(said(d, v, amount));
        row.extend([
            num(if rate { None } else { f.total }),
            num(if amount { None } else { f.mean }),
            num(if amount {
                f.amount.unwrap_or_default().day
            } else {
                f.value.day
            }),
            whole(*reporting),
            whole(d.lines.len() as u64 - reporting),
        ]);
        rows.push(row);
        let decimals = fixed(if amount {
            v.amount_decimals
        } else {
            over_series(v)
        });
        formats.push(vec![
            None,
            None,
            None,
            None,
            None,
            decimals,
            fixed(of_mean(v.decimals)),
            decimals,
            None,
            None,
        ]);
    }
    WorkbookSheet {
        formats: Some(formats),
        ..sheet(
            "Summary",
            vec![
                date("From"),
                date("To"),
                text("Value"),
                text("Unit"),
                text("How it adds up"),
                number("Total", None),
                number("Mean per day", None),
                number("Last day", None),
                count("Reporting"),
                count("Not reporting"),
            ],
            rows,
            0,
        )
    }
}

fn amount_column(v: &Reported) -> Option<Column> {
    v.amount_unit.as_ref().map(|u| {
        number(
            with_unit(&format!("{}, amount", v.name), Some(u)),
            fixed(v.amount_decimals),
        )
    })
}

/// A series' total of a value over the report's days (totalColumn), a rate's in the unit of its
/// amounts.
fn total_column(v: &Reported, what: &str) -> Column {
    let (of, decimals) = match &v.amount_unit {
        Some(u) => (Some(u), v.amount_decimals),
        None => (v.unit.as_ref(), v.decimals),
    };
    number(
        with_unit(&format!("{}, {what}", v.name), of.map(String::as_str)),
        fixed(decimals),
    )
}

fn mean_column(v: &Reported, what: &str) -> Column {
    number(
        with_unit(&format!("{}, {what}", v.name), v.unit.as_deref()),
        fixed(of_mean(v.decimals)),
    )
}

/// Each day over all the series.
fn days(d: &ReportData, name: &'static str) -> WorkbookSheet {
    let mut columns = vec![date("Date")];
    for v in &d.values {
        columns.push(number(
            with_unit(&v.name, v.unit.as_deref()),
            fixed(over_series(v)),
        ));
        columns.extend(amount_column(v));
    }
    columns.extend([
        count("Reporting"),
        count("Not reporting"),
        count("Values missing"),
    ]);
    let rows = d
        .days
        .iter()
        .enumerate()
        .map(|(i, x)| {
            let mut row = vec![Cell::Date(d.period.from + i as i64)];
            for (v, (value, amount)) in d.values.iter().zip(&x.values) {
                row.push(num(*value));
                row.extend(v.amount_unit.is_some().then(|| num(*amount)));
            }
            row.extend([
                whole(x.reporting),
                whole(x.not_reporting),
                whole(x.values_missing),
            ]);
            row
        })
        .collect();
    sheet(name, columns, rows, 1)
}

/// Each series on a daily report's day, with its month to date.
fn day_sheet(d: &ReportData) -> WorkbookSheet {
    let mut columns = vec![date("Date")];
    columns.extend(d.names());
    for v in &d.values {
        columns.push(number(
            with_unit(&v.name, v.unit.as_deref()),
            fixed(v.decimals),
        ));
        columns.push(number(
            with_unit(
                &format!("{}, change from the day before", v.name),
                v.unit.as_deref(),
            ),
            signed(v.decimals),
        ));
        match v.basis {
            Basis::Last => {}
            Basis::Mean => columns.push(mean_column(v, "mean of the month to date")),
            Basis::Total => columns.push(total_column(v, "month to date")),
        }
    }
    columns.extend([
        count("Days missing, month to date"),
        count("Values missing, month to date"),
        note(NOTE_BESIDE),
    ]);
    let last = d.days.len() - 1;
    let rows = d
        .lines
        .iter()
        .enumerate()
        .map(|(s, l)| {
            let mut row = vec![Cell::Date(d.period.to)];
            row.extend(d.series_cells(s));
            for (v, f) in d.values.iter().zip(&l.values) {
                row.extend([num(f.value.day), num(f.value.change)]);
                row.extend((v.basis != Basis::Last).then(|| num(to_date(f))));
            }
            row.extend([
                whole(l.days_missing),
                whole(l.values_missing),
                d.about_day(s, last).map_or(Cell::Null, Cell::Text),
            ]);
            row
        })
        .collect();
    sheet("Day", columns, rows, d.frozen(1))
}

/// Each series over a monthly report's month.
fn month_sheet(d: &ReportData) -> WorkbookSheet {
    let mut columns = vec![date("From"), date("To")];
    columns.extend(d.names());
    for v in &d.values {
        match v.basis {
            Basis::Last => columns.push(number(
                with_unit(&format!("{}, last day", v.name), v.unit.as_deref()),
                fixed(v.decimals),
            )),
            Basis::Mean => columns.push(mean_column(v, "mean per day")),
            Basis::Total => {
                columns.extend([total_column(v, "total"), mean_column(v, "mean per day")])
            }
        }
    }
    columns.extend([
        count("Days missing"),
        count("Values missing"),
        count("Days in part"),
        count("Days changed by hand"),
    ]);
    let rows = d
        .lines
        .iter()
        .enumerate()
        .map(|(s, l)| {
            let mut row = vec![Cell::Date(d.period.from), Cell::Date(d.period.to)];
            row.extend(d.series_cells(s));
            for (v, f) in d.values.iter().zip(&l.values) {
                match v.basis {
                    Basis::Last => row.push(num(f.value.day)),
                    Basis::Mean => row.push(num(f.mean)),
                    Basis::Total => row.extend([num(f.total), num(f.mean)]),
                }
            }
            row.extend([
                whole(l.days_missing),
                whole(l.values_missing),
                whole(l.days_in_part),
                whole(l.days_changed),
            ]);
            row
        })
        .collect();
    sheet("Month", columns, rows, d.frozen(2))
}

/// Each series' values day by day over a month (dailyValues), a row for every day.
fn daily_values(d: &ReportData) -> WorkbookSheet {
    let mut columns = vec![date("Date")];
    columns.extend(d.names());
    for v in &d.values {
        columns.push(number(
            with_unit(&v.name, v.unit.as_deref()),
            fixed(v.decimals),
        ));
        columns.extend(amount_column(v));
    }
    columns.push(note(NOTE_BESIDE));
    let mut rows = Vec::with_capacity(d.lines.len() * d.days.len());
    for s in 0..d.lines.len() {
        for day in 0..d.days.len() {
            let mut row = vec![Cell::Date(d.period.from + day as i64)];
            row.extend(d.series_cells(s));
            for (i, v) in d.values.iter().enumerate() {
                let (value, amount) = d.on_day(s, day, i);
                row.push(num(value));
                row.extend(v.amount_unit.is_some().then(|| num(amount)));
            }
            row.push(d.about_day(s, day).map_or(Cell::Null, Cell::Text));
            rows.push(row);
        }
    }
    sheet("Daily values", columns, rows, d.frozen(1))
}

fn notes(d: &ReportData) -> WorkbookSheet {
    let mut columns = d.names();
    columns.extend([
        text("Value"),
        date("From"),
        date("To"),
        count("Days"),
        note(NOTE_ALONE),
    ]);
    let rows = d
        .notes
        .iter()
        .map(|n| {
            let mut row: Row = match n.series {
                Some(s) => d.series_cells(s).collect(),
                None => vec![Cell::Null; d.series_columns.len()],
            };
            row.extend([
                n.column.as_deref().map_or(Cell::Null, txt),
                Cell::Date(n.from),
                Cell::Date(n.to),
                Cell::Num(n.days() as f64),
                Cell::Text(n.text.text.clone()),
            ]);
            row
        })
        .collect();
    sheet("Notes", columns, rows, 0)
}

/// Whether a value's column on a sheet of days is followed by one of its amounts.
fn with_amounts(v: &Reported) -> usize {
    if v.amount_unit.is_some() { 2 } else { 1 }
}

fn daily(d: &ReportData) -> Built {
    let (names, lines) = (d.series_columns.len(), d.lines.len());
    let mut additions = Vec::new();
    for (i, v) in d.values.iter().enumerate().filter(|(_, v)| v.adds) {
        let at = d.place_of(i, 1 + names, |x| if x.basis == Basis::Last { 2 } else { 3 });
        let summary = |row: usize, column: usize| CellAt {
            sheet: "Summary",
            row,
            column,
        };
        let of_day = |column: usize, total: CellAt| Addition {
            sheet: "Day",
            column,
            from: 1,
            to: lines,
            total,
        };
        additions.push(of_day(at, summary(d.summary_at(i, false), 4)));
        if v.basis != Basis::Total {
            continue;
        }
        let rate = v.amount_unit.is_some();
        let total = summary(d.summary_at(i, rate), 7);
        additions.push(of_day(at + 2, total));
        additions.push(Addition {
            sheet: "Month to date",
            column: d.place_of(i, 1, with_amounts) + usize::from(rate),
            from: 1,
            to: d.days.len(),
            total,
        });
    }
    Built {
        sheets: vec![
            daily_summary(d),
            day_sheet(d),
            days(d, "Month to date"),
            notes(d),
        ],
        additions,
    }
}

fn monthly(d: &ReportData) -> Built {
    let (names, lines, dates) = (d.series_columns.len(), d.lines.len(), d.days.len());
    let mut additions = Vec::new();
    let totalled = |(_, v): &(usize, &Reported)| v.basis == Basis::Total;
    for (i, v) in d.values.iter().enumerate().filter(totalled) {
        let rate = v.amount_unit.is_some();
        let at = d.place_of(
            i,
            2 + names,
            |x| {
                if x.basis == Basis::Total { 2 } else { 1 }
            },
        );
        let total = CellAt {
            sheet: "Summary",
            row: d.summary_at(i, rate),
            column: 5,
        };
        let per_day = |before: usize| d.place_of(i, before, with_amounts) + usize::from(rate);
        additions.push(Addition {
            sheet: "Month",
            column: at,
            from: 1,
            to: lines,
            total,
        });
        additions.push(Addition {
            sheet: "Days",
            column: per_day(1),
            from: 1,
            to: dates,
            total,
        });
        additions.extend((0..lines).map(|s| Addition {
            sheet: "Daily values",
            column: per_day(1 + names),
            from: 1 + s * dates,
            to: (s + 1) * dates,
            total: CellAt {
                sheet: "Month",
                row: 1 + s,
                column: at,
            },
        }));
    }
    Built {
        sheets: vec![
            monthly_summary(d),
            month_sheet(d),
            days(d, "Days"),
            daily_values(d),
            notes(d),
        ],
        additions,
    }
}

/// What the Report sheet says of the report itself, before the export's own facts (reportFacts).
pub fn facts(d: &ReportData) -> Vec<(String, String)> {
    let p = &d.period;
    let series = d.has_series();
    let fact = |item: &str, value: String| (item.to_string(), value);
    let mut out = vec![
        fact(
            "Report",
            format!(
                "{}: the days {} to {}",
                words(d.settings.monthly, &p.of),
                date_text(p.from),
                date_text(p.to)
            ),
        ),
        fact(
            "Series",
            if series {
                let named: Vec<&str> = d.series_columns.iter().map(|c| c.name.as_str()).collect();
                format!("{}, named by {}", d.lines.len(), named.join(", "))
            } else {
                "one".into()
            },
        ),
    ];
    for v in &d.values {
        let what = with_unit(&v.name, v.unit.as_deref());
        out.push(fact(
            "Value",
            format!("{what}: {}", basis_text(v, series, false)),
        ));
        if let Some(u) = &v.amount_unit {
            let what = with_unit(&format!("{}, amount", v.name), Some(u));
            out.push(fact(
                "Value",
                format!("{what}: {}", basis_text(v, series, true)),
            ));
        }
    }
    out.push(fact(
        "Rows read",
        format!(
            "{}, of the days with rows from {} to {}",
            d.rows,
            date_text(d.span.first),
            date_text(d.span.last)
        ),
    ));
    out.push(fact(
        "Rows without a date",
        match d.span.undated {
            0 => "0".into(),
            n => format!("{n}, left out"),
        },
    ));
    if d.note_count > d.notes.len() {
        out.push(fact(
            "Notes",
            format!(
                "{}, of which the Notes sheet lists the first {}",
                d.note_count,
                d.notes.len()
            ),
        ));
    }
    out
}

/// The sheets of a report's workbook in order, with what adds up to what across them
/// (reportWorkbookSheets).
pub fn sheets(d: &ReportData, facts: &[(String, String)], audit: &[Value]) -> Built {
    let mut built = if d.settings.monthly {
        monthly(d)
    } else {
        daily(d)
    };
    built.sheets.push(WorkbookSheet {
        layout: Layout {
            auto_filter: false,
            ..page(0)
        },
        ..sheet(
            "Report",
            item_columns(),
            facts
                .iter()
                .map(|(item, value)| vec![txt(item), txt(value)])
                .collect(),
            0,
        )
    });
    built.sheets.push(WorkbookSheet {
        layout: Layout::TABLE,
        ..sheet(
            "Log",
            log_columns(),
            audit
                .iter()
                .map(|e| log_row(e).into_iter().map(held).collect())
                .collect(),
            0,
        )
    });
    built
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_workbook_is_named_by_its_day_or_month() {
        assert_eq!(
            file_name(false, "2026-12-05"),
            "daily-report-2026-12-05.xlsx"
        );
        assert_eq!(file_name(true, "2026-12"), "monthly-report-2026-12.xlsx");
        assert_eq!(words(true, "2026-12"), "monthly report, 2026-12");
    }

    #[test]
    fn says_how_each_value_adds_up_over_what_the_report_has() {
        let of = |basis: Basis, adds: bool, amount: Option<&str>, series: bool| {
            let v = Reported::of_basis(basis, adds, amount);
            basis_text(&v, series, false)
        };
        assert_eq!(
            of(Basis::Total, true, None, true),
            "Added up over the series and the days."
        );
        assert_eq!(
            of(Basis::Total, true, None, false),
            "Added up over the days."
        );
        assert_eq!(
            of(Basis::Total, true, Some("m3"), true),
            "Added up over the series; the mean over the days."
        );
        assert_eq!(
            of(Basis::Total, true, Some("m3"), false),
            "The mean over the days."
        );
        assert_eq!(
            basis_text(
                &Reported::of_basis(Basis::Total, true, Some("m3")),
                false,
                true
            ),
            "The rate over each day's hours, added up over the days."
        );
        assert_eq!(
            of(Basis::Mean, false, None, true),
            "The mean over the series and the days."
        );
        assert_eq!(
            of(Basis::Last, true, None, true),
            "Added up over the series; over the days, the last day's."
        );
        assert_eq!(
            of(Basis::Last, false, None, true),
            "The mean over the series; over the days, the last day's."
        );
        assert_eq!(of(Basis::Last, false, None, false), "The last day's value.");
    }
}
