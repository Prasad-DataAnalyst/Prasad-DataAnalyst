//! The methane reconciliation (R1, FR-MET-04 to FR-MET-07, FR-MET-13, SAD decision D-36): its
//! settings, as model/reconciliation.ts checks them, with the same rules and messages; the rows it
//! reads, as engine/reconcile.ts reads them; and its arithmetic, as methane/reconcile.ts does it,
//! operation for operation and in the same order, so both engines give the same bits. Asked for
//! one site's rows (getReconciliationSite, FR-MET-08), the same reading keeps them as it goes.
//! With attribution settings, a measurement that names no site is attributed as attribution.rs
//! attributes it (FR-MET-03, SAD decision D-38), and counted at the site it is attributed to. A
//! site's operating hours are those its rows state and the time its equipment ran by run_signals.rs
//! (decision D-50), whose readings are all read before the rest.

use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Map, Value, json};

use crate::attribution::{RowPoints, attribute_at, attributor_of, wind_direction};
use crate::coverage::{CoverageSite, coverage_of};
use crate::engine::{Dataset, Engine, role_columns_problem};
use crate::error::{EngineError, Result, Text};
use crate::import::quote_ident;
use crate::montecarlo::{Draws, Spread, range95, spread_of};
use crate::parse::Kind;
use crate::rules::PackSet;
use crate::run_signals::{Condition, ReadingUse, RunReadings, RunState};
use crate::steps::{Method, conversion_method};
use crate::time::{MS_PER_DAY, date_text, days_from_civil, millis_from_iso};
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

/// The hours in a reconciliation's period: whole days of 24 hours (periodHours).
pub fn period_hours(s: &Value) -> f64 {
    let days = day_number(&s["to"]).unwrap_or(0) - day_number(&s["from"]).unwrap_or(0) + 1;
    (days * 24) as f64
}

// ---------------------------------------------------------------------------------------------
// Investigations (model/reconciliation.ts; FR-MET-09, decision D-37)

/// What an investigation may find had caused a gap (INVESTIGATION_CAUSES).
pub const INVESTIGATION_CAUSES: [&str; 6] = [
    "missing-source",
    "inventory-rate",
    "intermittent",
    "measurement",
    "attribution",
    "other",
];
/// The longest site name an investigation takes, in UTF-16 code units (MAX_SITE_NAME).
pub const MAX_SITE_NAME: usize = 200;
/// The longest explanation, in UTF-16 code units, without the spaces around it (MAX_EXPLANATION).
pub const MAX_EXPLANATION: usize = 1000;
/// The most investigations a project holds (MAX_INVESTIGATIONS).
pub const MAX_INVESTIGATIONS: usize = 1000;

const INVESTIGATION_KEYS: [&str; 5] = ["site", "cause", "explanation", "adjustment", "uncertainty"];

/// Text without the spaces around it, as JavaScript's trim takes them away.
pub fn js_trimmed(s: &str) -> &str {
    s.trim_matches(crate::units::is_js_space)
}

fn utf16_units(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Why a value is not an investigation, or None when it is one (investigationProblem).
pub fn investigation_problem(v: &Value) -> Option<Text> {
    let Some(o) = v.as_object() else {
        return Some(tx!("the investigation is not an object"));
    };
    let missing: Vec<&str> = INVESTIGATION_KEYS
        .iter()
        .copied()
        .filter(|k| !o.contains_key(*k))
        .collect();
    if !missing.is_empty() {
        return Some(tx!("the investigation has no {}", missing.join(", ")));
    }
    let mut extra: Vec<&String> = o
        .keys()
        .filter(|k| !INVESTIGATION_KEYS.contains(&k.as_str()))
        .collect();
    extra.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    if !extra.is_empty() {
        let names: Vec<&str> = extra.iter().map(|k| k.as_str()).collect();
        return Some(tx!(
            "the investigation has the unknown member {}",
            names.join(", ")
        ));
    }
    let Some(site) = o["site"].as_str() else {
        return Some(tx!("the site is not text"));
    };
    if js_trimmed(site).is_empty() {
        return Some(tx!("the investigation names no site"));
    }
    if utf16_units(js_trimmed(site)) > MAX_SITE_NAME {
        return Some(tx!(
            "the site's name is longer than {} characters",
            MAX_SITE_NAME
        ));
    }
    if !o["cause"]
        .as_str()
        .is_some_and(|c| INVESTIGATION_CAUSES.contains(&c))
    {
        return Some(tx!(
            "the cause is not one of missing-source, inventory-rate, intermittent, measurement, attribution and other"
        ));
    }
    let Some(explanation) = o["explanation"].as_str() else {
        return Some(tx!("the explanation is not text"));
    };
    if js_trimmed(explanation).is_empty() {
        return Some(tx!("the investigation has no explanation"));
    }
    if utf16_units(js_trimmed(explanation)) > MAX_EXPLANATION {
        return Some(tx!(
            "the explanation is longer than {} characters",
            MAX_EXPLANATION
        ));
    }
    let a = o["adjustment"].as_f64();
    if !a.is_some_and(|a| a.is_finite() && (-MAX_RATE..=MAX_RATE).contains(&a)) {
        return Some(tx!(
            "the adjustment is not a number of kg/h from {} to {}",
            -MAX_RATE,
            MAX_RATE
        ));
    }
    let u = &o["uncertainty"];
    if !u.is_null()
        && !u
            .as_f64()
            .is_some_and(|u| u.is_finite() && u > 0.0 && u <= MAX_RECONCILIATION_UNCERTAINTY)
    {
        return Some(tx!(
            "the adjustment's uncertainty is not a percentage greater than 0 and at most {}",
            MAX_RECONCILIATION_UNCERTAINTY
        ));
    }
    if a == Some(0.0) && !u.is_null() {
        return Some(tx!("an adjustment of 0 has no uncertainty"));
    }
    None
}

/// A valid investigation as a project records it: its members in their order, its texts trimmed
/// (recordedInvestigation).
pub fn recorded_investigation(i: &Value) -> Value {
    let text = |k: &str| json!(js_trimmed(i[k].as_str().unwrap_or_default()));
    // JSON has no -0, so the log would read it back as 0.
    let adjustment = if i["adjustment"].as_f64() == Some(0.0) {
        json!(0)
    } else {
        i["adjustment"].clone()
    };
    let mut m = Map::new();
    m.insert("site".into(), text("site"));
    m.insert("cause".into(), i["cause"].clone());
    m.insert("explanation".into(), text("explanation"));
    m.insert("adjustment".into(), adjustment);
    m.insert("uncertainty".into(), i["uncertainty"].clone());
    Value::Object(m)
}

/// The investigations with `next` in place of site `site`'s, or without it when `next` is null,
/// in the order of the sites' UTF-16 code units (putInvestigation).
pub fn put_investigation(list: &mut Vec<Value>, site: &str, next: Value) {
    list.retain(|i| i["site"] != site);
    if !next.is_null() {
        list.push(next);
    }
    let key = |v: &Value| {
        v["site"]
            .as_str()
            .unwrap_or_default()
            .encode_utf16()
            .collect::<Vec<u16>>()
    };
    list.sort_by_key(key);
}

/// The most rates a reconciliation draws: its rows times its draws (MAX_DRAWS).
pub const MAX_DRAWS: u64 = 50_000_000;
/// The highest rate a row may give, in kg/h (MAX_RATE).
pub const MAX_RATE: f64 = 1_000_000_000.0;

// ---------------------------------------------------------------------------------------------
// The arithmetic (methane/reconcile.ts)

/// An inventory row: its rate over the period in kg/h and the spread of its uncertainty.
pub struct InventoryRate {
    pub rate: f64,
    pub spread: Spread,
}

/// A site-level measurement row: a detection's rate in kg/h and its spread, or a non-detect,
/// whose rate is its technology's detection threshold in kg/h.
pub struct MeasuredRate {
    pub detected: bool,
    pub rate: f64,
    pub spread: Spread,
}

/// A visit's rows in groups: one per source a source-level technology names, or one of all its
/// rows for a whole-site technology; no group is empty.
pub type VisitRows = Vec<Vec<MeasuredRate>>;

/// The adjustment an investigation makes to a site's inventory, in kg/h: never zero.
pub struct Adjustment {
    pub rate: f64,
    /// Plus or minus percent at 95% confidence, or None: the adjustment is then drawn as itself.
    pub uncertainty: Option<f64>,
}

/// What the engine read for a site.
pub struct SiteRows {
    pub name: String,
    pub inventory: Vec<InventoryRate>,
    pub visits: Vec<VisitRows>,
    /// The site's operating hours in the period, or None when no operating data give it any.
    pub operating_hours: Option<f64>,
    /// The hours of the period its run signals say nothing of, or None when it has none
    /// (decision D-50).
    pub unknown_hours: Option<f64>,
    /// Detections in the period from technologies that are not site-level measurements.
    pub screening: u64,
    /// The adjustment the site's investigation makes to its inventory, or None (FR-MET-09).
    pub adjustment: Option<Adjustment>,
}

/// A non-detect's share of its threshold in a value: half (NON_DETECT_SHARE, FR-MET-06).
const NON_DETECT_SHARE: f64 = 0.5;

#[derive(Clone, Copy)]
struct Estimate {
    value: f64,
    low: f64,
    high: f64,
}

impl Estimate {
    /// The value and the 95% range of its draws, which it sorts.
    fn of(value: f64, draws: &mut [f64]) -> Estimate {
        let (low, high) = range95(draws);
        Estimate { value, low, high }
    }

    fn json(&self) -> Value {
        json!({ "value": self.value, "low": self.low, "high": self.high })
    }
}

fn agreement_of(gap: &Estimate) -> &'static str {
    if gap.low > 0.0 {
        "higher"
    } else if gap.high < 0.0 {
        "lower"
    } else {
        "agree"
    }
}

/// The mean of the visits' rates, with each non-detect at `share` of its threshold.
fn visits_value(visits: &[VisitRows], share: f64) -> f64 {
    let mut sum = 0.0;
    for v in visits {
        let mut rate = 0.0;
        for g in v {
            let mut s = 0.0;
            for r in g {
                s += if r.detected { r.rate } else { r.rate * share };
            }
            rate += s / g.len() as f64;
        }
        sum += rate;
    }
    sum / visits.len() as f64
}

/// Each draw minus (or divided by) the other's, in order.
fn combine(a: &[f64], b: &[f64], minus: bool) -> Vec<f64> {
    a.iter()
        .zip(b)
        .map(|(x, y)| if minus { x - y } else { x / y })
        .collect()
}

fn sensitivity_json(at_zero: f64, at_threshold: f64, all_period: Option<f64>) -> Value {
    json!({
        "nonDetectsAtZero": at_zero,
        "nonDetectsAtThreshold": at_threshold,
        "operatingAllPeriod": all_period,
    })
}

/// Works out the sites one by one, in the order given, then the totals (Reconciler).
pub struct Reconciler {
    seed: u32,
    period_hours: f64,
    n: usize,
    sites: Vec<Value>,
    total_inventory: Vec<f64>,
    total_measured: Vec<f64>,
    compared: u64,
    inventory_sum: f64,
    measured_sum: f64,
    at_zero_sum: f64,
    at_threshold_sum: f64,
    all_period_sum: f64,
    any_operating: bool,
    adjusted_inventory: Vec<f64>,
    adjusted_measured: Vec<f64>,
    adjusted_sites: u64,
    adjusted_inventory_sum: f64,
    adjusted_measured_sum: f64,
    any_adjusted: bool,
}

impl Reconciler {
    pub fn new(seed: u32, iterations: usize, period_hours: f64) -> Reconciler {
        Reconciler {
            seed,
            period_hours,
            n: iterations,
            sites: Vec::new(),
            total_inventory: vec![0.0; iterations],
            total_measured: vec![0.0; iterations],
            compared: 0,
            inventory_sum: 0.0,
            measured_sum: 0.0,
            at_zero_sum: 0.0,
            at_threshold_sum: 0.0,
            all_period_sum: 0.0,
            any_operating: false,
            adjusted_inventory: vec![0.0; iterations],
            adjusted_measured: vec![0.0; iterations],
            adjusted_sites: 0,
            adjusted_inventory_sum: 0.0,
            adjusted_measured_sum: 0.0,
            any_adjusted: false,
        }
    }

    /// Adds a measured site with an inventory, adjusted or not, to the totals after the
    /// adjustments (addAdjusted).
    fn add_adjusted(&mut self, inv: &[f64], meas: &[f64], inv_value: f64, meas_value: f64) {
        self.adjusted_sites += 1;
        for i in 0..self.n {
            self.adjusted_inventory[i] += inv[i];
            self.adjusted_measured[i] += meas[i];
        }
        self.adjusted_inventory_sum += inv_value;
        self.adjusted_measured_sum += meas_value;
    }

    pub fn add(&mut self, s: &SiteRows) {
        let n = self.n;
        let mut inv: Option<Vec<f64>> = None;
        let mut inv_value = 0.0;
        if !s.inventory.is_empty() {
            let mut d = Draws::new(self.seed, &format!("inventory:{}", s.name));
            let mut draws = vec![0.0; n];
            for r in &s.inventory {
                inv_value += r.rate;
                for x in draws.iter_mut() {
                    *x += d.lognormal(r.rate, r.spread);
                }
            }
            inv = Some(draws);
        }
        let f = s
            .operating_hours
            .map_or(1.0, |h| (h / self.period_hours).min(1.0));
        let mut meas: Option<Vec<f64>> = None;
        let mut meas_value = 0.0;
        let mut sensitivity: Option<(f64, f64, Option<f64>)> = None;
        let mut measurements = 0u64;
        let mut non_detects = 0u64;
        if !s.visits.is_empty() {
            let visits = &s.visits;
            let count = visits.len();
            let mut d = Draws::new(self.seed, &format!("measurements:{}", s.name));
            let mut draws = vec![0.0; n];
            for x in draws.iter_mut() {
                let mut sum = 0.0;
                for _ in 0..count {
                    let v = &visits[d.below(count)];
                    let mut rate = 0.0;
                    for g in v {
                        let mut gs = 0.0;
                        for r in g {
                            gs += if r.detected {
                                d.lognormal(r.rate, r.spread)
                            } else {
                                r.rate * d.uniform()
                            };
                        }
                        rate += gs / g.len() as f64;
                    }
                    sum += rate;
                }
                *x = (sum / count as f64) * f;
            }
            meas = Some(draws);
            meas_value = visits_value(visits, NON_DETECT_SHARE) * f;
            sensitivity = Some((
                visits_value(visits, 0.0) * f,
                visits_value(visits, 1.0) * f,
                s.operating_hours
                    .map(|_| visits_value(visits, NON_DETECT_SHARE)),
            ));
            for v in visits {
                for g in v {
                    for r in g {
                        measurements += 1;
                        if !r.detected {
                            non_detects += 1;
                        }
                    }
                }
            }
        }
        let mut gap: Option<Estimate> = None;
        let mut ratio: Option<Estimate> = None;
        if let (Some(inv), Some(meas), Some((at_zero, at_threshold, all_period))) =
            (&inv, &meas, sensitivity)
        {
            self.compared += 1;
            for i in 0..n {
                self.total_inventory[i] += inv[i];
                self.total_measured[i] += meas[i];
            }
            self.inventory_sum += inv_value;
            self.measured_sum += meas_value;
            self.at_zero_sum += at_zero;
            self.at_threshold_sum += at_threshold;
            self.all_period_sum += all_period.unwrap_or(meas_value);
            if all_period.is_some() {
                self.any_operating = true;
            }
            gap = Some(Estimate::of(
                meas_value - inv_value,
                &mut combine(meas, inv, true),
            ));
            if inv_value > 0.0 {
                ratio = Some(Estimate::of(
                    meas_value / inv_value,
                    &mut combine(meas, inv, false),
                ));
            }
        }
        let mut adjusted = Value::Null;
        if let Some(a) = &s.adjustment {
            let spread = spread_of(a.uncertainty.unwrap_or(0.0));
            let mut d = Draws::new(self.seed, &format!("adjustment:{}", s.name));
            let mut adj = vec![0.0; n];
            let mut positive = true;
            for (i, y) in adj.iter_mut().enumerate() {
                let x = if a.rate < 0.0 {
                    -d.lognormal(-a.rate, spread)
                } else {
                    d.lognormal(a.rate, spread)
                };
                *y = inv.as_ref().map_or(0.0, |v| v[i]) + x;
                if !(*y > 0.0) {
                    positive = false;
                }
            }
            let adj_value = inv_value + a.rate;
            let mut adj_gap: Option<Estimate> = None;
            let mut adj_ratio: Option<Estimate> = None;
            if let Some(meas) = &meas {
                self.any_adjusted = true;
                self.add_adjusted(&adj, meas, adj_value, meas_value);
                adj_gap = Some(Estimate::of(
                    meas_value - adj_value,
                    &mut combine(meas, &adj, true),
                ));
                if adj_value > 0.0 && positive {
                    adj_ratio = Some(Estimate::of(
                        meas_value / adj_value,
                        &mut combine(meas, &adj, false),
                    ));
                }
            }
            adjusted = json!({
                "adjustment": a.rate,
                "uncertainty": a.uncertainty,
                "inventory": Estimate::of(adj_value, &mut adj).json(),
                "gap": adj_gap.map_or(Value::Null, |e| e.json()),
                "ratio": adj_ratio.map_or(Value::Null, |e| e.json()),
                "agreement": adj_gap.as_ref().map(agreement_of),
            });
        } else if let (Some(inv), Some(meas)) = (&inv, &meas) {
            self.add_adjusted(inv, meas, inv_value, meas_value);
        }
        let inventory = inv.map(|mut d| Estimate::of(inv_value, &mut d));
        let measured = meas.map(|mut d| Estimate::of(meas_value, &mut d));
        let status = match (&inventory, &measured) {
            (Some(_), Some(_)) => "compared",
            (Some(_), None) => "not-measured",
            (None, Some(_)) => "not-in-inventory",
            (None, None) => "screening-only",
        };
        let opt = |e: Option<Estimate>| e.map_or(Value::Null, |e| e.json());
        self.sites.push(json!({
            "site": s.name,
            "status": status,
            "inventory": opt(inventory),
            "measured": opt(measured),
            "gap": opt(gap),
            "ratio": opt(ratio),
            "agreement": gap.as_ref().map(agreement_of),
            "sources": s.inventory.len(),
            "visits": s.visits.len(),
            "measurements": measurements,
            "nonDetects": non_detects,
            "operatingHours": s.operating_hours,
            "unknownHours": s.unknown_hours,
            "operatingFraction": f,
            "sensitivity": sensitivity.map_or(Value::Null, |(z, t, a)| sensitivity_json(z, t, a)),
            "screening": s.screening,
            "adjusted": adjusted,
        }));
    }

    /// The totals after the adjustments, over every site measured that, adjusted, has an
    /// inventory (adjustedTotalsOf).
    fn adjusted_totals(&mut self) -> Value {
        let gap = Estimate::of(
            self.adjusted_measured_sum - self.adjusted_inventory_sum,
            &mut combine(&self.adjusted_measured, &self.adjusted_inventory, true),
        );
        let positive = self.adjusted_inventory.iter().all(|x| *x > 0.0);
        let ratio = (self.adjusted_inventory_sum > 0.0 && positive).then(|| {
            Estimate::of(
                self.adjusted_measured_sum / self.adjusted_inventory_sum,
                &mut combine(&self.adjusted_measured, &self.adjusted_inventory, false),
            )
        });
        json!({
            "sites": self.adjusted_sites,
            "inventory": Estimate::of(self.adjusted_inventory_sum, &mut self.adjusted_inventory).json(),
            "measured": Estimate::of(self.adjusted_measured_sum, &mut self.adjusted_measured).json(),
            "gap": gap.json(),
            "ratio": ratio.map_or(Value::Null, |r| r.json()),
            "agreement": agreement_of(&gap),
        })
    }

    /// The sites, the totals, Null when no site was compared, and the totals after the
    /// adjustments, Null unless one adjusts a site that was measured.
    pub fn finish(mut self) -> (Vec<Value>, Value, Value) {
        let adjusted_totals = if self.any_adjusted {
            self.adjusted_totals()
        } else {
            Value::Null
        };
        if self.compared == 0 {
            return (self.sites, Value::Null, adjusted_totals);
        }
        let gap = Estimate::of(
            self.measured_sum - self.inventory_sum,
            &mut combine(&self.total_measured, &self.total_inventory, true),
        );
        let ratio = (self.inventory_sum > 0.0).then(|| {
            Estimate::of(
                self.measured_sum / self.inventory_sum,
                &mut combine(&self.total_measured, &self.total_inventory, false),
            )
        });
        let totals = json!({
            "sites": self.compared,
            "inventory": Estimate::of(self.inventory_sum, &mut self.total_inventory).json(),
            "measured": Estimate::of(self.measured_sum, &mut self.total_measured).json(),
            "gap": gap.json(),
            "ratio": ratio.map_or(Value::Null, |r| r.json()),
            "agreement": agreement_of(&gap),
            "sensitivity": sensitivity_json(
                self.at_zero_sum,
                self.at_threshold_sum,
                self.any_operating.then_some(self.all_period_sum),
            ),
        });
        (self.sites, totals, adjusted_totals)
    }
}

// ---------------------------------------------------------------------------------------------
// The rows (engine/reconcile.ts)

/// The order the reasons and notes are listed in.
const REASONS: [&str; 13] = [
    "no-site",
    "ambiguous",
    "unattributed",
    "not-placed",
    "no-time",
    "outside-period",
    "no-rate",
    "rate-out-of-range",
    "no-threshold",
    "no-hours",
    "hours-out-of-range",
    "no-equipment",
    "same-time",
];
const NOTES: [&str; 4] = [
    "attributed",
    "default-uncertainty",
    "invalid-uncertainty",
    "no-uncertainty",
];

const NO_SPREAD: Spread = Spread {
    sigma: 0.0,
    half: 0.0,
};

const MS_PER_HOUR: f64 = 3_600_000.0;

struct Visit {
    groups: Vec<Vec<MeasuredRate>>,
    /// A source's group, by its name.
    by_source: HashMap<String, usize>,
    /// The site's whose rows are asked for: each group's source and first rows.
    detail: Option<VisitDetail>,
}

/// The most sources, visits or detections a site's rows list (MAX_SITE_ITEMS).
pub const MAX_SITE_ITEMS: usize = 1000;
/// The most row IDs a site's rows give for a group of rows (MAX_SITE_ROW_IDS).
pub const MAX_SITE_ROW_IDS: usize = 10;

/// Adds a row to a list of the first rows (firstRows).
fn first_rows(row_ids: &mut Vec<u64>, r: u64) {
    if row_ids.len() < MAX_SITE_ROW_IDS {
        row_ids.push(r);
    }
}

struct VisitDetail {
    dataset_id: String,
    technology: String,
    sources: Vec<Option<String>>,
    row_ids: Vec<Vec<u64>>,
    /// Each group's rows that named no site and are attributed to this one.
    attributed: Vec<u64>,
}

/// A dataset's rows of a site: how many, and the first.
#[derive(Default)]
struct RowSet {
    rows: u64,
    row_ids: Vec<u64>,
}

impl RowSet {
    fn add(&mut self, r: u64) {
        self.rows += 1;
        first_rows(&mut self.row_ids, r);
    }
}

/// What a dataset's run signal says of one piece of a site's equipment, its times in milliseconds
/// (SiteEquipment).
struct EquipmentRows {
    dataset_id: String,
    /// None for readings of the site itself.
    name: Option<String>,
    running: i64,
    stopped: i64,
    set: RowSet,
    /// The longest time one reading holds for, and its row.
    longest: i64,
    longest_row: u64,
}

/// The rows of the site whose rows are asked for, as they are read (SiteDetail): the inventory rows
/// and the detections counted, each dataset's operating hours, and its rows left out by reason.
pub struct SiteDetail {
    site: String,
    sources: Vec<Value>,
    source_count: u64,
    detections: Vec<Value>,
    detection_count: u64,
    operations: Vec<Value>,
    equipment: Vec<EquipmentRows>,
    equipment_count: u64,
    skipped: Vec<Value>,
    /// The dataset being read: its rows left out by reason, its operating hours, and where each
    /// piece of its run signal's equipment is listed, or None past the most listed.
    skips: HashMap<&'static str, RowSet>,
    hours: Option<(f64, RowSet)>,
    named: HashMap<Option<String>, Option<usize>>,
}

impl SiteDetail {
    pub fn new(site: &str) -> SiteDetail {
        SiteDetail {
            site: site.to_string(),
            sources: Vec::new(),
            source_count: 0,
            detections: Vec::new(),
            detection_count: 0,
            operations: Vec::new(),
            equipment: Vec::new(),
            equipment_count: 0,
            skipped: Vec::new(),
            skips: HashMap::new(),
            hours: None,
            named: HashMap::new(),
        }
    }

    fn source(&mut self, v: Value) {
        if self.source_count < MAX_SITE_ITEMS as u64 {
            self.sources.push(v);
        }
        self.source_count += 1;
    }

    fn detection(&mut self, v: Value) {
        if self.detection_count < MAX_SITE_ITEMS as u64 {
            self.detections.push(v);
        }
        self.detection_count += 1;
    }

    fn operating(&mut self, r: u64, hours: f64) {
        let (sum, set) = self.hours.get_or_insert_with(|| (0.0, RowSet::default()));
        *sum += hours;
        set.add(r);
    }

    /// A run signal's reading of the site's equipment `name`, and the milliseconds of the period it
    /// holds for.
    fn reading(&mut self, dataset_id: &str, name: Option<String>, r: u64, s: RunState, held: i64) {
        let at = match self.named.get(&name) {
            Some(at) => *at,
            None => {
                let at = (self.equipment.len() < MAX_SITE_ITEMS).then_some(self.equipment.len());
                self.named.insert(name.clone(), at);
                self.equipment_count += 1;
                if at.is_some() {
                    self.equipment.push(EquipmentRows {
                        dataset_id: dataset_id.to_string(),
                        name,
                        running: 0,
                        stopped: 0,
                        set: RowSet::default(),
                        longest: held,
                        longest_row: r,
                    });
                }
                at
            }
        };
        let Some(at) = at else { return };
        let e = &mut self.equipment[at];
        match s {
            RunState::Running => e.running += held,
            RunState::Stopped => e.stopped += held,
            RunState::Unknown => {}
        }
        if held > e.longest {
            e.longest = held;
            e.longest_row = r;
        }
        e.set.add(r);
    }

    fn skip(&mut self, reason: &'static str, r: u64) {
        self.skips.entry(reason).or_default().add(r);
    }

    /// Ends a dataset: its rows left out, in the order of the reasons, and its operating hours.
    fn done(&mut self, dataset_id: &str) {
        for reason in REASONS {
            if let Some(set) = self.skips.remove(reason) {
                self.skipped.push(json!({
                    "datasetId": dataset_id,
                    "reason": reason,
                    "rows": set.rows,
                    "rowIds": set.row_ids,
                }));
            }
        }
        if let Some((hours, set)) = self.hours.take() {
            self.operations.push(json!({
                "datasetId": dataset_id,
                "hours": hours,
                "rows": set.rows,
                "rowIds": set.row_ids,
            }));
        }
        self.named.clear();
    }
}

#[derive(Default)]
struct SiteAcc {
    inventory: Vec<InventoryRate>,
    /// By dataset and day.
    visits: BTreeMap<(usize, i64), Visit>,
    hours: Option<f64>,
    /// What its run signals say together, or None when it has none that counts.
    signals: Option<Together>,
    screening: u64,
}

/// The hours of the period a site's run signals say it ran, and those they say nothing of.
#[derive(Clone, Copy)]
struct Together {
    running: f64,
    unknown: f64,
}

/// How a row the reconciliation counted was counted (MethaneRowOutcome), for the row log.
struct Counted<'a> {
    how: &'static str,
    site: &'a str,
    /// Days since 1970-01-01; None for a row read with no time.
    day: Option<i64>,
    source: Option<&'a str>,
    value: f64,
    uncertainty: Option<f64>,
}

/// What the reconciliation made of each row it read, by dataset, in the order it read them
/// (RowLog), for the verifier package. Each dataset's rows go to a file of their own as they are
/// read, one JSON array a line, so a dataset of any size is logged in little memory: [row,
/// "left-out", reason, site] or [row, "counted", how, site, day, source, value, uncertainty,
/// notes]. A dataset it could not use has none.
pub struct RowLog {
    dir: PathBuf,
    /// The datasets logged, in the order read, with their files.
    pub datasets: Vec<(String, PathBuf)>,
    out: Option<BufWriter<File>>,
    error: Option<std::io::Error>,
}

impl RowLog {
    /// A log whose files are written in `dir`, which must exist.
    pub fn new(dir: PathBuf) -> RowLog {
        RowLog {
            dir,
            datasets: Vec::new(),
            out: None,
            error: None,
        }
    }

    /// Starts a dataset's rows.
    fn start(&mut self, dataset_id: &str) -> Result<()> {
        if let Some(mut out) = self.out.take() {
            out.flush()?;
        }
        let path = self.dir.join(format!("rows-{}.jsonl", self.datasets.len()));
        self.out = Some(BufWriter::with_capacity(1 << 16, File::create(&path)?));
        self.datasets.push((dataset_id.to_string(), path));
        Ok(())
    }

    fn left(&mut self, rid: u64, reason: &'static str, site: Option<&str>) {
        self.write(&json!([rid, "left-out", reason, site]));
    }

    fn counted(&mut self, rid: u64, c: &Counted, notes: &[&str]) {
        self.write(&json!([
            rid,
            "counted",
            c.how,
            c.site,
            c.day,
            c.source,
            c.value,
            c.uncertainty,
            notes
        ]));
    }

    fn write(&mut self, v: &Value) {
        if self.error.is_some() {
            return;
        }
        if let Some(out) = self.out.as_mut() {
            let written = serde_json::to_writer(&mut *out, v)
                .map_err(std::io::Error::from)
                .and_then(|()| out.write_all(b"\n"));
            if let Err(e) = written {
                self.error = Some(e);
            }
        }
    }

    /// Ends the log: every file written, or the first error met.
    pub fn finish(&mut self) -> Result<()> {
        if let Some(mut out) = self.out.take() {
            out.flush()?;
        }
        match self.error.take() {
            Some(e) => Err(e.into()),
            None => Ok(()),
        }
    }
}

/// What one dataset made of its rows, and, with a row log, what it made of each.
#[derive(Default)]
struct Tally<'l> {
    counted: u64,
    skips: HashMap<&'static str, u64>,
    marks: HashMap<&'static str, u64>,
    /// The notes of the row being read, kept when the rows are logged.
    row: Vec<&'static str>,
    log: Option<&'l mut RowLog>,
}

impl Tally<'_> {
    /// A row left out, and why; `site` is the one it names or is attributed to.
    fn skip(&mut self, rid: u64, reason: &'static str, site: Option<&str>) {
        *self.skips.entry(reason).or_default() += 1;
        if let Some(log) = self.log.as_deref_mut() {
            log.left(rid, reason, site);
        }
    }

    fn note(&mut self, note: &'static str) {
        *self.marks.entry(note).or_default() += 1;
        if self.log.is_some() {
            self.row.push(note);
        }
    }

    /// A row counted, and how; its notes are those noted since the last row, in NOTES' order.
    fn count(&mut self, rid: u64, c: Counted) {
        self.counted += 1;
        if let Some(log) = self.log.as_deref_mut() {
            let notes: Vec<&str> = NOTES
                .iter()
                .copied()
                .filter(|n| self.row.contains(n))
                .collect();
            log.counted(rid, &c, &notes);
            self.row.clear();
        }
    }

    fn skipped(&self) -> Value {
        REASONS
            .iter()
            .filter_map(|r| self.skips.get(r).map(|n| json!({ "reason": r, "rows": n })))
            .collect()
    }

    fn notes(&self) -> Value {
        NOTES
            .iter()
            .filter_map(|k| self.marks.get(k).map(|n| json!({ "note": k, "rows": n })))
            .collect()
    }
}

/// The day a date or a date-time names, UTC, in days since 1970-01-01 (dayOf).
fn day_of(v: &Value) -> Option<i64> {
    let o = v.as_object()?;
    if let Some(d) = o.get("date") {
        return day_number(d);
    }
    let t = o.get("datetime")?.as_str()?;
    day_number(&json!(t.get(..10).unwrap_or(t)))
}

/// Milliseconds since 1970-01-01 of a date or a date-time (timeMs).
pub fn time_ms(v: &Value) -> Option<i64> {
    let o = v.as_object()?;
    if let Some(d) = o.get("date") {
        return Some(day_number(d)? * MS_PER_DAY);
    }
    millis_from_iso(o.get("datetime")?.as_str()?)
}

/// A row's stated uncertainty (statedUncertainty).
enum Stated {
    None,
    Invalid,
    Value(f64),
}

fn stated_uncertainty(v: &Value) -> Stated {
    if v.is_null() {
        return Stated::None;
    }
    match v.as_f64() {
        Some(u) if (0.0..=MAX_RECONCILIATION_UNCERTAINTY).contains(&u) => Stated::Value(u),
        _ => Stated::Invalid,
    }
}

/// The unit of a column of a dataset's working stage, read from the file or made by a step (unitOf).
fn unit_of(ds: &Dataset, column: &Value) -> Option<String> {
    ds.working_column(column.as_str()?)?.schema["unit"]["value"]
        .as_str()
        .map(String::from)
}

/// Converts a column's values to `to`; None for a column with no unit, whose values are taken as
/// `to` (converter).
fn converter(from: Option<&str>, to: &str) -> Result<Option<Method>> {
    from.map(|u| conversion_method(u, to)).transpose()
}

fn convert(m: &Option<Method>, x: f64) -> f64 {
    m.as_ref().map_or(x, |m| m.apply(x))
}

/// The parts of a role a dataset's rows are read for, in this order.
const PARTS: [&str; 9] = [
    "site",
    "source",
    "rate",
    "uncertainty",
    "time",
    "hours",
    "wind",
    "column",
    "equipment",
];
const SITE: usize = 0;
const SOURCE: usize = 1;
const RATE: usize = 2;
const UNCERTAINTY: usize = 3;
const TIME: usize = 4;
const HOURS: usize = 5;
const WIND: usize = 6;
/// The run signal's column of readings, and its column of equipment.
const READING: usize = 7;
const EQUIPMENT: usize = 8;

/// Calls `f` with each row's ID and cells of the role's parts, in row order: Null for a part the
/// role leaves unset.
fn each_row(
    engine: &Engine,
    ds: &Dataset,
    role: &Value,
    cancel: &AtomicBool,
    mut f: impl FnMut(u64, &[Value]),
) -> Result<()> {
    let picked: Vec<Option<(&str, Kind)>> = PARTS
        .iter()
        .enumerate()
        .map(|(k, p)| {
            let of = if k < READING { role } else { &role["signal"] };
            let c = of[*p].as_str()?;
            ds.working_column(c).map(|w| (c, w.kind))
        })
        .collect();
    let select: Vec<String> = picked
        .iter()
        .flatten()
        .map(|(c, _)| quote_ident(c))
        .collect();
    if select.is_empty() {
        return Ok(());
    }
    let sql = format!(
        "SELECT __rid, {} FROM {} ORDER BY __rid",
        select.join(", "),
        quote_ident(&ds.view)
    );
    let mut stmt = engine.conn.prepare(&sql)?;
    let mut rows = stmt.query([])?;
    let mut cells = vec![Value::Null; PARTS.len()];
    let mut read = 0u64;
    while let Some(row) = rows.next()? {
        read += 1;
        if read % 65_536 == 0 && cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        let rid: i64 = row.get(0)?;
        let mut j = 1;
        for (k, part) in picked.iter().enumerate() {
            cells[k] = match part {
                Some((_, kind)) => {
                    let v = Engine::cell(row, j, *kind)?;
                    j += 1;
                    v
                }
                None => Value::Null,
            };
        }
        f(rid as u64, &cells);
    }
    Ok(())
}

fn cancelled() -> EngineError {
    EngineError::new(
        "CANCELLED",
        tx!("The reconciliation was cancelled."),
        tx!("Run it again when you are ready."),
    )
}

/// What a run signal's row gives: a reading of a site's equipment, or why it gives none (signalRow).
enum SignalRow {
    NoSite,
    LeftOut(String, &'static str),
    Reading {
        site: String,
        equipment: Option<String>,
        at: i64,
    },
}

/// `named` when the signal has a column that names each reading's equipment.
fn signal_row(cells: &[Value], named: bool) -> SignalRow {
    let Some(site) = crate::methane::name_of(&cells[SITE]) else {
        return SignalRow::NoSite;
    };
    let Some(at) = time_ms(&cells[TIME]) else {
        return SignalRow::LeftOut(site, "no-time");
    };
    let equipment = crate::methane::name_of(&cells[EQUIPMENT]);
    if named && equipment.is_none() {
        return SignalRow::LeftOut(site, "no-equipment");
    }
    SignalRow::Reading {
        site,
        equipment,
        at,
    }
}

/// Every reading of the project's run signals in the period, weighed (readSignals, decision D-50):
/// in the order of the datasets and their rows, those whose role no longer fits them left out.
fn read_signals(engine: &Engine, from: i64, to: i64, cancel: &AtomicBool) -> Result<RunReadings> {
    let mut readings = RunReadings::new(from * MS_PER_DAY, (to + 1) * MS_PER_DAY);
    for (index, ds) in engine.project()?.datasets.iter().enumerate() {
        let Some(role) = &ds.methane_role else {
            continue;
        };
        let Some(signal) = role.get("signal") else {
            continue;
        };
        if role_columns_problem(ds, role).is_some() {
            continue;
        }
        let dates = role["time"]
            .as_str()
            .and_then(|c| ds.working_column(c))
            .is_some_and(|c| c.kind == Kind::Date);
        let condition = Condition::of(&signal["condition"]);
        let named = !signal["equipment"].is_null();
        each_row(engine, ds, role, cancel, |_, cells| {
            if let SignalRow::Reading {
                site,
                equipment,
                at,
            } = signal_row(cells, named)
            {
                let state = condition.state_of(&cells[READING]);
                readings.add(index, &site, equipment, at, dates, state);
            }
        })?;
    }
    readings.weigh();
    Ok(readings)
}

/// A dataset's run signal with its columns by name, for the methane outputs; None when it gives
/// none (runSignalOf).
pub fn run_signal_of(ds: &Dataset) -> Option<Value> {
    let role = ds.methane_role.as_ref()?;
    let signal = role.get("signal")?;
    let name = |c: &Value| {
        c.as_str().map(|id| {
            ds.working_column(id)
                .map_or_else(|| id.to_string(), |c| c.name().to_string())
        })
    };
    Some(json!({
        "column": name(&signal["column"]),
        "time": name(&role["time"]),
        "equipment": name(&signal["equipment"]),
        "condition": signal["condition"],
    }))
}

/// How a reading is counted (COUNTED_STATE).
fn counted_state(s: RunState) -> &'static str {
    match s {
        RunState::Running => "running",
        RunState::Stopped => "stopped",
        RunState::Unknown => "state-unknown",
    }
}

/// What a reconciliation read: its settings, the period's hours, the sites and the datasets.
pub struct Gathered {
    settings: Value,
    hours: f64,
    sites: HashMap<String, SiteAcc>,
    datasets: Vec<Value>,
    /// The project's investigations when the rows were read.
    investigations: Vec<Value>,
    /// The attribution settings and how many places they attributed to, or Null.
    attribution: Value,
    /// The project's installed packs, whose coverage rules the reconciliation checks (D-39).
    packs: PackSet,
}

/// Why the project cannot be reconciled before any row is read (noSettingsError).
pub fn no_settings() -> EngineError {
    EngineError::invalid(
        tx!("The project has no reconciliation settings."),
        tx!("Set the period and the draws in Methane › Reconciliation settings, then reconcile."),
    )
}

/// Reads the rows of every dataset with a methane role, locations aside, in project order (gather);
/// with `log`, what it made of every row is kept there too.
pub fn gather(engine: &Engine, cancel: &AtomicBool, log: Option<&mut RowLog>) -> Result<Gathered> {
    gather_keeping(engine, cancel, None, log)
}

/// A visit the reconciliation counted: one dataset's site-level measurements of a site on one UTC
/// day (MethaneExportVisit).
pub struct CountedVisit {
    pub site: String,
    pub dataset_id: String,
    pub technology: String,
    /// The day, in days since 1970-01-01.
    pub day: i64,
    /// The rate the site's measured rate is the mean of, in kg/h, each non-detect at half its
    /// threshold.
    pub rate: f64,
    pub rows: u64,
    pub non_detects: u64,
}

/// Each visit's rate as the site's measured rate takes it (visits_value), with its rows: the
/// sites in the reconciliation's order, and each site's visits by dataset and day
/// (countedVisits). A site with a visit is always among the reconciliation's sites.
pub fn counted_visits(engine: &Engine, g: &Gathered) -> Result<Vec<CountedVisit>> {
    let p = engine.project()?;
    let mut names: Vec<&String> = g.sites.keys().collect();
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let mut out = Vec::new();
    for name in names {
        for (&(dataset, day), v) in &g.sites[name].visits {
            let ds = &p.datasets[dataset];
            let mut rate = 0.0;
            let mut rows = 0u64;
            let mut non_detects = 0u64;
            for group in &v.groups {
                let mut sum = 0.0;
                for m in group {
                    sum += if m.detected {
                        m.rate
                    } else {
                        m.rate * NON_DETECT_SHARE
                    };
                    if !m.detected {
                        non_detects += 1;
                    }
                }
                rate += sum / group.len() as f64;
                rows += group.len() as u64;
            }
            out.push(CountedVisit {
                site: name.clone(),
                dataset_id: ds.id.clone(),
                technology: ds
                    .methane_role
                    .as_ref()
                    .and_then(|r| r["technology"].as_str())
                    .unwrap_or_default()
                    .to_string(),
                day,
                rate,
                rows,
                non_detects,
            });
        }
    }
    Ok(out)
}

/// Reads the rows (gather); with `detail`, also keeps that site's rows in it, and with `log`, what
/// it made of every row.
fn gather_keeping(
    engine: &Engine,
    cancel: &AtomicBool,
    mut detail: Option<&mut SiteDetail>,
    mut log: Option<&mut RowLog>,
) -> Result<Gathered> {
    let p = engine.project()?;
    let settings = p.reconciliation.clone();
    if settings.is_null() {
        return Err(no_settings());
    }
    let investigations = p.investigations.clone();
    let from = day_number(&settings["from"]).unwrap_or(0);
    let to = day_number(&settings["to"]).unwrap_or(0);
    let hours = period_hours(&settings);
    let default_uncertainty = settings["inventoryUncertainty"].as_f64().unwrap_or(0.0);
    // The places measurements that name no site are attributed to, read before any dataset.
    let mut attributor = attributor_of(engine, cancel, cancelled)?;
    let attribution = attributor.as_ref().map_or(
        Value::Null,
        |a| json!({ "settings": a.settings, "places": a.places }),
    );
    let mut sites: HashMap<String, SiteAcc> = HashMap::new();
    // The run signals' readings, and how many of them the datasets read so far have given.
    let signals = read_signals(engine, from, to, cancel)?;
    let mut readings = 0;
    let mut datasets: Vec<Value> = Vec::new();
    for (index, ds) in p.datasets.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        let Some(role) = &ds.methane_role else {
            continue;
        };
        let kind = role["kind"].as_str().unwrap_or("");
        if kind == "locations" {
            continue;
        }
        let entry = |using: &str, tally: Option<&Tally>, problem: Option<Text>| {
            let mut e = json!({
                "datasetId": ds.id,
                "name": ds.name,
                "kind": kind,
                "use": using,
                "rows": ds.visible_rows(),
                "counted": tally.map_or(0, |t| t.counted),
                "skipped": tally.map_or(json!([]), Tally::skipped),
                "notes": tally.map_or(json!([]), Tally::notes),
                "problem": null,
            });
            if let Some(problem) = problem {
                problem.put(&mut e, "problem");
            }
            e
        };
        let unusable = |e: EngineError| {
            let text = match e.message_text {
                Some(t) => *t,
                None => Text::verbatim(e.message),
            };
            entry("unused", None, Some(text))
        };
        if let Some(problem) = role_columns_problem(ds, role) {
            datasets.push(unusable(problem));
            continue;
        }
        let mut technology: Option<&Value> = None;
        if kind == "measurements" {
            let id = role["technology"].as_str().unwrap_or("");
            technology = p.technologies.iter().find(|t| t["id"] == id);
            if technology.is_none() {
                datasets.push(entry(
                    "unused",
                    None,
                    Some(tx!(
                        "There is no technology {} in the project's library.",
                        id
                    )),
                ));
                continue;
            }
        }
        if kind == "inventory" && role["rate"].is_null() {
            datasets.push(entry(
                "unused",
                None,
                Some(tx!("An inventory needs a rate column to be reconciled.")),
            ));
            continue;
        }
        if kind == "measurements" && (role["rate"].is_null() || role["time"].is_null()) {
            datasets.push(entry(
                "unused",
                None,
                Some(tx!(
                    "Measurements need a rate and a time column to be reconciled."
                )),
            ));
            continue;
        }
        if kind == "measurements" && role["site"].is_null() && attributor.is_none() {
            datasets.push(entry(
                "unused",
                None,
                Some(tx!(
                    "Measurements with no site column need attribution settings to be reconciled."
                )),
            ));
            continue;
        }
        let timed = !role["time"].is_null();
        // In the period: None, or the reason the row's time puts it out.
        let out_of_period = |cells: &[Value]| -> Option<&'static str> {
            if !timed {
                return None;
            }
            match day_of(&cells[TIME]) {
                None if cells[TIME].is_null() => Some("no-time"),
                None => Some("outside-period"),
                Some(day) if day < from || day > to => Some("outside-period"),
                Some(_) => None,
            }
        };
        let signal = role.get("signal");
        let method = if signal.is_some() {
            Ok((None, false))
        } else if kind == "operations" {
            converter(unit_of(ds, &role["hours"]).as_deref(), "h").map(|m| (m, false))
        } else if kind == "inventory" {
            let unit = unit_of(ds, &role["rate"]);
            let mass = unit
                .as_deref()
                .and_then(crate::units::get_unit)
                .is_some_and(|u| u.quantity == "mass");
            converter(unit.as_deref(), if mass { "kg" } else { "kg/h" }).map(|m| (m, mass))
        } else {
            converter(unit_of(ds, &role["rate"]).as_deref(), "kg/h").map(|m| (m, false))
        };
        let (method, mass) = match method {
            Ok(m) => m,
            Err(e) => {
                datasets.push(unusable(e));
                continue;
            }
        };
        if let Some(l) = log.as_deref_mut() {
            l.start(&ds.id)?;
        }
        let mut tally = Tally {
            log: log.as_deref_mut(),
            ..Tally::default()
        };

        // The site's rows asked for, when the row is one of them.
        let keep = |detail: &mut Option<&mut SiteDetail>, site: &str| -> bool {
            detail.as_ref().is_some_and(|d| d.site == site)
        };
        // A row of a site left out: the site's rows asked for keep it too.
        let skip = |tally: &mut Tally,
                    detail: &mut Option<&mut SiteDetail>,
                    site: &str,
                    reason: &'static str,
                    rid: u64| {
            tally.skip(rid, reason, Some(site));
            if let Some(d) = detail.as_deref_mut().filter(|d| d.site == site) {
                d.skip(reason, rid);
            }
        };

        if kind == "inventory" {
            each_row(engine, ds, role, cancel, |rid, cells| {
                let Some(site) = crate::methane::name_of(&cells[SITE]) else {
                    return tally.skip(rid, "no-site", None);
                };
                let Some(v) = cells[RATE].as_f64() else {
                    return skip(&mut tally, &mut detail, &site, "no-rate", rid);
                };
                let x = if mass {
                    convert(&method, v) / hours
                } else {
                    convert(&method, v)
                };
                if !(x >= 0.0 && x <= MAX_RATE) {
                    return skip(&mut tally, &mut detail, &site, "rate-out-of-range", rid);
                }
                let (u, note) = match stated_uncertainty(&cells[UNCERTAINTY]) {
                    Stated::Value(u) => (u, None),
                    Stated::None => {
                        tally.note("default-uncertainty");
                        (default_uncertainty, Some("default-uncertainty"))
                    }
                    Stated::Invalid => {
                        tally.note("invalid-uncertainty");
                        (default_uncertainty, Some("invalid-uncertainty"))
                    }
                };
                let source = crate::methane::name_of(&cells[SOURCE]);
                if keep(&mut detail, &site) {
                    if let Some(d) = detail.as_deref_mut() {
                        d.source(json!({
                            "datasetId": ds.id,
                            "rowId": rid,
                            "source": source,
                            "rate": x,
                            "uncertainty": u,
                            "note": note,
                        }));
                    }
                }
                tally.count(
                    rid,
                    Counted {
                        how: "inventory",
                        site: &site,
                        day: None,
                        source: source.as_deref(),
                        value: x,
                        uncertainty: Some(u),
                    },
                );
                sites
                    .entry(site)
                    .or_default()
                    .inventory
                    .push(InventoryRate {
                        rate: x,
                        spread: spread_of(u),
                    });
            })?;
            if let Some(d) = detail.as_deref_mut() {
                d.done(&ds.id);
            }
            datasets.push(entry("inventory", Some(&tally), None));
            continue;
        }

        if let Some(signal) = signal {
            let condition = Condition::of(&signal["condition"]);
            let named = !signal["equipment"].is_null();
            each_row(engine, ds, role, cancel, |rid, cells| {
                let (site, equipment, at) = match signal_row(cells, named) {
                    SignalRow::NoSite => return tally.skip(rid, "no-site", None),
                    SignalRow::LeftOut(site, reason) => {
                        return skip(&mut tally, &mut detail, &site, reason, rid);
                    }
                    SignalRow::Reading {
                        site,
                        equipment,
                        at,
                    } => (site, equipment, at),
                };
                let used = signals.used(readings);
                readings += 1;
                let held = match used {
                    ReadingUse::Held(held) => held,
                    ReadingUse::LeftOut(reason) => {
                        return skip(&mut tally, &mut detail, &site, reason, rid);
                    }
                };
                let state = condition.state_of(&cells[READING]);
                if keep(&mut detail, &site) {
                    if let Some(d) = detail.as_deref_mut() {
                        d.reading(&ds.id, equipment, rid, state, held);
                    }
                }
                tally.count(
                    rid,
                    Counted {
                        how: counted_state(state),
                        site: &site,
                        day: Some(at.div_euclid(MS_PER_DAY)),
                        source: None,
                        value: held as f64 / MS_PER_HOUR,
                        uncertainty: None,
                    },
                );
            })?;
            if let Some(d) = detail.as_deref_mut() {
                d.done(&ds.id);
            }
            datasets.push(entry("operations", Some(&tally), None));
            continue;
        }

        if kind == "operations" {
            each_row(engine, ds, role, cancel, |rid, cells| {
                let Some(site) = crate::methane::name_of(&cells[SITE]) else {
                    return tally.skip(rid, "no-site", None);
                };
                if let Some(reason) = out_of_period(cells) {
                    return skip(&mut tally, &mut detail, &site, reason, rid);
                }
                let Some(v) = cells[HOURS].as_f64() else {
                    return skip(&mut tally, &mut detail, &site, "no-hours", rid);
                };
                let x = convert(&method, v);
                if !(x >= 0.0 && x <= hours) {
                    return skip(&mut tally, &mut detail, &site, "hours-out-of-range", rid);
                }
                if keep(&mut detail, &site) {
                    if let Some(d) = detail.as_deref_mut() {
                        d.operating(rid, x);
                    }
                }
                tally.count(
                    rid,
                    Counted {
                        how: "operations",
                        site: &site,
                        day: if timed { day_of(&cells[TIME]) } else { None },
                        source: None,
                        value: x,
                        uncertainty: None,
                    },
                );
                let s = sites.entry(site).or_default();
                s.hours = Some(s.hours.unwrap_or(0.0) + x);
            })?;
            if let Some(d) = detail.as_deref_mut() {
                d.done(&ds.id);
            }
            datasets.push(entry("operations", Some(&tally), None));
            continue;
        }

        let tech = technology.unwrap_or(&Value::Null);
        let site_level = tech["siteLevel"].as_bool().unwrap_or(false);
        let by_source = tech["scale"] == "source";
        let threshold = tech["detectionThreshold"]["high"].as_f64();
        let quantification = tech["quantificationUncertainty"].as_f64();
        let tech_id = tech["id"].as_str().unwrap_or_default();
        let mut points = match attributor {
            Some(_) => Some(RowPoints::read(engine, ds)?),
            None => None,
        };
        each_row(engine, ds, role, cancel, |rid, cells| {
            // The site the row names, or the one it is attributed to with the source, if any.
            let (site, attributed_source, attributed) = match crate::methane::name_of(&cells[SITE])
            {
                Some(site) => (site, None, false),
                None => {
                    let (Some(a), Some(points)) = (attributor.as_mut(), points.as_mut()) else {
                        return tally.skip(rid, "no-site", None);
                    };
                    let Some(at) = points.at(rid as i64) else {
                        return tally.skip(rid, "not-placed", None);
                    };
                    let found =
                        attribute_at(at, wind_direction(&cells[WIND]), &a.numbers, &mut a.index);
                    if found.status != "attributed" {
                        return tally.skip(rid, found.status, None);
                    }
                    (found.site.unwrap_or_default(), found.source, true)
                }
            };
            if let Some(reason) = out_of_period(cells) {
                return skip(&mut tally, &mut detail, &site, reason, rid);
            }
            let x = cells[RATE].as_f64().map_or(0.0, |v| convert(&method, v));
            if x != 0.0 && !(x > 0.0 && x <= MAX_RATE) {
                return skip(&mut tally, &mut detail, &site, "rate-out-of-range", rid);
            }
            if !site_level {
                if attributed {
                    tally.note("attributed");
                }
                tally.count(
                    rid,
                    Counted {
                        how: if x > 0.0 {
                            "screening-detection"
                        } else {
                            "screening-non-detect"
                        },
                        site: &site,
                        day: day_of(&cells[TIME]),
                        source: None,
                        value: x,
                        uncertainty: None,
                    },
                );
                if x > 0.0 {
                    if keep(&mut detail, &site) {
                        if let Some(d) = detail.as_deref_mut() {
                            d.detection(json!({
                                "datasetId": ds.id,
                                "technology": tech_id,
                                "rowId": rid,
                                "day": date_text(day_of(&cells[TIME]).unwrap_or(0)),
                                "rate": x,
                                "attributed": attributed,
                            }));
                        }
                    }
                    sites.entry(site).or_default().screening += 1;
                }
                return;
            }
            // The uncertainty drawn for a detection; a non-detect has none.
            let mut drawn: Option<f64> = None;
            let row = if x == 0.0 {
                let Some(threshold) = threshold else {
                    return skip(&mut tally, &mut detail, &site, "no-threshold", rid);
                };
                MeasuredRate {
                    detected: false,
                    rate: threshold,
                    spread: NO_SPREAD,
                }
            } else {
                let u = match stated_uncertainty(&cells[UNCERTAINTY]) {
                    Stated::Value(u) => u,
                    Stated::Invalid => {
                        tally.note("invalid-uncertainty");
                        quantification.unwrap_or(0.0)
                    }
                    Stated::None => {
                        if quantification.is_none() {
                            tally.note("no-uncertainty");
                        }
                        quantification.unwrap_or(0.0)
                    }
                };
                drawn = Some(u);
                MeasuredRate {
                    detected: true,
                    rate: x,
                    spread: spread_of(u),
                }
            };
            let day = day_of(&cells[TIME]).unwrap_or(0);
            let kept = keep(&mut detail, &site);
            let source = if !by_source {
                None
            } else if attributed {
                attributed_source
            } else {
                crate::methane::name_of(&cells[SOURCE])
            };
            if attributed {
                tally.note("attributed");
            }
            tally.count(
                rid,
                Counted {
                    how: if row.detected {
                        "detection"
                    } else {
                        "non-detect"
                    },
                    site: &site,
                    day: Some(day),
                    source: source.as_deref(),
                    value: row.rate,
                    uncertainty: drawn,
                },
            );
            let visit = sites
                .entry(site)
                .or_default()
                .visits
                .entry((index, day))
                .or_insert_with(|| Visit {
                    groups: Vec::new(),
                    by_source: HashMap::new(),
                    detail: kept.then(|| VisitDetail {
                        dataset_id: ds.id.clone(),
                        technology: tech_id.to_string(),
                        sources: Vec::new(),
                        row_ids: Vec::new(),
                        attributed: Vec::new(),
                    }),
                });
            // The group the row joins: a new one at the end, or one the visit has.
            let at = if !by_source {
                if visit.groups.is_empty() {
                    visit.groups.push(Vec::new());
                }
                0
            } else if let Some(name) = &source {
                match visit.by_source.get(name) {
                    Some(&at) => at,
                    None => {
                        let at = visit.groups.len();
                        visit.by_source.insert(name.clone(), at);
                        visit.groups.push(Vec::new());
                        at
                    }
                }
            } else {
                visit.groups.push(Vec::new());
                visit.groups.len() - 1
            };
            visit.groups[at].push(row);
            if let Some(d) = &mut visit.detail {
                if at == d.sources.len() {
                    d.sources.push(source);
                    d.row_ids.push(Vec::new());
                    d.attributed.push(0);
                }
                first_rows(&mut d.row_ids[at], rid);
                if attributed {
                    d.attributed[at] += 1;
                }
            }
        })?;
        if let Some(d) = detail.as_deref_mut() {
            d.done(&ds.id);
        }
        datasets.push(entry(
            if site_level {
                "measurements"
            } else {
                "screening"
            },
            Some(&tally),
            None,
        ));
    }
    // The time any of a site's equipment ran adds to the hours its rows give. A site whose run
    // signals never say has none from them, as one whose every row of hours is empty has none.
    for (name, time) in signals.sites {
        let s = sites.entry(name).or_default();
        let running = time.running as f64 / MS_PER_HOUR;
        let known = (time.running + time.stopped) as f64;
        s.signals = Some(Together {
            running,
            unknown: (hours * MS_PER_HOUR - known) / MS_PER_HOUR,
        });
        if known > 0.0 {
            s.hours = Some(s.hours.unwrap_or(0.0) + running);
        }
    }
    Ok(Gathered {
        settings,
        hours,
        sites,
        datasets,
        investigations,
        attribution,
        packs: p.packs.clone(),
    })
}

/// A visit's rate and its groups', as the reconciliation works them out (siteVisit, visits_value).
fn site_visit(day: i64, v: &Visit, d: &VisitDetail) -> Value {
    let mut rate = 0.0;
    let mut rows = 0u64;
    let mut non_detects = 0u64;
    let groups: Vec<Value> = v
        .groups
        .iter()
        .enumerate()
        .map(|(i, g)| {
            let mut sum = 0.0;
            let mut missed = 0u64;
            for m in g {
                sum += if m.detected {
                    m.rate
                } else {
                    m.rate * NON_DETECT_SHARE
                };
                if !m.detected {
                    missed += 1;
                }
            }
            let group_rate = sum / g.len() as f64;
            rate += group_rate;
            rows += g.len() as u64;
            non_detects += missed;
            json!({
                "source": d.sources.get(i).cloned().flatten(),
                "rate": group_rate,
                "rows": g.len(),
                "nonDetects": missed,
                "attributed": d.attributed.get(i).copied().unwrap_or(0),
                "rowIds": d.row_ids.get(i).cloned().unwrap_or_default(),
            })
        })
        .collect();
    json!({
        "datasetId": d.dataset_id,
        "technology": d.technology,
        "day": date_text(day),
        "rate": rate,
        "rows": rows,
        "nonDetects": non_detects,
        "groups": groups,
    })
}

/// The rows behind one site of the project's reconciliation (getReconciliationSite, FR-MET-08),
/// read by the reconciliation's rules from the rows as they are now (reconciliationSite). A site
/// no row names has none.
pub fn site_rows(engine: &Engine, site: &str) -> Result<Value> {
    let mut detail = SiteDetail::new(site);
    let g = gather_keeping(engine, &AtomicBool::new(false), Some(&mut detail), None)?;
    let mut visits: Vec<Value> = Vec::new();
    let mut visit_count = 0;
    // What its run signals say, together and of each piece of equipment (siteSignals).
    let signals = g.sites.get(site).and_then(|s| s.signals).map(|together| {
        let equipment: Vec<Value> = detail
            .equipment
            .iter()
            .map(|e| {
                json!({
                    "datasetId": e.dataset_id,
                    "name": e.name,
                    "running": e.running as f64 / MS_PER_HOUR,
                    "stopped": e.stopped as f64 / MS_PER_HOUR,
                    "rows": e.set.rows,
                    "rowIds": e.set.row_ids,
                    "longest": e.longest as f64 / MS_PER_HOUR,
                    "longestRow": e.longest_row,
                })
            })
            .collect();
        json!({
            "running": together.running,
            "unknown": together.unknown,
            "equipment": equipment,
            "equipmentCount": detail.equipment_count,
        })
    });
    if let Some(s) = g.sites.get(site) {
        visit_count = s.visits.len();
        for ((_, day), v) in s.visits.iter().take(MAX_SITE_ITEMS) {
            if let Some(d) = &v.detail {
                visits.push(site_visit(*day, v, d));
            }
        }
    }
    Ok(json!({
        "site": site,
        "sources": detail.sources,
        "sourceCount": detail.source_count,
        "visits": visits,
        "visitCount": visit_count,
        "detections": detail.detections,
        "detectionCount": detail.detection_count,
        "operations": detail.operations,
        "signals": signals,
        "skipped": detail.skipped,
    }))
}

/// Works out the reconciliation of the rows read (reconcile): `progress` is called before each
/// site, with how many are done and how many there are, and once all are.
pub fn run(
    g: Gathered,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(usize, usize),
) -> Result<Value> {
    let Gathered {
        settings,
        hours,
        sites,
        datasets,
        investigations,
        attribution,
        packs,
    } = g;
    let mut names: Vec<String> = sites.keys().cloned().collect();
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let by_site: HashMap<&str, &Value> = investigations
        .iter()
        .map(|i| (i["site"].as_str().unwrap_or_default(), i))
        .collect();
    let mut sites = sites;
    let mut rows_of: Vec<SiteRows> = Vec::new();
    for name in names {
        let Some(s) = sites.remove(&name) else {
            continue;
        };
        if s.inventory.is_empty() && s.visits.is_empty() && s.screening == 0 {
            continue;
        }
        let adjustment = by_site.get(name.as_str()).and_then(|i| {
            let rate = i["adjustment"].as_f64().unwrap_or(0.0);
            (rate != 0.0).then(|| Adjustment {
                rate,
                uncertainty: i["uncertainty"].as_f64(),
            })
        });
        rows_of.push(SiteRows {
            name,
            inventory: s.inventory,
            visits: s.visits.into_values().map(|v| v.groups).collect(),
            operating_hours: s.hours,
            unknown_hours: s.signals.map(|t| t.unknown),
            screening: s.screening,
            adjustment,
        });
    }
    // An adjustment is drawn as a row is, so it counts as one.
    let mut rows = 0u64;
    for s in &rows_of {
        rows += s.inventory.len() as u64;
        for v in &s.visits {
            for g in v {
                rows += g.len() as u64;
            }
        }
        if s.adjustment.is_some() {
            rows += 1;
        }
    }
    let iterations = settings["iterations"].as_u64().unwrap_or(0);
    let draws = rows * iterations;
    if draws > MAX_DRAWS {
        return Err(EngineError::invalid(
            tx!(
                "The reconciliation would draw {} rates, {} rows {} times, and it draws at most {}.",
                draws,
                rows,
                iterations,
                MAX_DRAWS
            ),
            tx!("Set fewer draws in the reconciliation settings, or a shorter period."),
        ));
    }
    let seed = settings["seed"].as_u64().unwrap_or(0) as u32;
    let mut reconciler = Reconciler::new(seed, iterations as usize, hours);
    let total = rows_of.len();
    for (i, s) in rows_of.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        progress(i, total);
        reconciler.add(s);
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(cancelled());
    }
    progress(total, total);
    let (results, totals, adjusted_totals) = reconciler.finish();
    let coverage = coverage_of(
        &packs,
        &results
            .iter()
            .zip(&rows_of)
            .map(|(result, s)| CoverageSite {
                result,
                lowest_threshold: lowest_threshold(s),
            })
            .collect::<Vec<_>>(),
    );
    let mut out = Map::new();
    out.insert("settings".into(), settings);
    out.insert("periodHours".into(), json!(hours));
    out.insert("draws".into(), json!(draws));
    out.insert("sites".into(), Value::Array(results));
    out.insert("totals".into(), totals);
    out.insert("adjustedTotals".into(), adjusted_totals);
    out.insert("datasets".into(), Value::Array(datasets));
    out.insert("attribution".into(), attribution);
    out.insert("coverage".into(), coverage);
    Ok(Value::Object(out))
}

/// The lowest detection threshold among a site's site-level non-detects, in kg/h, or None when it
/// has none (lowestThreshold).
fn lowest_threshold(s: &SiteRows) -> Option<f64> {
    let mut lowest: Option<f64> = None;
    for v in &s.visits {
        for group in v {
            for m in group {
                if !m.detected && lowest.is_none_or(|l| m.rate < l) {
                    lowest = Some(m.rate);
                }
            }
        }
    }
    lowest
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detection(rate: f64) -> MeasuredRate {
        MeasuredRate {
            detected: true,
            rate,
            spread: spread_of(0.0),
        }
    }

    fn site(name: &str) -> SiteRows {
        SiteRows {
            name: name.to_string(),
            inventory: Vec::new(),
            visits: Vec::new(),
            operating_hours: None,
            unknown_hours: None,
            screening: 0,
            adjustment: None,
        }
    }

    #[test]
    fn reconciles_as_the_typescript_engine_works_it_out() {
        // methane/reconcile.test.ts: a visit of two sources, one measured twice, and a visit of one.
        let mut north = site("North");
        north.inventory = vec![
            InventoryRate {
                rate: 1.0,
                spread: spread_of(0.0),
            },
            InventoryRate {
                rate: 2.0,
                spread: spread_of(0.0),
            },
        ];
        north.visits = vec![
            vec![vec![detection(1.0), detection(3.0)], vec![detection(2.0)]],
            vec![vec![detection(2.0)]],
        ];
        let mut below = site("South");
        below.visits = vec![vec![vec![MeasuredRate {
            detected: false,
            rate: 2.0,
            spread: spread_of(0.0),
        }]]];
        below.operating_hours = Some(4380.0);
        let mut r = Reconciler::new(1, 10_000, 8760.0);
        r.add(&north);
        r.add(&below);
        let (sites, totals, adjusted_totals) = r.finish();
        assert!(adjusted_totals.is_null());
        assert!(sites[0]["adjusted"].is_null());
        assert_eq!(
            sites[0]["inventory"],
            json!({ "value": 3.0, "low": 3.0, "high": 3.0 })
        );
        assert_eq!(
            sites[0]["measured"],
            json!({ "value": 3.0, "low": 2.0, "high": 4.0 })
        );
        assert_eq!(sites[0]["agreement"], "agree");
        assert_eq!(sites[0]["measurements"], 4);
        // A non-detect is half its threshold, scaled by the half year the site operated.
        assert_eq!(sites[1]["status"], "not-in-inventory");
        assert_eq!(sites[1]["measured"]["value"], 0.5);
        assert_eq!(
            sites[1]["sensitivity"],
            json!({ "nonDetectsAtZero": 0.0, "nonDetectsAtThreshold": 1.0, "operatingAllPeriod": 1.0 })
        );
        assert_eq!(totals["sites"], 1);
        assert_eq!(totals["ratio"]["value"], 1.0);
    }

    #[test]
    fn no_site_compared_gives_no_totals() {
        let mut only = site("A");
        only.screening = 2;
        let mut r = Reconciler::new(1, 100, 8760.0);
        r.add(&only);
        let (sites, totals, _) = r.finish();
        assert_eq!(sites[0]["status"], "screening-only");
        assert_eq!(sites[0]["screening"], 2);
        assert!(totals.is_null());
        assert_eq!(
            period_hours(&json!({ "from": "2024-01-01", "to": "2024-12-31" })),
            8784.0
        );
    }

    #[test]
    fn adjustments_are_worked_out_as_the_typescript_engine_works_them_out() {
        // methane/reconcile.test.ts: every rate exact, so every range is a single value.
        let exact = |rate: f64| InventoryRate {
            rate,
            spread: spread_of(0.0),
        };
        let mut a = site("A");
        a.inventory = vec![exact(2.0)];
        a.visits = vec![vec![vec![detection(5.0)]]];
        a.adjustment = Some(Adjustment {
            rate: 3.0,
            uncertainty: None,
        });
        let mut b = site("B");
        b.visits = vec![vec![vec![detection(5.0)]]];
        b.adjustment = Some(Adjustment {
            rate: 4.0,
            uncertainty: None,
        });
        let mut c = site("C");
        c.inventory = vec![exact(2.0)];
        c.visits = vec![vec![vec![detection(1.0)]]];
        c.adjustment = Some(Adjustment {
            rate: -2.0,
            uncertainty: None,
        });
        let mut d = site("D");
        d.inventory = vec![exact(1.0)];
        d.adjustment = Some(Adjustment {
            rate: 0.5,
            uncertainty: None,
        });
        let mut r = Reconciler::new(1, 100, 8760.0);
        for s in [&a, &b, &c, &d] {
            r.add(s);
        }
        let (sites, totals, adjusted) = r.finish();
        let e = |v: f64| json!({ "value": v, "low": v, "high": v });
        assert_eq!(sites[0]["agreement"], "higher");
        assert_eq!(
            sites[0]["adjusted"],
            json!({ "adjustment": 3.0, "uncertainty": null, "inventory": e(5.0), "gap": e(0.0), "ratio": e(1.0), "agreement": "agree" })
        );
        // A site measured but not in the inventory has the adjustment as its inventory.
        assert_eq!(sites[1]["status"], "not-in-inventory");
        assert_eq!(
            sites[1]["adjusted"],
            json!({ "adjustment": 4.0, "uncertainty": null, "inventory": e(4.0), "gap": e(1.0), "ratio": e(1.25), "agreement": "higher" })
        );
        // No ratio over an adjusted inventory of zero.
        assert_eq!(sites[2]["adjusted"]["inventory"], e(0.0));
        assert!(sites[2]["adjusted"]["ratio"].is_null());
        assert_eq!(sites[2]["adjusted"]["gap"], e(1.0));
        // A site not measured has its adjusted inventory only.
        assert_eq!(
            sites[3]["adjusted"],
            json!({ "adjustment": 0.5, "uncertainty": null, "inventory": e(1.5), "gap": null, "ratio": null, "agreement": null })
        );
        assert_eq!(totals["sites"], 2);
        assert_eq!(adjusted["sites"], 3);
        assert_eq!(adjusted["inventory"], e(9.0));
        assert_eq!(adjusted["measured"], e(11.0));
        assert_eq!(adjusted["gap"], e(2.0));
        assert_eq!(adjusted["agreement"], "higher");
    }

    #[test]
    fn an_uncertain_adjustment_keeps_its_sign_and_draws_from_its_own_stream() {
        let mut a = site("A");
        a.visits = vec![vec![vec![detection(5.0)]]];
        a.adjustment = Some(Adjustment {
            rate: -2.0,
            uncertainty: Some(50.0),
        });
        let mut r = Reconciler::new(7, 1000, 8760.0);
        r.add(&a);
        let (sites, _, _) = r.finish();
        let inventory = &sites[0]["adjusted"]["inventory"];
        assert_eq!(inventory["value"], -2.0);
        assert!(inventory["high"].as_f64().unwrap() < 0.0);
        assert!(inventory["low"].as_f64().unwrap() < -2.0);
        // The draws before the adjustment are those of a site with no investigation.
        let mut plain = site("A");
        plain.visits = a
            .visits
            .iter()
            .map(|v| {
                v.iter()
                    .map(|g| g.iter().map(|m| detection(m.rate)).collect())
                    .collect()
            })
            .collect();
        let mut r = Reconciler::new(7, 1000, 8760.0);
        r.add(&plain);
        let (alone, _, _) = r.finish();
        assert_eq!(sites[0]["measured"], alone[0]["measured"]);
    }

    #[test]
    fn investigations_are_checked_in_the_order_and_words_of_the_typescript_engine() {
        let ok = json!({ "site": " North ", "cause": "missing-source", "explanation": " A vent. ", "adjustment": 2.5, "uncertainty": 30 });
        assert!(investigation_problem(&ok).is_none());
        let text = |v: Value| investigation_problem(&v).map(|t| t.text);
        let with = |k: &str, v: Value| {
            let mut s = ok.clone();
            s[k] = v;
            text(s)
        };
        assert_eq!(
            text(json!(null)).as_deref(),
            Some("the investigation is not an object")
        );
        assert_eq!(
            text(json!({ "site": "A" })).as_deref(),
            Some("the investigation has no cause, explanation, adjustment, uncertainty")
        );
        let mut extra = ok.clone();
        extra["zeta"] = json!(1);
        extra["Alpha"] = json!(1);
        assert_eq!(
            text(extra).as_deref(),
            Some("the investigation has the unknown member Alpha, zeta")
        );
        assert_eq!(
            with("site", json!(3)).as_deref(),
            Some("the site is not text")
        );
        assert_eq!(
            with("site", json!(" \u{3000}")).as_deref(),
            Some("the investigation names no site")
        );
        assert_eq!(
            with("site", json!("\u{1F600}".repeat(101))).as_deref(),
            Some("the site's name is longer than 200 characters")
        );
        assert!(with("site", json!("\u{1F600}".repeat(100))).is_none());
        assert_eq!(
            with("cause", json!("leak")).as_deref(),
            Some(
                "the cause is not one of missing-source, inventory-rate, intermittent, measurement, attribution and other"
            )
        );
        assert_eq!(
            with("explanation", json!(null)).as_deref(),
            Some("the explanation is not text")
        );
        assert_eq!(
            with("explanation", json!("\u{FEFF} ")).as_deref(),
            Some("the investigation has no explanation")
        );
        assert_eq!(
            with("explanation", json!("x".repeat(1001))).as_deref(),
            Some("the explanation is longer than 1000 characters")
        );
        assert_eq!(
            with("adjustment", json!(-1_000_000_001.0)).as_deref(),
            Some("the adjustment is not a number of kg/h from -1000000000 to 1000000000")
        );
        assert_eq!(
            with("uncertainty", json!(0)).as_deref(),
            Some(
                "the adjustment's uncertainty is not a percentage greater than 0 and at most 1000"
            )
        );
        let mut zero = ok.clone();
        zero["adjustment"] = json!(-0.0);
        assert_eq!(
            text(zero.clone()).as_deref(),
            Some("an adjustment of 0 has no uncertainty")
        );
        zero["uncertainty"] = Value::Null;
        assert!(text(zero.clone()).is_none());
        let recorded = recorded_investigation(&zero);
        assert_eq!(recorded["site"], "North");
        assert_eq!(recorded["explanation"], "A vent.");
        assert_eq!(
            crate::canonical::canonical_json(&recorded["adjustment"]),
            "0"
        );
        let mut list = vec![json!({ "site": "b" }), json!({ "site": "\u{1F600}" })];
        put_investigation(&mut list, "\u{FF41}", json!({ "site": "\u{FF41}" }));
        put_investigation(&mut list, "b", Value::Null);
        // UTF-16 order, as JavaScript sorts: a character outside the Basic Multilingual Plane starts
        // with a surrogate, 0xD83D, so it comes before U+FF41, unlike in code point order.
        assert_eq!(
            list,
            vec![
                json!({ "site": "\u{1F600}" }),
                json!({ "site": "\u{FF41}" })
            ]
        );
    }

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
