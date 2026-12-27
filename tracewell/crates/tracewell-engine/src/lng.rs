//! The density of LNG and the energy of a cargo (SAD decision D-54), as the TypeScript
//! src/gas/lng.ts: the density data, read from the same file, and the revised Klosek-McKinley
//! method of ISO 6578. The density of LNG of a composition x (mole fractions, scaled to a total of
//! 1) at a temperature T is
//!
//! - V = Σ x·v(T) − (k1 + (k2 − k1) × x(N2) ÷ 0.0425) × x(CH4), the molar volume in L/mol
//! - D = M ÷ V, the density in kg/m³
//!
//! where the molar volumes v and the factors k1 and k2 are interpolated linearly in their tables,
//! the factors in the temperature and then in the molar mass M, which is that of ISO 6976, as is
//! the gross calorific value by mass (gas.rs). The energy of the gas that takes the place of a
//! volume V of LNG, at its temperature Tv and absolute pressure p, is that of the GIIGNL handbook:
//!
//! - E = V × Ts ÷ Tv × p ÷ ps × H
//!
//! with ps = 101.325 kPa, the metering temperature Ts, and the gas's real gross calorific value H
//! by volume there. Each sum runs over the components in the data's order, and every result is
//! computed with + − × ÷ in the order lng.ts writes them, so both engines give the same bits.

use crate::canonical::sha256_hex;
use crate::gas::{self, Row, TOTAL_ROUNDING, metering_kelvin};
use serde_json::{Value, json};
use std::sync::OnceLock;

/// The density data, byte for byte; never edited once released (a change is a new version).
pub const DATA_JSON: &str = include_str!("../../../src/gas/lng-density-2026.1.json");

/// A component the density method takes: its molar volumes, or those of the one that stands for it.
pub struct Component {
    pub id: String,
    /// The component whose molar volumes it takes when it has none of its own.
    stands_for: Option<String>,
    /// At each of the data's temperatures, in L/mol.
    volumes: Vec<f64>,
    /// Its place in the gas component data.
    gas: usize,
}

/// The limits of the method: the temperature in K, shares in mol%, the molar mass in kg/kmol.
pub struct Limits {
    pub temperature_from: f64,
    pub temperature_below: f64,
    pub methane_above: f64,
    pub butanes_below: f64,
    pub pentanes_below: f64,
    pub nitrogen_below: f64,
    pub molar_mass_from: f64,
    pub molar_mass_to: f64,
}

/// The density data with the places the method needs (LngData).
pub struct LngData {
    file: Value,
    pub version: String,
    pub sha256: String,
    /// The standard and its edition, such as ISO 6578:2017.
    pub standard: String,
    pub limits: Limits,
    temperatures: Vec<f64>,
    /// Every component the method takes, in the order it adds them (LNG_COMPONENTS).
    pub components: Vec<Component>,
    correction_temperatures: Vec<f64>,
    correction_molar_masses: Vec<f64>,
    /// 10³ × the correction factors, L/mol: a row for each temperature.
    k1: Vec<Vec<f64>>,
    k2: Vec<Vec<f64>>,
    nitrogen_at_k2: f64,
    /// The share of a component, by its place, in the vapour above the LNG over its share in it.
    vapour_ratios: Vec<(usize, f64)>,
    /// The places of what a limit counts: a component and the ones that take its volume.
    methane: usize,
    nitrogen: usize,
    butanes: Vec<usize>,
    pentanes: Vec<usize>,
    inert: Vec<usize>,
}

/// The data, read once.
pub fn data() -> &'static LngData {
    static DATA: OnceLock<LngData> = OnceLock::new();
    DATA.get_or_init(|| {
        let file: Value =
            serde_json::from_str(DATA_JSON).expect("the LNG density data are valid JSON");
        assert_eq!(file["format"], "tracewell-lng-density");
        let number = |v: &Value| v.as_f64().expect("a number of the LNG density data");
        let list = |v: &Value| {
            v.as_array()
                .expect("a list of the LNG density data")
                .clone()
        };
        let numbers = |v: &Value| -> Vec<f64> { list(v).iter().map(number).collect() };
        let table = |v: &Value| -> Vec<Vec<f64>> { list(v).iter().map(numbers).collect() };
        let text = |v: &Value| -> String {
            let text = v.as_str().expect("a text of the LNG density data");
            text.into()
        };
        let place_in_gas = |id: &str| {
            let found = gas::data().components.iter().position(|c| c.id == id);
            found.expect("a component of the gas component data")
        };
        let mut components: Vec<Component> = list(&file["molarVolumes"])
            .iter()
            .map(|c| {
                let id = text(&c["id"]);
                Component {
                    gas: place_in_gas(&id),
                    id,
                    stands_for: None,
                    volumes: numbers(&c["volumes"]),
                }
            })
            .collect();
        for s in list(&file["standIns"]) {
            let (id, stands_for) = (text(&s["id"]), text(&s["for"]));
            let own = components.iter().find(|c| c.id == stands_for);
            let volumes = own.expect("a component with molar volumes").volumes.clone();
            components.push(Component {
                gas: place_in_gas(&id),
                id,
                stands_for: Some(stands_for),
                volumes,
            });
        }
        let place = |id: &str| {
            let found = components.iter().position(|c| c.id == id);
            found.expect("a component of the LNG density data")
        };
        let places_of = |ids: &[&str]| -> Vec<usize> {
            let counted = |c: &Component| ids.contains(&c.stands_for.as_deref().unwrap_or(&c.id));
            let places = components.iter().enumerate();
            places.filter(|(_, c)| counted(c)).map(|(i, _)| i).collect()
        };
        let limits = &file["limits"];
        LngData {
            version: text(&file["version"]),
            sha256: sha256_hex(DATA_JSON.as_bytes()),
            standard: text(&file["standard"]),
            limits: Limits {
                temperature_from: number(&limits["temperature"]["from"]),
                temperature_below: number(&limits["temperature"]["below"]),
                methane_above: number(&limits["methaneAbove"]),
                butanes_below: number(&limits["butanesBelow"]),
                pentanes_below: number(&limits["pentanesBelow"]),
                nitrogen_below: number(&limits["nitrogenBelow"]),
                molar_mass_from: number(&limits["molarMass"]["from"]),
                molar_mass_to: number(&limits["molarMass"]["to"]),
            },
            temperatures: numbers(&file["temperatures"]),
            correction_temperatures: numbers(&file["correctionTemperatures"]),
            correction_molar_masses: numbers(&file["correctionMolarMasses"]),
            k1: table(&file["k1"]),
            k2: table(&file["k2"]),
            nitrogen_at_k2: number(&file["nitrogenAtK2"]),
            vapour_ratios: list(&file["vapourRatios"])
                .iter()
                .map(|v| (place(&text(&v["id"])), number(&v["ratio"])))
                .collect(),
            methane: place("methane"),
            nitrogen: place("nitrogen"),
            butanes: places_of(&["n-butane", "isobutane"]),
            pentanes: places_of(&["n-pentane", "isopentane"]),
            inert: places_of(&["nitrogen"]),
            components,
            file,
        }
    })
}

/// The release of the density data and the SHA-256 of its file, as a step's entry records them
/// (LNG_DATA_RELEASE).
pub fn data_release() -> Value {
    json!({ "version": data().version, "sha256": data().sha256 })
}

/// The density method and the components it takes, as listGasComponents gives them.
pub fn list() -> Value {
    let data = data();
    let components: Vec<Value> = data
        .components
        .iter()
        .map(|c| json!({ "id": c.id, "as": c.stands_for }))
        .collect();
    json!({
        "version": data.version,
        "sha256": data.sha256,
        "standard": data.standard,
        "method": data.file["method"],
        "basis": data.file["basis"],
        "sources": data.file["sources"],
        "components": components,
        "limits": data.file["limits"],
    })
}

/// The limits of the density method, by the names a summary gives them (LngLimit).
pub const LIMITS: [&str; 6] = [
    "temperature",
    "methane",
    "butanes",
    "pentanes",
    "nitrogen",
    "molar_mass",
];

/// The place of the interval of an ascending list that holds x; the last one for x at its end.
fn interval_of(list: &[f64], x: f64) -> usize {
    let mut i = 0;
    while i + 2 < list.len() && x >= list[i + 1] {
        i += 1;
    }
    i
}

/// The value at x on the line through (x0, y0) and (x1, y1).
fn between(x: f64, x0: f64, x1: f64, y0: f64, y1: f64) -> f64 {
    y0 + ((y1 - y0) * (x - x0)) / (x1 - x0)
}

/// A correction factor, 10³ × L/mol, interpolated in the temperature and then in the molar mass.
fn factor_at(table: &[Vec<f64>], temperature: f64, molar_mass: f64) -> f64 {
    let data = data();
    let (ts, ms) = (&data.correction_temperatures, &data.correction_molar_masses);
    let (i, j) = (interval_of(ts, temperature), interval_of(ms, molar_mass));
    let at = |mass: usize| {
        between(
            temperature,
            ts[i],
            ts[i + 1],
            table[i][mass],
            table[i + 1][mass],
        )
    };
    between(molar_mass, ms[j], ms[j + 1], at(j), at(j + 1))
}

/// What a share, a temperature or a molar mass may itself be out by as doubles hold it, as a share
/// of a limit.
const ROUNDING: f64 = 1e-12;

/// A value, or the limit that it is at but for its rounding: −158.15 °C is 114.99999999999997 K as
/// doubles add it, and counts as 115 K.
fn settled(x: f64, limits: &[f64]) -> f64 {
    let at = |limit: &&f64| (x - **limit).abs() <= ROUNDING * **limit;
    limits.iter().find(at).copied().unwrap_or(x)
}

/// The LNG of one composition: its shares in mol%, in the order of the data's components, what they
/// add up to, and the molar mass in kg/kmol and the gross calorific value in MJ/kg of ISO 6976.
#[derive(Clone, Debug, PartialEq)]
pub struct Lng {
    amounts: Vec<f64>,
    total: f64,
    molar_mass: f64,
    pub gross_mass: f64,
}

impl Lng {
    /// The share of those components together, in mol% of a total scaled to 100.
    fn share(&self, places: &[usize]) -> f64 {
        let mut sum = 0.0;
        for at in places {
            sum += self.amounts[*at];
        }
        (sum / self.total) * 100.0
    }

    /// The first limit of the density method that it breaks at a temperature in K, by its place in
    /// LIMITS, with the value in its unit; None when it breaks none.
    pub fn outside(&self, temperature: f64) -> Option<(usize, f64)> {
        let data = data();
        let l = &data.limits;
        let above = |x: f64, limit: f64| (settled(x, &[limit]), settled(x, &[limit]) > limit);
        let below = |x: f64, limit: f64| (settled(x, &[limit]), settled(x, &[limit]) < limit);
        let kelvin = settled(temperature, &[l.temperature_from, l.temperature_below]);
        let mass = settled(self.molar_mass, &[l.molar_mass_from, l.molar_mass_to]);
        let checks = [
            (
                kelvin,
                kelvin >= l.temperature_from && kelvin < l.temperature_below,
            ),
            above(self.share(&[data.methane]), l.methane_above),
            below(self.share(&data.butanes), l.butanes_below),
            below(self.share(&data.pentanes), l.pentanes_below),
            below(self.share(&data.inert), l.nitrogen_below),
            (mass, mass >= l.molar_mass_from && mass <= l.molar_mass_to),
        ];
        checks
            .iter()
            .position(|(_, holds)| !holds)
            .map(|at| (at, checks[at].0))
    }

    /// The density in kg/m³ at a temperature in K.
    pub fn density(&self, temperature: f64) -> f64 {
        let data = data();
        let ts = &data.temperatures;
        let i = interval_of(ts, temperature);
        let mut sum = 0.0;
        for (amount, c) in self.amounts.iter().zip(&data.components) {
            let volume = between(
                temperature,
                ts[i],
                ts[i + 1],
                c.volumes[i],
                c.volumes[i + 1],
            );
            sum += amount * volume;
        }
        let k1 = factor_at(&data.k1, temperature, self.molar_mass);
        let k2 = factor_at(&data.k2, temperature, self.molar_mass);
        let nitrogen = self.amounts[data.nitrogen] / self.total;
        let methane = self.amounts[data.methane] / self.total;
        let k = (k1 + ((k2 - k1) * nitrogen) / data.nitrogen_at_k2) / 1000.0;
        self.molar_mass / (sum / self.total - k * methane)
    }

    /// The shares of the gas in equilibrium with it, not scaled to a total, in the order of the
    /// data's ratios.
    fn equilibrium(&self) -> Vec<Option<f64>> {
        let ratios = data().vapour_ratios.iter();
        ratios.map(|(at, r)| Some(self.amounts[*at] * r)).collect()
    }
}

/// What one row's composition gives (LngRow): nothing, a total only in mol%, or the LNG.
#[derive(Debug, PartialEq)]
pub enum LngRow {
    Empty,
    Negative,
    Outside(f64),
    /// The LNG, and the columns with no value, each read as none of its component.
    Calculated(Lng, usize),
}

/// Reads compositions of LNG given column by column, at one combustion temperature.
pub struct Calculator {
    gas: gas::Calculator,
    /// The place in the data of each column's component.
    at: Vec<usize>,
}

impl Calculator {
    /// `at` holds the place in the data of each column's component; None for a temperature or a
    /// component that the data do not have.
    pub fn new(at: Vec<usize>, combustion: f64, tolerance: f64) -> Option<Self> {
        let places: Vec<usize> = at
            .iter()
            .map(|&i| Some(data().components.get(i)?.gas))
            .collect::<Option<_>>()?;
        // The metering temperature changes neither the molar mass nor the calorific value by mass.
        let gas = gas::Calculator::new(places, combustion, 15.0, tolerance + TOTAL_ROUNDING)?;
        Some(Calculator { gas, at })
    }

    /// The LNG of one composition: the share of each column in mol%, or None for none.
    pub fn row(&mut self, shares: &[Option<f64>]) -> LngRow {
        let (total, blanks, values) = match self.gas.row(shares) {
            Row::Empty => return LngRow::Empty,
            Row::Negative(_) => return LngRow::Negative,
            Row::Outside(total) => return LngRow::Outside(total),
            Row::Calculated {
                total,
                blanks,
                values,
            } => (total, blanks, values),
        };
        let mut amounts = vec![0.0; data().components.len()];
        for (share, at) in shares.iter().zip(&self.at) {
            if let Some(share) = share {
                amounts[*at] += share;
            }
        }
        let lng = Lng {
            amounts,
            total,
            molar_mass: values[gas::MOLAR_MASS].unwrap_or(f64::NAN),
            gross_mass: values[gas::GROSS_MASS].unwrap_or(f64::NAN),
        };
        LngRow::Calculated(lng, blanks)
    }
}

/// Calculates the energy of the gas that takes the place of LNG, taken as methane or in equilibrium
/// with it, at one pair of reference temperatures.
pub struct VapourCalculator {
    methane: bool,
    gas: gas::Calculator,
    /// The metering temperature in K.
    kelvin: f64,
}

impl VapourCalculator {
    pub fn new(methane: bool, combustion: f64, metering: f64) -> Option<Self> {
        let data = data();
        let places = if methane {
            vec![data.components[data.methane].gas]
        } else {
            let ratios = data.vapour_ratios.iter();
            ratios.map(|(at, _)| data.components[*at].gas).collect()
        };
        Some(VapourCalculator {
            methane,
            // The shares are scaled to 100 %, whatever they add up to.
            gas: gas::Calculator::new(places, combustion, metering, f64::INFINITY)?,
            kelvin: metering_kelvin(metering),
        })
    }

    /// The gas's real gross calorific value, in MJ per m³ at the metering conditions, above LNG,
    /// which only a gas in equilibrium with it depends on.
    pub fn calorific_value(&mut self, lng: Option<&Lng>) -> f64 {
        let shares = if self.methane {
            vec![Some(100.0)]
        } else {
            lng.map_or(vec![None; 3], Lng::equilibrium)
        };
        let Row::Calculated { values, .. } = self.gas.row(&shares) else {
            return f64::NAN;
        };
        let molar = values[gas::GROSS_MOLAR].unwrap_or(0.0);
        let z = values[gas::COMPRESSION_FACTOR].unwrap_or(0.0);
        let data = gas::data();
        molar / ((z * data.gas_constant * self.kelvin) / data.pressure)
    }

    /// The energy in MJ of the gas in a volume in m³, at its temperature in K and absolute pressure
    /// in kPa.
    pub fn energy(
        &self,
        volume: f64,
        temperature: f64,
        pressure: f64,
        calorific_value: f64,
    ) -> f64 {
        volume * (self.kelvin / temperature) * (pressure / gas::data().pressure) * calorific_value
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn place(id: &str) -> usize {
        let found = data().components.iter().position(|c| c.id == id);
        found.unwrap_or_else(|| panic!("no component {id}"))
    }

    /// The LNG of a composition in mole fractions, its combustion at 15 °C.
    fn lng(composition: &[(&str, f64)]) -> Lng {
        let at = composition.iter().map(|(id, _)| place(id)).collect();
        let shares: Vec<Option<f64>> = composition.iter().map(|(_, x)| Some(x * 100.0)).collect();
        let mut c = Calculator::new(at, 15.0, 1.0).expect("a combustion temperature");
        match c.row(&shares) {
            LngRow::Calculated(lng, _) => lng,
            other => panic!("the composition adds up to 100 %: {other:?}"),
        }
    }

    /// The LNG of appendices 10 and 11 of the GIIGNL handbook, 6th edition.
    const HANDBOOK: [(&str, f64); 7] = [
        ("methane", 0.89235),
        ("ethane", 0.08267),
        ("propane", 0.01313),
        ("isobutane", 0.00167),
        ("n-butane", 0.00277),
        ("isopentane", 0.00011),
        ("nitrogen", 0.0073),
    ];

    #[test]
    fn the_worked_examples_of_the_handbook_and_the_report_come_out() {
        // The handbook prints 457.129 kg/m³ at 112.38 K, from the molar masses of ISO 6976:1995
        // and volumes rounded on the way; worked out apart from the engines with those of 2016 and
        // without rounding, it is 457.123750.
        let example = lng(&HANDBOOK);
        assert_eq!(example.outside(112.38), None);
        assert_eq!(format!("{:.6}", example.density(112.38)), "457.123750");
        assert_eq!(format!("{:.6}", example.gross_mass), "54.171526");
        // The gas in equilibrium with it, at 15 and 15 °C, and its energy at −130 °C and 110 kPa.
        let mut gas = VapourCalculator::new(false, 15.0, 15.0).expect("a pair of temperatures");
        let calorific = gas.calorific_value(Some(&example));
        assert_eq!(format!("{calorific:.6}"), "31.798150");
        let energy = gas.energy(1.0, 273.15 - 130.0, 110.0, calorific);
        assert_eq!(format!("{energy:.6}"), "69.487262");
        // NBS Technical Note 1030 has 24.842 mol/L for this LNG at 105 K, outside the limits.
        let report = lng(&[
            ("methane", 0.813),
            ("ethane", 0.0475),
            ("propane", 0.0487),
            ("n-butane", 0.0242),
            ("isobutane", 0.0241),
            ("nitrogen", 0.0425),
        ]);
        let molar = report.density(105.0) / report.molar_mass;
        assert_eq!(format!("{molar:.3}"), "24.841");
        let (limit, value) = report.outside(105.0).expect("too much butane");
        assert_eq!(
            (LIMITS[limit], format!("{value:.2}")),
            ("butanes", "4.83".into())
        );
    }

    #[test]
    fn a_value_at_a_limit_is_at_it_whatever_the_rounding_of_doubles() {
        let example = lng(&HANDBOOK);
        // −158.15 °C and −183.15 °C as doubles add 273.15 to them.
        assert_eq!(example.outside(-158.15 + 273.15), Some((0, 115.0)));
        assert_eq!(example.outside(-183.15 + 273.15), None);
        assert_eq!(example.outside(89.9), Some((0, 89.9)));
        // Exactly 4 mol% of nitrogen is not less than 4.
        let weathered = lng(&[
            ("methane", 0.884),
            ("ethane", 0.06),
            ("propane", 0.012),
            ("isobutane", 0.002),
            ("n-butane", 0.002),
            ("nitrogen", 0.04),
        ]);
        assert_eq!(weathered.outside(112.0), Some((4, 4.0)));
        // Neopentane and hexane count with the pentanes, carbon dioxide with nitrogen.
        let counted = |id: &str| {
            let of = lng(&[("methane", 0.9), (id, 0.1)]).outside(112.0);
            of.map(|(limit, _)| LIMITS[limit])
        };
        assert_eq!(counted("neopentane"), Some("pentanes"));
        assert_eq!(counted("n-hexane"), Some("pentanes"));
        assert_eq!(counted("carbon-dioxide"), Some("nitrogen"));
        assert_eq!(counted("ethane"), None);
    }

    #[test]
    fn rows_without_a_whole_composition_have_no_lng() {
        let mut c = Calculator::new(vec![0, 1, 0], 15.0, 0.0).expect("a combustion temperature");
        assert_eq!(c.row(&[None, None, None]), LngRow::Empty);
        assert_eq!(c.row(&[Some(101.0), Some(-1.0), None]), LngRow::Negative);
        assert_eq!(c.row(&[Some(90.0), Some(9.0), None]), LngRow::Outside(99.0));
        // Two columns of one component are added.
        let LngRow::Calculated(both, blanks) = c.row(&[Some(80.0), Some(9.0), Some(11.0)]) else {
            panic!("100 mol%");
        };
        assert_eq!((both.amounts[0], both.amounts[1], blanks), (91.0, 9.0, 0));
        assert!(Calculator::new(vec![99], 15.0, 1.0).is_none());
        assert!(Calculator::new(vec![0], 60.0, 1.0).is_none());
        assert!(VapourCalculator::new(true, 15.0, 25.0).is_none());
    }

    #[test]
    fn the_data_reach_as_far_as_the_limits_and_every_table_is_full() {
        let data = data();
        let places = data.temperatures.len();
        assert_eq!(data.components.len(), 13);
        for c in &data.components {
            assert_eq!(c.volumes.len(), places, "{}", c.id);
            assert!(c.volumes.windows(2).all(|v| v[0] < v[1]), "{}", c.id);
        }
        let l = &data.limits;
        for list in [&data.temperatures, &data.correction_temperatures] {
            assert!(list[0] <= l.temperature_from && list[list.len() - 1] >= l.temperature_below);
        }
        for table in [&data.k1, &data.k2] {
            assert_eq!(table.len(), data.correction_temperatures.len());
            for row in table {
                assert_eq!(row.len(), data.correction_molar_masses.len());
            }
        }
        let listed = list();
        assert_eq!(listed["sha256"], sha256_hex(DATA_JSON.as_bytes()));
        assert_eq!(
            listed["components"][0],
            json!({ "id": "methane", "as": null })
        );
        assert!(listed.get("molarVolumes").is_none());
    }
}
