//! Emissions of LNG cargoes (SAD decision D-57), as the TypeScript src/steps/emissions.ts: columns
//! of what the chain and the voyage of the cargo in each row emitted, added up from the sources a
//! step names. What the ship burned becomes CO₂, methane and nitrous oxide by the factors of a
//! regulation (emission_data.rs). What a stage before the loading emitted is as its source states
//! it: an amount, or a figure for each unit of energy, which is taken to the cargo by the energy
//! that left the stage or that was delivered. A working step, as a calculation is. Nothing is
//! filled in. The checks run in the same order with the same messages; the rows are calculated by
//! emissions.rs.

use crate::canonical::canonical_number;
use crate::columns::{NumberColumns, Use, holds_text, unit_of};
use crate::emission_data::{self as data, Factors, Potentials};
use crate::emissions::{
    Argument, Counted, From, Gap, Gas, OUTPUTS, Per, Place, REASONS, Settings, Source, What,
    calculated_in, gained, share_of,
};
use crate::error::{EngineError, Result, Text, chain_texts};
use crate::gas_step::{calculated_column, check_added, listed};
use crate::import::quote_ident;
use crate::resample::js_json;
use crate::steps::{
    Below, Derived, StageColumn, conversion_method, derived_id, double, find_column,
};
use crate::tx;
use crate::units::{all_units, get_unit, js_trim, place_of, quantity_text};
use duckdb::Connection;
use serde_json::{Map, Value, json};

/// The most sources one step adds up (MAX_EMISSION_SOURCES).
const MAX_SOURCES: usize = 50;
/// The longest note of a source, in characters (MAX_EMISSION_NOTE).
const MAX_NOTE: usize = 200;
/// The most CO₂ a tonne of any fuel gives, in tonnes: pure carbon gives 44/12 (MOST_CO2_PER_FUEL).
const MOST_CO2: f64 = 3.67;

/// The stages whose shrinkage factor a step may give, in the order of the chain.
const SHRINKING: [(Place, &str); 2] = [
    (Place::Transmission, "transmission"),
    (Place::Liquefaction, "liquefaction"),
];

/// What the step needs: its columns, that of the energy delivered first, and the settings of its
/// calculation (EmissionPlan).
pub struct Plan {
    pub reads: Vec<StageColumn>,
    pub settings: Settings,
}

fn invalid(message: impl Into<Text>, fix: impl Into<Text>) -> EngineError {
    EngineError::invalid(message, fix)
}

/// The column ID of an emissions step's column (emissionColumnId): the column of the energy
/// delivered, and its name.
pub fn column_id(energy: &str, name: &str) -> String {
    derived_id(energy, &format!("emissions_{name}"))
}

/// Where each column is in a step, in the order the step reads them (emissionColumns).
fn places(step: &Value) -> Vec<String> {
    let mut out: Vec<String> = [
        "/delivered/energy",
        "/delivered/mass",
        "/loaded",
        "/shrinkage/transmission/column",
        "/shrinkage/liquefaction/column",
    ]
    .map(String::from)
    .to_vec();
    let sources = step["sources"].as_array().map_or(0, Vec::len);
    out.extend((0..sources).map(|i| format!("/sources/{i}/from/column")));
    out
}

/// The columns a step reads, in the order it reads them: that of the energy delivered first
/// (emissionColumns).
pub fn columns(step: &Value) -> Vec<String> {
    let places = places(step);
    let ids = places.iter().filter_map(|p| step.pointer(p)?.as_str());
    ids.map(String::from).collect()
}

/// The step with each of its columns taken to another (mapEmissionColumns).
pub fn map_columns(step: &Value, f: &dyn Fn(&str) -> String) -> Value {
    let mut out = step.clone();
    for place in places(step) {
        if let Some(Value::String(id)) = out.pointer_mut(&place) {
            *id = f(id);
        }
    }
    out
}

/// The values a step calculates, each with the name of its column.
pub fn outputs(step: &Value) -> Vec<(&str, &str)> {
    step["columns"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| Some((c["output"].as_str()?, js_trim(c["name"].as_str()?))))
        .collect()
}

/// The first column it reads, and the ID of the first one it adds: what a preview shows.
pub fn first_of(step: &Value) -> (String, String) {
    let first = columns(step).into_iter().next().unwrap_or_default();
    let name = outputs(step).first().map_or("", |(_, name)| name);
    let id = column_id(&first, name);
    (first, id)
}

/// A name of the register of factors as a part of a message: its own template, so a translation has
/// it (named).
fn named(name: &str) -> Text {
    Text::fixed(name)
}

fn nothing_named(n: usize) -> EngineError {
    invalid(
        tx!("Source {} does not say what was burned or emitted.", n),
        tx!("Choose a listed fuel or gas."),
    )
}

/// Refuses what a source says of a fuel: where it burned, the share that left unburned and the CO₂
/// it gives (requireFuel).
fn require_fuel(x: &Value, place: Place, n: usize) -> Result<()> {
    let fuel = x["fuel"].as_str().and_then(data::fuel);
    let fuel = fuel.ok_or_else(|| nothing_named(n))?;
    if !place.of_ship() {
        return Err(invalid(
            tx!(
                "Source {} is {}, which is counted for a voyage and not for {}.",
                n,
                named(&fuel.name),
                place.text()
            ),
            tx!("Give what the stage emitted, or choose a voyage."),
        ));
    }
    if x.get("per").is_some() {
        return Err(invalid(
            tx!(
                "Source {} is {}, which is given by its mass and not for a unit of energy.",
                n,
                named(&fuel.name)
            ),
            tx!("Leave the energy out."),
        ));
    }
    let slip = x.get("slip");
    if slip.is_some() && !fuel.slips {
        return Err(invalid(
            tx!(
                "Source {} gives the share of {} that leaves unburned, which is counted only for LNG.",
                n,
                named(&fuel.name)
            ),
            tx!("Leave the share out."),
        ));
    }
    let within = |v: &Value| v.as_f64().is_some_and(|s| (0.0..=100.0).contains(&s));
    if slip.is_some_and(|v| !within(v)) {
        return Err(invalid(
            tx!(
                "The share of source {} that leaves unburned is given as {}, which is not a number from 0 to 100.",
                n,
                js_json(slip)
            ),
            tx!("Type it in % of the mass of the fuel."),
        ));
    }
    let co2 = x.get("co2");
    let possible = |v: &Value| v.as_f64().is_some_and(|c| c > 0.0 && c <= MOST_CO2);
    if co2.is_some_and(|v| !possible(v)) {
        return Err(invalid(
            tx!(
                "The CO₂ of source {} is given as {} t for each tonne of fuel, which is not a number above 0 and up to {}, what pure carbon gives.",
                n,
                js_json(co2),
                canonical_number(MOST_CO2)
            ),
            tx!("Type the tonnes of CO₂ that a tonne of the fuel gives when it burns."),
        ));
    }
    Ok(())
}

/// Refuses what a source says of a gas: for which energy it is (requireGas).
fn require_gas(x: &Value, place: Place, n: usize) -> Result<()> {
    let gas = Gas::named(x["gas"].as_str()).ok_or_else(|| nothing_named(n))?;
    if x.get("slip").is_some() || x.get("co2").is_some() {
        return Err(invalid(
            tx!(
                "Source {} is {} and not a fuel, so it has no share that leaves unburned and no CO₂ factor.",
                n,
                gas.text()
            ),
            tx!("Leave both out."),
        ));
    }
    let Some(per) = x.get("per") else {
        return Ok(());
    };
    if per != "leaving" && per != "delivered" {
        return Err(invalid(
            tx!("Source {} does not say for which energy it is.", n),
            tx!("Choose the energy that left the stage or the energy delivered."),
        ));
    }
    if per == "leaving" && place.of_ship() {
        return Err(invalid(
            tx!(
                "Source {} is for the energy that left a stage, and {} is counted by the energy delivered.",
                n,
                place.text()
            ),
            tx!("Give the figure for the energy delivered."),
        ));
    }
    Ok(())
}

/// Refuses a source of the wrong shape, or one that gives what cannot be (requireSource).
fn require_source(x: &Value, n: usize) -> Result<()> {
    let Some(place) = Place::named(x["place"].as_str()) else {
        return Err(invalid(
            tx!("Source {} does not say where it was burned or emitted.", n),
            tx!("Choose a stage of the chain or a voyage."),
        ));
    };
    match (x.get("fuel"), x.get("gas")) {
        (Some(_), None) => require_fuel(x, place, n)?,
        (None, Some(_)) => require_gas(x, place, n)?,
        _ => return Err(nothing_named(n)),
    }
    let from = &x["from"];
    let column = holds_text(from, &["column"], &["value", "unit"]);
    let value = from.get("value");
    if !column && !(holds_text(from, &["unit"], &["column"]) && value.is_some()) {
        return Err(invalid(
            tx!("Source {} does not say how much it was.", n),
            tx!("Choose a column, or type an amount and its unit."),
        ));
    }
    if !column && !value.and_then(Value::as_f64).is_some_and(|v| v >= 0.0) {
        return Err(invalid(
            tx!(
                "Source {} is given as {}, which is not a number of zero or more.",
                n,
                js_json(value)
            ),
            tx!("Type what was burned or emitted. Credits and offsets are not a part of it."),
        ));
    }
    if !matches!(x["data"].as_str(), Some("primary" | "secondary")) {
        return Err(invalid(
            tx!(
                "Source {} does not say whether its data are primary or secondary.",
                n
            ),
            tx!(
                "Choose primary for data of the chain of these cargoes, and secondary for those of an industry, a region or a typical stage."
            ),
        ));
    }
    if x.get("blank").is_some_and(|b| b != "none" || !column) {
        return Err(invalid(
            tx!(
                "Source {} says of an empty cell something other than that it means none, or has no column.",
                n
            ),
            tx!("Leave it out, or say that an empty cell of its column means none."),
        ));
    }
    let whole = |note: &Value| {
        note.as_str()
            .is_some_and(|t| !js_trim(t).is_empty() && t.chars().count() <= MAX_NOTE)
    };
    if x.get("note").is_some_and(|note| !whole(note)) {
        return Err(invalid(
            tx!(
                "The note of source {} is not a text of 1 to {} characters.",
                n,
                MAX_NOTE
            ),
            tx!("Shorten it, or leave it out."),
        ));
    }
    Ok(())
}

/// The place of a source that was checked.
fn place_in(x: &Value) -> Place {
    Place::named(x["place"].as_str()).unwrap_or(Place::Voyage)
}

/// Refuses sources that would count something twice, or methane of a figure that is not given
/// (requireNoneTwice).
fn require_none_twice(sources: &[Value]) -> Result<()> {
    let before = sources
        .iter()
        .map(place_in)
        .find(|p| *p != Place::BeforeLoading && !p.of_ship());
    if let Some(before) = before
        && sources.iter().any(|x| place_in(x) == Place::BeforeLoading)
    {
        return Err(invalid(
            tx!(
                "The step gives {} as one figure and {} by itself, which would count it twice.",
                Place::BeforeLoading.text(),
                before.text()
            ),
            tx!("Leave one of the two out."),
        ));
    }
    for (i, x) in sources.iter().enumerate() {
        let stated = |y: &Value| y["gas"] == "co2e" && y["place"] == x["place"];
        if x["gas"] != "ch4_of_co2e" || sources.iter().any(stated) {
            continue;
        }
        return Err(invalid(
            tx!(
                "Source {} is methane that a CO₂ equivalent already holds, and the step gives no CO₂ equivalent for {}.",
                i + 1,
                place_in(x).text()
            ),
            tx!("Give the CO₂ equivalent of the same place, or choose methane that is added."),
        ));
    }
    Ok(())
}

/// Whether a figure for the energy leaving a place is carried through a stage (stagesAfter).
fn carried_through(place: Place, stage: Place) -> bool {
    place == Place::Production || (place == Place::Transmission && stage == Place::Liquefaction)
}

/// Refuses a shrinkage factor that cannot be, one that a source needs and is not given, and one
/// that none needs (requireShrinkage).
fn require_shrinkage(step: &Value, sources: &[Value]) -> Result<()> {
    let given = step.get("shrinkage");
    if given.is_some_and(|g| !g.is_object()) {
        return Err(invalid(
            tx!("The shrinkage factors are not given stage by stage."),
            tx!("Give those of the transmission and the liquefaction, or leave them out."),
        ));
    }
    let leaves = |x: &Value| x["per"] == "leaving";
    for (stage, key) in SHRINKING {
        let needs = sources
            .iter()
            .position(|x| leaves(x) && carried_through(place_in(x), stage));
        let Some(factor) = given.and_then(|g| g.get(key)) else {
            let Some(at) = needs else { continue };
            return Err(invalid(
                tx!(
                    "Source {} is for the energy that left {}, and the step does not say how much of it {} used up.",
                    at + 1,
                    place_in(&sources[at]).text(),
                    stage.text()
                ),
                tx!(
                    "Give the shrinkage factor of that stage: the energy that goes into it for each unit that leaves it, 1 when it uses none."
                ),
            ));
        };
        if !holds_text(factor, &["column"], &["value"]) {
            let value = factor
                .get("value")
                .filter(|_| factor.get("column").is_none());
            if !value.and_then(Value::as_f64).is_some_and(|v| v >= 1.0) {
                return Err(invalid(
                    tx!(
                        "The shrinkage factor of {} is given as {}, which is not a number of 1 or more.",
                        stage.text(),
                        js_json(value)
                    ),
                    tx!(
                        "Type the energy that goes into the stage for each unit that leaves it, such as 1.08, or choose its column."
                    ),
                ));
            }
        }
        if needs.is_none() {
            return Err(invalid(
                tx!(
                    "The step gives the shrinkage factor of {}, and no source is for the energy that left a stage before it.",
                    stage.text()
                ),
                tx!("Leave the factor out."),
            ));
        }
    }
    if let Some(at) = sources.iter().position(leaves)
        && step.get("loaded").is_none()
    {
        return Err(invalid(
            tx!(
                "Source {} is for the energy that left {}, and the step does not say how much energy was loaded.",
                at + 1,
                place_in(&sources[at]).text()
            ),
            tx!(
                "Choose the column of the energy loaded, or give the figure for the energy delivered."
            ),
        ));
    }
    Ok(())
}

/// Refuses a table of factors or warming potentials that are not listed, needed and not given, or
/// given and not needed (requireFactors).
fn require_factors(step: &Value, sources: &[Value]) -> Result<()> {
    let fuel = sources.iter().any(|x| x.get("fuel").is_some());
    let table = step["factors"].as_str().and_then(data::table);
    if fuel && table.is_none() {
        return Err(invalid(
            tx!("The step names a fuel, and no listed table of emission factors."),
            tx!("Choose the table whose factors the statement is to follow."),
        ));
    }
    if !fuel && step.get("factors").is_some() {
        return Err(invalid(
            tx!(
                "The step names a table of emission factors, and no fuel that it would be used for."
            ),
            tx!("Leave the table out."),
        ));
    }
    let given = step.get("potentials");
    let warms = |x: &Value| matches!(x["gas"].as_str(), Some("ch4" | "n2o"));
    if !fuel && !sources.iter().any(warms) {
        if given.is_none() {
            return Ok(());
        }
        return Err(invalid(
            tx!(
                "The step gives warming potentials, and no fuel, methane or nitrous oxide that they would be used for."
            ),
            tx!("Leave them out."),
        ));
    }
    let of_a_set = |p: &&Value| p.get("ch4").is_none() && p.get("n2o").is_none();
    let listed = given.filter(of_a_set).and_then(|p| p["set"].as_str());
    if listed.and_then(data::potential_set).is_some() {
        return Ok(());
    }
    let Some(typed) = given.filter(|p| p.is_object() && p.get("set").is_none()) else {
        return Err(invalid(
            tx!("The step does not say how much methane and nitrous oxide warm compared with CO₂."),
            tx!("Choose a listed set of warming potentials, or type both."),
        ));
    };
    for (gas, key) in [(Gas::Ch4, "ch4"), (Gas::N2o, "n2o")] {
        let value = typed.get(key);
        if value.and_then(Value::as_f64).is_some_and(|v| v > 0.0) {
            continue;
        }
        return Err(invalid(
            tx!(
                "The warming potential of {} is given as {}, which is not a number above zero.",
                gas.text(),
                js_json(value)
            ),
            tx!("Type how many tonnes of CO₂ warm as much as a tonne of the gas does."),
        ));
    }
    Ok(())
}

fn energy_delivered() -> Text {
    tx!("the energy delivered")
}

fn lng_delivered() -> Text {
    tx!("the LNG delivered")
}

fn energy_loaded() -> Text {
    tx!("the energy loaded")
}

/// Checks that the settings have the shape of an emissions step's (requireSettings); a step may
/// come from anywhere. Gives its sources.
fn require_settings(step: &Value) -> Result<&Vec<Value>> {
    let delivered = &step["delivered"];
    if !holds_text(delivered, &["energy"], &[]) {
        return Err(invalid(
            tx!(
                "The step does not say which column holds {}.",
                energy_delivered()
            ),
            tx!("Choose the column of the energy delivered by gross calorific value."),
        ));
    }
    for (id, what) in [
        (delivered.get("mass"), lng_delivered()),
        (step.get("loaded"), energy_loaded()),
    ] {
        if id.is_some_and(|id| !id.is_string()) {
            return Err(invalid(
                tx!("The step does not say which column holds {}.", what),
                tx!("Choose a column, or leave it out."),
            ));
        }
    }
    let Some(sources) = step["sources"].as_array().filter(|s| !s.is_empty()) else {
        return Err(invalid(
            tx!("The step names nothing that was burned or emitted."),
            tx!("Give at least one source: a fuel the ship burned, or what a stage emitted."),
        ));
    };
    if sources.len() > MAX_SOURCES {
        return Err(invalid(
            tx!(
                "The step names {} sources, more than {}.",
                sources.len(),
                MAX_SOURCES
            ),
            tx!("Add some of them up first, such as in a calculated column."),
        ));
    }
    for (i, x) in sources.iter().enumerate() {
        require_source(x, i + 1)?;
    }
    require_none_twice(sources)?;
    require_shrinkage(step, sources)?;
    require_factors(step, sources)?;
    Ok(sources)
}

/// The quantities a source may be in (quantitiesOf): those of an amount for each cargo, or those
/// for each unit of energy.
fn quantities_of(x: &Value, per: bool) -> &'static [&'static str] {
    match (x["gas"].as_str(), per) {
        (None, false) => &["mass"],
        (None, true) => &[],
        (Some("co2e"), false) => &["mass_co2e", "mass"],
        (Some("co2e"), true) => &["co2e_per_energy", "mass_per_energy"],
        (Some(_), false) => &["mass"],
        (Some(_), true) => &["mass_per_energy"],
    }
}

/// Refuses an amount whose unit does not go with what its source says (amountMethod).
fn require_amount(x: &Value, n: usize, unit: &str) -> Result<()> {
    let quantity = get_unit(unit).map_or("", |u| u.quantity.as_str());
    let (amounts, for_energy) = (quantities_of(x, false), quantities_of(x, true));
    let per = x.get("per").is_some();
    if (if per { for_energy } else { amounts }).contains(&quantity) {
        return Ok(());
    }
    if per && amounts.contains(&quantity) {
        return Err(invalid(
            tx!(
                "Source {} is in {}, an amount for each cargo, and says for which energy it is.",
                n,
                unit
            ),
            tx!("Leave the energy out, or give a figure for each unit of energy."),
        ));
    }
    if for_energy.contains(&quantity) {
        return Err(invalid(
            tx!(
                "Source {} is in {}, for each unit of energy, and does not say for which energy.",
                n,
                unit
            ),
            tx!(
                "Say whether it is for the energy that left the stage or for the energy delivered."
            ),
        ));
    }
    let quantities = [amounts, for_energy].concat();
    let units: Vec<&str> = quantities
        .iter()
        .flat_map(|q| all_units().filter(move |u| u.quantity == *q))
        .map(|u| u.code.as_str())
        .collect();
    let named: Vec<Text> = quantities.iter().map(|q| quantity_text(q)).collect();
    Err(invalid(
        tx!(
            "Source {} is in {}, which is not a unit of {}.",
            n,
            unit,
            chain_texts(&named, " or ")
        ),
        tx!(
            "Give it in {}, or correct its unit first.",
            units.join(", ")
        ),
    ))
}

/// Reads the columns of a step one after another, each checked against what it is read for
/// (Columns).
struct Columns<'a> {
    named: NumberColumns<'a>,
    reads: Vec<StageColumn>,
}

impl<'a> Columns<'a> {
    /// Keeps a column of numbers, whose values are in `unit`.
    fn add(&mut self, column: &StageColumn, unit: &str) -> From {
        self.reads.push(column.clone());
        From::Column {
            at: self.reads.len() - 1,
            unit: place_of(unit).unwrap_or_default(),
        }
    }

    fn read(
        &mut self,
        id: &Value,
        what: Text,
        quantity: &'static str,
        unit: &'static str,
    ) -> Result<From> {
        let of = Use {
            what,
            quantity,
            unit,
            example: unit,
        };
        let column = self.named.source(id.as_str().unwrap_or_default(), &of)?;
        let from = column.schema["unit"]["value"].as_str().unwrap_or(unit);
        Ok(self.add(column, from))
    }

    /// A shrinkage factor: a ratio, which most tables give without a unit.
    fn ratio(&mut self, factor: &Value, stage: Place) -> Result<From> {
        if let Some(value) = factor["value"].as_f64() {
            return Ok(From::Typed(value));
        }
        let what = tx!("the shrinkage factor of {}", stage.text());
        let id = factor["column"].as_str().unwrap_or_default();
        let column = self.named.number(id, &what)?;
        let unit = column.schema["unit"]["value"]
            .as_str()
            .unwrap_or("fraction");
        if get_unit(unit).is_none_or(|u| u.quantity != "fraction") {
            return Err(invalid(
                tx!(
                    "{} is in {}, and {} is a ratio without a unit.",
                    column.name(),
                    unit,
                    what
                ),
                tx!("Choose a column without a unit, or correct its unit first."),
            ));
        }
        Ok(self.add(column, unit))
    }

    fn amount(&mut self, x: &Value, n: usize) -> Result<From> {
        let from = &x["from"];
        if let Some(value) = from["value"].as_f64() {
            let unit = from["unit"].as_str().unwrap_or_default();
            let Some(of) = get_unit(unit) else {
                return Err(invalid(
                    tx!("There is no unit {} in the unit registry.", unit),
                    tx!("Choose a listed unit."),
                ));
            };
            require_amount(x, n, unit)?;
            let to = calculated_in(&of.quantity).unwrap_or_default();
            return Ok(From::Typed(conversion_method(unit, to)?.apply(value)));
        }
        let what = tx!("the amount of source {}", n);
        let id = from["column"].as_str().unwrap_or_default();
        let column = self.named.number(id, &what)?;
        let unit = unit_of(column, &what, "t")?;
        require_amount(x, n, unit)?;
        Ok(self.add(column, unit))
    }
}

/// The factors of a fuel by the step's table, with the share and the CO₂ factor it gives itself.
fn factors_of(step: &Value, x: &Value) -> Option<Factors> {
    let table = data::table(step["factors"].as_str()?)?;
    let mut factors = table.of(x["fuel"].as_str()?)?;
    if let Some(slip) = x["slip"].as_f64() {
        factors.slip = slip;
    }
    if let Some(co2) = x["co2"].as_f64() {
        factors.co2 = co2;
    }
    Some(factors)
}

/// The warming potentials a step gives or names; none when no source needs them, and then no value
/// does.
fn potentials_of(step: &Value) -> Potentials {
    let given = &step["potentials"];
    if let Some(set) = given["set"].as_str().and_then(data::potential_set) {
        return set.potentials;
    }
    Potentials {
        ch4: given["ch4"].as_f64().unwrap_or_default(),
        n2o: given["n2o"].as_f64().unwrap_or_default(),
    }
}

/// Checks an emissions step against the working view so far (emissionPlanFor).
pub fn plan(step: &Value, cols: &[StageColumn]) -> Result<Plan> {
    let listed = require_settings(step)?;
    let mut columns = Columns {
        named: NumberColumns::new(cols),
        reads: Vec::new(),
    };
    let delivered = &step["delivered"];
    let energy = columns.read(&delivered["energy"], energy_delivered(), "energy", "MMBtu")?;
    let mass = match delivered.get("mass") {
        Some(id) => Some(columns.read(id, lng_delivered(), "mass", "t")?),
        None => None,
    };
    let loaded = match step.get("loaded") {
        Some(id) => Some(columns.read(id, energy_loaded(), "energy", "MMBtu")?),
        None => None,
    };
    let mut factors = [None; 2];
    for (to, (stage, key)) in factors.iter_mut().zip(SHRINKING) {
        if let Some(factor) = step["shrinkage"].get(key) {
            *to = Some(columns.ratio(factor, stage)?);
        }
    }
    let [transmission, liquefaction] = factors;
    let mut sources = Vec::new();
    for (i, x) in listed.iter().enumerate() {
        let from = columns.amount(x, i + 1)?;
        let gas = Gas::named(x["gas"].as_str()).map(What::Gas);
        let fuel = factors_of(step, x).map(What::Fuel);
        sources.push(Source {
            place: place_in(x),
            what: gas.or(fuel).ok_or_else(|| nothing_named(i + 1))?,
            per: match x["per"].as_str() {
                None => Per::Cargo,
                Some("leaving") => Per::Leaving,
                Some(_) => Per::Delivered,
            },
            blank: x["blank"] == "none",
            secondary: x["data"] == "secondary",
            from,
        });
    }
    check_outputs(step, cols, columns.reads[0].id())?;
    // As the working view has them, in the order of their places (emissionColumns).
    for id in self::columns(step) {
        find_column(cols, &id)?;
    }
    Ok(Plan {
        reads: columns.reads,
        settings: Settings {
            energy,
            mass,
            loaded,
            transmission,
            liquefaction,
            sources,
            potentials: potentials_of(step),
        },
    })
}

/// Whether sources say how much methane there was (givesMethane): one gives some, and every CO₂
/// equivalent how much it holds.
fn gives_methane(sources: &[&Value]) -> bool {
    let held = |x: &Value| {
        sources
            .iter()
            .any(|y| y["gas"] == "ch4_of_co2e" && y["place"] == x["place"])
    };
    sources.iter().any(|x| gives(x, "ch4")) && sources.iter().all(|x| x["gas"] != "co2e" || held(x))
}

/// Whether a source says how much of a gas there was: a fuel gives all three (gives).
fn gives(x: &Value, gas: &str) -> bool {
    x.get("fuel").is_some() || x["gas"] == gas || (gas == "ch4" && x["gas"] == "ch4_of_co2e")
}

/// Whether a step of these settings calculates a value (emissionCalculates): a stage needs a source
/// of its own, a voyage figures that are not of both voyages together, and a gas a source that
/// gives it, with no CO₂ equivalent that leaves open how much of it is that gas.
pub fn calculates(output: &str, step: &Value) -> bool {
    let sources: Vec<&Value> = step["sources"].as_array().into_iter().flatten().collect();
    let at = |place: Place| sources.iter().any(|x| place_in(x) == place);
    let shipping: Vec<&Value> = sources
        .iter()
        .filter(|x| place_in(x).of_ship())
        .copied()
        .collect();
    let apart = |gas: &str| {
        shipping.iter().any(|x| gives(x, gas)) && !shipping.iter().any(|x| x["gas"] == "co2e")
    };
    match output {
        "before_loading_co2e" | "before_loading_intensity" => shipping.len() < sources.len(),
        "shipping_co2e" | "shipping_intensity" => !shipping.is_empty(),
        "production_co2e" => at(Place::Production),
        "transmission_co2e" => at(Place::Transmission),
        "liquefaction_co2e" => at(Place::Liquefaction),
        "ballast_co2e" => at(Place::Ballast) && !at(Place::Voyage),
        "laden_co2e" => at(Place::Laden) && !at(Place::Voyage),
        "shipping_co2" => apart("co2"),
        "shipping_n2o" => apart("n2o"),
        "shipping_ch4" => gives_methane(&shipping),
        "total_ch4" | "ch4_intensity" => gives_methane(&sources),
        "ch4_share" => step["delivered"].get("mass").is_some() && gives_methane(&sources),
        _ => true,
    }
}

/// The unit of a calculated value (emissionOutputUnit).
pub fn output_unit(output: &str) -> &'static str {
    match output {
        "total_intensity" | "before_loading_intensity" | "shipping_intensity" => "kgCO2e/MMBtu",
        "shipping_co2" | "shipping_ch4" | "shipping_n2o" | "total_ch4" => "t",
        "ch4_intensity" => "kg/MMBtu",
        "ch4_share" | "secondary_share" => "%",
        _ => "tCO2e",
    }
}

/// Checks the columns a step adds: what they hold, their names and IDs (checkOutputs).
fn check_outputs(step: &Value, cols: &[StageColumn], energy: &str) -> Result<()> {
    let Some(columns) = listed(step, "columns", ["output", "name"]) else {
        return Err(invalid(
            tx!("The new columns are not a list of values and names."),
            tx!("Choose the values to calculate, and name the column of each."),
        ));
    };
    if columns.is_empty() {
        return Err(invalid(
            tx!("The step calculates no value."),
            tx!("Choose at least one value."),
        ));
    }
    let known = |output: &str| {
        if !OUTPUTS.contains(&output) {
            return Err(invalid(
                tx!("An emissions step does not calculate {}.", output),
                tx!("Choose a listed value."),
            ));
        }
        if !calculates(output, step) {
            return Err(invalid(
                tx!(
                    "With these settings the step does not calculate {}: no source gives it, or one leaves open how much of its CO₂ equivalent is methane.",
                    output
                ),
                tx!("Leave it out, or give the sources it needs."),
            ));
        }
        Ok(())
    };
    check_added(&outputs(step), &known, cols, &|name| {
        column_id(energy, name)
    })
}

/// The SQL of what tw_emissions answers for each row of the view the step reads, all of it at once.
fn asked(plan: &Plan) -> String {
    let args: Vec<String> = plan
        .settings
        .arguments()
        .iter()
        .map(|a| match a {
            Argument::Constant(x) => double(*x),
            Argument::Cell(at) => format!(
                "coalesce(CAST({} AS DOUBLE), {})",
                quote_ident(plan.reads[*at].id()),
                double(f64::NAN)
            ),
        })
        .collect();
    format!("tw_emissions({})", args.join(", "))
}

/// The cargoes that lack a value for one reason, and the first of them (EmissionGap).
struct Gaps {
    rows: u64,
    row: i64,
    first: Gap,
}

/// What the rows of a step come to, added in row order as emissionSummary adds them.
#[derive(Default)]
struct Tally {
    rows: u64,
    calculated: u64,
    blanks: u64,
    co2e: f64,
    energy: f64,
    secondary: f64,
    /// By the place of the reason in REASONS.
    gaps: [Option<Gaps>; REASONS.len()],
    /// The rows with the least and the most for each MMBtu, and how much.
    lowest: Option<(i64, f64)>,
    highest: Option<(i64, f64)>,
    /// The cargoes that gained energy, and the first of them: its row, and what was loaded and
    /// delivered.
    gained: u64,
    first_gained: Option<(i64, f64, f64)>,
}

impl Tally {
    fn add(&mut self, row: i64, cargo: &Counted) {
        self.rows += 1;
        self.blanks += cargo.blanks;
        if gained(cargo.energy, cargo.loaded) {
            self.gained += 1;
            let (loaded, delivered) = (cargo.loaded, cargo.energy);
            self.first_gained.get_or_insert((
                row,
                loaded.unwrap_or_default(),
                delivered.unwrap_or_default(),
            ));
        }
        if let Some(first) = cargo.gap {
            let gaps = &mut self.gaps[first.reason()];
            let of = gaps.get_or_insert(Gaps {
                rows: 0,
                row,
                first,
            });
            of.rows += 1;
            return;
        }
        let intensity = cargo.intensity.unwrap_or_default();
        self.calculated += 1;
        self.co2e += cargo.co2e.unwrap_or_default();
        self.energy += cargo.energy.unwrap_or_default();
        self.secondary += cargo.secondary.unwrap_or_default();
        if self.lowest.is_none_or(|(_, x)| intensity < x) {
            self.lowest = Some((row, intensity));
        }
        if self.highest.is_none_or(|(_, x)| intensity > x) {
            self.highest = Some((row, intensity));
        }
    }
}

/// What the step makes of the rows of `view`, a relation with the row IDs as `__rid`, as previews,
/// results and the audit log state it (emissionSummary). Refused when the step does not fit the
/// view's columns, or when it would give no cargo all its values (requireEmissionsCalculated).
pub fn summary_of(
    conn: &Connection,
    view: &str,
    step: &Value,
    cols: &[StageColumn],
) -> Result<Value> {
    let plan = plan(step, cols)?;
    let sql = format!(
        "SELECT __rid, {} FROM (SELECT __rid, {} AS a FROM {view}) ORDER BY __rid",
        Counted::columns("a"),
        asked(&plan)
    );
    let mut tally = Tally::default();
    let mut query = conn.prepare(&sql)?;
    let mut rows = query.query([])?;
    while let Some(r) = rows.next()? {
        tally.add(r.get(0)?, &Counted::read(r, 1)?);
    }
    if tally.rows > 0 && tally.calculated == 0 {
        return Err(refused(&plan, &tally));
    }
    let finite = |x: f64| x.is_finite().then_some(x + 0.0);
    let gaps: Vec<Value> = tally
        .gaps
        .iter()
        .zip(REASONS)
        .filter_map(|(gaps, reason)| {
            let g = gaps.as_ref()?;
            let mut first = Map::new();
            first.insert("row".into(), json!(g.row));
            let (Gap::Missing(at) | Gap::Impossible(at, _)) = g.first;
            first.insert("column".into(), json!(plan.reads[at].name()));
            if let Gap::Impossible(_, value) = g.first {
                first.insert("value".into(), json!(value));
            }
            Some(json!({ "reason": reason, "rows": g.rows, "first": first }))
        })
        .collect();
    let of_a_row = |found: Option<(i64, f64)>| {
        found.map(|(row, intensity)| json!({ "row": row, "intensity": intensity }))
    };
    Ok(json!({
        "rows": tally.rows,
        "calculated": tally.calculated,
        "gaps": gaps,
        "total": (tally.calculated > 0).then(|| json!({
            "co2e": finite(tally.co2e),
            "energy": finite(tally.energy),
            "intensity": finite((tally.co2e * 1000.0) / tally.energy),
            "secondary": share_of(tally.secondary, tally.co2e),
        })),
        "lowest": of_a_row(tally.lowest),
        "highest": of_a_row(tally.highest),
        "blanks": tally.blanks,
        "gained": tally.first_gained.map(|(row, loaded, delivered)| json!({
            "rows": tally.gained,
            "first": { "row": row, "loaded": loaded, "delivered": delivered },
        })),
    }))
}

/// The refusal of a step that would give no cargo a total (requireEmissionsCalculated): its columns
/// or their units are not what it takes them for.
fn refused(plan: &Plan, tally: &Tally) -> EngineError {
    // The reason of the most rows; of several as frequent, the first.
    let mut most: Option<&Gaps> = None;
    for gaps in tally.gaps.iter().flatten() {
        if most.is_none_or(|m| gaps.rows > m.rows) {
            most = Some(gaps);
        }
    }
    let Some(gaps) = most else {
        return EngineError::internal(tx!("The emissions step found no cargo and no reason."));
    };
    let n = gaps.row + 1;
    match gaps.first {
        Gap::Missing(at) => invalid(
            tx!(
                "No cargo has all the values the step needs: row {} has no value in {}.",
                n,
                plan.reads[at].name()
            ),
            tx!(
                "Check that each value is read from the column that holds it, or say that an empty cell means none."
            ),
        ),
        Gap::Impossible(at, value) => invalid(
            tx!(
                "No cargo has all the values the step needs: row {} has {} in {}, which cannot be.",
                n,
                canonical_number(value),
                plan.reads[at].name()
            ),
            tx!(
                "Check that each value is read from the column that holds it, and the unit of each column."
            ),
        ),
    }
}

/// The columns the step (with its `id` and `seq`) adds, in its order, and how the views work each
/// out (emissionDerived).
pub fn derived(step: &Value, plan: &Plan) -> Vec<(StageColumn, Derived)> {
    let first = &plan.reads[0];
    let reads: Vec<String> = plan.reads.iter().map(|c| c.id().into()).collect();
    let named = outputs(step);
    // The answers are worked out once, in a hidden column; no column ID of a schema holds a #.
    let name = named.first().map_or("", |(_, name)| name);
    let all = format!("{}#", column_id(first.id(), name));
    named
        .into_iter()
        .enumerate()
        .map(|(i, (output, name))| {
            let id = column_id(first.id(), name);
            let place = OUTPUTS.iter().position(|o| *o == output).unwrap_or(0);
            (
                calculated_column(step, first, &id, name, Some(output_unit(output))),
                Derived {
                    id,
                    source: first.id().to_string(),
                    reads: reads.clone(),
                    sql: format!("{}[{}]", quote_ident(&all), place + 1),
                    below: if i == 0 {
                        Below::Together {
                            all: all.clone(),
                            sql: asked(plan),
                        }
                    } else {
                        Below::Nothing
                    },
                },
            )
        })
        .collect()
}

/// A source in plain language (sourceText).
fn source_text(x: &Value, name: &dyn Fn(&Value) -> String) -> Text {
    let what = match x["fuel"].as_str().and_then(data::fuel) {
        Some(fuel) => named(&fuel.name),
        None => Gas::named(x["gas"].as_str()).map_or_else(|| Text::fixed(""), Gas::text),
    };
    let from = &x["from"];
    let number = |v: &Value| canonical_number(v.as_f64().unwrap_or_default());
    let mut of = match from.get("value") {
        None => tx!("{} in {}", what, name(&from["column"])),
        Some(value) => tx!(
            "{} of {} {}",
            what,
            number(value),
            from["unit"].as_str().unwrap_or_default()
        ),
    };
    if let Some(slip) = x.get("slip") {
        of = tx!("{}, {} % of it unburned", of, number(slip));
    }
    if let Some(co2) = x.get("co2") {
        of = tx!(
            "{}, {} t of CO₂ for each tonne that burned",
            of,
            number(co2)
        );
    }
    of = match x["per"].as_str() {
        None => of,
        Some("leaving") => tx!("{} for the energy that left it", of),
        Some(_) => tx!("{} for the energy delivered", of),
    };
    if x["blank"] == "none" {
        of = tx!("{}, an empty cell as none", of);
    }
    if x["data"] == "secondary" {
        of = tx!("{}, secondary data", of);
    }
    tx!("{}: {}", place_in(x).text(), of)
}

/// The step in plain language (describeEmissions), written with `tx!` so the interface can
/// translate it.
pub fn describe(step: &Value, cols: &[StageColumn]) -> Text {
    let name = |id: &Value| -> String {
        let id = id.as_str().unwrap_or_default();
        let c = cols.iter().find(|c| c.id() == id);
        c.map_or(id, StageColumn::name).to_string()
    };
    let number = |v: &Value| canonical_number(v.as_f64().unwrap_or_default());
    let names: Vec<&str> = outputs(step).into_iter().map(|(_, name)| name).collect();
    let sources = step["sources"].as_array().into_iter().flatten();
    let mut parts: Vec<Text> = sources.map(|x| source_text(x, &name)).collect();
    for (stage, key) in SHRINKING {
        let Some(x) = step["shrinkage"].get(key) else {
            continue;
        };
        parts.push(match x.get("value") {
            Some(value) => tx!(
                "a shrinkage factor of {} for {}",
                number(value),
                stage.text()
            ),
            None => tx!(
                "the shrinkage factor of {} from {}",
                stage.text(),
                name(&x["column"])
            ),
        });
    }
    if let Some(loaded) = step.get("loaded") {
        parts.push(tx!("the energy loaded from {}", name(loaded)));
    }
    if let Some(table) = step["factors"].as_str().and_then(data::table) {
        parts.push(tx!("the emission factors of {}", named(&table.name)));
    }
    if let Some(p) = step.get("potentials") {
        parts.push(match p["set"].as_str().and_then(data::potential_set) {
            Some(set) => tx!("the warming potentials of the {}", named(&set.name)),
            None => tx!(
                "warming potentials of {} for methane and {} for nitrous oxide",
                number(&p["ch4"]),
                number(&p["n2o"])
            ),
        });
    }
    tx!(
        "Calculate {} for the cargo in each row, by the energy delivered in {}: {}",
        names.join(", "),
        name(&step["delivered"]["energy"]),
        chain_texts(&parts, "; ")
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::emissions::{GASES, PLACES};

    fn whole() -> Value {
        json!({
            "kind": "cargo_emissions",
            "delivered": { "energy": "c1", "mass": "c2" },
            "loaded": "c3",
            "sources": [
                { "place": "production", "gas": "co2e", "from": { "column": "c6" }, "per": "leaving", "data": "secondary" },
                { "place": "transmission", "gas": "co2e", "from": { "value": 1, "unit": "kgCO2e/MMBtu" }, "per": "leaving", "data": "secondary" },
                { "place": "laden", "fuel": "hfo", "from": { "column": "c7" }, "data": "primary", "blank": "none" }
            ],
            "shrinkage": { "transmission": { "column": "c4" }, "liquefaction": { "column": "c5" } },
            "factors": "imo-lca-2024",
            "potentials": { "set": "ar5-100" },
            "columns": [{ "output": "total_co2e", "name": " Emissions (t) " }]
        })
    }

    #[test]
    fn its_columns_are_read_energy_first_and_each_taken_to_another() {
        let step = whole();
        let read: Vec<String> = (1..=7).map(|i| format!("c{i}")).collect();
        assert_eq!(columns(&step), read);
        let first = first_of(&step);
        assert_eq!(first, ("c1".into(), "c1~emissions_Emissions__t_".into()));
        let mapped = map_columns(&step, &|c| format!("{c}~a"));
        let to: Vec<String> = read.iter().map(|c| format!("{c}~a")).collect();
        assert_eq!(columns(&mapped), to);
        assert_eq!(map_columns(&mapped, &|c| c.replace("~a", "")), step);
    }

    #[test]
    fn every_value_has_a_unit_and_only_what_a_source_gives_is_calculated() {
        for output in OUTPUTS {
            assert!(get_unit(output_unit(output)).is_some(), "{output}");
        }
        let calculated = |step: &Value| -> Vec<&str> {
            let all = OUTPUTS.into_iter();
            all.filter(|o| calculates(o, step)).collect()
        };
        // The CO₂ equivalent before the loading does not say how much of it is methane.
        let chain = [
            "total_co2e",
            "total_intensity",
            "before_loading_co2e",
            "before_loading_intensity",
            "shipping_co2e",
            "shipping_intensity",
            "production_co2e",
            "transmission_co2e",
            "laden_co2e",
            "shipping_co2",
            "shipping_ch4",
            "shipping_n2o",
            "secondary_share",
        ];
        assert_eq!(calculated(&whole()), chain);
        // Nothing says how much nitrous oxide there was, and both voyages are one figure.
        let trip = json!({
            "delivered": { "energy": "c1", "mass": "c2" },
            "sources": [
                { "place": "voyage", "gas": "co2", "from": { "column": "c3" }, "data": "primary" },
                { "place": "voyage", "gas": "ch4", "from": { "column": "c4" }, "data": "primary" }
            ]
        });
        let voyage = [
            "total_co2e",
            "total_intensity",
            "shipping_co2e",
            "shipping_intensity",
            "shipping_co2",
            "shipping_ch4",
            "total_ch4",
            "ch4_intensity",
            "ch4_share",
            "secondary_share",
        ];
        assert_eq!(calculated(&trip), voyage);
    }

    #[test]
    fn the_names_of_places_and_gases_are_those_of_a_step() {
        for (place, name) in PLACES {
            assert_eq!(Place::named(Some(name)), Some(place));
        }
        for (gas, name) in GASES {
            assert_eq!(Gas::named(Some(name)), Some(gas));
        }
        assert_eq!((Place::named(None), Gas::named(Some("sf6"))), (None, None));
    }
}
