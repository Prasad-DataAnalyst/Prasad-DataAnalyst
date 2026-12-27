//! The conventions a step works by against those its dataset works to (FR-CNV-03), as the
//! TypeScript src/steps/conventions.ts: the reference temperatures of a gas-properties step (SAD
//! decision D-53) and of an LNG step, and the unit of an LNG step's energies (D-54).

use crate::conventions::reference_temperature_text;
use crate::error::{EngineError, Result};
use crate::tx;
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum What {
    Combustion,
    Metering,
    Energy,
}

/// The first convention that a step and its dataset differ in (ConventionClash): which, the step's
/// and the dataset's, as text.
#[derive(Debug, PartialEq)]
pub struct Clash {
    pub what: What,
    pub step: String,
    pub convention: String,
}

/// The first convention that the step has otherwise than the conventions set it (conventionClash);
/// None when there is none.
pub fn clash(step: &Value, conventions: &Value) -> Option<Clash> {
    let lng = step["kind"] == "lng_energy";
    if !lng && step["kind"] != "gas_properties" {
        return None;
    }
    // A volume of gas is metered only where the energy of the displaced gas is calculated.
    let metering = if lng {
        &step["vapour"]["meteringTemperature"]
    } else {
        &step["meteringTemperature"]
    };
    let temperature = |what: What, has: &Value, convention: &Value| {
        let (has, convention) = (has.as_f64()?, convention.as_f64()?);
        (has != convention).then(|| Clash {
            what,
            step: reference_temperature_text(has),
            convention: reference_temperature_text(convention),
        })
    };
    let energy = || {
        let unit = step["energyUnit"].as_str().filter(|_| lng)?;
        let convention = conventions["energyUnit"].as_str()?;
        // Cargoes are traded in MWh where the convention says kWh: the same unit, a thousand to one.
        let same = convention == if unit == "MWh" { "kWh" } else { unit };
        (!same).then(|| Clash {
            what: What::Energy,
            step: unit.into(),
            convention: convention.into(),
        })
    };
    temperature(
        What::Combustion,
        &step["combustionTemperature"],
        &conventions["combustionTemperature"],
    )
    .or_else(|| {
        temperature(
            What::Metering,
            metering,
            &conventions["meteringTemperature"],
        )
    })
    .or_else(energy)
}

/// Refuses a step that works by other conventions than its dataset (requireConventions).
pub fn require(step: &Value, conventions: &Value) -> Result<()> {
    let Some(clash) = clash(step, conventions) else {
        return Ok(());
    };
    let (has, convention) = (clash.step, clash.convention);
    Err(EngineError::invalid(
        match clash.what {
            What::Combustion => tx!(
                "The dataset works to a combustion reference temperature of {}, and this step has {}.",
                convention,
                has
            ),
            What::Metering => tx!(
                "The dataset works to a metering reference temperature of {}, and this step has {}.",
                convention,
                has
            ),
            What::Energy => tx!(
                "The dataset works to energies in {}, and this step gives them in {}.",
                convention,
                has
            ),
        },
        tx!(
            "Choose {}, or change the conventions the dataset works to first.",
            convention
        ),
    ))
}

/// Refuses a change after which a recorded step of dataset `dataset` would work by other
/// conventions than those it would then work to (requireStepConventions).
pub fn require_kept(dataset: &str, step: &Value, conventions: &Value) -> Result<()> {
    let Some(clash) = clash(step, conventions) else {
        return Ok(());
    };
    let id = step["id"].as_str().unwrap_or_default();
    let (has, would) = (clash.step, clash.convention);
    let gas = step["kind"] == "gas_properties";
    Err(EngineError::invalid(
        match (clash.what, gas) {
            (What::Combustion, true) => tx!(
                "Step {} of dataset {} calculates gas properties with combustion at {}, and the dataset would then work to {}.",
                id,
                dataset,
                has,
                would
            ),
            (What::Combustion, false) => tx!(
                "Step {} of dataset {} calculates LNG energy with combustion at {}, and the dataset would then work to {}.",
                id,
                dataset,
                has,
                would
            ),
            (What::Metering, true) => tx!(
                "Step {} of dataset {} calculates gas properties with metering at {}, and the dataset would then work to {}.",
                id,
                dataset,
                has,
                would
            ),
            (What::Metering, false) => tx!(
                "Step {} of dataset {} calculates LNG energy with metering at {}, and the dataset would then work to {}.",
                id,
                dataset,
                has,
                would
            ),
            (What::Energy, _) => tx!(
                "Step {} of dataset {} calculates LNG energy in {}, and the dataset would then work to {}.",
                id,
                dataset,
                has,
                would
            ),
        },
        if gas {
            tx!(
                "Remove step {} first, then calculate the properties again at the new reference temperatures.",
                id
            )
        } else {
            tx!(
                "Remove step {} first, then calculate the energy again by the new conventions.",
                id
            )
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn conventions(combustion: Value, metering: Value, energy: Value) -> Value {
        json!({
            "combustionTemperature": combustion, "meteringTemperature": metering, "energyUnit": energy
        })
    }

    #[test]
    fn a_step_differs_first_in_combustion_then_metering_then_the_unit_of_its_energies() {
        let gas = json!({
            "kind": "gas_properties", "combustionTemperature": 15, "meteringTemperature": 0
        });
        let lng = json!({
            "kind": "lng_energy", "combustionTemperature": 15, "energyUnit": "MWh",
            "vapour": { "temperature": "c1", "pressure": "c2", "gas": "methane", "meteringTemperature": 0 }
        });
        let what = |step: &Value, c: &Value| clash(step, c).map(|c| c.what);
        let null = || Value::Null;
        let all = conventions(json!(25), json!(15), json!("GJ"));
        for step in [&gas, &lng] {
            assert_eq!(what(step, &all), Some(What::Combustion));
            assert_eq!(what(step, &conventions(null(), null(), null())), None);
            let metering = conventions(json!(15), json!(15.55), json!("GJ"));
            assert_eq!(
                clash(step, &metering),
                Some(Clash {
                    what: What::Metering,
                    step: "0 °C".into(),
                    convention: "15.55 °C (60 °F)".into(),
                })
            );
        }
        let energy = conventions(null(), json!(0), json!("GJ"));
        assert_eq!(what(&gas, &energy), None);
        assert_eq!(what(&lng, &energy), Some(What::Energy));
        assert_eq!(what(&lng, &conventions(null(), null(), json!("kWh"))), None);
        // A gas whose energy a column states is not metered by the step.
        let mut stated = lng.clone();
        stated["vapour"] = json!({ "energy": "c1" });
        assert_eq!(what(&stated, &conventions(null(), json!(15), null())), None);
        assert_eq!(what(&json!({ "kind": "calculate" }), &all), None);
    }
}
