//! The OGMP 2.0 reconciliation workbook (export/methane-workbook.ts, FR-MET-12, SAD decision
//! D-40): the values a Level 5 report draws on, at full precision and with numbers stored as
//! numbers, with every checksum the report names, in the same sheets, rows and cells as the
//! TypeScript engine writes. workbook.rs writes them and reads them back.

use crate::digest::Cell;
use crate::error::Result;
use crate::export::text;
use crate::methane_export::{
    Facts, MethaneInput, agreement_word, cause_text, decisions, f64_of, list, note_text,
    run_condition_text, skip_text, status_text, triggers_text,
};
use crate::parse::Kind;
use crate::workbook::{WorkbookSheet, write_sheets};
use crate::xlsx::writer::{Column, Layout};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// The workbook's file in the package (METHANE_WORKBOOK_FILE).
pub const METHANE_WORKBOOK_FILE: &str = "ogmp-reconciliation.xlsx";

type Row = Vec<Cell>;

fn t(header: &str) -> Column {
    Column::new(header, Kind::String)
}

fn n(header: &str) -> Column {
    Column::new(header, Kind::Number)
}

fn c(header: &str) -> Column {
    Column::new(header, Kind::Integer)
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
fn sheet(name: &'static str, columns: Vec<Column>, rows: Vec<Row>) -> WorkbookSheet {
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
        formats: None,
        layout: Layout::TABLE,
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
            Column::new("Day", Kind::Date),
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
            Column::new("Site-level", Kind::Boolean),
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
            Column::new("Time", Kind::DateTime),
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
        (
            &input.at,
            &input.owner,
            &format!("OGMP 2.0 reconciliation: {}", text(&input.project["name"])),
        ),
    )
}
