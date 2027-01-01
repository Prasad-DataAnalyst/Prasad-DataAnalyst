//! The rows of the verifier package (export/methane-rows.ts; SAD decision D-40): for each dataset
//! the reconciliation read, every row of its working stage in the order it was read, with what the
//! reconciliation made of the row, then the row's own columns as the CSV profile writes them. A
//! file is written row by row from the working view and the reconciliation's row log
//! (reconcile.rs RowLog), so a dataset of any size takes little memory.

use crate::digest::{Cell, ColumnDigest, cell_at};
use crate::error::{EngineError, Result};
use crate::export::{
    Expected, OutColumn, cancelled, csv_record, neutralize_formula, read_back_csv, safe_base, text,
};
use crate::import::quote_ident;
use crate::methane_export::{note_text, skip_text};
use crate::parse::Kind;
use crate::stream::each_batch;
use crate::tx;
use duckdb::Connection;
use duckdb::arrow::array::AsArray;
use duckdb::arrow::datatypes::Int64Type;
use serde_json::Value;
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Lines, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

/// How a row was counted, as the rows files say it, in the order the README lists them
/// (COUNTED_AS_TEXT).
pub const COUNTED_AS: [(&str, &str); 9] = [
    ("inventory", "inventory rate"),
    ("operations", "operating hours"),
    ("running", "running"),
    ("stopped", "not running"),
    ("state-unknown", "state not known"),
    ("detection", "detection"),
    ("non-detect", "non-detect"),
    ("screening-detection", "screening detection"),
    ("screening-non-detect", "screening non-detect"),
];

fn counted_as_text(how: &str) -> &str {
    COUNTED_AS
        .iter()
        .find(|(k, _)| *k == how)
        .map_or(how, |(_, t)| t)
}

/// A dataset's rows as the reconciliation read them (MethaneRowsInput): its working view, quoted,
/// its columns and rows, and the log of what the reconciliation made of each row; None for a
/// dataset it could not use.
pub struct RowsInput {
    pub dataset_id: String,
    pub view: String,
    pub columns: Vec<OutColumn>,
    pub rows: u64,
    pub log: Option<PathBuf>,
}

/// A rows file written (MethaneRowsFile): its path in the package, where it was written, and what
/// it must read back as.
pub struct RowsFile {
    pub path: String,
    pub file: PathBuf,
    pub columns: Vec<OutColumn>,
    pub digests: Vec<String>,
    pub rows: u64,
}

impl RowsFile {
    /// Reads a copy of the file back as the CSV profile's files are read back, formulas
    /// neutralized.
    pub fn read_back(&self, at: &Path, file: &str, threads: usize) -> Result<Vec<Value>> {
        let expected = Expected {
            rows: self.rows,
            columns: &self.columns,
            digests: self.digests.clone(),
            report: None,
            workbook: None,
            statements: &[],
        };
        read_back_csv(
            at,
            &expected,
            file,
            threads,
            crate::export::CsvForms::Plain { neutralize: true },
        )
    }
}

/// The rows file of a dataset: `rows/<dataset ID>-<its name>.csv` (rowsPath).
pub fn rows_path(dataset_id: &str, name: &str) -> String {
    format!("rows/{dataset_id}-{}.csv", safe_base(name))
}

/// The columns before the row's own: what the reconciliation made of it (outcomeColumns).
fn outcome_columns(kind: &str) -> Vec<OutColumn> {
    let rate = if kind == "operations" {
        ("Hours read", Some("h"), "number")
    } else {
        ("Rate read", Some("kg/h"), "number")
    };
    [
        ("Row ID", None, "integer"),
        ("Outcome", None, "string"),
        ("For site", None, "string"),
        ("Counted as", None, "string"),
        ("On day", None, "date"),
        ("For source", None, "string"),
        rate,
        ("Uncertainty used", Some("%"), "number"),
        ("Why", None, "string"),
    ]
    .iter()
    .enumerate()
    .map(|(j, (name, unit, typ))| OutColumn {
        id: format!("outcome-{j}"),
        name: (*name).to_string(),
        unit: unit.map(String::from),
        typ: (*typ).to_string(),
        kind: match *typ {
            "integer" => Kind::Integer,
            "number" => Kind::Number,
            "date" => Kind::Date,
            _ => Kind::String,
        },
        role: String::new(),
    })
    .collect()
}

fn misaligned(name: &str) -> EngineError {
    EngineError::new(
        "INTERNAL",
        tx!(
            "The rows of {} are not those the reconciliation read.",
            name
        ),
        tx!("Report this problem; the export was not written."),
    )
}

fn text_cell(v: &Value) -> Cell {
    v.as_str().map_or(Cell::Null, |s| Cell::Text(s.to_string()))
}

fn number_cell(v: &Value) -> Cell {
    v.as_f64().map_or(Cell::Null, Cell::Num)
}

/// A row's outcome cells, in the order of the outcome columns (outcomeCells), from its line of the
/// row log; `problem` is why the dataset is not used, when it has no log.
fn outcome_cells(
    rid: u64,
    logged: Option<&Value>,
    problem: &Value,
    name: &str,
    out: &mut Vec<Cell>,
) -> Result<()> {
    out.push(Cell::Num(rid as f64));
    let Some(o) = logged else {
        out.push(Cell::Text("not used".into()));
        out.extend(std::iter::repeat_n(Cell::Null, 6));
        out.push(text_cell(problem));
        return Ok(());
    };
    if o[0].as_u64() != Some(rid) {
        return Err(misaligned(name));
    }
    if o[1] == "left-out" {
        out.push(Cell::Text("left out".into()));
        out.push(text_cell(&o[3]));
        out.extend(std::iter::repeat_n(Cell::Null, 5));
        out.push(Cell::Text(
            skip_text(o[2].as_str().unwrap_or_default()).into(),
        ));
        return Ok(());
    }
    let notes: Vec<&str> = o[8]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(note_text)
        .collect();
    out.extend([
        Cell::Text("counted".into()),
        text_cell(&o[3]),
        Cell::Text(counted_as_text(o[2].as_str().unwrap_or_default()).into()),
        o[4].as_i64().map_or(Cell::Null, Cell::Date),
        text_cell(&o[5]),
        number_cell(&o[6]),
        number_cell(&o[7]),
        if notes.is_empty() {
            Cell::Null
        } else {
            Cell::Text(notes.join("; "))
        },
    ]);
    Ok(())
}

/// The next line of a row log, parsed.
fn next_logged(lines: &mut Lines<BufReader<File>>, name: &str) -> Result<Option<Value>> {
    match lines.next() {
        None => Ok(None),
        Some(line) => serde_json::from_str(&line?)
            .map(Some)
            .map_err(|_| misaligned(name)),
    }
}

/// Writes one dataset's rows file at `path`, returning each column's digest over the values
/// written, as the read-back computes it.
fn write_rows(
    conn: &Connection,
    input: &RowsInput,
    outcome: &[OutColumn],
    d: &Value,
    path: &Path,
    cancel: &AtomicBool,
) -> Result<Vec<String>> {
    let name = text(&d["name"]);
    let columns: Vec<&OutColumn> = outcome.iter().chain(&input.columns).collect();
    // Text a spreadsheet would run as a formula is neutralized, as the CSV profile does.
    let formulas: Vec<bool> = columns.iter().map(|c| c.kind == Kind::String).collect();
    let mut digests: Vec<ColumnDigest> = columns.iter().map(|_| ColumnDigest::default()).collect();
    let mut out = BufWriter::with_capacity(1 << 20, File::create(path)?);
    let mut buf = Vec::with_capacity(1 << 16);
    let header: Vec<String> = columns.iter().map(|c| c.header()).collect();
    csv_record(&header, true, &mut buf);
    let mut log = match &input.log {
        Some(p) => Some(BufReader::new(File::open(p)?).lines()),
        None => None,
    };
    let select: String = input
        .columns
        .iter()
        .map(|c| format!(", {}", quote_ident(&c.id)))
        .collect();
    let sql = format!("SELECT __rid{select} FROM {} ORDER BY __rid", input.view);
    let mut cells: Vec<Cell> = Vec::with_capacity(columns.len());
    let mut fields: Vec<String> = vec![String::new(); columns.len()];
    each_batch(conn, &sql, |batch| {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        let rids = batch.column(0).as_primitive::<Int64Type>();
        for i in 0..batch.num_rows() {
            let rid = rids.value(i) as u64;
            let logged = match log.as_mut() {
                Some(lines) => Some(next_logged(lines, &name)?.ok_or_else(|| misaligned(&name))?),
                None => None,
            };
            cells.clear();
            outcome_cells(rid, logged.as_ref(), &d["problem"], &name, &mut cells)?;
            for (j, c) in input.columns.iter().enumerate() {
                cells.push(cell_at(batch.column(j + 1), i, c.kind));
            }
            for (j, cell) in cells.drain(..).enumerate() {
                let t = cell.text();
                fields[j] = if formulas[j] {
                    neutralize_formula(t)
                } else {
                    t
                };
                digests[j].push(&cell.exportable());
            }
            csv_record(&fields, false, &mut buf);
        }
        out.write_all(&buf)?;
        buf.clear();
        Ok(())
    })?;
    // Every row the reconciliation read is in the file, and no other.
    if let Some(lines) = log.as_mut()
        && next_logged(lines, &name)?.is_some()
    {
        return Err(misaligned(&name));
    }
    out.write_all(&buf)?;
    out.flush()?;
    Ok(digests.into_iter().map(ColumnDigest::finish).collect())
}

/// Writes the rows file of each of the reconciliation's datasets, in its order, in `dir`
/// (methaneRowsFiles).
pub fn write_rows_files(
    conn: &Connection,
    datasets: &[Value],
    inputs: &[RowsInput],
    dir: &Path,
    cancel: &AtomicBool,
) -> Result<Vec<RowsFile>> {
    datasets
        .iter()
        .enumerate()
        .map(|(k, d)| {
            let id = text(&d["datasetId"]);
            let name = text(&d["name"]);
            let input = inputs
                .iter()
                .find(|i| i.dataset_id == id)
                .ok_or_else(|| misaligned(&name))?;
            let outcome = outcome_columns(d["kind"].as_str().unwrap_or_default());
            let file = dir.join(format!("rows-{k}.csv"));
            let digests = write_rows(conn, input, &outcome, d, &file, cancel)?;
            let mut columns = outcome;
            columns.extend(input.columns.iter().cloned());
            Ok(RowsFile {
                path: rows_path(&id, &name),
                file,
                columns,
                digests,
                rows: input.rows,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_rows_outcome_reads_as_the_typescript_engine_writes_it() {
        let mut cells = Vec::new();
        let problem = json!("Measurements need a rate and a time column to be reconciled.");
        outcome_cells(3, None, &problem, "walk", &mut cells).unwrap();
        assert_eq!(cells.len(), 9);
        assert_eq!(cells[1], Cell::Text("not used".into()));
        assert_eq!(cells[8], Cell::Text(text(&problem)));
        cells.clear();
        let left = json!([4, "left-out", "no-site", null]);
        outcome_cells(4, Some(&left), &Value::Null, "walk", &mut cells).unwrap();
        assert_eq!(cells[2], Cell::Null);
        assert_eq!(cells[8], Cell::Text(skip_text("no-site").into()));
        cells.clear();
        let counted = json!([
            5,
            "counted",
            "non-detect",
            "North",
            20_454,
            null,
            0.5,
            null,
            []
        ]);
        outcome_cells(5, Some(&counted), &Value::Null, "walk", &mut cells).unwrap();
        assert_eq!(
            cells,
            [
                Cell::Num(5.0),
                Cell::Text("counted".into()),
                Cell::Text("North".into()),
                Cell::Text("non-detect".into()),
                Cell::Date(20_454),
                Cell::Null,
                Cell::Num(0.5),
                Cell::Null,
                Cell::Null,
            ]
        );
        // A log out of step with the rows is a defect, never a file.
        assert!(outcome_cells(6, Some(&counted), &Value::Null, "walk", &mut cells).is_err());
        assert_eq!(
            rows_path("d1", "North: survey"),
            "rows/d1-North_ survey.csv"
        );
        assert_eq!(outcome_columns("operations")[6].header(), "Hours read [h]");
        assert_eq!(
            outcome_columns("measurements")[6].header(),
            "Rate read [kg/h]"
        );
    }
}
