//! Whether two sides' energies and calorific values are on one basis (FR-CNV-03, SAD decision
//! D-55), as engine/compared-basis.ts checks it, with the same messages. What a gas gives depends
//! on the reference temperature it is taken to burn at, by about 0.1 % between 15 °C and 25 °C (ISO
//! 6976:2016, table 3), as much as the ship's and the shore's figures of the cargo in NBSIR 85-3028
//! differ by. Units do not say it, so two values at different temperatures are refused where both
//! are known, and the summary says so where one is not.

use crate::compared_values::CheckedPair;
use crate::conventions::reference_temperature_text;
use crate::engine::Dataset;
use crate::error::{EngineError, Result, Text};
use crate::steps::Stages;
use crate::tx;
use crate::units::get_unit;
use serde_json::Value;

const CALORIFIC: [&str; 4] = [
    "calorific_mass",
    "calorific_volume",
    "calorific_std_volume",
    "calorific_molar",
];

/// A side of the comparison: its dataset, the stage compared, and the conventions it works to.
pub struct Basis<'a> {
    d: &'a Dataset,
    stages: Stages,
    output: bool,
    conventions: &'a Value,
}

/// The combustion reference temperature of a column's values, and whether a gas or LNG step made
/// them.
struct Burned {
    at: Option<f64>,
    of_gas: bool,
}

impl<'a> Basis<'a> {
    pub fn of(d: &'a Dataset, stage: &str, conventions: &'a Value) -> Result<Basis<'a>> {
        Ok(Basis {
            d,
            stages: d.stages()?,
            output: stage == "output",
            conventions,
        })
    }

    /// At which reference temperature a column's values burn, as far as the project says (burnedAt):
    /// that of the step that calculated them, else the one the dataset works to. A joined column is
    /// another dataset's, whose conventions may be others, so nothing says it.
    fn burned_at(&self, id: &str) -> Burned {
        let compared = if self.output {
            &self.stages.output
        } else {
            &self.stages.working
        };
        let mut column = compared.iter().find(|c| c.id() == id);
        while let Some(c) = column {
            let from = &c.schema["derivedFrom"];
            let step = self.d.steps.iter().find(|s| s["id"] == from["step"]);
            match step.and_then(|s| s["kind"].as_str()) {
                Some("gas_properties" | "lng_energy") => {
                    return Burned {
                        at: step.and_then(|s| s["combustionTemperature"].as_f64()),
                        of_gas: true,
                    };
                }
                Some("join") => {
                    return Burned {
                        at: None,
                        of_gas: false,
                    };
                }
                // A converted column and a resampled one hold their source's values.
                Some("convert_unit" | "resample") => {
                    column = self.stages.every.iter().find(|c| from["column"] == c.id());
                }
                _ => break,
            }
        }
        Burned {
            at: self.conventions["combustionTemperature"].as_f64(),
            of_gas: false,
        }
    }
}

/// What the summary says of the pairs' reference temperatures (combustionLines), one line for each
/// pair of energies or calorific values, or None for a pair it does not concern: every pair where
/// no gas is compared, as an energy may be electricity. Refused where the two sides of a pair are
/// known to differ.
pub fn combustion_lines(
    left: &Basis,
    right: &Basis,
    pairs: &[CheckedPair],
) -> Result<Vec<Option<Text>>> {
    struct Known {
        name: Text,
        left: Option<f64>,
        right: Option<f64>,
        of_gas: bool,
    }
    let mut read: Vec<Option<Known>> = Vec::new();
    for p in pairs {
        let quantity = p.right.unit.as_deref().and_then(get_unit);
        let quantity = quantity.map_or("", |u| u.quantity.as_str());
        let calorific = CALORIFIC.contains(&quantity);
        if !calorific && quantity != "energy" && quantity != "energy_rate" {
            read.push(None);
            continue;
        }
        let (l, r) = (left.burned_at(&p.left.id), right.burned_at(&p.right.id));
        let name = p.names().text();
        if let (Some(a), Some(b)) = (l.at, r.at)
            && a != b
        {
            return Err(EngineError::invalid(
                tx!(
                    "{} is at a combustion reference temperature of {} on the left and of {} on the right, so the values cannot be compared.",
                    name,
                    reference_temperature_text(a),
                    reference_temperature_text(b)
                ),
                tx!(
                    "Calculate one side's from the composition at the other's temperature, and compare those, or leave this value out."
                ),
            ));
        }
        read.push(Some(Known {
            name,
            left: l.at,
            right: r.at,
            of_gas: calorific || l.of_gas || r.of_gas,
        }));
    }
    let gas = read.iter().flatten().any(|p| p.of_gas);
    let line = |p: Known| match (
        p.left.map(reference_temperature_text),
        p.right.map(reference_temperature_text),
    ) {
        (None, None) => tx!(
            "{}: neither side states the combustion reference temperature; 15 °C instead of 25 °C alone gives about 0.1% more.",
            p.name
        ),
        (None, Some(right)) => tx!(
            "{}: the combustion reference temperature is {} on the right and not stated on the left; 15 °C instead of 25 °C alone gives about 0.1% more.",
            p.name,
            right
        ),
        (Some(left), None) => tx!(
            "{}: the combustion reference temperature is {} on the left and not stated on the right; 15 °C instead of 25 °C alone gives about 0.1% more.",
            p.name,
            left
        ),
        (Some(both), Some(_)) => tx!(
            "{}: the combustion reference temperature is {} on both sides.",
            p.name,
            both
        ),
    };
    Ok(read
        .into_iter()
        .map(|p| p.filter(|_| gas).map(line))
        .collect())
}
