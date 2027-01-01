//! Validated export packages (SAD section 10), as the TypeScript export module builds them: write
//! the data files the profile plans, read each back through a separate reader and compare it with
//! the output view by row count, header, types and per-column digests, assemble the package with
//! its README, manifest, audit log, issues and checksums, re-open the package and verify everything
//! again, and only then offer it. A package that fails any check is deleted, never offered.
//!
//! The native engine writes every profile: Excel, a daily or monthly report (report_workbook.rs),
//! the emissions statements of LNG cargoes (statement_export.rs), CSV, Power BI and Tableau
//! (bi.rs), Parquet, GeoJSON, Shapefile (shapefile.rs), KML (kml.rs), FlatGeobuf (flatgeobuf.rs),
//! GeoPackage (geopackage.rs) and the PDF report (report.rs, pdf.rs); the profile list is the same
//! JSON file as the TypeScript engine's.

use crate::canonical::{Halves, canonical_json, json_string, sha256_hex, stringify};
use crate::csv::{TableLayout, TableReader};
use crate::digest::{Cell, ColumnDigest, cell_at, read_back_cell};
use crate::encoding::TextDecoder;
use crate::error::{EngineError, Result, Text};
use crate::import::{quote_ident, quote_text};
use crate::json::J;
use crate::parse::Kind;
use crate::production_report::ReportData;
use crate::report_workbook::{self, Built};
use crate::statement::StatementData;
use crate::statement_export::{self, Statement};
use crate::stream::each_batch;
use crate::tx;
use crate::units::{REGISTRY_JSON, is_js_space};
use crate::xlsx::writer::{
    Book, Column as SheetColumn, EXCEL_MAX_CELL_CHARS, EXCEL_MAX_DATA_ROWS, Formats, Layout,
    SheetWriter, write_book,
};
use crate::zip::{Entry, ZipWriter, read_entries, read_entry};
use duckdb::Connection;
use duckdb::arrow::array::{AsArray, RecordBatch};
use duckdb::arrow::datatypes::Int64Type;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

pub const PROFILES_JSON: &str = include_str!("../../../src/export/profiles.json");
/// The profiles this engine writes: every one.
pub const NATIVE_PROFILES: [&str; 12] = [
    "excel",
    "production-report",
    "emissions-statement",
    "csv",
    "bi",
    "parquet",
    "geojson",
    "shapefile",
    "kml",
    "flatgeobuf",
    "geopackage",
    "pdf",
];
/// A package up to this size is handed back as bytes when the request names no file.
pub const RETURN_BYTES_MAX: u64 = 256 << 20;
const READ_BYTES: usize = 4 << 20;

pub fn profiles() -> Vec<Value> {
    serde_json::from_str::<Value>(PROFILES_JSON)
        .ok()
        .and_then(|v| v["profiles"].as_array().cloned())
        .unwrap_or_default()
}

/// Whether a profile of this ID exists.
pub fn profile_exists(id: &str) -> bool {
    profiles().iter().any(|p| p["id"] == id)
}

/// Where a dataset's places are: its geometry column, when it has one, and its coordinate system.
#[derive(Clone, Default)]
pub struct Spatial {
    pub geometry_column: Option<String>,
    pub crs: Option<String>,
}

const WGS84: [&str; 2] = ["OGC:CRS84", "EPSG:4326"];

/// Where the features of a GeoJSON export take their geometries from (geometrySource).
#[derive(Clone, Copy, PartialEq, Debug)]
enum GeoSource {
    /// The geometry column, at this place among the columns.
    Column(usize),
    /// A point from the latitude and longitude columns.
    LatLon,
}

fn geometry_source(columns: &[OutColumn], spatial: &Spatial) -> Option<GeoSource> {
    if let Some(j) = spatial
        .geometry_column
        .as_deref()
        .and_then(|g| columns.iter().position(|c| c.id == g))
    {
        return Some(GeoSource::Column(j));
    }
    let has = |role: &str| columns.iter().any(|c| c.role == role);
    (has("latitude") && has("longitude")).then_some(GeoSource::LatLon)
}

/// The output that a profile would write, as its plan looks at it.
pub struct Output<'a> {
    pub view: &'a str,
    pub columns: &'a [OutColumn],
    pub rows: u64,
    pub spatial: &'a Spatial,
    /// The dataset's steps, one of which an emissions statement follows.
    pub steps: &'a [Value],
}

/// Why the profile cannot write this dataset, with what to do instead; None when it can.
pub fn refusal(output: &Output, profile: &str) -> Option<(Text, Text)> {
    let &Output {
        columns, spatial, ..
    } = output;
    if profile == "kml" {
        return crate::kml::refusal(columns, spatial);
    }
    if profile == "bi" {
        return crate::bi::refusal(columns);
    }
    if profile == "production-report" {
        return report_refusal(columns);
    }
    if profile == "emissions-statement" {
        return statement_export::refusal(output.steps);
    }
    if profile != "geojson" {
        return None;
    }
    if geometry_source(columns, spatial).is_none() {
        return Some((
            tx!("The dataset has no geometry column and no latitude and longitude columns."),
            tx!(
                "Set the latitude and longitude roles on the coordinate columns, or export as CSV or Excel."
            ),
        ));
    }
    let reason = match spatial.crs.as_deref() {
        Some(code) if WGS84.contains(&code) => return None,
        Some(code) => tx!(
            "GeoJSON requires WGS84 coordinates (TW-EXP-003); this dataset is in {}.",
            code
        ),
        None => tx!(
            "GeoJSON requires WGS84 coordinates (TW-EXP-003); this dataset is in an undeclared coordinate system."
        ),
    };
    Some((
        reason,
        tx!(
            "Transform the coordinates to EPSG:4326 first (Data › Transform coordinates), or export as CSV or Excel."
        ),
    ))
}

/// A daily or monthly report needs a date for each row and a number to report; its settings say the
/// rest (reportPlan, SAD decision D-52).
fn report_refusal(columns: &[OutColumn]) -> Option<(Text, Text)> {
    let has = |a: &str, b: &str| columns.iter().any(|c| c.typ == a || c.typ == b);
    if !has("date", "datetime") {
        return Some((
            tx!(
                "A daily or monthly report needs a date column, which says the day each row is of."
            ),
            tx!("Set the type of the column that holds the days to date."),
        ));
    }
    if !has("number", "integer") {
        return Some((
            tx!("A daily or monthly report needs a number column to report."),
            tx!("Set the type of the columns that hold the values to number."),
        ));
    }
    None
}

/// Why the profile cannot write this dataset, from its plan, which may read the data.
pub fn plan_refusal(
    conn: &Connection,
    output: &Output,
    profile: &str,
) -> Result<Option<(Text, Text)>> {
    Ok(plan_export(conn, output, profile)?.refusal)
}

/// The profile statuses of one dataset (profileStatuses): whether each profile can write it, and
/// the substitutions the Excel profile needs.
pub fn profile_statuses_for(conn: &Connection, output: &Output) -> Result<Vec<Value>> {
    profiles()
        .into_iter()
        .map(|p| {
            let id = p["id"].as_str().unwrap_or("").to_string();
            let plan = plan_export(conn, output, &id)?;
            let mut status = json!({ "profile": p, "available": plan.refusal.is_none() });
            if let Some((reason, fix)) = &plan.refusal {
                reason.put(&mut status, "reason");
                fix.put(&mut status, "fix");
            }
            status["substitutions"] = json!(plan.substitutions);
            Ok(status)
        })
        .collect()
}

// ---------------------------------------------------------------------------------------------
// The plan (plan.ts)

/// What a data file of a package is.
#[derive(Clone, Copy, PartialEq, Debug)]
enum DataKind {
    Csv,
    Bi,
    Parquet,
    Xlsx,
    Report,
    Statements,
    GeoJson,
    Shapefile,
    Kml,
    FlatGeobuf,
    GeoPackage,
    Pdf,
}

/// A data file a profile writes: its path in the package and the columns of the view it holds.
struct DataFile {
    path: String,
    kind: DataKind,
    columns: Vec<usize>,
}

/// What an export writes: its data files and the format-limit substitutions (TW-EXP-002) it
/// needs, or why it cannot be written.
struct Plan {
    substitutions: Vec<Value>,
    files: Vec<DataFile>,
    refusal: Option<(Text, Text)>,
}

/// Text columns holding a value longer than an Excel cell holds, counted in UTF-16 units as
/// JavaScript counts them. A value that long has more UTF-8 bytes than that, which DuckDB counts.
fn long_text_columns(conn: &Connection, view: &str, columns: &[OutColumn]) -> Result<Vec<usize>> {
    let mut out = Vec::new();
    for (j, c) in columns.iter().enumerate() {
        // A geometry is written as its JSON text, which may be as long.
        if c.kind != Kind::String && c.kind != Kind::Geometry {
            continue;
        }
        let col = quote_ident(&c.id);
        let sql = format!("SELECT {col} FROM {view} WHERE strlen({col}) > {EXCEL_MAX_CELL_CHARS}");
        let mut long = false;
        each_batch(conn, &sql, |batch| {
            let a = batch.column(0);
            long = long
                || (0..batch.num_rows()).any(|i| {
                    matches!(cell_at(a, i, c.kind), Cell::Text(t) | Cell::Geometry(t) if t.encode_utf16().count() > EXCEL_MAX_CELL_CHARS)
                });
            Ok(())
        })?;
        if long {
            out.push(j);
        }
    }
    Ok(out)
}

/// The data files a profile writes and the substitutions it needs (planExport).
fn plan_export(conn: &Connection, output: &Output, profile: &str) -> Result<Plan> {
    plan_export_within(conn, output, profile, crate::shapefile::SHAPEFILE_MAX_BYTES)
}

/// planExport with the Shapefile's size limit as a parameter, which only tests lower.
fn plan_export_within(
    conn: &Connection,
    output: &Output,
    profile: &str,
    shapefile_max_bytes: u64,
) -> Result<Plan> {
    let &Output {
        view,
        columns,
        rows,
        spatial,
        ..
    } = output;
    let all: Vec<usize> = (0..columns.len()).collect();
    let one = |path: &str, kind, columns: &[usize]| Plan {
        substitutions: Vec::new(),
        files: vec![DataFile {
            path: path.into(),
            kind,
            columns: columns.to_vec(),
        }],
        refusal: None,
    };
    if let Some(why) = refusal(output, profile) {
        return Ok(Plan {
            substitutions: Vec::new(),
            files: Vec::new(),
            refusal: Some(why),
        });
    }
    if profile == "kml" {
        let p = crate::kml::plan(conn, view, columns, spatial)?;
        let mut files = vec![DataFile {
            path: "data.kml".into(),
            kind: DataKind::Kml,
            columns: p.attributes,
        }];
        if !p.unfit.is_empty() {
            files.push(DataFile {
                path: "data-long-text.csv".into(),
                kind: DataKind::Csv,
                columns: p.unfit,
            });
        }
        return Ok(Plan {
            substitutions: p.substitutions,
            files,
            refusal: None,
        });
    }
    if profile == "flatgeobuf" {
        let p = crate::flatgeobuf::plan(conn, view, columns, spatial)?;
        let files = if p.refusal.is_none() {
            vec![DataFile {
                path: "data.fgb".into(),
                kind: DataKind::FlatGeobuf,
                columns: p.attributes,
            }]
        } else {
            Vec::new()
        };
        return Ok(Plan {
            substitutions: p.substitutions,
            files,
            refusal: p.refusal,
        });
    }
    if profile == "geopackage" {
        let p = crate::geopackage::plan(conn, view, columns, spatial)?;
        let files = if p.refusal.is_none() {
            vec![DataFile {
                path: "data.gpkg".into(),
                kind: DataKind::GeoPackage,
                columns: p.attributes,
            }]
        } else {
            Vec::new()
        };
        return Ok(Plan {
            substitutions: p.substitutions,
            files,
            refusal: p.refusal,
        });
    }
    if profile == "shapefile" {
        let p = crate::shapefile::plan(conn, view, columns, rows, spatial, shapefile_max_bytes)?;
        let mut files = Vec::new();
        if let Some(attributes) = p.flatgeobuf {
            files.push(DataFile {
                path: "data.fgb".into(),
                kind: DataKind::FlatGeobuf,
                columns: attributes,
            });
        } else if p.refusal.is_none() {
            files.push(DataFile {
                path: "data.shp".into(),
                kind: DataKind::Shapefile,
                columns: p.dbf_columns,
            });
            if !p.unfit.is_empty() {
                files.push(DataFile {
                    path: "data-long-text.csv".into(),
                    kind: DataKind::Csv,
                    columns: p.unfit,
                });
            }
        }
        return Ok(Plan {
            substitutions: p.substitutions,
            files,
            refusal: p.refusal,
        });
    }
    match profile {
        "csv" => return Ok(one("data.csv", DataKind::Csv, &all)),
        // No format limit applies; refusal() has checked the headers.
        "bi" => return Ok(one("data.csv", DataKind::Bi, &all)),
        "parquet" => return Ok(one("data.parquet", DataKind::Parquet, &all)),
        "geojson" => return Ok(one("data.geojson", DataKind::GeoJson, &all)),
        // The report describes the data and holds none of it, so no format limit applies.
        "pdf" => return Ok(one("report.pdf", DataKind::Pdf, &[])),
        // The figures of these are worked out before they are written, and their files are named
        // after the day, the month or the cargoes that they are of.
        "production-report" => return Ok(one("report.xlsx", DataKind::Report, &[])),
        "emissions-statement" => return Ok(one("statement.pdf", DataKind::Statements, &[])),
        _ => {}
    }
    if rows > EXCEL_MAX_DATA_ROWS {
        return Ok(Plan {
            refusal: None,
            substitutions: vec![json!({
                "ruleId": "TW-EXP-002",
                "what": format!("{rows} data rows"),
                "why": format!("An Excel sheet holds at most {EXCEL_MAX_DATA_ROWS} data rows below its header."),
                "instead": "The data is delivered as data.csv in the package; the workbook keeps the Report and Log sheets and a notice.",
            })],
            files: vec![
                DataFile {
                    path: "data.csv".into(),
                    kind: DataKind::Csv,
                    columns: all,
                },
                DataFile {
                    path: "data.xlsx".into(),
                    kind: DataKind::Xlsx,
                    columns: Vec::new(),
                },
            ],
        });
    }
    let long = long_text_columns(conn, view, columns)?;
    if long.is_empty() {
        return Ok(one("data.xlsx", DataKind::Xlsx, &all));
    }
    let names: Vec<&str> = long.iter().map(|&j| columns[j].name.as_str()).collect();
    Ok(Plan {
        refusal: None,
        substitutions: vec![json!({
            "ruleId": "TW-EXP-002",
            "what": format!("the column{} {}", if long.len() > 1 { "s" } else { "" }, names.join(", ")),
            "why": format!("Some values are longer than the {EXCEL_MAX_CELL_CHARS} characters an Excel cell can hold."),
            "instead": "These columns are delivered in data-long-text.csv in the package, row for row with the Data sheet.",
        })],
        files: vec![
            DataFile {
                path: "data.xlsx".into(),
                kind: DataKind::Xlsx,
                columns: all.into_iter().filter(|j| !long.contains(j)).collect(),
            },
            DataFile {
                path: "data-long-text.csv".into(),
                kind: DataKind::Csv,
                columns: long,
            },
        ],
    })
}

/// A column of the output view.
#[derive(Clone)]
pub struct OutColumn {
    pub id: String,
    pub name: String,
    pub unit: Option<String>,
    pub typ: String,
    pub kind: Kind,
    pub role: String,
}

/// A name with its unit as a header has them (withUnit): 'Pressure [kPa]', or just the name without
/// one.
pub(crate) fn with_unit(name: &str, unit: Option<&str>) -> String {
    match unit {
        Some(u) => format!("{name} [{u}]"),
        None => name.to_string(),
    }
}

impl OutColumn {
    /// 'Pressure [kPa]', or just the name when the column has no unit (headerFor).
    pub fn header(&self) -> String {
        with_unit(&self.name, self.unit.as_deref())
    }
}

/// Everything an export needs, taken from the engine before the job starts.
pub struct ExportInput {
    pub export_id: String,
    /// The project's conventions; the manifest and README state them when at least one is set.
    pub conventions: Value,
    /// The dataset's latest sign-off (FR-AUD-04), or null; the manifest and README state it.
    pub sign_off: Value,
    pub base_name: String,
    pub profile: String,
    pub at: String,
    pub app_version: String,
    pub owner: String,
    pub project: Value,
    pub dataset_id: String,
    pub dataset_name: String,
    pub view: String,
    /// Rows in the output view: the dataset's rows less the excluded ones.
    pub row_count: u64,
    pub excluded_rows: u64,
    /// The steps the output view went through, and each described as it was applied.
    pub steps: Vec<Value>,
    pub step_descriptions: Vec<String>,
    pub columns: Vec<OutColumn>,
    pub sources: Vec<Value>,
    pub rule_packs: Vec<Value>,
    pub assumptions: Vec<Value>,
    pub issues: Vec<Value>,
    pub audit: Vec<Value>,
    pub audit_head: Value,
    pub workdir: PathBuf,
    pub target: Option<PathBuf>,
    pub threads: usize,
    /// Whether reading the view in row order needs ORDER BY: a view that joins cell edits can
    /// return rows out of order.
    pub ordered: bool,
    /// CSV data files: an apostrophe in front of text a spreadsheet would run as a formula.
    pub neutralize: bool,
    /// The dataset's geometry column and coordinate system, for a GeoJSON file.
    pub spatial: Spatial,
    /// The daily or monthly report, worked out, for that profile (SAD decision D-52).
    pub production_report: Option<ReportData>,
    /// The emissions statements, worked out, for that profile (SAD decision D-57).
    pub statements: Option<StatementData>,
}

pub struct ExportOutcome {
    pub result: Value,
    /// The package's bytes, when they are handed back rather than left in a file.
    pub bytes: Option<Vec<u8>>,
    pub record: Option<Value>,
}

pub(crate) fn check(id: &str, ok: bool, detail: String, file: Option<&str>) -> Value {
    let mut m = Map::new();
    m.insert("id".into(), json!(id));
    m.insert("ok".into(), json!(ok));
    m.insert("detail".into(), json!(detail));
    if let Some(f) = file {
        m.insert("file".into(), json!(f));
    }
    Value::Object(m)
}

pub(crate) fn cancelled() -> EngineError {
    EngineError::new(
        "CANCELLED",
        tx!("The export was cancelled."),
        tx!("Start the export again when you are ready."),
    )
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn file_sha256(path: &Path) -> Result<(String, u64)> {
    let mut f = File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; READ_BYTES];
    let mut size = 0u64;
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
        size += n as u64;
    }
    Ok((hex(&h.finalize()), size))
}

// ---------------------------------------------------------------------------------------------
// Digests of the output view

/// The column's digest over exported values and over the view's own values (they differ only
/// where a text cell is empty, which an exported text file cannot tell from no value).
struct ColumnDigests {
    exported: String,
    view: String,
}

/// Runs `per_column` for each column on up to `threads` threads, each with its own connection.
fn per_column<T: Send>(
    conn: &Connection,
    columns: &[OutColumn],
    threads: usize,
    per_column: impl Fn(&Connection, &OutColumn) -> Result<T> + Sync,
) -> Result<Vec<T>> {
    let workers = threads.clamp(1, columns.len().max(1));
    let conns: Vec<Connection> = (0..workers)
        .map(|_| conn.try_clone())
        .collect::<std::result::Result<_, _>>()?;
    // Columns are handed out one at a time, text first (the slowest to read), so no worker idles
    // while another still has a queue of columns.
    let mut order: Vec<usize> = (0..columns.len()).collect();
    order.sort_by_key(|&j| columns[j].kind != Kind::String);
    let next = AtomicUsize::new(0);
    let mut results: Vec<Option<Result<T>>> = (0..columns.len()).map(|_| None).collect();
    std::thread::scope(|s| {
        let handles: Vec<_> = conns
            .into_iter()
            .map(|c| {
                let (per_column, order, next) = (&per_column, &order, &next);
                s.spawn(move || {
                    let mut done = Vec::new();
                    while let Some(&j) = order.get(next.fetch_add(1, Ordering::Relaxed)) {
                        done.push((j, per_column(&c, &columns[j])));
                    }
                    done
                })
            })
            .collect();
        for h in handles {
            for (j, r) in h.join().unwrap_or_default() {
                results[j] = Some(r);
            }
        }
    });
    results
        .into_iter()
        .map(|r| r.unwrap_or_else(|| Err(EngineError::internal(tx!("A digest worker stopped.")))))
        .collect()
}

pub(crate) fn order_by(ordered: bool) -> &'static str {
    if ordered { " ORDER BY __rid" } else { "" }
}

/// Streams one column of the view in row order.
fn scan_column(
    conn: &Connection,
    view: &str,
    ordered: bool,
    c: &OutColumn,
    mut f: impl FnMut(Cell),
) -> Result<()> {
    let sql = format!(
        "SELECT __rid, {} FROM {view}{}",
        quote_ident(&c.id),
        order_by(ordered)
    );
    let mut last: i64 = -1;
    each_batch(conn, &sql, |batch| {
        let rids = batch.column(0).as_primitive::<Int64Type>();
        let values = batch.column(1);
        for i in 0..batch.num_rows() {
            // The working file is written in row order and read back in it; excluded rows leave
            // gaps, but a row out of order would mean the digest compares the wrong rows.
            if rids.value(i) <= last {
                return Err(EngineError::internal(tx!(
                    "The working table is out of row order after row {} of column {}.",
                    last,
                    c.id
                )));
            }
            last = rids.value(i);
            f(cell_at(values, i, c.kind));
        }
        Ok(())
    })
}

/**
 * The digest the TypeScript viewDigest gives a view without steps (SAD section 9.4):
 * the SHA-256 of the canonical JSON of its row count and each column's name, unit, type and value
 * digest. A project file records it, and opening the project compares it after replay: with the
 * numbers as they are written now, or as `halves` says builds before protocol 0.50 wrote them.
 */
pub fn dataset_digest(
    conn: &Connection,
    view: &str,
    ordered: bool,
    columns: &[OutColumn],
    rows: u64,
    threads: usize,
    halves: Halves,
) -> Result<String> {
    let digests = per_column(conn, columns, threads, |conn, c| {
        let mut d = ColumnDigest::with(halves);
        scan_column(conn, view, ordered, c, |cell| d.push(&cell))?;
        Ok(d.finish())
    })?;
    let summary = json!({
        "rowCount": rows,
        "columns": columns
            .iter()
            .zip(&digests)
            .map(|(c, sha)| json!({ "name": c.name, "unit": c.unit, "type": c.typ, "sha256": sha }))
            .collect::<Vec<_>>(),
    });
    Ok(sha256_hex(canonical_json(&summary).as_bytes()))
}

fn view_digests(conn: &Connection, input: &ExportInput) -> Result<Vec<ColumnDigests>> {
    per_column(conn, &input.columns, input.threads, |conn, c| {
        let mut exported = ColumnDigest::default();
        let mut view = (c.kind == Kind::String).then(ColumnDigest::default);
        scan_column(conn, &input.view, input.ordered, c, |cell| {
            if let Some(v) = view.as_mut() {
                v.push(&cell);
            }
            exported.push(&cell.exportable());
        })?;
        let exported = exported.finish();
        Ok(ColumnDigests {
            view: view.map_or_else(|| exported.clone(), ColumnDigest::finish),
            exported,
        })
    })
}

// ---------------------------------------------------------------------------------------------
// Writers

/// A CSV field as RFC 4180 writes it: quoted, quotes doubled, when it holds a comma, quote, CR or LF.
fn csv_field(field: &str, out: &mut Vec<u8>) {
    if field
        .bytes()
        .any(|b| matches!(b, b',' | b'"' | b'\r' | b'\n'))
    {
        out.push(b'"');
        out.extend_from_slice(field.replace('"', "\"\"").as_bytes());
        out.push(b'"');
    } else {
        out.extend_from_slice(field.as_bytes());
    }
}

/// One CSV record with CRLF, as the TypeScript writer writes it: a lone empty field is quoted so
/// the line is not blank, and a leading U+FEFF in the first record is quoted so it is not taken
/// for a byte-order mark.
pub(crate) fn csv_record(fields: &[String], first: bool, out: &mut Vec<u8>) {
    if fields.len() == 1 && fields[0].is_empty() {
        out.extend_from_slice(b"\"\"\r\n");
        return;
    }
    for (j, f) in fields.iter().enumerate() {
        if j > 0 {
            out.push(b',');
        }
        if first && j == 0 && f.starts_with('\u{feff}') {
            out.push(b'"');
            out.extend_from_slice(f.replace('"', "\"\"").as_bytes());
            out.push(b'"');
        } else {
            csv_field(f, out);
        }
    }
    out.extend_from_slice(b"\r\n");
}

pub fn csv_bytes(header: &[String], rows: &[Vec<String>]) -> Vec<u8> {
    let mut out = Vec::new();
    csv_record(header, true, &mut out);
    for r in rows {
        csv_record(r, false, &mut out);
    }
    out
}

/// Whether text would run as a formula in a spreadsheet, after any apostrophes already added.
fn formula_start(text: &str) -> bool {
    matches!(
        text.trim_start_matches('\'').chars().next(),
        Some('=' | '+' | '-' | '@' | '\t' | '\r')
    )
}

/// One more apostrophe in front of formula text (values.ts neutralizeFormula).
pub(crate) fn neutralize_formula(text: String) -> String {
    if formula_start(&text) {
        format!("'{text}")
    } else {
        text
    }
}

/// The inverse of neutralize_formula (values.ts restoreFormula).
fn restore_formula(text: &str) -> &str {
    match text.strip_prefix('\'') {
        Some(rest) if formula_start(rest) => rest,
        _ => text,
    }
}

/// The forms a CSV data file is written and read back in: the CSV profile's, with or without
/// formula neutralisation, or the Power BI and Tableau profile's (bi.rs), with its headers.
#[derive(Clone, Copy)]
pub(crate) enum CsvForms<'a> {
    Plain { neutralize: bool },
    Bi { headers: &'a [String] },
}

/// Formats a group of batches as CSV text, in row order.
fn format_rows(batches: &[RecordBatch], kinds: &[Kind], forms: CsvForms, out: &mut Vec<u8>) {
    let mut fields = vec![String::new(); kinds.len()];
    for b in batches {
        for i in 0..b.num_rows() {
            for (j, kind) in kinds.iter().enumerate() {
                let cell = cell_at(b.column(j), i, *kind);
                fields[j] = match forms {
                    CsvForms::Bi { .. } => crate::bi::text(cell, *kind),
                    CsvForms::Plain { neutralize } if neutralize && *kind == Kind::String => {
                        neutralize_formula(cell.text())
                    }
                    CsvForms::Plain { .. } => cell.text(),
                };
            }
            csv_record(&fields, false, out);
        }
    }
}

pub(crate) fn write_csv(
    conn: &Connection,
    input: &ExportInput,
    cols: &[usize],
    path: &Path,
    cancel: &AtomicBool,
    forms: CsvForms,
) -> Result<()> {
    let columns: Vec<&OutColumn> = cols.iter().map(|&j| &input.columns[j]).collect();
    let mut out = BufWriter::with_capacity(1 << 20, File::create(path)?);
    let header: Vec<String> = match forms {
        CsvForms::Bi { headers } => {
            out.write_all(b"\xef\xbb\xbf")?;
            headers.to_vec()
        }
        CsvForms::Plain { .. } => columns.iter().map(|c| c.header()).collect(),
    };
    let mut head = Vec::new();
    csv_record(&header, true, &mut head);
    out.write_all(&head)?;
    let kinds: Vec<Kind> = columns.iter().map(|c| c.kind).collect();
    let select: Vec<String> = columns.iter().map(|c| quote_ident(&c.id)).collect();
    let sql = format!(
        "SELECT {} FROM {}{}",
        select.join(", "),
        input.view,
        order_by(input.ordered)
    );
    let workers = input.threads.max(1);
    let mut group: Vec<RecordBatch> = Vec::new();
    let flush = |group: &mut Vec<RecordBatch>, out: &mut BufWriter<File>| -> Result<()> {
        // Batches are formatted on several threads, a share each, and written in order.
        let share = group.len().div_ceil(workers).max(1);
        let texts: Vec<Vec<u8>> = std::thread::scope(|s| {
            let handles: Vec<_> = group
                .chunks(share)
                .map(|part| {
                    let kinds = &kinds;
                    s.spawn(move || {
                        let mut buf = Vec::new();
                        format_rows(part, kinds, forms, &mut buf);
                        buf
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().unwrap_or_default())
                .collect()
        });
        for t in texts {
            out.write_all(&t)?;
        }
        group.clear();
        Ok(())
    };
    let mut rows = 0usize;
    each_batch(conn, &sql, |batch| {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        rows += batch.num_rows();
        group.push(batch);
        if rows >= 65_536 * workers {
            flush(&mut group, &mut out)?;
            rows = 0;
        }
        Ok(())
    })?;
    flush(&mut group, &mut out)?;
    out.flush()?;
    Ok(())
}

/// Writes the Parquet data file. Exports use Snappy, the codec every Parquet reader supports;
/// the working files use ZSTD, which only DuckDB reads.
fn write_parquet(conn: &Connection, input: &ExportInput, path: &Path) -> Result<()> {
    let select: Vec<String> = input
        .columns
        .iter()
        .map(|c| {
            let v = quote_ident(&c.id);
            let expr = match c.kind {
                // JSON text with the JSON annotation, as the TypeScript writer stores a geometry.
                Kind::Geometry => format!("CAST({v} AS JSON)"),
                Kind::String => format!("NULLIF({v}, '')"),
                Kind::Number | Kind::Boolean => v,
                Kind::Integer => format!("CAST({v} AS BIGINT)"),
                Kind::Date => format!("CAST(DATE '1970-01-01' + {v} AS DATE)"),
                Kind::DateTime => format!("CAST(make_timestamp({v} * 1000) AS TIMESTAMPTZ)"),
            };
            format!("{expr} AS {}", quote_ident(&c.header()))
        })
        .collect();
    // The engine links no time zone support, so a TIMESTAMPTZ is an instant in UTC.
    conn.execute_batch(&format!(
        "COPY (SELECT {} FROM {}{}) TO {} (FORMAT parquet, COMPRESSION snappy)",
        select.join(", "),
        input.view,
        order_by(input.ordered),
        quote_text(&path.to_string_lossy())
    ))?;
    Ok(())
}

/// The Report sheet: sources, rule packs, steps, assumptions, open issues, substitutions and the
/// digest of every column of the view (reportRows).
fn report_rows(
    input: &ExportInput,
    plan: &Plan,
    digests: &[ColumnDigests],
) -> Vec<(String, String)> {
    let open = open_issues(&input.issues);
    let mut rows: Vec<(String, String)> = vec![
        (
            "Project".into(),
            format!(
                "{} ({})",
                text(&input.project["name"]),
                text(&input.project["id"])
            ),
        ),
        (
            "Dataset".into(),
            format!(
                "{} ({}), {} rows",
                input.dataset_name, input.dataset_id, input.row_count
            ),
        ),
        (
            "Export".into(),
            format!(
                "{}, profile {}, created {} by {}",
                input.export_id, input.profile, input.at, input.owner
            ),
        ),
    ];
    for s in &input.sources {
        rows.push((
            "Source".into(),
            format!(
                "{}, {} bytes, SHA-256 {}",
                text(&s["name"]),
                text(&s["size"]),
                text(&s["fileId"])
            ),
        ));
    }
    for r in &input.rule_packs {
        rows.push((
            "Rule pack".into(),
            format!(
                "{} {}, SHA-256 {}",
                text(&r["id"]),
                text(&r["version"]),
                text(&r["sha256"])
            ),
        ));
    }
    rows.push((
        "Unit registry".into(),
        format!(
            "{}, SHA-256 {}",
            registry_version(),
            sha256_hex(REGISTRY_JSON.as_bytes())
        ),
    ));
    for (i, d) in input.step_descriptions.iter().enumerate() {
        rows.push((format!("Step {}", i + 1), d.clone()));
    }
    rows.push(("Excluded rows".into(), input.excluded_rows.to_string()));
    for a in &input.assumptions {
        rows.push((
            "Assumption".into(),
            format!(
                "{} {} = {} ({})",
                a["columnId"].as_str().unwrap_or("dataset"),
                text(&a["property"]),
                stringify(&a["value"]),
                text(&a["confidence"])
            ),
        ));
    }
    rows.push((
        "Open issues".into(),
        format!(
            "errors {}, warnings {}, notes {}",
            open["error"], open["warning"], open["note"]
        ),
    ));
    for s in &plan.substitutions {
        rows.push((
            text(&s["ruleId"]),
            format!(
                "{}. {} {}",
                text(&s["what"]),
                text(&s["why"]),
                text(&s["instead"])
            ),
        ));
    }
    for (c, d) in input.columns.iter().zip(digests) {
        rows.push((format!("Column digest {}", c.header()), d.exported.clone()));
    }
    rows
}

/// One audit entry as a row of the Log sheet (logSheet); JSON members are written in sorted order.
pub(crate) fn log_row(e: &Value) -> Vec<Cell> {
    let actor = &e["actor"];
    let who = if actor["kind"] == "user" {
        format!("{} ({})", text(&actor["name"]), text(&actor["role"]))
    } else {
        format!("system: {}", text(&actor["component"]))
    };
    let json_of = |k: &str| e.get(k).map_or(Cell::Null, |v| Cell::Text(stringify(v)));
    vec![
        Cell::Num(e["seq"].as_f64().unwrap_or(0.0)),
        crate::time::millis_from_iso(e["at"].as_str().unwrap_or(""))
            .map_or(Cell::Null, Cell::DateTime),
        Cell::Text(who),
        Cell::Text(text(&e["action"])),
        json_of("target"),
        json_of("old"),
        json_of("new"),
        e["reason"]
            .as_str()
            .map_or(Cell::Null, |r| Cell::Text(r.to_string())),
        e.get("method")
            .and_then(|m| m["formula"].as_str())
            .map_or(Cell::Null, |f| Cell::Text(f.to_string())),
        Cell::Text(text(&e["hash"])),
    ]
}

/// The columns of a sheet of items with their values, such as Report (keyValueSheet).
pub(crate) fn item_columns() -> Vec<SheetColumn> {
    let column = |header: &str, width: f64| SheetColumn {
        width: Some(width),
        ..SheetColumn::new(header, Kind::String)
    };
    vec![column("Item", 28.0), column("Value", 100.0)]
}

/// The columns of the Log sheet (logSheet), whose rows are log_row's.
pub(crate) fn log_columns() -> Vec<SheetColumn> {
    vec![
        SheetColumn::new("Seq", Kind::Integer),
        SheetColumn::new("Time (UTC)", Kind::DateTime),
        SheetColumn::new("Actor", Kind::String),
        SheetColumn::new("Action", Kind::String),
        SheetColumn::new("Target", Kind::String),
        SheetColumn::new("Old", Kind::String),
        SheetColumn::new("New", Kind::String),
        SheetColumn::new("Reason", Kind::String),
        SheetColumn::new("Method", Kind::String),
        SheetColumn::new("Hash", Kind::String),
    ]
}

/// Writes the workbook of the Excel profile: a Data sheet of the columns given (none when the
/// data goes to a CSV file instead), the Report sheet and the Log sheet.
fn write_xlsx(
    conn: &Connection,
    input: &ExportInput,
    plan: &Plan,
    cols: &[usize],
    digests: &[ColumnDigests],
    path: &Path,
    cancel: &AtomicBool,
) -> Result<()> {
    let parts = path.with_extension("parts");
    std::fs::create_dir_all(&parts)?;
    let mut sheets = Vec::new();
    // Every number shows its full value.
    let plain = Formats::default();
    if !cols.is_empty() {
        let columns: Vec<SheetColumn> = cols
            .iter()
            .map(|&j| SheetColumn::new(input.columns[j].header(), input.columns[j].kind))
            .collect();
        let body = parts.join("data.xml");
        let mut sheet = SheetWriter::create(&body, "Data", columns, Layout::TABLE, &plain)?;
        let kinds: Vec<Kind> = cols.iter().map(|&j| input.columns[j].kind).collect();
        let select: Vec<String> = cols
            .iter()
            .map(|&j| quote_ident(&input.columns[j].id))
            .collect();
        let sql = format!(
            "SELECT {} FROM {}{}",
            select.join(", "),
            input.view,
            order_by(input.ordered)
        );
        let mut row = vec![Cell::Null; cols.len()];
        each_batch(conn, &sql, |batch| {
            if cancel.load(Ordering::Relaxed) {
                return Err(cancelled());
            }
            for i in 0..batch.num_rows() {
                for (j, kind) in kinds.iter().enumerate() {
                    row[j] = cell_at(batch.column(j), i, *kind);
                }
                sheet.row(&row)?;
            }
            Ok(())
        })?;
        sheets.push(sheet.finish()?);
    }
    let unfiltered = Layout {
        auto_filter: false,
        ..Layout::TABLE
    };
    let body = parts.join("report.xml");
    let mut report = SheetWriter::create(&body, "Report", item_columns(), unfiltered, &plain)?;
    for (item, value) in report_rows(input, plan, digests) {
        report.row(&[Cell::Text(item), Cell::Text(value)])?;
    }
    sheets.push(report.finish()?);
    let body = parts.join("log.xml");
    let mut log = SheetWriter::create(&body, "Log", log_columns(), Layout::TABLE, &plain)?;
    for e in &input.audit {
        log.row(&log_row(e))?;
    }
    sheets.push(log.finish()?);
    let book = Book {
        created: &input.at,
        creator: &input.owner,
        title: Some(&input.dataset_name),
        formats: None,
    };
    write_book(path, &sheets, &book)?;
    std::fs::remove_dir_all(&parts)?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Read-back (a separate code path from the writers)

/// Expected shape: the output view's row count and each column's header, type and digest.
pub struct Expected<'a> {
    pub rows: u64,
    pub columns: &'a [OutColumn],
    pub digests: Vec<String>,
    /// The PDF report as laid out, for its read-back.
    pub report: Option<&'a crate::report::Report>,
    /// A daily or monthly report's sheets as they were written, for theirs.
    pub workbook: Option<&'a Built>,
    /// The emissions statements as laid out, each for its own.
    pub statements: &'a [Statement],
}

/// 'Pressure [kPa]' → ('Pressure', Some('kPa')): only a trailing ' [unit]' is read as the unit.
fn parse_header(h: &str) -> (String, Option<String>) {
    if let Some(open) = h.rfind(" [") {
        let unit = &h[open + 2..];
        if let Some(u) = unit.strip_suffix(']')
            && !u.is_empty()
            && !u.contains(['[', ']'])
        {
            return (h[..open].to_string(), Some(u.to_string()));
        }
    }
    (h.to_string(), None)
}

pub(crate) fn header_check(expected: &Expected, actual: &[String], file: &str) -> Value {
    let want: Vec<String> = expected.columns.iter().map(OutColumn::header).collect();
    let ok = actual.len() == want.len()
        && actual
            .iter()
            .zip(expected.columns)
            .zip(&want)
            .all(|((h, col), w)| {
                let (name, unit) = parse_header(h);
                h == w && name == col.name && unit == col.unit
            });
    if ok {
        check(
            "RB-HEADER",
            true,
            "One header row with the expected names, order and units.".into(),
            Some(file),
        )
    } else {
        check(
            "RB-HEADER",
            false,
            format!(
                "The header reads {} instead of {}.",
                json!(actual),
                json!(want)
            ),
            Some(file),
        )
    }
}

pub(crate) fn rows_check(actual: u64, expected: u64, file: &str) -> Value {
    if actual == expected {
        check(
            "RB-ROWS",
            true,
            format!("{actual} data rows, as in the output view."),
            Some(file),
        )
    } else {
        check(
            "RB-ROWS",
            false,
            format!("The file holds {actual} data rows; the output view has {expected}."),
            Some(file),
        )
    }
}

pub(crate) fn values_check(expected: &Expected, digests: &[Option<String>], file: &str) -> Value {
    let bad: Vec<String> = expected
        .columns
        .iter()
        .enumerate()
        .filter(|(j, _)| digests.get(*j).cloned().flatten().as_ref() != Some(&expected.digests[*j]))
        .map(|(_, c)| c.header())
        .collect();
    if bad.is_empty() {
        check(
            "RB-VALUES",
            true,
            format!(
                "All {} columns match the output view exactly.",
                expected.columns.len()
            ),
            Some(file),
        )
    } else {
        check(
            "RB-VALUES",
            false,
            format!(
                "These columns differ from the output view: {}.",
                bad.join(", ")
            ),
            Some(file),
        )
    }
}

fn all_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

/// ^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$
fn is_number_text(t: &str) -> bool {
    let t = t.strip_prefix('-').unwrap_or(t);
    let (mantissa, exp) = match t.find('e') {
        Some(i) => (&t[..i], Some(&t[i + 1..])),
        None => (t, None),
    };
    let (int, frac) = match mantissa.find('.') {
        Some(i) => (&mantissa[..i], Some(&mantissa[i + 1..])),
        None => (mantissa, None),
    };
    let int_ok = int == "0" || (all_digits(int) && !int.starts_with('0'));
    let frac_ok = frac.is_none_or(all_digits);
    let exp_ok = exp.is_none_or(|e| all_digits(e.strip_prefix(['+', '-']).unwrap_or(e)));
    int_ok && frac_ok && exp_ok
}

pub(crate) fn is_date_text(t: &str) -> bool {
    let b = t.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && [0..4, 5..7, 8..10]
            .iter()
            .all(|r| b[r.clone()].iter().all(u8::is_ascii_digit))
}

pub(crate) fn is_datetime_text(t: &str) -> bool {
    let b = t.as_bytes();
    b.len() == 24
        && is_date_text(&t[..10])
        && b[10] == b'T'
        && b[13] == b':'
        && b[16] == b':'
        && b[19] == b'.'
        && b[23] == b'Z'
        && [11..13, 14..16, 17..19, 20..23]
            .iter()
            .all(|r| b[r.clone()].iter().all(u8::is_ascii_digit))
}

/// Re-types text read back from a file with the manifest's column type (retypeText). Dates and
/// date-times keep their text, so the digest compares exactly what the file says.
pub(crate) fn retype_text(text: &str, kind: Kind) -> Option<Cell> {
    if text.is_empty() {
        return Some(Cell::Null);
    }
    match kind {
        Kind::String => Some(Cell::Text(text.to_string())),
        Kind::Number | Kind::Integer => is_number_text(text)
            .then(|| text.parse().ok().map(Cell::Num))
            .flatten(),
        Kind::Boolean => match text {
            "true" => Some(Cell::Bool(true)),
            "false" => Some(Cell::Bool(false)),
            _ => None,
        },
        Kind::Date => is_date_text(text).then(|| Cell::DateText(text.to_string())),
        Kind::DateTime => is_datetime_text(text).then(|| Cell::DateTimeText(text.to_string())),
        // JSON text of an object with a type member.
        Kind::Geometry => serde_json::from_str::<Value>(text)
            .ok()
            .filter(|g| g.get("type").is_some())
            .map(|_| Cell::Geometry(text.to_string())),
    }
}

/// Reads a CSV file back: RB-OPEN, RB-CSV-ENCODING, RB-HEADER, RB-ROWS and RB-VALUES (readCsv),
/// in the forms it was written in; the Power BI and Tableau profile's with a byte-order mark
/// (bi-readback.ts readData).
pub(crate) fn read_back_csv(
    path: &Path,
    expected: &Expected,
    file: &str,
    threads: usize,
    forms: CsvForms,
) -> Result<Vec<Value>> {
    let mut f = File::open(path)?;
    let mut head = [0u8; 3];
    let got = f.read(&mut head)?;
    let has_bom = got == 3 && head == [0xef, 0xbb, 0xbf];
    drop(f);
    let mut f = File::open(path)?;
    let mut decoder = TextDecoder::new("utf-8", if has_bom { 3 } else { 0 })?;
    let mut table = TableReader::new(&TableLayout {
        delimiter: b',',
        skip_lines: 0,
        header_rows: 1,
        batch_rows: 65_536,
        keep_blank: true,
    });
    let width = expected.columns.len();
    let mut digests: Vec<ColumnDigest> = (0..width).map(|_| ColumnDigest::default()).collect();
    let mut untyped = vec![false; width];
    let mut rows = 0u64;
    let mut buf = vec![0u8; READ_BYTES];
    let mut text = Vec::with_capacity(READ_BYTES);
    let mut carry: Vec<u8> = Vec::new();
    // Each batch's columns are re-typed and hashed on several threads, a share of columns each.
    let share = width.div_ceil(threads.max(1)).max(1);
    let consume = |table: &mut TableReader,
                   digests: &mut Vec<ColumnDigest>,
                   untyped: &mut Vec<bool>,
                   rows: &mut u64| {
        for b in table.take_batches() {
            *rows += b.rows() as u64;
            std::thread::scope(|s| {
                for ((cols, ds), bad) in expected
                    .columns
                    .chunks(share)
                    .zip(digests.chunks_mut(share))
                    .zip(untyped.chunks_mut(share))
                    .enumerate()
                    .map(|(k, ((c, d), u))| {
                        (
                            (
                                c.iter()
                                    .enumerate()
                                    .map(move |(j, col)| (k * share + j, col)),
                                d,
                            ),
                            u,
                        )
                    })
                {
                    let b = &b;
                    s.spawn(move || {
                        for ((j, col), (d, u)) in cols.zip(ds.iter_mut().zip(bad.iter_mut())) {
                            for i in 0..b.rows() {
                                let field = if j < b.width { b.cell(i, j) } else { None };
                                let text = field.map(String::from_utf8_lossy);
                                let mut text = text.as_deref().unwrap_or("");
                                let retyped = match forms {
                                    CsvForms::Bi { .. } => crate::bi::retype(text, col.kind),
                                    CsvForms::Plain { neutralize } => {
                                        if neutralize && col.kind == Kind::String {
                                            text = restore_formula(text);
                                        }
                                        retype_text(text, col.kind)
                                    }
                                };
                                match retyped {
                                    Some(c) => d.push(&c),
                                    None => *u = true,
                                }
                            }
                        }
                    });
                }
            });
        }
    };
    let opened = (|| -> Result<()> {
        loop {
            let n = f.read(&mut buf)?;
            if n == 0 {
                break;
            }
            // Strict UTF-8, as the TypeScript read-back decodes with fatal set; a sequence cut by
            // the end of a read is completed by the next one.
            carry.extend_from_slice(&buf[..n]);
            let valid = match std::str::from_utf8(&carry) {
                Ok(_) => carry.len(),
                Err(e) if e.error_len().is_none() => e.valid_up_to(),
                Err(e) => {
                    return Err(EngineError::new(
                        "PARSE_FAILED",
                        tx!("The file is not valid UTF-8: {}", e),
                        "",
                    ));
                }
            };
            text.clear();
            decoder.decode(&carry[..valid], &mut text);
            carry.drain(..valid);
            table.push(&text)?;
            consume(&mut table, &mut digests, &mut untyped, &mut rows);
        }
        if !carry.is_empty() {
            return Err(EngineError::new(
                "PARSE_FAILED",
                tx!("The file is not valid UTF-8: it ends inside a character."),
                "",
            ));
        }
        table.finish()?;
        consume(&mut table, &mut digests, &mut untyped, &mut rows);
        Ok(())
    })();
    if let Err(e) = opened {
        let detail = if e.message.starts_with("The file is not valid UTF-8") {
            e.message
        } else {
            format!("The file does not parse as CSV: {}", e.message)
        };
        return Ok(vec![check("RB-OPEN", false, detail, Some(file))]);
    }
    let mut checks = vec![check(
        "RB-OPEN",
        true,
        "The file parses as RFC 4180 CSV.".into(),
        Some(file),
    )];
    let ragged = table.mismatched;
    let bi = matches!(forms, CsvForms::Bi { .. });
    checks.push(if has_bom == bi && ragged == 0 {
        check(
            "RB-CSV-ENCODING",
            true,
            if bi {
                "UTF-8 with a byte-order mark; every row has the same number of fields."
            } else {
                "UTF-8 without a byte-order mark; every row has the same number of fields."
            }
            .into(),
            Some(file),
        )
    } else {
        let mut parts = Vec::new();
        if has_bom && !bi {
            parts.push("The file starts with a byte-order mark.".to_string());
        }
        if !has_bom && bi {
            parts.push("The file has no byte-order mark.".to_string());
        }
        if ragged > 0 {
            parts.push(format!("{ragged} rows have a different number of fields."));
        }
        check("RB-CSV-ENCODING", false, parts.join(" "), Some(file))
    });
    let header: Vec<String> = table.header().map(<[String]>::to_vec).unwrap_or_default();
    checks.push(match forms {
        CsvForms::Bi { headers } if header == headers => check(
            "RB-HEADER",
            true,
            "One header row with the expected names and units, as \"Name (unit)\".".into(),
            Some(file),
        ),
        CsvForms::Bi { headers } => check(
            "RB-HEADER",
            false,
            format!(
                "The header reads {} instead of {}.",
                json!(header),
                json!(headers)
            ),
            Some(file),
        ),
        CsvForms::Plain { .. } => header_check(expected, &header, file),
    });
    checks.push(rows_check(rows, expected.rows, file));
    let got: Vec<Option<String>> = digests
        .into_iter()
        .zip(untyped)
        .map(|(d, bad)| (!bad).then(|| d.finish()))
        .collect();
    checks.push(values_check(expected, &got, file));
    Ok(checks)
}

/// Annotations read-back accepts per logical type, as PARQUET_TYPES in formats-parquet.
fn parquet_accepts(kind: Kind) -> (&'static str, &'static [&'static str]) {
    match kind {
        Kind::String => ("BYTE_ARRAY", &["UTF8", "STRING"]),
        Kind::Geometry => ("BYTE_ARRAY", &["JSON"]),
        Kind::Number => ("DOUBLE", &[""]),
        Kind::Integer => ("INT64", &["", "INT_64"]),
        Kind::Boolean => ("BOOLEAN", &[""]),
        Kind::Date => ("INT32", &["DATE"]),
        Kind::DateTime => ("INT64", &["TIMESTAMP_MICROS", "TIMESTAMP(MICROS, UTC)"]),
    }
}

/// Reads a Parquet file back: RB-OPEN, RB-PARQUET-TYPES, RB-HEADER, RB-ROWS and RB-VALUES.
fn read_back_parquet(
    conn: &Connection,
    path: &Path,
    expected: &Expected,
    file: &str,
    threads: usize,
) -> Result<Vec<Value>> {
    let p = quote_text(&path.to_string_lossy());
    let schema: std::result::Result<Vec<(String, String, String)>, duckdb::Error> = (|| {
        let mut stmt = conn.prepare(&format!(
            "SELECT name, coalesce(type, ''), coalesce(converted_type, '') FROM parquet_schema({p}) WHERE num_children IS NULL OR num_children = 0"
        ))?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        rows.collect()
    })();
    let schema = match schema {
        Ok(s) => s,
        Err(e) => {
            return Ok(vec![check(
                "RB-OPEN",
                false,
                format!("The file does not open as Apache Parquet: {e}"),
                Some(file),
            )]);
        }
    };
    let mut checks = vec![check(
        "RB-OPEN",
        true,
        "The file opens as Apache Parquet.".into(),
        Some(file),
    )];
    let wrong: Vec<String> = expected
        .columns
        .iter()
        .zip(&schema)
        .filter(|(c, (_, physical, annotation))| {
            let (want, accepted) = parquet_accepts(c.kind);
            physical != want || !accepted.contains(&annotation.as_str())
        })
        .map(|(c, (_, physical, annotation))| {
            format!(
                "{} is {physical}{}",
                c.header(),
                if annotation.is_empty() {
                    String::new()
                } else {
                    format!(" {annotation}")
                }
            )
        })
        .collect();
    checks.push(if wrong.is_empty() {
        check(
            "RB-PARQUET-TYPES",
            true,
            "Every column has the Parquet type of its logical type.".into(),
            Some(file),
        )
    } else {
        check(
            "RB-PARQUET-TYPES",
            false,
            format!(
                "These columns have the wrong Parquet type: {}.",
                wrong.join("; ")
            ),
            Some(file),
        )
    });
    let names: Vec<String> = schema.iter().map(|(n, _, _)| n.clone()).collect();
    checks.push(header_check(expected, &names, file));
    let rows: i64 = conn.query_row(
        &format!("SELECT count(*) FROM read_parquet({p})"),
        [],
        |r| r.get(0),
    )?;
    checks.push(rows_check(rows as u64, expected.rows, file));
    let readable: Vec<OutColumn> = expected.columns.iter().take(names.len()).cloned().collect();
    let digests = per_column(conn, &readable, threads, |conn, c| {
        let j = readable.iter().position(|x| x.id == c.id).unwrap_or(0);
        let sql = format!("SELECT {} FROM read_parquet({p})", quote_ident(&names[j]));
        let mut d = ColumnDigest::default();
        let mut exact = true;
        each_batch(conn, &sql, |batch| {
            // Once a value no cell holds exactly turns up, the column cannot match.
            if !exact {
                return Ok(());
            }
            let a = batch.column(0);
            for i in 0..batch.num_rows() {
                match read_back_cell(a, i, c.kind) {
                    Some(cell) => d.push(&cell),
                    None => {
                        exact = false;
                        break;
                    }
                }
            }
            Ok(())
        })?;
        Ok(exact.then(|| d.finish()))
    })?;
    checks.push(values_check(expected, &digests, file));
    Ok(checks)
}

/// A workbook cell re-typed by the column's type (retypeXlsx); None when it does not fit.
fn retype_xlsx(v: &crate::parse::Raw, kind: Kind) -> Option<Cell> {
    use crate::parse::Raw;
    Some(match (kind, v) {
        (_, Raw::Null) => Cell::Null,
        (Kind::Number | Kind::Integer, Raw::Number(n)) => Cell::Num(*n),
        (Kind::Boolean, Raw::Bool(b)) => Cell::Bool(*b),
        (Kind::Date, Raw::Date(d)) => Cell::DateText(d.clone()),
        (Kind::Date, Raw::DateTime(t)) if t.ends_with("T00:00:00.000Z") => {
            Cell::DateText(t[..10].to_string())
        }
        (Kind::DateTime, Raw::DateTime(t)) => Cell::DateTimeText(t.clone()),
        (Kind::DateTime, Raw::Date(d)) => Cell::DateTimeText(format!("{d}T00:00:00.000Z")),
        (Kind::String, Raw::Text(t)) => Cell::Text(t.clone()),
        (Kind::Geometry, Raw::Text(t)) => return retype_text(t, Kind::Geometry),
        _ => return None,
    })
}

/// A header cell as JavaScript's String() writes it.
fn header_text(v: &crate::parse::Raw) -> String {
    use crate::parse::Raw;
    match v {
        Raw::Text(t) => t.clone(),
        Raw::Number(_) | Raw::Bool(_) | Raw::Null => v.text(),
        Raw::Date(_) | Raw::DateTime(_) | Raw::Error(_) => "[object Object]".into(),
    }
}

/// Opens a workbook the export wrote with the product reader and checks its sheets, the Data
/// sheet's header, rows, storage types and values, and its frozen header and filter (readXlsx).
fn read_back_xlsx(
    path: &Path,
    expected: &Expected,
    file: &str,
    expect_data: bool,
    expected_log_rows: u64,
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
    let names: Vec<String> = book.sheets.iter().map(|(n, _)| n.clone()).collect();
    let mut required: Vec<&str> = Vec::new();
    if expect_data {
        required.push("Data");
    }
    required.extend(["Report", "Log"]);
    let mut problems: Vec<String> = required
        .iter()
        .filter(|n| !names.iter().any(|m| m == *n))
        .map(|n| format!("the {n} sheet is missing"))
        .collect();
    let mut read = |name: &str, problems: &mut Vec<String>| match book.read_sheet(name) {
        Ok(s) => Some(s),
        Err(e) => {
            problems.push(format!("the {name} sheet cannot be read: {}", e.message));
            None
        }
    };
    if names.iter().any(|n| n == "Log")
        && let Some(log) = read("Log", &mut problems)
    {
        let entries = log.rows.iter().filter(|r| r.r > 0).count() as u64;
        if entries != expected_log_rows {
            problems.push(format!(
                "the Log sheet has {entries} entries instead of {expected_log_rows}"
            ));
        }
    }
    if expect_data
        && names.iter().any(|n| n == "Data")
        && let Some(sheet) = read("Data", &mut problems)
    {
        let width = expected.columns.len();
        if sheet.frozen != Some((1, 0)) {
            problems.push("the header is not frozen at A2".into());
        }
        let covered = sheet.auto_filter.is_some_and(|f| {
            f.sr == 0
                && f.sc == 0
                && f.ec as i64 == width as i64 - 1
                && f.er as u64 == expected.rows
        });
        if !covered {
            problems.push("the filter does not cover the header and every data row".into());
        }
        if !sheet.merges.is_empty() {
            problems.push(format!(
                "the Data sheet has {} merged ranges",
                sheet.merges.len()
            ));
        }
        let header: Vec<String> = sheet
            .rows
            .iter()
            .find(|r| r.r == 0)
            .map(|r| r.cells.iter().map(|c| header_text(&c.v)).collect())
            .unwrap_or_default();
        checks.push(header_check(expected, &header, file));
        // Rows without cells are left out by the reader and come back empty.
        let last = sheet.rows.iter().map(|r| r.r).max().unwrap_or(0) as usize;
        let mut dense: Vec<Vec<Option<&crate::xlsx::Cell>>> = vec![vec![None; width]; last];
        let mut extra = 0u64;
        for row in sheet.rows.iter().filter(|r| r.r > 0) {
            for cell in &row.cells {
                match dense[row.r as usize - 1].get_mut(cell.c as usize) {
                    Some(slot) => *slot = Some(cell),
                    None => extra += 1,
                }
            }
        }
        let data_rows = dense.len() as u64;
        checks.push(rows_check(
            if data_rows <= expected.rows {
                expected.rows
            } else {
                data_rows
            },
            expected.rows,
            file,
        ));
        if extra > 0 {
            problems.push(format!("{extra} cells lie outside the data columns"));
        }
        let mut wrong: Vec<String> = Vec::new();
        for (j, col) in expected.columns.iter().enumerate() {
            let numeric = matches!(col.kind, Kind::Number | Kind::Integer);
            let date = matches!(col.kind, Kind::Date | Kind::DateTime);
            for (i, row) in dense.iter().enumerate() {
                let Some(cell) = row[j] else { continue };
                if matches!(cell.v, crate::parse::Raw::Null) {
                    continue;
                }
                let bad_number =
                    numeric && (cell.t != "n" || !matches!(cell.v, crate::parse::Raw::Number(_)));
                if bad_number || (date && !cell.is_date) {
                    wrong.push(format!("{} row {}", col.header(), i + 2));
                }
            }
        }
        checks.push(if wrong.is_empty() {
            check(
                "RB-XLSX-TYPES",
                true,
                "Numbers are stored as numbers and dates carry date formats.".into(),
                Some(file),
            )
        } else {
            check(
                "RB-XLSX-TYPES",
                false,
                format!(
                    "Cells with the wrong storage type: {}{}.",
                    wrong[..wrong.len().min(5)].join(", "),
                    if wrong.len() > 5 { ", …" } else { "" }
                ),
                Some(file),
            )
        });
        let null = crate::parse::Raw::Null;
        let got: Vec<Option<String>> = expected
            .columns
            .iter()
            .enumerate()
            .map(|(j, col)| {
                let mut d = ColumnDigest::default();
                for i in 0..expected.rows as usize {
                    let v = dense.get(i).and_then(|row| row[j]).map_or(&null, |c| &c.v);
                    d.push(&retype_xlsx(v, col.kind)?);
                }
                Some(d.finish())
            })
            .collect();
        checks.push(values_check(expected, &got, file));
    }
    let data_note = if expect_data {
        "; header frozen at A2; filter over the data; no merged cells"
    } else {
        ""
    };
    checks.push(if problems.is_empty() {
        check(
            "RB-XLSX-STRUCTURE",
            true,
            format!("Sheets {} present{data_note}.", required.join(", ")),
            Some(file),
        )
    } else {
        check(
            "RB-XLSX-STRUCTURE",
            false,
            format!("Workbook structure problems: {}.", problems.join("; ")),
            Some(file),
        )
    });
    checks
}

/// Reads one data file back with the product reader of its format.
fn read_back(
    conn: &Connection,
    input: &ExportInput,
    kind: DataKind,
    path: &Path,
    expected: &Expected,
    file: &str,
) -> Result<Vec<Value>> {
    match kind {
        DataKind::Csv => read_back_csv(
            path,
            expected,
            file,
            input.threads,
            CsvForms::Plain {
                neutralize: input.neutralize,
            },
        ),
        DataKind::Bi => crate::bi::read_back(
            &beside(path, "data.csv"),
            expected,
            &crate::bi::columns(&input.columns, &expected_columns(input, expected)),
            input.threads,
            file,
        ),
        DataKind::Parquet => read_back_parquet(conn, path, expected, file, input.threads),
        DataKind::Xlsx => Ok(read_back_xlsx(
            path,
            expected,
            file,
            !expected.columns.is_empty(),
            input.audit.len() as u64,
        )),
        DataKind::Report => Ok(match expected.workbook {
            Some(b) => {
                crate::workbook::read_workbook_sheets(path, file, &b.sheets, Some(&b.additions))
            }
            None => vec![check(
                "RB-OPEN",
                false,
                "The report was not laid out before it was read back.".into(),
                Some(file),
            )],
        }),
        DataKind::Statements => {
            let first = expected.statements.first().map_or("", |s| s.file.as_str());
            let prefix = file.strip_suffix(first).unwrap_or("");
            Ok(statement_export::read_back(
                expected.statements,
                &beside(path, first),
                &|name| format!("{prefix}{name}"),
            ))
        }
        DataKind::GeoJson => read_back_geojson(path, expected, file, &input.spatial),
        DataKind::Pdf => Ok(match expected.report {
            Some(report) => crate::report::read_back(path, file, report),
            None => vec![check(
                "RB-OPEN",
                false,
                "The report was not laid out before it was read back.".into(),
                Some(file),
            )],
        }),
        DataKind::Kml => crate::kml::read_back(
            conn,
            &input.view,
            &input.columns,
            &input.spatial,
            expected,
            &input.dataset_name,
            input.ordered,
            path,
            file,
        ),
        DataKind::FlatGeobuf => crate::flatgeobuf::read_back(
            conn,
            &input.view,
            &input.columns,
            &input.spatial,
            expected,
            &input.dataset_name,
            input.ordered,
            path,
            file,
        ),
        DataKind::GeoPackage => crate::geopackage::read_back(
            conn,
            &input.view,
            &input.columns,
            &input.spatial,
            expected,
            &input.dataset_name,
            &input.at,
            input.ordered,
            path,
            file,
        ),
        DataKind::Shapefile => {
            let prefix = file.strip_suffix("data.shp").unwrap_or("");
            crate::shapefile::read_back(
                conn,
                &input.view,
                &input.columns,
                &input.spatial,
                expected,
                &expected_columns(input, expected),
                input.ordered,
                &beside(path, "data.shp"),
                prefix,
            )
        }
    }
}

/// Where the other files of a data file are, each by its name in the package: beside the one of
/// that `name` at `path`, where files taken back out of the package are named inside-data.shp and
/// so on.
fn beside(path: &Path, name: &str) -> impl Fn(&str) -> PathBuf + use<> {
    let dir = path.parent().map(Path::to_path_buf).unwrap_or_default();
    let inside = path
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.strip_suffix(name))
        .unwrap_or("")
        .to_string();
    move |other| dir.join(format!("{inside}{other}"))
}

/// The places among the output columns of the columns a data file holds.
fn expected_columns(input: &ExportInput, expected: &Expected) -> Vec<usize> {
    expected
        .columns
        .iter()
        .filter_map(|c| input.columns.iter().position(|x| x.id == c.id))
        .collect()
}

/// The files of a data file: itself, and a Shapefile's companions, the Power BI and Tableau
/// profile's field list and script, or the statements after the first.
fn parts_of<'a>(f: &'a DataFile, statements: &'a [Statement]) -> Vec<&'a str> {
    let mut out = vec![f.path.as_str()];
    match f.kind {
        DataKind::Shapefile => out.extend(crate::shapefile::COMPANIONS),
        DataKind::Bi => out.extend(&crate::bi::FILES[1..]),
        DataKind::Statements => out.extend(statements.iter().skip(1).map(|s| s.file.as_str())),
        _ => {}
    }
    out
}

// ---------------------------------------------------------------------------------------------
// GeoJSON (formats/geojson/writer.ts, export/writers.ts features, readback.ts readGeoJson)

/// Members as a JavaScript object holds them: keys that are array indices first, in numeric
/// order; a repeated key keeps its first place and takes its last value.
fn js_members(members: Vec<(String, String)>) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::with_capacity(members.len());
    for (k, v) in members {
        match out.iter_mut().find(|(x, _)| *x == k) {
            Some(slot) => slot.1 = v,
            None => out.push((k, v)),
        }
    }
    let (mut indices, rest): (Vec<_>, Vec<_>) = out
        .into_iter()
        .partition(|(k, _)| crate::canonical::array_index(k).is_some());
    indices.sort_by_key(|(k, _)| crate::canonical::array_index(k));
    indices.extend(rest);
    indices
}

/// A property value as the writer writes it: numbers in their canonical form, dates, times and
/// geometries as text, and empty text as no value, as read-back takes it.
fn property_json(cell: Cell, out: &mut String) {
    match cell.exportable() {
        Cell::Null => out.push_str("null"),
        Cell::Num(x) => crate::canonical::write_canonical_number(x, out),
        Cell::Bool(b) => out.push_str(if b { "true" } else { "false" }),
        other => json_string(&other.text(), out),
    }
}

/// Writes the GeoJSON data file: an RFC 7946 FeatureCollection, one feature per row and per line,
/// with the geometry column's geometries, or points built from latitude and longitude, and every
/// other column as a property in column order. There is no `crs` member.
fn write_geojson(
    conn: &Connection,
    input: &ExportInput,
    path: &Path,
    cancel: &AtomicBool,
) -> Result<()> {
    let columns = &input.columns;
    let source = geometry_source(columns, &input.spatial)
        .ok_or_else(|| EngineError::internal(tx!("The dataset has no geometries to write.")))?;
    let lat = columns.iter().position(|c| c.role == "latitude");
    let lon = columns.iter().position(|c| c.role == "longitude");
    let props: Vec<usize> = (0..columns.len())
        .filter(|j| source != GeoSource::Column(*j))
        .collect();
    let keys: Vec<String> = props.iter().map(|&j| columns[j].header()).collect();
    let select: Vec<String> = columns.iter().map(|c| quote_ident(&c.id)).collect();
    let sql = format!(
        "SELECT {} FROM {}{}",
        select.join(", "),
        input.view,
        order_by(input.ordered)
    );
    let mut out = BufWriter::with_capacity(1 << 20, File::create(path)?);
    out.write_all(b"{\"type\":\"FeatureCollection\",\"features\":[\n")?;
    let mut first = true;
    let mut line = String::new();
    each_batch(conn, &sql, |batch| {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        for i in 0..batch.num_rows() {
            let cell = |j: usize| cell_at(batch.column(j), i, columns[j].kind);
            line.clear();
            if !first {
                line.push_str(",\n");
            }
            first = false;
            line.push_str("{\"type\":\"Feature\",\"geometry\":");
            match source {
                GeoSource::Column(j) => match cell(j) {
                    Cell::Geometry(text) => line.push_str(&text),
                    _ => line.push_str("null"),
                },
                GeoSource::LatLon => match (lat.map(cell), lon.map(cell)) {
                    (Some(Cell::Num(y)), Some(Cell::Num(x))) if x.is_finite() && y.is_finite() => {
                        line.push_str("{\"type\":\"Point\",\"coordinates\":[");
                        crate::canonical::write_canonical_number(x, &mut line);
                        line.push(',');
                        crate::canonical::write_canonical_number(y, &mut line);
                        line.push_str("]}");
                    }
                    _ => line.push_str("null"),
                },
            }
            line.push_str(",\"properties\":{");
            let members: Vec<(String, String)> = props
                .iter()
                .zip(&keys)
                .map(|(&j, key)| {
                    let mut v = String::new();
                    property_json(cell(j), &mut v);
                    (key.clone(), v)
                })
                .collect();
            for (k, (key, value)) in js_members(members).into_iter().enumerate() {
                if k > 0 {
                    line.push(',');
                }
                json_string(&key, &mut line);
                line.push(':');
                line.push_str(&value);
            }
            line.push_str("}}");
            out.write_all(line.as_bytes())?;
        }
        Ok(())
    })?;
    out.write_all(if first { b"]}\n" as &[u8] } else { b"\n]}\n" })?;
    out.flush()?;
    Ok(())
}

/// A property read back with the column's type (retypeProperty); None when it does not fit.
fn retype_property(v: Option<&J>, kind: Kind) -> Option<Cell> {
    let v = match v {
        None | Some(J::Null) => return Some(Cell::Null),
        Some(v) => v,
    };
    match (kind, v) {
        (Kind::Integer | Kind::Number, J::Num(x)) => Some(Cell::Num(*x)),
        (Kind::Integer | Kind::Number, _) => None,
        (Kind::Boolean, J::Bool(b)) => Some(Cell::Bool(*b)),
        (Kind::Boolean, _) => None,
        (Kind::String, J::Str(t)) => Some(Cell::Text(t.clone())),
        (Kind::String, _) => None,
        (_, J::Str(t)) => retype_text(t, kind),
        _ => None,
    }
}

/// Reads a GeoJSON data file back (readGeoJson), a feature at a time: RB-OPEN, the structure of
/// an RFC 7946 FeatureCollection (RB-GEOJSON-STRUCTURE), the property names (RB-HEADER), the
/// features (RB-ROWS) and every property's values (RB-VALUES); the geometries are compared with
/// the geometry column, or with the latitude and longitude properties.
fn read_back_geojson(
    path: &Path,
    expected: &Expected,
    file: &str,
    spatial: &Spatial,
) -> Result<Vec<Value>> {
    let columns = expected.columns;
    let source = geometry_source(columns, spatial);
    let geometry_col = match source {
        Some(GeoSource::Column(j)) => Some(j),
        _ => None,
    };
    let props: Vec<usize> = (0..columns.len())
        .filter(|j| Some(*j) != geometry_col)
        .collect();
    let headers: Vec<String> = props.iter().map(|&j| columns[j].header()).collect();
    let lat = columns
        .iter()
        .find(|c| c.role == "latitude")
        .map(OutColumn::header);
    let lon = columns
        .iter()
        .find(|c| c.role == "longitude")
        .map(OutColumn::header);
    let mut scan = crate::geojson::Scan::default();
    let mut features: u64 = 0;
    let mut first_keys: Option<Vec<String>> = None;
    let mut geometries = ColumnDigest::default();
    let mut values: Vec<(ColumnDigest, bool)> = props
        .iter()
        .map(|_| (ColumnDigest::default(), true))
        .collect();
    let mut mismatched_points: u64 = 0;
    let read = (|| -> Result<()> {
        let mut take = |f: crate::geojson::Feature| -> Result<()> {
            features += 1;
            let no_members: Vec<(String, J)> = Vec::new();
            let members = match &f.properties {
                Some(J::Obj(m)) => m,
                _ => &no_members,
            };
            let property = |key: &str| members.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v);
            if first_keys.is_none() {
                first_keys = Some(members.iter().map(|(k, _)| k.clone()).collect());
            }
            let geometry = f.geometry.as_ref().filter(|g| !matches!(g, J::Null));
            if geometry_col.is_some() {
                geometries.push(
                    &geometry.map_or(Cell::Null, |g| Cell::Geometry(crate::json::stringify(g))),
                );
            } else if let (Some(lat), Some(lon)) = (&lat, &lon) {
                let bad = match (property(lat), property(lon)) {
                    (Some(J::Num(y)), Some(J::Num(x))) => {
                        let point = match geometry {
                            Some(J::Obj(g)) => {
                                let member =
                                    |k: &str| g.iter().rev().find(|(m, _)| m == k).map(|(_, v)| v);
                                let at = |i: usize| match member("coordinates") {
                                    Some(J::Arr(c)) => match c.get(i) {
                                        Some(J::Num(n)) => Some(*n),
                                        _ => None,
                                    },
                                    _ => None,
                                };
                                matches!(member("type"), Some(J::Str(t)) if t == "Point")
                                    && at(0) == Some(*x)
                                    && at(1) == Some(*y)
                            }
                            _ => false,
                        };
                        !point
                    }
                    _ => geometry.is_some(),
                };
                if bad {
                    mismatched_points += 1;
                }
            }
            for ((digest, typed), (&j, header)) in values.iter_mut().zip(props.iter().zip(&headers))
            {
                if !*typed {
                    continue;
                }
                match retype_property(property(header), columns[j].kind) {
                    Some(cell) => digest.push(&cell),
                    None => *typed = false,
                }
            }
            Ok(())
        };
        let mut file = File::open(path)?;
        let mut buf = vec![0u8; READ_BYTES];
        let mut decoder = crate::encoding::TextDecoder::new("utf-8", 0)?;
        let mut text = Vec::with_capacity(READ_BYTES);
        loop {
            let n = file.read(&mut buf)?;
            if n == 0 {
                break;
            }
            text.clear();
            decoder.decode(&buf[..n], &mut text);
            scan.push(&text, &mut take)?;
        }
        text.clear();
        decoder.finish(&mut text);
        scan.push(&text, &mut take)?;
        scan.finish(&mut take)
    })();
    if let Err(e) = read {
        return Ok(vec![check(
            "RB-OPEN",
            false,
            format!("The file does not parse as GeoJSON: {}", e.message),
            Some(file),
        )]);
    }
    let mut checks = vec![check(
        "RB-OPEN",
        true,
        "The file parses as GeoJSON.".into(),
        Some(file),
    )];
    let mut problems: Vec<String> = Vec::new();
    if !matches!(scan.root_type(), Some(J::Str(t)) if t == "FeatureCollection") {
        problems.push("the top level is not a FeatureCollection".into());
    }
    if scan.crs().is_some() {
        problems.push("it has a crs member, which RFC 7946 removed".into());
    }
    if features != expected.rows {
        problems.push(format!(
            "it has {features} features instead of {}",
            expected.rows
        ));
    }
    if let Some(j) = geometry_col {
        if geometries.finish() != expected.digests[j] {
            problems.push("the geometries or their coordinate order differ from the source".into());
        }
    } else if mismatched_points > 0 {
        problems.push(format!(
            "{mismatched_points} points do not match their longitude/latitude columns in lon, lat order"
        ));
    }
    checks.push(if problems.is_empty() {
        check(
            "RB-GEOJSON-STRUCTURE",
            true,
            "An RFC 7946 FeatureCollection with one feature per row, no crs member and coordinates in the source order.".into(),
            Some(file),
        )
    } else {
        check(
            "RB-GEOJSON-STRUCTURE",
            false,
            format!("GeoJSON structure problems: {}.", problems.join("; ")),
            Some(file),
        )
    });
    let keys = first_keys.unwrap_or_default();
    checks.push(if features == 0 || keys == headers {
        check(
            "RB-HEADER",
            true,
            "Every property is present with the expected name and unit.".into(),
            Some(file),
        )
    } else {
        check(
            "RB-HEADER",
            false,
            format!(
                "The properties are {} instead of {}.",
                stringify(&json!(keys)),
                stringify(&json!(headers))
            ),
            Some(file),
        )
    });
    checks.push(rows_check(features, expected.rows, file));
    let prop_columns: Vec<OutColumn> = props.iter().map(|&j| columns[j].clone()).collect();
    let prop_expected = Expected {
        rows: expected.rows,
        columns: &prop_columns,
        digests: props.iter().map(|&j| expected.digests[j].clone()).collect(),
        report: None,
        workbook: None,
        statements: &[],
    };
    let got: Vec<Option<String>> = values
        .into_iter()
        .map(|(d, typed)| typed.then(|| d.finish()))
        .collect();
    checks.push(values_check(&prop_expected, &got, file));
    Ok(checks)
}

// ---------------------------------------------------------------------------------------------
// Package text: README, issues and checksums

pub(crate) fn text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => stringify(other),
    }
}

/// How to open the Power BI and Tableau profile's files in each tool (readme.ts BI_README).
const BI_README: [&str; 10] = [
    "POWER BI AND TABLEAU",
    "  data.csv is UTF-8 with a byte-order mark. Headers are \"Name (unit)\"; decimal numbers always",
    "  have a decimal point and never an exponent; date-times are in UTC, without an offset, and their",
    "  headers end in (UTC) unless the name says UTC already.",
    "  Power BI Desktop: Get data > Blank query > Advanced editor. Excel: Data > Get Data > From Other",
    "  Sources > Blank Query > Advanced Editor. Paste data.pq there, set Folder to the folder holding",
    "  data.csv, and choose Done: every column then has its type.",
    "  Tableau Desktop: Connect > To a File > Text file > data.csv. fields.csv gives each column its",
    "  type in Tableau and in Power BI, and the latitude and longitude columns their geographic role.",
    "",
];

/// What a daily or monthly report covers, and what its sheets hold (reportReadme, SAD decision
/// D-52).
fn report_readme(r: &Value) -> Vec<String> {
    let daily = r["settings"]["period"] == "day";
    let sheets: &[&str] = if daily {
        &[
            "  Day: each series on the day, its change from the day before and its month to date.",
            "  Month to date: each day of the month so far, over all the series.",
        ]
    } else {
        &[
            "  Month: each series over the month.",
            "  Days: each day of the month, over all the series.",
            "  Daily values: each series on each day of the month.",
        ]
    };
    let mut lines = vec![
        format!(
            "{} REPORT, {}",
            if daily { "DAILY" } else { "MONTHLY" },
            text(&r["settings"]["of"])
        ),
        format!(
            "  The days {} to {}. Series: {}. Rows read: {}.",
            text(&r["from"]),
            text(&r["to"]),
            text(&r["series"]),
            text(&r["rows"])
        ),
        format!(
            "  Rows without a date, left out: {}. Notes: {}.",
            text(&r["undated"]),
            text(&r["notes"])
        ),
        "  Summary: each value over all the series, and how it adds up. The only sheet with totals."
            .into(),
    ];
    lines.extend(sheets.iter().map(|s| s.to_string()));
    lines.extend(
        [
            "  Notes: days without a row or a value, values for part of their day, and values changed by hand.",
            "  Cells hold the full values and show them rounded; totals are of the full values. Nothing missing",
            "  is filled in.",
            "",
        ]
        .map(String::from),
    );
    lines
}

/// README.txt (readme.ts renderReadme).
fn render_readme(m: &Value, steps: &[String]) -> String {
    let data: Vec<&Value> = m["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|f| f["role"] == "data")
        .collect();
    let checks = m["validation"]["checks"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let passed = checks.iter().filter(|c| c["ok"] == true).count();
    let list = |key: &str| m[key].as_array().cloned().unwrap_or_default();
    let (sources, packs, assumptions, substitutions) = (
        list("sources"),
        list("rulePacks"),
        list("assumptions"),
        list("substitutions"),
    );
    let ds = &m["dataset"];
    let mut lines = vec![
        format!("Tracewell export: {}", text(&ds["name"])),
        format!(
            "Project: {} ({})",
            text(&m["project"]["name"]),
            text(&m["project"]["id"])
        ),
        format!("Export ID: {}", text(&m["exportId"])),
        format!(
            "Created: {} by Tracewell {} (owner: {})",
            text(&m["createdAt"]),
            text(&m["appVersion"]),
            text(&m["owner"])
        ),
        format!("Profile: {}", text(&m["profile"])),
        format!(
            "Rows: {}{}",
            text(&ds["rowCount"]),
            if ds["partial"] == true {
                " (PARTIAL: the import stopped at the memory budget)"
            } else {
                ""
            }
        ),
        format!("Excluded rows: {}", text(&m["excludedRows"])),
    ];
    if m["options"]["neutralizeFormulas"] == true {
        lines.push("Formulas: neutralised. Text starting with = + - @, a tab or a carriage return has a ' added in front,".into());
        lines.push("  so spreadsheet programs show it as text; remove the first apostrophe to get the original value.".into());
    }
    lines.extend([String::new(), "DATA FILES".into()]);
    lines.extend(data.iter().map(|f| {
        format!(
            "  {}  {} bytes  SHA-256 {}",
            text(&f["path"]),
            text(&f["size"]),
            text(&f["sha256"])
        )
    }));
    lines.push(String::new());
    lines.push("COLUMNS".into());
    lines.extend(ds["columns"].as_array().into_iter().flatten().map(|c| {
        format!(
            "  {}  ({})  SHA-256 of values {}",
            text(&c["header"]),
            text(&c["type"]),
            text(&c["sha256"])
        )
    }));
    lines.push(String::new());
    lines.push(format!("SOURCES ({})", sources.len()));
    if sources.is_empty() {
        lines.push("  none".into());
    }
    lines.extend(sources.iter().map(|s| {
        format!(
            "  {}  {} bytes  SHA-256 {}",
            text(&s["name"]),
            text(&s["size"]),
            text(&s["fileId"])
        )
    }));
    lines.push(String::new());
    lines.push(format!("RULE PACKS ({})", packs.len()));
    if packs.is_empty() {
        lines.push("  none".into());
    }
    lines.extend(packs.iter().map(|r| {
        format!(
            "  {} {}  SHA-256 {}",
            text(&r["id"]),
            text(&r["version"]),
            text(&r["sha256"])
        )
    }));
    lines.push(format!(
        "UNIT REGISTRY: {}  SHA-256 {}",
        text(&m["unitRegistry"]["version"]),
        text(&m["unitRegistry"]["sha256"])
    ));
    if !m["conventions"].is_null() {
        lines.push(format!(
            "CONVENTIONS: {}",
            crate::conventions::text(&m["conventions"]).unwrap_or_else(|| "none set".into())
        ));
    }
    if !m["signOff"].is_null() {
        lines.push(format!(
            "SIGN-OFF: {}",
            crate::roles::sign_off_text(&m["signOff"])
        ));
    }
    lines.push(String::new());
    lines.push(format!("STEPS ({})", steps.len()));
    if steps.is_empty() {
        lines.push("  none".into());
    }
    lines.extend(
        steps
            .iter()
            .enumerate()
            .map(|(i, d)| format!("  {}. {d}", i + 1)),
    );
    lines.push(String::new());
    lines.push(format!("ASSUMPTIONS ({})", assumptions.len()));
    if assumptions.is_empty() {
        lines.push("  none".into());
    }
    lines.extend(assumptions.iter().map(|a| {
        format!(
            "  {} {} = {} ({}): {}",
            a["columnId"].as_str().unwrap_or("dataset"),
            text(&a["property"]),
            stringify(&a["value"]),
            text(&a["confidence"]),
            text(&a["evidence"])
        )
    }));
    lines.push(String::new());
    lines.push("OPEN WARNINGS".into());
    let open = &m["openIssues"];
    lines.push(format!(
        "  errors {}, warnings {}, notes {} (details in issues.csv)",
        text(&open["error"]),
        text(&open["warning"]),
        text(&open["note"])
    ));
    lines.push(String::new());
    lines.push(format!("SUBSTITUTIONS ({})", substitutions.len()));
    if substitutions.is_empty() {
        lines.push("  none".into());
    }
    lines.extend(substitutions.iter().map(|s| {
        format!(
            "  {}: {}. {} {}",
            text(&s["ruleId"]),
            text(&s["what"]),
            text(&s["why"]),
            text(&s["instead"])
        )
    }));
    lines.push(String::new());
    if m["profile"] == "bi" {
        lines.extend(BI_README.map(String::from));
    }
    if !m["report"].is_null() {
        lines.extend(report_readme(&m["report"]));
    }
    if !m["statement"].is_null() {
        lines.extend(statement_export::readme(&m["statement"]));
    }
    lines.push("VALIDATION".into());
    lines.push(format!(
        "  {}: {passed} of {} read-back checks passed before the package was assembled.",
        if m["validation"]["ok"] == true {
            "Passed"
        } else {
            "FAILED"
        },
        checks.len()
    ));
    lines.extend(checks.iter().map(|c| {
        format!(
            "  [{}] {}{}: {}",
            if c["ok"] == true { "ok" } else { "FAILED" },
            text(&c["id"]),
            c["file"]
                .as_str()
                .map_or(String::new(), |f| format!(" {f}")),
            text(&c["detail"])
        )
    }));
    lines.extend(
        [
            "",
            "HOW TO VERIFY",
            "  1. Extract the package into an empty folder.",
            "  2. Run:  sha256sum -c CHECKSUMS.sha256   (every line must end in OK)",
            "  3. manifest.json holds the SHA-256 of every column; audit.jsonl holds the full history,",
            "     each entry linked to the one before it by its SHA-256 hash.",
            "",
        ]
        .map(String::from),
    );
    lines.join("\n")
}

/// issues.csv (readme.ts issuesCsv).
fn issues_csv(issues: &[Value]) -> Vec<u8> {
    let header: Vec<String> = [
        "issue_id", "rule_id", "severity", "status", "dataset", "columns", "title", "message",
        "flagged", "open", "accepted", "excluded", "fixed",
    ]
    .map(String::from)
    .to_vec();
    let rows: Vec<Vec<String>> = issues
        .iter()
        .map(|i| {
            let cols: Vec<String> = i["columns"]
                .as_array()
                .into_iter()
                .flatten()
                .map(text)
                .collect();
            vec![
                text(&i["id"]),
                text(&i["ruleId"]),
                text(&i["severity"]),
                text(&i["status"]),
                text(&i["datasetId"]),
                cols.join(" "),
                text(&i["title"]),
                text(&i["message"]),
                text(&i["counts"]["flagged"]),
                text(&i["counts"]["open"]),
                text(&i["counts"]["accepted"]),
                text(&i["counts"]["excluded"]),
                text(&i["counts"]["fixed"]),
            ]
        })
        .collect();
    csv_bytes(&header, &rows)
}

/// Paths in Unicode code point order (paths.ts comparePaths).
pub(crate) fn sorted_paths<T>(mut items: Vec<(String, T)>) -> Vec<(String, T)> {
    items.sort_by(|a, b| a.0.chars().cmp(b.0.chars()));
    items
}

/// The most UTF-16 units of a package's base name (MAX_BASE).
const MAX_BASE: usize = 80;

/// The base name of a daily or monthly report's package (export/names.ts reportBaseName): its
/// dataset's, cut to leave room for what the report is of, such as 'Alpha Field daily report
/// 2026-12-05'.
pub(crate) fn report_base(name: &str, monthly: bool, of: &str) -> String {
    let what = if monthly { "monthly" } else { "daily" };
    named_base("", name, &format!(" {what} report {of}"))
}

/// A name between two texts, cut to leave room for them in a package's base name (namedBase).
pub(crate) fn named_base(before: &str, name: &str, after: &str) -> String {
    let room = MAX_BASE - before.len() - after.len();
    format!("{before}{}{after}", cut(&safe_base(name), room))
}

/// At most `units` UTF-16 units of a text, and never half a character.
fn cut(text: &str, units: usize) -> &str {
    let mut used = 0;
    let end = text.char_indices().find(|(_, c)| {
        used += c.len_utf16();
        used > units
    });
    end.map_or(text, |(at, _)| &text[..at])
}

/// A file name that every file system accepts (export/names.ts safeBase).
pub(crate) fn safe_base(name: &str) -> String {
    let replaced: String = name
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
                || (c as u32) < 0x20
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    let words: Vec<&str> = replaced
        .split(is_js_space)
        .filter(|w| !w.is_empty())
        .collect();
    let collapsed = words.join(" ");
    let trimmed = collapsed.trim_matches('.');
    if trimmed.is_empty() {
        return "export".into();
    }
    cut(trimmed, MAX_BASE).into()
}

// ---------------------------------------------------------------------------------------------
// Package verification

/// An entry of a package read whole: the small files, the manifest and the README.
pub(crate) fn entry_bytes(zip: &Path, e: &Entry) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    read_entry(zip, e, &mut |b| {
        out.extend_from_slice(b);
        Ok(())
    })?;
    Ok(out)
}

/// RB-PKG-CHECKSUMS: every entry of the package matches CHECKSUMS.sha256, and every entry but it
/// is listed there (checksumsCheck). The entries named in `data` are extracted while they are
/// checked, for the inside read-back.
pub(crate) fn checksums_check(
    zip: &Path,
    entries: &[Entry],
    data: &[(String, PathBuf)],
) -> Result<Value> {
    let find = |name: &str| entries.iter().find(|e| e.name == name);
    let mut problems: Vec<String> = Vec::new();
    match find("CHECKSUMS.sha256").map(|e| entry_bytes(zip, e)) {
        Some(Ok(bytes)) => {
            let sums: Vec<(String, String)> = String::from_utf8_lossy(&bytes)
                .lines()
                .filter(|l| !l.trim().is_empty())
                .filter_map(|l| {
                    l.split_once("  ")
                        .map(|(h, p)| (h.to_lowercase(), p.trim_start_matches('*').to_string()))
                })
                .collect();
            for (sha, path) in &sums {
                match find(path) {
                    None => problems.push(format!("{path} is listed but missing")),
                    Some(e) => {
                        let actual = match data.iter().find(|(p, _)| p == path) {
                            Some((_, to)) => {
                                let mut out = BufWriter::with_capacity(1 << 20, File::create(to)?);
                                let sha = read_entry(zip, e, &mut |b| Ok(out.write_all(b)?));
                                out.flush()?;
                                sha
                            }
                            None => read_entry(zip, e, &mut |_| Ok(())),
                        };
                        match actual {
                            Ok(a) if a == *sha => {}
                            Ok(_) => problems.push(format!("{path} does not match its checksum")),
                            Err(err) => {
                                problems.push(format!("{path} cannot be read: {}", err.message))
                            }
                        }
                    }
                }
            }
            for e in entries {
                if e.name != "CHECKSUMS.sha256" && !sums.iter().any(|(_, p)| *p == e.name) {
                    problems.push(format!("{} is not listed", e.name));
                }
            }
        }
        Some(Err(e)) => problems.push(format!("CHECKSUMS.sha256 cannot be read: {}", e.message)),
        None => problems.push("CHECKSUMS.sha256 cannot be read: it is missing".into()),
    }
    Ok(if problems.is_empty() {
        check(
            "RB-PKG-CHECKSUMS",
            true,
            "Every package entry matches CHECKSUMS.sha256 (sha256sum -c compatible).".into(),
            None,
        )
    } else {
        check(
            "RB-PKG-CHECKSUMS",
            false,
            format!("Checksum problems: {}.", problems.join("; ")),
            None,
        )
    })
}

fn verify_package(zip: &Path, manifest: &Value, data: &[(String, PathBuf)]) -> Result<Vec<Value>> {
    let entries = match read_entries(zip) {
        Ok(e) => e,
        Err(e) => {
            return Ok(vec![check(
                "RB-PKG-CHECKSUMS",
                false,
                format!("The package does not open: {}", e.message),
                None,
            )]);
        }
    };
    let find = |name: &str| entries.iter().find(|e| e.name == name);
    let small = |e: &Entry| entry_bytes(zip, e);
    // Data files are extracted while they are checked, for the inside read-back.
    let mut checks = vec![checksums_check(zip, &entries, data)?];
    let mut contents: Vec<String> = Vec::new();
    match find("manifest.json").map(small) {
        Some(Ok(bytes)) => {
            match serde_json::from_slice::<Value>(&bytes) {
                Ok(m) => {
                    // As they are written, since 2 and 2.0 are one number there and two in memory.
                    let ok = m["format"] == "tracewell-export"
                        && m["formatVersion"] == "0.1"
                        && m["files"].is_array()
                        && m["dataset"]["columns"].is_array()
                        && m["validation"]["checks"].is_array()
                        && canonical_json(&m) == canonical_json(manifest);
                    if !ok {
                        contents.push("manifest.json does not validate (it differs from the manifest written)".into());
                    }
                }
                Err(e) => contents.push(format!("manifest.json cannot be read: {e}")),
            }
        }
        _ => contents.push("manifest.json cannot be read: it is missing".into()),
    }
    match find("README.txt").map(small) {
        Some(Ok(bytes)) => {
            let readme = String::from_utf8_lossy(&bytes);
            for s in manifest["sources"].as_array().into_iter().flatten() {
                if !readme.contains(&text(&s["fileId"])) {
                    contents.push(format!(
                        "the README does not list {} and its SHA-256",
                        text(&s["name"])
                    ));
                }
            }
            for r in manifest["rulePacks"].as_array().into_iter().flatten() {
                if !readme.contains(&format!("{} {}", text(&r["id"]), text(&r["version"]))) {
                    contents.push(format!(
                        "the README does not list the rule pack {}",
                        text(&r["id"])
                    ));
                }
            }
            if !readme.contains("OPEN WARNINGS") {
                contents.push("the README does not list the open warnings".into());
            }
        }
        _ => contents.push("README.txt cannot be read: it is missing".into()),
    }
    for f in manifest["files"].as_array().into_iter().flatten() {
        if find(&text(&f["path"])).is_none() {
            contents.push(format!("{} is missing", text(&f["path"])));
        }
    }
    checks.push(if contents.is_empty() {
        check(
            "RB-PKG-CONTENTS",
            true,
            "The manifest validates and the README lists every source with its checksum, the rule packs and the open warnings.".into(),
            None,
        )
    } else {
        check("RB-PKG-CONTENTS", false, format!("Package contents problems: {}.", contents.join("; ")), None)
    });
    Ok(checks)
}

// ---------------------------------------------------------------------------------------------
// The pipeline

pub(crate) fn open_issues(issues: &[Value]) -> Value {
    let (mut e, mut w, mut n) = (0, 0, 0);
    for i in issues.iter().filter(|i| i["status"] != "resolved") {
        match i["severity"].as_str() {
            Some("error") => e += 1,
            Some("warning") => w += 1,
            _ => n += 1,
        }
    }
    json!({ "error": e, "warning": w, "note": n })
}

/// Builds, verifies and delivers one export package (buildExport).
pub fn build_export(
    conn: &Connection,
    input: &ExportInput,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(&Text, u64),
) -> Result<ExportOutcome> {
    let step = |phase: Text, done: u64, progress: &mut dyn FnMut(&Text, u64)| -> Result<()> {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        progress(&phase, done);
        Ok(())
    };
    let output = Output {
        view: &input.view,
        columns: &input.columns,
        rows: input.row_count,
        spatial: &input.spatial,
        steps: &input.steps,
    };
    let mut plan = plan_export(conn, &output, &input.profile)?;
    if let Some((reason, fix)) = plan.refusal {
        return Err(EngineError::new("EXPORT_REFUSED", reason, fix));
    }
    if let Some(d) = &input.production_report {
        for f in plan.files.iter_mut().filter(|f| f.kind == DataKind::Report) {
            f.path = report_workbook::file_name(d.settings.monthly, &d.period.of);
        }
    }
    let tmp = input.workdir.join(format!("export-{}", input.export_id));
    std::fs::create_dir_all(&tmp)?;
    let cleanup = scopeguard(tmp.clone());

    step(tx!("Writing"), 0, progress)?;
    let digests = view_digests(conn, input)?;
    let summary = json!({
        "rowCount": input.row_count,
        "columns": input.columns.iter().zip(&digests).map(|(c, d)| json!({ "name": c.name, "unit": c.unit, "type": c.typ, "sha256": d.view })).collect::<Vec<_>>(),
    });
    let view_digest = sha256_hex(canonical_json(&summary).as_bytes());
    // The PDF report, laid out once for writing and again for reading back.
    let exported: Vec<String> = digests.iter().map(|d| d.exported.clone()).collect();
    let report = plan
        .files
        .iter()
        .any(|f| f.kind == DataKind::Pdf)
        .then(|| crate::report::report(input, &exported, &view_digest));
    // The emissions statements likewise, the first of which is the plan's file.
    let mut statements: Vec<Statement> = Vec::new();
    for f in &mut plan.files {
        if f.kind == DataKind::Statements {
            statements = statement_export::statements(input, &view_digest)?;
            f.path = statements[0].file.clone();
        }
    }
    // A daily or monthly report's sheets, the same for writing and for reading back.
    let workbook = input.production_report.as_ref().map(|d| {
        let mut facts = report_workbook::facts(d);
        facts.extend(report_rows(input, &plan, &digests));
        report_workbook::sheets(d, &facts, &input.audit)
    });
    // Each data file with the columns it holds and their digests over exported values.
    let shapes: Vec<(Vec<OutColumn>, Vec<String>)> = plan
        .files
        .iter()
        .map(|f| {
            (
                f.columns
                    .iter()
                    .map(|&j| input.columns[j].clone())
                    .collect(),
                f.columns
                    .iter()
                    .map(|&j| digests[j].exported.clone())
                    .collect(),
            )
        })
        .collect();
    for f in &plan.files {
        let path = tmp.join(&f.path);
        match f.kind {
            DataKind::Csv => write_csv(
                conn,
                input,
                &f.columns,
                &path,
                cancel,
                CsvForms::Plain {
                    neutralize: input.neutralize,
                },
            )?,
            DataKind::Bi => crate::bi::write(conn, input, &f.columns, &tmp, cancel)?,
            DataKind::Parquet => write_parquet(conn, input, &path)?,
            DataKind::Pdf => {
                let report = report.as_ref().ok_or_else(|| {
                    EngineError::internal(tx!("The report was not laid out before it was written."))
                })?;
                std::fs::write(&path, crate::pdf::write_pdf(&report.layout))?;
            }
            DataKind::Statements => {
                for s in &statements {
                    std::fs::write(tmp.join(&s.file), crate::pdf::write_pdf(&s.report.layout))?;
                }
            }
            DataKind::Xlsx => write_xlsx(conn, input, &plan, &f.columns, &digests, &path, cancel)?,
            DataKind::Report => {
                let (Some(d), Some(b)) = (&input.production_report, &workbook) else {
                    return Err(EngineError::internal(tx!(
                        "The report to export was not worked out."
                    )));
                };
                let words = report_workbook::words(d.settings.monthly, &d.period.of);
                let title = format!("{}: {words}", input.dataset_name);
                let parts = tmp.join("report-parts");
                std::fs::create_dir_all(&parts)?;
                let about = (input.at.as_str(), input.owner.as_str(), title.as_str());
                crate::workbook::write_sheets(&b.sheets, &parts, &path, about)?;
                std::fs::remove_dir_all(&parts)?;
            }
            DataKind::GeoJson => write_geojson(conn, input, &path, cancel)?,
            DataKind::Kml => crate::kml::write(
                conn,
                &input.view,
                &input.columns,
                &input.spatial,
                &f.columns,
                &input.dataset_name,
                input.ordered,
                &path,
            )?,
            DataKind::FlatGeobuf => crate::flatgeobuf::write(
                conn,
                &input.view,
                &input.columns,
                &input.spatial,
                &f.columns,
                &input.dataset_name,
                input.row_count,
                input.ordered,
                &path,
                cancel,
            )?,
            DataKind::GeoPackage => crate::geopackage::write(
                conn,
                &input.view,
                &input.columns,
                &input.spatial,
                &f.columns,
                &input.dataset_name,
                input.row_count,
                &input.at,
                input.ordered,
                &path,
                cancel,
            )?,
            DataKind::Shapefile => crate::shapefile::write(
                conn,
                &input.view,
                &input.columns,
                &input.spatial,
                &f.columns,
                input.row_count,
                input.ordered,
                &input.at,
                &tmp,
                cancel,
            )?,
        }
    }

    step(tx!("Reading back"), 1, progress)?;
    let expected_of = |k: usize| Expected {
        rows: input.row_count,
        columns: &shapes[k].0,
        digests: shapes[k].1.clone(),
        report: report.as_ref(),
        workbook: workbook.as_ref(),
        statements: &statements,
    };
    let mut data_checks: Vec<Value> = Vec::new();
    for (k, f) in plan.files.iter().enumerate() {
        data_checks.extend(read_back(
            conn,
            input,
            f.kind,
            &tmp.join(&f.path),
            &expected_of(k),
            &f.path,
        )?);
    }

    let columns: Vec<Value> = input
        .columns
        .iter()
        .zip(&digests)
        .map(|(c, d)| {
            json!({ "id": c.id, "name": c.name, "header": c.header(), "type": c.typ, "unit": c.unit, "sha256": d.exported })
        })
        .collect();
    let audit_text: String = input
        .audit
        .iter()
        .map(|e| format!("{}\n", canonical_json(e)))
        .collect();
    let issues_bytes = issues_csv(&input.issues);
    let mut data_files: Vec<(String, String, u64)> = Vec::new();
    for f in &plan.files {
        for part in parts_of(f, &statements) {
            let (sha, size) = file_sha256(&tmp.join(part))?;
            data_files.push((part.to_string(), sha, size));
        }
    }
    let entry = |path: &str, size: u64, sha: &str, role: &str| json!({ "path": path, "size": size, "sha256": sha, "role": role });
    let data_ok = !data_checks.is_empty() && data_checks.iter().all(|c| c["ok"] == true);
    let mut manifest = json!({
        "format": "tracewell-export",
        "formatVersion": "0.1",
        "exportId": input.export_id,
        "createdAt": input.at,
        "appVersion": input.app_version,
        "owner": input.owner,
        "profile": input.profile,
        "project": input.project,
        "dataset": {
            "id": input.dataset_id,
            "name": input.dataset_name,
            "rowCount": input.row_count,
            "partial": false,
            "columns": columns,
            "viewDigest": view_digest,
        },
        "sources": input.sources,
        "rulePacks": input.rule_packs,
        "unitRegistry": { "version": registry_version(), "sha256": sha256_hex(REGISTRY_JSON.as_bytes()) },
        "steps": input.steps,
        "excludedRows": input.excluded_rows,
        "openIssues": open_issues(&input.issues),
        "assumptions": input.assumptions,
        "substitutions": plan.substitutions,
        // The Power BI and Tableau profile never neutralises formulas (decision D-41).
        "options": { "neutralizeFormulas": input.neutralize && input.profile != "bi" },
        "validation": { "ok": data_ok, "checks": data_checks },
        "auditHead": input.audit_head,
        "files": [],
    });
    // Where the TypeScript manifest has them: after the options, what a daily or monthly report
    // covers or what the emissions statements state, the conventions when at least one is set, then
    // the latest sign-off.
    let mut after_options = Vec::new();
    if let Some(d) = &input.production_report {
        after_options.push(("report", d.manifest()));
    }
    if let Some(d) = &input.statements {
        after_options.push(("statement", statement_export::manifest(d)?));
    }
    if crate::conventions::text(&input.conventions).is_some() {
        after_options.push(("conventions", input.conventions.clone()));
    }
    if !input.sign_off.is_null() {
        after_options.push(("signOff", input.sign_off.clone()));
    }
    if !after_options.is_empty() {
        let mut ordered = serde_json::Map::new();
        for (k, v) in std::mem::take(manifest.as_object_mut().expect("the manifest is an object")) {
            let options = k == "options";
            ordered.insert(k, v);
            if options {
                for (name, value) in &after_options {
                    ordered.insert((*name).into(), value.clone());
                }
            }
        }
        manifest = Value::Object(ordered);
    }
    let mut files: Vec<Value> = data_files
        .iter()
        .map(|(path, sha, size)| entry(path, *size, sha, "data"))
        .collect();
    // The README lists the data files; the other files are written after it.
    manifest["files"] = json!(files);
    let readme = render_readme(&manifest, &input.step_descriptions);
    files.extend([
        entry(
            "README.txt",
            readme.len() as u64,
            &sha256_hex(readme.as_bytes()),
            "readme",
        ),
        entry(
            "audit.jsonl",
            audit_text.len() as u64,
            &sha256_hex(audit_text.as_bytes()),
            "audit",
        ),
        entry(
            "issues.csv",
            issues_bytes.len() as u64,
            &sha256_hex(&issues_bytes),
            "issues",
        ),
    ]);
    manifest["files"] = json!(files);
    let manifest_text = format!("{}\n", canonical_json(&manifest));

    step(tx!("Packaging"), 2, progress)?;
    let small: Vec<(String, Vec<u8>)> = vec![
        ("README.txt".into(), readme.into_bytes()),
        ("audit.jsonl".into(), audit_text.into_bytes()),
        ("issues.csv".into(), issues_bytes),
        ("manifest.json".into(), manifest_text.into_bytes()),
    ];
    let mut sums: Vec<(String, String)> = small
        .iter()
        .map(|(p, b)| (p.clone(), sha256_hex(b)))
        .collect();
    sums.extend(
        data_files
            .iter()
            .map(|(p, sha, _)| (p.clone(), sha.clone())),
    );
    let checksums: String = sorted_paths(sums)
        .iter()
        .map(|(p, s)| format!("{s}  {p}\n"))
        .collect();
    let package_name = format!("{}-{}.zip", safe_base(&input.base_name), input.export_id);
    let package_path = match &input.target {
        Some(p) => p.clone(),
        None => tmp.join(&package_name),
    };
    let mut zip = ZipWriter::create(&package_path)?;
    let mut entries: Vec<(String, Option<Vec<u8>>)> =
        small.into_iter().map(|(p, b)| (p, Some(b))).collect();
    entries.extend(data_files.iter().map(|(p, _, _)| (p.clone(), None)));
    entries.push(("CHECKSUMS.sha256".into(), Some(checksums.into_bytes())));
    for (path, bytes) in sorted_paths(entries) {
        match bytes {
            Some(b) => zip.add_bytes(&path, &b)?,
            None => {
                let copied = zip.add_file(&path, &tmp.join(&path), &mut |_| {})?;
                let written = data_files
                    .iter()
                    .find(|(p, _, _)| *p == path)
                    .map(|(_, sha, _)| sha);
                if written != Some(&copied) {
                    return Err(EngineError::internal(tx!(
                        "{} changed while it was packaged.",
                        path
                    )));
                }
            }
        }
    }
    zip.finish()?;
    for (path, _, _) in &data_files {
        std::fs::remove_file(tmp.join(path))?;
    }

    step(tx!("Verifying the package"), 3, progress)?;
    let extracted: Vec<(String, PathBuf)> = plan
        .files
        .iter()
        .flat_map(|f| parts_of(f, &statements))
        .map(|p| (p.to_string(), tmp.join(format!("inside-{p}"))))
        .collect();
    let package_checks = verify_package(&package_path, &manifest, &extracted)?;
    let mut inside = Vec::new();
    for (k, f) in plan.files.iter().enumerate() {
        let path = tmp.join(format!("inside-{}", f.path));
        if path.exists() {
            let name = format!("package:{}", f.path);
            inside.extend(read_back(
                conn,
                input,
                f.kind,
                &path,
                &expected_of(k),
                &name,
            )?);
        }
    }
    for (_, path) in &extracted {
        let _ = std::fs::remove_file(path);
    }
    let mut checks = manifest["validation"]["checks"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    checks.extend(package_checks);
    checks.extend(inside);
    let ok = checks.iter().all(|c| c["ok"] == true);
    progress(&tx!("Done"), 4);

    let (package_sha, size) = file_sha256(&package_path)?;
    let mut result = json!({
        "exportId": input.export_id,
        "ok": ok,
        "packageName": package_name,
        "packageSha256": if ok { json!(package_sha) } else { Value::Null },
        "size": if ok { size } else { 0 },
        "manifest": manifest,
        "validation": { "ok": ok, "checks": checks },
    });
    if !ok {
        let _ = std::fs::remove_file(&package_path);
        drop(cleanup);
        return Ok(ExportOutcome {
            result,
            bytes: None,
            record: None,
        });
    }
    let record = json!({
        "exportId": input.export_id,
        "profile": input.profile,
        "datasetId": input.dataset_id,
        "packageName": package_name,
        "packageSha256": package_sha,
        "createdAt": input.at,
        "ok": true,
    });
    let bytes = match &input.target {
        Some(p) => {
            result["path"] = json!(p.to_string_lossy());
            None
        }
        None if size <= RETURN_BYTES_MAX => Some(std::fs::read(&package_path)?),
        None => {
            // Too large to hand over in memory: the package stays in the work folder.
            let kept = input.workdir.join(&package_name);
            std::fs::rename(&package_path, &kept)?;
            result["path"] = json!(kept.to_string_lossy());
            None
        }
    };
    drop(cleanup);
    Ok(ExportOutcome {
        result,
        bytes,
        record: Some(record),
    })
}

/// The registry's version ('2026.1'), from the same file the TypeScript engine reads.
pub(crate) fn registry_version() -> String {
    serde_json::from_str::<Value>(REGISTRY_JSON)
        .ok()
        .and_then(|v| v["version"].as_str().map(String::from))
        .unwrap_or_default()
}

/// Deletes the export's work folder when the job ends, however it ends.
pub(crate) struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(crate) fn scopeguard(dir: PathBuf) -> TempDir {
    TempDir(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each file a plan writes, with the places of its columns.
    fn files(p: &Plan) -> Vec<(&str, DataKind, Vec<usize>)> {
        p.files
            .iter()
            .map(|f| (f.path.as_str(), f.kind, f.columns.clone()))
            .collect()
    }

    #[test]
    fn a_reports_package_is_named_by_its_dataset_cut_to_leave_room_for_the_day() {
        assert_eq!(
            report_base("Alpha Field", false, "2026-12-05"),
            "Alpha Field daily report 2026-12-05"
        );
        assert_eq!(
            report_base("a/b", true, "2026-12"),
            "a_b monthly report 2026-12"
        );
        let long = report_base(&"n".repeat(200), false, "2026-12-05");
        assert_eq!(long, format!("{} daily report 2026-12-05", "n".repeat(56)));
        assert_eq!((long.len(), safe_base(&long)), (MAX_BASE, long));
        assert_eq!(
            report_base(&format!("{}🛢🛢", "n".repeat(55)), false, "2026-12-05"),
            format!("{} daily report 2026-12-05", "n".repeat(55))
        );
    }

    #[test]
    fn delivers_a_shapefile_past_its_limit_as_flatgeobuf() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE v (c0 VARCHAR, c1 DOUBLE, c2 DOUBLE); INSERT INTO v VALUES ('A', 1.5, 2.5), ('B', 3, 4);",
        )
        .unwrap();
        let column = |id: &str, name: &str, kind, typ: &str, role: &str| OutColumn {
            id: id.into(),
            name: name.into(),
            unit: None,
            typ: typ.into(),
            kind,
            role: role.into(),
        };
        let columns = [
            column("c0", "well", Kind::String, "string", "id"),
            column("c1", "lon", Kind::Number, "number", "longitude"),
            column("c2", "lat", Kind::Number, "number", "latitude"),
        ];
        let spatial = Spatial {
            geometry_column: None,
            crs: Some("EPSG:4326".into()),
        };
        let output = Output {
            view: "v",
            columns: &columns,
            rows: 2,
            spatial: &spatial,
            steps: &[],
        };
        let within = |limit| plan_export_within(&conn, &output, "shapefile", limit).unwrap();
        let fits = within(crate::shapefile::SHAPEFILE_MAX_BYTES);
        assert_eq!(
            files(&fits),
            [("data.shp", DataKind::Shapefile, vec![0, 1, 2])]
        );
        let past = within(200);
        assert!(past.refusal.is_none());
        assert_eq!(
            files(&past),
            [("data.fgb", DataKind::FlatGeobuf, vec![0, 1, 2])]
        );
        assert_eq!(past.substitutions[0]["what"], "the Shapefile");
        let why = past.substitutions[0]["why"].as_str().unwrap();
        assert!(why.starts_with("It would hold a file of "), "{why}");
        assert!(
            why.ends_with(" bytes, more than the 2 GB its format can address."),
            "{why}"
        );
    }

    #[test]
    fn plans_excel_substitutions_for_rows_and_text_beyond_its_limits() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(&format!(
            "CREATE TABLE v (c0 VARCHAR, c1 DOUBLE); INSERT INTO v VALUES ('{}', 1), ('short', 2);",
            "é".repeat(16_384)
        ))
        .unwrap();
        let column = |id: &str, name: &str, kind| OutColumn {
            id: id.into(),
            name: name.into(),
            unit: None,
            typ: if kind == Kind::String {
                "string"
            } else {
                "number"
            }
            .into(),
            kind,
            role: "text".into(),
        };
        let columns = [
            column("c0", "note", Kind::String),
            column("c1", "rate", Kind::Number),
        ];
        let spatial = Spatial::default();
        let plan = |rows| {
            let output = Output {
                view: "v",
                columns: &columns,
                rows,
                spatial: &spatial,
                steps: &[],
            };
            plan_export(&conn, &output, "excel").unwrap()
        };
        // 16,384 two-byte characters are 32,768 bytes but only 16,384 UTF-16 units: they fit.
        let fits = plan(2);
        assert!(fits.substitutions.is_empty());
        assert_eq!(files(&fits), [("data.xlsx", DataKind::Xlsx, vec![0, 1])]);
        conn.execute_batch(&format!(
            "INSERT INTO v VALUES ('{}', 3)",
            "x".repeat(32_768)
        ))
        .unwrap();
        let long = plan(3);
        assert_eq!(long.substitutions[0]["what"], "the column note");
        assert_eq!(
            files(&long),
            [
                ("data.xlsx", DataKind::Xlsx, vec![1]),
                ("data-long-text.csv", DataKind::Csv, vec![0])
            ]
        );
        let many = plan(1_048_576);
        assert_eq!(many.substitutions[0]["what"], "1048576 data rows");
        assert_eq!(
            many.substitutions[0]["why"],
            "An Excel sheet holds at most 1048575 data rows below its header."
        );
        assert_eq!(
            files(&many),
            [
                ("data.csv", DataKind::Csv, vec![0, 1]),
                ("data.xlsx", DataKind::Xlsx, vec![])
            ]
        );
    }

    #[test]
    fn writes_csv_records_as_the_typescript_writer() {
        let mut out = Vec::new();
        csv_record(
            &[
                "a,b".into(),
                "say \"hi\"".into(),
                "x\ny".into(),
                "plain".into(),
            ],
            false,
            &mut out,
        );
        csv_record(&[String::new()], false, &mut out);
        csv_record(&["\u{feff}x".into(), "y".into()], true, &mut out);
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "\"a,b\",\"say \"\"hi\"\"\",\"x\ny\",plain\r\n\"\"\r\n\"\u{feff}x\",y\r\n"
        );
    }

    #[test]
    fn neutralizes_formulas_reversibly() {
        for (text, written) in [
            ("=SUM(A1)", "'=SUM(A1)"),
            ("+1", "'+1"),
            ("-x", "'-x"),
            ("@cmd", "'@cmd"),
            ("\tx", "'\tx"),
            ("'=x", "''=x"),
            ("plain", "plain"),
            ("'quoted", "'quoted"),
            ("", ""),
        ] {
            assert_eq!(neutralize_formula(text.into()), written, "{text:?}");
            assert_eq!(restore_formula(written), text, "{written:?}");
        }
    }

    #[test]
    fn retypes_text_as_retype_text_does() {
        assert_eq!(retype_text("", Kind::Number), Some(Cell::Null));
        assert_eq!(retype_text("1e+21", Kind::Number), Some(Cell::Num(1e21)));
        assert_eq!(
            retype_text("0.30000000000000004", Kind::Number),
            Some(Cell::Num(0.1 + 0.2))
        );
        for bad in ["01", "1.", ".5", "+1", "1E5", "1,5"] {
            assert_eq!(retype_text(bad, Kind::Number), None, "{bad}");
        }
        assert_eq!(
            retype_text("2026-01-01", Kind::Date),
            Some(Cell::DateText("2026-01-01".into()))
        );
        assert_eq!(retype_text("2026-01-01T00:00:00Z", Kind::DateTime), None);
        assert_eq!(retype_text("True", Kind::Boolean), None);
    }

    #[test]
    fn reads_units_from_headers_and_makes_safe_names() {
        assert_eq!(
            parse_header("Pressure [kPa]"),
            ("Pressure".into(), Some("kPa".into()))
        );
        assert_eq!(parse_header("Choke"), ("Choke".into(), None));
        // As build.ts: the trailing dot goes after the trim, so the space before it stays.
        assert_eq!(safe_base("  well: daily/2026 . "), "well_ daily_2026 ");
        assert_eq!(safe_base("..."), "export");
        // Half a character is no name a file system takes.
        assert_eq!(safe_base(&format!("{}🛢", "n".repeat(79))), "n".repeat(79));
    }
}
