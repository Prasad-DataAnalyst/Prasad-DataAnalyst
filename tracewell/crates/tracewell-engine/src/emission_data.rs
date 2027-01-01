//! What ships' fuels give off and global warming potentials (SAD decision D-57), as the TypeScript
//! src/emissions: the register of factors, read from the same file, and the gases of a mass of
//! fuel by the formulas of Regulation (EU) 2015/757, Annex I, and of the IMO's 2024 LCA
//! guidelines, which agree: the factors count for the fuel that burns, and the share that leaves
//! unburned is methane. The operations run in the order fuels.ts writes them, so both engines give
//! the same bits.

use crate::canonical::sha256_hex;
use serde_json::{Value, json};
use std::sync::OnceLock;

/// The emission factors, byte for byte; never edited once released (a change is a new version).
pub const DATA_JSON: &str = include_str!("../../../src/emissions/factors-2027.1.json");

/// Tonnes of each gas from a tonne of fuel that burned, and the share that did not, % by mass
/// (FuelFactors).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Factors {
    pub co2: f64,
    pub ch4: f64,
    pub n2o: f64,
    pub slip: f64,
}

/// What a tonne of methane and one of nitrous oxide warm in tonnes of CO₂ (Potentials).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Potentials {
    pub ch4: f64,
    pub n2o: f64,
}

/// Masses of the three gases, in the unit of the mass of fuel (GasMasses).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Gases {
    pub co2: f64,
    pub ch4: f64,
    pub n2o: f64,
}

/// A fuel that a step may name (MarineFuelInfo).
pub struct Fuel {
    pub id: String,
    pub name: String,
    /// Whether a share of it leaves unburned, as of LNG.
    pub slips: bool,
}

/// One regulation's factors (EmissionTableInfo).
pub struct Table {
    pub id: String,
    pub name: String,
    /// Where its factors are published.
    pub source: String,
    /// In the order of the fuels.
    factors: Vec<Factors>,
}

/// Warming potentials as one report states them (WarmingPotentialInfo).
pub struct PotentialSet {
    pub id: String,
    pub name: String,
    pub source: String,
    pub potentials: Potentials,
}

/// The register of factors (EmissionFactorData).
pub struct FactorData {
    file: Value,
    pub version: String,
    pub sha256: String,
    pub fuels: Vec<Fuel>,
    pub tables: Vec<Table>,
    pub potentials: Vec<PotentialSet>,
}

/// The data, read once.
pub fn data() -> &'static FactorData {
    static DATA: OnceLock<FactorData> = OnceLock::new();
    DATA.get_or_init(|| {
        let file: Value =
            serde_json::from_str(DATA_JSON).expect("the emission factors are valid JSON");
        assert_eq!(file["format"], "tracewell-emission-factors");
        let number = |v: &Value| v.as_f64().expect("a number of the emission factors");
        let text = |v: &Value| -> String {
            v.as_str()
                .expect("a text of the emission factors")
                .to_string()
        };
        let list = |key: &str| file[key].as_array().into_iter().flatten();
        let fuels: Vec<Fuel> = list("fuels")
            .map(|f| Fuel {
                id: text(&f["id"]),
                name: text(&f["name"]),
                slips: f["slips"] == true,
            })
            .collect();
        let factors_of = |t: &Value, fuel: &Fuel| {
            let f = &t["factors"][fuel.id.as_str()];
            Factors {
                co2: number(&f["co2"]),
                ch4: number(&f["ch4"]),
                n2o: number(&f["n2o"]),
                slip: number(&f["slip"]),
            }
        };
        FactorData {
            version: text(&file["version"]),
            sha256: sha256_hex(DATA_JSON.as_bytes()),
            tables: list("tables")
                .map(|t| Table {
                    id: text(&t["id"]),
                    name: text(&t["name"]),
                    source: text(&t["source"]),
                    factors: fuels.iter().map(|f| factors_of(t, f)).collect(),
                })
                .collect(),
            potentials: list("potentials")
                .map(|p| PotentialSet {
                    id: text(&p["id"]),
                    name: text(&p["name"]),
                    source: text(&p["source"]),
                    potentials: Potentials {
                        ch4: number(&p["ch4"]),
                        n2o: number(&p["n2o"]),
                    },
                })
                .collect(),
            fuels,
            file,
        }
    })
}

pub fn fuel(id: &str) -> Option<&'static Fuel> {
    data().fuels.iter().find(|f| f.id == id)
}

pub fn table(id: &str) -> Option<&'static Table> {
    data().tables.iter().find(|t| t.id == id)
}

pub fn potential_set(id: &str) -> Option<&'static PotentialSet> {
    data().potentials.iter().find(|p| p.id == id)
}

impl Table {
    /// The factors of a fuel.
    pub fn of(&self, fuel: &str) -> Option<Factors> {
        let at = data().fuels.iter().position(|f| f.id == fuel)?;
        self.factors.get(at).copied()
    }
}

/// The release of the data and the SHA-256 of its file, as a step's entry records them
/// (EMISSION_FACTORS_RELEASE).
pub fn data_release() -> Value {
    json!({ "version": data().version, "sha256": data().sha256 })
}

/// The fuels, tables of factors and warming potentials that a step may name, and their sources
/// (listEmissionFactors).
pub fn list() -> Value {
    let data = data();
    json!({
        "version": data.version,
        "sha256": data.sha256,
        "basis": data.file["basis"],
        "sources": data.file["sources"],
        "fuels": data.file["fuels"],
        "tables": data.file["tables"],
        "potentials": data.file["potentials"],
    })
}

/// What a mass of fuel gives off (gasesOfFuel).
pub fn gases_of_fuel(mass: f64, f: &Factors) -> Gases {
    let unburned = (mass * f.slip) / 100.0;
    let burned = mass - unburned;
    Gases {
        co2: burned * f.co2,
        ch4: burned * f.ch4 + unburned,
        n2o: burned * f.n2o,
    }
}

/// The mass of CO₂ that warms as much as the three gases do (co2Equivalent).
pub fn co2_equivalent(gases: &Gases, potentials: &Potentials) -> f64 {
    gases.co2 + gases.ch4 * potentials.ch4 + gases.n2o * potentials.n2o
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The energy of a gram of each fuel, MJ, as Regulation (EU) 2023/1805, Annex II, states it,
    /// and the grams of CO₂ equivalent per MJ that the FuelEU calculation methodologies (working
    /// draft of May 2025, table 3) publish with the warming potentials 25 and 298.
    #[test]
    fn each_fuel_gives_what_the_published_table_states() {
        let published = [
            ("hfo", 0.0405, 78.2442),
            ("lfo", 0.041, 78.19244),
            ("mdo", 0.0427, 76.36745),
            ("lng_otto_medium", 0.0491, 70.70293),
            ("lng_otto_slow", 0.0491, 64.36808),
            ("lng_diesel_slow", 0.0491, 57.58074),
            ("lng_lean_burn", 0.0491, 68.44048),
        ];
        let eu = table("eu-mrv-2023").expect("the EU's table");
        let fueleu = potential_set("ar4-100").expect("the set of FuelEU");
        for (id, energy, grams) in published {
            let gases = gases_of_fuel(1.0, &eu.of(id).expect(id));
            let found = co2_equivalent(&gases, &fueleu.potentials) / energy;
            assert!((found - grams).abs() < 5e-6, "{id}: {found}");
        }
    }

    #[test]
    fn the_register_lists_what_a_step_may_name() {
        let ids: Vec<&str> = data().tables.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["eu-mrv-2023", "imo-lca-2024"]);
        let ids: Vec<&str> = data().potentials.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["ar5-100", "ar6-100", "ar4-100", "ar5-20"]);
        assert_eq!(data().fuels.len(), 8);
        assert!(fuel("lng_boiler").is_some_and(|f| f.slips));
        assert!(fuel("hfo").is_some_and(|f| !f.slips));
        assert!(table("eu-mrv-2016").is_none() && fuel("coal").is_none());
        for t in &data().tables {
            assert!(t.of("coal").is_none() && t.of("mdo").is_some_and(|f| f.co2 == 3.206));
        }
        let list = list();
        let members: Vec<&String> = list.as_object().expect("an object").keys().collect();
        assert_eq!(
            members,
            [
                "version",
                "sha256",
                "basis",
                "sources",
                "fuels",
                "tables",
                "potentials"
            ]
        );
        assert_eq!(list["sha256"], data_release()["sha256"]);
    }
}
