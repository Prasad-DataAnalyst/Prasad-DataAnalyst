//! What a comparison's values say by each value of a key column (SAD decision D-51), such as of each
//! day or each meter, and where the difference of one comes from there (D-55), as
//! engine/compared-groups.ts has them: the same rows added in the same order.

use crate::canonical::canonical_cell;
use crate::compared_split::{SplitOf, SplitRow};
use crate::compared_values::{ColumnPair, Tally};
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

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

struct Group {
    value: Value,
    tallies: Vec<Tally>,
    split: Option<SplitOf>,
}

/// The tallies of a key column's values, such as of each day or each meter (GroupTallies).
pub struct GroupTallies {
    count: usize,
    places: HashMap<String, usize>,
    groups: Vec<Group>,
}

impl GroupTallies {
    /// `values` are the column's on every row, `sorted` when they are dates, times or numbers;
    /// `factors` is how many the split has, or None without one.
    pub fn new<'a>(
        values: impl Iterator<Item = &'a Value>,
        sorted: bool,
        pairs: usize,
        factors: Option<usize>,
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
                .map(|v| Group {
                    value: v.clone(),
                    tallies: vec![Tally::default(); pairs],
                    split: factors.map(SplitOf::new),
                })
                .collect(),
        }
    }

    fn group_of(&mut self, value: &Value) -> Option<&mut Group> {
        let at = *self.places.get(&canonical_cell(value))?;
        self.groups.get_mut(at)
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
        if let Some(g) = self.group_of(value) {
            g.tallies[pair].add(left, right, agree, partial);
        }
    }

    pub fn add_split(&mut self, value: &Value, row: Option<&SplitRow>) {
        if let Some(split) = self.group_of(value).and_then(|g| g.split.as_mut()) {
            split.add(row);
        }
    }

    /// The figures, each pair's and the split's by its basis: totals or means.
    pub fn result(&self, key: &ColumnPair, bases: &[&str], split: &str) -> Value {
        json!({
            "key": key.json(),
            "count": self.count,
            "groups": self
                .groups
                .iter()
                .map(|g| {
                    json!({
                        "value": g.value,
                        "values": g.tallies.iter().zip(bases).map(|(t, b)| t.result(b)).collect::<Vec<_>>(),
                        "split": g.split.as_ref().map(|s| s.result(split).json()),
                    })
                })
                .collect::<Vec<_>>(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_column_gives_its_values_in_order_with_rows_without_one_last() {
        let values = [
            json!({ "date": "2026-03-28" }),
            Value::Null,
            json!({ "date": "2026-03-27" }),
            json!({ "date": "2026-03-28" }),
        ];
        let mut days = GroupTallies::new(values.iter(), true, 1, None, 2);
        days.add(&values[2], 0, Some(1.0), Some(2.0), false, false);
        days.add(&Value::Null, 0, Some(5.0), Some(5.0), true, false);
        let key = ColumnPair {
            left: "Period".into(),
            right: "gas_day".into(),
        };
        let r = days.result(&key, &["total"], "total");
        assert_eq!(r["count"], json!(3));
        assert_eq!(r["groups"][0]["value"], values[2]);
        assert_eq!(r["groups"][0]["values"][0]["compared"], json!(1));
        assert_eq!(r["groups"][0]["split"], Value::Null);
        assert_eq!(r["groups"].as_array().map(Vec::len), Some(2));
        let numbers = [json!(10.0), json!(9.0), Value::Null, json!(100.0)];
        let r = GroupTallies::new(numbers.iter(), true, 0, None, 10).result(&key, &[], "total");
        let order: Vec<&Value> = r["groups"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|g| &g["value"])
            .collect();
        assert_eq!(order, [&numbers[1], &numbers[0], &numbers[3], &Value::Null]);
    }

    #[test]
    fn the_split_rows_of_each_value_are_added_apart() {
        let ships = [json!("Fulmar"), json!("Gannet"), json!("Skua")];
        let mut groups = GroupTallies::new(ships.iter(), false, 0, Some(2), 2);
        groups.add_split(&ships[1], None);
        groups.add_split(&ships[2], None);
        let key = ColumnPair {
            left: "Ship".into(),
            right: "Ship".into(),
        };
        let r = groups.result(&key, &[], "total");
        assert_eq!(r["count"], json!(3));
        let lacking: Vec<&Value> = (0..2)
            .map(|i| &r["groups"][i]["split"]["lacking"])
            .collect();
        assert_eq!(lacking, [&json!(0), &json!(1)]);
        assert_eq!(r["groups"][1]["split"]["value"]["left"], Value::Null);
    }
}
