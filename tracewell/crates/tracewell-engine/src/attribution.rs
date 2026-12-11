//! How measurements are attributed to the equipment that emitted them (R1, FR-MET-03, SAD
//! decision D-38): the settings, as model/attribution.ts checks them, with the same rules and
//! messages.

use serde_json::{Map, Value};

use crate::error::Text;
use crate::tx;

/// The longest radius, in metres (MAX_ATTRIBUTION_RADIUS).
pub const MAX_ATTRIBUTION_RADIUS: f64 = 50_000.0;
/// The widest wind tolerance, in degrees either side (MAX_WIND_TOLERANCE).
pub const MAX_WIND_TOLERANCE: f64 = 90.0;

const KEYS: [&str; 3] = ["radius", "near", "windTolerance"];

/// Why a value is not an attribution's settings, or None when it is (attributionProblem).
pub fn settings_problem(v: &Value) -> Option<Text> {
    let Some(o) = v.as_object() else {
        return Some(tx!("the settings are not an object"));
    };
    let missing: Vec<&str> = KEYS
        .iter()
        .copied()
        .filter(|k| !o.contains_key(*k))
        .collect();
    if !missing.is_empty() {
        return Some(tx!("the settings have no {}", missing.join(", ")));
    }
    let mut extra: Vec<&String> = o.keys().filter(|k| !KEYS.contains(&k.as_str())).collect();
    extra.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    if !extra.is_empty() {
        let names: Vec<&str> = extra.iter().map(|k| k.as_str()).collect();
        return Some(tx!(
            "the settings have the unknown member {}",
            names.join(", ")
        ));
    }
    let finite = |k: &str| o[k].as_f64().filter(|x| x.is_finite());
    let Some(radius) = finite("radius").filter(|r| *r > 0.0 && *r <= MAX_ATTRIBUTION_RADIUS) else {
        return Some(tx!(
            "the radius is not a distance in metres greater than 0 and at most {}",
            MAX_ATTRIBUTION_RADIUS
        ));
    };
    let Some(near) = finite("near").filter(|n| *n >= 0.0 && *n <= MAX_ATTRIBUTION_RADIUS) else {
        return Some(tx!(
            "the near distance is not a distance in metres from 0 to {}",
            MAX_ATTRIBUTION_RADIUS
        ));
    };
    if near > radius {
        return Some(tx!("the near distance is greater than the radius"));
    }
    if !finite("windTolerance").is_some_and(|t| t > 0.0 && t <= MAX_WIND_TOLERANCE) {
        return Some(tx!(
            "the wind tolerance is not an angle in degrees greater than 0 and at most {}",
            MAX_WIND_TOLERANCE
        ));
    }
    None
}

/// Valid settings as a project records them, their members in their order (recordedAttribution).
pub fn recorded_settings(s: &Value) -> Value {
    let mut m = Map::new();
    for k in KEYS {
        m.insert(k.into(), s[k].clone());
    }
    Value::Object(m)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn settings_are_checked_in_the_order_and_words_of_the_typescript_engine() {
        let ok = json!({ "radius": 200, "near": 50, "windTolerance": 45 });
        let text = |v: Value| settings_problem(&v).map(|t| t.text);
        assert_eq!(text(ok.clone()), None);
        assert_eq!(
            text(json!({ "radius": 50000, "near": 50000, "windTolerance": 90 })),
            None
        );
        assert_eq!(
            text(json!({ "radius": 0.5, "near": 0, "windTolerance": 0.5 })),
            None
        );
        assert_eq!(
            text(json!(null)).as_deref(),
            Some("the settings are not an object")
        );
        assert_eq!(
            text(json!({ "near": 50 })).as_deref(),
            Some("the settings have no radius, windTolerance")
        );
        let mut extra = ok.clone();
        extra["z"] = json!(1);
        extra["a"] = json!(2);
        assert_eq!(
            text(extra).as_deref(),
            Some("the settings have the unknown member a, z")
        );
        let with = |k: &str, v: Value| {
            let mut s = ok.clone();
            s[k] = v;
            text(s)
        };
        let radius = "the radius is not a distance in metres greater than 0 and at most 50000";
        assert_eq!(with("radius", json!(0)).as_deref(), Some(radius));
        assert_eq!(with("radius", json!(50000.5)).as_deref(), Some(radius));
        assert_eq!(with("radius", json!("200")).as_deref(), Some(radius));
        let near = "the near distance is not a distance in metres from 0 to 50000";
        assert_eq!(with("near", json!(-1)).as_deref(), Some(near));
        assert_eq!(with("near", json!(null)).as_deref(), Some(near));
        assert_eq!(
            with("near", json!(201)).as_deref(),
            Some("the near distance is greater than the radius")
        );
        let tolerance =
            "the wind tolerance is not an angle in degrees greater than 0 and at most 90";
        assert_eq!(with("windTolerance", json!(0)).as_deref(), Some(tolerance));
        assert_eq!(with("windTolerance", json!(91)).as_deref(), Some(tolerance));
        assert_eq!(
            text(json!({ "radius": -5, "near": 10, "windTolerance": 0 })).as_deref(),
            Some(radius)
        );
        let shuffled = json!({ "windTolerance": 30, "near": 10, "radius": 100 });
        assert_eq!(
            recorded_settings(&shuffled)
                .as_object()
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            ["radius", "near", "windTolerance"]
        );
    }
}
