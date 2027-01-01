//! The emissions statement of one LNG cargo (SAD decision D-57), a document that can be sent on by
//! itself, as the TypeScript src/export/statement.ts sets it out: which cargo it is and who states
//! it, what was emitted until it was delivered, by stage of the chain and by source, where each
//! figure comes from, the factors and warming potentials that were followed, what is left out, the
//! values changed by hand and the files it all rests on. It holds nothing of the other cargoes.
//! Beside it, what the statements are called, what the package's manifest and README say of them,
//! and the read-back of their files.

use crate::canonical::{canonical_number, decimal_text, sha256_hex};
use crate::emission_data::{self as data, Factors};
use crate::emissions::{Figures, Gas, Place, STAGES, SourceFigures, Stage};
use crate::error::{EngineError, Result, Text};
use crate::export::{ExportInput, check, named_base, open_issues, registry_version, text};
use crate::pdf::{Doc, Info, Item, Section};
use crate::pdf_parts::{checksum, column, item_table, row, table};
use crate::report::Report;
use crate::statement::{CargoStatement, StatementData, figures_json};
use crate::tx;
use crate::units::REGISTRY_JSON;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

/// Whose checksums a statement names (STATEMENT_CHECKSUMS).
const STATEMENT_CHECKSUMS: &str =
    "the source files', the emission factors', the units', the rule packs' and the data's";

/// Why a dataset's steps make no emissions statement (statementPlan); None when they do.
pub fn refusal(steps: &[Value]) -> Option<(Text, Text)> {
    if !steps.iter().any(|s| s["kind"] == "cargo_emissions") {
        return Some((
            tx!(
                "An emissions statement needs a step that adds up what was emitted for each cargo."
            ),
            tx!("Add the step with Data › Emissions of LNG cargoes."),
        ));
    }
    resampled(steps)
}

/// Why the rows that the steps make are not cargoes: a resample makes them periods.
pub fn resampled(steps: &[Value]) -> Option<(Text, Text)> {
    let resample = steps.iter().find(|s| s["kind"] == "resample")?;
    Some((
        tx!("The output is resampled, so its rows are no longer cargoes."),
        tx!(
            "Remove step {} to state the emissions of the cargoes.",
            resample["id"].as_str().unwrap_or_default()
        ),
    ))
}

// ---------------------------------------------------------------------------------------------
// The names of things in the document

fn detail_name(detail: &str) -> &'static str {
    match detail {
        "vessel" => "Vessel",
        "imo_number" => "IMO number",
        "load_port" => "Load port",
        "loaded_on" => "Loaded on",
        "discharge_port" => "Discharge port",
        _ => "Delivered on",
    }
}

fn stage_name(stage: Stage) -> &'static str {
    match stage {
        Stage::Production => "Production and gathering",
        Stage::Transmission => "Transmission",
        Stage::Liquefaction => "Liquefaction, storage and loading",
        Stage::BeforeLoading => "Everything before the loading",
        Stage::Shipping => "Shipping",
    }
}

fn place_name(place: Place) -> &'static str {
    match place {
        Place::Ballast => "Ballast voyage",
        Place::Laden => "Laden voyage",
        Place::Voyage => "Both voyages",
        other => stage_name(other.stage()),
    }
}

fn gas_name(gas: Gas) -> &'static str {
    match gas {
        Gas::Co2 => "CO2",
        Gas::Ch4 => "Methane",
        Gas::N2o => "Nitrous oxide",
        Gas::Co2e => "CO2 equivalent",
        Gas::Ch4OfCo2e => "Methane that the CO2 equivalent already holds",
    }
}

/// Tonnes of CO₂ equivalent and of LNG, and shares in %, to the tenth; everything else here to
/// three digits.
fn tenth(x: f64) -> String {
    decimal_text(x, 1)
}

fn three(x: f64) -> String {
    decimal_text(x, 3)
}

fn four(x: f64) -> String {
    decimal_text(x, 4)
}

fn whole(x: f64) -> String {
    decimal_text(x, 0)
}

fn or_blank(x: Option<f64>, text: fn(f64) -> String) -> String {
    x.map_or_else(String::new, text)
}

fn percent(x: f64) -> String {
    format!("{} %", tenth(x))
}

// ---------------------------------------------------------------------------------------------
// The sources of the step

fn sources_of(step: &Value) -> &[Value] {
    step["sources"].as_array().map_or(&[], Vec::as_slice)
}

fn place_of(x: &Value) -> Place {
    Place::named(x["place"].as_str()).unwrap_or(Place::Voyage)
}

fn gas_of(x: &Value) -> Option<Gas> {
    Gas::named(x["gas"].as_str())
}

/// A name as it begins a cell (begun).
fn begun(name: &str) -> String {
    let mut chars = name.chars();
    chars.next().map_or_else(String::new, |first| {
        format!("{}{}", first.to_uppercase(), chars.as_str())
    })
}

/// A fuel the ship burned with the factors that count for it: two sources of one fuel may differ
/// in them (CountedFuel).
#[derive(PartialEq)]
struct CountedFuel {
    name: String,
    co2: f64,
    ch4: f64,
    n2o: f64,
    slip: f64,
    /// What the step gives in place of the table's factors.
    given: String,
}

/// The fuel of a source; None for a gas.
fn counted_fuel(x: &Value, step: &Value) -> Option<CountedFuel> {
    let id = x["fuel"].as_str()?;
    let table = step["factors"].as_str().and_then(data::table);
    let factors = table.and_then(|t| t.of(id)).unwrap_or(Factors {
        co2: 0.0,
        ch4: 0.0,
        n2o: 0.0,
        slip: 0.0,
    });
    let given: Vec<&str> = [("slip", "the share unburned"), ("co2", "the CO2 factor")]
        .into_iter()
        .filter(|(member, _)| x.get(member).is_some())
        .map(|(_, what)| what)
        .collect();
    Some(CountedFuel {
        name: begun(data::fuel(id).map_or(id, |f| &f.name)),
        co2: x["co2"].as_f64().unwrap_or(factors.co2),
        ch4: factors.ch4,
        n2o: factors.n2o,
        slip: x["slip"].as_f64().unwrap_or(factors.slip),
        given: if given.is_empty() {
            String::new()
        } else {
            format!("{}: own figure", given.join(" and "))
        },
    })
}

/// The fuels of the sources, each set of factors once, in the order of the sources (countedFuels).
fn counted_fuels(step: &Value) -> Vec<CountedFuel> {
    let mut seen: Vec<CountedFuel> = Vec::new();
    for fuel in sources_of(step)
        .iter()
        .filter_map(|x| counted_fuel(x, step))
    {
        if !seen.contains(&fuel) {
            seen.push(fuel);
        }
    }
    seen
}

/// What a source is, as the document names it (sourceName).
fn source_name(x: &Value, step: &Value) -> String {
    match counted_fuel(x, step) {
        Some(fuel) => fuel.name,
        None => gas_of(x).map_or("", gas_name).to_string(),
    }
}

/// A source's amount for the cargo, and the energy that a figure for each unit of energy is for
/// (amountText).
fn amount_text(x: &Value, stated: &SourceFigures) -> String {
    if stated.blank {
        return "none: the cell is empty".into();
    }
    let Some(energy) = stated.energy else {
        return format!("{} t", three(stated.amount));
    };
    let what = if gas_of(x) == Some(Gas::Co2e) {
        "kg CO2e"
    } else {
        "kg"
    };
    let which = if x["per"] == "leaving" {
        "that left the stage"
    } else {
        "delivered"
    };
    format!(
        "{} {what}/MMBtu of the {} MMBtu {which}",
        four(stated.amount),
        whole(energy)
    )
}

// ---------------------------------------------------------------------------------------------
// The sections of the document

fn cargo_rows(c: &CargoStatement, f: &Figures, data: &StatementData) -> Vec<Vec<String>> {
    let mut rows = vec![row("Cargo", c.cargo.clone())];
    for ((detail, _), said) in data.settings.details.iter().zip(&c.details) {
        let said = said.clone().unwrap_or_else(|| "not given".into());
        rows.push(row(detail_name(detail), said));
    }
    rows.push(row(
        "Energy delivered",
        format!("{} MMBtu by gross calorific value", whole(f.energy)),
    ));
    match f.mass {
        None => rows.push(row("LNG delivered", "not given")),
        Some(mass) => {
            rows.push(row("LNG delivered", format!("{} t", tenth(mass))));
            rows.push(row(
                "Gross calorific value",
                format!("{} MMBtu/t", three(f.energy / mass)),
            ));
        }
    }
    if let Some(loaded) = f.loaded {
        rows.push(row(
            "Energy loaded",
            format!("{} MMBtu by gross calorific value", whole(loaded)),
        ));
    }
    rows
}

fn total_rows(f: &Figures) -> Vec<Vec<String>> {
    let mut rows = vec![
        row("Total", format!("{} t CO2e", tenth(f.co2e))),
        row(
            "Intensity",
            format!("{} kg CO2e for each MMBtu delivered", three(f.intensity)),
        ),
    ];
    match f.ch4 {
        None => rows.push(row(
            "Methane",
            "not given: a source leaves open how much there was",
        )),
        Some(ch4) => {
            let share = f.ch4_share.map_or_else(String::new, |x| {
                format!(", {} % of the LNG delivered by mass", three(x))
            });
            rows.push(row(
                "Methane",
                format!("{} t CH4, which the total holds", three(ch4)),
            ));
            rows.push(row(
                "Methane intensity",
                format!(
                    "{} kg CH4 for each MMBtu delivered{share}",
                    or_blank(f.ch4_intensity, four)
                ),
            ));
        }
    }
    let secondary = match f.secondary {
        None => "nothing was emitted".to_string(),
        Some(0.0) => "none".to_string(),
        Some(x) => format!("{} of the total", percent(x)),
    };
    rows.push(row("Secondary data", secondary));
    rows
}

/// Every stage of the chain with what it emitted, those without a source too, and the total
/// (stageTable).
fn stage_table(f: &Figures, step: &Value) -> Section {
    let as_one = sources_of(step)
        .iter()
        .any(|x| place_of(x) == Place::BeforeLoading);
    let stated = |stage: Stage| f.stages.iter().find(|s| s.stage == stage);
    let listed = |stage: Stage| match stage {
        Stage::Shipping => true,
        Stage::BeforeLoading => as_one,
        _ => !as_one || stated(stage).is_some(),
    };
    let methane = |x: Option<f64>| x.map_or_else(|| "not given".to_string(), three);
    let mut rows: Vec<Vec<String>> = STAGES
        .iter()
        .filter(|(stage, _)| listed(*stage))
        .map(|(stage, _)| {
            let shrinkage = match stage {
                Stage::Transmission => f.transmission,
                Stage::Liquefaction => f.liquefaction,
                _ => None,
            };
            let name = stage_name(*stage).to_string();
            let used = or_blank(shrinkage, four);
            match stated(*stage) {
                None => vec![
                    name,
                    "not included".into(),
                    String::new(),
                    String::new(),
                    used,
                    String::new(),
                ],
                Some(x) => vec![
                    name,
                    tenth(x.co2e),
                    three(x.intensity),
                    methane(x.ch4),
                    used,
                    or_blank(x.secondary, percent),
                ],
            }
        })
        .collect();
    rows.push(vec![
        "Total".into(),
        tenth(f.co2e),
        three(f.intensity),
        methane(f.ch4),
        String::new(),
        or_blank(f.secondary, percent),
    ]);
    table(
        "By stage of the chain",
        vec![
            column("Stage", 149_276),
            column("t CO2e", 70_000),
            column("kg CO2e for each MMBtu delivered", 90_000),
            column("t CH4", 60_000),
            column("Shrinkage factor", 60_000),
            column("Secondary data", 70_000),
        ],
        rows,
        "",
        Vec::new(),
    )
}

fn source_table(f: &Figures, step: &Value) -> Section {
    let rows = f
        .sources
        .iter()
        .zip(sources_of(step))
        .enumerate()
        .map(|(i, (s, x))| {
            vec![
                (i + 1).to_string(),
                place_name(place_of(x)).into(),
                source_name(x, step),
                amount_text(x, s),
                or_blank(s.co2, tenth),
                or_blank(s.ch4, three),
                or_blank(s.n2o, three),
                s.co2e.map_or_else(|| "already counted".to_string(), tenth),
            ]
        })
        .collect();
    table(
        "What was burned and emitted",
        vec![
            column("No.", 22_000),
            column("Where", 90_000),
            column("What", 105_276),
            column("Amount", 104_000),
            column("t CO2", 46_000),
            column("t CH4", 42_000),
            column("t N2O", 40_000),
            column("t CO2e", 50_000),
        ],
        rows,
        "",
        Vec::new(),
    )
}

/// What each figure is read from: a column with its unit, or what was typed for every cargo
/// (originTable).
fn origin_table(data: &StatementData) -> Section {
    let step = &data.step;
    let header = |id: &Value| {
        let id = id.as_str().unwrap_or_default();
        data.headers.get(id).map_or(id, String::as_str).to_string()
    };
    let from = |x: &Value| match x.get("column") {
        Some(id) => header(id),
        None => {
            let value = canonical_number(x["value"].as_f64().unwrap_or_default());
            match x["unit"].as_str() {
                Some(unit) => format!("{value} {unit}, typed"),
                None => format!("{value}, typed"),
            }
        }
    };
    let read = |what: String, from: String| vec![what, from, String::new(), String::new()];
    let delivered = &step["delivered"];
    let mut rows = vec![read(
        "Energy delivered".into(),
        header(&delivered["energy"]),
    )];
    if let Some(mass) = delivered.get("mass") {
        rows.push(read("LNG delivered".into(), header(mass)));
    }
    if let Some(loaded) = step.get("loaded") {
        rows.push(read("Energy loaded".into(), header(loaded)));
    }
    for stage in ["transmission", "liquefaction"] {
        if let Some(x) = step["shrinkage"].get(stage) {
            rows.push(read(format!("Shrinkage, {stage}"), from(x)));
        }
    }
    for (i, x) in sources_of(step).iter().enumerate() {
        rows.push(vec![
            format!("No. {}", i + 1),
            from(&x["from"]),
            text(&x["data"]),
            x["note"].as_str().unwrap_or("not named").to_string(),
        ]);
    }
    table(
        "Where the figures come from",
        vec![
            column("Figure", 100_000),
            column("Read from", 150_000),
            column("Data", 55_000),
            column("Source", 194_276),
        ],
        rows,
        "",
        vec![
            "Primary data are of this cargo's own chain; a fuel that was measured stays primary with a default factor. \
             Secondary data stand for an industry, a region or a typical stage."
                .into(),
        ],
    )
}

/// The warming potentials that turned methane and nitrous oxide into CO₂ equivalent, and whose they
/// are (potentialsText).
fn potentials_text(step: &Value) -> String {
    let Some(potentials) = step.get("potentials") else {
        return "No warming potential was needed: all that counts was given as carbon dioxide or CO2 equivalent.".into();
    };
    let say = |ch4: f64, n2o: f64, whose: String| {
        format!(
            "A tonne of methane counts as {} t of CO2 and a tonne of nitrous oxide as {} t: {whose}",
            canonical_number(ch4),
            canonical_number(n2o)
        )
    };
    let Some(set) = potentials["set"].as_str() else {
        let typed = |gas: &str| potentials[gas].as_f64().unwrap_or_default();
        return say(
            typed("ch4"),
            typed("n2o"),
            "figures typed in the step.".into(),
        );
    };
    match data::potential_set(set) {
        Some(p) => say(
            p.potentials.ch4,
            p.potentials.n2o,
            format!("{} ({}).", p.name, p.source),
        ),
        None => say(0.0, 0.0, format!("{set} (source not known).")),
    }
}

fn factor_table(step: &Value) -> Section {
    let foreign = sources_of(step)
        .iter()
        .any(|x| gas_of(x) == Some(Gas::Co2e));
    let mut paragraphs = vec![
        format!(
            "The gases are carbon dioxide (CO2), methane (CH4) and nitrous oxide (N2O){}",
            if foreign {
                ", and whatever else the sources stated in CO2 equivalent hold, by potentials of their own."
            } else {
                "."
            }
        ),
        potentials_text(step),
    ];
    if let Some(named) = step["factors"].as_str().and_then(data::table) {
        paragraphs.push(format!(
            "The factors of the fuels are those of {}: {} \
             A factor counts for the fuel that burned, and the share that leaves unburned counts as methane.",
            named.name, named.source
        ));
    }
    let rows = counted_fuels(step)
        .into_iter()
        .map(|f| {
            let mut row = vec![f.name];
            row.extend([f.co2, f.ch4, f.n2o, f.slip].map(canonical_number));
            row.push(f.given);
            row
        })
        .collect();
    table(
        "Emission factors and warming potentials",
        vec![
            column("Fuel", 145_276),
            column("t CO2 per t burned", 62_000),
            column("t CH4 per t burned", 62_000),
            column("t N2O per t burned", 62_000),
            column("Unburned, % by mass", 62_000),
            column("In place of the table", 106_000),
        ],
        rows,
        "No fuel was counted.",
        paragraphs,
    )
}

/// What the statement does not count, so that no reader takes it for more than it is (leftOut).
fn left_out(step: &Value) -> Vec<String> {
    let sources = sources_of(step);
    let given = |place: Place| sources.iter().any(|x| place_of(x) == place);
    let mut out = Vec::new();
    let mut none = |name: &str| out.push(format!("{name}: no figure was given."));
    if !given(Place::BeforeLoading) {
        for place in [Place::Production, Place::Transmission, Place::Liquefaction] {
            if !given(place) {
                none(place_name(place));
            }
        }
    }
    if !sources.iter().any(|x| place_of(x).of_ship()) {
        none(stage_name(Stage::Shipping));
    } else if !given(Place::Voyage) {
        if !given(Place::Ballast) {
            none("The ballast voyage to the load port");
        }
        if !given(Place::Laden) {
            none("The laden voyage");
        }
    }
    let states = |place: Place, gas: Gas| {
        sources
            .iter()
            .any(|x| place_of(x) == place && gas_of(x) == Some(gas))
    };
    let mut open: Vec<Place> = Vec::new();
    for x in sources.iter().filter(|x| gas_of(x) == Some(Gas::Co2e)) {
        let place = place_of(x);
        if !states(place, Gas::Ch4OfCo2e) && !open.contains(&place) {
            open.push(place);
        }
    }
    out.extend(open.into_iter().map(|place| {
        format!(
            "{}: how much of the CO2 equivalent is methane was not given.",
            place_name(place)
        )
    }));
    if sources.iter().any(|x| x.get("fuel").is_some()) {
        out.push(
            "Making and supplying the fuel that the ship burned: its factors count what leaves the ship."
                .into(),
        );
    }
    out.push(
        "Regasification, distribution and use of the gas once the cargo was delivered.".into(),
    );
    out.push("Offsets and credits: none were counted.".into());
    out
}

// ---------------------------------------------------------------------------------------------
// The document

/// The statement of a cargo with its figures (statementDoc).
fn document(
    input: &ExportInput,
    data: &StatementData,
    cargo: &CargoStatement,
    figures: &Figures,
    view_digest: &str,
) -> Doc {
    let step = &data.step;
    let release = data::data();
    let title = format!("Emissions statement: LNG cargo {}", cargo.cargo);
    let mut notes = vec![
        "This statement works out the emissions of the cargo from the figures it lists. No independent party has verified it."
            .to_string(),
    ];
    if figures.gained {
        notes.push("By these figures more energy was delivered than was loaded.".into());
    }
    let mut record = vec![
        vec![
            "Emission factors".into(),
            release.version.clone(),
            release.sha256.clone(),
        ],
        vec![
            "Unit registry".into(),
            registry_version(),
            sha256_hex(REGISTRY_JSON.as_bytes()),
        ],
    ];
    record.extend(input.rule_packs.iter().map(|r| {
        vec![
            format!("Rule pack {}", text(&r["id"])),
            text(&r["version"]),
            text(&r["sha256"]),
        ]
    }));
    record.push(vec![
        "The dataset's output".into(),
        String::new(),
        view_digest.into(),
    ]);
    let open = open_issues(&input.issues);
    let mut said = vec![
        if input.sign_off.is_null() {
            "The dataset was not signed off in Tracewell.".to_string()
        } else {
            format!(
                "Sign-off of the dataset: {}.",
                crate::roles::sign_off_text(&input.sign_off)
            )
        },
        if input.rule_packs.is_empty() {
            "No rule pack has checked the dataset.".to_string()
        } else {
            format!(
                "Open issues of the dataset: errors {}, warnings {}, notes {}.",
                open["error"], open["warning"], open["note"]
            )
        },
    ];
    if let Some(c) = crate::conventions::text(&input.conventions) {
        said.push(format!("Conventions: {c}."));
    }
    let mut about: Vec<String> = Vec::new();
    if sources_of(step).iter().any(|x| x["per"] == "leaving") {
        about.push(
            "A figure for the energy that left a stage counts for the energy loaded, times the shrinkage factor of each stage after it: \
             the energy that goes into that stage for each unit that leaves it."
                .into(),
        );
    }
    about.push(
        "Every intensity is for the energy delivered, by gross calorific value, so those of the stages add up to the total."
            .into(),
    );
    about.push(
        "Figures are shown rounded, and totals are of the full values. The package that this statement was made in holds them in full in manifest.json, \
         and the project's history in audit.jsonl, each entry linked to the one before it by its hash. Its CHECKSUMS.sha256 verifies this file."
            .into(),
    );
    let paragraphs = |heading: &str, paragraphs: Vec<String>| Section {
        heading: heading.into(),
        paragraphs,
        table: None,
    };
    Doc {
        subtitle: vec![
            format!("Stated by {}", data.settings.reporter),
            format!(
                "Project {} ({}), dataset {} ({}), row {}",
                text(&input.project["name"]),
                text(&input.project["id"]),
                data.name,
                data.dataset_id,
                cargo.row + 1
            ),
            format!(
                "Export {}, created {} by {} with Tracewell {}",
                input.export_id, input.at, input.owner, input.app_version
            ),
        ],
        notes,
        exact_text: Some("manifest.json and audit.jsonl in the package".into()),
        footer: format!(
            "Tracewell export {}, cargo {}",
            input.export_id, cargo.cargo
        ),
        sections: vec![
            item_table("Cargo", cargo_rows(cargo, figures, data)),
            item_table(
                "Greenhouse gas emissions until delivery",
                total_rows(figures),
            ),
            stage_table(figures, step),
            source_table(figures, step),
            origin_table(data),
            factor_table(step),
            paragraphs("Not included", left_out(step)),
            table(
                "Values changed by hand",
                vec![
                    column("Column", 170_000),
                    column("Log entry", 60_000),
                    column("Reason", 269_276),
                ],
                cargo
                    .changes
                    .iter()
                    .map(|c| {
                        let reason = c.reason.clone().unwrap_or_default();
                        vec![c.column.clone(), c.seq.to_string(), reason]
                    })
                    .collect(),
                "No value behind this statement was changed by hand.",
                Vec::new(),
            ),
            table(
                "Steps behind the figures",
                vec![column("No.", 30_000), column("Step", 469_276)],
                data.steps
                    .iter()
                    .map(|i| {
                        let step = input.step_descriptions.get(*i).cloned();
                        vec![(i + 1).to_string(), step.unwrap_or_default()]
                    })
                    .collect(),
                "",
                Vec::new(),
            ),
            table(
                "Source files",
                vec![
                    column("File", 173_276),
                    column("Size (bytes)", 50_000),
                    checksum("SHA-256"),
                ],
                input
                    .sources
                    .iter()
                    .map(|s| vec![text(&s["name"]), text(&s["size"]), text(&s["fileId"])])
                    .collect(),
                "No source files.",
                Vec::new(),
            ),
            table(
                "Record",
                vec![
                    column("What", 153_276),
                    column("Version", 70_000),
                    checksum("SHA-256"),
                ],
                record,
                "",
                said,
            ),
            paragraphs("About this statement", about),
        ],
        info: Info {
            title: title.clone(),
            author: data.settings.reporter.clone(),
            subject: format!(
                "Tracewell export {} of dataset {}, row {}",
                input.export_id,
                data.dataset_id,
                cargo.row + 1
            ),
            creator: format!("Tracewell Data Workbench {}", input.app_version),
            created: input.at.clone(),
        },
        title,
    }
}

/// The checksums a statement must name, each on a line of its own (statementChecksums).
fn checksums(input: &ExportInput, view_digest: &str) -> Vec<String> {
    let mut out: Vec<String> = input.sources.iter().map(|s| text(&s["fileId"])).collect();
    out.push(data::data().sha256.clone());
    out.push(sha256_hex(REGISTRY_JSON.as_bytes()));
    out.extend(input.rule_packs.iter().map(|r| text(&r["sha256"])));
    out.push(view_digest.to_string());
    out
}

/// The statement of one cargo, laid out, and its file in the package.
pub struct Statement {
    pub file: String,
    pub report: Report,
}

fn not_worked_out() -> EngineError {
    EngineError::internal(tx!("The statements to export were not worked out."))
}

/// The cargoes with their figures, each with its file (statedOf): at least one, and none that lacks
/// a value, which the engine refuses before it exports them.
fn stated(data: &StatementData) -> Result<Vec<(String, &CargoStatement, &Figures)>> {
    let of: Option<Vec<(&CargoStatement, &Figures)>> = data
        .cargoes
        .iter()
        .map(|c| Some((c, c.stated.as_ref().ok()?)))
        .collect();
    let of = of.filter(|of| !of.is_empty()).ok_or_else(not_worked_out)?;
    Ok(file_names(&data.cargoes)
        .into_iter()
        .zip(of)
        .map(|(file, (cargo, figures))| (file, cargo, figures))
        .collect())
}

/// Every statement laid out, in the order of the cargoes.
pub fn statements(input: &ExportInput, view_digest: &str) -> Result<Vec<Statement>> {
    let data = input.statements.as_ref().ok_or_else(not_worked_out)?;
    let checksums = checksums(input, view_digest);
    Ok(stated(data)?
        .into_iter()
        .map(|(file, cargo, figures)| {
            let doc = document(input, data, cargo, figures, view_digest);
            Statement {
                file,
                report: Report {
                    layout: crate::pdf::layout_report(&doc),
                    checksums: checksums.clone(),
                    named: STATEMENT_CHECKSUMS,
                },
            }
        })
        .collect())
}

// ---------------------------------------------------------------------------------------------
// Names, manifest and README

/// The base name of a package of emissions statements (statementBaseName): of its one cargo, or of
/// its dataset for several.
pub fn statement_base(data: &StatementData) -> String {
    match &data.cargoes[..] {
        [only] => statement_name(&only.cargo),
        _ => named_base("", &data.name, " emissions statements"),
    }
}

/// What the statement of a cargo is called (statementName): a name of at most 200 bytes, which
/// leaves room for the rest in a file's.
fn statement_name(cargo: &str) -> String {
    named_base("Emissions statement ", cargo, "")
}

/// The names of the statements' files in the package, by cargo (statementFileNames). Where two
/// would be alike, which some file systems take for one file, each name holds its cargo's row.
pub fn file_names(cargoes: &[CargoStatement]) -> Vec<String> {
    let names: Vec<String> = cargoes.iter().map(|c| statement_name(&c.cargo)).collect();
    let apart: HashSet<String> = names
        .iter()
        .map(|n| n.nfc().collect::<String>().to_lowercase())
        .collect();
    let alike = apart.len() < names.len();
    names
        .into_iter()
        .zip(cargoes)
        .map(|(name, c)| {
            if alike {
                format!("{name} (row {}).pdf", c.row + 1)
            } else {
                format!("{name}.pdf")
            }
        })
        .collect()
}

/// The statements as an export's manifest records them, their figures in full
/// (ExportedStatements).
pub fn manifest(data: &StatementData) -> Result<Value> {
    let cargoes: Vec<Value> = stated(data)?
        .into_iter()
        .map(|(file, c, figures)| {
            json!({ "file": file, "row": c.row, "cargo": c.cargo, "figures": figures_json(figures) })
        })
        .collect();
    let all = data.json();
    Ok(json!({ "settings": all["settings"], "factors": all["factors"], "cargoes": cargoes }))
}

/// What the README says of the statements (statementReadme): whose they are, and each cargo's file
/// with its total.
pub fn readme(s: &Value) -> Vec<String> {
    let cargoes = s["cargoes"].as_array().map_or(&[][..], Vec::as_slice);
    let number = |v: &Value| v.as_f64().unwrap_or_default();
    let mut lines = vec![
        format!("EMISSIONS STATEMENTS ({})", cargoes.len()),
        format!(
            "  One PDF for each cargo, by step {}, stated by {}.",
            text(&s["settings"]["step"]),
            text(&s["settings"]["reporter"])
        ),
        "  Each can be sent on by itself and holds nothing of the other cargoes; this package holds them all."
            .into(),
        format!(
            "  Emission factors: {}  SHA-256 {}",
            text(&s["factors"]["version"]),
            text(&s["factors"]["sha256"])
        ),
    ];
    lines.extend(cargoes.iter().map(|c| {
        format!(
            "  {}: {}, row {}, {} t CO2e, {} kg CO2e/MMBtu",
            text(&c["file"]),
            text(&c["cargo"]),
            canonical_number(number(&c["row"]) + 1.0),
            tenth(number(&c["figures"]["co2e"])),
            three(number(&c["figures"]["intensity"]))
        )
    }));
    lines.push(
        "  No independent party has verified them. manifest.json holds their figures in full."
            .into(),
    );
    lines.push(String::new());
    lines
}

// ---------------------------------------------------------------------------------------------
// Read-back

/// Reads the statements back, each as a report's PDF is (readStatements), from the files that
/// `path` names. What holds for them all is said once; a check that fails names the statement it
/// failed for.
pub fn read_back(
    statements: &[Statement],
    path: &dyn Fn(&str) -> std::path::PathBuf,
    shown: &dyn Fn(&str) -> String,
) -> Vec<Value> {
    let read: Vec<Vec<Value>> = statements
        .iter()
        .map(|s| {
            let path: &Path = &path(&s.file);
            crate::report::read_back(path, &shown(&s.file), &s.report)
        })
        .collect();
    if let [only] = &read[..] {
        return only.clone();
    }
    let layouts = || statements.iter().map(|s| &s.report.layout);
    let pages: usize = layouts().map(|l| l.pages.len()).sum();
    let lines = layouts()
        .flat_map(|l| &l.pages)
        .flat_map(|p| &p.items)
        .filter(|i| matches!(i, Item::Text { .. }))
        .count();
    let named = statements.first().map_or(0, |s| s.report.checksums.len());
    let passed = [
        (
            "RB-OPEN",
            format!("Every statement opens as a PDF document; they have {pages} pages in all."),
        ),
        (
            "RB-PDF-STRUCTURE",
            "Each has A4 pages in the standard fonts and the title of its cargo.".to_string(),
        ),
        (
            "RB-PDF-TEXT",
            format!("All {lines} lines read back as laid out, each in its font, size and place."),
        ),
        (
            "RB-PDF-CONTENT",
            format!("Each names all {named} checksums: {STATEMENT_CHECKSUMS}."),
        ),
    ];
    let of_all = format!("{} statements", statements.len());
    let mut joined: Vec<Value> = passed
        .into_iter()
        .map(|(id, detail)| {
            let failed: Vec<&Value> = read
                .iter()
                .flatten()
                .filter(|c| c["id"] == id && c["ok"] != true)
                .collect();
            match failed.first() {
                None => check(id, true, detail, Some(&shown(&of_all))),
                Some(first) => {
                    let detail = format!(
                        "{} of the statements failed, the first: {}",
                        failed.len(),
                        text(&first["detail"])
                    );
                    check(id, false, detail, first["file"].as_str())
                }
            }
        })
        .collect();
    // Nothing is said of the pages of statements when one of them has none that can be read.
    if joined[0]["ok"] != true {
        joined.truncate(1);
    }
    joined
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::statement::Lacking;

    fn cargo(name: &str, row: u64) -> CargoStatement {
        CargoStatement {
            row,
            cargo: name.into(),
            details: Vec::new(),
            changes: Vec::new(),
            stated: Err(Lacking::value("Gas laden")),
        }
    }

    #[test]
    fn files_are_named_by_their_cargoes_and_by_their_rows_where_names_would_be_one_file() {
        let names = |cargoes: &[&str]| {
            let rows = (0..).step_by(2);
            let cargoes: Vec<CargoStatement> =
                cargoes.iter().zip(rows).map(|(c, r)| cargo(c, r)).collect();
            file_names(&cargoes)
        };
        assert_eq!(
            names(&["L-101", "2026/11: \"A\"", "..."]),
            [
                "Emissions statement L-101.pdf",
                "Emissions statement 2026_11_ _A_.pdf",
                "Emissions statement export.pdf",
            ]
        );
        for (first, other) in [("L-101", "l-101"), ("\u{C9}1", "E\u{301}1"), ("A", " A ")] {
            let of =
                |name: &str, row| format!("Emissions statement {} (row {row}).pdf", name.trim());
            assert_eq!(
                names(&[first, other, "X"]),
                [of(first, 1), of(other, 3), of("X", 5)]
            );
        }
        // A file's name takes at most 255 bytes on many systems: a long name is cut, which may make
        // two alike.
        let long = "\u{8239}".repeat(80);
        let cut = names(&[&format!("{long}1"), &format!("{long}2")]);
        let kept = "\u{8239}".repeat(60);
        assert_eq!(
            cut,
            [1, 3].map(|row| format!("Emissions statement {kept} (row {row}).pdf"))
        );
        assert!(cut[0].len() < 255);
    }
}
