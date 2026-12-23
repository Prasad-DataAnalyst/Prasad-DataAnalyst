//! Workbooks whose sheets are held as they are written, so that the read-back can compare every
//! cell (WorkbookSheet, and readWorkbookSheets in export/readback.ts): the OGMP 2.0 reconciliation
//! workbook (methane_workbook.rs, SAD decision D-40) and a daily or monthly report's
//! (report_workbook.rs, D-52).

use crate::digest::Cell;
use crate::error::{EngineError, Result};
use crate::export::check;
use crate::parse::{Kind, Raw};
use crate::tx;
use crate::xlsx::column_name;
use crate::xlsx::writer::{Book, Column, Formats, Layout, NumberFormat, SheetWriter, write_book};
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;

/// A sheet with its rows. A day is a Cell::Date; a time is a Cell::DateTime, or a
/// Cell::DateTimeText as the log gives it.
pub struct WorkbookSheet {
    pub name: &'static str,
    pub columns: Vec<Column>,
    pub rows: Vec<Vec<Cell>>,
    /// How the numbers of each row are shown, in place of the columns' formats.
    pub formats: Option<Vec<Vec<Option<NumberFormat>>>>,
    pub layout: Layout,
}

/// A cell of a sheet; rows count from the header, 0.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CellAt {
    pub sheet: &'static str,
    pub row: usize,
    pub column: usize,
}

/// Cells of a column, from one row to another, that add up to a cell of another sheet (Addition).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Addition {
    pub sheet: &'static str,
    pub column: usize,
    pub from: usize,
    pub to: usize,
    pub total: CellAt,
}

/// A cell as the writer takes it: a time as the instant its text names.
fn written(v: &Cell) -> Result<Cell> {
    Ok(match v {
        Cell::DateTimeText(s) => match crate::time::millis_from_iso(s) {
            Some(ms) if crate::time::iso_from_millis(ms) == *s => Cell::DateTime(ms),
            _ => {
                return Err(EngineError::new(
                    "INVALID_INPUT",
                    tx!(
                        "The value is not a date (YYYY-MM-DD) or an instant (YYYY-MM-DDTHH:mm:ss.sssZ)."
                    ),
                    tx!(
                        "Correct the value passed to the function; this is a defect in the calling code, not in the data."
                    ),
                ));
            }
        },
        v => v.clone(),
    })
}

/// The number formats a book's sheets use (formatsOf); None for a book that has none of them and
/// no sheet laid out for reading.
fn formats_of(sheets: &[WorkbookSheet]) -> Option<Formats> {
    let of_columns = sheets
        .iter()
        .flat_map(|s| s.columns.iter().filter_map(|c| c.format));
    let of_rows = sheets
        .iter()
        .flat_map(|s| s.formats.iter().flatten().flatten().copied().flatten());
    let used: Vec<NumberFormat> = of_columns.chain(of_rows).collect();
    let paged = sheets.iter().any(|s| s.layout.page.is_some());
    (paged || !used.is_empty()).then(|| Formats::of(used.into_iter()))
}

/// Writes sheets to the workbook `out`, each sheet's rows first to a file in `dir`; `about` is its
/// creation time, its creator and its title.
pub fn write_sheets(
    sheets: &[WorkbookSheet],
    dir: &Path,
    out: &Path,
    about: (&str, &str, &str),
) -> Result<()> {
    let formats = formats_of(sheets);
    let known = formats.clone().unwrap_or_default();
    let mut done = Vec::with_capacity(sheets.len());
    for (k, s) in sheets.iter().enumerate() {
        let mut w = SheetWriter::create(
            &dir.join(format!("workbook-sheet-{k}.xml")),
            s.name,
            s.columns.clone(),
            s.layout,
            &known,
        )?;
        for (i, row) in s.rows.iter().enumerate() {
            let own = s
                .formats
                .as_ref()
                .map(|f| f.get(i).map_or(&[][..], Vec::as_slice));
            w.formatted_row(&row.iter().map(written).collect::<Result<Vec<_>>>()?, own)?;
        }
        done.push(w.finish()?);
    }
    let (created, creator, title) = about;
    let book = Book {
        created,
        creator,
        title: Some(title),
        formats: formats.as_ref(),
    };
    write_book(out, &done, &book)
}

/// Whether a cell is stored as its column's kind is written: numbers, dates, booleans or text
/// (storedAs).
fn stored_as(kind: Kind, cell: &crate::xlsx::Cell) -> bool {
    match kind {
        Kind::Number | Kind::Integer => {
            cell.t == "n" && !cell.is_date && matches!(cell.v, Raw::Number(_))
        }
        Kind::Date | Kind::DateTime => cell.t == "n" && cell.is_date,
        Kind::Boolean => cell.t == "b",
        Kind::String | Kind::Geometry => matches!(cell.t, "inlineStr" | "s" | "str"),
    }
}

/// Whether a cell reads back as the value written (sameValue).
fn same_value(written: &Cell, read: &Raw) -> bool {
    match (written, read) {
        (Cell::Text(w), Raw::Text(r)) => w == r,
        (Cell::Num(w), Raw::Number(r)) => w == r,
        (Cell::Bool(w), Raw::Bool(r)) => w == r,
        (Cell::Date(w), Raw::Date(r)) => crate::time::date_text(*w) == *r,
        (Cell::DateTime(w), Raw::DateTime(r)) => crate::time::iso_from_millis(*w) == *r,
        (Cell::DateTimeText(w), Raw::DateTime(r)) => w == r,
        _ => false,
    }
}

/// A cell's A1 reference, from its 0-based row and column.
fn a1(r: usize, c: usize) -> String {
    format!("{}{}", column_name(c as u32), r + 1)
}

/// The first five references of a list.
fn listed(refs: &[String]) -> String {
    format!(
        "{}{}",
        refs[..refs.len().min(5)].join(", "),
        if refs.len() > 5 { ", …" } else { "" }
    )
}

/// The numbers a file holds in the columns that are added up or hold a total, by row.
type Numbers = HashMap<(&'static str, usize), HashMap<usize, f64>>;

/// How far the cells of a file, added up again, may be from their total, as a share of the sizes
/// added up: what adding the same doubles in another order may differ by, and far less than any
/// figure shows.
const ADDING: f64 = 1e-9;

/// Adds the file's own cells up again (addedUp).
fn added_up(additions: &[Addition], numbers: &Numbers, file: &str) -> Value {
    let number_at = |sheet: &'static str, row: usize, column: usize| {
        numbers
            .get(&(sheet, column))
            .and_then(|rows| rows.get(&row))
            .copied()
    };
    let mut wrong: Vec<String> = Vec::new();
    let mut added = 0u64;
    for a in additions {
        let (mut n, mut sum, mut size) = (0u64, 0.0, 0.0);
        for r in a.from..=a.to {
            if let Some(v) = number_at(a.sheet, r, a.column) {
                n += 1;
                sum += v;
                size += v.abs();
            }
        }
        added += n;
        let agrees = match number_at(a.total.sheet, a.total.row, a.total.column) {
            None => n == 0,
            Some(stated) => n > 0 && (sum - stated).abs() <= ADDING * size,
        };
        if !agrees {
            wrong.push(format!(
                "{}!{}",
                a.total.sheet,
                a1(a.total.row, a.total.column)
            ));
        }
    }
    let (ok, detail) = if additions.is_empty() {
        (
            true,
            "The report has no totals to add up again.".to_string(),
        )
    } else if wrong.is_empty() {
        (
            true,
            format!(
                "The file's own cells add up again to its totals (sums: {}, values added: {added}).",
                additions.len()
            ),
        )
    } else {
        (
            false,
            format!(
                "Totals that the file's own cells do not add up to: {}.",
                listed(&wrong)
            ),
        )
    };
    check("RB-REPORT-TOTALS", ok, detail, Some(file))
}

/// Reads back a workbook of typed sheets, each with its header frozen, against the values written
/// (readWorkbookSheets): the sheets in order, every cell stored as its column's kind and shown with
/// its number format, every value as written, and with `additions` the cells added up again.
pub fn read_workbook_sheets(
    path: &Path,
    file: &str,
    sheets: &[WorkbookSheet],
    additions: Option<&[Addition]>,
) -> Vec<Value> {
    let mut book = match crate::xlsx::open(path) {
        Ok(b) => b,
        Err(e) => {
            return vec![check(
                "RB-OPEN",
                false,
                format!("The workbook does not open: {}", e.message),
                Some(file),
            )];
        }
    };
    let mut checks = vec![check(
        "RB-OPEN",
        true,
        "The workbook opens.".into(),
        Some(file),
    )];
    let mut structure: Vec<String> = Vec::new();
    let mut types: Vec<String> = Vec::new();
    let mut values: Vec<String> = Vec::new();
    let names: Vec<String> = book.sheets.iter().map(|(name, _)| name.clone()).collect();
    let expected: Vec<&str> = sheets.iter().map(|s| s.name).collect();
    if names.len() != expected.len() || names.iter().zip(&expected).any(|(a, b)| a != b) {
        structure.push(format!(
            "the sheets are {} where {} were written",
            names.join(", "),
            expected.join(", ")
        ));
    }
    let mut numbers = Numbers::new();
    for a in additions.unwrap_or_default() {
        numbers.entry((a.sheet, a.column)).or_default();
        numbers.entry((a.total.sheet, a.total.column)).or_default();
    }
    let mut rows = 0u64;
    let mut cells = 0u64;
    for s in sheets {
        let sheet = match book.read_sheet(s.name) {
            Ok(sheet) => sheet,
            Err(e) => {
                structure.push(format!(
                    "the {} sheet cannot be read: {}",
                    s.name, e.message
                ));
                continue;
            }
        };
        let width = s.columns.len();
        let beside = s.layout.page.unwrap_or(0);
        if sheet.frozen != Some((1, beside as u32)) {
            structure.push(format!(
                "the header of the {} sheet is not frozen at {}",
                s.name,
                a1(1, beside)
            ));
        }
        let covered = sheet.auto_filter.is_some_and(|f| {
            f.sr == 0 && f.sc == 0 && f.ec as usize + 1 == width && f.er as usize == s.rows.len()
        });
        if !s.layout.auto_filter {
            if sheet.auto_filter.is_some() {
                structure.push(format!(
                    "the {} sheet has a filter where none was written",
                    s.name
                ));
            }
        } else if !covered {
            structure.push(format!(
                "the filter of the {} sheet does not cover its header and rows",
                s.name
            ));
        }
        if !sheet.merges.is_empty() {
            structure.push(format!(
                "the {} sheet has {} merged ranges",
                s.name,
                sheet.merges.len()
            ));
        }
        let mut at: HashMap<(usize, usize), &crate::xlsx::Cell> = HashMap::new();
        let mut stray = 0u64;
        for row in &sheet.rows {
            for cell in &row.cells {
                let (r, c) = (row.r as usize, cell.c as usize);
                if r > s.rows.len() || c >= width {
                    stray += 1;
                    continue;
                }
                at.insert((r, c), cell);
                if let Raw::Number(v) = cell.v
                    && let Some(rows) = numbers.get_mut(&(s.name, c))
                {
                    rows.insert(r, v);
                }
            }
        }
        if stray > 0 {
            structure.push(format!(
                "{stray} cells of the {} sheet lie outside its rows and columns",
                s.name
            ));
        }
        let place = |r: usize, c: usize| format!("{}!{}", s.name, a1(r, c));
        for (c, col) in s.columns.iter().enumerate() {
            let same = at
                .get(&(0, c))
                .is_some_and(|cell| matches!(&cell.v, Raw::Text(t) if *t == col.header));
            if !same {
                values.push(place(0, c));
            }
        }
        let codes: Vec<Option<String>> = s
            .columns
            .iter()
            .map(|c| c.format.map(NumberFormat::code))
            .collect();
        for (i, row) in s.rows.iter().enumerate() {
            rows += 1;
            for (c, v) in row.iter().enumerate() {
                let cell = at.get(&(i + 1, c));
                if matches!(v, Cell::Null) {
                    if cell.is_some_and(|x| !matches!(x.v, Raw::Null)) {
                        values.push(place(i + 1, c));
                    }
                    continue;
                }
                cells += 1;
                let Some(cell) = cell else {
                    values.push(place(i + 1, c));
                    continue;
                };
                let shown = |code: &str| book.number_format(cell.style) == Some(code);
                let shown = match &s.formats {
                    Some(own) => own
                        .get(i)
                        .and_then(|f| f.get(c).copied().flatten())
                        .is_none_or(|f| shown(&f.code())),
                    None => codes.get(c).and_then(Option::as_deref).is_none_or(shown),
                };
                let kind = s.columns.get(c).map_or(Kind::String, |col| col.kind);
                if !stored_as(kind, cell) || !shown {
                    types.push(place(i + 1, c));
                }
                if !same_value(v, &cell.v) {
                    values.push(place(i + 1, c));
                }
            }
        }
    }
    let alike = sheets
        .iter()
        .all(|s| s.layout.auto_filter && s.layout.page.unwrap_or(0) == 0);
    checks.push(if structure.is_empty() {
        let given = if alike {
            "each with its header frozen at A2, a filter over its rows and no merged cells"
        } else {
            "with the frozen headers and columns and the filters they were given, and no merged cells"
        };
        check(
            "RB-XLSX-STRUCTURE",
            true,
            format!("Sheets {} in order, {given}.", expected.join(", ")),
            Some(file),
        )
    } else {
        check(
            "RB-XLSX-STRUCTURE",
            false,
            format!("Workbook structure problems: {}.", structure.join("; ")),
            Some(file),
        )
    });
    checks.push(if types.is_empty() {
        check(
            "RB-XLSX-TYPES",
            true,
            "Numbers are stored as numbers, dates carry date formats, and text is text.".into(),
            Some(file),
        )
    } else {
        check(
            "RB-XLSX-TYPES",
            false,
            format!("Cells with the wrong storage type: {}.", listed(&types)),
            Some(file),
        )
    });
    checks.push(if values.is_empty() {
        check(
            "RB-XLSX-VALUES",
            true,
            format!(
                "Every cell of the {} sheets reads back as written: {rows} rows, {cells} values.",
                sheets.len()
            ),
            Some(file),
        )
    } else {
        check(
            "RB-XLSX-VALUES",
            false,
            format!(
                "Cells that do not read back as written: {}.",
                listed(&values)
            ),
            Some(file),
        )
    });
    if let Some(additions) = additions {
        checks.push(added_up(additions, &numbers, file));
    }
    checks
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::export::text;
    use crate::time::days_from_civil;

    fn col(header: &str, kind: Kind) -> Column {
        Column::new(header, kind)
    }

    fn txt(s: &str) -> Cell {
        Cell::Text(s.into())
    }

    fn num(x: f64) -> Cell {
        Cell::Num(x)
    }

    fn table(name: &'static str, columns: Vec<Column>, rows: Vec<Vec<Cell>>) -> WorkbookSheet {
        WorkbookSheet {
            name,
            columns,
            rows,
            formats: None,
            layout: Layout::TABLE,
        }
    }

    fn sheets() -> Vec<WorkbookSheet> {
        vec![
            table(
                "Summary",
                vec![col("Item", Kind::String), col("Value", Kind::Number)],
                vec![
                    vec![txt("Sites"), num(4.0)],
                    vec![txt("Seed"), num(3.0)],
                    vec![txt("Note"), Cell::Null],
                ],
            ),
            table(
                "Visits",
                vec![
                    col("Site", Kind::String),
                    col("Day", Kind::Date),
                    col("Rate [kg/h]", Kind::Number),
                    col("Rows", Kind::Integer),
                    col("Site-level", Kind::Boolean),
                    col("Time", Kind::DateTime),
                ],
                vec![
                    vec![
                        txt("North"),
                        Cell::Date(days_from_civil(2026, 3, 2)),
                        num(8.000000000000002),
                        num(2.0),
                        Cell::Bool(true),
                        Cell::DateTimeText("2026-03-02T10:00:00.123Z".into()),
                    ],
                    vec![
                        txt(" Pad 9\n"),
                        Cell::Date(days_from_civil(2026, 6, 11)),
                        num(1e-7),
                        num(1.0),
                        Cell::Bool(false),
                        Cell::Null,
                    ],
                ],
            ),
        ]
    }

    /// Writes the sheets to a workbook of their own and reads it back against the sheets given.
    fn read_back(
        name: &str,
        written: &[WorkbookSheet],
        expected: &[WorkbookSheet],
        additions: Option<&[Addition]>,
    ) -> Vec<Value> {
        let dir = std::env::temp_dir().join(format!("tw-workbook-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("w.xlsx");
        write_sheets(
            written,
            &dir,
            &path,
            ("2026-12-14T09:30:00.000Z", "Tess", "Test"),
        )
        .unwrap();
        let checks = read_workbook_sheets(&path, "w.xlsx", expected, additions);
        let _ = std::fs::remove_dir_all(&dir);
        checks
    }

    fn failed(checks: &[Value]) -> Vec<(String, String)> {
        checks
            .iter()
            .filter(|c| c["ok"] == false)
            .map(|c| (text(&c["id"]), text(&c["detail"])))
            .collect()
    }

    #[test]
    fn finds_every_cell_as_written() {
        let checks = read_back("same", &sheets(), &sheets(), None);
        let got: Vec<(String, bool, String, String)> = checks
            .iter()
            .map(|c| {
                (
                    text(&c["id"]),
                    c["ok"] == true,
                    text(&c["detail"]),
                    text(&c["file"]),
                )
            })
            .collect();
        let row = |id: &str, detail: &str| {
            (
                id.to_string(),
                true,
                detail.to_string(),
                "w.xlsx".to_string(),
            )
        };
        assert_eq!(
            got,
            [
                row("RB-OPEN", "The workbook opens."),
                row(
                    "RB-XLSX-STRUCTURE",
                    "Sheets Summary, Visits in order, each with its header frozen at A2, a filter over its rows and no merged cells."
                ),
                row(
                    "RB-XLSX-TYPES",
                    "Numbers are stored as numbers, dates carry date formats, and text is text."
                ),
                row(
                    "RB-XLSX-VALUES",
                    "Every cell of the 2 sheets reads back as written: 5 rows, 16 values."
                ),
            ]
        );
    }

    #[test]
    fn finds_a_value_that_changed() {
        let mut changed = sheets();
        changed[1].rows[0][2] = num(8.0);
        assert_eq!(
            failed(&read_back("changed", &changed, &sheets(), None)),
            [(
                "RB-XLSX-VALUES".to_string(),
                "Cells that do not read back as written: Visits!C2.".to_string()
            )]
        );
    }

    #[test]
    fn finds_numbers_written_as_text() {
        let mut as_text = sheets();
        as_text[0].columns[1] = col("Value", Kind::String);
        as_text[0].rows[0][1] = txt("4");
        as_text[0].rows[1][1] = txt("3");
        assert_eq!(
            failed(&read_back("text", &as_text, &sheets(), None)),
            [
                (
                    "RB-XLSX-TYPES".to_string(),
                    "Cells with the wrong storage type: Summary!B2, Summary!B3.".to_string()
                ),
                (
                    "RB-XLSX-VALUES".to_string(),
                    "Cells that do not read back as written: Summary!B2, Summary!B3.".to_string()
                ),
            ]
        );
    }

    #[test]
    fn finds_a_sheet_missing_and_a_header_not_frozen() {
        let mut one = sheets();
        one.truncate(1);
        let missing = failed(&read_back("one", &one, &sheets(), None));
        assert_eq!(missing.len(), 1);
        assert_eq!(missing[0].0, "RB-XLSX-STRUCTURE");
        assert!(
            missing[0].1.starts_with(
                "Workbook structure problems: the sheets are Summary where Summary, Visits were written; the Visits sheet cannot be read: "
            ),
            "{}",
            missing[0].1
        );
        let mut unfrozen = sheets();
        for s in &mut unfrozen {
            s.layout.freeze_header = false;
        }
        assert_eq!(
            failed(&read_back("unfrozen", &unfrozen, &sheets(), None)),
            [(
                "RB-XLSX-STRUCTURE".to_string(),
                "Workbook structure problems: the header of the Summary sheet is not frozen at A2; the header of the Visits sheet is not frozen at A2.".to_string()
            )]
        );
    }

    #[test]
    fn stops_at_a_file_that_is_not_a_workbook() {
        let dir = std::env::temp_dir().join(format!("tw-workbook-{}-bytes", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("w.xlsx");
        std::fs::write(&path, [1u8, 2, 3]).unwrap();
        let checks = read_workbook_sheets(&path, "w.xlsx", &sheets(), None);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(checks.len(), 1);
        assert_eq!(checks[0]["id"], "RB-OPEN");
        assert_eq!(checks[0]["ok"], false);
    }

    const PLAIN: NumberFormat = NumberFormat {
        decimals: 2,
        signed: false,
    };
    const SIGNED: NumberFormat = NumberFormat {
        decimals: 1,
        signed: true,
    };

    /// A report's sheets: totals on the Summary, laid out for reading, over the wells of a day.
    fn report() -> Vec<WorkbookSheet> {
        let page = |frozen: usize, auto_filter: bool| Layout {
            freeze_header: true,
            auto_filter,
            page: Some(frozen),
        };
        let oil = Column {
            format: Some(PLAIN),
            ..col("Oil [bbl]", Kind::Number)
        };
        vec![
            WorkbookSheet {
                formats: Some(vec![vec![None, Some(PLAIN), Some(SIGNED)]]),
                layout: page(0, false),
                ..table(
                    "Summary",
                    vec![
                        col("Value", Kind::String),
                        col("Day", Kind::Number),
                        col("Change", Kind::Number),
                    ],
                    vec![vec![txt("Oil"), num(3.25), num(0.75)]],
                )
            },
            WorkbookSheet {
                layout: page(1, true),
                ..table(
                    "Day",
                    vec![col("Well", Kind::String), oil],
                    vec![
                        vec![txt("A-01"), num(1.25)],
                        vec![txt("A-02"), num(2.0)],
                        vec![txt("A-03"), Cell::Null],
                    ],
                )
            },
        ]
    }

    const TOTAL: Addition = Addition {
        sheet: "Day",
        column: 1,
        from: 1,
        to: 3,
        total: CellAt {
            sheet: "Summary",
            row: 1,
            column: 1,
        },
    };

    #[test]
    fn reads_back_a_report_with_its_formats_and_totals() {
        let checks = read_back("report", &report(), &report(), Some(&[TOTAL]));
        let got: Vec<(String, bool, String)> = checks
            .iter()
            .map(|c| (text(&c["id"]), c["ok"] == true, text(&c["detail"])))
            .collect();
        assert!(got.iter().all(|c| c.1), "{got:?}");
        assert_eq!(
            got[1].2,
            "Sheets Summary, Day in order, with the frozen headers and columns and the filters they were given, and no merged cells."
        );
        assert_eq!(got[4].0, "RB-REPORT-TOTALS");
        assert_eq!(
            got[4].2,
            "The file's own cells add up again to its totals (sums: 1, values added: 2)."
        );
        let none = read_back("report-none", &report(), &report(), Some(&[]));
        assert_eq!(
            none[4]["detail"],
            "The report has no totals to add up again."
        );
    }

    #[test]
    fn finds_a_total_and_a_format_that_changed() {
        let mut other = report();
        other[0].rows[0][1] = num(3.0);
        assert_eq!(
            failed(&read_back("total", &other, &report(), Some(&[TOTAL]))),
            [
                (
                    "RB-XLSX-VALUES".to_string(),
                    "Cells that do not read back as written: Summary!B2.".to_string()
                ),
                (
                    "RB-REPORT-TOTALS".to_string(),
                    "Totals that the file's own cells do not add up to: Summary!B2.".to_string()
                ),
            ]
        );
        let mut plain = report();
        plain[0].formats = None;
        plain[1].columns[1].format = Some(SIGNED);
        plain[1].layout.page = Some(0);
        plain[0].layout.auto_filter = true;
        assert_eq!(
            failed(&read_back("format", &plain, &report(), Some(&[TOTAL]))),
            [
                (
                    "RB-XLSX-STRUCTURE".to_string(),
                    "Workbook structure problems: the Summary sheet has a filter where none was written; the header of the Day sheet is not frozen at B2.".to_string()
                ),
                (
                    "RB-XLSX-TYPES".to_string(),
                    "Cells with the wrong storage type: Summary!B2, Summary!C2, Day!B2, Day!B3."
                        .to_string()
                ),
            ]
        );
    }
}
