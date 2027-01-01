//! Recipes (FR-RCP-01..03), as the TypeScript src/engine/recipes.ts builds, reads and plans them.
//! A recipe names the columns its steps use as they were imported; on another dataset each is
//! found by name among its imported columns and must have the same type and unit. Steps are
//! checked one after another against the dataset as the earlier ones leave it, so a recipe that
//! does not fit is refused before anything changes.

use crate::canonical::{in_order, sha256_hex};
use crate::checks::type_text;
use crate::error::{EngineError, Result, Text, message_of};
use crate::steps::StageColumn;
use crate::tx;
use serde_json::{Value, json};

/// The recipe of the same name keeps its ID through every version.
pub fn recipe_id(name: &str) -> String {
    format!("rcp_{}", &sha256_hex(name.as_bytes())[..12])
}

/// The base column of a column ID: 'c4' for 'c4' and for the converted 'c4~kPa'.
fn base_of(id: &str) -> (&str, &str) {
    match id.find('~') {
        Some(i) => (&id[..i], &id[i..]),
        None => (id, ""),
    }
}

fn predicate_columns(p: &Value, out: &mut Vec<String>) {
    for key in ["all", "any"] {
        if let Some(parts) = p.get(key).and_then(Value::as_array) {
            for x in parts {
                predicate_columns(x, out);
            }
            return;
        }
    }
    if let Some(inner) = p.get("not") {
        predicate_columns(inner, out);
    } else if let Some(g) = p.get("geometry").and_then(Value::as_str) {
        out.push(g.to_string());
    } else if let (Some(lat), Some(lon)) = (p["lat"].as_str(), p["lon"].as_str()) {
        out.push(lat.to_string());
        out.push(lon.to_string());
    } else if let Some(c) = p["column"].as_str() {
        out.push(c.to_string());
    }
}

fn step_columns(s: &Value) -> Vec<String> {
    let mut out = Vec::new();
    match s["kind"].as_str() {
        Some("convert_unit") => out.extend(s["columnId"].as_str().map(String::from)),
        Some("filter") => predicate_columns(&s["predicate"], &mut out),
        Some("transform_crs") => {}
        Some("calculate") => out.extend(crate::calculate::columns(&s["expression"])),
        // The other dataset's columns are its own; only the keys here are this dataset's.
        Some("join") => out.extend(crate::join::left_keys(s)),
        Some("local_time") => {
            out.extend(s["columnId"].as_str().map(String::from));
            out.extend(
                s["by"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|c| c.as_str().map(String::from)),
            );
        }
        Some("gas_properties") => out.extend(crate::gas_step::columns(s)),
        Some("lng_energy") => out.extend(crate::lng_step::columns(s)),
        Some("boil_off") => out.extend(crate::boil_off_step::columns(s)),
        Some("cargo_emissions") => out.extend(crate::emissions_step::columns(s)),
        Some("resample") => {
            out.extend(s["time"].as_str().map(String::from));
            out.extend(
                s["by"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|c| c.as_str().map(String::from)),
            );
            out.extend(
                s["aggregations"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|a| a["column"].as_str().map(String::from)),
            );
        }
        _ => out.extend(
            s["columnIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| c.as_str().map(String::from)),
        ),
    }
    out
}

fn map_predicate(p: &Value, f: &dyn Fn(&str) -> String) -> Value {
    for key in ["all", "any"] {
        if let Some(parts) = p.get(key).and_then(Value::as_array) {
            return json!({ key: parts.iter().map(|x| map_predicate(x, f)).collect::<Vec<_>>() });
        }
    }
    if let Some(inner) = p.get("not") {
        return json!({ "not": map_predicate(inner, f) });
    }
    let mut out = p.clone();
    for key in ["geometry", "lat", "lon", "column"] {
        if let Some(c) = p.get(key).and_then(Value::as_str) {
            out[key] = json!(f(c));
        }
    }
    out
}

/// The step with every column ID passed through `f` (mapStepColumns).
pub fn map_step_columns(s: &Value, f: &dyn Fn(&str) -> String) -> Value {
    let mut out = s.clone();
    match s["kind"].as_str() {
        Some("convert_unit") => out["columnId"] = json!(f(s["columnId"].as_str().unwrap_or(""))),
        Some("filter") => out["predicate"] = map_predicate(&s["predicate"], f),
        Some("transform_crs") => {}
        Some("calculate") => out["expression"] = crate::calculate::map_columns(&s["expression"], f),
        Some("join") => {
            out["keys"] = s["keys"]
                .as_array()
                .into_iter()
                .flatten()
                .map(
                    |k| json!({ "left": f(k["left"].as_str().unwrap_or("")), "right": k["right"] }),
                )
                .collect();
        }
        Some("local_time") => {
            out["columnId"] = json!(f(s["columnId"].as_str().unwrap_or("")));
            out["by"] = s["by"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| json!(f(c.as_str().unwrap_or(""))))
                .collect();
        }
        Some("lng_energy") => out = crate::lng_step::map_columns(s, f),
        Some("boil_off") => out = crate::boil_off_step::map_columns(s, f),
        Some("cargo_emissions") => out = crate::emissions_step::map_columns(s, f),
        Some("gas_properties") => {
            out["components"] = s["components"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| {
                    json!({ "component": c["component"], "column": f(c["column"].as_str().unwrap_or("")) })
                })
                .collect();
        }
        Some("resample") => {
            out["time"] = json!(f(s["time"].as_str().unwrap_or("")));
            out["by"] = s["by"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| json!(f(c.as_str().unwrap_or(""))))
                .collect();
            out["aggregations"] = s["aggregations"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|a| json!({ "column": f(a["column"].as_str().unwrap_or("")), "method": a["method"] }))
                .collect();
        }
        _ => {
            out["columnIds"] = s["columnIds"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| json!(f(c.as_str().unwrap_or(""))))
                .collect();
        }
    }
    out
}

fn issue_key(rule: &str, columns: &[String]) -> String {
    format!("{rule}\u{0}{}", columns.join("\u{1}"))
}

fn names_of(v: &Value) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .map(|c| c.as_str().unwrap_or("").to_string())
        .collect()
}

/// The dataset's issues as a baseline: rule, column names, severity and count, no values.
pub fn baseline_of(issues: &[Value], name: &dyn Fn(&str) -> String) -> Vec<Value> {
    let mut out: Vec<(String, Value)> = issues
        .iter()
        .map(|i| {
            let columns: Vec<String> = names_of(&i["columns"]).iter().map(|c| name(c)).collect();
            let rule = i["ruleId"].as_str().unwrap_or("").to_string();
            (
                issue_key(&rule, &columns),
                json!({ "ruleId": rule, "columns": columns, "severity": i["severity"], "flagged": i["counts"]["flagged"] }),
            )
        })
        .collect();
    out.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    out.into_iter().map(|(_, v)| v).collect()
}

/// What a recipe is built from.
pub struct Source<'a> {
    pub dataset_name: &'a str,
    /// The dataset's columns as imported.
    pub base: &'a [StageColumn],
    pub steps: &'a [Value],
    pub check_packs: &'a [Value],
    pub row_count: u64,
    /// The dataset's issues as the protocol carries them.
    pub issues: &'a [Value],
    pub name: &'a dyn Fn(&str) -> String,
}

/// A recipe of the dataset's steps, checks and issues (buildRecipe).
#[allow(clippy::too_many_arguments)]
pub fn build(
    src: &Source,
    name: &str,
    version: u64,
    saved_at: &str,
    saved_by: &Value,
    app_version: &str,
    export: Value,
) -> Result<Value> {
    let steps: Vec<Value> = src
        .steps
        .iter()
        .map(|s| {
            let mut input = s.clone();
            if let Some(o) = input.as_object_mut() {
                o.shift_remove("id");
                o.shift_remove("seq");
            }
            input
        })
        .collect();
    let mut keys: Vec<String> = Vec::new();
    for c in steps.iter().flat_map(step_columns) {
        let base = base_of(&c).0.to_string();
        if !keys.contains(&base) {
            keys.push(base);
        }
    }
    let columns = keys
        .iter()
        .map(|key| {
            let c = src.base.iter().find(|c| c.id() == key).ok_or_else(|| {
                EngineError::internal(tx!("Step column {} is not in {}.", key, src.dataset_name))
            })?;
            Ok(json!({ "key": key, "name": c.schema["name"], "type": c.schema["type"]["value"], "unit": c.schema["unit"]["value"] }))
        })
        .collect::<Result<Vec<_>>>()?;
    let checked = !src.check_packs.is_empty();
    Ok(json!({
        "format": "tracewell-recipe",
        "formatVersion": 1,
        "id": recipe_id(name),
        "name": name,
        "version": version,
        "savedAt": saved_at,
        "savedBy": saved_by,
        "appVersion": app_version,
        "columns": columns,
        "check": if checked { json!({ "packs": src.check_packs }) } else { Value::Null },
        "steps": steps,
        "export": export,
        "baseline": if checked {
            json!({ "rows": src.row_count, "issues": baseline_of(src.issues, src.name) })
        } else {
            Value::Null
        },
    }))
}

/// 'Name v3.twr', with characters no file system accepts in a name, and control characters, as '_'.
pub fn file_name(recipe: &Value) -> String {
    let stem: String = recipe["name"]
        .as_str()
        .unwrap_or("")
        .chars()
        .map(|ch| {
            if ch < ' ' || "\\/:*?\"<>|".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let stem = stem.trim_matches(crate::units::is_js_space);
    format!(
        "{} v{}.twr",
        if stem.is_empty() { "recipe" } else { stem },
        recipe["version"]
    )
}

pub fn bytes(recipe: &Value) -> Vec<u8> {
    let mut text = serde_json::to_string_pretty(recipe).unwrap_or_default();
    text.push('\n');
    text.into_bytes()
}

fn fix() -> crate::error::Text {
    tx!("Choose a .twr file saved by Tracewell, or ask its author to save it again.")
}

fn shape_problem(r: &Value) -> Option<String> {
    let is_str = |v: &Value| v.is_string();
    let str_or_null = |v: &Value| v.is_string() || v.is_null();
    if r["format"] != "tracewell-recipe" {
        return Some("format: it is not a Tracewell recipe".into());
    }
    if r["formatVersion"] != 1 {
        return Some("formatVersion: this version of Tracewell reads format 1".into());
    }
    for k in ["id", "name", "savedAt", "savedBy", "appVersion"] {
        if !is_str(&r[k]) {
            return Some(format!("{k}: text is required"));
        }
    }
    if !r["version"].as_u64().is_some_and(|v| v >= 1) {
        return Some("version: a whole number of at least 1 is required".into());
    }
    let columns_ok = r["columns"].as_array().is_some_and(|cs| {
        cs.iter().all(|c| {
            is_str(&c["key"]) && is_str(&c["name"]) && is_str(&c["type"]) && str_or_null(&c["unit"])
        })
    });
    if !columns_ok {
        return Some("columns: each needs a key, a name, a type and a unit".into());
    }
    if !r["check"].is_null() && !r["check"]["packs"].is_array() {
        return Some("check: the rule packs are missing".into());
    }
    if !r["steps"]
        .as_array()
        .is_some_and(|s| s.iter().all(|x| x["kind"].is_string()))
    {
        return Some("steps: each step needs a kind".into());
    }
    if !r["export"].is_null()
        && !(is_str(&r["export"]["profile"]) && r["export"]["neutralizeFormulas"].is_boolean())
    {
        return Some("export: a profile and the formula setting are required".into());
    }
    if !r["baseline"].is_null()
        && !(r["baseline"]["rows"].is_u64() && r["baseline"]["issues"].is_array())
    {
        return Some("baseline: the row count and the issues are required".into());
    }
    None
}

/// Reads a .twr file (parseRecipe); anything that is not a valid recipe is refused with what is
/// wrong.
pub fn parse(bytes: &[u8], file_name: &str) -> Result<Value> {
    let doc: Value = std::str::from_utf8(bytes)
        .ok()
        .and_then(|t| serde_json::from_str(t).ok())
        .ok_or_else(|| {
            EngineError::new(
                "FORMAT_UNSUPPORTED",
                tx!(
                    "{} is not a Tracewell recipe: it is not JSON text.",
                    file_name
                ),
                fix(),
            )
        })?;
    if let Some(problem) = shape_problem(&doc) {
        let (path, message) = problem.split_once(": ").unwrap_or(("", problem.as_str()));
        return Err(EngineError::new(
            "FORMAT_UNSUPPORTED",
            tx!(
                "{} is not a valid Tracewell recipe at {}: {}.",
                file_name,
                path,
                message
            ),
            fix(),
        ));
    }
    let name = doc["name"].as_str().unwrap_or("");
    if doc["id"] != recipe_id(name).as_str() {
        return Err(EngineError::new(
            "FORMAT_UNSUPPORTED",
            tx!(
                "{} has an ID that does not belong to its name \"{}\", so it was changed by hand.",
                file_name,
                name
            ),
            fix(),
        ));
    }
    Ok(in_schema_order(doc))
}

/// A predicate with its members as the predicate schema lists them, all the way down.
fn predicate_in_order(p: Value) -> Value {
    const MEMBERS: &[&str] = &[
        "all",
        "any",
        "not",
        "column",
        "op",
        "value",
        "low",
        "high",
        "values",
        "text",
        "caseSensitive",
        "bbox",
        "geometry",
        "lat",
        "lon",
    ];
    let Value::Object(members) = in_order(p, MEMBERS) else {
        unreachable!("a predicate is an object");
    };
    Value::Object(
        members
            .into_iter()
            .map(|(k, v)| {
                let v = match (k.as_str(), v) {
                    ("all" | "any", Value::Array(items)) => {
                        Value::Array(items.into_iter().map(predicate_in_order).collect())
                    }
                    ("not", inner @ Value::Object(_)) => predicate_in_order(inner),
                    (_, v) => v,
                };
                (k, v)
            })
            .collect(),
    )
}

/// The items of a list, each passed through `f`.
fn each(v: Value, f: &dyn Fn(Value) -> Value) -> Value {
    match v {
        Value::Array(items) => Value::Array(items.into_iter().map(f).collect()),
        other => other,
    }
}

/// An object with its member `name`, when it has one, passed through `f`.
fn part(v: Value, name: &str, f: &dyn Fn(Value) -> Value) -> Value {
    match v {
        Value::Object(mut o) => {
            if let Some(slot) = o.get_mut(name) {
                *slot = f(slot.take());
            }
            Value::Object(o)
        }
        other => other,
    }
}

/// A calculation with its members as the calculation schema lists them, all the way down.
fn calculation_in_order(e: Value) -> Value {
    let e = in_order(e, &["column", "value", "op", "left", "right"]);
    part(
        part(e, "left", &calculation_in_order),
        "right",
        &calculation_in_order,
    )
}

/// A step with its members, and those of its lists, as the schema of its kind lists them.
fn step_in_order(s: Value) -> Value {
    let list = |s: Value, name: &str, members: &[&str]| {
        part(s, name, &|items| each(items, &|i| in_order(i, members)))
    };
    let kind = s["kind"].as_str().unwrap_or_default().to_string();
    match kind.as_str() {
        "convert_unit" => in_order(s, &["kind", "columnId", "toUnit", "mode"]),
        "calculate" => part(
            in_order(s, &["kind", "name", "expression"]),
            "expression",
            &calculation_in_order,
        ),
        "join" => {
            let s = in_order(s, &["kind", "datasetId", "keys", "columns"]);
            list(
                list(s, "keys", &["left", "right"]),
                "columns",
                &["column", "name"],
            )
        }
        "local_time" => in_order(s, &["kind", "columnId", "zone", "by"]),
        "gas_properties" => {
            const MEMBERS: &[&str] = &[
                "kind",
                "components",
                "unit",
                "combustionTemperature",
                "meteringTemperature",
                "tolerance",
                "columns",
            ];
            list(
                list(in_order(s, MEMBERS), "components", &["component", "column"]),
                "columns",
                &["property", "name"],
            )
        }
        "lng_energy" => {
            const MEMBERS: &[&str] = &[
                "kind",
                "transfer",
                "volume",
                "quality",
                "combustionTemperature",
                "vapour",
                "engineRoom",
                "stated",
                "energyUnit",
                "columns",
            ];
            const PARTS: [(&str, &[&str]); 4] = [
                ("volume", &["transferred", "before", "after"]),
                (
                    "quality",
                    &[
                        "components",
                        "unit",
                        "tolerance",
                        "temperature",
                        "density",
                        "grossMass",
                    ],
                ),
                (
                    "vapour",
                    &[
                        "energy",
                        "temperature",
                        "pressure",
                        "atmosphere",
                        "gas",
                        "meteringTemperature",
                    ],
                ),
                ("stated", &["density", "grossMass", "energy"]),
            ];
            let mut s = in_order(s, MEMBERS);
            for (name, members) in PARTS {
                s = part(s, name, &|p| {
                    list(in_order(p, members), "components", &["component", "column"])
                });
            }
            list(s, "columns", &["output", "name"])
        }
        "boil_off" => {
            const MEMBERS: &[&str] = &[
                "kind",
                "readings",
                "duration",
                "added",
                "removed",
                "base",
                "guarantee",
                "columns",
            ];
            const READINGS: &[&str] =
                &["quantity", "time", "by", "before", "after", "start", "end"];
            let s = part(in_order(s, MEMBERS), "readings", &|r| in_order(r, READINGS));
            let s = part(s, "guarantee", &|g| in_order(g, &["limit", "uncounted"]));
            list(s, "columns", &["output", "name"])
        }
        "cargo_emissions" => {
            const MEMBERS: &[&str] = &[
                "kind",
                "delivered",
                "loaded",
                "sources",
                "shrinkage",
                "factors",
                "potentials",
                "columns",
            ];
            // A source has a fuel, its slip and its CO₂ factor, or a gas and for which energy it is.
            const SOURCE: &[&str] = &[
                "place", "fuel", "slip", "co2", "gas", "per", "from", "data", "blank", "note",
            ];
            const PARTS: [(&str, &[&str]); 3] = [
                ("delivered", &["energy", "mass"]),
                ("shrinkage", &["transmission", "liquefaction"]),
                ("potentials", &["set", "ch4", "n2o"]),
            ];
            let mut s = list(in_order(s, MEMBERS), "sources", SOURCE);
            for (name, members) in PARTS {
                s = part(s, name, &|p| in_order(p, members));
            }
            let s = part(s, "sources", &|sources| {
                each(sources, &|x| {
                    part(x, "from", &|from| {
                        in_order(from, &["column", "value", "unit"])
                    })
                })
            });
            list(s, "columns", &["output", "name"])
        }
        "filter" => part(
            in_order(s, &["kind", "predicate", "label"]),
            "predicate",
            &predicate_in_order,
        ),
        "resample" => {
            const MEMBERS: &[&str] = &[
                "kind",
                "time",
                "interval",
                "zone",
                "dayStart",
                "by",
                "aggregations",
                "interpolation",
                "gaps",
            ];
            list(in_order(s, MEMBERS), "aggregations", &["column", "method"])
        }
        _ => in_order(s, &["kind", "toCrs", "columnIds"]),
    }
}

/// The recipe with the members of each of its parts in the order the recipe schema lists them,
/// which is how the TypeScript engine holds a recipe it has read, whatever order the file has.
fn in_schema_order(doc: Value) -> Value {
    const RECIPE: &[&str] = &[
        "format",
        "formatVersion",
        "id",
        "name",
        "version",
        "savedAt",
        "savedBy",
        "appVersion",
        "columns",
        "check",
        "steps",
        "export",
        "baseline",
    ];
    let Value::Object(members) = in_order(doc, RECIPE) else {
        unreachable!("a recipe is an object");
    };
    Value::Object(
        members
            .into_iter()
            .map(|(k, v)| {
                let v = match k.as_str() {
                    "columns" => each(v, &|c| in_order(c, &["key", "name", "type", "unit"])),
                    "check" => part(in_order(v, &["packs"]), "packs", &|packs| {
                        each(packs, &|p| in_order(p, &["id", "version", "sha256"]))
                    }),
                    "steps" => each(v, &step_in_order),
                    "export" => in_order(v, &["profile", "neutralizeFormulas"]),
                    "baseline" => part(in_order(v, &["rows", "issues"]), "issues", &|issues| {
                        each(issues, &|i| {
                            in_order(i, &["ruleId", "columns", "severity", "flagged"])
                        })
                    }),
                    _ => v,
                };
                (k, v)
            })
            .collect(),
    )
}

/// What a recipe plan asks of the engine: the rows a step list that ends with a resample would
/// make (refused past the most it makes), a join checked against its other dataset given the
/// working view's columns here, with what it would read, and a reading of local times, a gas's
/// properties or an LNG energy checked against the rows of the working view a step list makes
/// (refused as applying it would be); with the conventions the dataset works to, which the steps
/// must follow.
pub struct PlanChecks<'a> {
    pub conventions: &'a Value,
    pub periods: &'a dyn Fn(&[Value], &crate::join::Joins) -> crate::error::Result<u64>,
    pub join: &'a dyn Fn(&Value, &[StageColumn]) -> crate::error::Result<crate::join::Join>,
    pub rows: &'a dyn Fn(&[Value], &crate::join::Joins, &Value) -> crate::error::Result<()>,
}

/// How the recipe maps onto a dataset, and the steps as they would be applied there (planRecipe).
/// `available` are the rule packs this engine checks with; `joins` what the applied joins read.
#[allow(clippy::too_many_arguments)]
pub fn plan(
    recipe: &Value,
    dataset_id: &str,
    dataset_name: &str,
    base: &[StageColumn],
    places: &crate::steps::Places,
    applied: &[Value],
    joins: &crate::join::Joins,
    available: &[Value],
    checks: &PlanChecks,
) -> (Value, Vec<Value>) {
    // Each problem and description is written with `tx!`, so the interface can translate it.
    let mut problems: Vec<Text> = Vec::new();
    for p in recipe["check"]["packs"].as_array().into_iter().flatten() {
        let known = available.iter().any(|a| {
            a["id"] == p["id"] && a["version"] == p["version"] && a["sha256"] == p["sha256"]
        });
        if !known {
            problems.push(tx!(
                "The recipe checks with the rule pack {} {}, which this copy of Tracewell does not have, so its checks cannot be repeated.",
                p["id"].as_str().unwrap_or(""),
                p["version"].as_str().unwrap_or("")
            ));
        }
    }
    let mut target: Vec<(String, String)> = Vec::new();
    let columns: Vec<Value> = recipe["columns"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|rc| {
            let name = rc["name"].as_str().unwrap_or("");
            let typ = rc["type"].as_str().unwrap_or("");
            let c = base
                .iter()
                .find(|c| c.derived_from().is_none() && c.schema["name"] == name);
            let problem = match c {
                None => Some(tx!("{} has no column named \"{}\".", dataset_name, name)),
                Some(c) if c.schema["type"]["value"] != typ => Some(tx!(
                    "\"{}\" holds {} values here, {} in the recipe.",
                    name,
                    type_text(c.schema["type"]["value"].as_str().unwrap_or("")),
                    type_text(typ)
                )),
                Some(c) if c.schema["unit"]["value"] != rc["unit"] => Some(unit_mismatch(
                    name,
                    c.schema["unit"]["value"].as_str(),
                    rc["unit"].as_str(),
                )),
                Some(_) => None,
            };
            if let Some(p) = &problem {
                problems.push(p.clone());
            }
            if let (Some(c), None) = (c, &problem) {
                target.push((
                    rc["key"].as_str().unwrap_or("").to_string(),
                    c.id().to_string(),
                ));
            }
            let mut column =
                json!({ "key": rc["key"], "name": name, "columnId": c.map(|c| c.id()) });
            match &problem {
                Some(p) => p.put(&mut column, "problem"),
                None => column["problem"] = Value::Null,
            }
            column
        })
        .collect();
    let mut steps = Vec::new();
    let mut descriptions = Vec::new();
    if problems.is_empty() {
        let map = |id: &str| -> String {
            let (base_id, suffix) = base_of(id);
            let mapped = target
                .iter()
                .find(|(k, _)| k == base_id)
                .map_or(base_id, |(_, c)| c.as_str());
            format!("{mapped}{suffix}")
        };
        let mut so_far: Vec<Value> = applied.to_vec();
        let mut joins = joins.clone();
        for (i, raw) in recipe["steps"].as_array().into_iter().flatten().enumerate() {
            let input = crate::gas_step::as_recorded(&map_step_columns(raw, &map));
            let next = crate::steps::next_step_of(&so_far, &input);
            let next_id = next["id"].as_str().unwrap_or_default().to_string();
            let checked = crate::resample::require_nothing_after(&so_far)
                .and_then(|()| crate::steps::build(base, &so_far, places, &joins))
                .and_then(|stages| {
                    if input["kind"] == "join" {
                        let join = (checks.join)(&input, &stages.working)?;
                        joins.insert(next_id.clone(), join);
                    } else {
                        crate::steps::validate(&input, &stages, checks.conventions)?;
                    }
                    Ok(stages)
                })
                .and_then(|stages| {
                    crate::steps::require_next_step_builds(base, &so_far, places, &joins, &input)
                        .map(|()| stages)
                })
                .and_then(|stages| {
                    // Times the zone's clocks skipped, or outside the years it can read, would
                    // refuse the reading when it is applied, so the plan names them first; as it
                    // does a composition that adds up to 100 % in no row, and an energy, a boil-off
                    // or emissions that no row has.
                    if matches!(
                        input["kind"].as_str(),
                        Some(
                            "local_time"
                                | "gas_properties"
                                | "lng_energy"
                                | "boil_off"
                                | "cargo_emissions"
                        )
                    ) {
                        (checks.rows)(&so_far, &joins, &input)?;
                    }
                    Ok(stages)
                })
                .and_then(|stages| {
                    if input["kind"] != "resample" {
                        return Ok(stages);
                    }
                    let mut all = so_far.clone();
                    all.push(next.clone());
                    (checks.periods)(&all, &joins).map(|_| stages)
                });
            let stages = match checked {
                Ok(s) => s,
                Err(e) => {
                    problems.push(tx!("Step {} cannot be applied: {}", i + 1, message_of(&e)));
                    break;
                }
            };
            descriptions.push(if input["kind"] == "join" {
                let other = joins.get(&next_id).map(|j| j.name.as_str());
                crate::join::describe(&input, &stages.working, other)
            } else {
                crate::steps::describe(&input, &stages)
            });
            let planned = format!("s_plan_{i}");
            if let Some(join) = joins.get(&next_id).cloned() {
                joins.insert(planned.clone(), join);
            }
            let mut placed = input.clone();
            placed["id"] = json!(planned);
            placed["seq"] = json!(1);
            so_far.push(placed);
            steps.push(input);
        }
    }
    let fits = problems.is_empty();
    let english = |texts: &[Text]| texts.iter().map(|t| t.text.clone()).collect::<Vec<_>>();
    let templates = |texts: &[Text]| {
        texts
            .iter()
            .map(|t| {
                t.json()
                    .unwrap_or_else(|| json!({ "template": "{0}", "values": [t.text] }))
            })
            .collect::<Vec<_>>()
    };
    (
        json!({
            "recipe": recipe,
            "datasetId": dataset_id,
            "columns": columns,
            "steps": english(&descriptions),
            "stepsText": templates(&descriptions),
            "problems": english(&problems),
            "problemsText": templates(&problems),
            "fits": fits,
        }),
        steps,
    )
}

/// A column in another unit than the recipe's, as a whole sentence for each way it can differ.
fn unit_mismatch(name: &str, here: Option<&str>, recipe: Option<&str>) -> Text {
    match (here, recipe) {
        (None, recipe) => tx!(
            "\"{}\" is in no unit here, {} in the recipe; its thresholds and conversions would mean something else.",
            name,
            recipe.unwrap_or_default()
        ),
        (Some(here), None) => tx!(
            "\"{}\" is in {} here, no unit in the recipe; its thresholds and conversions would mean something else.",
            name,
            here
        ),
        (Some(here), Some(recipe)) => tx!(
            "\"{}\" is in {} here, {} in the recipe; its thresholds and conversions would mean something else.",
            name,
            here,
            recipe
        ),
    }
}

/// An issue compared with a baseline: new, changed (another count) or unchanged (deltaOf).
pub fn delta_of(issue: &Value, names: &[String], baseline: &[Value]) -> Value {
    let key = issue_key(issue["ruleId"].as_str().unwrap_or(""), names);
    match baseline
        .iter()
        .find(|b| issue_key(b["ruleId"].as_str().unwrap_or(""), &names_of(&b["columns"])) == key)
    {
        None => json!({ "state": "new", "previous": null }),
        Some(b) => json!({
            "state": if b["flagged"] == issue["counts"]["flagged"] { "unchanged" } else { "changed" },
            "previous": b["flagged"],
        }),
    }
}

/// Baseline issues no current issue matches: what the new data no longer has (resolvedSince).
pub fn resolved_since(current: &[Value], baseline: &[Value]) -> Vec<Value> {
    let now: Vec<String> = current
        .iter()
        .map(|c| issue_key(c["ruleId"].as_str().unwrap_or(""), &names_of(&c["columns"])))
        .collect();
    baseline
        .iter()
        .filter(|b| {
            !now.contains(&issue_key(
                b["ruleId"].as_str().unwrap_or(""),
                &names_of(&b["columns"]),
            ))
        })
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_names_and_files_follow_the_typescript_rules() {
        assert!(recipe_id("Monthly wells").starts_with("rcp_"));
        assert_eq!(recipe_id("Monthly wells").len(), 16);
        assert_eq!(
            file_name(&json!({ "name": " A/B: x ", "version": 3 })),
            "A_B_ x v3.twr"
        );
        assert_eq!(
            file_name(&json!({ "name": "   ", "version": 1 })),
            "recipe v1.twr"
        );
        let mapped = map_step_columns(
            &json!({ "kind": "filter", "predicate": { "all": [{ "column": "c4~kPa", "op": "is_null" }, { "not": { "column": "c1", "op": "is_null" } }] } }),
            &|c| c.replace("c4", "c9"),
        );
        assert_eq!(mapped["predicate"]["all"][0]["column"], "c9~kPa");
        assert_eq!(mapped["predicate"]["all"][1]["not"]["column"], "c1");
    }

    /// A recipe that was read holds its members as the schema lists them, as the TypeScript
    /// engine's does, whatever order the file has them in.
    #[test]
    fn a_recipe_read_from_a_file_follows_the_order_of_the_schema() {
        let file = json!({
            "baseline": { "issues": [{ "flagged": 2, "severity": "warning", "columns": ["Pressure"], "ruleId": "DQ-1" }], "rows": 9 },
            "export": { "neutralizeFormulas": true, "profile": "csv" },
            "steps": [
                { "columnId": "c4", "kind": "convert_unit", "mode": "replace", "toUnit": "kPa" },
                { "label": "Good rows", "kind": "filter", "predicate": { "all": [
                    { "high": 9, "low": 1, "op": "between", "column": "c4" },
                    { "not": { "values": ["a"], "op": "in", "column": "c0" } },
                    { "lon": "c2", "lat": "c1", "bbox": [0, 0, 1, 1] }
                ] } },
                { "columnIds": ["c0"], "kind": "select_columns" }
            ],
            "check": { "packs": [{ "sha256": "ab", "id": "tracewell.system", "version": "0.1.0" }] },
            "columns": [{ "unit": "psia", "type": "number", "name": "Pressure", "key": "c4" }],
            "appVersion": "0.1.0", "savedBy": "Prasad", "savedAt": "2026-01-01T00:00:00.000Z",
            "version": 1, "name": "A", "id": recipe_id("A"), "formatVersion": 1, "format": "tracewell-recipe"
        });
        let text = serde_json::to_string(&in_schema_order(file)).unwrap();
        assert_eq!(
            text,
            format!(
                concat!(
                    r#"{{"format":"tracewell-recipe","formatVersion":1,"id":"{}","name":"A","version":1,"#,
                    r#""savedAt":"2026-01-01T00:00:00.000Z","savedBy":"Prasad","appVersion":"0.1.0","#,
                    r#""columns":[{{"key":"c4","name":"Pressure","type":"number","unit":"psia"}}],"#,
                    r#""check":{{"packs":[{{"id":"tracewell.system","version":"0.1.0","sha256":"ab"}}]}},"#,
                    r#""steps":[{{"kind":"convert_unit","columnId":"c4","toUnit":"kPa","mode":"replace"}},"#,
                    r#"{{"kind":"filter","predicate":{{"all":[{{"column":"c4","op":"between","low":1,"high":9}},"#,
                    r#"{{"not":{{"column":"c0","op":"in","values":["a"]}}}},{{"bbox":[0,0,1,1],"lat":"c1","lon":"c2"}}]}},"#,
                    r#""label":"Good rows"}},{{"kind":"select_columns","columnIds":["c0"]}}],"#,
                    r#""export":{{"profile":"csv","neutralizeFormulas":true}},"#,
                    r#""baseline":{{"rows":9,"issues":[{{"ruleId":"DQ-1","columns":["Pressure"],"severity":"warning","flagged":2}}]}}}}"#
                ),
                recipe_id("A")
            )
        );
    }

    #[test]
    fn each_kind_of_step_follows_the_order_of_its_schema() {
        let ordered = |s: Value| serde_json::to_string(&step_in_order(s)).unwrap();
        let cases = [
            (
                json!({ "toCrs": "EPSG:4326", "kind": "transform_crs" }),
                r#"{"kind":"transform_crs","toCrs":"EPSG:4326"}"#,
            ),
            (
                json!({ "expression": { "right": { "value": 2 }, "left": { "right": { "column": "c2" }, "left": { "column": "c1" }, "op": "add" }, "op": "divide" }, "name": "Mean", "kind": "calculate" }),
                r#"{"kind":"calculate","name":"Mean","expression":{"op":"divide","left":{"op":"add","left":{"column":"c1"},"right":{"column":"c2"}},"right":{"value":2}}}"#,
            ),
            (
                json!({ "columns": [{ "name": "Field", "column": "c1" }], "keys": [{ "right": "c0", "left": "c3" }], "datasetId": "d2", "kind": "join" }),
                r#"{"kind":"join","datasetId":"d2","keys":[{"left":"c3","right":"c0"}],"columns":[{"column":"c1","name":"Field"}]}"#,
            ),
            (
                json!({ "by": ["c0"], "zone": "Europe/Oslo", "columnId": "c1", "kind": "local_time" }),
                r#"{"kind":"local_time","columnId":"c1","zone":"Europe/Oslo","by":["c0"]}"#,
            ),
            (
                json!({
                    "columns": [{ "name": "GCV", "property": "gross_volume" }],
                    "tolerance": 1, "meteringTemperature": 0, "combustionTemperature": 25, "unit": "fraction",
                    "components": [{ "column": "c1", "component": "methane" }], "kind": "gas_properties"
                }),
                concat!(
                    r#"{"kind":"gas_properties","components":[{"component":"methane","column":"c1"}],"unit":"fraction","#,
                    r#""combustionTemperature":25,"meteringTemperature":0,"tolerance":1,"#,
                    r#""columns":[{"property":"gross_volume","name":"GCV"}]}"#
                ),
            ),
            (
                json!({
                    "columns": [{ "name": "Energy", "output": "delivered_energy" }], "energyUnit": "GJ",
                    "stated": { "energy": "c9", "density": "c8" }, "engineRoom": "c7",
                    "vapour": { "meteringTemperature": 15, "gas": "methane", "pressure": "c6", "temperature": "c5" },
                    "combustionTemperature": 15,
                    "quality": {
                        "temperature": "c4", "tolerance": 1, "unit": "%",
                        "components": [{ "column": "c3", "component": "methane" }]
                    },
                    "volume": { "after": "c2", "before": "c1" }, "transfer": "loading", "kind": "lng_energy"
                }),
                concat!(
                    r#"{"kind":"lng_energy","transfer":"loading","volume":{"before":"c1","after":"c2"},"#,
                    r#""quality":{"components":[{"component":"methane","column":"c3"}],"unit":"%","tolerance":1,"temperature":"c4"},"#,
                    r#""combustionTemperature":15,"#,
                    r#""vapour":{"temperature":"c5","pressure":"c6","gas":"methane","meteringTemperature":15},"#,
                    r#""engineRoom":"c7","stated":{"density":"c8","energy":"c9"},"energyUnit":"GJ","#,
                    r#""columns":[{"output":"delivered_energy","name":"Energy"}]}"#
                ),
            ),
            (
                json!({
                    "columns": [{ "name": "Boil-off", "output": "boil_off" }],
                    "guarantee": { "uncounted": "c6", "limit": { "share": 0.15 } }, "base": { "reading": "first" },
                    "removed": "c5", "added": "c4", "duration": "c3",
                    "readings": { "by": ["c0"], "time": "c1", "quantity": "c2" }, "kind": "boil_off"
                }),
                concat!(
                    r#"{"kind":"boil_off","readings":{"quantity":"c2","time":"c1","by":["c0"]},"#,
                    r#""duration":"c3","added":"c4","removed":"c5","base":{"reading":"first"},"#,
                    r#""guarantee":{"limit":{"share":0.15},"uncounted":"c6"},"#,
                    r#""columns":[{"output":"boil_off","name":"Boil-off"}]}"#
                ),
            ),
            (
                json!({
                    "columns": [{ "name": "Emissions", "output": "total_co2e" }],
                    "potentials": { "n2o": 273, "ch4": 29.8 }, "factors": "eu-mrv-2023",
                    "shrinkage": { "liquefaction": { "value": 1.12 }, "transmission": { "column": "c6" } },
                    "sources": [
                        {
                            "note": "From the plant", "data": "secondary", "per": "leaving",
                            "from": { "unit": "kgCO2e/MMBtu", "value": 2 }, "gas": "co2e", "place": "production"
                        },
                        {
                            "blank": "none", "data": "primary", "from": { "column": "c5" },
                            "co2": 2.74, "slip": 7.9, "fuel": "lng_otto_medium", "place": "laden"
                        }
                    ],
                    "loaded": "c3", "delivered": { "mass": "c2", "energy": "c1" }, "kind": "cargo_emissions"
                }),
                concat!(
                    r#"{"kind":"cargo_emissions","delivered":{"energy":"c1","mass":"c2"},"loaded":"c3","#,
                    r#""sources":[{"place":"production","gas":"co2e","per":"leaving","#,
                    r#""from":{"value":2,"unit":"kgCO2e/MMBtu"},"data":"secondary","note":"From the plant"},"#,
                    r#"{"place":"laden","fuel":"lng_otto_medium","slip":7.9,"co2":2.74,"#,
                    r#""from":{"column":"c5"},"data":"primary","blank":"none"}],"#,
                    r#""shrinkage":{"transmission":{"column":"c6"},"liquefaction":{"value":1.12}},"#,
                    r#""factors":"eu-mrv-2023","potentials":{"ch4":29.8,"n2o":273},"#,
                    r#""columns":[{"output":"total_co2e","name":"Emissions"}]}"#
                ),
            ),
            (
                json!({
                    "gaps": "mark", "interpolation": "step", "aggregations": [{ "method": "mean", "column": "c2" }], "by": [],
                    "dayStart": 6, "zone": "Europe/Oslo", "interval": "day", "time": "c1", "kind": "resample"
                }),
                concat!(
                    r#"{"kind":"resample","time":"c1","interval":"day","zone":"Europe/Oslo","dayStart":6,"by":[],"#,
                    r#""aggregations":[{"column":"c2","method":"mean"}],"interpolation":"step","gaps":"mark"}"#
                ),
            ),
        ];
        for (step, text) in cases {
            assert_eq!(ordered(step), text);
        }
    }

    #[test]
    fn a_recipe_with_a_changed_id_is_refused() {
        let mut r = json!({
            "format": "tracewell-recipe", "formatVersion": 1, "id": recipe_id("A"), "name": "A", "version": 1,
            "savedAt": "2026-01-01T00:00:00.000Z", "savedBy": "Prasad", "appVersion": "0.1.0", "columns": [],
            "check": null, "steps": [], "export": null, "baseline": null
        });
        assert!(parse(&bytes(&r), "a.twr").is_ok());
        r["name"] = json!("B");
        assert!(
            parse(&bytes(&r), "a.twr")
                .err()
                .is_some_and(|e| e.message.contains("changed by hand"))
        );
        assert!(
            parse(b"not json", "a.twr")
                .err()
                .is_some_and(|e| e.code == "FORMAT_UNSUPPORTED")
        );
    }
}
