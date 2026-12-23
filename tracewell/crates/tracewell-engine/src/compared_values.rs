//! Values compared within a tolerance (SAD decision D-51), as engine/compared-values.ts has them:
//! how two numbers agree, what the rows of a pair of number columns say together, how the left's
//! values are brought to the right's unit, and what a resampled side's output says of the readings
//! behind a value. compare.rs matches the rows and lists the differences. The arithmetic is the
//! TypeScript's, in the same order, so both reach the same doubles.
//!
//! A difference is the left's value less the right's, and its percentage is of the right's, as a
//! regulator takes a volume's change from the one first reported (AER Directive 017, September
//! 2026, sections 4.3.3.3 and 11.2.1.1).

use crate::canonical::{canonical_cell, canonical_number};
use crate::error::{EngineError, Result, Text, message_of};
use crate::resample::Periods;
use crate::steps::{Method, conversion_method};
use crate::tx;
use crate::units::{get_unit, rate_parts};
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

/// A side's name as a part of a message, translated in its turn (SIDE_TEXT).
pub fn side_text(side: &str) -> Text {
    if side == "left" {
        tx!("left")
    } else {
        tx!("right")
    }
}

/// A column of a side, as the comparison reads it.
#[derive(Clone, Debug)]
pub struct SideColumn {
    pub id: String,
    pub name: String,
    pub typ: String,
    pub unit: Option<String>,
}

/// A tolerance as it is checked: each limit, or None when it was not given.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub amount: Option<f64>,
    pub percent: Option<f64>,
}

/// What the doubles themselves may be out by, as a share of the larger value: 1.1 and 1 differ by
/// 0.10000000000000009, and agree within 0.1. It is far below what any meter resolves.
const ROUNDING: f64 = 1e-12;

/// A result, or None when it is not finite; zero has no sign.
pub fn finite(v: f64) -> Option<f64> {
    v.is_finite().then_some(if v == 0.0 { 0.0 } else { v })
}

/// Whether two values agree: they differ by no more than the amount, or no more than the
/// percentage of the right's.
pub fn agrees(left: f64, right: f64, limits: Limits) -> bool {
    let difference = (left - right).abs();
    let rounding = ROUNDING * left.abs().max(right.abs());
    if limits.amount.is_some_and(|a| difference <= a + rounding) {
        return true;
    }
    limits
        .percent
        .is_some_and(|p| difference * 100.0 <= p * right.abs() + rounding * 100.0)
}

/// A difference as a percentage of the right's value (percentOf); None when that is zero.
pub fn percent_of(difference: f64, right: f64) -> Option<f64> {
    if right == 0.0 {
        return None;
    }
    finite((difference * 100.0) / right.abs())
}

/// The rows with a value on one side only, and their sum.
#[derive(Clone, Copy, Default)]
struct Only {
    rows: u64,
    sum: f64,
}

/// What the rows of a pair of values say together, added row by row in the comparison's order
/// (TallyOf).
#[derive(Clone, Default)]
pub struct Tally {
    pub compared: u64,
    pub agree: u64,
    partial: u64,
    left: f64,
    right: f64,
    /// The differences' sizes, added up.
    apart: f64,
    only_left: Only,
    only_right: Only,
}

impl Tally {
    /// One row: its value on each side, None where it has none, and whether they agree.
    pub fn add(&mut self, left: Option<f64>, right: Option<f64>, agree: bool, partial: bool) {
        match (left, right) {
            (Some(l), Some(r)) => {
                self.compared += 1;
                self.agree += u64::from(agree);
                self.partial += u64::from(partial);
                self.left += l;
                self.right += r;
                self.apart += (l - r).abs();
            }
            (Some(l), None) => {
                self.only_left.rows += 1;
                self.only_left.sum += l;
            }
            (None, Some(r)) => {
                self.only_right.rows += 1;
                self.only_right.sum += r;
            }
            (None, None) => {}
        }
    }

    /// The figures: totals for amounts, means over the rows compared for any other value.
    pub fn result(&self, basis: &str) -> Value {
        let n = self.compared;
        let figure = |sum: f64| {
            if n == 0 {
                None
            } else if basis == "total" {
                finite(sum)
            } else {
                finite(sum / n as f64)
            }
        };
        let one = |o: Only| {
            let total = if basis == "total" && o.rows > 0 {
                finite(o.sum)
            } else {
                None
            };
            json!({ "rows": o.rows, "total": total })
        };
        let difference = self.left - self.right;
        json!({
            "compared": n,
            "agree": self.agree,
            "partial": self.partial,
            "left": figure(self.left),
            "right": figure(self.right),
            "difference": figure(difference),
            "percent": if n == 0 { None } else { percent_of(difference, self.right) },
            "onlyLeft": one(self.only_left),
            "onlyRight": one(self.only_right),
        })
    }

    /// Whether these rows, matched with the left's days moved by one, agree clearly better than
    /// `now`, the rows as they are: more of them agree, a larger share of those compared too, and
    /// their mean difference is less than half.
    pub fn clearly_better_than(&self, now: &Tally) -> bool {
        if self.agree <= now.agree {
            return false;
        }
        if now.compared == 0 {
            return true;
        }
        self.agree * now.compared > now.agree * self.compared
            && 2.0 * self.apart * (now.compared as f64) < now.apart * self.compared as f64
    }

    /// The partly covered rows among those compared, and the rows with a value on one side only.
    pub fn apart_from_compared(&self) -> (u64, u64, u64) {
        (self.partial, self.only_left.rows, self.only_right.rows)
    }
}

/// The order a key column's values are given in (inOrder): numbers by value, dates and times by
/// their text; rows without one last.
fn in_order(a: &Value, b: &Value) -> Ordering {
    match (a.is_null(), b.is_null()) {
        (true, true) => return Ordering::Equal,
        (true, false) => return Ordering::Greater,
        (false, true) => return Ordering::Less,
        _ => {}
    }
    if let (Some(x), Some(y)) = (a.as_f64(), b.as_f64()) {
        return x.partial_cmp(&y).unwrap_or(Ordering::Equal);
    }
    canonical_cell(a).cmp(&canonical_cell(b))
}

/// The tallies of a key column's values, such as of each day or each meter (GroupTallies).
pub struct GroupTallies {
    count: usize,
    places: HashMap<String, usize>,
    groups: Vec<(Value, Vec<Tally>)>,
}

impl GroupTallies {
    /// `values` are the column's on every row, `sorted` when they are dates, times or numbers.
    pub fn new<'a>(
        values: impl Iterator<Item = &'a Value>,
        sorted: bool,
        pairs: usize,
        most: usize,
    ) -> GroupTallies {
        let mut seen: HashSet<String> = HashSet::new();
        let mut found: Vec<&Value> = Vec::new();
        for v in values {
            if seen.insert(canonical_cell(v)) {
                found.push(v);
            }
        }
        let count = found.len();
        if sorted {
            found.sort_by(|a, b| in_order(a, b));
        }
        found.truncate(most);
        GroupTallies {
            count,
            places: found
                .iter()
                .enumerate()
                .map(|(i, v)| (canonical_cell(v), i))
                .collect(),
            groups: found
                .into_iter()
                .map(|v| (v.clone(), vec![Tally::default(); pairs]))
                .collect(),
        }
    }

    pub fn add(
        &mut self,
        value: &Value,
        pair: usize,
        left: Option<f64>,
        right: Option<f64>,
        agree: bool,
        partial: bool,
    ) {
        if let Some(&at) = self.places.get(&canonical_cell(value)) {
            self.groups[at].1[pair].add(left, right, agree, partial);
        }
    }

    pub fn result(&self, key: &ColumnPair, bases: &[&str]) -> Value {
        json!({
            "key": key.json(),
            "count": self.count,
            "groups": self
                .groups
                .iter()
                .map(|(value, tallies)| {
                    json!({
                        "value": value,
                        "values": tallies.iter().zip(bases).map(|(t, b)| t.result(b)).collect::<Vec<_>>(),
                    })
                })
                .collect::<Vec<_>>(),
        })
    }
}

/// A column of the left side and the column of the right side that goes with it, by their names.
#[derive(Clone, Debug, PartialEq)]
pub struct ColumnPair {
    pub left: String,
    pub right: String,
}

impl ColumnPair {
    pub fn side(&self, side: &str) -> &str {
        if side == "left" {
            &self.left
        } else {
            &self.right
        }
    }

    pub fn json(&self) -> Value {
        json!({ "left": self.left, "right": self.right })
    }

    /// The pair's columns as a message names them (pairText).
    pub fn text(&self) -> Text {
        if self.left == self.right {
            Text::from(&self.left)
        } else {
            tx!("{} against {}", self.left, self.right)
        }
    }
}

/// The quantities whose values are amounts, which a comparison totals; it takes the mean of any
/// other.
const AMOUNTS: [&str; 5] = ["volume", "std_volume", "mass", "energy", "time"];
/// Lengths and areas add up too, when the request asks for totals (ADDABLE).
pub const ADDABLE: [&str; 7] = [
    "volume",
    "std_volume",
    "mass",
    "energy",
    "time",
    "length",
    "area",
];

/// A pair of values as a request names it.
pub struct ValuePair {
    pub names: ColumnPair,
    pub limits: Limits,
}

/// A pair of values, checked: its two columns, the left's conversion, its limits and its basis.
pub struct CheckedPair {
    pub left: SideColumn,
    pub right: SideColumn,
    pub limits: Limits,
    pub basis: &'static str,
    /// The left's conversion to the right's unit; None when they are in one unit, or in none.
    method: Option<Method>,
}

impl CheckedPair {
    /// The left's value in the right's unit; None when it is no finite number.
    pub fn convert(&self, v: f64) -> Option<f64> {
        finite(self.method.as_ref().map_or(v, |m| m.apply(v)))
    }

    pub fn names(&self) -> ColumnPair {
        ColumnPair {
            left: self.left.name.clone(),
            right: self.right.name.clone(),
        }
    }
}

/// The pairs of values a request names, checked for their form (readValues); None when it names
/// none.
pub fn read_values(raw: Option<&Value>) -> Result<Option<Vec<ValuePair>>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let malformed = || {
        EngineError::invalid(
            tx!(
                "The values to compare are not a list of a left column, a right column and a tolerance each."
            ),
            tx!(
                "Give each value as a number column of each side, and how far the two may differ and still agree."
            ),
        )
    };
    let list = raw.as_array().ok_or_else(malformed)?;
    if list.is_empty() {
        return Err(EngineError::invalid(
            tx!("Choose at least one value to compare."),
            tx!(
                "Add a number column of each side, or leave the values out to compare every column both sides have."
            ),
        ));
    }
    let mut pairs: Vec<ValuePair> = Vec::new();
    for one in list {
        let name = |side: &str| one.get(side).and_then(Value::as_str).map(String::from);
        let (Some(left), Some(right)) = (name("left"), name("right")) else {
            return Err(malformed());
        };
        let names = ColumnPair { left, right };
        let given = |limit: &str| one.get("tolerance").and_then(|t| t.get(limit));
        let limits = [given("amount"), given("percent")];
        let number = |v: Option<&Value>| v.and_then(Value::as_f64).filter(|x| *x >= 0.0);
        if limits.iter().all(Option::is_none)
            || limits
                .iter()
                .any(|v| v.is_some_and(|_| number(*v).is_none()))
        {
            return Err(EngineError::invalid(
                tx!(
                    "The tolerance of {} is not an amount, a percentage or both, each zero or more.",
                    names.text()
                ),
                tx!("Say how far the two values may differ and still agree."),
            ));
        }
        if pairs.iter().any(|p| p.names == names) {
            return Err(EngineError::invalid(
                tx!("{} is compared twice.", names.text()),
                tx!("Compare each pair of columns once."),
            ));
        }
        pairs.push(ValuePair {
            names,
            limits: Limits {
                amount: number(limits[0]),
                percent: number(limits[1]),
            },
        });
    }
    Ok(Some(pairs))
}

/// The quantity a rate unit counts per time, such as the volume of bbl/d (amountOf); None for any
/// other unit.
fn amount_of(unit: &str) -> Option<&'static str> {
    rate_parts(unit).map(|(amount, _)| amount.quantity.as_str())
}

fn quantity_of(unit: Option<&String>) -> Option<&'static str> {
    get_unit(unit?).map(|u| u.quantity.as_str())
}

/// How the left's values are brought to the right's unit; refused when the registry cannot say.
fn conversion(left: &SideColumn, right: &SideColumn) -> Result<Option<Method>> {
    let (from, to) = match (&left.unit, &right.unit) {
        (from, to) if from == to => return Ok(None),
        (None, to) => {
            return Err(EngineError::invalid(
                tx!(
                    "{} has no unit on the left and {} is in {} on the right, so their values cannot be compared.",
                    left.name,
                    right.name,
                    to.as_deref().unwrap_or_default()
                ),
                tx!("Set the unit of {} first.", left.name),
            ));
        }
        (Some(from), None) => {
            return Err(EngineError::invalid(
                tx!(
                    "{} is in {} on the left and {} has no unit on the right, so their values cannot be compared.",
                    left.name,
                    from,
                    right.name
                ),
                tx!("Set the unit of {} first.", right.name),
            ));
        }
        (Some(from), Some(to)) => (from, to),
    };
    conversion_method(from, to).map(Some).map_err(|refused| {
        // A rate against an amount of the same thing is the usual slip, with a fix of its own.
        if amount_of(from).is_some() && amount_of(from) == quantity_of(Some(to)) {
            return EngineError::new(
                refused.code,
                tx!(
                    "{} is a rate in {} on the left and {} an amount in {} on the right, so their values cannot be compared.",
                    left.name,
                    from,
                    right.name,
                    to
                ),
                tx!(
                    "Resample the left with the total over time of {}, and compare the total.",
                    left.name
                ),
            );
        }
        if amount_of(to).is_some() && amount_of(to) == quantity_of(Some(from)) {
            return EngineError::new(
                refused.code,
                tx!(
                    "{} is an amount in {} on the left and {} a rate in {} on the right, so their values cannot be compared.",
                    left.name,
                    from,
                    right.name,
                    to
                ),
                tx!(
                    "Resample the right with the total over time of {}, and compare the total.",
                    right.name
                ),
            );
        }
        EngineError::new(
            refused.code,
            tx!(
                "{} cannot be compared with {}: {}",
                left.name,
                right.name,
                message_of(&refused)
            ),
            tx!("Choose two columns of one quantity, at the same reference conditions."),
        )
    })
}

/// Checks a pair of values against the two sides' columns, found by their names (checkPair).
pub fn check_pair(
    p: &ValuePair,
    totals: bool,
    left: Option<&SideColumn>,
    right: Option<&SideColumn>,
) -> Result<CheckedPair> {
    let find = |side: &str, c: Option<&SideColumn>| -> Result<SideColumn> {
        let fix = tx!("Choose a listed number column of each side.");
        let Some(c) = c else {
            return Err(EngineError::invalid(
                tx!(
                    "The column {} is not on the {} side.",
                    p.names.side(side),
                    side_text(side)
                ),
                fix,
            ));
        };
        if c.typ != "number" && c.typ != "integer" {
            return Err(EngineError::invalid(
                tx!(
                    "{} on the {} does not hold numbers, so it has no difference.",
                    c.name,
                    side_text(side)
                ),
                fix,
            ));
        }
        Ok(c.clone())
    };
    let (left, right) = (find("left", left)?, find("right", right)?);
    let method = conversion(&left, &right)?;
    if totals {
        for c in [&left, &right] {
            if quantity_of(c.unit.as_ref()).is_some_and(|q| !ADDABLE.contains(&q)) {
                let unit = c.unit.as_deref().unwrap_or_default();
                return Err(EngineError::invalid(
                    tx!(
                        "{} is in {}, and values in {} do not add up to a total.",
                        c.name,
                        unit,
                        unit
                    ),
                    tx!("Compare its rows instead of totals, or compare an amount."),
                ));
            }
        }
    }
    let amount = quantity_of(right.unit.as_ref()).is_some_and(|q| AMOUNTS.contains(&q));
    Ok(CheckedPair {
        left,
        right,
        limits: p.limits,
        basis: if totals || amount { "total" } else { "mean" },
        method,
    })
}

/// A tolerance in words (toleranceText).
pub fn tolerance_text(limits: Limits, unit: Option<&str>) -> Text {
    let size = limits.amount.map(|a| match unit {
        Some(u) => format!("{} {u}", canonical_number(a)),
        None => canonical_number(a),
    });
    match (limits.percent.map(canonical_number), size) {
        (Some(share), Some(size)) => tx!(
            "{}% of the right's value or {}, whichever is larger",
            share,
            size
        ),
        (Some(share), None) => tx!("{}% of the right's value", share),
        (None, size) => tx!("{}", size.unwrap_or_default()),
    }
}

/// What a resampled side's output says of the readings behind a value (Readings).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Readings {
    /// Whether the time has a reading of its own; a value held across it has none.
    pub read: bool,
    /// For how long there is a value, and the time's length, in milliseconds; None when not known.
    pub covered: Option<i64>,
    pub length: Option<i64>,
}

const MS_PER_HOUR: f64 = 3_600_000.0;
const MARK: &str = "~agg-";

/// How to read what is behind the values of a resampled output's column (readingsOf): its Rows
/// column says whether the period has readings, and the hours with a value of the same source, when
/// the resample made them, how much of the period they cover.
pub struct ReadingsAt {
    rows: usize,
    period: usize,
    covered: Option<usize>,
    periods: Periods,
}

/// Hours in milliseconds.
pub fn hours_ms(hours: f64) -> i64 {
    (hours * MS_PER_HOUR).round() as i64
}

impl ReadingsAt {
    /// None for a side without a resample step and for a column the resample did not make.
    pub fn of(
        step: Option<&Value>,
        columns: &[SideColumn],
        column: &SideColumn,
    ) -> Option<ReadingsAt> {
        let step = step?;
        let source = &column.id[..column.id.rfind(MARK)?];
        let time = step["time"].as_str()?;
        let at = |id: String| columns.iter().position(|c| c.id == id);
        Some(ReadingsAt {
            rows: at(format!("{time}{MARK}rows"))?,
            period: at(format!("{time}{MARK}period"))?,
            covered: at(format!("{source}{MARK}time_covered")),
            periods: Periods::of_step(step).ok()?,
        })
    }

    /// The readings of a row, whose cells `cell` gives by their column's place.
    pub fn read(&self, cell: impl Fn(usize) -> Value) -> Readings {
        Readings {
            read: cell(self.rows).as_f64() != Some(0.0),
            covered: self.covered.and_then(|c| cell(c).as_f64()).map(hours_ms),
            length: self.periods.length(&cell(self.period)),
        }
    }
}

/// The readings behind a total of several periods.
pub fn together(a: Option<Readings>, b: Readings) -> Readings {
    let Some(a) = a else {
        return b;
    };
    let sum = |x: Option<i64>, y: Option<i64>| Some(x? + y?);
    Readings {
        read: a.read || b.read,
        covered: sum(a.covered, b.covered),
        length: sum(a.length, b.length),
    }
}

/// Whether there is a value for only part of the time, as far as the output says (isPartial).
pub fn is_partial(r: Option<Readings>) -> bool {
    r.is_some_and(|r| matches!((r.covered, r.length), (Some(c), Some(l)) if c < l))
}

/// Milliseconds in hours, to the hundredth below, so that hours short of the whole never read as
/// whole (hoursText).
pub fn hours_text(ms: i64) -> String {
    canonical_number(((ms as f64 / MS_PER_HOUR) * 100.0 + 1e-9).floor() / 100.0)
}

/// What is behind a value that differs: a time without readings, or one only partly covered
/// (readingReasons).
pub fn reading_reasons(side: &str, r: Option<Readings>) -> Vec<Text> {
    let Some(r) = r else {
        return Vec::new();
    };
    let mut why = Vec::new();
    if !r.read {
        why.push(tx!(
            "On the {}, there is no reading in this time.",
            side_text(side)
        ));
    }
    if let (true, Some(covered), Some(length)) = (is_partial(Some(r)), r.covered, r.length)
        && covered != 0
    {
        why.push(tx!(
            "On the {}, {} of the {} hours have a value.",
            side_text(side),
            hours_text(covered),
            hours_text(length)
        ));
    }
    why
}

#[cfg(test)]
mod tests {
    use super::*;

    fn within(amount: Option<f64>, percent: Option<f64>) -> Limits {
        Limits { amount, percent }
    }

    #[test]
    fn values_agree_within_an_amount_a_percentage_or_the_larger_of_the_two() {
        assert!(agrees(105.0, 100.0, within(None, Some(5.0))));
        assert!(!agrees(105.01, 100.0, within(None, Some(5.0))));
        assert!(agrees(12.0, 10.0, within(Some(3.0), Some(1.0))));
        assert!(agrees(1009.0, 1000.0, within(Some(3.0), Some(1.0))));
        assert!(!agrees(1011.0, 1000.0, within(Some(3.0), Some(1.0))));
        // Doubles only round to the limit here.
        assert!(1.1_f64 - 1.0 > 0.1);
        assert!(agrees(1.1, 1.0, within(Some(0.1), None)));
        assert!(!agrees(1.100_000_1, 1.0, within(Some(0.1), None)));
        assert!(agrees(0.0, 0.0, within(None, Some(1.0))));
        assert!(!agrees(0.001, 0.0, within(None, Some(1.0))));
        assert_eq!(percent_of(-5.0, 100.0), Some(-5.0));
        assert_eq!(percent_of(5.0, -100.0), Some(5.0));
        assert_eq!(percent_of(5.0, 0.0), None);
    }

    #[test]
    fn rows_have_totals_for_amounts_and_means_for_the_rest() {
        let mut t = Tally::default();
        t.add(Some(101.0), Some(100.0), true, false);
        t.add(Some(210.0), Some(200.0), false, true);
        t.add(Some(50.0), None, false, false);
        t.add(None, Some(40.0), false, false);
        t.add(None, Some(2.0), false, false);
        t.add(None, None, false, false);
        assert_eq!(
            t.result("total"),
            json!({
                "compared": 2, "agree": 1, "partial": 1, "left": 311.0, "right": 300.0,
                "difference": 11.0, "percent": 1100.0 / 300.0,
                "onlyLeft": { "rows": 1, "total": 50.0 }, "onlyRight": { "rows": 2, "total": 42.0 },
            })
        );
        assert_eq!(t.result("mean")["left"], json!(155.5));
        assert_eq!(
            t.result("mean")["onlyLeft"],
            json!({ "rows": 1, "total": null })
        );
        assert_eq!(Tally::default().result("total")["left"], Value::Null);
    }

    #[test]
    fn a_day_shift_needs_more_rows_a_larger_share_and_less_than_half_the_difference() {
        let tally = |rows: &[(f64, f64)]| {
            let mut t = Tally::default();
            for &(a, b) in rows {
                t.add(
                    Some(a),
                    Some(b),
                    agrees(a, b, within(Some(1.0), None)),
                    false,
                );
            }
            t
        };
        let now = tally(&[(20.0, 10.0), (30.0, 20.0), (40.0, 30.0)]);
        let later = tally(&[(10.0, 10.0), (20.0, 20.0), (30.0, 30.0)]);
        assert!(later.clearly_better_than(&now));
        assert!(!now.clearly_better_than(&later));
        assert!(later.clearly_better_than(&Tally::default()));
        assert!(!later.clearly_better_than(&tally(&[(10.0, 11.0), (20.0, 21.0)])));
    }

    #[test]
    fn a_key_column_gives_its_values_in_order_with_rows_without_one_last() {
        let values = [
            json!({ "date": "2026-03-28" }),
            Value::Null,
            json!({ "date": "2026-03-27" }),
            json!({ "date": "2026-03-28" }),
        ];
        let mut days = GroupTallies::new(values.iter(), true, 1, 2);
        days.add(&values[2], 0, Some(1.0), Some(2.0), false, false);
        days.add(&Value::Null, 0, Some(5.0), Some(5.0), true, false);
        let key = ColumnPair {
            left: "Period".into(),
            right: "gas_day".into(),
        };
        let r = days.result(&key, &["total"]);
        assert_eq!(r["count"], json!(3));
        assert_eq!(r["groups"][0]["value"], values[2]);
        assert_eq!(r["groups"][0]["values"][0]["compared"], json!(1));
        assert_eq!(r["groups"].as_array().map(Vec::len), Some(2));
        let numbers = [json!(10.0), json!(9.0), Value::Null, json!(100.0)];
        let r = GroupTallies::new(numbers.iter(), true, 0, 10).result(&key, &[]);
        let order: Vec<&Value> = r["groups"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|g| &g["value"])
            .collect();
        assert_eq!(order, [&numbers[1], &numbers[0], &numbers[3], &Value::Null]);
    }

    #[test]
    fn hours_short_of_the_whole_never_read_as_whole() {
        let hours = |h: f64| (h * MS_PER_HOUR) as i64;
        let texts = |r: Readings| -> Vec<String> {
            reading_reasons("left", Some(r))
                .into_iter()
                .map(|t| t.text)
                .collect()
        };
        let r = |read: bool, covered: i64, length: i64| Readings {
            read,
            covered: Some(covered),
            length: Some(length),
        };
        assert!(texts(r(true, hours(24.0), hours(24.0))).is_empty());
        assert_eq!(
            texts(r(true, hours(17.5), hours(23.0))),
            ["On the left, 17.5 of the 23 hours have a value."]
        );
        assert_eq!(
            texts(r(true, hours(24.0) - 1000, hours(24.0))),
            ["On the left, 23.99 of the 24 hours have a value."]
        );
        assert_eq!(
            texts(r(false, 0, hours(24.0))),
            ["On the left, there is no reading in this time."]
        );
        assert_eq!(
            together(Some(r(true, 5, 10)), r(false, 0, 7)),
            r(true, 5, 17)
        );
    }
}
