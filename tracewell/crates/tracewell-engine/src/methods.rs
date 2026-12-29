//! The register of calculation methods (FR-PRC-05, SAD decision D-42), read from the same file as
//! src/engine/methods.ts: each method the engines compute with, its sources, the range it applies
//! to and its reference cases. listMethods gives it with the SHA-256 of its file. The tests here
//! run every function case through this engine's own functions, as methods.test.ts runs them
//! through the TypeScript engine's; the conformance suite runs the dataset cases through the
//! protocol of both engines.

use crate::canonical::sha256_hex;
use serde_json::{Value, json};
use std::sync::OnceLock;

/// The register, byte for byte; never edited once released (a change is a new version).
pub const REGISTER_JSON: &str = include_str!("../../../src/engine/methods-2026.12.json");

/// The register as listMethods gives it: its file's version and SHA-256, and its methods in order.
pub fn register() -> &'static Value {
    static REGISTER: OnceLock<Value> = OnceLock::new();
    REGISTER.get_or_init(|| {
        let file: Value = serde_json::from_str(REGISTER_JSON)
            .expect("the register of calculation methods is JSON");
        assert_eq!(file["format"], "tracewell-methods");
        json!({
            "version": file["version"],
            "sha256": sha256_hex(REGISTER_JSON.as_bytes()),
            "basis": file["basis"],
            "methods": file["methods"],
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attribution::{Part, bearing_of, nearest_of, plane_at};
    use crate::compared_split::{
        CheckedSplit, DifferenceSplit, SplitOf, check_split, pairs_in, split_row,
    };
    use crate::compared_values::{Limits, Tally, agrees, percent_of};
    use crate::engine::health_score;
    use crate::geodesy::{
        Ellipsoid, Helmert, LambertConic, TransverseMercator, ellipsoid, from_geocentric, helmert,
        lambert_conic2, lcc_forward, lcc_reverse, tm_forward, tm_reverse, to_geocentric,
        transverse_mercator,
    };
    use crate::montecarlo::{Draws, percentile, spread_of};
    use crate::reconcile::{InventoryRate, MeasuredRate, Reconciler, SiteRows, time_ms};
    use crate::run_signals::{Condition, ReadingUse, RunReadings};
    use crate::time::MS_PER_DAY;
    use std::collections::BTreeSet;

    const D2R: f64 = std::f64::consts::PI / 180.0;

    fn num(input: &Value, key: &str) -> f64 {
        input[key]
            .as_f64()
            .unwrap_or_else(|| panic!("the input {key} is not a number"))
    }

    fn flag(input: &Value, key: &str) -> bool {
        input[key]
            .as_bool()
            .unwrap_or_else(|| panic!("the input {key} is not true or false"))
    }

    fn list<'a>(input: &'a Value, what: &str) -> &'a Vec<Value> {
        input
            .as_array()
            .unwrap_or_else(|| panic!("{what} is not a list"))
    }

    fn numbers(input: &Value, key: &str) -> Vec<f64> {
        list(&input[key], key)
            .iter()
            .map(|v| {
                v.as_f64()
                    .unwrap_or_else(|| panic!("{key} holds something other than numbers"))
            })
            .collect()
    }

    fn count(input: &Value) -> usize {
        num(input, "count") as usize
    }

    fn state_of(input: &Value) -> [u32; 4] {
        let s = numbers(input, "state");
        assert_eq!(s.len(), 4, "the input state is not four numbers");
        [s[0] as u32, s[1] as u32, s[2] as u32, s[3] as u32]
    }

    /// An ellipsoid by its semi-major axis and its inverse flattening or semi-minor axis.
    fn ellipsoid_of(input: &Value) -> Ellipsoid {
        let e = &input["ellipsoid"];
        let a = num(e, "a");
        let f = if e.get("invF").is_some() {
            1.0 / num(e, "invF")
        } else {
            (a - num(e, "b")) / a
        };
        ellipsoid(a, f)
    }

    fn tm_of(input: &Value) -> TransverseMercator {
        transverse_mercator(
            ellipsoid_of(input),
            num(input, "latitudeOrigin") * D2R,
            num(input, "longitudeOrigin") * D2R,
            num(input, "scale"),
            num(input, "falseEasting"),
            num(input, "falseNorthing"),
        )
    }

    /// The projection in metres, and the length of the case's unit in metres.
    fn lcc_of(input: &Value) -> (LambertConic, f64) {
        let unit = num(input, "unit");
        let p = lambert_conic2(
            ellipsoid_of(input),
            num(input, "latitudeOrigin") * D2R,
            num(input, "longitudeOrigin") * D2R,
            num(input, "parallel1") * D2R,
            num(input, "parallel2") * D2R,
            num(input, "falseEasting") * unit,
            num(input, "falseNorthing") * unit,
        );
        (p, unit)
    }

    fn degrees((phi, lambda): (f64, f64)) -> Value {
        json!({ "latitude": phi / D2R, "longitude": lambda / D2R })
    }

    fn measured_rate(v: &Value) -> MeasuredRate {
        MeasuredRate {
            detected: flag(v, "detected"),
            rate: num(v, "rate"),
            spread: spread_of(num(v, "uncertainty")),
        }
    }

    /// The readings of one site's run signals, weighed as the engine weighs them, in hours.
    fn site_run_time(input: &Value) -> Value {
        let day = |key: &str| {
            time_ms(&json!({ "date": input[key] }))
                .unwrap_or_else(|| panic!("the input {key} is not a day"))
        };
        let (from, to) = (day("from"), day("to") + MS_PER_DAY);
        let condition = Condition::of(&input["condition"]);
        let mut all = RunReadings::new(from, to);
        let readings = list(&input["readings"], "readings");
        for r in readings {
            let time = &r["time"];
            all.add(
                num(r, "dataset") as usize,
                "A",
                r["equipment"].as_str().map(String::from),
                time_ms(time).expect("a reading has a date or a date-time"),
                !time["date"].is_null(),
                condition.state_of(&r["value"]),
            );
        }
        all.weigh();
        let site = all.sites.get("A").copied().expect("a reading counts");
        let hours = |ms: i64| ms as f64 / 3_600_000.0;
        let held: Vec<f64> = (0..readings.len())
            .map(|i| match all.used(i) {
                ReadingUse::Held(ms) => hours(ms),
                ReadingUse::LeftOut(_) => 0.0,
            })
            .collect();
        json!({
            "running": hours(site.running),
            "stopped": hours(site.stopped),
            "unknown": hours(to - from - site.running - site.stopped),
            "held": held,
        })
    }

    /// One site through the reconciliation, as the engine reconciles each site.
    fn reconcile_site(input: &Value) -> Value {
        let mut r = Reconciler::new(
            num(input, "seed") as u32,
            num(input, "iterations") as usize,
            num(input, "periodHours"),
        );
        let inventory = list(&input["inventory"], "inventory")
            .iter()
            .map(|row| InventoryRate {
                rate: num(row, "rate"),
                spread: spread_of(num(row, "uncertainty")),
            })
            .collect();
        let visits = list(&input["visits"], "visits")
            .iter()
            .map(|visit| {
                list(visit, "a visit")
                    .iter()
                    .map(|group| list(group, "a group").iter().map(measured_rate).collect())
                    .collect()
            })
            .collect();
        r.add(&SiteRows {
            name: input["site"]
                .as_str()
                .expect("the input site is a name")
                .into(),
            inventory,
            visits,
            operating_hours: input["operatingHours"].as_f64(),
            unknown_hours: None,
            screening: 0,
            adjustment: None,
        });
        let (sites, _, _) = r.finish();
        let s = &sites[0];
        json!({
            "inventory": s["inventory"]["value"],
            "inventoryLow": s["inventory"]["low"],
            "inventoryHigh": s["inventory"]["high"],
            "measured": s["measured"]["value"],
            "gap": s["gap"]["value"],
            "ratio": s["ratio"]["value"],
            "operatingFraction": s["operatingFraction"],
            "nonDetectsAtZero": s["sensitivity"]["nonDetectsAtZero"],
            "nonDetectsAtThreshold": s["sensitivity"]["nonDetectsAtThreshold"],
            "operatingAllPeriod": s["sensitivity"]["operatingAllPeriod"],
        })
    }

    /// Values compared as the comparison compares them: each row with both, and all of them
    /// together.
    fn compare_values(input: &Value) -> Value {
        type Row = (Option<f64>, Option<f64>);
        let limits = Limits {
            amount: input["amount"].as_f64(),
            percent: input["percent"].as_f64(),
        };
        let rows_of = |key: &str| -> Vec<Row> {
            list(&input[key], key)
                .iter()
                .map(|r| (r[0].as_f64(), r[1].as_f64()))
                .collect()
        };
        let tally_of = |rows: &[Row]| {
            let mut tally = Tally::default();
            for &(l, r) in rows {
                let agree = l.zip(r).is_some_and(|(l, r)| agrees(l, r, limits));
                tally.add(l, r, agree, false);
            }
            tally
        };
        let rows = rows_of("values");
        let both: Vec<(f64, f64)> = rows.iter().filter_map(|&(l, r)| l.zip(r)).collect();
        let percentages: Option<Vec<f64>> =
            both.iter().map(|&(l, r)| percent_of(l - r, r)).collect();
        let agree: Vec<u8> = both
            .iter()
            .map(|&(l, r)| u8::from(agrees(l, r, limits)))
            .collect();
        let all = tally_of(&rows);
        let t = all.result(input["basis"].as_str().expect("a basis is total or mean"));
        let moved = (!input["moved"].is_null())
            .then(|| u8::from(tally_of(&rows_of("moved")).clearly_better_than(&all)));
        json!({
            "percentages": percentages,
            "agree": agree,
            "compared": t["compared"],
            "left": t["left"],
            "right": t["right"],
            "difference": t["difference"],
            "percent": t["percent"],
            "onlyLeft": t["onlyLeft"]["rows"],
            "onlyRight": t["onlyRight"]["rows"],
            "moved": moved,
        })
    }

    /// Rows split as the comparison splits them and added up. Each side of a row is the value and
    /// then its factors, in the units named, by which the engine checks what they multiply to; or
    /// plain numbers.
    fn split_difference(input: &Value) -> Value {
        let side = |key: &str| -> Vec<Vec<Option<f64>>> {
            list(&input[key], key)
                .iter()
                .map(|row| list(row, "a row").iter().map(Value::as_f64).collect())
                .collect()
        };
        let (lefts, rights) = (side("left"), side("right"));
        let factors = lefts[0].len() - 1;
        let places = DifferenceSplit {
            of: 0,
            by: (1..=factors).collect(),
        };
        let split = if input["units"].is_null() {
            CheckedSplit { places, scale: 1.0 }
        } else {
            let units: Vec<(String, Option<&str>)> = list(&input["units"], "units")
                .iter()
                .enumerate()
                .map(|(i, unit)| (format!("x{i}"), unit.as_str()))
                .collect();
            let columns: Vec<(&str, Option<&str>)> =
                units.iter().map(|(name, u)| (name.as_str(), *u)).collect();
            check_split(places, &pairs_in(&columns), false)
                .map_err(|e| e.message)
                .expect("factors that multiply to the value")
        };
        let mut all = SplitOf::new(factors);
        for (left, right) in lefts.iter().zip(&rights) {
            if let Some(row) = split_row(&split, left, right) {
                all.add(row.as_ref());
            }
        }
        let basis = input["basis"].as_str().expect("a basis is total or mean");
        let t = all.result(basis).json();
        let parts = |figure: &str| -> Vec<Value> {
            let parts = t["parts"].as_array().expect("the parts are listed");
            parts.iter().map(|p| p[figure].clone()).collect()
        };
        json!({
            "rows": t["rows"],
            "lacking": t["lacking"],
            "difference": t["value"]["difference"],
            "percent": t["value"]["percent"],
            "product": t["product"]["difference"],
            "parts": parts("difference"),
            "percentages": parts("percent"),
            "rest": t["rest"]["difference"],
            "restPercent": t["rest"]["percent"],
        })
    }

    /// Runs a case's function on its input, giving every output the function has.
    fn run(function: &str, input: &Value) -> Value {
        match function {
            "geographic_to_geocentric" => {
                let (x, y, z) = to_geocentric(
                    &ellipsoid_of(input),
                    num(input, "latitude") * D2R,
                    num(input, "longitude") * D2R,
                );
                json!({ "x": x, "y": y, "z": z })
            }
            "geocentric_to_geographic" => degrees(from_geocentric(
                &ellipsoid_of(input),
                num(input, "x"),
                num(input, "y"),
                num(input, "z"),
            )),
            "helmert" => {
                let h = Helmert {
                    tx: num(input, "tx"),
                    ty: num(input, "ty"),
                    tz: num(input, "tz"),
                    rx: num(input, "rx"),
                    ry: num(input, "ry"),
                    rz: num(input, "rz"),
                    ds: num(input, "ds"),
                    position_vector: flag(input, "positionVector"),
                };
                let (x, y, z) = helmert(
                    &h,
                    flag(input, "reverse"),
                    num(input, "x"),
                    num(input, "y"),
                    num(input, "z"),
                );
                json!({ "x": x, "y": y, "z": z })
            }
            "tm_forward" => {
                let (e, n) = tm_forward(
                    &tm_of(input),
                    num(input, "latitude") * D2R,
                    num(input, "longitude") * D2R,
                );
                json!({ "easting": e, "northing": n })
            }
            "tm_reverse" => degrees(tm_reverse(
                &tm_of(input),
                num(input, "easting"),
                num(input, "northing"),
            )),
            "tm_round_trip" => {
                let tm = tm_of(input);
                let (e, n) = tm_forward(
                    &tm,
                    num(input, "latitude") * D2R,
                    num(input, "longitude") * D2R,
                );
                degrees(tm_reverse(&tm, e, n))
            }
            "lcc2_forward" => {
                let (p, unit) = lcc_of(input);
                let (e, n) = lcc_forward(
                    &p,
                    num(input, "latitude") * D2R,
                    num(input, "longitude") * D2R,
                );
                json!({ "easting": e / unit, "northing": n / unit })
            }
            "lcc2_reverse" => {
                let (p, unit) = lcc_of(input);
                degrees(lcc_reverse(
                    &p,
                    num(input, "easting") * unit,
                    num(input, "northing") * unit,
                ))
            }
            "xoshiro128ss" => {
                let mut d = Draws::from_state(state_of(input));
                let outputs: Vec<f64> = (0..count(input)).map(|_| d.next_u32() as f64).collect();
                json!({ "outputs": outputs })
            }
            "normal_draws" => {
                let mut d = Draws::from_state(state_of(input));
                let draws: Vec<f64> = (0..count(input)).map(|_| d.normal()).collect();
                json!({ "draws": draws })
            }
            "lognormal_spread" => {
                let s = spread_of(num(input, "uncertainty"));
                json!({ "sigma": s.sigma, "half": s.half })
            }
            "lognormal_draws" => {
                let mut d = Draws::from_state(state_of(input));
                let spread = spread_of(num(input, "uncertainty"));
                let mean = num(input, "mean");
                let draws: Vec<f64> = (0..count(input))
                    .map(|_| d.lognormal(mean, spread))
                    .collect();
                json!({ "draws": draws })
            }
            "percentile" => {
                let mut values = numbers(input, "values");
                values.sort_by(f64::total_cmp);
                json!({ "value": percentile(&values, num(input, "p")) })
            }
            "site_run_time" => site_run_time(input),
            "reconcile_site" => reconcile_site(input),
            "tangent_plane" => {
                let o = plane_at(num(input, "longitude0"), num(input, "latitude0"));
                let at = [num(input, "longitude"), num(input, "latitude")];
                let n = nearest_of(&[Part::Point(at)], &o).expect("the point has a position");
                json!({ "distance": n.d2.sqrt(), "bearing": bearing_of(n.x, n.y) })
            }
            "health_score" => json!({
                "score": health_score(num(input, "rows") as u64, num(input, "affected") as u64)
            }),
            "compare_values" => compare_values(input),
            "split_difference" => split_difference(input),
            other => panic!("the register names a function this engine does not run: {other}"),
        }
    }

    fn as_numbers(v: &Value, what: &str) -> Vec<f64> {
        match v {
            Value::Array(a) => a
                .iter()
                .map(|x| {
                    x.as_f64()
                        .unwrap_or_else(|| panic!("{what} is not numbers"))
                })
                .collect(),
            x => vec![
                x.as_f64()
                    .unwrap_or_else(|| panic!("{what} is not a number")),
            ],
        }
    }

    /// Each expected output, within the case's tolerance of what the function gave.
    fn check(case: &Value, got: &Value) {
        let title = case["title"].as_str().unwrap_or_default();
        let expect = case["expect"].as_object().expect("a case expects outputs");
        for (name, want) in expect {
            let tolerance = match &case["tolerance"] {
                Value::Number(t) => t.as_f64().expect("a tolerance is a number"),
                t => t[name]
                    .as_f64()
                    .unwrap_or_else(|| panic!("{title}: no tolerance for {name}")),
            };
            let value = &got[name];
            assert!(!value.is_null(), "{title}: the function gives no {name}");
            let wants = as_numbers(want, name);
            let values = as_numbers(value, name);
            assert_eq!(values.len(), wants.len(), "{title}: {name}");
            for (i, (v, w)) in values.iter().zip(&wants).enumerate() {
                assert!(
                    (v - w).abs() <= tolerance,
                    "{title}: {name}[{i}] is {v}, expected {w} ± {tolerance}"
                );
            }
        }
    }

    #[test]
    fn the_register_is_read_from_its_file_with_the_sha256_of_the_file() {
        let r = register();
        let file: Value = serde_json::from_str(REGISTER_JSON).unwrap();
        assert_eq!(r["version"], "2026.12");
        assert_eq!(r["sha256"], sha256_hex(REGISTER_JSON.as_bytes()));
        assert_eq!(r["basis"], file["basis"]);
        assert_eq!(r["methods"], file["methods"]);
        let keys: Vec<&String> = r.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["version", "sha256", "basis", "methods"]);
    }

    #[test]
    fn every_function_case_gives_what_the_register_expects() {
        let mut functions = BTreeSet::new();
        let mut cases = 0;
        for m in register()["methods"].as_array().unwrap() {
            for c in m["cases"].as_array().unwrap() {
                if c["kind"] != "function" {
                    continue;
                }
                let function = c["function"].as_str().unwrap();
                check(c, &run(function, &c["input"]));
                functions.insert(function);
                cases += 1;
            }
        }
        assert_eq!(cases, 50);
        assert_eq!(functions.len(), 19, "{functions:?}");
    }

    #[test]
    fn a_wrong_expectation_fails() {
        let case = json!({
            "title": "wrong",
            "expect": { "score": 71.5 },
            "tolerance": 0.01,
        });
        let got = run("health_score", &json!({ "rows": 7, "affected": 2 }));
        assert_eq!(got["score"], 71.4);
        assert!(std::panic::catch_unwind(|| check(&case, &got)).is_err());
    }
}
