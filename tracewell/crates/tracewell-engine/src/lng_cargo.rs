//! One LNG cargo (SAD decision D-54), as a row of the TypeScript src/steps/lng.ts: the energy
//! delivered by the general formula of the GIIGNL handbook and what it is made from, each value
//! where its own inputs suffice, and the first thing that keeps the cargo from having an energy.
//! Every cell is taken to m³, K, kPa, kg/m³, MJ/kg or MJ by the unit registry's factors, and the
//! operations run in the order lng.ts writes them, so both engines give the same bits. The views
//! and the counts of rows call it from SQL, as tw_lng.

use crate::error::{Result, Text};
use crate::gas::{cell, list_of, lists, numbers, to_percent};
use crate::lng::{Calculator, Lng, LngRow, VapourCalculator};
use crate::steps::{Method, conversion_method};
use crate::tx;
use crate::units::unit_at;
use duckdb::Connection;
use duckdb::arrow::array::{Array, RecordBatch, new_null_array};
use duckdb::arrow::datatypes::DataType;
use duckdb::vscalar::{ArrowFunctionSignature, VArrowScalar};
use std::error::Error;
use std::sync::Arc;

/// What a column of a step is read for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Transferred,
    Before,
    After,
    Component,
    Temperature,
    Density,
    GrossMass,
    VapourEnergy,
    VapourTemperature,
    VapourPressure,
    Atmosphere,
    EngineRoom,
    StatedDensity,
    StatedGrossMass,
    StatedEnergy,
}

/// Every role, whose place in this list stands for it in SQL.
pub const ROLES: [Role; 15] = [
    Role::Transferred,
    Role::Before,
    Role::After,
    Role::Component,
    Role::Temperature,
    Role::Density,
    Role::GrossMass,
    Role::VapourEnergy,
    Role::VapourTemperature,
    Role::VapourPressure,
    Role::Atmosphere,
    Role::EngineRoom,
    Role::StatedDensity,
    Role::StatedGrossMass,
    Role::StatedEnergy,
];

/// How a message names what a column is read for, its quantity, the unit it is taken to, and one
/// it may be in (Use).
pub struct Use {
    pub what: Text,
    pub quantity: &'static str,
    pub unit: &'static str,
    pub example: &'static str,
}

impl Role {
    pub fn reads(self) -> Use {
        let (what, quantity, unit, example) = match self {
            Role::Transferred => (tx!("the volume transferred"), "volume", "m3", "m3"),
            Role::Before => (tx!("the volume before the transfer"), "volume", "m3", "m3"),
            Role::After => (tx!("the volume after the transfer"), "volume", "m3", "m3"),
            // The checks of a composition have texts of their own (gas_step.rs).
            Role::Component => (tx!("the composition"), "fraction", "%", "%"),
            Role::Temperature => (
                tx!("the temperature of the LNG"),
                "temperature",
                "K",
                "degC",
            ),
            Role::Density => (tx!("the density"), "density", "kg/m3", "kg/m3"),
            Role::GrossMass => (
                tx!("the calorific value"),
                "calorific_mass",
                "MJ/kg",
                "MJ/kg",
            ),
            Role::VapourEnergy => (
                tx!("the energy of the displaced gas"),
                "energy",
                "MJ",
                "MMBtu",
            ),
            Role::VapourTemperature => (
                tx!("the temperature of the displaced gas"),
                "temperature",
                "K",
                "degC",
            ),
            Role::VapourPressure => (
                tx!("the pressure of the displaced gas"),
                "pressure_abs",
                "kPa",
                "mbar",
            ),
            Role::Atmosphere => (
                tx!("the atmospheric pressure"),
                "pressure_abs",
                "kPa",
                "mbar",
            ),
            Role::EngineRoom => (
                tx!("the energy of the gas to the engine room"),
                "energy",
                "MJ",
                "MMBtu",
            ),
            Role::StatedDensity => (tx!("the stated density"), "density", "kg/m3", "kg/m3"),
            Role::StatedGrossMass => (
                tx!("the stated calorific value"),
                "calorific_mass",
                "MJ/kg",
                "MJ/kg",
            ),
            Role::StatedEnergy => (tx!("the stated energy"), "energy", "MJ", "MMBtu"),
        };
        Use {
            what,
            quantity,
            unit,
            example,
        }
    }
}

/// One column that a step reads: what for, the place of its unit in the registry, or in
/// SHARE_UNITS for a share, and the place of a share's component in the density data.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Read {
    pub role: Role,
    pub unit: usize,
    pub component: usize,
}

/// The unit an LNG step may give its energies in (LNG_ENERGY_UNITS).
pub const ENERGY_UNITS: [&str; 4] = ["MMBtu", "GJ", "kWh", "MWh"];

/// What the energy of the displaced gas comes from: nothing, a column, or its temperature and
/// pressure, taken as methane or in equilibrium with the LNG and metered at a temperature in °C.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Vapour {
    None,
    Stated,
    Methane(f64),
    Equilibrium(f64),
}

/// The settings of a step besides its columns.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Settings {
    pub loading: bool,
    /// The combustion temperature in °C.
    pub combustion: f64,
    /// The most that a composition's total may differ from 100 %, in mol%; none without one.
    pub tolerance: Option<f64>,
    /// The place in ENERGY_UNITS of the unit of the energies.
    pub energy_unit: usize,
    pub vapour: Vapour,
}

/// What an LNG step may calculate for each cargo, in the order a form lists it (LNG_OUTPUTS).
pub const OUTPUTS: [&str; 11] = [
    "delivered_energy",
    "energy_deviation",
    "energy_difference",
    "density",
    "density_deviation",
    "gross_mass",
    "gross_mass_deviation",
    "volume",
    "mass",
    "lng_energy",
    "vapour_energy",
];

/// Why a cargo has no energy delivered (LngGapReason), with what a summary says of the first one.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Gap {
    /// The column, by its place among those read, that has no value.
    Missing(usize),
    /// The column whose value cannot be, and the value in its unit.
    Impossible(usize, f64),
    /// The volume does not change the way of the transfer: its change, in m³.
    Direction(f64),
    /// The components do not add up to 100 %: what they add up to, in mol%.
    Outside(f64),
    /// A limit of the density method, by its place in LIMITS, and the value outside it.
    Limits(usize, f64),
}

/// The reasons of a gap, in the order a summary lists them.
pub const REASONS: [&str; 5] = ["missing", "impossible", "direction", "outside", "limits"];

impl Gap {
    /// The place of its reason in REASONS.
    pub fn reason(self) -> usize {
        match self {
            Gap::Missing(_) => 0,
            Gap::Impossible(..) => 1,
            Gap::Direction(_) => 2,
            Gap::Outside(_) => 3,
            Gap::Limits(..) => 4,
        }
    }

    fn detail(self) -> Option<usize> {
        match self {
            Gap::Missing(at) | Gap::Impossible(at, _) | Gap::Limits(at, _) => Some(at),
            Gap::Direction(_) | Gap::Outside(_) => None,
        }
    }

    fn value(self) -> Option<f64> {
        match self {
            Gap::Missing(_) => None,
            Gap::Impossible(_, x) | Gap::Direction(x) | Gap::Outside(x) | Gap::Limits(_, x) => {
                Some(x)
            }
        }
    }

    /// The gap that these three say; None for a reason that is not one of REASONS.
    fn of(reason: usize, detail: usize, value: f64) -> Option<Gap> {
        Some(match reason {
            0 => Gap::Missing(detail),
            1 => Gap::Impossible(detail, value),
            2 => Gap::Direction(value),
            3 => Gap::Outside(value),
            4 => Gap::Limits(detail, value),
            _ => return None,
        })
    }
}

/// What one cargo gives (LngValues): every value that can be calculated from what it has, and why
/// it has no energy delivered.
#[derive(Clone, Debug, PartialEq)]
pub struct Cargo {
    /// In the order of OUTPUTS.
    pub values: [Option<f64>; OUTPUTS.len()],
    pub gap: Option<Gap>,
    /// The empty cells of the composition, each read as none of its component.
    pub blanks: usize,
    /// True when the step reads an energy of gas to the engine room and the cargo has none.
    pub no_engine_room: bool,
    /// The stated energy, in the step's unit.
    pub stated: Option<f64>,
}

fn positive(x: f64) -> bool {
    x > 0.0
}

fn not_negative(x: f64) -> bool {
    x >= 0.0
}

fn any(_: f64) -> bool {
    true
}

fn finite(x: Option<f64>) -> Option<f64> {
    x.filter(|x| x.is_finite())
}

/// By how much one value differs from another, in % of it.
fn deviation(of: Option<f64>, from: Option<f64>) -> Option<f64> {
    let (of, from) = (of?, from?);
    Some(((of - from) / from) * 100.0)
}

/// A column by its place among those read, and the conversion of its values to the unit they are
/// calculated in.
struct Column {
    at: usize,
    method: Method,
}

/// One row being calculated: its cells, and the first thing that keeps it from having an energy.
struct Reading<'a> {
    cells: &'a [Option<f64>],
    gap: Option<Gap>,
}

impl Reading<'_> {
    fn lacks(&mut self, gap: Gap) {
        self.gap.get_or_insert(gap);
    }

    /// The value of a column in the unit it is calculated in, or None when it has none that `holds`
    /// allows; one past the largest number in that unit is not a value either.
    fn value(&mut self, c: &Column, holds: fn(f64) -> bool) -> Option<f64> {
        let Some(raw) = self.cells[c.at] else {
            self.lacks(Gap::Missing(c.at));
            return None;
        };
        let x = c.method.apply(raw);
        if x.is_finite() && holds(x) {
            return Some(x);
        }
        self.lacks(Gap::Impossible(c.at, raw));
        None
    }
}

enum Volume {
    Transferred(Column),
    /// The volumes on board before and after the transfer.
    Surveyed(Column, Column),
}

enum Quality {
    Composed {
        calculator: Box<Calculator>,
        /// The place of each component's column, and that of its unit in SHARE_UNITS.
        sources: Vec<(usize, usize)>,
        temperature: Column,
    },
    Stated {
        density: Column,
        gross_mass: Column,
    },
}

enum Displaced {
    None,
    Stated(Column),
    State {
        temperature: Column,
        pressure: Column,
        atmosphere: Option<Column>,
        calculator: Box<VapourCalculator>,
        /// The calorific value of methane, which no LNG changes; None for a gas in equilibrium.
        methane: Option<f64>,
    },
}

/// Calculates the cargoes of one step (lngPlanFor's row).
pub struct Cargoes {
    loading: bool,
    volume: Volume,
    quality: Quality,
    displaced: Displaced,
    engine_room: Option<Column>,
    stated_density: Option<Column>,
    stated_gross_mass: Option<Column>,
    /// Taken to the step's unit at once, so one stated in that unit stays as it is.
    stated_energy: Option<Column>,
    /// Megajoules to the step's unit.
    to_unit: Method,
}

fn incomplete() -> crate::error::EngineError {
    crate::error::EngineError::internal(tx!("The LNG step lacks a column that it needs."))
}

impl Cargoes {
    /// `reads` are the columns of the step, whose cells a row gives in the same order.
    pub fn new(settings: &Settings, reads: &[Read]) -> Result<Cargoes> {
        let energy_unit = *ENERGY_UNITS
            .get(settings.energy_unit)
            .ok_or_else(incomplete)?;
        let of = |role: Role| -> Result<Option<Column>> {
            let Some(at) = reads.iter().position(|r| r.role == role) else {
                return Ok(None);
            };
            let from = unit_at(reads[at].unit).ok_or_else(incomplete)?;
            let to = match role {
                Role::StatedEnergy => energy_unit,
                // A gauge pressure stays one until the atmospheric pressure is added.
                Role::VapourPressure if from.quantity == "pressure_gauge" => "kPag",
                _ => role.reads().unit,
            };
            let method = conversion_method(&from.code, to)?;
            Ok(Some(Column { at, method }))
        };
        let need = |role: Role| of(role)?.ok_or_else(incomplete);
        let volume = match of(Role::Transferred)? {
            Some(c) => Volume::Transferred(c),
            None => Volume::Surveyed(need(Role::Before)?, need(Role::After)?),
        };
        let shares: Vec<usize> = (0..reads.len())
            .filter(|&i| reads[i].role == Role::Component)
            .collect();
        let quality = if shares.is_empty() {
            Quality::Stated {
                density: need(Role::Density)?,
                gross_mass: need(Role::GrossMass)?,
            }
        } else {
            let components = shares.iter().map(|&i| reads[i].component).collect();
            let tolerance = settings.tolerance.ok_or_else(incomplete)?;
            let calculator = Calculator::new(components, settings.combustion, tolerance);
            Quality::Composed {
                calculator: Box::new(calculator.ok_or_else(incomplete)?),
                sources: shares.iter().map(|&i| (i, reads[i].unit)).collect(),
                temperature: need(Role::Temperature)?,
            }
        };
        let state = |methane: bool, metering: f64| -> Result<Displaced> {
            let mut calculator = VapourCalculator::new(methane, settings.combustion, metering)
                .ok_or_else(incomplete)?;
            Ok(Displaced::State {
                temperature: need(Role::VapourTemperature)?,
                pressure: need(Role::VapourPressure)?,
                atmosphere: of(Role::Atmosphere)?,
                methane: methane.then(|| calculator.calorific_value(None)),
                calculator: Box::new(calculator),
            })
        };
        Ok(Cargoes {
            loading: settings.loading,
            volume,
            quality,
            displaced: match settings.vapour {
                Vapour::None => Displaced::None,
                Vapour::Stated => Displaced::Stated(need(Role::VapourEnergy)?),
                Vapour::Methane(metering) => state(true, metering)?,
                Vapour::Equilibrium(metering) => state(false, metering)?,
            },
            engine_room: of(Role::EngineRoom)?,
            stated_density: of(Role::StatedDensity)?,
            stated_gross_mass: of(Role::StatedGrossMass)?,
            stated_energy: of(Role::StatedEnergy)?,
            to_unit: conversion_method("MJ", energy_unit)?,
        })
    }

    /// The volume transferred, in m³ (volumeOf).
    fn volume(&self, row: &mut Reading) -> Option<f64> {
        let (before, after) = match &self.volume {
            Volume::Transferred(c) => return row.value(c, positive),
            Volume::Surveyed(before, after) => (before, after),
        };
        let (first, last) = (
            row.value(before, not_negative),
            row.value(after, not_negative),
        );
        let (first, last) = (first?, last?);
        let volume = if self.loading {
            last - first
        } else {
            first - last
        };
        if volume > 0.0 {
            return Some(volume);
        }
        row.lacks(Gap::Direction(last - first));
        None
    }

    /// The energy of the displaced gas, in MJ (vapourOf).
    fn displaced(
        &mut self,
        row: &mut Reading,
        volume: Option<f64>,
        lng: Option<&Lng>,
    ) -> Option<f64> {
        let (temperature, pressure, atmosphere, calculator, methane) = match &mut self.displaced {
            Displaced::None => return Some(0.0),
            Displaced::Stated(c) => return row.value(c, not_negative),
            Displaced::State {
                temperature,
                pressure,
                atmosphere,
                calculator,
                methane,
            } => (temperature, pressure, atmosphere, calculator, methane),
        };
        let kelvin = row.value(temperature, positive);
        let mut kpa = row.value(pressure, if atmosphere.is_none() { positive } else { any });
        if let Some(atmosphere) = atmosphere {
            let air = row.value(atmosphere, positive);
            kpa = kpa.zip(air).map(|(gauge, air)| gauge + air);
            if kpa.is_some_and(|x| !positive(x)) {
                let raw = row.cells[pressure.at].unwrap_or_default();
                row.lacks(Gap::Impossible(pressure.at, raw));
                kpa = None;
            }
        }
        let calorific = match methane {
            Some(value) => Some(*value),
            None => lng.map(|lng| calculator.calorific_value(Some(lng))),
        };
        Some(calculator.energy(volume?, kelvin?, kpa?, calorific?))
    }

    /// The values of the cargo whose cells are `cells`, None for an empty one.
    pub fn row(&mut self, cells: &[Option<f64>]) -> Cargo {
        let mut row = Reading { cells, gap: None };
        let v = self.volume(&mut row);
        let quality = self.quality.row(&mut row);
        let displaced = self.displaced(&mut row, v, quality.lng.as_ref());
        let mut burned = Some(0.0);
        let mut no_engine_room = false;
        if let Some(c) = &self.engine_room {
            no_engine_room = cells[c.at].is_none();
            if !no_engine_room {
                burned = row.value(c, not_negative);
            }
        }
        let in_unit = |megajoules: Option<f64>| megajoules.map(|x| self.to_unit.apply(x));
        let stated = |c: &Option<Column>| {
            let c = c.as_ref()?;
            cells[c.at].map(|raw| c.method.apply(raw))
        };
        let mass = v.zip(quality.density).map(|(v, d)| v * d);
        let liquid = mass.zip(quality.gross_mass).map(|(m, h)| m * h);
        let delivered = liquid
            .zip(displaced)
            .zip(burned)
            .map(|((liquid, displaced), burned)| {
                let net = liquid - displaced;
                if self.loading {
                    net + burned
                } else {
                    net - burned
                }
            });
        let delivered = finite(in_unit(delivered));
        if delivered.is_none() {
            // Past the largest number, when nothing else is wrong.
            row.lacks(Gap::Impossible(0, cells[0].unwrap_or_default()));
        }
        let said = finite(stated(&self.stated_energy));
        let difference = said.zip(delivered).map(|(said, made)| said - made);
        Cargo {
            values: [
                delivered,
                finite(deviation(said, delivered)),
                finite(difference),
                finite(quality.density),
                finite(deviation(stated(&self.stated_density), quality.density)),
                finite(quality.gross_mass),
                finite(deviation(
                    stated(&self.stated_gross_mass),
                    quality.gross_mass,
                )),
                finite(v),
                finite(mass.map(|m| m / 1000.0)),
                finite(in_unit(liquid)),
                finite(in_unit(displaced)),
            ],
            gap: row.gap.filter(|_| delivered.is_none()),
            blanks: quality.blanks,
            no_engine_room,
            stated: said,
        }
    }
}

/// What a cargo's composition, or the columns that state it, give (QualityValues).
struct QualityValues {
    density: Option<f64>,
    gross_mass: Option<f64>,
    /// The LNG itself, when it comes from a composition.
    lng: Option<Lng>,
    blanks: usize,
}

impl Quality {
    fn row(&mut self, row: &mut Reading) -> QualityValues {
        let (calculator, sources, temperature) = match self {
            Quality::Stated {
                density,
                gross_mass,
            } => {
                return QualityValues {
                    density: row.value(density, positive),
                    gross_mass: row.value(gross_mass, positive),
                    lng: None,
                    blanks: 0,
                };
            }
            Quality::Composed {
                calculator,
                sources,
                temperature,
            } => (calculator, sources, temperature),
        };
        let shares: Vec<Option<f64>> = sources
            .iter()
            .map(|&(at, unit)| row.cells[at].map(|x| to_percent(x, unit)))
            .collect();
        let (mut lng, mut blanks) = (None, 0);
        match calculator.row(&shares) {
            LngRow::Calculated(of, empty) => (lng, blanks) = (Some(of), empty),
            LngRow::Empty => row.lacks(Gap::Missing(sources[0].0)),
            LngRow::Negative => {
                let below = shares.iter().position(|x| x.is_some_and(|x| x < 0.0));
                let at = sources[below.unwrap_or_default()].0;
                row.lacks(Gap::Impossible(at, row.cells[at].unwrap_or_default()));
            }
            LngRow::Outside(total) => row.lacks(Gap::Outside(total.min(f64::MAX))),
        }
        let kelvin = row.value(temperature, positive);
        let mut density = None;
        if let Some((lng, kelvin)) = lng.as_ref().zip(kelvin) {
            match lng.outside(kelvin) {
                None => density = Some(lng.density(kelvin)),
                Some((limit, value)) => row.lacks(Gap::Limits(limit, value)),
            }
        }
        QualityValues {
            density,
            gross_mass: lng.as_ref().map(|lng| lng.gross_mass),
            lng,
            blanks,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// tw_lng(loading, combustion, tolerance, energy unit, vapour, metering,
//        [role, unit, component, value]…), all of them doubles

const CONSTANTS: usize = 6;
const PARTS: usize = 4;

/// Where tw_lng's answer for a cargo holds what is not one of its values, after those: one more
/// than the place of the gap's reason, or 0 for none, its column or limit and its value; the empty
/// cells of the composition; 1 when no gas to the engine room is stated, or 0; the stated energy.
const REASON: usize = OUTPUTS.len();
const DETAIL: usize = OUTPUTS.len() + 1;
const VALUE: usize = OUTPUTS.len() + 2;
const BLANKS: usize = OUTPUTS.len() + 3;
const NO_ENGINE_ROOM: usize = OUTPUTS.len() + 4;
const STATED: usize = OUTPUTS.len() + 5;
const ANSWERS: usize = OUTPUTS.len() + 6;

/// Where an answer holds a value: its place in OUTPUTS.
pub fn place_of(output: &str) -> usize {
    OUTPUTS.iter().position(|o| *o == output).unwrap_or(0)
}

impl Settings {
    /// The constants that a call of tw_lng begins with; NaN stands for none.
    pub fn constants(&self) -> [f64; CONSTANTS] {
        let (vapour, metering) = match self.vapour {
            Vapour::None => (0.0, f64::NAN),
            Vapour::Stated => (1.0, f64::NAN),
            Vapour::Methane(metering) => (2.0, metering),
            Vapour::Equilibrium(metering) => (3.0, metering),
        };
        [
            f64::from(u8::from(self.loading)),
            self.combustion,
            self.tolerance.unwrap_or(f64::NAN),
            self.energy_unit as f64,
            vapour,
            metering,
        ]
    }

    fn of(constants: [f64; CONSTANTS]) -> Settings {
        let [loading, combustion, tolerance, energy, vapour, metering] = constants;
        Settings {
            loading: loading == 1.0,
            combustion,
            tolerance: cell(tolerance),
            energy_unit: energy as usize,
            vapour: match vapour as usize {
                0 => Vapour::None,
                1 => Vapour::Stated,
                2 => Vapour::Methane(metering),
                _ => Vapour::Equilibrium(metering),
            },
        }
    }
}

impl Read {
    /// What tw_lng is told of the column before its value.
    pub fn constants(&self) -> [f64; PARTS - 1] {
        let role = ROLES.iter().position(|r| *r == self.role).unwrap_or(0);
        [role as f64, self.unit as f64, self.component as f64]
    }

    fn of(constants: [f64; PARTS - 1]) -> Option<Read> {
        let [role, unit, component] = constants;
        Some(Read {
            role: *ROLES.get(role as usize)?,
            unit: unit as usize,
            component: component as usize,
        })
    }
}

impl Cargo {
    fn answer(&self) -> [Option<f64>; ANSWERS] {
        let mut out = [None; ANSWERS];
        out[..OUTPUTS.len()].copy_from_slice(&self.values);
        out[REASON] = Some(self.gap.map_or(0.0, |g| (g.reason() + 1) as f64));
        out[DETAIL] = self.gap.and_then(Gap::detail).map(|at| at as f64);
        out[VALUE] = self.gap.and_then(Gap::value);
        out[BLANKS] = Some(self.blanks as f64);
        out[NO_ENGINE_ROOM] = Some(f64::from(u8::from(self.no_engine_room)));
        out[STATED] = self.stated;
        out
    }

    /// The SQL of the numbers `read` takes, of an answer that the column `all` holds.
    pub fn columns(all: &str) -> String {
        let places: Vec<String> = (0..ANSWERS)
            .filter(|i| *i >= REASON || *i < 2)
            .map(|i| format!("{all}[{}]", i + 1))
            .collect();
        places.join(", ")
    }

    /// The cargo whose numbers `columns` give, from the column at `from` on; of its values only the
    /// energy delivered and its deviation.
    pub fn read(row: &duckdb::Row, from: usize) -> duckdb::Result<Cargo> {
        let get = |i: usize| row.get::<_, Option<f64>>(from + i);
        let mut values = [None; OUTPUTS.len()];
        (values[0], values[1]) = (get(0)?, get(1)?);
        let number = |i: usize| get(2 + i - REASON).map(Option::unwrap_or_default);
        let reason = number(REASON)? as usize;
        let gap = match reason.checked_sub(1) {
            None => None,
            Some(reason) => Gap::of(reason, number(DETAIL)? as usize, number(VALUE)?),
        };
        Ok(Cargo {
            values,
            gap,
            blanks: number(BLANKS)? as usize,
            no_engine_room: number(NO_ENGINE_ROOM)? == 1.0,
            stated: get(2 + STATED - REASON)?,
        })
    }
}

struct Energy;

impl VArrowScalar for Energy {
    type State = ();

    fn invoke(_: &(), batch: RecordBatch) -> std::result::Result<Arc<dyn Array>, Box<dyn Error>> {
        let columns = numbers(&batch).ok_or("tw_lng takes numbers")?;
        let rows = batch.num_rows();
        if rows == 0 || columns.len() < CONSTANTS + PARTS {
            return Ok(new_null_array(&list_of(ANSWERS), rows));
        }
        // Everything but the cells is a constant of the step, the same in every row.
        let constant = |i: usize| columns[i].value(0);
        let settings = Settings::of(std::array::from_fn(constant));
        let sources: Vec<_> = columns[CONSTANTS..].chunks_exact(PARTS).collect();
        let reads: Vec<Read> = sources
            .iter()
            .map(|c| Read::of(std::array::from_fn(|i| c[i].value(0))))
            .collect::<Option<_>>()
            .ok_or("tw_lng was given a column for nothing")?;
        let mut cargoes = Cargoes::new(&settings, &reads).map_err(|e| e.message)?;
        let mut cells = vec![None; sources.len()];
        Ok(lists(rows, |i| {
            for (to, source) in cells.iter_mut().zip(&sources) {
                *to = cell(source[PARTS - 1].value(i));
            }
            cargoes.row(&cells).answer()
        }))
    }

    fn signatures() -> Vec<ArrowFunctionSignature> {
        let answer = list_of(ANSWERS);
        vec![ArrowFunctionSignature::variadic(DataType::Float64, answer)]
    }
}

pub fn register(conn: &Connection) -> duckdb::Result<()> {
    conn.register_scalar_function::<Energy>("tw_lng")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::units::place_of as unit_place;

    fn read(role: Role, unit: &str) -> Read {
        Read {
            role,
            unit: unit_place(unit).unwrap_or_else(|| panic!("no unit {unit}")),
            component: 0,
        }
    }

    fn share(component: &str) -> Read {
        let of = &crate::lng::data().components;
        Read {
            role: Role::Component,
            unit: 0,
            component: of.iter().position(|c| c.id == component).expect(component),
        }
    }

    const STEP: Settings = Settings {
        loading: false,
        combustion: 15.0,
        tolerance: Some(1.0),
        energy_unit: 0,
        vapour: Vapour::Equilibrium(15.0),
    };

    /// The unloading of the GIIGNL handbook's appendices 10 and 11: 140 000 m³ at 112.38 K.
    fn handbook() -> (Vec<Read>, Vec<Option<f64>>) {
        let reads = [
            read(Role::Before, "m3"),
            read(Role::After, "m3"),
            share("methane"),
            share("ethane"),
            share("propane"),
            share("isobutane"),
            share("n-butane"),
            share("isopentane"),
            share("nitrogen"),
            read(Role::Temperature, "degC"),
            read(Role::VapourTemperature, "degC"),
            read(Role::VapourPressure, "mbar"),
            read(Role::EngineRoom, "MMBtu"),
            read(Role::StatedEnergy, "MMBtu"),
        ];
        let cells = [
            142_000.0,
            2000.0,
            89.235,
            8.267,
            1.313,
            0.167,
            0.277,
            0.011,
            0.73,
            -160.77,
            -130.0,
            1100.0,
            0.0,
            3_276_700.0,
        ];
        (reads.to_vec(), cells.map(Some).to_vec())
    }

    fn cargo(settings: &Settings, reads: &[Read], cells: &[Option<f64>]) -> Cargo {
        let mut cargoes = Cargoes::new(settings, reads).unwrap_or_else(|e| panic!("{}", e.message));
        cargoes.row(cells)
    }

    #[test]
    fn a_cargo_of_the_handbook_comes_out_as_worked_out_apart_from_the_engines() {
        let (reads, cells) = handbook();
        let c = cargo(&STEP, &reads, &cells);
        let text = |output: &str, places: usize| {
            let x = c.values[place_of(output)].unwrap_or_else(|| panic!("no {output}"));
            format!("{x:.places$}")
        };
        assert_eq!(text("volume", 1), "140000.0");
        assert_eq!(text("density", 6), "457.123750");
        assert_eq!(text("gross_mass", 6), "54.171526");
        assert_eq!(text("mass", 4), "63997.3251");
        assert_eq!(text("lng_energy", 4), "3285923.4377");
        assert_eq!(text("vapour_energy", 5), "9220.57028");
        assert_eq!(text("delivered_energy", 4), "3276702.8674");
        assert_eq!(text("energy_difference", 4), "-2.8674");
        assert_eq!(text("energy_deviation", 7), "-0.0000875");
        assert_eq!((c.gap, c.blanks, c.no_engine_room), (None, 0, false));
        assert_eq!(c.values[place_of("density_deviation")], None);
        // The gas taken as methane, and the energy in gigajoules.
        let methane = Settings {
            vapour: Vapour::Methane(15.0),
            energy_unit: 1,
            ..STEP
        };
        let gas = cargo(&methane, &reads, &cells).values[place_of("vapour_energy")];
        // 10 954.8798 MMBtu.
        assert_eq!(gas.map(|x| format!("{x:.3}")), Some("11558.010".into()));
    }

    #[test]
    fn a_cargo_without_a_value_it_needs_says_which() {
        let (reads, cells) = handbook();
        let gap = |change: &[(usize, Option<f64>)]| {
            let mut cells = cells.clone();
            for (at, x) in change {
                cells[*at] = *x;
            }
            cargo(&STEP, &reads, &cells).gap
        };
        assert_eq!(gap(&[]), None);
        assert_eq!(gap(&[(1, None)]), Some(Gap::Missing(1)));
        // The first thing wrong in the order the step reads them.
        assert_eq!(
            gap(&[(1, None), (0, Some(-1.0))]),
            Some(Gap::Impossible(0, -1.0))
        );
        assert_eq!(gap(&[(0, Some(1500.0))]), Some(Gap::Direction(500.0)));
        assert_eq!(gap(&[(8, Some(-0.1))]), Some(Gap::Impossible(8, -0.1)));
        assert_eq!(gap(&[(3, None)]), Some(Gap::Outside(91.733)));
        assert_eq!(gap(&[(9, Some(-158.15))]), Some(Gap::Limits(0, 115.0)));
        assert_eq!(gap(&[(9, Some(-300.0))]), Some(Gap::Impossible(9, -300.0)));
        assert_eq!(gap(&[(11, Some(0.0))]), Some(Gap::Impossible(11, 0.0)));
        assert_eq!(gap(&[(12, Some(-5.0))]), Some(Gap::Impossible(12, -5.0)));
        // One that overflows the unit it is calculated in is named in its own column.
        assert_eq!(gap(&[(12, Some(1e308))]), Some(Gap::Impossible(12, 1e308)));
        assert_eq!(gap(&[(0, Some(1e306))]), Some(Gap::Impossible(0, 1e306)));
        // No gas to the engine room, and no stated energy, are none.
        let mut bare = cells.clone();
        (bare[12], bare[13]) = (None, None);
        let c = cargo(&STEP, &reads, &bare);
        assert_eq!((c.gap, c.no_engine_room, c.stated), (None, true, None));
        assert_eq!(c.values[place_of("energy_deviation")], None);
    }

    #[test]
    fn a_gauge_pressure_has_the_atmosphere_added() {
        let (mut reads, mut cells) = handbook();
        reads[11] = read(Role::VapourPressure, "mbarg");
        reads.push(read(Role::Atmosphere, "mbar"));
        cells[11] = Some(80.0);
        cells.push(Some(1020.0));
        let energy = |cells: &[Option<f64>]| {
            let c = cargo(&STEP, &reads, cells);
            (c.values[place_of("vapour_energy")], c.gap)
        };
        let (x, gap) = energy(&cells);
        assert_eq!(x.map(|x| format!("{x:.5}")), Some("9220.57028".into()));
        assert_eq!(gap, None);
        // A vacuum deeper than the atmosphere cannot be.
        cells[11] = Some(-1020.0);
        assert_eq!(energy(&cells), (None, Some(Gap::Impossible(11, -1020.0))));
    }

    #[test]
    fn a_stated_quality_and_gas_need_no_composition() {
        // ISO 6578:1991 has 1 153.0 × 10⁶ MJ for this cargo, which is 320 283.5 MWh.
        let settings = Settings {
            loading: true,
            tolerance: None,
            energy_unit: 3,
            vapour: Vapour::Stated,
            ..STEP
        };
        let reads = [
            read(Role::Transferred, "m3"),
            read(Role::Density, "kg/m3"),
            read(Role::GrossMass, "MJ/kg"),
            read(Role::VapourEnergy, "GJ"),
        ];
        let cells = [45_550.0, 468.3, 54.216, 3464.4].map(Some);
        let energy = cargo(&settings, &reads, &cells).values[0];
        assert_eq!(
            energy.map(|x| format!("{x:.4}")),
            Some("320283.5056".into())
        );
        // Without the column of the gas the step is not whole.
        assert!(Cargoes::new(&settings, &reads[..3]).is_err());
        assert!(Cargoes::new(&STEP, &reads[..3]).is_err());
    }

    #[test]
    fn the_function_answers_from_sql_as_the_calculation_does() {
        let conn = Connection::open_in_memory().expect("DuckDB");
        register(&conn).expect("tw_lng");
        let (reads, cells) = handbook();
        let ask = |cells: &[Option<f64>]| -> Cargo {
            let number = |x: f64| format!("'{x:?}'::DOUBLE");
            let mut args: Vec<String> = STEP.constants().map(number).to_vec();
            for (read, cell) in reads.iter().zip(cells) {
                args.extend(read.constants().map(number));
                args.push(number(cell.unwrap_or(f64::NAN)));
            }
            let sql = format!(
                "SELECT {} FROM (SELECT tw_lng({}) AS a)",
                Cargo::columns("a"),
                args.join(", ")
            );
            conn.query_row(&sql, [], |r| Cargo::read(r, 0))
                .expect("tw_lng answers")
        };
        let whole = cargo(&STEP, &reads, &cells);
        let read = ask(&cells);
        assert_eq!(read.values[..2], whole.values[..2]);
        assert_eq!((read.gap, read.stated), (None, Some(3_276_700.0)));
        for change in [
            (1, None),
            (0, Some(1500.0)),
            (8, Some(-0.1)),
            (9, Some(-120.0)),
        ] {
            let mut cells = cells.clone();
            cells[change.0] = change.1;
            assert_eq!(ask(&cells).gap, cargo(&STEP, &reads, &cells).gap);
        }
    }
}
