//! The properties of a gas from its composition by ISO 6976:2016 (SAD decision D-53), as the
//! TypeScript src/gas: the component data, read from the same file, and the method. With the
//! shares x of the components by mole, scaled to a total of 1:
//!
//! - M = Σ x·M, the molar mass
//! - Z = 1 − (Σ x·s)², the compression factor at 101.325 kPa, s at the metering temperature
//! - Hg = Σ x·H, the gross calorific value by mole, H at the combustion temperature
//! - Hn = Hg − (Σ x·b) ÷ 2 × L, net: b hydrogen atoms, L the enthalpy of vaporisation of water
//! - V = Z·R·T ÷ p, the real molar volume at the metering temperature
//!
//! by mass H ÷ M, by volume H ÷ V, density M ÷ V, relative density G = M ÷ M(air) × Z(air) ÷ Z and
//! Wobbe index H ÷ V ÷ √G. Each sum runs over the components in the data's order, and every result
//! is computed with + − × ÷ and √ in the order properties.ts writes them, so both engines give the
//! same bits. The views and the counts of rows call the method from SQL, as tw_gas.

use crate::canonical::sha256_hex;
use duckdb::Connection;
use duckdb::arrow::array::{
    Array, AsArray, FixedSizeListBuilder, Float64Array, Float64Builder, RecordBatch, new_null_array,
};
use duckdb::arrow::datatypes::{DataType, Float64Type};
use duckdb::vscalar::{ArrowFunctionSignature, VArrowScalar};
use serde_json::{Value, json};
use std::error::Error;
use std::sync::{Arc, OnceLock};

/// The component data, byte for byte; never edited once released (a change is a new version).
pub const DATA_JSON: &str = include_str!("../../../src/gas/components-2026.1.json");

/// One component's data; the lists follow the file's metering and combustion temperatures.
pub struct Component {
    pub id: String,
    molar_mass: f64,
    hydrogen_atoms: f64,
    summation_factors: Vec<f64>,
    gross_calorific_values: Vec<f64>,
}

/// The component data with the constants the method needs (GasData).
pub struct GasData {
    file: Value,
    pub version: String,
    pub sha256: String,
    /// The standard and its edition, such as ISO 6976:2016.
    pub standard: String,
    /// J/(mol·K).
    pub gas_constant: f64,
    /// The reference pressure of combustion and metering, kPa.
    pub pressure: f64,
    combustion_temperatures: Vec<f64>,
    metering_temperatures: Vec<f64>,
    water_vaporisation: Vec<f64>,
    air_molar_mass: f64,
    air_compression_factors: Vec<f64>,
    /// In the order the method adds them.
    pub components: Vec<Component>,
}

/// The data, read once.
pub fn data() -> &'static GasData {
    static DATA: OnceLock<GasData> = OnceLock::new();
    DATA.get_or_init(|| {
        let file: Value =
            serde_json::from_str(DATA_JSON).expect("the gas component data are valid JSON");
        assert_eq!(file["format"], "tracewell-gas-components");
        let number = |v: &Value| v.as_f64().expect("a number of the gas component data");
        let numbers = |v: &Value| -> Vec<f64> {
            v.as_array()
                .expect("a list of the gas component data")
                .iter()
                .map(number)
                .collect()
        };
        let text = |v: &Value| v.as_str().expect("a text of the gas component data").into();
        GasData {
            version: text(&file["version"]),
            sha256: sha256_hex(DATA_JSON.as_bytes()),
            standard: text(&file["standard"]),
            gas_constant: number(&file["gasConstant"]),
            pressure: number(&file["pressure"]),
            combustion_temperatures: numbers(&file["combustionTemperatures"]),
            metering_temperatures: numbers(&file["meteringTemperatures"]),
            water_vaporisation: numbers(&file["waterVaporisation"]),
            air_molar_mass: number(&file["air"]["molarMass"]),
            air_compression_factors: numbers(&file["air"]["compressionFactors"]),
            components: file["components"]
                .as_array()
                .expect("the components of the gas component data")
                .iter()
                .map(|c| Component {
                    id: text(&c["id"]),
                    molar_mass: number(&c["molarMass"]),
                    hydrogen_atoms: number(&c["hydrogenAtoms"]),
                    summation_factors: numbers(&c["summationFactors"]),
                    gross_calorific_values: numbers(&c["grossCalorificValues"]),
                })
                .collect(),
            file,
        }
    })
}

/// The release of the component data and the SHA-256 of its file, as a step's entry records them
/// (GAS_DATA_RELEASE).
pub fn data_release() -> Value {
    json!({ "version": data().version, "sha256": data().sha256 })
}

/// The components a step may name (listGasComponents): each with its formula and the other names a
/// header may use, with the release of the data and the SHA-256 of its file, and those of the
/// density method of LNG.
pub fn list_components() -> Value {
    let data = data();
    let components: Vec<Value> = data.file["components"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| {
            json!({ "id": c["id"], "name": c["name"], "formula": c["formula"], "aliases": c["aliases"] })
        })
        .collect();
    json!({
        "version": data.version,
        "sha256": data.sha256,
        "standard": data.standard,
        "basis": data.file["basis"],
        "sources": data.file["sources"],
        "components": components,
        "lng": crate::lng::list(),
    })
}

/// What a gas step may calculate, in the order a form lists them (GAS_PROPERTIES).
pub const PROPERTIES: [&str; 13] = [
    "gross_volume",
    "net_volume",
    "gross_mass",
    "net_mass",
    "gross_molar",
    "net_molar",
    "gross_wobbe",
    "net_wobbe",
    "density",
    "relative_density",
    "molar_mass",
    "compression_factor",
    "total",
];

/// Where the properties that an LNG step reads are in PROPERTIES.
pub const GROSS_MASS: usize = 2;
pub const GROSS_MOLAR: usize = 4;
pub const MOLAR_MASS: usize = 10;
pub const COMPRESSION_FACTOR: usize = 11;

/// The compression factor above which the method gives the properties by volume.
const LEAST_COMPRESSION_FACTOR: f64 = 0.9;

/// A cubic foot in m³, an international table Btu in MJ and a pound in kg, all exact.
const FT3: f64 = 0.028316846592;
const BTU: f64 = 0.00105505585262;
const LB: f64 = 0.45359237;

/// What the total of a row's shares may be out by as doubles add it, in mol%: 92.51, 2.55, 1.28,
/// 0.12 and 3.54 add up to 100.00000000000001, and count as 100. It comes on top of a tolerance.
pub const TOTAL_ROUNDING: f64 = 1e-10;

/// A metering temperature in K; 15.55 °C stands for 60 °F, 15 5/9 °C (meteringKelvin).
pub fn metering_kelvin(temperature: f64) -> f64 {
    273.15
        + if temperature == 15.55 {
            140.0 / 9.0
        } else {
            temperature
        }
}

/// What one row's composition gives (GasRow): nothing, a total only in mol%, or every property.
#[derive(Debug, PartialEq)]
pub enum Row {
    Empty,
    Negative(f64),
    Outside(f64),
    Calculated {
        total: f64,
        /// The columns with no value, each read as none of its component.
        blanks: usize,
        /// The properties before the total, in the order of PROPERTIES; None for those by volume
        /// when the compression factor is too low for the method.
        values: [Option<f64>; 12],
    },
}

/// Calculates the properties of compositions given column by column, at one pair of temperatures.
pub struct Calculator {
    /// The position in the data of each column's component, and the positions that occur, ascending.
    at: Vec<usize>,
    used: Vec<usize>,
    amounts: Vec<f64>,
    burned: usize,
    metered: usize,
    /// The metering temperature in K.
    kelvin: f64,
    imperial: bool,
    tolerance: f64,
}

impl Calculator {
    /// `at` holds the position in the data of each column's component; both temperatures are ones
    /// the data has. `tolerance` is the most that a total may differ from 100, as doubles add it.
    pub fn new(at: Vec<usize>, combustion: f64, metering: f64, tolerance: f64) -> Option<Self> {
        let data = data();
        let mut used = at.clone();
        used.sort_unstable();
        used.dedup();
        if used.last().is_some_and(|&a| a >= data.components.len()) {
            return None;
        }
        let place = |list: &[f64], t: f64| list.iter().position(|x| *x == t);
        Some(Calculator {
            at,
            used,
            amounts: vec![0.0; data.components.len()],
            burned: place(&data.combustion_temperatures, combustion)?,
            metered: place(&data.metering_temperatures, metering)?,
            kelvin: metering_kelvin(metering),
            imperial: metering == 15.55,
            tolerance,
        })
    }

    /// The properties of one composition: the share of each column in mol%, or None for none.
    pub fn row(&mut self, shares: &[Option<f64>]) -> Row {
        let data = data();
        self.amounts.fill(0.0);
        let mut blanks = 0;
        let mut negative = false;
        for (share, at) in shares.iter().zip(&self.at) {
            let Some(share) = share else {
                blanks += 1;
                continue;
            };
            if *share < 0.0 {
                negative = true;
            }
            self.amounts[*at] += share;
        }
        if blanks == shares.len() {
            return Row::Empty;
        }
        let (mut total, mut mass, mut summation) = (0.0, 0.0, 0.0);
        let (mut calorific, mut hydrogen) = (0.0, 0.0);
        for &at in &self.used {
            let x = self.amounts[at];
            let c = &data.components[at];
            total += x;
            mass += x * c.molar_mass;
            summation += x * c.summation_factors[self.metered];
            calorific += x * c.gross_calorific_values[self.burned];
            hydrogen += x * c.hydrogen_atoms;
        }
        if negative {
            return Row::Negative(total);
        }
        if (total - 100.0).abs() > self.tolerance || total.is_nan() {
            return Row::Outside(total);
        }
        let molar_mass = mass / total;
        let factor = summation / total;
        let z = 1.0 - factor * factor;
        let gross = calorific / total;
        let net = gross - (hydrogen / total / 2.0) * data.water_vaporisation[self.burned];
        let mut values = [None; 12];
        values[GROSS_MASS] = Some(gross / molar_mass);
        values[3] = Some(net / molar_mass);
        values[GROSS_MOLAR] = Some(gross);
        values[5] = Some(net);
        values[MOLAR_MASS] = Some(molar_mass);
        if z > LEAST_COMPRESSION_FACTOR {
            let volume = (z * data.gas_constant * self.kelvin) / data.pressure;
            let air_factor = data.air_compression_factors[self.metered];
            let relative = ((molar_mass / data.air_molar_mass) * air_factor) / z;
            let root = relative.sqrt();
            let by_volume = |h: f64| {
                if self.imperial {
                    ((h / volume) * FT3) / BTU
                } else {
                    h / volume
                }
            };
            let (gross_volume, net_volume) = (by_volume(gross), by_volume(net));
            let density = molar_mass / volume;
            values[0] = Some(gross_volume);
            values[1] = Some(net_volume);
            values[6] = Some(gross_volume / root);
            values[7] = Some(net_volume / root);
            values[8] = Some(if self.imperial {
                (density * FT3) / LB
            } else {
                density
            });
            values[9] = Some(relative);
            values[COMPRESSION_FACTOR] = Some(z);
        }
        Row::Calculated {
            total,
            blanks,
            values,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// tw_gas(combustion, metering, tolerance, [component, unit, value]…), all of them doubles

/// Where tw_gas's answer for a row holds what is not a property, after the properties in the order
/// of PROPERTIES: the kind of row (0 empty, 1 negative, 2 outside the tolerance, 3 calculated) and
/// its empty cells.
pub const KIND: usize = PROPERTIES.len();
pub const BLANKS: usize = PROPERTIES.len() + 1;
const ANSWERS: usize = PROPERTIES.len() + 2;

/// What the numbers of a column of shares are, by their place in this list (GAS_SHARE_UNITS).
pub const SHARE_UNITS: [&str; 3] = ["%", "fraction", "ppm"];

/// A share in the unit of its column, in mol% (toPercent).
pub fn to_percent(value: f64, unit: usize) -> f64 {
    match unit {
        0 => value,
        1 => value * 100.0,
        _ => value / 10_000.0,
    }
}

/// The value of a cell; None for an empty one, which SQL gives as NaN because a function with a
/// NULL among its arguments is not called.
pub fn cell(value: f64) -> Option<f64> {
    (!value.is_nan()).then_some(value)
}

/// The answer for a row; the total is given for every row that has a composition, unless it is
/// past the largest number.
fn answer(row: &Row) -> [Option<f64>; ANSWERS] {
    let mut out = [None; ANSWERS];
    let (kind, total) = match row {
        Row::Empty => (0.0, None),
        Row::Negative(total) => (1.0, Some(*total)),
        Row::Outside(total) => (2.0, Some(*total)),
        Row::Calculated {
            total,
            blanks,
            values,
        } => {
            out[..values.len()].copy_from_slice(values);
            out[BLANKS] = Some(*blanks as f64);
            (3.0, Some(*total))
        }
    };
    out[PROPERTIES.len() - 1] = total.filter(|t| t.is_finite());
    out[KIND] = Some(kind);
    out
}

/// The type of an answer that is a list of so many numbers.
pub fn list_of(numbers: usize) -> DataType {
    DataType::new_fixed_size_list(DataType::Float64, numbers as i32, true)
}

/// The arguments of a call, when all of them are numbers.
pub fn numbers(batch: &RecordBatch) -> Option<Vec<&Float64Array>> {
    let columns = batch.columns().iter();
    columns
        .map(|c| c.as_primitive_opt::<Float64Type>())
        .collect()
}

/// The answers of a call, a list of numbers for each row, as `of` gives it.
pub fn lists<const N: usize>(
    rows: usize,
    mut of: impl FnMut(usize) -> [Option<f64>; N],
) -> Arc<dyn Array> {
    let numbers = Float64Builder::with_capacity(rows * N);
    let mut out = FixedSizeListBuilder::with_capacity(numbers, N as i32, rows);
    for i in 0..rows {
        for x in of(i) {
            out.values().append_option(x);
        }
        out.append(true);
    }
    Arc::new(out.finish())
}

struct Gas;

impl VArrowScalar for Gas {
    type State = ();

    fn invoke(_: &(), batch: RecordBatch) -> Result<Arc<dyn Array>, Box<dyn Error>> {
        let columns = numbers(&batch).ok_or("tw_gas takes numbers")?;
        let rows = batch.num_rows();
        if rows == 0 || columns.len() < 3 {
            return Ok(new_null_array(&list_of(ANSWERS), rows));
        }
        // Everything but the shares is a constant of the step, the same in every row.
        let constant = |i: usize| columns[i].value(0);
        let sources: Vec<(usize, &Float64Array)> = columns[3..]
            .chunks_exact(3)
            .map(|c| (c[1].value(0) as usize, c[2]))
            .collect();
        let at = columns[3..]
            .chunks_exact(3)
            .map(|c| c[0].value(0) as usize)
            .collect();
        let mut calculator = Calculator::new(at, constant(0), constant(1), constant(2))
            .ok_or("tw_gas was given a temperature or a component that the data do not have")?;
        let mut shares = vec![None; sources.len()];
        Ok(lists(rows, |i| {
            for (share, (unit, values)) in shares.iter_mut().zip(&sources) {
                *share = cell(values.value(i)).map(|x| to_percent(x, *unit));
            }
            answer(&calculator.row(&shares))
        }))
    }

    fn signatures() -> Vec<ArrowFunctionSignature> {
        vec![ArrowFunctionSignature::variadic(
            DataType::Float64,
            list_of(ANSWERS),
        )]
    }
}

pub fn register(conn: &Connection) -> duckdb::Result<()> {
    conn.register_scalar_function::<Gas>("tw_gas")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The properties of a composition in mole fractions, by name.
    fn properties(
        composition: &[(&str, f64)],
        combustion: f64,
        metering: f64,
    ) -> impl Fn(&str) -> f64 {
        let at = composition
            .iter()
            .map(|(id, _)| {
                let found = data().components.iter().position(|c| c.id == *id);
                found.unwrap_or_else(|| panic!("no component {id}"))
            })
            .collect();
        let shares: Vec<Option<f64>> = composition.iter().map(|(_, x)| Some(x * 100.0)).collect();
        let mut calculator =
            Calculator::new(at, combustion, metering, 1.0).expect("a pair of temperatures");
        let Row::Calculated { values, .. } = calculator.row(&shares) else {
            panic!("the composition adds up to 100 %");
        };
        move |name| {
            let place = PROPERTIES.iter().position(|p| *p == name).expect(name);
            values[place].expect(name)
        }
    }

    const EXAMPLE_3: [(&str, f64); 11] = [
        ("methane", 0.922393),
        ("ethane", 0.025358),
        ("propane", 0.01519),
        ("n-butane", 0.000523),
        ("isobutane", 0.001512),
        ("n-pentane", 0.002846),
        ("isopentane", 0.002832),
        ("neopentane", 0.001015),
        ("n-hexane", 0.002865),
        ("nitrogen", 0.01023),
        ("carbon-dioxide", 0.015236),
    ];

    #[test]
    fn the_worked_examples_of_the_standard_come_out_to_every_digit_printed() {
        let text = |x: f64, places: usize| format!("{x:.places$}");
        // Example 1, combustion and metering at 15 °C.
        let one = properties(
            &[
                ("methane", 0.933212),
                ("ethane", 0.025656),
                ("propane", 0.015368),
                ("nitrogen", 0.01035),
                ("carbon-dioxide", 0.015414),
            ],
            15.0,
            15.0,
        );
        assert_eq!(text(one("molar_mass"), 7), "17.3884301");
        assert_eq!(text(one("compression_factor"), 8), "0.99776224");
        assert_eq!(text(one("gross_molar"), 7), "906.1799588");
        assert_eq!(text(one("gross_mass"), 6), "52.113961");
        assert_eq!(text(one("gross_volume"), 6), "38.410611");
        // Example 2, with water, at 15.55 °C (60 °F); its volumes are cubic metres there.
        let two = properties(
            &[
                ("methane", 0.931819),
                ("ethane", 0.025618),
                ("water", 0.016837),
                ("nitrogen", 0.010335),
                ("carbon-dioxide", 0.015391),
            ],
            15.55,
            15.55,
        );
        assert_eq!(text(two("molar_mass"), 7), "16.9891697");
        assert_eq!(text(two("compression_factor"), 7), "0.9975690");
        assert_eq!(text(two("gross_molar"), 6), "871.443916");
        assert_eq!(text(two("gross_mass"), 6), "51.294085");
        assert_eq!(text(two("gross_volume") * BTU / FT3, 6), "36.874304");
        // Example 3, at 15 and 15 °C, and at 25 and 0 °C.
        let three = properties(&EXAMPLE_3, 15.0, 15.0);
        assert_eq!(text(three("gross_volume"), 5), "39.73351");
        assert_eq!(text(three("net_volume"), 5), "35.86811");
        assert_eq!(text(three("density"), 5), "0.76462");
        assert_eq!(text(three("relative_density"), 5), "0.62391");
        assert_eq!(text(three("gross_wobbe"), 5), "50.30318");
        assert_eq!(text(three("net_wobbe"), 5), "45.40954");
        let cold = properties(&EXAMPLE_3, 25.0, 0.0);
        assert_eq!(text(cold("gross_volume"), 5), "41.89360");
        assert_eq!(text(cold("net_volume"), 5), "37.85228");
        assert_eq!(text(cold("density"), 5), "0.80701");
        assert_eq!(text(cold("relative_density"), 5), "0.62411");
        assert_eq!(text(cold("gross_wobbe"), 5), "53.02930");
        assert_eq!(text(cold("net_wobbe"), 5), "47.91376");
    }

    #[test]
    fn at_60_f_the_values_are_in_the_units_of_its_contracts() {
        // Example 3 at 60 °F, worked out apart from the engines from the same data.
        let p = properties(&EXAMPLE_3, 15.55, 15.55);
        assert_eq!(format!("{:.9}", p("gross_volume")), "1064.286967112");
        assert_eq!(format!("{:.8}", p("net_volume")), "960.79781498");
        assert_eq!(format!("{:.8}", p("gross_wobbe")), "1347.40931120");
        assert_eq!(format!("{:.12}", p("density")), "0.047640752020");
    }

    #[test]
    fn rows_without_a_whole_composition_have_no_properties() {
        let mut c = Calculator::new(vec![0, 1], 15.0, 15.0, 1.0).expect("a pair of temperatures");
        assert_eq!(c.row(&[None, None]), Row::Empty);
        assert_eq!(c.row(&[Some(101.0), Some(-1.0)]), Row::Negative(100.0));
        assert_eq!(c.row(&[Some(90.0), Some(8.5)]), Row::Outside(98.5));
        assert_eq!(
            c.row(&[Some(f64::INFINITY), Some(1.0)]),
            Row::Outside(f64::INFINITY)
        );
        let Row::Calculated { total, blanks, .. } = c.row(&[Some(99.0), None]) else {
            panic!("99 mol% is within 1 of 100");
        };
        assert_eq!((total, blanks), (99.0, 1));
        assert_eq!(c.row(&[Some(98.999), None]), Row::Outside(98.999));
        // 92.4, 6, 1.2, 0.2 and 0.2 add up to 100.00000000000001 as doubles, which is 100 when a
        // total may be out by what adding them rounds.
        let exact = [92.4, 6.0, 1.2, 0.2, 0.2].map(Some);
        let of = |tolerance: f64| {
            Calculator::new(vec![0, 1, 2, 3, 4], 15.0, 15.0, tolerance).expect("temperatures")
        };
        assert!(matches!(of(0.0).row(&exact), Row::Outside(t) if t != 100.0));
        let mut c = of(TOTAL_ROUNDING);
        assert!(matches!(c.row(&exact), Row::Calculated { total, .. } if total != 100.0));
        assert_eq!(c.row(&[Some(100.000001), None]), Row::Outside(100.000001));
        assert!(Calculator::new(vec![99], 15.0, 15.0, 1.0).is_none());
        assert!(Calculator::new(vec![0], 15.0, 25.0, 1.0).is_none());
        // Octane as a gas is past the method: a mass, and nothing by volume.
        let octane = data()
            .components
            .iter()
            .position(|c| c.id == "n-octane")
            .expect("n-octane");
        let mut c = Calculator::new(vec![octane], 15.0, 15.0, 1.0).expect("temperatures");
        let Row::Calculated { values, .. } = c.row(&[Some(100.0)]) else {
            panic!("100 mol% of octane");
        };
        let given: Vec<&str> = PROPERTIES
            .iter()
            .zip(values)
            .filter(|(_, v)| v.is_some())
            .map(|(p, _)| *p)
            .collect();
        assert_eq!(
            given,
            [
                "gross_mass",
                "net_mass",
                "gross_molar",
                "net_molar",
                "molar_mass"
            ]
        );
    }

    #[test]
    fn the_function_answers_from_sql_with_the_shares_in_their_units() {
        let conn = Connection::open_in_memory().expect("DuckDB");
        register(&conn).expect("tw_gas");
        let ask = |place: usize, shares: &str| -> Option<f64> {
            conn.query_row(
                &format!("SELECT tw_gas(15, 15, 1, {shares})[{}]", place + 1),
                [],
                |r| r.get(0),
            )
            .expect("tw_gas answers")
        };
        // 0.95 as a fraction of methane, 4 % of ethane and 10 000 ppm of nitrogen, one cell empty.
        let nitrogen = data()
            .components
            .iter()
            .position(|c| c.id == "nitrogen")
            .expect("nitrogen");
        let row = format!("0, 1, 0.95, 1, 0, 4, {nitrogen}, 2, 10000, 2, 0, 'NaN'::DOUBLE");
        assert_eq!(ask(KIND, &row), Some(3.0));
        assert_eq!(ask(BLANKS, &row), Some(1.0));
        assert_eq!(ask(12, &row), Some(100.0));
        assert_eq!(ask(KIND, "0, 0, 'NaN'::DOUBLE"), Some(0.0));
        assert_eq!(ask(12, "0, 0, 'NaN'::DOUBLE"), None);
        assert_eq!(ask(KIND, "0, 0, 50"), Some(2.0));
        assert_eq!(ask(12, "0, 0, 50"), Some(50.0));
        assert_eq!(ask(12, "0, 1, 1e308"), None);
        assert_eq!(ask(0, "0, 0, 50"), None);
    }

    #[test]
    fn the_list_of_components_is_the_file_without_its_numbers() {
        let list = list_components();
        assert_eq!(list["version"], "2026.1");
        assert_eq!(list["sha256"], sha256_hex(DATA_JSON.as_bytes()));
        let components = list["components"].as_array().expect("components");
        assert_eq!(components.len(), data().components.len());
        assert_eq!(components[0]["id"], "methane");
        assert!(components[0].get("molarMass").is_none());
        for c in &data().components {
            assert_eq!(
                c.summation_factors.len(),
                data().metering_temperatures.len()
            );
            assert_eq!(
                c.gross_calorific_values.len(),
                data().combustion_temperatures.len()
            );
        }
    }
}
