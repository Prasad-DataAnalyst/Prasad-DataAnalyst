//! The PDF report profile (export/report.ts, and readPdfFile in export/readback.ts; SAD decision
//! D-25): the document of what the dataset is, where it came from, how it was checked and
//! changed, its columns with their digests, its issues and every entry of the audit log, built
//! from the same input as the package's other files, and the read-back of the file written.

use crate::canonical::{sha256_hex, stringify};
use crate::export::{ExportInput, check, registry_version, text};
use crate::pdf::{CONTENT_WIDTH, Column, Doc, Font, Info, Item, Layout, ReadText, Section, Table};
use crate::units::REGISTRY_JSON;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

/// The report as laid out, and the checksums it must name (RB-PDF-CONTENT).
pub struct Report {
    pub layout: Layout,
    pub checksums: Vec<String>,
    /// Whose checksums they are, as RB-PDF-CONTENT says when all are named (PdfReadOptions.named).
    pub named: &'static str,
}

/// Whose checksums a dataset's report names (readback.ts DATASET_CHECKSUMS).
pub const DATASET_CHECKSUMS: &str = "the data's, the sources', the rule packs' and the columns'";

/// A whole number as JavaScript writes it: 20, not 20.0.
fn int(v: &Value) -> String {
    if let Some(n) = v.as_i64() {
        return n.to_string();
    }
    match v.as_f64() {
        Some(f) if f.fract() == 0.0 && f.abs() < 9e15 => format!("{}", f as i64),
        Some(f) => f.to_string(),
        None => text(v),
    }
}

fn column(title: &str, width: i64, font: Font) -> Column {
    Column {
        title: title.into(),
        width,
        font,
    }
}

fn table(heading: &str, columns: Vec<Column>, rows: Vec<Vec<String>>, empty: &str) -> Section {
    Section {
        heading: heading.into(),
        paragraphs: Vec::new(),
        table: Some(Table {
            columns,
            header: true,
            rows,
            empty: empty.into(),
        }),
    }
}

/// The report's document (reportDoc), with `exported` the digest of each output column's values.
pub fn report_doc(input: &ExportInput, exported: &[String], view_digest: &str) -> Doc {
    let (mut errors, mut warnings, mut notes) = (0, 0, 0);
    for i in input.issues.iter().filter(|i| i["status"] != "resolved") {
        match i["severity"].as_str() {
            Some("error") => errors += 1,
            Some("warning") => warnings += 1,
            _ => notes += 1,
        }
    }
    let mut summary = vec![
        vec![
            "Dataset".into(),
            format!("{} ({})", input.dataset_name, input.dataset_id),
        ],
        vec!["Rows".into(), input.row_count.to_string()],
        vec!["Columns".into(), input.columns.len().to_string()],
        vec!["Excluded rows".into(), input.excluded_rows.to_string()],
        vec![
            "Open issues".into(),
            format!("errors {errors}, warnings {warnings}, notes {notes}"),
        ],
    ];
    if let Some(c) = crate::conventions::text(&input.conventions) {
        summary.push(vec!["Conventions".into(), c]);
    }
    if !input.sign_off.is_null() {
        summary.push(vec![
            "Sign-off".into(),
            crate::roles::sign_off_text(&input.sign_off),
        ]);
    }
    summary.push(vec![
        "Unit registry".into(),
        format!(
            "{}, SHA-256 {}",
            registry_version(),
            sha256_hex(REGISTRY_JSON.as_bytes())
        ),
    ]);
    summary.push(vec!["Data digest".into(), view_digest.into()]);
    let name_of = |id: Option<&str>| match id {
        None => "dataset".to_string(),
        Some(id) => input
            .columns
            .iter()
            .find(|c| c.id == id)
            .map_or_else(|| id.to_string(), |c| c.name.clone()),
    };
    let checksum = |title: &str| column(title, 276_000, Font::Mono);
    let regular = |title: &str, width: i64| column(title, width, Font::Regular);
    let project = format!(
        "Project {} ({})",
        text(&input.project["name"]),
        text(&input.project["id"])
    );
    Doc {
        title: format!("Data report: {}", input.dataset_name),
        subtitle: vec![
            project,
            format!(
                "Export {}, created {} by {} with Tracewell {}",
                input.export_id, input.at, input.owner, input.app_version
            ),
        ],
        notes: Vec::new(),
        exact_text: None,
        footer: format!("Tracewell export {}", input.export_id),
        sections: vec![
            Section {
                heading: "Summary".into(),
                paragraphs: Vec::new(),
                table: Some(Table {
                    columns: vec![
                        column("Item", 130_000, Font::Bold),
                        regular("Value", CONTENT_WIDTH - 130_000),
                    ],
                    header: false,
                    rows: summary,
                    empty: String::new(),
                }),
            },
            table(
                "Sources",
                vec![
                    regular("File", 173_276),
                    regular("Size (bytes)", 50_000),
                    checksum("SHA-256"),
                ],
                input
                    .sources
                    .iter()
                    .map(|s| vec![text(&s["name"]), int(&s["size"]), text(&s["fileId"])])
                    .collect(),
                "No source files.",
            ),
            table(
                "Rule packs",
                vec![
                    regular("Rule pack", 153_276),
                    regular("Version", 70_000),
                    checksum("SHA-256"),
                ],
                input
                    .rule_packs
                    .iter()
                    .map(|r| vec![text(&r["id"]), text(&r["version"]), text(&r["sha256"])])
                    .collect(),
                "No rule packs.",
            ),
            table(
                "Steps",
                vec![regular("No.", 30_000), regular("Step", 469_276)],
                input
                    .step_descriptions
                    .iter()
                    .enumerate()
                    .map(|(i, d)| vec![(i + 1).to_string(), d.clone()])
                    .collect(),
                "No steps: the output is the data as imported and reviewed.",
            ),
            table(
                "Assumptions",
                vec![
                    regular("Column", 120_000),
                    regular("Assumed", 150_000),
                    regular("Confidence", 60_000),
                    regular("Evidence", 169_276),
                ],
                input
                    .assumptions
                    .iter()
                    .map(|a| {
                        vec![
                            name_of(a["columnId"].as_str()),
                            format!("{} = {}", text(&a["property"]), stringify(&a["value"])),
                            text(&a["confidence"]),
                            text(&a["evidence"]),
                        ]
                    })
                    .collect(),
                "No assumptions.",
            ),
            table(
                "Columns",
                vec![
                    regular("Column", 163_276),
                    regular("Type", 60_000),
                    checksum("SHA-256 of the values"),
                ],
                input
                    .columns
                    .iter()
                    .zip(exported)
                    .map(|(c, d)| vec![c.header(), c.typ.clone(), d.clone()])
                    .collect(),
                "No columns.",
            ),
            table(
                "Issues",
                vec![
                    regular("Severity", 50_000),
                    regular("Rule", 80_000),
                    regular("Issue", 249_276),
                    regular("Open", 60_000),
                    regular("Status", 60_000),
                ],
                input
                    .issues
                    .iter()
                    .map(|i| {
                        vec![
                            text(&i["severity"]),
                            text(&i["ruleId"]),
                            format!("{}: {}", text(&i["title"]), text(&i["message"])),
                            format!(
                                "{} of {}",
                                int(&i["counts"]["open"]),
                                int(&i["counts"]["flagged"])
                            ),
                            text(&i["status"]).replacen('_', " ", 1),
                        ]
                    })
                    .collect(),
                "No issues: the checks found nothing to report.",
            ),
            table(
                "Decisions",
                vec![
                    regular("No.", 30_000),
                    regular("Time (UTC)", 84_000),
                    regular("By", 105_000),
                    regular("Action", 91_000),
                    regular("Reason", 189_276),
                ],
                input
                    .audit
                    .iter()
                    .map(|e| {
                        let actor = &e["actor"];
                        let by = if actor["kind"] == "user" {
                            format!("{} ({})", text(&actor["name"]), text(&actor["role"]))
                        } else {
                            format!("system: {}", text(&actor["component"]))
                        };
                        let at: String = text(&e["at"]).chars().take(19).collect();
                        vec![
                            int(&e["seq"]),
                            at.replacen('T', " ", 1),
                            by,
                            text(&e["action"]),
                            e["reason"].as_str().unwrap_or("").to_string(),
                        ]
                    })
                    .collect(),
                "No entries.",
            ),
            Section {
                heading: "About this report".into(),
                paragraphs: vec![
                    "Tracewell wrote this report from the dataset's output view and the project's audit log as they were when the export was made. \
                     It describes the data and does not hold it: the columns above are identified by the SHA-256 of their values, which every export of the same output carries too."
                        .into(),
                    "The package beside this report holds the complete record. manifest.json lists every file with its SHA-256, \
                     audit.jsonl holds the full history with each entry linked to the one before it by its hash, and issues.csv lists every issue. \
                     CHECKSUMS.sha256 verifies them all."
                        .into(),
                ],
                table: None,
            },
        ],
        info: Info {
            title: format!("Data report: {}", input.dataset_name),
            author: input.owner.clone(),
            subject: format!(
                "Tracewell export {} of dataset {}",
                input.export_id, input.dataset_id
            ),
            creator: format!("Tracewell Data Workbench {}", input.app_version),
            created: input.at.clone(),
        },
    }
}

/// The report laid out, with the checksums it must name: the data's, the sources', the rule
/// packs' and the columns' (reportChecksums).
pub fn report(input: &ExportInput, exported: &[String], view_digest: &str) -> Report {
    let mut checksums = vec![view_digest.to_string()];
    checksums.extend(input.sources.iter().map(|s| text(&s["fileId"])));
    checksums.extend(input.rule_packs.iter().map(|r| text(&r["sha256"])));
    checksums.extend(exported.iter().cloned());
    Report {
        layout: crate::pdf::layout_report(&report_doc(input, exported, view_digest)),
        checksums,
        named: DATASET_CHECKSUMS,
    }
}

/// Reads report.pdf back from its file (readPdfFile).
pub fn read_back(path: &Path, file: &str, report: &Report) -> Vec<Value> {
    read_back_bytes(std::fs::read(path).map_err(|e| e.to_string()), file, report)
}

/// Reads a report back (readPdfFile): RB-OPEN, RB-PDF-STRUCTURE, RB-PDF-TEXT, RB-PDF-CONTENT.
pub fn read_back_bytes(
    bytes: std::result::Result<Vec<u8>, String>,
    file: &str,
    report: &Report,
) -> Vec<Value> {
    let read = bytes.and_then(|bytes| crate::pdf::read_pdf(&bytes));
    let read = match read {
        Ok(r) => r,
        Err(e) => {
            return vec![check(
                "RB-OPEN",
                false,
                format!("The file does not open as a PDF: {e}"),
                Some(file),
            )];
        }
    };
    let layout = &report.layout;
    let pages = layout.pages.len();
    let mut checks = vec![check(
        "RB-OPEN",
        true,
        format!(
            "The file opens as a PDF {} document of {} pages.",
            read.version,
            read.pages.len()
        ),
        Some(file),
    )];

    let mut problems: Vec<String> = Vec::new();
    if read.pages.len() != pages {
        problems.push(format!(
            "it has {} pages where {pages} were laid out",
            read.pages.len()
        ));
    }
    let a4 = [0, 0, crate::pdf::PAGE_WIDTH, crate::pdf::PAGE_HEIGHT];
    if read.pages.iter().any(|p| p.media_box != a4) {
        problems.push("a page is not A4".into());
    }
    let fonts: BTreeMap<String, (String, String)> = crate::pdf::FONTS
        .iter()
        .map(|f| {
            (
                f.resource().to_string(),
                (f.base_font().to_string(), "WinAnsiEncoding".to_string()),
            )
        })
        .collect();
    if read.pages.iter().any(|p| p.fonts != fonts) {
        problems.push("a page does not use the three standard fonts in WinAnsiEncoding".into());
    }
    let info = &layout.info;
    for (key, value) in [
        ("Title", info.title.clone()),
        ("Author", info.author.clone()),
        ("Subject", info.subject.clone()),
        ("Creator", info.creator.clone()),
        ("CreationDate", crate::pdf::pdf_date(&info.created)),
    ] {
        if read.info.get(key) != Some(&value) {
            problems.push(format!("its {key} is not \"{value}\""));
        }
    }
    checks.push(check(
        "RB-PDF-STRUCTURE",
        problems.is_empty(),
        if problems.is_empty() {
            format!(
                "{pages} A4 pages in the standard fonts, with the title \"{}\".",
                info.title
            )
        } else {
            format!("The report's structure differs: {}.", problems.join("; "))
        },
        Some(file),
    ));

    let mut mismatch: Option<String> = None;
    let mut lines = 0;
    for (p, page) in layout.pages.iter().enumerate() {
        let expected: Vec<ReadText> = page
            .items
            .iter()
            .filter_map(|i| match i {
                Item::Text {
                    font,
                    size,
                    x,
                    y,
                    text,
                    ..
                } => Some(ReadText {
                    font: font.base_font().into(),
                    size: size * 1000,
                    x: *x,
                    y: *y,
                    text: text.clone(),
                }),
                Item::Rule { .. } => None,
            })
            .collect();
        let found = read.pages.get(p).map_or(&[][..], |r| &r.texts[..]);
        lines += expected.len();
        for k in 0..expected.len().max(found.len()) {
            if mismatch.is_some() {
                break;
            }
            if expected.get(k) != found.get(k) {
                let show =
                    |t: Option<&ReadText>| t.map_or("(nothing)".to_string(), |t| t.text.clone());
                mismatch = Some(format!(
                    "page {}, line {}: expected \"{}\", found \"{}\"",
                    p + 1,
                    k + 1,
                    show(expected.get(k)),
                    show(found.get(k))
                ));
            }
        }
    }
    checks.push(check(
        "RB-PDF-TEXT",
        mismatch.is_none(),
        match &mismatch {
            None => format!(
                "All {lines} lines read back as laid out, each in its font, size and place."
            ),
            Some(m) => format!("A line differs from the layout: {m}."),
        },
        Some(file),
    ));

    let shown: std::collections::HashSet<&str> = read
        .pages
        .iter()
        .flat_map(|p| p.texts.iter().map(|t| t.text.as_str()))
        .collect();
    let missing: Vec<&String> = report
        .checksums
        .iter()
        .filter(|c| !shown.contains(c.as_str()))
        .collect();
    let n = report.checksums.len();
    checks.push(check(
        "RB-PDF-CONTENT",
        missing.is_empty(),
        if missing.is_empty() {
            format!("The report names all {n} checksums: {}.", report.named)
        } else {
            format!(
                "{} of the {n} checksums are missing from the report, the first {}.",
                missing.len(),
                missing[0]
            )
        },
        Some(file),
    ));
    checks
}
