//! Daily reports (SAD decision D-48; xlsx/stack.ts): which tables of a workbook make one dataset,
//! the date each sheet's report is for, and whether a table's last row totals the rows above it.
//!
//!   - A data table has at least two columns and two rows of data. A sheet's default table is its
//!     data table with the most rows of data (the first of them on a tie), else its first table.
//!   - Sheets alike: the visible sheets holding a data table with the chosen table's columns (the
//!     same first and last sheet column and the same flattened header), in workbook order. The
//!     chosen sheet is always one of them, with its chosen table.
//!   - The report date: the first cell above the table, in reading order on the first sheet, that
//!     holds a date or date-time above the table on every sheet.
//!   - The totals row: a table's last row, when at least one row is above it, it holds a number, its
//!     text cells are all total labels (at least one), and each number equals the sum of its
//!     column's numbers above it to one part in a billion.

use super::layout::{Grid, TableBlock, is_blank};
use super::{MAX_COLS, SheetLayout};
use crate::parse::Raw;

/// The rows of a table that hold something, from its first data row to its last row.
fn data_rows(grid: &Grid, t: &TableBlock) -> usize {
    grid.rows_in(t.data_start_row, t.range.er, t.range.sc, t.range.ec)
        .len()
}

/// At least two columns and two rows of data.
pub fn is_data_table(grid: &Grid, t: &TableBlock) -> bool {
    t.range.ec > t.range.sc && data_rows(grid, t) >= 2
}

/// The data table with the most rows of data, the first of them on a tie, else the first table: a
/// report's title and sign-off blocks hold fewer rows than its table.
pub fn default_table_index(l: &SheetLayout) -> usize {
    let (mut best, mut most) = (0, 1);
    for (i, t) in l.tables.iter().enumerate() {
        if t.range.ec <= t.range.sc {
            continue;
        }
        let rows = data_rows(&l.grid, t);
        if rows > most {
            best = i;
            most = rows;
        }
    }
    best
}

/// The columns of the table read: its first and last sheet column and its flattened header.
pub struct TableColumns {
    pub first_col: i64,
    pub last_col: i64,
    pub header: Vec<String>,
}

fn has_columns(t: &TableBlock, cols: &TableColumns) -> bool {
    t.range.sc as i64 == cols.first_col
        && t.range.ec as i64 == cols.last_col
        && t.flattened_header == cols.header
}

/// The index of a sheet's first data table with the given columns.
pub fn alike_table_index(l: &SheetLayout, cols: &TableColumns) -> Option<usize> {
    l.tables
        .iter()
        .position(|t| has_columns(t, cols) && is_data_table(&l.grid, t))
}

/// The sheets read with the chosen one, in workbook order, as positions in `layouts`: the chosen
/// sheet with its table (None), and each other visible sheet with its first data table of the same
/// columns.
pub fn alike_sheets(
    layouts: &[SheetLayout],
    chosen: usize,
    cols: &TableColumns,
) -> Vec<(usize, Option<usize>)> {
    let mut out = Vec::new();
    for (i, l) in layouts.iter().enumerate() {
        if i == chosen {
            out.push((i, None));
            continue;
        }
        if l.sheet().state != "visible" {
            continue;
        }
        if let Some(t) = alike_table_index(l, cols) {
            out.push((i, Some(t)));
        }
    }
    out
}

/// The visible sheets other than those read that hold the same columns without two rows of data.
pub fn empty_alike(layouts: &[SheetLayout], read: &[String], cols: &TableColumns) -> Vec<String> {
    layouts
        .iter()
        .filter(|l| l.sheet().state == "visible" && !read.contains(&l.sheet().name))
        .filter(|l| l.tables.iter().any(|t| has_columns(t, cols)))
        .map(|l| l.sheet().name.clone())
        .collect()
}

pub fn is_date_value(v: &Raw) -> bool {
    matches!(v, Raw::Date(_) | Raw::DateTime(_))
}

/// The cell that holds each sheet's date: the first, in reading order on the first sheet, that
/// holds a date or date-time above the table on every sheet. Each part is a sheet's grid and the
/// 0-based row of its table's first header row.
pub fn report_date_cell(parts: &[(&Grid, i64)]) -> Option<(u32, u32)> {
    let &(first, start) = parts.first()?;
    if start <= 0 {
        return None;
    }
    for r in first.rows_in(0, (start - 1) as u32, 0, MAX_COLS - 1) {
        for (c, v) in first.row_values(r, 0, MAX_COLS - 1) {
            if !is_date_value(v) {
                continue;
            }
            if parts
                .iter()
                .all(|&(grid, top)| (r as i64) < top && is_date_value(grid.value(r, c)))
            {
                return Some((r, c));
            }
        }
    }
    None
}

const TOTAL_WORDS: [&str; 10] = [
    "total",
    "totals",
    "sum",
    "grand",
    "field",
    "daily",
    "overall",
    "all",
    "wells",
    "production",
];
const TOTAL_KEYS: [&str; 3] = ["total", "totals", "sum"];

/// 'Total', 'Totals:', 'Grand total' or 'Field total (all wells)': at most four words, one of them
/// total or sum. Letters are compared in ASCII lower case, words split at spaces, tabs, line breaks
/// and no-break spaces, so both engines read a label alike.
pub fn is_total_label(text: &str) -> bool {
    let plain: String = text
        .chars()
        .map(|ch| match ch {
            'A'..='Z' => ch.to_ascii_lowercase(),
            '(' | ')' | ':' | '.' => ' ',
            _ => ch,
        })
        .collect();
    let words: Vec<&str> = plain
        .split([' ', '\t', '\n', '\r', '\u{a0}'])
        .filter(|w| !w.is_empty())
        .collect();
    !words.is_empty()
        && words.len() <= 4
        && words.iter().all(|w| TOTAL_WORDS.contains(w))
        && words.iter().any(|w| TOTAL_KEYS.contains(w))
}

/// Each number of a totals row is the sum of its column above, to one part in a billion.
fn sum_matches(value: f64, sum: f64) -> bool {
    (value - sum).abs() <= 1e-9 * sum.abs().max(1.0)
}

/// Finds a table's totals row as its rows go by (totalsRowOf): the sums of each column up to the
/// row before the last, and the last row.
#[derive(Default)]
pub struct TotalsScan {
    above: Vec<f64>,
    sums: Vec<f64>,
    last: Option<(u64, Vec<Raw>)>,
    count: usize,
}

impl TotalsScan {
    pub fn push(&mut self, loc: u64, fields: Vec<Raw>) {
        let before = std::mem::take(&mut self.sums);
        self.sums = fields
            .iter()
            .enumerate()
            .map(|(j, v)| {
                before.get(j).copied().unwrap_or(0.0)
                    + match v {
                        Raw::Number(n) => *n,
                        _ => 0.0,
                    }
            })
            .collect();
        if self.last.is_some() {
            self.above = before;
            self.count += 1;
        }
        self.last = Some((loc, fields));
    }

    /// The 1-based sheet row of the totals row, or None when the last row is not one.
    pub fn row(&self) -> Option<u64> {
        let (loc, fields) = self.last.as_ref()?;
        if self.count == 0 {
            return None;
        }
        let (mut numbers, mut labels) = (0, 0);
        for (j, v) in fields.iter().enumerate() {
            if is_blank(v) {
                continue;
            }
            match v {
                Raw::Number(n) => {
                    if !sum_matches(*n, self.above.get(j).copied().unwrap_or(0.0)) {
                        return None;
                    }
                    numbers += 1;
                }
                Raw::Text(t) if is_total_label(t) => labels += 1,
                _ => return None,
            }
        }
        (numbers > 0 && labels > 0).then_some(*loc)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_total_labels_as_the_typescript_engine_does() {
        for t in [
            "Total",
            "TOTALS:",
            "Grand total",
            "Field total (all wells)",
            "Sum",
            "Daily\u{a0}total.",
            " total ",
        ] {
            assert!(is_total_label(t), "{t}");
        }
        for t in [
            "",
            "Totally",
            "Grand",
            "Total oil production all wells",
            "Total à",
            "Σ",
            "Total\u{2003}",
        ] {
            assert!(!is_total_label(t), "{t}");
        }
    }

    fn scan(rows: &[Vec<Raw>]) -> Option<u64> {
        let mut s = TotalsScan::default();
        for (i, r) in rows.iter().enumerate() {
            s.push(i as u64 + 5, r.clone());
        }
        s.row()
    }

    #[test]
    fn finds_a_last_row_that_sums_the_rows_above() {
        let n = Raw::Number;
        let t = |s: &str| Raw::Text(s.into());
        let body = vec![
            vec![t("A-1"), n(0.1), n(10.0)],
            vec![t("A-2"), n(0.2), Raw::Null],
        ];
        let with = |last: Vec<Raw>| {
            let mut rows = body.clone();
            rows.push(last);
            rows
        };
        assert_eq!(scan(&with(vec![t("Total"), n(0.3), n(10.0)])), Some(7));
        // The sum of 0.1 and 0.2 is not 0.3 exactly; it is to one part in a billion.
        assert_eq!(
            scan(&with(vec![t("Total"), n(0.300_000_000_1), Raw::Null])),
            Some(7)
        );
        assert_eq!(scan(&with(vec![t("Total"), n(0.31), n(10.0)])), None);
        assert_eq!(scan(&with(vec![t("A-3"), n(0.3), n(10.0)])), None);
        assert_eq!(scan(&with(vec![t("Total"), Raw::Null, Raw::Null])), None);
        assert_eq!(scan(&with(vec![Raw::Null, n(0.3), n(10.0)])), None);
        assert_eq!(scan(&with(vec![t("Total"), n(0.3), Raw::Bool(true)])), None);
        assert_eq!(scan(&[vec![t("Total"), n(1.0)]]), None);
        assert_eq!(scan(&[]), None);
    }
}
