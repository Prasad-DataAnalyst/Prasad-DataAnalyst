//! The columns a step reads for named things, such as the volume or the temperature of LNG, as the
//! TypeScript src/steps/columns.ts: each is a column of numbers in a unit of the quantity it is
//! read for, and is read for one thing only. The checks run in the same order, with the same
//! messages.

use crate::checks::type_text;
use crate::error::{EngineError, Result, Text};
use crate::steps::{StageColumn, find_column};
use crate::tx;
use crate::units::{all_units, get_unit, quantity_text};
use serde_json::Value;

/// What a column is read for: how a message names it, its quantity, the unit it is taken to, and
/// one it may be in (Use).
pub struct Use {
    pub what: Text,
    pub quantity: &'static str,
    pub unit: &'static str,
    pub example: &'static str,
}

/// Whether a setting has text, as a column ID is, in each of `keys`, and nothing in any of `others`
/// (holdsText).
pub fn holds_text(v: &Value, keys: &[&str], others: &[&str]) -> bool {
    v.is_object()
        && keys.iter().all(|k| v[*k].is_string())
        && !others.iter().any(|k| v.get(*k).is_some())
}

/// The unit of a column, for something that needs one (unitOf).
pub fn unit_of<'c>(column: &'c StageColumn, what: &Text, example: &str) -> Result<&'c str> {
    column.schema["unit"]["value"].as_str().ok_or_else(|| {
        EngineError::invalid(
            tx!("{} has no unit, and {} needs one.", column.name(), what),
            tx!("Set the column unit first, such as {}.", example),
        )
    })
}

/// Refuses a column that is not in a unit of what it is read for (inUnitOf); gives its unit.
pub fn in_unit_of<'c>(column: &'c StageColumn, of: &Use) -> Result<&'c str> {
    let from = unit_of(column, &of.what, of.example)?;
    if get_unit(from).is_some_and(|u| u.quantity == of.quantity) {
        return Ok(from);
    }
    let units: Vec<&str> = all_units()
        .filter(|u| u.quantity == of.quantity)
        .map(|u| u.code.as_str())
        .collect();
    Err(EngineError::invalid(
        tx!(
            "{} is in {}, which is not a unit of {}.",
            column.name(),
            from,
            quantity_text(of.quantity)
        ),
        tx!(
            "Choose a column in {}, or correct its unit first.",
            units.join(", ")
        ),
    ))
}

/// Reads the columns of a step one after another, each checked against what it is read for
/// (NumberColumns).
pub struct NumberColumns<'a> {
    pub cols: &'a [StageColumn],
    /// The columns taken so far, each with what it is read for.
    named: Vec<(&'a str, Text)>,
}

impl<'a> NumberColumns<'a> {
    pub fn new(cols: &'a [StageColumn]) -> Self {
        NumberColumns {
            cols,
            named: Vec::new(),
        }
    }

    /// A column of numbers in a unit of what it is read for.
    pub fn source(&mut self, id: &str, of: &Use) -> Result<&'a StageColumn> {
        let column = self.number(id, &of.what)?;
        in_unit_of(column, of)?;
        Ok(column)
    }

    /// A column of numbers, which the step reads for one thing only.
    pub fn number(&mut self, id: &str, what: &Text) -> Result<&'a StageColumn> {
        let c = find_column(self.cols, id)?;
        if c.typ() != "number" && c.typ() != "integer" {
            return Err(EngineError::invalid(
                tx!(
                    "{} holds {} values, and {} is a number.",
                    c.name(),
                    type_text(c.typ()),
                    what
                ),
                tx!("Choose a number column, or change the column type first."),
            ));
        }
        self.claim(c, what)?;
        Ok(c)
    }

    /// Takes a column for one thing, which no other of the step may then be read from.
    pub fn claim(&mut self, c: &'a StageColumn, what: &Text) -> Result<()> {
        if let Some((_, other)) = self.named.iter().find(|(id, _)| *id == c.id()) {
            return Err(EngineError::invalid(
                tx!("{} is chosen for {} and for {}.", c.name(), other, what),
                tx!("Choose another column for one of them."),
            ));
        }
        self.named.push((c.id(), what.clone()));
        Ok(())
    }
}
