//! The OGMP 2.0 reconciliation workbook (export/methane-workbook.ts, FR-MET-12, SAD decision
//! D-40): the values a Level 5 report draws on, at full precision and with numbers stored as
//! numbers, with every checksum the report names, in the same sheets, rows and cells as the
//! TypeScript engine writes. Its read-back
//! compares every cell with what was written, with the same checks and messages
//! (readWorkbookSheets in export/readback.ts).

use crate::digest::Cell;
use crate::error::{EngineError, Result};
use crate::export::{check, text};
use crate::methane_export::{
    Facts, MethaneInput, agreement_word, cause_text, decisions, f64_of, list, note_text,
    run_condition_text, skip_text, status_text, triggers_text,
};
use crate::parse::{Kind, Raw};
use crate::tx;
use crate::xlsx::column_name;
use crate::xlsx::writer::{Column, SheetWriter, write_book};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// The workbook's file in the package (METHANE_WORKBOOK_FILE).
pub const METHANE_WORKBOOK_FILE: &str = "ogmp-reconciliation.xlsx";

/// A sheet of the workbook with its rows held, so that the read-back can compare every cell
/// (WorkbookSheet). A day is a Cell::Date; a time is a Cell::DateTimeText, as the log gives it.
pub struct WorkbookSheet {
    pub name: &'static str,
    pub columns: Vec<(&'static str, Kind)>,
    pub rows: Vec<Vec<Cell>>,
}

type Row = Vec<Cell>;

fn t(header: &'static str) -> (&'static str, Kind) {
    (header, Kind::String)
}

fn n(header: &'static str) -> (&'static str, Kind) {
    (header, Kind::Number)
}

fn c(header: &'static str) -> (&'static str, Kind) {
    (header, Kind::Integer)
}

fn txt(s: impl Into<String>) -> Cell {
    Cell::Text(s.into())
}

fn num(x: f64) -> Cell {
    Cell::Num(x)
}

/// A number, or an empty cell for null.
fn opt_num(v: &Value) -> Cell {
    v.as_f64().map_or(Cell::Null, Cell::Num)
}

/// A text, or an empty cell for null.
fn opt_text(v: &Value) -> Cell {
    if v.is_null() {
        Cell::Null
    } else {
        Cell::Text(text(v))
    }
}

/// A value, its low and its high, or three empty cells.
fn range(e: &Value) -> [Cell; 3] {
    if e.is_null() {
        [Cell::Null, Cell::Null, Cell::Null]
    } else {
        [
            num(f64_of(&e["value"])),
            num(f64_of(&e["low"])),
            num(f64_of(&e["high"])),
        ]
    }
}

/// Every empty text becomes an empty cell, which is how a workbook holds no text.
fn sheet(name: &'static str, columns: Vec<(&'static str, Kind)>, rows: Vec<Row>) -> WorkbookSheet {
    let rows = rows
        .into_iter()
        .map(|row| {
            row.into_iter()
                .map(|v| match v {
                    Cell::Text(s) if s.is_empty() => Cell::Null,
                    v => v,
                })
                .collect()
        })
        .collect();
    WorkbookSheet {
        name,
        columns,
        rows,
    }
}

fn summary(input: &MethaneInput, facts: &Facts) -> WorkbookSheet {
    let r = &input.reconciliation;
    let s = &r["settings"];
    let hours = f64_of(&r["periodHours"]);
    let tonnes = |x: &Value| num(f64_of(x) * hours / 1000.0);
    let mass = |e: &Value| [tonnes(&e["value"]), tonnes(&e["low"]), tonnes(&e["high"])];
    let sites = |status: &str| {
        list(&r["sites"])
            .iter()
            .filter(|x| x["status"] == status)
            .count() as f64
    };
    let fact = |item: &str, value: String| -> Row {
        vec![
            txt(item),
            txt(value),
            Cell::Null,
            Cell::Null,
            Cell::Null,
            Cell::Null,
        ]
    };
    let amount = |item: &str, value: f64, unit: Option<&str>| -> Row {
        vec![
            txt(item),
            Cell::Null,
            num(value),
            Cell::Null,
            Cell::Null,
            unit.map_or(Cell::Null, txt),
        ]
    };
    let three = |item: &str, label: Cell, cells: [Cell; 3], unit: Option<&str>| -> Row {
        let mut row = vec![txt(item), label];
        row.extend(cells);
        row.push(unit.map_or(Cell::Null, txt));
        row
    };
    let mut rows: Vec<Row> = vec![
        fact("Project", text(&input.project["name"])),
        fact("Project ID", text(&input.project["id"])),
        fact("Period, first day", text(&s["from"])),
        fact("Period, last day", text(&s["to"])),
        amount("Period", hours, Some("h")),
        amount("Sites", list(&r["sites"]).len() as f64, None),
        amount("Sites compared", sites("compared"), None),
        amount("Sites not measured", sites("not-measured"), None),
        amount(
            "Sites not in the inventory",
            sites("not-in-inventory"),
            None,
        ),
        amount("Sites with screening only", sites("screening-only"), None),
    ];
    let totals = &r["totals"];
    if totals.is_null() {
        rows.push(fact(
            "Totals",
            "No site was compared, so there are no totals.".into(),
        ));
    } else {
        let sensitivity = &totals["sensitivity"];
        let all = &sensitivity["operatingAllPeriod"];
        rows.push(amount(
            "Sites in the totals",
            f64_of(&totals["sites"]),
            None,
        ));
        rows.push(three(
            "Inventory",
            Cell::Null,
            range(&totals["inventory"]),
            Some("kg/h"),
        ));
        rows.push(three(
            "Measured",
            Cell::Null,
            range(&totals["measured"]),
            Some("kg/h"),
        ));
        rows.push(three(
            "Gap",
            txt(agreement_word(&totals["agreement"])),
            range(&totals["gap"]),
            Some("kg/h"),
        ));
        rows.push(if totals["ratio"].is_null() {
            fact("Ratio", "none: the inventory is not above zero".into())
        } else {
            three("Ratio", Cell::Null, range(&totals["ratio"]), None)
        });
        rows.push(three(
            "Inventory over the period",
            Cell::Null,
            mass(&totals["inventory"]),
            Some("t"),
        ));
        rows.push(three(
            "Measured over the period",
            Cell::Null,
            mass(&totals["measured"]),
            Some("t"),
        ));
        rows.push(three(
            "Gap over the period",
            Cell::Null,
            mass(&totals["gap"]),
            Some("t"),
        ));
        rows.push(amount(
            "Measured, non-detects at zero",
            f64_of(&sensitivity["nonDetectsAtZero"]),
            Some("kg/h"),
        ));
        rows.push(amount(
            "Measured, non-detects at the threshold",
            f64_of(&sensitivity["nonDetectsAtThreshold"]),
            Some("kg/h"),
        ));
        rows.push(if all.is_null() {
            fact(
                "Measured, operating all the period",
                "no operating data".into(),
            )
        } else {
            amount(
                "Measured, operating all the period",
                f64_of(all),
                Some("kg/h"),
            )
        });
    }
    let adjusted = &r["adjustedTotals"];
    if !adjusted.is_null() {
        rows.push(amount(
            "Sites after investigations",
            f64_of(&adjusted["sites"]),
            None,
        ));
        rows.push(three(
            "Inventory after investigations",
            Cell::Null,
            range(&adjusted["inventory"]),
            Some("kg/h"),
        ));
        rows.push(three(
            "Gap after investigations",
            txt(agreement_word(&adjusted["agreement"])),
            range(&adjusted["gap"]),
            Some("kg/h"),
        ));
        rows.push(if adjusted["ratio"].is_null() {
            fact(
                "Ratio after investigations",
                "none: the inventory is not above zero".into(),
            )
        } else {
            three(
                "Ratio after investigations",
                Cell::Null,
                range(&adjusted["ratio"]),
                None,
            )
        });
        rows.push(three(
            "Inventory after investigations over the period",
            Cell::Null,
            mass(&adjusted["inventory"]),
            Some("t"),
        ));
    }
    let packs: Vec<String> = list(&r["coverage"]["packs"])
        .iter()
        .map(|p| format!("{} {}", text(&p["id"]), text(&p["version"])))
        .collect();
    rows.extend([
        amount("Draws per rate", f64_of(&s["iterations"]), None),
        amount("Seed", f64_of(&s["seed"]), None),
        amount("Draws", f64_of(&r["draws"]), None),
        amount(
            "Default inventory uncertainty",
            f64_of(&s["inventoryUncertainty"]),
            Some("%"),
        ),
        amount("Investigations", input.investigations.len() as f64, None),
        amount(
            "Coverage rules",
            list(&r["coverage"]["checks"]).len() as f64,
            None,
        ),
        amount("Coverage findings", facts.findings as f64, None),
        amount("Datasets not used", facts.unused as f64, None),
        amount(
            "Sites to investigate",
            facts.uninvestigated.len() as f64,
            None,
        ),
        fact(
            "Reconciliation SHA-256",
            facts.reconciliation_sha256.clone(),
        ),
        fact("Technologies SHA-256", facts.technologies_sha256.clone()),
        fact("Built-in library", text(&input.library["version"])),
        fact("Built-in library SHA-256", text(&input.library["sha256"])),
        fact("Rule packs", packs.join(", ")),
        fact("Export", input.export_id.clone()),
        fact("Created", input.at.clone()),
        fact("Owner", input.owner.clone()),
        fact("Tracewell", input.app_version.clone()),
    ]);
    sheet(
        "Summary",
        vec![
            t("Item"),
            t("Text"),
            n("Value"),
            n("Low"),
            n("High"),
            t("Unit"),
        ],
        rows,
    )
}

fn sites(input: &MethaneInput, facts: &Facts) -> WorkbookSheet {
    let r = &input.reconciliation;
    let hours = f64_of(&r["periodHours"]);
    let tonnes = |e: &Value| {
        if e.is_null() {
            Cell::Null
        } else {
            num(f64_of(&e["value"]) * hours / 1000.0)
        }
    };
    let investigations: HashMap<&str, &Value> = input
        .investigations
        .iter()
        .map(|i| (i["site"].as_str().unwrap_or_default(), i))
        .collect();
    let why: HashMap<&str, String> = facts
        .uninvestigated
        .iter()
        .map(|(site, triggers)| (site.as_str(), triggers_text(triggers)))
        .collect();
    let rows = list(&r["sites"])
        .iter()
        .map(|x| {
            let site = text(&x["site"]);
            let found = investigations.get(site.as_str()).copied();
            let adjusted = &x["adjusted"];
            let sensitivity = &x["sensitivity"];
            let mut row: Row = vec![
                txt(site.clone()),
                txt(status_text(&x["status"])),
                if x["agreement"].is_null() {
                    Cell::Null
                } else {
                    txt(agreement_word(&x["agreement"]))
                },
            ];
            row.extend(range(&x["inventory"]));
            row.extend(range(&x["measured"]));
            row.extend(range(&x["gap"]));
            row.extend(range(&x["ratio"]));
            row.extend([
                tonnes(&x["inventory"]),
                tonnes(&x["measured"]),
                num(f64_of(&x["sources"])),
                num(f64_of(&x["visits"])),
                num(f64_of(&x["measurements"])),
                num(f64_of(&x["nonDetects"])),
                opt_num(&x["operatingHours"]),
                opt_num(&x["unknownHours"]),
                opt_num(&x["operatingFraction"]),
                num(f64_of(&x["screening"])),
                opt_num(&sensitivity["nonDetectsAtZero"]),
                opt_num(&sensitivity["nonDetectsAtThreshold"]),
                opt_num(&sensitivity["operatingAllPeriod"]),
                found.map_or(Cell::Null, |i| txt(cause_text(&text(&i["cause"])))),
                found.map_or(Cell::Null, |i| num(f64_of(&i["adjustment"]))),
                found.map_or(Cell::Null, |i| opt_num(&i["uncertainty"])),
            ]);
            row.extend(range(&adjusted["inventory"]));
            row.extend(range(&adjusted["gap"]));
            row.extend([
                if adjusted["agreement"].is_null() {
                    Cell::Null
                } else {
                    txt(agreement_word(&adjusted["agreement"]))
                },
                tonnes(&adjusted["inventory"]),
                why.get(site.as_str())
                    .map_or(Cell::Null, |w| txt(w.clone())),
            ]);
            row
        })
        .collect();
    sheet(
        "Sites",
        vec![
            t("Site"),
            t("Status"),
            t("Agreement"),
            n("Inventory [kg/h]"),
            n("Inventory low [kg/h]"),
            n("Inventory high [kg/h]"),
            n("Measured [kg/h]"),
            n("Measured low [kg/h]"),
            n("Measured high [kg/h]"),
            n("Gap [kg/h]"),
            n("Gap low [kg/h]"),
            n("Gap high [kg/h]"),
            n("Ratio"),
            n("Ratio low"),
            n("Ratio high"),
            n("Inventory over the period [t]"),
            n("Measured over the period [t]"),
            c("Sources"),
            c("Visits"),
            c("Measurements"),
            c("Non-detects"),
            n("Operating hours [h]"),
            n("Hours not known [h]"),
            n("Operating share"),
            c("Screening detections"),
            n("Measured, non-detects at zero [kg/h]"),
            n("Measured, non-detects at the threshold [kg/h]"),
            n("Measured, operating all the period [kg/h]"),
            t("Investigation"),
            n("Adjustment [kg/h]"),
            n("Adjustment uncertainty [%]"),
            n("Inventory after investigation [kg/h]"),
            n("Inventory after investigation low [kg/h]"),
            n("Inventory after investigation high [kg/h]"),
            n("Gap after investigation [kg/h]"),
            n("Gap after investigation low [kg/h]"),
            n("Gap after investigation high [kg/h]"),
            t("Agreement after investigation"),
            n("Inventory after investigation over the period [t]"),
            t("To investigate"),
        ],
        rows,
    )
}

fn visits(input: &MethaneInput) -> WorkbookSheet {
    let names: HashMap<String, String> = input
        .datasets
        .iter()
        .map(|d| (text(&d["id"]), text(&d["name"])))
        .collect();
    let rows = input
        .visits
        .iter()
        .map(|v| {
            vec![
                txt(v.site.clone()),
                txt(names
                    .get(&v.dataset_id)
                    .cloned()
                    .unwrap_or_else(|| v.dataset_id.clone())),
                txt(v.dataset_id.clone()),
                txt(v.technology.clone()),
                Cell::Date(v.day),
                num(v.rate),
                num(v.rows as f64),
                num(v.non_detects as f64),
            ]
        })
        .collect();
    sheet(
        "Visits",
        vec![
            t("Site"),
            t("Dataset"),
            t("Dataset ID"),
            t("Technology"),
            ("Day", Kind::Date),
            n("Rate [kg/h]"),
            c("Measurements"),
            c("Non-detects"),
        ],
        rows,
    )
}

fn investigations(input: &MethaneInput) -> WorkbookSheet {
    let rows = input
        .investigations
        .iter()
        .map(|i| {
            vec![
                opt_text(&i["site"]),
                txt(cause_text(&text(&i["cause"]))),
                num(f64_of(&i["adjustment"])),
                opt_num(&i["uncertainty"]),
                opt_text(&i["explanation"]),
            ]
        })
        .collect();
    sheet(
        "Investigations",
        vec![
            t("Site"),
            t("Cause"),
            n("Adjustment [kg/h]"),
            n("Adjustment uncertainty [%]"),
            t("Explanation"),
        ],
        rows,
    )
}

fn coverage(input: &MethaneInput) -> WorkbookSheet {
    let r = &input.reconciliation;
    let sha256: HashMap<&str, &Value> = list(&r["coverage"]["packs"])
        .iter()
        .map(|p| (p["id"].as_str().unwrap_or_default(), &p["sha256"]))
        .collect();
    let mut rows: Vec<Row> = Vec::new();
    for check in list(&r["coverage"]["checks"]) {
        let rule: Row = vec![
            opt_text(&check["packId"]),
            opt_text(&check["packVersion"]),
            sha256
                .get(check["packId"].as_str().unwrap_or_default())
                .map_or(Cell::Null, |s| opt_text(s)),
            opt_text(&check["ruleId"]),
            opt_text(&check["ruleVersion"]),
            opt_text(&check["severity"]),
            opt_text(&check["title"]),
            num(f64_of(&check["findingCount"])),
        ];
        let findings = list(&check["findings"]);
        if findings.is_empty() {
            let mut row = rule.clone();
            row.extend([Cell::Null, Cell::Null]);
            rows.push(row);
        }
        for f in findings {
            let mut row = rule.clone();
            row.push(if f["site"].is_null() {
                txt("all sites")
            } else {
                txt(text(&f["site"]))
            });
            row.push(opt_text(&f["message"]));
            rows.push(row);
        }
    }
    sheet(
        "Coverage",
        vec![
            t("Rule pack"),
            t("Pack version"),
            t("Pack SHA-256"),
            t("Rule"),
            t("Rule version"),
            t("Severity"),
            t("Title"),
            c("Findings"),
            t("Site"),
            t("Finding"),
        ],
        rows,
    )
}

fn datasets(input: &MethaneInput) -> WorkbookSheet {
    let none = Value::Null;
    let rows = list(&input.reconciliation["datasets"])
        .iter()
        .enumerate()
        .map(|(k, d)| {
            let m = input.datasets.get(k).unwrap_or(&none);
            let left_out: f64 = list(&d["skipped"]).iter().map(|x| f64_of(&x["rows"])).sum();
            let signal = &m["runSignal"];
            let (running, stopped) = if signal.is_null() {
                (Cell::Null, Cell::Null)
            } else {
                let (running, stopped) = run_condition_text(&signal["condition"]);
                (txt(running), txt(stopped))
            };
            vec![
                opt_text(&d["name"]),
                opt_text(&d["datasetId"]),
                opt_text(&d["kind"]),
                opt_text(&m["technology"]),
                opt_text(&signal["column"]),
                opt_text(&signal["time"]),
                opt_text(&signal["equipment"]),
                running,
                stopped,
                opt_text(&d["use"]),
                num(f64_of(&d["rows"])),
                num(f64_of(&d["counted"])),
                num(left_out),
                opt_text(&d["problem"]),
                opt_text(&m["source"]["name"]),
                opt_num(&m["source"]["size"]),
                opt_text(&m["source"]["fileId"]),
            ]
        })
        .collect();
    sheet(
        "Datasets",
        vec![
            t("Dataset"),
            t("Dataset ID"),
            t("Role"),
            t("Technology"),
            t("Run signal"),
            t("Times"),
            t("Equipment"),
            t("Running when"),
            t("Stopped when"),
            t("Used as"),
            c("Rows"),
            c("Counted"),
            c("Left out"),
            t("Not used because"),
            t("Source file"),
            c("Source size [bytes]"),
            t("Source SHA-256"),
        ],
        rows,
    )
}

fn left_out(input: &MethaneInput) -> WorkbookSheet {
    let mut rows: Vec<Row> = Vec::new();
    for d in list(&input.reconciliation["datasets"]) {
        for x in list(&d["skipped"]) {
            rows.push(vec![
                opt_text(&d["name"]),
                opt_text(&d["datasetId"]),
                txt("left out"),
                txt(skip_text(&text(&x["reason"]))),
                num(f64_of(&x["rows"])),
            ]);
        }
        for x in list(&d["notes"]) {
            rows.push(vec![
                opt_text(&d["name"]),
                opt_text(&d["datasetId"]),
                txt("noted"),
                txt(note_text(&text(&x["note"]))),
                num(f64_of(&x["rows"])),
            ]);
        }
    }
    sheet(
        "Left out and noted",
        vec![
            t("Dataset"),
            t("Dataset ID"),
            t("What"),
            t("Why"),
            c("Rows"),
        ],
        rows,
    )
}

fn technologies(input: &MethaneInput) -> WorkbookSheet {
    let used: HashSet<&str> = input
        .datasets
        .iter()
        .filter_map(|d| d["technology"].as_str())
        .collect();
    let rows = input
        .technologies
        .iter()
        .filter(|x| used.contains(x["id"].as_str().unwrap_or_default()))
        .map(|x| {
            let references: Vec<String> = list(&x["references"]).iter().map(text).collect();
            vec![
                opt_text(&x["id"]),
                opt_text(&x["name"]),
                opt_text(&x["platform"]),
                opt_text(&x["temporalCoverage"]),
                opt_text(&x["scale"]),
                opt_num(&x["detectionThreshold"]["low"]),
                opt_num(&x["detectionThreshold"]["high"]),
                opt_num(&x["quantificationUncertainty"]),
                x["siteLevel"].as_bool().map_or(Cell::Null, Cell::Bool),
                txt(references.join("; ")),
                opt_text(&x["note"]),
            ]
        })
        .collect();
    sheet(
        "Technologies",
        vec![
            t("Technology"),
            t("Name"),
            t("Platform"),
            t("Coverage"),
            t("Scale"),
            n("Threshold low [kg/h]"),
            n("Threshold high [kg/h]"),
            n("Uncertainty [%]"),
            ("Site-level", Kind::Boolean),
            t("References"),
            t("Note"),
        ],
        rows,
    )
}

fn decisions_sheet(input: &MethaneInput) -> WorkbookSheet {
    let rows = decisions(&input.audit)
        .into_iter()
        .map(|e| {
            let actor = &e["actor"];
            let user = actor["kind"] == "user";
            vec![
                num(f64_of(&e["seq"])),
                Cell::DateTimeText(text(&e["at"])),
                if user {
                    opt_text(&actor["name"])
                } else {
                    txt(format!("system: {}", text(&actor["component"])))
                },
                if user {
                    opt_text(&actor["role"])
                } else {
                    Cell::Null
                },
                opt_text(&e["action"]),
                opt_text(&e["reason"]),
            ]
        })
        .collect();
    sheet(
        "Decisions",
        vec![
            c("No."),
            ("Time", Kind::DateTime),
            t("By"),
            t("Role"),
            t("Action"),
            t("Reason"),
        ],
        rows,
    )
}

/// The workbook's sheets, in order (methaneWorkbookSheets).
pub fn workbook_sheets(input: &MethaneInput, facts: &Facts) -> Vec<WorkbookSheet> {
    vec![
        summary(input, facts),
        sites(input, facts),
        visits(input),
        investigations(input),
        coverage(input),
        datasets(input),
        left_out(input),
        technologies(input),
        decisions_sheet(input),
    ]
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

/// Writes the workbook to `out`, each sheet's rows first to a file in `dir` (methaneWorkbook):
/// every sheet's header frozen, with a filter over its rows.
pub fn write_workbook(
    input: &MethaneInput,
    sheets: &[WorkbookSheet],
    dir: &Path,
    out: &Path,
) -> Result<()> {
    write_sheets(
        sheets,
        dir,
        out,
        true,
        (
            &input.at,
            &input.owner,
            &format!("OGMP 2.0 reconciliation: {}", text(&input.project["name"])),
        ),
    )
}

/// Writes sheets to a workbook, each with a filter over its rows; `about` is its creation time,
/// its creator and its title.
fn write_sheets(
    sheets: &[WorkbookSheet],
    dir: &Path,
    out: &Path,
    freeze_header: bool,
    about: (&str, &str, &str),
) -> Result<()> {
    let mut done = Vec::with_capacity(sheets.len());
    for (k, s) in sheets.iter().enumerate() {
        let columns = s
            .columns
            .iter()
            .map(|(header, kind)| Column {
                header: (*header).to_string(),
                kind: *kind,
                width: None,
            })
            .collect();
        let mut w = SheetWriter::create(
            &dir.join(format!("workbook-sheet-{k}.xml")),
            s.name,
            columns,
            freeze_header,
            true,
        )?;
        for row in &s.rows {
            w.row(&row.iter().map(written).collect::<Result<Vec<_>>>()?)?;
        }
        done.push(w.finish()?);
    }
    let (created, creator, title) = about;
    write_book(out, &done, created, creator, Some(title))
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
        (Cell::DateTimeText(w), Raw::DateTime(r)) => w == r,
        _ => false,
    }
}

/// Reads back a workbook of typed sheets, each with its header frozen and a filter over its rows,
/// against the values written (readWorkbookSheets): the sheets in order, every cell stored as its
/// column's kind, and every value as written.
pub fn read_workbook_sheets(path: &Path, file: &str, sheets: &[WorkbookSheet]) -> Vec<Value> {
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
        if sheet.frozen != Some((1, 0)) {
            structure.push(format!(
                "the header of the {} sheet is not frozen at A2",
                s.name
            ));
        }
        let covered = sheet.auto_filter.is_some_and(|f| {
            f.sr == 0 && f.sc == 0 && f.ec as usize + 1 == width && f.er as usize == s.rows.len()
        });
        if !covered {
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
                if row.r as usize > s.rows.len() || cell.c as usize >= width {
                    stray += 1;
                } else {
                    at.insert((row.r as usize, cell.c as usize), cell);
                }
            }
        }
        if stray > 0 {
            structure.push(format!(
                "{stray} cells of the {} sheet lie outside its rows and columns",
                s.name
            ));
        }
        let place = |r: usize, c: usize| format!("{}!{}{}", s.name, column_name(c as u32), r + 1);
        for (c, (header, _)) in s.columns.iter().enumerate() {
            let same = at
                .get(&(0, c))
                .is_some_and(|cell| matches!(&cell.v, Raw::Text(t) if t == header));
            if !same {
                values.push(place(0, c));
            }
        }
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
                let kind = s.columns.get(c).map_or(Kind::String, |col| col.1);
                if !stored_as(kind, cell) {
                    types.push(place(i + 1, c));
                }
                if !same_value(v, &cell.v) {
                    values.push(place(i + 1, c));
                }
            }
        }
    }
    let listed = |refs: &[String]| {
        format!(
            "{}{}",
            refs[..refs.len().min(5)].join(", "),
            if refs.len() > 5 { ", …" } else { "" }
        )
    };
    checks.push(if structure.is_empty() {
        check(
            "RB-XLSX-STRUCTURE",
            true,
            format!(
                "Sheets {} in order, each with its header frozen at A2, a filter over its rows and no merged cells.",
                expected.join(", ")
            ),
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
    checks
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::time::days_from_civil;

    fn sheets() -> Vec<WorkbookSheet> {
        vec![
            WorkbookSheet {
                name: "Summary",
                columns: vec![t("Item"), n("Value")],
                rows: vec![
                    vec![txt("Sites"), num(4.0)],
                    vec![txt("Seed"), num(3.0)],
                    vec![txt("Note"), Cell::Null],
                ],
            },
            WorkbookSheet {
                name: "Visits",
                columns: vec![
                    t("Site"),
                    ("Day", Kind::Date),
                    n("Rate [kg/h]"),
                    c("Rows"),
                    ("Site-level", Kind::Boolean),
                    ("Time", Kind::DateTime),
                ],
                rows: vec![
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
            },
        ]
    }

    /// Writes the sheets to a workbook of their own and reads it back against the sheets given.
    fn read_back(
        name: &str,
        written: &[WorkbookSheet],
        freeze_header: bool,
        expected: &[WorkbookSheet],
    ) -> Vec<Value> {
        let dir =
            std::env::temp_dir().join(format!("tw-methane-workbook-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("w.xlsx");
        write_sheets(
            written,
            &dir,
            &path,
            freeze_header,
            ("2026-12-14T09:30:00.000Z", "Tess", "Test"),
        )
        .unwrap();
        let checks = read_workbook_sheets(&path, "w.xlsx", expected);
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
        let checks = read_back("same", &sheets(), true, &sheets());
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
            failed(&read_back("changed", &changed, true, &sheets())),
            [(
                "RB-XLSX-VALUES".to_string(),
                "Cells that do not read back as written: Visits!C2.".to_string()
            )]
        );
    }

    #[test]
    fn finds_numbers_written_as_text() {
        let mut as_text = sheets();
        as_text[0].columns[1] = t("Value");
        as_text[0].rows[0][1] = txt("4");
        as_text[0].rows[1][1] = txt("3");
        assert_eq!(
            failed(&read_back("text", &as_text, true, &sheets())),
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
        let missing = failed(&read_back("one", &one, true, &sheets()));
        assert_eq!(missing.len(), 1);
        assert_eq!(missing[0].0, "RB-XLSX-STRUCTURE");
        assert!(
            missing[0].1.starts_with(
                "Workbook structure problems: the sheets are Summary where Summary, Visits were written; the Visits sheet cannot be read: "
            ),
            "{}",
            missing[0].1
        );
        assert_eq!(
            failed(&read_back("unfrozen", &sheets(), false, &sheets())),
            [(
                "RB-XLSX-STRUCTURE".to_string(),
                "Workbook structure problems: the header of the Summary sheet is not frozen at A2; the header of the Visits sheet is not frozen at A2.".to_string()
            )]
        );
    }

    #[test]
    fn stops_at_a_file_that_is_not_a_workbook() {
        let dir =
            std::env::temp_dir().join(format!("tw-methane-workbook-{}-bytes", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("w.xlsx");
        std::fs::write(&path, [1u8, 2, 3]).unwrap();
        let checks = read_workbook_sheets(&path, "w.xlsx", &sheets());
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(checks.len(), 1);
        assert_eq!(checks[0]["id"], "RB-OPEN");
        assert_eq!(checks[0]["ok"], false);
    }
}
