//! Gas properties (SAD decision D-53), as the TypeScript src/steps/gas.ts: columns of the calorific
//! value, the density, the Wobbe index and what they are made from, calculated for each row from
//! the gas's composition by ISO 6976:2016 (gas.rs). A working step, as a calculation is. The
//! composition is read only as mole fractions: a column whose name or header states mass fractions
//! is refused, and one that states volume fractions is read as mole fractions and named in what
//! the step says of its rows. The reference temperatures are the user's choice and must be the
//! ones the dataset works to, where its conventions set them (FR-CNV-03). The checks run in the
//! same order with the same messages.

use crate::canonical::{canonical_number, js_round};
use crate::checks::type_text;
use crate::conventions::{
    COMBUSTION_TEMPERATURES, METERING_TEMPERATURES, reference_temperature_text,
};
use crate::error::{EngineError, Result, Text};
use crate::gas::{BLANKS, KIND, PROPERTIES, SHARE_UNITS, data};
use crate::import::quote_ident;
use crate::parse::Kind;
use crate::resample::js_json;
use crate::steps::{Derived, StageColumn, derived_id, double, user_detection_of};
use crate::tx;
use crate::units::{get_unit, js_trim};
use duckdb::Connection;
use serde_json::{Map, Value, json};

/// The most that a composition's total may be allowed to differ from 100 %, in mol%
/// (MAX_GAS_TOLERANCE).
const MAX_TOLERANCE: u32 = 5;

/// A column of the composition: its component's place in the data, and its unit's in SHARE_UNITS.
struct Source {
    column: StageColumn,
    component: usize,
    unit: usize,
}

/// What the step needs: its component columns, and the method's settings.
pub struct Plan {
    sources: Vec<Source>,
    /// The names of the columns that state volume fractions.
    by_volume: Vec<String>,
    combustion: f64,
    metering: f64,
    tolerance: f64,
}

fn invalid(message: impl Into<Text>, fix: impl Into<Text>) -> EngineError {
    EngineError::invalid(message, fix)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Basis {
    Mole,
    Mass,
    Volume,
}

const MOLE_WORDS: &str =
    "mol mole moles molar mol% mole% %mol %mole mol/mol mole/mole molpct molfrac";
const MASS_WORDS: &str = "mass mass% %mass masspct weight weight% %weight wt wt% %wt wtpct w% %w w/w %w/w wt/wt m/m g/g kg/kg mg/kg ppmw ppmm";
const VOLUME_WORDS: &str =
    "vol vol% %vol volpct volume volume% %volume v% %v v/v %v/v vol/vol l/l m3/m3 ppmv";

/// What a text such as a header says a gas's fractions are of: the mole, the mass or the volume;
/// None when it does not say (statedBasis). It is read word by word, where letters, digits, % and /
/// make a word, and a w, m or v alone counts after ppm or %.
pub fn stated_basis(text: &str) -> Option<Basis> {
    let plain: String = text
        .chars()
        .map(|c| match c.to_ascii_lowercase() {
            c @ ('a'..='z' | '0'..='9' | '%' | '/') => c,
            _ => ' ',
        })
        .collect();
    let words: Vec<&str> = plain.split_ascii_whitespace().collect();
    let any = |list: &str| words.iter().any(|w| list.split(' ').any(|x| x == *w));
    let after = |letters: &str| {
        words
            .windows(2)
            .any(|w| letters.contains(w[1]) && (w[0] == "ppm" || w[0] == "%"))
    };
    if any(MOLE_WORDS) {
        Some(Basis::Mole)
    } else if any(MASS_WORDS) || after("wm") {
        Some(Basis::Mass)
    } else if any(VOLUME_WORDS) || after("v") {
        Some(Basis::Volume)
    } else {
        None
    }
}

/// What a column's fractions are of: as its name says, which a user may have corrected, or else
/// its header (basisOf).
fn basis_of(c: &StageColumn) -> Option<Basis> {
    stated_basis(c.name()).or_else(|| {
        let header: Vec<&str> = c.schema["sourceHeader"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        stated_basis(&header.join(" "))
    })
}

/// The unit of a property's values, volumes metered at `metering` °C (gasPropertyUnit): at 60 °F
/// those its contracts use; None for a property without a unit.
fn property_unit(property: &str, metering: f64) -> Option<&'static str> {
    let by_volume = if metering == 0.0 {
        ("MJ/Nm3", "kg/Nm3")
    } else if metering == 15.55 {
        ("Btu/scf", "lb/scf")
    } else if metering == 20.0 {
        ("MJ/m3_20C", "kg/m3_20C")
    } else {
        ("MJ/Sm3", "kg/Sm3")
    };
    match property {
        "total" => Some("%"),
        "molar_mass" => Some("kg/kmol"),
        "gross_molar" | "net_molar" => Some("kJ/mol"),
        "gross_mass" | "net_mass" => Some("MJ/kg"),
        "gross_volume" | "net_volume" | "gross_wobbe" | "net_wobbe" => Some(by_volume.0),
        "density" => Some(by_volume.1),
        _ => None,
    }
}

/// The column ID of a gas property's column (gasColumnId): the first component's column, and its
/// name.
pub fn column_id(first: &str, name: &str) -> String {
    derived_id(first, &format!("gas_{name}"))
}

/// The columns a step's components are in, in its order.
pub fn columns(step: &Value) -> Vec<String> {
    step["components"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| c["column"].as_str().map(String::from))
        .collect()
}

/// The properties a step calculates, each with the name of its column.
fn properties(step: &Value) -> Vec<(&str, &str)> {
    step["columns"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| Some((c["property"].as_str()?, js_trim(c["name"].as_str()?))))
        .collect()
}

/// The first component's column, and the ID of the first property's column: what a preview shows.
pub fn first_of(step: &Value) -> (String, String) {
    let first = columns(step).into_iter().next().unwrap_or_default();
    let name = properties(step).first().map_or("", |(_, name)| name);
    let id = column_id(&first, name);
    (first, id)
}

/// The list in `step[key]` when each of its items holds both members as text.
fn listed<'a>(step: &'a Value, key: &str, members: [&str; 2]) -> Option<&'a Vec<Value>> {
    step[key].as_array().filter(|items| {
        items
            .iter()
            .all(|i| members.iter().all(|m| i[*m].is_string()))
    })
}

/// The component columns of a step in its order, checked against the working view so far
/// (gasSources).
fn sources(step: &Value, cols: &[StageColumn]) -> Result<(Vec<Source>, Vec<String>)> {
    let Some(components) = listed(step, "components", ["component", "column"]) else {
        return Err(invalid(
            tx!("The composition is not a list of columns and their components."),
            tx!("Give each column of the composition its component."),
        ));
    };
    if components.is_empty() {
        return Err(invalid(
            tx!("The step names no column of the composition."),
            tx!("Give at least one column its component."),
        ));
    }
    let place = |unit: &str| SHARE_UNITS.iter().position(|u| *u == unit);
    let given = step.get("unit");
    let stated = given.and_then(Value::as_str).and_then(place);
    if given.is_some() && stated.is_none() {
        return Err(invalid(
            tx!(
                "The unit of the columns without one is given as {}, which is not %, fraction or ppm.",
                js_json(given)
            ),
            tx!("Choose %, fraction or ppm."),
        ));
    }
    let mut out: Vec<Source> = Vec::new();
    let mut by_volume = Vec::new();
    let mut without = false;
    for c in components {
        let id = c["component"].as_str().unwrap_or_default();
        let Some(component) = data().components.iter().position(|x| x.id == id) else {
            return Err(invalid(
                tx!(
                    "There is no component {} in the data of {}.",
                    id,
                    data().standard
                ),
                tx!("Choose a listed component."),
            ));
        };
        let column = c["column"].as_str().unwrap_or_default();
        let Some(c) = cols.iter().find(|x| x.id() == column) else {
            return Err(EngineError::not_found(
                tx!("There is no column {} at this step.", column),
                tx!("Choose a listed column."),
            ));
        };
        if c.typ() != "number" && c.typ() != "integer" {
            return Err(invalid(
                tx!(
                    "{} holds {} values, and a composition is made of numbers.",
                    c.name(),
                    type_text(c.typ())
                ),
                tx!("Choose a number column, or change the column type first."),
            ));
        }
        if out.iter().any(|x| x.column.id() == c.id()) {
            return Err(invalid(
                tx!("{} is given a component twice.", c.name()),
                tx!("Give each column one component."),
            ));
        }
        let basis = basis_of(c);
        if basis == Some(Basis::Mass) {
            return Err(invalid(
                tx!(
                    "{} states mass fractions, and the properties are calculated from mole fractions.",
                    c.name()
                ),
                tx!(
                    "Choose columns of mole fractions. If the header is wrong, rename the column so that its name says mol%."
                ),
            ));
        }
        let unit = match (c.schema["unit"]["value"].as_str(), stated) {
            (Some(unit), _) => place(unit).ok_or_else(|| {
                invalid(
                    tx!(
                        "{} is in {}, which is not a unit of mole fractions.",
                        c.name(),
                        unit
                    ),
                    tx!("Choose a column in %, fraction or ppm, or correct its unit first."),
                )
            })?,
            (None, Some(stated)) => {
                without = true;
                stated
            }
            (None, None) => {
                return Err(invalid(
                    tx!(
                        "{} has no unit, and the step does not say what the columns without one hold.",
                        c.name()
                    ),
                    tx!("Say whether they hold %, fraction or ppm, or set the column unit first."),
                ));
            }
        };
        if basis == Some(Basis::Volume) {
            by_volume.push(c.name().to_string());
        }
        out.push(Source {
            column: c.clone(),
            component,
            unit,
        });
    }
    if given.is_some() && !without {
        return Err(invalid(
            tx!(
                "Every column of the composition has a unit, so the step cannot give one for those without."
            ),
            tx!("Leave the unit out."),
        ));
    }
    Ok((out, by_volume))
}

/// Checks the columns a step adds: their properties, names and IDs (checkColumns).
fn check_columns(step: &Value, cols: &[StageColumn], first: &str) -> Result<()> {
    let Some(columns) = listed(step, "columns", ["property", "name"]) else {
        return Err(invalid(
            tx!("The new columns are not a list of properties and names."),
            tx!("Choose the properties to calculate, and name the column of each."),
        ));
    };
    if columns.is_empty() {
        return Err(invalid(
            tx!("The step calculates no property."),
            tx!("Choose at least one property."),
        ));
    }
    let mut made: Vec<(&str, &str, String)> = Vec::new();
    for (property, name) in properties(step) {
        if !PROPERTIES.contains(&property) {
            return Err(invalid(
                tx!("There is no gas property {}.", property),
                tx!("Choose a listed property."),
            ));
        }
        if name.is_empty() {
            return Err(invalid(
                tx!("One of the new columns has no name."),
                tx!("Type a name for each new column."),
            ));
        }
        if cols.iter().any(|c| c.name() == name) {
            return Err(invalid(
                tx!("There is already a column named {}.", name),
                tx!("Choose another name."),
            ));
        }
        if made.iter().any(|(_, n, _)| *n == name) {
            return Err(invalid(
                tx!("Two of the new columns are named {}.", name),
                tx!("Give each new column its own name."),
            ));
        }
        if let Some((_, same, _)) = made.iter().find(|(p, _, _)| *p == property) {
            return Err(invalid(
                tx!("{} and {} would hold the same property.", same, name),
                tx!("Calculate each property in one column."),
            ));
        }
        let id = column_id(first, name);
        let other = cols
            .iter()
            .find(|c| c.id() == id)
            .map(StageColumn::name)
            .or_else(|| made.iter().find(|(_, _, i)| *i == id).map(|(_, n, _)| *n));
        if let Some(other) = other {
            return Err(invalid(
                tx!("{} would have the same column ID as {}.", name, other),
                tx!("Choose another name."),
            ));
        }
        made.push((property, name, id));
    }
    Ok(())
}

/// One of the standard's reference temperatures, as the step gives it.
fn temperature(
    step: &Value,
    key: &str,
    choices: &[f64],
    refused: fn(String, String) -> Text,
) -> Result<f64> {
    let given = step.get(key);
    given
        .and_then(Value::as_f64)
        .filter(|t| choices.contains(t))
        .ok_or_else(|| {
            let choices: Vec<String> = choices.iter().map(|t| canonical_number(*t)).collect();
            invalid(
                refused(js_json(given), choices.join(", ")),
                tx!(
                    "Choose a reference temperature that {} lists.",
                    data().standard
                ),
            )
        })
}

/// Checks a gas-properties step against the working view so far (gasPlanFor).
pub fn plan(step: &Value, cols: &[StageColumn]) -> Result<Plan> {
    let (sources, by_volume) = sources(step, cols)?;
    let combustion = temperature(
        step,
        "combustionTemperature",
        &COMBUSTION_TEMPERATURES,
        |given, choices| {
            tx!(
                "The combustion reference temperature {} is not one of {}.",
                given,
                choices
            )
        },
    )?;
    let metering = temperature(
        step,
        "meteringTemperature",
        &METERING_TEMPERATURES,
        |given, choices| {
            tx!(
                "The metering reference temperature {} is not one of {}.",
                given,
                choices
            )
        },
    )?;
    let tolerance = step["tolerance"]
        .as_f64()
        .filter(|t| (0.0..=f64::from(MAX_TOLERANCE)).contains(t))
        .ok_or_else(|| {
            invalid(
                tx!(
                    "The tolerance of the total is not a number from 0 to {}.",
                    MAX_TOLERANCE
                ),
                tx!("Type how many mol% a total may differ from 100 %, such as 1."),
            )
        })?;
    check_columns(step, cols, sources[0].column.id())?;
    Ok(Plan {
        sources,
        by_volume,
        combustion,
        metering,
        tolerance,
    })
}

/// A reference temperature of a step that the conventions set otherwise (GasConventionClash).
pub struct Clash {
    pub combustion: bool,
    pub step: f64,
    pub convention: f64,
}

/// The first reference temperature of a step that differs from the one the conventions set
/// (gasConventionClash).
pub fn convention_clash(step: &Value, conventions: &Value) -> Option<Clash> {
    ["combustionTemperature", "meteringTemperature"]
        .into_iter()
        .find_map(|key| {
            let convention = conventions[key].as_f64()?;
            let step = step[key].as_f64()?;
            (step != convention).then_some(Clash {
                combustion: key == "combustionTemperature",
                step,
                convention,
            })
        })
}

/// Refuses a step at other reference temperatures than the dataset works to (FR-CNV-03).
pub fn require_conventions(step: &Value, conventions: &Value) -> Result<()> {
    let Some(clash) = convention_clash(step, conventions) else {
        return Ok(());
    };
    let step = reference_temperature_text(clash.step);
    let convention = reference_temperature_text(clash.convention);
    Err(invalid(
        if clash.combustion {
            tx!(
                "The dataset works to a combustion reference temperature of {}, and this step has {}.",
                convention,
                step
            )
        } else {
            tx!(
                "The dataset works to a metering reference temperature of {}, and this step has {}.",
                convention,
                step
            )
        },
        tx!(
            "Choose {}, or change the conventions the dataset works to first.",
            convention
        ),
    ))
}

/// The SQL of what tw_gas answers for each row of the view the step reads, all of it at once.
fn asked(plan: &Plan) -> String {
    let mut args = vec![
        double(plan.combustion),
        double(plan.metering),
        double(plan.tolerance),
    ];
    for s in &plan.sources {
        args.push(double(s.component as f64));
        args.push(double(s.unit as f64));
        args.push(format!(
            "coalesce(CAST({} AS DOUBLE), CAST('NaN' AS DOUBLE))",
            quote_ident(s.column.id())
        ));
    }
    format!("tw_gas({})", args.join(", "))
}

/// One place of an answer that the column `all` holds.
fn read(all: &str, place: usize) -> String {
    format!("{}[{}]", quote_ident(all), place + 1)
}

fn place_of(property: &str) -> usize {
    PROPERTIES
        .iter()
        .position(|p| *p == property)
        .unwrap_or_default()
}

/// What the step makes of the rows of `view`, a relation with the row IDs as `__rid`, as previews,
/// results and the audit log state it (gasSummary). Refused when the step does not fit the view's
/// columns, or when it would give no row a property (requireCalculated).
pub fn summary_of(
    conn: &Connection,
    view: &str,
    step: &Value,
    cols: &[StageColumn],
) -> Result<Value> {
    let plan = plan(step, cols)?;
    let sql = format!(
        "SELECT count(*), count(*) FILTER (WHERE k = 0), count(*) FILTER (WHERE k = 1), \
         count(*) FILTER (WHERE k = 2), count(*) FILTER (WHERE k = 3), \
         min(__rid) FILTER (WHERE k = 2), arg_min(coalesce(t, {}), __rid) FILTER (WHERE k = 2), \
         max(abs(t - 100)) FILTER (WHERE k = 3), \
         CAST(coalesce(sum(b) FILTER (WHERE k = 3), 0) AS BIGINT), \
         count(*) FILTER (WHERE k = 3 AND z IS NULL) \
         FROM (SELECT __rid, {} AS k, {} AS t, {} AS b, {} AS z \
         FROM (SELECT __rid, {} AS a FROM {view}))",
        double(f64::MAX),
        read("a", KIND),
        read("a", place_of("total")),
        read("a", BLANKS),
        read("a", place_of("compression_factor")),
        asked(&plan),
    );
    type Found = ([i64; 5], Option<i64>, Option<f64>, Option<f64>, i64, i64);
    let (counts, first, total, largest, blanks, compressed): Found =
        conn.query_row(&sql, [], |r| {
            Ok((
                [r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?],
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get(8)?,
                r.get(9)?,
            ))
        })?;
    let [rows, empty, negative, outside, calculated] = counts;
    if rows > 0 && calculated == 0 {
        let (Some(row), Some(total)) = (first, total) else {
            return Err(invalid(
                tx!(
                    "No row has a composition: {} without any component and {} with a negative value.",
                    empty,
                    negative
                ),
                tx!("Choose the columns that hold the gas's composition."),
            ));
        };
        return Err(invalid(
            tx!(
                "No row's components add up to within {} mol% of 100 %: row {} adds up to {} %.",
                canonical_number(plan.tolerance),
                row + 1,
                total_text(total)
            ),
            tx!(
                "Check that every component has its column, and the unit of each column: fractions add up to 1, percentages to 100."
            ),
        ));
    }
    Ok(json!({
        "standard": data().standard,
        "dataVersion": data().version,
        "rows": rows,
        "calculated": calculated,
        "empty": empty,
        "negative": negative,
        "outside": outside,
        "firstOutside": first.zip(total).map(|(row, total)| json!({ "row": row, "total": total })),
        "largest": largest,
        "blanks": blanks,
        "compressed": compressed,
        "byVolume": plan.by_volume,
    }))
}

/// A total as a message writes it: to four decimals (totalText).
fn total_text(total: f64) -> String {
    canonical_number(if total < 1e9 {
        js_round(total * 10_000.0) / 10_000.0
    } else {
        total
    })
}

/// The release of the component data a step was calculated from, as its entry records it
/// (GAS_DATA_RELEASE).
pub fn data_release() -> Value {
    json!({ "version": data().version, "sha256": data().sha256 })
}

/// The columns the step (with its `id` and `seq`) adds, in its order, and how the views work each
/// out (gasDerived).
pub fn derived(step: &Value, plan: &Plan) -> Vec<(StageColumn, Derived)> {
    let (id, seq) = (&step["id"], &step["seq"]);
    let first = &plan.sources[0].column;
    let reads: Vec<String> = plan
        .sources
        .iter()
        .map(|s| s.column.id().to_string())
        .collect();
    let named = properties(step);
    // The answers are worked out once, in a hidden column; no column ID of a schema holds a #.
    let all = format!(
        "{}#",
        column_id(first.id(), named.first().map_or("", |(_, name)| name))
    );
    named
        .into_iter()
        .enumerate()
        .map(|(i, (property, name))| {
            let column = column_id(first.id(), name);
            let unit = property_unit(property, plan.metering);
            let mut schema = Map::new();
            schema.insert("id".into(), json!(column));
            schema.insert("name".into(), json!(name));
            schema.insert("sourceHeader".into(), json!([]));
            schema.insert("sourceIndex".into(), first.schema["sourceIndex"].clone());
            schema.insert("type".into(), user_detection_of(json!("number"), seq));
            schema.insert("role".into(), user_detection_of(json!("measure"), seq));
            schema.insert("unit".into(), user_detection_of(json!(unit), seq));
            schema.insert(
                "quantity".into(),
                json!(unit.and_then(get_unit).map(|u| &u.quantity)),
            );
            schema.insert("nullMarkers".into(), user_detection_of(json!([]), seq));
            schema.insert(
                "derivedFrom".into(),
                json!({ "column": first.id(), "step": id }),
            );
            (
                StageColumn {
                    schema: Value::Object(schema),
                    kind: Kind::Number,
                },
                Derived {
                    id: column,
                    source: first.id().to_string(),
                    reads: reads.clone(),
                    sql: read(&all, place_of(property)),
                    local_time: None,
                    together: (i == 0).then(|| (all.clone(), asked(plan))),
                },
            )
        })
        .collect()
}

/// The step in plain language (describeGas), written with `tx!` so the interface can translate it.
pub fn describe(step: &Value, cols: &[StageColumn]) -> Text {
    let names: Vec<&str> = properties(step).into_iter().map(|(_, name)| name).collect();
    let from: Vec<String> = columns(step)
        .into_iter()
        .map(|id| {
            cols.iter()
                .find(|c| c.id() == id)
                .map_or(id.clone(), |c| c.name().to_string())
        })
        .collect();
    let temperature =
        |key: &str| reference_temperature_text(step[key].as_f64().unwrap_or_default());
    tx!(
        "Calculate {} by {} from the mole fractions in {}, with combustion at {} and metering at {} and {} kPa, where they add up to within {} mol% of 100 %",
        names.join(", "),
        data().standard,
        from.join(", "),
        temperature("combustionTemperature"),
        temperature("meteringTemperature"),
        canonical_number(data().pressure),
        canonical_number(step["tolerance"].as_f64().unwrap_or_default())
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_header_says_what_its_fractions_are_of() {
        // The wordings the TypeScript engine's unit test reads too.
        let cases: Vec<(String, Option<String>)> = serde_json::from_str(include_str!(
            "../../../src/model/__fixtures__/gas-bases.json"
        ))
        .unwrap();
        assert!(cases.len() > 60);
        for (text, basis) in cases {
            let said = stated_basis(&text).map(|b| match b {
                Basis::Mole => "mole",
                Basis::Mass => "mass",
                Basis::Volume => "volume",
            });
            assert_eq!(said, basis.as_deref(), "{text}");
        }
    }

    #[test]
    fn every_property_with_a_unit_has_one_of_the_registry() {
        for metering in METERING_TEMPERATURES {
            for property in PROPERTIES {
                match property_unit(property, metering) {
                    Some(unit) => assert!(get_unit(unit).is_some(), "{property}: {unit}"),
                    None => assert!(
                        ["compression_factor", "relative_density"].contains(&property),
                        "{property}"
                    ),
                }
            }
        }
        assert_eq!(property_unit("gross_wobbe", 15.0), Some("MJ/Sm3"));
        assert_eq!(property_unit("density", 15.55), Some("lb/scf"));
    }

    #[test]
    fn column_ids_and_totals_read_as_the_typescript_engine_writes_them() {
        assert_eq!(column_id("c2", "Sum (mol%)"), "c2~gas_Sum__mol__");
        assert_eq!(total_text(98.00004999), "98");
        assert_eq!(total_text(98.00005), "98.0001");
        assert_eq!(total_text(1.5e12), "1500000000000");
        assert_eq!(total_text(f64::MAX), "1.7976931348623157e+308");
    }
}
