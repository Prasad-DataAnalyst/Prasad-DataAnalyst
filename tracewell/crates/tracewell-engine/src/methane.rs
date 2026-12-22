//! The methane module (R1, SAD decision D-34), as model/methane.ts and src/methane define it: the
//! built-in technology library, read from the same file, and the same validation, messages and
//! order of a project's technologies (FR-MET-01, FR-MET-13); the shape of a dataset's methane role
//! and the hierarchy of sites, assets and sources the roles make, with the conflicts between
//! datasets (FR-MET-02, SAD decision D-35), worked out by the same rules in the same order as
//! src/methane/hierarchy.ts.

use crate::canonical::{canonical_number, sha256_hex};
use crate::error::Text;
use crate::tx;
use crate::units::is_js_space;
use serde_json::{Map, Value, json};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::sync::OnceLock;

/// The built-in library, byte for byte; never edited once released (a change is a new version).
pub const LIBRARY_JSON: &str = include_str!("../../../src/methane/technologies-2026.1.json");

const KEYS: [&str; 10] = [
    "id",
    "name",
    "platform",
    "temporalCoverage",
    "scale",
    "detectionThreshold",
    "quantificationUncertainty",
    "siteLevel",
    "references",
    "note",
];
const THRESHOLD_KEYS: [&str; 2] = ["low", "high"];
const PLATFORMS: [&str; 6] = [
    "fixed",
    "aircraft",
    "drone",
    "vehicle",
    "satellite",
    "handheld",
];
const COVERAGES: [&str; 2] = ["continuous", "snapshot"];
const SCALES: [&str; 2] = ["source", "site"];

/// MAX_TECHNOLOGY_NAME and the other limits of model/methane.ts.
const MAX_NAME: usize = 80;
const MAX_REFERENCES: usize = 8;
const MAX_REFERENCE: usize = 400;
const MAX_NOTE: usize = 1000;
pub const MAX_TECHNOLOGIES: usize = 100;
const MAX_DETECTION_THRESHOLD: f64 = 1_000_000.0;
const MAX_QUANTIFICATION_UNCERTAINTY: f64 = 1000.0;

/// The built-in library: its version, the SHA-256 of its file and its technologies, recorded.
pub struct Library {
    pub version: String,
    pub sha256: String,
    pub technologies: Vec<Value>,
}

pub fn library() -> &'static Library {
    static LIBRARY: OnceLock<Library> = OnceLock::new();
    LIBRARY.get_or_init(|| {
        let file: Value =
            serde_json::from_str(LIBRARY_JSON).expect("the technology library is JSON");
        assert_eq!(file["format"], "tracewell-methane-technologies");
        let technologies: Vec<Value> = file["technologies"]
            .as_array()
            .expect("the technology library lists technologies")
            .iter()
            .map(|t| {
                if let Some(problem) = technology_problem(t) {
                    panic!("the technology library is not valid: {}", problem.text);
                }
                recorded(t)
            })
            .collect();
        Library {
            version: file["version"].as_str().unwrap_or_default().into(),
            sha256: sha256_hex(LIBRARY_JSON.as_bytes()),
            technologies,
        }
    })
}

/// The technologies a new project starts with (defaultTechnologies).
pub fn defaults() -> Vec<Value> {
    library().technologies.clone()
}

/// The library as a project summary states it, beside the project's technologies, its
/// reconciliation settings, investigations and attribution settings.
pub fn summary(
    technologies: &[Value],
    reconciliation: &Value,
    investigations: &[Value],
    attribution: &Value,
) -> Value {
    let lib = library();
    json!({
        "library": { "version": lib.version, "sha256": lib.sha256, "technologies": lib.technologies },
        "technologies": technologies,
        "reconciliation": reconciliation,
        "investigations": investigations,
        "attribution": attribution,
    })
}

/// TECHNOLOGY_ID: 1 to 40 lowercase letters, digits and hyphens, starting and ending with a
/// letter or a digit.
pub fn valid_id(id: &str) -> bool {
    let b = id.as_bytes();
    let edge = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    !b.is_empty()
        && b.len() <= 40
        && b.iter().all(|&c| edge(c) || c == b'-')
        && edge(b[0])
        && edge(b[b.len() - 1])
}

fn trimmed(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

fn units(s: &str) -> usize {
    s.encode_utf16().count()
}

/// The object whose members keys_problem checks.
#[derive(Clone, Copy, PartialEq)]
enum Of {
    Technology,
    Threshold,
    Role,
    Signal,
    Condition,
}

fn keys_problem(v: &Map<String, Value>, keys: &[&str], of: Of) -> Option<Text> {
    let missing: Vec<&str> = keys
        .iter()
        .filter(|k| !v.contains_key(**k))
        .copied()
        .collect();
    if !missing.is_empty() {
        let names = missing.join(", ");
        return Some(match of {
            Of::Role => tx!("the role has no {}", names),
            Of::Technology => tx!("the technology has no {}", names),
            Of::Threshold => tx!("the detection threshold has no {}", names),
            Of::Signal => tx!("the run signal has no {}", names),
            Of::Condition => tx!("the run condition has no {}", names),
        });
    }
    let mut extra: Vec<&str> = v
        .keys()
        .filter(|k| !keys.contains(&k.as_str()))
        .map(String::as_str)
        .collect();
    // Sorted by UTF-16 code units, as JavaScript sorts strings.
    extra.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    if !extra.is_empty() {
        let names = extra.join(", ");
        return Some(match of {
            Of::Role => tx!("the role has the unknown member {}", names),
            Of::Technology => tx!("the technology has the unknown member {}", names),
            Of::Threshold => tx!("the detection threshold has the unknown member {}", names),
            Of::Signal => tx!("the run signal has the unknown member {}", names),
            Of::Condition => tx!("the run condition has the unknown member {}", names),
        });
    }
    None
}

fn number(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite())
}

fn threshold_problem(v: &Value) -> Option<Text> {
    if v.is_null() {
        return None;
    }
    let Some(t) = v.as_object() else {
        return Some(tx!("the detection threshold is not a low and a high value"));
    };
    if let Some(problem) = keys_problem(t, &THRESHOLD_KEYS, Of::Threshold) {
        return Some(problem);
    }
    let (Some(low), Some(high)) = (number(&t["low"]), number(&t["high"])) else {
        return Some(tx!(
            "the detection threshold's low and high values are not numbers greater than 0"
        ));
    };
    if low <= 0.0 || high <= 0.0 {
        return Some(tx!(
            "the detection threshold's low and high values are not numbers greater than 0"
        ));
    }
    if low > high {
        return Some(tx!(
            "the detection threshold's low value is greater than its high value"
        ));
    }
    if high > MAX_DETECTION_THRESHOLD {
        return Some(tx!("the detection threshold is greater than 1000000 kg/h"));
    }
    None
}

fn references_problem(v: &Value) -> Option<Text> {
    let Some(list) = v.as_array() else {
        return Some(tx!("the references are not a list of text"));
    };
    if list.len() > MAX_REFERENCES {
        return Some(tx!("there are more than {} references", MAX_REFERENCES));
    }
    for r in list {
        let Some(text) = r.as_str().map(trimmed).filter(|t| !t.is_empty()) else {
            return Some(tx!("a reference is empty or not text"));
        };
        if units(text) > MAX_REFERENCE {
            return Some(tx!(
                "a reference is longer than {} characters",
                MAX_REFERENCE
            ));
        }
    }
    None
}

/// Why a value is not a measurement technology, or None when it is one (technologyProblem).
pub fn technology_problem(v: &Value) -> Option<Text> {
    let Some(t) = v.as_object() else {
        return Some(tx!("the technology is not an object"));
    };
    if let Some(problem) = keys_problem(t, &KEYS, Of::Technology) {
        return Some(problem);
    }
    let Some(id) = t["id"].as_str() else {
        return Some(tx!("the ID is not text"));
    };
    if !valid_id(id) {
        return Some(tx!(
            "the ID {} is not 1 to 40 lowercase letters, digits and hyphens that start and end with a letter or a digit",
            id
        ));
    }
    let Some(name) = t["name"].as_str().map(trimmed).filter(|n| !n.is_empty()) else {
        return Some(tx!("the technology has no name"));
    };
    if units(name) > MAX_NAME {
        return Some(tx!("the name is longer than {} characters", MAX_NAME));
    }
    let one_of =
        |key: &str, choices: &[&str]| t[key].as_str().is_some_and(|s| choices.contains(&s));
    if !one_of("platform", &PLATFORMS) {
        return Some(tx!(
            "the platform is not one of fixed, aircraft, drone, vehicle, satellite and handheld"
        ));
    }
    if !one_of("temporalCoverage", &COVERAGES) {
        return Some(tx!("the temporal coverage is not continuous or snapshot"));
    }
    if !one_of("scale", &SCALES) {
        return Some(tx!("the scale is not source or site"));
    }
    if let Some(problem) = threshold_problem(&t["detectionThreshold"]) {
        return Some(problem);
    }
    let u = &t["quantificationUncertainty"];
    if !u.is_null() && !number(u).is_some_and(|n| n > 0.0 && n <= MAX_QUANTIFICATION_UNCERTAINTY) {
        return Some(tx!(
            "the quantification uncertainty is not a percentage greater than 0 and at most 1000"
        ));
    }
    if !t["siteLevel"].is_boolean() {
        return Some(tx!("the site-level setting is not true or false"));
    }
    if let Some(problem) = references_problem(&t["references"]) {
        return Some(problem);
    }
    let stated = !t["detectionThreshold"].is_null() || !u.is_null();
    if stated && t["references"].as_array().is_some_and(Vec::is_empty) {
        return Some(tx!(
            "the technology states a detection threshold or a quantification uncertainty but names no reference for it"
        ));
    }
    let Some(note) = t["note"].as_str() else {
        return Some(tx!("the note is not text"));
    };
    if units(trimmed(note)) > MAX_NOTE {
        return Some(tx!("the note is longer than {} characters", MAX_NOTE));
    }
    None
}

/// A valid technology as a project records it (recordedTechnology): its members in their order,
/// its texts trimmed.
pub fn recorded(t: &Value) -> Value {
    let text = |k: &str| json!(trimmed(t[k].as_str().unwrap_or_default()));
    let threshold = &t["detectionThreshold"];
    json!({
        "id": t["id"],
        "name": text("name"),
        "platform": t["platform"],
        "temporalCoverage": t["temporalCoverage"],
        "scale": t["scale"],
        "detectionThreshold": if threshold.is_null() {
            Value::Null
        } else {
            json!({ "low": threshold["low"], "high": threshold["high"] })
        },
        "quantificationUncertainty": t["quantificationUncertainty"],
        "siteLevel": t["siteLevel"],
        "references": t["references"]
            .as_array()
            .map(|list| list.iter().map(|r| json!(trimmed(r.as_str().unwrap_or_default()))).collect::<Vec<_>>())
            .unwrap_or_default(),
        "note": text("note"),
    })
}

/// The project's technologies with `next` in place of technology `id`, or without it when `next`
/// is null (putTechnology): a built-in technology keeps its place in the library's order, and one
/// the project added comes after the built-in ones, in the order it was first added.
pub fn put_technology(current: &mut Vec<Value>, id: &str, next: Value) {
    let at = current.iter().position(|t| t["id"] == id);
    if next.is_null() {
        current.retain(|t| t["id"] != id);
        return;
    }
    if let Some(at) = at {
        current[at] = next;
        return;
    }
    let lib = &library().technologies;
    let rank_of = |id: &Value| lib.iter().position(|l| l["id"] == *id);
    let Some(rank) = rank_of(&json!(id)) else {
        current.push(next);
        return;
    };
    match current
        .iter()
        .position(|t| rank_of(&t["id"]).is_none_or(|r| r > rank))
    {
        Some(before) => current.insert(before, next),
        None => current.push(next),
    }
}

// ---------------------------------------------------------------------------------------------
// Dataset roles and the hierarchy of sites, assets and sources (FR-MET-02, SAD decision D-35)

const ROLE_KINDS: [&str; 4] = ["inventory", "locations", "measurements", "operations"];
/// A role's columns, in the order the engines check them (METHANE_ROLE_COLUMNS).
pub const ROLE_COLUMNS: [&str; 8] = [
    "site",
    "asset",
    "source",
    "rate",
    "uncertainty",
    "time",
    "hours",
    "wind",
];
const ROLE_KEYS: [&str; 10] = [
    "kind",
    "site",
    "asset",
    "source",
    "rate",
    "uncertainty",
    "time",
    "hours",
    "wind",
    "technology",
];

const SIGNAL_KEYS: [&str; 3] = ["column", "equipment", "condition"];
/// When a number of a run signal says its equipment runs (RUN_THRESHOLDS).
const RUN_THRESHOLDS: [&str; 4] = ["above", "at-least", "below", "at-most"];
/// The most states a run condition names, and get_column_states lists (MAX_RUN_STATES).
pub const MAX_RUN_STATES: usize = 200;
/// The longest state, in UTF-16 code units (MAX_STATE_LENGTH).
pub const MAX_STATE_LENGTH: usize = 200;

/// Every column a role names, in the order the engines check them: its parts' and then its run
/// signal's (roleColumnIds, decision D-50).
pub fn role_column_ids(role: &Value) -> Vec<&str> {
    ROLE_COLUMNS
        .iter()
        .map(|part| &role[*part])
        .chain(["column", "equipment"].map(|k| &role["signal"][k]))
        .filter_map(Value::as_str)
        .collect()
}

/// Why a value is not a run condition, or None when it is one (runConditionProblem).
fn run_condition_problem(v: &Value) -> Option<Text> {
    let Some(o) = v.as_object() else {
        return Some(tx!("the run condition is not an object"));
    };
    let test = o.get("test").and_then(Value::as_str).unwrap_or_default();
    if test != "states" && !RUN_THRESHOLDS.contains(&test) {
        return Some(tx!(
            "the run condition is not states, above, at-least, below or at-most"
        ));
    }
    let keys = if test == "states" {
        ["test", "running", "stopped"]
    } else {
        ["test", "value", "unit"]
    };
    if let Some(problem) = keys_problem(o, &keys, Of::Condition) {
        return Some(problem);
    }
    if test != "states" {
        if number(&o["value"]).is_none() {
            return Some(tx!("the threshold is not a finite number"));
        }
        let unit = &o["unit"];
        return if unit.is_null() || unit.as_str().is_some_and(|u| !u.is_empty()) {
            None
        } else {
            Some(tx!("the threshold's unit is not a unit or null"))
        };
    }
    let texts = |v: &Value| -> Option<Vec<String>> {
        v.as_array()?
            .iter()
            .map(|s| s.as_str().map(String::from))
            .collect()
    };
    let Some(mut states) = texts(&o["running"]) else {
        return Some(tx!("the running states are not a list of texts"));
    };
    let Some(stopped) = texts(&o["stopped"]) else {
        return Some(tx!("the stopped states are not a list of texts"));
    };
    states.extend(stopped);
    if states.is_empty() {
        return Some(tx!("the run condition names no state"));
    }
    if states.len() > MAX_RUN_STATES {
        return Some(tx!(
            "the run condition names more than {} states",
            MAX_RUN_STATES
        ));
    }
    for (i, state) in states.iter().enumerate() {
        if state.is_empty() || trimmed(state) != state {
            return Some(tx!("a state is empty or has spaces around it"));
        }
        if units(state) > MAX_STATE_LENGTH {
            return Some(tx!(
                "a state is longer than {} characters",
                MAX_STATE_LENGTH
            ));
        }
        if states[..i].contains(state) {
            return Some(tx!("the state {} is named twice", state));
        }
    }
    None
}

/// Why a value is not a run signal in its shape, or None when it is one (runSignalProblem).
fn run_signal_problem(v: &Value) -> Option<Text> {
    let Some(o) = v.as_object() else {
        return Some(tx!("the run signal is not an object"));
    };
    if let Some(problem) = keys_problem(o, &SIGNAL_KEYS, Of::Signal) {
        return Some(problem);
    }
    let named = |v: &Value| v.as_str().is_some_and(|s| !s.is_empty());
    if !named(&o["column"]) {
        return Some(tx!("the run signal's column is not a column ID"));
    }
    if !o["equipment"].is_null() && !named(&o["equipment"]) {
        return Some(tx!("the equipment column is not a column ID or null"));
    }
    run_condition_problem(&o["condition"])
}

/// A valid run signal as a project records it: its members in their order, its states in UTF-16
/// code unit order (recordedSignal).
fn recorded_signal(s: &Value) -> Value {
    let c = &s["condition"];
    let condition = if c["test"] == "states" {
        let sorted = |k: &str| {
            let mut states: Vec<&str> = c[k]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            states.sort_by(|a, b| by_units(a, b));
            json!(states)
        };
        json!({ "test": "states", "running": sorted("running"), "stopped": sorted("stopped") })
    } else {
        // JSON has no -0, so the log would read it back as 0.
        let value = if c["value"].as_f64() == Some(0.0) {
            json!(0)
        } else {
            c["value"].clone()
        };
        json!({ "test": c["test"], "value": value, "unit": c["unit"] })
    };
    json!({ "column": s["column"], "equipment": s["equipment"], "condition": condition })
}

/// Why a value is not a methane role in its shape, or None when it is one (methaneRoleProblem).
pub fn role_problem(v: &Value) -> Option<Text> {
    let Some(o) = v.as_object() else {
        return Some(tx!("the role is not an object"));
    };
    // Only a role with a run signal has the member.
    let mut keys = ROLE_KEYS.to_vec();
    if o.contains_key("signal") {
        keys.push("signal");
    }
    if let Some(problem) = keys_problem(o, &keys, Of::Role) {
        return Some(problem);
    }
    if !o["kind"].as_str().is_some_and(|k| ROLE_KINDS.contains(&k)) {
        return Some(tx!(
            "the kind is not inventory, locations, measurements or operations"
        ));
    }
    let is_column = |c: &Value| c.is_null() || c.as_str().is_some_and(|s| !s.is_empty());
    if !is_column(&o["site"]) {
        return Some(tx!("the site column is not a column ID or null"));
    }
    if !is_column(&o["asset"]) {
        return Some(tx!("the asset column is not a column ID or null"));
    }
    if !is_column(&o["source"]) {
        return Some(tx!("the source column is not a column ID or null"));
    }
    if !is_column(&o["rate"]) {
        return Some(tx!("the rate column is not a column ID or null"));
    }
    if !is_column(&o["uncertainty"]) {
        return Some(tx!("the uncertainty column is not a column ID or null"));
    }
    if !is_column(&o["time"]) {
        return Some(tx!("the time column is not a column ID or null"));
    }
    if !is_column(&o["hours"]) {
        return Some(tx!("the hours column is not a column ID or null"));
    }
    if !is_column(&o["wind"]) {
        return Some(tx!("the wind direction column is not a column ID or null"));
    }
    let t = &o["technology"];
    if !t.is_null() && !t.as_str().is_some_and(valid_id) {
        return Some(tx!("the technology is not a technology ID or null"));
    }
    o.get("signal").and_then(run_signal_problem)
}

/// A valid role as a project records it, its members in their order, a run signal only when it has
/// one (recordedRole).
pub fn recorded_role(r: &Value) -> Value {
    let mut role = json!({
        "kind": r["kind"],
        "site": r["site"],
        "asset": r["asset"],
        "source": r["source"],
        "rate": r["rate"],
        "uncertainty": r["uncertainty"],
        "time": r["time"],
        "hours": r["hours"],
        "wind": r["wind"],
        "technology": r["technology"],
    });
    if let Some(signal) = r.get("signal") {
        role["signal"] = recorded_signal(signal);
    }
    role
}

/// The role a `dataset.methane` entry recorded, or None for none (roleOfEntry). Entries of
/// protocol 0.26 have no rate, uncertainty, time or hours columns, and entries before 0.32 no
/// wind direction column, so those read as null; an entry has a run signal only when its role does.
pub fn role_of_entry(v: &Value) -> Option<Value> {
    let o = v.as_object()?;
    let text = |k: &str| {
        o.get(k)
            .and_then(Value::as_str)
            .map_or(Value::Null, |s| json!(s))
    };
    let mut role = json!({
        "kind": o.get("kind").cloned().unwrap_or(Value::Null),
        "site": text("site"),
        "asset": text("asset"),
        "source": text("source"),
        "rate": text("rate"),
        "uncertainty": text("uncertainty"),
        "time": text("time"),
        "hours": text("hours"),
        "wind": text("wind"),
        "technology": text("technology"),
    });
    if let Some(signal) = o.get("signal").filter(|s| run_signal_problem(s).is_none()) {
        role["signal"] = recorded_signal(signal);
    }
    Some(role)
}

/// The name a cell gives (nameOf): text trimmed, a number as canonical text, a date or a
/// date-time as its text; None for an empty cell, text of spaces, and a geometry.
pub fn name_of(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.trim_matches(is_js_space))
            .filter(|n| !n.is_empty())
            .map(String::from),
        Value::Number(n) => n.as_f64().map(canonical_number),
        Value::Bool(b) => Some(b.to_string()),
        Value::Object(o) => o
            .get("date")
            .or_else(|| o.get("datetime"))
            .and_then(Value::as_str)
            .map(String::from),
        _ => None,
    }
}

/// Names compared for `similar-names` (foldedName): letter case and runs of spaces set aside.
pub fn folded_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut space = false;
    for c in name.to_lowercase().chars() {
        if is_js_space(c) {
            space = true;
            continue;
        }
        if space {
            out.push(' ');
            space = false;
        }
        out.push(c);
    }
    if space {
        out.push(' ');
    }
    out
}

/// The most sites, assets and sources a hierarchy lists, together (MAX_HIERARCHY_NAMES).
pub const MAX_HIERARCHY_NAMES: usize = 20_000;
/// The most conflicts a hierarchy lists; it counts them all (MAX_HIERARCHY_CONFLICTS).
pub const MAX_HIERARCHY_CONFLICTS: usize = 500;
/// The most row IDs a conflict gives for each dataset (MAX_CONFLICT_ROWS).
pub const MAX_CONFLICT_ROWS: usize = 10;

const CONFLICT_KINDS: [&str; 5] = [
    "missing-name",
    "two-assets",
    "similar-names",
    "not-in-inventory",
    "not-located",
];
const LEVELS: [&str; 3] = ["site", "asset", "source"];

fn by_units(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn sorted_keys<V>(m: &HashMap<String, V>) -> Vec<&String> {
    let mut keys: Vec<&String> = m.keys().collect();
    keys.sort_by(|a, b| by_units(a, b));
    keys
}

/// Rows of one dataset: how many, and the first of them.
#[derive(Default)]
struct RowsAcc {
    count: u64,
    row_ids: Vec<u64>,
}

/// Rows by dataset, the dataset by its place in the list, so in the list's order.
type Uses = BTreeMap<usize, RowsAcc>;

fn add(uses: &mut Uses, d: usize, row: u64) {
    let acc = uses.entry(d).or_default();
    acc.count += 1;
    if acc.row_ids.len() < MAX_CONFLICT_ROWS {
        acc.row_ids.push(row);
    }
}

#[derive(Default)]
struct Entity {
    uses: Uses,
    /// Named by a row of an inventory, or of locations.
    inventory: bool,
    locations: bool,
}

impl Entity {
    fn named(&mut self, kind: &str, d: usize, row: u64) {
        self.inventory |= kind == "inventory";
        self.locations |= kind == "locations";
        add(&mut self.uses, d, row);
    }
}

#[derive(Default)]
struct SourceAcc {
    entity: Entity,
    /// The rows that give the source each asset.
    assets: HashMap<String, Uses>,
}

#[derive(Default)]
struct SiteAcc {
    entity: Entity,
    assets: HashMap<String, Entity>,
    sources: HashMap<String, SourceAcc>,
}

/// One dataset with a role, as the hierarchy reads it.
struct RoleDataset {
    id: String,
    name: String,
    role: Value,
    rows: u64,
}

struct Conflict {
    kind: usize,
    level: usize,
    site: Option<String>,
    names: Vec<String>,
    assets: Vec<String>,
    rows: Value,
}

/// The project's hierarchy (methaneHierarchy), built from the datasets with a methane role, in
/// the project's order, and the names each row of their working stages gives, in row order.
#[derive(Default)]
pub struct Hierarchy {
    datasets: Vec<RoleDataset>,
    sites: HashMap<String, SiteAcc>,
    missing_site: Uses,
    missing_source: Uses,
}

impl Hierarchy {
    /// Adds a dataset with a methane role, whose rows `row` then reads; returns its place.
    pub fn dataset(&mut self, id: &str, name: &str, role: &Value, rows: u64) -> usize {
        self.datasets.push(RoleDataset {
            id: id.to_string(),
            name: name.to_string(),
            role: role.clone(),
            rows,
        });
        self.datasets.len() - 1
    }

    /// The site, asset and source one row of dataset `d` names, None when empty or not mapped.
    pub fn row(
        &mut self,
        d: usize,
        row: u64,
        site: Option<String>,
        asset: Option<String>,
        source: Option<String>,
    ) {
        let kind = self.datasets[d].role["kind"].as_str().unwrap_or("");
        let Some(site) = site else {
            // A row that names nothing is only missing a name when its role needs one.
            if kind != "measurements" || asset.is_some() || source.is_some() {
                add(&mut self.missing_site, d, row);
            }
            return;
        };
        if kind == "inventory" && source.is_none() {
            add(&mut self.missing_source, d, row);
        }
        let s = self.sites.entry(site).or_default();
        s.entity.named(kind, d, row);
        if let Some(asset) = &asset {
            s.assets
                .entry(asset.clone())
                .or_default()
                .named(kind, d, row);
        }
        if let Some(source) = source {
            let src = s.sources.entry(source).or_default();
            src.entity.named(kind, d, row);
            if let Some(asset) = asset {
                add(src.assets.entry(asset).or_default(), d, row);
            }
        }
    }

    fn use_list(&self, uses: &Uses) -> Value {
        uses.iter()
            .map(|(d, acc)| json!({ "datasetId": self.datasets[*d].id, "rows": acc.count }))
            .collect()
    }

    fn rows_of(&self, list: &[&Uses]) -> Value {
        let mut merged: BTreeMap<usize, RowsAcc> = BTreeMap::new();
        for uses in list {
            for (d, acc) in uses.iter() {
                let m = merged.entry(*d).or_default();
                m.count += acc.count;
                m.row_ids.extend(&acc.row_ids);
            }
        }
        merged
            .into_iter()
            .map(|(d, mut m)| {
                m.row_ids.sort_unstable();
                m.row_ids.truncate(MAX_CONFLICT_ROWS);
                json!({ "datasetId": self.datasets[d].id, "count": m.count, "rowIds": m.row_ids })
            })
            .collect()
    }

    fn has(&self, kind: &str, column: Option<&str>) -> bool {
        self.datasets
            .iter()
            .any(|ds| ds.role["kind"] == kind && column.is_none_or(|c| !ds.role[c].is_null()))
    }

    /// The sites, the lists stopping after MAX_HIERARCHY_NAMES names in the tree's order, and
    /// whether any were left out.
    fn tree(&self) -> (Vec<Value>, bool) {
        let mut budget = MAX_HIERARCHY_NAMES;
        let mut truncated = false;
        let mut take = || {
            if budget == 0 {
                truncated = true;
                return false;
            }
            budget -= 1;
            true
        };
        let mut listed = Vec::new();
        for site_name in sorted_keys(&self.sites) {
            let s = &self.sites[site_name];
            // A source goes under the one asset its rows give it, else at the site itself.
            let mut under: HashMap<&String, Vec<Value>> = HashMap::new();
            let mut at_site = Vec::new();
            for name in sorted_keys(&s.sources) {
                let src = &s.sources[name];
                let node = json!({ "name": name, "in": self.use_list(&src.entity.uses) });
                match src.assets.keys().next() {
                    Some(asset) if src.assets.len() == 1 => {
                        under.entry(asset).or_default().push(node);
                    }
                    _ => at_site.push(node),
                }
            }
            if !take() {
                break;
            }
            let mut assets = Vec::new();
            for name in sorted_keys(&s.assets) {
                if !take() {
                    break;
                }
                let mut sources = Vec::new();
                for source in under.remove(name).unwrap_or_default() {
                    if !take() {
                        break;
                    }
                    sources.push(source);
                }
                assets.push(json!({
                    "name": name,
                    "in": self.use_list(&s.assets[name].uses),
                    "sources": sources,
                }));
            }
            let mut sources = Vec::new();
            for source in at_site {
                if !take() {
                    break;
                }
                sources.push(source);
            }
            listed.push(json!({
                "name": site_name,
                "in": self.use_list(&s.entity.uses),
                "assets": assets,
                "sources": sources,
            }));
        }
        (listed, truncated)
    }

    fn conflicts(&self) -> Vec<Conflict> {
        let mut out = Vec::new();
        let mut conflict =
            |kind: &str, level: &str, site: Option<&String>, names: Vec<String>, rows: Value| {
                out.push(Conflict {
                    kind: CONFLICT_KINDS.iter().position(|k| *k == kind).unwrap_or(0),
                    level: LEVELS.iter().position(|l| *l == level).unwrap_or(0),
                    site: site.cloned(),
                    names,
                    assets: Vec::new(),
                    rows,
                });
            };
        for (level, uses) in [
            ("site", &self.missing_site),
            ("source", &self.missing_source),
        ] {
            if !uses.is_empty() {
                conflict(
                    "missing-name",
                    level,
                    None,
                    Vec::new(),
                    self.rows_of(&[uses]),
                );
            }
        }
        let mut two_assets = Vec::new();
        for site_name in sorted_keys(&self.sites) {
            let s = &self.sites[site_name];
            for name in sorted_keys(&s.sources) {
                let src = &s.sources[name];
                if src.assets.len() < 2 {
                    continue;
                }
                let given: Vec<&Uses> = src.assets.values().collect();
                two_assets.push(Conflict {
                    kind: 1,
                    level: 2,
                    site: Some(site_name.clone()),
                    names: vec![name.clone()],
                    assets: sorted_keys(&src.assets).into_iter().cloned().collect(),
                    rows: self.rows_of(&given),
                });
            }
        }
        let mut similar =
            |level: &str, site: Option<&String>, entities: Vec<(&String, &Entity)>| {
                let mut groups: HashMap<String, Vec<&String>> = HashMap::new();
                for (name, _) in &entities {
                    groups.entry(folded_name(name)).or_default().push(name);
                }
                let by_name: HashMap<&String, &Entity> = entities.into_iter().collect();
                for mut names in groups.into_values() {
                    if names.len() < 2 {
                        continue;
                    }
                    names.sort_by(|a, b| by_units(a, b));
                    let uses: Vec<&Uses> = names.iter().map(|n| &by_name[n].uses).collect();
                    let rows = self.rows_of(&uses);
                    conflict(
                        "similar-names",
                        level,
                        site,
                        names.into_iter().cloned().collect(),
                        rows,
                    );
                }
            };
        similar(
            "site",
            None,
            self.sites.iter().map(|(n, s)| (n, &s.entity)).collect(),
        );
        for site_name in sorted_keys(&self.sites) {
            let s = &self.sites[site_name];
            similar("asset", Some(site_name), s.assets.iter().collect());
            similar(
                "source",
                Some(site_name),
                s.sources.iter().map(|(n, x)| (n, &x.entity)).collect(),
            );
        }
        if self.has("inventory", None) {
            let inventory_assets = self.has("inventory", Some("asset"));
            for site_name in sorted_keys(&self.sites) {
                let s = &self.sites[site_name];
                if !s.entity.inventory {
                    let rows = self.rows_of(&[&s.entity.uses]);
                    conflict(
                        "not-in-inventory",
                        "site",
                        None,
                        vec![site_name.clone()],
                        rows,
                    );
                    continue;
                }
                if inventory_assets {
                    for name in sorted_keys(&s.assets) {
                        let a = &s.assets[name];
                        if !a.inventory {
                            let rows = self.rows_of(&[&a.uses]);
                            conflict(
                                "not-in-inventory",
                                "asset",
                                Some(site_name),
                                vec![name.clone()],
                                rows,
                            );
                        }
                    }
                }
                for name in sorted_keys(&s.sources) {
                    let src = &s.sources[name].entity;
                    if !src.inventory {
                        let rows = self.rows_of(&[&src.uses]);
                        conflict(
                            "not-in-inventory",
                            "source",
                            Some(site_name),
                            vec![name.clone()],
                            rows,
                        );
                    }
                }
            }
        }
        if self.has("locations", None) {
            let located_assets = self.has("locations", Some("asset"));
            let located_sources = self.has("locations", Some("source"));
            for site_name in sorted_keys(&self.sites) {
                let s = &self.sites[site_name];
                if !s.entity.inventory {
                    continue;
                }
                if !s.entity.locations {
                    let rows = self.rows_of(&[&s.entity.uses]);
                    conflict("not-located", "site", None, vec![site_name.clone()], rows);
                    continue;
                }
                if located_assets {
                    for name in sorted_keys(&s.assets) {
                        let a = &s.assets[name];
                        if a.inventory && !a.locations {
                            let rows = self.rows_of(&[&a.uses]);
                            conflict(
                                "not-located",
                                "asset",
                                Some(site_name),
                                vec![name.clone()],
                                rows,
                            );
                        }
                    }
                }
                if located_sources {
                    for name in sorted_keys(&s.sources) {
                        let src = &s.sources[name].entity;
                        if src.inventory && !src.locations {
                            let rows = self.rows_of(&[&src.uses]);
                            conflict(
                                "not-located",
                                "source",
                                Some(site_name),
                                vec![name.clone()],
                                rows,
                            );
                        }
                    }
                }
            }
        }
        out.extend(two_assets);
        out.sort_by(|a, b| {
            a.kind
                .cmp(&b.kind)
                .then(a.level.cmp(&b.level))
                .then_with(|| {
                    by_units(
                        a.site.as_deref().unwrap_or(""),
                        b.site.as_deref().unwrap_or(""),
                    )
                })
                .then_with(|| {
                    by_units(
                        a.names.first().map_or("", String::as_str),
                        b.names.first().map_or("", String::as_str),
                    )
                })
        });
        out
    }

    /// The hierarchy as the protocol gives it (MethaneHierarchy).
    pub fn finish(self) -> Value {
        let (sites, truncated) = self.tree();
        let conflicts = self.conflicts();
        let count = conflicts.len();
        let listed: Vec<Value> = conflicts
            .into_iter()
            .take(MAX_HIERARCHY_CONFLICTS)
            .map(|c| {
                json!({
                    "kind": CONFLICT_KINDS[c.kind],
                    "level": LEVELS[c.level],
                    "site": c.site,
                    "names": c.names,
                    "assets": c.assets,
                    "rows": c.rows,
                })
            })
            .collect();
        let datasets: Vec<Value> = self
            .datasets
            .iter()
            .map(|ds| {
                json!({
                    "datasetId": ds.id,
                    "name": ds.name,
                    "role": recorded_role(&ds.role),
                    "rows": ds.rows,
                })
            })
            .collect();
        json!({
            "datasets": datasets,
            "sites": sites,
            "truncated": truncated,
            "conflicts": listed,
            "conflictCount": count,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_library_is_valid_and_every_stated_value_has_a_reference() {
        let lib = library();
        assert_eq!(lib.version, "2026.1");
        assert_eq!(lib.technologies.len(), 4);
        for t in &lib.technologies {
            assert!(technology_problem(t).is_none());
            assert!(!t["references"].as_array().unwrap().is_empty());
        }
    }

    #[test]
    fn refuses_what_is_not_a_technology_with_the_same_messages() {
        let good = library().technologies[1].clone();
        let with = |k: &str, v: Value| {
            let mut t = good.clone();
            t[k] = v;
            technology_problem(&t).map(|p| p.text)
        };
        assert_eq!(technology_problem(&good).map(|p| p.text), None);
        assert_eq!(
            with("id", json!("Aerial")).unwrap(),
            "the ID Aerial is not 1 to 40 lowercase letters, digits and hyphens that start and end with a letter or a digit"
        );
        assert_eq!(
            with("id", json!("-a")).unwrap().starts_with("the ID -a"),
            true
        );
        assert_eq!(
            with("name", json!("  ")).unwrap(),
            "the technology has no name"
        );
        assert_eq!(
            with("platform", json!("boat")).unwrap(),
            "the platform is not one of fixed, aircraft, drone, vehicle, satellite and handheld"
        );
        assert_eq!(
            with("detectionThreshold", json!({ "low": 3, "high": 1 })).unwrap(),
            "the detection threshold's low value is greater than its high value"
        );
        assert_eq!(
            with("detectionThreshold", json!({ "low": 1 })).unwrap(),
            "the detection threshold has no high"
        );
        assert_eq!(
            with("quantificationUncertainty", json!(0)).unwrap(),
            "the quantification uncertainty is not a percentage greater than 0 and at most 1000"
        );
        assert_eq!(
            with("references", json!([])).unwrap(),
            "the technology states a detection threshold or a quantification uncertainty but names no reference for it"
        );
        let mut extra = good.clone();
        extra["zeta"] = json!(1);
        extra["alpha"] = json!(1);
        assert_eq!(
            technology_problem(&extra).unwrap().text,
            "the technology has the unknown member alpha, zeta"
        );
        assert!(
            valid_id("a")
                && valid_id("a-1")
                && !valid_id("a-")
                && !valid_id("")
                && !valid_id(&"a".repeat(41))
        );
    }

    #[test]
    fn a_built_in_technology_goes_back_to_its_place_and_an_added_one_comes_last() {
        let mut list = defaults();
        let lidar = list[1].clone();
        put_technology(&mut list, "aerial-lidar", Value::Null);
        let mut drone = lidar.clone();
        drone["id"] = json!("drone-tdlas");
        put_technology(&mut list, "drone-tdlas", drone);
        put_technology(&mut list, "aerial-lidar", lidar);
        let ids: Vec<&str> = list.iter().map(|t| t["id"].as_str().unwrap()).collect();
        assert_eq!(
            ids,
            [
                "continuous-point-sensors",
                "aerial-lidar",
                "satellite-point-source",
                "satellite-multispectral",
                "drone-tdlas"
            ]
        );
    }

    fn project() -> Hierarchy {
        let inventory = json!({ "kind": "inventory", "site": "c0", "asset": "c1", "source": "c2", "technology": null });
        let locations = json!({ "kind": "locations", "site": "c0", "asset": "c1", "source": "c2", "technology": null });
        let survey = json!({ "kind": "measurements", "site": "c0", "asset": null, "source": "c1", "technology": "aerial-lidar" });
        let mut h = Hierarchy::default();
        let name = |s: &str| (!s.is_empty()).then(|| s.to_string());
        let add = |h: &mut Hierarchy, id: &str, role: &Value, rows: &[[&str; 3]]| {
            let d = h.dataset(id, id, role, rows.len() as u64);
            for (i, [s, a, src]) in rows.iter().enumerate() {
                h.row(d, i as u64, name(s), name(a), name(src));
            }
        };
        add(
            &mut h,
            "ds1",
            &inventory,
            &[
                ["North", "Compressor 1", "K-101 seal"],
                ["North", "Compressor 1", "K-101 vent"],
                ["North", "Separator", "V-201 PRV"],
                ["North", "", "Tank T-1"],
                ["South", "Wellpad 7", "W7 pneumatic"],
                ["", "Wellpad 9", "W9 pneumatic"],
                ["South", "Wellpad 7", ""],
                ["south", "Wellpad 8", "W8 tank"],
                ["North", "Separator", "K-101 vent"],
            ],
        );
        add(
            &mut h,
            "ds2",
            &locations,
            &[
                ["North", "Compressor 1", "K-101 seal"],
                ["North", "Compressor 1", "K-101 vent"],
                ["North", "Separator", ""],
                ["East", "", ""],
                ["South", "Wellpad 7", "W7 pneumatic"],
            ],
        );
        add(
            &mut h,
            "ds3",
            &survey,
            &[
                ["North", "", "K-101 seal"],
                ["North", "", "Flare stack"],
                ["", "", ""],
                ["", "", "Tank T-1"],
                ["West", "", ""],
            ],
        );
        h
    }

    #[test]
    fn names_are_trimmed_text_canonical_numbers_and_dates_and_fold_case_and_spaces() {
        assert_eq!(
            name_of(&json!("  K-101 seal \t")).as_deref(),
            Some("K-101 seal")
        );
        assert_eq!(name_of(&json!(" \u{a0} ")), None);
        assert_eq!(name_of(&json!(101.0)).as_deref(), Some("101"));
        assert_eq!(name_of(&json!(-0.0)).as_deref(), Some("0"));
        assert_eq!(name_of(&json!(true)).as_deref(), Some("true"));
        assert_eq!(
            name_of(&json!({ "date": "2026-03-02" })).as_deref(),
            Some("2026-03-02")
        );
        assert_eq!(
            name_of(&json!({ "geometry": { "type": "Point", "coordinates": [1, 2] } })),
            None
        );
        assert_eq!(folded_name("Well  Pad\u{a0}\tA"), "well pad a");
        assert_eq!(folded_name("ΟΔΟΣ"), "οδος");
    }

    #[test]
    fn the_hierarchy_sorts_by_code_units_and_flags_every_kind_of_conflict() {
        let h = project().finish();
        let sites: Vec<&str> = h["sites"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["name"].as_str().unwrap())
            .collect();
        assert_eq!(sites, ["East", "North", "South", "West", "south"]);
        let north = &h["sites"][1];
        assert_eq!(north["assets"][0]["sources"][0]["name"], "K-101 seal");
        assert_eq!(north["assets"][1]["sources"][0]["name"], "V-201 PRV");
        let at_site: Vec<&str> = north["sources"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["name"].as_str().unwrap())
            .collect();
        assert_eq!(at_site, ["Flare stack", "K-101 vent", "Tank T-1"]);
        assert_eq!(
            north["in"],
            json!([{ "datasetId": "ds1", "rows": 5 }, { "datasetId": "ds2", "rows": 3 }, { "datasetId": "ds3", "rows": 2 }])
        );
        assert_eq!(h["conflictCount"], 10);
        let kinds: Vec<String> = h["conflicts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| {
                format!(
                    "{} {} {} {}",
                    c["kind"].as_str().unwrap(),
                    c["level"].as_str().unwrap(),
                    c["site"].as_str().unwrap_or("-"),
                    c["names"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|n| n.as_str().unwrap())
                        .collect::<Vec<_>>()
                        .join("|")
                )
            })
            .collect();
        assert_eq!(
            kinds,
            [
                "missing-name site - ",
                "missing-name source - ",
                "two-assets source North K-101 vent",
                "similar-names site - South|south",
                "not-in-inventory site - East",
                "not-in-inventory site - West",
                "not-in-inventory source North Flare stack",
                "not-located site - south",
                "not-located source North Tank T-1",
                "not-located source North V-201 PRV",
            ]
        );
        assert_eq!(
            h["conflicts"][0]["rows"],
            json!([{ "datasetId": "ds1", "count": 1, "rowIds": [5] }, { "datasetId": "ds3", "count": 1, "rowIds": [3] }])
        );
        assert_eq!(
            h["conflicts"][2]["assets"],
            json!(["Compressor 1", "Separator"])
        );
        assert_eq!(
            h["conflicts"][2]["rows"],
            json!([{ "datasetId": "ds1", "count": 2, "rowIds": [1, 8] }, { "datasetId": "ds2", "count": 1, "rowIds": [1] }])
        );
        assert_eq!(
            h["conflicts"][3]["rows"],
            json!([{ "datasetId": "ds1", "count": 3, "rowIds": [4, 6, 7] }, { "datasetId": "ds2", "count": 1, "rowIds": [4] }])
        );
    }

    #[test]
    fn the_hierarchy_stops_at_its_limits() {
        let role = json!({ "kind": "locations", "site": "c0", "asset": null, "source": null, "technology": null });
        let mut h = Hierarchy::default();
        let d = h.dataset("ds1", "Sites", &role, 0);
        for i in 0..=MAX_HIERARCHY_NAMES {
            h.row(d, i as u64, Some(format!("S{i:06}")), None, None);
        }
        let out = h.finish();
        assert_eq!(out["truncated"], true);
        assert_eq!(out["sites"].as_array().unwrap().len(), MAX_HIERARCHY_NAMES);
        let inventory = json!({ "kind": "inventory", "site": "c0", "asset": null, "source": "c1", "technology": null });
        let survey = json!({ "kind": "measurements", "site": "c0", "asset": null, "source": null, "technology": "aerial-lidar" });
        let mut h = Hierarchy::default();
        let d = h.dataset("ds1", "Inventory", &inventory, 1);
        h.row(d, 0, Some("Home".into()), None, Some("S".into()));
        let d = h.dataset("ds2", "Survey", &survey, 0);
        for i in 0..=MAX_HIERARCHY_CONFLICTS {
            h.row(d, i as u64, Some(format!("X{i:04}")), None, None);
        }
        let out = h.finish();
        assert_eq!(out["conflictCount"], MAX_HIERARCHY_CONFLICTS + 1);
        assert_eq!(
            out["conflicts"].as_array().unwrap().len(),
            MAX_HIERARCHY_CONFLICTS
        );
    }

    #[test]
    fn a_role_is_checked_in_the_order_and_words_of_the_typescript_engine() {
        let ok = json!({
            "kind": "inventory", "site": "c0", "asset": null, "source": "c2", "rate": "c3",
            "uncertainty": null, "time": null, "hours": null, "wind": null, "technology": null,
        });
        assert!(role_problem(&ok).is_none());
        let text = |v: Value| role_problem(&v).map(|t| t.text);
        assert_eq!(
            text(json!("x")).as_deref(),
            Some("the role is not an object")
        );
        assert_eq!(
            text(json!({ "kind": "inventory" })).as_deref(),
            Some(
                "the role has no site, asset, source, rate, uncertainty, time, hours, wind, technology"
            )
        );
        let mut extra = ok.clone();
        extra["zeta"] = json!(1);
        extra["alpha"] = json!(2);
        assert_eq!(
            text(extra).as_deref(),
            Some("the role has the unknown member alpha, zeta")
        );
        let with = |k: &str, v: Value| {
            let mut r = ok.clone();
            r[k] = v;
            text(r)
        };
        assert_eq!(
            with("kind", json!("emissions")).as_deref(),
            Some("the kind is not inventory, locations, measurements or operations")
        );
        assert_eq!(
            with("rate", json!(3)).as_deref(),
            Some("the rate column is not a column ID or null")
        );
        assert_eq!(
            with("uncertainty", json!("")).as_deref(),
            Some("the uncertainty column is not a column ID or null")
        );
        assert_eq!(
            with("time", json!(true)).as_deref(),
            Some("the time column is not a column ID or null")
        );
        assert_eq!(
            with("hours", json!([])).as_deref(),
            Some("the hours column is not a column ID or null")
        );
        assert_eq!(
            with("wind", json!(false)).as_deref(),
            Some("the wind direction column is not a column ID or null")
        );
        let mut before = ok.clone();
        before.as_object_mut().unwrap().remove("wind");
        assert_eq!(text(before).as_deref(), Some("the role has no wind"));
        assert_eq!(
            with("asset", json!("")).as_deref(),
            Some("the asset column is not a column ID or null")
        );
        assert_eq!(
            with("source", json!(3)).as_deref(),
            Some("the source column is not a column ID or null")
        );
        assert_eq!(
            with("technology", json!("Aerial")).as_deref(),
            Some("the technology is not a technology ID or null")
        );
        assert_eq!(
            recorded_role(&ok)
                .as_object()
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            [
                "kind",
                "site",
                "asset",
                "source",
                "rate",
                "uncertainty",
                "time",
                "hours",
                "wind",
                "technology"
            ]
        );
    }

    #[test]
    fn a_run_signal_is_checked_in_the_order_and_words_of_the_typescript_engine() {
        let role = |signal: Value| {
            json!({
                "kind": "operations", "site": "c0", "asset": null, "source": null, "rate": null,
                "uncertainty": null, "time": "c1", "hours": null, "wind": null, "technology": null,
                "signal": signal,
            })
        };
        let text = |signal: Value| role_problem(&role(signal)).map(|t| t.text);
        let signal =
            |condition: Value| json!({ "column": "c2", "equipment": null, "condition": condition });
        let states = |running: Value, stopped: Value| {
            signal(json!({ "test": "states", "running": running, "stopped": stopped }))
        };
        let long = "x".repeat(MAX_STATE_LENGTH + 1);
        let many: Vec<String> = (0..=MAX_RUN_STATES).map(|i| i.to_string()).collect();
        for (value, problem) in [
            (Value::Null, "the run signal is not an object"),
            (
                json!({ "column": "c2" }),
                "the run signal has no equipment, condition",
            ),
            (
                json!({ "column": "c2", "equipment": null, "condition": {}, "unit": null }),
                "the run signal has the unknown member unit",
            ),
            (
                json!({ "column": "", "equipment": null, "condition": {} }),
                "the run signal's column is not a column ID",
            ),
            (
                json!({ "column": "c2", "equipment": 3, "condition": {} }),
                "the equipment column is not a column ID or null",
            ),
            (signal(json!([])), "the run condition is not an object"),
            (
                signal(json!({ "test": "equals" })),
                "the run condition is not states, above, at-least, below or at-most",
            ),
            (
                signal(json!({ "test": "above", "value": 1 })),
                "the run condition has no unit",
            ),
            (
                signal(json!({ "test": "states", "running": [], "stopped": [], "value": 1 })),
                "the run condition has the unknown member value",
            ),
            (
                signal(json!({ "test": "above", "value": "1", "unit": null })),
                "the threshold is not a finite number",
            ),
            (
                signal(json!({ "test": "below", "value": 1, "unit": "" })),
                "the threshold's unit is not a unit or null",
            ),
            (
                states(json!("on"), json!([])),
                "the running states are not a list of texts",
            ),
            (
                states(json!([]), json!([1])),
                "the stopped states are not a list of texts",
            ),
            (
                states(json!([]), json!([])),
                "the run condition names no state",
            ),
            (
                states(json!(many), json!([])),
                "the run condition names more than 200 states",
            ),
            (
                states(json!(["on "]), json!([])),
                "a state is empty or has spaces around it",
            ),
            (
                states(json!([long]), json!([])),
                "a state is longer than 200 characters",
            ),
            (
                states(json!(["on"]), json!(["off", "on"])),
                "the state on is named twice",
            ),
        ] {
            assert_eq!(text(value.clone()).as_deref(), Some(problem), "{value}");
        }
        // A role records its states in the order of their UTF-16 code units, and a threshold of -0 as 0.
        let given = role(states(
            json!(["run", "On", "\u{1F600}", "\u{FF5E}"]),
            json!([]),
        ));
        assert!(role_problem(&given).is_none());
        let recorded = recorded_role(&given);
        assert_eq!(
            recorded["signal"],
            states(json!(["On", "run", "\u{1F600}", "\u{FF5E}"]), json!([]))
        );
        assert_eq!(
            recorded.as_object().unwrap().keys().last().unwrap(),
            "signal"
        );
        assert_eq!(role_column_ids(&recorded), ["c0", "c1", "c2"]);
        assert_eq!(role_of_entry(&recorded), Some(recorded.clone()));
        let zero = role(signal(
            json!({ "test": "above", "value": -0.0, "unit": "kW" }),
        ));
        assert!(role_problem(&zero).is_none());
        assert_eq!(
            recorded_role(&zero)["signal"]["condition"].to_string(),
            r#"{"test":"above","value":0,"unit":"kW"}"#
        );
        // An entry whose run signal is not one reads as a role with none.
        assert_eq!(role_of_entry(&role(json!(1))).unwrap().get("signal"), None);
    }

    #[test]
    fn entries_of_protocols_0_26_and_0_31_read_with_the_new_columns_unset() {
        let old = json!({ "kind": "inventory", "site": "c0", "asset": null, "source": "c2", "technology": null });
        assert_eq!(
            role_of_entry(&old),
            Some(json!({
                "kind": "inventory", "site": "c0", "asset": null, "source": "c2", "rate": null,
                "uncertainty": null, "time": null, "hours": null, "wind": null, "technology": null,
            }))
        );
        let before = json!({
            "kind": "measurements", "site": "c0", "asset": null, "source": null, "rate": "c1",
            "uncertainty": null, "time": "c2", "hours": null, "technology": "aerial-lidar",
        });
        assert_eq!(
            role_of_entry(&before),
            Some(json!({
                "kind": "measurements", "site": "c0", "asset": null, "source": null, "rate": "c1",
                "uncertainty": null, "time": "c2", "hours": null, "wind": null,
                "technology": "aerial-lidar",
            }))
        );
        assert_eq!(role_of_entry(&Value::Null), None);
    }
}
