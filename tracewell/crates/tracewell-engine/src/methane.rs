//! The methane module (R1, SAD decision D-34), as model/methane.ts and src/methane define it: the
//! built-in technology library, read from the same file, and the same validation, messages and
//! order of a project's technologies (FR-MET-01, FR-MET-13).

use crate::canonical::sha256_hex;
use crate::error::Text;
use crate::tx;
use crate::units::is_js_space;
use serde_json::{Map, Value, json};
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

/// The library as a project summary states it, beside the project's technologies.
pub fn summary(technologies: &[Value]) -> Value {
    let lib = library();
    json!({
        "library": { "version": lib.version, "sha256": lib.sha256, "technologies": lib.technologies },
        "technologies": technologies,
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

fn keys_problem(v: &Map<String, Value>, keys: &[&str], technology: bool) -> Option<Text> {
    let missing: Vec<&str> = keys
        .iter()
        .filter(|k| !v.contains_key(**k))
        .copied()
        .collect();
    if !missing.is_empty() {
        let names = missing.join(", ");
        return Some(if technology {
            tx!("the technology has no {}", names)
        } else {
            tx!("the detection threshold has no {}", names)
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
        return Some(if technology {
            tx!("the technology has the unknown member {}", names)
        } else {
            tx!("the detection threshold has the unknown member {}", names)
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
    if let Some(problem) = keys_problem(t, &THRESHOLD_KEYS, false) {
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
    if let Some(problem) = keys_problem(t, &KEYS, true) {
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
}
