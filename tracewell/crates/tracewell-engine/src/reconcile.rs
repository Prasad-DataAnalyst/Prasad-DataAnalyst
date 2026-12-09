//! The methane reconciliation (R1, FR-MET-04 to FR-MET-07, SAD decision D-36): its settings, as
//! reconciliation.ts in the TypeScript engine checks them, with the same rules and messages.

use serde_json::{Map, Value};

use crate::error::Text;
use crate::time::days_from_civil;
use crate::tx;

/// The longest period a reconciliation covers, in days: ten years (MAX_RECONCILIATION_DAYS).
pub const MAX_RECONCILIATION_DAYS: i64 = 3660;
pub const MIN_ITERATIONS: u64 = 100;
pub const MAX_ITERATIONS: u64 = 100_000;
/// The largest relative uncertainty a setting states, plus or minus percent.
pub const MAX_RECONCILIATION_UNCERTAINTY: f64 = 1000.0;
pub const MAX_SEED: u64 = 4_294_967_295;

const KEYS: [&str; 5] = ["from", "to", "inventoryUncertainty", "iterations", "seed"];

fn is_leap(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || y % 400 == 0
}

/// Days since 1970-01-01 of a date's canonical text, YYYY-MM-DD naming a day that exists, or
/// None (dayNumber).
pub fn day_number(v: &Value) -> Option<i64> {
    let text = v.as_str()?;
    let b = text.as_bytes();
    let digits = |r: std::ops::Range<usize>| b[r].iter().all(u8::is_ascii_digit);
    if b.len() != 10
        || b[4] != b'-'
        || b[7] != b'-'
        || !digits(0..4)
        || !digits(5..7)
        || !digits(8..10)
    {
        return None;
    }
    let num = |r: std::ops::Range<usize>| text[r].parse::<i64>().ok();
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let days_in_month = match m {
        2 if is_leap(y) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return None,
    };
    (1..=days_in_month)
        .contains(&d)
        .then(|| days_from_civil(y, m, d))
}

/// A whole number within a range, as a JSON number may hold it (2 and 2.0 alike).
fn whole(v: &Value, min: u64, max: u64) -> bool {
    v.as_f64()
        .is_some_and(|n| n.fract() == 0.0 && n >= min as f64 && n <= max as f64)
}

/// Why a value is not a reconciliation's settings, or None when it is (reconciliationProblem).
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
    let Some(from) = day_number(&o["from"]) else {
        return Some(tx!(
            "the first day of the period is not a date as YYYY-MM-DD"
        ));
    };
    let Some(to) = day_number(&o["to"]) else {
        return Some(tx!(
            "the last day of the period is not a date as YYYY-MM-DD"
        ));
    };
    if to < from {
        return Some(tx!("the period ends before it starts"));
    }
    if to - from + 1 > MAX_RECONCILIATION_DAYS {
        return Some(tx!(
            "the period is longer than {} days",
            MAX_RECONCILIATION_DAYS
        ));
    }
    let u = o["inventoryUncertainty"].as_f64();
    if !u.is_some_and(|u| u.is_finite() && u > 0.0 && u <= MAX_RECONCILIATION_UNCERTAINTY) {
        return Some(tx!(
            "the inventory's uncertainty is not a number greater than 0 and at most {}",
            MAX_RECONCILIATION_UNCERTAINTY
        ));
    }
    if !whole(&o["iterations"], MIN_ITERATIONS, MAX_ITERATIONS) {
        return Some(tx!(
            "the number of draws is not a whole number from {} to {}",
            MIN_ITERATIONS,
            MAX_ITERATIONS
        ));
    }
    if !whole(&o["seed"], 0, MAX_SEED) {
        return Some(tx!("the seed is not a whole number from 0 to {}", MAX_SEED));
    }
    None
}

/// Valid settings as a project records them, their members in their order
/// (recordedReconciliation).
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
        let ok = json!({ "from": "2026-01-01", "to": "2026-12-31", "inventoryUncertainty": 30, "iterations": 5000, "seed": 1 });
        assert!(settings_problem(&ok).is_none());
        let text = |v: Value| settings_problem(&v).map(|t| t.text);
        let with = |k: &str, v: Value| {
            let mut s = ok.clone();
            s[k] = v;
            text(s)
        };
        assert_eq!(
            text(json!([])).as_deref(),
            Some("the settings are not an object")
        );
        assert_eq!(
            text(json!({ "from": "2026-01-01" })).as_deref(),
            Some("the settings have no to, inventoryUncertainty, iterations, seed")
        );
        let mut extra = ok.clone();
        extra["zeta"] = json!(1);
        extra["Alpha"] = json!(1);
        assert_eq!(
            text(extra).as_deref(),
            Some("the settings have the unknown member Alpha, zeta")
        );
        assert_eq!(
            with("from", json!("2026-02-30")).as_deref(),
            Some("the first day of the period is not a date as YYYY-MM-DD")
        );
        assert_eq!(
            with("to", json!("31/12/2026")).as_deref(),
            Some("the last day of the period is not a date as YYYY-MM-DD")
        );
        assert_eq!(
            with("to", json!("2025-12-31")).as_deref(),
            Some("the period ends before it starts")
        );
        assert_eq!(
            with("to", json!("2036-01-09")).as_deref(),
            Some("the period is longer than 3660 days")
        );
        assert!(with("to", json!("2036-01-08")).is_none());
        assert_eq!(
            with("inventoryUncertainty", json!(0)).as_deref(),
            Some("the inventory's uncertainty is not a number greater than 0 and at most 1000")
        );
        assert_eq!(
            with("iterations", json!(99)).as_deref(),
            Some("the number of draws is not a whole number from 100 to 100000")
        );
        assert_eq!(
            with("seed", json!(1.5)).as_deref(),
            Some("the seed is not a whole number from 0 to 4294967295")
        );
        assert_eq!(day_number(&json!("1970-01-02")), Some(1));
        assert_eq!(day_number(&json!("2024-02-29")), Some(19782));
        assert_eq!(day_number(&json!("2023-02-29")), None);
        assert_eq!(day_number(&json!("0050-01-01")), Some(-701_265));
    }
}
