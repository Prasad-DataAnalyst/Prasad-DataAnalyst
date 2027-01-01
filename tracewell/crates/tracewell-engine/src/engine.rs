//! The native engine's state and protocol methods. Each change is an audit draft appended to the
//! hash-chained log, in the same format and with the same payloads as the TypeScript engine, so a
//! project's history means the same thing whichever engine wrote it.

use crate::audit::AuditLog;
use crate::canonical::{Halves, sha256_hex};
use crate::checks::{Change, CheckCtx, Col, summarize};
use crate::csv::Note;
use crate::detect::geometry_column_of;
use crate::error::{EngineError, Result, Text};
use crate::framing::{Incoming, write_message};
use crate::import::{
    EXCEPTIONS_SUFFIX, ImportPlan, import_plan, import_source, quote_ident, quote_text,
};
use crate::issues::{
    IssueState, Listed, matches, merge_check_run, occurrence_state, open_rows, sort, to_issue,
};
use crate::overrides::{Outcome, ReadEnv, original_file, override_of};
use crate::parse::Kind;
use crate::parse::Raw;
use crate::pause::{PAUSABLE_JOBS, Pause};
use crate::rules::{Draft, Installed, PackSet, Release, RowSet, find_rule};
use crate::steps::{Places, Resampled, StageColumn, Stages};
use crate::time::{Clock, IdSource, MS_PER_DAY, date_text, iso_from_millis};
use crate::tx;
use crate::units::UnitNames;
use duckdb::Connection;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

pub const ENGINE_NAME: &str = "tracewell-native";
/// The protocol this engine speaks (engine-api/protocol.ts); the parity suite holds the two equal.
pub const PROTOCOL_VERSION: &str = "0.55.0";

/// The most features one answer to getPlaces gives, and how many it gives when not asked.
const PLACES_MAX: u64 = 100_000;
const PLACES_DEFAULT: u64 = 50_000;
/// The finest level of the Web Mercator grid a density answer counts in (getDensity).
const DENSITY_LEVEL_MAX: u64 = 22;
/// The most columns one chart plots, and the spans its x range is divided into (getSeries).
const SERIES_MAX: usize = 6;
const SERIES_BUCKETS_MAX: usize = 4096;
const SERIES_BUCKETS_DEFAULT: usize = 1000;
const ROW_WINDOW_MAX: u64 = 1000;
const DISTINCT_CAP: i64 = 10_000;

pub struct Dataset {
    pub id: String,
    pub name: String,
    pub spec: Value,
    pub view: String,
    pub row_count: u64,
    pub assumptions: Vec<Value>,
    pub columns: Vec<(String, Kind)>,
    /// The reader's notes on the file (ragged rows, multi-row header, assumed encoding).
    pub notes: Vec<Note>,
    pub issues: Vec<IssueState>,
    /// The rule packs of the last check run, recorded in export manifests.
    pub check_packs: Vec<Value>,
    /// The working Parquet files: the typed rows and the source text of values that did not parse.
    pub rows_file: PathBuf,
    pub exceptions_file: PathBuf,
    /// The `source.add` entry that imported it, which a project file's cache names.
    pub source_seq: u64,
    /// Rows the user excluded; the working view leaves them out.
    pub excluded: RowSet,
    /// Each rows.exclude entry still in force, with the rows it excluded, ascending. A row is
    /// excluded by exactly one entry.
    pub exclusions: Vec<(u64, Vec<u64>)>,
    /// Cell edits by (column, row): the value and the entry that set it (the Overlay).
    pub edits: BTreeMap<(String, u64), (Value, u64)>,
    /// The steps applied, in order, each with its `id` and `seq`.
    pub steps: Vec<Value>,
    /// Rows in the output view, counted when the views are installed.
    pub output_rows: u64,
    /// The recipe last run on the dataset (FR-RCP-02): id, name, version, baseline and export.
    pub recipe: Value,
    /// An override has read the original again, so the working files no longer hold what the
    /// `source.add` entry imported, and a project file keeps no cache of them.
    pub reread: bool,
    /// What each join step read of its other dataset, kept as a table of keys and values.
    pub joins: crate::join::Joins,
    /// The contract the dataset works to (FR-CNV-02), or None for the project's conventions.
    pub contract: Option<String>,
    /// The site and asset the project tree shows the dataset under (FR-PRJ-05), `{ site, asset }`
    /// with a null asset for one at the site itself; None for no site.
    pub place: Option<Value>,
    /// What the dataset is to a methane reconciliation (FR-MET-02), `{ kind, site, asset, source,
    /// technology }`; None for no methane role.
    pub methane_role: Option<Value>,
}

impl Dataset {
    fn exceptions_view(&self) -> String {
        format!("{}{EXCEPTIONS_SUFFIX}", self.view)
    }

    /// The view of every row, excluded ones included, for looking rows up by ID.
    fn all_view(&self) -> String {
        format!("{}__all", self.view)
    }

    fn all_exceptions_view(&self) -> String {
        format!("{}__all{EXCEPTIONS_SUFFIX}", self.view)
    }

    /// Rows in the working view: all but the excluded ones.
    pub(crate) fn visible_rows(&self) -> u64 {
        self.row_count - self.excluded.count()
    }

    /// Whether a check run has been recorded for it, so a change runs the checks again.
    fn checked(&self) -> bool {
        !self.check_packs.is_empty()
    }

    /// The rows.exclude entry that excluded a row.
    fn excluded_by(&self, row: u64) -> Option<u64> {
        self.exclusions
            .iter()
            .find(|(_, rows)| rows.binary_search(&row).is_ok())
            .map(|(seq, _)| *seq)
    }

    /// The row ID at visible position `i` of the working view.
    fn row_at(&self, i: u64) -> u64 {
        let mut r = i;
        for e in self.excluded.iter() {
            if e > r {
                break;
            }
            r += 1;
        }
        r
    }

    /// The columns of the working view, as the checks see them: converted columns in place.
    fn check_columns(&self) -> Vec<Col> {
        self.stages()
            .map(|st| st.working)
            .unwrap_or_else(|_| self.base_columns())
            .iter()
            .map(|c| Col::from_schema(&c.schema, c.kind))
            .collect()
    }

    /// The columns the import planned, with how each is stored.
    pub(crate) fn base_columns(&self) -> Vec<StageColumn> {
        self.spec["columns"]
            .as_array()
            .into_iter()
            .flatten()
            .zip(&self.columns)
            .map(|(c, (_, kind))| StageColumn {
                schema: c.clone(),
                kind: *kind,
            })
            .collect()
    }

    /// The working and output views' columns after the steps.
    pub(crate) fn stages(&self) -> Result<Stages> {
        crate::steps::build(
            &self.base_columns(),
            &self.steps,
            &Places::of(&self.spec),
            &self.joins,
        )
    }

    /// A column of the working stage, hidden or not, read from the file or made by a step
    /// (decision D-50); None when it has none of that ID.
    pub(crate) fn working_column(&self, id: &str) -> Option<StageColumn> {
        self.stages().ok()?.every.into_iter().find(|c| c.id() == id)
    }

    /// The places of the working view, which a transformation moves to another CRS.
    fn places(&self) -> Places {
        self.stages()
            .map(|st| st.places)
            .unwrap_or_else(|_| Places::of(&self.spec))
    }

    /// The view of the output stage: the working view less the rows the filters drop, or the
    /// table of periods a resample makes of them.
    pub(crate) fn out_view(&self) -> String {
        format!("{}__out", self.view)
    }

    /// The table of a resampled output's periods, which the output view reads.
    fn resampled_table(&self) -> String {
        format!("{}__rs", self.view)
    }

    /// Whether the last step resamples the output, which is then a table of periods (D-20).
    pub(crate) fn resampled(&self) -> bool {
        self.steps.iter().any(|s| s["kind"] == "resample")
    }

    /// Whether reading the working view in row order needs ORDER BY: it joins cell edits, or a step
    /// reads across rows, series by series.
    fn working_ordered(&self) -> bool {
        let across = |s: &Value| s["kind"] == "local_time" || s["kind"] == "boil_off";
        !self.edits.is_empty() || self.steps.iter().any(across)
    }

    /// Whether reading the output view in row order needs ORDER BY: the working view does, or it
    /// reads the table of a resample's periods.
    pub(crate) fn out_ordered(&self) -> bool {
        self.working_ordered() || self.resampled()
    }
}

/// The column a column comes from: itself, or the source its conversions start from (rootColumn).
fn root_of(stages: &Stages, id: &str) -> String {
    let mut id = id.to_string();
    while let Some(from) = stages
        .every
        .iter()
        .find(|c| c.id() == id)
        .and_then(StageColumn::derived_from)
    {
        id = from.to_string();
    }
    id
}

/// A dataset schema's `source` (schemaFor): the file, its format and, for a workbook its sheet,
/// the table's first column when it is not A and the sheets read as one (workbookSource), for JSON
/// its layout.
fn source_of(spec: &Value) -> Value {
    let mut source = json!({ "fileId": spec["fileId"], "fileName": spec["fileName"], "format": spec["options"]["format"] });
    if spec["options"]["format"] == "xlsx" {
        let x = &spec["options"]["xlsx"];
        source["sheet"] = x["sheet"].clone();
        let first = x["firstCol"].as_i64().unwrap_or(0);
        if first > 0 {
            source["firstCol"] = x["firstCol"].clone();
        }
        if let Some(sheets) = x.get("sheets") {
            let mut stack = json!({
                "sheets": sheets,
                "column": x["lastCol"].as_i64().unwrap_or(0) - first + 1,
            });
            if let Some(cell) = spec["detections"]["reportDate"]["value"].as_str() {
                stack["cell"] = json!(cell);
            }
            source["stack"] = stack;
        }
    }
    if spec["options"]["format"] == "json" {
        source["layout"] = spec["options"]["json"]["layout"].clone();
    }
    source
}

/// A sheet name as a spreadsheet formula writes it: quoted, apostrophes doubled, unless it is a
/// plain word.
fn sheet_ref(name: &str) -> String {
    let mut chars = name.chars();
    let plain = chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.');
    if plain {
        name.to_string()
    } else {
        format!("'{}'", name.replace('\'', "''"))
    }
}

/// A row's or a cell's source locator (locator.ts): 'line 4, field 3' for delimited text,
/// 'Sheet1!C17' for workbooks (the column's source index read as its sheet column), 'record 12,
/// key "rate"' for JSON, 'row 4, column "rate"' for Parquet and 'feature 7, property "rate"' or
/// 'feature 7, geometry' for GeoJSON, columns named as the file names them.
fn locator(spec: &Value, loc: i64, column: Option<&Value>) -> String {
    locator_text(spec, loc, column).text
}

/// The locator with its template and values, for the interface to translate (locatorText). A
/// workbook cell's reference, such as Sheet1!C17, reads the same in every language and is its own
/// value.
fn locator_text(spec: &Value, loc: i64, column: Option<&Value>) -> crate::error::Text {
    let source_name = |c: &Value| {
        c["sourceHeader"][0]
            .as_str()
            .or(c["name"].as_str())
            .unwrap_or("")
            .to_string()
    };
    let quoted = |c: &Value| serde_json::to_string(&source_name(c)).unwrap_or_default();
    let is_geometry =
        |c: &Value| c["id"].as_str().is_some() && c["id"].as_str() == geometry_column_of(spec);
    let lines = spec["options"]["json"]["layout"] == "lines";
    match (spec["options"]["format"].as_str(), column) {
        (Some("xlsx"), c) => {
            // Sheets read as one locate a row by the sheet's position among them (D-48).
            let x = &spec["options"]["xlsx"];
            let stack = x["sheets"].as_array();
            let stride = crate::xlsx::SHEET_ROW_STRIDE as i64;
            let (k, row) = match stack {
                Some(_) => (loc.div_euclid(stride), loc % stride),
                None => (0, loc),
            };
            let name = stack
                .and_then(|s| usize::try_from(k).ok().and_then(|k| s.get(k)))
                .and_then(Value::as_str)
                .or(x["sheet"].as_str())
                .unwrap_or("Sheet1");
            let sheet = sheet_ref(name);
            let Some(c) = c else {
                return tx!("{} row {}", sheet, row);
            };
            let first = x["firstCol"].as_i64().unwrap_or(0);
            let index = c["sourceIndex"].as_i64().unwrap_or(0);
            if stack.is_some() && index == x["lastCol"].as_i64().unwrap_or(0) - first + 1 {
                // The added column: the cell the sheet's date came from, or the sheet its name names.
                return crate::error::Text::verbatim(
                    match spec["detections"]["reportDate"]["value"].as_str() {
                        Some(cell) => format!("{sheet}!{cell}"),
                        None => sheet,
                    },
                );
            }
            crate::error::Text::verbatim(format!(
                "{sheet}!{}{row}",
                crate::xlsx::column_name((first + index) as u32)
            ))
        }
        (Some("json"), None) if lines => tx!("line {}", loc),
        (Some("json"), None) => tx!("record {}", loc),
        (Some("json"), Some(c)) if lines => tx!("line {}, key {}", loc, quoted(c)),
        (Some("json"), Some(c)) => tx!("record {}, key {}", loc, quoted(c)),
        (Some("parquet"), None) => tx!("row {}", loc),
        (Some("parquet"), Some(c)) => tx!("row {}, column {}", loc, quoted(c)),
        (Some("geotiff"), c) => {
            let loc = loc.max(0) as u64;
            let row = loc / crate::geotiff::GEOTIFF_ROW_STRIDE;
            let col = loc % crate::geotiff::GEOTIFF_ROW_STRIDE;
            match c.map(source_name) {
                None => tx!("cell at row {}, column {}", row, col),
                // A band by number, else what the reader computed (row, column, coordinates).
                Some(name) => match name
                    .strip_prefix("band_")
                    .filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                {
                    Some(n) => tx!("cell at row {}, column {}, band {}", row, col, n),
                    None => tx!("cell at row {}, column {}, {}", row, col, name),
                },
            }
        }
        (Some("geopackage"), None) => tx!("feature {}", loc),
        (Some("geopackage"), Some(c)) if is_geometry(c) => tx!("feature {}, geometry", loc),
        (Some("geopackage"), Some(c)) => tx!("feature {}, field {}", loc, quoted(c)),
        (Some("shapefile"), None) => tx!("record {}", loc),
        (Some("shapefile"), Some(c)) if is_geometry(c) => tx!("record {}, geometry", loc),
        (Some("shapefile"), Some(c)) => tx!("record {}, field {}", loc, quoted(c)),
        (Some("kml"), None) => tx!("placemark {}", loc),
        (Some("kml"), Some(c)) if is_geometry(c) => tx!("placemark {}, geometry", loc),
        (Some("kml"), Some(c)) => tx!("placemark {}, field {}", loc, quoted(c)),
        (Some("geojson" | "flatgeobuf"), None) => tx!("feature {}", loc),
        (Some("geojson" | "flatgeobuf"), Some(c)) if is_geometry(c) => {
            tx!("feature {}, geometry", loc)
        }
        (Some("geojson" | "flatgeobuf"), Some(c)) => {
            tx!("feature {}, property {}", loc, quoted(c))
        }
        (_, None) => tx!("line {}", loc),
        (_, Some(c)) => tx!(
            "line {}, field {}",
            loc,
            c["sourceIndex"].as_u64().unwrap_or(0) + 1
        ),
    }
}

/// A job's progress (JobProgress): its phase in English and, beside it, its template and values
/// (`phase`, `phaseText`), the work done, the total when known, and the unit.
fn job_progress(phase: &Text, done: u64, total: Option<u64>, unit: &str) -> Value {
    let mut p = json!({});
    phase.put(&mut p, "phase");
    p["done"] = json!(done);
    if let Some(total) = total {
        p["total"] = json!(total);
    }
    p["unit"] = json!(unit);
    p
}

/// Columns as an export or a digest takes them.
fn out_columns(cols: &[StageColumn]) -> Vec<crate::export::OutColumn> {
    cols.iter()
        .map(|c| crate::export::OutColumn {
            id: c.id().to_string(),
            name: c.schema["name"].as_str().unwrap_or_default().to_string(),
            unit: c.schema["unit"]["value"].as_str().map(String::from),
            typ: c.schema["type"]["value"]
                .as_str()
                .unwrap_or_default()
                .to_string(),
            kind: c.kind,
            role: c.schema["role"]["value"]
                .as_str()
                .unwrap_or_default()
                .to_string(),
        })
        .collect()
}

pub struct Project {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub profile: Value,
    pub unit_system: String,
    pub log: AuditLog,
    pub datasets: Vec<Dataset>,
    pub originals: Vec<Value>,
    pub next_dataset: u64,
    /// Records of the packages exported and verified.
    pub exports: Vec<Value>,
    /// Where each original's bytes are, by file ID, for saving them into the project file.
    pub original_paths: HashMap<String, crate::project::OriginalSource>,
    pub last_saved_at: Option<String>,
    /// Set when an opened project failed an integrity check: it can be read, not changed.
    pub read_only: bool,
    /// The project area as the last project.area entry set it: null or [west, south, east, north].
    pub project_area: Value,
    /// The conventions as the last project.conventions entry set them (conventions.rs).
    pub conventions: Value,
    /// The project's contracts, `{ name, conventions }`, in the order they were added (FR-CNV-02).
    pub contracts: Vec<Value>,
    /// The project's methane technology library: the built-in one as project.technology entries
    /// changed it (FR-MET-01, methane.rs).
    pub technologies: Vec<Value>,
    /// How the methane reconciliation is run, as the last project.reconciliation entry set it, or
    /// null (FR-MET-04 to FR-MET-07, reconcile.rs).
    pub reconciliation: Value,
    /// The investigations of sites' gaps, as project.investigation entries recorded them, in the
    /// order of the sites' UTF-16 code units (FR-MET-09, reconcile.rs).
    pub investigations: Vec<Value>,
    /// How measurements are attributed to equipment, as the last project.attribution entry set
    /// it, or null (FR-MET-03, attribution.rs).
    pub attribution: Value,
    /// The packs check runs use: the built-in ones, then those rulepack.install entries installed.
    pub packs: PackSet,
    /// The canonical JSON of every pack version installed, by SHA-256, so that a project file can
    /// store the packs its check runs used (project-io.ts packJson).
    pub pack_texts: HashMap<String, String>,
    /// Entries an entry.revert has undone.
    pub reverted: HashSet<u64>,
    /// Step IDs are numbered per project: 's1', 's2', ...
    pub next_step: u64,
    /// Findings about the project file when it was opened or recovered: one issue of the system
    /// rule pack per failed integrity rule (TW-PRJ-001 to TW-PRJ-004), listed with the issues.
    pub system_issues: Vec<Draft>,
}

/// The project area as the checks take it.
fn area_of(v: &Value) -> Option<[f64; 4]> {
    let a = v.as_array()?;
    Some([
        a.first()?.as_f64()?,
        a.get(1)?.as_f64()?,
        a.get(2)?.as_f64()?,
        a.get(3)?.as_f64()?,
    ])
}

pub struct Engine {
    pub conn: Connection,
    pub workdir: PathBuf,
    pub clock: Box<dyn Clock>,
    pub ids: Box<dyn IdSource>,
    pub version: String,
    pub memory_limit: u64,
    /// Worker threads for parsing; DuckDB has its own setting.
    pub threads: usize,
    /// The registered owner of this copy, recorded in every export manifest.
    pub owner: String,
    pub project: Option<Project>,
    jobs: HashMap<String, Value>,
    /// Bytes a finished job hands back with its result (a small export package).
    pub job_bytes: HashMap<String, Vec<u8>>,
    cancels: HashMap<String, Arc<AtomicBool>>,
    /// Each job's pause and kind (NFR-05, SAD decision D-33).
    pauses: HashMap<String, Arc<Pause>>,
    job_kinds: HashMap<String, &'static str>,
    next_job: u64,
    /// The file that keeps the user's mapping templates (FR-IMP-06), beside the engine rather than
    /// in a project.
    pub templates: PathBuf,
    /// Bytes the current call hands back with its answer, under `bytes` (a saved recipe).
    pub reply_bytes: Option<Vec<u8>>,
    /// This session's recovery journal (FR-PRJ-03); nothing is journalled without one.
    pub journal: Option<crate::recovery::Journal>,
    /// The administrator's rule-pack policy file (FR-RUL-04), read at each install.
    pub policy: Option<PathBuf>,
    /// Who is working in this session (FR-AUD-03): set by setProfile, or by creating a project.
    pub user: Option<Value>,
}

/// What every thread shares: the engine behind a lock, and the output stream behind another, so
/// a job can report progress while a call is being answered.
pub struct Shared {
    pub engine: Mutex<Engine>,
    pub out: Mutex<Box<dyn Write + Send>>,
}

impl Shared {
    pub fn send(&self, msg: &Value) {
        if let Ok(mut w) = self.out.lock() {
            // A closed output means the client has gone; there is nobody left to tell.
            let _ = write_message(&mut *w, msg);
        }
    }

    /// Sends an escaped message carrying byte frames.
    pub fn send_framed(&self, escaped: &Value, frames: &[&[u8]]) {
        if let Ok(mut w) = self.out.lock() {
            let _ = crate::framing::write_with_frames(&mut *w, escaped, frames);
        }
    }

    pub fn event(&self, event: Value) {
        self.send(&json!({ "kind": "event", "event": event }));
    }
}

fn user_actor(profile: &Value) -> Value {
    json!({ "kind": "user", "profileId": profile["id"], "name": profile["name"], "role": profile["role"] })
}

fn draft(action: &str, target: Value) -> Map<String, Value> {
    let mut d = Map::new();
    d.insert("action".into(), Value::String(action.into()));
    d.insert("target".into(), target);
    d
}

/// A request's member as a refusal quotes it: JSON as JavaScript writes it, or `undefined` when
/// the member is missing.
fn quoted(v: Option<&Value>) -> String {
    v.map_or_else(|| "undefined".to_string(), crate::canonical::stringify)
}

/// The span of `buckets` equal spans of [lo, lo + span] that holds v (bucketOf in series.ts); the
/// last holds the upper end.
fn bucket_of(v: f64, lo: f64, span: f64, buckets: usize) -> usize {
    let f = (v - lo) / span * buckets as f64;
    if !(f >= 0.0) {
        return 0;
    }
    if f >= (buckets - 1) as f64 {
        return buckets - 1;
    }
    f.floor() as usize
}

/// Positions, in x order, of the numbers a chart's column keeps: all of them, or each span's
/// first, least, greatest and last (kept in series.ts).
fn series_kept(
    ys: &[f64],
    xs: &[f64],
    order: &[usize],
    present: usize,
    buckets: usize,
    (lo, hi): (f64, f64),
) -> Vec<usize> {
    let mut keep = Vec::new();
    if present <= 4 * buckets {
        keep.extend((0..order.len()).filter(|&p| !ys[order[p]].is_nan()));
        return keep;
    }
    let span = hi - lo;
    let mut bucket: Option<usize> = None;
    let (mut first, mut last, mut least, mut most) = (0, 0, 0, 0);
    let flush = |keep: &mut Vec<usize>, picked: [usize; 4]| {
        let mut picked = picked.to_vec();
        picked.sort_unstable();
        picked.dedup();
        keep.extend(picked);
    };
    for (p, &i) in order.iter().enumerate() {
        let v = ys[i];
        if v.is_nan() {
            continue;
        }
        let b = bucket_of(xs[i], lo, span, buckets);
        if bucket != Some(b) {
            if bucket.is_some() {
                flush(&mut keep, [first, least, most, last]);
            }
            bucket = Some(b);
            (first, last, least, most) = (p, p, p, p);
            continue;
        }
        last = p;
        if v < ys[order[least]] {
            least = p;
        }
        if v > ys[order[most]] {
            most = p;
        }
    }
    if bucket.is_some() {
        flush(&mut keep, [first, least, most, last]);
    }
    keep
}

/// One plotted column (line in series.ts), and whether it kept fewer points than it has numbers.
fn series_line(
    c: &StageColumn,
    ys: &[f64],
    xs: &[f64],
    rids: &[i64],
    order: &[usize],
    buckets: usize,
    domain: Option<(f64, f64)>,
) -> (Value, bool) {
    let missing = order.iter().filter(|&&i| ys[i].is_nan()).count();
    let present = order.len() - missing;
    let keep = domain.map_or_else(Vec::new, |d| {
        series_kept(ys, xs, order, present, buckets, d)
    });
    // A break before a kept point when a matched row with no number lies between it and the one before.
    let mut breaks = Vec::new();
    let (mut nulls, mut before, mut k) = (0usize, 0usize, 0usize);
    for (p, &i) in order.iter().enumerate() {
        if k >= keep.len() {
            break;
        }
        if p == keep[k] {
            if k > 0 && nulls > before {
                breaks.push(k);
            }
            before = nulls;
            k += 1;
        }
        if ys[i].is_nan() {
            nulls += 1;
        }
    }
    let line = json!({
        "columnId": c.id(),
        "name": c.name(),
        "unit": c.schema["unit"]["value"],
        "missing": missing,
        "x": keep.iter().map(|&p| xs[order[p]]).collect::<Vec<f64>>(),
        "y": keep.iter().map(|&p| ys[order[p]]).collect::<Vec<f64>>(),
        "rowIds": keep.iter().map(|&p| rids[order[p]]).collect::<Vec<i64>>(),
        "breaks": breaks,
    });
    (line, keep.len() < present)
}

fn count(v: &Value, name: &str, default: u64, max: u64) -> Result<u64> {
    match v {
        Value::Null => Ok(default),
        Value::Number(n) => match n.as_f64() {
            Some(x) if x >= 0.0 && x.fract() == 0.0 && x <= max as f64 => Ok(x as u64),
            _ => Err(EngineError::invalid(
                tx!(
                    "{} must be a whole number from 0 to {}; it was {}.",
                    name,
                    max,
                    n
                ),
                tx!("Pass a valid {}.", name),
            )),
        },
        other => Err(EngineError::invalid(
            tx!("{} must be a whole number; it was {}.", name, other),
            tx!("Pass a valid {}.", name),
        )),
    }
}

/// The box of a request (requireBox): [west, south, east, north] of finite degrees with west ≤
/// east and south ≤ north, or None when the request has none.
fn require_box(q: &Value) -> Result<Option<[f64; 4]>> {
    let Some(v) = q.get("bbox") else {
        return Ok(None);
    };
    let b: Option<Vec<f64>> = v
        .as_array()
        .filter(|a| a.len() == 4)
        .and_then(|a| a.iter().map(Value::as_f64).collect());
    match b {
        Some(b) if b.iter().all(|x| x.is_finite()) && b[0] <= b[2] && b[1] <= b[3] => {
            Ok(Some([b[0], b[1], b[2], b[3]]))
        }
        _ => Err(EngineError::invalid(
            tx!(
                "The box must be four finite numbers [west, south, east, north] with west ≤ east and south ≤ north; it was {}.",
                crate::canonical::stringify(v)
            ),
            tx!(
                "Pass the box as WGS 84 longitude and latitude, from west to east and south to north."
            ),
        )),
    }
}

/// 'well data.csv' → 'well data', as the TypeScript datasetNameFor.
fn dataset_name_for(file_name: &str) -> String {
    let base = file_name.rsplit(['/', '\\']).next().unwrap_or(file_name);
    let stem = match base.rfind('.') {
        Some(i) if i > 0 => &base[..i],
        _ => base,
    }
    .trim();
    if stem.is_empty() {
        "dataset".into()
    } else {
        stem.into()
    }
}

fn assumed(c: &Value) -> bool {
    ["type", "role", "unit", "nullMarkers"]
        .iter()
        .any(|k| c[k]["assumed"].as_bool() == Some(true))
}

impl Engine {
    pub fn new(
        conn: Connection,
        workdir: PathBuf,
        clock: Box<dyn Clock>,
        ids: Box<dyn IdSource>,
        memory_limit: u64,
        threads: usize,
        owner: String,
    ) -> Self {
        Engine {
            conn,
            workdir,
            clock,
            ids,
            version: env!("CARGO_PKG_VERSION").into(),
            memory_limit,
            threads,
            owner,
            project: None,
            jobs: HashMap::new(),
            job_bytes: HashMap::new(),
            cancels: HashMap::new(),
            pauses: HashMap::new(),
            job_kinds: HashMap::new(),
            next_job: 1,
            templates: PathBuf::from("mapping-templates.json"),
            reply_bytes: None,
            journal: None,
            policy: None,
            user: None,
        }
    }

    /// Validates a decision, appends its entry and applies it. An override reads the file again
    /// before its entry is appended, so a file that cannot be read that way leaves no entry behind.
    /// When it read the file into other rows, the entry keeps the columns as they were planned (SAD
    /// decision D-53).
    fn commit_decision(&mut self, d: &Value) -> Result<Value> {
        let mut draft = decision_draft(&self.conn, self.writable()?, d)?;
        let prepared = self.prepare_override(&draft)?;
        if let Some(o) = prepared.as_ref().filter(|o| o.rows_change) {
            let payload = draft.entry("payload").or_insert_with(|| json!({}));
            payload["spec"] = o.spec.clone();
        }
        let entry = self.append(draft, None)?;
        let reverted = self
            .project()?
            .log
            .entries()
            .iter()
            .find(|e| entry["action"] == "entry.revert" && e["seq"] == entry["target"]["seq"])
            .cloned();
        let Engine {
            conn,
            project,
            workdir,
            threads,
            ..
        } = self;
        let p = project.as_mut().ok_or_else(|| {
            EngineError::internal(tx!("The project disappeared during the decision."))
        })?;
        let env = ReadEnv {
            workdir,
            threads: *threads,
        };
        apply_decision(
            conn,
            p,
            &entry,
            reverted.as_ref(),
            &|_, _| false,
            &env,
            prepared,
        )?;
        Ok(entry)
    }

    /// What an override draft, or the revert of one, makes of its dataset, worked out before the
    /// entry is appended (commitDraft); None for any other draft.
    fn prepare_override(&self, draft: &Map<String, Value>) -> Result<Option<Outcome>> {
        let p = self.project()?;
        let e = Value::Object(draft.clone());
        let reverted = if e["action"] == "entry.revert" {
            p.log
                .entries()
                .iter()
                .find(|x| x["seq"] == e["target"]["seq"])
        } else {
            None
        };
        if override_of(&e, reverted).is_none() {
            return Ok(None);
        }
        let env = ReadEnv {
            workdir: &self.workdir,
            threads: self.threads,
        };
        let seq = p.log.head().0 + 1;
        override_outcome(&self.conn, p, &e, reverted, &env, seq, UnitNames::Current).map(Some)
    }

    pub(crate) fn project(&self) -> Result<&Project> {
        self.project.as_ref().ok_or_else(|| {
            EngineError::not_found(
                tx!("No project is open."),
                tx!("Create a new project or open a .twp project file."),
            )
        })
    }

    /// The profile at work: the one set for the session, else the project's creator.
    fn acting(&self) -> Option<&Value> {
        self.user
            .as_ref()
            .or_else(|| self.project.as_ref().map(|p| &p.profile))
    }

    /// Refuses an operation the role of the profile at work may not do (FR-AUD-03).
    pub fn allow(&self, op: &str) -> Result<()> {
        match self.acting().and_then(|p| crate::roles::refusal(p, op)) {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    /// Sets who is working (setProfile, FR-AUD-03). Protocol 0.12.
    pub fn set_profile(&mut self, profile: &Value) -> Result<bool> {
        self.user = Some(crate::roles::checked_profile(profile)?);
        Ok(self.project.is_some())
    }

    /// The open project, unless it opened read-only.
    fn writable(&self) -> Result<&Project> {
        let p = self.project()?;
        if p.read_only {
            return Err(EngineError::new(
                "READ_ONLY_PROJECT",
                tx!(
                    "This project opened read-only because its integrity checks failed, so it cannot be changed."
                ),
                tx!(
                    "Review the Open report and the project issues. To continue working, import the original files into a new project."
                ),
            ));
        }
        Ok(p)
    }

    pub(crate) fn dataset(&self, id: &Value) -> Result<&Dataset> {
        let id = id.as_str().unwrap_or("");
        self.project()?
            .datasets
            .iter()
            .find(|d| d.id == id)
            .ok_or_else(|| {
                EngineError::not_found(
                    tx!("There is no dataset {} in this project.", id),
                    tx!("Choose a listed dataset."),
                )
            })
    }

    fn append(&mut self, d: Map<String, Value>, actor: Option<Value>) -> Result<Value> {
        let at = self.clock.now_iso();
        let p = self.project.as_mut().ok_or_else(|| {
            EngineError::not_found(
                tx!("No project is open."),
                tx!("Create a new project first."),
            )
        })?;
        let actor = actor.unwrap_or_else(|| user_actor(self.user.as_ref().unwrap_or(&p.profile)));
        Ok(p.log.append(d, at, actor))
    }

    pub fn hello(&self) -> Value {
        json!({
            "name": ENGINE_NAME,
            "version": self.version,
            "protocol": PROTOCOL_VERSION,
            "capabilities": {
                "formats": ["csv", "tsv", "xlsx", "geojson", "json", "parquet", "flatgeobuf", "kml", "shapefile", "geopackage", "geotiff"],
                "exportProfiles": crate::export::NATIVE_PROFILES,
                "memoryBudgetBytes": self.memory_limit,
                "spillToDisk": true,
                "crsTransform": true,
            }
        })
    }

    pub fn new_project(&mut self, o: &Value) -> Result<Value> {
        let name = o["name"].as_str().map(str::trim).unwrap_or("");
        if name.is_empty() || name.chars().count() > 200 {
            return Err(EngineError::invalid(
                tx!("A project name must be text of 1 to 200 characters."),
                tx!("Type a name for the project."),
            ));
        }
        let profile = crate::roles::checked_profile(&o["profile"])?;
        let unit_system = o["unitSystem"].as_str().unwrap_or("SI");
        if unit_system != "SI" && unit_system != "Oilfield" {
            return Err(EngineError::invalid(
                tx!("The unit system {} is not supported.", unit_system),
                tx!("Choose SI or Oilfield."),
            ));
        }
        // Only an Analyst creates projects (FR-AUD-03).
        if let Some(e) = crate::roles::refusal(&profile, "create_project") {
            return Err(e);
        }
        self.user = Some(profile.clone());
        let id = self.ids.new_project_id();
        self.project = Some(Project {
            id: id.clone(),
            name: name.into(),
            created_at: String::new(),
            profile: profile.clone(),
            unit_system: unit_system.into(),
            log: AuditLog::new(&id),
            datasets: Vec::new(),
            originals: Vec::new(),
            next_dataset: 1,
            exports: Vec::new(),
            original_paths: HashMap::new(),
            last_saved_at: None,
            read_only: false,
            project_area: Value::Null,
            conventions: crate::conventions::none(),
            contracts: Vec::new(),
            technologies: crate::methane::defaults(),
            reconciliation: Value::Null,
            investigations: Vec::new(),
            attribution: Value::Null,
            packs: PackSet::latest(),
            pack_texts: HashMap::new(),
            reverted: HashSet::new(),
            next_step: 1,
            system_issues: Vec::new(),
        });
        let mut d = draft("project.create", json!({}));
        d.insert(
            "new".into(),
            json!({ "name": name, "unitSystem": unit_system }),
        );
        // The releases of the built-in packs the project runs (SAD decision D-47).
        let releases = references(crate::rules::latest_releases().as_slice());
        d.insert(
            "payload".into(),
            json!({ "profile": profile, "rulePacks": releases }),
        );
        let entry = self.append(d, None)?;
        if let Some(p) = self.project.as_mut() {
            p.created_at = entry["at"].as_str().unwrap_or_default().into();
        }
        std::fs::create_dir_all(self.workdir.join(&id))?;
        self.journal_now();
        self.summary()
    }

    fn dataset_summary(d: &Dataset, sign_offs: &[Value]) -> Value {
        json!({
            "id": d.id,
            "name": d.name,
            "source": source_of(&d.spec),
            "rowCount": d.row_count,
            "outputRowCount": d.output_rows,
            "columnCount": d.stages().map_or(d.columns.len(), |s| s.working.len()),
            "assumptions": d.assumptions.len(),
            "partial": false,
            "steps": d.steps,
            "signOffs": sign_offs,
            "contract": d.contract,
            "place": d.place,
            "methaneRole": d.methane_role,
        })
    }

    pub fn summary(&self) -> Result<Value> {
        let p = self.project()?;
        let (seq, hash) = p.log.head();
        let sign_offs = crate::roles::sign_offs(p.log.entries());
        Ok(json!({
            "id": p.id,
            "name": p.name,
            "createdAt": p.created_at,
            "profile": p.profile,
            "user": self.user.as_ref().unwrap_or(&p.profile),
            "unitSystem": p.unit_system,
            "projectArea": p.project_area,
            "conventions": p.conventions,
            "contracts": p.contracts,
            "builtinPacks": references(p.packs.builtin()),
            "newerBuiltinPacks": references(p.packs.newer_builtin().as_slice()),
            "installedPacks": p.packs.installed().map(|i| i.info.clone()).collect::<Vec<_>>(),
            "methane": crate::methane::summary(
                &p.technologies,
                &p.reconciliation,
                &p.investigations,
                &p.attribution,
            ),
            "readOnly": p.read_only,
            "dirty": p.log.entries().last().is_some_and(|e| e["action"] != "project.save"),
            "lastSavedAt": p.last_saved_at,
            "originals": p.originals,
            "datasets": p
                .datasets
                .iter()
                .map(|d| Self::dataset_summary(d, sign_offs.get(&d.id).map_or(&[], Vec::as_slice)))
                .collect::<Vec<_>>(),
            "exports": p.exports,
            "rulePacks": rule_packs_of(&p.log),
            "auditHead": { "seq": seq, "hash": hash },
        }))
    }

    pub fn schema(&self, dataset: &Value, stage: &Value) -> Result<Value> {
        let d = self.dataset(dataset)?;
        let output = match stage.as_str() {
            None | Some("working") if !stage.is_string() || stage == "working" => false,
            Some("output") => true,
            _ => {
                return Err(EngineError::invalid(
                    tx!(
                        "The stage {} does not exist.",
                        stage
                            .as_str()
                            .map_or_else(|| stage.to_string(), String::from)
                    ),
                    tx!("Ask for the 'working' or the 'output' stage."),
                ));
            }
        };
        let stages = d.stages()?;
        let (cols, places) = if output {
            (&stages.output, stages.output_places())
        } else {
            (&stages.working, stages.places.clone())
        };
        Ok(json!({
            "datasetId": d.id,
            "name": d.name,
            "source": source_of(&d.spec),
            "columns": cols.iter().map(|c| c.schema.clone()).collect::<Vec<_>>(),
            "crs": places.crs,
            "geometryColumn": places.geometry_column,
            "partial": false,
            "rowCount": if output { d.output_rows } else { d.visible_rows() },
        }))
    }

    pub(crate) fn cell(row: &duckdb::Row, i: usize, kind: Kind) -> Result<Value> {
        Ok(match kind {
            Kind::String => row
                .get::<_, Option<String>>(i)?
                .map_or(Value::Null, Value::String),
            Kind::Integer | Kind::Number => row
                .get::<_, Option<f64>>(i)?
                .map_or(Value::Null, |x| json!(x)),
            Kind::Boolean => row
                .get::<_, Option<bool>>(i)?
                .map_or(Value::Null, Value::Bool),
            Kind::Date => row
                .get::<_, Option<i32>>(i)?
                .map_or(Value::Null, |d| json!({ "date": date_text(d as i64) })),
            Kind::DateTime => row
                .get::<_, Option<i64>>(i)?
                .map_or(Value::Null, |t| json!({ "datetime": iso_from_millis(t) })),
            Kind::Geometry => row
                .get::<_, Option<String>>(i)?
                .map_or(Value::Null, |text| geometry_cell(&text)),
        })
    }

    /// Walks a stage's rows that have a place, in row order (walkPlaces): each row's geometry of
    /// a valid shape, or the point of its coordinate columns, transformed to WGS 84 longitude and
    /// latitude when the stage's CRS is another. Returns the stage's row count and what the walk
    /// found before any row: the CRS, the source and whether it transforms, or why not.
    pub(crate) fn walk_places(
        &self,
        q: &Value,
        visit: &mut dyn FnMut(i64, crate::json::J) -> Result<()>,
    ) -> Result<(String, u64, Value)> {
        use crate::steps::{Coordinates, coordinate_source};
        let d = self.dataset(&q["datasetId"])?;
        let stage = q["stage"].as_str().unwrap_or("");
        if stage != "working" && stage != "output" {
            return Err(EngineError::invalid(
                tx!("The stage {} does not exist.", stage),
                tx!("Ask for the 'working' or the 'output' stage."),
            ));
        }
        let stages = d.stages()?;
        let (cols, view, rows, places) = if stage == "output" {
            (
                &stages.output,
                d.out_view(),
                d.output_rows,
                stages.output_places(),
            )
        } else {
            (
                &stages.working,
                d.view.clone(),
                d.visible_rows(),
                stages.places.clone(),
            )
        };
        let crs = places.code().filter(|c| *c != "unknown").map(String::from);
        let id = d.id.clone();
        // Why nothing can be placed, and the fix, each with its template beside it (walkPlaces).
        let nothing = |reason: Text, fix: Text| {
            let mut unplaced = json!({});
            reason.put(&mut unplaced, "reason");
            fix.put(&mut unplaced, "fix");
            Ok((
                id.clone(),
                rows,
                json!({
                    "crs": crs,
                    "source": null,
                    "transformed": false,
                    "unplaced": unplaced,
                }),
            ))
        };
        let Some(code) = crs.as_deref() else {
            return nothing(
                tx!(
                    "The coordinate reference system of the data is not known, so its rows cannot be placed on the map."
                ),
                tx!("Set the coordinate reference system of the dataset first."),
            );
        };
        let Some(t) = crate::geodesy::Transformer::new(code, "EPSG:4326") else {
            return nothing(
                tx!(
                    "{} is not a coordinate reference system this edition can transform.",
                    code
                ),
                tx!("Choose a listed coordinate reference system."),
            );
        };
        let Some(src) = coordinate_source(cols, &places, t.from.geographic) else {
            return if t.from.geographic {
                nothing(
                    tx!(
                        "The data has no geometry column and no numeric latitude and longitude columns, so its rows cannot be placed on the map."
                    ),
                    tx!("Set the latitude and longitude roles on the coordinate columns first."),
                )
            } else {
                nothing(
                    tx!(
                        "The data has no geometry column and no numeric easting and northing columns, so its rows cannot be placed on the map."
                    ),
                    tx!("Set the easting and northing roles on the coordinate columns first."),
                )
            };
        };
        let (select, source) = match &src {
            Coordinates::Geometry(g) => (quote_ident(g.id()), json!({ "geometry": g.id() })),
            Coordinates::Pair(x, y) => (
                format!("{}, {}", quote_ident(x.id()), quote_ident(y.id())),
                json!({ "x": x.id(), "y": y.id() }),
            ),
        };
        let mut stmt = self.conn.prepare(&format!(
            "SELECT __rid, {select} FROM {} ORDER BY __rid",
            quote_ident(&view)
        ))?;
        let mut result = stmt.query([])?;
        while let Some(row) = result.next()? {
            use crate::json::J;
            let geometry = match &src {
                Coordinates::Geometry(_) => row
                    .get::<_, Option<String>>(1)?
                    .and_then(|text| crate::json::parse(&text).ok())
                    .filter(crate::geo::has_shape)
                    .and_then(|g| crate::geodesy::transform_geometry(&g, &t)),
                Coordinates::Pair(..) => {
                    match (row.get::<_, Option<f64>>(1)?, row.get::<_, Option<f64>>(2)?) {
                        (Some(x), Some(y)) => t.forward(x, y).map(|(lon, lat)| {
                            J::Obj(vec![
                                ("type".into(), J::Str("Point".into())),
                                ("coordinates".into(), J::Arr(vec![J::Num(lon), J::Num(lat)])),
                            ])
                        }),
                        _ => None,
                    }
                }
            };
            if let Some(g) = geometry {
                visit(row.get::<_, i64>(0)?, g)?;
            }
        }
        Ok((
            id,
            rows,
            json!({
                "crs": crs,
                "source": source,
                "transformed": !t.operations().is_empty(),
                "unplaced": null,
            }),
        ))
    }

    /// Where a stage's rows are, in WGS 84 longitude and latitude, for the map (getPlaces,
    /// placesOf): the first `limit` placed rows in row order, or with a box the first of those
    /// whose bounding box meets it.
    pub fn get_places(&self, q: &Value) -> Result<Value> {
        let limit = count(&q["limit"], "limit", PLACES_DEFAULT, PLACES_MAX)? as usize;
        let bbox = require_box(q)?;
        let mut features = Vec::new();
        let (mut placed, mut matched) = (0u64, 0u64);
        let (id, rows, placing) = self.walk_places(q, &mut |rid, g| {
            placed += 1;
            if let Some(b) = bbox {
                match crate::geo::wgs84_box(&g) {
                    Some(g) if !(g[2] < b[0] || g[0] > b[2] || g[3] < b[1] || g[1] > b[3]) => {}
                    _ => return Ok(()),
                }
            }
            matched += 1;
            if features.len() < limit {
                let geometry = serde_json::from_str::<Value>(&crate::json::stringify(&g))
                    .unwrap_or(Value::Null);
                features.push(json!({ "rowId": rid, "geometry": geometry }));
            }
            Ok(())
        })?;
        let truncated = matched > features.len() as u64;
        Ok(json!({
            "datasetId": id,
            "stage": q["stage"],
            "crs": placing["crs"],
            "source": placing["source"],
            "transformed": placing["transformed"],
            "unplaced": placing["unplaced"],
            "rows": rows,
            "placed": placed,
            "matched": matched,
            "features": features,
            "truncated": truncated,
        }))
    }

    /// How many placed rows of a stage fall in each cell of the Web Mercator grid of a level
    /// (getDensity, densityOf), each row counted at its point, only points in the box when one
    /// is given.
    pub fn get_density(&self, q: &Value) -> Result<Value> {
        let level = match q.get("level") {
            None => {
                return Err(EngineError::invalid(
                    tx!(
                        "level must be a whole number from 0 to {}; it was undefined.",
                        DENSITY_LEVEL_MAX
                    ),
                    tx!("Pass a valid level."),
                ));
            }
            Some(v) if v.is_null() => {
                return Err(EngineError::invalid(
                    tx!(
                        "level must be a whole number from 0 to {}; it was null.",
                        DENSITY_LEVEL_MAX
                    ),
                    tx!("Pass a valid level."),
                ));
            }
            Some(v) => count(v, "level", 0, DENSITY_LEVEL_MAX)? as u32,
        };
        let bbox = require_box(q)?;
        let n = 1u64 << level;
        let mut counts: std::collections::BTreeMap<u64, u64> = std::collections::BTreeMap::new();
        let (mut placed, mut counted) = (0u64, 0u64);
        let mut bounds: Option<[f64; 4]> = None;
        let (id, rows, placing) = self.walk_places(q, &mut |_rid, g| {
            placed += 1;
            let Some((x, y)) = crate::geo::wgs84_point(&g) else {
                return Ok(());
            };
            if let Some(b) = bbox
                && (x < b[0] || x > b[2] || y < b[1] || y > b[3])
            {
                return Ok(());
            }
            counted += 1;
            bounds = Some(match bounds {
                None => [x, y, x, y],
                Some(b) => [
                    crate::shapefile::js_min(b[0], x),
                    crate::shapefile::js_min(b[1], y),
                    crate::shapefile::js_max(b[2], x),
                    crate::shapefile::js_max(b[3], y),
                ],
            });
            let (cx, cy) = crate::geodesy::mercator_cell(x, y, level);
            *counts.entry(cy * n + cx).or_default() += 1;
            Ok(())
        })?;
        let cells: Vec<Value> = counts
            .into_iter()
            .map(|(key, count)| json!({ "x": key % n, "y": key / n, "count": count }))
            .collect();
        Ok(json!({
            "datasetId": id,
            "stage": q["stage"],
            "level": level,
            "crs": placing["crs"],
            "transformed": placing["transformed"],
            "unplaced": placing["unplaced"],
            "rows": rows,
            "placed": placed,
            "counted": counted,
            "bounds": bounds,
            "cells": cells,
        }))
    }

    /// The points a chart draws of a stage (getSeries, seriesWindow in series.ts): number
    /// columns against a date, date-time or number column. The matched rows are ordered by x,
    /// then row ID; a column with more than four numbers per span of the x range keeps, in each
    /// span, its first, least, greatest and last number, and a line breaks wherever a matched row
    /// in between has no number.
    pub fn get_series(&self, q: &Value) -> Result<Value> {
        let d = self.dataset(&q["datasetId"])?;
        let stage = q["stage"].as_str().unwrap_or("");
        if stage != "working" && stage != "output" {
            return Err(EngineError::invalid(
                tx!("The stage {} does not exist.", stage),
                tx!("Ask for the 'working' or the 'output' stage."),
            ));
        }
        let stages = d.stages()?;
        let (cols, view, rows) = if stage == "output" {
            (&stages.output, d.out_view(), d.output_rows)
        } else {
            (&stages.working, d.view.clone(), d.visible_rows())
        };
        let visible = |id: &str| -> Result<&StageColumn> {
            cols.iter().find(|c| c.id() == id).ok_or_else(|| {
                EngineError::not_found(
                    tx!("Dataset {} has no column {} at this stage.", d.id, id),
                    tx!("Choose a listed column."),
                )
            })
        };
        let x = match q.get("x") {
            Some(Value::String(id)) => visible(id)?,
            other => {
                return Err(EngineError::invalid(
                    tx!("The x axis needs a column ID; it was {}.", quoted(other)),
                    tx!("Choose a date, date-time or number column for the x axis."),
                ));
            }
        };
        if !matches!(x.typ(), "date" | "datetime" | "integer" | "number") {
            return Err(EngineError::invalid(
                tx!(
                    "The column {} is of type {}; the x axis needs a date, date-time or number column.",
                    x.name(),
                    crate::checks::type_text(x.typ())
                ),
                tx!("Choose a date, date-time or number column for the x axis."),
            ));
        }
        let ids: Option<Vec<&str>> = q
            .get("y")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty() && a.len() <= SERIES_MAX)
            .and_then(|a| a.iter().map(Value::as_str).collect());
        let Some(ids) = ids else {
            return Err(EngineError::invalid(
                tx!(
                    "A chart plots 1 to {} columns, named by their IDs; it was asked for {}.",
                    SERIES_MAX,
                    quoted(q.get("y"))
                ),
                tx!("Choose 1 to {} number columns to plot.", SERIES_MAX),
            ));
        };
        let mut ys: Vec<&StageColumn> = Vec::new();
        for id in ids {
            let c = visible(id)?;
            if !matches!(c.typ(), "integer" | "number") {
                return Err(EngineError::invalid(
                    tx!(
                        "The column {} is of type {}; only whole-number and number columns can be plotted.",
                        c.name(),
                        crate::checks::type_text(c.typ())
                    ),
                    tx!("Choose number columns to plot."),
                ));
            }
            if ys.iter().any(|y| y.id() == id) {
                return Err(EngineError::invalid(
                    tx!("The column {} is plotted twice.", c.name()),
                    tx!("Plot each column once."),
                ));
            }
            ys.push(c);
        }
        let buckets = match q.get("buckets") {
            None => SERIES_BUCKETS_DEFAULT,
            Some(v) => match v.as_f64() {
                Some(b) if b >= 1.0 && b.fract() == 0.0 && b <= SERIES_BUCKETS_MAX as f64 => {
                    b as usize
                }
                _ => {
                    let text = match v {
                        Value::String(s) => s.clone(),
                        other => crate::canonical::stringify(other),
                    };
                    return Err(EngineError::invalid(
                        tx!(
                            "buckets must be a whole number from 1 to {}; it was {}.",
                            SERIES_BUCKETS_MAX,
                            text
                        ),
                        tx!("Pass a number of buckets from 1 to {}.", SERIES_BUCKETS_MAX),
                    ));
                }
            },
        };
        let range = match q.get("range") {
            None => None,
            Some(v) => {
                let r: Option<Vec<f64>> = v
                    .as_array()
                    .filter(|a| a.len() == 2)
                    .and_then(|a| a.iter().map(Value::as_f64).collect());
                match r {
                    Some(r) if r.iter().all(|x| x.is_finite()) && r[0] <= r[1] => {
                        Some((r[0], r[1]))
                    }
                    _ => {
                        return Err(EngineError::invalid(
                            tx!(
                                "The range must be two finite numbers [from, to] with from ≤ to; it was {}.",
                                crate::canonical::stringify(v)
                            ),
                            tx!(
                                "Pass the range in the x column's values: numbers, or milliseconds since 1970 for dates and date-times."
                            ),
                        ));
                    }
                }
            }
        };

        // The matched rows in row order: x, row ID and each column's number, NaN for none.
        let mut select = vec![quote_ident(x.id())];
        select.extend(ys.iter().map(|c| quote_ident(c.id())));
        let mut stmt = self.conn.prepare(&format!(
            "SELECT __rid, {} FROM {} ORDER BY __rid",
            select.join(", "),
            quote_ident(&view)
        ))?;
        let mut result = stmt.query([])?;
        let (mut xs, mut rids): (Vec<f64>, Vec<i64>) = (Vec::new(), Vec::new());
        let mut values: Vec<Vec<f64>> = vec![Vec::new(); ys.len()];
        let mut placed = 0u64;
        let (mut least, mut greatest) = (f64::INFINITY, f64::NEG_INFINITY);
        while let Some(row) = result.next()? {
            let xv = match x.kind {
                Kind::Date => row
                    .get::<_, Option<i32>>(1)?
                    .map(|d| d as f64 * MS_PER_DAY as f64),
                Kind::DateTime => row.get::<_, Option<i64>>(1)?.map(|t| t as f64),
                _ => row.get::<_, Option<f64>>(1)?,
            };
            let Some(xv) = xv.filter(|v| v.is_finite()) else {
                continue;
            };
            placed += 1;
            if xv < least {
                least = xv;
            }
            if xv > greatest {
                greatest = xv;
            }
            if let Some((lo, hi)) = range
                && (xv < lo || xv > hi)
            {
                continue;
            }
            xs.push(xv);
            rids.push(row.get::<_, i64>(0)?);
            for (j, column) in values.iter_mut().enumerate() {
                let v = row.get::<_, Option<f64>>(2 + j)?;
                column.push(v.filter(|v| v.is_finite()).unwrap_or(f64::NAN));
            }
        }

        // Ordered by x, then row ID: rows come in row-ID order, so ties keep their places.
        let matched = xs.len();
        let mut order: Vec<usize> = (0..matched).collect();
        if xs.windows(2).any(|w| w[1] < w[0]) {
            order.sort_by(|&a, &b| {
                xs[a]
                    .partial_cmp(&xs[b])
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then(a.cmp(&b))
            });
        }
        let repeats = order.windows(2).any(|w| xs[w[0]] == xs[w[1]]);
        // Every placed row's x, in the range or not, so a chart knows how far it can zoom out.
        let extent = (placed > 0).then_some((least, greatest));
        let domain = range.or(extent);
        let mut decimated = false;
        let series: Vec<Value> = ys
            .iter()
            .zip(&values)
            .map(|(c, v)| {
                let (line, fewer) = series_line(c, v, &xs, &rids, &order, buckets, domain);
                decimated |= fewer;
                line
            })
            .collect();
        Ok(json!({
            "datasetId": d.id,
            "stage": stage,
            "x": {
                "columnId": x.id(),
                "name": x.name(),
                "type": x.typ(),
                "unit": x.schema["unit"]["value"],
            },
            "rows": rows,
            "placed": placed,
            "matched": matched,
            "extent": extent.map(|(lo, hi)| json!([lo, hi])),
            "buckets": buckets,
            "decimated": decimated,
            "repeats": repeats,
            "series": series,
        }))
    }

    pub fn rows(&self, q: &Value) -> Result<Value> {
        let d = self.dataset(&q["datasetId"])?;
        let stage = q["stage"].as_str().unwrap_or("");
        if stage != "working" && stage != "output" {
            return Err(EngineError::invalid(
                tx!("The stage {} does not exist.", stage),
                tx!("Ask for the 'working' or the 'output' stage."),
            ));
        }
        let offset = count(&q["offset"], "offset", 0, u64::MAX >> 11)?;
        let limit = count(&q["limit"], "limit", 0, ROW_WINDOW_MAX)?;
        let stages = d.stages()?;
        let at_stage = if stage == "output" {
            &stages.output
        } else {
            &stages.working
        };
        let wanted: Vec<String> = match q["columns"].as_array() {
            Some(cols) => cols
                .iter()
                .map(|c| c.as_str().unwrap_or_default().to_string())
                .collect(),
            None => at_stage.iter().map(|c| c.id().to_string()).collect(),
        };
        let mut cols = Vec::new();
        for id in &wanted {
            let c = at_stage.iter().find(|c| c.id() == id).ok_or_else(|| {
                EngineError::not_found(
                    tx!("Dataset {} has no column {} at this stage.", d.id, id),
                    tx!("Choose a listed column."),
                )
            })?;
            cols.push((id.clone(), c.kind, c.schema.clone()));
        }
        let roots: Vec<String> = cols.iter().map(|(id, _, _)| root_of(&stages, id)).collect();
        let select: Vec<String> = cols.iter().map(|(id, _, _)| quote_ident(id)).collect();
        let columns = format!(
            "__rid, __loc{}{}",
            if select.is_empty() { "" } else { ", " },
            select.join(", ")
        );
        // A resampled output is a table of periods: its rows are no rows of the file, so they
        // carry no edits or issues, and are located by their place in the resample.
        let resampled = stage == "output" && stages.resample.is_some();
        let filtered = stage == "output" && (resampled || !stages.filters.is_empty());
        let (total, sql, params) = if filtered {
            // Filters keep rows anywhere, so positions are counted in the output view itself.
            (
                d.output_rows,
                format!(
                    "SELECT {columns} FROM {} ORDER BY __rid LIMIT ? OFFSET ?",
                    quote_ident(&d.out_view())
                ),
                (limit as i64, offset as i64),
            )
        } else {
            // Positions in the working view, as row-ID bounds, so the Parquet scan stays a range.
            let total = d.visible_rows();
            let end = (offset + limit).min(total);
            let (from, to) = if offset >= end {
                (0, 0)
            } else {
                (d.row_at(offset), d.row_at(end - 1) + 1)
            };
            (
                total,
                format!(
                    "SELECT {columns} FROM {} WHERE __rid >= ? AND __rid < ? ORDER BY __rid",
                    quote_ident(&d.view)
                ),
                (from as i64, to as i64),
            )
        };
        let mut stmt = self.conn.prepare(&sql)?;
        let mut rows = stmt.query(duckdb::params![params.0, params.1])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let rid: i64 = row.get(0)?;
            let loc: i64 = row.get(1)?;
            let mut cells = Vec::new();
            for (j, (_, kind, _)) in cols.iter().enumerate() {
                cells.push(Self::cell(row, j + 2, *kind)?);
            }
            if resampled {
                let at = tx!("row {} of the resample", rid + 1);
                out.push(json!({
                    "rowId": rid,
                    "locator": at.text,
                    "locatorText": at.json(),
                    "cells": cells,
                    "edited": vec![false; cols.len()],
                    "issue": vec![Value::Null; cols.len()],
                }));
                continue;
            }
            // The worst severity of the open row-scope issues that flag this cell (windows.ts).
            let r = rid as u64;
            let issue: Vec<Value> = cols
                .iter()
                .zip(&roots)
                .map(|((id, _, _), root)| {
                    d.issues
                        .iter()
                        .filter(|st| {
                            st.draft.scope == "rows"
                                && (st.draft.columns.contains(id)
                                    || st.draft.columns.contains(root))
                                && st.current.contains(r)
                                && !st.accepted.contains(r)
                                && !d.excluded.contains(r)
                        })
                        .map(|st| st.draft.severity.as_str())
                        .max_by_key(|s| match *s {
                            "error" => 3,
                            "warning" => 2,
                            _ => 1,
                        })
                        .map_or(Value::Null, |s| json!(s))
                })
                .collect();
            let at = locator_text(&d.spec, loc, None);
            out.push(json!({
                "rowId": rid,
                "locator": at.text,
                "locatorText": at.json(),
                "cells": cells,
                "edited": cols.iter().zip(&roots).map(|((id, _, _), root)| d.edits.contains_key(&(id.clone(), r)) || d.edits.contains_key(&(root.clone(), r))).collect::<Vec<_>>(),
                "issue": issue,
            }));
        }
        Ok(json!({
            "datasetId": d.id,
            "stage": stage,
            "offset": offset,
            "totalRows": total,
            "columns": cols.iter().map(|(id, _, plan)| json!({
                "id": id,
                "name": plan["name"],
                "unit": plan["unit"]["value"],
                "type": plan["type"]["value"],
                "assumed": assumed(plan),
                "derived": plan.get("derivedFrom").is_some(),
            })).collect::<Vec<_>>(),
            "rows": out,
        }))
    }

    pub fn column_stats(&self, dataset: &Value, column: &Value) -> Result<Value> {
        let d = self.dataset(dataset)?;
        let id = column.as_str().unwrap_or("");
        let kind = d
            .stages()?
            .working
            .iter()
            .find(|c| c.id() == id)
            .map(|c| c.kind)
            .ok_or_else(|| {
                EngineError::not_found(
                    tx!("Dataset {} has no column {} at this stage.", d.id, id),
                    tx!("Choose a listed column."),
                )
            })?;
        let (v, view, exc) = (
            quote_ident(id),
            quote_ident(&d.view),
            quote_ident(&format!("{}{EXCEPTIONS_SUFFIX}", d.view)),
        );
        let numeric = matches!(kind, Kind::Integer | Kind::Number);
        // Equal values are one value: for a geometry, whatever order its members are written in.
        let key = if kind == Kind::Geometry {
            format!("tw_geo_canonical({v})")
        } else {
            v.clone()
        };
        let sql = format!(
            "SELECT count(*), count(*) FILTER (WHERE {v} IS NULL), \
             (SELECT count(*) FROM {exc} WHERE col = {col} AND raw IS NOT NULL), count(DISTINCT {key}), {mean} FROM {view}",
            col = quote_text(id),
            mean = if numeric {
                format!("avg({v})")
            } else {
                "NULL::DOUBLE".into()
            }
        );
        let (n, nulls, rejected, distinct, mean): (i64, i64, i64, i64, Option<f64>) =
            self.conn.query_row(&sql, [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })?;
        let one = |sql: String| -> Result<Value> {
            let mut stmt = self.conn.prepare(&sql)?;
            let mut rows = stmt.query([])?;
            match rows.next()? {
                Some(row) => Self::cell(row, 0, kind),
                None => Ok(Value::Null),
            }
        };
        // Geometries have no order, so no least and no greatest.
        let (min, max) = if kind == Kind::Geometry {
            (Value::Null, Value::Null)
        } else {
            (
                one(format!("SELECT min({v}) FROM {view}"))?,
                one(format!("SELECT max({v}) FROM {view}"))?,
            )
        };
        // The values counted are the first DISTINCT_CAP in row order, each shown as first written;
        // the most frequent come first, and equally frequent ones in the order of their canonical
        // text (columnStats).
        let mut counted: Vec<(Vec<u16>, Value, i64)> = Vec::new();
        let mut stmt = self.conn.prepare(&format!(
            "SELECT arg_min({v}, __rid), count(*) FROM {view} WHERE {v} IS NOT NULL \
             GROUP BY {key} ORDER BY min(__rid) LIMIT {DISTINCT_CAP}"
        ))?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let value = Self::cell(row, 0, kind)?;
            let order = crate::canonical::canonical_cell(&value)
                .encode_utf16()
                .collect();
            counted.push((order, value, row.get::<_, i64>(1)?));
        }
        counted.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));
        let top: Vec<Value> = counted
            .into_iter()
            .take(5)
            .map(|(_, value, n)| json!({ "value": value, "count": n }))
            .collect();
        Ok(json!({
            "columnId": id,
            "count": n,
            "nulls": nulls,
            "rawRejected": rejected,
            "distinct": distinct.min(DISTINCT_CAP),
            "distinctCapped": distinct > DISTINCT_CAP,
            "min": min,
            "max": max,
            "mean": mean,
            "topValues": top,
        }))
    }

    /// A column's different values as the states of a run signal, hidden columns and those steps
    /// make included, as a methane role may name any of them (getColumnStates, decision D-50).
    pub fn column_states(&self, dataset: &Value, column: &Value) -> Result<Value> {
        let d = self.dataset(dataset)?;
        let id = column.as_str().unwrap_or("");
        let Some(c) = d.working_column(id) else {
            return Err(EngineError::not_found(
                tx!("Dataset {} has no column {}.", d.id, id),
                tx!("Choose a listed column."),
            ));
        };
        let typ = c.schema["type"]["value"].as_str().unwrap_or("string");
        if !holds_states(typ) {
            return Err(not_states(c.name(), typ));
        }
        // The states counted are the first DISTINCT_CAP in row order. Values that differ only in
        // the spaces around them are one state, which comes where the first of them does.
        let mut counted: HashMap<String, u64> = HashMap::new();
        let mut empty = 0u64;
        let v = quote_ident(id);
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {v}, count(*) FROM {} GROUP BY {v} ORDER BY min(__rid)",
            quote_ident(&d.view)
        ))?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let n = row.get::<_, i64>(1)? as u64;
            let Some(state) = crate::methane::name_of(&Self::cell(row, 0, c.kind)?) else {
                empty += n;
                continue;
            };
            if let Some(rows) = counted.get_mut(&state) {
                *rows += n;
            } else if counted.len() < DISTINCT_CAP as usize {
                counted.insert(state, n);
            }
        }
        let count = counted.len();
        let mut states: Vec<(Vec<u16>, String, u64)> = counted
            .into_iter()
            .map(|(state, n)| (state.encode_utf16().collect(), state, n))
            .filter(|s: &(Vec<u16>, String, u64)| s.0.len() <= crate::methane::MAX_STATE_LENGTH)
            .collect();
        states.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));
        states.truncate(crate::methane::MAX_RUN_STATES);
        let states: Vec<Value> = states
            .into_iter()
            .map(|(_, state, n)| json!({ "state": state, "rows": n }))
            .collect();
        Ok(json!({ "states": states, "count": count, "empty": empty }))
    }

    pub fn list_issues(&self, q: &Value) -> Result<Value> {
        let p = self.project()?;
        let offset = count(&q["offset"], "offset", 0, u64::MAX >> 11)? as usize;
        let limit = count(&q["limit"], "limit", 100, 1000)? as usize;
        if !q["datasetId"].is_null() {
            self.dataset(&q["datasetId"])?;
        }
        let mut list = Vec::new();
        for d in &p.datasets {
            if !q["datasetId"].is_null() && q["datasetId"] != d.id.as_str() {
                continue;
            }
            let namer = column_namer(d);
            let stages = d.stages().ok();
            let root = |c: &str| {
                stages
                    .as_ref()
                    .map_or_else(|| c.to_string(), |s| root_of(s, c))
            };
            let baseline = d.recipe["baseline"]["issues"].as_array();
            for st in &d.issues {
                let columns: Vec<String> = st.draft.columns.iter().map(|c| namer(c)).collect();
                let mut issue = to_issue(st, &d.excluded, &p.packs);
                // After a recipe run, each issue says whether it is new or changed since its baseline.
                if let Some(baseline) = baseline {
                    issue["delta"] = crate::recipes::delta_of(&issue, &columns, baseline);
                }
                let listed = Listed {
                    issue,
                    names: columns.join(", "),
                };
                if matches(&listed, q, &root) {
                    list.push(listed);
                }
            }
        }
        // Findings about the project file concern every dataset, so they are listed whatever the filter.
        let head = p.log.head().0;
        for dr in &p.system_issues {
            if !(q["datasetId"].is_null()
                || dr.dataset_id.is_empty()
                || q["datasetId"] == dr.dataset_id.as_str())
            {
                continue;
            }
            let d = p.datasets.iter().find(|d| d.id == dr.dataset_id);
            let mut issue = system_to_issue(dr, head);
            if let Some(baseline) = d.and_then(|d| d.recipe["baseline"]["issues"].as_array()) {
                issue["delta"] = crate::recipes::delta_of(&issue, &[], baseline);
            }
            let stages = d.and_then(|d| d.stages().ok());
            let root = |c: &str| {
                stages
                    .as_ref()
                    .map_or_else(|| c.to_string(), |s| root_of(s, c))
            };
            let listed = Listed {
                issue,
                names: String::new(),
            };
            if matches(&listed, q, &root) {
                list.push(listed);
            }
        }
        sort(&mut list, &q["sort"])?;
        let total = list.len();
        let items: Vec<Value> = list
            .into_iter()
            .skip(offset)
            .take(limit)
            .map(|l| l.issue)
            .collect();
        Ok(json!({ "items": items, "total": total, "offset": offset }))
    }

    pub fn list_occurrences(&self, issue_id: &Value, page: &Value) -> Result<Value> {
        let p = self.project()?;
        let offset = count(&page["offset"], "offset", 0, u64::MAX >> 11)?;
        let limit = count(&page["limit"], "limit", 100, 1000)?;
        let id = issue_id.as_str().unwrap_or("");
        if p.system_issues.iter().any(|d| d.issue_id() == id) {
            return Ok(json!({ "items": [], "total": 0, "offset": offset }));
        }
        let (d, st) = p
            .datasets
            .iter()
            .find_map(|d| d.issues.iter().find(|s| s.id == id).map(|s| (d, s)))
            .ok_or_else(|| {
                EngineError::not_found(
                    tx!("There is no issue {}.", id),
                    tx!("Refresh the issues list and choose a listed issue."),
                )
            })?;
        let first = st.draft.columns.first();
        // The issue's column when it is still in the view; after a replacing step, the column that
        // replaced it. A computed column has no text of its own; the source column's plan says
        // where its row is.
        let stages = d.stages()?;
        let root = first.map(|c| root_of(&stages, c));
        let plan = root.as_ref().and_then(|r| {
            d.spec["columns"]
                .as_array()?
                .iter()
                .find(|p| p["id"] == r.as_str())
                .cloned()
        });
        let column = first.and_then(|c| {
            let shown = stages.working.iter().find(|x| x.id() == c).or_else(|| {
                stages
                    .working
                    .iter()
                    .find(|x| Some(root_of(&stages, x.id())) == root)
            })?;
            Some((
                shown.id().to_string(),
                shown.kind,
                shown.derived_from().is_some(),
            ))
        });
        let rows: Vec<u64> = st
            .flagged
            .iter()
            .skip(offset as usize)
            .take(limit as usize)
            .collect();
        let mut items = Vec::new();
        if !rows.is_empty() {
            let list = rows
                .iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join(", ");
            let (select, raw) = match &column {
                Some((c, _, true)) => (format!(", v.{}", quote_ident(c)), ", NULL".to_string()),
                Some((c, _, false)) => (
                    format!(", v.{}", quote_ident(c)),
                    format!(
                        ", (SELECT coalesce(e.raw, e.marker) FROM {exc} e WHERE e.rid = v.__rid AND e.col = {col})",
                        exc = quote_ident(&d.all_exceptions_view()),
                        col = quote_text(c)
                    ),
                ),
                None => (String::new(), String::new()),
            };
            // Excluded rows are still occurrences, so they are read from the view of every row.
            let sql = format!(
                "SELECT v.__rid, v.__loc{select}{raw} FROM {view} v WHERE v.__rid IN ({list}) ORDER BY v.__rid",
                view = quote_ident(&d.all_view())
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let mut result = stmt.query([])?;
            while let Some(row) = result.next()? {
                let rid: i64 = row.get(0)?;
                let loc: i64 = row.get(1)?;
                let (value, raw) = match &column {
                    Some((_, kind, _)) => (
                        Self::cell(row, 2, *kind)?,
                        row.get::<_, Option<String>>(3)?
                            .map_or(Value::Null, Value::String),
                    ),
                    None => (Value::Null, Value::Null),
                };
                let at = locator_text(&d.spec, loc, plan.as_ref());
                items.push(json!({
                    "issueId": id,
                    "rowId": rid,
                    "columnId": first,
                    "value": value,
                    "raw": raw,
                    "locator": at.text,
                    "locatorText": at.json(),
                    "state": occurrence_state(st, &d.excluded, rid as u64),
                    "decidedBy": match occurrence_state(st, &d.excluded, rid as u64) {
                        "excluded" => json!(d.excluded_by(rid as u64)),
                        "accepted" => json!(st.decided_by.get(&(rid as u64))),
                        _ => Value::Null,
                    },
                }));
            }
        }
        Ok(json!({ "items": items, "total": st.flagged.count(), "offset": offset }))
    }

    /// The project's sites, assets and sources and the conflicts between its datasets with a
    /// methane role (getMethaneHierarchy, FR-MET-02), read from each one's working view: edits
    /// applied, excluded rows left out. A role names columns read from the file, which the
    /// working view keeps, hidden or not.
    pub fn methane_hierarchy(&self) -> Result<Value> {
        let p = self.project()?;
        let mut h = crate::methane::Hierarchy::default();
        for ds in &p.datasets {
            let Some(role) = &ds.methane_role else {
                continue;
            };
            let d = h.dataset(&ds.id, &ds.name, role, ds.visible_rows());
            let picked: Vec<Option<Kind>> = ["site", "asset", "source"]
                .iter()
                .map(|k| {
                    role[*k]
                        .as_str()
                        .and_then(|c| ds.working_column(c))
                        .map(|c| c.kind)
                })
                .collect();
            if picked.iter().all(Option::is_none) {
                // Rows that name nothing add nothing to measurements, the one role that may.
                continue;
            }
            let select: Vec<String> = ["site", "asset", "source"]
                .iter()
                .zip(&picked)
                .filter(|(_, k)| k.is_some())
                .map(|(c, _)| quote_ident(role[*c].as_str().unwrap_or_default()))
                .collect();
            let sql = format!(
                "SELECT __rid, {} FROM {} ORDER BY __rid",
                select.join(", "),
                quote_ident(&ds.view)
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let rid: i64 = row.get(0)?;
                let mut names: [Option<String>; 3] = [None, None, None];
                let mut j = 1;
                for (k, kind) in picked.iter().enumerate() {
                    if let Some(kind) = kind {
                        names[k] = crate::methane::name_of(&Engine::cell(row, j, *kind)?);
                        j += 1;
                    }
                }
                let [site, asset, source] = names;
                h.row(d, rid as u64, site, asset, source);
            }
        }
        Ok(h.finish())
    }

    /// The rows behind one site of the project's reconciliation (getReconciliationSite,
    /// FR-MET-08, decision D-36), read now by the reconciliation's rules, for every role.
    pub fn reconciliation_site(&self, site: &Value) -> Result<Value> {
        let Some(site) = site.as_str() else {
            return Err(EngineError::invalid(
                tx!("A site is named by text."),
                tx!("Name the site as the datasets do."),
            ));
        };
        crate::reconcile::site_rows(self, site)
    }

    /// The data health score (FR-VAL-05), as queries.ts datasetHealth.
    pub fn health(&self, dataset: &Value) -> Result<Value> {
        let d = self.dataset(dataset)?;
        let packs = &self.project()?.packs;
        let checked = d.checked();
        let rows = d.visible_rows();
        let counted: Vec<&IssueState> = d
            .issues
            .iter()
            .filter(|st| st.draft.severity != "note")
            .collect();
        let affected = |sts: &[&IssueState]| {
            sts.iter()
                .filter(|st| st.draft.scope == "rows")
                .fold(RowSet::new(d.row_count), |all, st| {
                    all.union(&open_rows(st, &d.excluded))
                })
                .count()
        };
        let open = |sts: &[&IssueState]| {
            sts.iter()
                .filter(|st| {
                    to_issue(st, &d.excluded, packs)["counts"]["open"]
                        .as_u64()
                        .unwrap_or(0)
                        > 0
                })
                .count()
        };
        let score = |hit: u64| -> Value {
            if !checked {
                Value::Null
            } else if rows == 0 {
                json!(100)
            } else {
                json!(health_score(rows, hit))
            }
        };
        let all = affected(&counted);
        let categories: Vec<Value> = ["completeness", "uniqueness", "validity", "range", "units", "time", "spatial", "import"]
            .iter()
            .map(|cat| {
                let sts: Vec<&IssueState> = counted.iter().copied().filter(|st| st.draft.category == *cat).collect();
                let hit = affected(&sts);
                json!({ "category": cat, "score": score(hit), "affectedRows": hit, "openIssues": open(&sts) })
            })
            .collect();
        Ok(json!({
            "datasetId": d.id,
            "checked": checked,
            "rows": rows,
            "affectedRows": all,
            "score": score(all),
            "categories": categories,
        }))
    }

    /// Every export profile, with what each needs for this dataset (profileStatuses).
    pub fn list_export_profiles(&self, dataset: &Value) -> Result<Value> {
        let d = self.dataset(dataset)?;
        let stages = d.stages()?;
        let output = crate::export::Output {
            view: &quote_ident(&d.out_view()),
            columns: &out_columns(&stages.output),
            rows: d.output_rows,
            spatial: &stages.output_places().spatial(),
            steps: &d.steps,
        };
        Ok(json!(crate::export::profile_statuses_for(
            &self.conn, &output
        )?))
    }

    pub fn list_audit(&self, q: &Value) -> Result<Value> {
        let p = self.project()?;
        let offset = count(&q["offset"], "offset", 0, u64::MAX >> 11)? as usize;
        let limit = count(&q["limit"], "limit", 100, 1000)? as usize;
        let actions: Vec<&str> = q["action"]
            .as_array()
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let mut matched: Vec<&Value> = p
            .log
            .entries()
            .iter()
            .filter(|e| actions.is_empty() || actions.contains(&e["action"].as_str().unwrap_or("")))
            .filter(|e| q["datasetId"].is_null() || e["target"]["datasetId"] == q["datasetId"])
            .filter(|e| q["rowId"].is_null() || e["target"]["rowId"] == q["rowId"])
            .filter(|e| q["columnId"].is_null() || e["target"]["columnId"] == q["columnId"])
            .filter(|e| {
                q["fromSeq"]
                    .as_u64()
                    .is_none_or(|s| e["seq"].as_u64().unwrap_or(0) >= s)
            })
            .collect();
        if q["order"] == "desc" {
            matched.reverse();
        }
        let total = matched.len();
        Ok(
            json!({ "items": matched.into_iter().skip(offset).take(limit).cloned().collect::<Vec<_>>(), "total": total, "offset": offset }),
        )
    }

    pub fn verify_audit(&self) -> Result<Value> {
        Ok(self.project()?.log.verify())
    }

    pub fn job_outcome(&self, id: &Value) -> Result<Value> {
        let id = id.as_str().unwrap_or("");
        self.jobs.get(id).cloned().ok_or_else(|| {
            EngineError::not_found(
                tx!("There is no job {}.", id),
                tx!("Choose a job from the Jobs panel."),
            )
        })
    }

    /// Whether the job is still under way: running, or paused.
    fn under_way(&self, id: &str) -> bool {
        self.jobs
            .get(id)
            .is_some_and(|o| o["state"] == "running" || o["state"] == "paused")
    }

    pub fn cancel_job(&mut self, id: &Value) -> Result<Value> {
        let id = id.as_str().unwrap_or("");
        self.job_outcome(&json!(id))?;
        if self.under_way(id)
            && let Some(flag) = self.cancels.get(id)
        {
            flag.store(true, Ordering::Relaxed);
            if let Some(pause) = self.pauses.get(id) {
                pause.wake();
            }
        }
        Ok(Value::Null)
    }

    /// Asks every job still under way to stop, as when the host closes the engine.
    pub fn cancel_all(&self) {
        for (id, flag) in &self.cancels {
            if self.under_way(id) {
                flag.store(true, Ordering::Relaxed);
                if let Some(pause) = self.pauses.get(id) {
                    pause.wake();
                }
            }
        }
    }

    /// Asks a running job to pause at its next pause point (NFR-05, SAD decision D-33). A job of a
    /// kind that does not pause is refused whatever its state, so the answer does not depend on
    /// whether it has just ended; a job that has ended or is paused is left as it is.
    pub fn pause_job(&mut self, id: &Value) -> Result<Value> {
        let id = id.as_str().unwrap_or("");
        let outcome = self.job_outcome(&json!(id))?;
        let kind = self.job_kinds.get(id).copied().unwrap_or("");
        if !PAUSABLE_JOBS.contains(&kind) {
            return Err(crate::pause::not_pausable(kind));
        }
        if outcome["state"] != "running" {
            return Ok(Value::Null);
        }
        if let Some(pause) = self.pauses.get(id) {
            pause.ask();
        }
        Ok(Value::Null)
    }

    /// Lets a paused job go on, or takes back a pause the job has not reached yet.
    pub fn resume_job(&mut self, id: &Value) -> Result<Value> {
        let id = id.as_str().unwrap_or("");
        self.job_outcome(&json!(id))?;
        if let Some(pause) = self.pauses.get(id) {
            pause.release();
        }
        Ok(Value::Null)
    }

    /// Refuses a change, or a new job, while a job is paused or asked to pause, as the TypeScript
    /// engine does (SAD decision D-33).
    pub fn not_while_paused(&self) -> Result<()> {
        let held = self
            .pauses
            .iter()
            .any(|(id, pause)| pause.asked() && self.under_way(id));
        if held {
            return Err(crate::pause::job_paused());
        }
        Ok(())
    }

    fn start_job(&mut self, kind: &'static str) -> (String, Arc<AtomicBool>) {
        let id = format!("j{}", self.next_job);
        self.next_job += 1;
        let flag = Arc::new(AtomicBool::new(false));
        self.jobs
            .insert(id.clone(), json!({ "state": "running", "progress": null }));
        self.cancels.insert(id.clone(), flag.clone());
        self.pauses.insert(id.clone(), Arc::new(Pause::default()));
        self.job_kinds.insert(id.clone(), kind);
        (id, flag)
    }

    /// The pause of a job this engine started.
    fn pause_of(&self, id: &str) -> Arc<Pause> {
        self.pauses.get(id).cloned().unwrap_or_default()
    }
}

/// The data health score of `rows` rows of which `affected` are affected (healthScore,
/// FR-VAL-05): the share unaffected, in tenths of a percent rounded down; 100 for no rows.
pub fn health_score(rows: u64, affected: u64) -> f64 {
    match (1000 * (rows - affected)).checked_div(rows) {
        Some(per_mille) => per_mille as f64 / 10.0,
        None => 100.0,
    }
}

/// A geometry held as JSON text, as the cell an answer gives: its members in the order written.
pub fn geometry_cell(text: &str) -> Value {
    json!({ "geometry": crate::sniff::geometry_json(Some(text)) })
}

/// The DuckDB type a column of the working Parquet file has, which an edits table repeats.
fn sql_type(kind: Kind) -> &'static str {
    match kind {
        Kind::String | Kind::Geometry => "VARCHAR",
        Kind::Integer | Kind::Number => "DOUBLE",
        Kind::Boolean => "BOOLEAN",
        Kind::Date => "INTEGER",
        Kind::DateTime => "BIGINT",
    }
}

/// A cell value as a literal of the column's stored type: days for a date, milliseconds for a
/// date and time. None when the value cannot be stored in the column.
fn sql_literal(v: &Value, kind: Kind) -> Option<String> {
    use crate::parse::{DateFormat, parse_date, parse_datetime};
    if v.is_null() {
        return Some("NULL".into());
    }
    Some(match kind {
        Kind::String => quote_text(v.as_str()?),
        Kind::Integer | Kind::Number => {
            let x = v.as_f64().filter(|x| x.is_finite())?;
            format!("CAST('{x:?}' AS DOUBLE)")
        }
        Kind::Boolean => if v.as_bool()? { "TRUE" } else { "FALSE" }.into(),
        Kind::Date => parse_date(v["date"].as_str()?, DateFormat::Iso)?.to_string(),
        Kind::DateTime => parse_datetime(v["datetime"].as_str()?, DateFormat::Iso)?.to_string(),
        // A geometry cell holds one member, an object that names its type (isGeometryCell).
        Kind::Geometry => {
            let cell = v.as_object().filter(|o| o.len() == 1)?;
            let geometry = cell.get("geometry").filter(|g| g["type"].is_string())?;
            quote_text(&crate::canonical::stringify(geometry))
        }
    })
}

/// A cell value as DuckDB holds it in a column of the stored type, as `sql_literal` writes it.
fn stored_value(v: &Value, kind: Kind) -> Option<duckdb::types::Value> {
    use crate::parse::{DateFormat, parse_date, parse_datetime};
    use duckdb::types::Value as Stored;
    if v.is_null() {
        return Some(Stored::Null);
    }
    Some(match kind {
        Kind::String => Stored::Text(v.as_str()?.to_string()),
        Kind::Integer | Kind::Number => Stored::Double(v.as_f64().filter(|x| x.is_finite())?),
        Kind::Boolean => Stored::Boolean(v.as_bool()?),
        Kind::Date => {
            Stored::Int(i32::try_from(parse_date(v["date"].as_str()?, DateFormat::Iso)?).ok()?)
        }
        Kind::DateTime => Stored::BigInt(parse_datetime(v["datetime"].as_str()?, DateFormat::Iso)?),
        Kind::Geometry => {
            let cell = v.as_object().filter(|o| o.len() == 1)?;
            let geometry = cell.get("geometry").filter(|g| g["type"].is_string())?;
            Stored::Text(crate::canonical::stringify(geometry))
        }
    })
}

/// The SQL of the output before a resample, for steps that start with the dataset's own: its
/// working view, with the columns of conversions not applied to it yet, less the rows the filters
/// drop.
pub(crate) fn output_before(d: &Dataset, stages: &Stages) -> Result<String> {
    let base = working_before(d, stages)?;
    Ok(if stages.filters.is_empty() {
        base
    } else {
        format!(
            "SELECT * FROM ({base}) WHERE {}",
            stages.filters.join(" AND ")
        )
    })
}

/// The working view `stages` make, as a query: the dataset's view, its excluded rows left out,
/// with the derived columns of steps not yet applied laid over it.
fn working_before(d: &Dataset, stages: &Stages) -> Result<String> {
    let installed: HashSet<String> = d.stages()?.derived.into_iter().map(|der| der.id).collect();
    let mut base = format!("SELECT * FROM {}", quote_ident(&d.view));
    for der in stages
        .derived
        .iter()
        .filter(|der| !installed.contains(&der.id))
    {
        base = der.layer(&base, None);
    }
    Ok(base)
}

/// What a step finds in the rows it reads, as its preview, its result and its entry state it: a
/// reading of local times (localTimeOf), a gas's properties (gasOf), the energy of LNG (lngOf), its
/// boil-off (boilOffOf) or the emissions of cargoes (emissionsOf); nothing for another step.
#[derive(Default)]
struct Found {
    local_time: Option<Value>,
    gas: Option<Value>,
    lng: Option<Value>,
    boil_off: Option<Value>,
    emissions: Option<Value>,
}

impl Found {
    /// What was found, by its member of a preview, a result or an entry (StepFindings).
    fn members(&self) -> impl Iterator<Item = (&'static str, &Value)> {
        [
            ("localTime", &self.local_time),
            ("gas", &self.gas),
            ("lng", &self.lng),
            ("boilOff", &self.boil_off),
            ("emissions", &self.emissions),
        ]
        .into_iter()
        .filter_map(|(name, found)| Some((name, found.as_ref()?)))
    }
}

/// What a new step would find in the rows of `view`, a relation of the working view so far with
/// the columns `cols`. Refuses times the zone's clocks skipped or outside the years it can read,
/// a composition that adds up to 100 % in no row, and an energy, a boil-off or emissions that no row
/// has.
fn found_in(conn: &Connection, view: &str, s: &Value, cols: &[StageColumn]) -> Result<Found> {
    let mut found = Found::default();
    match s["kind"].as_str() {
        Some("local_time") => {
            found.local_time = Some(crate::localtime::summary_of(conn, view, s, cols)?);
        }
        Some("gas_properties") => {
            found.gas = Some(crate::gas_step::summary_of(conn, view, s, cols)?);
        }
        Some("lng_energy") => {
            found.lng = Some(crate::lng_step::summary_of(conn, view, s, cols)?);
        }
        Some("boil_off") => {
            found.boil_off = Some(crate::boil_off_step::summary_of(conn, view, s, cols)?);
        }
        Some("cargo_emissions") => {
            found.emissions = Some(crate::emissions_step::summary_of(conn, view, s, cols)?);
        }
        _ => {}
    }
    Ok(found)
}

/// A step `s` that reads its rows before it is recorded checked against those of the working view
/// `steps` make, refused as applying it after them would be (planRecipe).
fn require_rows(
    conn: &Connection,
    d: &Dataset,
    steps: &[Value],
    joins: &crate::join::Joins,
    s: &Value,
) -> Result<()> {
    let stages = crate::steps::build(&d.base_columns(), steps, &Places::of(&d.spec), joins)?;
    let view = format!("({}) __w", working_before(d, &stages)?);
    found_in(conn, &view, s, &stages.working).map(|_| ())
}

/// Reads the output before a resample, in row order, into a resampler (resampleRows).
fn resampler(conn: &Connection, before: &str, r: &Resampled) -> Result<crate::resample::Resampler> {
    let read = |id: &Value| {
        r.reads
            .iter()
            .find(|c| Some(c.id()) == id.as_str())
            .ok_or_else(|| {
                EngineError::internal(tx!(
                    "The resample reads column {}, which the output does not have.",
                    id.as_str().unwrap_or_default()
                ))
            })
    };
    let time = read(&r.step["time"])?;
    let by = r.step["by"]
        .as_array()
        .into_iter()
        .flatten()
        .map(read)
        .collect::<Result<Vec<_>>>()?;
    let values = r.step["aggregations"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|a| read(&a["column"]))
        .collect::<Result<Vec<_>>>()?;
    let select: Vec<String> = std::iter::once(time)
        .chain(by.iter().copied())
        .chain(values.iter().copied())
        .map(|c| quote_ident(c.id()))
        .collect();
    let mut stmt = conn.prepare(&format!(
        "SELECT {}, __rid FROM ({before}) ORDER BY __rid",
        select.join(", ")
    ))?;
    let mut rows = stmt.query([])?;
    let rid = 1 + by.len() + values.len();
    let units: Vec<Option<&str>> = values
        .iter()
        .map(|c| c.schema["unit"]["value"].as_str())
        .collect();
    let mut out =
        crate::resample::Resampler::new(&r.step, time.name(), time.typ() == "date", &units)?;
    while let Some(row) = rows.next()? {
        let at = match time.kind {
            Kind::Date => row
                .get::<_, Option<i32>>(0)?
                .map(|days| i64::from(days) * MS_PER_DAY),
            _ => row.get::<_, Option<i64>>(0)?,
        };
        if at.is_none() {
            continue;
        }
        let mut key = Vec::with_capacity(by.len());
        for (j, c) in by.iter().enumerate() {
            key.push(Engine::cell(row, 1 + j, c.kind)?);
        }
        let mut cells = Vec::with_capacity(values.len());
        for (j, c) in values.iter().enumerate() {
            cells.push(Engine::cell(row, 1 + by.len() + j, c.kind)?);
        }
        out.push(at, row.get::<_, i64>(rid)?, key, &cells);
    }
    Ok(out)
}

/// The hours with a value of columns that a resample of the output reads, each column's by the
/// output's rows: the resample made for them alone, whose rows are the same (hoursView).
pub(crate) fn resampled_hours(
    conn: &Connection,
    d: &Dataset,
    stages: &Stages,
    r: &Resampled,
    columns: &[&str],
) -> Result<Vec<Vec<Option<f64>>>> {
    let mut step = r.step.clone();
    step["aggregations"] = columns
        .iter()
        .map(|c| json!({ "column": c, "method": "time_covered" }))
        .collect();
    let hours = Resampled {
        step,
        reads: r.reads.clone(),
    };
    let rows = resampler(conn, &output_before(d, stages)?, &hours)?.rows()?;
    // A row has the series, the period and then the hours of each column.
    let first = r.step["by"].as_array().map_or(0, Vec::len) + 1;
    Ok((first..first + columns.len())
        .map(|at| rows.iter().map(|row| row[at].as_f64()).collect())
        .collect())
}

/// The rows a step list that ends with a resample would make, refused past the most a resample
/// makes (resampleRows), and refused first when its zone cannot place a time in a day
/// (requireResampleTimes). The steps start with the dataset's own.
fn resample_size(
    conn: &Connection,
    d: &Dataset,
    steps: &[Value],
    joins: &crate::join::Joins,
) -> Result<u64> {
    let stages = crate::steps::build(&d.base_columns(), steps, &Places::of(&d.spec), joins)?;
    match &stages.resample {
        Some(r) => {
            let periods = resampler(conn, &output_before(d, &stages)?, r)?;
            periods.require_times()?;
            periods.require_size()
        }
        None => Ok(0),
    }
}

/// Keeps a resample's periods as a table in row order, with a row ID and its place in the
/// resample as the location.
fn write_periods(
    conn: &Connection,
    name: &str,
    cols: &[StageColumn],
    rows: &[Vec<Value>],
) -> Result<()> {
    let defs: Vec<String> = cols
        .iter()
        .map(|c| format!("{} {}", quote_ident(c.id()), sql_type(c.kind)))
        .collect();
    conn.execute_batch(&format!(
        "CREATE OR REPLACE TABLE {} (__rid BIGINT, __loc BIGINT, {});",
        quote_ident(name),
        defs.join(", ")
    ))?;
    let mut app = conn.appender(name)?;
    for (i, row) in rows.iter().enumerate() {
        let mut values = Vec::with_capacity(row.len() + 2);
        values.push(duckdb::types::Value::BigInt(i as i64));
        values.push(duckdb::types::Value::BigInt(i as i64 + 1));
        for (v, c) in row.iter().zip(cols) {
            values.push(stored_value(v, c.kind).ok_or_else(|| {
                EngineError::internal(tx!(
                    "A resampled value of column {} does not fit its type.",
                    c.id()
                ))
            })?);
        }
        app.append_row(duckdb::appender_params_from_iter(values))?;
    }
    app.flush()?;
    Ok(())
}

/// (Re)creates a dataset's views over its working Parquet files. `<view>__all` has every row with
/// the cell edits applied, for looking rows up by ID; `<view>`, which the grid, the checks, the
/// exports and the digests read, leaves the excluded rows out. Its exceptions view also leaves out
/// edited cells, which keep no source text (checks.ts failedText); `<view>__all__exc` keeps every
/// row's source text, as an occurrence shows it.
fn install_views(conn: &Connection, d: &mut Dataset) -> Result<()> {
    let stages = d.stages()?;
    let all = quote_ident(&d.all_view());
    let all_exc = quote_ident(&d.all_exceptions_view());
    let (view, exc) = (quote_ident(&d.view), quote_ident(&d.exceptions_view()));
    let excluded_name = format!("{}__excluded", d.view);
    let (excluded, edited) = (
        quote_ident(&excluded_name),
        quote_ident(&format!("{}__edited", d.view)),
    );
    let rows = format!(
        "read_parquet({})",
        quote_text(&d.rows_file.to_string_lossy())
    );
    conn.execute_batch(&format!(
        "CREATE OR REPLACE VIEW {all_exc} AS SELECT * FROM read_parquet({excf}); \
         CREATE OR REPLACE TABLE {excluded} (rid BIGINT); \
         CREATE OR REPLACE TABLE {edited} (rid BIGINT, col VARCHAR);",
        excf = quote_text(&d.exceptions_file.to_string_lossy()),
    ))?;
    let mut base = format!("SELECT * FROM {rows}");
    if !d.edits.is_empty() {
        let mut select = vec!["b.__rid".to_string(), "b.__loc".to_string()];
        let mut joins = String::new();
        for (i, (col, kind)) in d.columns.iter().enumerate() {
            let q = quote_ident(col);
            let edits: Vec<(u64, &Value)> = d
                .edits
                .range((col.clone(), 0)..=(col.clone(), u64::MAX))
                .map(|((_, r), (v, _))| (*r, v))
                .collect();
            if edits.is_empty() {
                select.push(format!("b.{q}"));
                continue;
            }
            let table = quote_ident(&format!("{}__e{i}", d.view));
            conn.execute_batch(&format!(
                "CREATE OR REPLACE TABLE {table} (rid BIGINT, v {});",
                sql_type(*kind)
            ))?;
            for chunk in edits.chunks(500) {
                let mut values = Vec::with_capacity(chunk.len());
                let mut keys = Vec::with_capacity(chunk.len());
                for (r, v) in chunk {
                    let lit = sql_literal(v, *kind).ok_or_else(|| {
                        EngineError::internal(tx!(
                            "An edit of column {} does not fit its type.",
                            col
                        ))
                    })?;
                    values.push(format!("({r}, {lit})"));
                    keys.push(format!("({r}, {})", quote_text(col)));
                }
                conn.execute_batch(&format!(
                    "INSERT INTO {table} VALUES {}; INSERT INTO {edited} VALUES {};",
                    values.join(", "),
                    keys.join(", ")
                ))?;
            }
            joins.push_str(&format!(" LEFT JOIN {table} e{i} ON e{i}.rid = b.__rid"));
            select.push(format!(
                "CASE WHEN e{i}.rid IS NULL THEN b.{q} ELSE e{i}.v END AS {q}"
            ));
        }
        base = format!("SELECT {} FROM {rows} b{joins}", select.join(", "));
    }
    // Each conversion adds its column to the layer below, so conversions chain in step order.
    // Each layer names the row it reads `__b`, so a join's lookup can tell its keys apart. These
    // layers hold the excluded rows too, which a reading of local times leaves out.
    let left_out = (d.excluded.count() > 0).then_some(excluded.as_str());
    for der in &stages.derived {
        base = der.layer(&base, left_out);
    }
    conn.execute_batch(&format!("CREATE OR REPLACE VIEW {all} AS {base};"))?;
    if d.excluded.count() > 0 {
        let mut app = conn.appender(&excluded_name)?;
        for r in d.excluded.iter() {
            app.append_row(duckdb::params![r as i64])?;
        }
    }
    let mut keep_rows = Vec::new();
    let mut keep_exc = Vec::new();
    if d.excluded.count() > 0 {
        keep_rows.push(format!("__rid NOT IN (SELECT rid FROM {excluded})"));
        keep_exc.push(format!("e.rid NOT IN (SELECT rid FROM {excluded})"));
    }
    if !d.edits.is_empty() {
        keep_exc.push(format!(
            "NOT EXISTS (SELECT 1 FROM {edited} x WHERE x.rid = e.rid AND x.col = e.col)"
        ));
    }
    let filter = |conds: &[String]| {
        if conds.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", conds.join(" AND "))
        }
    };
    let out = quote_ident(&d.out_view());
    let periods = quote_ident(&d.resampled_table());
    conn.execute_batch(&format!(
        "CREATE OR REPLACE VIEW {view} AS SELECT * FROM {all}{}; \
         CREATE OR REPLACE VIEW {exc} AS SELECT e.* FROM {all_exc} e{};",
        filter(&keep_rows),
        filter(&keep_exc),
    ))?;
    if let Some(r) = &stages.resample {
        // The periods are worked out here, in row order, and kept as a table the output reads.
        let rows = resampler(conn, &output_before(d, &stages)?, r)?.rows()?;
        write_periods(conn, &d.resampled_table(), &stages.output, &rows)?;
        conn.execute_batch(&format!(
            "CREATE OR REPLACE VIEW {out} AS SELECT * FROM {periods};"
        ))?;
        d.output_rows = rows.len() as u64;
        return Ok(());
    }
    conn.execute_batch(&format!(
        "CREATE OR REPLACE VIEW {out} AS SELECT * FROM {view}{}; DROP TABLE IF EXISTS {periods};",
        filter(&stages.filters),
    ))?;
    d.output_rows = if stages.filters.is_empty() {
        d.visible_rows()
    } else {
        let n: i64 = conn.query_row(&format!("SELECT count(*) FROM {out}"), [], |r| r.get(0))?;
        n.max(0) as u64
    };
    Ok(())
}

/// What a project's check runs run with: its area, its packs (reducer.ts checkPacksOf), and the
/// conventions and contracts that say which installed packs apply to each dataset.
#[derive(Clone)]
struct RunWith {
    area: Option<[f64; 4]>,
    packs: PackSet,
    conventions: Value,
    contracts: Vec<Value>,
}

impl RunWith {
    /// The packs a dataset's check runs run (packsFor): the built-in packs, then the installed ones
    /// whose conventions the dataset's own agree with (FR-CNV-02).
    fn packs_for(&self, d: &Dataset) -> PackSet {
        self.packs.agreeing(crate::conventions::effective(
            &self.conventions,
            &self.contracts,
            d.contract.as_deref(),
        ))
    }
}

fn run_with(p: &Project) -> RunWith {
    RunWith {
        area: area_of(&p.project_area),
        packs: p.packs.clone(),
        conventions: p.conventions.clone(),
        contracts: p.contracts.clone(),
    }
}

/// Which installed packs apply to each dataset, to tell when a change of conventions changes it.
fn applying(p: &Project) -> Vec<(String, Vec<Value>)> {
    let with = run_with(p);
    p.datasets
        .iter()
        .map(|d| (d.id.clone(), with.packs_for(d).references()))
        .collect()
}

/// Runs the checks again on each dataset whose applying packs a change of conventions changed
/// (recheckWhereChanged), unless a saved issues cache stands in for it.
fn recheck_where_changed(
    conn: &Connection,
    p: &mut Project,
    before: &[(String, Vec<Value>)],
    seq: u64,
    skip: &dyn Fn(&str, u64) -> bool,
) -> Result<()> {
    let after = applying(p);
    let with = run_with(p);
    for (id, packs) in after {
        let was = before.iter().find(|(b, _)| *b == id).map(|(_, x)| x);
        if was != Some(&packs) && !skip(&id, seq) {
            recheck(conn, dataset_mut(p, &id)?, &with, seq)?;
        }
    }
    Ok(())
}

/// A contract as the project keeps it: its name, and its conventions in the recorded order (the
/// log holds their members sorted); null stays null.
fn contract_of(c: &Value) -> Value {
    if c.is_null() {
        return Value::Null;
    }
    json!({ "name": c["name"], "conventions": crate::conventions::recorded(&c["conventions"]) })
}

/// The library with the technology `from` named set to `to`, or removed when `to` is null.
/// Puts `to` in place of the investigation `from` or `to` is of, or takes it away when `to` is
/// null (setInvestigation, FR-MET-09).
fn set_investigation(p: &mut Project, from: &Value, to: &Value) {
    let next = if to.is_null() {
        Value::Null
    } else {
        crate::reconcile::recorded_investigation(to)
    };
    let site = if next.is_null() {
        from["site"].as_str()
    } else {
        next["site"].as_str()
    }
    .unwrap_or_default()
    .to_string();
    crate::reconcile::put_investigation(&mut p.investigations, &site, next);
}

/// Refuses an investigation the project has no room for (requireInvestigationRoom).
fn require_investigation_room(p: &Project) -> Result<()> {
    if p.investigations.len() >= crate::reconcile::MAX_INVESTIGATIONS {
        return Err(EngineError::invalid(
            tx!(
                "The project holds {} investigations, the most it can.",
                crate::reconcile::MAX_INVESTIGATIONS
            ),
            tx!("Remove an investigation the project no longer needs first."),
        ));
    }
    Ok(())
}

fn set_technology(p: &mut Project, from: &Value, to: &Value) {
    let next = if to.is_null() {
        Value::Null
    } else {
        crate::methane::recorded(to)
    };
    let id = if next.is_null() {
        &from["id"]
    } else {
        &next["id"]
    }
    .as_str()
    .unwrap_or_default()
    .to_string();
    crate::methane::put_technology(&mut p.technologies, &id, next);
}

/// A contract set to `next`, or removed when `next` is null; a new one comes last.
fn put_contract(p: &mut Project, name: &str, next: Value) {
    match p.contracts.iter().position(|c| c["name"] == name) {
        Some(at) if next.is_null() => {
            p.contracts.remove(at);
        }
        Some(at) => p.contracts[at] = next,
        None if next.is_null() => {}
        None => p.contracts.push(next),
    }
}

/// Every check of the check packs over a dataset's working view, as a check run does.
fn check_drafts(
    conn: &Connection,
    d: &Dataset,
    with: &RunWith,
    cancel: &AtomicBool,
) -> Result<Vec<Draft>> {
    check_ctx(conn, d, with).run(cancel, &mut |_, _| ())
}

/// What the checks of a dataset see: its working view, its schema and what its import noted.
fn check_ctx<'a>(conn: &'a Connection, d: &'a Dataset, with: &RunWith) -> CheckCtx<'a> {
    CheckCtx {
        conn,
        view: quote_ident(&d.view),
        exceptions: quote_ident(&d.exceptions_view()),
        dataset_id: d.id.clone(),
        row_count: d.row_count,
        columns: d.check_columns(),
        crs: d.places().code().map(String::from),
        geometry_column: d.places().geometry_column,
        notes: &d.notes,
        assumptions: &d.assumptions,
        project_area: with.area,
        packs: with.packs_for(d),
    }
}

/// Runs the checks again after a change recorded by entry `seq`, once a check run has been
/// recorded for the dataset (reducer.ts recheck).
fn recheck(conn: &Connection, d: &mut Dataset, with: &RunWith, seq: u64) -> Result<()> {
    if !d.checked() {
        return Ok(());
    }
    let drafts = check_drafts(conn, d, with, &AtomicBool::new(false))?;
    let n = d.row_count;
    merge_check_run(&mut d.issues, drafts, seq, n);
    Ok(())
}

/// Re-runs, after a change the checks can trace, only the checks it can affect, and keeps every
/// other result of the last run: recheck() would give the same issues. That holds because each
/// change to a checked dataset ends with one run or the other, so the issues present are always
/// what a full run of the dataset as it stands gives.
fn recheck_after(
    conn: &Connection,
    d: &mut Dataset,
    with: &RunWith,
    seq: u64,
    change: Change,
) -> Result<()> {
    if !d.checked() {
        return Ok(());
    }
    let (mut drafts, rerun) =
        check_ctx(conn, d, with).run_after(&change, &AtomicBool::new(false))?;
    drafts.extend(
        d.issues
            .iter()
            .filter(|st| st.present && !rerun.covers(&st.draft))
            .map(|st| st.draft.clone()),
    );
    let n = d.row_count;
    merge_check_run(&mut d.issues, drafts, seq, n);
    Ok(())
}

/// The change a cell edit makes: the values of its column, and of every column computed from it,
/// such as both coordinates a transformation computes from either of its columns.
fn edited(d: &Dataset, column: &str) -> Result<Change> {
    let stages = d.stages()?;
    let mut changed = HashSet::from([column.to_string()]);
    for der in &stages.derived {
        if der.reads.iter().any(|r| changed.contains(r)) {
            changed.insert(der.id.clone());
        }
    }
    Ok(Change::Columns(
        stages
            .working
            .iter()
            .filter(|c| changed.contains(c.id()))
            .map(|c| c.id().to_string())
            .collect(),
    ))
}

/// An issue of the system rule pack about the whole project or one dataset (systemIssue).
fn system_issue(rule_id: &str, dataset_id: &str, message: &str, detail: Value) -> Option<Draft> {
    let pack = crate::rules::latest_pack("tracewell.system")?;
    let rule = pack.rules.iter().find(|r| r.id == rule_id)?;
    // The detail is the engine's English; the rule's sentence around it is translated (D-29).
    let text = crate::rules::rule_text(
        &rule.message,
        &[
            ("detail", crate::rules::Var::Text(message.to_string())),
            ("count", crate::rules::Var::Num(1.0)),
            ("column", crate::rules::Var::Part(tx!("the dataset"))),
            ("unit", crate::rules::Var::Text(String::new())),
        ],
    );
    Some(Draft {
        rule_id: rule.id.clone(),
        rule_version: rule.version.clone(),
        pack_id: pack.id.clone(),
        severity: rule.severity.clone(),
        category: rule.category.clone(),
        dataset_id: dataset_id.to_string(),
        columns: Vec::new(),
        scope: "dataset",
        rows: RowSet::new(0),
        message_text: text.json(),
        message: text.text,
        detail: Some(detail),
    })
}

/// The failed integrity checks of an open or a recovery as issues, one per rule, in the order the
/// rules first failed (project-io.ts finish). An issue names the dataset when its only failure
/// does; otherwise it concerns the whole project.
fn integrity_issues(p: &Project, checks: &[Value]) -> Vec<Draft> {
    let mut by_rule: Vec<(String, Vec<&Value>)> = Vec::new();
    for c in checks.iter().filter(|c| c["ok"] == false) {
        let Some(rule) = c["ruleId"].as_str() else {
            continue;
        };
        match by_rule.iter_mut().find(|(r, _)| r == rule) {
            Some((_, list)) => list.push(c),
            None => by_rule.push((rule.to_string(), vec![c])),
        }
    }
    by_rule
        .into_iter()
        .filter_map(|(rule, list)| {
            let first = list[0];
            let more = if list.len() > 1 {
                format!(" (and {} more)", list.len() - 1)
            } else {
                String::new()
            };
            let dataset = first["target"]
                .as_str()
                .filter(|t| list.len() == 1 && p.datasets.iter().any(|d| d.id == *t))
                .unwrap_or("");
            let detail = json!({
                "checks": list
                    .iter()
                    .map(|c| json!({ "id": c["id"], "detail": c["detail"], "target": c.get("target").cloned().unwrap_or(Value::Null) }))
                    .collect::<Vec<_>>(),
            });
            let message = format!("{}{more}", first["detail"].as_str().unwrap_or(""));
            system_issue(&rule, dataset, &message, detail)
        })
        .collect()
}

/// A system issue as the issue list shows it (systemToIssue): open, with nothing to review row by row.
fn system_to_issue(d: &Draft, seq: u64) -> Value {
    let rule = find_rule(&d.rule_id).map(|(_, r)| r);
    let mut issue = json!({
        "id": d.issue_id(),
        "ruleId": d.rule_id,
        "ruleVersion": d.rule_version,
        "packId": d.pack_id,
        "severity": d.severity,
        "category": d.category,
        "datasetId": d.dataset_id,
        "columns": d.columns,
        "scope": d.scope,
    });
    crate::issues::issue_texts(rule, d, &mut issue);
    crate::issues::extend(
        &mut issue,
        json!({
            "status": "open",
            "counts": { "flagged": 1, "open": 1, "accepted": 0, "excluded": 0, "fixed": 0 },
            "openRows": { "count": 0, "ranges": [] },
            "comments": [],
            "assignee": null,
            "firstSeenSeq": seq,
            "lastCheckedSeq": seq,
        }),
    );
    issue
}

fn dataset_mut<'a>(p: &'a mut Project, id: &str) -> Result<&'a mut Dataset> {
    p.datasets.iter_mut().find(|d| d.id == id).ok_or_else(|| {
        EngineError::not_found(
            tx!("There is no dataset {} in this project.", id),
            tx!("Choose a listed dataset."),
        )
    })
}

/// Who wrote an entry, as an issue comment names them.
fn author(actor: &Value) -> String {
    if actor["kind"] == "user" {
        actor["name"].as_str().unwrap_or_default().to_string()
    } else {
        format!(
            "system ({})",
            actor["component"].as_str().unwrap_or_default()
        )
    }
}

/// What an override entry, or the revert of one, makes of its dataset (overrideOutcome), read
/// from the dataset's original. `seq` is the entry that applies it. The plan of the columns a
/// replayed entry holds is used as it is; an entry made before decision D-53 holds none, so its
/// columns are planned again by the unit names there were then, `names`.
fn override_outcome(
    conn: &Connection,
    p: &Project,
    e: &Value,
    reverted: Option<&Value>,
    env: &ReadEnv,
    seq: u64,
    names: UnitNames,
) -> Result<Outcome> {
    let (property, column, value) = override_of(e, reverted)
        .ok_or_else(|| EngineError::internal(tx!("The entry is not a detection override.")))?;
    let source = reverted.unwrap_or(e);
    let id = source["target"]["datasetId"].as_str().unwrap_or("");
    let d = p.datasets.iter().find(|d| d.id == id).ok_or_else(|| {
        EngineError::not_found(
            tx!("There is no dataset {} in this project.", id),
            tx!("Choose a listed dataset."),
        )
    })?;
    let file_id = d.spec["fileId"].as_str().unwrap_or_default();
    let original = p.original_paths.get(file_id).ok_or_else(|| {
        EngineError::new(
            "PROJECT_INVALID",
            tx!("The original file of dataset {} is missing.", d.id),
            tx!("Open the project from a complete .twp file."),
        )
    })?;
    let path = original_file(original, env.workdir, file_id)?;
    let name = p
        .originals
        .iter()
        .find(|o| o["fileId"] == file_id)
        .and_then(|o| o["name"].as_str())
        .or(d.spec["fileName"].as_str())
        .unwrap_or_default()
        .to_string();
    crate::overrides::outcome(
        conn,
        d,
        &path,
        &name,
        env,
        &env.workdir.join(&p.id),
        &property,
        column.as_deref(),
        &value,
        seq,
        e["payload"].get("spec"),
        names,
    )
}

/// Installs what an override made of a dataset (reducer.ts install), then runs the checks again
/// when `recheck_now` says so. A change of reading setting reads new rows, so the edits,
/// exclusions and issues of the old ones go.
fn install_override(
    conn: &Connection,
    d: &mut Dataset,
    o: Outcome,
    with: &RunWith,
    seq: u64,
    recheck_now: bool,
) -> Result<()> {
    d.spec = o.spec;
    d.columns = o.columns;
    d.assumptions = o.assumptions;
    let mut replaced = Vec::new();
    if let Some(r) = o.reread {
        replaced.push(std::mem::replace(&mut d.rows_file, r.rows_file));
        replaced.push(std::mem::replace(&mut d.exceptions_file, r.exceptions_file));
        d.row_count = r.row_count;
        d.notes = r.notes;
        d.reread = true;
    }
    if o.rows_change {
        d.edits.clear();
        d.excluded = RowSet::new(d.row_count);
        d.exclusions.clear();
        d.issues.clear();
    }
    install_views(conn, d)?;
    for f in replaced {
        if f != d.rows_file && f != d.exceptions_file {
            let _ = std::fs::remove_file(f);
        }
    }
    if recheck_now {
        recheck(conn, d, with, seq)?;
    }
    Ok(())
}

/// Applies a decision entry to the project, as reducer.ts does: issue.accept, rows.exclude,
/// issue.comment, project.area and entry.revert. `reverted` is the entry an entry.revert names.
/// `skip(dataset, seq)` says where a saved issues cache stands in for the entry's effect on a
/// dataset's issues, which is then left out; its other effects always apply.
fn apply_decision(
    conn: &Connection,
    p: &mut Project,
    e: &Value,
    reverted: Option<&Value>,
    skip: &dyn Fn(&str, u64) -> bool,
    env: &ReadEnv,
    prepared: Option<Outcome>,
) -> Result<()> {
    let seq = e["seq"].as_u64().unwrap_or(0);
    let id = e["target"]["datasetId"].as_str().unwrap_or("").to_string();
    let rows_of = |v: &Value| -> Vec<u64> {
        let mut rows: Vec<u64> = v
            .as_array()
            .map(|a| a.iter().filter_map(Value::as_u64).collect())
            .unwrap_or_default();
        rows.sort_unstable();
        rows
    };
    match e["action"].as_str().unwrap_or("") {
        "issue.accept" => {
            if skip(&id, seq) {
                return Ok(());
            }
            let d = dataset_mut(p, &id)?;
            let Some(st) = d
                .issues
                .iter_mut()
                .find(|s| e["target"]["issueId"] == s.id.as_str())
            else {
                return Ok(());
            };
            let all = e["payload"]["rows"] == "all";
            if all || st.draft.scope != "rows" {
                st.accepted_whole = true;
            }
            let rows: Vec<u64> = if all {
                st.current.iter().collect()
            } else {
                rows_of(&e["payload"]["rows"])
            };
            for r in rows {
                st.accepted.insert(r);
                st.decided_by.insert(r, seq);
            }
        }
        "rows.exclude" => {
            let with = run_with(p);
            let d = dataset_mut(p, &id)?;
            let rows = rows_of(&e["payload"]["rows"]);
            for &r in &rows {
                d.excluded.insert(r);
            }
            d.exclusions.push((seq, rows));
            install_views(conn, d)?;
            if !skip(&id, seq) {
                recheck(conn, d, &with, seq)?;
            }
        }
        "cell.edit" => {
            let with = run_with(p);
            let d = dataset_mut(p, &id)?;
            let row = e["target"]["rowId"].as_u64().unwrap_or(0);
            let col = e["target"]["columnId"].as_str().unwrap_or("").to_string();
            d.edits.insert((col.clone(), row), (e["new"].clone(), seq));
            install_views(conn, d)?;
            if !skip(&id, seq) {
                let change = edited(d, &col)?;
                recheck_after(conn, d, &with, seq, change)?;
            }
        }
        "step.apply" => {
            let with = run_with(p);
            let step_id = e["target"]["stepId"].as_str().unwrap_or("").to_string();
            let n: u64 = step_id.trim_start_matches('s').parse().unwrap_or(0);
            p.next_step = p.next_step.max(n + 1);
            let mut step = e["new"].clone();
            step["id"] = json!(step_id);
            step["seq"] = json!(seq);
            // A join keeps the other dataset's output as it is now, so a replay rebuilds it alike.
            let join = if step["kind"] == "join" {
                Some(snapshot_join(conn, p, &step, seq)?)
            } else {
                None
            };
            let d = dataset_mut(p, &id)?;
            if let Some(j) = join {
                d.joins.insert(step_id.clone(), j);
            }
            let working = crate::steps::is_working_step(&step);
            d.steps.push(step);
            install_views(conn, d)?;
            if working && !skip(&id, seq) {
                recheck(conn, d, &with, seq)?;
            }
        }
        "step.remove" => {
            let with = run_with(p);
            let d = dataset_mut(p, &id)?;
            let step_id = &e["target"]["stepId"];
            let working = d
                .steps
                .iter()
                .any(|st| st["id"] == *step_id && crate::steps::is_working_step(st));
            d.steps.retain(|st| st["id"] != *step_id);
            install_views(conn, d)?;
            if working && !skip(&id, seq) {
                recheck(conn, d, &with, seq)?;
            }
        }
        "detection.override" => {
            let with = run_with(p);
            let o = match prepared {
                Some(o) => o,
                None => override_outcome(conn, p, e, None, env, seq, UnitNames::First)?,
            };
            let d = dataset_mut(p, &id)?;
            install_override(conn, d, o, &with, seq, !skip(&id, seq))?;
        }
        "recipe.apply" => {
            let r = &e["payload"]["recipe"];
            dataset_mut(p, &id)?.recipe = json!({
                "id": r["id"],
                "name": r["name"],
                "version": r["version"],
                "baseline": r["baseline"],
                "export": r["export"],
            });
        }
        "issue.comment" => {
            if skip(&id, seq) {
                return Ok(());
            }
            let d = dataset_mut(p, &id)?;
            if let Some(st) = d
                .issues
                .iter_mut()
                .find(|s| e["target"]["issueId"] == s.id.as_str())
            {
                st.comments.push(json!({ "seq": seq, "at": e["at"], "by": author(&e["actor"]), "text": e["new"] }));
            }
        }
        "issue.assign" => {
            if skip(&id, seq) {
                return Ok(());
            }
            let d = dataset_mut(p, &id)?;
            if let Some(st) = d
                .issues
                .iter_mut()
                .find(|s| e["target"]["issueId"] == s.id.as_str())
            {
                st.assignee = e["new"].as_str().map(String::from);
            }
        }
        // A sign-off changes nothing in the project: its stamps are read from the log (roles.rs).
        "dataset.signoff" => {}
        "project.area" => {
            p.project_area = e["new"].clone();
            let with = run_with(p);
            for d in &mut p.datasets {
                if !skip(&d.id, seq) {
                    recheck_after(conn, d, &with, seq, Change::Area)?;
                }
            }
        }
        "project.conventions" => {
            let before = applying(p);
            // The log holds its members sorted; the project keeps them in the recorded order.
            p.conventions = crate::conventions::recorded(&e["new"]);
            recheck_where_changed(conn, p, &before, seq, skip)?;
        }
        "contract.set" => {
            let before = applying(p);
            let next = contract_of(&e["new"]);
            let name = if next.is_null() {
                e["old"]["name"].clone()
            } else {
                next["name"].clone()
            };
            put_contract(p, name.as_str().unwrap_or_default(), next);
            recheck_where_changed(conn, p, &before, seq, skip)?;
        }
        "dataset.contract" => {
            let before = applying(p);
            dataset_mut(p, &id)?.contract = e["new"].as_str().map(String::from);
            recheck_where_changed(conn, p, &before, seq, skip)?;
        }
        // Where a dataset sits changes no value and no check (FR-PRJ-05).
        "dataset.place" => dataset_mut(p, &id)?.place = place_of(&e["new"]),
        // A methane role changes no value and no check; the hierarchy is read when asked for (FR-MET-02).
        // Entries of protocol 0.26 have no rate, uncertainty, time or hours columns, and entries
        // before 0.32 no wind direction column: they read as unset.
        "dataset.methane" => {
            dataset_mut(p, &id)?.methane_role = crate::methane::role_of_entry(&e["new"])
        }
        // The technology library changes no value and no check (FR-MET-01).
        "project.technology" => set_technology(p, &e["old"], &e["new"]),
        // The settings change no value and no check: a reconciliation reads them when it runs.
        "project.reconciliation" => p.reconciliation = e["new"].clone(),
        // An investigation changes no value and no check: a reconciliation reads its adjustment.
        "project.investigation" => set_investigation(p, &e["old"], &e["new"]),
        // The settings change no value and no check: an attribution reads them when it runs.
        "project.attribution" => p.attribution = e["new"].clone(),
        "rulepack.install" => {
            let info = e["new"].clone();
            let pack = e["payload"]["pack"].clone();
            if !crate::rulepacks::pack_valid(&pack) {
                return Err(EngineError::new(
                    "INTERNAL",
                    tx!(
                        "The rule-pack {} {} recorded in entry {} does not follow the rule-pack format.",
                        info["id"].as_str().unwrap_or(""),
                        info["version"].as_str().unwrap_or(""),
                        seq
                    ),
                    tx!(
                        "Open the project file this project was saved as, or install the rule-pack again."
                    ),
                ));
            }
            p.pack_texts.insert(
                info["sha256"].as_str().unwrap_or("").to_string(),
                crate::canonical::canonical_json(&pack),
            );
            p.packs.install(Installed::new(info, pack));
        }
        // Later check runs, and the checks a later change runs again, run the new releases (D-47).
        "rulepack.update" => p.packs.set_builtin(releases_named(&e["new"], seq)?),
        "entry.revert" => {
            let Some(target) = reverted else {
                return Ok(());
            };
            let target_seq = target["seq"].as_u64().unwrap_or(0);
            p.reverted.insert(target_seq);
            let tid = target["target"]["datasetId"]
                .as_str()
                .unwrap_or("")
                .to_string();
            match target["action"].as_str().unwrap_or("") {
                "step.apply" => {
                    let with = run_with(p);
                    let d = dataset_mut(p, &tid)?;
                    d.steps.retain(|st| st["id"] != target["target"]["stepId"]);
                    install_views(conn, d)?;
                    if !skip(&tid, seq) {
                        recheck(conn, d, &with, seq)?;
                    }
                }
                "cell.edit" => {
                    let with = run_with(p);
                    let d = dataset_mut(p, &tid)?;
                    let row = target["target"]["rowId"].as_u64().unwrap_or(0);
                    let col = target["target"]["columnId"]
                        .as_str()
                        .unwrap_or("")
                        .to_string();
                    if target["payload"]["previousEditSeq"].is_null() {
                        d.edits.remove(&(col.clone(), row));
                    } else {
                        d.edits
                            .insert((col.clone(), row), (target["old"].clone(), seq));
                    }
                    install_views(conn, d)?;
                    if !skip(&tid, seq) {
                        let change = edited(d, &col)?;
                        recheck_after(conn, d, &with, seq, change)?;
                    }
                }
                "issue.accept" => {
                    if skip(&tid, seq) {
                        return Ok(());
                    }
                    let d = dataset_mut(p, &tid)?;
                    if let Some(st) = d
                        .issues
                        .iter_mut()
                        .find(|s| target["target"]["issueId"] == s.id.as_str())
                    {
                        st.accepted_whole = false;
                        let undone: Vec<u64> = st
                            .decided_by
                            .iter()
                            .filter(|(_, by)| **by == target_seq)
                            .map(|(r, _)| *r)
                            .collect();
                        for r in undone {
                            st.decided_by.remove(&r);
                            st.accepted.remove(r);
                        }
                    }
                }
                "rows.exclude" => {
                    let with = run_with(p);
                    let d = dataset_mut(p, &tid)?;
                    d.exclusions.retain(|(by, _)| *by != target_seq);
                    let mut excluded = RowSet::new(d.row_count);
                    for (_, rows) in &d.exclusions {
                        for &r in rows {
                            excluded.insert(r);
                        }
                    }
                    d.excluded = excluded;
                    install_views(conn, d)?;
                    if !skip(&tid, seq) {
                        recheck(conn, d, &with, seq)?;
                    }
                }
                "project.area" => {
                    p.project_area = target["old"].clone();
                    let with = run_with(p);
                    for d in &mut p.datasets {
                        if !skip(&d.id, seq) {
                            recheck_after(conn, d, &with, seq, Change::Area)?;
                        }
                    }
                }
                "project.conventions" => {
                    let before = applying(p);
                    p.conventions = crate::conventions::recorded(&target["old"]);
                    recheck_where_changed(conn, p, &before, seq, skip)?;
                }
                "contract.set" => {
                    let before = applying(p);
                    let old = contract_of(&target["old"]);
                    let name = if old.is_null() {
                        target["new"]["name"].clone()
                    } else {
                        old["name"].clone()
                    };
                    put_contract(p, name.as_str().unwrap_or_default(), old);
                    recheck_where_changed(conn, p, &before, seq, skip)?;
                }
                "dataset.contract" => {
                    let before = applying(p);
                    dataset_mut(p, &tid)?.contract = target["old"].as_str().map(String::from);
                    recheck_where_changed(conn, p, &before, seq, skip)?;
                }
                "dataset.place" => dataset_mut(p, &tid)?.place = place_of(&target["old"]),
                "dataset.methane" => {
                    dataset_mut(p, &tid)?.methane_role =
                        crate::methane::role_of_entry(&target["old"]);
                }
                "project.technology" => set_technology(p, &target["new"], &target["old"]),
                "project.reconciliation" => p.reconciliation = target["old"].clone(),
                "project.investigation" => set_investigation(p, &target["new"], &target["old"]),
                "project.attribution" => p.attribution = target["old"].clone(),
                "detection.override" => {
                    let with = run_with(p);
                    let o = match prepared {
                        Some(o) => o,
                        None => {
                            override_outcome(conn, p, e, Some(target), env, seq, UnitNames::First)?
                        }
                    };
                    let d = dataset_mut(p, &tid)?;
                    install_override(conn, d, o, &with, seq, !skip(&tid, seq))?;
                }
                other => {
                    return Err(EngineError::unsupported(format!(
                        "reverting {other} entries"
                    )));
                }
            }
        }
        other => {
            return Err(EngineError::unsupported(format!(
                "replaying {other} entries"
            )));
        }
    }
    Ok(())
}

const MIN_REASON_LENGTH: usize = 3;

/// The decision's reason, trimmed, or REASON_REQUIRED when it is shorter than the minimum
/// (requireReason). Length counts UTF-16 units without white space, as JavaScript does.
fn reason_of(v: &Value) -> Result<String> {
    let text = v
        .as_str()
        .unwrap_or("")
        .trim_matches(crate::units::is_js_space)
        .to_string();
    let length: usize = text
        .chars()
        .filter(|c| !crate::units::is_js_space(*c))
        .map(char::len_utf16)
        .sum();
    if length < MIN_REASON_LENGTH {
        return Err(EngineError::new(
            "REASON_REQUIRED",
            tx!(
                "A reason of at least {} characters is required; it is recorded in the audit log.",
                MIN_REASON_LENGTH
            ),
            tx!("Say briefly why, for example \"Re-sent value; the field sheet confirms 1205.3\"."),
        ));
    }
    Ok(text)
}

/// A number as JavaScript writes it in a message.
fn js_number(v: &Value) -> String {
    v.as_f64()
        .map_or_else(|| v.to_string(), crate::canonical::canonical_number)
}

/// The dataset and the issue with this ID (issueOf).
fn issue_of<'a>(p: &'a Project, id: &Value) -> Result<(&'a Dataset, &'a IssueState)> {
    let id = id.as_str().unwrap_or("");
    p.datasets
        .iter()
        .find_map(|d| d.issues.iter().find(|s| s.id == id).map(|s| (d, s)))
        .ok_or_else(|| {
            EngineError::not_found(
                tx!("There is no issue {}.", id),
                tx!("Refresh the issues list and choose a listed issue."),
            )
        })
}

/// Requested rows, distinct and in ascending order, as `[...new Set(rows)].sort((a, b) => a - b)`.
fn distinct_rows(v: &Value) -> Vec<f64> {
    let mut rows: Vec<f64> = v
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_f64).collect())
        .unwrap_or_default();
    rows.sort_by(|a, b| a.total_cmp(b));
    rows.dedup();
    rows
}

fn row_id(r: f64, n: u64) -> Option<u64> {
    (r.fract() == 0.0 && r >= 0.0 && r < n as f64).then_some(r as u64)
}

const REVERTIBLE: [&str; 15] = [
    "cell.edit",
    "issue.accept",
    "rows.exclude",
    "step.apply",
    "detection.override",
    "project.area",
    "project.conventions",
    "contract.set",
    "dataset.contract",
    "dataset.place",
    "dataset.methane",
    "project.technology",
    "project.reconciliation",
    "project.investigation",
    "project.attribution",
];

/// The longest name of a site or an asset, in UTF-16 code units (MAX_PLACE_NAME).
const MAX_PLACE_NAME: usize = 80;

/// A site's or an asset's name, trimmed (placeName); refused when missing or too long.
fn place_name(value: Option<&Value>, asset: bool) -> Result<String> {
    let Some(name) = value
        .and_then(Value::as_str)
        .map(|n| n.trim_matches(crate::units::is_js_space))
        .filter(|n| !n.is_empty())
    else {
        return Err(if asset {
            EngineError::invalid(
                tx!("Name the asset."),
                tx!("Type the asset's name, or choose no asset."),
            )
        } else {
            EngineError::invalid(
                tx!("Name the site."),
                tx!("Type the site's name, or choose no site."),
            )
        });
    };
    if name.encode_utf16().count() > MAX_PLACE_NAME {
        return Err(EngineError::invalid(
            if asset {
                tx!(
                    "The asset's name is longer than {} characters.",
                    MAX_PLACE_NAME
                )
            } else {
                tx!(
                    "The site's name is longer than {} characters.",
                    MAX_PLACE_NAME
                )
            },
            tx!("Shorten the name."),
        ));
    }
    Ok(name.to_string())
}

/// A dataset's place as an entry records it: an object, or None for null.
fn place_of(v: &Value) -> Option<Value> {
    (!v.is_null()).then(|| v.clone())
}

/// How to enter a value of each type, for the fix of a refused edit (decisions.ts EXAMPLES); each
/// a whole message to translate.
fn example(typ: &str) -> crate::error::Text {
    match typ {
        "string" => tx!("Enter any text."),
        "integer" => tx!("Enter a whole number such as 42."),
        "number" => tx!("Enter a number such as 1205.3."),
        "boolean" => tx!("Enter true or false."),
        "date" => tx!("Enter a date such as 2026-01-31."),
        "datetime" => tx!("Enter a date and time such as 2026-01-31T06:00:00Z."),
        _ => tx!("Enter a GeoJSON geometry."),
    }
}

/// A parsed cell as the protocol carries it.
pub fn cell_json(c: &crate::parse::Cell) -> Value {
    use crate::parse::Cell;
    match c {
        Cell::Null => Value::Null,
        Cell::Text(s) => json!(s),
        Cell::Number(x) => json!(x),
        Cell::Bool(b) => json!(b),
        Cell::Date(days) => json!({ "date": date_text(*days) }),
        Cell::DateTime(ms) => json!({ "datetime": iso_from_millis(*ms) }),
    }
}

/// An edit_cell decision as its cell.edit draft (editDraft): text is parsed with the column's
/// parser, a value is checked against the column's type.
fn edit_draft(conn: &Connection, p: &Project, d: &Value) -> Result<Map<String, Value>> {
    let reason = reason_of(&d["reason"])?;
    let id = d["datasetId"].as_str().unwrap_or("");
    let ds = p.datasets.iter().find(|x| x.id == id).ok_or_else(|| {
        EngineError::not_found(
            tx!("There is no dataset {} in this project.", id),
            tx!("Choose a listed dataset."),
        )
    })?;
    let row = d["rowId"]
        .as_f64()
        .and_then(|r| row_id(r, ds.row_count))
        .ok_or_else(|| {
            EngineError::not_found(
                tx!("Dataset {} has no row {}.", ds.id, js_number(&d["rowId"])),
                tx!("Choose a row shown in the data grid."),
            )
        })?;
    let col = d["columnId"].as_str().unwrap_or("");
    let plan = ds.spec["columns"]
        .as_array()
        .and_then(|cs| cs.iter().find(|c| c["id"] == col))
        .ok_or_else(|| {
            if ds
                .stages()
                .is_ok_and(|s| s.working.iter().any(|c| c.id() == col))
            {
                EngineError::invalid(
                    tx!("A converted column is calculated from its source and cannot be edited."),
                    tx!("Edit the value in the source column instead."),
                )
            } else {
                EngineError::not_found(
                    tx!("Dataset {} has no column {}.", ds.id, col),
                    tx!("Choose a listed column."),
                )
            }
        })?;
    let kind = ds
        .columns
        .iter()
        .find(|(c, _)| c == col)
        .map(|(_, k)| *k)
        .ok_or_else(|| EngineError::internal(tx!("Column {} has no type.", col)))?;
    let typ = plan["type"]["value"].as_str().unwrap_or("string");
    let name = plan["name"].as_str().unwrap_or(col);
    let input = &d["value"];
    let value = if let Some(text) = input.get("text").and_then(Value::as_str) {
        let csv = import_plan(&ds.spec)?;
        let parser = &csv
            .columns
            .iter()
            .find(|c| c.id == col)
            .ok_or_else(|| EngineError::internal(tx!("Column {} has no parser.", col)))?
            .parser;
        match parser.parse(Some(text)) {
            crate::parse::Parsed::Value(cell, _) => cell_json(&cell),
            crate::parse::Parsed::Failed(_) => {
                return Err(EngineError::invalid(
                    tx!(
                        "\"{}\" is not a valid {} value for {}.",
                        text,
                        crate::checks::type_text(typ),
                        name
                    ),
                    example(typ),
                ));
            }
        }
    } else if let (None, Some(v)) = (input.get("text"), input.get("value")) {
        let v = v.clone();
        let fits = match kind {
            _ if v.is_null() => true,
            Kind::Integer => v
                .as_f64()
                .is_some_and(|x| x.fract() == 0.0 && x.abs() <= 9_007_199_254_740_991.0),
            _ => {
                sql_literal(&v, kind).is_some()
                    && match kind {
                        Kind::Date => v.as_object().is_some_and(|o| o.len() == 1),
                        Kind::DateTime => v.as_object().is_some_and(|o| o.len() == 1),
                        _ => true,
                    }
            }
        };
        if !fits {
            return Err(EngineError::invalid(
                tx!(
                    "The value does not fit {}, which holds {} values.",
                    name,
                    crate::checks::type_text(typ)
                ),
                example(typ),
            ));
        }
        v
    } else {
        // An edit that names no value is not one that empties the cell.
        return Err(EngineError::invalid(
            tx!("The edit gives no value for {}.", name),
            tx!("Give the new value as text or as a typed value."),
        ));
    };
    let mut stmt = conn.prepare(&format!(
        "SELECT __loc, {} FROM {} WHERE __rid = ?",
        quote_ident(col),
        quote_ident(&ds.all_view())
    ))?;
    let mut rows = stmt.query(duckdb::params![row as i64])?;
    let (loc, old) = match rows.next()? {
        Some(r) => (r.get::<_, i64>(0)?, Engine::cell(r, 1, kind)?),
        None => {
            return Err(EngineError::internal(tx!(
                "Row {} of dataset {} is missing.",
                row,
                ds.id
            )));
        }
    };
    let previous = ds.edits.get(&(col.to_string(), row)).map(|(_, by)| *by);
    let mut target = json!({
        "datasetId": ds.id,
        "rowId": row,
        "columnId": col,
        "locator": locator(&ds.spec, loc, Some(plan)),
    });
    if let Some(issue) = d.get("issueId").filter(|v| !v.is_null()) {
        target["issueId"] = issue.clone();
    }
    let mut e = draft("cell.edit", target);
    e.insert("old".into(), old);
    e.insert("new".into(), value);
    e.insert("reason".into(), json!(reason));
    e.insert("payload".into(), json!({ "previousEditSeq": previous }));
    Ok(e)
}

/// Validates a decision and turns it into its audit draft, as decisions.ts does. Edits and
/// detection overrides are refused until the native engine has steps and overrides.
fn decision_draft(conn: &Connection, p: &Project, d: &Value) -> Result<Map<String, Value>> {
    let kind = d["kind"].as_str().unwrap_or("");
    let entry = match kind {
        "edit_cell" => edit_draft(conn, p, d)?,
        "accept_issue" => {
            let reason = reason_of(&d["reason"])?;
            let (ds, st) = issue_of(p, &d["issueId"])?;
            let rows = if st.draft.scope != "rows" {
                if !st.present || st.accepted_whole {
                    return Err(EngineError::invalid(
                        tx!("This issue is not open."),
                        tx!("Choose an open issue."),
                    ));
                }
                json!("all")
            } else {
                let open = open_rows(st, &ds.excluded);
                let rows: Vec<f64> = if d["rows"] == "all" {
                    open.iter().map(|r| r as f64).collect()
                } else {
                    distinct_rows(&d["rows"])
                };
                let not_open: Vec<String> = rows
                    .iter()
                    .filter(|&&r| row_id(r, ds.row_count).is_none_or(|r| !open.contains(r)))
                    .map(|&r| js_number(&json!(r)))
                    .collect();
                if !not_open.is_empty() {
                    return Err(EngineError::invalid(
                        tx!(
                            "Rows {} are not open in this issue.",
                            not_open[..not_open.len().min(5)].join(", ")
                        ),
                        tx!("Choose rows the issue currently flags."),
                    ));
                }
                if rows.is_empty() {
                    return Err(EngineError::invalid(
                        tx!("The issue has no open rows to accept."),
                        tx!("Choose an issue with open rows."),
                    ));
                }
                json!(rows.iter().map(|&r| r as u64).collect::<Vec<_>>())
            };
            let mut e = draft(
                "issue.accept",
                json!({ "datasetId": ds.id, "issueId": st.id }),
            );
            e.insert("reason".into(), json!(reason));
            e.insert("payload".into(), json!({ "rows": rows }));
            e
        }
        "exclude_rows" => {
            let reason = reason_of(&d["reason"])?;
            let id = d["datasetId"].as_str().unwrap_or("");
            let ds = p.datasets.iter().find(|x| x.id == id).ok_or_else(|| {
                EngineError::not_found(
                    tx!("There is no dataset {} in this project.", id),
                    tx!("Choose a listed dataset."),
                )
            })?;
            let rows: Vec<u64> = if d["rows"].is_array() {
                let rows = distinct_rows(&d["rows"]);
                if let Some(bad) = rows.iter().find(|&&r| row_id(r, ds.row_count).is_none()) {
                    return Err(EngineError::not_found(
                        tx!("Dataset {} has no row {}.", ds.id, js_number(&json!(bad))),
                        tx!("Choose rows shown in the data grid."),
                    ));
                }
                rows.iter().map(|&r| r as u64).collect()
            } else {
                let (owner, st) = issue_of(p, &d["rows"]["issueId"])?;
                if owner.id != ds.id {
                    return Err(EngineError::invalid(
                        tx!("The issue belongs to another dataset."),
                        tx!("Choose an issue of this dataset."),
                    ));
                }
                open_rows(st, &ds.excluded).iter().collect()
            };
            let rows: Vec<u64> = rows
                .into_iter()
                .filter(|&r| !ds.excluded.contains(r))
                .collect();
            if rows.is_empty() {
                return Err(EngineError::invalid(
                    tx!("Every chosen row is already excluded."),
                    tx!("Choose rows that are still included."),
                ));
            }
            let mut e = draft("rows.exclude", json!({ "datasetId": ds.id }));
            e.insert("reason".into(), json!(reason));
            e.insert(
                "payload".into(),
                json!({ "count": rows.len(), "rows": rows }),
            );
            e
        }
        "comment_issue" => {
            let (ds, st) = issue_of(p, &d["issueId"])?;
            let text = d["text"]
                .as_str()
                .unwrap_or("")
                .trim_matches(crate::units::is_js_space);
            if text.is_empty() {
                return Err(EngineError::invalid(
                    tx!("The comment is empty."),
                    tx!("Type a comment."),
                ));
            }
            let mut e = draft(
                "issue.comment",
                json!({ "datasetId": ds.id, "issueId": st.id }),
            );
            e.insert("new".into(), json!(text));
            e
        }
        "assign_issue" => {
            let reason = reason_of(&d["reason"])?;
            let (ds, st) = issue_of(p, &d["issueId"])?;
            let max = crate::roles::ASSIGNEE_MAX_LENGTH;
            let next = match d.get("assignee") {
                Some(Value::Null) => Some(None),
                Some(Value::String(s)) => {
                    let t = s.trim_matches(crate::units::is_js_space);
                    (!t.is_empty() && t.encode_utf16().count() <= max).then(|| Some(t.to_string()))
                }
                _ => None,
            };
            let Some(next) = next else {
                return Err(EngineError::invalid(
                    tx!(
                        "An assignee is a name of 1 to {} characters, or no one.",
                        max
                    ),
                    tx!("Type the name of the person to assign the issue to, or choose no one."),
                ));
            };
            if next == st.assignee {
                return Err(match &next {
                    None => EngineError::invalid(
                        tx!("The issue is not assigned to anyone."),
                        tx!("Choose someone to assign it to."),
                    ),
                    Some(n) => EngineError::invalid(
                        tx!("The issue is already assigned to {}.", n),
                        tx!("Choose someone else, or close the dialog."),
                    ),
                });
            }
            let mut e = draft(
                "issue.assign",
                json!({ "datasetId": ds.id, "issueId": st.id }),
            );
            e.insert("old".into(), json!(st.assignee));
            e.insert("new".into(), json!(next));
            e.insert("reason".into(), json!(reason));
            e
        }
        "sign_off" => {
            let reason = reason_of(&d["reason"])?;
            let id = d["datasetId"].as_str().unwrap_or("");
            let ds = p.datasets.iter().find(|x| x.id == id).ok_or_else(|| {
                EngineError::not_found(
                    tx!("There is no dataset {} in this project.", id),
                    tx!("Choose a listed dataset."),
                )
            })?;
            let status = d.get("status");
            if !status
                .and_then(Value::as_str)
                .is_some_and(|s| s == "approved" || s == "changes_requested")
            {
                let shown =
                    status.map_or_else(|| "undefined".to_string(), crate::canonical::stringify);
                return Err(EngineError::invalid(
                    tx!(
                        "The sign-off status {} is not \"approved\" or \"changes_requested\".",
                        shown
                    ),
                    tx!("Approve the dataset, or request changes."),
                ));
            }
            if !ds.checked() {
                return Err(EngineError::invalid(
                    tx!(
                        "{} has not been checked, so it cannot be signed off.",
                        ds.name
                    ),
                    tx!("Ask the analyst to run the checks first."),
                ));
            }
            let previous = crate::roles::sign_offs(p.log.entries())
                .get(&ds.id)
                .and_then(|l| l.last())
                .map_or(Value::Null, |s| s["status"].clone());
            let mut e = draft("dataset.signoff", json!({ "datasetId": ds.id }));
            e.insert("old".into(), previous);
            e.insert("new".into(), json!({ "status": status }));
            e.insert("reason".into(), json!(reason));
            e
        }
        "set_project_area" => {
            let reason = reason_of(&d["reason"])?;
            let b = &d["bbox"];
            if !b.is_null() {
                let valid = area_of(b).is_some_and(|[w, s, e, n]| {
                    [w, s, e, n].iter().all(|x| x.is_finite())
                        && w.abs() <= 180.0
                        && e.abs() <= 180.0
                        && s >= -90.0
                        && n <= 90.0
                        && s <= n
                });
                if !valid {
                    return Err(EngineError::invalid(
                        tx!("The project area is not a valid longitude/latitude box."),
                        tx!("Enter west, south, east and north in degrees (south ≤ north)."),
                    ));
                }
            }
            let mut e = draft("project.area", json!({}));
            e.insert("old".into(), p.project_area.clone());
            e.insert("new".into(), b.clone());
            e.insert("reason".into(), json!(reason));
            e
        }
        "set_conventions" => {
            let reason = reason_of(&d["reason"])?;
            if let Some(problem) = crate::conventions::problem(&d["conventions"]) {
                return Err(EngineError::invalid(
                    tx!("The conventions are not valid: {}.", problem),
                    tx!(
                        "Choose each convention from its list or leave it unset, and give a tonne-to-energy factor greater than 0 with its unit and its source."
                    ),
                ));
            }
            let next = crate::conventions::recorded(&d["conventions"]);
            if crate::canonical::canonical_json(&next)
                == crate::canonical::canonical_json(&p.conventions)
            {
                return Err(EngineError::invalid(
                    tx!("The project already works to these conventions."),
                    tx!("Change at least one convention, or close the dialog."),
                ));
            }
            require_step_conventions(
                p,
                &ConventionsChange {
                    conventions: Some(&next),
                    ..Default::default()
                },
            )?;
            let mut e = draft("project.conventions", json!({}));
            e.insert("old".into(), p.conventions.clone());
            e.insert("new".into(), next);
            e.insert("reason".into(), json!(reason));
            e
        }
        "set_contract" => {
            let reason = reason_of(&d["reason"])?;
            let Some(name) = d["name"]
                .as_str()
                .map(|n| n.trim_matches(crate::units::is_js_space))
                .filter(|n| !n.is_empty())
            else {
                return Err(EngineError::invalid(
                    tx!("Name the contract."),
                    tx!("Type the contract's name."),
                ));
            };
            let max = crate::conventions::MAX_CONTRACT_NAME;
            if name.encode_utf16().count() > max {
                return Err(EngineError::invalid(
                    tx!("The contract's name is longer than {} characters.", max),
                    tx!("Shorten the name."),
                ));
            }
            let existing = p.contracts.iter().find(|c| c["name"] == name).cloned();
            let mut e = draft("contract.set", json!({}));
            if d.get("conventions") == Some(&Value::Null) {
                let Some(existing) = existing else {
                    return Err(EngineError::not_found(
                        tx!("There is no contract named {}.", name),
                        tx!("Choose a listed contract."),
                    ));
                };
                if let Some(under) = p
                    .datasets
                    .iter()
                    .find(|x| x.contract.as_deref() == Some(name))
                {
                    return Err(EngineError::invalid(
                        tx!(
                            "Dataset {} works to contract {}, so the contract cannot be removed.",
                            under.id,
                            name
                        ),
                        tx!(
                            "Place the dataset under another contract or the project's conventions first."
                        ),
                    ));
                }
                e.insert("old".into(), existing);
                e.insert("new".into(), Value::Null);
            } else {
                if let Some(problem) = crate::conventions::problem(&d["conventions"]) {
                    return Err(EngineError::invalid(
                        tx!("The conventions are not valid: {}.", problem),
                        tx!(
                            "Choose each convention from its list or leave it unset, and give a tonne-to-energy factor greater than 0 with its unit and its source."
                        ),
                    ));
                }
                let next = json!({
                    "name": name,
                    "conventions": crate::conventions::recorded(&d["conventions"]),
                });
                if existing.as_ref().is_some_and(|c| {
                    crate::canonical::canonical_json(&c["conventions"])
                        == crate::canonical::canonical_json(&next["conventions"])
                }) {
                    return Err(EngineError::invalid(
                        tx!("Contract {} already works to these conventions.", name),
                        tx!("Change at least one convention, or close the dialog."),
                    ));
                }
                require_step_conventions(
                    p,
                    &ConventionsChange {
                        contract: Some(&next),
                        ..Default::default()
                    },
                )?;
                e.insert("old".into(), existing.unwrap_or(Value::Null));
                e.insert("new".into(), next);
            }
            e.insert("reason".into(), json!(reason));
            e
        }
        "assign_contract" => {
            let reason = reason_of(&d["reason"])?;
            let ds = p
                .datasets
                .iter()
                .find(|x| d["datasetId"] == x.id.as_str())
                .ok_or_else(|| {
                    EngineError::not_found(
                        tx!(
                            "There is no dataset {} in this project.",
                            crate::join::js_text(d.get("datasetId"))
                        ),
                        tx!("Choose a listed dataset."),
                    )
                })?;
            let contract = d.get("contract");
            let named = match contract {
                Some(Value::Null) => None,
                Some(Value::String(name)) if p.contracts.iter().any(|c| c["name"] == *name) => {
                    Some(name.clone())
                }
                _ => {
                    return Err(EngineError::not_found(
                        tx!(
                            "There is no contract named {}.",
                            crate::join::js_text(contract)
                        ),
                        tx!("Choose a listed contract."),
                    ));
                }
            };
            if ds.contract == named {
                return Err(EngineError::invalid(
                    tx!(
                        "Dataset {} already works to {}.",
                        ds.id,
                        named.as_ref().map_or_else(
                            || "the project's conventions".to_string(),
                            |n| format!("contract {n}")
                        )
                    ),
                    tx!("Choose another contract, or close the dialog."),
                ));
            }
            require_step_conventions(
                p,
                &ConventionsChange {
                    under: Some((&ds.id, named.as_deref())),
                    ..Default::default()
                },
            )?;
            let mut e = draft("dataset.contract", json!({ "datasetId": ds.id }));
            e.insert("old".into(), json!(ds.contract));
            e.insert("new".into(), json!(named));
            e.insert("reason".into(), json!(reason));
            e
        }
        "place_dataset" => {
            let reason = reason_of(&d["reason"])?;
            let ds = p
                .datasets
                .iter()
                .find(|x| d["datasetId"] == x.id.as_str())
                .ok_or_else(|| {
                    EngineError::not_found(
                        tx!(
                            "There is no dataset {} in this project.",
                            crate::join::js_text(d.get("datasetId"))
                        ),
                        tx!("Choose a listed dataset."),
                    )
                })?;
            let place = if d.get("site") == Some(&Value::Null) {
                if d.get("asset") != Some(&Value::Null) {
                    return Err(EngineError::invalid(
                        tx!("An asset is named, but no site: an asset is always at a site."),
                        tx!("Name the asset's site, or choose no asset."),
                    ));
                }
                None
            } else {
                let site = place_name(d.get("site"), false)?;
                let asset = match d.get("asset") {
                    Some(Value::Null) => Value::Null,
                    asset => Value::String(place_name(asset, true)?),
                };
                Some(json!({ "site": site, "asset": asset }))
            };
            if ds.place == place {
                return Err(EngineError::invalid(
                    if place.is_none() {
                        tx!("Dataset {} is already at no site.", ds.id)
                    } else {
                        tx!("Dataset {} is already there.", ds.id)
                    },
                    tx!("Choose another site or asset, or close the dialog."),
                ));
            }
            let mut e = draft("dataset.place", json!({ "datasetId": ds.id }));
            e.insert("old".into(), json!(ds.place));
            e.insert("new".into(), json!(place));
            e.insert("reason".into(), json!(reason));
            e
        }
        "set_technology" => {
            let reason = reason_of(&d["reason"])?;
            let Some(id) = d["id"].as_str().filter(|i| crate::methane::valid_id(i)) else {
                return Err(EngineError::invalid(
                    tx!(
                        "A technology's ID is 1 to 40 lowercase letters, digits and hyphens that start and end with a letter or a digit."
                    ),
                    tx!("Choose a listed technology, or give the new one such an ID."),
                ));
            };
            let existing = p.technologies.iter().find(|t| t["id"] == id).cloned();
            let mut e = draft("project.technology", json!({}));
            if d.get("technology") == Some(&Value::Null) {
                let Some(existing) = existing else {
                    return Err(EngineError::not_found(
                        tx!("There is no technology {} in the project's library.", id),
                        tx!("Choose a listed technology."),
                    ));
                };
                require_technology_unused(p, id)?;
                e.insert("old".into(), existing);
                e.insert("new".into(), Value::Null);
                e.insert("reason".into(), json!(reason));
                return Ok(e);
            }
            if let Some(problem) = crate::methane::technology_problem(&d["technology"]) {
                return Err(EngineError::invalid(
                    tx!("The technology is not valid: {}.", problem),
                    tx!(
                        "Give the technology a name, choose its platform, coverage and scale, state its detection threshold and quantification uncertainty or leave them unset, and name a reference for each value you state."
                    ),
                ));
            }
            let next = crate::methane::recorded(&d["technology"]);
            if next["id"] != id {
                return Err(EngineError::invalid(
                    tx!(
                        "The technology's ID is {}, not {}, the technology being set.",
                        next["id"].as_str().unwrap_or_default(),
                        id
                    ),
                    tx!(
                        "Set a technology under its own ID. To rename one, add it under the new ID and remove the old one."
                    ),
                ));
            }
            if existing.is_none() && p.technologies.len() >= crate::methane::MAX_TECHNOLOGIES {
                return Err(EngineError::invalid(
                    tx!(
                        "The library holds {} technologies, the most it can.",
                        crate::methane::MAX_TECHNOLOGIES
                    ),
                    tx!("Remove a technology the project does not use first."),
                ));
            }
            if existing.as_ref().is_some_and(|x| {
                crate::canonical::canonical_json(x) == crate::canonical::canonical_json(&next)
            }) {
                return Err(EngineError::invalid(
                    tx!("The library already holds technology {} as given.", id),
                    tx!("Change at least one value, or close the dialog."),
                ));
            }
            e.insert("old".into(), existing.unwrap_or(Value::Null));
            e.insert("new".into(), next);
            e.insert("reason".into(), json!(reason));
            e
        }
        "set_methane_role" => methane_role_draft(p, d)?,
        "set_reconciliation" => {
            let reason = reason_of(&d["reason"])?;
            if let Some(problem) = crate::reconcile::settings_problem(&d["settings"]) {
                return Err(EngineError::invalid(
                    tx!("The reconciliation settings are not valid: {}.", problem),
                    tx!(
                        "Choose the period's first and last days, the inventory's uncertainty, the number of draws and the seed."
                    ),
                ));
            }
            let next = crate::reconcile::recorded_settings(&d["settings"]);
            if crate::canonical::canonical_json(&p.reconciliation)
                == crate::canonical::canonical_json(&next)
            {
                return Err(EngineError::invalid(
                    tx!("The reconciliation is already set as given."),
                    tx!("Change at least one setting, or close the dialog."),
                ));
            }
            let mut e = draft("project.reconciliation", json!({}));
            e.insert("old".into(), p.reconciliation.clone());
            e.insert("new".into(), next);
            e.insert("reason".into(), json!(reason));
            e
        }
        "set_attribution" => {
            let reason = reason_of(&d["reason"])?;
            if let Some(problem) = crate::attribution::settings_problem(&d["settings"]) {
                return Err(EngineError::invalid(
                    tx!("The attribution settings are not valid: {}.", problem),
                    tx!(
                        "Give the radius and the near distance in metres, and the wind tolerance in degrees."
                    ),
                ));
            }
            let next = crate::attribution::recorded_settings(&d["settings"]);
            if crate::canonical::canonical_json(&p.attribution)
                == crate::canonical::canonical_json(&next)
            {
                return Err(EngineError::invalid(
                    tx!("The attribution is already set as given."),
                    tx!("Change at least one setting, or close the dialog."),
                ));
            }
            let mut e = draft("project.attribution", json!({}));
            e.insert("old".into(), p.attribution.clone());
            e.insert("new".into(), next);
            e.insert("reason".into(), json!(reason));
            e
        }
        "set_investigation" => {
            let reason = reason_of(&d["reason"])?;
            let site = d["site"]
                .as_str()
                .map(crate::reconcile::js_trimmed)
                .unwrap_or("");
            if site.is_empty() || site.encode_utf16().count() > crate::reconcile::MAX_SITE_NAME {
                return Err(EngineError::invalid(
                    tx!(
                        "A site is named by text of 1 to {} characters.",
                        crate::reconcile::MAX_SITE_NAME
                    ),
                    tx!("Name the site as the datasets do."),
                ));
            }
            let existing = p.investigations.iter().find(|i| i["site"] == site).cloned();
            let mut e = draft("project.investigation", json!({}));
            if d.get("investigation") == Some(&Value::Null) {
                let Some(existing) = existing else {
                    return Err(EngineError::not_found(
                        tx!("No investigation of site {} is recorded.", site),
                        tx!("Choose a site whose investigation is recorded."),
                    ));
                };
                e.insert("old".into(), existing);
                e.insert("new".into(), Value::Null);
                e.insert("reason".into(), json!(reason));
                return Ok(e);
            }
            if let Some(problem) = crate::reconcile::investigation_problem(&d["investigation"]) {
                return Err(EngineError::invalid(
                    tx!("The investigation is not valid: {}.", problem),
                    tx!(
                        "Name the site, choose a cause, say what was found, and give the adjustment to the site's inventory in kg/h, 0 for none, with its uncertainty or none."
                    ),
                ));
            }
            let next = crate::reconcile::recorded_investigation(&d["investigation"]);
            if next["site"] != site {
                return Err(EngineError::invalid(
                    tx!(
                        "The investigation is of site {}, not {}, the site it is recorded for.",
                        next["site"].as_str().unwrap_or_default(),
                        site
                    ),
                    tx!("Record an investigation under its own site."),
                ));
            }
            if existing.is_none() {
                require_investigation_room(p)?;
            }
            if existing.as_ref().is_some_and(|x| {
                crate::canonical::canonical_json(x) == crate::canonical::canonical_json(&next)
            }) {
                return Err(EngineError::invalid(
                    tx!(
                        "The investigation of site {} is already recorded as given.",
                        site
                    ),
                    tx!("Change at least one value, or close the dialog."),
                ));
            }
            e.insert("old".into(), existing.unwrap_or(Value::Null));
            e.insert("new".into(), next);
            e.insert("reason".into(), json!(reason));
            e
        }
        "update_rule_packs" => {
            let reason = reason_of(&d["reason"])?;
            let latest = crate::rules::latest_releases();
            if p.packs.newer_builtin().is_empty() {
                let packs = latest
                    .iter()
                    .map(|r| format!("{} {}", r.pack.id, r.pack.version))
                    .collect::<Vec<_>>()
                    .join(", ");
                return Err(EngineError::invalid(
                    tx!(
                        "The project already runs the latest releases of the built-in rule packs: {}.",
                        packs
                    ),
                    tx!("Run the checks as they are; there is no later release to move to."),
                ));
            }
            let mut e = draft("rulepack.update", json!({}));
            e.insert("old".into(), Value::from(references(p.packs.builtin())));
            e.insert("new".into(), Value::from(references(latest.as_slice())));
            e.insert("reason".into(), json!(reason));
            e
        }
        "revert" => {
            let reason = reason_of(&d["reason"])?;
            let seq = d["seq"].as_u64();
            let target = p
                .log
                .entries()
                .iter()
                .find(|e| seq.is_some() && e["seq"].as_u64() == seq)
                .ok_or_else(|| {
                    EngineError::not_found(
                        tx!("There is no audit entry {}.", js_number(&d["seq"])),
                        tx!("Choose an entry from the log."),
                    )
                })?;
            let seq = seq.unwrap_or(0);
            let action = target["action"].as_str().unwrap_or("");
            if !REVERTIBLE.contains(&action) {
                return Err(EngineError::invalid(
                    tx!("A {} entry cannot be reverted.", action),
                    tx!(
                        "Revert an edit, acceptance, exclusion, step, override or project-area change."
                    ),
                ));
            }
            if p.reverted.contains(&seq) {
                return Err(EngineError::invalid(
                    tx!("Entry {} is already reverted.", seq),
                    tx!("Choose another entry."),
                ));
            }
            let dataset = &target["target"]["datasetId"];
            if action == "project.conventions" {
                require_step_conventions(
                    p,
                    &ConventionsChange {
                        conventions: Some(&target["old"]),
                        ..Default::default()
                    },
                )?;
            }
            if action == "contract.set" && !target["old"].is_null() {
                require_step_conventions(
                    p,
                    &ConventionsChange {
                        contract: Some(&target["old"]),
                        ..Default::default()
                    },
                )?;
            }
            if action == "contract.set" && target["old"].is_null() {
                // Reverting the entry that added a contract removes it, which no dataset may still be under.
                let added = &target["new"]["name"];
                if let Some(under) = p
                    .datasets
                    .iter()
                    .find(|x| x.contract.as_deref().is_some_and(|c| *added == c))
                {
                    return Err(EngineError::invalid(
                        tx!(
                            "Dataset {} works to contract {}, which the revert would remove.",
                            under.id,
                            added.as_str().unwrap_or_default()
                        ),
                        tx!(
                            "Place the dataset under another contract or the project's conventions first."
                        ),
                    ));
                }
            }
            if action == "project.reconciliation"
                && crate::canonical::canonical_json(&p.reconciliation)
                    != crate::canonical::canonical_json(&target["new"])
            {
                // A revert puts back the settings the entry replaced, so a later change would be lost.
                return Err(EngineError::invalid(
                    tx!(
                        "A later change replaced the reconciliation settings entry {} set.",
                        seq
                    ),
                    tx!("Revert the later change first, or set the reconciliation again."),
                ));
            }
            if action == "project.attribution"
                && crate::canonical::canonical_json(&p.attribution)
                    != crate::canonical::canonical_json(&target["new"])
            {
                // A revert puts back the settings the entry replaced, so a later change would be lost.
                return Err(EngineError::invalid(
                    tx!(
                        "A later change replaced the attribution settings entry {} set.",
                        seq
                    ),
                    tx!("Revert the later change first, or set the attribution again."),
                ));
            }
            if action == "project.investigation" {
                // A revert puts back what the entry replaced, so a later change of the same
                // site's would be lost.
                let site = if target["new"].is_null() {
                    &target["old"]["site"]
                } else {
                    &target["new"]["site"]
                };
                let site = site.as_str().unwrap_or_default();
                let current = p
                    .investigations
                    .iter()
                    .find(|i| i["site"] == site)
                    .cloned()
                    .unwrap_or(Value::Null);
                if crate::canonical::canonical_json(&current)
                    != crate::canonical::canonical_json(&target["new"])
                {
                    return Err(EngineError::invalid(
                        tx!(
                            "A later change replaced the investigation of site {} as entry {} left it.",
                            site,
                            seq
                        ),
                        tx!("Revert the later change first, or record the investigation again."),
                    ));
                }
                // Reverting the entry that removed an investigation records it again.
                if target["new"].is_null() {
                    require_investigation_room(p)?;
                }
            }
            if action == "project.technology" {
                // A revert puts back what the entry replaced, so a later change of the same
                // technology would be lost.
                let id = if target["new"].is_null() {
                    &target["old"]["id"]
                } else {
                    &target["new"]["id"]
                };
                let current = p
                    .technologies
                    .iter()
                    .find(|t| t["id"] == *id)
                    .cloned()
                    .unwrap_or(Value::Null);
                if crate::canonical::canonical_json(&current)
                    != crate::canonical::canonical_json(&target["new"])
                {
                    return Err(EngineError::invalid(
                        tx!(
                            "A later change replaced technology {} as entry {} set it.",
                            id.as_str().unwrap_or_default(),
                            seq
                        ),
                        tx!("Revert the later change first, or set the technology again."),
                    ));
                }
                // Reverting the entry that added a technology removes it.
                if target["old"].is_null() {
                    require_technology_unused(p, id.as_str().unwrap_or_default())?;
                }
            }
            if action != "project.area"
                && action != "project.conventions"
                && action != "contract.set"
                && action != "project.technology"
                && action != "project.reconciliation"
                && action != "project.investigation"
                && action != "project.attribution"
                && !p.datasets.iter().any(|x| *dataset == x.id.as_str())
            {
                return Err(EngineError::not_found(
                    tx!("The dataset of entry {} is no longer in the project.", seq),
                    tx!("Choose another entry."),
                ));
            }
            if action == "step.apply" {
                let step_id = &target["target"]["stepId"];
                let ds = p.datasets.iter().find(|x| *dataset == x.id.as_str());
                if !ds.is_some_and(|x| x.steps.iter().any(|st| st["id"] == *step_id)) {
                    return Err(EngineError::invalid(
                        tx!(
                            "Step {} has already been removed.",
                            step_id.as_str().unwrap_or_default()
                        ),
                        tx!("Choose another entry."),
                    ));
                }
                if let Some(ds) = ds {
                    let without: Vec<Value> = ds
                        .steps
                        .iter()
                        .filter(|st| st["id"] != *step_id)
                        .cloned()
                        .collect();
                    let what = format!("Reverting step {}", step_id.as_str().unwrap_or_default());
                    require_steps_build(ds, without.clone(), &what)?;
                    require_role_columns(ds, &without, &what)?;
                }
            }
            if action == "dataset.contract"
                && let Some(old) = target["old"].as_str()
                && !p.contracts.iter().any(|c| c["name"] == old)
            {
                return Err(EngineError::invalid(
                    tx!(
                        "Contract {} no longer exists, so dataset {} cannot go back under it.",
                        old,
                        dataset.as_str().unwrap_or_default()
                    ),
                    tx!("Choose another entry."),
                ));
            }
            if action == "dataset.contract" {
                require_step_conventions(
                    p,
                    &ConventionsChange {
                        under: Some((dataset.as_str().unwrap_or_default(), target["old"].as_str())),
                        ..Default::default()
                    },
                )?;
            }
            if action == "dataset.methane"
                && let Some(ds) = p.datasets.iter().find(|x| *dataset == x.id.as_str())
            {
                let current = json!(ds.methane_role);
                let replaced = json!(crate::methane::role_of_entry(&target["new"]));
                if crate::canonical::canonical_json(&current)
                    != crate::canonical::canonical_json(&replaced)
                {
                    return Err(EngineError::invalid(
                        tx!(
                            "A later change replaced the methane role entry {} gave dataset {}.",
                            seq,
                            ds.id
                        ),
                        tx!("Revert the later change first, or set the role again."),
                    ));
                }
                let old = crate::methane::role_of_entry(&target["old"]).unwrap_or(Value::Null);
                if let Some(t) = old["technology"].as_str()
                    && !p.technologies.iter().any(|x| x["id"] == t)
                {
                    return Err(EngineError::invalid(
                        tx!(
                            "Technology {} is no longer in the project's library, so dataset {} cannot have its measurements from it again.",
                            t,
                            ds.id
                        ),
                        tx!("Add the technology again first, or choose another entry."),
                    ));
                }
                for c in crate::methane::role_column_ids(&old) {
                    if ds.working_column(c).is_none() {
                        return Err(EngineError::invalid(
                            tx!(
                                "Dataset {} no longer has column {}, which its methane role named before entry {}.",
                                ds.id,
                                c,
                                seq
                            ),
                            tx!("Choose another entry."),
                        ));
                    }
                }
            }
            if action == "detection.override" {
                let property = target["payload"]["property"].as_str().unwrap_or("");
                if let Some(ds) = p.datasets.iter().find(|x| *dataset == x.id.as_str())
                    && crate::overrides::changes_rows(property)
                {
                    crate::overrides::require_no_work(ds, property)?;
                }
            }
            if action == "cell.edit" {
                let key = (
                    target["target"]["columnId"]
                        .as_str()
                        .unwrap_or("")
                        .to_string(),
                    target["target"]["rowId"].as_u64().unwrap_or(0),
                );
                let current = p
                    .datasets
                    .iter()
                    .find(|x| *dataset == x.id.as_str())
                    .and_then(|x| x.edits.get(&key))
                    .map(|(_, by)| *by);
                if current != Some(seq) {
                    return Err(EngineError::invalid(
                        tx!(
                            "A later change (entry {}) replaced the value entry {} wrote.",
                            current.map_or("unknown".to_string(), |s| s.to_string()),
                            seq
                        ),
                        tx!("Revert the later change first, or edit the cell again."),
                    ));
                }
            }
            let mut t = json!({ "seq": seq });
            if dataset.is_string() {
                t["datasetId"] = dataset.clone();
            }
            let mut e = draft("entry.revert", t);
            e.insert("reason".into(), json!(reason));
            e
        }
        "override_detection" => {
            let reason = reason_of(&d["reason"])?;
            let id = d["datasetId"].as_str().unwrap_or("");
            let ds = p.datasets.iter().find(|x| x.id == id).ok_or_else(|| {
                EngineError::not_found(
                    tx!("There is no dataset {} in this project.", id),
                    tx!("Choose a listed dataset."),
                )
            })?;
            let property = d["property"].as_str().unwrap_or("");
            let value = d.get("value").cloned().unwrap_or(Value::Null);
            crate::overrides::check_override_value(property, &value)?;
            let old = crate::overrides::old_value(ds, property, d["columnId"].as_str())?;
            let mut target = json!({ "datasetId": ds.id });
            if let Some(c) = d.get("columnId") {
                target["columnId"] = c.clone();
            }
            let mut e = draft("detection.override", target);
            e.insert("old".into(), old);
            e.insert("new".into(), value);
            e.insert("reason".into(), json!(reason));
            e.insert("payload".into(), json!({ "property": property }));
            e
        }
        other => {
            return Err(EngineError::invalid(
                tx!("There is no decision of kind {}.", other),
                tx!("Send one of the decisions the protocol lists."),
            ));
        }
    };
    Ok(entry)
}

/// Refuses to remove a technology that a dataset's measurements come from (requireTechnologyUnused).
fn require_technology_unused(p: &Project, id: &str) -> Result<()> {
    if let Some(user) = p.datasets.iter().find(|x| {
        x.methane_role
            .as_ref()
            .is_some_and(|r| r["technology"] == id)
    }) {
        return Err(EngineError::invalid(
            tx!(
                "Dataset {} has measurements from technology {}.",
                user.id,
                id
            ),
            tx!("Give the dataset another technology, or no methane role, first."),
        ));
    }
    Ok(())
}

/// Refuses a role whose kind needs a column it lacks, or names a column or technology the kind has
/// none of (requireRoleShape).
fn require_role_shape(role: &Value) -> Result<()> {
    let invalid = |message, fix| Err(EngineError::invalid(message, fix));
    let kind = role["kind"].as_str().unwrap_or("");
    let set = |part: &str| !role[part].is_null();
    if kind == "inventory" && !set("site") {
        return invalid(
            tx!("An inventory needs the column that names each row's site."),
            tx!("Choose the site column."),
        );
    }
    if kind == "inventory" && !set("source") {
        return invalid(
            tx!("An inventory needs the column that names each row's source."),
            tx!("Choose the source column."),
        );
    }
    if kind == "locations" && !set("site") {
        return invalid(
            tx!("Locations need the column that names each row's site."),
            tx!("Choose the site column."),
        );
    }
    if kind == "operations" && !set("site") {
        return invalid(
            tx!("Operating data need the column that names each row's site."),
            tx!("Choose the site column."),
        );
    }
    let signal = role.get("signal").is_some();
    if kind == "operations" && !set("hours") && !signal {
        return invalid(
            tx!("Operating data need the column of operating hours, or a run signal."),
            tx!(
                "Choose the column of operating hours, or the column of readings that say when the equipment ran."
            ),
        );
    }
    if !set("site") && set("asset") {
        return invalid(
            tx!("An asset column is chosen, but no site column: an asset is always at a site."),
            tx!("Choose the site column, or no asset column."),
        );
    }
    if !set("site") && set("source") {
        return invalid(
            tx!(
                "A source column is chosen, but no site column: a source is known by its site and its name."
            ),
            tx!("Choose the site column, or no source column."),
        );
    }
    if kind == "operations" && (set("asset") || set("source")) {
        return invalid(
            tx!("Operating data name sites only."),
            tx!("Leave the asset and source columns unset."),
        );
    }
    if kind == "measurements" && !set("technology") {
        return invalid(
            tx!("Measurements need the technology they come from."),
            tx!("Choose a technology of the project's library."),
        );
    }
    if kind == "inventory" && set("technology") {
        return invalid(
            tx!("An inventory has no technology: only measurements come from one."),
            tx!("Leave the technology unset."),
        );
    }
    if kind == "locations" && set("technology") {
        return invalid(
            tx!("Locations have no technology: only measurements come from one."),
            tx!("Leave the technology unset."),
        );
    }
    if kind == "operations" && set("technology") {
        return invalid(
            tx!("Operating data have no technology: only measurements come from one."),
            tx!("Leave the technology unset."),
        );
    }
    let rated = set("rate") || set("uncertainty");
    if kind == "locations" && rated {
        return invalid(
            tx!("Locations have no emission rate: only an inventory and measurements give one."),
            tx!("Leave the rate and uncertainty columns unset."),
        );
    }
    if kind == "operations" && rated {
        return invalid(
            tx!(
                "Operating data have no emission rate: only an inventory and measurements give one."
            ),
            tx!("Leave the rate and uncertainty columns unset."),
        );
    }
    if !set("rate") && set("uncertainty") {
        return invalid(
            tx!(
                "An uncertainty column is chosen, but no rate column: the uncertainty is the rate's."
            ),
            tx!("Choose the rate column, or no uncertainty column."),
        );
    }
    if kind == "inventory" && set("time") {
        return invalid(
            tx!("An inventory has no time column: only measurements and operating data are dated."),
            tx!("Leave the time column unset."),
        );
    }
    if kind == "locations" && set("time") {
        return invalid(
            tx!("Locations have no time column: only measurements and operating data are dated."),
            tx!("Leave the time column unset."),
        );
    }
    if kind != "operations" && set("hours") {
        return invalid(
            tx!("Only operating data have a column of operating hours."),
            tx!("Leave the operating hours column unset."),
        );
    }
    if kind != "measurements" && set("wind") {
        return invalid(
            tx!("Only measurements have a wind direction column."),
            tx!("Leave the wind direction column unset."),
        );
    }
    if !signal {
        return Ok(());
    }
    if kind != "operations" {
        return invalid(
            tx!("Only operating data have a run signal."),
            tx!("Leave the run signal out."),
        );
    }
    if set("hours") {
        return invalid(
            tx!("Operating data give operating hours or a run signal, not both."),
            tx!("Leave out the operating hours column or the run signal."),
        );
    }
    if !set("time") {
        return invalid(
            tx!("A run signal needs the column of its readings' times."),
            tx!("Choose the column of dates or date-times."),
        );
    }
    Ok(())
}

/// Why a column does not fit the part of a role it is chosen for (rolePartProblem).
fn role_part_problem(kind: &str, part: &str, plan: &Value, name: &str) -> Option<EngineError> {
    let invalid = |message, fix| Some(EngineError::invalid(message, fix));
    let typ = plan["type"]["value"].as_str().unwrap_or("string");
    let unit = plan["unit"]["value"].as_str();
    let quantity = unit
        .and_then(crate::units::get_unit)
        .map(|u| u.quantity.as_str());
    let numeric = typ == "integer" || typ == "number";
    let type_text = crate::checks::type_text(typ);
    match part {
        "site" | "asset" | "source" => {
            if typ == "string" || typ == "integer" {
                return None;
            }
            invalid(
                tx!(
                    "Column {} holds {} values; sites, assets and sources are named by text or whole numbers.",
                    name,
                    type_text
                ),
                tx!("Choose a column of text or whole numbers."),
            )
        }
        "rate" => {
            if !numeric {
                return invalid(
                    tx!(
                        "Column {} holds {} values; an emission rate is a number.",
                        name,
                        type_text
                    ),
                    tx!("Choose a column of numbers."),
                );
            }
            let Some(unit) = unit else {
                return invalid(
                    tx!(
                        "Column {} has no unit; an emission rate needs one, such as kg/h.",
                        name
                    ),
                    tx!("Set the column's unit, or choose another column."),
                );
            };
            if kind == "inventory" && quantity != Some("mass_rate") && quantity != Some("mass") {
                return invalid(
                    tx!(
                        "Column {} is in {}, which is neither a mass per unit of time nor a mass.",
                        name,
                        unit
                    ),
                    tx!(
                        "Choose a column of emission rates, such as kg/h, or of emissions over the period, such as t."
                    ),
                );
            }
            if kind != "inventory" && quantity != Some("mass_rate") {
                return invalid(
                    tx!(
                        "Column {} is in {}, which is not a mass per unit of time.",
                        name,
                        unit
                    ),
                    tx!("Choose a column of emission rates, such as kg/h."),
                );
            }
            None
        }
        "uncertainty" => {
            if !numeric {
                return invalid(
                    tx!(
                        "Column {} holds {} values; an uncertainty is a number.",
                        name,
                        type_text
                    ),
                    tx!("Choose a column of numbers."),
                );
            }
            if let Some(unit) = unit
                && unit != "%"
            {
                return invalid(
                    tx!(
                        "Column {} is in {}; an uncertainty is in percent.",
                        name,
                        unit
                    ),
                    tx!("Choose a column in percent, or one with no unit."),
                );
            }
            None
        }
        "time" => {
            if typ == "date" || typ == "datetime" {
                return None;
            }
            invalid(
                tx!(
                    "Column {} holds {} values; a time column holds dates or date-times.",
                    name,
                    type_text
                ),
                tx!("Choose a column of dates or date-times."),
            )
        }
        "wind" => {
            if !numeric {
                return invalid(
                    tx!(
                        "Column {} holds {} values; a wind direction is a number.",
                        name,
                        type_text
                    ),
                    tx!("Choose a column of numbers."),
                );
            }
            // The unit registry has no unit of angle: a direction is read in degrees from a
            // column with none.
            if let Some(unit) = unit {
                return invalid(
                    tx!(
                        "Column {} is in {}; a wind direction is in degrees, from a column with no unit.",
                        name,
                        unit
                    ),
                    tx!("Choose a column of degrees that has no unit."),
                );
            }
            None
        }
        _ => {
            if !numeric {
                return invalid(
                    tx!(
                        "Column {} holds {} values; operating hours are a number.",
                        name,
                        type_text
                    ),
                    tx!("Choose a column of numbers."),
                );
            }
            if let Some(unit) = unit
                && quantity != Some("time")
            {
                return invalid(
                    tx!(
                        "Column {} is in {}, which is not a unit of time.",
                        name,
                        unit
                    ),
                    tx!("Choose a column of hours, or one with no unit."),
                );
            }
            None
        }
    }
}

/// Why a column cannot hold the readings of a run signal, or None when it can (signalColumnProblem,
/// decision D-50).
fn signal_column_problem(condition: &Value, plan: &Value, name: &str) -> Option<EngineError> {
    let typ = plan["type"]["value"].as_str().unwrap_or("string");
    if condition["test"] == "states" {
        return (!holds_states(typ)).then(|| not_states(name, typ));
    }
    if typ != "integer" && typ != "number" {
        return Some(EngineError::invalid(
            tx!(
                "Column {} holds {} values; a threshold is for numbers.",
                name,
                crate::checks::type_text(typ)
            ),
            tx!("Choose a column of numbers, or say which states mean running."),
        ));
    }
    let unit = plan["unit"]["value"].as_str();
    let given = condition["unit"].as_str();
    let message = match (unit, given) {
        _ if unit == given => return None,
        (Some(unit), Some(given)) => tx!(
            "Column {} is in {}, and its threshold is in {}.",
            name,
            unit,
            given
        ),
        (Some(unit), None) => tx!(
            "Column {} is in {}, and its threshold has no unit.",
            name,
            unit
        ),
        (None, given) => tx!(
            "Column {} has no unit, and its threshold is in {}.",
            name,
            given.unwrap_or_default()
        ),
    };
    Some(EngineError::invalid(
        message,
        tx!("Give the threshold in the column's unit."),
    ))
}

/// Whether a column's values can be states (holdsStates): a run status is text, whole numbers or
/// true and false.
fn holds_states(typ: &str) -> bool {
    matches!(typ, "string" | "integer" | "boolean")
}

/// The refusal of a column whose values cannot be states (notStates).
fn not_states(name: &str, typ: &str) -> EngineError {
    EngineError::invalid(
        tx!(
            "Column {} holds {} values; a run status is text, whole numbers or true and false.",
            name,
            crate::checks::type_text(typ)
        ),
        tx!("Choose a column of statuses, or a threshold for a column of numbers."),
    )
}

/// Why a column cannot name the equipment a run signal's readings are of, or None when it can
/// (equipmentColumnProblem).
fn equipment_column_problem(plan: &Value, name: &str) -> Option<EngineError> {
    let typ = plan["type"]["value"].as_str().unwrap_or("string");
    if typ == "string" || typ == "integer" {
        return None;
    }
    Some(EngineError::invalid(
        tx!(
            "Column {} holds {} values; equipment is named by text or whole numbers.",
            name,
            crate::checks::type_text(typ)
        ),
        tx!("Choose a column of text or whole numbers."),
    ))
}

/// Why a role's columns do not fit the dataset, or None when they do (roleColumnsProblem): each
/// must be a column of its working stage, read from the file or made by a step (decision D-50), of
/// the type (and for a rate, an uncertainty or operating hours, the unit) its part reads, and no
/// column may be chosen twice.
pub(crate) fn role_columns_problem(ds: &Dataset, role: &Value) -> Option<EngineError> {
    let kind = role["kind"].as_str().unwrap_or("");
    let signal = &role["signal"];
    let mut chosen: Vec<&str> = Vec::new();
    let columns = crate::methane::ROLE_COLUMNS
        .iter()
        .map(|part| (*part, &role[*part]))
        .chain([
            ("signal", &signal["column"]),
            ("equipment", &signal["equipment"]),
        ]);
    for (part, col) in columns {
        let Some(col) = col.as_str() else {
            continue;
        };
        let Some(plan) = ds.working_column(col).map(|c| c.schema) else {
            return Some(EngineError::not_found(
                tx!("Dataset {} has no column {}.", ds.id, col),
                tx!("Choose a listed column."),
            ));
        };
        let name = plan["name"].as_str().unwrap_or(col);
        let unfit = match part {
            "signal" => signal_column_problem(&signal["condition"], &plan, name),
            "equipment" => equipment_column_problem(&plan, name),
            _ => role_part_problem(kind, part, &plan, name),
        };
        if unfit.is_some() {
            return unfit;
        }
        if chosen.contains(&col) {
            return Some(EngineError::invalid(
                tx!("Column {} is chosen twice in the role.", name),
                tx!("Choose a different column for each."),
            ));
        }
        chosen.push(col);
    }
    None
}

/// A set_methane_role decision as its dataset.methane draft (methaneRoleDraft, FR-MET-02).
fn methane_role_draft(p: &Project, d: &Value) -> Result<Map<String, Value>> {
    let reason = reason_of(&d["reason"])?;
    let ds = p
        .datasets
        .iter()
        .find(|x| d["datasetId"] == x.id.as_str())
        .ok_or_else(|| {
            EngineError::not_found(
                tx!(
                    "There is no dataset {} in this project.",
                    crate::join::js_text(d.get("datasetId"))
                ),
                tx!("Choose a listed dataset."),
            )
        })?;
    let mut e = draft("dataset.methane", json!({ "datasetId": ds.id }));
    e.insert("old".into(), json!(ds.methane_role));
    let invalid = |message, fix| Err(EngineError::invalid(message, fix));
    if d.get("role") == Some(&Value::Null) {
        if ds.methane_role.is_none() {
            return invalid(
                tx!("Dataset {} has no methane role.", ds.id),
                tx!("Choose a role, or close the dialog."),
            );
        }
        e.insert("new".into(), Value::Null);
        e.insert("reason".into(), json!(reason));
        return Ok(e);
    }
    if let Some(problem) = crate::methane::role_problem(&d["role"]) {
        return invalid(
            tx!("The methane role is not valid: {}.", problem),
            tx!(
                "Choose a role and its columns, for measurements their technology, and for a run signal what its readings mean."
            ),
        );
    }
    let role = crate::methane::recorded_role(&d["role"]);
    require_role_shape(&role)?;
    if let Some(t) = role["technology"].as_str()
        && !p.technologies.iter().any(|x| x["id"] == t)
    {
        return Err(EngineError::not_found(
            tx!("There is no technology {} in the project's library.", t),
            tx!("Choose a listed technology."),
        ));
    }
    if let Some(problem) = role_columns_problem(ds, &role) {
        return Err(problem);
    }
    if crate::canonical::canonical_json(&json!(ds.methane_role))
        == crate::canonical::canonical_json(&role)
    {
        return invalid(
            tx!("Dataset {} already has this methane role.", ds.id),
            tx!("Change the role, a column or the technology, or close the dialog."),
        );
    }
    e.insert("new".into(), role);
    e.insert("reason".into(), json!(reason));
    Ok(e)
}

/// Refuses a step list that no longer builds, such as a filter on a column a removed conversion
/// created (requireStepsBuild).
fn require_steps_build(d: &Dataset, steps: Vec<Value>, what: &str) -> Result<()> {
    let base = d.base_columns();
    let places = Places::of(&d.spec);
    if crate::steps::build(&base, &steps, &places, &d.joins).is_ok() {
        return Ok(());
    }
    let later = (0..steps.len())
        .find(|&i| crate::steps::build(&base, &steps[..=i], &places, &d.joins).is_err())
        .and_then(|i| steps[i]["id"].as_str().map(String::from));
    Err(EngineError::invalid(
        tx!(
            "{} would break step {}, which uses a column it creates.",
            what,
            later.as_deref().unwrap_or("a later step")
        ),
        tx!(
            "Remove step {} first.",
            later.as_deref().unwrap_or("the later step")
        ),
    ))
}

/// Refuses to take away a column the dataset's methane role names (requireRoleColumns, decision
/// D-50): what a role names cannot change under it. The steps left must build.
fn require_role_columns(d: &Dataset, steps: &[Value], what: &str) -> Result<()> {
    let Some(role) = &d.methane_role else {
        return Ok(());
    };
    let left = crate::steps::build(&d.base_columns(), steps, &Places::of(&d.spec), &d.joins)?;
    for col in crate::methane::role_column_ids(role) {
        if left.every.iter().any(|c| c.id() == col) {
            continue;
        }
        let name = d
            .working_column(col)
            .map_or_else(|| col.to_string(), |c| c.name().to_string());
        return Err(EngineError::invalid(
            tx!(
                "{} would remove column {}, which the methane role of dataset {} names.",
                what,
                name,
                d.id
            ),
            tx!("Change the dataset's methane role first."),
        ));
    }
    Ok(())
}

const STEP_KINDS: [&str; 12] = [
    "convert_unit",
    "transform_crs",
    "calculate",
    "join",
    "local_time",
    "gas_properties",
    "lng_energy",
    "boil_off",
    "cargo_emissions",
    "filter",
    "select_columns",
    "resample",
];

fn require_step_kind(s: &Value) -> Result<()> {
    if s["kind"].as_str().is_some_and(|k| STEP_KINDS.contains(&k)) {
        return Ok(());
    }
    Err(EngineError::invalid(
        tx!(
            "The step kind {} does not exist.",
            s["kind"]
                .as_str()
                .map_or_else(|| "undefined".to_string(), String::from)
        ),
        tx!(
            "Choose a unit conversion, a coordinate transformation, a calculated column, a join, a reading of local times, a gas's properties, the energy of LNG, the boil-off of LNG, the emissions of LNG cargoes, a filter, a column selection or a resample."
        ),
    ))
}

/// The conventions a dataset works to (conventionsOf): its contract's, or else the project's.
pub(crate) fn conventions_of<'a>(p: &'a Project, d: &Dataset) -> &'a Value {
    crate::conventions::effective(&p.conventions, &p.contracts, d.contract.as_deref())
}

/// A change of what the project's datasets work to (ConventionsChange): its conventions, a contract
/// set, added or put back in place of the one of its name, or one dataset's contract.
#[derive(Default)]
struct ConventionsChange<'a> {
    conventions: Option<&'a Value>,
    contract: Option<&'a Value>,
    /// The dataset's ID, and the contract it would be under.
    under: Option<(&'a str, Option<&'a str>)>,
}

/// Refuses a change after which a gas-properties or an LNG step would work by other conventions than
/// its dataset (requireStepConventions; FR-CNV-03, SAD decisions D-53 and D-54).
fn require_step_conventions(p: &Project, change: &ConventionsChange) -> Result<()> {
    let mut contracts = p.contracts.clone();
    if let Some(set) = change.contract {
        contracts.retain(|c| c["name"] != set["name"]);
        contracts.push(set.clone());
    }
    for d in &p.datasets {
        let contract = match change.under {
            Some((id, contract)) if id == d.id => contract,
            _ => d.contract.as_deref(),
        };
        let conventions = crate::conventions::effective(
            change.conventions.unwrap_or(&p.conventions),
            &contracts,
            contract,
        );
        for step in &d.steps {
            crate::step_conventions::require_kept(&d.id, step, conventions)?;
        }
    }
    Ok(())
}

/// Checks a new step against the dataset as it stands (validStep): its kind, the resample that
/// must stay last, the step itself, the steps it would break, a resample's size, and the rows a
/// reading of local times, a gas's properties or an LNG energy read. Returns what those find.
fn valid_step(conn: &Connection, p: &Project, d: &Dataset, s: &Value) -> Result<Found> {
    require_step_kind(s)?;
    crate::resample::require_nothing_after(&d.steps)?;
    let joins = checked_joins(conn, p, d, s)?;
    crate::steps::require_next_step_builds(
        &d.base_columns(),
        &d.steps,
        &Places::of(&d.spec),
        &joins,
        s,
    )?;
    if s["kind"] == "resample" {
        let mut steps = d.steps.clone();
        steps.push(crate::steps::next_step_of(&d.steps, s));
        resample_size(conn, d, &steps, &joins)?;
    }
    found_in(conn, &quote_ident(&d.view), s, &d.stages()?.working)
}

/// Checks a step against the dataset as it stands and the conventions it works to, and a join
/// against its other dataset too. Returns the joins the views build with, the step's own included under its next ID.
fn checked_joins(
    conn: &Connection,
    p: &Project,
    d: &Dataset,
    s: &Value,
) -> Result<crate::join::Joins> {
    let mut joins = d.joins.clone();
    if s["kind"] == "join" {
        let join = check_join(conn, p, &d.id, &d.stages()?.working, s)?;
        let next = crate::steps::next_step_of(&d.steps, s);
        joins.insert(next["id"].as_str().unwrap_or_default().to_string(), join);
    } else {
        crate::steps::validate(s, &d.stages()?, conventions_of(p, d))?;
    }
    Ok(joins)
}

/// Checks a join against the working view here (`cols`) and its other dataset's output, which
/// must hold each key once (validateJoin, readJoin). Returns what the join reads, from that
/// output as it is now.
fn check_join(
    conn: &Connection,
    p: &Project,
    here: &str,
    cols: &[StageColumn],
    s: &Value,
) -> Result<crate::join::Join> {
    use crate::join::{Other, duplicate, right_columns, too_large};
    let other = s["datasetId"]
        .as_str()
        .and_then(|id| p.datasets.iter().find(|x| x.id == id));
    let stages = other.map(Dataset::stages).transpose()?;
    crate::join::validate(
        s,
        cols,
        here,
        other.zip(stages.as_ref()).map(|(o, st)| Other {
            id: &o.id,
            name: &o.name,
            output: &st.output,
        }),
    )?;
    let (Some(o), Some(st)) = (other, stages) else {
        return Err(EngineError::internal(tx!(
            "The joined dataset disappeared."
        )));
    };
    if o.output_rows > crate::join::MAX_ROWS {
        return Err(too_large(&o.name, o.output_rows));
    }
    let (keys, values) = right_columns(s);
    let column = |id: &String| {
        st.output
            .iter()
            .find(|c| c.id() == id)
            .cloned()
            .ok_or_else(|| EngineError::internal(tx!("The joined output has no column {}.", id)))
    };
    let key_columns = keys.iter().map(column).collect::<Result<Vec<_>>>()?;
    let out = quote_ident(&o.out_view());
    let quoted: Vec<String> = keys.iter().map(|k| quote_ident(k)).collect();
    let present: Vec<String> = quoted.iter().map(|k| format!("{k} IS NOT NULL")).collect();
    // The first key, in row order, that a later row holds again.
    let mut stmt = conn.prepare(&format!(
        "SELECT {ks} FROM (SELECT __rid, {ks}, row_number() OVER (PARTITION BY {ks} ORDER BY __rid) AS __n \
         FROM {out} WHERE {present}) WHERE __n = 2 ORDER BY __rid LIMIT 1",
        ks = quoted.join(", "),
        present = present.join(" AND "),
    ))?;
    let mut rows = stmt.query([])?;
    if let Some(row) = rows.next()? {
        let mut found = Vec::with_capacity(key_columns.len());
        for (i, c) in key_columns.iter().enumerate() {
            found.push(Engine::cell(row, i, c.kind)?);
        }
        let names: Vec<String> = key_columns.iter().map(|c| c.name().to_string()).collect();
        return Err(duplicate(&o.name, &names, &found));
    }
    Ok(crate::join::Join {
        name: o.name.clone(),
        columns: values.iter().map(column).collect::<Result<_>>()?,
        relation: out,
        keys,
        values,
    })
}

/// Keeps what a join step reads of its other dataset's output, as it is now, as a table of keys
/// and values (`tw_join_<seq>`), so the step's columns look their rows up there from then on.
fn snapshot_join(
    conn: &Connection,
    p: &Project,
    step: &Value,
    seq: u64,
) -> Result<crate::join::Join> {
    let o = p
        .datasets
        .iter()
        .find(|x| step["datasetId"] == x.id.as_str())
        .ok_or_else(|| {
            EngineError::not_found(
                tx!(
                    "There is no dataset {} in this project.",
                    crate::join::js_text(step.get("datasetId"))
                ),
                tx!("Choose a listed dataset."),
            )
        })?;
    let st = o.stages()?;
    let (keys, values) = crate::join::right_columns(step);
    let table = format!("tw_join_{seq}");
    let select: Vec<String> = keys
        .iter()
        .enumerate()
        .map(|(i, k)| format!("{} AS \"k{i}\"", quote_ident(k)))
        .chain(
            values
                .iter()
                .enumerate()
                .map(|(i, v)| format!("{} AS \"v{i}\"", quote_ident(v))),
        )
        .collect();
    let present: Vec<String> = keys
        .iter()
        .map(|k| format!("{} IS NOT NULL", quote_ident(k)))
        .collect();
    conn.execute_batch(&format!(
        "CREATE OR REPLACE TABLE {} AS SELECT {} FROM {} WHERE {};",
        quote_ident(&table),
        select.join(", "),
        quote_ident(&o.out_view()),
        present.join(" AND ")
    ))?;
    let columns = values
        .iter()
        .map(|id| {
            st.output
                .iter()
                .find(|c| c.id() == id)
                .cloned()
                .ok_or_else(|| {
                    EngineError::internal(tx!("The joined output has no column {}.", id))
                })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(crate::join::Join {
        name: o.name.clone(),
        columns,
        relation: quote_ident(&table),
        keys: (0..keys.len()).map(|i| format!("k{i}")).collect(),
        values: (0..values.len()).map(|i| format!("v{i}")).collect(),
    })
}

impl Engine {
    /// What a step would do, without recording it (previewStep): its description, the output's
    /// row count after it, and for a conversion the method and the first rows before and after.
    pub fn preview_step(&self, dataset: &Value, s: &Value) -> Result<Value> {
        let s = &crate::gas_step::as_recorded(s);
        let d = self.dataset(dataset)?;
        let refused = |e: EngineError| {
            Ok(json!({ "ok": false, "error": e.to_json(), "description": "", "sample": [] }))
        };
        if let Err(e) = crate::resample::require_nothing_after(&d.steps) {
            return refused(e);
        }
        let stages = d.stages()?;
        let next = crate::steps::next_step_of(&d.steps, s);
        let next_id = next["id"].as_str().unwrap_or_default().to_string();
        let mut steps = d.steps.clone();
        steps.push(next);
        let checked = checked_joins(&self.conn, self.project()?, d, s).and_then(|joins| {
            crate::steps::require_next_step_builds(
                &d.base_columns(),
                &d.steps,
                &Places::of(&d.spec),
                &joins,
                s,
            )?;
            let periods = if s["kind"] == "resample" {
                Some(resample_size(&self.conn, d, &steps, &joins)?)
            } else {
                None
            };
            Ok((joins, periods))
        });
        let (joins, periods) = match checked {
            Ok(x) => x,
            Err(e) => return refused(e),
        };
        let description = if s["kind"] == "join" {
            let other = joins.get(&next_id).map(|j| j.name.as_str());
            crate::join::describe(s, &stages.working, other)
        } else {
            crate::steps::describe(s, &stages)
        };
        // A reading of local times is refused, with its description, for the times it finds the
        // zone's clocks skipped or outside the years it can read; a gas's properties, when no row
        // has a composition that adds up to 100 %.
        let found = match found_in(&self.conn, &quote_ident(&d.view), s, &stages.working) {
            Ok(found) => found,
            Err(e) => {
                let mut out = json!({ "ok": false, "error": e.to_json() });
                description.put(&mut out, "description");
                out["sample"] = json!([]);
                return Ok(out);
            }
        };
        let after = crate::steps::build(&d.base_columns(), &steps, &Places::of(&d.spec), &joins)?;
        let resulting = if let Some(n) = periods {
            n
        } else if after.filters.is_empty() {
            d.visible_rows()
        } else {
            let n: i64 = self.conn.query_row(
                &format!(
                    "SELECT count(*) FROM {} WHERE {}",
                    quote_ident(&d.view),
                    after.filters.join(" AND ")
                ),
                [],
                |r| r.get(0),
            )?;
            n.max(0) as u64
        };
        // The column a working step changes first, before and after: the converted column, the
        // geometry or the longitude or easting a transformation replaces, or the first column a
        // calculation reads, with the column each one makes.
        let (method, source, id) = match s["kind"].as_str() {
            Some("convert_unit") => {
                let source = s["columnId"].as_str().unwrap_or_default().to_string();
                let id =
                    crate::steps::derived_id(&source, s["toUnit"].as_str().unwrap_or_default());
                (
                    Some(crate::steps::conversion_for(s, &stages.working)?),
                    source,
                    id,
                )
            }
            Some("join") => {
                // The first key column, and the first column the join adds.
                let first = crate::join::left_keys(s)
                    .into_iter()
                    .next()
                    .unwrap_or_default();
                let id = crate::join::joined_id(
                    &first,
                    s["columns"][0]["name"].as_str().unwrap_or_default().trim(),
                );
                (None, first, id)
            }
            Some("calculate") => {
                let first = crate::calculate::columns(&s["expression"])
                    .into_iter()
                    .next()
                    .unwrap_or_default();
                let id = crate::calculate::calculated_id(
                    &first,
                    s["name"].as_str().unwrap_or_default().trim(),
                );
                (None, first, id)
            }
            Some("local_time") => {
                let source = s["columnId"].as_str().unwrap_or_default().to_string();
                let id = crate::localtime::column_id(&source);
                (None, source, id)
            }
            // The first column it reads, and the first it adds.
            Some("gas_properties") => {
                let (first, id) = crate::gas_step::first_of(s);
                (None, first, id)
            }
            Some("lng_energy") => {
                let (first, id) = crate::lng_step::first_of(s);
                (None, first, id)
            }
            Some("boil_off") => {
                let (first, id) = crate::boil_off_step::first_of(s);
                (None, first, id)
            }
            Some("cargo_emissions") => {
                let (first, id) = crate::emissions_step::first_of(s);
                (None, first, id)
            }
            Some("transform_crs") => {
                let plan = crate::steps::crs_plan(s, &stages.working, &stages.places)?;
                let source = match (plan.geometry, plan.pair) {
                    (Some(g), _) => g,
                    (None, Some((x, _))) => x,
                    (None, None) => {
                        return Err(EngineError::internal(tx!(
                            "The transformation reads no column."
                        )));
                    }
                };
                let id =
                    crate::steps::derived_id(source.id(), s["toCrs"].as_str().unwrap_or_default());
                (None, source.id().to_string(), id)
            }
            _ => {
                let mut out = json!({ "ok": true });
                description.put(&mut out, "description");
                out["sample"] = json!([]);
                out["resultingRows"] = json!(resulting);
                return Ok(out);
            }
        };
        let (der, kind) = after
            .derived
            .iter()
            .find(|der| der.id == id)
            .zip(after.every.iter().find(|c| c.id() == id))
            .map(|(der, c)| (der, c.kind))
            .ok_or_else(|| EngineError::internal(tx!("The step derives no column.")))?;
        let source_kind = stages
            .working
            .iter()
            .find(|c| c.id() == source)
            .map_or(Kind::Number, |c| c.kind);
        let shown = d.visible_rows().min(20);
        let mut sample = Vec::new();
        if shown > 0 {
            // A step that reads across rows, as a reading of local times does, needs every row of a
            // series, so its column is worked out over the whole view before the rows shown are
            // picked; any other, row by row.
            let view = quote_ident(&d.view);
            let sql = if matches!(der.below, crate::steps::Below::Nothing) {
                format!(
                    "SELECT __rid, {}, {} FROM {view} __b WHERE __rid >= ? AND __rid < ? ORDER BY __rid",
                    quote_ident(&source),
                    der.sql
                )
            } else {
                format!(
                    "SELECT __rid, {}, {} FROM ({}) __b WHERE __rid >= ? AND __rid < ? ORDER BY __rid",
                    quote_ident(&source),
                    quote_ident(&id),
                    der.layer(&format!("SELECT * FROM {view}"), None)
                )
            };
            let mut stmt = self.conn.prepare(&sql)?;
            let mut rows = stmt.query(duckdb::params![
                d.row_at(0) as i64,
                (d.row_at(shown - 1) + 1) as i64
            ])?;
            while let Some(row) = rows.next()? {
                sample.push(json!({
                    "rowId": row.get::<_, i64>(0)?,
                    "before": Self::cell(row, 1, source_kind)?,
                    "after": Self::cell(row, 2, kind)?,
                }));
            }
        }
        let mut out = json!({ "ok": true });
        if let Some(m) = method {
            out["method"] = m.to_json();
        }
        description.put(&mut out, "description");
        out["sample"] = json!(sample);
        out["resultingRows"] = json!(resulting);
        for (name, made) in found.members() {
            out[name] = made.clone();
        }
        if let Some(join) = joins.get(&next_id).filter(|_| s["kind"] == "join") {
            // The rows here whose keys find no row there: a missing key finds none.
            let found: Vec<String> = join
                .keys
                .iter()
                .zip(crate::join::left_keys(s))
                .map(|(k, l)| format!("j.{} = __b.{}", quote_ident(k), quote_ident(&l)))
                .collect();
            let n: i64 = self.conn.query_row(
                &format!(
                    "SELECT count(*) FROM {} __b WHERE NOT EXISTS (SELECT 1 FROM {} j WHERE {})",
                    quote_ident(&d.view),
                    join.relation,
                    found.join(" AND ")
                ),
                [],
                |r| r.get(0),
            )?;
            out["unmatched"] = json!(n);
        }
        Ok(out)
    }
}

impl Engine {
    /// The rule packs the checks run (listRulePacks): the open project's releases of the built-in
    /// ones, then those installed in it; the latest releases when no project is open.
    pub fn list_rule_packs(&self) -> Result<Value> {
        let latest = crate::rules::latest_releases();
        let builtin = self
            .project
            .as_ref()
            .map_or(latest.as_slice(), |p| p.packs.builtin());
        let mut packs = builtin
            .iter()
            .map(|r| {
                serde_json::from_str::<Value>(r.text)
                    .map_err(|_| EngineError::internal(tx!("A built-in rule pack is not JSON.")))
            })
            .collect::<Result<Vec<_>>>()?;
        if let Some(p) = &self.project {
            packs.extend(p.packs.installed().map(|i| i.json.clone()));
        }
        Ok(Value::from(packs))
    }

    /// The coordinate reference systems a transformation can use (listCrs).
    pub fn list_crs(&self) -> Value {
        Value::from(crate::geodesy::supported_crs())
    }

    /// The time zones a reading of local times may name (listTimeZones, D-43).
    pub fn list_time_zones(&self) -> Value {
        crate::localtime::list_time_zones()
    }

    /// The components a gas-properties and an LNG step may name (listGasComponents, D-53, D-54).
    pub fn list_gas_components(&self) -> Value {
        crate::gas::list_components()
    }

    /// The fuels, emission factors and warming potentials an emissions step may name
    /// (listEmissionFactors, D-57).
    pub fn list_emission_factors(&self) -> Value {
        crate::emission_data::list()
    }

    /// The register of calculation methods (listMethods, FR-PRC-05).
    pub fn list_methods(&self) -> Value {
        crate::methods::register().clone()
    }

    /// The units of the registry (listUnits): of one quantity, or those a unit converts to
    /// without crossing a convention.
    pub fn list_units(&self, q: &Value) -> Result<Value> {
        use crate::units::{all_units, get_unit, same_family};
        let mut units: Vec<&crate::units::Unit> = all_units().collect();
        if let Some(code) = q["compatibleWith"].as_str() {
            let u = get_unit(code).ok_or_else(|| {
                EngineError::new(
                    "UNIT_UNKNOWN",
                    tx!("The unit '{}' is not in the unit registry.", code),
                    tx!("Choose a unit from the list."),
                )
            })?;
            units.retain(|v| same_family(&u.quantity, &v.quantity) && v.convention == u.convention);
        }
        if let Some(quantity) = q["quantity"].as_str() {
            units.retain(|v| v.quantity == quantity);
        }
        Ok(Value::from(
            units
                .iter()
                .map(|u| json!({ "code": u.code, "label": u.label, "quantity": u.quantity, "convention": u.convention }))
                .collect::<Vec<_>>(),
        ))
    }
}

const TEMPLATE_FORMAT: &str = "tracewell-mapping-templates";

fn strings(v: &Value) -> bool {
    v.as_array().is_some_and(|a| a.iter().all(Value::is_string))
}

/// Whether a stored template has the shape schemas.mappingTemplate requires; one that does not
/// is left out rather than trusted.
fn valid_template(t: &Value) -> bool {
    let column = |c: &Value| {
        strings(&c["sourceHeader"])
            && c["name"].is_string()
            && c["type"].is_string()
            && (c["unit"].is_string() || c["unit"].is_null())
            && c["role"].is_string()
            && strings(&c["nullMarkers"])
            && c.get("dateFormat").is_none_or(Value::is_string)
            && c.get("timezone").is_none_or(Value::is_string)
    };
    t["id"].as_str().is_some_and(|id| id.starts_with("mt_"))
        && t["name"].as_str().is_some_and(|n| !n.is_empty())
        && t["savedFrom"]["fileName"].is_string()
        && t["savedFrom"]["format"].is_string()
        && t["columns"]
            .as_array()
            .is_some_and(|cs| cs.iter().all(column))
        && t["savedAt"].is_string()
        && t["savedBy"].is_string()
}

pub fn utf16_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

impl Engine {
    /// The valid templates in the store; a missing or unreadable store holds none.
    fn load_templates(&self) -> Vec<Value> {
        let Ok(text) = std::fs::read_to_string(&self.templates) else {
            return Vec::new();
        };
        let Ok(doc) = serde_json::from_str::<Value>(&text) else {
            return Vec::new();
        };
        if doc["format"] != TEMPLATE_FORMAT {
            return Vec::new();
        }
        doc["templates"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|t| valid_template(t))
            .cloned()
            .collect()
    }

    fn store_templates(&self, templates: &[Value]) -> Result<()> {
        if let Some(dir) = self
            .templates
            .parent()
            .filter(|d| !d.as_os_str().is_empty())
        {
            std::fs::create_dir_all(dir)?;
        }
        let doc = json!({ "format": TEMPLATE_FORMAT, "version": 1, "templates": templates });
        let text = serde_json::to_string_pretty(&doc).map_err(|_| {
            EngineError::internal(tx!("The mapping templates could not be written."))
        })?;
        // Written whole, then renamed over the old file, so a crash never leaves half a store.
        let tmp = self.templates.with_extension("json.tmp");
        std::fs::write(&tmp, format!("{text}\n"))?;
        std::fs::rename(&tmp, &self.templates)?;
        Ok(())
    }

    /// The user's mapping templates, by name (listMappingTemplates).
    pub fn list_mapping_templates(&self) -> Result<Value> {
        let mut list = self.load_templates();
        list.sort_by(|a, b| {
            utf16_cmp(
                a["name"].as_str().unwrap_or(""),
                b["name"].as_str().unwrap_or(""),
            )
        });
        Ok(Value::from(list))
    }

    /// The mapping template for a file's detected columns (templateFor): the chosen one, refused
    /// when it does not fit; none when the choice is null; or the one that fits when none is given.
    fn template_for(&self, plans: &[Value], choice: Option<&Value>) -> Result<Option<Value>> {
        use crate::sniff::{apply_template, match_template};
        let templates = match choice {
            Some(Value::Null) => return Ok(None),
            _ => self.load_templates(),
        };
        let Some(id) = choice else {
            return Ok(match_template(&templates, plans).and_then(|t| apply_template(t, plans)));
        };
        let shown = id.as_str().map_or_else(|| id.to_string(), String::from);
        let chosen = templates.iter().find(|t| &t["id"] == id).ok_or_else(|| {
            EngineError::not_found(
                tx!("There is no mapping template {}.", shown),
                tx!("Choose a template from the list, or import without one."),
            )
        })?;
        let applied = apply_template(chosen, plans).ok_or_else(|| {
            EngineError::invalid(
                tx!("The mapping template \"{}\" does not fit this file: some of its columns are not in it.", chosen["name"].as_str().unwrap_or("")),
                tx!("Import without the template, or choose one saved from a file with the same columns."),
            )
        })?;
        Ok(Some(applied))
    }

    /// The import preview of a file (sniff): its options, columns, sample rows and assumptions,
    /// read as the mapping template that fits it says, or the chosen one, or none.
    pub fn sniff(&self, msg: &Incoming, file: &Value, o: &Value) -> Result<Value> {
        use crate::sniff::{Source, credit_template, preview, sniff_source};
        let (path, name) = input_path(self, msg, file)?;
        let size = std::fs::metadata(&path)?.len();
        let src = Source {
            path: &path,
            name: &name,
            size,
        };
        let sniffed = sniff_source(&self.conn, &src, &o["options"])?;
        let budget = self.memory_limit;
        let mut detected = preview(&src, &sniffed, &[], budget, UnitNames::Current)?;
        let plans = detected["columns"].as_array().cloned().unwrap_or_default();
        let Some(applied) = self.template_for(&plans, o.get("template"))? else {
            detected["template"] = Value::Null;
            return Ok(detected);
        };
        let overrides = applied["overrides"].as_array().cloned().unwrap_or_default();
        let mut shown = if overrides.is_empty() {
            detected
        } else {
            preview(&src, &sniffed, &overrides, budget, UnitNames::Current)?
        };
        let columns = shown["columns"].as_array().cloned().unwrap_or_default();
        shown["columns"] = Value::from(credit_template(columns, &applied));
        shown["template"] = applied;
        Ok(shown)
    }

    /// Saves how a dataset's columns are read as a template (saveMappingTemplate): the columns
    /// read from the source, by header text, with their settings; a template of the same name is
    /// replaced.
    pub fn save_mapping_template(&mut self, o: &Value) -> Result<Value> {
        self.allow("save_template")?;
        use unicode_normalization::UnicodeNormalization;
        let d = self.dataset(&o["datasetId"])?;
        let name: String = o["name"]
            .as_str()
            .unwrap_or("")
            .nfc()
            .collect::<String>()
            .trim_matches(crate::units::is_js_space)
            .to_string();
        if name.is_empty() || name.encode_utf16().count() > 200 {
            return Err(EngineError::invalid(
                tx!("A mapping template name must be text of 1 to 200 characters."),
                tx!("Type a name for the template."),
            ));
        }
        let stages = d.stages()?;
        let columns: Vec<Value> = stages
            .working
            .iter()
            .filter(|c| c.derived_from().is_none() && c.schema["type"]["value"] != "geometry")
            .map(|c| {
                let s = &c.schema;
                let mut t = json!({
                    "sourceHeader": s["sourceHeader"],
                    "name": s["name"],
                    "type": s["type"]["value"],
                    "unit": s["unit"]["value"],
                    "role": s["role"]["value"],
                    "nullMarkers": s["nullMarkers"]["value"],
                });
                for k in ["dateFormat", "timezone"] {
                    if let Some(v) = s.get(k) {
                        t[k] = v["value"].clone();
                    }
                }
                t
            })
            .collect();
        if columns.is_empty() {
            return Err(EngineError::invalid(
                tx!(
                    "{} has no columns read from its source file, so there is nothing to save.",
                    d.name
                ),
                tx!("Save a template from a dataset imported from a file."),
            ));
        }
        let template = json!({
            "id": format!("mt_{}", &sha256_hex(name.as_bytes())[..12]),
            "name": name,
            "savedFrom": { "fileName": d.spec["fileName"], "format": d.spec["options"]["format"] },
            "columns": columns,
            "savedAt": self.clock.now_iso(),
            "savedBy": self.acting().map_or(Value::Null, |p| p["name"].clone()),
        });
        if !valid_template(&template) {
            return Err(EngineError::internal(tx!(
                "The mapping template \"{}\" could not be saved: it is not valid.",
                name
            )));
        }
        let mut kept: Vec<Value> = self
            .load_templates()
            .into_iter()
            .filter(|t| t["id"] != template["id"])
            .collect();
        kept.push(template.clone());
        self.store_templates(&kept)?;
        Ok(template)
    }

    /// Deletes a mapping template (deleteMappingTemplate).
    pub fn delete_mapping_template(&mut self, id: &Value) -> Result<Value> {
        self.allow("delete_template")?;
        let templates = self.load_templates();
        if !templates.iter().any(|t| t["id"] == *id) {
            return Err(EngineError::not_found(
                tx!(
                    "There is no mapping template {}.",
                    id.as_str().map_or_else(|| id.to_string(), String::from)
                ),
                tx!("Choose a template from the list."),
            ));
        }
        let kept: Vec<Value> = templates.into_iter().filter(|t| t["id"] != *id).collect();
        self.store_templates(&kept)?;
        Ok(Value::Null)
    }
}

impl Engine {
    /// Writes the recovery journal after a change: the audit log as it now stands and where each
    /// original is. A read-only project records nothing new, so it has nothing to journal. A
    /// failed write is said once on standard error and tried again after the next change.
    pub fn journal_now(&mut self) {
        let Some(p) = self.project.as_ref().filter(|p| !p.read_only) else {
            return;
        };
        let originals: Vec<(Value, crate::project::OriginalSource, bool)> = p
            .originals
            .iter()
            .filter_map(|o| {
                let source = p.original_paths.get(o["fileId"].as_str()?)?.clone();
                // Uploads live in this session's working folder, which may not outlive it, and a
                // recovered upload in the old journal, which goes once recovered.
                let copy = matches!(&source, crate::project::OriginalSource::File(path)
                    if path.starts_with(&self.workdir) || self.journal.as_ref().is_some_and(|j| j.holds(path)));
                Some((o.clone(), source, copy))
            })
            .collect();
        let (id, name, jsonl) = (p.id.clone(), p.name.clone(), p.log.to_jsonl());
        if let Some(j) = self.journal.as_mut()
            && let Err(e) = j.write(&id, &name, &jsonl, &originals)
        {
            eprintln!(
                "Unsaved work could not be journalled for recovery: {}",
                e.message
            );
        }
    }

    /// Work an earlier session left unsaved (recoveryInfo): the latest journal of a session that
    /// has ended, when it holds audit entries after the project's last save. Journals with nothing
    /// unsaved are deleted.
    pub fn recovery_info(&mut self) -> Result<Value> {
        let Some(j) = self.journal.as_mut() else {
            return Ok(Value::Null);
        };
        while let Some(found) = j.find_orphan() {
            let (log, _) = AuditLog::from_jsonl(&found.project_id, &found.audit_jsonl);
            let entries = log.entries();
            let last_save = entries.iter().rposition(|e| e["action"] == "project.save");
            let unsaved = entries[last_save.map_or(0, |i| i + 1)..]
                .iter()
                .filter(|e| e["action"] != "project.create")
                .count();
            if unsaved > 0 {
                return Ok(json!({
                    "projectId": found.project_id,
                    "name": found.name,
                    "updatedAt": found.updated_at,
                    "entries": entries.len(),
                    "unsaved": unsaved,
                }));
            }
            j.drop_orphan();
        }
        Ok(Value::Null)
    }

    /// Deletes the unsaved work recoveryInfo found (discardRecovery).
    pub fn discard_recovery(&mut self) -> Result<Value> {
        if let Some(j) = self.journal.as_mut()
            && j.find_orphan().is_some()
        {
            j.drop_orphan();
        }
        Ok(Value::Null)
    }
}

/// Rebuilds the unsaved project of a session that ended (recoverProject) and makes it this
/// session's own, journalled again before the old journal is deleted. Each original is checked
/// against its SHA-256, the audit chain is verified and the log replayed; any failure opens the
/// project read-only. Result: ProjectOpenReport.
pub fn recover_project(shared: &Arc<Shared>) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    let (job, cancel) = engine.start_job("open");
    drop(engine);
    let shared = shared.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let outcome = (|| -> Result<Value> {
            let mut engine = shared
                .engine
                .lock()
                .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
            let found = engine
                .journal
                .as_mut()
                .and_then(|j| j.find_orphan())
                .ok_or_else(|| {
                    EngineError::not_found(
                        tx!("There is no unsaved work to recover."),
                        tx!("Start a new project or open one."),
                    )
                })?;
            let fail = |id: &str, detail: String, rule: &str, target: Option<&str>| {
                crate::project::integrity(id, false, detail, Some(rule), target)
            };
            let mut checks = Vec::new();
            for (info, source) in &found.originals {
                let name = info["name"].as_str().unwrap_or("");
                let id = info["fileId"].as_str().unwrap_or("");
                match crate::project::hash_source(source) {
                    Ok(sha) if sha == id => {}
                    Ok(_) => checks.push(fail(
                        "original-checksum",
                        format!("The recovered copy of {name} does not match its SHA-256."),
                        "TW-PRJ-001",
                        Some(id),
                    )),
                    Err(_) => checks.push(fail(
                        "original-checksum",
                        format!("The original file {name} can no longer be read."),
                        "TW-PRJ-001",
                        Some(id),
                    )),
                }
            }
            if checks.is_empty() {
                checks.push(crate::project::integrity(
                    "original-checksum",
                    true,
                    format!(
                        "All {} original files match their SHA-256.",
                        found.originals.len()
                    ),
                    None,
                    None,
                ));
            }
            let (log, bad_line) = AuditLog::from_jsonl(&found.project_id, &found.audit_jsonl);
            let chain = log.verify();
            checks.push(if bad_line.is_none() && chain["ok"] == true {
                crate::project::integrity(
                    "audit-chain",
                    true,
                    format!(
                        "All {} recovered audit entries verify, each linked to the one before.",
                        log.entries().len()
                    ),
                    None,
                    None,
                )
            } else {
                let at = chain["brokenAt"]
                    .as_u64()
                    .map_or(String::new(), |s| format!(" at entry {s}"));
                fail(
                    "audit-chain",
                    format!(
                        "The recovered audit chain is broken{at}: {}.",
                        chain["reason"]
                            .as_str()
                            .unwrap_or("an entry does not verify")
                    ),
                    "TW-PRJ-002",
                    None,
                )
            });
            let conn = engine.conn.try_clone()?;
            let workdir = engine.workdir.clone();
            let threads = engine.threads;
            let mut p = Project {
                id: found.project_id.clone(),
                name: String::new(),
                created_at: String::new(),
                profile: Value::Null,
                unit_system: "SI".into(),
                log: AuditLog::new(&found.project_id),
                datasets: Vec::new(),
                originals: Vec::new(),
                next_dataset: 1,
                exports: Vec::new(),
                original_paths: HashMap::new(),
                last_saved_at: None,
                read_only: false,
                project_area: Value::Null,
                conventions: crate::conventions::none(),
                contracts: Vec::new(),
                technologies: crate::methane::defaults(),
                reconciliation: Value::Null,
                investigations: Vec::new(),
                attribution: Value::Null,
                packs: PackSet::default(),
                pack_texts: HashMap::new(),
                reverted: HashSet::new(),
                next_step: 1,
                system_issues: Vec::new(),
            };
            let archive = PathBuf::new();
            let mut reopen = Reopen {
                conn: &conn,
                archive: &archive,
                workdir: &workdir,
                threads,
                cancel: &cancel,
                seqs: log
                    .entries()
                    .iter()
                    .filter_map(|e| e["seq"].as_u64())
                    .collect(),
                issue_caches: HashMap::new(),
                journal: Some(
                    found
                        .originals
                        .iter()
                        .map(|(info, source)| {
                            (
                                info["fileId"].as_str().unwrap_or("").to_string(),
                                source.clone(),
                            )
                        })
                        .collect(),
                ),
            };
            let read = crate::project::TwpRead {
                entries: Vec::new(),
                manifest: None,
                audit_jsonl: None,
                checks: Vec::new(),
                verified: HashSet::new(),
                originals: HashMap::new(),
            };
            drop(engine);
            let replayed = reopen.replay(&mut p, &log, &read, &Value::Null, &mut |_, _| ())?;
            checks.push(match &replayed.stopped {
                None => crate::project::integrity("replay-digest", true, format!("All {} datasets were rebuilt from the original files and the recovered audit log.", p.datasets.len()), None, None),
                Some(why) => fail("replay-digest", format!("Rebuilding the project stopped at audit {why}"), "TW-PRJ-003", None),
            });
            if p.name.is_empty() {
                p.name = found.name.clone();
            }
            let read_only = checks.iter().any(|c| c["ok"] == false);
            p.read_only = read_only;
            p.system_issues = integrity_issues(&p, &checks);
            p.log = log;
            let mut engine = shared
                .engine
                .lock()
                .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
            engine.project = Some(p);
            engine.journal_now();
            if let Some(j) = engine.journal.as_mut() {
                j.drop_orphan();
            }
            let summary = engine.summary()?;
            Ok(json!({ "project": summary, "readOnly": read_only, "checks": checks }))
        })();
        finish_job(
            &shared,
            &job_id,
            outcome,
            &[
                "project", "datasets", "schema", "issues", "audit", "steps", "exports",
            ],
            "",
        );
    });
    Ok(json!({ "jobId": job, "kind": "open" }))
}

/// How a column's text was parsed, in words (lineage.ts parseMethod).
fn parse_method(c: &Value) -> String {
    let typ = c["type"]["value"].as_str().unwrap_or("string");
    match typ {
        "number" | "integer" => format!(
            "{typ}, decimal separator '{}'",
            c["decimalSeparator"]["value"].as_str().unwrap_or(".")
        ),
        "date" => format!(
            "date, {} format",
            c["dateFormat"]["value"].as_str().unwrap_or("iso")
        ),
        "datetime" => format!(
            "datetime, {}",
            c["timezone"]["value"]
                .as_str()
                .unwrap_or("naive-assumed-utc")
        ),
        "boolean" => "boolean, true/false".into(),
        "geometry" => "GeoJSON geometry".into(),
        _ => "text as written".into(),
    }
}

impl Engine {
    /// Where a cell's value came from (explainCell, SAD section 9.3): the source locator and text,
    /// how the text was parsed, every audit entry that changed the cell, and its current value.
    pub fn explain_cell(&self, dataset: &Value, row: &Value, column: &Value) -> Result<Value> {
        let p = self.project()?;
        let d = self.dataset(dataset)?;
        let r = row
            .as_f64()
            .and_then(|x| row_id(x, d.row_count))
            .ok_or_else(|| {
                EngineError::not_found(
                    tx!("Dataset {} has no row {}.", d.id, js_number(row)),
                    tx!("Choose a row shown in the data grid."),
                )
            })?;
        let stages = d.stages()?;
        let col = column.as_str().unwrap_or_default();
        let shown = stages
            .working
            .iter()
            .find(|c| c.id() == col)
            .ok_or_else(|| {
                EngineError::not_found(
                    tx!("Dataset {} has no column {} at this stage.", d.id, col),
                    tx!("Choose a listed column."),
                )
            })?;
        // The conversion steps the column's values went through.
        let mut steps = HashSet::new();
        let mut at = Some(shown.clone());
        while let Some(c) = at {
            match (c.schema["derivedFrom"]["step"].as_str(), c.derived_from()) {
                (Some(step), Some(from)) => {
                    steps.insert(step.to_string());
                    at = stages.every.iter().find(|x| x.id() == from).cloned();
                }
                _ => at = None,
            }
        }
        let root = root_of(&stages, col);
        let plan = d.spec["columns"]
            .as_array()
            .and_then(|cs| cs.iter().find(|c| c["id"] == root.as_str()))
            .cloned()
            .unwrap_or(Value::Null);
        let (raw, marker): (Option<String>, Option<String>) = {
            let mut stmt = self.conn.prepare(&format!(
                "SELECT raw, marker FROM {} WHERE rid = ? AND col = ?",
                quote_ident(&d.all_exceptions_view())
            ))?;
            let mut rows = stmt.query(duckdb::params![r as i64, root])?;
            match rows.next()? {
                Some(x) => (x.get(0)?, x.get(1)?),
                None => (None, None),
            }
        };
        let (loc, current): (i64, Value) = {
            let mut stmt = self.conn.prepare(&format!(
                "SELECT __loc, {} FROM {} WHERE __rid = ?",
                quote_ident(col),
                quote_ident(&d.all_view())
            ))?;
            let mut rows = stmt.query(duckdb::params![r as i64])?;
            match rows.next()? {
                Some(x) => (x.get(0)?, Self::cell(x, 1, shown.kind)?),
                None => {
                    return Err(EngineError::internal(tx!(
                        "Row {} of dataset {} is missing.",
                        r,
                        d.id
                    )));
                }
            }
        };
        let file_id = d.spec["fileId"].as_str().unwrap_or_default();
        let raw_text = match raw.clone().or(marker.clone()) {
            Some(kept) => Some(kept),
            None => match p.original_paths.get(file_id) {
                Some(source) => {
                    let index = plan["sourceIndex"].as_u64().unwrap_or(0) as usize;
                    let read = import_plan(&d.spec)?;
                    match read.reading {
                        // A Parquet row is found by its number; its field reads as rawToText does.
                        crate::import::Reading::Parquet => {
                            let path =
                                crate::overrides::original_file(source, &self.workdir, file_id)?;
                            crate::parquet::read_row(&self.conn, &path, loc.max(0) as u64)?
                                .and_then(|fields| fields.get(index).map(Raw::text))
                        }
                        // The records are read again until the one at this locator.
                        crate::import::Reading::Json(layout) => {
                            let path =
                                crate::overrides::original_file(source, &self.workdir, file_id)?;
                            let mut found = None;
                            let stop = EngineError::new("FOUND", "", "");
                            let read = crate::import::read_json(
                                &path,
                                &layout,
                                &mut |at, fields| {
                                    if at as i64 == loc {
                                        found = Some(fields.get(index).map(Raw::text));
                                        return Err(stop.clone());
                                    }
                                    Ok(())
                                },
                                &AtomicBool::new(false),
                                &std::sync::atomic::AtomicU64::new(0),
                            );
                            match read {
                                Err(e) if e.code != "FOUND" => return Err(e),
                                _ => found.flatten(),
                            }
                        }
                        // The features are read again until the one at this locator; its
                        // geometry is the source of the geometry column.
                        crate::import::Reading::GeoJson => {
                            let path =
                                crate::overrides::original_file(source, &self.workdir, file_id)?;
                            let of_geometry = geometry_column_of(&d.spec) == Some(root.as_str());
                            let mut found = None;
                            let stop = EngineError::new("FOUND", "", "");
                            let read = crate::import::read_geojson(
                                &path,
                                &mut |(at, fields, geometry)| {
                                    if at as i64 == loc {
                                        found = Some(if of_geometry {
                                            geometry
                                        } else {
                                            fields.get(index).map(Raw::text)
                                        });
                                        return Err(stop.clone());
                                    }
                                    Ok(())
                                },
                                &AtomicBool::new(false),
                                &std::sync::atomic::AtomicU64::new(0),
                            );
                            match read {
                                Err(e) if e.code != "FOUND" => return Err(e),
                                _ => found.flatten(),
                            }
                        }
                        // The same for Shapefile records.
                        crate::import::Reading::Shapefile => {
                            let path =
                                crate::overrides::original_file(source, &self.workdir, file_id)?;
                            let of_geometry = geometry_column_of(&d.spec) == Some(root.as_str());
                            let mut found = None;
                            let stop = EngineError::new("FOUND", "", "");
                            let read = crate::shapefile_import::read_rows(
                                &path,
                                &mut |(at, fields, geometry)| {
                                    if at as i64 == loc {
                                        found = Some(if of_geometry {
                                            geometry
                                        } else {
                                            fields.get(index).map(Raw::text)
                                        });
                                        return Err(stop.clone());
                                    }
                                    Ok(())
                                },
                                &AtomicBool::new(false),
                                &std::sync::atomic::AtomicU64::new(0),
                            );
                            match read {
                                Err(e) if e.code != "FOUND" => return Err(e),
                                _ => found.flatten(),
                            }
                        }
                        // The same for a GeoPackage's rows, located by feature ID.
                        crate::import::Reading::GeoPackage(layer) => {
                            let path =
                                crate::overrides::original_file(source, &self.workdir, file_id)?;
                            let of_geometry = geometry_column_of(&d.spec) == Some(root.as_str());
                            let mut found = None;
                            let stop = EngineError::new("FOUND", "", "");
                            let read = crate::geopackage_import::read_rows(
                                &path,
                                layer.as_deref(),
                                &mut |(at, fields, geometry)| {
                                    if at as i64 == loc {
                                        found = Some(if of_geometry {
                                            geometry
                                        } else {
                                            fields.get(index).map(Raw::text)
                                        });
                                        return Err(stop.clone());
                                    }
                                    Ok(())
                                },
                                &AtomicBool::new(false),
                                &std::sync::atomic::AtomicU64::new(0),
                            );
                            match read {
                                Err(e) if e.code != "FOUND" => return Err(e),
                                _ => found.flatten(),
                            }
                        }
                        // The same for KML placemarks.
                        crate::import::Reading::Kml => {
                            let path =
                                crate::overrides::original_file(source, &self.workdir, file_id)?;
                            let of_geometry = geometry_column_of(&d.spec) == Some(root.as_str());
                            let mut found = None;
                            let stop = EngineError::new("FOUND", "", "");
                            let read = crate::kml_import::read_rows(
                                &path,
                                &mut |(at, fields, geometry)| {
                                    if at as i64 == loc {
                                        found = Some(if of_geometry {
                                            geometry
                                        } else {
                                            fields.get(index).map(Raw::text)
                                        });
                                        return Err(stop.clone());
                                    }
                                    Ok(())
                                },
                                &AtomicBool::new(false),
                                &std::sync::atomic::AtomicU64::new(0),
                            );
                            match read {
                                Err(e) if e.code != "FOUND" => return Err(e),
                                _ => found.flatten(),
                            }
                        }
                        // The same for FlatGeobuf features.
                        crate::import::Reading::FlatGeobuf => {
                            let path =
                                crate::overrides::original_file(source, &self.workdir, file_id)?;
                            let of_geometry = geometry_column_of(&d.spec) == Some(root.as_str());
                            let mut found = None;
                            let stop = EngineError::new("FOUND", "", "");
                            let read = crate::flatgeobuf::read_rows(
                                &path,
                                &mut |(at, fields, geometry)| {
                                    if at as i64 == loc {
                                        found = Some(if of_geometry {
                                            geometry
                                        } else {
                                            fields.get(index).map(Raw::text)
                                        });
                                        return Err(stop.clone());
                                    }
                                    Ok(())
                                },
                                &AtomicBool::new(false),
                                &std::sync::atomic::AtomicU64::new(0),
                            );
                            match read {
                                Err(e) if e.code != "FOUND" => return Err(e),
                                _ => found.flatten(),
                            }
                        }
                        // The same for a GeoTIFF's cells, located by row and column.
                        crate::import::Reading::GeoTiff(image) => {
                            let path =
                                crate::overrides::original_file(source, &self.workdir, file_id)?;
                            let mut found = None;
                            let stop = EngineError::new("FOUND", "", "");
                            let read = crate::geotiff::read_rows(
                                &path,
                                image,
                                &mut |(at, fields)| {
                                    if at as i64 == loc {
                                        found = Some(fields.get(index).map(Raw::text));
                                        return Err(stop.clone());
                                    }
                                    Ok(())
                                },
                                &AtomicBool::new(false),
                                &std::sync::atomic::AtomicU64::new(0),
                            );
                            match read {
                                Err(e) if e.code != "FOUND" => return Err(e),
                                _ => found.flatten(),
                            }
                        }
                        // The chosen table is read again until the row at this locator.
                        crate::import::Reading::Xlsx(options) => {
                            let path =
                                crate::overrides::original_file(source, &self.workdir, file_id)?;
                            let mut found = None;
                            crate::xlsx::read(&path, &options, &mut |at, fields| {
                                if at as i64 == loc {
                                    found = Some(fields.get(index).map(Raw::text));
                                    return Ok(false);
                                }
                                Ok(true)
                            })?;
                            found.flatten()
                        }
                        _ => crate::import::field_text(source, &read, loc, index)?,
                    }
                }
                None => None,
            },
        };
        let mut touched = HashSet::new();
        let mut history = Vec::new();
        for e in p.log.entries() {
            let seq = e["seq"].as_u64().unwrap_or(0);
            let t = &e["target"];
            let is_revert = e["action"] == "entry.revert"
                && t["seq"].as_u64().is_some_and(|s| touched.contains(&s));
            let touches = t["datasetId"] == d.id.as_str()
                && match e["action"].as_str().unwrap_or("") {
                    "source.add" => true,
                    "cell.edit" => t["rowId"].as_u64() == Some(r) && t["columnId"] == root.as_str(),
                    "detection.override" => {
                        let property = e["payload"]["property"].as_str().unwrap_or("");
                        t["columnId"] == root.as_str()
                            || !matches!(
                                property,
                                "name"
                                    | "type"
                                    | "unit"
                                    | "role"
                                    | "nullMarkers"
                                    | "dateFormat"
                                    | "timezone"
                            )
                    }
                    "step.apply" | "step.remove" => {
                        t["stepId"].as_str().is_some_and(|s| steps.contains(s))
                    }
                    "rows.exclude" => e["payload"]["rows"]
                        .as_array()
                        .is_some_and(|rows| rows.iter().any(|x| x.as_u64() == Some(r))),
                    _ => false,
                };
            if !is_revert && !touches {
                continue;
            }
            touched.insert(seq);
            if e["action"] == "source.add" {
                continue;
            }
            let mut item = json!({ "seq": seq, "at": e["at"], "actor": author(&e["actor"]), "action": e["action"] });
            for k in ["old", "new", "reason", "method"] {
                if let Some(v) = e.get(k) {
                    item[k] = v.clone();
                }
            }
            history.push(item);
        }
        let file_name = p
            .originals
            .iter()
            .find(|o| o["fileId"] == file_id)
            .and_then(|o| o["name"].as_str())
            .or(d.spec["fileName"].as_str())
            .unwrap_or_default();
        let at = locator_text(&d.spec, loc, Some(&plan));
        Ok(json!({
            "datasetId": d.id,
            "rowId": r,
            "columnId": col,
            "source": {
                "fileId": file_id,
                "fileName": file_name,
                "locator": at.text,
                "locatorText": at.json(),
                "rawText": raw_text,
            },
            "parse": {
                "type": plan["type"]["value"],
                "method": parse_method(&plan),
                "nullMarker": marker,
                "ok": raw.is_none(),
            },
            "history": history,
            "current": current,
        }))
    }
}

/// Validates a step against the dataset as it stands, records it with its description (and a
/// conversion's method) and applies it (commitStep). Returns the step, its entry, the description
/// and the method. `input` is the step as it is recorded (gas_step::as_recorded).
fn commit_step(
    engine: &mut Engine,
    dataset_id: &str,
    input: &Value,
    reason: &str,
) -> Result<Committed> {
    let p = engine.writable()?;
    let step_id = format!("s{}", p.next_step);
    let d = engine.dataset(&json!(dataset_id))?;
    let stages = d.stages()?;
    let found = valid_step(&engine.conn, engine.project()?, d, input)?;
    let convert = input["kind"] == "convert_unit";
    let method = if convert {
        Some(crate::steps::conversion_for(input, &stages.working)?)
    } else {
        None
    };
    let description = if input["kind"] == "join" {
        let other = engine
            .project()?
            .datasets
            .iter()
            .find(|x| input["datasetId"] == x.id.as_str())
            .map(|x| x.name.clone());
        crate::join::describe(input, &stages.working, other.as_deref())
    } else {
        crate::steps::describe(input, &stages)
    };
    // A coordinate transformation records its systems, EPSG operations and accuracy (FR-PRC-02).
    let transformation = if input["kind"] == "transform_crs" {
        Some(crate::steps::crs_transformation(input, &stages)?)
    } else {
        None
    };
    let mut target = json!({ "datasetId": dataset_id, "stepId": step_id });
    if convert || found.local_time.is_some() {
        target["columnId"] = input["columnId"].clone();
    }
    let mut entry = draft("step.apply", target);
    entry.insert("new".into(), input.clone());
    entry.insert("reason".into(), json!(reason));
    if let Some(m) = &method {
        entry.insert("method".into(), m.to_json());
    }
    // The audit log stays English: its entries are evidence, not interface text. It records what a
    // step found, and the releases of the data it was worked out with (dataBehind): the time-zone
    // registry for local times and for a resample whose days are counted in a zone (D-43, D-44), the
    // data of ISO 6976 and of the density method for a gas's properties and the energy of LNG (D-53,
    // D-54), and the emission factors and warming potentials that a cargo's emissions take from a
    // list (D-57).
    let mut payload = json!({ "description": description.text });
    if let Some(t) = transformation {
        payload["transformation"] = t;
    }
    for (name, made) in found.members() {
        payload[name] = made.clone();
    }
    let has =
        |found: &Option<Value>, what: &str| found.as_ref().is_some_and(|f| !f[what].is_null());
    if found.gas.is_some() || has(&found.lng, "calorific") {
        payload["gasData"] = crate::gas::data_release();
    }
    if has(&found.lng, "density") {
        payload["lngData"] = crate::lng::data_release();
    }
    if input["kind"] == "cargo_emissions"
        && (input.get("factors").is_some() || input["potentials"].get("set").is_some())
    {
        payload["emissionFactors"] = crate::emission_data::data_release();
    }
    if found.local_time.is_some() || (input["kind"] == "resample" && input.get("zone").is_some()) {
        payload["zoneRegistry"] = json!({
            "version": crate::localtime::registry_version(),
            "sha256": crate::zones::registry().sha256,
        });
    }
    entry.insert("payload".into(), payload);
    let appended = engine.append(entry, None)?;
    let Engine {
        conn,
        project,
        workdir,
        threads,
        ..
    } = &mut *engine;
    let p = project
        .as_mut()
        .ok_or_else(|| EngineError::internal(tx!("The project disappeared during the step.")))?;
    let env = ReadEnv {
        workdir,
        threads: *threads,
    };
    apply_decision(conn, p, &appended, None, &|_, _| false, &env, None)?;
    let step = dataset_mut(p, dataset_id)?
        .steps
        .iter()
        .find(|st| st["id"] == step_id.as_str())
        .cloned()
        .ok_or_else(|| EngineError::internal(tx!("Step {} was not applied.", step_id)))?;
    Ok(Committed {
        step,
        entry: appended,
        description,
        method,
        found,
    })
}

/// A step as commit_step records it: the step, its entry, its description, a conversion's method
/// and what it found in the rows it read.
struct Committed {
    step: Value,
    entry: Value,
    description: Text,
    method: Option<crate::steps::Method>,
    found: Found,
}

/// The column names of a dataset's working view, for issue keys and baselines (columnNamer).
fn column_namer(d: &Dataset) -> impl Fn(&str) -> String + use<> {
    let names: Vec<(String, String)> = d
        .stages()
        .map(|s| s.every)
        .unwrap_or_else(|_| d.base_columns())
        .iter()
        .map(|c| {
            (
                c.id().to_string(),
                c.schema["name"].as_str().unwrap_or_default().to_string(),
            )
        })
        .collect();
    move |id: &str| {
        names
            .iter()
            .find(|(c, _)| c == id)
            .map_or_else(|| id.to_string(), |(_, n)| n.clone())
    }
}

/// The rule packs a check.run entry records, as the log holds them: what a dataset was last
/// checked with.
/// The references of releases of the built-in packs, as entries and summaries record them.
fn references(releases: &[&Release]) -> Vec<Value> {
    releases.iter().map(|r| r.pack.reference()).collect()
}

/// The releases of the built-in packs that entry `seq` names (releasesNamed, SAD decision D-47). A
/// project made with a later version of Tracewell may name a release this one does not carry: it
/// cannot be replayed.
fn releases_named(refs: &Value, seq: u64) -> Result<Vec<&'static Release>> {
    refs.as_array()
        .into_iter()
        .flatten()
        .map(|r| {
            crate::rules::builtin_release(r).ok_or_else(|| {
                EngineError::new(
                    "PROJECT_INVALID",
                    tx!(
                        "Entry {} runs release {} of the rule pack {}, which this version of Tracewell does not carry.",
                        seq,
                        r["version"].as_str().unwrap_or_default(),
                        r["id"].as_str().unwrap_or_default()
                    ),
                    tx!("Open the project with the version of Tracewell that saved it, or a later one."),
                )
            })
        })
        .collect()
}

fn recorded_packs(run: &Value) -> Vec<Value> {
    run["payload"]["packs"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

impl Engine {
    /// A recipe of a dataset's steps, checks and issues (saveRecipe); the .twr bytes go back with
    /// the answer.
    pub fn save_recipe(&mut self, o: &Value) -> Result<Value> {
        self.allow("save_recipe")?;
        use unicode_normalization::UnicodeNormalization;
        self.project()?;
        let d = self.dataset(&o["datasetId"])?;
        let name: String = o["name"]
            .as_str()
            .unwrap_or("")
            .nfc()
            .collect::<String>()
            .trim_matches(crate::units::is_js_space)
            .to_string();
        if name.is_empty() || name.encode_utf16().count() > 200 {
            return Err(EngineError::invalid(
                tx!("A recipe name must be text of 1 to 200 characters."),
                tx!("Type a name for the recipe."),
            ));
        }
        let exported = o.get("export").cloned().unwrap_or(Value::Null);
        if !exported.is_null() {
            let known = exported["profile"]
                .as_str()
                .is_some_and(crate::export::profile_exists);
            if !known || !exported["neutralizeFormulas"].is_boolean() {
                return Err(EngineError::invalid(
                    tx!(
                        "The export profile {} does not exist.",
                        exported["profile"]
                            .as_str()
                            .map_or_else(|| exported["profile"].to_string(), String::from)
                    ),
                    tx!("Choose a listed export profile, or none."),
                ));
            }
        }
        if !d.checked() && d.steps.is_empty() && exported.is_null() {
            return Err(EngineError::invalid(
                tx!(
                    "{} has not been checked and has no steps, so a recipe of it would do nothing.",
                    d.name
                ),
                tx!("Run checks or apply a step first, then save the recipe."),
            ));
        }
        let packs = &self.project()?.packs;
        let issues: Vec<Value> = d
            .issues
            .iter()
            .map(|st| to_issue(st, &d.excluded, packs))
            .collect();
        let version = if d.recipe["name"] == name.as_str() {
            d.recipe["version"].as_u64().unwrap_or(0) + 1
        } else {
            1
        };
        let base = d.base_columns();
        let namer = column_namer(d);
        let (dataset_name, steps, packs, rows) = (
            d.name.clone(),
            d.steps.clone(),
            d.check_packs.clone(),
            d.row_count,
        );
        let export = if exported.is_null() {
            Value::Null
        } else {
            json!({ "profile": exported["profile"], "neutralizeFormulas": exported["neutralizeFormulas"] })
        };
        let saved_by = self.acting().map_or(Value::Null, |a| a["name"].clone());
        let version_text = self.version.clone();
        let at = self.clock.now_iso();
        let src = crate::recipes::Source {
            dataset_name: &dataset_name,
            base: &base,
            steps: &steps,
            check_packs: &packs,
            row_count: rows,
            issues: &issues,
            name: &namer,
        };
        let recipe =
            crate::recipes::build(&src, &name, version, &at, &saved_by, &version_text, export)?;
        self.reply_bytes = Some(crate::recipes::bytes(&recipe));
        Ok(json!({ "recipe": recipe, "fileName": crate::recipes::file_name(&recipe) }))
    }

    /// How a recipe would map onto a dataset (planRecipe).
    pub fn plan_recipe(&self, dataset: &Value, bytes: &[u8], file_name: &str) -> Result<Value> {
        let d = self.dataset(dataset)?;
        let p = self.project()?;
        let recipe = crate::recipes::parse(bytes, file_name)?;
        Ok(crate::recipes::plan(
            &recipe,
            &d.id,
            &d.name,
            &d.base_columns(),
            &Places::of(&d.spec),
            &d.steps,
            &d.joins,
            &p.packs.references(),
            &crate::recipes::PlanChecks {
                conventions: conventions_of(p, d),
                periods: &|steps, joins| resample_size(&self.conn, d, steps, joins),
                join: &|s, cols| check_join(&self.conn, p, &d.id, cols, s),
                rows: &|steps, joins, s| require_rows(&self.conn, d, steps, joins, s),
            },
        )
        .0)
    }
}

/// The contents of a file passed to a call, and its name.
fn input_bytes(engine: &Engine, msg: &Incoming, file: &Value) -> Result<(Vec<u8>, String)> {
    let (path, name) = input_path(engine, msg, file)?;
    Ok((std::fs::read(path)?, name))
}

/// planRecipe, reading the recipe file the call passes.
pub fn plan_recipe(
    shared: &Arc<Shared>,
    msg: &Incoming,
    dataset: &Value,
    file: &Value,
) -> Result<Value> {
    let engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    let (bytes, name) = input_bytes(&engine, msg, file)?;
    engine.plan_recipe(dataset, &bytes, &name)
}

/// Runs a recipe as a job (applyRecipe): it is recorded, its steps are applied and its checks run,
/// each as its own audit entry with the user's reason, then the issues are compared with the
/// recipe's baseline. A recipe that does not fit is refused before anything is recorded.
/// Result: RecipeRun.
pub fn apply_recipe(
    shared: &Arc<Shared>,
    msg: &Incoming,
    dataset: &Value,
    file: &Value,
    reason: &Value,
) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    engine.allow("run_recipe")?;
    let text = reason_of(reason)?;
    engine.writable()?;
    let dataset_id = engine.dataset(dataset)?.id.clone();
    let (bytes, file_name) = input_bytes(&engine, msg, file)?;
    let (job, cancel) = engine.start_job("recipe");
    drop(engine);
    let shared = shared.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let outcome = (|| -> Result<Value> {
            let mut engine = shared
                .engine
                .lock()
                .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
            engine.writable()?;
            let recipe = crate::recipes::parse(&bytes, &file_name)?;
            let d = engine.dataset(&json!(dataset_id))?;
            let p = engine.project()?;
            let (plan, steps) = crate::recipes::plan(
                &recipe,
                &d.id,
                &d.name,
                &d.base_columns(),
                &Places::of(&d.spec),
                &d.steps,
                &d.joins,
                &p.packs.references(),
                &crate::recipes::PlanChecks {
                    conventions: conventions_of(p, d),
                    periods: &|steps, joins| resample_size(&engine.conn, d, steps, joins),
                    join: &|s, cols| check_join(&engine.conn, p, &d.id, cols, s),
                    rows: &|steps, joins, s| require_rows(&engine.conn, d, steps, joins, s),
                },
            );
            if plan["fits"] != true {
                return Err(EngineError::invalid(
                    tx!(
                        "The recipe \"{}\" does not fit {}: {}",
                        recipe["name"].as_str().unwrap_or(""),
                        d.name,
                        plan["problems"][0].as_str().unwrap_or("")
                    ),
                    tx!(
                        "Set the dataset up as the recipe expects (column names, types and units), or choose another recipe."
                    ),
                ));
            }
            let mut entry = draft("recipe.apply", json!({ "datasetId": dataset_id }));
            entry.insert("reason".into(), json!(text));
            entry.insert(
                "payload".into(),
                json!({ "recipe": recipe, "columns": plan["columns"] }),
            );
            let appended = engine.append(entry, None)?;
            {
                let Engine {
                    conn,
                    project,
                    workdir,
                    threads,
                    ..
                } = &mut *engine;
                let p = project.as_mut().ok_or_else(|| {
                    EngineError::internal(tx!("The project disappeared during the recipe."))
                })?;
                let env = ReadEnv {
                    workdir,
                    threads: *threads,
                };
                apply_decision(conn, p, &appended, None, &|_, _| false, &env, None)?;
            }
            let label = format!(
                "Recipe \"{}\" v{}: {text}",
                recipe["name"].as_str().unwrap_or(""),
                recipe["version"]
            );
            let mut step_ids = Vec::new();
            for input in &steps {
                if cancel.load(Ordering::Relaxed) {
                    return Err(EngineError::new(
                        "CANCELLED",
                        tx!("The recipe was cancelled."),
                        tx!("Run the recipe again when you are ready."),
                    ));
                }
                let step = commit_step(&mut engine, &dataset_id, input, &label)?.step;
                step_ids.push(step["id"].clone());
            }
            let checked = !recipe["check"].is_null();
            if checked {
                let with = run_with(engine.project()?);
                let d = engine.dataset(&json!(dataset_id))?;
                let drafts = check_drafts(&engine.conn, d, &with, &cancel)?;
                let packs = with.packs_for(d).references();
                let mut run = draft("check.run", json!({ "datasetId": dataset_id }));
                run.insert("payload".into(), json!({ "packs": packs }));
                let run = engine.append(run, None)?;
                let seq = run["seq"].as_u64().unwrap_or(0);
                let p = engine.project.as_mut().ok_or_else(|| {
                    EngineError::internal(tx!("The project disappeared during the recipe."))
                })?;
                let d = dataset_mut(p, &dataset_id)?;
                let n = d.row_count;
                merge_check_run(&mut d.issues, drafts, seq, n);
                d.check_packs = recorded_packs(&run);
            }
            let d = engine.dataset(&json!(dataset_id))?;
            let packs = &engine.project()?.packs;
            let mut result = json!({
                "datasetId": dataset_id,
                "recipeId": recipe["id"],
                "name": recipe["name"],
                "version": recipe["version"],
                "steps": step_ids,
                "checked": checked,
                "delta": null,
                "export": recipe["export"],
            });
            let baseline = recipe["baseline"]["issues"].as_array().cloned();
            if let (Some(baseline), true) = (baseline, checked) {
                let namer = column_namer(d);
                let issues: Vec<Value> = d
                    .issues
                    .iter()
                    .map(|st| to_issue(st, &d.excluded, packs))
                    .collect();
                let states: Vec<Value> = issues
                    .iter()
                    .map(|i| {
                        let names: Vec<String> = i["columns"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .map(|c| namer(c.as_str().unwrap_or("")))
                            .collect();
                        crate::recipes::delta_of(i, &names, &baseline)["state"].clone()
                    })
                    .collect();
                let count = |s: &str| states.iter().filter(|x| *x == s).count();
                result["delta"] = json!({
                    "new": count("new"),
                    "changed": count("changed"),
                    "unchanged": count("unchanged"),
                    "resolved": crate::recipes::resolved_since(&crate::recipes::baseline_of(&issues, &namer), &baseline),
                });
            }
            Ok(result)
        })();
        finish_job(
            &shared,
            &job_id,
            outcome,
            &["project", "steps", "schema", "datasets", "issues", "audit"],
            &dataset_id,
        );
    });
    Ok(json!({ "jobId": job, "kind": "recipe" }))
}

/// Applies a step as a job (applyStep): validated against the dataset as it stands, recorded with
/// its description (and, for a conversion, its method), then applied by the reducer. Result:
/// StepResult.
pub fn apply_step(
    shared: &Arc<Shared>,
    dataset: &Value,
    s: &Value,
    reason: &Value,
) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    engine.allow("apply_step")?;
    let text = reason_of(reason)?;
    engine.writable()?;
    let d = engine.dataset(dataset)?;
    let input = crate::gas_step::as_recorded(s);
    valid_step(&engine.conn, engine.project()?, d, &input)?;
    let dataset_id = d.id.clone();
    let (job, _cancel) = engine.start_job("step");
    drop(engine);
    let shared = shared.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let outcome = (|| -> Result<Value> {
            let mut engine = shared
                .engine
                .lock()
                .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
            let Committed {
                step,
                entry,
                description,
                method,
                found,
            } = commit_step(&mut engine, &dataset_id, &input, &text)?;
            let Engine { conn, project, .. } = &mut *engine;
            let p = project.as_mut().ok_or_else(|| {
                EngineError::internal(tx!("The project disappeared during the step."))
            })?;
            let d = dataset_mut(p, &dataset_id)?;
            let mut result = json!({ "step": step, "audit": entry });
            description.put(&mut result, "description");
            for (name, made) in found.members() {
                result[name] = made.clone();
            }
            result["outputRows"] = json!(d.output_rows);
            if let Some(m) = method {
                let src = quote_ident(input["columnId"].as_str().unwrap_or_default());
                let (converted, nulls): (i64, i64) = conn.query_row(
                    &format!(
                        "SELECT count({src}), count(*) - count({src}) FROM {}",
                        quote_ident(&d.view)
                    ),
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                result["method"] = m.to_json();
                result["converted"] = json!(converted);
                result["nullsSkipped"] = json!(nulls);
            }
            Ok(result)
        })();
        finish_job(
            &shared,
            &job_id,
            outcome,
            &["project", "steps", "schema", "datasets", "issues", "audit"],
            &dataset_id,
        );
    });
    Ok(json!({ "jobId": job, "kind": "step" }))
}

/// Removes a step (removeStep), unless a later step uses a column it creates. Result: the
/// step.remove entry.
pub fn remove_step(
    shared: &Arc<Shared>,
    dataset: &Value,
    step_id: &Value,
    reason: &Value,
) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    engine.allow("remove_step")?;
    let text = reason_of(reason)?;
    engine.writable()?;
    let d = engine.dataset(dataset)?;
    let id = step_id.as_str().unwrap_or_default();
    let step = d
        .steps
        .iter()
        .find(|st| st["id"] == id)
        .cloned()
        .ok_or_else(|| {
            EngineError::not_found(
                tx!(
                    "Dataset {} has no step {}.",
                    d.id,
                    step_id
                        .as_str()
                        .map_or_else(|| step_id.to_string(), String::from)
                ),
                tx!("Choose a listed step."),
            )
        })?;
    let without: Vec<Value> = d
        .steps
        .iter()
        .filter(|st| st["id"] != id)
        .cloned()
        .collect();
    let what = format!("Removing step {id}");
    require_steps_build(d, without.clone(), &what)?;
    require_role_columns(d, &without, &what)?;
    let dataset_id = d.id.clone();
    let mut input = step;
    if let Some(o) = input.as_object_mut() {
        o.shift_remove("id");
        o.shift_remove("seq");
    }
    let mut entry = draft(
        "step.remove",
        json!({ "datasetId": dataset_id, "stepId": id }),
    );
    entry.insert("old".into(), input);
    entry.insert("reason".into(), json!(text));
    let appended = engine.append(entry, None)?;
    let Engine {
        conn,
        project,
        workdir,
        threads,
        ..
    } = &mut *engine;
    let p = project.as_mut().ok_or_else(|| {
        EngineError::internal(tx!("The project disappeared while removing the step."))
    })?;
    let env = ReadEnv {
        workdir,
        threads: *threads,
    };
    apply_decision(conn, p, &appended, None, &|_, _| false, &env, None)?;
    engine.journal_now();
    drop(engine);
    shared.event(json!({ "type": "project.changed", "what": ["project", "steps", "schema", "datasets", "issues", "audit"], "datasetId": dataset_id }));
    Ok(appended)
}

/// Takes a decision (SAD section 8.1): validated, appended to the audit log, then applied by the
/// same reducer a replay uses. A change that alters what the checks see runs them again before
/// the answer, as the TypeScript engine does. Result: the audit entries written.
pub fn decide(shared: &Arc<Shared>, d: &Value) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    if let Some(op) = d["kind"]
        .as_str()
        .and_then(crate::roles::decision_operation)
    {
        engine.allow(op)?;
    }
    let entry = engine.commit_decision(d)?;
    engine.journal_now();
    drop(engine);
    crate::memory::release();
    let mut event = json!({ "type": "project.changed", "what": ["project", "datasets", "schema", "issues", "audit", "steps"] });
    if let Some(id) = entry["target"]["datasetId"].as_str() {
        event["datasetId"] = json!(id);
    }
    shared.event(event);
    Ok(json!([entry]))
}

/// Compares two datasets, two stages of one or two periods as a job (compareDatasets, FR-AUD-05):
/// read-only, for every role. Result: Comparison.
pub fn compare_datasets(shared: &Arc<Shared>, req: &Value) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    engine.project()?;
    let (job, cancel) = engine.start_job("compare");
    drop(engine);
    let shared = shared.clone();
    let req = req.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let outcome = shared
            .engine
            .lock()
            .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))
            .and_then(|engine| crate::compare::compare(&engine, &req, &cancel));
        finish_job(&shared, &job_id, outcome, &[], "");
    });
    Ok(json!({ "jobId": job, "kind": "compare" }))
}

/// Works out the figures of a daily or monthly report as a job (productionReport, SAD decision
/// D-52): read-only, for every role. Result: ProductionReport. Protocol 0.50.
pub fn production_report(shared: &Arc<Shared>, req: &Value) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    engine.project()?;
    let (job, cancel) = engine.start_job("report");
    drop(engine);
    let shared = shared.clone();
    let req = req.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let outcome = shared
            .engine
            .lock()
            .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))
            .and_then(|engine| {
                let (dataset, settings) = (&req["datasetId"], &req["settings"]);
                crate::production_report::work_out(&engine, dataset, settings, &cancel)
            })
            .map(|report| report.json());
        finish_job(&shared, &job_id, outcome, &[], "");
    });
    Ok(json!({ "jobId": job, "kind": "report" }))
}

/// Works out what is stated of each LNG cargo by an emissions step as a job (emissionStatements,
/// SAD decision D-57): read-only, for every role. Result: EmissionStatements. Protocol 0.55.
pub fn emission_statements(shared: &Arc<Shared>, req: &Value) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    engine.project()?;
    let (job, cancel) = engine.start_job("report");
    drop(engine);
    let shared = shared.clone();
    let req = req.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let outcome = shared
            .engine
            .lock()
            .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))
            .and_then(|engine| {
                let (dataset, settings) = (&req["datasetId"], &req["settings"]);
                crate::statement::work_out(&engine, dataset, settings, &cancel)
            })
            .map(|statements| statements.json());
        finish_job(&shared, &job_id, outcome, &[], "");
    });
    Ok(json!({ "jobId": job, "kind": "report" }))
}

/// Reconciles the project's methane inventory with its measurements as a job (reconcile,
/// FR-MET-04 to FR-MET-07, SAD decision D-36): read-only, for every role. The rows are read while
/// the job holds the engine; the draws are made without it, so a cancel gets through. Result:
/// Reconciliation. Protocol 0.29.
pub fn reconcile(shared: &Arc<Shared>) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    if engine.project()?.reconciliation.is_null() {
        return Err(crate::reconcile::no_settings());
    }
    let (job, cancel) = engine.start_job("reconcile");
    drop(engine);
    let shared = shared.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let gathered = shared
            .engine
            .lock()
            .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))
            .and_then(|engine| crate::reconcile::gather(&engine, &cancel, None));
        let mut last: Option<Instant> = None;
        let mut progress = |done: usize, total: usize| {
            if last.is_some_and(|t| t.elapsed().as_millis() < 100) && done < total {
                return;
            }
            last = Some(Instant::now());
            let p = job_progress(
                &tx!("Reconciling"),
                done as u64,
                Some(total as u64),
                "items",
            );
            if let Ok(mut e) = shared.engine.lock() {
                e.jobs
                    .insert(job_id.clone(), json!({ "state": "running", "progress": p }));
            }
            shared.event(json!({ "type": "job.progress", "jobId": job_id, "progress": p }));
        };
        let outcome = gathered.and_then(|g| crate::reconcile::run(g, &cancel, &mut progress));
        finish_job(&shared, &job_id, outcome, &[], "");
    });
    Ok(json!({ "jobId": job, "kind": "reconcile" }))
}

/// Attributes the project's measurements that name no site to the sites, assets and sources its
/// locations place, by position and wind, as a job (attribute, FR-MET-03, SAD decision D-38):
/// read-only, for every role. The rows are read while the job holds the engine; they are
/// attributed without it, so a cancel gets through. Result: Attribution. Protocol 0.33.
pub fn attribute(shared: &Arc<Shared>) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    if engine.project()?.attribution.is_null() {
        return Err(crate::attribution::no_settings());
    }
    let (job, cancel) = engine.start_job("attribute");
    drop(engine);
    let shared = shared.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let gathered = shared
            .engine
            .lock()
            .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))
            .and_then(|engine| crate::attribution::gather(&engine, &cancel));
        let mut last: Option<Instant> = None;
        let mut progress = |done: usize, total: usize| {
            if last.is_some_and(|t| t.elapsed().as_millis() < 100) && done < total {
                return;
            }
            last = Some(Instant::now());
            let p = job_progress(&tx!("Attributing"), done as u64, Some(total as u64), "rows");
            if let Ok(mut e) = shared.engine.lock() {
                e.jobs
                    .insert(job_id.clone(), json!({ "state": "running", "progress": p }));
            }
            shared.event(json!({ "type": "job.progress", "jobId": job_id, "progress": p }));
        };
        let outcome = gathered.and_then(|g| crate::attribution::run(g, &cancel, &mut progress));
        finish_job(&shared, &job_id, outcome, &[], "");
    });
    Ok(json!({ "jobId": job, "kind": "attribute" }))
}

/// Sets who is working from now on (setProfile, FR-AUD-03): later entries are recorded as theirs,
/// and their role says what they may do. Protocol 0.12.
pub fn set_profile(shared: &Arc<Shared>, profile: &Value) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    let open = engine.set_profile(profile)?;
    drop(engine);
    if open {
        shared.event(json!({ "type": "project.changed", "what": ["project"] }));
    }
    Ok(Value::Null)
}

/// Installs a signed rule-pack file (installRulePack, FR-RUL-01, FR-RUL-02), once it has passed
/// every check against the administrator's policy, which is read from its file at each install.
/// The entry records the pack itself, so the log alone holds every rule a check run used.
/// Result: AuditEntry[].
pub fn install_rule_pack(
    shared: &Arc<Shared>,
    msg: &Incoming,
    file: &Value,
    reason: &Value,
) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    engine.allow("install_rulepack")?;
    engine.writable()?;
    let why = reason_of(reason)?;
    let (bytes, _) = input_bytes(&engine, msg, file)?;
    let policy = crate::rulepacks::read_policy(engine.policy.as_deref())?;
    let p = engine.writable()?;
    let v = crate::rulepacks::verify(&bytes, &policy, &p.packs)?;
    let previous = p
        .packs
        .installed()
        .find(|i| v.info["id"] == i.pack.id.as_str())
        .map_or(Value::Null, |i| i.info.clone());
    let mut e = draft("rulepack.install", json!({}));
    e.insert("old".into(), previous);
    e.insert("new".into(), v.info);
    e.insert("reason".into(), json!(why));
    e.insert("payload".into(), json!({ "pack": v.pack }));
    let entry = engine.append(e, None)?;
    let Engine {
        conn,
        project,
        workdir,
        threads,
        ..
    } = &mut *engine;
    let p = project
        .as_mut()
        .ok_or_else(|| EngineError::internal(tx!("The project disappeared during the install.")))?;
    let env = ReadEnv {
        workdir,
        threads: *threads,
    };
    apply_decision(conn, p, &entry, None, &|_, _| false, &env, None)?;
    engine.journal_now();
    drop(engine);
    shared.event(json!({ "type": "project.changed", "what": ["project", "audit"] }));
    Ok(json!([entry]))
}

/// Starts a check run over a dataset (SAD section 8.3): every rule of the check packs, as SQL.
pub fn run_checks(shared: &Arc<Shared>, dataset: &Value) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    engine.allow("check")?;
    let project_id = engine.writable()?.id.clone();
    let d = engine.dataset(dataset)?;
    let dataset_id = d.id.clone();
    let view = quote_ident(&d.view);
    let exceptions = quote_ident(&d.exceptions_view());
    let row_count = d.row_count;
    let columns = d.check_columns();
    let places = d.places();
    let crs = places.code().map(String::from);
    let geometry_column = places.geometry_column;
    let notes = d.notes.clone();
    let assumptions = d.assumptions.clone();
    let with = run_with(engine.project()?);
    let packs = with.packs_for(d);
    let conn = engine.conn.try_clone()?;
    let (job, cancel) = engine.start_job("check");
    let pause = engine.pause_of(&job);
    let started = engine.clock.now_ms();
    drop(engine);

    let shared = shared.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let progress_shared = shared.clone();
        let progress_job = job_id.clone();
        let mut last = Instant::now();
        let progress_cancel = cancel.clone();
        let mut progress = move |done: usize, total: usize| {
            if !pause_point(&progress_shared, &progress_job, &pause, &progress_cancel) {
                return;
            }
            if last.elapsed().as_millis() < 100 && done < total {
                return;
            }
            last = Instant::now();
            let p = job_progress(
                &tx!("Running checks"),
                done as u64,
                Some(total as u64),
                "items",
            );
            if let Ok(mut e) = progress_shared.engine.lock() {
                e.jobs.insert(
                    progress_job.clone(),
                    json!({ "state": "running", "progress": p }),
                );
            }
            progress_shared
                .event(json!({ "type": "job.progress", "jobId": progress_job, "progress": p }));
        };
        let ctx = CheckCtx {
            conn: &conn,
            view,
            exceptions,
            dataset_id: dataset_id.clone(),
            row_count,
            columns,
            crs,
            geometry_column,
            notes: &notes,
            assumptions: &assumptions,
            project_area: with.area,
            packs: packs.clone(),
        };
        let outcome = ctx.run(&cancel, &mut progress).and_then(|drafts| {
            let mut engine = shared
                .engine
                .lock()
                .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
            if engine.project.as_ref().map(|p| p.id.as_str()) != Some(project_id.as_str()) {
                return Err(EngineError::new(
                    "CANCELLED",
                    tx!("The project was closed before the checks finished."),
                    tx!("Run the checks again in the open project."),
                ));
            }
            let packs = packs.references();
            let mut entry = draft("check.run", json!({ "datasetId": dataset_id }));
            entry.insert("payload".into(), json!({ "packs": packs }));
            let run = engine.append(entry, None)?;
            let seq = run["seq"].as_u64().unwrap_or(0);
            let (by_severity, by_rule) = summarize(&drafts);
            let issues = drafts.len();
            let duration = (engine.clock.now_ms() - started).max(0);
            let ds = engine
                .project
                .as_mut()
                .and_then(|p| p.datasets.iter_mut().find(|d| d.id == dataset_id))
                .ok_or_else(|| {
                    EngineError::internal(tx!("The dataset disappeared during the checks."))
                })?;
            merge_check_run(&mut ds.issues, drafts, seq, row_count);
            ds.check_packs = recorded_packs(&run);
            Ok(json!({
                "datasetId": dataset_id,
                "packs": packs,
                "issues": issues,
                "bySeverity": by_severity,
                "byRule": by_rule,
                "durationMs": duration,
            }))
        });
        finish_job(
            &shared,
            &job_id,
            outcome,
            &["project", "issues", "audit"],
            &dataset_id,
        );
    });
    Ok(json!({ "jobId": job, "kind": "check" }))
}

/// Starts an export job (SAD section 10): the package is written, read back, assembled, re-opened
/// and verified before it is offered.
pub fn export_data(shared: &Arc<Shared>, req: &Value) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    engine.allow("export")?;
    let project_id = engine.writable()?.id.clone();
    let profile = req["profile"].as_str().unwrap_or("").to_string();
    let d = engine.dataset(&req["datasetId"])?;
    if !crate::export::profile_exists(&profile) {
        return Err(EngineError::invalid(
            tx!(
                "The export profile {} does not exist.",
                req["profile"].as_str().map_or_else(
                    || if req["profile"].is_null() {
                        "undefined".to_string()
                    } else {
                        req["profile"].to_string()
                    },
                    String::from
                )
            ),
            tx!("Choose Excel, CSV, Parquet or GeoJSON."),
        ));
    }
    let target = target_path(&req["target"])?;
    let reports = profile == "production-report";
    if reports && req["report"].is_null() {
        return Err(EngineError::invalid(
            tx!(
                "A daily or monthly report needs its day or month, its date and series columns and its values."
            ),
            tx!("Make the report with Reports › Daily or monthly report, and export it there."),
        ));
    }
    let states = profile == "emissions-statement";
    if states && req["statement"].is_null() {
        return Err(EngineError::invalid(
            tx!(
                "An emissions statement needs the step it follows, who states it and the column that names each cargo."
            ),
            tx!(
                "Make the statements with Reports › Emissions statements of LNG cargoes, and export them there."
            ),
        ));
    }
    let stages = d.stages()?;
    let output = crate::export::Output {
        view: &quote_ident(&d.out_view()),
        columns: &out_columns(&stages.output),
        rows: d.output_rows,
        spatial: &stages.output_places().spatial(),
        steps: &d.steps,
    };
    if let Some((reason, fix)) = crate::export::refusal(&output, &profile) {
        return Err(EngineError::new("EXPORT_REFUSED", reason, fix));
    }
    // What only the data can say (a Shapefile's kinds of geometry, its size) is refused here too,
    // before an export ID is drawn, as the TypeScript engine refuses it.
    if profile == "shapefile"
        && let Some((reason, fix)) = crate::export::plan_refusal(&engine.conn, &output, &profile)?
    {
        return Err(EngineError::new("EXPORT_REFUSED", reason, fix));
    }
    let dataset_id = d.id.clone();
    // A daily or monthly report and the statements of cargoes are worked out first, in the job,
    // which then takes the rest with them.
    let taken = if reports || states {
        None
    } else {
        let made = Made::default();
        Some(export_input(&mut engine, req, target.clone(), made)?)
    };
    let conn = engine.conn.try_clone()?;
    let (job, cancel) = engine.start_job("export");
    let pause = engine.pause_of(&job);
    drop(engine);

    let shared = shared.clone();
    let req = req.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let progress_shared = shared.clone();
        let progress_job = job_id.clone();
        let progress_cancel = cancel.clone();
        let mut progress = move |phase: &Text, done: u64| {
            if !pause_point(&progress_shared, &progress_job, &pause, &progress_cancel) {
                return;
            }
            let p = job_progress(phase, done, Some(4), "items");
            if let Ok(mut e) = progress_shared.engine.lock() {
                e.jobs.insert(
                    progress_job.clone(),
                    json!({ "state": "running", "progress": p }),
                );
            }
            progress_shared
                .event(json!({ "type": "job.progress", "jobId": progress_job, "progress": p }));
        };
        let lock = || {
            shared
                .engine
                .lock()
                .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))
        };
        let still_open = |engine: &Engine| {
            if engine.project.as_ref().map(|p| p.id.as_str()) == Some(project_id.as_str()) {
                return Ok(());
            }
            Err(EngineError::new(
                "CANCELLED",
                tx!("The project was closed before the export finished."),
                tx!("Export again from the open project."),
            ))
        };
        let outcome = (|| -> Result<Value> {
            let input = match taken {
                Some(input) => input,
                None => {
                    let phase = if reports {
                        tx!("Working out the report")
                    } else {
                        tx!("Working out the statements")
                    };
                    progress(&phase, 0);
                    let mut engine = lock()?;
                    still_open(&engine)?;
                    let dataset = &req["datasetId"];
                    let mut made = Made::default();
                    if reports {
                        let settings = &req["report"];
                        made.report = Some(crate::production_report::work_out(
                            &engine, dataset, settings, &cancel,
                        )?);
                    } else {
                        let settings = &req["statement"];
                        let statements =
                            crate::statement::work_out(&engine, dataset, settings, &cancel)?;
                        statements.require_stated()?;
                        made.statements = Some(statements);
                    }
                    export_input(&mut engine, &req, target.clone(), made)?
                }
            };
            let out = crate::export::build_export(&conn, &input, &cancel, &mut progress)?;
            let mut engine = lock()?;
            if let Some(record) = out.record {
                still_open(&engine)?;
                // The figures were read before the columns' digests, which would be of other rows.
                let (seq, hash) = engine.project()?.log.head();
                let changed = json!({ "seq": seq, "hash": hash }) != input.audit_head;
                if reports && changed {
                    return Err(EngineError::new(
                        "CANCELLED",
                        tx!("The project changed while the report was being exported."),
                        tx!("Export the report again."),
                    ));
                }
                if states && changed {
                    return Err(EngineError::new(
                        "CANCELLED",
                        tx!("The project changed while the statements were being exported."),
                        tx!("Export the statements again."),
                    ));
                }
                let mut entry = draft("export.create", json!({ "datasetId": input.dataset_id }));
                entry.insert(
                    "new".into(),
                    json!({ "packageName": out.result["packageName"] }),
                );
                entry.insert("payload".into(), json!({ "record": record }));
                // The project lists the record as the log holds it.
                let record = engine.append(entry, None)?["payload"]["record"].clone();
                if let Some(p) = engine.project.as_mut() {
                    p.exports.push(record);
                }
            }
            if let Some(bytes) = out.bytes {
                engine.job_bytes.insert(job_id.clone(), bytes);
            }
            Ok(out.result)
        })();
        if outcome.is_err()
            && let Some(t) = &target
        {
            let _ = std::fs::remove_file(t);
        }
        finish_job(
            &shared,
            &job_id,
            outcome,
            &["project", "exports", "audit"],
            &dataset_id,
        );
    });
    Ok(json!({ "jobId": job, "kind": "export" }))
}

/// What an export's job works out before it takes the rest: a daily or monthly report, or the
/// emissions statements of cargoes.
#[derive(Default)]
struct Made {
    report: Option<crate::production_report::ReportData>,
    statements: Option<crate::statement::StatementData>,
}

/// What an export is made from (exportInput), with its ID and time drawn; what its job works out
/// was `made` before either is drawn, as in the TypeScript engine, so seeded runs give the same.
fn export_input(
    engine: &mut Engine,
    req: &Value,
    target: Option<PathBuf>,
    made: Made,
) -> Result<crate::export::ExportInput> {
    let d = engine.dataset(&req["datasetId"])?;
    let stages = d.stages()?;
    let p = engine.project()?;
    let step_descriptions: Vec<String> = d
        .steps
        .iter()
        .map(|st| {
            p.log
                .entries()
                .iter()
                .find(|e| e["seq"] == st["seq"])
                .and_then(|e| e["payload"]["description"].as_str().map(String::from))
                .unwrap_or_else(|| crate::steps::describe(st, &stages).text)
        })
        .collect();
    let base_name = req["baseName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            let r = made.report.as_ref()?;
            let (monthly, of) = (r.settings.monthly, &r.period.of);
            Some(crate::export::report_base(&r.name, monthly, of))
        })
        .or_else(|| {
            let statements = made.statements.as_ref()?;
            Some(crate::statement_export::statement_base(statements))
        })
        .unwrap_or_else(|| d.name.clone());
    let sources: Vec<Value> = p
        .originals
        .iter()
        .filter(|o| o["fileId"] == d.spec["fileId"])
        .cloned()
        .collect();
    let (seq, hash) = p.log.head();
    let sign_off = crate::roles::sign_offs(p.log.entries())
        .get(&d.id)
        .and_then(|l| l.last().cloned())
        .unwrap_or(Value::Null);
    let mut input = crate::export::ExportInput {
        export_id: String::new(),
        conventions: conventions_of(p, d).clone(),
        sign_off,
        base_name,
        profile: req["profile"].as_str().unwrap_or("").to_string(),
        at: String::new(),
        app_version: engine.version.clone(),
        owner: engine.owner.clone(),
        project: json!({ "id": p.id, "name": p.name }),
        dataset_id: d.id.clone(),
        dataset_name: d.name.clone(),
        view: quote_ident(&d.out_view()),
        row_count: d.output_rows,
        excluded_rows: d.excluded.count(),
        steps: d.steps.clone(),
        step_descriptions,
        columns: out_columns(&stages.output),
        sources,
        rule_packs: d.check_packs.clone(),
        assumptions: d.assumptions.clone(),
        issues: d
            .issues
            .iter()
            .map(|st| to_issue(st, &d.excluded, &p.packs))
            .collect(),
        audit: p.log.entries().to_vec(),
        audit_head: json!({ "seq": seq, "hash": hash }),
        workdir: engine.workdir.join(&p.id),
        target,
        threads: engine.threads,
        ordered: d.out_ordered(),
        neutralize: req["neutralizeFormulas"] == true,
        spatial: stages.output_places().spatial(),
        production_report: made.report,
        statements: made.statements,
    };
    input.export_id = engine.ids.new_export_id();
    input.at = engine.clock.now_iso();
    Ok(input)
}

/// Exports the project's methane reconciliation as a validated package (exportMethane, FR-MET-12,
/// SAD decision D-40): an Analyst's export, worked out again from the rows when it is made. The
/// rows are read while the job holds the engine; the draws and the package are made without it, so
/// a cancel or a pause gets through. The verifier package's rows files are written from the
/// working views after the reconciliation, so a project that changed in between is not exported.
/// Result: MethaneExportResult. Protocols 0.36 to 0.38.
pub fn export_methane(shared: &Arc<Shared>, req: &Value) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    engine.allow("export")?;
    let project_id = engine.writable()?.id.clone();
    let output = req["output"].as_str().unwrap_or_default().to_string();
    if !crate::methane_export::METHANE_OUTPUTS.contains(&output.as_str()) {
        // As JavaScript's String() writes the member the request gave.
        let shown = match req.get("output") {
            None => "undefined".to_string(),
            Some(Value::String(s)) => s.clone(),
            Some(v) => crate::canonical::stringify(v),
        };
        return Err(EngineError::invalid(
            tx!("The methane output {} does not exist.", shown),
            tx!("Choose the reconciliation report, the OGMP workbook or the verifier package."),
        ));
    }
    if engine.project()?.reconciliation.is_null() {
        return Err(crate::reconcile::no_settings());
    }
    let target = target_path(&req["target"])?;
    let base_name = req["baseName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    // In the order the TypeScript engine draws them, so seeded runs give the same IDs and times.
    let export_id = engine.ids.new_export_id();
    let at = engine.clock.now_iso();
    let app_version = engine.version.clone();
    let owner = engine.owner.clone();
    let workdir = engine.workdir.join(&project_id);
    let (job, cancel) = engine.start_job("export");
    let pause = engine.pause_of(&job);
    drop(engine);

    let shared = shared.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let progress_shared = shared.clone();
        let progress_job = job_id.clone();
        let progress_cancel = cancel.clone();
        let progress_pause = pause.clone();
        let mut progress = move |phase: &Text, done: u64| {
            if !pause_point(
                &progress_shared,
                &progress_job,
                &progress_pause,
                &progress_cancel,
            ) {
                return;
            }
            let p = job_progress(phase, done, Some(5), "items");
            if let Ok(mut e) = progress_shared.engine.lock() {
                e.jobs.insert(
                    progress_job.clone(),
                    json!({ "state": "running", "progress": p }),
                );
            }
            progress_shared
                .event(json!({ "type": "job.progress", "jobId": progress_job, "progress": p }));
        };
        let closed = || {
            EngineError::new(
                "CANCELLED",
                tx!("The project was closed before the export finished."),
                tx!("Export again from the open project."),
            )
        };
        let changed = || {
            EngineError::new(
                "CANCELLED",
                tx!("The project changed while the verifier package was being made."),
                tx!("Export the verifier package again."),
            )
        };
        let mut target_written = false;
        let outcome = (|| -> Result<Value> {
            progress(&tx!("Reconciling"), 0);
            // The verifier package holds every row read and what the reconciliation made of it,
            // logged as the rows are read, in a folder of the export's own.
            let verifier = output == "verifier-package";
            let log_dir = workdir.join(format!("rows-{export_id}"));
            let _logs = if verifier {
                std::fs::create_dir_all(&log_dir)?;
                Some(crate::export::scopeguard(log_dir.clone()))
            } else {
                None
            };
            let mut log = verifier.then(|| crate::reconcile::RowLog::new(log_dir.clone()));
            // What the export describes, read with the rows, under one hold of the engine.
            let (gathered, mut input, roles, head) = {
                let engine = shared
                    .engine
                    .lock()
                    .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
                if engine.project.as_ref().map(|p| p.id.as_str()) != Some(project_id.as_str()) {
                    return Err(closed());
                }
                let gathered = crate::reconcile::gather(&engine, &cancel, log.as_mut())?;
                let visits = crate::reconcile::counted_visits(&engine, &gathered)?;
                let p = engine.project()?;
                // Each dataset's technology, run signal and source file, which the manifest names.
                let roles: HashMap<String, (Value, Option<Value>, Value)> = p
                    .datasets
                    .iter()
                    .map(|ds| {
                        let technology = ds
                            .methane_role
                            .as_ref()
                            .and_then(|r| r["technology"].as_str())
                            .map_or(Value::Null, |t| json!(t));
                        let source = p
                            .originals
                            .iter()
                            .find(|o| o["fileId"] == ds.spec["fileId"])
                            .cloned()
                            .unwrap_or(Value::Null);
                        let signal = crate::reconcile::run_signal_of(ds);
                        (ds.id.clone(), (technology, signal, source))
                    })
                    .collect();
                let (seq, hash) = p.log.head();
                let library = crate::methane::library();
                let evidence = match log.as_mut() {
                    None => None,
                    Some(l) => {
                        l.finish()?;
                        Some(methane_evidence(&engine, p, l)?)
                    }
                };
                let input = crate::methane_export::MethaneInput {
                    export_id: export_id.clone(),
                    base_name: base_name.clone().unwrap_or_else(|| p.name.clone()),
                    output: output.clone(),
                    at: at.clone(),
                    app_version: app_version.clone(),
                    owner: owner.clone(),
                    project: json!({ "id": p.id, "name": p.name }),
                    reconciliation: Value::Null,
                    investigations: p.investigations.clone(),
                    datasets: Vec::new(),
                    visits,
                    technologies: p.technologies.clone(),
                    library: json!({ "version": library.version, "sha256": library.sha256 }),
                    audit: p.log.entries().to_vec(),
                    audit_head: json!({ "seq": seq, "hash": hash }),
                    workdir: workdir.clone(),
                    target: target.clone(),
                    evidence,
                };
                (gathered, input, roles, (seq, hash))
            };
            let site_shared = shared.clone();
            let site_job = job_id.clone();
            let site_cancel = cancel.clone();
            let mut at_site = |_: usize, _: usize| {
                pause_point(&site_shared, &site_job, &pause, &site_cancel);
            };
            let reconciliation = crate::reconcile::run(gathered, &cancel, &mut at_site)?;
            input.datasets = reconciliation["datasets"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|d| {
                    let (technology, signal, source) = roles
                        .get(d["datasetId"].as_str().unwrap_or_default())
                        .cloned()
                        .unwrap_or((Value::Null, None, Value::Null));
                    let mut m = Map::new();
                    m.insert("id".into(), d["datasetId"].clone());
                    m.insert("name".into(), d["name"].clone());
                    m.insert("kind".into(), d["kind"].clone());
                    m.insert("technology".into(), technology);
                    // Only a dataset with a run signal has the member.
                    if let Some(signal) = signal {
                        m.insert("runSignal".into(), signal);
                    }
                    for k in ["use", "rows", "counted"] {
                        m.insert(k.into(), d[k].clone());
                    }
                    m.insert("source".into(), source);
                    Value::Object(m)
                })
                .collect();
            input.reconciliation = reconciliation;
            target_written = input.target.is_some();
            let out = crate::methane_export::build(&input, &cancel, &mut progress)?;
            if cancel.load(Ordering::Relaxed) {
                return Err(crate::export::cancelled());
            }
            let mut engine = shared
                .engine
                .lock()
                .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
            if let Some(record) = out.record {
                if engine.project.as_ref().map(|p| p.id.as_str()) != Some(project_id.as_str()) {
                    return Err(closed());
                }
                if verifier && engine.project()?.log.head() != head {
                    return Err(changed());
                }
                let mut entry = draft("export.create", json!({}));
                entry.insert(
                    "new".into(),
                    json!({ "packageName": out.result["packageName"] }),
                );
                entry.insert("payload".into(), json!({ "record": record }));
                // The project lists the record as the log holds it.
                let record = engine.append(entry, None)?["payload"]["record"].clone();
                if let Some(p) = engine.project.as_mut() {
                    p.exports.push(record);
                }
            }
            if let Some(bytes) = out.bytes {
                engine.job_bytes.insert(job_id.clone(), bytes);
            }
            Ok(out.result)
        })();
        if outcome.is_err()
            && target_written
            && let Some(t) = &target
        {
            let _ = std::fs::remove_file(t);
        }
        finish_job(
            &shared,
            &job_id,
            outcome,
            &["project", "exports", "audit"],
            "",
        );
    });
    Ok(json!({ "jobId": job, "kind": "export" }))
}

/// The rows behind a verifier package and the project's source files (MethaneEvidence): each
/// dataset with a methane role, its working view, columns and rows, and the file the reconciliation
/// logged its rows in; each original by file ID, with its path in the package.
fn methane_evidence(
    engine: &Engine,
    p: &Project,
    log: &crate::reconcile::RowLog,
) -> Result<crate::methane_export::Evidence> {
    let mut rows = Vec::new();
    for d in p.datasets.iter().filter(|d| d.methane_role.is_some()) {
        rows.push(crate::methane_rows::RowsInput {
            dataset_id: d.id.clone(),
            view: quote_ident(&d.view),
            columns: out_columns(&d.stages()?.working),
            rows: d.visible_rows(),
            log: log
                .datasets
                .iter()
                .find(|(id, _)| *id == d.id)
                .map(|(_, path)| path.clone()),
        });
    }
    let mut originals = HashMap::new();
    for o in &p.originals {
        let id = o["fileId"].as_str().unwrap_or_default();
        let source = p.original_paths.get(id).ok_or_else(|| {
            EngineError::internal(tx!(
                "An original file of the project has no known location."
            ))
        })?;
        let path = crate::project::original_path(id, o["name"].as_str().unwrap_or_default());
        originals.insert(id.to_string(), (path, source.clone()));
    }
    Ok(crate::methane_export::Evidence {
        conn: engine.conn.try_clone()?,
        threads: engine.threads,
        rows,
        originals,
    })
}

/// The rule packs the project's check runs used, in the order they were first used.
fn rule_packs_of(log: &AuditLog) -> Vec<Value> {
    let mut packs: Vec<Value> = Vec::new();
    for e in log.entries().iter().filter(|e| e["action"] == "check.run") {
        for r in e["payload"]["packs"].as_array().into_iter().flatten() {
            if !packs
                .iter()
                .any(|x| x["id"] == r["id"] && x["version"] == r["version"])
            {
                packs.push(r.clone());
            }
        }
    }
    packs
}

/// A reader's note as JSON, as the TypeScript IngestNote holds it.
pub fn note_json(n: &Note) -> Value {
    let mut v = json!({ "code": n.code, "message": n.message });
    if let Some(at) = n.src_loc {
        v["srcLoc"] = json!(at);
    }
    if !n.detail.is_null() {
        v["detail"] = n.detail.clone();
    }
    v
}

fn note_from_json(v: &Value) -> Note {
    Note {
        code: v["code"].as_str().unwrap_or_default().to_string(),
        message: v["message"].as_str().unwrap_or_default().to_string(),
        src_loc: v["srcLoc"].as_u64(),
        detail: v["detail"].clone(),
    }
}

/// Packages up to this size are handed back with the job's result; larger ones stay on disk.
const RETURN_BYTES_MAX: u64 = 256 * 1024 * 1024;

/// Where a save or an export should be written: a path, or None to hand the bytes back.
fn target_path(target: &Value) -> Result<Option<PathBuf>> {
    match target {
        Value::Null => Ok(None),
        t if t["kind"] == "return-bytes" => Ok(None),
        t if t["kind"] == "path" && t["path"].as_str().is_some_and(|p| !p.is_empty()) => {
            Ok(Some(PathBuf::from(t["path"].as_str().unwrap_or_default())))
        }
        _ => Err(EngineError::invalid(
            tx!("The save target is not valid."),
            tx!("Pass a target of kind return-bytes, or a file path."),
        )),
    }
}

/// The last entry that may have changed the dataset's issues: one of its own entries, or a change
/// of the project area or the revert of one. An issues cache holds the issues as they stood after
/// it.
fn issues_after(log: &AuditLog, dataset_id: &str) -> Option<u64> {
    log.entries()
        .iter()
        .rev()
        .find(|e| {
            e["target"]["datasetId"] == dataset_id
                || e["action"] == "project.area"
                || (e["action"] == "entry.revert" && e["target"]["datasetId"].is_null())
        })
        .and_then(|e| e["seq"].as_u64())
}

struct SavedDataset {
    notes: Vec<Value>,
    id: String,
    name: String,
    rows: u64,
    /// Rows in the working view, which the digest covers.
    visible: u64,
    /// Whether reading the working view in row order needs ORDER BY.
    ordered: bool,
    /// The output view's columns, its view and its rows, and whether reading it in row order
    /// needs ORDER BY.
    output: Vec<crate::export::OutColumn>,
    out_view: String,
    output_rows: u64,
    out_ordered: bool,
    view: String,
    columns: Vec<crate::export::OutColumn>,
    rows_file: PathBuf,
    exceptions_file: PathBuf,
    source_seq: u64,
    /// An override read the original again, so the working files are not the import's result.
    reread: bool,
}

/**
 * Saves the project as a .twp file (SAD section 11, decision D-13): the dataset digests are
 * computed, every original is checked to still be the file that was imported, the save is
 * recorded, then the file is written with the originals, the audit log, the rule packs, the unit
 * registry and each dataset's working Parquet files. Result: SaveResult.
 */
pub fn save_project(shared: &Arc<Shared>, target: &Value) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    engine.allow("save")?;
    let target = target_path(target)?;
    let p = engine.writable()?;
    let project_id = p.id.clone();
    let datasets: Vec<SavedDataset> = p
        .datasets
        .iter()
        .map(|d| SavedDataset {
            notes: d.notes.iter().map(note_json).collect(),
            id: d.id.clone(),
            name: d.name.clone(),
            rows: d.row_count,
            visible: d.visible_rows(),
            ordered: d.working_ordered(),
            view: quote_ident(&d.view),
            columns: d
                .stages()
                .map(|s| out_columns(&s.working))
                .unwrap_or_default(),
            output: d
                .stages()
                .map(|s| out_columns(&s.output))
                .unwrap_or_default(),
            out_view: quote_ident(&d.out_view()),
            output_rows: d.output_rows,
            out_ordered: d.out_ordered(),
            rows_file: d.rows_file.clone(),
            exceptions_file: d.exceptions_file.clone(),
            source_seq: d.source_seq,
            reread: d.reread,
        })
        .collect();
    let originals: Vec<(Value, crate::project::OriginalSource)> = p
        .originals
        .iter()
        .filter_map(|o| {
            let path = p.original_paths.get(o["fileId"].as_str()?)?;
            Some((o.clone(), path.clone()))
        })
        .collect();
    if originals.len() != p.originals.len() {
        return Err(EngineError::internal(tx!(
            "An original file of the project has no known location."
        )));
    }
    let conn = engine.conn.try_clone()?;
    let threads = engine.threads;
    let workdir = engine.workdir.join(&project_id);
    let (job, cancel) = engine.start_job("save");
    let pause = engine.pause_of(&job);
    drop(engine);

    let shared = shared.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let progress_shared = shared.clone();
        let progress_job = job_id.clone();
        let mut last = Instant::now();
        let progress_cancel = cancel.clone();
        // The save may pause only until it is recorded: while it writes the file it goes on.
        let pausable = Arc::new(AtomicBool::new(true));
        let still_pausable = pausable.clone();
        let mut progress = move |phase: &Text, done: u64| {
            if still_pausable.load(Ordering::Relaxed)
                && !pause_point(&progress_shared, &progress_job, &pause, &progress_cancel)
            {
                return;
            }
            if last.elapsed().as_millis() < 100 {
                return;
            }
            last = Instant::now();
            let p = job_progress(phase, done, None, "bytes");
            if let Ok(mut e) = progress_shared.engine.lock() {
                e.jobs.insert(
                    progress_job.clone(),
                    json!({ "state": "running", "progress": p }),
                );
            }
            progress_shared
                .event(json!({ "type": "job.progress", "jobId": progress_job, "progress": p }));
        };
        let cancelled = || {
            EngineError::new(
                "CANCELLED",
                tx!("The save was cancelled."),
                tx!("Save again when you are ready."),
            )
        };
        let out = target
            .clone()
            .unwrap_or_else(|| workdir.join(format!("{job_id}.twp")));
        let outcome = (|| -> Result<Value> {
            let mut digests = Vec::new();
            for d in &datasets {
                progress(&tx!("Computing the dataset digests"), 0);
                let sha = crate::export::dataset_digest(
                    &conn,
                    &d.view,
                    d.ordered,
                    &d.columns,
                    d.visible,
                    threads,
                    Halves::Even,
                )?;
                let out = crate::export::dataset_digest(
                    &conn,
                    &d.out_view,
                    d.out_ordered,
                    &d.output,
                    d.output_rows,
                    threads,
                    Halves::Even,
                )?;
                digests.push(json!({ "id": d.id, "name": d.name, "rowCount": d.rows, "workingDigest": sha, "outputDigest": out }));
                if cancel.load(Ordering::Relaxed) {
                    return Err(cancelled());
                }
            }
            // Checked before the save is recorded, so a changed original leaves no save behind.
            for (info, source) in &originals {
                progress(&tx!("Checking the original files"), 0);
                let place = match source {
                    crate::project::OriginalSource::File(path) => path.display().to_string(),
                    crate::project::OriginalSource::Entry { archive, .. } => {
                        archive.display().to_string()
                    }
                };
                let sha = crate::project::hash_source(source).map_err(|_| {
                    EngineError::not_found(
                        tx!("The original file {} can no longer be read.", place),
                        tx!("Put the original file back where it was imported from, then save again."),
                    )
                })?;
                if info["fileId"].as_str() != Some(sha.as_str()) {
                    return Err(EngineError::new(
                        "INVALID_INPUT",
                        tx!(
                            "{} has changed since it was imported, so it cannot be saved as the project's original.",
                            place
                        ),
                        tx!(
                            "Put the original file back as it was, or import the changed file as a new source."
                        ),
                    ));
                }
                if cancel.load(Ordering::Relaxed) {
                    return Err(cancelled());
                }
            }
            pausable.store(false, Ordering::Relaxed);
            let mut engine = shared
                .engine
                .lock()
                .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
            if engine.project.as_ref().map(|p| p.id.as_str()) != Some(project_id.as_str()) {
                return Err(EngineError::new(
                    "CANCELLED",
                    tx!("The project was closed before it was saved."),
                    tx!("Save the open project again."),
                ));
            }
            let file_name = crate::project::suggested_file_name(&engine.project()?.name);
            let mut entry = draft("project.save", json!({}));
            entry.insert("new".into(), json!({ "fileName": file_name }));
            entry.insert("payload".into(), json!({ "datasets": digests }));
            let saved = engine.append(entry, None)?;
            let saved_at = saved["at"].as_str().unwrap_or_default().to_string();
            let version = engine.version.clone();
            let p = engine.project.as_mut().ok_or_else(|| {
                EngineError::internal(tx!("The project disappeared during the save."))
            })?;
            p.last_saved_at = Some(saved_at.clone());
            let (seq, hash) = p.log.head();
            let packs = rule_packs_of(&p.log);
            let mut rule_packs = Vec::new();
            for r in packs {
                // An installed pack's canonical JSON, else a built-in release's file (packJson).
                let text = match p.pack_texts.get(r["sha256"].as_str().unwrap_or("")) {
                    Some(text) => text.clone(),
                    None => crate::rules::builtin_release(&r)
                        .map(|release| release.text.to_string())
                        .ok_or_else(|| {
                            EngineError::internal(tx!(
                                "The rule pack {} is neither built in nor installed.",
                                r["id"]
                            ))
                        })?,
                };
                rule_packs.push((r, text));
            }
            let mut manifest = Map::new();
            manifest.insert("appVersion".into(), json!(version));
            manifest.insert("projectId".into(), json!(p.id));
            manifest.insert("name".into(), json!(p.name));
            manifest.insert("createdAt".into(), json!(p.created_at));
            manifest.insert("savedAt".into(), json!(saved_at));
            // Whoever saved: the actor of the project.save entry the file ends with (FR-AUD-03).
            manifest.insert("savedBy".into(), saved["actor"]["name"].clone());
            manifest.insert("unitSystem".into(), json!(p.unit_system));
            manifest.insert("projectArea".into(), Value::Null);
            manifest.insert("datasets".into(), json!(digests));
            manifest.insert("auditHead".into(), json!({ "seq": seq, "hash": hash }));
            let registry: Value =
                serde_json::from_str(crate::units::REGISTRY_JSON).unwrap_or(Value::Null);
            // A dataset an override read again is rebuilt from its original on open: its working
            // files are not what its source.add entry imported, which is what a cache stands for.
            let caches = datasets
                .iter()
                .filter(|d| !d.reread)
                .flat_map(|d| {
                    [("rows", &d.rows_file), ("exceptions", &d.exceptions_file)].map(|(kind, file)| {
                        (json!({ "datasetId": d.id, "sourceSeq": d.source_seq, "kind": kind }), file.clone())
                    })
                })
                .collect();
            let mut cache_bytes: Vec<(Value, Vec<u8>)> = datasets
                .iter()
                .filter(|d| !d.reread)
                .map(|d| {
                    let record =
                        json!({ "datasetId": d.id, "sourceSeq": d.source_seq, "kind": "notes" });
                    let text = format!("{}\n", crate::canonical::canonical_json(&json!(d.notes)));
                    (record, text.into_bytes())
                })
                .collect();
            // Each checked dataset's issues, so a reopen need not run its checks again.
            for d in p
                .datasets
                .iter()
                .filter(|d| d.checked() && datasets.iter().any(|s| s.id == d.id))
            {
                let Some(after) = issues_after(&p.log, &d.id) else {
                    continue;
                };
                let record = json!({ "datasetId": d.id, "sourceSeq": d.source_seq, "afterSeq": after, "kind": "issues" });
                let body = json!({
                    "rowCount": d.row_count,
                    "issues": d.issues.iter().map(crate::issues::to_cache).collect::<Vec<_>>(),
                });
                let text = format!("{}\n", crate::canonical::canonical_json(&body));
                cache_bytes.push((record, text.into_bytes()));
            }
            let input = crate::project::SaveInput {
                cache_bytes,
                manifest,
                audit_jsonl: p.log.to_jsonl(),
                originals: originals.clone(),
                caches,
                rule_packs,
                registry: (
                    registry["version"].as_str().unwrap_or("").to_string(),
                    crate::units::REGISTRY_JSON,
                ),
            };
            drop(engine);
            crate::project::write_twp(&out, input, &mut progress)?;
            let (sha256, size) = crate::project::hash_file(&out)?;
            let mut result = json!({ "fileName": file_name, "size": size, "sha256": sha256 });
            if target.is_none() {
                if size <= RETURN_BYTES_MAX {
                    let bytes = std::fs::read(&out)?;
                    let _ = std::fs::remove_file(&out);
                    if let Ok(mut e) = shared.engine.lock() {
                        e.job_bytes.insert(job_id.clone(), bytes);
                    }
                } else {
                    result["path"] = json!(out.to_string_lossy());
                }
            }
            Ok(result)
        })();
        if outcome.is_err() {
            let _ = std::fs::remove_file(&out);
        }
        finish_job(&shared, &job_id, outcome, &["project", "audit"], "");
    });
    Ok(json!({ "jobId": job, "kind": "save" }))
}

/// A job's pause point (NFR-05, SAD decision D-33): waits while the job is asked to pause, telling
/// the interface when it stops and when it goes on. False when the job was cancelled meanwhile.
fn pause_point(shared: &Arc<Shared>, job_id: &str, pause: &Pause, cancel: &AtomicBool) -> bool {
    pause.point(
        cancel,
        || mark_paused(shared, job_id, true),
        || mark_paused(shared, job_id, false),
    )
}

/// Sets a job's outcome to paused, or back to running, keeping its last progress, and says so.
fn mark_paused(shared: &Arc<Shared>, job_id: &str, paused: bool) {
    if let Ok(mut e) = shared.engine.lock()
        && let Some(outcome) = e.jobs.get_mut(job_id)
    {
        let progress = outcome["progress"].clone();
        let state = if paused { "paused" } else { "running" };
        *outcome = json!({ "state": state, "progress": progress });
    }
    let event = if paused { "job.paused" } else { "job.resumed" };
    shared.event(json!({ "type": event, "jobId": job_id }));
}

/// Records a job's outcome and tells the client.
fn finish_job(
    shared: &Arc<Shared>,
    job_id: &str,
    outcome: Result<Value>,
    changed: &[&str],
    dataset_id: &str,
) {
    // A large job frees most of what it used; give it back before the next one starts.
    crate::memory::release();
    let Ok(mut engine) = shared.engine.lock() else {
        return;
    };
    match outcome {
        Ok(result) => {
            // Journalled before the job is done, so a client that sees it done can rely on it.
            engine.journal_now();
            engine.jobs.insert(
                job_id.to_string(),
                json!({ "state": "done", "result": result }),
            );
            drop(engine);
            shared.event(json!({ "type": "job.done", "jobId": job_id }));
            // A job that changed nothing, such as a comparison, says so by not saying anything.
            if !changed.is_empty() {
                let mut event = json!({ "type": "project.changed", "what": changed });
                if !dataset_id.is_empty() {
                    event["datasetId"] = json!(dataset_id);
                }
                shared.event(event);
            }
        }
        Err(e) if e.code == "CANCELLED" => {
            engine
                .jobs
                .insert(job_id.to_string(), json!({ "state": "cancelled" }));
            drop(engine);
            shared.event(json!({ "type": "job.cancelled", "jobId": job_id }));
        }
        Err(e) => {
            engine.jobs.insert(
                job_id.to_string(),
                json!({ "state": "failed", "error": e.to_json() }),
            );
            drop(engine);
            shared.event(json!({ "type": "job.failed", "jobId": job_id, "error": e.to_json() }));
        }
    }
}

/// The TW-IMP-004 note for an assumed encoding, restated from the spec as the TypeScript ingest
/// does, so an import replayed from a project raises it exactly as the first did.
pub fn assumed_encoding_note(spec: &Value) -> Option<Note> {
    // Only delimited text has the note at import (assumedEncodingNote).
    if !matches!(spec["options"]["format"].as_str(), Some("csv" | "tsv")) {
        return None;
    }
    let d = &spec["detections"]["encoding"];
    if d["assumed"].as_bool() != Some(true) {
        return None;
    }
    let value = match &d["value"] {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    Some(Note {
        code: "TW-IMP-004".into(),
        message: format!(
            "The text encoding {value} is assumed. {} If accented letters or symbols such as the degree sign look wrong, choose another encoding in the import settings.",
            d["evidence"].as_str().unwrap_or("")
        ),
        src_loc: None,
        detail: json!({ "encoding": d["value"], "confidence": d["confidence"], "method": d["method"] }),
    })
}

/// Where an import reads from: a path, or bytes the client sent, written to the work folder first.
fn input_path(engine: &Engine, msg: &Incoming, file: &Value) -> Result<(PathBuf, String)> {
    match file["kind"].as_str() {
        Some("path") => {
            let path = PathBuf::from(file["path"].as_str().unwrap_or_default());
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            if !path.is_file() {
                return Err(EngineError::not_found(
                    tx!("The file {} does not exist.", path.display()),
                    tx!("Choose an existing file."),
                ));
            }
            Ok((path, name))
        }
        Some("bytes") => {
            let bytes = msg.bytes(&file["bytes"]).ok_or_else(|| {
                EngineError::invalid(
                    tx!("The file bytes are missing."),
                    tx!("Pass the file contents as bytes."),
                )
            })?;
            let name = file["name"].as_str().unwrap_or("upload").to_string();
            let dir = engine.workdir.join("uploads");
            std::fs::create_dir_all(&dir)?;
            let path = dir.join(sha256_hex(bytes));
            std::fs::write(&path, bytes)?;
            Ok((path, name))
        }
        _ => Err(EngineError::unsupported("files passed as browser Blobs")),
    }
}

/// Column overrides as single changes, each column's in the order an import applies them
/// (overrideList); a property left out is not changed, one set to null is.
fn override_list(overrides: &Value) -> Vec<(Option<String>, String, Value)> {
    overrides
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|o| {
            crate::overrides::COLUMN_PROPERTIES
                .iter()
                .filter_map(move |p| {
                    o.get(*p).map(|v| {
                        (
                            o["columnId"].as_str().map(String::from),
                            p.to_string(),
                            v.clone(),
                        )
                    })
                })
        })
        .collect()
}

/// Starts an import job: the plan is the preview the user reviewed (SAD decision D-12), executed here.
pub fn import_file(shared: &Arc<Shared>, msg: &Incoming, file: &Value, o: &Value) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    engine.allow("import")?;
    let project_id = engine.writable()?.id.clone();
    // As in the TypeScript engine, the import plans the file again rather than trusting a preview
    // sent with it: detection is deterministic, so the plan is the one the user reviewed.
    let (path, name) = input_path(&engine, msg, file)?;
    let src = crate::sniff::Source {
        path: &path,
        name: &name,
        size: std::fs::metadata(&path)?.len(),
    };
    // Column overrides are checked before anything is read (overrideList, checkOverrideValue).
    if !o["columnOverrides"].is_null() && !o["columnOverrides"].is_array() {
        return Err(EngineError::invalid(
            tx!("Column overrides must be a list."),
            tx!("Pass a list of column overrides."),
        ));
    }
    let overrides = override_list(&o["columnOverrides"]);
    for (_, property, value) in &overrides {
        crate::overrides::check_override_value(property, value)?;
    }
    let budget = engine.memory_limit;
    let planned = crate::sniff::preview(
        &src,
        &crate::sniff::sniff_source(&engine.conn, &src, &Value::Null)?,
        &[],
        budget,
        UnitNames::Current,
    )?;
    let chosen = if o["options"].is_null() {
        planned.clone()
    } else {
        crate::sniff::preview(
            &src,
            &crate::sniff::sniff_source(&engine.conn, &src, &o["options"])?,
            &[],
            budget,
            UnitNames::Current,
        )?
    };
    let chosen_plans = chosen["columns"].as_array().cloned().unwrap_or_default();
    // The import reads the file as detected; the template's changes, the settings the user chose
    // and their column overrides follow as detection.override entries, as in the TypeScript engine.
    let mut decisions: Vec<(Option<String>, String, Value, String)> = Vec::new();
    if let Some(t) = engine.template_for(&chosen_plans, o.get("template"))? {
        let reason = format!(
            "Mapping template \"{}\" ({}).",
            t["name"].as_str().unwrap_or(""),
            t["id"].as_str().unwrap_or("")
        );
        for (column, property, value) in override_list(&t["overrides"]) {
            decisions.push((column, property, value, reason.clone()));
        }
    }
    // Reading settings the user chose that differ from the detected ones (optionChanges).
    let (detected_options, chosen_options) =
        (&planned["sniff"]["options"], &chosen["sniff"]["options"]);
    let (group, properties): (&str, &[&str]) = match chosen_options["format"].as_str() {
        Some("csv" | "tsv") => ("csv", &crate::overrides::CSV_SETTINGS),
        Some("xlsx") => ("xlsx", &["sheet", "tableIndex", "sheets", "totals"]),
        _ => ("", &[]),
    };
    // A workbook read without its totals rows names them 'leave-out'; read with them, 'keep' (D-48).
    let value = |o: &Value, p: &str| match &o[group][p] {
        Value::Null if group == "xlsx" && p == "totals" => json!("keep"),
        v => v.clone(),
    };
    let mut changes: Vec<(Option<String>, String, Value)> = properties
        .iter()
        .filter(|p| value(detected_options, p) != value(chosen_options, p))
        .map(|p| (None, p.to_string(), value(chosen_options, p)))
        .collect();
    changes.extend(overrides.iter().cloned());
    if !changes.is_empty() {
        let reason = reason_of(&o["overrideReason"])?;
        for (column, _, _) in &overrides {
            if !chosen_plans
                .iter()
                .any(|c| c["id"].as_str() == column.as_deref())
            {
                return Err(EngineError::not_found(
                    tx!(
                        "The file has no column {}.",
                        column.as_deref().unwrap_or("undefined")
                    ),
                    tx!("Choose a column shown in the preview."),
                ));
            }
        }
        for (column, property, value) in changes {
            decisions.push((column, property, value, reason.clone()));
        }
    }
    let preview = &planned;
    let mut spec = json!({
        "fileName": name,
        "options": preview["sniff"]["options"],
        "columns": preview["columns"],
        "detections": preview["sniff"]["detections"],
        "crs": preview["crs"],
        "datasetName": o["name"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(|| dataset_name_for(&name)),
    });
    let plan: ImportPlan = import_plan(&spec)?;
    // The preview lists its assumptions under the dataset id 'preview'; the commit renames them.
    let assumptions: Vec<Value> = preview["assumptions"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let (job, cancel) = engine.start_job("import");
    let conn = engine.conn.try_clone()?;
    let workdir = engine.workdir.join(&project_id);
    let threads = engine.threads;
    let total = std::fs::metadata(&path)?.len();
    let phase = tx!("Importing {}", name);
    let pause = engine.pause_of(&job);
    drop(engine);

    let shared = shared.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let mut last = Instant::now();
        let progress_shared = shared.clone();
        let progress_job = job_id.clone();
        let progress_cancel = cancel.clone();
        let mut progress = move |bytes: u64| {
            if !pause_point(&progress_shared, &progress_job, &pause, &progress_cancel) {
                return;
            }
            if last.elapsed().as_millis() < 100 {
                return;
            }
            last = Instant::now();
            let p = job_progress(&phase, bytes.min(total), Some(total), "bytes");
            if let Ok(mut e) = progress_shared.engine.lock() {
                e.jobs.insert(
                    progress_job.clone(),
                    json!({ "state": "running", "progress": p }),
                );
            }
            progress_shared
                .event(json!({ "type": "job.progress", "jobId": progress_job, "progress": p }));
        };
        let outcome = (|| -> Result<Value> {
            let imported = import_source(
                &conn,
                &path,
                &plan,
                &job_id,
                &workdir,
                threads,
                &cancel,
                &mut progress,
            )?;
            spec["fileId"] = json!(imported.sha256);
            spec["size"] = json!(imported.size);
            if cancel.load(Ordering::Relaxed) {
                return Err(EngineError::new(
                    "CANCELLED",
                    tx!("The import was cancelled."),
                    tx!("Run it again when you are ready."),
                ));
            }
            let summary = commit_import(
                &shared,
                &project_id,
                spec.clone(),
                &plan,
                imported,
                &workdir,
                &job_id,
                assumptions,
                &path,
            )?;
            if decisions.is_empty() {
                return Ok(summary);
            }
            let mut engine = shared
                .engine
                .lock()
                .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
            for (column, property, value, reason) in decisions {
                let mut d = json!({
                    "kind": "override_detection",
                    "datasetId": summary["id"],
                    "property": property,
                    "value": value,
                    "reason": reason,
                });
                if let Some(c) = column {
                    d["columnId"] = json!(c);
                }
                engine.commit_decision(&d)?;
            }
            Ok(Engine::dataset_summary(
                engine.dataset(&summary["id"])?,
                &[],
            ))
        })();
        let mut engine = match shared.engine.lock() {
            Ok(e) => e,
            Err(_) => return,
        };
        match outcome {
            Ok(result) => {
                engine.journal_now();
                engine.jobs.insert(
                    job_id.clone(),
                    json!({ "state": "done", "result": result.clone() }),
                );
                drop(engine);
                shared.event(json!({ "type": "job.done", "jobId": job_id }));
                shared.event(json!({ "type": "project.changed", "what": ["project", "datasets", "schema", "audit"], "datasetId": result["id"] }));
            }
            Err(e) if e.code == "CANCELLED" => {
                engine
                    .jobs
                    .insert(job_id.clone(), json!({ "state": "cancelled" }));
                drop(engine);
                shared.event(json!({ "type": "job.cancelled", "jobId": job_id }));
            }
            Err(e) => {
                engine.jobs.insert(
                    job_id.clone(),
                    json!({ "state": "failed", "error": e.to_json() }),
                );
                drop(engine);
                shared
                    .event(json!({ "type": "job.failed", "jobId": job_id, "error": e.to_json() }));
            }
        }
    });
    Ok(json!({ "jobId": job, "kind": "import" }))
}

/// The first bytes of a file, as many as it has up to eight.
fn file_head(path: &Path) -> Vec<u8> {
    use std::io::Read;
    let mut head = Vec::with_capacity(8);
    if let Ok(f) = std::fs::File::open(path) {
        let _ = f.take(8).read_to_end(&mut head);
    }
    head
}

#[allow(clippy::too_many_arguments)]
fn commit_import(
    shared: &Arc<Shared>,
    project_id: &str,
    spec: Value,
    plan: &ImportPlan,
    imported: crate::import::Imported,
    workdir: &Path,
    job_id: &str,
    assumptions: Vec<Value>,
    original: &Path,
) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    if engine.project.as_ref().map(|p| p.id.as_str()) != Some(project_id) {
        return Err(EngineError::new(
            "CANCELLED",
            tx!("The project was closed before the import finished."),
            tx!("Import the file again into the open project."),
        ));
    }
    let dataset_id = format!("d{}", engine.project.as_ref().map_or(1, |p| p.next_dataset));
    let view = format!("{project_id}_{dataset_id}");
    let parquet = workdir.join(format!("{job_id}.parquet"));
    let exc = workdir.join(format!("{job_id}{EXCEPTIONS_SUFFIX}.parquet"));
    engine.conn.execute_batch(&format!(
        "DROP VIEW IF EXISTS {jobview}; DROP VIEW IF EXISTS {jobexc};",
        jobview = quote_ident(&imported.view),
        jobexc = quote_ident(&format!("{}{EXCEPTIONS_SUFFIX}", imported.view)),
    ))?;
    let file_id = spec["fileId"].clone();
    let media_type = match spec["options"]["format"].as_str() {
        Some("tsv") => "text/tab-separated-values",
        Some("parquet") => "application/vnd.apache.parquet",
        Some("json") => "application/json",
        Some("geojson") => "application/geo+json",
        Some("flatgeobuf") => "application/flatgeobuf",
        Some("kml") if file_head(original).starts_with(b"PK") => "application/vnd.google-earth.kmz",
        Some("kml") => "application/vnd.google-earth.kml+xml",
        Some("shapefile") => "application/zip",
        Some("geopackage") => "application/geopackage+sqlite3",
        Some("geotiff") => "image/tiff; application=geotiff",
        // A workbook in an OLE compound file is a legacy .xls (mediaTypeOf).
        Some("xlsx") if crate::xlsx::is_legacy(&file_head(original)) => "application/vnd.ms-excel",
        Some("xlsx") => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => "text/csv",
    };
    let mut add = draft(
        "source.add",
        json!({ "datasetId": dataset_id, "fileId": file_id }),
    );
    add.insert(
        "new".into(),
        json!({ "name": spec["datasetName"], "fileName": spec["fileName"] }),
    );
    add.insert(
        "payload".into(),
        json!({ "spec": spec, "mediaType": media_type }),
    );
    let entry = engine.append(add, None)?;
    let added_seq = entry["seq"].clone();
    let source_seq = entry["seq"].as_u64().unwrap_or(0);
    let assumptions: Vec<Value> = assumptions
        .into_iter()
        .map(|mut a| {
            a["datasetId"] = json!(dataset_id);
            a
        })
        .collect();
    if !assumptions.is_empty() {
        let mut assume = draft("detection.assume", json!({ "datasetId": dataset_id }));
        assume.insert("payload".into(), json!({ "assumptions": assumptions }));
        engine.append(
            assume,
            Some(json!({ "kind": "system", "component": "detector" })),
        )?;
    }
    let columns: Vec<(String, Kind)> = plan
        .columns
        .iter()
        .map(|c| (c.id.clone(), c.kind))
        .collect();
    let mut notes = imported.notes;
    if let Some(note) = assumed_encoding_note(&spec)
        && !notes.iter().any(|n| n.code == "TW-IMP-004")
    {
        notes.insert(0, note);
    }
    let mut dataset = Dataset {
        id: dataset_id,
        name: spec["datasetName"].as_str().unwrap_or_default().to_string(),
        spec: spec.clone(),
        view,
        row_count: imported.row_count,
        assumptions,
        columns,
        notes,
        issues: Vec::new(),
        check_packs: Vec::new(),
        rows_file: parquet,
        exceptions_file: exc,
        source_seq,
        excluded: RowSet::new(imported.row_count),
        exclusions: Vec::new(),
        edits: BTreeMap::new(),
        steps: Vec::new(),
        output_rows: imported.row_count,
        recipe: Value::Null,
        reread: false,
        joins: Default::default(),
        contract: None,
        place: None,
        methane_role: None,
    };
    install_views(&engine.conn, &mut dataset)?;
    let summary = Engine::dataset_summary(&dataset, &[]);
    let p = engine
        .project
        .as_mut()
        .ok_or_else(|| EngineError::internal(tx!("The project disappeared during the import.")))?;
    if let Some(id) = file_id.as_str() {
        p.original_paths
            .entry(id.to_string())
            .or_insert_with(|| crate::project::OriginalSource::File(original.to_path_buf()));
    }
    if !p.originals.iter().any(|o| o["fileId"] == file_id) {
        p.originals.push(json!({ "fileId": file_id, "name": spec["fileName"], "size": spec["size"], "mediaType": media_type, "addedSeq": added_seq }));
    }
    p.next_dataset += 1;
    p.datasets.push(dataset);
    Ok(summary)
}

/// What a cache of the project file gives back for one dataset.
struct Restored {
    rows_file: PathBuf,
    exceptions_file: PathBuf,
    notes: Vec<Note>,
    row_count: u64,
}

/// Copies an entry of the project file to `dest`, streaming it.
fn extract(archive: &Path, e: &crate::zip::Entry, dest: &Path) -> Result<()> {
    let mut out = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(dest)?);
    crate::zip::read_entry(archive, e, &mut |b| {
        out.write_all(b)?;
        Ok(())
    })?;
    out.flush()?;
    Ok(())
}

/// The dataset's caches when all three are in the file, verified and tied to this source.add.
fn restore_cache(
    conn: &Connection,
    archive: &Path,
    read: &crate::project::TwpRead,
    manifest: &Value,
    dataset_id: &str,
    seq: u64,
    dir: &Path,
) -> Result<Option<Restored>> {
    let entry = |kind: &str| -> Option<crate::zip::Entry> {
        let path = manifest["caches"].as_array()?.iter().find(|c| {
            c["datasetId"] == dataset_id
                && c["sourceSeq"].as_u64() == Some(seq)
                && c["kind"] == kind
        })?["path"]
            .as_str()?
            .to_string();
        if !read.verified.contains(&path) {
            return None;
        }
        read.entries.iter().find(|e| e.name == path).cloned()
    };
    let (Some(rows), Some(exc), Some(notes)) = (entry("rows"), entry("exceptions"), entry("notes"))
    else {
        return Ok(None);
    };
    let rows_file = dir.join(format!("{dataset_id}.parquet"));
    let exceptions_file = dir.join(format!("{dataset_id}{EXCEPTIONS_SUFFIX}.parquet"));
    extract(archive, &rows, &rows_file)?;
    extract(archive, &exc, &exceptions_file)?;
    let notes: Value = serde_json::from_slice(&crate::project::entry_bytes(archive, &notes)?)
        .map_err(|_| {
            EngineError::internal(tx!(
                "The notes of a dataset in the project file are not JSON."
            ))
        })?;
    let row_count: i64 = conn.query_row(
        &format!(
            "SELECT count(*) FROM read_parquet({})",
            quote_text(&rows_file.to_string_lossy())
        ),
        [],
        |r| r.get(0),
    )?;
    Ok(Some(Restored {
        rows_file,
        exceptions_file,
        notes: notes
            .as_array()
            .into_iter()
            .flatten()
            .map(note_from_json)
            .collect(),
        row_count: row_count.max(0) as u64,
    }))
}

/// What a replay did: where it stopped, and how many datasets and check results came from caches.
#[derive(Default)]
struct Replayed {
    stopped: Option<String>,
    from_cache: usize,
    checks_restored: usize,
    checks_ran: usize,
}

struct Reopen<'a> {
    conn: &'a Connection,
    archive: &'a Path,
    workdir: &'a Path,
    threads: usize,
    cancel: &'a AtomicBool,
    /// The seq of every entry in the log.
    seqs: HashSet<u64>,
    /// When rebuilding from a recovery journal: where each original is, by file ID. The project
    /// file's originals and caches are used otherwise.
    journal: Option<HashMap<String, crate::project::OriginalSource>>,
    /// Per dataset with a usable issues cache: the entry after which its issues are as the cache
    /// holds them, and the issues until they are installed there.
    issue_caches: HashMap<String, (u64, Option<Vec<IssueState>>)>,
}

/// How a check.run entry was replayed.
enum CheckReplay {
    /// The checks ran again.
    Ran,
    /// A saved issues cache stands in for it.
    Superseded,
}

impl Reopen<'_> {
    /// Replays the log onto the project (applyEntry for each entry), restoring datasets and issues
    /// from caches where the project file has usable ones. Stops at the first entry it cannot
    /// replay.
    fn replay(
        &mut self,
        p: &mut Project,
        log: &AuditLog,
        read: &crate::project::TwpRead,
        manifest: &Value,
        progress: &mut dyn FnMut(&Text, u64),
    ) -> Result<Replayed> {
        let mut out = Replayed::default();
        for e in log.entries() {
            if self.cancel.load(Ordering::Relaxed) {
                return Err(EngineError::new(
                    "CANCELLED",
                    tx!("Opening the project was cancelled."),
                    tx!("Open it again when you are ready."),
                ));
            }
            let at = e["seq"].clone();
            let step = match e["action"].as_str().unwrap_or("") {
                "project.create" => {
                    p.name = e["new"]["name"].as_str().unwrap_or(&p.name).to_string();
                    p.unit_system = e["new"]["unitSystem"].as_str().unwrap_or("SI").to_string();
                    p.created_at = e["at"].as_str().unwrap_or_default().to_string();
                    p.profile = e["payload"]["profile"].clone();
                    // A project made before decision D-47 records no releases: it ran the first ones.
                    match e["payload"].get("rulePacks") {
                        None => {
                            p.packs.set_builtin(crate::rules::first_releases());
                            Ok(())
                        }
                        Some(refs) => releases_named(refs, e["seq"].as_u64().unwrap_or(0))
                            .map(|releases| p.packs.set_builtin(releases)),
                    }
                }
                "source.add" => {
                    progress(&tx!("Restoring the datasets"), 0);
                    self.source_add(p, read, manifest, e, progress)
                        .map(|cached| {
                            if cached {
                                out.from_cache += 1;
                            }
                            if let Some(d) = p.datasets.last() {
                                progress(&tx!("Restoring the saved check results"), 0);
                                if let Some((after, issues)) = self.load_issues(read, manifest, d) {
                                    self.issue_caches
                                        .insert(d.id.clone(), (after, Some(issues)));
                                }
                            }
                        })
                }
                "detection.assume" => {
                    let id = e["target"]["datasetId"].as_str().unwrap_or("");
                    if let Some(d) = p.datasets.iter_mut().find(|d| d.id == id) {
                        d.assumptions = e["payload"]["assumptions"]
                            .as_array()
                            .cloned()
                            .unwrap_or_default();
                    }
                    Ok(())
                }
                "check.run" => self.check_run(p, e, progress).map(|how| match how {
                    CheckReplay::Ran => out.checks_ran += 1,
                    CheckReplay::Superseded => {}
                }),
                "cell.edit"
                | "issue.accept"
                | "rows.exclude"
                | "issue.comment"
                | "project.area"
                | "project.conventions"
                | "contract.set"
                | "dataset.contract"
                | "dataset.place"
                | "dataset.methane"
                | "project.technology"
                | "project.reconciliation"
                | "project.investigation"
                | "project.attribution"
                | "rulepack.install"
                | "rulepack.update"
                | "issue.assign"
                | "dataset.signoff"
                | "entry.revert"
                | "step.apply"
                | "step.remove"
                | "recipe.apply"
                | "detection.override" => {
                    let reverted = log
                        .entries()
                        .iter()
                        .find(|x| e["action"] == "entry.revert" && x["seq"] == e["target"]["seq"]);
                    let env = ReadEnv {
                        workdir: self.workdir,
                        threads: self.threads,
                    };
                    apply_decision(
                        self.conn,
                        p,
                        e,
                        reverted,
                        &|id, seq| self.cached(id, seq),
                        &env,
                        None,
                    )
                }
                "export.create" => {
                    p.exports.push(e["payload"]["record"].clone());
                    Ok(())
                }
                "project.save" => {
                    p.last_saved_at = e["at"].as_str().map(String::from);
                    Ok(())
                }
                other => Err(EngineError::unsupported(format!(
                    "replaying {other} entries"
                ))),
            };
            if let Err(err) = step {
                out.stopped = Some(format!("entry {at}: {}", err.message));
                break;
            }
            // Issues caches that hold the issues as this entry left them.
            let seq = e["seq"].as_u64().unwrap_or(0);
            for (id, (after, issues)) in self.issue_caches.iter_mut() {
                if *after != seq {
                    continue;
                }
                if let (Some(issues), Some(d)) =
                    (issues.take(), p.datasets.iter_mut().find(|d| d.id == *id))
                {
                    d.issues = issues;
                    out.checks_restored += 1;
                }
            }
        }
        Ok(out)
    }

    /// Rebuilds a dataset from its source.add entry: from its caches, or by importing its original
    /// again under the recorded plan. Returns the dataset and whether a cache was used.
    fn source_add(
        &self,
        p: &mut Project,
        read: &crate::project::TwpRead,
        manifest: &Value,
        e: &Value,
        progress: &mut dyn FnMut(&Text, u64),
    ) -> Result<bool> {
        let dataset_id = e["target"]["datasetId"].as_str().unwrap_or("").to_string();
        let seq = e["seq"].as_u64().unwrap_or(0);
        let spec = e["payload"]["spec"].clone();
        let plan = import_plan(&spec)?;
        let file_id = spec["fileId"].as_str().unwrap_or("").to_string();
        let dir = self.workdir.join(&p.id);
        std::fs::create_dir_all(&dir)?;
        let file_name = spec["fileName"].as_str().unwrap_or_default();
        let missing = || {
            EngineError::new(
                "PROJECT_INVALID",
                tx!("The original file {} is missing.", file_name),
                tx!("Open the project from a complete .twp file."),
            )
        };
        let (source, cached) = match &self.journal {
            Some(originals) => (originals.get(&file_id).cloned().ok_or_else(missing)?, None),
            None => {
                // The TypeScript replay reads every original, so one that is missing or cannot be
                // read stops it here, and so does one whose bytes are not the file imported.
                match read.originals.get(&file_id) {
                    None | Some(None) => return Err(missing()),
                    Some(Some(sha)) if *sha != file_id => {
                        return Err(EngineError::invalid(
                            tx!(
                                "The file {} is not the file this import was planned for (its SHA-256 differs).",
                                file_name
                            ),
                            tx!("Import the file again so the plan matches its contents."),
                        ));
                    }
                    Some(Some(_)) => {}
                }
                let original = manifest["originals"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|o| o["fileId"] == file_id.as_str())
                    .and_then(|o| {
                        read.entries
                            .iter()
                            .find(|x| Some(x.name.as_str()) == o["path"].as_str())
                    })
                    .cloned()
                    .ok_or_else(missing)?;
                let cached = restore_cache(
                    self.conn,
                    self.archive,
                    read,
                    manifest,
                    &dataset_id,
                    seq,
                    &dir,
                )?;
                let source = if original.method == 0 {
                    crate::project::OriginalSource::Entry {
                        archive: self.archive.to_path_buf(),
                        offset: original.data_offset,
                        size: original.size,
                    }
                } else {
                    let uploads = self.workdir.join("uploads");
                    std::fs::create_dir_all(&uploads)?;
                    let path = uploads.join(&file_id);
                    extract(self.archive, &original, &path)?;
                    crate::project::OriginalSource::File(path)
                };
                (source, cached)
            }
        };
        let used_cache = cached.is_some();
        let restored = match cached {
            Some(r) => r,
            None => {
                // Imported again from the original under the plan the log recorded.
                let path = match &source {
                    crate::project::OriginalSource::File(path) => path.clone(),
                    crate::project::OriginalSource::Entry {
                        archive,
                        offset,
                        size,
                    } => {
                        // A stored original is its bytes at an offset of the archive.
                        let uploads = self.workdir.join("uploads");
                        std::fs::create_dir_all(&uploads)?;
                        let path = uploads.join(&file_id);
                        let mut input = std::fs::File::open(archive)?;
                        std::io::Seek::seek(&mut input, std::io::SeekFrom::Start(*offset))?;
                        let mut out = std::fs::File::create(&path)?;
                        std::io::copy(&mut std::io::Read::take(input, *size), &mut out)?;
                        path
                    }
                };
                let job = format!("open_{dataset_id}");
                let again = tx!("Importing the original files again");
                let imported = import_source(
                    self.conn,
                    &path,
                    &plan,
                    &job,
                    &dir,
                    self.threads,
                    self.cancel,
                    &mut |n| progress(&again, n),
                )?;
                self.conn.execute_batch(&format!(
                    "DROP VIEW IF EXISTS {}; DROP VIEW IF EXISTS {};",
                    quote_ident(&imported.view),
                    quote_ident(&format!("{}{EXCEPTIONS_SUFFIX}", imported.view)),
                ))?;
                let mut notes = imported.notes;
                if let Some(note) = assumed_encoding_note(&spec)
                    && !notes.iter().any(|n| n.code == "TW-IMP-004")
                {
                    notes.insert(0, note);
                }
                Restored {
                    rows_file: dir.join(format!("{job}.parquet")),
                    exceptions_file: dir.join(format!("{job}{EXCEPTIONS_SUFFIX}.parquet")),
                    notes,
                    row_count: imported.row_count,
                }
            }
        };
        let view = format!("{}_{dataset_id}", p.id);
        let media_type = e["payload"]["mediaType"].clone();
        if !p.originals.iter().any(|o| o["fileId"] == file_id.as_str()) {
            p.originals.push(json!({ "fileId": file_id, "name": spec["fileName"], "size": spec["size"], "mediaType": media_type, "addedSeq": seq }));
        }
        p.original_paths.entry(file_id).or_insert(source);
        let n: u64 = dataset_id.trim_start_matches('d').parse().unwrap_or(0);
        p.next_dataset = p.next_dataset.max(n + 1);
        p.datasets.push(Dataset {
            id: dataset_id,
            name: spec["datasetName"].as_str().unwrap_or_default().to_string(),
            columns: plan
                .columns
                .iter()
                .map(|c| (c.id.clone(), c.kind))
                .collect(),
            spec,
            view,
            row_count: restored.row_count,
            assumptions: Vec::new(),
            notes: restored.notes,
            issues: Vec::new(),
            check_packs: Vec::new(),
            rows_file: restored.rows_file,
            exceptions_file: restored.exceptions_file,
            source_seq: seq,
            excluded: RowSet::new(restored.row_count),
            exclusions: Vec::new(),
            edits: BTreeMap::new(),
            steps: Vec::new(),
            output_rows: restored.row_count,
            recipe: Value::Null,
            reread: false,
            joins: Default::default(),
            contract: None,
            place: None,
            methane_role: None,
        });
        if let Some(d) = p.datasets.last_mut() {
            install_views(self.conn, d)?;
        }
        Ok(used_cache)
    }

    /// The dataset's issues cache, when it is present, verified, tied to this import of the
    /// dataset and to one of its recorded check runs, and reads back whole.
    fn load_issues(
        &self,
        read: &crate::project::TwpRead,
        manifest: &Value,
        d: &Dataset,
    ) -> Option<(u64, Vec<IssueState>)> {
        let cache = manifest["caches"].as_array()?.iter().find(|c| {
            c["datasetId"] == d.id.as_str()
                && c["kind"] == "issues"
                && c["sourceSeq"].as_u64() == Some(d.source_seq)
        })?;
        let after = cache["afterSeq"].as_u64()?;
        let path = cache["path"].as_str()?;
        if !self.seqs.contains(&after) || after < d.source_seq || !read.verified.contains(path) {
            return None;
        }
        let entry = read.entries.iter().find(|x| x.name == path)?;
        let bytes = crate::project::entry_bytes(self.archive, entry).ok()?;
        let body: Value = serde_json::from_slice(&bytes).ok()?;
        if body["rowCount"].as_u64() != Some(d.row_count) {
            return None;
        }
        let issues = body["issues"]
            .as_array()?
            .iter()
            .map(|v| crate::issues::from_cache(v, d.row_count))
            .collect::<Option<Vec<_>>>()?;
        if issues.iter().any(|i| i.draft.dataset_id != d.id) {
            return None;
        }
        Some((after, issues))
    }

    /// Whether the dataset's issues cache stands in for entry `seq`'s effect on its issues.
    fn cached(&self, dataset_id: &str, seq: u64) -> bool {
        self.issue_caches
            .get(dataset_id)
            .is_some_and(|(after, _)| seq <= *after)
    }

    /// Replays a check.run entry with the rule packs it names: the checks run again, unless the
    /// dataset's issues cache stands in for it.
    fn check_run(
        &self,
        p: &mut Project,
        e: &Value,
        progress: &mut dyn FnMut(&Text, u64),
    ) -> Result<CheckReplay> {
        let with = run_with(p);
        let seq = e["seq"].as_u64().unwrap_or(0);
        let id = e["target"]["datasetId"].as_str().unwrap_or("");
        let d = p.datasets.iter_mut().find(|d| d.id == id).ok_or_else(|| {
            EngineError::internal(tx!("The log checks dataset {} before importing it.", id))
        })?;
        if e["payload"]["packs"].as_array() != Some(&with.packs_for(d).references()) {
            return Err(EngineError::unsupported(
                "check runs with rule packs other than the built-in and installed ones",
            ));
        }
        d.check_packs = recorded_packs(e);
        if self.cached(id, seq) {
            return Ok(CheckReplay::Superseded);
        }
        progress(&tx!("Running the recorded checks"), 0);
        let drafts = check_drafts(self.conn, d, &with, self.cancel)?;
        let rows = d.row_count;
        merge_check_run(&mut d.issues, drafts, seq, rows);
        Ok(CheckReplay::Ran)
    }
}

/// Whether a saved digest is the one `of` gives, with its numbers as they are written now or as
/// builds before protocol 0.50 wrote them (isDigestOf).
fn is_digest(saved: &Value, of: impl Fn(Halves) -> Result<String>) -> Result<bool> {
    for halves in [Halves::Even, Halves::Up] {
        if saved.as_str() == Some(of(halves)?.as_str()) {
            return Ok(true);
        }
    }
    Ok(false)
}

/**
 * Opens a .twp project file (SAD section 11, decision D-13): every integrity check the TypeScript
 * reader makes, then a replay of the audit log, with each dataset restored from its caches when
 * they are present and verified, and imported again from its original otherwise. The datasets'
 * digests are then compared with the manifest's. Any failure opens the project read-only.
 * Result: ProjectOpenReport.
 */
pub fn open_project(shared: &Arc<Shared>, msg: &Incoming, file: &Value) -> Result<Value> {
    let mut engine = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    let (archive, name) = input_path(&engine, msg, file)?;
    let conn = engine.conn.try_clone()?;
    let workdir = engine.workdir.clone();
    let threads = engine.threads;
    let (job, cancel) = engine.start_job("open");
    let pause = engine.pause_of(&job);
    drop(engine);

    let shared = shared.clone();
    let job_id = job.clone();
    std::thread::spawn(move || {
        let progress_shared = shared.clone();
        let progress_job = job_id.clone();
        let mut last = Instant::now();
        let progress_cancel = cancel.clone();
        let mut progress = move |phase: &Text, done: u64| {
            if !pause_point(&progress_shared, &progress_job, &pause, &progress_cancel) {
                return;
            }
            if last.elapsed().as_millis() < 100 {
                return;
            }
            last = Instant::now();
            let p = job_progress(phase, done, None, "bytes");
            if let Ok(mut e) = progress_shared.engine.lock() {
                e.jobs.insert(
                    progress_job.clone(),
                    json!({ "state": "running", "progress": p }),
                );
            }
            progress_shared
                .event(json!({ "type": "job.progress", "jobId": progress_job, "progress": p }));
        };
        let outcome = (|| -> Result<Value> {
            let read = crate::project::read_twp(&archive, &mut progress);
            let mut checks = read.checks.clone();
            let manifest = read.manifest.clone().unwrap_or(Value::Null);
            let project_id = manifest["projectId"]
                .as_str()
                .unwrap_or("p_0000000000000000")
                .to_string();
            let text = read.audit_jsonl.clone();
            let (log, bad_line) = AuditLog::from_jsonl(&project_id, text.as_deref().unwrap_or(""));
            let chain = log.verify();
            let (seq, hash) = log.head();
            let fail = |id: &str, detail: String, rule: &str| {
                crate::project::integrity(id, false, detail, Some(rule), None)
            };
            // Why the log cannot be replayed at all, as the TypeScript engine words it.
            let unreadable = if read.manifest.is_none() {
                Some("the manifest could not be read")
            } else if text.is_none() {
                Some("audit.jsonl is missing or unreadable")
            } else {
                None
            };
            checks.push(if let Some(why) = unreadable {
                fail("audit-chain", format!("The audit chain cannot be verified because {why}."), "TW-PRJ-002")
            } else if let Some((line, why)) = &bad_line {
                fail("audit-chain", format!("audit.jsonl line {line} cannot be read: {why}."), "TW-PRJ-002")
            } else if chain["ok"] != true {
                fail("audit-chain", format!("The audit chain is broken at entry {}: {}.", chain["brokenAt"], chain["reason"].as_str().unwrap_or("an entry does not verify")), "TW-PRJ-002")
            } else if manifest["auditHead"]["seq"].as_u64() != Some(seq) || manifest["auditHead"]["hash"].as_str() != Some(hash.as_str()) {
                fail("audit-chain", format!("The audit log ends at entry {seq}, but the manifest says it ends at entry {} with another hash.", manifest["auditHead"]["seq"]), "TW-PRJ-002")
            } else {
                crate::project::integrity("audit-chain", true, format!("All {} audit entries verify, each linked to the one before.", log.entries().len()), None, None)
            });

            let mut p = Project {
                id: project_id.clone(),
                name: manifest["name"]
                    .as_str()
                    .map_or_else(|| name.trim_end_matches(".twp").to_string(), String::from),
                created_at: manifest["createdAt"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
                profile: Value::Null,
                unit_system: manifest["unitSystem"].as_str().unwrap_or("SI").to_string(),
                log: AuditLog::new(&project_id),
                datasets: Vec::new(),
                originals: Vec::new(),
                next_dataset: 1,
                exports: Vec::new(),
                original_paths: HashMap::new(),
                last_saved_at: None,
                read_only: false,
                project_area: Value::Null,
                conventions: crate::conventions::none(),
                contracts: Vec::new(),
                technologies: crate::methane::defaults(),
                reconciliation: Value::Null,
                investigations: Vec::new(),
                attribution: Value::Null,
                packs: PackSet::default(),
                pack_texts: HashMap::new(),
                reverted: HashSet::new(),
                next_step: 1,
                system_issues: Vec::new(),
            };
            let mut reopen = Reopen {
                conn: &conn,
                archive: &archive,
                workdir: &workdir,
                threads,
                cancel: &cancel,
                seqs: log
                    .entries()
                    .iter()
                    .filter_map(|e| e["seq"].as_u64())
                    .collect(),
                issue_caches: HashMap::new(),
                journal: None,
            };
            let replayed = if unreadable.is_some() {
                Replayed::default()
            } else {
                reopen.replay(&mut p, &log, &read, &manifest, &mut progress)?
            };
            let (stopped, from_cache, checks_restored, checks_ran) = (
                replayed.stopped,
                replayed.from_cache,
                replayed.checks_restored,
                replayed.checks_ran,
            );
            if let Some(why) = unreadable {
                checks.push(fail(
                    "replay-digest",
                    format!("The datasets cannot be rebuilt because {why}."),
                    "TW-PRJ-003",
                ));
            } else if let Some(why) = &stopped {
                checks.push(fail(
                    "replay-digest",
                    format!("Rebuilding the project stopped at audit {why}"),
                    "TW-PRJ-003",
                ));
            } else {
                // Each saved dataset rebuilt with its saved digests, then any the log builds that
                // the manifest does not list (replayChecks).
                let saved: Vec<Value> =
                    manifest["datasets"].as_array().cloned().unwrap_or_default();
                let target_fail = |detail: String, target: &str| {
                    crate::project::integrity(
                        "replay-digest",
                        false,
                        detail,
                        Some("TW-PRJ-003"),
                        Some(target),
                    )
                };
                let mut bad = Vec::new();
                for s in &saved {
                    let (id, name) = (
                        s["id"].as_str().unwrap_or(""),
                        s["name"].as_str().unwrap_or(""),
                    );
                    let Some(d) = p.datasets.iter().find(|d| d.id == id) else {
                        bad.push(target_fail(
                            format!("Dataset {id} ({name}) is not rebuilt by the audit log."),
                            id,
                        ));
                        continue;
                    };
                    progress(&tx!("Comparing the dataset digests"), 0);
                    let stages = d.stages()?;
                    let working = |halves| {
                        crate::export::dataset_digest(
                            &conn,
                            &quote_ident(&d.view),
                            d.working_ordered(),
                            &out_columns(&stages.working),
                            d.visible_rows(),
                            threads,
                            halves,
                        )
                    };
                    let output = |halves| {
                        crate::export::dataset_digest(
                            &conn,
                            &quote_ident(&d.out_view()),
                            d.out_ordered(),
                            &out_columns(&stages.output),
                            d.output_rows,
                            threads,
                            halves,
                        )
                    };
                    let what = if s["rowCount"].as_u64() != Some(d.row_count) {
                        Some(format!(
                            "{} rows instead of the {} saved",
                            d.row_count, s["rowCount"]
                        ))
                    } else if !is_digest(&s["workingDigest"], working)? {
                        Some("working data that differs from the saved digest".to_string())
                    } else if !is_digest(&s["outputDigest"], output)? {
                        Some("output data that differs from the saved digest".to_string())
                    } else {
                        None
                    };
                    if let Some(what) = what {
                        bad.push(target_fail(
                            format!("Rebuilding dataset {id} ({name}) gives {what}."),
                            id,
                        ));
                    }
                }
                for d in p
                    .datasets
                    .iter()
                    .filter(|d| !saved.iter().any(|s| s["id"] == d.id.as_str()))
                {
                    bad.push(target_fail(
                        format!(
                            "The audit log builds dataset {}, which the manifest does not list.",
                            d.id
                        ),
                        &d.id,
                    ));
                }
                if bad.is_empty() {
                    let n = saved.len();
                    let how = if from_cache == n {
                        "restored from their saved working data".to_string()
                    } else if from_cache == 0 {
                        "rebuilt from the originals and the audit log".to_string()
                    } else {
                        format!(
                            "rebuilt ({from_cache} from their saved working data, {} from the originals)",
                            n - from_cache
                        )
                    };
                    let issues = match (checks_restored, checks_ran) {
                        (0, 0) => String::new(),
                        (_, 0) => {
                            " Their issues were restored from the saved check results.".to_string()
                        }
                        (0, 1) => " The recorded check run ran again.".to_string(),
                        (0, r) => format!(" The {r} recorded check runs ran again."),
                        (k, r) => format!(
                            " The issues of {k} datasets were restored from the saved check results, and {r} recorded check runs ran again."
                        ),
                    };
                    let detail = if n == 0 {
                        "The project has no datasets to rebuild.".to_string()
                    } else {
                        format!(
                            "All {n} datasets were {how} and match their saved digests.{issues}"
                        )
                    };
                    checks.push(crate::project::integrity(
                        "replay-digest",
                        true,
                        detail,
                        None,
                        None,
                    ));
                } else {
                    checks.extend(bad);
                }
            }
            let read_only = checks.iter().any(|c| c["ok"] == false);
            p.read_only = read_only;
            p.system_issues = integrity_issues(&p, &checks);
            p.log = log;
            let mut engine = shared
                .engine
                .lock()
                .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
            engine.project = Some(p);
            let summary = engine.summary()?;
            Ok(json!({ "project": summary, "readOnly": read_only, "checks": checks }))
        })();
        finish_job(
            &shared,
            &job_id,
            outcome,
            &[
                "project", "datasets", "schema", "issues", "audit", "steps", "exports",
            ],
            "",
        );
    });
    Ok(json!({ "jobId": job, "kind": "open" }))
}
