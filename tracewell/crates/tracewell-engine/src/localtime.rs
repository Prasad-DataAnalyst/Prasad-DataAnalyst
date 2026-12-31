//! Local time (SAD decision D-43), as the TypeScript src/steps/localtime.ts: a column of times kept
//! without their offset from UTC, read as the local times of a zone of the IANA Time Zone Database,
//! another name of one, or a fixed offset from UTC. Its column of instants replaces the column it
//! reads, before every filter. The checks run in the same order with the same messages.
//!
//! The reading is SQL over the layer below the step, so cell edits and exclusions reach it as they
//! reach every other column: tw_local_time reads each local time (zones.rs), and window functions
//! tell apart the times the clocks repeated by the order of each series, as readLocalTimes does. A
//! series (the rows with the same values in the series columns) is read in row order, or in
//! reverse when its last time is before its first. Among its times that one going back of the
//! clocks repeated, a time before one already read starts the second pass, and from then on every
//! time is the later instant; a time equal to the latest already read is the second of a pair, so
//! the later; any other is the earlier. Excluded rows are not read, and have no instant.

use crate::checks::type_text;
use crate::error::{EngineError, Result, Text};
use crate::import::{quote_ident, quote_text};
use crate::join::js_text;
use crate::steps::{Below, Derived, StageColumn};
use crate::time::iso_from_millis;
use crate::tx;
use crate::zones::{Reading, TimeZone, find_zone, registry};
use duckdb::Connection;
use duckdb::arrow::array::{Array, ArrayRef, AsArray, Int64Array, RecordBatch};
use duckdb::arrow::datatypes::{DataType, Int32Type, Int64Type};
use duckdb::vscalar::{ArrowFunctionSignature, VArrowScalar};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::error::Error;
use std::sync::Arc;

/// The detection method a step records on the column it makes.
const METHOD: &str = "local-time";

/// The column ID the step gives the column of instants that replaces the one it reads.
pub fn column_id(column: &str) -> String {
    format!("{column}~utc")
}

/// What the step needs: the column it reads, the zone as the step names it and as the registry
/// does, and the series columns.
pub struct Plan {
    pub source: StageColumn,
    pub name: String,
    pub id: String,
    pub zone: TimeZone,
    pub by: Vec<StageColumn>,
}

/// What the views read to work the column out: the column of local times, the zone as the step
/// names it, and the series columns.
#[derive(Clone, Debug)]
pub struct Read {
    pub column: String,
    pub zone: String,
    pub fixed: bool,
    pub by: Vec<StageColumn>,
}

fn invalid(message: impl Into<Text>, fix: impl Into<Text>) -> EngineError {
    EngineError::invalid(message, fix)
}

fn find<'a>(cols: &'a [StageColumn], id: Option<&Value>) -> Result<&'a StageColumn> {
    cols.iter()
        .find(|c| id.and_then(Value::as_str) == Some(c.id()))
        .ok_or_else(|| {
            EngineError::not_found(
                tx!("There is no column {} at this step.", js_text(id)),
                tx!("Choose a listed column."),
            )
        })
}

/// Checks a local-time step against the working view so far (localTimePlanFor).
pub fn plan(step: &Value, cols: &[StageColumn]) -> Result<Plan> {
    let source = find(cols, step.get("columnId"))?;
    let name = source.name();
    if source.typ() != "datetime" {
        return Err(invalid(
            tx!(
                "{} holds {} values; only date-time columns can be read as local times.",
                name,
                type_text(source.typ())
            ),
            tx!("Choose a date-time column, or change the column type first."),
        ));
    }
    let tz = &source.schema["timezone"];
    if tz["method"] == METHOD && source.derived_from().is_some() {
        return Err(invalid(
            tx!(
                "{} has already been read as local times by step {}.",
                name,
                js_text(source.schema["derivedFrom"].get("step"))
            ),
            tx!("Remove that step first to read the times in another zone."),
        ));
    }
    let instants = !tz.is_null() && tz["value"] != "naive-assumed-utc";
    if instants && !tz["overriddenBy"].is_null() {
        return Err(invalid(
            tx!(
                "The time zone of {} was set to {} in audit entry {}, so its times are already instants.",
                name,
                js_text(tz.get("value")),
                js_text(tz.get("overriddenBy"))
            ),
            tx!(
                "Set its time zone back to naive-assumed-utc first, then read its times as local times."
            ),
        ));
    }
    if instants {
        return Err(invalid(
            tx!(
                "The times in {} carry their offset from UTC, so they are already instants.",
                name
            ),
            tx!("Choose a column whose times name no time zone."),
        ));
    }
    if tz["method"] == "mixed-zones" {
        return Err(invalid(
            tx!(
                "Some times in {} carry their offset from UTC and some do not, so they cannot all be read as local times.",
                name
            ),
            tx!(
                "Correct the source so that its times all carry their offset or all name no zone, then import it again."
            ),
        ));
    }
    let given = step.get("zone");
    let Some((id, zone)) = given.and_then(Value::as_str).and_then(find_zone) else {
        return Err(invalid(
            tx!("There is no time zone {}.", js_text(given)),
            tx!("Choose a listed time zone, or a fixed offset from UTC such as UTC+05:30."),
        ));
    };
    let Some(ids) = step
        .get("by")
        .and_then(Value::as_array)
        .filter(|ids| ids.iter().all(Value::is_string))
    else {
        return Err(invalid(
            tx!("The series columns are not a list of column IDs."),
            tx!("Give the columns that tell series apart, or none."),
        ));
    };
    let mut by: Vec<StageColumn> = Vec::new();
    for v in ids {
        let c = find(cols, Some(v))?;
        if c.id() == source.id() {
            return Err(invalid(
                tx!(
                    "{} is the time column, so it cannot also tell series apart.",
                    c.name()
                ),
                tx!("Choose other series columns."),
            ));
        }
        if by.iter().any(|b| b.id() == c.id()) {
            return Err(invalid(
                tx!("{} is named twice as a series column.", c.name()),
                tx!("Name each series column once."),
            ));
        }
        by.push(c.clone());
    }
    Ok(Plan {
        source: source.clone(),
        name: given
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        id,
        zone,
        by,
    })
}

/// How a step names its zone: the zone, or the other name and the zone it leads to.
fn zone_text(plan: &Plan) -> String {
    zone_name(&plan.name, &plan.id)
}

/// How a step names a zone it was given by `name`, which leads to the registry's `id`.
pub fn zone_name(name: &str, id: &str) -> String {
    if name == id {
        id.to_string()
    } else {
        format!("{name} ({id})")
    }
}

/// The release of the time zone database the registry holds.
pub fn registry_version() -> String {
    registry().file["version"]
        .as_str()
        .unwrap_or_default()
        .to_string()
}

/// What the views read to work the step's column out.
pub fn read_of(plan: &Plan) -> Read {
    Read {
        column: plan.source.id().to_string(),
        zone: plan.name.clone(),
        fixed: plan.zone.fixed(),
        by: plan.by.clone(),
    }
}

/// What the step would make of the times in `view` (the working view before it, which `cols`
/// describes), refusing times its zone's clocks skipped and times outside the years it can read
/// (localTimeOf).
pub fn summary_of(
    conn: &Connection,
    view: &str,
    step: &Value,
    cols: &[StageColumn],
) -> Result<Value> {
    let plan = plan(step, cols)?;
    let found = found(conn, view, &read_of(&plan))?;
    require_readable(&found, &plan)?;
    Ok(summary(&found, &plan))
}

/// The column of instants that replaces the one the step (with its ID) reads, and how the views
/// work it out.
pub fn derived(step: &Value, plan: &Plan) -> (StageColumn, Derived) {
    let source = plan.source.id().to_string();
    let id = column_id(&source);
    let mut schema = plan.source.schema.clone();
    schema["id"] = json!(id);
    schema["timezone"] = json!({
        "value": "utc",
        "confidence": "high",
        "assumed": false,
        "source": "user",
        "method": METHOD,
        "evidence": format!(
            "Read as local times in {} by step {}.",
            zone_text(plan),
            step["id"].as_str().unwrap_or_default()
        ),
    });
    schema["derivedFrom"] = json!({ "column": source, "step": step["id"] });
    let mut reads = vec![source.clone()];
    reads.extend(plan.by.iter().map(|c| c.id().to_string()));
    let read = read_of(plan);
    (
        StageColumn {
            schema,
            kind: plan.source.kind,
        },
        Derived {
            id,
            source,
            reads,
            sql: String::new(),
            below: Below::LocalTime(read),
        },
    )
}

/// A series column as the series are told apart: its canonical cell (canonicalCell), which for a
/// geometry is its canonical JSON.
pub fn series_expr(c: &StageColumn) -> String {
    let q = quote_ident(c.id());
    if c.typ() == "geometry" {
        format!("tw_geo_canonical({q})")
    } else {
        q
    }
}

/// The instant a row's local time is, from the columns `reading` adds.
fn instant(t: &str) -> String {
    format!(
        "CASE WHEN __lt_x THEN NULL WHEN __lt_k = 1 THEN CASE WHEN {} THEN __lt_l ELSE __lt_e END ELSE __lt_e END",
        later(t)
    )
}

/// Whether a repeated local time is read as the later instant.
fn later(t: &str) -> String {
    format!("coalesce(__lt_s, false) OR coalesce({t} = __lt_m, false)")
}

/// The rows of `below` with what reading their local times finds, in columns of its own: the kind
/// of reading (__lt_k: 0 one instant, 1 two, 2 none, 3 outside the registry), the earlier and the
/// later instant (__lt_e, __lt_l), the change of the clocks (__lt_c), whether the row is left out
/// (__lt_x), whether its series is read in reverse (__lt_d), the latest time read before it among
/// the times the same change repeated (__lt_m), and whether the second pass has started (__lt_s).
/// `excluded` is a relation of the row IDs (`rid`) the view leaves out.
pub fn reading(below: &str, r: &Read, excluded: Option<&str>) -> String {
    let t = quote_ident(&r.column);
    let z = quote_text(&r.zone);
    let x = excluded.map_or_else(
        || "false".to_string(),
        |e| format!("__rid IN (SELECT rid FROM {e})"),
    );
    let series: String =
        r.by.iter()
            .map(|c| format!(", {}", series_expr(c)))
            .collect();
    let read = format!(
        "SELECT *, tw_local_time({z}, {t}, 0) AS __lt_k, tw_local_time({z}, {t}, 1) AS __lt_e, \
         tw_local_time({z}, {t}, 2) AS __lt_l, tw_local_time({z}, {t}, 3) AS __lt_c, \
         {x} AS __lt_x FROM ({below}) __b"
    );
    let whole = format!(
        "PARTITION BY __lt_x{series} ORDER BY __rid \
         ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING"
    );
    let ends = format!(
        "SELECT *, last_value({t} IGNORE NULLS) OVER ({whole}) < first_value({t} IGNORE NULLS) OVER ({whole}) \
         AS __lt_d FROM ({read}) __b"
    );
    let group = format!(
        "PARTITION BY __lt_x, __lt_k, __lt_c{series} ORDER BY CASE WHEN __lt_d THEN -__rid ELSE __rid END"
    );
    let latest = format!(
        "SELECT *, max({t}) OVER ({group} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS __lt_m \
         FROM ({ends}) __b"
    );
    format!(
        "SELECT *, bool_or({t} < __lt_m) OVER ({group} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) \
         AS __lt_s FROM ({latest}) __b"
    )
}

/// The layer that adds the column of instants `id` to `below` (whose rows are named `__b`).
pub fn layer(below: &str, r: &Read, id: &str, excluded: Option<&str>) -> String {
    let t = quote_ident(&r.column);
    let x = excluded.map_or_else(
        || "false".to_string(),
        |e| format!("__rid IN (SELECT rid FROM {e})"),
    );
    if r.fixed {
        // A fixed offset reads every time once: no series, no order.
        return format!(
            "SELECT *, CASE WHEN {x} THEN NULL ELSE tw_local_time({}, {t}, 1) END AS {} FROM ({below}) __b",
            quote_text(&r.zone),
            quote_ident(id)
        );
    }
    format!(
        "SELECT * EXCLUDE (__lt_k, __lt_e, __lt_l, __lt_c, __lt_x, __lt_d, __lt_m, __lt_s), {} AS {} \
         FROM ({}) __b",
        instant(&t),
        quote_ident(id),
        reading(below, r, excluded)
    )
}

/// What reading the times of a view finds (LocalTimeReading, less the instants).
#[derive(Debug, Default, PartialEq)]
pub struct Found {
    pub read: u64,
    pub repeated: u64,
    pub later: u64,
    pub skipped: u64,
    pub outside: u64,
    /// The first row (by row ID) whose time was skipped, or outside the registry, and that time.
    pub first_skipped: Option<(i64, i64)>,
    pub first_outside: Option<(i64, i64)>,
    /// The earliest and latest instants read.
    pub earliest: Option<i64>,
    pub latest: Option<i64>,
}

/// Reads the times of `view` (a relation of the rows the step reads, with `__rid`) as the step
/// would, and counts what it finds.
pub fn found(conn: &Connection, view: &str, r: &Read) -> Result<Found> {
    let t = quote_ident(&r.column);
    let sql = format!(
        "SELECT count(*) FILTER (WHERE __lt_k = 0 OR __lt_k = 1), \
                count(*) FILTER (WHERE __lt_k = 1), \
                count(*) FILTER (WHERE __lt_k = 1 AND ({later})), \
                count(*) FILTER (WHERE __lt_k = 2), \
                count(*) FILTER (WHERE __lt_k = 3), \
                min(__rid) FILTER (WHERE __lt_k = 2), arg_min({t}, __rid) FILTER (WHERE __lt_k = 2), \
                min(__rid) FILTER (WHERE __lt_k = 3), arg_min({t}, __rid) FILTER (WHERE __lt_k = 3), \
                min({instant}), max({instant}) \
         FROM ({reading}) __b",
        later = later(&t),
        instant = instant(&t),
        reading = reading(&format!("SELECT * FROM {view}"), r, None),
    );
    let found = conn.query_row(&sql, [], |row| {
        let count = |i: usize| row.get::<_, i64>(i).map(|n| n.max(0) as u64);
        let pair = |i: usize| -> duckdb::Result<Option<(i64, i64)>> {
            Ok(row
                .get::<_, Option<i64>>(i)?
                .zip(row.get::<_, Option<i64>>(i + 1)?))
        };
        Ok(Found {
            read: count(0)?,
            repeated: count(1)?,
            later: count(2)?,
            skipped: count(3)?,
            outside: count(4)?,
            first_skipped: pair(5)?,
            first_outside: pair(7)?,
            earliest: row.get(9)?,
            latest: row.get(10)?,
        })
    })?;
    Ok(found)
}

/// A local time as messages write it: 2026-03-29 01:30:00.
fn local_text(wall: i64) -> String {
    iso_from_millis(wall)[..19].replace('T', " ")
}

/// The years the registry holds, as messages write them: 1970 and 2037.
pub fn registry_years() -> (String, String) {
    let r = registry();
    (
        iso_from_millis(r.from)[..4].to_string(),
        iso_from_millis(r.to - 1)[..4].to_string(),
    )
}

/// Refuses what the step found when the zone's clocks skipped a time, or a time is outside the
/// years it can read (requireReadable).
pub fn require_readable(found: &Found, plan: &Plan) -> Result<()> {
    let name = plan.source.name();
    let zone = zone_text(plan);
    if let Some((row, wall)) = found.first_skipped {
        return Err(invalid(
            tx!(
                "{} holds times that never happened in {}, whose clocks jumped forward over them: {} in all, the first {} on row {}.",
                name,
                zone,
                found.skipped.to_string(),
                local_text(wall),
                (row + 1).to_string()
            ),
            tx!(
                "Choose the zone the times were kept in, or a fixed offset such as UTC+01:00 if the clocks were never changed; or exclude those rows."
            ),
        ));
    }
    if let Some((row, wall)) = found.first_outside {
        if plan.zone.fixed() {
            return Err(invalid(
                tx!(
                    "{} holds times that at {} would be before the year 1 or after the year 9999: {} in all, the first {} on row {}.",
                    name,
                    zone,
                    found.outside.to_string(),
                    local_text(wall),
                    (row + 1).to_string()
                ),
                tx!("Exclude those rows."),
            ));
        }
        let (first, last) = registry_years();
        return Err(invalid(
            tx!(
                "{} holds times outside the years the time-zone registry holds for {}, {} to {} in UTC: {} in all, the first {} on row {}.",
                name,
                zone,
                first,
                last,
                found.outside.to_string(),
                local_text(wall),
                (row + 1).to_string()
            ),
            tx!(
                "Choose a fixed offset such as UTC+01:00, which holds for any year, or exclude those rows."
            ),
        ));
    }
    Ok(())
}

/// What the step makes of the times, as previews, results and the audit log state it
/// (localTimeSummary).
pub fn summary(found: &Found, plan: &Plan) -> Value {
    let changes = match (found.earliest, found.latest) {
        (Some(from), Some(to)) => plan.zone.changes(from, to).len(),
        _ => 0,
    };
    json!({
        "zone": plan.name,
        "zoneId": plan.id,
        "registryVersion": registry_version(),
        "read": found.read,
        "repeated": found.repeated,
        "later": found.later,
        "changes": changes,
    })
}

/// The step in plain language, with its template for the interface to translate
/// (describeLocalTime).
pub fn describe(step: &Value, cols: &[StageColumn]) -> Text {
    let given = step.get("columnId");
    let name = cols
        .iter()
        .find(|c| given.and_then(Value::as_str) == Some(c.id()))
        .map_or_else(|| js_text(given), |c| c.name().to_string());
    let Ok(plan) = plan(step, cols) else {
        return tx!(
            "Read {} as local times in {}",
            name,
            js_text(step.get("zone"))
        );
    };
    if plan.zone.fixed() {
        return tx!("Read {} as times at {}", name, plan.id);
    }
    let zone = zone_text(&plan);
    let version = registry_version();
    if plan.by.is_empty() {
        return tx!(
            "Read {} as local times in {}, from the time zone database {}",
            name,
            zone,
            version
        );
    }
    let series: Vec<&str> = plan.by.iter().map(StageColumn::name).collect();
    tx!(
        "Read {} as local times in {}, from the time zone database {}, each series of {} in time order",
        name,
        zone,
        version,
        series.join(", ")
    )
}

// ---------------------------------------------------------------------------------------------
// The time-zone list (listTimeZones)

/// The offsets a zone keeps from `start` (seconds since 1970) to the registry's end, in order of
/// first use (offsetsFrom).
fn offsets_from(zone: &Value, start: i64) -> Vec<Value> {
    let mut kept = zone["initial"].as_u64().unwrap_or(0);
    let mut used = Vec::new();
    for change in zone["changes"].as_array().into_iter().flatten() {
        let (t, k) = (
            change[0].as_i64().unwrap_or(0),
            change[1].as_u64().unwrap_or(0),
        );
        if t <= start {
            kept = k;
        } else {
            used.push(k);
        }
    }
    let mut order: Vec<u64> = Vec::new();
    for k in std::iter::once(kept).chain(used) {
        if !order.contains(&k) {
            order.push(k);
        }
    }
    order
        .into_iter()
        .map(|k| zone["offsets"][k as usize].clone())
        .collect()
}

/// The time zones a local-time step may name (listTimeZones): each zone of the registry with the
/// offsets its clocks keep in the registry's last year, the other names that lead to the zones and
/// the countries they name, with the release and the SHA-256 of the registry's file.
pub fn list_time_zones() -> Value {
    let r = registry();
    let file = &r.file;
    let last_year = &iso_from_millis(r.to - 1)[..4];
    let start = crate::time::millis_from_iso(&format!("{last_year}-01-01T00:00:00.000Z"))
        .unwrap_or(0)
        / 1000;
    let zones: Vec<Value> = file["zones"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|z| {
            json!({
                "id": z["id"],
                "countries": z["countries"],
                "comment": z["comment"],
                "offsets": offsets_from(z, start),
            })
        })
        .collect();
    json!({
        "version": file["version"],
        "sha256": r.sha256,
        "source": file["source"],
        "from": file["from"],
        "to": file["to"],
        "countries": file["countries"],
        "zones": zones,
        "links": file["links"],
    })
}

// ---------------------------------------------------------------------------------------------
// tw_local_time(zone, wall, part)

type Out = std::result::Result<Arc<dyn Array>, Box<dyn Error>>;

fn text_at(a: &ArrayRef, i: usize) -> Option<&str> {
    if a.is_null(i) {
        return None;
    }
    match a.data_type() {
        DataType::Utf8 => Some(a.as_string::<i32>().value(i)),
        DataType::LargeUtf8 => Some(a.as_string::<i64>().value(i)),
        DataType::Utf8View => Some(a.as_string_view().value(i)),
        _ => None,
    }
}

/// What reading a local time finds, as one number: `part` 0 is the kind (0 one instant, 1 two,
/// 2 none, 3 outside the registry), 1 the earlier or only instant, 2 the later or only instant,
/// 3 the index of the change of the clocks that repeated or skipped it.
pub fn reading_part(reading: Reading, part: i32) -> Option<i64> {
    match (reading, part) {
        (Reading::Unique(_), 0) => Some(0),
        (Reading::Repeated { .. }, 0) => Some(1),
        (Reading::Skipped { .. }, 0) => Some(2),
        (Reading::Outside, 0) => Some(3),
        (Reading::Unique(utc), 1 | 2) => Some(utc),
        (Reading::Repeated { earlier, .. }, 1) => Some(earlier),
        (Reading::Repeated { later, .. }, 2) => Some(later),
        (Reading::Repeated { change, .. } | Reading::Skipped { change }, 3) => {
            i64::try_from(change).ok()
        }
        _ => None,
    }
}

/// tw_local_time(zone, wall, part): reading_part of the local time `wall` (milliseconds, counted
/// as if it were UTC) in the zone a name gives, or NULL for no time or a name that gives none.
struct LocalTime;

impl VArrowScalar for LocalTime {
    type State = ();

    fn invoke(_: &(), batch: RecordBatch) -> Out {
        let mut zones: HashMap<String, Option<TimeZone>> = HashMap::new();
        let names = batch.column(0);
        let walls = batch.column(1).as_primitive_opt::<Int64Type>();
        let parts = batch.column(2).as_primitive_opt::<Int32Type>();
        let out: Int64Array = (0..batch.num_rows())
            .map(|i| {
                let (walls, parts) = (walls?, parts?);
                if walls.is_null(i) || parts.is_null(i) {
                    return None;
                }
                let name = text_at(names, i)?;
                let zone = zones
                    .entry(name.to_string())
                    .or_insert_with(|| find_zone(name).map(|(_, z)| z))
                    .as_ref()?;
                reading_part(zone.read_local(walls.value(i))?, parts.value(i))
            })
            .collect();
        Ok(Arc::new(out))
    }

    fn signatures() -> Vec<ArrowFunctionSignature> {
        vec![ArrowFunctionSignature::exact(
            vec![DataType::Utf8, DataType::Int64, DataType::Int32],
            DataType::Int64,
        )]
    }
}

/// Makes the function known to the database behind `conn`; every connection to it sees it.
pub fn register(conn: &Connection) -> duckdb::Result<()> {
    conn.register_scalar_function::<LocalTime>("tw_local_time")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse::Kind;

    fn col(id: &str, name: &str, typ: &str, timezone: Value) -> StageColumn {
        StageColumn {
            schema: json!({
                "id": id,
                "name": name,
                "type": { "value": typ },
                "timezone": timezone,
            }),
            kind: if typ == "datetime" {
                Kind::DateTime
            } else {
                Kind::String
            },
        }
    }

    fn naive() -> Value {
        json!({ "value": "naive-assumed-utc", "method": "no-zone" })
    }

    fn cols() -> Vec<StageColumn> {
        vec![
            col("c0", "Well", "string", Value::Null),
            col("c1", "Time", "datetime", naive()),
        ]
    }

    fn ms(iso: &str) -> i64 {
        crate::time::millis_from_iso(&format!("{iso}.000Z")).unwrap()
    }

    /// The instants a log of (well, local time) rows reads as in London, through SQL as the views
    /// work them out, with the rows in `excluded` left out.
    fn read_log(
        rows: &[(&str, Option<&str>)],
        by: &[&str],
        excluded: &[i64],
    ) -> (Vec<Option<String>>, Found) {
        let conn = Connection::open_in_memory().unwrap();
        register(&conn).unwrap();
        crate::geofn::register(&conn).unwrap();
        conn.execute_batch(
            "CREATE TABLE log (__rid BIGINT, c0 VARCHAR, c1 BIGINT); CREATE TABLE gone (rid BIGINT);",
        )
        .unwrap();
        for (i, (well, time)) in rows.iter().enumerate() {
            conn.execute(
                "INSERT INTO log VALUES (?, ?, ?)",
                duckdb::params![i as i64, well, time.map(ms)],
            )
            .unwrap();
        }
        for r in excluded {
            conn.execute("INSERT INTO gone VALUES (?)", duckdb::params![r])
                .unwrap();
        }
        let step = json!({ "id": "s1", "kind": "local_time", "columnId": "c1", "zone": "Europe/London", "by": by });
        let p = plan(&step, &cols()).unwrap();
        let (_, d) = derived(&step, &p);
        let Below::LocalTime(read) = &d.below else {
            panic!("it reads local times");
        };
        let read = read.clone();
        let excluded_rel = (!excluded.is_empty()).then_some("gone");
        let sql = format!(
            "SELECT \"c1~utc\" FROM ({}) ORDER BY __rid",
            layer("SELECT * FROM log", &read, "c1~utc", excluded_rel)
        );
        let mut stmt = conn.prepare(&sql).unwrap();
        let got: Vec<Option<String>> = stmt
            .query_map([], |r| r.get::<_, Option<i64>>(0))
            .unwrap()
            .map(|v| v.unwrap().map(|u| iso_from_millis(u)[11..16].to_string()))
            .collect();
        let view = if excluded.is_empty() {
            "log".to_string()
        } else {
            "(SELECT * FROM log WHERE __rid NOT IN (SELECT rid FROM gone))".to_string()
        };
        (got, found(&conn, &view, &read).unwrap())
    }

    const DAY: &str = "2026-10-25T";

    fn day(rows: &[(&'static str, &'static str)]) -> Vec<(&'static str, Option<String>)> {
        rows.iter()
            .map(|(w, t)| (*w, Some(format!("{DAY}{t}:00"))))
            .collect()
    }

    fn run(
        rows: &[(&str, Option<String>)],
        by: &[&str],
        excluded: &[i64],
    ) -> (Vec<Option<String>>, Found) {
        let rows: Vec<(&str, Option<&str>)> =
            rows.iter().map(|(w, t)| (*w, t.as_deref())).collect();
        read_log(&rows, by, excluded)
    }

    fn hm(v: &[&str]) -> Vec<Option<String>> {
        v.iter()
            .map(|s| (!s.is_empty()).then(|| s.to_string()))
            .collect()
    }

    #[test]
    fn reads_the_times_the_clocks_repeated_in_the_order_of_each_series() {
        // As readLocalTimes: the first pass is the earlier instant, the second the later.
        let (got, f) = run(
            &day(&[
                ("A", "00:30"),
                ("A", "01:00"),
                ("A", "01:30"),
                ("A", "01:00"),
                ("A", "01:30"),
                ("A", "02:00"),
            ]),
            &[],
            &[],
        );
        assert_eq!(
            got,
            hm(&["23:30", "00:00", "00:30", "01:00", "01:30", "02:00"])
        );
        assert_eq!((f.read, f.repeated, f.later), (6, 4, 2));
        // Newest first: read from the last row.
        let (got, _) = run(
            &day(&[
                ("A", "02:00"),
                ("A", "01:30"),
                ("A", "01:00"),
                ("A", "01:30"),
                ("A", "01:00"),
                ("A", "00:30"),
            ]),
            &[],
            &[],
        );
        assert_eq!(
            got,
            hm(&["02:00", "01:30", "01:00", "00:30", "00:00", "23:30"])
        );
        // A time equal to the one before it is the second of the pair.
        let (got, _) = run(
            &day(&[
                ("A", "01:00"),
                ("A", "01:00"),
                ("A", "01:30"),
                ("A", "01:30"),
            ]),
            &[],
            &[],
        );
        assert_eq!(got, hm(&["00:00", "01:00", "00:30", "01:30"]));
        // Once the clocks are seen going back, every time after is the later.
        let (got, _) = run(
            &day(&[
                ("A", "01:00"),
                ("A", "01:15"),
                ("A", "01:00"),
                ("A", "01:15"),
                ("A", "01:45"),
            ]),
            &[],
            &[],
        );
        assert_eq!(got, hm(&["00:00", "00:15", "01:00", "01:15", "01:45"]));
        // Each series on its own, however its rows are mixed with another's.
        let mixed = day(&[
            ("A", "01:00"),
            ("B", "01:00"),
            ("A", "01:30"),
            ("B", "01:30"),
            ("A", "01:00"),
            ("B", "01:00"),
            ("A", "01:30"),
            ("B", "01:30"),
        ]);
        let (got, _) = run(&mixed, &["c0"], &[]);
        assert_eq!(
            got,
            hm(&[
                "00:00", "00:00", "00:30", "00:30", "01:00", "01:00", "01:30", "01:30"
            ])
        );
        let (got, _) = run(&mixed, &[], &[]);
        assert_eq!(got[1].as_deref(), Some("01:00"));
    }

    #[test]
    fn leaves_out_excluded_rows_and_empty_times() {
        let mut rows = day(&[("A", "01:00"), ("A", "01:00"), ("A", "01:00")]);
        rows.push(("A", None));
        let (got, f) = run(&rows, &[], &[]);
        assert_eq!(got, hm(&["00:00", "01:00", "01:00", ""]));
        assert_eq!(f.read, 3);
        // Without row 0, row 1 is the first pass; row 0 itself has no instant.
        let (got, f) = run(&rows, &[], &[0]);
        assert_eq!(got, hm(&["", "00:00", "01:00", ""]));
        assert_eq!((f.read, f.repeated, f.later), (2, 2, 1));
    }

    #[test]
    fn counts_skipped_and_outside_times_and_names_the_first_of_each() {
        let rows = vec![
            ("A", Some("2026-03-29T00:30:00".to_string())),
            ("A", Some("2026-03-29T01:30:00".to_string())),
            ("A", Some("1969-12-31T23:00:00".to_string())),
            ("A", Some("2026-03-29T01:45:00".to_string())),
        ];
        let (got, f) = run(&rows, &[], &[]);
        assert_eq!(got, hm(&["00:30", "", "", ""]));
        assert_eq!((f.skipped, f.outside), (2, 1));
        assert_eq!(f.first_skipped, Some((1, ms("2026-03-29T01:30:00"))));
        assert_eq!(f.first_outside, Some((2, ms("1969-12-31T23:00:00"))));
        let step =
            json!({ "kind": "local_time", "columnId": "c1", "zone": "Europe/London", "by": [] });
        let e = require_readable(&f, &plan(&step, &cols()).unwrap()).unwrap_err();
        assert_eq!(
            e.message,
            "Time holds times that never happened in Europe/London, whose clocks jumped forward over them: 2 in all, the first 2026-03-29 01:30:00 on row 2."
        );
        let outside = Found {
            first_outside: f.first_outside,
            outside: 1,
            ..Found::default()
        };
        let e = require_readable(&outside, &plan(&step, &cols()).unwrap()).unwrap_err();
        assert_eq!(
            e.message,
            "Time holds times outside the years the time-zone registry holds for Europe/London, 1970 to 2037 in UTC: 1 in all, the first 1969-12-31 23:00:00 on row 3."
        );
    }

    #[test]
    fn refuses_as_the_typescript_engine_does() {
        let refusal = |patch: Value, cols: &[StageColumn]| {
            let mut step = json!({ "kind": "local_time", "columnId": "c1", "zone": "Europe/London", "by": [] });
            for (k, v) in patch.as_object().unwrap() {
                step[k] = v.clone();
            }
            plan(&step, cols).err().map(|e| e.message)
        };
        let c = cols();
        assert_eq!(refusal(json!({}), &c), None);
        assert_eq!(
            refusal(json!({ "columnId": "c0" }), &c).unwrap(),
            "Well holds string values; only date-time columns can be read as local times."
        );
        assert_eq!(
            refusal(json!({ "columnId": 7 }), &c).unwrap(),
            "There is no column 7 at this step."
        );
        assert_eq!(
            refusal(json!({ "zone": "UTC+5:30" }), &c).unwrap(),
            "There is no time zone UTC+5:30."
        );
        assert_eq!(
            refusal(json!({ "zone": ["Europe/Paris"] }), &c).unwrap(),
            "There is no time zone Europe/Paris."
        );
        assert_eq!(
            refusal(json!({ "by": "c0" }), &c).unwrap(),
            "The series columns are not a list of column IDs."
        );
        assert_eq!(
            refusal(json!({ "by": ["c1"] }), &c).unwrap(),
            "Time is the time column, so it cannot also tell series apart."
        );
        assert_eq!(
            refusal(json!({ "by": ["c0", "c0"] }), &c).unwrap(),
            "Well is named twice as a series column."
        );
        let with = |tz: Value| {
            vec![
                col("c0", "Well", "string", Value::Null),
                col("c1", "Time", "datetime", tz),
            ]
        };
        assert_eq!(
            refusal(
                json!({}),
                &with(json!({ "value": "utc", "method": "explicit-zone" }))
            )
            .unwrap(),
            "The times in Time carry their offset from UTC, so they are already instants."
        );
        assert_eq!(
            refusal(
                json!({}),
                &with(json!({ "value": "utc", "method": "user-override", "overriddenBy": 12 }))
            )
            .unwrap(),
            "The time zone of Time was set to utc in audit entry 12, so its times are already instants."
        );
        assert_eq!(
            refusal(
                json!({}),
                &with(json!({ "value": "naive-assumed-utc", "method": "mixed-zones" }))
            )
            .unwrap(),
            "Some times in Time carry their offset from UTC and some do not, so they cannot all be read as local times."
        );
    }

    #[test]
    fn describes_the_step_as_the_typescript_engine_does() {
        let c = cols();
        let text = |zone: &str, by: Value| {
            describe(
                &json!({ "kind": "local_time", "columnId": "c1", "zone": zone, "by": by }),
                &c,
            )
            .text
        };
        assert_eq!(
            text("UTC-03:30", json!([])),
            "Read Time as times at UTC-03:30"
        );
        assert_eq!(
            text("US/Central", json!(["c0"])),
            "Read Time as local times in US/Central (America/Chicago), from the time zone database 2026e, each series of Well in time order"
        );
        assert_eq!(
            text("Mars/Base", json!([])),
            "Read Time as local times in Mars/Base"
        );
    }

    #[test]
    fn lists_each_zone_with_the_offsets_it_keeps_now() {
        let list = list_time_zones();
        assert_eq!(list["version"], "2026e");
        let london = list["zones"]
            .as_array()
            .unwrap()
            .iter()
            .find(|z| z["id"] == "Europe/London")
            .unwrap();
        assert_eq!(
            london["offsets"],
            json!([[0, false, "GMT"], [3600, true, "BST"]])
        );
        let kathmandu = list["zones"]
            .as_array()
            .unwrap()
            .iter()
            .find(|z| z["id"] == "Asia/Kathmandu")
            .unwrap();
        assert_eq!(kathmandu["offsets"], json!([[20700, false, "+0545"]]));
    }
}
