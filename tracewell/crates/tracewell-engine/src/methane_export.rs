//! The outputs of a project's methane reconciliation (export/methane.ts and
//! export/methane-report.ts; SAD decision D-40), delivered as a dataset's export is: written, read
//! back, packaged with a README, the manifest, the audit log and checksums, re-opened and
//! verified, and offered only when every check passes. The texts are the TypeScript engine's, and
//! every rate is written by decimal_text, so both engines give the same report; the workbook's
//! sheets are methane_workbook.rs's, and the verifier package's rows files methane_rows.rs's.

use crate::canonical::{canonical_json, canonical_number, decimal_text, sha256_hex};
use crate::error::{EngineError, Result, Text};
use crate::export::{
    RETURN_BYTES_MAX, cancelled, check, checksums_check, entry_bytes, file_sha256, safe_base,
    scopeguard, sorted_paths, text,
};
use crate::methane_rows::{COUNTED_AS, RowsFile, RowsInput, write_rows_files};
use crate::methane_workbook::{METHANE_WORKBOOK_FILE, workbook_sheets, write_workbook};
use crate::pdf::{CONTENT_WIDTH, Column, Doc, Font, Info, Section, Table};
use crate::project::{OriginalSource, hash_source};
use crate::report::Report;
use crate::tx;
use crate::workbook::{WorkbookSheet, read_workbook_sheets};
use crate::zip::{ZipWriter, read_entries, read_entry};
use duckdb::Connection;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

/// The methane outputs this engine builds (model/export.ts MethaneOutputId).
pub const METHANE_OUTPUTS: [&str; 3] =
    ["reconciliation-report", "ogmp-workbook", "verifier-package"];

/// The report's file in the package (METHANE_REPORT_FILE).
pub const METHANE_REPORT_FILE: &str = "reconciliation.pdf";
/// The verifier package's canonical JSON of the reconciliation and of the project's technologies.
pub const METHANE_RECONCILIATION_FILE: &str = "reconciliation.json";
pub const METHANE_TECHNOLOGIES_FILE: &str = "technologies.json";

/// Whose checksums the report names (methane.ts METHANE_CHECKSUMS).
const METHANE_CHECKSUMS: &str = "the reconciliation's, the technologies', the built-in library's, the rule packs' and the source files'";

/// What a methane output is made from: the reconciliation worked out again, and the project
/// around it (MethaneExportInput).
pub struct MethaneInput {
    pub export_id: String,
    pub base_name: String,
    pub output: String,
    pub at: String,
    pub app_version: String,
    pub owner: String,
    /// The project's ID and name.
    pub project: Value,
    pub reconciliation: Value,
    /// The project's investigations, one per site.
    pub investigations: Vec<Value>,
    /// The reconciliation's datasets, in its order, with their technologies and source files
    /// (MethaneExportDataset).
    pub datasets: Vec<Value>,
    /// The visits the reconciliation counted, in its sites' order (MethaneExportVisit).
    pub visits: Vec<crate::reconcile::CountedVisit>,
    /// The project's technology library.
    pub technologies: Vec<Value>,
    /// The built-in library's version and SHA-256.
    pub library: Value,
    pub audit: Vec<Value>,
    pub audit_head: Value,
    pub workdir: PathBuf,
    pub target: Option<PathBuf>,
    /// What the verifier package holds beside the outputs; None for the other outputs.
    pub evidence: Option<Evidence>,
}

/// The rows behind a verifier package, and the source files (MethaneEvidence): each dataset's
/// working view and row log, read on a connection of the export's own, and each original by file
/// ID, with its path in the package.
pub struct Evidence {
    pub conn: Connection,
    pub threads: usize,
    pub rows: Vec<RowsInput>,
    pub originals: HashMap<String, (String, OriginalSource)>,
}

/// A built package: the job's result, the bytes to hand back, and the record the project lists.
pub struct MethaneOutcome {
    pub result: Value,
    pub bytes: Option<Vec<u8>>,
    pub record: Option<Value>,
}

/// What the package's files say alike (MethaneFacts).
pub(crate) struct Facts {
    pub reconciliation_sha256: String,
    pub technologies_sha256: String,
    pub findings: u64,
    pub unused: u64,
    /// The sites that call for an investigation and have none, with why, in the sites' order.
    pub uninvestigated: Vec<(String, Vec<&'static str>)>,
}

pub(crate) fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

pub(crate) fn f64_of(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.0)
}

/// A number as JavaScript writes it (String(x)).
fn n(v: &Value) -> String {
    canonical_number(f64_of(v))
}

/// Why a site calls for an investigation (model/reconciliation.ts investigationTriggers).
fn investigation_triggers(s: &Value) -> Vec<&'static str> {
    let mut out = Vec::new();
    if s["agreement"] == "higher" {
        out.push("measured-higher");
    }
    if s["agreement"] == "lower" {
        out.push("measured-lower");
    }
    if s["status"] == "not-in-inventory" && f64_of(&s["measurements"]) > f64_of(&s["nonDetects"]) {
        out.push("not-in-inventory");
    }
    if f64_of(&s["screening"]) > 0.0 {
        out.push("screening");
    }
    out
}

fn facts(input: &MethaneInput) -> Facts {
    let r = &input.reconciliation;
    let investigated: HashSet<&str> = input
        .investigations
        .iter()
        .filter_map(|i| i["site"].as_str())
        .collect();
    let uninvestigated: Vec<(String, Vec<&'static str>)> = list(&r["sites"])
        .iter()
        .filter(|s| !investigated.contains(s["site"].as_str().unwrap_or_default()))
        .map(|s| (text(&s["site"]), investigation_triggers(s)))
        .filter(|(_, t)| !t.is_empty())
        .collect();
    Facts {
        reconciliation_sha256: sha256_hex(canonical_json(r).as_bytes()),
        technologies_sha256: sha256_hex(
            canonical_json(&Value::Array(input.technologies.clone())).as_bytes(),
        ),
        findings: list(&r["coverage"]["checks"])
            .iter()
            .map(|c| c["findingCount"].as_u64().unwrap_or(0))
            .sum(),
        unused: list(&r["datasets"])
            .iter()
            .filter(|d| !d["problem"].is_null())
            .count() as u64,
        uninvestigated,
    }
}

/// A rate or a ratio in the report: three digits after the point.
fn num(x: f64) -> String {
    decimal_text(x, 3)
}

/// Operating hours in the report: a run signal's are any part of an hour, written to the tenth
/// (hoursText).
fn hours_text(x: &Value) -> String {
    x.as_f64()
        .map_or_else(|| "no data".to_string(), |h| decimal_text(h, 1))
}

/// What a run signal's readings mean, as the outputs say it: those that mean running, and those
/// that mean stopped (runConditionText).
pub(crate) fn run_condition_text(c: &Value) -> (String, String) {
    if c["test"] == "states" {
        let states = |v: &Value| {
            if list(v).is_empty() {
                "no state".to_string()
            } else {
                list(v).iter().map(text).collect::<Vec<_>>().join("; ")
            }
        };
        return (states(&c["running"]), states(&c["stopped"]));
    }
    let test = match c["test"].as_str() {
        Some("above") => "above",
        Some("at-least") => "at least",
        Some("below") => "below",
        _ => "at most",
    };
    let unit = c["unit"]
        .as_str()
        .map_or_else(String::new, |u| format!(" {u}"));
    (
        format!("{test} {}{unit}", n(&c["value"])),
        "any other value".to_string(),
    )
}

/// A count and its noun, in the singular for one (plural).
fn plural(n: impl Into<f64>, one: &str, other: &str) -> String {
    let n: f64 = n.into();
    format!(
        "{} {}",
        canonical_number(n),
        if n == 1.0 { one } else { other }
    )
}

/// The open warnings, counted (openWarningsText).
fn open_warnings_text(findings: f64, datasets: f64, sites: f64) -> String {
    format!(
        "{}, {}, {}",
        plural(findings, "coverage finding", "coverage findings"),
        plural(datasets, "dataset not used", "datasets not used"),
        plural(sites, "site to investigate", "sites to investigate")
    )
}

/// A result and its 95% range (estimateText).
fn estimate_text(e: &Value) -> String {
    format!(
        "{} ({} to {})",
        num(f64_of(&e["value"])),
        num(f64_of(&e["low"])),
        num(f64_of(&e["high"]))
    )
}

pub(crate) fn status_text(status: &Value) -> &'static str {
    match status.as_str() {
        Some("compared") => "compared",
        Some("not-measured") => "not measured",
        Some("not-in-inventory") => "not in the inventory",
        _ => "screening only",
    }
}

pub(crate) fn agreement_word(a: &Value) -> &'static str {
    match a.as_str() {
        Some("agree") => "agree",
        Some("higher") => "measured higher",
        _ => "measured lower",
    }
}

fn agreement_text(a: &Value) -> &'static str {
    match a.as_str() {
        Some("agree") => "agree: its 95% range includes zero",
        Some("higher") => "measured higher: its 95% range lies above zero",
        _ => "measured lower: its 95% range lies below zero",
    }
}

fn trigger_text(t: &str) -> &'static str {
    match t {
        "measured-higher" => "measured higher than the inventory",
        "measured-lower" => "measured lower than the inventory",
        "not-in-inventory" => "detected but not in the inventory",
        _ => "screening detections",
    }
}

/// Why rows were left out, as the Reconciliation view says it (SKIP_TEXT).
pub(crate) fn skip_text(reason: &str) -> &str {
    match reason {
        "no-site" => "no site",
        "ambiguous" => "no site, and ambiguous: candidates at two or more sites count",
        "unattributed" => "no site, and no candidate near or upwind to attribute it to",
        "not-placed" => "no site, and no position to attribute it by",
        "no-time" => "no time",
        "outside-period" => "outside the period",
        "no-rate" => "no rate",
        "rate-out-of-range" => "a rate below zero or above 1,000,000,000 kg/h",
        "no-threshold" => "a non-detect by a technology with no detection threshold",
        "no-hours" => "no operating hours",
        "hours-out-of-range" => "operating hours below zero or above the period's",
        "no-equipment" => "no equipment named",
        "same-time" => "another reading at the same time",
        other => other,
    }
}

/// What was assumed of rows counted (NOTE_TEXT).
pub(crate) fn note_text(note: &str) -> &str {
    match note {
        "attributed" => "no site named, so the one its position and the wind attribute it to",
        "default-uncertainty" => "no uncertainty stated, so the settings' one",
        "invalid-uncertainty" => "an uncertainty that is not 0 to 1000%, so the default",
        "no-uncertainty" => "no uncertainty, stated or the technology's, so no spread",
        other => other,
    }
}

/// What an investigation found had caused a site's gap (CAUSE_TEXT).
pub(crate) fn cause_text(cause: &str) -> &str {
    match cause {
        "missing-source" => "a source the inventory lacks",
        "inventory-rate" => "an inventory rate or factor that is wrong",
        "intermittent" => "an intermittent or abnormal event",
        "measurement" => "a measurement that is wrong or not representative",
        "attribution" => "emissions attributed to the wrong site",
        "other" => "another cause",
        other => other,
    }
}

pub(crate) fn triggers_text(triggers: &[&str]) -> String {
    triggers
        .iter()
        .map(|t| trigger_text(t))
        .collect::<Vec<_>>()
        .join("; ")
}

/// The actions that shape a reconciliation, which the report's decisions list.
const METHANE_ACTIONS: [&str; 6] = [
    "project.technology",
    "dataset.methane",
    "project.reconciliation",
    "project.investigation",
    "project.attribution",
    "rulepack.install",
];

/// The entries that shaped the reconciliation, and those that reverted one of them, in the log's
/// order (methaneDecisions).
pub(crate) fn decisions(audit: &[Value]) -> Vec<&Value> {
    let mut listed: HashSet<u64> = HashSet::new();
    let mut out = Vec::new();
    for e in audit {
        let action = e["action"].as_str().unwrap_or_default();
        let reverts = action == "entry.revert"
            && e["target"]["seq"]
                .as_u64()
                .is_some_and(|s| listed.contains(&s));
        if METHANE_ACTIONS.contains(&action) || reverts {
            if let Some(seq) = e["seq"].as_u64() {
                listed.insert(seq);
            }
            out.push(e);
        }
    }
    out
}

/// The source files of the datasets, each once, in the datasets' order (methaneSources).
fn sources(datasets: &[Value]) -> Vec<&Value> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for d in datasets {
        let s = &d["source"];
        if !s.is_null() && seen.insert(text(&s["fileId"])) {
            out.push(s);
        }
    }
    out
}

/// The checksums the report must name, each on a line of its own (methaneReportChecksums).
fn report_checksums(input: &MethaneInput, facts: &Facts) -> Vec<String> {
    let mut out = vec![
        facts.reconciliation_sha256.clone(),
        facts.technologies_sha256.clone(),
        text(&input.library["sha256"]),
    ];
    out.extend(
        list(&input.reconciliation["coverage"]["packs"])
            .iter()
            .map(|p| text(&p["sha256"])),
    );
    out.extend(sources(&input.datasets).iter().map(|s| text(&s["fileId"])));
    out
}

fn column(title: &str, width: i64) -> Column {
    Column {
        title: title.into(),
        width,
        font: Font::Regular,
    }
}

fn table(
    heading: &str,
    columns: Vec<Column>,
    rows: Vec<Vec<String>>,
    empty: &str,
    paragraphs: Vec<String>,
) -> Section {
    Section {
        heading: heading.into(),
        paragraphs,
        table: Some(Table {
            columns,
            header: true,
            rows,
            empty: empty.into(),
        }),
    }
}

fn row(item: &str, value: impl Into<String>) -> Vec<String> {
    vec![item.into(), value.into()]
}

/// A rate added to an inventory, with its uncertainty when it states one.
fn kg(x: &Value, u: &Value) -> String {
    if u.is_null() {
        format!("{} kg/h", num(f64_of(x)))
    } else {
        format!("{} kg/h ±{}%", num(f64_of(x)), n(u))
    }
}

/// The report's document (methaneReportDoc).
fn report_doc(input: &MethaneInput, facts: &Facts) -> Doc {
    let r = &input.reconciliation;
    let s = &r["settings"];
    let sites = list(&r["sites"]);
    let count = |status: &str| sites.iter().filter(|x| x["status"] == status).count();
    let totals = &r["totals"];
    let adjusted = &r["adjustedTotals"];
    let checks = list(&r["coverage"]["checks"]);
    let packs = list(&r["coverage"]["packs"]);
    let hours = f64_of(&r["periodHours"]);
    let project_name = text(&input.project["name"]);

    let mut summary: Vec<Vec<String>> = vec![
        row(
            "Project",
            format!("{} ({})", project_name, text(&input.project["id"])),
        ),
        row(
            "Period",
            format!(
                "{} to {}: {} hours",
                text(&s["from"]),
                text(&s["to"]),
                canonical_number(hours)
            ),
        ),
        row(
            "Sites",
            format!(
                "{}: {} compared, {} not measured, {} not in the inventory, {} screening only",
                sites.len(),
                count("compared"),
                count("not-measured"),
                count("not-in-inventory"),
                count("screening-only")
            ),
        ),
    ];
    if totals.is_null() {
        summary.push(row(
            "Totals",
            "No site was compared, so there are no totals.",
        ));
    } else {
        let sens = &totals["sensitivity"];
        let mut other = format!(
            "measured {} kg/h with non-detects at zero, {} kg/h at their threshold",
            num(f64_of(&sens["nonDetectsAtZero"])),
            num(f64_of(&sens["nonDetectsAtThreshold"]))
        );
        if !sens["operatingAllPeriod"].is_null() {
            other.push_str(&format!(
                ", {} kg/h operating all the period",
                num(f64_of(&sens["operatingAllPeriod"]))
            ));
        }
        summary.extend([
            row(
                "Inventory",
                format!(
                    "{} kg/h over the {} compared",
                    estimate_text(&totals["inventory"]),
                    plural(f64_of(&totals["sites"]), "site", "sites")
                ),
            ),
            row(
                "Measured",
                format!("{} kg/h", estimate_text(&totals["measured"])),
            ),
            row(
                "Gap",
                format!(
                    "{} kg/h, {}",
                    estimate_text(&totals["gap"]),
                    agreement_text(&totals["agreement"])
                ),
            ),
            row(
                "Ratio",
                if totals["ratio"].is_null() {
                    "none: the inventory is not above zero".to_string()
                } else {
                    estimate_text(&totals["ratio"])
                },
            ),
            row(
                "Over the period",
                format!(
                    "inventory {} t, measured {} t of methane",
                    num(f64_of(&totals["inventory"]["value"]) * hours / 1000.0),
                    num(f64_of(&totals["measured"]["value"]) * hours / 1000.0)
                ),
            ),
            row("Other assumptions", other),
        ]);
    }
    if !adjusted.is_null() {
        summary.push(row(
            "After investigations",
            format!(
                "gap {} kg/h over {}, {}",
                estimate_text(&adjusted["gap"]),
                plural(f64_of(&adjusted["sites"]), "site", "sites"),
                agreement_text(&adjusted["agreement"])
            ),
        ));
    }
    summary.extend([
        row(
            "Draws",
            format!(
                "{} per rate from the seed {}: {} in all",
                n(&s["iterations"]),
                n(&s["seed"]),
                n(&r["draws"])
            ),
        ),
        row(
            "Default uncertainty",
            format!(
                "±{}% at 95% confidence, for an inventory row that states none",
                n(&s["inventoryUncertainty"])
            ),
        ),
        row(
            "Investigations",
            format!("{} recorded", input.investigations.len()),
        ),
        row(
            "Coverage",
            format!(
                "{} by {}",
                plural(facts.findings as f64, "finding", "findings"),
                plural(checks.len() as f64, "coverage rule", "coverage rules")
            ),
        ),
        row(
            "Open warnings",
            open_warnings_text(
                facts.findings as f64,
                facts.unused as f64,
                facts.uninvestigated.len() as f64,
            ),
        ),
        row(
            "Reconciliation SHA-256",
            facts.reconciliation_sha256.clone(),
        ),
        row("Technologies SHA-256", facts.technologies_sha256.clone()),
        row("Built-in library", text(&input.library["version"])),
        row("Built-in library SHA-256", text(&input.library["sha256"])),
    ]);

    let site_rows: Vec<Vec<String>> = sites
        .iter()
        .map(|x| {
            let or_none = |e: &Value| {
                if e.is_null() {
                    "none".to_string()
                } else {
                    estimate_text(e)
                }
            };
            vec![
                text(&x["site"]),
                if x["agreement"].is_null() {
                    status_text(&x["status"]).to_string()
                } else {
                    format!(
                        "{}, {}",
                        status_text(&x["status"]),
                        agreement_word(&x["agreement"])
                    )
                },
                or_none(&x["inventory"]),
                or_none(&x["measured"]),
                or_none(&x["gap"]),
            ]
        })
        .collect();
    let rows_by_site: Vec<Vec<String>> = sites
        .iter()
        .map(|x| {
            vec![
                text(&x["site"]),
                n(&x["sources"]),
                n(&x["visits"]),
                n(&x["measurements"]),
                n(&x["nonDetects"]),
                hours_text(&x["operatingHours"]),
                if x["unknownHours"].is_null() {
                    String::new()
                } else {
                    hours_text(&x["unknownHours"])
                },
                n(&x["screening"]),
            ]
        })
        .collect();
    let sensitivity: Vec<Vec<String>> = sites
        .iter()
        .filter(|x| !x["measured"].is_null() && !x["sensitivity"].is_null())
        .map(|x| {
            let sens = &x["sensitivity"];
            vec![
                text(&x["site"]),
                num(f64_of(&x["measured"]["value"])),
                num(f64_of(&sens["nonDetectsAtZero"])),
                num(f64_of(&sens["nonDetectsAtThreshold"])),
                if sens["operatingAllPeriod"].is_null() {
                    "no operating data".to_string()
                } else {
                    num(f64_of(&sens["operatingAllPeriod"]))
                },
            ]
        })
        .collect();
    let after: Vec<Vec<String>> = sites
        .iter()
        .filter(|x| !x["adjusted"].is_null())
        .map(|x| {
            let a = &x["adjusted"];
            vec![
                text(&x["site"]),
                kg(&a["adjustment"], &a["uncertainty"]),
                estimate_text(&a["inventory"]),
                if a["gap"].is_null() {
                    "not measured".to_string()
                } else {
                    estimate_text(&a["gap"])
                },
                if a["agreement"].is_null() {
                    String::new()
                } else {
                    agreement_word(&a["agreement"]).to_string()
                },
            ]
        })
        .collect();
    let investigations: Vec<Vec<String>> = input
        .investigations
        .iter()
        .map(|i| {
            vec![
                text(&i["site"]),
                cause_text(i["cause"].as_str().unwrap_or_default()).to_string(),
                kg(&i["adjustment"], &i["uncertainty"]),
                text(&i["explanation"]),
            ]
        })
        .collect();
    let to_investigate: Vec<Vec<String>> = facts
        .uninvestigated
        .iter()
        .map(|(site, triggers)| vec![site.clone(), triggers_text(triggers)])
        .collect();
    let mut coverage: Vec<Vec<String>> = Vec::new();
    for c in checks {
        let (rule, severity) = (text(&c["ruleId"]), text(&c["severity"]));
        let findings = list(&c["findings"]);
        if findings.is_empty() {
            coverage.push(vec![
                rule,
                severity,
                String::new(),
                format!("{}: nothing found.", text(&c["title"])),
            ]);
            continue;
        }
        for f in findings {
            coverage.push(vec![
                rule.clone(),
                severity.clone(),
                f["site"].as_str().unwrap_or("all sites").to_string(),
                text(&f["message"]),
            ]);
        }
        let more = c["findingCount"].as_u64().unwrap_or(0) as i64 - findings.len() as i64;
        if more > 0 {
            coverage.push(vec![
                rule,
                severity,
                String::new(),
                format!(
                    "{} not listed.",
                    plural(more as f64, "more finding is", "more findings are")
                ),
            ]);
        }
    }
    let pack_names = packs
        .iter()
        .map(|p| format!("{} {}", text(&p["id"]), text(&p["version"])))
        .collect::<Vec<_>>()
        .join(", ");
    let datasets: Vec<Vec<String>> = list(&r["datasets"])
        .iter()
        .enumerate()
        .map(|(k, d)| {
            let technology = input
                .datasets
                .get(k)
                .map_or(&Value::Null, |x| &x["technology"]);
            let mut notes: Vec<String> = Vec::new();
            if !d["problem"].is_null() {
                notes.push(text(&d["problem"]));
            }
            let rows = |x: &Value| plural(f64_of(&x["rows"]), "row", "rows");
            notes.extend(list(&d["skipped"]).iter().map(|x| {
                format!(
                    "{}: {}",
                    skip_text(x["reason"].as_str().unwrap_or_default()),
                    rows(x)
                )
            }));
            notes.extend(list(&d["notes"]).iter().map(|x| {
                format!(
                    "{}: {}",
                    note_text(x["note"].as_str().unwrap_or_default()),
                    rows(x)
                )
            }));
            vec![
                text(&d["name"]),
                if technology.is_null() {
                    text(&d["kind"])
                } else {
                    format!("{} ({})", text(&d["kind"]), text(technology))
                },
                text(&d["use"]),
                n(&d["rows"]),
                n(&d["counted"]),
                if notes.is_empty() {
                    "none".to_string()
                } else {
                    notes.join("; ")
                },
            ]
        })
        .collect();
    let run_signals: Vec<Vec<String>> = input
        .datasets
        .iter()
        .filter_map(|d| Some((d, d.get("runSignal")?)))
        .map(|(d, signal)| {
            let (running, stopped) = run_condition_text(&signal["condition"]);
            vec![
                text(&d["name"]),
                text(&signal["column"]),
                text(&signal["time"]),
                signal["equipment"].as_str().unwrap_or("the site").into(),
                running,
                stopped,
            ]
        })
        .collect();
    let used: HashSet<&str> = input
        .datasets
        .iter()
        .filter_map(|d| d["technology"].as_str())
        .collect();
    let technologies: Vec<Vec<String>> = input
        .technologies
        .iter()
        .filter(|t| t["id"].as_str().is_some_and(|id| used.contains(id)))
        .map(|t| {
            let threshold = &t["detectionThreshold"];
            let references = list(&t["references"]);
            vec![
                text(&t["id"]),
                format!(
                    "{}, {}, {}",
                    text(&t["platform"]),
                    text(&t["temporalCoverage"]),
                    text(&t["scale"])
                ),
                if threshold.is_null() {
                    "not stated".to_string()
                } else {
                    format!("{} to {}", n(&threshold["low"]), n(&threshold["high"]))
                },
                if t["quantificationUncertainty"].is_null() {
                    "not stated".to_string()
                } else {
                    format!("±{}%", n(&t["quantificationUncertainty"]))
                },
                if t["siteLevel"] == true { "yes" } else { "no" }.to_string(),
                if references.is_empty() {
                    "none".to_string()
                } else {
                    references.iter().map(text).collect::<Vec<_>>().join("; ")
                },
            ]
        })
        .collect();
    let decisions: Vec<Vec<String>> = decisions(&input.audit)
        .into_iter()
        .map(|e| {
            let actor = &e["actor"];
            let at = text(&e["at"]);
            vec![
                n(&e["seq"]),
                at.chars()
                    .take(19)
                    .collect::<String>()
                    .replacen('T', " ", 1),
                if actor["kind"] == "user" {
                    format!("{} ({})", text(&actor["name"]), text(&actor["role"]))
                } else {
                    format!("system: {}", text(&actor["component"]))
                },
                text(&e["action"]),
                text(&e["reason"]),
            ]
        })
        .collect();
    let checksum = |title: &str| Column {
        title: title.into(),
        width: 276_000,
        font: Font::Mono,
    };
    let iterations = n(&s["iterations"]);
    let uncertainty = n(&s["inventoryUncertainty"]);
    Doc {
        title: format!("Methane reconciliation: {project_name}"),
        subtitle: vec![
            format!(
                "Period {} to {}, {} hours",
                text(&s["from"]),
                text(&s["to"]),
                canonical_number(hours)
            ),
            format!(
                "Export {}, created {} by {} with Tracewell {}",
                input.export_id, input.at, input.owner, input.app_version
            ),
        ],
        notes: Vec::new(),
        exact_text: Some(
            "manifest.json and audit.jsonl in the package, and the datasets' rows,".into(),
        ),
        footer: format!("Tracewell export {}", input.export_id),
        sections: vec![
            Section {
                heading: "Summary".into(),
                paragraphs: Vec::new(),
                table: Some(Table {
                    columns: vec![
                        Column {
                            title: "Item".into(),
                            width: 130_000,
                            font: Font::Bold,
                        },
                        column("Value", CONTENT_WIDTH - 130_000),
                    ],
                    header: false,
                    rows: summary,
                    empty: String::new(),
                }),
            },
            table(
                "Sites",
                vec![
                    column("Site", 100_000),
                    column("Status", 75_276),
                    column("Inventory, kg/h", 108_000),
                    column("Measured, kg/h", 108_000),
                    column("Gap, kg/h", 108_000),
                ],
                site_rows,
                "No row names a site in the period.",
                Vec::new(),
            ),
            table(
                "Rows by site",
                vec![
                    column("Site", 110_000),
                    column("Sources", 45_000),
                    column("Visits", 40_000),
                    column("Measurements", 68_000),
                    column("Non-detects", 60_000),
                    column("Operating hours", 62_000),
                    column("Hours not known", 62_276),
                    column("Screening", 52_000),
                ],
                rows_by_site,
                "No row names a site in the period.",
                Vec::new(),
            ),
            table(
                "Measured under other assumptions",
                vec![
                    column("Site", 130_000),
                    column("Measured, kg/h", 90_000),
                    column("Non-detects at zero", 90_000),
                    column("At the threshold", 90_000),
                    column("Operating all the period", 99_276),
                ],
                sensitivity,
                "No site was compared.",
                Vec::new(),
            ),
            table(
                "After investigations",
                vec![
                    column("Site", 100_000),
                    column("Adjustment", 95_000),
                    column("Inventory, kg/h", 108_000),
                    column("Gap, kg/h", 108_000),
                    column("Agreement", 88_276),
                ],
                after,
                "No investigation adjusts a site's inventory.",
                Vec::new(),
            ),
            table(
                "Investigations",
                vec![
                    column("Site", 100_000),
                    column("Cause", 80_000),
                    column("Adjustment", 95_000),
                    column("Explanation", 224_276),
                ],
                investigations,
                "No investigation is recorded.",
                Vec::new(),
            ),
            table(
                "Sites to investigate",
                vec![column("Site", 150_000), column("Why", 349_276)],
                to_investigate,
                "Every site that calls for an investigation has one.",
                Vec::new(),
            ),
            table(
                "Coverage",
                vec![
                    column("Rule", 75_000),
                    column("Severity", 50_000),
                    column("Site", 95_000),
                    column("Finding", 279_276),
                ],
                coverage,
                "No coverage rule was checked.",
                vec![format!(
                    "The coverage rules come from the rule-packs {pack_names}. They look at the sites as reconciled, before any investigation's adjustment."
                )],
            ),
            table(
                "Datasets",
                vec![
                    column("Dataset", 110_000),
                    column("Role", 100_000),
                    column("Used as", 60_000),
                    column("Rows", 40_000),
                    column("Counted", 40_000),
                    column("Left out and notes", 149_276),
                ],
                datasets,
                "No dataset has a methane role.",
                Vec::new(),
            ),
            table(
                "Run signals",
                vec![
                    column("Dataset", 100_000),
                    column("Readings", 80_000),
                    column("Times", 70_000),
                    column("Equipment", 70_000),
                    column("Running when", 99_276),
                    column("Stopped when", 80_000),
                ],
                run_signals,
                "No dataset's readings say when equipment ran.",
                Vec::new(),
            ),
            table(
                "Source files",
                vec![
                    column("File", 173_276),
                    column("Size (bytes)", 50_000),
                    checksum("SHA-256"),
                ],
                sources(&input.datasets)
                    .iter()
                    .map(|f| vec![text(&f["name"]), n(&f["size"]), text(&f["fileId"])])
                    .collect(),
                "No source files.",
                Vec::new(),
            ),
            table(
                "Technologies",
                vec![
                    column("Technology", 95_000),
                    column("Kind", 85_000),
                    column("Threshold, kg/h", 65_000),
                    column("Uncertainty", 55_000),
                    column("Site-level", 55_000),
                    column("References", 144_276),
                ],
                technologies,
                "No dataset names a technology.",
                Vec::new(),
            ),
            table(
                "Rule packs",
                vec![
                    column("Rule pack", 153_276),
                    column("Version", 70_000),
                    checksum("SHA-256"),
                ],
                packs
                    .iter()
                    .map(|p| vec![text(&p["id"]), text(&p["version"]), text(&p["sha256"])])
                    .collect(),
                "No rule packs.",
                Vec::new(),
            ),
            table(
                "Decisions",
                vec![
                    column("No.", 30_000),
                    column("Time (UTC)", 84_000),
                    column("By", 105_000),
                    column("Action", 91_000),
                    column("Reason", 189_276),
                ],
                decisions,
                "No entries.",
                Vec::new(),
            ),
            Section {
                heading: "Method".into(),
                paragraphs: vec![
                    "Tracewell worked this reconciliation out again from the project's rows when the export was made, as the settings the project records say. \
                     The datasets are read from their working stage, in the project's order; each row is counted or left out for a reason, and the Datasets table counts them."
                        .into(),
                    "A site's inventory is the sum of its sources' rates. A visit is one dataset's site-level measurements of a site on one UTC day; \
                     its rate is the sum of its groups' mean rates, a source-level technology's rows grouped by the source they name. \
                     A site's measured rate is the mean of its visits' rates times the share of the period it operated, where operating data name it. \
                     A non-detect counts at half its technology's detection threshold."
                        .into(),
                    "Where operating data give a run signal, a site operated while any of its equipment ran. Each reading holds until the next one of its equipment, \
                     the last for no time and a date's for its day at most. Hours that no reading covers, or whose reading is in neither column of the Run signals table, \
                     are not known: the Rows by site table gives them, and they do not count as operating."
                        .into(),
                    format!(
                        "Every rate is drawn {iterations} times, from its stated uncertainty or, for an inventory row that states none, \
                         ±{uncertainty}% at 95% confidence, by the generator seeded with {}. \
                         Each range is the 2.5 and 97.5 percentiles of the draws, a 95% range, and the same settings and rows give the same ranges in either engine. \
                         A gap is measured minus inventory: measured higher when its range lies above zero, measured lower when below, and agreeing when it includes zero.",
                        n(&s["seed"])
                    ),
                    format!(
                        "Rates are in kilograms of methane per hour over the period; a mass over the period is the rate times its {} hours.",
                        canonical_number(hours)
                    ),
                ],
                table: None,
            },
            Section {
                heading: "About this report".into(),
                paragraphs: vec![
                    "This report describes the reconciliation and does not hold the rows. \
                     manifest.json beside it records the SHA-256 of the reconciliation's canonical JSON, of each dataset's source file and of the technologies, \
                     and audit.jsonl holds the project's full history, each entry linked to the one before it by its hash. \
                     CHECKSUMS.sha256 verifies every file of the package."
                        .into(),
                ],
                table: None,
            },
        ],
        info: Info {
            title: format!("Methane reconciliation: {project_name}"),
            author: input.owner.clone(),
            subject: format!(
                "Tracewell export {} of the methane reconciliation of project {}",
                input.export_id,
                text(&input.project["id"])
            ),
            creator: format!("Tracewell Data Workbench {}", input.app_version),
            created: input.at.clone(),
        },
    }
}

/// README.txt of a methane output's package: what it holds, the open warnings, and how to verify
/// it (renderMethaneReadme).
fn render_readme(m: &Value, input: &MethaneInput, facts: &Facts) -> String {
    let r = &input.reconciliation;
    let rec = &m["reconciliation"];
    let s = &rec["settings"];
    let checks = list(&m["validation"]["checks"]);
    let passed = checks.iter().filter(|c| c["ok"] == true).count();
    let datasets = list(&m["datasets"]);
    let source_files = sources(datasets);
    let packs = list(&m["rulePacks"]);
    let w = &m["openWarnings"];
    let verifier = m["output"] == "verifier-package";
    let mut lines: Vec<String> = vec![
        format!("Tracewell methane export: {}", text(&m["output"])),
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
        String::new(),
        "RECONCILIATION".into(),
        format!(
            "  Period: {} to {}, {} hours",
            text(&s["from"]),
            text(&s["to"]),
            n(&rec["periodHours"])
        ),
        format!(
            "  Draws: {} per rate from the seed {}, {} in all",
            n(&s["iterations"]),
            n(&s["seed"]),
            n(&rec["draws"])
        ),
        format!(
            "  Default inventory uncertainty: ±{}% at 95% confidence",
            n(&s["inventoryUncertainty"])
        ),
        format!(
            "  Sites: {}, of which {} compared",
            n(&rec["sites"]),
            n(&rec["compared"])
        ),
        format!("  Investigations: {}", n(&rec["investigations"])),
        format!("  SHA-256 of its canonical JSON: {}", text(&rec["sha256"])),
        String::new(),
        "FILES".into(),
    ];
    lines.extend(
        list(&m["files"])
            .iter()
            .filter(|f| f["role"] != "readme")
            .map(|f| {
                format!(
                    "  {}  {} bytes  SHA-256 {}",
                    text(&f["path"]),
                    n(&f["size"]),
                    text(&f["sha256"])
                )
            }),
    );
    lines.push(String::new());
    lines.push(format!("DATASETS ({})", datasets.len()));
    if datasets.is_empty() {
        lines.push("  none".into());
    }
    lines.extend(datasets.iter().map(|d| {
        let technology = if d["technology"].is_null() {
            String::new()
        } else {
            format!(", technology {}", text(&d["technology"]))
        };
        format!(
            "  {} ({}): {}{technology}, used as {}, {}, {} counted",
            text(&d["name"]),
            text(&d["id"]),
            text(&d["kind"]),
            text(&d["use"]),
            plural(f64_of(&d["rows"]), "row", "rows"),
            n(&d["counted"])
        )
    }));
    lines.push(String::new());
    lines.push(format!("SOURCES ({})", source_files.len()));
    if source_files.is_empty() {
        lines.push("  none".into());
    }
    lines.extend(source_files.iter().map(|f| {
        format!(
            "  {}  {} bytes  SHA-256 {}",
            text(&f["name"]),
            n(&f["size"]),
            text(&f["fileId"])
        )
    }));
    lines.push(String::new());
    if verifier {
        lines.extend(rows_readme());
        lines.push(String::new());
    }
    lines.extend([
        "TECHNOLOGIES".into(),
        format!(
            "  {} in the project's library, SHA-256 of their canonical JSON {}",
            n(&m["technologies"]["count"]),
            text(&m["technologies"]["sha256"])
        ),
        format!(
            "  Built-in library {}, SHA-256 {}",
            text(&m["technologies"]["library"]["version"]),
            text(&m["technologies"]["library"]["sha256"])
        ),
        String::new(),
        format!("RULE PACKS ({})", packs.len()),
    ]);
    if packs.is_empty() {
        lines.push("  none".into());
    }
    lines.extend(packs.iter().map(|p| {
        format!(
            "  {} {}  SHA-256 {}",
            text(&p["id"]),
            text(&p["version"]),
            text(&p["sha256"])
        )
    }));
    lines.extend([
        String::new(),
        "OPEN WARNINGS".into(),
        format!(
            "  {}",
            open_warnings_text(
                f64_of(&w["findings"]),
                f64_of(&w["datasets"]),
                f64_of(&w["sites"])
            )
        ),
    ]);
    for c in list(&r["coverage"]["checks"]) {
        let (rule, severity) = (text(&c["ruleId"]), text(&c["severity"]));
        let findings = list(&c["findings"]);
        for f in findings {
            // A pack's message names the site it is about, as the built-in pack's do; one that
            // does not is given it.
            let message = text(&f["message"]);
            match f["site"].as_str() {
                Some(site) if !message.contains(site) => {
                    lines.push(format!("  {rule} {severity}: {site}: {message}"))
                }
                _ => lines.push(format!("  {rule} {severity}: {message}")),
            }
        }
        let more = c["findingCount"].as_u64().unwrap_or(0) as i64 - findings.len() as i64;
        if more > 0 {
            lines.push(format!(
                "  {rule} {severity}: {} not listed",
                plural(more as f64, "more finding is", "more findings are")
            ));
        }
    }
    for d in list(&r["datasets"])
        .iter()
        .filter(|d| !d["problem"].is_null())
    {
        lines.push(format!(
            "  {} ({}) is not used: {}",
            text(&d["name"]),
            text(&d["datasetId"]),
            text(&d["problem"])
        ));
    }
    for (site, triggers) in &facts.uninvestigated {
        lines.push(format!(
            "  {site} calls for an investigation and has none: {}",
            triggers_text(triggers)
        ));
    }
    lines.extend([
        String::new(),
        "VALIDATION".into(),
        format!(
            "  {}: {passed} of {} read-back checks passed before the package was assembled.",
            if m["validation"]["ok"] == true {
                "Passed"
            } else {
                "FAILED"
            },
            checks.len()
        ),
    ]);
    lines.extend(checks.iter().map(|c| {
        let file = match c["file"].as_str() {
            Some(f) => format!(" {f}"),
            None => String::new(),
        };
        format!(
            "  [{}] {}{file}: {}",
            if c["ok"] == true { "ok" } else { "FAILED" },
            text(&c["id"]),
            text(&c["detail"])
        )
    }));
    lines.extend(
        [
            "",
            "HOW TO VERIFY",
            "  1. Extract the package into an empty folder.",
            "  2. Run:  sha256sum -c CHECKSUMS.sha256   (every line must end in OK)",
            "  3. manifest.json records the SHA-256 of the reconciliation's canonical JSON, of each dataset's source file",
            "     and of the technologies; audit.jsonl holds the project's full history, each entry linked to the one",
            "     before it by its SHA-256 hash.",
        ]
        .map(String::from),
    );
    if verifier {
        lines.extend([
            format!("  4. {METHANE_RECONCILIATION_FILE} and {METHANE_TECHNOLOGIES_FILE} are that canonical JSON: their SHA-256 is the one"),
            "     the manifest, the report and the workbook give.".into(),
            "  5. originals/ holds each source file byte for byte, in a folder named after its SHA-256.".into(),
        ]);
    }
    lines.push(String::new());
    lines.join("\n")
}

/// What the verifier package's README says of its rows files (ROWS_README).
fn rows_readme() -> Vec<String> {
    let counted: Vec<&str> = COUNTED_AS.iter().map(|(_, t)| *t).collect();
    let mut out: Vec<String> = [
        "ROWS",
        "  Each file in rows/ holds every row of a dataset's working stage, in the order the reconciliation",
        "  read them: what the reconciliation made of the row, then the row's own columns.",
        "    Row ID                the row's ID in the project",
        "    Outcome               counted; left out; or not used, when the dataset could not be used",
        "    For site              the site it counted for, or was left out of",
    ]
    .map(String::from)
    .to_vec();
    out.push(format!("    Counted as            {}", counted.join(", ")));
    out.extend(
        [
            "    On day                the UTC day it counted on; a run signal's reading, the day it was taken",
            "    For source            the inventory's source, or the source a measurement by source is grouped by",
            "    Rate read [kg/h]      the rate read, in kg/h; a non-detect's is its technology's detection",
            "                          threshold, which the reconciliation counts at half",
            "    Hours read [h]        in place of the rate for operating data: the operating hours read, or for a",
            "                          run signal's reading the hours of the period it holds for",
            "    Uncertainty used [%]  the 95% uncertainty drawn for the rate",
            "    Why                   why it was left out, what was assumed of it, or why its dataset is not used",
            "  Rows excluded in the project are not among them: audit.jsonl records each exclusion and why.",
            "  Text that a spreadsheet would run as a formula starts with an apostrophe.",
        ]
        .map(String::from),
    );
    out
}

/// RB-JSON-CONTENT (readJsonFile): a JSON file of the verifier package parses as the canonical
/// JSON written, `written`, and its SHA-256 is the one the manifest gives.
fn read_json(bytes: &[u8], file: &str, written: &str, sha256: &str) -> Vec<Value> {
    let text = match std::str::from_utf8(bytes) {
        Ok(t) => t,
        Err(e) => {
            return vec![check(
                "RB-JSON-CONTENT",
                false,
                format!("The file is not valid UTF-8: {e}"),
                Some(file),
            )];
        }
    };
    let read: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(e) => {
            return vec![check(
                "RB-JSON-CONTENT",
                false,
                format!("The file does not parse as JSON: {e}"),
                Some(file),
            )];
        }
    };
    let mut problems: Vec<&str> = Vec::new();
    if canonical_json(&read) != written {
        problems.push("it does not hold the values written");
    } else if text != written {
        problems.push("it is not written as canonical JSON");
    }
    if sha256_hex(bytes) != sha256 {
        problems.push("its SHA-256 is not the one the manifest gives");
    }
    vec![if problems.is_empty() {
        check(
            "RB-JSON-CONTENT",
            true,
            "The file parses as the canonical JSON written, with the SHA-256 the manifest gives."
                .into(),
            Some(file),
        )
    } else {
        check(
            "RB-JSON-CONTENT",
            false,
            format!(
                "The file differs from the JSON written: {}.",
                problems.join("; ")
            ),
            Some(file),
        )
    }]
}

/// RB-PKG-CHECKSUMS and RB-PKG-CONTENTS of a methane package (readMethanePackage); each file of
/// `data` is extracted to its path while it is checked, for the inside read-back. A source file
/// the verifier package holds must be the original byte for byte: its SHA-256 names its folder.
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
    let mut checks = vec![checksums_check(zip, &entries, data)?];
    let mut contents: Vec<String> = Vec::new();
    match find("manifest.json").map(|e| entry_bytes(zip, e)) {
        Some(Ok(bytes)) => {
            match serde_json::from_slice::<Value>(&bytes) {
                Ok(m) => {
                    if m["format"] != "tracewell-methane-export" || m["formatVersion"] != "0.1" {
                        contents.push("manifest.json does not validate (it is not a methane export's manifest)".into());
                    } else if canonical_json(&m) != canonical_json(manifest) {
                        contents.push(
                        "manifest.json does not validate (it differs from the manifest written)"
                            .into(),
                    );
                    }
                }
                Err(e) => contents.push(format!("manifest.json cannot be read: {e}")),
            }
        }
        Some(Err(e)) => contents.push(format!("manifest.json cannot be read: {}", e.message)),
        None => contents.push("manifest.json cannot be read: it is missing".into()),
    }
    match find("README.txt").map(|e| entry_bytes(zip, e)) {
        Some(Ok(bytes)) => {
            let readme = String::from_utf8_lossy(&bytes);
            if !readme.contains(&text(&manifest["reconciliation"]["sha256"])) {
                contents.push("the README does not give the reconciliation's SHA-256".into());
            }
            for d in list(&manifest["datasets"]) {
                let s = &d["source"];
                if !s.is_null() && !readme.contains(&text(&s["fileId"])) {
                    contents.push(format!(
                        "the README does not list {} and its SHA-256",
                        text(&s["name"])
                    ));
                }
            }
            for p in list(&manifest["rulePacks"]) {
                if !readme.contains(&format!("{} {}", text(&p["id"]), text(&p["version"]))) {
                    contents.push(format!(
                        "the README does not list the rule pack {}",
                        text(&p["id"])
                    ));
                }
            }
            if !readme.contains("OPEN WARNINGS") {
                contents.push("the README does not list the open warnings".into());
            }
        }
        Some(Err(e)) => contents.push(format!("README.txt cannot be read: {}", e.message)),
        None => contents.push("README.txt cannot be read: it is missing".into()),
    }
    let mut originals = 0;
    for f in list(&manifest["files"]) {
        let path = text(&f["path"]);
        match find(&path) {
            None => contents.push(format!("{path} is missing")),
            Some(e) if f["role"] == "original" => {
                originals += 1;
                let folder = path.split('/').nth(1).unwrap_or_default();
                if !read_entry(zip, e, &mut |_| Ok(())).is_ok_and(|sha| sha == folder) {
                    contents.push(format!(
                        "{path} is not byte for byte the source file its folder names"
                    ));
                }
            }
            Some(_) => {}
        }
    }
    checks.push(if !contents.is_empty() {
        check(
            "RB-PKG-CONTENTS",
            false,
            format!("Package contents problems: {}.", contents.join("; ")),
            None,
        )
    } else if originals == 0 {
        check(
            "RB-PKG-CONTENTS",
            true,
            "The manifest validates and the README gives the reconciliation's SHA-256, every source file's, the rule packs and the open warnings.".into(),
            None,
        )
    } else {
        check(
            "RB-PKG-CONTENTS",
            true,
            "The manifest validates, the README gives the reconciliation's SHA-256, every source file's, the rule packs and the open warnings, and every source file is in the package byte for byte.".into(),
            None,
        )
    });
    Ok(checks)
}

fn file_entry(path: &str, bytes: &[u8], role: &str) -> Value {
    json!({ "path": path, "size": bytes.len(), "sha256": sha256_hex(bytes), "role": role })
}

/// Where a file of the output is: in memory, written in the export's folder, or a source file of
/// the project, copied as it is.
enum Bytes {
    Memory(Vec<u8>),
    Disk(PathBuf),
    Original(OriginalSource),
}

/// How a file of the output is read back: by the report's layout, the sheets written, the
/// canonical JSON written and the SHA-256 the manifest gives it, or the rows written. A source
/// file is checked in the package (RB-PKG-CONTENTS).
enum Reader {
    Report(Report),
    Workbook(Vec<WorkbookSheet>),
    Json(String, String),
    Rows(RowsFile),
    Original,
}

/// A file of the output as written (Written): its path in the package, its role, where its bytes
/// are, their size and SHA-256, and how it is read back.
struct Written {
    file: String,
    role: &'static str,
    bytes: Bytes,
    size: u64,
    sha256: String,
    reader: Reader,
}

impl Written {
    fn memory(file: &str, role: &'static str, bytes: Vec<u8>, reader: Reader) -> Written {
        Written {
            file: file.into(),
            role,
            size: bytes.len() as u64,
            sha256: sha256_hex(&bytes),
            bytes: Bytes::Memory(bytes),
            reader,
        }
    }

    fn disk(file: &str, role: &'static str, path: PathBuf, reader: Reader) -> Result<Written> {
        let (sha256, size) = file_sha256(&path)?;
        Ok(Written {
            file: file.into(),
            role,
            bytes: Bytes::Disk(path),
            size,
            sha256,
            reader,
        })
    }

    /// Reads the file back: from `at`, a copy taken from the package, or else as it was written.
    fn read(&self, at: Option<&Path>, file: &str, threads: usize) -> Result<Vec<Value>> {
        let path = at.or(match &self.bytes {
            Bytes::Disk(p) => Some(p.as_path()),
            _ => None,
        });
        let memory = match &self.bytes {
            Bytes::Memory(b) if at.is_none() => Some(b),
            _ => None,
        };
        Ok(match (&self.reader, path, memory) {
            (Reader::Report(report), _, Some(b)) => {
                crate::report::read_back_bytes(Ok(b.clone()), file, report)
            }
            (Reader::Report(report), Some(p), None) => crate::report::read_back(p, file, report),
            (Reader::Workbook(sheets), Some(p), _) => read_workbook_sheets(p, file, sheets, None),
            (Reader::Json(json, sha256), _, Some(b)) => read_json(b, file, json, sha256),
            (Reader::Json(json, sha256), Some(p), None) => {
                read_json(&std::fs::read(p)?, file, json, sha256)
            }
            (Reader::Rows(rows), Some(p), _) => rows.read_back(p, file, threads)?,
            _ => Vec::new(),
        })
    }

    fn entry(&self) -> Value {
        json!({ "path": self.file, "size": self.size, "sha256": self.sha256, "role": self.role })
    }

    /// Adds the file to the package; one that changed since it was written is not packaged.
    fn package(&self, zip: &mut ZipWriter) -> Result<()> {
        let mut none = |_: u64| {};
        let sha256 = match &self.bytes {
            Bytes::Memory(b) => return zip.add_bytes(&self.file, b),
            Bytes::Disk(p) | Bytes::Original(OriginalSource::File(p)) => {
                zip.add_file(&self.file, p, &mut none)?
            }
            Bytes::Original(OriginalSource::Entry {
                archive,
                offset,
                size,
            }) => zip.add_range(&self.file, archive, *offset, *size, &mut none)?,
        };
        if sha256 != self.sha256 {
            return Err(EngineError::internal(tx!(
                "{} changed while it was packaged.",
                self.file
            )));
        }
        Ok(())
    }
}

fn write_report(input: &MethaneInput, facts: &Facts) -> Written {
    let report = Report {
        layout: crate::pdf::layout_report(&report_doc(input, facts)),
        checksums: report_checksums(input, facts),
        named: METHANE_CHECKSUMS,
    };
    let bytes = crate::pdf::write_pdf(&report.layout);
    Written::memory(METHANE_REPORT_FILE, "report", bytes, Reader::Report(report))
}

/// The workbook, written in `dir`.
fn write_book(input: &MethaneInput, facts: &Facts, dir: &Path) -> Result<Written> {
    let sheets = workbook_sheets(input, facts);
    let path = dir.join(METHANE_WORKBOOK_FILE);
    write_workbook(input, &sheets, dir, &path)?;
    Written::disk(
        METHANE_WORKBOOK_FILE,
        "workbook",
        path,
        Reader::Workbook(sheets),
    )
}

/// A JSON file of the verifier package: `written`, a canonical JSON whose SHA-256 is `sha256`.
fn write_json(file: &str, role: &'static str, written: String, sha256: &str) -> Written {
    let bytes = written.clone().into_bytes();
    Written::memory(file, role, bytes, Reader::Json(written, sha256.into()))
}

/// The files of the output asked for, in the order the manifest lists them (writeOutput); the
/// workbook and the rows files are written in `dir`.
fn write_output(
    input: &MethaneInput,
    facts: &Facts,
    dir: &Path,
    cancel: &AtomicBool,
) -> Result<Vec<Written>> {
    match input.output.as_str() {
        "reconciliation-report" => return Ok(vec![write_report(input, facts)]),
        "ogmp-workbook" => return Ok(vec![write_book(input, facts, dir)?]),
        _ => {}
    }
    let Some(evidence) = &input.evidence else {
        return Err(EngineError::new(
            "INTERNAL",
            tx!("The verifier package was asked for without the rows behind it."),
            tx!("Report this problem; the export was not written."),
        ));
    };
    let r = &input.reconciliation;
    let technologies = Value::Array(input.technologies.clone());
    let mut out = vec![
        write_report(input, facts),
        write_book(input, facts, dir)?,
        write_json(
            METHANE_RECONCILIATION_FILE,
            "reconciliation",
            canonical_json(r),
            &facts.reconciliation_sha256,
        ),
        write_json(
            METHANE_TECHNOLOGIES_FILE,
            "technologies",
            canonical_json(&technologies),
            &facts.technologies_sha256,
        ),
    ];
    let rows = write_rows_files(
        &evidence.conn,
        list(&r["datasets"]),
        &evidence.rows,
        dir,
        cancel,
    )?;
    for f in rows {
        let (path, file) = (f.path.clone(), f.file.clone());
        out.push(Written::disk(&path, "rows", file, Reader::Rows(f))?);
    }
    for source in sources(&input.datasets) {
        if let Some((path, original)) = evidence.originals.get(&text(&source["fileId"])) {
            let size = match original {
                OriginalSource::File(p) => std::fs::metadata(p)?.len(),
                OriginalSource::Entry { size, .. } => *size,
            };
            out.push(Written {
                file: path.clone(),
                role: "original",
                bytes: Bytes::Original(original.clone()),
                size,
                sha256: hash_source(original)?,
                reader: Reader::Original,
            });
        }
    }
    Ok(out)
}

/// Builds, reads back, packages and verifies one methane output (buildMethaneExport). Progress
/// counts on from 1: the job reports the reconciliation, which comes first, as 0 of 5.
pub fn build(
    input: &MethaneInput,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(&Text, u64),
) -> Result<MethaneOutcome> {
    let step = |phase: Text, done: u64, progress: &mut dyn FnMut(&Text, u64)| -> Result<()> {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        progress(&phase, done);
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        Ok(())
    };
    let tmp = input.workdir.join(format!("export-{}", input.export_id));
    std::fs::create_dir_all(&tmp)?;
    let cleanup = scopeguard(tmp.clone());
    let threads = input.evidence.as_ref().map_or(1, |e| e.threads);

    step(tx!("Writing"), 1, progress)?;
    let facts = facts(input);
    let output = write_output(input, &facts, &tmp, cancel)?;

    step(tx!("Reading back"), 2, progress)?;
    let mut data_checks: Vec<Value> = Vec::new();
    for f in &output {
        data_checks.extend(f.read(None, &f.file, threads)?);
    }

    let r = &input.reconciliation;
    let audit_text: String = input
        .audit
        .iter()
        .map(|e| format!("{}\n", canonical_json(e)))
        .collect();
    let data_ok = !data_checks.is_empty() && data_checks.iter().all(|c| c["ok"] == true);
    let mut manifest = json!({
        "format": "tracewell-methane-export",
        "formatVersion": "0.1",
        "exportId": input.export_id,
        "createdAt": input.at,
        "appVersion": input.app_version,
        "owner": input.owner,
        "output": input.output,
        "project": input.project,
        "reconciliation": {
            "settings": r["settings"],
            "periodHours": r["periodHours"],
            "draws": r["draws"],
            "sites": list(&r["sites"]).len(),
            "compared": list(&r["sites"]).iter().filter(|s| s["status"] == "compared").count(),
            "investigations": input.investigations.len(),
            "sha256": facts.reconciliation_sha256,
        },
        "datasets": input.datasets,
        "technologies": {
            "library": input.library,
            "count": input.technologies.len(),
            "sha256": facts.technologies_sha256,
        },
        "rulePacks": r["coverage"]["packs"],
        "openWarnings": {
            "findings": facts.findings,
            "datasets": facts.unused,
            "sites": facts.uninvestigated.len(),
        },
        "validation": { "ok": data_ok, "checks": data_checks },
        "auditHead": input.audit_head,
        "files": [],
    });
    let output_files: Vec<Value> = output.iter().map(Written::entry).collect();
    let audit_file = file_entry("audit.jsonl", audit_text.as_bytes(), "audit");
    // The README lists the files beside it, so it is rendered from a manifest that lists them.
    let mut files = output_files.clone();
    files.push(audit_file.clone());
    manifest["files"] = Value::Array(files);
    let readme = render_readme(&manifest, input, &facts);
    let mut files = output_files;
    files.push(file_entry("README.txt", readme.as_bytes(), "readme"));
    files.push(audit_file);
    manifest["files"] = Value::Array(files);
    let manifest_text = format!("{}\n", canonical_json(&manifest));

    step(tx!("Packaging"), 3, progress)?;
    /// A package entry: bytes in memory, or a file of the output.
    enum Item<'a> {
        Bytes(&'a [u8]),
        Output(&'a Written),
    }
    let mut items: Vec<(String, Item)> = output
        .iter()
        .map(|f| (f.file.clone(), Item::Output(f)))
        .collect();
    items.push(("README.txt".into(), Item::Bytes(readme.as_bytes())));
    items.push((
        "manifest.json".into(),
        Item::Bytes(manifest_text.as_bytes()),
    ));
    items.push(("audit.jsonl".into(), Item::Bytes(audit_text.as_bytes())));
    let checksums: String = sorted_paths(
        items
            .iter()
            .map(|(p, item)| {
                let sha256 = match item {
                    Item::Bytes(b) => sha256_hex(b),
                    Item::Output(f) => f.sha256.clone(),
                };
                (p.clone(), sha256)
            })
            .collect(),
    )
    .iter()
    .map(|(p, s)| format!("{s}  {p}\n"))
    .collect();
    items.push(("CHECKSUMS.sha256".into(), Item::Bytes(checksums.as_bytes())));
    let package_name = format!("{}-{}.zip", safe_base(&input.base_name), input.export_id);
    let package_path = match &input.target {
        Some(p) => p.clone(),
        None => tmp.join(&package_name),
    };
    let mut zip = ZipWriter::create(&package_path)?;
    for (path, item) in sorted_paths(items) {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        match item {
            Item::Bytes(b) => zip.add_bytes(&path, b)?,
            Item::Output(f) => f.package(&mut zip)?,
        }
    }
    zip.finish()?;

    step(tx!("Verifying the package"), 4, progress)?;
    // Every file but the source files is read back again from a copy taken from the package.
    let reread: Vec<(&Written, PathBuf)> = output
        .iter()
        .filter(|f| !matches!(f.reader, Reader::Original))
        .enumerate()
        .map(|(k, f)| (f, tmp.join(format!("inside-{k}"))))
        .collect();
    let data: Vec<(String, PathBuf)> = reread
        .iter()
        .map(|(f, at)| (f.file.clone(), at.clone()))
        .collect();
    let package_checks = verify_package(&package_path, &manifest, &data)?;
    let mut inside: Vec<Value> = Vec::new();
    for (f, at) in &reread {
        if at.exists() {
            inside.extend(f.read(Some(at), &format!("package:{}", f.file), threads)?);
        }
    }
    let mut checks = list(&manifest["validation"]["checks"]).to_vec();
    checks.extend(package_checks);
    checks.extend(inside);
    let ok = checks.iter().all(|c| c["ok"] == true);
    progress(&tx!("Done"), 5);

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
        return Ok(MethaneOutcome {
            result,
            bytes: None,
            record: None,
        });
    }
    let record = json!({
        "exportId": input.export_id,
        "profile": input.output,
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
            let kept = input.workdir.join(&package_name);
            std::fs::rename(&package_path, &kept)?;
            result["path"] = json!(kept.to_string_lossy());
            None
        }
    };
    drop(cleanup);
    Ok(MethaneOutcome {
        result,
        bytes,
        record: Some(record),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_site_calls_for_an_investigation_as_the_typescript_engine_says() {
        let site = |agreement: Value,
                    status: &str,
                    measurements: u64,
                    non_detects: u64,
                    screening: u64| {
            json!({ "agreement": agreement, "status": status, "measurements": measurements, "nonDetects": non_detects, "screening": screening })
        };
        assert_eq!(
            investigation_triggers(&site(json!("higher"), "compared", 2, 0, 1)),
            ["measured-higher", "screening"]
        );
        assert_eq!(
            investigation_triggers(&site(json!("lower"), "compared", 2, 0, 0)),
            ["measured-lower"]
        );
        assert!(investigation_triggers(&site(json!("agree"), "compared", 2, 0, 0)).is_empty());
        // Detected but not in the inventory: only when a measurement found something.
        assert_eq!(
            investigation_triggers(&site(Value::Null, "not-in-inventory", 2, 1, 0)),
            ["not-in-inventory"]
        );
        assert!(investigation_triggers(&site(Value::Null, "not-in-inventory", 2, 2, 0)).is_empty());
    }

    #[test]
    fn the_decisions_are_the_methane_entries_and_the_reverts_of_them() {
        let e = |seq: u64, action: &str, target: Value| json!({ "seq": seq, "action": action, "target": target });
        let audit = [
            e(1, "project.create", json!({})),
            e(2, "dataset.methane", json!({ "datasetId": "d1" })),
            e(3, "step.apply", json!({ "datasetId": "d1" })),
            e(4, "entry.revert", json!({ "seq": 3 })),
            e(5, "entry.revert", json!({ "seq": 2 })),
            e(6, "project.reconciliation", json!({})),
            e(7, "entry.revert", json!({ "seq": 5 })),
        ];
        let seqs: Vec<u64> = decisions(&audit)
            .iter()
            .filter_map(|e| e["seq"].as_u64())
            .collect();
        assert_eq!(seqs, [2, 5, 6, 7]);
    }
}
