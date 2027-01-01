//! A difference split by the factors of its value (SAD decision D-55), as engine/compared-split.ts
//! does it: that of an LNG cargo's energy by its volume, its density and its calorific value, or
//! that of a day's volume by its rate and its hours. compare.rs matches the rows; this file checks
//! what is asked, does the arithmetic and adds it up, in the TypeScript's order, so both reach the
//! same doubles.
//!
//! Each factor's part is what the product changes by when that factor goes from the right's value
//! to the left's, averaged over every order in which the factors could go. The parts then add up to
//! the whole of the products' difference, whichever factor is named first, and changing sides
//! changes their signs alone (Das Gupta, Standardization and Decomposition of Rates: A User's
//! Manual, U.S. Bureau of the Census, Current Population Reports P23-186, 1993, chapter 2).

use crate::compared_values::{CheckedPair, finite, percent_of};
use crate::conventions::conditions_text;
use crate::error::{EngineError, Result, Text};
use crate::tx;
use crate::units::{Unit, get_unit, quantity_text};
use serde_json::{Value, json};
use std::collections::HashSet;

/// The most factors a difference is split by (MAX_SPLIT_FACTORS).
const MAX_SPLIT_FACTORS: usize = 4;

/// The powers of length, mass, time, volume at standard conditions and CO₂ equivalent in a quantity
/// (products.ts); None for one that does not multiply: read from a zero of its own, a fraction, or
/// per mole.
fn powers(quantity: &str) -> Option<[i32; 5]> {
    Some(match quantity {
        "length" => [1, 0, 0, 0, 0],
        "area" => [2, 0, 0, 0, 0],
        "volume" => [3, 0, 0, 0, 0],
        "std_volume" => [0, 0, 0, 1, 0],
        "mass" => [0, 1, 0, 0, 0],
        "mass_co2e" => [0, 0, 0, 0, 1],
        "time" => [0, 0, 1, 0, 0],
        "energy" => [2, 1, -2, 0, 0],
        "calorific_mass" => [2, 0, -2, 0, 0],
        "calorific_volume" => [-1, 1, -2, 0, 0],
        "calorific_std_volume" => [2, 1, -2, -1, 0],
        "mass_per_energy" => [-2, 0, 2, 0, 0],
        "co2e_per_energy" => [-2, -1, 2, 0, 1],
        "power" => [2, 1, -3, 0, 0],
        "density" => [-3, 1, 0, 0, 0],
        "std_density" => [0, 1, 0, -1, 0],
        "mass_rate" => [0, 1, -1, 0, 0],
        "volume_rate" => [3, 0, -1, 0, 0],
        "std_volume_rate" => [0, 0, -1, 1, 0],
        "energy_rate" => [2, 1, -3, 0, 0],
        "velocity" => [1, 0, -1, 0, 0],
        _ => return None,
    })
}

/// Whether values of the quantities `by` multiply to one of the quantity `of` (isProduct).
fn is_product(of: &str, by: &[&str]) -> bool {
    let factors: Option<Vec<[i32; 5]>> = by.iter().map(|q| powers(q)).collect();
    match (powers(of), factors) {
        (Some(whole), Some(factors)) => {
            (0..5).all(|i| factors.iter().map(|p| p[i]).sum::<i32>() == whole[i])
        }
        _ => false,
    }
}

/// A value whose difference is split by the others it is the product of, each by its place among
/// the values compared (DifferenceSplit).
pub struct DifferenceSplit {
    pub of: usize,
    pub by: Vec<usize>,
}

/// A split, checked: the product's unit in the value's too (CheckedSplit).
pub struct CheckedSplit {
    pub places: DifferenceSplit,
    pub scale: f64,
}

/// A value on each side.
#[derive(Clone, Copy, Default)]
struct Sides {
    left: f64,
    right: f64,
}

/// A row split: the value and the product of its factors on each side, and what each factor makes
/// of it (SplitRow).
#[derive(Clone)]
pub struct SplitRow {
    value: Sides,
    product: Sides,
    parts: Vec<f64>,
}

/// The split a request names, checked for its form (readSplit); None when it names none.
pub fn read_split(raw: Option<&Value>, values: usize) -> Result<Option<DifferenceSplit>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let place = |v: &Value| {
        v.as_f64()
            .filter(|p| p.fract() == 0.0 && *p >= 0.0 && *p < values as f64)
            .map(|p| p as usize)
    };
    let of = raw.get("of").and_then(place);
    let by: Option<Vec<usize>> = raw
        .get("by")
        .and_then(Value::as_array)
        .and_then(|list| list.iter().map(place).collect());
    if let (Some(of), Some(by)) = (of, by) {
        let mut seen = HashSet::from([of]);
        if (2..=MAX_SPLIT_FACTORS).contains(&by.len()) && by.iter().all(|p| seen.insert(*p)) {
            return Ok(Some(DifferenceSplit { of, by }));
        }
    }
    Err(EngineError::invalid(
        tx!(
            "The split does not name one of the values compared and the two to {} others it is the product of, each by its place among them.",
            MAX_SPLIT_FACTORS
        ),
        tx!("Choose the value whose difference to split, and compare its factors too."),
    ))
}

/// The factors as a message names them, by the left's names (factorsText).
fn factors_text(split: &DifferenceSplit, pairs: &[CheckedPair]) -> String {
    split
        .by
        .iter()
        .map(|&i| pairs[i].left.name.as_str())
        .collect::<Vec<_>>()
        .join(" × ")
}

/// Checks that the factors multiply to the value, in units that say so (checkSplit).
pub fn check_split(
    split: DifferenceSplit,
    pairs: &[CheckedPair],
    totals: bool,
) -> Result<CheckedSplit> {
    if totals {
        return Err(EngineError::invalid(
            tx!("A difference is split row by row, so totals cannot be split."),
            tx!("Compare rows instead of totals, or leave the split out."),
        ));
    }
    let unit_at = |i: usize| -> Result<(&'static Unit, &str)> {
        let p = &pairs[i];
        match p.right.unit.as_deref().and_then(get_unit) {
            Some(unit) => Ok((unit, p.left.name.as_str())),
            None => {
                let name = p.names().text();
                Err(EngineError::invalid(
                    tx!(
                        "{} has no unit, so nothing says what the factors multiply to.",
                        name
                    ),
                    tx!("Set the unit of {} first.", name),
                ))
            }
        }
    };
    let whole = unit_at(split.of)?;
    let factors = split
        .by
        .iter()
        .map(|&i| unit_at(i))
        .collect::<Result<Vec<_>>>()?;
    let quantities: Vec<&str> = factors.iter().map(|(u, _)| u.quantity.as_str()).collect();
    if !is_product(&whole.0.quantity, &quantities) {
        return Err(EngineError::invalid(
            tx!(
                "{} does not give {}, so it does not split {}.",
                factors_text(&split, pairs),
                quantity_text(&whole.0.quantity),
                whole.1
            ),
            tx!(
                "Choose the values that multiply to it, such as the volume, the density and the calorific value by mass for an energy."
            ),
        ));
    }
    // One calculation never mixes standard conditions (FR-CNV-03).
    let conditions: Vec<(&str, &str)> = std::iter::once(&whole)
        .chain(&factors)
        .filter_map(|(u, name)| {
            let at = u.convention.as_deref().filter(|at| *at != "gauge")?;
            Some((at, *name))
        })
        .collect();
    if let Some((first, name)) = conditions.first()
        && let Some((other, apart)) = conditions.iter().find(|(at, _)| at != first)
    {
        return Err(EngineError::invalid(
            tx!(
                "{} is at {} and {} at {}: one calculation cannot mix standard conditions.",
                name,
                conditions_text(first),
                apart,
                conditions_text(other)
            ),
            tx!("Calculate with values at one set of conditions."),
        ));
    }
    let scale = factors.iter().fold(1.0, |all, (u, _)| all * u.factor) / whole.0.factor;
    Ok(CheckedSplit {
        places: split,
        scale,
    })
}

/// Of all orders of `n` factors, one in this many has a given set of `before` others, and no more,
/// ahead of a factor (ordersOf).
fn orders_of(n: usize, before: usize) -> usize {
    (0..before).fold(n, |ways, i| (ways * (n - 1 - i)) / (i + 1))
}

/// What each factor makes of the difference of two products of two or more factors, in their own
/// units (partsOf).
pub fn parts_of(left: &[f64], right: &[f64]) -> Vec<f64> {
    let n = left.len();
    (0..n)
        .map(|k| {
            let others: Vec<(f64, f64)> = (0..n)
                .filter(|j| *j != k)
                .map(|j| (left[j], right[j]))
                .collect();
            // The product of the others, those whose bit is set at the left's value and the rest at
            // the right's.
            let product = |gone: usize| {
                others.iter().enumerate().fold(1.0, |p, (bit, (l, r))| {
                    p * if (gone >> bit) & 1 == 1 { l } else { r }
                })
            };
            // Each choice is added with its reverse, which is as likely, so that two sides exchanged
            // give the same digits.
            let every = (1 << others.len()) - 1;
            let mut mean = 0.0;
            for gone in 0..=(every >> 1) {
                let before = usize::count_ones(gone) as usize;
                mean += (product(gone) + product(every - gone)) / orders_of(n, before) as f64;
            }
            (left[k] - right[k]) * mean
        })
        .collect()
}

/// A matched row split, from its values on each side in the order of the pairs (splitRow):
/// `Some(None)` when a side lacks a factor, and `None` when a side lacks the value itself, which
/// then has no difference.
pub fn split_row(
    split: &CheckedSplit,
    lefts: &[Option<f64>],
    rights: &[Option<f64>],
) -> Option<Option<SplitRow>> {
    let DifferenceSplit { of, by } = &split.places;
    let value = Sides {
        left: lefts[*of]?,
        right: rights[*of]?,
    };
    let factors =
        |side: &[Option<f64>]| -> Option<Vec<f64>> { by.iter().map(|&i| side[i]).collect() };
    let (Some(mine), Some(theirs)) = (factors(lefts), factors(rights)) else {
        return Some(None);
    };
    let product = |factors: &[f64]| factors.iter().fold(1.0, |all, v| all * v) * split.scale;
    Some(Some(SplitRow {
        value,
        product: Sides {
            left: product(&mine),
            right: product(&theirs),
        },
        parts: parts_of(&mine, &theirs)
            .into_iter()
            .map(|p| p * split.scale)
            .collect(),
    }))
}

impl SplitRow {
    /// What the row's value has beyond the product of its factors, the left's less the right's
    /// (restOf).
    fn rest(&self) -> f64 {
        self.value.left - self.product.left - (self.value.right - self.product.right)
    }

    /// The parts and the rest, as a listed difference has them.
    pub fn json(&self) -> Value {
        json!({
            "parts": self.parts.iter().map(|p| finite(*p)).collect::<Vec<_>>(),
            "rest": finite(self.rest()),
        })
    }
}

/// What two sides differ by, and as a percentage of the right's value.
#[derive(Clone, Copy)]
struct Between {
    difference: Option<f64>,
    percent: Option<f64>,
}

/// A figure on each side, and what the two differ by (SplitFigure).
struct Figure {
    left: Option<f64>,
    right: Option<f64>,
    between: Between,
}

impl Figure {
    fn json(&self) -> Value {
        json!({
            "left": self.left,
            "right": self.right,
            "difference": self.between.difference,
            "percent": self.between.percent,
        })
    }
}

/// Where a value's difference comes from, over the rows split (SplitTally).
pub struct SplitTally {
    rows: u64,
    lacking: u64,
    value: Figure,
    product: Figure,
    parts: Vec<Between>,
    rest: Figure,
}

impl SplitTally {
    pub fn json(&self) -> Value {
        let part = |p: &Between| json!({ "difference": p.difference, "percent": p.percent });
        json!({
            "rows": self.rows,
            "lacking": self.lacking,
            "value": self.value.json(),
            "product": self.product.json(),
            "parts": self.parts.iter().map(part).collect::<Vec<_>>(),
            "rest": self.rest.json(),
        })
    }
}

/// The split rows of a comparison or of a group, added up in the comparison's order (SplitOf).
#[derive(Clone)]
pub struct SplitOf {
    rows: u64,
    lacking: u64,
    value: Sides,
    product: Sides,
    parts: Vec<f64>,
}

impl SplitOf {
    pub fn new(factors: usize) -> SplitOf {
        SplitOf {
            rows: 0,
            lacking: 0,
            value: Sides::default(),
            product: Sides::default(),
            parts: vec![0.0; factors],
        }
    }

    /// One row with a value on both sides; None when a side lacks a factor.
    pub fn add(&mut self, row: Option<&SplitRow>) {
        let Some(row) = row else {
            self.lacking += 1;
            return;
        };
        self.rows += 1;
        self.value.left += row.value.left;
        self.value.right += row.value.right;
        self.product.left += row.product.left;
        self.product.right += row.product.right;
        for (sum, p) in self.parts.iter_mut().zip(&row.parts) {
            *sum += p;
        }
    }

    /// The figures: totals or means over the rows split, the percentages of the right's value.
    pub fn result(&self, basis: &str) -> SplitTally {
        let (rows, value, product) = (self.rows, self.value, self.product);
        let figure = |sum: f64| {
            if rows == 0 {
                None
            } else if basis == "total" {
                finite(sum)
            } else {
                finite(sum / rows as f64)
            }
        };
        let between = |difference: f64| Between {
            difference: figure(difference),
            percent: if rows == 0 {
                None
            } else {
                percent_of(difference, value.right)
            },
        };
        let sides = |left: f64, right: f64| Figure {
            left: figure(left),
            right: figure(right),
            between: between(left - right),
        };
        SplitTally {
            rows,
            lacking: self.lacking,
            value: sides(value.left, value.right),
            product: sides(product.left, product.right),
            parts: self.parts.iter().map(|p| between(*p)).collect(),
            rest: sides(value.left - product.left, value.right - product.right),
        }
    }
}

/// Below this share of the value, a figure is what the last digits of doubles differ by and no
/// difference, as the view writes it too.
const DUST: f64 = 1e-9;

fn dust_of(tally: &SplitTally) -> f64 {
    DUST * tally.value.right.unwrap_or(0.0).abs()
}

/// Where the largest part of a difference comes from (largestOf): a factor's place in the split, or
/// the number of factors for the rest; None for none.
fn largest_of(tally: &SplitTally) -> Option<usize> {
    let mut largest = None;
    let mut size = dust_of(tally);
    for (i, p) in tally
        .parts
        .iter()
        .chain(std::iter::once(&tally.rest.between))
        .enumerate()
    {
        if let Some(d) = p.difference.filter(|d| d.abs() > size) {
            (largest, size) = (Some(i), d.abs());
        }
    }
    largest
}

/// What the split found, in plain language (splitSummary).
pub fn split_summary(
    split: &DifferenceSplit,
    tally: &SplitTally,
    pairs: &[CheckedPair],
) -> Vec<Text> {
    let pair = pairs[split.of].names().text();
    let factors = factors_text(split, pairs);
    let (rows, lacking) = (tally.rows, tally.lacking);
    if rows == 0 {
        return if lacking == 0 {
            Vec::new()
        } else {
            vec![tx!(
                "{}: the difference is not split, as every row lacks one of the factors {} on a side.",
                pair,
                factors
            )]
        };
    }
    let mut lines = vec![if lacking == 0 {
        tx!(
            "{}: the difference is split by the factors {}.",
            pair,
            factors
        )
    } else {
        tx!(
            "{}: the difference is split by the factors {} on {} rows; {} more lack one of them on a side.",
            pair,
            factors,
            rows,
            lacking
        )
    }];
    let Some(largest) = largest_of(tally) else {
        return lines;
    };
    let difference = tally.value.between.difference;
    lines.push(if difference.is_some_and(|d| d.abs() <= dust_of(tally)) {
        tx!(
            "{}: the values add up to the same on both sides, as the parts cancel.",
            pair
        )
    } else if let Some(&factor) = split.by.get(largest) {
        tx!(
            "{}: the largest part of the difference comes from {}.",
            pair,
            pairs[factor].left.name
        )
    } else {
        tx!(
            "{}: the largest part of the difference lies beyond these factors.",
            pair
        )
    });
    lines
}

/// Pairs of columns named alike on both sides, each in a unit, for the tests.
#[cfg(test)]
pub fn pairs_in(columns: &[(&str, Option<&str>)]) -> Vec<CheckedPair> {
    use crate::compared_values::{SideColumn, check_pair, read_values};
    columns
        .iter()
        .map(|(name, unit)| {
            let c = SideColumn {
                id: (*name).into(),
                name: (*name).into(),
                typ: "number".into(),
                unit: unit.map(String::from),
            };
            let raw = json!([{ "left": name, "right": name, "tolerance": { "percent": 1 } }]);
            let pairs = read_values(Some(&raw)).expect("a pair");
            let pair = pairs.and_then(|p| p.into_iter().next()).expect("one pair");
            check_pair(&pair, false, Some(&c), Some(&c)).expect("alike")
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(got: &[f64], want: &[f64], within: f64) {
        assert_eq!(got.len(), want.len());
        for (g, w) in got.iter().zip(want) {
            assert!((g - w).abs() <= within, "{got:?} is not {want:?}");
        }
    }

    #[test]
    fn parts_are_the_effects_of_the_census_bureaus_examples() {
        // P23-186, tables 2.1 to 2.6: two, three and four factors.
        close(
            &parts_of(&[16591.0, 0.825974], &[10930.0, 0.717892]),
            &[4369.91, 1487.26],
            0.005,
        );
        close(
            &parts_of(&[84.90502, 0.75756, 0.51065], &[51.76746, 0.45919, 0.52638]),
            &[10.440, 10.559, -0.667],
            0.001,
        );
        close(
            &parts_of(&[32.7, 0.29, 0.473, 0.986], &[25.3, 0.214, 0.279, 0.949]),
            &[0.689, 0.812, 1.383, 0.105],
            0.001,
        );
        // Two sides exchanged give the same digits with the other sign.
        let (l, r) = ([3.0, 5.0, 0.7, 11.0], [2.0, 7.0, 0.9, -4.0]);
        let back: Vec<f64> = parts_of(&r, &l).iter().map(|p| -p).collect();
        assert_eq!(parts_of(&l, &r), back);
    }

    #[test]
    fn quantities_multiply_as_their_dimensions_do() {
        for (of, by) in [
            ("energy", &["volume", "density", "calorific_mass"][..]),
            ("energy", &["std_volume", "std_density", "calorific_mass"]),
            ("energy", &["std_volume", "calorific_std_volume"]),
            ("energy", &["volume", "calorific_volume"]),
            ("energy", &["power", "time"]),
            ("energy_rate", &["mass_rate", "calorific_mass"]),
            ("volume_rate", &["area", "velocity"]),
            ("volume", &["area", "length"]),
            ("mass_co2e", &["energy", "co2e_per_energy"]),
            ("mass", &["energy", "mass_per_energy"]),
        ] {
            assert!(is_product(of, by), "{of} of {by:?}");
        }
        assert!(!is_product("energy", &["volume", "density"]));
        assert!(!is_product("volume", &["std_volume"]));
        assert!(!is_product("mass", &["energy", "co2e_per_energy"]));
        assert!(!is_product("mass_co2e", &["mass"]));
        assert!(!is_product("temperature", &["temperature", "fraction"]));
        assert!(!is_product("volume", &["volume", "fraction"]));
    }

    #[test]
    fn a_cargo_is_split_in_the_unit_of_its_energy() {
        // NBSIR 85-3028, tables 3.2.11 and 3.4.6: the ship's figures against the shore tanks'.
        let pairs = pairs_in(&[
            ("Volume", Some("m3")),
            ("Density", Some("kg/m3")),
            ("GCV", Some("MJ/kg")),
            ("Energy", Some("TJ")),
        ]);
        let asked = json!({ "of": 3, "by": [0, 1, 2] });
        let split = read_split(Some(&asked), 4)
            .expect("a split")
            .expect("one asked for");
        let split = check_split(split, &pairs, false).expect("a product");
        let ship = [113_878.8, 474.246, 53.407, 2884.324].map(Some);
        let shore = [114_000.0, 474.246, 53.407, 2887.4].map(Some);
        let row = split_row(&split, &ship, &shore)
            .expect("a difference")
            .expect("every factor");
        close(&row.parts, &[-3.0698, 0.0, 0.0], 0.0001);
        close(&[row.rest()], &[-0.0062], 0.0001);
        let mut all = SplitOf::new(3);
        all.add(Some(&row));
        all.add(None);
        let tally = all.result("total");
        assert_eq!((tally.rows, tally.lacking), (1, 1));
        let said: Vec<String> = split_summary(&split.places, &tally, &pairs)
            .into_iter()
            .map(|t| t.text)
            .collect();
        assert_eq!(
            said,
            [
                "Energy: the difference is split by the factors Volume × Density × GCV on 1 rows; 1 more lack one of them on a side.",
                "Energy: the largest part of the difference comes from Volume.",
            ]
        );
        // A row that lacks a factor is told from one without the value itself.
        let mut lacks = ship;
        lacks[1] = None;
        assert!(split_row(&split, &lacks, &shore).is_some_and(|r| r.is_none()));
        lacks[3] = None;
        assert!(split_row(&split, &lacks, &shore).is_none());
    }

    #[test]
    fn what_a_split_names_is_checked() {
        assert!(matches!(read_split(None, 4), Ok(None)));
        for wrong in [
            json!(null),
            json!("Energy"),
            json!({ "of": 3 }),
            json!({ "of": 3, "by": [0] }),
            json!({ "of": 3, "by": [0, 1, 1] }),
            json!({ "of": 3, "by": [0, 1, 3] }),
            json!({ "of": 3, "by": [0, 1, 4] }),
            json!({ "of": 3, "by": [0, 0.5] }),
            json!({ "of": -1, "by": [0, 1] }),
        ] {
            assert!(read_split(Some(&wrong), 4).is_err(), "{wrong}");
        }
        let refused = |of: usize, by: &[usize], columns: &[(&str, Option<&str>)]| {
            let split = DifferenceSplit { of, by: by.into() };
            check_split(split, &pairs_in(columns), false)
                .err()
                .map(|e| e.message)
                .expect("a refusal")
        };
        assert_eq!(
            refused(
                2,
                &[0, 1],
                &[("V", Some("m3")), ("D", None), ("M", Some("t"))]
            ),
            "D has no unit, so nothing says what the factors multiply to."
        );
        assert_eq!(
            refused(
                2,
                &[0, 1],
                &[
                    ("Gas", Some("Nm3")),
                    ("GCV", Some("MJ/Sm3")),
                    ("E", Some("GJ"))
                ]
            ),
            "Gas is at 0 °C and 101.325 kPa and GCV at 15 °C and 101.325 kPa: one calculation cannot mix standard conditions."
        );
    }
}
