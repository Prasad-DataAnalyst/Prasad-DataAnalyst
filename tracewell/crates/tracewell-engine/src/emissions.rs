//! The emissions of one LNG cargo (SAD decision D-57), as a row of the TypeScript
//! src/steps/emissions.ts: what each source of a step emitted for it, what they add up to by gas,
//! by stage and for each MMBtu delivered, and the first thing that keeps the cargo from having all
//! its values. Every cell is taken to t, tCO2e, MMBtu or kg for each MMBtu by the unit registry's
//! factors, and the operations run in the order emissions.ts writes them, so both engines give the
//! same bits. The views and the counts of rows call it from SQL, as tw_emissions; a statement
//! (statement.rs) calls it for the cargoes it is about.

use crate::emission_data::{Factors, Gases, Potentials, co2_equivalent, gases_of_fuel};
use crate::error::{EngineError, Result, Text};
use crate::gas::{cell, list_of, lists, numbers};
use crate::steps::{Method, conversion_method};
use crate::tx;
use crate::units::unit_at;
use duckdb::Connection;
use duckdb::arrow::array::{Array, Float64Array, RecordBatch, new_null_array};
use duckdb::arrow::datatypes::DataType;
use duckdb::vscalar::{ArrowFunctionSignature, VArrowScalar};
use std::error::Error;
use std::sync::Arc;

/// Where something was emitted (EmissionPlace).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Place {
    Production,
    Transmission,
    Liquefaction,
    BeforeLoading,
    Ballast,
    Laden,
    Voyage,
}

/// The places in the order of the chain, each as a step names it (EMISSION_PLACES).
pub const PLACES: [(Place, &str); 7] = [
    (Place::Production, "production"),
    (Place::Transmission, "transmission"),
    (Place::Liquefaction, "liquefaction"),
    (Place::BeforeLoading, "before_loading"),
    (Place::Ballast, "ballast"),
    (Place::Laden, "laden"),
    (Place::Voyage, "voyage"),
];

/// A stage of the chain (EmissionStage).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stage {
    Production,
    Transmission,
    Liquefaction,
    BeforeLoading,
    Shipping,
}

/// The stages in the order of the chain, each as a statement names it (EMISSION_STAGES).
pub const STAGES: [(Stage, &str); 5] = [
    (Stage::Production, "production"),
    (Stage::Transmission, "transmission"),
    (Stage::Liquefaction, "liquefaction"),
    (Stage::BeforeLoading, "before_loading"),
    (Stage::Shipping, "shipping"),
];

impl Place {
    /// The place that a step names so.
    pub fn named(id: Option<&str>) -> Option<Place> {
        let found = PLACES.iter().find(|(_, name)| Some(*name) == id)?;
        Some(found.0)
    }

    /// The stage that the place is a part of (emissionStage): the voyages of the ship are one.
    pub fn stage(self) -> Stage {
        match self {
            Place::Production => Stage::Production,
            Place::Transmission => Stage::Transmission,
            Place::Liquefaction => Stage::Liquefaction,
            Place::BeforeLoading => Stage::BeforeLoading,
            Place::Ballast | Place::Laden | Place::Voyage => Stage::Shipping,
        }
    }

    /// Whether it is a voyage of the ship.
    pub fn of_ship(self) -> bool {
        self.stage() == Stage::Shipping
    }

    /// A place, as a message names it (PLACE_TEXT).
    pub fn text(self) -> Text {
        match self {
            Place::Production => tx!("production and gathering"),
            Place::Transmission => tx!("transmission"),
            Place::Liquefaction => tx!("liquefaction, storage and loading"),
            Place::BeforeLoading => tx!("everything before the loading"),
            Place::Ballast => tx!("the ballast voyage"),
            Place::Laden => tx!("the laden voyage"),
            Place::Voyage => tx!("both voyages"),
        }
    }
}

/// What was emitted, as its source states it (EmissionGas).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Gas {
    Co2,
    Ch4,
    N2o,
    Co2e,
    /// The methane that the CO₂ equivalent of the same place already holds.
    Ch4OfCo2e,
}

/// The gases, each as a step names it (EMISSION_GASES).
pub const GASES: [(Gas, &str); 5] = [
    (Gas::Co2, "co2"),
    (Gas::Ch4, "ch4"),
    (Gas::N2o, "n2o"),
    (Gas::Co2e, "co2e"),
    (Gas::Ch4OfCo2e, "ch4_of_co2e"),
];

impl Gas {
    /// The gas that a step names so.
    pub fn named(id: Option<&str>) -> Option<Gas> {
        let found = GASES.iter().find(|(_, name)| Some(*name) == id)?;
        Some(found.0)
    }

    /// What was emitted, as a message names it (GAS_TEXT).
    pub fn text(self) -> Text {
        match self {
            Gas::Co2 => tx!("CO₂"),
            Gas::Ch4 => tx!("methane"),
            Gas::N2o => tx!("nitrous oxide"),
            Gas::Co2e => tx!("CO₂ equivalent"),
            Gas::Ch4OfCo2e => tx!("methane that the CO₂ equivalent already holds"),
        }
    }
}

/// What a source is: a fuel with its factors, or a gas.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum What {
    Fuel(Factors),
    Gas(Gas),
}

/// What a source's amount is for: each cargo, or each unit of an energy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Per {
    Cargo,
    /// The energy that left the stage.
    Leaving,
    Delivered,
}

/// What a figure is read from (From).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum From {
    /// A column, by its place among those the step reads, and the place of its unit in the
    /// registry.
    Column { at: usize, unit: usize },
    /// The one typed for every cargo, in the unit it is calculated in.
    Typed(f64),
}

/// One source of a step (PlannedSource).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Source {
    pub place: Place,
    pub what: What,
    pub per: Per,
    /// Whether an empty cell means none.
    pub blank: bool,
    pub secondary: bool,
    pub from: From,
}

impl Source {
    /// Whether it is a part of the sum of a gas, or of the CO₂ equivalent of all (emissionGives): a
    /// fuel gives every gas; a gas is itself and its CO₂ equivalent; a CO₂ equivalent does not say
    /// which gases it holds; and the methane that one holds is counted there.
    fn gives(&self, of: Gas) -> bool {
        match self.what {
            What::Fuel(_) => true,
            What::Gas(Gas::Ch4OfCo2e) => of == Gas::Ch4,
            What::Gas(gas) => gas == of || of == Gas::Co2e,
        }
    }
}

/// Whether sources say how much methane there was (emissionsStateMethane): one gives some, and every
/// CO₂ equivalent how much it holds.
fn state_methane(sources: &[&Source]) -> bool {
    let is = |s: &Source, gas: Gas| s.what == What::Gas(gas);
    let held = |place: Place| {
        sources
            .iter()
            .any(|s| is(s, Gas::Ch4OfCo2e) && s.place == place)
    };
    sources.iter().any(|s| s.gives(Gas::Ch4))
        && sources.iter().all(|s| !is(s, Gas::Co2e) || held(s.place))
}

/// The settings of a step with the places of its columns (EmissionPlan).
#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    pub energy: From,
    pub mass: Option<From>,
    pub loaded: Option<From>,
    pub transmission: Option<From>,
    pub liquefaction: Option<From>,
    pub sources: Vec<Source>,
    pub potentials: Potentials,
}

/// What an emissions step may calculate for each cargo, in the order a form lists it
/// (EMISSION_OUTPUTS).
pub const OUTPUTS: [&str; 18] = [
    "total_co2e",
    "total_intensity",
    "before_loading_co2e",
    "before_loading_intensity",
    "shipping_co2e",
    "shipping_intensity",
    "production_co2e",
    "transmission_co2e",
    "liquefaction_co2e",
    "ballast_co2e",
    "laden_co2e",
    "shipping_co2",
    "shipping_ch4",
    "shipping_n2o",
    "total_ch4",
    "ch4_intensity",
    "ch4_share",
    "secondary_share",
];

/// The unit each quantity of an amount is calculated in (CALCULATED_IN).
pub fn calculated_in(quantity: &str) -> Option<&'static str> {
    Some(match quantity {
        "mass" => "t",
        "mass_co2e" => "tCO2e",
        "mass_per_energy" => "kg/MMBtu",
        "co2e_per_energy" => "kgCO2e/MMBtu",
        _ => return None,
    })
}

/// What keeps a cargo from a value (CargoGap): a column, by its place among those read, that has no
/// value, or one that cannot be, in the column's unit.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Gap {
    Missing(usize),
    Impossible(usize, f64),
}

/// The reasons of a gap, in the order a summary lists them.
pub const REASONS: [&str; 2] = ["missing", "impossible"];

impl Gap {
    /// The place of its reason in REASONS.
    pub fn reason(self) -> usize {
        match self {
            Gap::Missing(_) => 0,
            Gap::Impossible(..) => 1,
        }
    }
}

/// An amount in the unit it is calculated in, or what keeps it from being known (CargoAmount).
pub type Amount = std::result::Result<f64, Gap>;

/// What one source emitted for a cargo, in tonnes (Emitted).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Emitted {
    pub gases: Gases,
    /// What it adds to the total, in tonnes of CO₂ equivalent.
    pub co2e: f64,
    /// Its amount, in tonnes, or in kg for each MMBtu of `energy`.
    pub amount: f64,
    /// For a figure for each unit of energy: that energy, in MMBtu.
    pub energy: Option<f64>,
    /// Whether its cell is empty and read as none.
    pub blank: bool,
}

impl Emitted {
    /// How much of a gas it is, or of CO₂ equivalent, in tonnes.
    fn of(&self, gas: Gas) -> f64 {
        match gas {
            Gas::Co2 => self.gases.co2,
            Gas::Ch4 | Gas::Ch4OfCo2e => self.gases.ch4,
            Gas::N2o => self.gases.n2o,
            Gas::Co2e => self.co2e,
        }
    }
}

/// What is known of the cargo in a row (Cargo).
#[derive(Clone, Debug, PartialEq)]
pub struct Cargo {
    pub energy: Amount,
    pub mass: Option<Amount>,
    pub loaded: Option<Amount>,
    /// The shrinkage factors of the two stages that have one.
    pub transmission: Option<Amount>,
    pub liquefaction: Option<Amount>,
    /// In the order of the step's sources.
    pub emitted: Vec<std::result::Result<Emitted, Gap>>,
    /// The first thing that keeps it from having all its values.
    pub gap: Option<Gap>,
    /// The empty cells read as none.
    pub blanks: usize,
}

fn positive(x: f64) -> bool {
    x > 0.0
}

fn not_negative(x: f64) -> bool {
    x >= 0.0
}

fn at_least_one(x: f64) -> bool {
    x >= 1.0
}

/// A value a cargo can have: a finite number, and never minus zero.
fn finite(x: f64) -> Option<f64> {
    x.is_finite().then_some(x + 0.0)
}

/// Tonnes as kg for each MMBtu of an energy (perDelivered).
fn per_energy(tonnes: f64, energy: f64) -> Option<f64> {
    finite((tonnes * 1000.0) / energy)
}

/// A part of a sum of parts that are never negative, in % (shareOf); None when the sum is none.
/// Divided before it is multiplied, it is never above 100, and 100 when the part is the whole.
pub fn share_of(part: f64, total: f64) -> Option<f64> {
    if total == 0.0 {
        return None;
    }
    finite((part / total) * 100.0)
}

/// A cargo that delivered more than was loaded by more than doubles round is one that gained.
const ENERGY_ROUNDING: f64 = 1e-9;

/// Whether a cargo delivered more energy than was loaded (gainedEnergy); not when one is not known.
pub fn gained(delivered: Option<f64>, loaded: Option<f64>) -> bool {
    matches!((delivered, loaded), (Some(d), Some(l)) if d > l * (1.0 + ENERGY_ROUNDING))
}

/// Whether what a cargo that lacks nothing emitted, and that for its energy and its mass, are below
/// the largest number (countable).
fn countable(cargo: &Cargo) -> bool {
    let sum = |gas: Gas| -> f64 {
        let each = cargo.emitted.iter().flatten().map(|x| x.of(gas));
        each.fold(0.0, |total, x| total + x)
    };
    let energy = cargo.energy.unwrap_or(f64::NAN);
    let mass = cargo.mass.map_or(1.0, |m| m.unwrap_or(f64::NAN));
    let ch4 = sum(Gas::Ch4);
    let values = [
        (sum(Gas::Co2e) * 1000.0) / energy,
        (ch4 * 1000.0) / energy,
        (ch4 * 100.0) / mass,
        sum(Gas::N2o),
    ];
    values.iter().all(|x| x.is_finite())
}

/// A figure, with what takes the values of its column to the unit they are calculated in.
enum Figure {
    Column { at: usize, method: Method },
    Typed(f64),
}

/// The cells of a row, read one after another: the first that is not usable is the cargo's gap.
struct Cells<'a> {
    cells: &'a [Option<f64>],
    gap: Option<Gap>,
    blanks: usize,
}

impl Cells<'_> {
    /// A figure where `holds` allows its value; an empty cell is none when `blank` says so.
    fn read(&mut self, from: &Figure, holds: fn(f64) -> bool, blank: bool) -> Amount {
        let (at, method) = match from {
            Figure::Typed(x) => return Ok(*x),
            Figure::Column { at, method } => (*at, method),
        };
        let Some(raw) = self.cells[at] else {
            if !blank {
                return self.lacks(Gap::Missing(at));
            }
            self.blanks += 1;
            return Ok(0.0);
        };
        let x = method.apply(raw);
        if x.is_finite() && holds(x) {
            Ok(x)
        } else {
            self.lacks(Gap::Impossible(at, raw))
        }
    }

    fn lacks(&mut self, gap: Gap) -> Amount {
        self.gap.get_or_insert(gap);
        Err(gap)
    }
}

/// Works out the cargoes of one step.
pub struct Cargoes {
    energy: Figure,
    mass: Option<Figure>,
    loaded: Option<Figure>,
    transmission: Option<Figure>,
    liquefaction: Option<Figure>,
    sources: Vec<(Source, Figure)>,
    potentials: Potentials,
}

fn unknown_unit() -> EngineError {
    EngineError::internal(tx!(
        "The emissions step reads a column whose unit it does not know."
    ))
}

impl Cargoes {
    pub fn new(settings: &Settings) -> Result<Cargoes> {
        let figure = |from: From, to: Option<&str>| -> Result<Figure> {
            let (at, unit) = match from {
                From::Typed(x) => return Ok(Figure::Typed(x)),
                From::Column { at, unit } => (at, unit),
            };
            let unit = unit_at(unit).ok_or_else(unknown_unit)?;
            let to = to
                .or_else(|| calculated_in(&unit.quantity))
                .ok_or_else(unknown_unit)?;
            let method = conversion_method(&unit.code, to)?;
            Ok(Figure::Column { at, method })
        };
        let optional = |from: Option<From>, to: &str| from.map(|f| figure(f, Some(to))).transpose();
        Ok(Cargoes {
            energy: figure(settings.energy, Some("MMBtu"))?,
            mass: optional(settings.mass, "t")?,
            loaded: optional(settings.loaded, "MMBtu")?,
            transmission: optional(settings.transmission, "fraction")?,
            liquefaction: optional(settings.liquefaction, "fraction")?,
            sources: settings
                .sources
                .iter()
                .map(|s| Ok((*s, figure(s.from, None)?)))
                .collect::<Result<_>>()?,
            potentials: settings.potentials,
        })
    }

    /// What the cells of a row give, in the order the step reads them (readCargo).
    pub fn row(&self, cells: &[Option<f64>]) -> Cargo {
        let mut row = Cells {
            cells,
            gap: None,
            blanks: 0,
        };
        let energy = row.read(&self.energy, positive, false);
        let mut of = |from: &Option<Figure>, holds: fn(f64) -> bool| {
            from.as_ref().map(|f| row.read(f, holds, false))
        };
        let mass = of(&self.mass, positive);
        let loaded = of(&self.loaded, positive);
        let transmission = of(&self.transmission, at_least_one);
        let liquefaction = of(&self.liquefaction, at_least_one);
        // The energy that left a stage for this cargo: what was loaded, and what the stages after it
        // used up.
        let leaving = |place: Place| -> Amount {
            let mut left = loaded.unwrap_or(Ok(0.0))?;
            if matches!(place, Place::Production | Place::Transmission) {
                left *= liquefaction.unwrap_or(Ok(1.0))?;
            }
            if place == Place::Production {
                left *= transmission.unwrap_or(Ok(1.0))?;
            }
            Ok(left)
        };
        let emitted = self
            .sources
            .iter()
            .map(|(source, from)| {
                let before = row.blanks;
                let amount = row.read(from, not_negative, source.blank)?;
                let blank = row.blanks > before;
                let gas = match source.what {
                    What::Fuel(factors) => {
                        let gases = gases_of_fuel(amount, &factors);
                        return Ok(Emitted {
                            gases,
                            co2e: co2_equivalent(&gases, &self.potentials),
                            amount,
                            energy: None,
                            blank,
                        });
                    }
                    What::Gas(gas) => gas,
                };
                let energy = match source.per {
                    Per::Cargo => None,
                    Per::Leaving => Some(leaving(source.place)?),
                    Per::Delivered => Some(energy?),
                };
                let tonnes = energy.map_or(amount, |e| (amount * e) / 1000.0);
                let mut gases = Gases::default();
                match gas {
                    Gas::Co2 => gases.co2 = tonnes,
                    Gas::Ch4 | Gas::Ch4OfCo2e => gases.ch4 = tonnes,
                    Gas::N2o => gases.n2o = tonnes,
                    Gas::Co2e => {}
                }
                let co2e = match gas {
                    Gas::Co2e => tonnes,
                    Gas::Ch4OfCo2e => 0.0,
                    _ => co2_equivalent(&gases, &self.potentials),
                };
                Ok(Emitted {
                    gases,
                    co2e,
                    amount,
                    energy,
                    blank,
                })
            })
            .collect();
        let (gap, blanks) = (row.gap, row.blanks);
        let mut cargo = Cargo {
            energy,
            mass,
            loaded,
            transmission,
            liquefaction,
            emitted,
            gap,
            blanks,
        };
        if cargo.gap.is_none() && !countable(&cargo) {
            cargo.gap = Some(Gap::Impossible(0, cells[0].unwrap_or_default()));
        }
        cargo
    }

    /// What some of the sources of a cargo add up to, in tonnes; None when one that is a part of the
    /// sum is not known (emittedBy). Methane that is missing leaves the CO₂ known.
    pub fn emitted_by(
        &self,
        cargo: &Cargo,
        of: Gas,
        which: &dyn Fn(&Source) -> bool,
    ) -> Option<f64> {
        let mut sum = 0.0;
        for ((source, _), x) in self.sources.iter().zip(&cargo.emitted) {
            if which(source) && source.gives(of) {
                sum += x.as_ref().ok()?.of(of);
            }
        }
        finite(sum)
    }

    /// A value of a cargo; None when something it needs is not known (cargoValue).
    pub fn value(&self, cargo: &Cargo, output: &str) -> Option<f64> {
        let co2e = |which: &dyn Fn(&Source) -> bool| self.emitted_by(cargo, Gas::Co2e, which);
        let all = |_: &Source| true;
        let ship = |s: &Source| s.place.of_ship();
        let before = |s: &Source| !s.place.of_ship();
        let at = |place: Place| co2e(&move |s: &Source| s.place == place);
        let methane = || self.emitted_by(cargo, Gas::Ch4, &all);
        let delivered = |tonnes: Option<f64>| per_energy(tonnes?, cargo.energy.ok()?);
        match output {
            "total_co2e" => co2e(&all),
            "total_intensity" => delivered(co2e(&all)),
            "before_loading_co2e" => co2e(&before),
            "before_loading_intensity" => delivered(co2e(&before)),
            "shipping_co2e" => co2e(&ship),
            "shipping_intensity" => delivered(co2e(&ship)),
            "production_co2e" => at(Place::Production),
            "transmission_co2e" => at(Place::Transmission),
            "liquefaction_co2e" => at(Place::Liquefaction),
            "ballast_co2e" => at(Place::Ballast),
            "laden_co2e" => at(Place::Laden),
            "shipping_co2" => self.emitted_by(cargo, Gas::Co2, &ship),
            "shipping_ch4" => self.emitted_by(cargo, Gas::Ch4, &ship),
            "shipping_n2o" => self.emitted_by(cargo, Gas::N2o, &ship),
            "total_ch4" => methane(),
            "ch4_intensity" => delivered(methane()),
            "ch4_share" => finite((methane()? * 100.0) / cargo.mass?.ok()?),
            "secondary_share" => self.secondary_share(cargo, &all),
            _ => None,
        }
    }

    /// How much of some of the sources of a cargo rests on secondary data, in % (secondaryShare);
    /// None when they emitted nothing.
    fn secondary_share(&self, cargo: &Cargo, which: &dyn Fn(&Source) -> bool) -> Option<f64> {
        let total = self.emitted_by(cargo, Gas::Co2e, which)?;
        let secondary = self.emitted_by(cargo, Gas::Co2e, &|s| which(s) && s.secondary)?;
        share_of(secondary, total)
    }

    /// Everything a statement says of what was emitted for a cargo (cargoFigures); None for one
    /// that lacks a value.
    pub fn figures(&self, cargo: &Cargo) -> Option<Figures> {
        let energy = cargo.energy.ok()?;
        let known = |x: Option<Amount>| x.and_then(Amount::ok);
        let methane = |which: &dyn Fn(&Source) -> bool| {
            let sources: Vec<&Source> = self
                .sources
                .iter()
                .map(|(s, _)| s)
                .filter(|s| which(s))
                .collect();
            state_methane(&sources)
                .then(|| self.emitted_by(cargo, Gas::Ch4, which))
                .flatten()
        };
        let all = |_: &Source| true;
        let mut stages = Vec::new();
        for (stage, _) in STAGES {
            let of_stage = |s: &Source| s.place.stage() == stage;
            if !self.sources.iter().any(|(s, _)| of_stage(s)) {
                continue;
            }
            let co2e = self.emitted_by(cargo, Gas::Co2e, &of_stage)?;
            stages.push(StageFigures {
                stage,
                co2e,
                intensity: per_energy(co2e, energy)?,
                ch4: methane(&of_stage),
                secondary: self.secondary_share(cargo, &of_stage),
            });
        }
        let sources = self
            .sources
            .iter()
            .zip(&cargo.emitted)
            .map(|((source, _), x)| {
                let x = x.as_ref().ok()?;
                let given = |of: Gas| source.gives(of).then(|| x.of(of));
                Some(SourceFigures {
                    amount: x.amount,
                    energy: x.energy,
                    co2: given(Gas::Co2),
                    ch4: given(Gas::Ch4),
                    n2o: given(Gas::N2o),
                    co2e: given(Gas::Co2e),
                    blank: x.blank,
                })
            })
            .collect::<Option<_>>()?;
        let (mass, loaded, ch4) = (known(cargo.mass), known(cargo.loaded), methane(&all));
        Some(Figures {
            energy,
            mass,
            loaded,
            gained: gained(Some(energy), loaded),
            transmission: known(cargo.transmission),
            liquefaction: known(cargo.liquefaction),
            co2e: self.value(cargo, "total_co2e")?,
            intensity: self.value(cargo, "total_intensity")?,
            ch4,
            ch4_intensity: ch4.and_then(|x| per_energy(x, energy)),
            ch4_share: ch4
                .zip(mass)
                .and_then(|(x, mass)| finite((x * 100.0) / mass)),
            secondary: self.secondary_share(cargo, &all),
            stages,
            sources,
        })
    }
}

// ---------------------------------------------------------------------------------------------
// What a statement gives of a cargo

/// What a stage of the chain emitted for a cargo (StatedStage).
#[derive(Clone, Debug, PartialEq)]
pub struct StageFigures {
    pub stage: Stage,
    /// Tonnes of CO₂ equivalent, and kg of it for each MMBtu delivered.
    pub co2e: f64,
    pub intensity: f64,
    /// Tonnes of methane; None where a source leaves open how much there was.
    pub ch4: Option<f64>,
    /// The share of its CO₂ equivalent that rests on secondary data, %; None when it emitted
    /// nothing.
    pub secondary: Option<f64>,
}

/// What one source of the step emitted for a cargo (StatedSource).
#[derive(Clone, Debug, PartialEq)]
pub struct SourceFigures {
    /// Its amount: in tonnes, or in kg for each MMBtu of `energy`.
    pub amount: f64,
    pub energy: Option<f64>,
    /// Tonnes of each gas; None for one that the source does not state.
    pub co2: Option<f64>,
    pub ch4: Option<f64>,
    pub n2o: Option<f64>,
    /// What it adds to the total, in tonnes of CO₂ equivalent; None for methane that a CO₂
    /// equivalent already holds.
    pub co2e: Option<f64>,
    pub blank: bool,
}

/// Everything a statement says of what was emitted for a cargo (CargoFigures).
#[derive(Clone, Debug, PartialEq)]
pub struct Figures {
    /// The energy delivered, in MMBtu by gross calorific value.
    pub energy: f64,
    /// The LNG delivered, in tonnes, and the energy loaded, in MMBtu; None where the step reads
    /// none.
    pub mass: Option<f64>,
    pub loaded: Option<f64>,
    /// Whether more energy was delivered than loaded.
    pub gained: bool,
    /// The energy that went into a stage for each unit that left it.
    pub transmission: Option<f64>,
    pub liquefaction: Option<f64>,
    /// Tonnes of CO₂ equivalent, and kg of it for each MMBtu delivered.
    pub co2e: f64,
    pub intensity: f64,
    /// Methane in tonnes, in kg for each MMBtu delivered and in % of the LNG delivered; None where
    /// it is not stated.
    pub ch4: Option<f64>,
    pub ch4_intensity: Option<f64>,
    pub ch4_share: Option<f64>,
    /// The share of the CO₂ equivalent that rests on secondary data, %; None when nothing was
    /// emitted.
    pub secondary: Option<f64>,
    /// The stages with a source, in the order of the chain.
    pub stages: Vec<StageFigures>,
    /// In the order of the step's sources.
    pub sources: Vec<SourceFigures>,
}

// ---------------------------------------------------------------------------------------------
// tw_emissions(ch4, n2o, [unit, value] × 5, [place, what, per, blank, secondary, co2, ch4, n2o,
// slip, unit, value]…), all of them doubles. A figure is a unit and a value: the place of a
// column's unit in the registry and its cell, TYPED and the value typed, or NONE and nothing.

const NONE: f64 = -2.0;
const TYPED: f64 = -1.0;
/// What a fuel is among the kinds of a source, after the gases.
const FUEL: f64 = GASES.len() as f64;
/// The numbers before the sources, and those of each source.
const BEFORE: usize = 2 + 5 * 2;
const OF_A_SOURCE: usize = 11;

/// A number that tw_emissions is given: a constant of the step, or the cell of a column by its
/// place among those read.
pub enum Argument {
    Constant(f64),
    Cell(usize),
}

impl Settings {
    /// What tw_emissions is called with.
    pub fn arguments(&self) -> Vec<Argument> {
        let mut out = vec![
            Argument::Constant(self.potentials.ch4),
            Argument::Constant(self.potentials.n2o),
        ];
        let figure = |out: &mut Vec<Argument>, from: Option<From>| {
            let (unit, value) = match from {
                None => (NONE, Argument::Constant(0.0)),
                Some(From::Typed(x)) => (TYPED, Argument::Constant(x)),
                Some(From::Column { at, unit }) => (unit as f64, Argument::Cell(at)),
            };
            out.extend([Argument::Constant(unit), value]);
        };
        for from in [
            Some(self.energy),
            self.mass,
            self.loaded,
            self.transmission,
            self.liquefaction,
        ] {
            figure(&mut out, from);
        }
        for s in &self.sources {
            let (what, f) = match s.what {
                What::Fuel(factors) => (FUEL, factors),
                What::Gas(gas) => (
                    f64::from(gas as u8),
                    Factors {
                        co2: 0.0,
                        ch4: 0.0,
                        n2o: 0.0,
                        slip: 0.0,
                    },
                ),
            };
            let constants = [
                f64::from(s.place as u8),
                what,
                f64::from(s.per as u8),
                f64::from(u8::from(s.blank)),
                f64::from(u8::from(s.secondary)),
                f.co2,
                f.ch4,
                f.n2o,
                f.slip,
            ];
            out.extend(constants.map(Argument::Constant));
            figure(&mut out, Some(s.from));
        }
        out
    }
}

/// The arguments of a call, read one after another. Everything but the cells is a constant of the
/// step, the same in every row.
struct Arguments<'a> {
    columns: &'a [&'a Float64Array],
    next: usize,
    /// The arguments that are cells, in the order the step reads them.
    cells: Vec<usize>,
}

impl Arguments<'_> {
    fn number(&mut self) -> f64 {
        let x = self.columns[self.next].value(0);
        self.next += 1;
        x
    }

    fn figure(&mut self) -> Option<From> {
        let unit = self.number();
        if unit == NONE || unit == TYPED {
            let x = self.number();
            return (unit == TYPED).then_some(From::Typed(x));
        }
        self.cells.push(self.next);
        self.next += 1;
        Some(From::Column {
            at: self.cells.len() - 1,
            unit: unit as usize,
        })
    }

    fn source(&mut self) -> Option<Source> {
        let place = PLACES.get(self.number() as usize)?.0;
        let what = self.number();
        let per = match self.number() as u8 {
            0 => Per::Cargo,
            1 => Per::Leaving,
            _ => Per::Delivered,
        };
        let (blank, secondary) = (self.number() == 1.0, self.number() == 1.0);
        let factors = Factors {
            co2: self.number(),
            ch4: self.number(),
            n2o: self.number(),
            slip: self.number(),
        };
        let what = if what == FUEL {
            What::Fuel(factors)
        } else {
            What::Gas(GASES.get(what as usize)?.0)
        };
        Some(Source {
            place,
            what,
            per,
            blank,
            secondary,
            from: self.figure()?,
        })
    }

    fn settings(&mut self) -> Option<Settings> {
        let potentials = Potentials {
            ch4: self.number(),
            n2o: self.number(),
        };
        let energy = self.figure()?;
        let [mass, loaded, transmission, liquefaction] = std::array::from_fn(|_| self.figure());
        let count = (self.columns.len() - BEFORE) / OF_A_SOURCE;
        Some(Settings {
            energy,
            mass,
            loaded,
            transmission,
            liquefaction,
            sources: (0..count).map(|_| self.source()).collect::<Option<_>>()?,
            potentials,
        })
    }
}

/// Where tw_emissions's answer for a row holds what is not a value, after the values in the order
/// of OUTPUTS: 1 + the place of a gap's reason in REASONS or 0 for none, the place of its column and
/// the value that cannot be, the empty cells read as none, the energies delivered and loaded, and
/// what of the total rests on secondary data.
const REASON: usize = OUTPUTS.len();
const AT: usize = REASON + 1;
const VALUE: usize = REASON + 2;
const BLANKS: usize = REASON + 3;
const ENERGY: usize = REASON + 4;
const LOADED: usize = REASON + 5;
const SECONDARY: usize = REASON + 6;
const ANSWERS: usize = REASON + 7;

fn answer(cargoes: &Cargoes, cargo: &Cargo) -> [Option<f64>; ANSWERS] {
    let mut out = [None; ANSWERS];
    for (to, output) in out.iter_mut().zip(OUTPUTS) {
        *to = cargoes.value(cargo, output);
    }
    out[REASON] = Some(cargo.gap.map_or(0.0, |g| (g.reason() + 1) as f64));
    (out[AT], out[VALUE]) = match cargo.gap {
        None => (None, None),
        Some(Gap::Missing(at)) => (Some(at as f64), None),
        Some(Gap::Impossible(at, x)) => (Some(at as f64), Some(x)),
    };
    out[BLANKS] = Some(cargo.blanks as f64);
    out[ENERGY] = cargo.energy.ok();
    out[LOADED] = cargo.loaded.and_then(Amount::ok);
    out[SECONDARY] = cargoes.emitted_by(cargo, Gas::Co2e, &|s| s.secondary);
    out
}

/// What a summary counts of a cargo.
#[derive(Clone, Debug, PartialEq)]
pub struct Counted {
    /// The total and the one on secondary data, in tonnes of CO₂ equivalent, and the total in kg for
    /// each MMBtu delivered.
    pub co2e: Option<f64>,
    pub intensity: Option<f64>,
    pub secondary: Option<f64>,
    /// The energies in MMBtu.
    pub energy: Option<f64>,
    pub loaded: Option<f64>,
    pub gap: Option<Gap>,
    pub blanks: u64,
}

impl Counted {
    /// The SQL of the numbers `read` takes, of an answer that the column `all` holds.
    pub fn columns(all: &str) -> String {
        let places = [0, 1, SECONDARY, ENERGY, LOADED, REASON, AT, VALUE, BLANKS];
        places.map(|i| format!("{all}[{}]", i + 1)).join(", ")
    }

    /// The cargo whose numbers `columns` give, from the column at `from` on.
    pub fn read(row: &duckdb::Row, from: usize) -> duckdb::Result<Counted> {
        let get = |i: usize| row.get::<_, Option<f64>>(from + i);
        let number = |i: usize| get(i).map(Option::unwrap_or_default);
        let at = number(6)? as usize;
        Ok(Counted {
            co2e: get(0)?,
            intensity: get(1)?,
            secondary: get(2)?,
            energy: get(3)?,
            loaded: get(4)?,
            gap: match number(5)? as usize {
                0 => None,
                1 => Some(Gap::Missing(at)),
                _ => Some(Gap::Impossible(at, number(7)?)),
            },
            blanks: number(8)? as u64,
        })
    }
}

struct Emissions;

impl VArrowScalar for Emissions {
    type State = ();

    fn invoke(_: &(), batch: RecordBatch) -> std::result::Result<Arc<dyn Array>, Box<dyn Error>> {
        let columns = numbers(&batch).ok_or("tw_emissions takes numbers")?;
        let rows = batch.num_rows();
        if rows == 0 || columns.len() < BEFORE + OF_A_SOURCE {
            return Ok(new_null_array(&list_of(ANSWERS), rows));
        }
        let mut given = Arguments {
            columns: &columns,
            next: 0,
            cells: Vec::new(),
        };
        let settings = given
            .settings()
            .ok_or("tw_emissions was given a source of nothing")?;
        let cargoes = Cargoes::new(&settings).map_err(|e| e.message)?;
        let mut cells = vec![None; given.cells.len()];
        Ok(lists(rows, |i| {
            for (to, at) in cells.iter_mut().zip(&given.cells) {
                *to = cell(columns[*at].value(i));
            }
            answer(&cargoes, &cargoes.row(&cells))
        }))
    }

    fn signatures() -> Vec<ArrowFunctionSignature> {
        let answer = list_of(ANSWERS);
        vec![ArrowFunctionSignature::variadic(DataType::Float64, answer)]
    }
}

pub fn register(conn: &Connection) -> duckdb::Result<()> {
    conn.register_scalar_function::<Emissions>("tw_emissions")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::emission_data::{potential_set, table};
    use crate::units::place_of as unit_place;

    /// A figure of the column at a place among those read.
    fn column(at: usize, unit: &str) -> From {
        let unit = unit_place(unit).unwrap_or_else(|| panic!("no unit {unit}"));
        From::Column { at, unit }
    }

    fn source(place: Place, what: What, per: Per, from: From) -> Source {
        Source {
            place,
            what,
            per,
            blank: false,
            secondary: false,
            from,
        }
    }

    /// The value chain of the SGE methodology (2021), sections 2.6 and 10.4: 10.02 kg for each of
    /// the 2.0 MMBtu delivered.
    fn chain() -> (Settings, Vec<Option<f64>>) {
        let co2e = What::Gas(Gas::Co2e);
        let stage = |place, at| Source {
            secondary: place != Place::Liquefaction,
            ..source(place, co2e, Per::Leaving, column(at, "kgCO2e/MMBtu"))
        };
        let settings = Settings {
            energy: column(0, "MMBtu"),
            mass: None,
            loaded: Some(column(1, "MMBtu")),
            transmission: Some(column(2, "fraction")),
            liquefaction: Some(From::Typed(2.8 / 2.5)),
            sources: vec![
                stage(Place::Production, 3),
                stage(Place::Transmission, 4),
                stage(Place::Liquefaction, 5),
                source(Place::Voyage, co2e, Per::Cargo, column(6, "kgCO2e")),
            ],
            potentials: Potentials { ch4: 0.0, n2o: 0.0 },
        };
        let cells = [2.0, 2.2, 3.0 / 2.8, 2.0, 2.0 / 2.8, 5.0, 2.0];
        (settings, cells.map(Some).to_vec())
    }

    fn close(found: Option<f64>, expected: f64) {
        let x = found.expect("a value");
        assert!((x - expected).abs() <= 1e-12 * expected, "{x} {expected}");
    }

    #[test]
    fn a_chain_of_stages_gives_the_published_intensity() {
        let (settings, cells) = chain();
        let cargoes = Cargoes::new(&settings).expect("the chain");
        let cargo = cargoes.row(&cells);
        close(cargoes.value(&cargo, "total_intensity"), 10.02);
        close(cargoes.value(&cargo, "total_co2e"), 0.02004);
        close(cargoes.value(&cargo, "production_co2e"), 0.00528);
        close(cargoes.value(&cargo, "transmission_co2e"), 0.00176);
        close(cargoes.value(&cargo, "liquefaction_co2e"), 0.011);
        close(cargoes.value(&cargo, "secondary_share"), 704.0 / 20.04);
        assert_eq!((cargo.gap, cargo.blanks), (None, 0));
    }

    #[test]
    fn a_voyage_adds_up_its_fuels_by_their_factors() {
        let eu = table("eu-mrv-2023").expect("the EU's table");
        let fuel = |id: &str| What::Fuel(eu.of(id).expect(id));
        let of = |place, id, at| source(place, fuel(id), Per::Cargo, column(at, "t"));
        let settings = Settings {
            energy: column(0, "MMBtu"),
            mass: Some(column(1, "t")),
            loaded: None,
            transmission: None,
            liquefaction: None,
            sources: vec![
                Source {
                    blank: true,
                    ..of(Place::Ballast, "hfo", 2)
                },
                of(Place::Laden, "lng_otto_slow", 3),
                source(
                    Place::Laden,
                    What::Gas(Gas::Ch4),
                    Per::Cargo,
                    column(4, "kg"),
                ),
            ],
            potentials: potential_set("ar5-100").expect("a set").potentials,
        };
        let cargoes = Cargoes::new(&settings).expect("the voyage");
        let cells = [3_500_000.0, 67_500.0, 250.0, 1500.0, 1200.0].map(Some);
        let cargo = cargoes.row(&cells);
        let (co2, ch4) = (778.5 + 4054.875, 0.0125 + 25.5 + 1.2);
        let n2o = 0.045 + 0.162195;
        close(cargoes.value(&cargo, "shipping_co2"), co2);
        close(cargoes.value(&cargo, "shipping_ch4"), ch4);
        close(cargoes.value(&cargo, "shipping_n2o"), n2o);
        let warmed = co2 + ch4 * 28.0 + n2o * 265.0;
        close(cargoes.value(&cargo, "total_co2e"), warmed);
        close(cargoes.value(&cargo, "ch4_share"), ch4 * 100.0 / 67_500.0);
        // An empty cell means none only where the step says so.
        let mut cells = cells;
        cells[2] = None;
        let cargo = cargoes.row(&cells);
        assert_eq!((cargo.gap, cargo.blanks), (None, 1));
        assert_eq!(cargoes.value(&cargo, "ballast_co2e"), Some(0.0));
        let f = cargoes.figures(&cargo).expect("the figures");
        let [empty, burned, vented] = &f.sources[..] else {
            panic!("{:?}", f.sources);
        };
        assert_eq!((empty.blank, empty.amount), (true, 0.0));
        assert_eq!((empty.co2, empty.co2e), (Some(0.0), Some(0.0)));
        assert_eq!((burned.blank, burned.amount), (false, 1500.0));
        close(burned.ch4, 25.5);
        assert_eq!((vented.co2, vented.n2o), (None, None));
        close(vented.co2e, 33.6);
        close(f.ch4, 26.7);
        close(f.ch4_intensity, 26.7 / 3500.0);
        close(f.ch4_share, 2670.0 / 67_500.0);
        // Nothing of it rests on secondary data, and it is all of one stage.
        assert_eq!((f.secondary, f.gained, f.loaded), (Some(0.0), false, None));
        assert_eq!((f.stages.len(), f.stages[0].co2e), (1, f.co2e));
        cells[3] = None;
        cells[4] = Some(-5.0);
        let cargo = cargoes.row(&cells);
        assert_eq!(cargo.gap, Some(Gap::Missing(3)));
        assert_eq!(cargo.emitted[2], Err(Gap::Impossible(4, -5.0)));
        assert_eq!(cargoes.value(&cargo, "total_co2e"), None);
        assert_eq!(cargoes.value(&cargo, "ballast_co2e"), Some(0.0));
        // Past the largest number, the energy delivered is what cannot be.
        let cargo = cargoes.row(&[Some(1e-310), Some(1.0), None, Some(5.0), Some(0.0)]);
        assert_eq!(cargo.gap, Some(Gap::Impossible(0, 1e-310)));
    }

    #[test]
    fn methane_past_the_largest_number_is_a_gap_though_the_total_is_known() {
        let plant = |gas, from| source(Place::Liquefaction, What::Gas(gas), Per::Cargo, from);
        let cargoes = Cargoes::new(&Settings {
            energy: column(0, "MMBtu"),
            mass: Some(column(1, "t")),
            loaded: None,
            transmission: None,
            liquefaction: None,
            sources: vec![
                plant(Gas::Co2e, From::Typed(11_000.0)),
                plant(Gas::Ch4OfCo2e, column(2, "t")),
            ],
            potentials: Potentials { ch4: 1.0, n2o: 1.0 },
        })
        .expect("the plant");
        for (cells, gap, ch4, share) in [
            ([2e6, 4e4, 20.0], false, Some(0.01), Some(0.05)),
            ([2e6, 4e4, 1e305], false, Some(5e301), Some(2.5e302)),
            ([1e-4, 4e4, 1e302], true, None, Some(2.5e299)),
            ([2e6, 1e-8, 1e300], true, Some(5e296), None),
        ] {
            let cargo = cargoes.row(&cells.map(Some));
            assert_eq!(cargoes.value(&cargo, "total_co2e"), Some(11_000.0));
            assert_eq!(cargoes.value(&cargo, "ch4_intensity"), ch4);
            assert_eq!(cargoes.value(&cargo, "ch4_share"), share);
            let energy = cells[0];
            assert_eq!(cargo.gap, gap.then_some(Gap::Impossible(0, energy)));
        }
    }

    #[test]
    fn a_statement_gives_each_stage_and_source_of_the_chain() {
        let (settings, cells) = chain();
        let cargoes = Cargoes::new(&settings).expect("the chain");
        let f = cargoes.figures(&cargoes.row(&cells)).expect("the figures");
        assert_eq!((f.energy, f.mass, f.loaded), (2.0, None, Some(2.2)));
        assert_eq!((f.gained, f.transmission), (false, Some(3.0 / 2.8)));
        assert_eq!(f.liquefaction, Some(2.8 / 2.5));
        close(Some(f.co2e), 0.02004);
        close(Some(f.intensity), 10.02);
        close(f.secondary, 704.0 / 20.04);
        // A CO2 equivalent alone leaves open how much methane there was.
        assert_eq!((f.ch4, f.ch4_intensity, f.ch4_share), (None, None, None));
        let stages = [
            (Stage::Production, 0.00528, 2.64, 100.0),
            (Stage::Transmission, 0.00176, 0.88, 100.0),
            (Stage::Liquefaction, 0.011, 5.5, 0.0),
            (Stage::Shipping, 0.002, 1.0, 0.0),
        ];
        assert_eq!(f.stages.len(), stages.len());
        for (found, (stage, co2e, intensity, secondary)) in f.stages.iter().zip(stages) {
            assert_eq!((found.stage, found.ch4), (stage, None));
            close(Some(found.co2e), co2e);
            close(Some(found.intensity), intensity);
            assert_eq!(found.secondary, Some(secondary));
        }
        // What left each stage is the energy loaded, times the shrinkage of the stages after it.
        let left = [Some(2.64), Some(2.464), Some(2.2), None];
        for (source, left) in f.sources.iter().zip(left) {
            assert_eq!((source.co2, source.ch4, source.n2o), (None, None, None));
            match left {
                Some(energy) => {
                    close(source.energy, energy);
                    close(source.co2e, source.amount * energy / 1000.0);
                }
                None => assert_eq!((source.energy, source.amount), (None, 0.002)),
            }
        }
        // A cargo that lacks a value has no figures.
        let mut cells = cells;
        cells[4] = None;
        assert_eq!(cargoes.figures(&cargoes.row(&cells)), None);
    }

    #[test]
    fn sql_gets_the_answers_of_the_rows() {
        let conn = Connection::open_in_memory().expect("a database");
        register(&conn).expect("tw_emissions");
        let (settings, cells) = chain();
        let cargoes = Cargoes::new(&settings).expect("the chain");
        let ask = |cells: &[Option<f64>]| -> Counted {
            let number = |x: f64| format!("'{x:?}'::DOUBLE");
            let args: Vec<String> = settings
                .arguments()
                .iter()
                .map(|a| match a {
                    Argument::Constant(x) => number(*x),
                    Argument::Cell(at) => number(cells[*at].unwrap_or(f64::NAN)),
                })
                .collect();
            let sql = format!(
                "SELECT {} FROM (SELECT tw_emissions({}) AS a)",
                Counted::columns("a"),
                args.join(", ")
            );
            conn.query_row(&sql, [], |r| Counted::read(r, 0))
                .expect("tw_emissions answers")
        };
        for (at, cell) in [
            (0, Some(2.0)),
            (1, None),
            (2, Some(0.9)),
            (4, Some(-0.1)),
            (0, None),
        ] {
            let mut cells = cells.clone();
            cells[at] = cell;
            let (found, cargo) = (ask(&cells), cargoes.row(&cells));
            assert_eq!(found.co2e, cargoes.value(&cargo, "total_co2e"));
            assert_eq!(found.intensity, cargoes.value(&cargo, "total_intensity"));
            assert_eq!((found.gap, found.blanks), (cargo.gap, 0));
            assert_eq!(found.energy, cargo.energy.ok());
            assert_eq!(found.loaded, cargo.loaded.and_then(Amount::ok));
        }
    }
}
