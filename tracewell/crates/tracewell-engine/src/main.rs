//! tracewell-engine: the Tracewell engine protocol over stdin and stdout (JSON lines plus binary
//! frames), with DuckDB and Parquet underneath for files beyond browser memory.
//!
//!   tracewell-engine serve [--workdir DIR] [--memory-limit BYTES] [--threads N] [--owner NAME]
//!                          [--templates FILE] [--recovery DIR] [--policy FILE]
//!                          [--fixed-clock ISO [--clock-step-ms N]] [--seed N]
//!
//! The templates file keeps the user's mapping templates; by default it is
//! tracewell/mapping-templates.json in the user's configuration directory. The recovery folder
//! keeps each session's journal of unsaved work; by default it is tracewell/recovery in the
//! user's state directory.
//! The policy file is the administrator's rule-pack policy (FR-RUL-04): the publishers whose
//! signed rule-packs install, and locked pack versions. It is read at each install, so a changed
//! policy applies at once; without one, no rule-pack file installs.
//! The owner is the registered owner of this copy; every export manifest records it.
//! The memory limit is the budget of the whole process (default half the machine's RAM); DuckDB
//! gets a share of it (memory.rs).
//! The working folder holds the engine's database, the datasets' working files and what DuckDB
//! spills. By default it is a folder of its own in the system's temporary folder, which the engine
//! removes when its host closes its input; a folder the host names is the host's to remove.

mod attribution;
mod audit;
mod bi;
mod boil_off;
mod boil_off_step;
mod calculate;
mod canonical;
mod checks;
mod columns;
mod compare;
mod compared_basis;
mod compared_groups;
mod compared_split;
mod compared_values;
mod conventions;
mod coverage;
mod csv;
mod detect;
mod digest;
mod emission_data;
mod emissions;
mod emissions_step;
mod encoding;
mod engine;
mod error;
mod export;
mod flatgeobuf;
mod framing;
mod gas;
mod gas_step;
mod geo;
mod geodesy;
mod geofn;
mod geojson;
mod geopackage;
mod geopackage_import;
mod geotiff;
mod import;
mod issues;
mod join;
mod json;
mod kml;
mod kml_import;
mod lng;
mod lng_cargo;
mod lng_step;
mod localtime;
mod memory;
mod methane;
mod methane_export;
mod methane_rows;
mod methane_workbook;
mod methods;
mod montecarlo;
mod overrides;
mod parquet;
mod parse;
mod pause;
mod pdf;
mod pdf_parts;
mod production_report;
mod project;
mod quality;
mod recipes;
mod reconcile;
mod recovery;
mod report;
mod report_rows;
mod report_workbook;
mod resample;
mod roles;
mod rulepacks;
mod rules;
mod run_signals;
mod shapefile;
mod shapefile_import;
mod sniff;
mod sqlite;
mod statement;
mod statement_export;
mod step_conventions;
mod steps;
mod stream;
mod time;
mod units;
mod workbook;
mod xlsx;
mod zip;
mod zones;

use engine::{Engine, Shared};
use error::{EngineError, Result};
use framing::{Incoming, read_message};
use serde_json::{Value, json};
use std::io::{self, BufReader};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use time::{FixedClock, RandomIds, SeededIds, SystemClock, millis_from_iso};

struct Args {
    workdir: PathBuf,
    /// Whether the engine chose the working folder itself, and so removes it when it ends.
    own_workdir: bool,
    memory_limit: u64,
    threads: Option<u64>,
    fixed_clock: Option<i64>,
    clock_step: i64,
    seed: Option<u32>,
    owner: String,
    templates: Option<PathBuf>,
    recovery: Option<PathBuf>,
    policy: Option<PathBuf>,
}

fn parse_args(argv: &[String]) -> std::result::Result<Args, String> {
    let mut a = Args {
        workdir: std::env::temp_dir().join(format!("tracewell-engine-{}", std::process::id())),
        own_workdir: true,
        memory_limit: 0,
        threads: None,
        fixed_clock: None,
        clock_step: 1000,
        seed: None,
        // The product's owner, as the TypeScript build takes it from package.json's author.
        owner: env!("CARGO_PKG_AUTHORS").to_string(),
        templates: None,
        recovery: None,
        policy: None,
    };
    let mut it = argv.iter();
    while let Some(flag) = it.next() {
        let mut value = || it.next().cloned().ok_or(format!("{flag} needs a value"));
        match flag.as_str() {
            "serve" => {}
            "--workdir" => {
                a.workdir = PathBuf::from(value()?);
                a.own_workdir = false;
            }
            "--memory-limit" => {
                a.memory_limit = value()?.parse().map_err(|_| "--memory-limit takes bytes")?
            }
            "--threads" => {
                a.threads = Some(value()?.parse().map_err(|_| "--threads takes a number")?)
            }
            "--fixed-clock" => {
                a.fixed_clock = Some(
                    millis_from_iso(&value()?)
                        .ok_or("--fixed-clock takes YYYY-MM-DDTHH:mm:ss.sssZ")?,
                )
            }
            "--clock-step-ms" => {
                a.clock_step = value()?
                    .parse()
                    .map_err(|_| "--clock-step-ms takes a number")?
            }
            "--seed" => a.seed = Some(value()?.parse().map_err(|_| "--seed takes a number")?),
            "--owner" => a.owner = value()?,
            "--templates" => a.templates = Some(PathBuf::from(value()?)),
            "--recovery" => a.recovery = Some(PathBuf::from(value()?)),
            "--policy" => a.policy = Some(PathBuf::from(value()?)),
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(a)
}

/// Half the machine's memory, the budget SAD section 4.3 sets for DuckDB.
fn half_of_ram() -> u64 {
    std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|m| {
            m.lines()
                .find(|l| l.starts_with("MemTotal:"))
                .and_then(|l| l.split_whitespace().nth(1)?.parse::<u64>().ok())
        })
        .map_or(4 << 30, |kb| kb * 1024 / 2)
}

fn open(args: &Args) -> Result<Engine> {
    std::fs::create_dir_all(&args.workdir)?;
    let conn = duckdb::Connection::open(args.workdir.join("engine.duckdb"))?;
    // The spatial checks and the area filter call these from SQL.
    geofn::register(&conn)?;
    // Calculated columns compute each operation through these.
    calculate::register(&conn)?;
    // A reading of local times reads each time through this.
    localtime::register(&conn)?;
    // A gas's properties are calculated from each row's composition by this.
    gas::register(&conn)?;
    // The energy of an LNG cargo is calculated from its row by this.
    lng_cargo::register(&conn)?;
    // A boil-off is calculated from the rows of a series at once by this.
    boil_off::register(&conn)?;
    // What a cargo emitted is calculated from its row by this.
    emissions::register(&conn)?;
    let limit = if args.memory_limit == 0 {
        half_of_ram()
    } else {
        args.memory_limit
    };
    let duckdb_limit = memory::duckdb_limit(limit);
    let temp = args.workdir.join("spill");
    // Tracewell works offline: DuckDB must never fetch an extension, nor load one it finds on the
    // machine. Everything the engine uses is linked into it.
    conn.execute_batch(
        "SET autoinstall_known_extensions = false; SET autoload_known_extensions = false; \
         SET allow_community_extensions = false;",
    )?;
    conn.execute_batch(&format!(
        "SET memory_limit = '{duckdb_limit}B'; SET temp_directory = {}; SET preserve_insertion_order = true;{}",
        import::quote_text(&temp.to_string_lossy()),
        args.threads.map_or(String::new(), |t| format!(" SET threads = {t};")),
    ))?;
    let clock: Box<dyn time::Clock> = match args.fixed_clock {
        Some(start) => Box::new(FixedClock {
            next_ms: start,
            step_ms: args.clock_step,
        }),
        None => Box::new(SystemClock),
    };
    let ids: Box<dyn time::IdSource> = match args.seed {
        Some(seed) => Box::new(SeededIds(seed)),
        None => Box::new(RandomIds),
    };
    let threads = args.threads.map_or_else(
        || std::thread::available_parallelism().map_or(1, |n| n.get()),
        |t| t.max(1) as usize,
    );
    let mut engine = Engine::new(
        conn,
        args.workdir.clone(),
        clock,
        ids,
        limit,
        threads,
        args.owner.clone(),
    );
    engine.policy = args.policy.clone();
    engine.templates = templates_path(args);
    let recovery = recovery_path(args);
    // Without a journal the engine still works; it only cannot offer recovery.
    engine.journal = recovery::Journal::open(&recovery)
        .map_err(|e| eprintln!("tracewell-engine: no recovery journal: {}", e.message))
        .ok();
    Ok(engine)
}

/// Where the user's mapping templates are kept: the host's choice, else the default.
fn templates_path(args: &Args) -> PathBuf {
    args.templates
        .clone()
        .unwrap_or_else(|| default_templates(&args.workdir))
}

/// Where the journals of unsaved work are kept: the host's choice, else the default.
fn recovery_path(args: &Args) -> PathBuf {
    args.recovery
        .clone()
        .unwrap_or_else(|| default_recovery(&args.workdir))
}

/// Ends the engine once its host has closed its input (SAD section 12): asks the jobs still under
/// way to stop, waits a little for them to let go of the database, and removes the working folder
/// if the engine made it, so no copy of the data stays behind in the temporary folder. A folder
/// that holds the journals of unsaved work or the mapping templates, as it does where there is no
/// home folder, is kept.
fn close(shared: Arc<Shared>, args: &Args) {
    if let Ok(engine) = shared.engine.lock() {
        engine.cancel_all();
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while Arc::strong_count(&shared) > 1 && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    // The last handle closes the database, which a folder must not hold open to be removed.
    drop(shared);
    if removable_workdir(args) {
        let _ = std::fs::remove_dir_all(&args.workdir);
    }
}

/// Whether the working folder goes when the engine ends: only one the engine made, and only when
/// neither the journals of unsaved work nor the mapping templates are kept inside it.
fn removable_workdir(args: &Args) -> bool {
    args.own_workdir
        && !recovery_path(args).starts_with(&args.workdir)
        && !templates_path(args).starts_with(&args.workdir)
}

/// The user's state directory (XDG on Linux, ~/.local/state otherwise; LOCALAPPDATA on
/// Windows), or the working folder when there is no home to keep it in.
fn default_recovery(workdir: &std::path::Path) -> PathBuf {
    let state = std::env::var_os("XDG_STATE_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("LOCALAPPDATA").map(PathBuf::from))
        .or_else(|| {
            std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("state"))
        });
    match state {
        Some(dir) => dir.join("tracewell").join("recovery"),
        None => workdir.join("recovery"),
    }
}

/// The user's configuration directory (XDG on Linux, ~/.config otherwise), or the working
/// folder when there is no home to keep it in.
fn default_templates(workdir: &std::path::Path) -> PathBuf {
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("APPDATA").map(PathBuf::from))
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")));
    match config {
        Some(dir) => dir.join("tracewell").join("mapping-templates.json"),
        None => workdir.join("mapping-templates.json"),
    }
}

fn param(params: &[Value], i: usize) -> &Value {
    params.get(i).unwrap_or(&Value::Null)
}

fn call(shared: &Arc<Shared>, msg: &Incoming, method: &str, params: &[Value]) -> Result<Value> {
    if pause::HELD_WHILE_PAUSED.contains(&method) {
        shared
            .engine
            .lock()
            .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?
            .not_while_paused()?;
    }
    if method == "importFile" {
        return engine::import_file(shared, msg, param(params, 0), param(params, 1));
    }
    if method == "runChecks" {
        return engine::run_checks(shared, param(params, 0));
    }
    if method == "exportData" {
        return engine::export_data(shared, param(params, 0));
    }
    if method == "exportMethane" {
        return engine::export_methane(shared, param(params, 0));
    }
    if method == "saveProject" {
        return engine::save_project(shared, param(params, 0));
    }
    if method == "openProject" {
        return engine::open_project(shared, msg, param(params, 0));
    }
    if method == "decide" {
        return engine::decide(shared, param(params, 0));
    }
    if method == "recoverProject" {
        return engine::recover_project(shared);
    }
    if method == "compareDatasets" {
        return engine::compare_datasets(shared, param(params, 0));
    }
    if method == "productionReport" {
        return engine::production_report(shared, param(params, 0));
    }
    if method == "emissionStatements" {
        return engine::emission_statements(shared, param(params, 0));
    }
    if method == "reconcile" {
        return engine::reconcile(shared);
    }
    if method == "attribute" {
        return engine::attribute(shared);
    }
    if method == "setProfile" {
        return engine::set_profile(shared, param(params, 0));
    }
    if method == "installRulePack" {
        return engine::install_rule_pack(shared, msg, param(params, 0), param(params, 1));
    }
    if method == "planRecipe" {
        return engine::plan_recipe(shared, msg, param(params, 0), param(params, 1));
    }
    if method == "applyRecipe" {
        return engine::apply_recipe(
            shared,
            msg,
            param(params, 0),
            param(params, 1),
            param(params, 2),
        );
    }
    if method == "applyStep" {
        return engine::apply_step(shared, param(params, 0), param(params, 1), param(params, 2));
    }
    if method == "removeStep" {
        return engine::remove_step(shared, param(params, 0), param(params, 1), param(params, 2));
    }
    let mut e = shared
        .engine
        .lock()
        .map_err(|_| EngineError::internal(tx!("The engine lock is poisoned.")))?;
    match method {
        "hello" => Ok(e.hello()),
        "newProject" => e.new_project(param(params, 0)),
        "getProject" => e.summary(),
        "getSchema" => e.schema(param(params, 0), param(params, 1)),
        "getPlaces" => e.get_places(param(params, 0)),
        "getDensity" => e.get_density(param(params, 0)),
        "getSeries" => e.get_series(param(params, 0)),
        "previewStep" => e.preview_step(param(params, 0), param(params, 1)),
        "explainCell" => e.explain_cell(param(params, 0), param(params, 1), param(params, 2)),
        "listRulePacks" => e.list_rule_packs(),
        "listUnits" => e.list_units(param(params, 0)),
        "listCrs" => Ok(e.list_crs()),
        "listMethods" => Ok(e.list_methods()),
        "listTimeZones" => Ok(e.list_time_zones()),
        "listGasComponents" => Ok(e.list_gas_components()),
        "listEmissionFactors" => Ok(e.list_emission_factors()),
        "sniff" => e.sniff(msg, param(params, 0), param(params, 1)),
        "listMappingTemplates" => e.list_mapping_templates(),
        "saveMappingTemplate" => e.save_mapping_template(param(params, 0)),
        "deleteMappingTemplate" => e.delete_mapping_template(param(params, 0)),
        "saveRecipe" => e.save_recipe(param(params, 0)),
        "recoveryInfo" => e.recovery_info(),
        "discardRecovery" => e.discard_recovery(),
        "getRows" => e.rows(param(params, 0)),
        "getColumnStats" => e.column_stats(param(params, 0), param(params, 1)),
        "getColumnStates" => e.column_states(param(params, 0), param(params, 1)),
        "listAudit" => e.list_audit(param(params, 0)),
        "verifyAudit" => e.verify_audit(),
        "listIssues" => e.list_issues(param(params, 0)),
        "listOccurrences" => e.list_occurrences(param(params, 0), param(params, 1)),
        "listExportProfiles" => e.list_export_profiles(param(params, 0)),
        "getHealth" => e.health(param(params, 0)),
        "getMethaneHierarchy" => e.methane_hierarchy(),
        "getReconciliationSite" => e.reconciliation_site(param(params, 0)),
        "jobOutcome" => e.job_outcome(param(params, 0)),
        "cancelJob" => e.cancel_job(param(params, 0)),
        "pauseJob" => e.pause_job(param(params, 0)),
        "resumeJob" => e.resume_job(param(params, 0)),
        other => Err(EngineError::unsupported(format!("the call {other}"))),
    }
}

fn serve(args: Args) -> io::Result<()> {
    let engine = open(&args).map_err(|e| io::Error::other(e.message))?;
    let shared = Arc::new(Shared {
        engine: Mutex::new(engine),
        out: Mutex::new(Box::new(io::stdout())),
    });
    let mut input = BufReader::with_capacity(1 << 16, io::stdin().lock());
    while let Some(msg) = read_message(&mut input)? {
        let v = &msg.value;
        if v["kind"] != "call" {
            continue;
        }
        let id = v["id"].clone();
        let method = v["method"].as_str().unwrap_or("").to_string();
        let params: Vec<Value> = v["params"].as_array().cloned().unwrap_or_default();
        let reply = match call(&shared, &msg, &method, &params) {
            Ok(value) => json!({ "kind": "result", "id": id, "ok": true, "value": value }),
            Err(e) => json!({ "kind": "result", "id": id, "ok": false, "error": e.to_json() }),
        };
        // A finished export hands its package back as a byte frame under result.bytes.
        let bytes = (method == "jobOutcome" && reply["value"]["state"] == "done")
            .then(|| {
                let job = params.first().and_then(Value::as_str).unwrap_or("");
                shared.engine.lock().ok()?.job_bytes.get(job).cloned()
            })
            .flatten();
        // Bytes a call itself hands back (a saved recipe) go under value.bytes.
        let own = shared
            .engine
            .lock()
            .ok()
            .and_then(|mut e| e.reply_bytes.take());
        match (bytes, own) {
            (Some(b), _) => {
                // The bytes go where the TypeScript engine has them: an export's package before
                // its manifest, a saved project's file last.
                let framed = framing::with_bytes(
                    &reply,
                    |v, marker| {
                        if let Some(result) = v["value"]["result"].as_object_mut() {
                            let at = result
                                .keys()
                                .position(|k| k == "manifest")
                                .unwrap_or(result.len());
                            result.shift_insert(at, "bytes".into(), marker);
                        }
                    },
                    b.len(),
                );
                shared.send_framed(&framed, &[&b]);
            }
            (None, Some(b)) if reply["ok"] == true => {
                let framed =
                    framing::with_bytes(&reply, |v, marker| v["value"]["bytes"] = marker, b.len());
                shared.send_framed(&framed, &[&b]);
            }
            _ => shared.send(&reply),
        }
    }
    close(shared, &args);
    Ok(())
}

fn main() {
    // Before any thread starts, so every allocation follows it.
    memory::limit_arenas();
    let argv: Vec<String> = std::env::args().skip(1).collect();
    match parse_args(&argv) {
        Ok(args) => {
            if let Err(e) = serve(args) {
                eprintln!("tracewell-engine: {e}");
                std::process::exit(1);
            }
        }
        Err(msg) => {
            eprintln!("tracewell-engine: {msg}");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(argv: &[&str]) -> Args {
        let argv: Vec<String> = argv.iter().map(|s| s.to_string()).collect();
        parse_args(&argv).expect("valid arguments")
    }

    #[test]
    fn only_a_working_folder_the_engine_made_is_removed_when_it_ends() {
        let elsewhere = [
            "--recovery",
            "/elsewhere/recovery",
            "--templates",
            "/elsewhere/t.json",
        ];
        // The engine's own folder goes, when the journals and templates are kept elsewhere.
        assert!(removable_workdir(&args(
            &[&["serve"], &elsewhere[..]].concat()
        )));
        // A folder the host names stays: the host removes it.
        assert!(!removable_workdir(&args(
            &[&["serve", "--workdir", "/work"], &elsewhere[..]].concat()
        )));
        // So does the engine's own folder when the journals or the templates are kept in it, as
        // where there is no home folder.
        let own = args(&["serve", "--templates", "/elsewhere/t.json"]);
        let journals = Args {
            recovery: Some(own.workdir.join("recovery")),
            ..own
        };
        assert!(!removable_workdir(&journals));
        let own = args(&["serve", "--recovery", "/elsewhere/recovery"]);
        let templates = Args {
            templates: Some(own.workdir.join("mapping-templates.json")),
            ..own
        };
        assert!(!removable_workdir(&templates));
    }
}
