//! The energy of LNG cargoes (SAD decision D-54), as the TypeScript src/steps/lng.ts: columns of
//! the energy delivered by the cargo in each row and what it is made from, recalculated by the
//! general formula of the GIIGNL handbook from the volume, the density and the calorific value of
//! the LNG, the gas that took its place and the gas the ship burned meanwhile (lng.rs), and
//! compared with the stated values. A working step, as a calculation is. Each column it reads has
//! a unit of the quantity it is read for; nothing is assumed of one without. The checks run in the
//! same order with the same messages; the rows are calculated by lng_cargo.rs.

use crate::canonical::canonical_number;
use crate::checks::type_text;
use crate::conventions::reference_temperature_text;
use crate::error::{EngineError, Result, Text, chain_texts};
use crate::gas_step::{
    Composition, calculated_column, check_added, combustion_of, composition_of, listed,
    metering_of, tolerance_of, total_text,
};
use crate::import::quote_ident;
use crate::lng::{LIMITS, data};
use crate::lng_cargo::{
    Cargo, ENERGY_UNITS, Gap, OUTPUTS, REASONS, Read, Role, Settings, Vapour, place_of,
};
use crate::resample::js_json;
use crate::steps::{Derived, StageColumn, derived_id, double};
use crate::tx;
use crate::units::{self, all_units, get_unit, js_trim, quantity_text};
use duckdb::Connection;
use serde_json::{Map, Value, json};

/// What the step needs: the columns it reads with what each is read for, the first of the volume
/// first, and the settings of its calculation.
pub struct Plan {
    sources: Vec<(StageColumn, Read)>,
    /// The names of the columns that state volume fractions.
    by_volume: Vec<String>,
    settings: Settings,
}

fn invalid(message: impl Into<Text>, fix: impl Into<Text>) -> EngineError {
    EngineError::invalid(message, fix)
}

/// The column ID of an LNG step's column (lngColumnId): the first column it reads, and its name.
pub fn column_id(first: &str, name: &str) -> String {
    derived_id(first, &format!("lng_{name}"))
}

/// The columns a step reads, by where each is in it, in the order it reads them: those of the
/// volume first (lngColumns).
fn places(step: &Value) -> Vec<String> {
    let mut out: Vec<String> = ["transferred", "before", "after"]
        .map(|k| format!("/volume/{k}"))
        .to_vec();
    let composition = step["quality"]["components"].as_array();
    out.extend(
        (0..composition.map_or(0, Vec::len)).map(|i| format!("/quality/components/{i}/column")),
    );
    for k in ["temperature", "density", "grossMass"] {
        out.push(format!("/quality/{k}"));
    }
    for k in ["energy", "temperature", "pressure", "atmosphere"] {
        out.push(format!("/vapour/{k}"));
    }
    out.push("/engineRoom".into());
    for k in ["density", "grossMass", "energy"] {
        out.push(format!("/stated/{k}"));
    }
    out
}

/// The columns a step reads, in the order it reads them (lngColumns).
pub fn columns(step: &Value) -> Vec<String> {
    let places = places(step);
    let ids = places.iter().filter_map(|p| step.pointer(p)?.as_str());
    ids.map(String::from).collect()
}

/// The step with each of its columns taken to another (mapLngColumns).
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
fn outputs(step: &Value) -> Vec<(&str, &str)> {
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

/// Whether a setting has text, as a column ID is, in each of `keys`, and nothing in any of `others`
/// (holdsText).
fn holds_text(v: &Value, keys: &[&str], others: &[&str]) -> bool {
    v.is_object()
        && keys.iter().all(|k| v[*k].is_string())
        && !others.iter().any(|k| v.get(*k).is_some())
}

const SURVEYED: [&str; 2] = ["before", "after"];
const QUALITY: [&str; 2] = ["density", "grossMass"];
const STATED: [&str; 3] = ["density", "grossMass", "energy"];

/// Checks that the settings have the shape of an LNG step's (requireSettings); a step may come
/// from anywhere.
fn require_settings(step: &Value) -> Result<()> {
    if !matches!(step["transfer"].as_str(), Some("loading" | "unloading")) {
        return Err(invalid(
            tx!("The step does not say whether the LNG was loaded or unloaded."),
            tx!("Choose loading or unloading."),
        ));
    }
    let volume = &step["volume"];
    if !holds_text(volume, &["transferred"], &SURVEYED)
        && !holds_text(volume, &SURVEYED, &["transferred"])
    {
        return Err(invalid(
            tx!("The step does not say which columns hold the volume."),
            tx!(
                "Choose the column of the volume transferred, or those of the volumes before and after the transfer."
            ),
        ));
    }
    let quality = &step["quality"];
    let whole = if quality.get("components").is_some() {
        holds_text(quality, &["temperature"], &QUALITY)
    } else {
        holds_text(quality, &QUALITY, &["temperature"])
    };
    if !whole {
        return Err(invalid(
            tx!("The step does not say where the density and the calorific value come from."),
            tx!(
                "Give the composition and the temperature of the LNG, or the columns that state both values."
            ),
        ));
    }
    let of_a_state = ["temperature", "pressure", "atmosphere", "gas"];
    if let Some(vapour) = step
        .get("vapour")
        .filter(|v| !holds_text(v, &["energy"], &of_a_state))
    {
        let known = matches!(vapour["gas"].as_str(), Some("methane" | "equilibrium"));
        let atmosphere = vapour.get("atmosphere").is_none_or(Value::is_string);
        if !holds_text(vapour, &["temperature", "pressure"], &["energy"]) || !known || !atmosphere {
            return Err(invalid(
                tx!("The step does not say where the energy of the displaced gas comes from."),
                tx!(
                    "Choose the column of its energy, or those of its temperature and pressure and what the gas is taken as. Leave it out to deduct none."
                ),
            ));
        }
    }
    if step.get("engineRoom").is_some_and(|v| !v.is_string()) {
        return Err(invalid(
            tx!(
                "The step does not say which column holds the energy of the gas to the engine room."
            ),
            tx!("Choose a column, or leave it out."),
        ));
    }
    if let Some(stated) = step.get("stated") {
        let mut held = STATED.iter().filter_map(|k| stated.get(k)).peekable();
        if held.peek().is_none() || !held.all(Value::is_string) {
            return Err(invalid(
                tx!("The step does not say which columns hold the stated values."),
                tx!(
                    "Choose a column of a density, a calorific value or an energy to compare with, or leave them out."
                ),
            ));
        }
    }
    let unit = step.get("energyUnit");
    if !unit
        .and_then(Value::as_str)
        .is_some_and(|u| ENERGY_UNITS.contains(&u))
    {
        return Err(invalid(
            tx!(
                "The unit of the energies is given as {}, which is not one of {}.",
                js_json(unit),
                ENERGY_UNITS.join(", ")
            ),
            tx!("Choose one of them."),
        ));
    }
    Ok(())
}

/// The column of an ID at this step (findColumn).
fn column_of<'a>(cols: &'a [StageColumn], id: &str) -> Result<&'a StageColumn> {
    cols.iter().find(|c| c.id() == id).ok_or_else(|| {
        EngineError::not_found(
            tx!("There is no column {} at this step.", id),
            tx!("Choose a listed column."),
        )
    })
}

/// Reads the columns of a step one after another, each checked against what it is read for
/// (Columns).
struct Columns<'a> {
    step: &'a Value,
    cols: &'a [StageColumn],
    sources: Vec<(StageColumn, Read)>,
}

impl Columns<'_> {
    fn read(&mut self, place: &str, role: Role) -> Result<()> {
        let column = self.number(place, role)?;
        self.in_unit(column, role)
    }

    /// The pressure of the displaced gas: absolute, or gauge with the column of the atmospheric
    /// pressure.
    fn pressure(&mut self) -> Result<()> {
        let column = self.number("/vapour/pressure", Role::VapourPressure)?;
        let unit = column.schema["unit"]["value"].as_str().unwrap_or_default();
        let gauge = get_unit(unit).is_some_and(|u| u.quantity == "pressure_gauge");
        let atmosphere = self.step["vapour"].get("atmosphere").is_some();
        let (name, unit) = (column.name().to_string(), unit.to_string());
        if !gauge {
            self.in_unit(column, Role::VapourPressure)?;
            if !atmosphere {
                return Ok(());
            }
            return Err(invalid(
                tx!(
                    "{} is in {}, an absolute pressure, so no atmospheric pressure is added to it.",
                    name,
                    unit
                ),
                tx!(
                    "Leave the column of the atmospheric pressure out, or correct the unit of {} first.",
                    name
                ),
            ));
        }
        if !atmosphere {
            return Err(invalid(
                tx!(
                    "{} is in {}, a gauge pressure, and the energy of the displaced gas needs an absolute one.",
                    name,
                    unit
                ),
                tx!("Choose the column of the atmospheric pressure too, which is then added."),
            ));
        }
        self.add(column, Role::VapourPressure, &unit);
        self.read("/vapour/atmosphere", Role::Atmosphere)
    }

    /// A column of numbers, which the step reads for one thing only.
    fn number(&self, place: &str, role: Role) -> Result<StageColumn> {
        let id = self.step.pointer(place).and_then(Value::as_str);
        let c = column_of(self.cols, id.unwrap_or_default())?;
        let what = role.reads().what;
        if c.typ() != "number" && c.typ() != "integer" {
            return Err(invalid(
                tx!(
                    "{} holds {} values, and {} is a number.",
                    c.name(),
                    type_text(c.typ()),
                    what
                ),
                tx!("Choose a number column, or change the column type first."),
            ));
        }
        // The columns of a composition are read as shares, which nothing else is.
        let other = self
            .sources
            .iter()
            .find(|(x, r)| x.id() == c.id() && r.role != Role::Component);
        if let Some((_, other)) = other {
            return Err(invalid(
                tx!(
                    "{} is chosen for {} and for {}.",
                    c.name(),
                    other.role.reads().what,
                    what
                ),
                tx!("Choose another column for one of them."),
            ));
        }
        Ok(c.clone())
    }

    fn in_unit(&mut self, column: StageColumn, role: Role) -> Result<()> {
        let reads = role.reads();
        let Some(from) = column.schema["unit"]["value"].as_str().map(String::from) else {
            return Err(invalid(
                tx!(
                    "{} has no unit, and {} needs one.",
                    column.name(),
                    reads.what
                ),
                tx!("Set the column unit first, such as {}.", reads.example),
            ));
        };
        if get_unit(&from).is_none_or(|u| u.quantity != reads.quantity) {
            let units: Vec<&str> = all_units()
                .filter(|u| u.quantity == reads.quantity)
                .map(|u| u.code.as_str())
                .collect();
            return Err(invalid(
                tx!(
                    "{} is in {}, which is not a unit of {}.",
                    column.name(),
                    from,
                    quantity_text(reads.quantity)
                ),
                tx!(
                    "Choose a column in {}, or correct its unit first.",
                    units.join(", ")
                ),
            ));
        }
        self.add(column, role, &from);
        Ok(())
    }

    fn add(&mut self, column: StageColumn, role: Role, unit: &str) {
        let unit = units::place_of(unit).unwrap_or_default();
        self.sources.push((
            column,
            Read {
                role,
                unit,
                component: 0,
            },
        ));
    }
}

/// The columns of the composition, whose components the density method must have
/// (requireLngComponents).
fn composition(
    quality: &Value,
    Composition { sources, by_volume }: Composition,
) -> Result<(Vec<(StageColumn, Read)>, Vec<String>)> {
    let named = quality["components"].as_array().into_iter().flatten();
    let mut out = Vec::new();
    for (c, source) in named.zip(sources) {
        let id = c["component"].as_str().unwrap_or_default();
        let Some(component) = data().components.iter().position(|x| x.id == id) else {
            return Err(invalid(
                tx!(
                    "The density method of {} has no molar volume for {}, which {} holds.",
                    data().standard,
                    id,
                    source.column.name()
                ),
                tx!(
                    "Leave the column out if it holds none, or take the density and the calorific value from columns that state them."
                ),
            ));
        };
        out.push((
            source.column,
            Read {
                role: Role::Component,
                unit: source.unit,
                component,
            },
        ));
    }
    Ok((out, by_volume))
}

/// Checks an LNG step against the working view so far (lngPlanFor).
pub fn plan(step: &Value, cols: &[StageColumn]) -> Result<Plan> {
    require_settings(step)?;
    let mut columns = Columns {
        step,
        cols,
        sources: Vec::new(),
    };
    if step["volume"]["transferred"].is_string() {
        columns.read("/volume/transferred", Role::Transferred)?;
    } else {
        columns.read("/volume/before", Role::Before)?;
        columns.read("/volume/after", Role::After)?;
    }
    let quality = &step["quality"];
    let composed = quality.get("components").is_some();
    let (mut by_volume, mut tolerance) = (Vec::new(), None);
    if composed {
        let (shares, named) = composition(quality, composition_of(quality, cols)?)?;
        by_volume = named;
        tolerance = Some(tolerance_of(quality)?);
        columns.sources.extend(shares);
    }
    let combustion = combustion_of(step)?;
    if composed {
        columns.read("/quality/temperature", Role::Temperature)?;
    } else {
        columns.read("/quality/density", Role::Density)?;
        columns.read("/quality/grossMass", Role::GrossMass)?;
    }
    let mut vapour = Vapour::None;
    if let Some(of) = step.get("vapour") {
        if of["energy"].is_string() {
            columns.read("/vapour/energy", Role::VapourEnergy)?;
            vapour = Vapour::Stated;
        } else {
            columns.read("/vapour/temperature", Role::VapourTemperature)?;
            columns.pressure()?;
            let metering = metering_of(of)?;
            vapour = if of["gas"] == "methane" {
                Vapour::Methane(metering)
            } else {
                Vapour::Equilibrium(metering)
            };
        }
        if !composed && of["gas"] == "equilibrium" {
            return Err(invalid(
                tx!(
                    "A gas in equilibrium with the LNG follows from the composition of the LNG, which this step does not read."
                ),
                tx!("Take the gas as methane, or give the composition."),
            ));
        }
    }
    if step.get("engineRoom").is_some() {
        columns.read("/engineRoom", Role::EngineRoom)?;
    }
    let stated = &step["stated"];
    if !composed && (stated["density"].is_string() || stated["grossMass"].is_string()) {
        return Err(invalid(
            tx!(
                "The step reads the density and the calorific value from columns, so it has none to compare stated ones with."
            ),
            tx!("Leave the stated density and calorific value out."),
        ));
    }
    for (key, role) in STATED.iter().zip([
        Role::StatedDensity,
        Role::StatedGrossMass,
        Role::StatedEnergy,
    ]) {
        if stated[*key].is_string() {
            columns.read(&format!("/stated/{key}"), role)?;
        }
    }
    check_outputs(step, cols, columns.sources[0].0.id())?;
    let unit = step["energyUnit"].as_str().unwrap_or_default();
    Ok(Plan {
        sources: columns.sources,
        by_volume,
        settings: Settings {
            loading: step["transfer"] == "loading",
            combustion,
            tolerance,
            energy_unit: ENERGY_UNITS.iter().position(|u| *u == unit).unwrap_or(0),
            vapour,
        },
    })
}

/// Whether a step of these settings calculates a value (lngCalculates): one that a column already
/// holds is not calculated again.
fn calculates(output: &str, step: &Value) -> bool {
    let stated = |key: &str| step["stated"].get(key).is_some();
    match output {
        "volume" => step["volume"].get("before").is_some(),
        "density" | "gross_mass" => step["quality"].get("components").is_some(),
        "vapour_energy" => step["vapour"].get("temperature").is_some(),
        "density_deviation" => stated("density"),
        "gross_mass_deviation" => stated("grossMass"),
        "energy_deviation" | "energy_difference" => stated("energy"),
        _ => true,
    }
}

/// The unit of a calculated value, for a step that gives energies in `energy` (lngOutputUnit).
fn output_unit<'a>(output: &str, energy: &'a str) -> &'a str {
    match output {
        "volume" => "m3",
        "density" => "kg/m3",
        "gross_mass" => "MJ/kg",
        "mass" => "t",
        "density_deviation" | "gross_mass_deviation" | "energy_deviation" => "%",
        _ => energy,
    }
}

/// Checks the columns a step adds: what they hold, their names and IDs (checkOutputs).
fn check_outputs(step: &Value, cols: &[StageColumn], first: &str) -> Result<()> {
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
                tx!("An LNG step does not calculate {}.", output),
                tx!("Choose a listed value."),
            ));
        }
        if !calculates(output, step) {
            return Err(invalid(
                tx!(
                    "With these settings the step does not calculate {}: a column holds it already, or one that it needs is not chosen.",
                    output
                ),
                tx!("Leave it out, or choose the columns it needs."),
            ));
        }
        Ok(())
    };
    check_added(&outputs(step), &known, cols, &|name| column_id(first, name))
}

/// The SQL of what tw_lng answers for each row of the view the step reads, all of it at once.
fn asked(plan: &Plan) -> String {
    let mut args: Vec<String> = plan.settings.constants().map(number).to_vec();
    for (column, read) in &plan.sources {
        args.extend(read.constants().map(number));
        args.push(format!(
            "coalesce(CAST({} AS DOUBLE), {})",
            quote_ident(column.id()),
            number(f64::NAN)
        ));
    }
    format!("tw_lng({})", args.join(", "))
}

fn number(x: f64) -> String {
    double(x)
}

/// The rows without an energy for one reason, and the first of them (LngGap).
struct Gaps {
    rows: u64,
    row: i64,
    first: Gap,
}

/// What the rows of a step come to, added in row order as lngSummary adds them.
#[derive(Default)]
struct Tally {
    rows: u64,
    calculated: u64,
    total: f64,
    blanks: u64,
    no_engine_room: u64,
    /// By the place of the reason in REASONS.
    gaps: [Option<Gaps>; REASONS.len()],
    compared: u64,
    stated: f64,
    recalculated: f64,
    /// The row of the largest deviation of the stated energy, and the deviation.
    largest: Option<(i64, f64)>,
}

impl Tally {
    fn add(&mut self, row: i64, cargo: &Cargo) {
        self.rows += 1;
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
        let energy = cargo.values[place_of("delivered_energy")].unwrap_or_default();
        self.calculated += 1;
        self.total += energy;
        self.blanks += cargo.blanks as u64;
        self.no_engine_room += u64::from(cargo.no_engine_room);
        let Some(stated) = cargo.stated else { return };
        self.compared += 1;
        self.stated += stated;
        self.recalculated += energy;
        if let Some(deviation) = cargo.values[place_of("energy_deviation")]
            && self.largest.is_none_or(|(_, x)| deviation.abs() > x.abs())
        {
            self.largest = Some((row, deviation));
        }
    }
}

/// What the step makes of the rows of `view`, a relation with the row IDs as `__rid`, as previews,
/// results and the audit log state it (lngSummary). Refused when the step does not fit the view's
/// columns, or when it would give no row an energy (requireLngCalculated).
pub fn summary_of(
    conn: &Connection,
    view: &str,
    step: &Value,
    cols: &[StageColumn],
) -> Result<Value> {
    let plan = plan(step, cols)?;
    let sql = format!(
        "SELECT __rid, {} FROM (SELECT __rid, {} AS a FROM {view}) ORDER BY __rid",
        Cargo::columns("a"),
        asked(&plan)
    );
    let mut tally = Tally::default();
    let mut query = conn.prepare(&sql)?;
    let mut rows = query.query([])?;
    while let Some(r) = rows.next()? {
        tally.add(r.get(0)?, &Cargo::read(r, 1)?);
    }
    if tally.rows > 0 && tally.calculated == 0 {
        return Err(refused(&plan, &tally));
    }
    let (composed, compares) = (
        plan.settings.tolerance.is_some(),
        plan.sources
            .iter()
            .any(|(_, r)| r.role == Role::StatedEnergy),
    );
    let metered = matches!(
        plan.settings.vapour,
        Vapour::Methane(_) | Vapour::Equilibrium(_)
    );
    let finite = |x: f64, rows: u64| (rows > 0 && x.is_finite()).then_some(x);
    let gas = crate::gas::data();
    let gaps: Vec<Value> = tally
        .gaps
        .iter()
        .zip(REASONS)
        .filter_map(|(gaps, reason)| {
            let g = gaps.as_ref()?;
            let first = first_gap(&plan, g);
            Some(json!({ "reason": reason, "rows": g.rows, "first": first }))
        })
        .collect();
    Ok(json!({
        "calorific": (composed || metered)
            .then(|| json!({ "standard": gas.standard, "version": gas.version })),
        "density": composed
            .then(|| json!({ "standard": data().standard, "version": data().version })),
        "energyUnit": step["energyUnit"],
        "rows": tally.rows,
        "calculated": tally.calculated,
        "total": finite(tally.total, tally.calculated),
        "gaps": gaps,
        "blanks": tally.blanks,
        "noEngineRoom": tally.no_engine_room,
        "stated": compares.then(|| json!({
            "rows": tally.compared,
            "stated": finite(tally.stated, tally.compared),
            "calculated": finite(tally.recalculated, tally.compared),
            "largest": tally.largest
                .map(|(row, deviation)| json!({ "row": row, "deviation": deviation })),
        })),
        "byVolume": plan.by_volume,
    }))
}

/// The first row without an energy for one reason, as a summary gives it.
fn first_gap(plan: &Plan, gaps: &Gaps) -> Value {
    let name = |at: usize| json!(plan.sources[at].0.name());
    let mut first = Map::new();
    first.insert("row".into(), json!(gaps.row));
    let mut put = |key: &str, value: Value| first.insert(key.into(), value);
    match gaps.first {
        Gap::Missing(at) => {
            put("column", name(at));
        }
        Gap::Impossible(at, value) => {
            put("column", name(at));
            put("value", json!(value));
        }
        Gap::Direction(value) | Gap::Outside(value) => {
            put("value", json!(value));
        }
        Gap::Limits(at, value) => {
            put("limit", json!(LIMITS[at]));
            put("value", json!(value));
        }
    }
    Value::Object(first)
}

/// What a limit of the density method allows, and what the LNG of a row has instead (limitText).
fn limit_text(row: i64, limit: usize, value: f64) -> Text {
    let l = &data().limits;
    let has = total_text(value);
    let to = canonical_number;
    match LIMITS[limit] {
        "methane" => tx!(
            "the density method takes LNG with more than {} mol% of methane, and row {} has {} mol%",
            to(l.methane_above),
            row,
            has
        ),
        "butanes" => tx!(
            "the density method takes LNG with less than {} mol% of butanes, and row {} has {} mol%",
            to(l.butanes_below),
            row,
            has
        ),
        "pentanes" => tx!(
            "the density method takes LNG with less than {} mol% of pentanes and hexane, and row {} has {} mol%",
            to(l.pentanes_below),
            row,
            has
        ),
        "nitrogen" => tx!(
            "the density method takes LNG with less than {} mol% of nitrogen and other inert gases, and row {} has {} mol%",
            to(l.nitrogen_below),
            row,
            has
        ),
        "molar_mass" => tx!(
            "the density method takes LNG with a molar mass from {} to {} kg/kmol, and row {} has {} kg/kmol",
            to(l.molar_mass_from),
            to(l.molar_mass_to),
            row,
            has
        ),
        _ => tx!(
            "the density method takes LNG from {} K to below {} K, and row {} is at {} K",
            to(l.temperature_from),
            to(l.temperature_below),
            row,
            has
        ),
    }
}

/// The refusal of a step that would give no row an energy (requireLngCalculated): its columns or
/// their units are not what it takes them for.
fn refused(plan: &Plan, tally: &Tally) -> EngineError {
    // The reason of the most rows; of several as frequent, the first.
    let mut most: Option<&Gaps> = None;
    for gaps in tally.gaps.iter().flatten() {
        if most.is_none_or(|m| gaps.rows > m.rows) {
            most = Some(gaps);
        }
    }
    let Some(gaps) = most else {
        return EngineError::internal(tx!("The LNG step found no row and no reason."));
    };
    let n = gaps.row + 1;
    let name = |at: usize| plan.sources[at].0.name();
    match gaps.first {
        Gap::Missing(at) => invalid(
            tx!(
                "No row has an energy delivered: row {} has no value in {}.",
                n,
                name(at)
            ),
            tx!("Check that each value is read from the column that holds it."),
        ),
        Gap::Impossible(at, value) => invalid(
            tx!(
                "No row has an energy delivered: row {} has {} in {}, which cannot be.",
                n,
                canonical_number(value),
                name(at)
            ),
            tx!(
                "Check that each value is read from the column that holds it, and the unit of each column."
            ),
        ),
        Gap::Direction(_) => invalid(
            if plan.settings.loading {
                tx!(
                    "No row has an energy delivered: in row {} the volume on board after the loading is not more than before it.",
                    n
                )
            } else {
                tx!(
                    "No row has an energy delivered: in row {} the volume on board after the unloading is not less than before it.",
                    n
                )
            },
            tx!(
                "Check which column holds which volume, and whether the LNG was loaded or unloaded."
            ),
        ),
        Gap::Outside(total) => invalid(
            tx!(
                "No row has an energy delivered: the components of row {} add up to {} %, not to within {} mol% of 100 %.",
                n,
                total_text(total),
                canonical_number(plan.settings.tolerance.unwrap_or_default())
            ),
            tx!(
                "Check that every component has its column, and the unit of each column: fractions add up to 1, percentages to 100."
            ),
        ),
        Gap::Limits(limit, value) => invalid(
            tx!(
                "No row has an energy delivered: {}.",
                limit_text(n, limit, value)
            ),
            tx!("Check the columns of the temperature and the composition, and their units."),
        ),
    }
}

/// The columns the step (with its `id` and `seq`) adds, in its order, and how the views work each
/// out (lngDerived).
pub fn derived(step: &Value, plan: &Plan) -> Vec<(StageColumn, Derived)> {
    let first = &plan.sources[0].0;
    let reads: Vec<String> = plan.sources.iter().map(|(c, _)| c.id().into()).collect();
    let named = outputs(step);
    // The answers are worked out once, in a hidden column; no column ID of a schema holds a #.
    let name = named.first().map_or("", |(_, name)| name);
    let all = format!("{}#", column_id(first.id(), name));
    let energy = step["energyUnit"].as_str().unwrap_or_default();
    named
        .into_iter()
        .enumerate()
        .map(|(i, (output, name))| {
            let id = column_id(first.id(), name);
            (
                calculated_column(step, first, &id, name, Some(output_unit(output, energy))),
                Derived {
                    id,
                    source: first.id().to_string(),
                    reads: reads.clone(),
                    sql: format!("{}[{}]", quote_ident(&all), place_of(output) + 1),
                    local_time: None,
                    together: (i == 0).then(|| (all.clone(), asked(plan))),
                },
            )
        })
        .collect()
}

/// The step in plain language (describeLng), written with `tx!` so the interface can translate it.
pub fn describe(step: &Value, cols: &[StageColumn]) -> Text {
    let name = |place: &str| -> Option<String> {
        let id = step.pointer(place)?.as_str()?;
        let c = cols.iter().find(|c| c.id() == id);
        Some(c.map_or(id, StageColumn::name).to_string())
    };
    let named = |place: &str| name(place).unwrap_or_default();
    let temperature =
        |v: &Value, key: &str| reference_temperature_text(v[key].as_f64().unwrap_or_default());
    let loading = step["transfer"] == "loading";
    let mut parts = vec![match name("/volume/transferred") {
        Some(volume) => tx!("the volume from {}", volume),
        None => tx!(
            "the volume from {} and {}",
            named("/volume/before"),
            named("/volume/after")
        ),
    }];
    let combustion = temperature(step, "combustionTemperature");
    let quality = &step["quality"];
    parts.push(match quality["components"].as_array() {
        Some(components) => {
            let from: Vec<String> = (0..components.len())
                .map(|i| named(&format!("/quality/components/{i}/column")))
                .collect();
            tx!(
                "the density by {} at the temperature in {} and the calorific value by {} with combustion at {}, both from the mole fractions in {} where they add up to within {} mol% of 100 %",
                data().standard,
                named("/quality/temperature"),
                crate::gas::data().standard,
                combustion,
                from.join(", "),
                canonical_number(quality["tolerance"].as_f64().unwrap_or_default())
            )
        }
        None => tx!(
            "the density from {} and the calorific value with combustion at {} from {}",
            named("/quality/density"),
            combustion,
            named("/quality/grossMass")
        ),
    });
    parts.push(match step.get("vapour") {
        None => tx!("the displaced gas not deducted"),
        Some(vapour) if vapour.get("energy").is_some() => {
            tx!("less the displaced gas in {}", named("/vapour/energy"))
        }
        Some(vapour) => {
            let pressure = match name("/vapour/atmosphere") {
                None => tx!("{}", named("/vapour/pressure")),
                Some(atmosphere) => {
                    tx!("{} with {} added", named("/vapour/pressure"), atmosphere)
                }
            };
            let at = named("/vapour/temperature");
            let metering = temperature(vapour, "meteringTemperature");
            if vapour["gas"] == "methane" {
                tx!(
                    "less the displaced gas, taken as methane, at the temperature in {} and the pressure in {}, metered at {}",
                    at,
                    pressure,
                    metering
                )
            } else {
                tx!(
                    "less the displaced gas, in equilibrium with the LNG, at the temperature in {} and the pressure in {}, metered at {}",
                    at,
                    pressure,
                    metering
                )
            }
        }
    });
    if let Some(engine_room) = name("/engineRoom") {
        parts.push(if loading {
            tx!("plus the gas to the engine room in {}", engine_room)
        } else {
            tx!("less the gas to the engine room in {}", engine_room)
        });
    }
    let compared: Vec<String> = STATED
        .iter()
        .filter_map(|k| name(&format!("/stated/{k}")))
        .collect();
    if !compared.is_empty() {
        parts.push(tx!("compared with {}", compared.join(", ")));
    }
    let names: Vec<&str> = outputs(step).into_iter().map(|(_, name)| name).collect();
    let energy = step["energyUnit"].as_str().unwrap_or_default();
    let how = chain_texts(&parts, "; ");
    if loading {
        tx!(
            "Calculate {} for LNG loaded, energies in {}: {}",
            names.join(", "),
            energy,
            how
        )
    } else {
        tx!(
            "Calculate {} for LNG unloaded, energies in {}: {}",
            names.join(", "),
            energy,
            how
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn whole() -> Value {
        json!({
            "kind": "lng_energy",
            "transfer": "unloading",
            "volume": { "before": "c1", "after": "c2" },
            "quality": {
                "components": [
                    { "component": "methane", "column": "c3" },
                    { "component": "ethane", "column": "c4" }
                ],
                "tolerance": 1,
                "temperature": "c5"
            },
            "combustionTemperature": 15,
            "vapour": {
                "temperature": "c6", "pressure": "c7", "atmosphere": "c8",
                "gas": "methane", "meteringTemperature": 15
            },
            "engineRoom": "c9",
            "stated": { "density": "c10", "grossMass": "c11", "energy": "c12" },
            "energyUnit": "MMBtu",
            "columns": [{ "output": "delivered_energy", "name": " Energy (net) " }]
        })
    }

    #[test]
    fn its_columns_are_read_volume_first_and_each_taken_to_another() {
        let step = whole();
        let read: Vec<String> = (1..=12).map(|i| format!("c{i}")).collect();
        assert_eq!(columns(&step), read);
        assert_eq!(first_of(&step), ("c1".into(), "c1~lng_Energy__net_".into()));
        let mapped = map_columns(&step, &|c| format!("{c}~a"));
        let to: Vec<String> = read.iter().map(|c| format!("{c}~a")).collect();
        assert_eq!(columns(&mapped), to);
        assert_eq!(map_columns(&mapped, &|c| c.replace("~a", "")), step);
        let stated = json!({
            "volume": { "transferred": "v" }, "quality": { "density": "d", "grossMass": "h" },
            "vapour": { "energy": "e" }, "columns": []
        });
        assert_eq!(columns(&stated), ["v", "d", "h", "e"]);
    }

    #[test]
    fn every_value_has_a_unit_of_the_registry_and_only_what_the_settings_leave_is_calculated() {
        for energy in ENERGY_UNITS {
            for output in OUTPUTS {
                let unit = get_unit(output_unit(output, energy));
                assert!(unit.is_some(), "{output} in {energy}");
            }
        }
        let calculated = |step: &Value| -> Vec<&str> {
            let all = OUTPUTS.into_iter();
            all.filter(|o| calculates(o, step)).collect()
        };
        assert_eq!(calculated(&whole()), OUTPUTS);
        let bare = json!({
            "volume": { "transferred": "v" }, "quality": { "density": "d", "grossMass": "h" }
        });
        assert_eq!(
            calculated(&bare),
            ["delivered_energy", "mass", "lng_energy"]
        );
    }

    #[test]
    fn a_limit_is_named_with_what_the_row_has_instead() {
        assert_eq!(
            limit_text(3, 0, 114.99999999999997 + 8.0).text,
            "the density method takes LNG from 90 K to below 115 K, and row 3 is at 123 K"
        );
        assert_eq!(
            limit_text(1, 5, 26.98321).text,
            "the density method takes LNG with a molar mass from 16 to 25 kg/kmol, and row 1 has 26.9832 kg/kmol"
        );
        for limit in 0..LIMITS.len() {
            assert!(limit_text(1, limit, 5.0).text.contains("row 1"));
        }
    }
}
